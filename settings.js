// Ustawienia zapamiętywane tylko w tej przeglądarce.
const DEFAULTS = {
  name: "", color: Math.floor(Math.random() * 8), // losowy na start, żeby dwie osoby zwykle różniły się kolorem
  micId: "", speakerId: "", cameraId: "",
  echo: true, noise: true, gain: true,
  pushToTalk: false, talkKey: "Backquote",
  sounds: true, voiceVolume: 100, streamVolume: 100,
  resolution: "2160", fps: "60", priority: "motion",
  chatOpen: true,
};

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem("dzwonek") ?? "{}");
    return Object.fromEntries(Object.entries(DEFAULTS).map(([key, value]) => [key, typeof saved[key] === typeof value ? saved[key] : value]));
  } catch {
    return { ...DEFAULTS };
  }
}

export const settings = load();

export function save(changes) {
  Object.assign(settings, changes);
  try { localStorage.setItem("dzwonek", JSON.stringify(settings)); } catch { /* tryb prywatny */ }
}

export const COLORS = ["#e8a33d", "#e26d5c", "#d46fa8", "#9a7fe0", "#5f8fe8", "#3da9b8", "#46a86b", "#8a94a3"];

export function paintAvatar(node, name, color) {
  node.textContent = [...(name || "?").trim()][0]?.toUpperCase() ?? "?";
  node.style.setProperty("--avatar", COLORS[color] ?? COLORS[0]);
}
