import { createChat, previewKind } from "./chat.js";
import { commitment, fingerprint, isSecret, openRoom, randomId, safetyCode } from "./crypto.js";
import { Mailbox } from "./mqtt.js";
import { AVATARS, COLORS, icon, paintAvatar, save, settings } from "./settings.js";
import { SOUNDBOARD, context, effect, ring, stopRinging, unlock } from "./sounds.js";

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
// Największa przepływność streama w Mb/s: [do 30 kl./s, 60 kl./s].
const STREAM_MEGABITS = { 720: [6, 12], 1080: [12, 25], 1440: [24, 45], 2160: [45, 80] };
const MAX_FILE = 100_000_000;
const MAX_RECEIVED = 1_000_000_000; // łącznie od otwarcia strony, żeby nie zapchać pamięci
const CHUNK = 64 * 1024;

const me = { sid: randomId(), tab: tabId(), muted: false, deaf: false, camera: false, screen: false, streamSound: false };
let room; // klucz i numer pokoju z linku
let mailboxes = [];
let farewell; // gotowe, zaszyfrowane pożegnanie: przy zamykaniu karty nie ma już czasu szyfrować
let peer = null; // { sid, tab, name, color, lastSeen } drugiej osoby, gdy jest na stronie
let lastPeer = { name: "", color: 1, avatar: 0 }; // ostatnio widziana osoba, do podpisów
let face = null; // własny obrazek drugiej osoby: { id, data }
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

/* ---------- wygląd ---------- */

let received = 0;
let unread = 0;

function refresh() {
  const phase = room ? call?.phase ?? "lobby" : "start";
  const inCall = phase === "active";
  const theirs = call?.remote ?? {};
  document.body.dataset.phase = phase;
  const people = { me: settings, peer: lastPeer };
  for (const [who, person] of Object.entries(people)) {
    for (const node of document.querySelectorAll(`[data-name="${who}"]`)) node.textContent = person.name || "Znajomy";
    for (const node of document.querySelectorAll(`[data-avatar="${who}"]`)) paintAvatar(node, person);
    const state = who === "me" ? me : theirs;
    const flags = [];
    if (state.deaf) flags.push(["ear-off", "Ogłuszenie"]);
    else if (state.muted) flags.push(["mic-off", "Wyciszony mikrofon"]);
    for (const node of document.querySelectorAll(`[data-flags="${who}"]`)) node.replaceChildren(...flags.map(([name, label]) => icon(name, label)));
  }
  $("member-peer").classList.toggle("away", !peer && !inCall);
  const note = (screen) => (screen ? "Streamuje" : inCall ? "W rozmowie" : "Online");
  $("peer-note").textContent = peer || inCall ? note(theirs.screen) : "Offline";
  $("me-note").textContent = note(me.screen);
  $("member-peer").classList.toggle("streaming", theirs.screen === true);
  $("member-me").classList.toggle("streaming", me.screen);
  // Pasek pod obrazem należy do tego, kto streamuje.
  const host = me.screen && !theirs.screen ? "me" : "peer";
  paintAvatar($("bar-avatar"), people[host]);
  $("bar-avatar").classList.toggle("on-air", me.screen || theirs.screen === true);
  $("bar-title").textContent = theirs.screen ? `${lastPeer.name} streamuje ekran` : me.screen ? "Streamujesz ekran" : `Rozmowa z: ${lastPeer.name}`;
  $("peer-status").textContent = peer ? `${peer.name} jest na miejscu` : "Czekam na drugą osobę";
  $("lobby-hint").textContent = peer ? "Zadzwoń albo napisz na czacie." : "Wyślij znajomemu link. Gdy go otworzy, pojawi się tutaj.";
  $("call").disabled = !peer;
  if (!inCall) $("call-state").textContent = { outgoing: "Dzwonię…", incoming: "Ktoś dzwoni" }[phase] ?? "Poza rozmową";

  press("mute", me.muted || me.deaf);
  press("deafen", me.deaf);
  press("camera", me.camera);
  press("share", me.screen);
  $("tile-screen").hidden = !theirs.screen;
  $("tile-share").hidden = !me.screen;
  $("remote-camera").hidden = !theirs.camera;
  $("local-camera").hidden = !me.camera;
  $("stage").classList.toggle("watching", theirs.screen === true);
  $("stream-silent").hidden = theirs.streamSound === true;
  $("stream-volume").closest("label").hidden = !theirs.streamSound;
  if (!theirs.screen) {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  }
  showTitle();
}

function showTitle() {
  document.title = call?.phase === "incoming" ? "📞 Dzwoni telefon!" : unread ? `(${unread}) Dzwonek` : "Dzwonek";
  $("unread").hidden = !unread;
  $("unread").textContent = unread;
}

const press = (id, pressed) => $(id).setAttribute("aria-pressed", String(pressed));

function openChat(open) {
  save({ chatOpen: open });
  $("app").classList.toggle("with-chat", open);
  press("toggle-chat", open);
  if (open) markRead();
}

function markRead() {
  if (!settings.chatOpen || document.hidden || !unread) return;
  unread = 0;
  showTitle();
}

let toastTimer;
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").hidden = true), 7000);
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

const hello = (to) => send("hello", { name: settings.name, color: settings.color, avatar: settings.avatar, imageId: settings.imageId, tab: me.tab, call: call?.id }, to);

async function connect() {
  farewell = await pack("gone", {}, null);
  mailboxes = MAILBOXES.map((url) => new Mailbox(url, `dzwonek/v1/${room.id}`, `dz${randomId(15).replace(/[-_]/g, "0")}`, { onOpen: () => hello(null), onMessage: receive, onState: showConnection }));
  setInterval(() => {
    if (peer && Date.now() - peer.lastSeen > PEER_TIMEOUT_SECONDS * 1000) peerGone();
    hello(peer?.sid ?? null);
    if (peer) chat.resend();
  }, HELLO_SECONDS * 1000);
  addEventListener("pagehide", () => {
    publish(farewell);
    clearCall();
  });
  addEventListener("pageshow", (event) => event.persisted && location.reload());
}

function showConnection() {
  $("server").textContent = mailboxes.some((mailbox) => mailbox.ready) ? "" : "Łączę z siecią…";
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
  if (call && (call.peerSid !== message.from || (call.phase === "active" && message.call !== call.id))) finish("Druga osoba się rozłączyła.");
  const known = peer;
  const name = String(message.name).slice(0, 30);
  const color = COLORS[message.color] ? message.color : 0;
  const avatar = message.avatar === -1 || AVATARS[message.avatar] ? message.avatar : 0;
  const imageId = String(message.imageId).slice(0, 20);
  // Obrazek jest za duży na każde powitanie, więc prosimy o niego raz, a gdyby nie doszedł, przy następnym powitaniu.
  if (avatar === -1 && face?.id !== imageId) send("want-face", {}, message.from);
  peer = { sid: message.from, tab: message.tab, name, color, avatar, imageId, lastSeen: Date.now() };
  $("server").textContent = "";
  if (known?.sid !== peer.sid) {
    hello(message.from); // żeby druga strona też zobaczyła nas od razu, a nie przy następnym powitaniu
    chat.resend();
  } else if (known.name === name && known.color === color && known.avatar === avatar && known.imageId === imageId) return;
  showPeer();
}

function showPeer() {
  const { name, color, avatar, imageId } = peer;
  lastPeer = { name, color, avatar, image: face?.id === imageId ? face.data : "" };
  refresh();
  chat.render();
}

async function onPeer(message) {
  if (message.type === "hello") return onHello(message);
  if (message.type === "gone" && message.from === peer?.sid) {
    if (call) finish("Druga osoba się rozłączyła.");
    return peerGone();
  }
  if (message.to === null) return;
  if (message.type === "full" && !peer) return ($("server").textContent = "W tym kanale są już dwie osoby.");
  if (message.from !== peer?.sid) return;
  if (message.type === "chat") return chat.receive(message.data);
  if (message.type === "want-face") return settings.avatar === -1 && send("face", { id: settings.imageId, data: settings.image });
  if (message.type === "face") {
    if (message.id !== peer.imageId || typeof message.data !== "string" || message.data.length > 40_000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(message.data)) return;
    face = { id: message.id, data: message.data };
    return showPeer();
  }
  if (message.type === "ring") return onRing(message);
  if (!call || message.call !== call.id || message.from !== call.peerSid) return;
  // Po zamknięciu połączenia Chrome nigdy nie kończy rozpoczętych operacji WebRTC, więc nie wolno na nie czekać.
  if (Object.hasOwn(handlers, message.type)) await Promise.race([handlers[message.type](message, call), call.ended]);
}

/* ---------- czat ---------- */

const chat = createChat({
  peerInfo: () => lastPeer,
  // W rozmowie czat idzie bezpośrednio, a poza nią przez zaszyfrowane skrzynki.
  deliver(data) {
    if (call?.code && call.control?.readyState === "open") call.control.send(JSON.stringify({ type: "chat", data }));
    else if (peer) send("chat", { data });
  },
  filesReady,
  onFiles: sendFiles,
  maxFile: MAX_FILE,
  toast,
  onIncoming() {
    if (settings.chatOpen && !document.hidden) return;
    unread++;
    effect("message");
    showTitle();
  },
});

/* ---------- dzwonienie i odbieranie ---------- */

function newCall(id, role, phase) {
  call = { id, role, phase, peerSid: peer.sid, nonce: randomId(), candidates: [], timers: {}, remote: {}, inbox: [], fileQueue: Promise.resolve() };
  call.ended = new Promise((resolve) => (call.end = resolve));
  return call;
}

const deviceId = (id) => (id ? { deviceId: { ideal: id } } : {});

async function openMicrophone() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: settings.echo, noiseSuppression: settings.noise, autoGainControl: settings.gain, ...deviceId(settings.micId) } });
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
  useMicrophone(current, mic);
  return true;
}

function useMicrophone(current, mic) {
  current.mic?.stop();
  current.mic = mic;
  current.meter = createMeter(mic);
  mic.onended = () => toast("Mikrofon został odłączony. Druga osoba Cię nie słyszy.");
  updateMicrophone();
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
  current.rang = true;
  send("ring", { call: current.id });
  ring("outgoing");
  current.timers.ring = setTimeout(() => hangUp("Nikt nie odebrał."), RING_SECONDS * 1000);
}

function onRing(message) {
  if (call?.phase === "outgoing") {
    // Obie osoby zadzwoniły naraz: jedna z nich po prostu odbiera.
    if (call.rang && me.sid < peer.sid) return;
    const mic = call.mic;
    clearCall({ keepMicrophone: true });
    const current = newCall(message.call, "callee", "incoming");
    if (mic) useMicrophone(current, mic);
    return void accept();
  }
  if (call) return send("bye", { call: message.call });
  newCall(message.call, "callee", "incoming");
  call.timers.ring = setTimeout(() => finish("Nieodebrane połączenie."), (RING_SECONDS + 5) * 1000);
  $("settings").close(); // otwarte okno blokowałoby przycisk „Odbierz”
  ring("incoming");
  refresh();
}

async function accept() {
  const current = call;
  if (current?.phase !== "incoming") return;
  clearTimeout(current.timers.ring);
  stopRinging();
  current.phase = "active";
  $("call-state").textContent = "Czekam na mikrofon…";
  refresh();
  try {
    if (!current.mic && !(await attachMicrophone(current))) return;
  } catch (error) {
    return hangUp(error.message);
  }
  activate(current);
  send("accept", { call: current.id });
}

function activate(current) {
  stopRinging();
  current.phase = "active";
  $("call-state").textContent = "Łączę…";
  current.timers.connect = setTimeout(() => hangUp(current.pc?.connectionState === "connected" ? "Rozmowa przerwana: nie udało się potwierdzić, że jest bezpieczna." : "Nie udało się połączyć. Sieć jednej z osób blokuje bezpośrednie rozmowy. Spróbujcie na innym Wi-Fi albo na internecie z telefonu."), CONNECT_SECONDS * 1000);
  refresh();
}

function hangUp(text) {
  if (!call) return;
  send("bye", { call: call.id }, call.peerSid);
  finish(text);
}

function finish(text) {
  if (call?.since) effect("leave");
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
  old.meter?.close();
  old.camera?.stop();
  old.screen?.getTracks().forEach((track) => track.stop());
  old.pc?.close();
  old.wakeLock?.release().catch(() => {});
  if (old.incoming) chat.updateFile(old.incoming.id, { failed: true });
  Object.assign(me, { camera: false, screen: false, streamSound: false });
  for (const output of Object.values(outputs)) output.attach(null);
  for (const id of ["remote-screen", "remote-camera", "local-camera"]) $(id).srcObject = null;
  $("share-dialog").close();
  $("soundboard").hidePopover();
  $("code-line").hidden = true;
  $("status").classList.remove("connected");
  for (const id of ["code", "timer", "ping", "screen-info", "share-info"]) $(id).textContent = "";
  for (const node of document.querySelectorAll(".speaking")) node.classList.remove("speaking");
}

/* ---------- WebRTC ---------- */

function createPeerConnection(current) {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, bundlePolicy: "max-bundle" });
  current.pc = pc;
  pc.onicecandidate = ({ candidate }) => {
    if (candidate) send("ice", { call: current.id, candidate: candidate.toJSON() }, current.peerSid);
  };
  pc.ontrack = ({ track, transceiver }) => {
    if (current !== call) return;
    const attach = [
      () => outputs.voice.attach(track),
      () => ($("remote-screen").srcObject = new MediaStream([track])),
      () => outputs.stream.attach(track),
      () => ($("remote-camera").srcObject = new MediaStream([track])),
    ][Number(transceiver.mid)];
    attach?.();
  };
  // Kanały danych biegną tym samym zaszyfrowanym połączeniem co głos.
  current.control = pc.createDataChannel("control", { negotiated: true, id: 0 });
  current.control.onopen = () => tellState();
  current.control.onmessage = ({ data }) => (current.code ? onControl(data, current) : current.inbox.length < 100 && current.inbox.push(data));
  // Zamyka się od razu, gdy druga strona się rozłączy, także przy niedziałających skrzynkach.
  current.control.onclose = () => current === call && finish("Rozmowa zakończona.");
  current.files = pc.createDataChannel("files", { negotiated: true, id: 1 });
  current.files.binaryType = "arraybuffer";
  current.files.bufferedAmountLowThreshold = 1_000_000;
  current.files.onmessage = ({ data }) => current === call && current.code && onFileData(data, current);
  pc.onconnectionstatechange = () => current === call && onConnection(current);
  return pc;
}

// Stałe tory: głos, obraz ekranu, dźwięk ekranu, kamera. Włączanie ich nie wymaga ponownego uzgadniania.
const TRACKS = ["audio", "video", "audio", "video"];

function adoptTracks(current) {
  [current.voice, current.screenVideo, current.screenSound, current.cameraVideo] = current.pc.getTransceivers();
  const codecs = RTCRtpReceiver.getCapabilities?.("video")?.codecs;
  if (!codecs || !current.screenVideo.setCodecPreferences) return;
  // H.264 pierwszy, bo karty graficzne kodują go sprzętowo. Pozostałe liczy procesor i 4K nie nadąża.
  const order = ["video/H264", "video/VP9", "video/VP8", "video/AV1"];
  const rank = (codec) => (order.indexOf(codec.mimeType) + order.length + 1) % (order.length + 1);
  for (const transceiver of [current.screenVideo, current.cameraVideo]) transceiver.setCodecPreferences([...codecs].sort((a, b) => rank(a) - rank(b)));
}

// Domyślnie przeglądarki ściskają dźwięk do mono jak telefon. Dźwięk ekranu ma być stereo i w dobrej jakości.
function withStereoStream(description) {
  const parts = description.sdp.split(/(?=^m=)/m);
  parts[3] = parts[3]?.replace(/^(a=fmtp:\d+ .*useinbandfec=1.*?)\r$/m, "$1;stereo=1;sprop-stereo=1;maxaveragebitrate=256000\r");
  return { type: description.type, sdp: parts.join("") };
}

async function sendOffer(current, options) {
  await current.pc.setLocalDescription(withStereoStream(await current.pc.createOffer(options)));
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
    for (const kind of TRACKS) pc.addTransceiver(kind, { direction: "sendrecv" });
    adoptTracks(current);
    await sendOffer(current);
  },

  async offer(message, current) {
    if (current.role !== "callee" || current.phase !== "active" || !current.mic) return;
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
    await current.pc.setLocalDescription(withStereoStream(await current.pc.createAnswer()));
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

  bye(_message, current) {
    finish(current.phase === "outgoing" ? "Połączenie odrzucone." : "Rozmowa zakończona.");
  },
};

async function showCode(current, parts) {
  const code = await safetyCode(parts);
  if (current !== call) return;
  current.code = code;
  $("code").textContent = code;
  $("code-line").hidden = false;
  // Mikrofon podłączamy dopiero teraz: nikt nie może słuchać, zanim obie osoby zobaczą kod.
  await current.voice.sender.replaceTrack(current.mic);
  if (current !== call) return;
  for (const data of current.inbox.splice(0)) onControl(data, current);
  tellState();
  onConnection(current);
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
    $("status").classList.add("connected");
    if (!current.since) {
      current.since = Date.now();
      effect("join");
      timers.clock = setInterval(() => tick(current), 1000);
      timers.levels = setInterval(() => showSpeaking(current), 120);
      navigator.wakeLock?.request("screen").then((lock) => (current === call ? (current.wakeLock = lock) : lock.release())).catch(() => {});
    }
  } else if (["disconnected", "failed"].includes(pc.connectionState) && current.since) {
    $("call-state").textContent = "Słabe połączenie, wznawiam…";
    $("status").classList.remove("connected");
    timers.lost ??= setTimeout(() => hangUp("Połączenie zostało zerwane."), CONNECT_SECONDS * 1000);
    if (current.role === "caller") {
      clearTimeout(timers.restart);
      timers.restart = setTimeout(() => current === call && sendOffer(current, { iceRestart: true }).catch(console.warn), 2000);
    }
  }
}

/* ---------- wiadomości w trakcie rozmowy ---------- */

function tell(message) {
  if (call?.code && call.control?.readyState === "open") call.control.send(JSON.stringify(message));
}

const tellState = () => tell({ type: "state", muted: me.muted, deaf: me.deaf, camera: me.camera, screen: me.screen, streamSound: me.streamSound });

function onControl(data, current) {
  if (current !== call) return;
  const message = JSON.parse(data);
  if (message.type === "chat") chat.receive(message.data);
  else if (message.type === "file") {
    if (current.fileArrived?.id === message.id) current.fileArrived.resolve(message.ok === true);
  } else if (message.type === "state") {
    const started = message.screen === true && !current.remote.screen;
    current.remote = Object.fromEntries(["muted", "deaf", "camera", "screen", "streamSound"].map((key) => [key, message[key] === true]));
    if (started) effect("stream");
    refresh();
  } else if (message.type === "sound" && Object.hasOwn(SOUNDBOARD, message.name) && !me.deaf && Date.now() - (current.lastSound ?? 0) > 250) {
    current.lastSound = Date.now();
    SOUNDBOARD[message.name].play();
  }
}

/* ---------- pliki ---------- */

function filesReady() {
  // Stan od drugiej osoby dowodzi, że ma już kod i przyjmie plik.
  if (call?.code && call.remote.muted !== undefined && call.files.readyState === "open") return true;
  toast("Pliki idą bezpośrednio do znajomego, więc wyślesz je w trakcie rozmowy. Zadzwoń i kliknij Wyślij jeszcze raz.");
  return false;
}

function sendFiles(files) {
  const current = call;
  for (const file of files) {
    const id = randomId();
    chat.addFile({ id, mine: true, name: file.name, size: file.size, type: file.type, done: 0 });
    current.fileQueue = current.fileQueue.then(() => sendFile(current, file, id)).catch(() => {
      chat.updateFile(id, { failed: true });
      if (current.files.readyState === "open") current.files.send(JSON.stringify({ id, failed: true }));
    });
  }
}

async function sendFile(current, file, id) {
  const channel = current.files;
  const arrived = new Promise((resolve) => (current.fileArrived = { id, resolve }));
  channel.send(JSON.stringify({ id, name: file.name.slice(0, 200), size: file.size, type: file.type }));
  for (let done = 0; done < file.size; done += CHUNK) {
    if (channel.bufferedAmount > 4_000_000) {
      await Promise.race([new Promise((resolve) => channel.addEventListener("bufferedamountlow", resolve, { once: true })), current.ended]);
    }
    const part = await file.slice(done, done + CHUNK).arrayBuffer();
    if (current !== call) throw new Error("Koniec rozmowy");
    channel.send(part);
    chat.updateFile(id, { done: Math.min(done + CHUNK, file.size) });
  }
  // Wysłany jest dopiero wtedy, gdy druga osoba potwierdzi, że ma całość.
  if (!(await Promise.race([arrived, current.ended]))) throw new Error("Plik nie doszedł");
  chat.updateFile(id, { url: URL.createObjectURL(file) });
}

function onFileData(data, current) {
  if (typeof data === "string") {
    const { id, name, size, type, failed } = JSON.parse(data);
    if (typeof id !== "string" || id.length > 40) return;
    if (current.incoming) chat.updateFile(current.incoming.id, { failed: true });
    current.incoming = null;
    if (failed) return;
    if (!(size > 0 && size <= MAX_FILE && received + size <= MAX_RECEIVED)) return tell({ type: "file", id, ok: false });
    received += size;
    current.incoming = { id, size, type: String(type).slice(0, 100), parts: [], done: 0 };
    chat.addFile({ id, mine: false, name: String(name).slice(0, 200), size, type: current.incoming.type, done: 0 });
    return;
  }
  const file = current.incoming;
  if (!file || !data.byteLength) return;
  file.parts.push(data);
  file.done += data.byteLength;
  if (file.done < file.size) return chat.updateFile(file.id, { done: file.done });
  current.incoming = null;
  tell({ type: "file", id: file.id, ok: file.done === file.size });
  if (file.done > file.size) return chat.updateFile(file.id, { failed: true });
  // Typ podany przez drugą stronę nadajemy tylko temu, co umiemy bezpiecznie pokazać. Reszta to zwykłe pobieranie.
  const type = previewKind(file.type) ? file.type : "application/octet-stream";
  chat.updateFile(file.id, { url: URL.createObjectURL(new Blob(file.parts, { type })) });
}

/* ---------- głośność ---------- */

// Do 100% gra zwykły element audio, bo wtedy najlepiej działa usuwanie echa. Powyżej 100% wzmacnia Web Audio.
class Output {
  constructor(element, setting, slider) {
    Object.assign(this, { element, setting, slider });
    slider.addEventListener("input", () => {
      save({ [setting]: Number(slider.value) });
      this.apply();
    });
    slider.value = settings[setting];
    this.apply();
  }

  attach(track) {
    this.source?.disconnect();
    this.source = this.boost = null;
    this.element.srcObject = track && new MediaStream([track]);
    this.apply();
  }

  apply() {
    const percent = settings[this.setting];
    this.slider.closest("label").querySelector("output").textContent = `${percent}%`;
    const boosted = percent > 100 && this.element.srcObject;
    if (boosted && !this.source) {
      this.source = context.createMediaStreamSource(this.element.srcObject);
      this.boost = context.createGain();
      this.source.connect(this.boost).connect(context.destination);
    }
    this.element.volume = Math.min(percent, 100) / 100;
    this.element.muted = me.deaf || Boolean(boosted);
    if (this.boost) this.boost.gain.value = boosted && !me.deaf ? percent / 100 : 0;
  }
}

const outputs = {
  voice: new Output($("remote-voice"), "voiceVolume", $("voice-volume")),
  stream: new Output($("remote-screen-sound"), "streamVolume", $("stream-volume")),
};

function useSpeaker() {
  for (const target of [$("remote-voice"), $("remote-screen-sound"), context]) target.setSinkId?.(settings.speakerId).catch(() => {});
}

/* ---------- mikrofon i mówienie ---------- */

let talking = false;

function updateMicrophone() {
  if (call?.mic) call.mic.enabled = !me.muted && !me.deaf && (!settings.pushToTalk || talking);
}

function createMeter(track) {
  const source = context.createMediaStreamSource(new MediaStream([track]));
  const analyser = context.createAnalyser();
  const samples = new Float32Array(analyser.fftSize = 1024);
  source.connect(analyser);
  return {
    read() {
      analyser.getFloatTimeDomainData(samples);
      return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
    },
    close: () => source.disconnect(),
  };
}

function toggleMute() {
  if (me.deaf) return toggleDeaf();
  me.muted = !me.muted;
  effect(me.muted ? "off" : "on");
  stateChanged();
}

function toggleDeaf() {
  me.deaf = !me.deaf;
  effect(me.deaf ? "off" : "on");
  stateChanged();
}

function stateChanged() {
  updateMicrophone();
  for (const output of Object.values(outputs)) output.apply();
  tellState();
  refresh();
}

function showSpeaking(current) {
  const theirs = current.voice.receiver.getSynchronizationSources?.()[0]?.audioLevel ?? 0;
  const mine = current.mic.enabled ? current.meter.read() : 0;
  for (const [who, level] of [["peer", theirs], ["me", mine]]) {
    // Krótkie przerwy między słowami nie gaszą ramki.
    if (level > 0.012) current[`${who}Spoke`] = Date.now();
    const speaking = Date.now() - (current[`${who}Spoke`] ?? 0) < 300;
    $(`tile-${who}`).classList.toggle("speaking", speaking);
    $(`member-${who}`).classList.toggle("speaking", speaking);
  }
}

/* ---------- statystyki ---------- */

async function tick(current) {
  const seconds = Math.floor((Date.now() - current.since) / 1000);
  $("timer").textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  const stats = [...(await current.pc.getStats()).values()];
  if (current !== call) return;
  const path = stats.find((entry) => entry.type === "candidate-pair" && entry.nominated && entry.currentRoundTripTime !== undefined);
  $("ping").textContent = path ? `${Math.round(path.currentRoundTripTime * 1000)} ms` : "";
  $("screen-info").textContent = current.remote.screen ? describe(current, stats, "inbound-rtp") : "";
  $("share-info").textContent = me.screen ? describe(current, stats, "outbound-rtp") : "";
  if (me.screen) guardMotion(current, stats);
}

// Płynność jest ważniejsza niż liczba pikseli: gdy komputer albo łącze gubi klatki przez trzy sekundy, obraz się zmniejsza.
// Porównujemy z tym, co daje ekran, bo nieruchomy ekran sam przysyła mało klatek.
function guardMotion(current, stats) {
  const video = stats.find((entry) => entry.type === "outbound-rtp" && entry.mid === current.screenVideo.mid);
  const source = stats.find((entry) => entry.id === video?.mediaSourceId);
  if (settings.priority !== "motion" || !source?.framesPerSecond) return;
  const slow = (video.framesPerSecond ?? 0) < Math.min(settings.fps, source.framesPerSecond) * 0.8;
  current.slow = slow ? current.slow + 1 : Math.min(current.slow, 0);
  // Mniejszą z liczb bierzemy, bo przeglądarka mogła już sama zmniejszyć obraz.
  const smaller = [1440, 1080, 720].find((height) => height < Math.min(current.height, video.frameHeight ?? Infinity));
  if (current.slow < 3 || !smaller) return;
  limitStream(current, smaller);
  toast(`Zmniejszam obraz do ${smaller}p, żeby stream był płynny.`);
}

// Po każdej zmianie rozmiaru koder rusza od nowa, więc przez pięć sekund nie oceniamy płynności.
async function limitStream(current, height) {
  current.height = height;
  current.slow = -5;
  await current.screen.getVideoTracks()[0].applyConstraints(streamSize(height)).catch(console.warn);
  if (current === call && current.screen) await tuneStream(current);
}

function describe(current, stats, type) {
  const { mid } = current.screenVideo;
  const video = stats.find((entry) => entry.type === type && entry.mid === mid && entry.frameWidth);
  if (!video) return "Uruchamiam obraz…";
  const bytes = video.bytesReceived ?? video.bytesSent;
  const last = (current.traffic ??= {})[type];
  current.traffic[type] = { id: video.id, bytes, time: video.timestamp };
  const megabits = last?.id === video.id ? ((bytes - last.bytes) * 8) / (video.timestamp - last.time) / 1000 : 0;
  return `${video.frameWidth}×${video.frameHeight}, ${Math.round(video.framesPerSecond ?? 0)} kl./s, ${megabits.toFixed(1)} Mb/s`;
}

/* ---------- ekran ---------- */

// Tylko nowsze przeglądarki potrafią wyciąć z dźwięku komputera głos rozmówcy. Bez tego słyszałby sam siebie.
const canShareSystemSound = navigator.mediaDevices?.getSupportedConstraints?.().restrictOwnAudio === true;

const streamSize = (height) => ({
  width: { ideal: Math.round((height * 16) / 9), max: Math.round((height * 16) / 9) },
  height: { ideal: height, max: height },
  frameRate: { ideal: Number(settings.fps), max: Number(settings.fps) },
});

function openShareDialog() {
  if (!call?.code) return;
  for (const name of ["fps", "resolution", "priority"]) document.querySelector(`[name="${name}"][value="${settings[name]}"]`).checked = true;
  $("share-start").hidden = me.screen;
  $("share-stop").hidden = !me.screen;
  $("sound-hint").textContent = canShareSystemSound
    ? "Dźwięk: w oknie wyboru zaznacz „Udostępnij też dźwięk”."
    : "Dźwięk: ta przeglądarka przekaże go tylko z karty. W oknie wyboru wybierz kartę i zaznacz udostępnianie dźwięku.";
  $("share-dialog").showModal();
}

async function startScreen() {
  const current = call;
  $("share-dialog").close();
  if (!current?.code || current.screen) return;
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: streamSize(Number(settings.resolution)),
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2, restrictOwnAudio: true },
      systemAudio: canShareSystemSound ? "include" : "exclude",
      windowAudio: canShareSystemSound ? "window" : "exclude",
      selfBrowserSurface: "exclude",
      surfaceSwitching: "include",
    });
  } catch (error) {
    if (error.name !== "NotAllowedError") toast("Nie udało się udostępnić ekranu.");
    return;
  }
  if (current !== call || current.screen) return stream.getTracks().forEach((track) => track.stop());
  current.screen = stream;
  current.height = Number(settings.resolution);
  current.slow = -3;
  const [video] = stream.getVideoTracks();
  const [sound] = stream.getAudioTracks();
  video.onended = () => current.screen === stream && stopScreen();
  if (sound) sound.contentHint = "music";
  me.screen = true;
  me.streamSound = Boolean(sound);
  await tuneStream(current);
  await Promise.all([current.screenVideo.sender.replaceTrack(video), current.screenSound.sender.replaceTrack(sound ?? null)]);
  if (current.screen !== stream) return;
  tellState();
  refresh();
  if (!sound) toast("Stream idzie bez dźwięku. Żeby był dźwięk, zacznij jeszcze raz i zaznacz go w oknie wyboru.");
}

async function tuneStream(current) {
  const [video] = current.screen.getVideoTracks();
  const motion = settings.priority === "motion";
  video.contentHint = motion ? "motion" : "detail";
  const { sender } = current.screenVideo;
  const parameters = sender.getParameters();
  parameters.degradationPreference = motion ? "maintain-framerate" : "maintain-resolution";
  for (const encoding of parameters.encodings) {
    encoding.maxBitrate = STREAM_MEGABITS[current.height][settings.fps > 30 ? 1 : 0] * 1_000_000;
    encoding.maxFramerate = Number(settings.fps);
    encoding.priority = "high";
  }
  await sender.setParameters(parameters).catch(console.warn);
}

async function changeStream({ target }) {
  save({ [target.name]: target.value });
  if (!call?.screen) return;
  await limitStream(call, Number(settings.resolution));
}

function stopScreen() {
  const current = call;
  $("share-dialog").close();
  if (!current?.screen) return;
  current.screen.getTracks().forEach((track) => track.stop());
  current.screen = null;
  Object.assign(me, { screen: false, streamSound: false });
  current.screenVideo.sender.replaceTrack(null).catch(() => {});
  current.screenSound.sender.replaceTrack(null).catch(() => {});
  tellState();
  refresh();
}

/* ---------- kamera ---------- */

async function toggleCamera() {
  const current = call;
  if (!current?.code || current.cameraBusy) return;
  current.cameraBusy = true;
  try {
    if (current.camera) stopCamera(current);
    else await startCamera(current);
  } catch (error) {
    toast(error.name === "NotAllowedError" ? "Przeglądarka nie ma zgody na kamerę. Kliknij ikonę obok adresu strony i zezwól na kamerę." : "Nie udało się włączyć kamery.");
  }
  current.cameraBusy = false;
}

async function startCamera(current) {
  const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 }, ...deviceId(settings.cameraId) } });
  const [track] = stream.getVideoTracks();
  if (current !== call) return track.stop();
  current.camera?.stop();
  current.camera = track;
  track.onended = () => current === call && current.camera === track && stopCamera(current);
  $("local-camera").srcObject = stream;
  await current.cameraVideo.sender.replaceTrack(track);
  me.camera = true;
  tellState();
  refresh();
}

function stopCamera(current) {
  current.camera.stop();
  current.camera = null;
  current.cameraVideo.sender.replaceTrack(null).catch(() => {});
  $("local-camera").srcObject = null;
  me.camera = false;
  tellState();
  refresh();
}

/* ---------- ustawienia ---------- */

let micTest;

async function openSettings() {
  $("set-name").value = settings.name;
  for (const key of ["noise", "echo", "gain", "pushToTalk", "sounds"]) $(`set-${key}`).checked = settings[key];
  showTalkKey();
  showColors();
  showAvatars();
  $("settings").showModal();
  await listDevices();
}

async function listDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  $("speaker-row").hidden = !("setSinkId" in HTMLMediaElement.prototype);
  for (const [setting, kind] of [["micId", "audioinput"], ["speakerId", "audiooutput"], ["cameraId", "videoinput"]]) {
    const found = devices.filter((device) => device.kind === kind && device.deviceId && !["default", "communications"].includes(device.deviceId));
    const select = $(`set-${setting}`);
    select.replaceChildren(new Option("Domyślne", ""), ...found.map((device, i) => new Option(device.label || `Urządzenie ${i + 1}`, device.deviceId)));
    select.value = found.some((device) => device.deviceId === settings[setting]) ? settings[setting] : "";
  }
}

const showTalkKey = () => {
  $("talk-key").textContent = settings.talkKey.replace(/^(Key|Digit)/, "").replace("Backquote", "` (pod Esc)").replace("Space", "Spacja");
  $("talk-key-row").hidden = !settings.pushToTalk;
};

function showColors() {
  $("colors").replaceChildren(...COLORS.map((color, i) => {
    const node = document.createElement("button");
    node.type = "button";
    node.setAttribute("aria-label", `Kolor ${i + 1}`);
    node.setAttribute("aria-pressed", String(i === settings.color));
    node.style.setProperty("--avatar", color);
    node.addEventListener("click", () => { save({ color: i }); showColors(); showAvatars(); profileChanged(); });
    return node;
  }));
}

function showAvatars() {
  const options = AVATARS.map(([, name], i) => [name, { color: settings.color, avatar: i }]);
  if (settings.image) options.push(["Własny obrazek", { ...settings, avatar: -1 }]);
  $("avatars").replaceChildren(...options.map(([name, person]) => {
    const node = document.createElement("button");
    node.type = "button";
    node.className = "avatar";
    node.title = name;
    node.setAttribute("aria-label", name);
    node.setAttribute("aria-pressed", String(person.avatar === settings.avatar));
    paintAvatar(node, person);
    node.addEventListener("click", () => { save({ avatar: person.avatar }); showAvatars(); profileChanged(); });
    return node;
  }));
}

// Zmniejszamy do kwadratu 160 px, żeby obrazek szybko doszedł do znajomego. Przy okazji znikają dane typu miejsce zrobienia zdjęcia.
async function ownAvatar({ target }) {
  const [file] = target.files;
  target.value = "";
  if (!file) return;
  try {
    const picture = await createImageBitmap(file);
    const side = Math.min(picture.width, picture.height);
    const canvas = Object.assign(document.createElement("canvas"), { width: 160, height: 160 });
    const pen = canvas.getContext("2d");
    pen.fillStyle = COLORS[settings.color];
    pen.fillRect(0, 0, 160, 160);
    pen.drawImage(picture, (picture.width - side) / 2, (picture.height - side) / 2, side, side, 0, 0, 160, 160);
    save({ avatar: -1, image: canvas.toDataURL("image/jpeg", 0.85), imageId: randomId(8) });
  } catch {
    return toast("Tego pliku nie da się użyć jako awatara. Wybierz zdjęcie PNG lub JPG.");
  }
  showAvatars();
  profileChanged();
}

function profileChanged() {
  if (peer) hello(peer.sid);
  refresh();
  chat.render();
}

async function changeSetting({ target }) {
  if (!target.id.startsWith("set-")) return;
  const key = target.id.replace("set-", "");
  if (key === "name") {
    if (!target.value.trim()) return;
    save({ name: target.value.trim() });
    return profileChanged();
  }
  save({ [key]: target.type === "checkbox" ? target.checked : target.value });
  if (key === "speakerId") useSpeaker();
  if (key === "pushToTalk") { showTalkKey(); updateMicrophone(); }
  const current = call;
  if (["micId", "echo", "noise", "gain"].includes(key)) {
    if (micTest) { stopMicTest(); await startMicTest(); }
    if (current?.mic) {
      try {
        if ((await attachMicrophone(current)) && current.code) await current.voice.sender.replaceTrack(current.mic);
      } catch (error) { toast(error.message); }
    }
  }
  if (key === "cameraId" && current?.camera) await startCamera(current).catch(() => toast("Nie udało się włączyć tej kamery."));
}

async function startMicTest() {
  $("mic-test").disabled = true; // drugie kliknięcie zostawiłoby włączony mikrofon
  try {
    const track = await openMicrophone();
    const meter = createMeter(track);
    micTest = { track, meter, timer: setInterval(() => ($("mic-level").value = Math.min(1, meter.read() * 6)), 60) };
    $("mic-test").textContent = "Zakończ sprawdzanie";
    if (!$("settings").open) stopMicTest();
    else await listDevices(); // po zgodzie na mikrofon przeglądarka podaje nazwy urządzeń
  } catch (error) { toast(error.message); }
  $("mic-test").disabled = false;
}

function stopMicTest() {
  if (!micTest) return;
  clearInterval(micTest.timer);
  micTest.track.stop();
  micTest.meter.close();
  micTest = null;
  $("mic-level").value = 0;
  $("mic-test").textContent = "Sprawdź mikrofon";
}

/* ---------- klawiatura ---------- */

let choosingKey = false;

function onKey(event) {
  if (choosingKey) {
    event.preventDefault();
    choosingKey = false;
    if (event.code !== "Escape") save({ talkKey: event.code });
    return showTalkKey();
  }
  if (document.querySelector("dialog[open]") || event.target.closest("input:not([type=range]), textarea, select")) return;
  if (settings.pushToTalk && event.code === settings.talkKey && call) {
    event.preventDefault();
    if (!talking) { talking = true; updateMicrophone(); }
    return;
  }
  if (event.repeat || event.ctrlKey || event.altKey || event.metaKey || call?.phase !== "active") return;
  ({ KeyM: toggleMute, KeyD: toggleDeaf, KeyV: toggleCamera })[event.code]?.();
}

function stopTalking() {
  if (talking) { talking = false; updateMicrophone(); }
}

/* ---------- start ---------- */

async function copyLink() {
  try {
    await navigator.clipboard.writeText(location.href);
    toast("Link skopiowany.");
  } catch {
    prompt("Skopiuj link:", location.href);
  }
}

async function enter(event) {
  event.preventDefault();
  const name = $("name").value.trim();
  if (!name || room) return;
  save({ name });
  unlock(); // kliknięcie pozwala przeglądarce odtwarzać dzwonek
  room = await openRoom(location.hash.slice(1));
  await chat.open(room);
  openChat(settings.chatOpen && innerWidth > 760);
  useSpeaker();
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
  if (window.top !== window || !window.isSecureContext || !navigator.mediaDevices || !window.RTCPeerConnection || !HTMLElement.prototype.showPopover) {
    $("unsupported").textContent = "Ta przeglądarka albo adres nie pozwala na rozmowy. Użyj aktualnego Chrome, Edge, Firefoksa lub Safari i adresu https.";
    $("unsupported").hidden = false;
    $("start").querySelector("button").disabled = true;
    return;
  }
  $("name").value = settings.name;
  if (!navigator.mediaDevices.getDisplayMedia) {
    $("share").disabled = true;
    $("share").title = "Ekran można udostępniać tylko z komputera";
  }
  if (!document.pictureInPictureEnabled) $("pip").hidden = true;

  $("soundboard").append(...Object.entries(SOUNDBOARD).map(([name, { icon: symbol, label, play }]) => {
    const node = document.createElement("button");
    const picture = document.createElement("span");
    picture.textContent = symbol;
    node.type = "button";
    node.append(picture, label);
    node.addEventListener("click", () => { play(); tell({ type: "sound", name }); });
    return node;
  }));

  const clicks = {
    call: startCall, cancel: () => hangUp(), decline: () => hangUp(), accept, hangup: () => hangUp(),
    mute: toggleMute, deafen: toggleDeaf, camera: toggleCamera,
    share: openShareDialog, "share-options": openShareDialog, "share-start": startScreen, "share-stop": stopScreen, "share-close": () => $("share-dialog").close(),
    fullscreen: () => (document.fullscreenElement ? document.exitFullscreen() : $("tile-screen").requestFullscreen?.()),
    pip: () => $("remote-screen").requestPictureInPicture().catch(() => toast("Małe okno nie działa w tej przeglądarce.")),
    "toggle-chat": () => openChat(!settings.chatOpen), "close-chat": () => openChat(false),
    "open-settings": openSettings, "mic-test": () => (micTest ? stopMicTest() : startMicTest()),
    "talk-key": () => { choosingKey = true; $("talk-key").textContent = "Naciśnij klawisz…"; },
  };
  for (const [id, action] of Object.entries(clicks)) $(id).addEventListener("click", action);
  for (const node of document.querySelectorAll("[data-copy]")) node.addEventListener("click", copyLink);
  $("start").addEventListener("submit", enter);
  $("share-dialog").addEventListener("change", changeStream);
  $("settings").addEventListener("change", changeSetting);
  $("own-avatar").addEventListener("click", () => $("avatar-file").click());
  $("avatar-file").addEventListener("change", ownAvatar);
  $("settings").addEventListener("close", () => { stopMicTest(); choosingKey = false; });
  $("remote-screen").addEventListener("dblclick", clicks.fullscreen);
  addEventListener("keydown", onKey);
  addEventListener("keyup", (event) => event.code === settings.talkKey && stopTalking());
  addEventListener("blur", stopTalking);
  document.addEventListener("visibilitychange", markRead);
  let sleepTimer;
  $("tile-screen").addEventListener("pointermove", () => {
    $("tile-screen").classList.add("awake");
    clearTimeout(sleepTimer);
    sleepTimer = setTimeout(() => $("tile-screen").classList.remove("awake"), 2500);
  });
}

start();
