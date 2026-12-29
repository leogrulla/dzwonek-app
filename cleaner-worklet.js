// Odejmuje od dźwięku komputera to, co zagrał sam Dzwonek. Wejście 0: dźwięk Dzwonka, wejście 1: dźwięk komputera.
const SIZE = 65536; // ponad sekunda historii
const MASK = SIZE - 1;
const CHUNK = 4096;
const MAX_DELAY = 24576;

registerProcessor("cleaner", class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.own = [new Float32Array(SIZE), new Float32Array(SIZE)];
    this.all = new Float32Array(SIZE);
    this.time = SIZE; // numer następnej próbki
    this.fit = null; // { delay, taps }: jak odnaleźć dźwięk Dzwonka w dźwięku komputera
    this.askAt = 0;
    this.loud = this.match = this.power = this.lastAll = this.lastGuess = 0;
    this.port.onmessage = ({ data }) => {
      this.fit = data;
      this.match = this.power = 0;
      this.voiced = this.longMatch = this.longPower = 0;
    };
    this.voiced = this.longMatch = this.longPower = 0; // dłuższy pomiar głośności do dostrajania
  }

  process([own, all], [out]) {
    const { time, fit } = this;
    const length = out[0].length;
    for (let i = 0; i < length; i++) {
      const at = (time + i) & MASK;
      const left = own[0]?.[i] ?? 0;
      const right = own[1]?.[i] ?? left;
      this.own[0][at] = left;
      this.own[1][at] = right;
      this.loud += (left * left - this.loud) / CHUNK;
      const heard = [all[0]?.[i] ?? 0, all[1]?.[i] ?? all[0]?.[i] ?? 0];
      const mixed = heard[0] + heard[1];
      this.all[at] = mixed;
      let guess = 0;
      for (let side = 0; side < 2; side++) {
        let echo = 0;
        if (fit) for (let k = 0; k < fit.taps.length; k++) echo += fit.taps[k] * this.own[side][(at - fit.delay - k) & MASK];
        guess += echo;
        out[side][i] = heard[side] - echo;
      }
      // Porównujemy różnice kolejnych próbek, bo wtedy basy z gry mniej przeszkadzają.
      const a = mixed - this.lastAll;
      const b = guess - this.lastGuess;
      this.lastAll = mixed;
      this.lastGuess = guess;
      this.match += (a * b - this.match) / 3000;
      this.power += (b * b - this.power) / 3000;
      this.longMatch += a * b;
      this.longPower += b * b;
    }
    this.time += length;
    // Opóźnienie potrafi przeskoczyć, gdy komputer się zatnie. Wtedy, albo gdy go jeszcze nie znamy, szukamy.
    const ratio = this.power > 1e-10 ? this.match / this.power : 1;
    if (fit && this.loud > 1e-7) this.voiced += length;
    if (this.voiced > sampleRate) {
      const exact = this.longMatch / this.longPower;
      if (exact > 0.7 && exact < 1.4) {
        fit.taps = fit.taps.map((tap) => tap * exact);
        if (fit.taps.length === 1 && Math.abs(fit.taps[0] - 1) < 0.05) fit.taps[0] = 1;
      }
      this.voiced = this.longMatch = this.longPower = 0;
    }
    if (this.loud > 1e-7 && this.time > this.askAt && (!fit || ratio < 0.7 || ratio > 1.4)) {
      this.askAt = this.time + sampleRate * 0.12;
      const from = this.time - CHUNK - MAX_DELAY;
      const reference = new Float32Array(CHUNK + MAX_DELAY);
      for (let i = 0; i < reference.length; i++) reference[i] = this.own[0][(from + i) & MASK] + this.own[1][(from + i) & MASK];
      const sound = new Float32Array(CHUNK);
      for (let i = 0; i < CHUNK; i++) sound[i] = this.all[(this.time - CHUNK + i) & MASK];
      this.port.postMessage({ reference, sound, ratio }, [reference.buffer, sound.buffer]);
    }
    return true;
  }
});
