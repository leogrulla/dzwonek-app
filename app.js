import { createChat } from "./chat.js";
import { cleanSound } from "./cleaner.js";
import { openRoom, randomId } from "./crypto.js";
import { chooseDevice, defaultLabel, findDevice, listDevices, namesHidden, openInput } from "./devices.js";
import { createDoor } from "./door.js";
import { MAX_FILE, canReceive, dropIncoming, fileConfirmed, onFileData, sendFiles } from "./files.js";
import { Link } from "./link.js";
import { Mailbox } from "./mqtt.js";
import { AVATARS, COLORS, icon, paintAvatar, save, settings } from "./settings.js";
import { createSoundboard } from "./soundboard.js";
import { context, effect, ring, speaker, stopRinging, unlock } from "./sounds.js";
import { volumeControl } from "./volume.js";

const $ = (id) => document.getElementById(id);
const RING_SECONDS = 45;
const HELLO_SECONDS = 5;
// Karty w tle budzą się nawet raz na minutę, więc nieobecność stwierdzamy dopiero po dłuższej ciszy.
const PEER_TIMEOUT_SECONDS = 90;
const RETRY_SECONDS = 15;
// Publiczne skrzynki wiadomości. Używamy wszystkich naraz, więc wystarczy, że działa jedna.
// Widzą tylko zaszyfrowane dane. Adresy muszą być też w Content-Security-Policy w index.html.
const MAILBOXES = ["wss://broker.emqx.io:8084/mqtt", "wss://broker.hivemq.com:8884/mqtt", "wss://test.mosquitto.org:8081/mqtt"];
// Największa przepływność streama do jednej osoby w Mb/s: [do 30 kl./s, 60 kl./s].
const STREAM_MEGABITS = { 720: [6, 12], 1080: [12, 25], 1440: [24, 45], 2160: [45, 80] };

const me = { sid: randomId(), tab: tabId(), voice: null, muted: false, deaf: false, camera: false, screen: false, streamSound: false };
let room; // klucz i numer kanału
let pin = "";
let door; // wejście na kanał po PIN-ie
let mailboxes = [];
let farewell; // gotowe, zaszyfrowane pożegnanie: przy zamykaniu karty nie ma już czasu szyfrować
let sequence = 0;
const seen = new Map(); // numery odebranych wiadomości od każdego nadawcy: usuwa kopie i odtworzone nagrania
const peers = new Map(); // sid -> osoba, która na pewno jest teraz na stronie
const heard = new Map(); // sid -> kiedy; ktoś się odezwał, ale jeszcze nie dowiódł, że to nie stare nagranie
const faces = new Map(); // numer obrazka -> własny awatar
let voice = null; // nasz udział w rozmowie: { phase: "outgoing" | "active", mic, camera, screen, timers, ... }
let ringing = null; // { sid, seq, timer }: ktoś do nas dzwoni

// Ten sam identyfikator po odświeżeniu karty, żeby wracająca osoba nie była widoczna podwójnie.
function tabId() {
  try {
    if (!sessionStorage.getItem("tab")) sessionStorage.setItem("tab", randomId());
    return sessionStorage.getItem("tab");
  } catch {
    return randomId();
  }
}

const everyone = () => [...peers.values()];
const linked = () => everyone().filter((peer) => peer.link);
const links = () => linked().map((peer) => peer.link);
const talkers = () => everyone().filter((peer) => peer.voice);
const plural = (count, one, few, many) => (count === 1 ? one : count % 10 >= 2 && count % 10 <= 4 && !(count % 100 >= 12 && count % 100 <= 14) ? few : many);
const listed = (names) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} i ${names.at(-1)}` : names[0] ?? "");

/* ---------- wygląd ---------- */

let unread = 0;

function phaseNow() {
  if (!room) return "start";
  return voice?.phase ?? (ringing ? "incoming" : "lobby");
}

function refresh() {
  const phase = phaseNow();
  document.body.dataset.phase = phase;
  for (const node of document.querySelectorAll('[data-name="me"]')) node.textContent = settings.name;
  for (const node of document.querySelectorAll('[data-avatar="me"]')) paintAvatar(node, settings);
  for (const node of document.querySelectorAll('[data-flags="me"]')) node.replaceChildren(...flags(me));
  $("me-note").textContent = me.screen ? "Streamuje" : voice ? "W rozmowie" : "Online";
  $("member-me").classList.toggle("streaming", me.screen);
  for (const peer of peers.values()) refreshPeer(peer);
  for (const node of document.querySelectorAll("[data-pin]")) node.textContent = pin;
  $("member-count").textContent = peers.size + 1;

  const online = everyone();
  const talking = talkers();
  if (phase === "lobby") {
    const shown = talking.length ? talking : online;
    paintFaces($("lobby-faces"), shown.length ? shown : [settings]);
    $("lobby").classList.toggle("alone", !shown.length);
    $("peer-status").textContent = talking.length ? "Trwa rozmowa" : !online.length ? "Czekam na znajomych" : online.length === 1 ? `${online[0].name} jest na miejscu` : `${online.length} ${plural(online.length, "osoba", "osoby", "osób")} na miejscu`;
    $("lobby-hint").textContent = talking.length ? `W środku: ${listed(talking.map(({ name }) => name))}.` : online.length ? "Zadzwoń albo napisz na czacie." : `Podaj im PIN: ${pin}. Gdy go wpiszą, pojawią się tutaj.`;
    $("call-label").textContent = talking.length ? "Dołącz" : "Zadzwoń";
    $("call").disabled = !online.length;
  }
  if (phase === "incoming") {
    const caller = peers.get(ringing.sid);
    paintAvatar($("incoming-face"), caller);
    $("incoming-title").textContent = `Dzwoni ${caller.name}`;
  }
  if (phase === "outgoing") {
    paintFaces($("outgoing-faces"), online);
    $("outgoing-title").textContent = online.length === 1 ? `Dzwonię: ${online[0].name}` : "Dzwonię do wszystkich";
  }

  press("mute", me.muted || me.deaf);
  press("deafen", me.deaf);
  press("camera", me.camera);
  press("share", me.screen);
  $("tile-share").hidden = !me.screen;
  $("local-camera").hidden = !me.camera;
  if (phase === "active") refreshCall();
  arrange();
  showTitle();
}

function refreshCall() {
  const inside = linked();
  const watched = peers.get(voice.watching);
  $("tile-screen").hidden = !watched;
  $("stage").classList.toggle("watching", Boolean(watched));
  if (watched) {
    $("screen-name").textContent = watched.name;
    $("stream-silent").hidden = watched.link.remote.streamSound;
    $("stream-volume").hidden = !watched.link.remote.streamSound;
  } else {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  }
  // Pasek pod obrazem należy do tego, kogo oglądamy.
  const host = watched ?? (me.screen ? settings : inside[0] ?? settings);
  paintAvatar($("bar-avatar"), host);
  $("bar-avatar").classList.toggle("on-air", Boolean(watched) || me.screen);
  $("bar-title").textContent = watched ? `${watched.name} streamuje ekran` : me.screen ? "Streamujesz ekran" : inside.length > 1 ? `Rozmowa: ${inside.length + 1} ${plural(inside.length + 1, "osoba", "osoby", "osób")}` : `Rozmowa z: ${inside[0]?.name ?? "…"}`;

  const connected = inside.filter(({ link }) => link.connected);
  const weak = inside.some(({ link }) => link.weak);
  $("call-state").textContent = weak ? "Słabe połączenie, wznawiam…" : connected.length ? "Rozmowa trwa" : "Łączę…";
  $("status").classList.toggle("connected", !weak && connected.length > 0);

  const coded = inside.filter(({ link }) => link.code);
  $("code-line").hidden = !coded.length;
  $("code").textContent = coded.length === 1 ? coded[0].link.code : `${coded.length} ${plural(coded.length, "osoba", "osoby", "osób")}`;
  $("codes").replaceChildren(...coded.map(({ name, link }) => {
    const row = document.createElement("li");
    const code = document.createElement("b");
    code.textContent = link.code;
    row.append(name, code);
    return row;
  }));
}

function flags(state) {
  if (state.deaf) return [icon("ear-off", "Ogłuszenie")];
  return state.muted ? [icon("mic-off", "Wyciszony mikrofon")] : [];
}

function paintFaces(box, people) {
  const shown = people.slice(0, 6);
  while (box.children.length > shown.length) box.lastChild.remove();
  while (box.children.length < shown.length) box.append(Object.assign(document.createElement("span"), { className: "avatar huge" }));
  shown.forEach((person, i) => paintAvatar(box.children[i], person));
}

/* Każda osoba ma wiersz na liście i kafelek w rozmowie. */

function createViews(peer) {
  const copy = (id) => $(id).content.firstElementChild.cloneNode(true);
  peer.member = copy("member-template");
  peer.tile = copy("tile-template");
  peer.audio = new Audio();
  peer.output = new Output(peer.audio, () => settings.volumes[peer.person] ?? 100);
  peer.tile.querySelector(".tile-tools").append(volumeControl(`Głośność: ${peer.name}`, {
    get: () => settings.volumes[peer.person] ?? 100,
    set: (percent) => {
      // Pamiętamy głośność ostatnich 50 osób.
      save({ volumes: Object.fromEntries([...Object.entries(settings.volumes).filter(([person]) => person !== peer.person), [peer.person, percent]].slice(-50)) });
      peer.output.apply();
    },
  }));
  peer.tile.querySelector(".watch").addEventListener("click", () => watch(peer.sid));
  $("members").append(peer.member);
}

function refreshPeer(peer) {
  const remote = peer.link?.remote ?? {};
  for (const root of [peer.member, peer.tile]) {
    root.querySelector(".name").textContent = peer.name;
    paintAvatar(root.querySelector(".avatar"), peer);
    root.querySelector("[data-flags]").replaceChildren(...flags(remote));
  }
  peer.member.querySelector(".note").textContent = remote.screen ? "Streamuje" : peer.voice ? "W rozmowie" : "Online";
  peer.member.classList.toggle("streaming", remote.screen === true);
  peer.tile.querySelector("video").hidden = !remote.camera;
  peer.tile.querySelector(".watch").hidden = !remote.screen || voice?.watching === peer.sid;
  if (peer.link && !peer.tile.isConnected) $("tile-me").before(peer.tile);
  if (!peer.link && peer.tile.isConnected) peer.tile.remove();
}

// Szuka takiej liczby kolumn, przy której kafelki są największe.
function arrange() {
  const stage = $("stage");
  const count = [...$("people").children].filter((tile) => !tile.hidden).length;
  const gap = 11;
  const width = stage.clientWidth - 26;
  const height = stage.clientHeight - 26;
  if (!count || width < 0 || stage.classList.contains("watching")) return;
  let best = { area: 0 };
  for (let across = 1; across <= count; across++) {
    const down = Math.ceil(count / across);
    const cell = [(width - gap * (across - 1)) / across, (height - gap * (down - 1)) / down];
    const w = Math.min(cell[0], (cell[1] * 16) / 9, 760);
    const h = Math.min(cell[1], w * 1.1, Math.max((w * 9) / 16, innerWidth < 760 ? cell[1] : 0));
    if (w * h > best.area) best = { area: w * h, w, h };
  }
  stage.style.setProperty("--w", `${Math.floor(best.w)}px`);
  stage.style.setProperty("--h", `${Math.floor(best.h)}px`);
}

function showTitle() {
  document.title = ringing ? "📞 Dzwoni telefon!" : unread ? `(${unread}) Dzwonek` : "Dzwonek";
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

function send(type, body, to) {
  const data = pack(type, body, to);
  sending = sending.then(async () => publish(await data));
}

// Jedno powitanie dla wszystkich. Lista „słyszę was” dowodzi każdej wymienionej osobie, że jesteśmy tu teraz,
// a nie że ktoś odtwarza stare nagranie: numer sid jest nowy przy każdym otwarciu strony.
function hello() {
  clearTimeout(helloTimer);
  helloTimer = null;
  send("hello", { name: settings.name, color: settings.color, avatar: settings.avatar, imageId: settings.imageId, person: settings.person, tab: me.tab, voice: me.voice, knows: [...new Set([...peers.keys(), ...heard.keys()])] }, null);
}

// Rozrzut w czasie, żeby na wejście jednej osoby nie odpowiadali wszyscy w tej samej chwili.
let helloTimer = null;
const helloSoon = () => (helloTimer ??= setTimeout(hello, 20 + Math.random() * 20 * Math.min(peers.size, 20)));

async function connect() {
  farewell = await pack("gone", {}, null);
  mailboxes = MAILBOXES.map((url) => new Mailbox(url, `dzwonek/v2/${room.id}`, `dz${randomId(15).replace(/[-_]/g, "0")}`, { onOpen: hello, onMessage: receive, onState: showConnection }));
  setInterval(() => {
    const limit = Date.now() - PEER_TIMEOUT_SECONDS * 1000;
    for (const [sid, time] of heard) if (time < limit) heard.delete(sid);
    // Rozmowa płynie bezpośrednio, więc cisza w skrzynkach jej nie przerywa.
    for (const peer of peers.values()) if (peer.lastSeen < limit && !peer.link?.connected) removePeer(peer);
    hello();
    matchLinks();
    chat.resend();
  }, HELLO_SECONDS * 1000);
  addEventListener("pagehide", () => {
    publish(farewell);
    clearVoice();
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
    onMessage(message);
  }).catch((error) => console.warn("Pominięta wiadomość:", error));
}

function onMessage(message) {
  const { type, from } = message;
  if (type === "hello") return onHello(message);
  const peer = peers.get(from);
  if (!peer) return;
  if (type === "gone") return removePeer(peer);
  if (message.to === null) return;
  if (type === "chat") chat.receive(message.data, peer);
  else if (type === "want-face") settings.avatar === -1 && send("face", { id: settings.imageId, data: settings.image }, from);
  else if (type === "face") onFace(message, peer);
  else if (type === "ring") onRing(peer, message.seq);
  else if (type === "decline") onDecline(peer);
  else if (message.link !== undefined) onSignal(message, peer);
}

function onHello(message) {
  const { from } = message;
  if (!Array.isArray(message.knows) || typeof message.person !== "string" || message.person.length > 40) return;
  if (!message.knows.includes(me.sid)) {
    // Jeszcze nas nie zna. Odpowiadamy, a wpuścimy go na listę, gdy wymieni nasz numer.
    if (!peers.has(from)) {
      if (heard.size > 200) heard.delete(heard.keys().next().value);
      heard.set(from, Date.now());
      helloSoon();
    }
    return;
  }
  let peer = peers.get(from);
  // Kopie z trzech skrzynek mogą przyjść w innej kolejności, więc starsze powitanie pomijamy.
  if (peer && message.seq < peer.seq) return;
  const fresh = !peer;
  if (fresh) {
    for (const other of everyone()) if (other.tab === message.tab) removePeer(other); // odświeżona karta
    peer = { sid: from, person: message.person, tab: message.tab, early: [], retryAt: 0 };
    peers.set(from, peer);
    heard.delete(from);
  }
  const color = COLORS[message.color] ? message.color : 0;
  const avatar = message.avatar === -1 || AVATARS[message.avatar] ? message.avatar : 0;
  const imageId = String(message.imageId).slice(0, 20);
  const next = { name: String(message.name).slice(0, 30) || "Znajomy", color, avatar, imageId, image: faces.get(imageId) ?? "", voice: typeof message.voice === "string" ? message.voice.slice(0, 40) : null };
  const changed = Object.keys(next).some((key) => peer[key] !== next[key]);
  Object.assign(peer, next, { seq: message.seq, lastSeen: Date.now() });
  // Obrazek jest za duży na każde powitanie, więc prosimy o niego raz, a gdyby nie doszedł, przy następnym powitaniu.
  if (avatar === -1 && !peer.image) send("want-face", {}, from);
  if (fresh) {
    createViews(peer);
    helloSoon(); // żeby druga strona też zobaczyła nas od razu
    chat.resend();
  }
  stopRingingIfOver();
  if (!changed) return;
  matchLinks();
  ringIfEmpty();
  refresh();
  chat.render();
}

function onFace({ id, data }, peer) {
  if (id !== peer.imageId || typeof data !== "string" || data.length > 40_000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(data)) return;
  if (faces.size >= 100) faces.delete(faces.keys().next().value);
  faces.set(id, data);
  peer.image = data;
  refresh();
  chat.render();
}

function removePeer(peer) {
  if (!peers.delete(peer.sid)) return;
  peer.voice = null;
  peer.link?.close("left");
  peer.member.remove();
  peer.tile.remove();
  peer.output.attach(null);
  if (voice?.phase === "outgoing" && !peers.size) leave("Nikogo już nie ma na kanale.");
  stopRingingIfOver();
  refresh();
}

/* ---------- czat, pliki i dźwięki ---------- */

const chat = createChat({
  people: everyone,
  findPerson: (person) => everyone().find((peer) => peer.person === person),
  // W rozmowie czat idzie bezpośrednio, a poza nią przez zaszyfrowane skrzynki.
  deliver(data, peer) {
    if (peer.link?.code && peer.link.control.readyState === "open") peer.link.tell({ type: "chat", data });
    else send("chat", { data }, peer.sid);
  },
  filesReady() {
    if (links().some(canReceive)) return true;
    toast("Pliki idą bezpośrednio do znajomych, więc wyślesz je w trakcie rozmowy. Zadzwoń i kliknij Wyślij jeszcze raz.");
    return false;
  },
  onFiles: (files) => sendFiles(files, linked().filter(({ link }) => canReceive(link)), chat),
  maxFile: MAX_FILE,
  toast,
  onIncoming() {
    if (settings.chatOpen && !document.hidden) return;
    unread++;
    effect("message");
    showTitle();
  },
});

const soundboard = createSoundboard({ everyone: links, silent: () => me.deaf, toast });

/* ---------- wchodzenie do rozmowy i wychodzenie ---------- */

async function openMicrophone() {
  try {
    const { track, missing } = await openInput("audio", "micId", { echoCancellation: settings.echo, noiseSuppression: settings.noise, autoGainControl: settings.gain });
    if (missing) toast(`Nie widzę mikrofonu „${settings.labels.micId || "wybranego w ustawieniach"}”. Używam: ${track.label}.`);
    useSpeaker(); // zgoda na mikrofon odblokowuje też wybór głośnika
    return track;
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
  const turn = (current.micTurn = (current.micTurn ?? 0) + 1);
  const mic = await openMicrophone();
  if (current !== voice || turn !== current.micTurn) { // w międzyczasie wybrano już inny
    mic.stop();
    return current === voice && Boolean(current.mic);
  }
  current.mic?.stop();
  current.meter?.close();
  current.mic = mic;
  current.meter = createMeter(mic);
  current.usual = settings.micId ? "" : await defaultLabel("micId");
  mic.onended = () => current === voice && current.mic === mic && changeMicrophone(current);
  updateMicrophone();
  showMicrophone();
  return true;
}

// Wymienia mikrofon w trwającej rozmowie.
async function changeMicrophone(current) {
  try {
    if (await attachMicrophone(current)) await Promise.all(links().filter((link) => link.code).map((link) => link.voice.sender.replaceTrack(current.mic)));
  } catch (error) { toast(`${error.message} Inni Cię nie słyszą.`); }
}

// Podłączono albo odłączono słuchawki, albo zmieniło się urządzenie domyślne w systemie.
async function devicesChanged() {
  if ($("settings").open) await showDevices();
  await useSpeaker();
  const current = voice;
  if (!current?.mic) return;
  const wanted = settings.micId && (await findDevice("micId"));
  const used = current.mic.getSettings().deviceId;
  const moved = settings.micId ? wanted && wanted.deviceId !== used : current.usual !== (await defaultLabel("micId"));
  if (current === voice && moved) await changeMicrophone(current);
}

// Wchodzimy do rozmowy. Gdy nikogo w niej nie ma, dzwonimy do wszystkich obecnych.
async function enterVoice() {
  if (voice || !peers.size) return;
  const calling = !talkers().length;
  const current = (voice = { phase: calling ? "outgoing" : "active", timers: {}, watching: null, declined: new Set(), answered: Boolean(ringing) && !calling });
  stopRingingFor();
  refresh();
  if (!calling) $("call-state").textContent = "Czekam na mikrofon…";
  try {
    if (!(await attachMicrophone(current))) return;
  } catch (error) {
    return leave(error.message);
  }
  me.voice = randomId(); // dopiero teraz inni mogą się z nami łączyć
  hello();
  matchLinks();
  ringIfEmpty();
}

// Dzwonimy, gdy nikogo nie ma w rozmowie. Także wtedy, gdy ta, do której dołączamy, właśnie się skończyła.
function ringIfEmpty() {
  if (!me.voice || voice.since || voice.rang || talkers().length || linked().length) return;
  if (voice.answered) return leave("Rozmowa już się skończyła.");
  voice.phase = "outgoing";
  voice.rang = everyone().map(({ sid }) => sid);
  for (const sid of voice.rang) send("ring", {}, sid);
  ring("outgoing");
  voice.timers.ring = setTimeout(() => leave("Nikt nie odebrał."), RING_SECONDS * 1000);
  refresh();
}

function onRing(peer, seq) {
  if (voice || ringing || callIsOver(peer, seq)) return;
  ringing = { sid: peer.sid, seq, timer: setTimeout(() => { stopRingingFor(); toast("Nieodebrane połączenie."); refresh(); }, (RING_SECONDS + 5) * 1000) };
  $("settings").close(); // otwarte okno blokowałoby przycisk „Odbierz”
  ring("incoming");
  refresh();
}

function stopRingingFor() {
  if (!ringing) return;
  clearTimeout(ringing.timer);
  ringing = null;
  stopRinging();
}

// Wiadomości mogą przyjść w innej kolejności, więc liczy się tylko powitanie wysłane po dzwonku.
const callIsOver = (peer, seq) => !peer || (peer.seq > seq && !peer.voice);

function stopRingingIfOver() {
  if (!ringing || !callIsOver(peers.get(ringing.sid), ringing.seq)) return;
  stopRingingFor();
  refresh();
}

function decline() {
  if (!ringing) return;
  send("decline", {}, ringing.sid);
  stopRingingFor();
  refresh();
}

function onDecline(peer) {
  if (voice?.phase !== "outgoing") return;
  voice.declined.add(peer.sid);
  if (voice.rang?.every((sid) => voice.declined.has(sid) || !peers.has(sid))) leave("Połączenie odrzucone.");
}

function leave(text) {
  if (!voice) return;
  if (voice.since) effect("leave");
  clearVoice();
  hello();
  refresh();
  if (text) toast(text);
}

function clearVoice() {
  stopRingingFor();
  stopRinging();
  if (!voice) return;
  const old = voice;
  voice = null;
  me.voice = null;
  for (const link of links()) link.close("me");
  Object.values(old.timers).forEach((timer) => { clearTimeout(timer); clearInterval(timer); });
  old.mic?.stop();
  old.meter?.close();
  old.camera?.stop();
  old.screen?.getTracks().forEach((track) => track.stop());
  old.cleaner?.stop?.();
  old.wakeLock?.release().catch(() => {});
  Object.assign(me, { camera: false, screen: false, streamSound: false });
  streamOutput.attach(null);
  $("remote-screen").srcObject = $("local-camera").srcObject = null;
  $("share-dialog").close();
  $("soundboard").hidePopover();
  $("codes-box").hidePopover();
  $("code-line").hidden = true;
  $("tile-screen").hidden = true;
  $("stage").classList.remove("watching");
  for (const id of ["code", "timer", "ping", "screen-info", "share-info"]) $(id).textContent = "";
  for (const node of document.querySelectorAll(".speaking")) node.classList.remove("speaking");
}

/* ---------- połączenia z każdą osobą w rozmowie ---------- */

const linkKey = (peer) => [me.voice, peer.voice].sort().join("|");

// Doprowadza połączenia do stanu: jedno z każdym, kto jest w rozmowie, i żadnego z resztą.
function matchLinks() {
  for (const peer of everyone()) {
    const wanted = me.voice && peer.voice ? linkKey(peer) : null;
    if (peer.link && peer.link.key !== wanted) peer.link.close("left");
    if (wanted && !peer.link && peers.has(peer.sid) && Date.now() >= peer.retryAt) openLink(peer, wanted);
  }
}

function openLink(peer, key) {
  if (voice.phase === "outgoing") {
    clearTimeout(voice.timers.ring);
    stopRinging();
    voice.phase = "active";
  }
  const link = (peer.link = new Link(key, me.sid < peer.sid, {
    send: (type, body) => send(type, { ...body, link: key, voice: me.voice }, peer.sid),
    ready: () => attachTracks(link),
    state: (state) => onLinkState(peer, link, state),
    track: (index, track) => onTrack(peer, index, track),
    control: (message) => onControl(message, peer, link),
    file: (data) => onFileData(data, link, peer, chat),
    closed: (reason) => onLinkClosed(peer, link, reason),
  }));
  for (const message of peer.early.splice(0)) if (message.link === key) link.receive(message);
  refresh();
}

function onSignal(message, peer) {
  if (peer.link?.key === message.link) return peer.link.receive(message);
  // Oferta potrafi wyprzedzić powitanie, w którym ktoś ogłasza wejście do rozmowy.
  if (peer.early.length < 100) peer.early.push(message);
  if (message.type === "offer" && me.voice && typeof message.voice === "string" && [me.voice, message.voice].sort().join("|") === message.link) {
    peer.voice = message.voice;
    peer.retryAt = 0;
    matchLinks();
  }
}

function onLinkClosed(peer, link, reason) {
  if (peer.link !== link) return;
  peer.link = null;
  dropIncoming(link, chat);
  peer.output.attach(null);
  peer.tile.querySelector("video").srcObject = null;
  if (reason === "me") return;
  const problems = {
    blocked: "Nie udało się połączyć. Sieć jednej z osób blokuje bezpośrednie rozmowy. Spróbujcie na innym Wi-Fi albo na internecie z telefonu.",
    unconfirmed: "Rozmowa przerwana: nie udało się potwierdzić, że jest bezpieczna.",
    tampered: "Rozmowa przerwana: ktoś mógł próbować ją podsłuchać.",
    lost: "Połączenie zostało zerwane.",
  };
  if (reason === "left") peer.voice = null;
  else peer.retryAt = Date.now() + RETRY_SECONDS * 1000;
  if (!voice) return;
  // Dołączaliśmy do rozmowy, która właśnie się skończyła, więc zamiast tego dzwonimy.
  if (reason === "left" && !link.since && !voice.since && !voice.rang && !voice.answered && !talkers().length && peers.size) return ringIfEmpty();
  if (!linked().length) return leave(problems[reason] ?? "Rozmowa zakończona.");
  if (link.since) effect("leave");
  toast(problems[reason] ? `${peer.name}: ${problems[reason]}` : `${peer.name} wychodzi z rozmowy.`);
  if (link.wantsScreen) shareAgain();
  chooseStream();
  refresh();
}

// Wywoływane, gdy kod bezpieczeństwa jest gotowy. Wcześniej nie wysyłamy żadnego dźwięku ani obrazu.
async function attachTracks(link) {
  refresh();
  await link.voice.sender.replaceTrack(voice?.mic ?? null);
  if (voice?.camera) await sendCamera(link);
}

function onLinkState(peer, link, state) {
  if (!voice) return;
  if (state === "open") tellState(link);
  if (state === "connected" && !link.greeted) {
    link.greeted = true;
    effect("join");
    if (!voice.since) startClocks(voice);
    else toast(`${peer.name} dołącza do rozmowy.`);
  }
  refresh();
}

function startClocks(current) {
  current.since = Date.now();
  current.timers.clock = setInterval(() => tick(current), 1000);
  current.timers.levels = setInterval(() => showSpeaking(current), 120);
  navigator.wakeLock?.request("screen").then((lock) => (current === voice ? (current.wakeLock = lock) : lock.release())).catch(() => {});
}

function onTrack(peer, index, track) {
  if (index === 0) peer.output.attach(track);
  else if (index === 3) peer.tile.querySelector("video").srcObject = new MediaStream([track]);
  else if (voice?.watching === peer.sid) showStream(peer);
}

const tellState = (link) => link.tell({ type: "state", muted: me.muted, deaf: me.deaf, camera: me.camera, screen: me.screen, streamSound: me.streamSound });
const tellEveryone = () => links().forEach(tellState);

function onControl(message, peer, link) {
  if (message.type === "chat") chat.receive(message.data, peer);
  else if (message.type === "file") fileConfirmed(link, message);
  else if (message.type === "watch") {
    link.wantsScreen = message.on === true;
    if (voice?.screen) shareAgain();
  } else if (message.type === "state") {
    const started = message.screen === true && !link.remote.screen;
    link.remote = Object.fromEntries(["muted", "deaf", "camera", "screen", "streamSound"].map((key) => [key, message[key] === true]));
    if (started) effect("stream");
    chooseStream();
    refresh();
  } else soundboard.receive(link, message);
}

/* ---------- oglądanie streama ---------- */

// Naraz oglądamy jeden stream. Dzięki temu streamujący wysyła obraz tylko tym, którzy go chcą.
function chooseStream() {
  if (!voice) return;
  if (peers.get(voice.watching)?.link?.remote.screen) return;
  watch(linked().find(({ link }) => link.remote.screen)?.sid ?? null);
}

function watch(sid) {
  if (!voice || voice.watching === sid) return;
  peers.get(voice.watching)?.link?.tell({ type: "watch", on: false });
  voice.watching = sid;
  $("screen-info").textContent = "";
  const peer = peers.get(sid);
  if (peer) {
    showStream(peer);
    peer.link.tell({ type: "watch", on: true });
  } else {
    $("remote-screen").srcObject = null;
    streamOutput.attach(null);
  }
  refresh();
}

function showStream({ link }) {
  const [, picture, sound] = link.tracks;
  $("remote-screen").srcObject = picture ? new MediaStream([picture]) : null;
  streamOutput.attach(sound ?? null);
}

/* ---------- głośność ---------- */

// Do 100% gra zwykły element audio, bo wtedy najlepiej działa usuwanie echa. Powyżej 100% wzmacnia Web Audio.
// Web Audio gra też wtedy, gdy wysyłamy dźwięk komputera: musimy wtedy wiedzieć dokładnie, co z niego odjąć.
class Output {
  constructor(element, percent) {
    Object.assign(this, { element, percent });
    element.autoplay = true;
    if (settings.speakerId) element.setSinkId?.(settings.speakerId).catch(() => {}); // błąd pokaże useSpeaker
  }

  attach(track) {
    this.source?.disconnect();
    this.source = this.boost = null;
    this.element.srcObject = track && new MediaStream([track]);
    this.apply();
  }

  apply() {
    const percent = this.percent();
    const boosted = (percent > 100 || voice?.cleaner) && this.element.srcObject;
    if (boosted && !this.source) {
      this.source = context.createMediaStreamSource(this.element.srcObject);
      this.boost = context.createGain();
      this.source.connect(this.boost).connect(speaker);
    }
    this.element.volume = Math.min(percent, 100) / 100;
    this.element.muted = me.deaf || Boolean(boosted);
    if (this.boost) this.boost.gain.value = boosted && !me.deaf ? percent / 100 : 0;
  }
}

const streamOutput = new Output($("remote-screen-sound"), () => settings.streamVolume);
const outputs = () => [streamOutput, ...everyone().map(({ output }) => output)];

let silentSpeaker = "";

async function useSpeaker() {
  const id = settings.speakerId && ((await findDevice("speakerId"))?.deviceId ?? "");
  const targets = [...outputs().map(({ element }) => element), context].filter((target) => target.setSinkId);
  const results = await Promise.allSettled(targets.map((target) => target.setSinkId(id)));
  const lost = settings.speakerId && (!id || results.some(({ status }) => status === "rejected")) ? settings.speakerId : "";
  // Bez zgody na mikrofon przeglądarka nie pokazuje głośników, więc wtedy jeszcze nie wiadomo, czy go brakuje.
  if (lost && (await namesHidden())) return;
  if (lost && lost !== silentSpeaker) toast(`Nie widzę głośnika „${settings.labels.speakerId || "wybranego w ustawieniach"}”. Dźwięk idzie do domyślnego.`);
  silentSpeaker = lost;
}

/* ---------- mikrofon i mówienie ---------- */

let talking = false;

function updateMicrophone() {
  if (voice?.mic) voice.mic.enabled = !me.muted && !me.deaf && (!settings.pushToTalk || talking);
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
  for (const output of outputs()) output.apply();
  tellEveryone();
  refresh();
}

function showSpeaking(current) {
  // Krótkie przerwy między słowami nie gaszą ramki.
  const mark = (owner, level, ...nodes) => {
    if (level > 0.012) owner.spoke = Date.now();
    const speaking = Date.now() - (owner.spoke ?? 0) < 300;
    for (const node of nodes) node.classList.toggle("speaking", speaking);
  };
  mark(current, current.mic?.enabled ? current.meter.read() : 0, $("tile-me"), $("member-me"));
  for (const peer of linked()) mark(peer.link, peer.link.voice?.receiver.getSynchronizationSources?.()[0]?.audioLevel ?? 0, peer.tile, peer.member);
}

/* ---------- statystyki ---------- */

async function tick(current) {
  const seconds = Math.floor((Date.now() - current.since) / 1000);
  $("timer").textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  const all = (await Promise.all(linked().filter(({ link }) => link.connected).map(async (peer) => ({ peer, link: peer.link, stats: [...(await peer.link.pc.getStats()).values()] })))).filter(({ link }) => !link.closed);
  if (current !== voice) return;
  const delays = all.map(({ stats }) => stats.find((entry) => entry.type === "candidate-pair" && entry.nominated && entry.currentRoundTripTime !== undefined)?.currentRoundTripTime).filter((delay) => delay !== undefined);
  $("ping").textContent = delays.length ? `${Math.round(Math.max(...delays) * 1000)} ms` : "";
  const watched = all.find(({ peer }) => peer.sid === current.watching);
  $("screen-info").textContent = watched ? describe(watched.link, watched.stats, "inbound-rtp") : "";
  if (!me.screen) return;
  const viewers = all.filter(({ link }) => link.wantsScreen);
  $("share-info").textContent = viewers.length ? `${describe(viewers[0].link, viewers[0].stats, "outbound-rtp")}${viewers.length > 1 ? `, ${viewers.length} ${plural(viewers.length, "widz", "widzów", "widzów")}` : ""}` : "Nikt jeszcze nie ogląda";
  guardMotion(current, viewers);
}

// Płynność jest ważniejsza niż liczba pikseli: gdy komputer gubi klatki przez trzy sekundy, obraz się zmniejsza.
// Porównujemy z tym, co daje ekran, bo nieruchomy ekran sam przysyła mało klatek.
function guardMotion(current, viewers) {
  if (settings.priority !== "motion") return;
  const videos = viewers.map(({ link, stats }) => {
    const video = stats.find((entry) => entry.type === "outbound-rtp" && entry.mid === link.screenVideo.mid);
    const source = stats.find((entry) => entry.id === video?.mediaSourceId);
    return source?.framesPerSecond ? { height: video.frameHeight ?? Infinity, slow: (video.framesPerSecond ?? 0) < Math.min(settings.fps, source.framesPerSecond) * 0.8 } : null;
  }).filter(Boolean);
  const slow = videos.filter((video) => video.slow);
  // Jedna osoba na słabym łączu dostaje mniejszy obraz sama z siebie. Dla wszystkich zmniejszamy, gdy tnie się u połowy.
  current.slow = videos.length && slow.length * 2 >= videos.length ? current.slow + 1 : Math.min(current.slow, 0);
  const smaller = [1440, 1080, 720].find((height) => height < Math.min(current.height, ...slow.map(({ height }) => height)));
  if (current.slow < 3 || !smaller) return;
  limitStream(current, smaller);
  toast(`Zmniejszam obraz do ${smaller}p, żeby stream był płynny.`);
}

// Po każdej zmianie rozmiaru koder rusza od nowa, więc przez pięć sekund nie oceniamy płynności.
async function limitStream(current, height) {
  current.height = height;
  current.slow = -5;
  await current.screen.getVideoTracks()[0].applyConstraints(streamSize(height)).catch(console.warn);
  if (current === voice && current.screen) await tuneStream(current);
}

function describe(link, stats, type) {
  const video = stats.find((entry) => entry.type === type && entry.mid === link.screenVideo.mid && entry.frameWidth);
  if (!video) return "Uruchamiam obraz…";
  const bytes = video.bytesReceived ?? video.bytesSent;
  const last = (link.traffic ??= {})[type];
  link.traffic[type] = { id: video.id, bytes, time: video.timestamp };
  const megabits = last?.id === video.id ? ((bytes - last.bytes) * 8) / (video.timestamp - last.time) / 1000 : 0;
  return `${video.frameWidth}×${video.frameHeight}, ${Math.round(video.framesPerSecond ?? 0)} kl./s, ${megabits.toFixed(1)} Mb/s`;
}

/* ---------- ekran ---------- */

// Dźwięk okna i całego komputera czyścimy z głosów sami (cleaner.js), więc nie zależy to od przeglądarki.
const canShareSystemSound = "AudioWorkletNode" in window;

const streamSize = (height) => ({
  width: { ideal: Math.round((height * 16) / 9), max: Math.round((height * 16) / 9) },
  height: { ideal: height, max: height },
  frameRate: { ideal: Number(settings.fps), max: Number(settings.fps) },
});

function openShareDialog() {
  if (!links().some((link) => link.code)) return;
  for (const name of ["fps", "resolution", "priority"]) document.querySelector(`[name="${name}"][value="${settings[name]}"]`).checked = true;
  $("share-start").hidden = me.screen;
  $("share-stop").hidden = !me.screen;
  $("sound-hint").textContent = canShareSystemSound
    ? "Dźwięk: w oknie wyboru zaznacz „Udostępnij też dźwięk”."
    : "Dźwięk: ta przeglądarka przekaże go tylko z karty. W oknie wyboru wybierz kartę i zaznacz udostępnianie dźwięku.";
  $("crowd-hint").hidden = links().length < 3;
  $("share-dialog").showModal();
}

async function startScreen() {
  const current = voice;
  $("share-dialog").close();
  if (!current || current.screen) return;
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
  if (current !== voice || current.screen || current.cleaner) return stream.getTracks().forEach((track) => track.stop());
  const [raw] = stream.getAudioTracks();
  // Karta przeglądarki ma tylko swój dźwięk. Okno i cały ekran niosą też głosy z Dzwonka, więc trzeba je odjąć.
  if (raw && stream.getVideoTracks()[0].getSettings().displaySurface !== "browser") {
    current.cleaner = true; // od teraz głosy grają przez Web Audio
    for (const output of outputs()) output.apply();
    let cleaner = null;
    try {
      cleaner = await cleanSound(raw);
    } catch (error) {
      console.warn(error);
      toast("Nie udało się usunąć głosów z dźwięku komputera, więc stream idzie bez dźwięku.");
    }
    if (current !== voice || current.screen || stream.getVideoTracks()[0].readyState === "ended") {
      cleaner?.stop();
      raw.stop();
      if (current === voice) current.cleaner = null;
      for (const output of outputs()) output.apply();
      return stream.getTracks().forEach((track) => track.stop());
    }
    stream.removeTrack(raw);
    if (cleaner) stream.addTrack(cleaner.track);
    else raw.stop();
    current.cleaner = cleaner && { stop() { raw.stop(); cleaner.stop(); } };
    if (!cleaner) for (const output of outputs()) output.apply();
  }
  current.screen = stream;
  current.height = Number(settings.resolution);
  current.slow = -3;
  const [video] = stream.getVideoTracks();
  const [sound] = stream.getAudioTracks();
  video.onended = () => current.screen === stream && stopScreen();
  if (sound) sound.contentHint = "music";
  me.screen = true;
  me.streamSound = Boolean(sound);
  for (const link of links()) link.wantsScreen = false; // każdy sam poprosi o obraz
  tellEveryone();
  refresh();
  if (!sound) toast("Stream idzie bez dźwięku. Żeby był dźwięk, zacznij jeszcze raz i zaznacz go w oknie wyboru.");
}

// Wysyła obraz tym, którzy oglądają, i przestaje wysyłać pozostałym.
async function shareAgain() {
  const current = voice;
  const [video] = current?.screen?.getVideoTracks() ?? [];
  const [sound] = current?.screen?.getAudioTracks() ?? [];
  if (video) await tuneStream(current);
  for (const link of links()) {
    if (!link.code || link.closed || current !== voice) continue;
    const wanted = link.wantsScreen && current.screen;
    link.screenVideo.sender.replaceTrack(wanted ? video : null).catch(() => {});
    link.screenSound.sender.replaceTrack((wanted && sound) || null).catch(() => {});
  }
}

async function tuneStream(current) {
  const [video] = current.screen.getVideoTracks();
  const motion = settings.priority === "motion";
  video.contentHint = motion ? "motion" : "detail";
  const viewers = links().filter((link) => link.code && link.wantsScreen);
  // Każdy widz dostaje osobną kopię. Od trzeciego dzielimy łącze, żeby starczyło też na głos.
  const share = Math.min(1, 2 / Math.max(1, viewers.length));
  await Promise.all(viewers.map((link) => tune(link.screenVideo.sender, {
    degradationPreference: motion ? "maintain-framerate" : "maintain-resolution",
    maxBitrate: Math.round(STREAM_MEGABITS[current.height][settings.fps > 30 ? 1 : 0] * share * 1_000_000),
    maxFramerate: Number(settings.fps),
    priority: "high",
  })));
}

// Zmiany jednego toru muszą iść po kolei: druga w trakcie pierwszej kończy się błędem.
const tuning = new WeakMap();
function tune(sender, { degradationPreference, ...encoding }) {
  const next = (tuning.get(sender) ?? Promise.resolve()).then(() => {
    const parameters = sender.getParameters();
    parameters.degradationPreference = degradationPreference;
    for (const one of parameters.encodings) Object.assign(one, encoding);
    return sender.setParameters(parameters);
  }).catch((error) => sender.transport?.state !== "closed" && console.warn(error));
  tuning.set(sender, next);
  return next;
}

async function changeStream({ target }) {
  save({ [target.name]: target.value });
  if (voice?.screen) await limitStream(voice, Number(settings.resolution));
}

function stopScreen() {
  $("share-dialog").close();
  if (!voice?.screen) return;
  voice.screen.getTracks().forEach((track) => track.stop());
  voice.screen = null;
  voice.cleaner?.stop?.();
  voice.cleaner = null;
  for (const output of outputs()) output.apply();
  Object.assign(me, { screen: false, streamSound: false });
  $("share-info").textContent = "";
  shareAgain();
  tellEveryone();
  refresh();
}

/* ---------- kamera ---------- */

async function toggleCamera() {
  const current = voice;
  if (!current?.since || current.cameraBusy) return;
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
  const { track, missing } = await openInput("video", "cameraId", { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } });
  if (missing) toast(`Nie widzę wybranej kamery. Używam: ${track.label}.`);
  if (current !== voice) return track.stop();
  current.camera?.stop();
  current.camera = track;
  track.onended = () => current === voice && current.camera === track && stopCamera(current);
  $("local-camera").srcObject = new MediaStream([track]);
  me.camera = true;
  await Promise.all(links().filter((link) => link.code).map(sendCamera));
  tellEveryone();
  refresh();
}

async function sendCamera(link) {
  await tune(link.cameraVideo.sender, { degradationPreference: "balanced", maxBitrate: links().length > 3 ? 700_000 : 2_500_000 });
  if (!link.closed) await link.cameraVideo.sender.replaceTrack(voice?.camera ?? null);
}

function stopCamera(current) {
  current.camera.stop();
  current.camera = null;
  for (const link of links()) link.cameraVideo?.sender.replaceTrack(null).catch(() => {});
  $("local-camera").srcObject = null;
  me.camera = false;
  tellEveryone();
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
  await showDevices();
  if (!(await namesHidden())) return;
  // Bez zgody na mikrofon przeglądarka ukrywa listę urządzeń, więc prosimy o nią od razu i zaraz wyłączamy mikrofon.
  try {
    (await openMicrophone()).stop();
    await showDevices();
  } catch (error) { $("mic-used").textContent = error.message; }
}

async function showDevices() {
  $("speaker-row").hidden = $("speaker-test").hidden = !("setSinkId" in HTMLMediaElement.prototype);
  await listDevices({ micId: $("set-micId"), speakerId: $("set-speakerId"), cameraId: $("set-cameraId") });
  showMicrophone();
}

function showMicrophone() {
  const used = micTest?.track ?? voice?.mic;
  $("mic-used").textContent = used ? `Teraz działa: ${used.label}` : "";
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
  if (room) hello();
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
  if (["micId", "speakerId", "cameraId"].includes(key)) await chooseDevice(key, target.value);
  else save({ [key]: target.type === "checkbox" ? target.checked : target.value });
  if (key === "speakerId") await useSpeaker();
  if (key === "pushToTalk") { showTalkKey(); updateMicrophone(); }
  const current = voice;
  if (["micId", "echo", "noise", "gain"].includes(key)) {
    if (micTest) { stopMicTest(); await startMicTest(); }
    if (current?.mic) await changeMicrophone(current);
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
    else await showDevices(); // po zgodzie na mikrofon przeglądarka podaje nazwy urządzeń
  } catch (error) { toast(error.message); }
  $("mic-test").disabled = false;
}

function stopMicTest() {
  if (!micTest) return;
  clearInterval(micTest.timer);
  micTest.track.stop();
  micTest.meter.close();
  micTest = null;
  showMicrophone();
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
  if (settings.pushToTalk && event.code === settings.talkKey && voice) {
    event.preventDefault();
    if (!talking) { talking = true; updateMicrophone(); }
    return;
  }
  if (event.repeat || event.ctrlKey || event.altKey || event.metaKey || voice?.phase !== "active") return;
  ({ KeyM: toggleMute, KeyD: toggleDeaf, KeyV: toggleCamera })[event.code]?.();
}

function stopTalking() {
  if (talking) { talking = false; updateMicrophone(); }
}

/* ---------- start ---------- */

const PAGE = location.origin + location.pathname;

async function copyInvitation() {
  const text = `Wejdź na ${PAGE}, wpisz PIN ${pin} i kliknij „Dołącz do kanału”.`;
  try {
    await navigator.clipboard.writeText(text);
    toast("Zaproszenie skopiowane.");
  } catch {
    prompt("Skopiuj zaproszenie:", text);
  }
}

// Klucze ostatnich kanałów: ten sam PIN prowadzi wtedy do tego samego kanału i jego czatu.
function savedChannels() {
  try {
    const saved = JSON.parse(localStorage.getItem("dzwonek-kanaly") ?? "[]");
    return Array.isArray(saved) ? saved : [];
  } catch { return []; }
}

function rememberChannel(secret) {
  try {
    localStorage.setItem("dzwonek-kanaly", JSON.stringify([...savedChannels().filter(([other]) => other !== pin), [pin, secret]].slice(-10)));
    sessionStorage.setItem("kanal", JSON.stringify([pin, secret]));
  } catch { /* tryb prywatny */ }
}

// Kanał otwarty w tej karcie przed odświeżeniem.
function lastChannel() {
  try { return JSON.parse(sessionStorage.getItem("kanal")); } catch { return null; }
}

function startStatus(text, busy) {
  $("start-status").textContent = text;
  $("start-status").classList.toggle("error", !busy);
  for (const button of $("start").querySelectorAll("button")) button.disabled = busy;
}

async function enter(event) {
  event.preventDefault();
  const name = $("name").value.trim();
  const way = event.submitter?.value ?? "join";
  if (!name || room || $("create").disabled) return;
  const typed = $("pin").value.trim();
  if (way !== "back" && !/^\d{4,12}$/.test(typed)) return startStatus("PIN to od 4 do 12 cyfr.", false);
  save({ name });
  unlock(); // kliknięcie pozwala przeglądarce odtwarzać dzwonek
  startStatus({ create: "Sprawdzam, czy PIN jest wolny…", join: "Szukam kanału…", back: "Wracam…" }[way], true);
  try {
    let secret;
    door ??= createDoor(MAILBOXES);
    if (way === "back") [pin, secret] = lastChannel();
    else {
      pin = typed;
      const mine = way === "create" ? savedChannels().find(([other]) => other === pin)?.[1] ?? randomId(32) : null;
      const found = await door.ask(pin, mine);
      if (way === "create" && found) return startStatus("Kanał z tym PIN-em już istnieje. Kliknij „Dołącz do kanału” albo wybierz inny PIN.", false);
      if (way === "join" && !found) return startStatus("Nie ma teraz kanału z tym PIN-em. Sprawdź PIN albo utwórz kanał.", false);
      secret = found ?? mine;
    }
    const opened = await openRoom(secret);
    await door.guard(pin, secret, () => [...peers.keys()].filter((sid) => sid < me.sid).length);
    rememberChannel(secret);
    await chat.open(opened);
    room = opened;
  } catch (error) {
    return startStatus(error.message, false);
  }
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
  if (location.hash) history.replaceState(null, "", PAGE); // dawny link z kluczem
  if (window.top !== window || !window.isSecureContext || !navigator.mediaDevices || !window.RTCPeerConnection || !HTMLElement.prototype.showPopover) {
    $("unsupported").textContent = "Ta przeglądarka albo adres nie pozwala na rozmowy. Użyj aktualnego Chrome, Edge, Firefoksa lub Safari i adresu https.";
    $("unsupported").hidden = false;
    for (const button of $("start").querySelectorAll("button")) button.disabled = true;
    return;
  }
  $("name").value = settings.name;
  const last = lastChannel();
  if (last) {
    $("back").hidden = false;
    $("back").textContent = `Wróć na kanał ${last[0]}`;
  }
  if (!navigator.mediaDevices.getDisplayMedia) {
    $("share").disabled = true;
    $("share").title = "Ekran można udostępniać tylko z komputera";
  }
  if (!document.pictureInPictureEnabled) $("pip").hidden = true;

  const clicks = {
    call: enterVoice, cancel: () => leave(), accept: enterVoice, decline, hangup: () => leave(),
    mute: toggleMute, deafen: toggleDeaf, camera: toggleCamera,
    share: openShareDialog, "share-options": openShareDialog, "share-start": startScreen, "share-stop": stopScreen, "share-close": () => $("share-dialog").close(),
    fullscreen: () => (document.fullscreenElement ? document.exitFullscreen() : $("tile-screen").requestFullscreen?.()),
    pip: () => $("remote-screen").requestPictureInPicture().catch(() => toast("Małe okno nie działa w tej przeglądarce.")),
    "toggle-chat": () => openChat(!settings.chatOpen), "close-chat": () => openChat(false),
    "open-settings": openSettings, "mic-test": () => (micTest ? stopMicTest() : startMicTest()),
    "speaker-test": () => effect("test"),
    "talk-key": () => { choosingKey = true; $("talk-key").textContent = "Naciśnij klawisz…"; },
  };
  for (const [id, action] of Object.entries(clicks)) $(id).addEventListener("click", action);
  for (const node of document.querySelectorAll("[data-copy]")) node.addEventListener("click", copyInvitation);
  $("start").addEventListener("submit", enter);
  $("share-dialog").addEventListener("change", changeStream);
  $("settings").addEventListener("change", changeSetting);
  navigator.mediaDevices.addEventListener?.("devicechange", () => devicesChanged().catch(console.warn));
  $("own-avatar").addEventListener("click", () => $("avatar-file").click());
  $("avatar-file").addEventListener("change", ownAvatar);
  $("settings").addEventListener("close", () => { stopMicTest(); choosingKey = false; });
  $("stream-volume").append(volumeControl("Głośność streama", {
    get: () => settings.streamVolume,
    set: (percent) => { save({ streamVolume: percent }); streamOutput.apply(); },
  }));
  new ResizeObserver(arrange).observe($("stage"));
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
