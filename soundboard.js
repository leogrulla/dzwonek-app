// Tablica z dźwiękami: gotowe z sounds.js oraz własne, które trafiają do innych przy pierwszym użyciu.
import { fromBase64Url, randomId, toBase64Url } from "./crypto.js";
import { SOUNDBOARD, context, master } from "./sounds.js";

const RATE = 24_000;
const MAX_SECONDS = 5;
const MAX_OWN = 6;
const PART = 48_000;
const MAX_TEXT = Math.ceil((RATE * MAX_SECONDS * 2 * 4) / 3) + 4;
const STORAGE = "dzwonek-dzwieki";

// tell(link, wiadomość), everyone() -> połączenia, silent() -> czy ogłuszony
export function createSoundboard({ everyone, silent, toast }) {
  const $ = (id) => document.getElementById(id);
  const buffers = new Map(); // odebrane i własne: id -> AudioBuffer
  const arriving = new Map(); // `${id}` -> { link, parts, count }
  let own = [];
  try { own = JSON.parse(localStorage.getItem(STORAGE) ?? "[]").filter(({ id, name, data }) => [id, name, data].every((one) => typeof one === "string")); } catch { /* tryb prywatny */ }

  function decode(data) {
    const bytes = fromBase64Url(data);
    const samples = new Int16Array(bytes.buffer, 0, Math.floor(bytes.length / 2));
    const buffer = context.createBuffer(1, Math.max(1, samples.length), RATE);
    buffer.getChannelData(0).set(Float32Array.from(samples, (value) => value / 32768));
    return buffer;
  }

  function play(id) {
    if (silent()) return;
    const source = context.createBufferSource();
    source.buffer = buffers.get(id);
    source.connect(master);
    source.start();
  }

  function press(name, id) {
    if (id) {
      if (!buffers.has(id)) buffers.set(id, decode(own.find((sound) => sound.id === id).data));
      play(id);
    } else if (!silent()) SOUNDBOARD[name].play();
    for (const link of everyone()) link.tell(id ? { type: "sound", id } : { type: "sound", name });
  }

  function receive(link, message) {
    const { type, id } = message;
    if (type === "sound") {
      if (silent() || Date.now() - (link.lastSound ?? 0) < 250) return;
      link.lastSound = Date.now();
      if (Object.hasOwn(SOUNDBOARD, message.name)) SOUNDBOARD[message.name].play();
      else if (typeof id === "string" && id.length <= 40) buffers.has(id) ? play(id) : request(link, id);
    } else if (type === "want-sound") {
      const sound = own.find((one) => one.id === id);
      if (!sound) return;
      const count = Math.ceil(sound.data.length / PART);
      for (let i = 0; i < count; i++) link.tell({ type: "sound-part", id, i, count, data: sound.data.slice(i * PART, (i + 1) * PART) });
    } else if (type === "sound-part") {
      const waiting = arriving.get(id);
      if (waiting?.link !== link || message.i !== waiting.parts.length || typeof message.data !== "string" || message.data.length > PART) return;
      waiting.parts.push(message.data);
      if (waiting.parts.length * PART > MAX_TEXT + PART) return arriving.delete(id);
      if (waiting.parts.length !== message.count) return;
      arriving.delete(id);
      if (buffers.size >= 60) buffers.delete(buffers.keys().next().value);
      buffers.set(id, decode(waiting.parts.join("")));
      play(id);
    }
  }

  function request(link, id) {
    if (arriving.size >= 10) arriving.clear();
    arriving.set(id, { link, parts: [] });
    link.tell({ type: "want-sound", id });
  }

  async function add({ target }) {
    const [file] = target.files;
    target.value = "";
    if (!file) return;
    if (file.size > 20_000_000) return toast("Ten plik jest za duży. Wybierz krótki dźwięk.");
    try {
      const full = await context.decodeAudioData(await file.arrayBuffer());
      const length = Math.ceil(Math.min(MAX_SECONDS, full.duration) * RATE);
      const studio = new OfflineAudioContext(1, length, RATE);
      const source = studio.createBufferSource();
      source.buffer = full;
      source.connect(studio.destination);
      source.start();
      const samples = (await studio.startRendering()).getChannelData(0);
      const bytes = new Uint8Array(Int16Array.from(samples, (value) => Math.max(-1, Math.min(1, value)) * 32767).buffer);
      own.push({ id: randomId(), name: file.name.replace(/\.[^.]+$/, "").slice(0, 24) || "Dźwięk", data: toBase64Url(bytes) });
      if (full.duration > MAX_SECONDS) toast("Dodane. Zostało pierwsze 5 sekund.");
    } catch {
      return toast("Nie umiem odtworzyć tego pliku. Spróbuj MP3 albo WAV.");
    }
    store();
  }

  function store() {
    try { localStorage.setItem(STORAGE, JSON.stringify(own)); } catch { toast("Brak miejsca w przeglądarce, więc dźwięk zniknie po odświeżeniu."); }
    draw();
  }

  function key(picture, label, action) {
    const node = document.createElement("button");
    const symbol = document.createElement("span");
    const text = document.createElement("b");
    symbol.textContent = picture;
    text.textContent = label;
    node.type = "button";
    node.append(symbol, text);
    node.addEventListener("click", action);
    return node;
  }

  function draw() {
    $("sound-keys").replaceChildren(...Object.entries(SOUNDBOARD).map(([name, { icon, label }]) => key(icon, label, () => press(name))));
    $("own-sounds").replaceChildren(...own.map(({ id, name }) => {
      const box = document.createElement("div");
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "×";
      remove.className = "remove";
      remove.setAttribute("aria-label", `Usuń dźwięk: ${name}`);
      remove.addEventListener("click", () => { own = own.filter((sound) => sound.id !== id); store(); });
      box.append(key("🎵", name, () => press(null, id)), remove);
      return box;
    }));
    $("add-sound").hidden = own.length >= MAX_OWN;
  }

  $("add-sound").addEventListener("click", () => $("sound-file").click());
  $("sound-file").addEventListener("change", add);
  draw();
  return { receive };
}
