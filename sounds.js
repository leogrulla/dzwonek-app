// Wszystkie dźwięki są tworzone w przeglądarce, bez plików.
import { settings } from "./settings.js";

export const context = new AudioContext();
const master = context.createGain();
master.gain.value = 0.5;
master.connect(context.destination);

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
  stream: () => { tone(587, 0, 0.12); tone(740, 0.08, 0.12); tone(988, 0.16, 0.22); },
};

export const effect = (name) => settings.sounds && effects[name]();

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

export const SOUNDBOARD = {
  horn: { icon: "📯", label: "Trąbka", play: () => [0, 0.22, 0.38].forEach((start, i) => [466, 587, 698].forEach((f) => tone(f, start, i === 2 ? 0.9 : 0.16, { type: "sawtooth", volume: 0.14 }))) },
  drums: { icon: "🥁", label: "Ba-dum-tss", play: () => { tone(180, 0, 0.18, { slideTo: 70, volume: 0.7 }); tone(140, 0.22, 0.2, { slideTo: 55, volume: 0.7 }); noise(0.5, 0.9, 7000, 0.6); } },
  sad: { icon: "😢", label: "Porażka", play: () => [392, 370, 349, 330].forEach((f, i) => tone(f, i * 0.32, i === 3 ? 1.1 : 0.3, { type: "sawtooth", volume: 0.16, slideTo: i === 3 ? 262 : f * 0.98 })) },
  win: { icon: "🎉", label: "Wygrana", play: () => [523, 659, 784, 1047].forEach((f, i) => tone(f, i * 0.11, i === 3 ? 0.7 : 0.14, { type: "square", volume: 0.12 })) },
  coin: { icon: "💰", label: "Moneta", play: () => { tone(988, 0, 0.09, { type: "square", volume: 0.13 }); tone(1319, 0.08, 0.5, { type: "square", volume: 0.13 }); } },
  laser: { icon: "🔫", label: "Laser", play: () => [0, 0.16, 0.32].forEach((start) => tone(1800, start, 0.15, { type: "sawtooth", slideTo: 120, volume: 0.16 })) },
  clap: { icon: "👏", label: "Brawa", play: () => { for (let i = 0; i < 28; i++) noise(i * 0.06 + Math.random() * 0.05, 0.07, 1200 + Math.random() * 1200, 0.5); } },
  bell: { icon: "🔔", label: "Dzwonek", play: () => [880, 1760, 2637].forEach((f, i) => tone(f, 0, 1.8 - i * 0.4, { volume: 0.25 / (i + 1) })) },
};
