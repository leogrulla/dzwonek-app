import { commitment, fingerprint, isSecret, openRoom, randomId, safetyCode } from "./crypto.js";
import { Mailbox } from "./mqtt.js";

const $ = (id) => document.getElementById(id);
const RING_SECONDS = 45;
const CONNECT_SECONDS = 30;
const HELLO_SECONDS = 5;
// Karty w tle budzą się nawet raz na minutę, więc nieobecność stwierdzamy dopiero po dłuższej ciszy.
const PEER_TIMEOUT_SECONDS = 90;
// Publiczne skrzynki wiadomości. Używamy wszystkich naraz, więc wystarczy, że działa jedna.
// Widzą tylko zaszyfrowane dane. Adresy muszą być też w Content-Security-Policy w index.html.
const MAILBOXES = ["wss://broker.emqx.io:8084/mqtt", "wss://broker.hivemq.com:8884/mqtt", "wss://test.mosquitto.org:8081/mqtt"];
// Serwer STUN mówi przeglądarce, jaki ma adres w internecie. Nie widzi rozmowy.
const ICE_SERVERS = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];
const SCREEN = {
  "4k": { width: 3840, height: 2160, bitrate: 40_000_000 },
  "1080p": { width: 1920, height: 1080, bitrate: 10_000_000 },
};

const me = { sid: randomId(), tab: tabId(), name: "" };
let room; // klucz i numer pokoju z linku
let mailboxes = [];
let farewell; // gotowe, zaszyfrowane pożegnanie: przy zamykaniu karty nie ma już czasu szyfrować
let peer = null; // { sid, tab, name, lastSeen } drugiej osoby, gdy jest na stronie
let call = null; // trwająca rozmowa albo dzwonienie
let sequence = 0;
const seen = new Map(); // numery odebranych wiadomości od każdego nadawcy: usuwa kopie i odtworzone nagrania

// Ten sam identyfikator po odświeżeniu karty, żeby wracająca osoba nie była brana za trzecią.
function tabId() {
  try {
    if (!sessionStorage.getItem("tab")) sessionStorage.setItem("tab", randomId());
    return sessionStorage.getItem("tab");
  } catch {
    return randomId();
  }
}

/* ---------- ekran ---------- */

function show(phase) {
  document.body.dataset.phase = phase;
  for (const node of document.querySelectorAll(".peer-name")) node.textContent = peer?.name ?? call?.peerName ?? "";
  $("peer-status").textContent = peer ? `${peer.name} jest na miejscu` : "Czekam na drugą osobę";
  $("call").disabled = !peer;
  document.title = phase === "incoming" ? "📞 Dzwoni telefon!" : "Dzwonek";
}

const refresh = () => show(call ? call.phase : "lobby");

let toastTimer;
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").hidden = true), 7000);
}

/* ---------- dzwonek ---------- */

let sound;
let ringTimer;

function beep(frequency, start, length) {
  const tone = sound.createOscillator();
  const volume = sound.createGain();
  tone.frequency.value = frequency;
  volume.gain.setValueAtTime(0, start);
  volume.gain.linearRampToValueAtTime(0.15, start + 0.02);
  volume.gain.setValueAtTime(0.15, start + length - 0.03);
  volume.gain.linearRampToValueAtTime(0, start + length);
  tone.connect(volume).connect(sound.destination);
  tone.start(start);
  tone.stop(start + length);
}

function ring(kind) {
  stopRinging();
  const play = () => {
    const now = sound.currentTime;
    if (kind === "outgoing") return beep(425, now, 1);
    for (let i = 0; i < 6; i++) beep(i % 2 ? 660 : 880, now + i * 0.16, 0.15);
    navigator.vibrate?.(600);
  };
  play();
  ringTimer = setInterval(play, 3000);
}

function stopRinging() {
  clearInterval(ringTimer);
}

/* ---------- skrzynki wiadomości (tylko zaszyfrowane dane) ---------- */

let sending = Promise.resolve();
let receiving = Promise.resolve();

const pack = (type, body, to) => room.seal({ ...body, type, from: me.sid, to, seq: ++sequence });
const publish = (data) => mailboxes.forEach((mailbox) => mailbox.publish(data));

function send(type, body = {}, to = peer?.sid ?? null) {
  const data = pack(type, body, to);
  sending = sending.then(async () => publish(await data));
}

const hello = (to) => send("hello", { name: me.name, tab: me.tab }, to);

async function connect() {
  farewell = await pack("gone", {}, null);
  mailboxes = MAILBOXES.map((url) => new Mailbox(url, `dzwonek/v1/${room.id}`, `dz${randomId(15).replace(/[-_]/g, "0")}`, { onOpen: () => hello(null), onMessage: receive, onState: showConnection }));
  setInterval(() => {
    if (peer && Date.now() - peer.lastSeen > PEER_TIMEOUT_SECONDS * 1000) peerGone();
    hello(peer?.sid ?? null);
  }, HELLO_SECONDS * 1000);
  addEventListener("pagehide", () => {
    publish(farewell);
    clearCall();
  });
  addEventListener("pageshow", (event) => event.persisted && location.reload());
}

function showConnection() {
  $("server").textContent = mailboxes.some((mailbox) => mailbox.ready) ? "" : "Brak połączenia. Próbuję ponownie…";
}

function receive(data) {
  receiving = receiving.then(async () => {
    let message;
    try {
      message = await room.unseal(data);
    } catch {
      return; // temat jest publiczny, więc obce śmieci po prostu pomijamy
    }
    if (message.from === me.sid || (message.to !== null && message.to !== me.sid)) return;
    if (!seen.has(message.from)) seen.set(message.from, new Set());
    const numbers = seen.get(message.from);
    if (numbers.has(message.seq)) return;
    numbers.add(message.seq);
    await onPeer(message);
  }).catch((error) => console.warn("Pominięta wiadomość:", error));
}

function peerGone() {
  peer = null;
  // Rozmowa płynie bezpośrednio, więc cisza w skrzynkach jej nie przerywa.
  if (call && call.phase !== "active") finish("Druga osoba się rozłączyła.");
  else refresh();
}

function onHello(message) {
  if (peer && peer.sid !== message.from && peer.tab !== message.tab) return send("full", {}, message.from);
  if (message.to === null) return hello(message.from);
  // Odpowiedź skierowana do nas dowodzi, że druga strona jest tu teraz, a nie że ktoś odtwarza stare nagranie.
  if (call && call.peerSid !== message.from) finish("Druga osoba się rozłączyła.");
  const isNew = peer?.sid !== message.from;
  peer = { sid: message.from, tab: message.tab, name: String(message.name).slice(0, 30), lastSeen: Date.now() };
  $("server").textContent = "";
  if (isNew) {
    hello(message.from); // żeby druga strona też zobaczyła nas od razu, a nie przy następnym powitaniu
    refresh();
  }
}

async function onPeer(message) {
  if (message.type === "hello") return onHello(message);
  if (message.type === "gone" && message.from === peer?.sid) {
    if (call) finish("Druga osoba się rozłączyła.");
    return peerGone();
  }
  if (message.to === null) return;
  if (message.type === "full" && !peer) return ($("server").textContent = "W tej rozmowie są już dwie osoby.");
  if (message.type === "ring") return message.from === peer?.sid && onRing(message);
  if (!call || message.call !== call.id || message.from !== call.peerSid) return;
  // Po zamknięciu połączenia Chrome nigdy nie kończy rozpoczętych operacji WebRTC, więc nie wolno na nie czekać.
  if (Object.hasOwn(handlers, message.type)) await Promise.race([handlers[message.type](message, call), call.ended]);
}

/* ---------- dzwonienie i odbieranie ---------- */

function newCall(id, role, phase) {
  call = { id, role, phase, peerSid: peer.sid, peerName: peer.name, nonce: randomId(), candidates: [], timers: {} };
  call.ended = new Promise((resolve) => (call.end = resolve));
  return call;
}

async function openMicrophone() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    return stream.getAudioTracks()[0];
  } catch (error) {
    const reasons = {
      NotAllowedError: "Przeglądarka nie ma zgody na mikrofon. Kliknij ikonę obok adresu strony i zezwól na mikrofon.",
      NotFoundError: "Nie widzę mikrofonu. Podłącz go i spróbuj jeszcze raz.",
      NotReadableError: "Mikrofon jest zajęty przez inny program.",
    };
    throw new Error(reasons[error.name] ?? "Nie udało się włączyć mikrofonu.");
  }
}

async function attachMicrophone(current) {
  const mic = await openMicrophone();
  if (current !== call) {
    mic.stop();
    return false;
  }
  current.mic = mic;
  mic.onended = () => toast("Mikrofon został odłączony. Druga osoba Cię nie słyszy.");
  return true;
}

async function startCall() {
  if (call || !peer) return;
  const current = newCall(randomId(), "caller", "outgoing");
  refresh();
  try {
    if (!(await attachMicrophone(current))) return;
  } catch (error) {
    return finish(error.message);
  }
  send("ring", { call: current.id });
  ring("outgoing");
  current.timers.ring = setTimeout(() => hangUp("Nikt nie odebrał."), RING_SECONDS * 1000);
}

function onRing(message) {
  if (call?.phase === "outgoing") {
    // Obie osoby zadzwoniły naraz: jedna z nich po prostu odbiera.
    if (me.sid < peer.sid) return;
    const mic = call.mic;
    clearCall({ keepMicrophone: true });
    const current = newCall(message.call, "callee", "incoming");
    current.mic = mic;
    return accept();
  }
  if (call) return send("bye", { call: message.call });
  newCall(message.call, "callee", "incoming");
  call.timers.ring = setTimeout(() => finish("Nieodebrane połączenie."), (RING_SECONDS + 5) * 1000);
  ring("incoming");
  refresh();
}

async function accept() {
  const current = call;
  if (current?.phase !== "incoming") return;
  clearTimeout(current.timers.ring);
  activate(current);
  try {
    if (!current.mic && !(await attachMicrophone(current))) return;
  } catch (error) {
    return hangUp(error.message);
  }
  send("accept", { call: current.id });
}

function activate(current) {
  stopRinging();
  current.phase = "active";
  $("call-state").textContent = "Łączę…";
  // Zapas na okno z prośbą o mikrofon po drugiej stronie.
  current.timers.connect = setTimeout(() => hangUp(current.pc?.connectionState === "connected" ? "Rozmowa przerwana: nie udało się potwierdzić, że jest bezpieczna." : "Nie udało się połączyć. Sieć jednej z osób blokuje bezpośrednie rozmowy. Spróbujcie na innym Wi-Fi albo na internecie z telefonu."), CONNECT_SECONDS * 1000);
  refresh();
}

function hangUp(text) {
  if (!call) return;
  send("bye", { call: call.id }, call.peerSid);
  finish(text);
}

function finish(text) {
  clearCall();
  refresh();
  if (text) toast(text);
}

function clearCall({ keepMicrophone = false } = {}) {
  stopRinging();
  if (!call) return;
  const old = call;
  call = null;
  old.end();
  Object.values(old.timers).forEach((timer) => { clearTimeout(timer); clearInterval(timer); });
  if (!keepMicrophone) old.mic?.stop();
  old.screen?.getTracks().forEach((track) => track.stop());
  old.pc?.close();
  old.wakeLock?.release().catch(() => {});
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  for (const id of ["remote-voice", "remote-screen", "remote-screen-sound"]) $(id).srcObject = null;
  $("remote-screen").hidden = $("fullscreen").hidden = $("code-line").hidden = true;
  $("voice-only").hidden = false;
  $("timer").textContent = $("screen-info").textContent = $("code").textContent = "";
  setPressed("mute", false, "Wycisz");
  setPressed("share", false, "Udostępnij ekran");
}

/* ---------- WebRTC ---------- */

function createPeerConnection(current) {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, bundlePolicy: "max-bundle" });
  current.pc = pc;
  pc.onicecandidate = ({ candidate }) => {
    if (candidate) send("ice", { call: current.id, candidate: candidate.toJSON() }, current.peerSid);
  };
  pc.ontrack = ({ track, transceiver }) => {
    const target = ["remote-voice", "remote-screen", "remote-screen-sound"][Number(transceiver.mid)];
    if (target) $(target).srcObject = new MediaStream([track]);
  };
  // Zamyka się od razu, gdy druga strona się rozłączy, także przy niedziałających skrzynkach.
  pc.createDataChannel("control", { negotiated: true, id: 0 }).onclose = () => current === call && finish("Rozmowa zakończona.");
  pc.onconnectionstatechange = () => current === call && onConnection(current);
  return pc;
}

// Trzy stałe tory: głos, obraz ekranu, dźwięk ekranu. Włączenie ekranu nie wymaga ponownego uzgadniania.
function adoptTracks(current) {
  const [voice, screen, screenSound] = current.pc.getTransceivers();
  Object.assign(current, { voice, screenVideo: screen, screenSound });
  const codecs = RTCRtpReceiver.getCapabilities?.("video")?.codecs;
  if (codecs && screen.setCodecPreferences) {
    const order = ["video/VP9", "video/AV1", "video/H264", "video/VP8"];
    const rank = (codec) => (order.indexOf(codec.mimeType) + order.length + 1) % (order.length + 1);
    screen.setCodecPreferences([...codecs].sort((a, b) => rank(a) - rank(b)));
  }
}

async function sendOffer(current, options) {
  await current.pc.setLocalDescription(await current.pc.createOffer(options));
  const sdp = current.pc.localDescription.sdp;
  current.callerPrint = fingerprint(sdp);
  if (current === call) send("offer", { call: current.id, sdp, commit: await commitment(current.nonce, current.callerPrint) }, current.peerSid);
}

async function setRemote(current, type, sdp) {
  const print = fingerprint(sdp);
  if (current.remotePrint && current.remotePrint !== print) throw new Error("Zmieniony certyfikat");
  current.remotePrint = print;
  await current.pc.setRemoteDescription({ type, sdp });
  for (const candidate of current.candidates.splice(0)) await current.pc.addIceCandidate(candidate).catch(() => {});
}

const handlers = {
  async accept(_message, current) {
    if (current.role !== "caller" || current.pc) return;
    clearTimeout(current.timers.ring);
    activate(current);
    const pc = createPeerConnection(current);
    pc.addTransceiver("audio", { direction: "sendrecv" });
    pc.addTransceiver("video", { direction: "sendrecv" });
    pc.addTransceiver("audio", { direction: "sendrecv" });
    adoptTracks(current);
    await sendOffer(current);
  },

  async offer(message, current) {
    if (current.role !== "callee" || current.phase !== "active") return;
    const first = !current.pc;
    if (first) {
      createPeerConnection(current);
      current.commit = message.commit;
    }
    await setRemote(current, "offer", message.sdp);
    if (first) {
      adoptTracks(current);
      for (const transceiver of current.pc.getTransceivers()) transceiver.direction = "sendrecv";
    }
    await current.pc.setLocalDescription(await current.pc.createAnswer());
    if (current !== call) return;
    const sdp = current.pc.localDescription.sdp;
    current.calleePrint = fingerprint(sdp);
    send("answer", { call: current.id, sdp, nonce: current.nonce }, current.peerSid);
  },

  async answer(message, current) {
    if (current.role !== "caller" || current.pc?.signalingState !== "have-local-offer") return;
    await setRemote(current, "answer", message.sdp);
    if (current.code) return;
    send("reveal", { call: current.id, nonce: current.nonce }, current.peerSid);
    await showCode(current, { callerPrint: current.callerPrint, calleePrint: current.remotePrint, callerNonce: current.nonce, calleeNonce: message.nonce });
  },

  async reveal(message, current) {
    if (current.role !== "callee" || !current.calleePrint || current.code) return;
    if ((await commitment(message.nonce, current.remotePrint)) !== current.commit) return hangUp("Rozmowa przerwana: ktoś mógł próbować ją podsłuchać.");
    await showCode(current, { callerPrint: current.remotePrint, calleePrint: current.calleePrint, callerNonce: message.nonce, calleeNonce: current.nonce });
  },

  async ice(message, current) {
    if (current.pc?.remoteDescription) await current.pc.addIceCandidate(message.candidate);
    else if (current.candidates.length < 100) current.candidates.push(message.candidate);
  },

  screen(message) {
    const on = message.on === true;
    $("remote-screen").hidden = $("fullscreen").hidden = !on;
    $("voice-only").hidden = on;
    if (!on && document.fullscreenElement) document.exitFullscreen().catch(() => {});
  },

  bye(_message, current) {
    finish(current.phase === "outgoing" ? "Połączenie odrzucone." : "Rozmowa zakończona.");
  },
};

async function showCode(current, parts) {
  current.code = await safetyCode(parts);
  if (current !== call) return;
  $("code").textContent = current.code;
  $("code-line").hidden = false;
  // Mikrofon podłączamy dopiero teraz: nikt nie może słuchać, zanim obie osoby zobaczą kod.
  await current.voice.sender.replaceTrack(current.mic);
  if (current === call) onConnection(current);
}

function onConnection(current) {
  const { timers, pc } = current;
  if (pc.connectionState === "connected") {
    if (!current.code) return;
    clearTimeout(timers.connect);
    clearTimeout(timers.restart);
    clearTimeout(timers.lost);
    timers.lost = null;
    $("call-state").textContent = "Rozmowa trwa";
    if (!current.since) {
      current.since = Date.now();
      timers.clock = setInterval(() => tick(current), 1000);
      navigator.wakeLock?.request("screen").then((lock) => (current === call ? (current.wakeLock = lock) : lock.release())).catch(() => {});
    }
  } else if (["disconnected", "failed"].includes(pc.connectionState) && current.since) {
    $("call-state").textContent = "Słabe połączenie, wznawiam…";
    timers.lost ??= setTimeout(() => hangUp("Połączenie zostało zerwane."), CONNECT_SECONDS * 1000);
    if (current.role === "caller") {
      clearTimeout(timers.restart);
      timers.restart = setTimeout(() => current === call && sendOffer(current, { iceRestart: true }).catch(console.warn), 2000);
    }
  }
}

async function tick(current) {
  const seconds = Math.floor((Date.now() - current.since) / 1000);
  $("timer").textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  const watching = !$("remote-screen").hidden;
  if (!watching && !current.screen) return ($("screen-info").textContent = "");
  const stats = await current.pc.getStats();
  if (current !== call) return;
  const wanted = watching ? "inbound-rtp" : "outbound-rtp";
  const video = [...stats.values()].find((entry) => entry.type === wanted && entry.kind === "video" && entry.frameWidth);
  if (!video) return ($("screen-info").textContent = "Uruchamiam obraz…");
  const bytes = watching ? video.bytesReceived : video.bytesSent;
  const last = current.traffic;
  current.traffic = { id: video.id, bytes, time: video.timestamp };
  const megabits = last?.id === video.id ? ((bytes - last.bytes) * 8) / (video.timestamp - last.time) / 1000 : 0;
  const size = `${video.frameWidth}×${video.frameHeight}, ${Math.round(video.framesPerSecond ?? 0)} kl./s, ${megabits.toFixed(1)} Mb/s`;
  $("screen-info").textContent = watching ? `Ekran znajomego: ${size}` : `Wysyłasz ekran: ${size}`;
}

/* ---------- przyciski w rozmowie ---------- */

function setPressed(id, pressed, label) {
  $(id).setAttribute("aria-pressed", String(pressed));
  $(id).textContent = label;
}

function toggleMute() {
  if (!call?.mic) return;
  call.mic.enabled = !call.mic.enabled;
  setPressed("mute", !call.mic.enabled, call.mic.enabled ? "Wycisz" : "Włącz mikrofon");
}

async function toggleScreen() {
  const current = call;
  if (!current?.code) return;
  if (current.screen) return stopScreen(current);
  const quality = SCREEN[$("quality").value];
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        width: { ideal: quality.width, max: quality.width },
        height: { ideal: quality.height, max: quality.height },
        frameRate: { ideal: 30, max: 30 },
      },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      // Dźwięk całego systemu zawierałby głos znajomego i robił echo. Dźwięk karty jest dozwolony.
      systemAudio: "exclude",
      selfBrowserSurface: "exclude",
      surfaceSwitching: "include",
    });
  } catch (error) {
    if (error.name !== "NotAllowedError") toast("Nie udało się udostępnić ekranu.");
    return;
  }
  if (current !== call || current.screen) return stream.getTracks().forEach((track) => track.stop());
  current.screen = stream;
  const [video] = stream.getVideoTracks();
  video.contentHint = "detail";
  video.onended = () => current.screen === stream && stopScreen(current);
  await current.screenVideo.sender.replaceTrack(video);
  await current.screenSound.sender.replaceTrack(stream.getAudioTracks()[0] ?? null);
  const settings = current.screenVideo.sender.getParameters();
  settings.degradationPreference = "maintain-resolution";
  for (const encoding of settings.encodings) encoding.maxBitrate = quality.bitrate;
  await current.screenVideo.sender.setParameters(settings).catch(console.warn);
  if (current !== call || current.screen !== stream) return;
  send("screen", { call: current.id, on: true }, current.peerSid);
  setPressed("share", true, "Zakończ udostępnianie");
}

function stopScreen(current) {
  current.screen.getTracks().forEach((track) => track.stop());
  current.screen = null;
  current.screenVideo.sender.replaceTrack(null).catch(() => {});
  current.screenSound.sender.replaceTrack(null).catch(() => {});
  send("screen", { call: current.id, on: false }, current.peerSid);
  setPressed("share", false, "Udostępnij ekran");
}

async function copyLink() {
  try {
    await navigator.clipboard.writeText(location.href);
    toast("Link skopiowany.");
  } catch {
    prompt("Skopiuj link:", location.href);
  }
}

/* ---------- start ---------- */

async function enter(event) {
  event.preventDefault();
  me.name = $("name").value.trim();
  if (!me.name || room) return;
  sound = new AudioContext(); // kliknięcie pozwala przeglądarce odtwarzać dzwonek
  room = await openRoom(location.hash.slice(1));
  try { localStorage.setItem("name", me.name); } catch { /* tryb prywatny */ }
  refresh();
  // Pierwsze połączenie WebRTC potrafi zatrzymać Chrome na kilka sekund. Lepiej teraz niż po odebraniu.
  setTimeout(() => {
    new RTCPeerConnection().close();
    connect();
  }, 50);
}

function start() {
  if (!isSecret(location.hash.slice(1))) history.replaceState(null, "", `#${randomId(32)}`);
  addEventListener("hashchange", () => location.reload());
  if (window.top !== window || !window.isSecureContext || !navigator.mediaDevices || !window.RTCPeerConnection) {
    $("unsupported").textContent = "Ta przeglądarka albo adres nie pozwala na rozmowy. Użyj aktualnego Chrome, Edge, Firefoksa lub Safari i adresu https.";
    $("unsupported").hidden = false;
    $("start").querySelector("button").disabled = true;
    return;
  }
  try { $("name").value = localStorage.getItem("name") ?? ""; } catch { /* tryb prywatny */ }
  if (!navigator.mediaDevices.getDisplayMedia) {
    $("share").disabled = true;
    $("share").textContent = "Ekran: tylko z komputera";
    $("quality").hidden = true;
  }
  $("start").addEventListener("submit", enter);
  const clicks = { call: startCall, cancel: () => hangUp(), decline: () => hangUp(), accept, hangup: () => hangUp(), mute: toggleMute, share: toggleScreen, copy: copyLink, fullscreen: () => $("stage").requestFullscreen?.() };
  for (const [id, action] of Object.entries(clicks)) $(id).addEventListener("click", action);
}

start();
