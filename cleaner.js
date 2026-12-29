// Czyści dźwięk komputera z głosów znajomych, żeby nikt nie słyszał w streamie sam siebie.
// Chrome ma do tego opcję restrictOwnAudio, ale np. na Windows 10 ją przyjmuje i nic nie robi. Dlatego liczymy to sami:
// wiemy dokładnie, co gra Dzwonek, więc wystarczy znaleźć opóźnienie i odjąć.
import { context, speaker } from "./sounds.js";

const SIZE = 32768;
const TAPS = 32;
let loading;

// Szybka transformata Fouriera w miejscu.
function fft(re, im, inverse) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2;
    const angle = ((inverse ? 2 : -2) * Math.PI) / size;
    for (let k = 0; k < half; k++) {
      const c = Math.cos(angle * k), s = Math.sin(angle * k);
      for (let a = k; a < n; a += size) {
        const b = a + half;
        const x = re[b] * c - im[b] * s, y = re[b] * s + im[b] * c;
        re[b] = re[a] - x; im[b] = im[a] - y;
        re[a] += x; im[a] += y;
      }
    }
  }
}

const difference = (samples) => Float64Array.from(samples, (value, i) => (i ? value - samples[i - 1] : 0));

// Zwraca { delay, taps } albo null, gdy dźwięku Dzwonka tam nie słychać.
export function findEcho(reference, sound) {
  const own = difference(reference);
  const all = difference(sound);
  const longest = own.length - all.length;
  const re = new Float64Array(SIZE), im = new Float64Array(SIZE), re2 = new Float64Array(SIZE), im2 = new Float64Array(SIZE);
  re.set(own);
  re2.set(all);
  fft(re, im);
  fft(re2, im2);
  for (let i = 0; i < SIZE; i++) [re[i], im[i]] = [re[i] * re2[i] + im[i] * im2[i], im[i] * re2[i] - re[i] * im2[i]];
  fft(re, im, true);
  // Energia dźwięku Dzwonka w każdym możliwym miejscu, żeby głośny fragment nie wygrywał tylko dlatego, że jest głośny.
  const energy = new Float64Array(longest + 1);
  for (let i = 0; i < all.length; i++) energy[0] += own[i] ** 2;
  for (let i = 1; i <= longest; i++) energy[i] = energy[i - 1] - own[i - 1] ** 2 + own[i + all.length - 1] ** 2;
  const floor = Math.max(...energy) * 0.001 + 1e-12;
  const score = energy.map((value, i) => re[i] / SIZE / Math.sqrt(Math.max(value, floor)));
  let best = 0, sum = 0;
  for (let i = 0; i <= longest; i++) {
    sum += score[i] ** 2;
    if (score[i] > score[best]) best = i;
  }
  // Prawdziwe trafienie mocno wystaje ponad przypadkowe podobieństwa albo tłumaczy większość tego, co słychać
  // (np. przy jednostajnym piśnięciu pasuje wiele miejsc naraz).
  const total = all.reduce((sum, value) => sum + value * value, 0);
  if (!sum || (score[best] < 7 * Math.sqrt(sum / (longest + 1)) && score[best] < 0.7 * Math.sqrt(total))) return null;
  const delay = longest - best;

  const fitted = (first, count) => {
    const at = (k, i) => own[longest + i - first - k] ?? 0;
    const matrix = Array.from({ length: count }, () => new Float64Array(count + 1));
    for (let a = 0; a < count; a++) {
      for (let b = a; b < count; b++) {
        let total = 0;
        for (let i = 1; i < all.length; i++) total += at(a, i) * at(b, i);
        matrix[a][b] = matrix[b][a] = total;
      }
      for (let i = 1; i < all.length; i++) matrix[a][count] += at(a, i) * all[i];
    }
    const taps = solve(matrix);
    let left = 0;
    for (let i = 1; i < all.length; i++) left += (all[i] - taps.reduce((total, tap, k) => total + tap * at(k, i), 0)) ** 2;
    return { delay: first, taps, left };
  };
  // Zwykle to dokładna kopia, więc wystarcza jeden współczynnik. Inna częstotliwość próbkowania wymaga filtra.
  const simple = fitted(delay, 1);
  // Przy głośnej grze pomiar jest niedokładny, więc zaczynamy od 1, a cleaner-worklet.js go dostraja.
  if (Math.abs(simple.taps[0] - 1) < 0.4) simple.taps[0] = 1;
  const full = delay >= TAPS / 2 ? fitted(delay - TAPS / 2, TAPS) : simple;
  const { taps, delay: first } = simple.left <= full.left * 1.1 ? simple : full;
  return { delay: first, taps: [...taps] };
}

function solve(rows) {
  const n = rows.length;
  const ridge = rows[0][0] * 1e-6 + 1e-12;
  for (let i = 0; i < n; i++) rows[i][i] += ridge;
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const factor = rows[j][i] / rows[i][i];
    for (let k = i; k <= n; k++) rows[j][k] -= factor * rows[i][k];
  }
  const result = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let value = rows[i][n];
    for (let k = i + 1; k < n; k++) value -= rows[i][k] * result[k];
    result[i] = value / rows[i][i];
  }
  return result;
}

// Przyjmuje ścieżkę z dźwiękiem komputera, a oddaje { track, stop } z oczyszczoną.
// Wszystko, co gra Dzwonek, musi w tym czasie iść przez `speaker`.
export async function cleanSound(track) {
  await (loading ??= context.audioWorklet.addModule("cleaner-worklet.js").catch((error) => { loading = null; throw error; }));
  const node = new AudioWorkletNode(context, "cleaner", { numberOfInputs: 2, outputChannelCount: [2], channelCount: 2, channelCountMode: "explicit" });
  const source = context.createMediaStreamSource(new MediaStream([track]));
  const output = context.createMediaStreamDestination();
  let fit = null;
  let misses = 0;
  node.port.onmessage = ({ data }) => {
    const found = findEcho(data.reference, data.sound);
    // Pojedyncze nieudane szukanie, np. przy głośnej grze, nie kasuje dobrego opóźnienia.
    misses = found ? 0 : misses + 1;
    if (found) fit = found;
    else if (fit && misses >= 8 && data.ratio < 0.3) fit = null;
    else return;
    node.port.postMessage(fit);
  };
  speaker.connect(node, 0, 0);
  source.connect(node, 0, 1);
  node.connect(output);
  await probe();
  return {
    track: output.stream.getAudioTracks()[0],
    stop() {
      speaker.disconnect(node);
      source.disconnect();
      node.disconnect();
      node.port.onmessage = null;
    },
  };
}

// Cichy szum na start: dzięki niemu znamy opóźnienie, zanim ktokolwiek się odezwie.
async function probe() {
  const buffer = context.createBuffer(1, Math.round(context.sampleRate * 0.5), context.sampleRate);
  const samples = buffer.getChannelData(0);
  for (let i = 0; i < samples.length; i++) samples[i] = (Math.random() * 2 - 1) * 0.012;
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(speaker);
  source.start();
  await new Promise((resolve) => setTimeout(resolve, 900));
}
