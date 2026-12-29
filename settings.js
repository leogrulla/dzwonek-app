// Ustawienia zapamiętywane tylko w tej przeglądarce.
import { randomId } from "./crypto.js";

const DEFAULTS = {
  name: "",
  person: randomId(), // stały numer osoby: po nim rozpoznajemy autora wiadomości i pamiętamy głośność
  // Losowe na start, żeby dwie osoby zwykle się różniły. Awatar -1 to własny obrazek zapisany w `image`.
  color: Math.floor(Math.random() * 8), avatar: Math.floor(Math.random() * 8), image: "", imageId: "",
  micId: "", speakerId: "", cameraId: "", labels: {},
  echo: true, noise: true, gain: true,
  pushToTalk: false, talkKey: "Backquote",
  sounds: true, volumes: {}, streamVolume: 100,
  resolution: "2160", fps: "60", priority: "motion",
  chatOpen: true,
};

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem("dzwonek") ?? "{}");
    return Object.fromEntries(Object.entries(DEFAULTS).map(([key, value]) => [key, saved[key] !== null && typeof saved[key] === typeof value ? saved[key] : value]));
  } catch {
    return { ...DEFAULTS };
  }
}

export const settings = load();

export function save(changes) {
  Object.assign(settings, changes);
  try { localStorage.setItem("dzwonek", JSON.stringify(settings)); } catch { /* tryb prywatny */ }
}

export const COLORS = ["#5cc8ff", "#3b8cff", "#4be1e0", "#8fb0ff", "#c3e4ff", "#ffd24a", "#ff8f6b", "#7ee2a8"];
export const AVATARS = [["pierog", "Pieróg"], ["ogor", "Ogór"], ["golab", "Gołąb"], ["skarpeta", "Skarpeta"], ["szop", "Szop"], ["kaktus", "Kaktus"], ["czajnik", "Czajnik"], ["tost", "Tost"]];

export function paintAvatar(node, { color, avatar, image }) {
  const source = avatar === -1 && image ? image : `avatars/${(AVATARS[avatar] ?? AVATARS[0])[0]}.svg`;
  node.style.setProperty("--avatar", COLORS[color] ?? COLORS[0]);
  if (node.firstChild?.src === new URL(source, document.baseURI).href) return;
  const picture = new Image();
  picture.src = source;
  picture.alt = "";
  picture.draggable = false;
  node.replaceChildren(picture);
}

export function icon(name, label) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  svg.setAttribute("class", "icon");
  if (label) {
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", label);
  } else svg.setAttribute("aria-hidden", "true");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}
