"""Prawdziwa rozmowa między dwiema osobnymi przeglądarkami Chrome, ze sztucznym mikrofonem."""

import asyncio
import contextlib
import functools
import io
import math
import re
import ssl
import threading
import wave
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
PIN = "48213579"
# Sztuczny ekran 4K: ruchomy obraz o wymiarach 3840x2160 zamiast okna wyboru ekranu.
FAKE_SCREEN = """
if (navigator.mediaDevices) navigator.mediaDevices.getDisplayMedia = async (options) => {
  window.askedFor = options;
  const canvas = document.createElement('canvas');
  canvas.width = options.video.width.max; canvas.height = options.video.height.max;
  const pen = canvas.getContext('2d');
  let i = 0;
  setInterval(() => {
    pen.fillStyle = '#fff'; pen.fillRect(0, 0, canvas.width, canvas.height);
    pen.fillStyle = '#123'; pen.font = '60px sans-serif';
    for (let y = 1; y < 30; y++) pen.fillText('Ekran 4K, linia ' + y + ' klatka ' + i, 40, y * 70);
    i++;
  }, 1000 / options.video.frameRate.max);
  const stream = canvas.captureStream(options.video.frameRate.max);
  if (!window.noStreamSound) {
    const audio = new AudioContext(), tone = audio.createOscillator(), out = audio.createMediaStreamDestination();
    tone.connect(out); tone.start(); stream.addTrack(out.stream.getAudioTracks()[0]);
  }
  return stream;
};
"""


class Broker:
    """Lokalna skrzynka MQTT z prawdziwym WebSocketem i TLS. Udaje wszystkie publiczne skrzynki."""

    def __init__(self):
        self.members, self.locks, self.log = set(), {}, []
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
                        # Blokada, żeby kawałki dwóch różnych wiadomości się nie przeplotły.
                        with contextlib.suppress(ConnectionError, RuntimeError):
                            async with self.locks.setdefault(member, asyncio.Lock()):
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


ThreadingHTTPServer.request_queue_size = 64  # strona pobiera kilkanaście plików naraz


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
def crowd(site, broker):
    """Otwiera kanał dla podanych osób, każdej w osobnej przeglądarce."""
    errors, browsers = [], []
    with sync_playwright() as playwright:
        def open_channel(*names, join=False):
            pages = []
            for name in names:
                browsers.append(playwright.chromium.launch(channel="chrome", args=ARGS + broker.chrome_args()))
                page = browsers[-1].new_context(permissions=["microphone", "camera"]).new_page()
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.on("console", lambda m: errors.append(m.text) if m.type in ("error", "warning") and "WebSocket" not in m.text else None)
                page.add_init_script(FAKE_SCREEN)
                # Zapamiętujemy połączenia, żeby test mógł zmierzyć, co naprawdę dociera.
                page.add_init_script(
                    "const P = RTCPeerConnection; window.pcs = []; window.RTCPeerConnection = class extends P "
                    "{ constructor(...a) { super(...a); window.pc = this; pcs.push(this); } };"
                )
                page.goto(f"http://localhost:{site}/")
                page.fill("#name", name)
                page.fill("#pin", PIN)
                page.click("#join" if join or pages else "#create")
                expect(page.locator("body")).not_to_have_attribute("data-phase", "start", timeout=20_000)
                pages.append(page)
            return pages

        yield open_channel
        for browser in browsers:
            browser.close()
    assert errors == []


@pytest.fixture
def pair(crowd):
    pages = crowd("Leo", "Ziomek")
    for page in pages:
        expect(page.locator("#call")).to_be_enabled(timeout=10_000)
    return pages


def connect(leo, ziomek):
    leo.click("#call")
    expect(ziomek.locator("#incoming-title")).to_have_text("Dzwoni Leo")
    ziomek.click("#accept")
    for page in (leo, ziomek):
        expect(page.locator("#call-state")).to_have_text("Rozmowa trwa", timeout=15_000)


def share(page, fps="60", resolution="2160"):
    page.click("#share")
    page.check(f"[name=fps][value='{fps}']", force=True)
    page.check(f"[name=resolution][value='{resolution}']", force=True)
    page.click("#share-start")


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
    share(leo)
    expect(ziomek.locator("#screen-info")).to_contain_text("3840×2160", timeout=30_000)
    assert ziomek.evaluate("document.querySelector('#remote-screen').videoWidth") == 3840
    leo.click("#share")
    leo.click("#share-stop")
    expect(ziomek.locator("#tile-screen")).to_be_hidden()
    expect(ziomek.locator(".person")).to_be_visible()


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
    ziomek.click("#back")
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


def test_group_call_with_late_joiner(crowd):
    pages = leo, ziomek, ala = crowd("Leo", "Ziomek", "Ala")
    for page in pages:
        expect(page.locator("#members li")).to_have_count(3, timeout=10_000)
    leo.click("#call")
    ziomek.click("#accept")
    ala.click("#accept")
    for page in pages:
        expect(page.locator("#call-state")).to_have_text("Rozmowa trwa", timeout=15_000)
        expect(page.locator(".person")).to_have_count(2)
        expect(page.locator("#code")).to_have_text("2 osoby")
    # Każda para widzi ten sam kod, ale różne pary mają różne.
    codes = [page.evaluate("Object.fromEntries([...document.querySelectorAll('#codes li')].map(li => [li.firstChild.data, li.lastChild.textContent]))") for page in pages]
    assert codes[0]["Ziomek"] == codes[1]["Leo"] and codes[0]["Ala"] == codes[2]["Leo"] and codes[1]["Ala"] == codes[2]["Ziomek"]
    leo.wait_for_timeout(2000)
    voices = ("async () => (await Promise.all(pcs.filter(pc => pc.connectionState === 'connected').map(async pc => "
              "[...(await pc.getStats()).values()].find(s => s.type === 'inbound-rtp' && s.mid === '0')?.totalAudioEnergy ?? 0)))")
    for page in pages:
        heard = page.evaluate(voices)
        assert len(heard) == 2 and min(heard) > 0.001
    # Stream dochodzi do obu widzów, a czwarta osoba dołącza do trwającej rozmowy i też go widzi.
    share(leo, resolution="720")
    for page in (ziomek, ala):
        expect(page.locator("#screen-info")).to_contain_text("kl./s", timeout=15_000)
    ala.fill("#message", "siema wszystkim")
    ala.press("#message", "Enter")
    for page in (leo, ziomek):
        expect(page.locator("#messages .text")).to_have_text("siema wszystkim")
    [ola] = crowd("Ola", join=True)
    expect(ola.locator("#peer-status")).to_have_text("Trwa rozmowa", timeout=10_000)
    expect(ola.locator("#messages .text")).to_have_text("siema wszystkim", timeout=10_000)
    ola.click("#call")
    expect(ola.locator(".person")).to_have_count(3, timeout=15_000)
    expect(ola.locator("#screen-info")).to_contain_text("kl./s", timeout=15_000)
    # Wyjście streamującego nie kończy rozmowy pozostałych.
    leo.click("#hangup")
    for page in (ziomek, ala, ola):
        expect(page.locator(".person")).to_have_count(2)
        expect(page.locator("#tile-screen")).to_be_hidden()
        expect(page.locator("#call-state")).to_have_text("Rozmowa trwa")
    expect(leo.locator("#call-label")).to_have_text("Dołącz", timeout=10_000)


def test_choosing_between_two_streams(crowd):
    leo, ziomek, ala = crowd("Leo", "Ziomek", "Ala")
    expect(leo.locator("#members li")).to_have_count(3, timeout=10_000)
    expect(ala.locator("#members li")).to_have_count(3, timeout=10_000)
    leo.click("#call")
    ziomek.click("#accept")
    ala.click("#accept")
    expect(ala.locator(".person")).to_have_count(2, timeout=15_000)
    expect(ala.locator("#call-state")).to_have_text("Rozmowa trwa", timeout=15_000)
    ala.wait_for_timeout(1000)
    share(leo, resolution="720")
    expect(ala.locator("#screen-name")).to_have_text("Leo", timeout=15_000)
    share(ziomek, resolution="720")
    ala.click(".watch:visible")
    expect(ala.locator("#screen-name")).to_have_text("Ziomek")
    expect(ala.locator("#screen-info")).to_contain_text("kl./s", timeout=15_000)


def test_sounds_reach_others(pair):
    leo, ziomek = pair
    count = "() => { window.played = 0; for (const kind of [OscillatorNode, AudioBufferSourceNode]) { const real = kind.prototype.start; kind.prototype.start = function (...a) { played++; return real.apply(this, a); }; } }"
    connect(leo, ziomek)
    ziomek.wait_for_timeout(500)
    ziomek.evaluate(count)
    leo.click("#open-sounds")
    leo.click("#sound-keys >> text=Bruh")
    ziomek.wait_for_timeout(700)
    assert ziomek.evaluate("played") > 0
    # Własny dźwięk: ton w pliku WAV, długi na 7 sekund, więc zostaje pierwsze 5.
    out = io.BytesIO()
    with wave.open(out, "wb") as file:
        file.setparams((1, 2, 8000, 0, "NONE", ""))
        file.writeframes(b"".join(int(9000 * math.sin(i / 3)).to_bytes(2, "little", signed=True) for i in range(56_000)))
    leo.set_input_files("#sound-file", {"name": "mem.wav", "mimeType": "audio/wav", "buffer": out.getvalue()})
    expect(leo.locator("#own-sounds div")).to_have_count(1)
    before = ziomek.evaluate("played")
    leo.click("#own-sounds >> text=mem")
    ziomek.wait_for_timeout(2000)
    assert ziomek.evaluate("played") == before + 1


def test_mailbox_sees_only_ciphertext(pair, broker):
    leo, ziomek = pair
    connect(leo, ziomek)
    secret = leo.evaluate("JSON.parse(sessionStorage.kanal)[1]").encode()
    everything = b"".join(broker.log)
    for word in (secret, PIN.encode(), b"Ziomek", b"fingerprint", b"candidate", b"127.0.0.1"):
        assert word not in everything


def test_no_sound_without_security_code(pair):
    """Podsłuchujący, który zataja „reveal”, nie może dostać głosu ani udawać trwającej rozmowy."""
    leo, ziomek = pair
    source = (Path(__file__).parent.parent / "link.js").read_text("utf-8")
    assert source.count('this.on.send("reveal"') == 1
    # Ujawnia dzwoniący z niższym numerem, więc podmieniamy kod u obu.
    for page in pair:
        page.route("**/link.js", lambda route: route.fulfill(
            body=source.replace('this.on.send("reveal"', 'void ("reveal"'), content_type="text/javascript"))
        page.reload()
        page.click("#back")
    for page in pair:
        expect(page.locator("#members li")).to_have_count(2, timeout=15_000)
    leo.click("#call:enabled")
    ziomek.click("#accept")
    ziomek.wait_for_timeout(5000)
    waiting = [page for page in pair if page.locator("#code-line").is_hidden()]
    assert len(waiting) == 1  # ten, komu nie ujawniono liczby
    [victim] = waiting
    [cheater] = [page for page in pair if page is not victim]
    assert victim.evaluate("window.pc.connectionState") == "connected"
    expect(victim.locator("#call-state")).to_have_text("Łączę…")
    assert received(cheater, "audio", "totalAudioEnergy") < 0.0001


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


def track_energy(page, mid):
    return page.evaluate("async (mid) => [...(await pc.getStats()).values()].find(s => s.type === 'inbound-rtp' "
                         "&& s.mid === mid)?.totalAudioEnergy ?? 0", mid)


def test_stream_has_stereo_sound_and_separate_volumes(pair):
    leo, ziomek = pair
    connect(leo, ziomek)
    share(leo, resolution="720")
    expect(ziomek.locator("#stream-volume input")).to_be_visible(timeout=15_000)
    ziomek.wait_for_timeout(2000)
    assert track_energy(ziomek, "2") > 0.01
    assert "stereo=1" in ziomek.evaluate("pc.localDescription.sdp") and "stereo=1" in leo.evaluate("pc.localDescription.sdp")
    level = "() => { const e = document.getElementById('remote-screen-sound'); return [e.volume, e.muted]; }"
    ziomek.fill("#stream-volume input", "30")
    ziomek.fill(".person .volume input", "150")  # powyżej 100% gra wzmacniacz
    assert ziomek.evaluate("Object.values(JSON.parse(localStorage.dzwonek).volumes)") == [150]
    expect(ziomek.locator(".person .volume")).to_have_class("volume boosted")
    ziomek.click(".person .volume button")
    expect(ziomek.locator(".person .volume output")).to_have_text("0")
    assert ziomek.evaluate(level) == [0.3, False]
    ziomek.click("#deafen")
    assert ziomek.evaluate(level) == [0.3, True]
    expect(leo.locator("#members .flags:not([data-flags=me]) svg")).to_have_count(1)
    leo.wait_for_timeout(1000)  # końcówka dźwięku, która była już w drodze
    before = received(leo, "audio", "totalAudioEnergy")
    leo.wait_for_timeout(1500)
    assert received(leo, "audio", "totalAudioEnergy") == before  # ogłuszony też nie mówi


def test_sharer_changes_fps_while_streaming(pair):
    leo, ziomek = pair
    connect(leo, ziomek)
    share(leo, fps="60", resolution="1080")
    assert leo.evaluate("askedFor.video.frameRate.max") == 60
    fps = "async () => [...(await pc.getStats()).values()].find(s => s.type === 'inbound-rtp' && s.mid === '1')?.framesPerSecond ?? 0"
    ziomek.wait_for_timeout(6000)
    assert ziomek.evaluate(fps) > 45
    leo.click("#share")
    leo.check("[name=fps][value='15']", force=True)
    leo.click("#share-close")
    ziomek.wait_for_timeout(4000)
    assert 5 < ziomek.evaluate(fps) < 20


def test_chat_before_and_during_call(pair, broker):
    leo, ziomek = pair
    evil = "<img src=x onerror=alert(1)> **grube** https://example.com"
    leo.fill("#message", evil)
    leo.press("#message", "Enter")
    text = ziomek.locator("#messages .text").first
    expect(text).to_have_text("<img src=x onerror=alert(1)> grube https://example.com")
    expect(ziomek.locator("#messages .text img")).to_have_count(0)
    expect(leo.locator(".pending")).to_have_count(0)
    connect(leo, ziomek)
    sent = len(broker.log)
    ziomek.fill("#message", "w rozmowie")
    ziomek.press("#message", "Enter")
    expect(leo.locator("#messages .text").last).to_have_text("w rozmowie")
    ziomek.press("#message", "ArrowUp")
    ziomek.fill("#message", "poprawione")
    ziomek.press("#message", "Enter")
    expect(leo.locator("#messages .text").last).to_contain_text("poprawione")
    leo.locator("#messages li").last.hover()
    leo.locator("#messages li").last.get_by_label("Dodaj reakcję").click()
    leo.click("#emoji button:has-text('👍')")
    expect(ziomek.locator(".reactions button")).to_have_text("👍 1")
    ziomek.reload()
    ziomek.click("#back")
    expect(ziomek.locator("#messages .text")).to_have_count(2)
    assert sent


def test_message_waits_for_absent_friend(pair):
    leo, ziomek = pair
    link = ziomek.url
    ziomek.goto("about:blank")
    expect(leo.locator("#call")).to_be_disabled(timeout=10_000)
    leo.fill("#message", "odezwij się")
    leo.press("#message", "Enter")
    expect(leo.locator(".pending")).to_have_count(1)
    ziomek.goto(link)
    ziomek.click("#back")
    expect(ziomek.locator("#messages .text")).to_have_text("odezwij się", timeout=15_000)
    expect(leo.locator(".pending")).to_have_count(0)


def test_file_arrives_unchanged_and_camera_works(pair):
    leo, ziomek = pair
    connect(leo, ziomek)
    data = bytes(range(256)) * 12_000
    leo.set_input_files("#file", {"name": "notatki.bin", "mimeType": "text/html", "buffer": data})
    leo.click("#send")
    with ziomek.expect_download(timeout=20_000) as download:
        ziomek.click(".file .download")
    assert Path(download.value.path()).read_bytes() == data
    assert download.value.suggested_filename == "notatki.bin"
    leo.click("#camera")
    expect(ziomek.locator(".person video")).to_be_visible()
    ziomek.wait_for_timeout(2000)
    assert ziomek.evaluate("document.querySelector('.person video').videoWidth") > 0
    leo.click("#camera")
    expect(ziomek.locator(".person video")).to_be_hidden()


def test_controls_stay_reachable_when_both_share(pair):
    connect(*pair)
    for page in pair:
        share(page)
    for page in pair:
        expect(page.locator("#tile-screen")).to_be_visible()
    for width, height in ((1366, 768), (1000, 700), (390, 844)):
        pair[0].set_viewport_size({"width": width, "height": height})
        if width < 760 and pair[0].locator("#close-chat").is_visible():
            pair[0].click("#close-chat")
        for button in ("mute", "deafen", "camera", "share", "open-sounds", "hangup", "open-settings"):
            pair[0].click(f"#{button}", trial=True, timeout=3000)


def test_incoming_call_closes_settings(pair):
    leo, ziomek = pair
    ziomek.click("#open-settings")
    connect(leo, ziomek)


def test_message_survives_mailbox_outage(pair, broker):
    leo, ziomek = pair

    async def drop():
        for ws in list(broker.members):
            await ws.close()

    broker.call(drop())
    expect(leo.locator("#server")).to_have_text("Łączę z siecią…")
    leo.fill("#message", "w przerwie")
    leo.press("#message", "Enter")
    expect(ziomek.locator("#messages .text")).to_have_text("w przerwie", timeout=15_000)
    expect(leo.locator(".pending")).to_have_count(0)


def test_unreadable_file_does_not_spoil_the_next_one(pair, tmp_path):
    leo, ziomek = pair
    connect(leo, ziomek)
    files = {"zepsuty.txt": b"A" * 300_000, "dobry.txt": b"B" * 300_000}
    for name, data in files.items():
        (tmp_path / name).write_bytes(data)
    # Plik zmieniony na dysku po wybraniu nie daje się już odczytać.
    leo.evaluate("() => { const real = File.prototype.slice; File.prototype.slice = function (...a) "
                 "{ if (this.name === 'zepsuty.txt') throw new Error('zmieniony'); return real.apply(this, a); }; }")
    leo.set_input_files("#file", [str(tmp_path / name) for name in files])
    leo.click("#send")
    with ziomek.expect_download(timeout=20_000) as download:
        ziomek.click(".file .download")
    assert download.value.suggested_filename == "dobry.txt"
    assert Path(download.value.path()).read_bytes() == files["dobry.txt"]
    for page in pair:
        expect(page.locator(".file", has_text="zepsuty.txt")).to_contain_text("Przesyłanie przerwane")


def test_stranger_cannot_jam_the_channel_with_a_huge_message(pair, broker):
    leo, ziomek = pair
    size = 300_000

    async def flood():
        for ws in list(broker.members):
            await ws.send_bytes(bytes([0x30, size % 128 | 128, size // 128 % 128 | 128, size // 16384]) + b"\x00\x01t" + b"x" * (size - 3))

    broker.call(flood())
    connect(leo, ziomek)


def test_attachments_are_prepared_before_sending(pair):
    leo, ziomek = pair
    picture = leo.screenshot()
    leo.click("#attach")
    with leo.expect_file_chooser() as chooser:
        leo.click("#attach-menu >> text=Zdjęcie lub film")
    assert leo.get_attribute("#file", "accept") == "image/*,video/*"
    chooser.value.set_files([{"name": name, "mimeType": "image/png", "buffer": picture} for name in ("a.png", "b.png")])
    expect(leo.locator("#tray li")).to_have_count(2)
    leo.click("#tray button[aria-label='Usuń: b.png']")
    leo.fill("#message", "zobacz")
    leo.click("#send")  # bez rozmowy nic nie znika
    expect(leo.locator("#toast")).to_contain_text("w trakcie rozmowy")
    expect(leo.locator("#tray li")).to_have_count(1)
    connect(leo, ziomek)
    leo.click("#send")
    expect(leo.locator("#tray")).to_be_hidden()
    expect(ziomek.locator("#messages .text")).to_have_text("zobacz")
    ziomek.click(".picture")
    expect(ziomek.locator("#viewer-image")).to_be_visible()
    ziomek.click("#viewer >> text=Zamknij")
    # Nowa wiadomość nie może przebudować starszych wierszy, bo przerwałaby odtwarzany film.
    ziomek.evaluate("window.row = document.querySelector('.picture')")
    leo.fill("#message", "druga")
    leo.click("#send")
    expect(ziomek.locator("#messages .text")).to_have_count(2)
    assert ziomek.evaluate("row.isConnected")


def test_own_avatar_reaches_the_friend(pair):
    leo, ziomek = pair
    assert "avatars/" in ziomek.get_attribute("#members li:not(#member-me) img", "src")
    leo.click("#open-settings")
    leo.set_input_files("#avatar-file", {"name": "ja.png", "mimeType": "image/png", "buffer": ziomek.screenshot()})
    expect(ziomek.locator("#members li:not(#member-me) img")).to_have_attribute("src", re.compile("^data:image/jpeg"), timeout=10_000)
    expect(leo.locator("#avatars button")).to_have_count(9)


MIC = "() => pcs.at(-1).getSenders()[0].track.label"


def test_chosen_devices_are_really_used(pair):
    leo, ziomek = pair
    leo.evaluate("""() => { window.sinks = []; const real = HTMLMediaElement.prototype.setSinkId;
      HTMLMediaElement.prototype.setSinkId = function (id) { sinks.push(id); return real.call(this, id); }; }""")
    connect(leo, ziomek)
    assert leo.evaluate(MIC) == "Fake Default Audio Input"
    leo.click("#open-settings")
    expect(leo.locator("#mic-used")).to_have_text("Teraz działa: Fake Default Audio Input")
    for name in ("Fake Audio Input 2", "Fake Audio Input 1"):
        leo.select_option("#set-micId", label=name)
        expect(leo.locator("#mic-used")).to_have_text(f"Teraz działa: {name}")
        leo.wait_for_function(f"({MIC})() === '{name}'")
    leo.evaluate("sinks.length = 0")
    leo.select_option("#set-speakerId", label="Fake Audio Output 2")
    leo.wait_for_timeout(500)
    chosen = leo.input_value("#set-speakerId")
    used = leo.evaluate("async () => [(await import('./sounds.js')).context.sinkId, ...sinks]")
    assert chosen and len(used) >= 3 and set(used) == {chosen}  # Web Audio, dźwięk streama i głos kolegi
    # Po powrocie na stronę wybór dalej obowiązuje, także gdy przeglądarka zmieni identyfikator urządzenia.
    leo.evaluate("() => { const s = JSON.parse(localStorage.dzwonek); s.micId = 'stary-numer'; localStorage.dzwonek = JSON.stringify(s); }")
    leo.reload()
    leo.click("#back")
    expect(leo.locator("#call")).to_be_enabled(timeout=15_000)
    connect(leo, ziomek)
    assert leo.evaluate(MIC) == "Fake Audio Input 1"


def test_missing_microphone_falls_back_and_says_so(pair):
    leo, ziomek = pair
    leo.evaluate("""async () => { const { save } = await import('./settings.js'); save({ micId: 'nie-ma', labels: { micId: 'Stary mikrofon' } }); }""")
    leo.click("#open-settings")
    expect(leo.locator("#set-micId option:checked")).to_have_text("Stary mikrofon (niepodłączone)")
    leo.click("#settings >> text=Gotowe")
    connect(leo, ziomek)
    assert leo.evaluate(MIC) == "Fake Default Audio Input"
    assert "Stary mikrofon" in leo.inner_text("#toast")


# Udaje dźwięk całego komputera: wszystko, co gra strona, spóźnione o 45 ms, a do tego „gra” z własnym tonem 3 kHz.
SYSTEM_SOUND = """() => {
  const { context, speaker } = window.sounds;
  const real = navigator.mediaDevices.getDisplayMedia;
  noStreamSound = true;
  navigator.mediaDevices.getDisplayMedia = async (options) => {
    const stream = await real(options);
    const late = context.createDelay(1), game = context.createOscillator(), quiet = context.createGain(), out = context.createMediaStreamDestination();
    window.late = late;
    late.delayTime.value = 0.045; game.frequency.value = 3000; quiet.gain.value = 0.01;
    speaker.connect(late).connect(out); game.connect(quiet).connect(out); game.start();
    stream.addTrack(out.stream.getAudioTracks()[0]);
    return stream;
  };
}"""
# Poziomy w dźwięku streama u widza: [głosy znajomych i sygnały poniżej 2,5 kHz, gra], najgłośniejsza chwila z pięciu sekund.
LISTEN = """async () => {
  const { context } = await import('./sounds.js');
  const track = pcs.at(-1).getTransceivers()[2].receiver.track;
  const look = context.createAnalyser(); look.fftSize = 4096; look.smoothingTimeConstant = 0;
  context.createMediaStreamSource(new MediaStream([track])).connect(look);
  const levels = new Float32Array(look.frequencyBinCount), at = (hertz) => Math.round(hertz / context.sampleRate * look.fftSize);
  let voices = -200, game = -200;
  await new Promise((done) => setTimeout(done, 300));
  for (let i = 0; i < 100; i++) {
    await new Promise((done) => setTimeout(done, 50));
    look.getFloatFrequencyData(levels);
    voices = Math.max(voices, ...levels.slice(at(200), at(2500)));
    game = Math.max(game, ...levels.slice(at(2900), at(3100)));
  }
  return [voices, game];
}"""


def test_viewer_does_not_hear_himself_in_the_stream(pair):
    leo, ziomek = pair
    leo.evaluate("async () => { window.sounds = await import('./sounds.js'); }")
    connect(leo, ziomek)
    leo.evaluate(SYSTEM_SOUND)
    share(leo, fps="15", resolution="720")
    expect(ziomek.locator("#stream-volume input")).to_be_visible(timeout=15_000)
    voices, game = ziomek.evaluate(LISTEN)
    print("głos w streamie", voices, "gra", game)
    assert game > -55 and voices < game - 30
    # Komputer się zaciął i opóźnienie przeskoczyło: czyszczenie ma je znaleźć od nowa.
    leo.evaluate("late.delayTime.value = 0.065")
    ziomek.wait_for_timeout(2500)
    voices, game = ziomek.evaluate(LISTEN)
    print("po przeskoku", voices, "gra", game)
    assert game > -55 and voices < game - 30
    # Bez czyszczenia ten sam pomiar musi wykryć głos, inaczej test niczego by nie dowodził.
    leo.click("#share")
    leo.click("#share-stop")
    leo.evaluate("""async () => { AudioWorkletNode.prototype.connect = function (out) { return window.raw.connect(out); };
      const make = AudioContext.prototype.createMediaStreamSource;
      AudioContext.prototype.createMediaStreamSource = function (s) { return (window.raw = make.call(this, s)); }; }""")
    share(leo, fps="15", resolution="720")
    expect(ziomek.locator("#stream-volume input")).to_be_visible(timeout=15_000)
    voices, game = ziomek.evaluate(LISTEN)
    print("bez czyszczenia", voices, "gra", game)
    assert voices > game - 20


def test_pin_entry(crowd, site):
    [leo] = crowd("Leo")
    page = leo.context.browser.new_context(permissions=["microphone"]).new_page()
    page.goto(f"http://localhost:{site}/")
    page.fill("#name", "Obcy")
    for pin, button, answer in (("12", "#join", "od 4 do 12 cyfr"), ("99999", "#join", "Nie ma teraz kanału"), (PIN, "#create", "już istnieje")):
        page.fill("#pin", pin)
        page.click(button)
        expect(page.locator("#start-status")).to_contain_text(answer, timeout=20_000)
        expect(page.locator("#members li")).to_have_count(1)
    page.click("#join")  # dobry PIN
    expect(page.locator("#members li")).to_have_count(2, timeout=20_000)
    expect(leo.locator("#members li")).to_have_count(2, timeout=20_000)
    assert "#" not in page.url


def test_two_people_create_the_same_pin_at_once(crowd, site):
    [other] = crowd("Inny")
    pages = [other.context.browser.new_context(permissions=["microphone"]).new_page() for _ in range(2)]
    for page in pages:
        page.goto(f"http://localhost:{site}/")
        page.fill("#name", "Leo")
        page.fill("#pin", "777777")
    for page in pages:
        page.click("#create")
    for page in pages:  # wygrywa dokładnie jedna, a druga dostaje podpowiedź
        page.wait_for_selector("body[data-phase=lobby], #start-status:has-text('istnieje')")
    inside = [page.get_attribute("body", "data-phase") == "lobby" for page in pages]
    assert sorted(inside) == [False, True]


def test_pin_guessing_is_limited(crowd, site):
    """Kto zgaduje PIN, dostaje tylko kilka odpowiedzi, a z samego podsłuchu nie sprawdzi żadnego."""
    [leo] = crowd("Leo")
    page = leo.context.browser.new_context().new_page()
    page.goto(f"http://localhost:{site}/")
    answers = page.evaluate("""async () => {
      const { Mailbox } = await import('./mqtt.js'); const { randomId } = await import('./crypto.js');
      const key = async () => { const k = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
        return (await crypto.subtle.exportKey('jwk', k.publicKey)).x; };
      const got = new Set(); let box;
      await new Promise((done) => { box = new Mailbox('wss://broker.emqx.io:8084/mqtt', 'dzwonek/v3/wejscie', 'zgaduje', { onOpen: done, onState() {}, onMessage(text) { try { const m = JSON.parse(text); if (m.to) got.add(m.to); } catch {} } }); });
      for (let i = 0; i < 40; i++) box.publish(JSON.stringify({ id: randomId(), x: await key(), create: false, round: 5 }));
      for (let i = 0; i < 20 && !got.size; i++) await new Promise((done) => setTimeout(done, 1000)); // obciążony komputer
      await new Promise((done) => setTimeout(done, 3000));
      return got.size;
    }""")
    assert 5 <= answers <= 11
