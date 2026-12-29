"""Prawdziwa rozmowa między dwiema osobnymi przeglądarkami Chrome, ze sztucznym mikrofonem."""

import asyncio
import contextlib
import functools
import re
import ssl
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
import trustme
from aiohttp import web
from playwright.sync_api import expect, sync_playwright

ARGS = [
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
    "--disable-features=WebRtcHideLocalIpsWithMdns",
]
# Sztuczny ekran 4K: ruchomy obraz o wymiarach 3840x2160 zamiast okna wyboru ekranu.
FAKE_SCREEN = """
navigator.mediaDevices.getDisplayMedia = async (options) => {
  window.askedFor = options.video;
  const canvas = document.createElement('canvas');
  canvas.width = options.video.width.max; canvas.height = options.video.height.max;
  const pen = canvas.getContext('2d');
  let i = 0;
  setInterval(() => {
    pen.fillStyle = '#fff'; pen.fillRect(0, 0, canvas.width, canvas.height);
    pen.fillStyle = '#123'; pen.font = '60px sans-serif';
    for (let y = 1; y < 30; y++) pen.fillText('Ekran 4K, linia ' + y + ' klatka ' + i, 40, y * 70);
    i++;
  }, 100);
  return canvas.captureStream(30);
};
"""


class Broker:
    """Lokalna skrzynka MQTT z prawdziwym WebSocketem i TLS. Udaje wszystkie publiczne skrzynki."""

    def __init__(self):
        self.members, self.log = set(), []
        self.loop = asyncio.new_event_loop()
        threading.Thread(target=self.loop.run_forever, daemon=True).start()
        self.port = self.call(self.start())

    def call(self, work):
        return asyncio.run_coroutine_threadsafe(work, self.loop).result(15)

    async def start(self):
        tls = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
        trustme.CA().issue_cert("localhost").configure_cert(tls)
        app = web.Application()
        app.router.add_get("/mqtt", self.serve)
        self.runner = web.AppRunner(app, shutdown_timeout=1)
        await self.runner.setup()
        site = web.TCPSite(self.runner, "127.0.0.1", 0, ssl_context=tls)
        await site.start()
        return self.runner.addresses[0][1]

    async def serve(self, request):
        ws = web.WebSocketResponse(protocols=["mqtt"])
        await ws.prepare(request)
        try:
            async for message in ws:
                kind = message.data[0] >> 4
                if kind == 1:
                    await ws.send_bytes(b"\x20\x02\x00\x00")
                elif kind == 8:
                    self.members.add(ws)
                    await ws.send_bytes(b"\x90\x03\x00\x01\x00")
                elif kind == 3:
                    self.log.append(message.data)
                    # W dwóch kawałkach, bo prawdziwa sieć też może tak podzielić pakiet.
                    for member in list(self.members):
                        with contextlib.suppress(ConnectionError, RuntimeError):
                            await member.send_bytes(message.data[:3])
                            await member.send_bytes(message.data[3:])
        finally:
            self.members.discard(ws)
        return ws

    async def _stop(self):
        for ws in list(self.members):
            await ws.close()
        await self.runner.cleanup()

    def stop(self):
        if self.loop.is_running():
            self.call(self._stop())
            self.loop.call_soon_threadsafe(self.loop.stop)

    def chrome_args(self):
        hosts = ("broker.emqx.io:8084", "broker.hivemq.com:8884", "test.mosquitto.org:8081")
        rules = [f"MAP {host} 127.0.0.1:{self.port}" for host in hosts] + ["MAP *.l.google.com ~NOTFOUND"]
        return ["--ignore-certificate-errors", "--host-resolver-rules=" + ", ".join(rules)]


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


@pytest.fixture
def site():
    handler = functools.partial(Quiet, directory=Path(__file__).parent.parent)
    http = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=http.serve_forever, daemon=True).start()
    yield http.server_port
    http.shutdown()


@pytest.fixture
def broker():
    local = Broker()
    yield local
    local.stop()


@pytest.fixture
def pair(site, broker):
    port = site
    errors = []
    with sync_playwright() as playwright:
        browsers = [playwright.chromium.launch(channel="chrome", args=ARGS + broker.chrome_args()) for _ in range(2)]
        pages = []
        for browser, name in zip(browsers, ("Leo", "Ziomek")):
            page = browser.new_context(permissions=["microphone"]).new_page()
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("console", lambda m: errors.append(m.text) if m.type == "error" and "WebSocket" not in m.text else None)
            page.add_init_script(FAKE_SCREEN)
            # Zapamiętujemy połączenie, żeby test mógł zmierzyć, co naprawdę dociera.
            page.add_init_script(
                "const P = RTCPeerConnection; window.RTCPeerConnection = class extends P "
                "{ constructor(...a) { super(...a); window.pc = this; } };"
            )
            page.goto(pages[0].url if pages else f"http://localhost:{port}/")
            page.fill("#name", name)
            page.click("text=Wejdź")
            pages.append(page)
        for page in pages:
            expect(page.locator("#call")).to_be_enabled(timeout=10_000)
        yield pages
        for browser in browsers:
            browser.close()
    assert errors == []


def connect(leo, ziomek):
    leo.click("#call")
    expect(ziomek.locator("#incoming-title")).to_have_text("Dzwoni Leo")
    ziomek.click("#accept")
    for page in (leo, ziomek):
        expect(page.locator("#call-state")).to_have_text("Rozmowa trwa", timeout=15_000)


def received(page, kind, field):
    return page.evaluate(
        "async ([kind, field]) => [...(await pc.getStats()).values()]"
        ".filter(s => s.type === 'inbound-rtp' && s.kind === kind)"
        ".reduce((sum, s) => sum + (s[field] || 0), 0)", [kind, field])


def test_voice_flows_both_ways_and_codes_match(pair):
    leo, ziomek = pair
    connect(leo, ziomek)
    leo.wait_for_timeout(2500)
    for page in pair:
        assert received(page, "audio", "totalAudioEnergy") > 0.001
        expect(page.locator("#code")).to_have_text(re.compile(r"^\d{3} \d{3}$"))
    assert leo.inner_text("#code") == ziomek.inner_text("#code")
    ziomek.click("#hangup")
    for page in pair:
        expect(page.locator("body")).to_have_attribute("data-phase", "lobby")


def test_mute_silences_voice(pair):
    leo, ziomek = pair
    connect(leo, ziomek)
    leo.click("#mute")
    leo.wait_for_timeout(1000)
    before = received(ziomek, "audio", "totalAudioEnergy")
    leo.wait_for_timeout(2000)
    assert received(ziomek, "audio", "totalAudioEnergy") - before < 0.0001


def test_screen_arrives_in_4k(pair):
    leo, ziomek = pair
    connect(leo, ziomek)
    leo.click("#share")
    expect(ziomek.locator("#screen-info")).to_contain_text("3840×2160", timeout=30_000)
    assert ziomek.evaluate("document.querySelector('#remote-screen').videoWidth") == 3840
    leo.click("#share")
    expect(ziomek.locator("#remote-screen")).to_be_hidden()
    expect(ziomek.locator("#voice-only")).to_be_visible()


def test_decline_cancel_and_call_again(pair):
    leo, ziomek = pair
    leo.click("#call")
    ziomek.click("#decline")
    expect(leo.locator("#toast")).to_have_text("Połączenie odrzucone.")
    ziomek.click("#call")
    expect(leo.locator("#accept")).to_be_visible()
    ziomek.click("#cancel")
    expect(leo.locator("#accept")).to_be_hidden()
    connect(leo, ziomek)


def test_both_call_at_once(pair):
    leo, ziomek = pair
    for page in pair:
        page.evaluate("setTimeout(() => document.querySelector('#call').click(), 300)")
    for page in pair:
        expect(page.locator("#call-state")).to_have_text("Rozmowa trwa", timeout=15_000)
    assert leo.inner_text("#code") == ziomek.inner_text("#code")


def test_friend_reloads_page_during_call(pair):
    leo, ziomek = pair
    connect(leo, ziomek)
    ziomek.reload()
    ziomek.click("text=Wejdź")
    for page in pair:
        expect(page.locator("#call")).to_be_enabled(timeout=15_000)
    connect(leo, ziomek)


def test_call_survives_dead_mailboxes_and_still_hangs_up(pair, broker):
    leo, ziomek = pair
    connect(leo, ziomek)
    broker.stop()
    leo.wait_for_timeout(3000)
    before = received(ziomek, "audio", "totalAudioEnergy")
    leo.wait_for_timeout(2000)
    assert received(ziomek, "audio", "totalAudioEnergy") > before
    leo.click("#hangup")
    expect(ziomek.locator("body")).to_have_attribute("data-phase", "lobby", timeout=10_000)


def test_third_person_is_told_the_room_is_full(pair, broker):
    leo, ziomek = pair
    third = leo.context.browser.new_context().new_page()
    third.goto(leo.url)
    third.fill("#name", "Obcy")
    third.click("text=Wejdź")
    expect(third.locator("#server")).to_have_text("W tej rozmowie są już dwie osoby.", timeout=10_000)
    expect(third.locator("#call")).to_be_disabled()
    connect(leo, ziomek)


def test_mailbox_sees_only_ciphertext(pair, broker):
    leo, ziomek = pair
    connect(leo, ziomek)
    secret = leo.url.split("#")[1].encode()
    everything = b"".join(broker.log)
    for word in (secret, b"Ziomek", b"fingerprint", b"candidate", b"127.0.0.1"):
        assert word not in everything


def test_no_sound_without_security_code(pair):
    """Podsłuchujący, który zataja „reveal”, nie może dostać głosu ani udawać trwającej rozmowy."""
    leo, ziomek = pair
    source = (Path(__file__).parent.parent / "app.js").read_text("utf-8")
    assert source.count('send("reveal"') == 1
    leo.route("**/app.js", lambda route: route.fulfill(
        body=source.replace('send("reveal"', 'void ("reveal"'), content_type="text/javascript"))
    leo.reload()
    leo.click("text=Wejdź")
    expect(leo.locator("#call")).to_be_enabled(timeout=15_000)
    leo.click("#call")
    ziomek.click("#accept")
    ziomek.wait_for_timeout(5000)
    assert ziomek.evaluate("window.pc.connectionState") == "connected"
    expect(ziomek.locator("#call-state")).to_have_text("Łączę…")
    assert received(leo, "audio", "totalAudioEnergy") < 0.0001


def test_quick_hangups_do_not_freeze_the_page(pair):
    leo, ziomek = pair
    for delay in (0, 1, 3, 5, 10, 20, 40, 80):
        leo.click("#call:enabled")
        expect(ziomek.locator("#accept")).to_be_visible()
        leo.evaluate("delay => new MutationObserver((_, o) => { if (document.body.dataset.phase === 'active') "
                     "{ o.disconnect(); setTimeout(() => document.querySelector('#hangup').click(), delay); } })"
                     ".observe(document.body, { attributes: true })", delay)
        ziomek.click("#accept")
        for page in pair:
            expect(page.locator("body")).to_have_attribute("data-phase", "lobby", timeout=8000)
    connect(leo, ziomek)
