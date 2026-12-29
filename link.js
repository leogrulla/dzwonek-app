// Jedno bezpośrednie, zaszyfrowane połączenie z jedną osobą. Rozmowa w grupie to osobny Link do każdego.
import { commitment, fingerprint, randomId, safetyCode } from "./crypto.js";

// Serwer STUN mówi przeglądarce, jaki ma adres w internecie. Nie widzi rozmowy.
const ICE_SERVERS = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];
const CONNECT_SECONDS = 30;
const REPEAT_SECONDS = 4;
// Stałe tory: głos, obraz ekranu, dźwięk ekranu, kamera. Włączanie ich nie wymaga ponownego uzgadniania.
const TRACKS = ["audio", "video", "audio", "video"];

// Domyślnie przeglądarki ściskają dźwięk do mono jak telefon. Dźwięk ekranu ma być stereo i w dobrej jakości.
function withStereoStream(description) {
  const parts = description.sdp.split(/(?=^m=)/m);
  parts[3] = parts[3]?.replace(/^(a=fmtp:\d+ .*useinbandfec=1.*?)\r$/m, "$1;stereo=1;sprop-stereo=1;maxaveragebitrate=256000\r");
  return { type: description.type, sdp: parts.join("") };
}

export class Link {
  // on: { send(type, body), ready(), state(name), track(index, track), control(message), file(data), closed(powód) }
  constructor(key, caller, on) {
    Object.assign(this, { key, caller, on, nonce: randomId(), candidates: [], inbox: [], timers: {}, remote: {}, fileQueue: Promise.resolve(), tracks: [] });
    this.ended = new Promise((resolve) => (this.end = resolve));
    this.queue = Promise.resolve();
    this.timers.connect = setTimeout(() => this.close(this.pc?.connectionState === "connected" ? "unconfirmed" : "blocked"), CONNECT_SECONDS * 1000);
    if (caller) this.run(() => this.start());
  }

  // Po zamknięciu połączenia Chrome nigdy nie kończy rozpoczętych operacji WebRTC, więc nie wolno na nie czekać.
  run(work) {
    this.queue = this.queue.then(() => !this.closed && Promise.race([work(), this.ended])).catch((error) => console.warn("Pominięta wiadomość:", error));
  }

  receive(message) {
    if (["offer", "answer", "reveal", "ice"].includes(message.type)) this.run(() => this[message.type](message));
  }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    this.end();
    for (const timer of Object.values(this.timers)) { clearTimeout(timer); clearInterval(timer); }
    this.pc?.close();
    this.on.closed(reason);
  }

  get connected() {
    return Boolean(this.code) && this.pc?.connectionState === "connected";
  }

  tell(message) {
    if (this.code && this.control?.readyState === "open") this.control.send(JSON.stringify(message));
  }

  open() {
    const pc = (this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, bundlePolicy: "max-bundle" }));
    pc.onicecandidate = ({ candidate }) => candidate && !this.closed && this.on.send("ice", { candidate: candidate.toJSON() });
    pc.ontrack = ({ track, transceiver }) => {
      this.tracks[Number(transceiver.mid)] = track;
      if (!this.closed) this.on.track(Number(transceiver.mid), track);
    };
    pc.onconnectionstatechange = () => !this.closed && this.connection();
    // Kanały danych biegną tym samym zaszyfrowanym połączeniem co głos.
    this.control = pc.createDataChannel("control", { negotiated: true, id: 0 });
    this.control.onopen = () => this.code && this.on.state("open");
    this.control.onmessage = ({ data }) => {
      if (this.closed) return;
      if (this.code) this.on.control(JSON.parse(data));
      else if (this.inbox.length < 100) this.inbox.push(data);
    };
    // Zamyka się od razu, gdy druga strona się rozłączy, także przy niedziałających skrzynkach.
    this.control.onclose = () => this.close("left");
    this.files = pc.createDataChannel("files", { negotiated: true, id: 1 });
    this.files.binaryType = "arraybuffer";
    this.files.bufferedAmountLowThreshold = 1_000_000;
    this.files.onmessage = ({ data }) => !this.closed && this.code && this.on.file(data);
  }

  adoptTracks() {
    [this.voice, this.screenVideo, this.screenSound, this.cameraVideo] = this.pc.getTransceivers();
    const codecs = RTCRtpReceiver.getCapabilities?.("video")?.codecs;
    if (!codecs || !this.screenVideo.setCodecPreferences) return;
    // H.264 pierwszy, bo karty graficzne kodują go sprzętowo. Pozostałe liczy procesor i 4K nie nadąża.
    const order = ["video/H264", "video/VP9", "video/VP8", "video/AV1"];
    const rank = (codec) => (order.indexOf(codec.mimeType) + order.length + 1) % (order.length + 1);
    for (const transceiver of [this.screenVideo, this.cameraVideo]) transceiver.setCodecPreferences([...codecs].sort((a, b) => rank(a) - rank(b)));
  }

  /* ---------- uzgadnianie: oferta z zobowiązaniem, odpowiedź, ujawnienie liczby, kod ---------- */

  async start() {
    this.open();
    for (const kind of TRACKS) this.pc.addTransceiver(kind, { direction: "sendrecv" });
    this.adoptTracks();
    await this.sendOffer();
    // Skrzynki mogą zgubić wiadomość, więc powtarzamy ją do skutku.
    this.timers.repeat = setInterval(() => (this.code ? clearInterval(this.timers.repeat) : this.on.send("offer", this.lastOffer)), REPEAT_SECONDS * 1000);
  }

  async sendOffer(options) {
    await this.pc.setLocalDescription(withStereoStream(await this.pc.createOffer(options)));
    const { sdp } = this.pc.localDescription;
    this.callerPrint = fingerprint(sdp);
    this.lastOffer = { sdp, commit: await commitment(this.nonce, this.callerPrint) };
    if (!this.closed) this.on.send("offer", this.lastOffer);
  }

  async setRemote(type, sdp) {
    const print = fingerprint(sdp);
    if (this.remotePrint && this.remotePrint !== print) throw new Error("Zmieniony certyfikat");
    this.remotePrint = print;
    await this.pc.setRemoteDescription({ type, sdp });
    for (const candidate of this.candidates.splice(0)) await this.pc.addIceCandidate(candidate).catch(() => {});
  }

  async offer(message) {
    if (this.caller) return;
    if (message.sdp === this.seenOffer) return void (this.lastAnswer && this.on.send("answer", this.lastAnswer));
    const first = !this.pc;
    if (first) {
      this.open();
      this.commit = message.commit;
    }
    this.lastAnswer = null;
    this.seenOffer = message.sdp;
    await this.setRemote("offer", message.sdp);
    if (first) {
      this.adoptTracks();
      for (const transceiver of this.pc.getTransceivers()) transceiver.direction = "sendrecv";
    }
    await this.pc.setLocalDescription(withStereoStream(await this.pc.createAnswer()));
    if (this.closed) return;
    const { sdp } = this.pc.localDescription;
    this.calleePrint = fingerprint(sdp);
    this.lastAnswer = { sdp, nonce: this.nonce };
    this.on.send("answer", this.lastAnswer);
    if (first) this.timers.repeat = setInterval(() => (this.code ? clearInterval(this.timers.repeat) : this.on.send("answer", this.lastAnswer)), REPEAT_SECONDS * 1000);
  }

  async answer(message) {
    if (!this.caller || !this.pc) return;
    if (this.pc.signalingState === "have-local-offer") await this.setRemote("answer", message.sdp);
    else if (!this.code) return;
    this.on.send("reveal", { nonce: this.nonce });
    // Liczbę ujawniamy tylko raz na połączenie, więc kod liczy się z pierwszej odpowiedzi.
    if (!this.code) await this.showCode({ callerPrint: this.callerPrint, calleePrint: this.remotePrint, callerNonce: this.nonce, calleeNonce: message.nonce });
  }

  async reveal(message) {
    if (this.caller || !this.calleePrint || this.code) return;
    if ((await commitment(message.nonce, this.remotePrint)) !== this.commit) return this.close("tampered");
    await this.showCode({ callerPrint: this.remotePrint, calleePrint: this.calleePrint, callerNonce: message.nonce, calleeNonce: this.nonce });
  }

  async ice(message) {
    if (this.pc?.remoteDescription) await this.pc.addIceCandidate(message.candidate);
    else if (this.candidates.length < 100) this.candidates.push(message.candidate);
  }

  async showCode(parts) {
    const code = await safetyCode(parts);
    if (this.closed) return;
    this.code = code;
    // Dopiero teraz wolno podłączyć mikrofon: nikt nie może słuchać, zanim obie osoby zobaczą kod.
    await this.on.ready();
    if (this.closed) return;
    for (const data of this.inbox.splice(0)) this.on.control(JSON.parse(data));
    if (this.control.readyState === "open") this.on.state("open");
    this.connection();
  }

  connection() {
    const { timers, pc } = this;
    if (pc.connectionState === "connected") {
      if (!this.code) return;
      clearTimeout(timers.connect);
      clearTimeout(timers.restart);
      clearTimeout(timers.lost);
      timers.lost = null;
      this.since ??= Date.now();
      this.weak = false;
      this.on.state("connected");
    } else if (["disconnected", "failed"].includes(pc.connectionState) && this.since) {
      this.weak = true;
      this.on.state("weak");
      timers.lost ??= setTimeout(() => this.close("lost"), CONNECT_SECONDS * 1000);
      if (!this.caller) return;
      clearTimeout(timers.restart);
      timers.restart = setTimeout(() => this.run(() => this.sendOffer({ iceRestart: true })), 2000);
    }
  }
}
