// Wszystkie dźwięki są tworzone w przeglądarce, bez plików.
import { settings } from "./settings.js";

export const context = new AudioContext();
export const master = context.createGain();
master.gain.value = 0.5;
// Wspólne wyjście: wszystko, co gra Dzwonek przez Web Audio. Stream z dźwiękiem komputera odejmuje to od siebie.
export const speaker = context.createGain();
speaker.connect(context.destination);
master.connect(speaker);

export const unlock = () => context.resume();

function tone(frequency, start, length, { type = "sine", volume = 0.3, slideTo } = {}) {
  const at = context.currentTime + start;
  const source = context.createOscillator();
  const gain = context.createGain();
  source.type = type;
  source.frequency.setValueAtTime(frequency, at);
  if (slideTo) source.frequency.exponentialRampToValueAtTime(slideTo, at + length);
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(volume, at + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.001, at + length);
  source.connect(gain).connect(master);
  source.start(at);
  source.stop(at + length);
}

function noise(start, length, frequency, volume = 0.4) {
  const at = context.currentTime + start;
  const buffer = context.createBuffer(1, Math.ceil(context.sampleRate * length), context.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / data.length) ** 2;
  const source = context.createBufferSource();
  const filter = context.createBiquadFilter();
  const gain = context.createGain();
  source.buffer = buffer;
  filter.type = "bandpass";
  filter.frequency.value = frequency;
  gain.gain.value = volume;
  source.connect(filter).connect(gain).connect(master);
  source.start(at);
}

const effects = {
  join: () => { tone(523, 0, 0.18); tone(784, 0.1, 0.25); },
  leave: () => { tone(523, 0, 0.18); tone(349, 0.1, 0.25); },
  off: () => tone(440, 0, 0.12, { slideTo: 300 }),
  on: () => tone(330, 0, 0.12, { slideTo: 480 }),
  message: () => { tone(880, 0, 0.09, { volume: 0.18 }); tone(1175, 0.07, 0.12, { volume: 0.18 }); },
  test: () => { tone(392, 0, 0.3, { volume: 0.5 }); tone(523, 0.25, 0.3, { volume: 0.5 }); tone(659, 0.5, 0.5, { volume: 0.5 }); },
  stream: () => { tone(587, 0, 0.12); tone(740, 0.08, 0.12); tone(988, 0.16, 0.22); },
};

export const effect = (name) => (settings.sounds || name === "test") && effects[name]();

let ringTimer;
export function ring(kind) {
  stopRinging();
  const play = () => {
    if (kind === "outgoing") return tone(425, 0, 1, { volume: 0.25 });
    for (let i = 0; i < 6; i++) tone(i % 2 ? 660 : 880, i * 0.16, 0.16, { volume: 0.4 });
    navigator.vibrate?.(600);
  };
  play();
  ringTimer = setInterval(play, 3000);
}
export const stopRinging = () => clearInterval(ringTimer);

// Śpiewający syntezator: brzęczenie jak struny głosowe przepuszczone przez dwa filtry, które robią z niego samogłoskę.
function voice(start, length, from, to, vowels, volume = 0.9) {
  const at = context.currentTime + start;
  const source = context.createOscillator();
  const gain = context.createGain();
  source.type = "sawtooth";
  source.frequency.setValueAtTime(from, at);
  source.frequency.exponentialRampToValueAtTime(to, at + length);
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(volume, at + 0.03);
  gain.gain.setValueAtTime(volume, at + length * 0.55);
  gain.gain.exponentialRampToValueAtTime(0.001, at + length);
  for (const band of [0, 1]) {
    const filter = context.createBiquadFilter();
    filter.type = "bandpass";
    filter.Q.value = 6;
    vowels.forEach((vowel, i) => filter.frequency[i ? "linearRampToValueAtTime" : "setValueAtTime"](vowel[band], at + (length * i) / Math.max(1, vowels.length - 1)));
    source.connect(filter).connect(gain);
  }
  gain.connect(master);
  source.start(at);
  source.stop(at + length);
}

const chord = (notes, start, length, options) => notes.forEach((note) => tone(note, start, length, options));

export const SOUNDBOARD = {
  bruh: { icon: "🗿", label: "Bruh", play: () => { noise(0, 0.05, 300, 0.8); voice(0.02, 0.75, 125, 68, [[320, 1000], [640, 1150], [560, 1050]]); } },
  boom: { icon: "💥", label: "Boom", play: () => { tone(120, 0, 1.6, { slideTo: 32, volume: 0.9 }); noise(0, 0.25, 160, 1); chord([55, 82.5], 0.03, 1.8, { type: "triangle", volume: 0.3 }); } },
  sus: { icon: "🤨", label: "Sus", play: () => { chord([146.8, 207.7], 0, 0.4, { type: "sawtooth", volume: 0.14 }); chord([138.6, 196, 277.2], 0.45, 1.3, { type: "sawtooth", volume: 0.14 }); } },
  nah: { icon: "🙅", label: "Nah", play: () => { voice(0, 0.22, 170, 190, [[300, 900], [750, 1300]]); voice(0.27, 0.6, 175, 95, [[300, 900], [800, 1300], [700, 1200]]); } },
  yeet: { icon: "🚀", label: "Yeet", play: () => { voice(0, 0.5, 190, 480, [[300, 2200], [320, 2400]]); noise(0.35, 0.6, 2600, 0.7); tone(400, 0.4, 0.7, { slideTo: 1900, volume: 0.15 }); } },
  cringe: { icon: "😬", label: "Cringe", play: () => { tone(900, 0, 0.12, { type: "sawtooth", slideTo: 2400, volume: 0.2 }); tone(2300, 0.12, 0.28, { type: "sawtooth", slideTo: 220, volume: 0.2 }); noise(0.05, 0.35, 3200, 0.7); } },
  aura: { icon: "✨", label: "+1000 aury", play: () => [220, 277.2, 329.6, 415.3, 554.4, 659.3].forEach((note, i) => tone(note, i * 0.09, 1.9 - i * 0.12, { type: "triangle", volume: 0.2 })) },
  minus: { icon: "📉", label: "-1000 aury", play: () => [494, 440, 370, 311, 247].forEach((note, i) => tone(note, i * 0.13, i === 4 ? 1.1 : 0.16, { type: "square", slideTo: i === 4 ? 98 : note * 0.94, volume: 0.13 })) },
  rizz: { icon: "😏", label: "Rizz", play: () => [[233, 0], [277, 0.16], [349, 0.32], [415, 0.55], [392, 0.72], [311, 1]].forEach(([note, at], i) => { tone(note, at, i === 5 ? 0.9 : 0.24, { type: "sawtooth", slideTo: note * 1.03, volume: 0.13 }); tone(note / 2, at, 0.3, { type: "triangle", volume: 0.15 }); }) },
  cooked: { icon: "🍳", label: "Cooked", play: () => { for (let i = 0; i < 34; i++) noise(i * 0.035 + Math.random() * 0.03, 0.06, 4200 + Math.random() * 3500, 0.45); [0, 0.14].forEach((at) => tone(2093, 1.2 + at, 0.9, { volume: 0.25 })); } },
  win: { icon: "🏆", label: "W", play: () => { [392, 494, 440, 587].forEach((note, i) => chord([note, note * 1.26], i * 0.12, i === 3 ? 0.9 : 0.1, { type: "square", volume: 0.09 })); noise(0.36, 0.7, 6500, 0.4); } },
  honk: { icon: "🤡", label: "Honk", play: () => [0, 0.28].forEach((at) => { voice(at, 0.2, 330, 250, [[600, 1500], [420, 1200]]); tone(330, at, 0.18, { type: "square", slideTo: 240, volume: 0.1 }); }) },
};
