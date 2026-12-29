// Minimalny klient MQTT 3.1.1 przez WebSocket: dołącz do tematu, wysyłaj, odbieraj.
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function text(value) {
  const bytes = encoder.encode(value);
  return [bytes.length >> 8, bytes.length & 255, ...bytes];
}

function packet(header, body) {
  const size = [];
  let rest = body.length;
  do {
    const byte = rest % 128;
    rest = Math.floor(rest / 128);
    size.push(rest ? byte | 128 : byte);
  } while (rest);
  return Uint8Array.from([header, ...size, ...body]);
}

// Zwraca [pakiet, reszta bufora] albo null, gdy pakiet jeszcze nie doszedł w całości.
function nextPacket(buffer) {
  let size = 0;
  for (let i = 1; i < 5; i++) {
    if (i >= buffer.length) return null;
    size += (buffer[i] & 127) * 128 ** (i - 1);
    if (buffer[i] < 128) {
      const end = i + 1 + size;
      return buffer.length < end ? null : [{ type: buffer[0] >> 4, flags: buffer[0] & 15, body: buffer.subarray(i + 1, end) }, buffer.slice(end)];
    }
  }
  throw new Error("Nieprawidłowy pakiet");
}

export class Mailbox {
  constructor(url, topic, clientId, { onOpen, onMessage, onState }) {
    Object.assign(this, { url, topic, clientId, onOpen, onMessage, onState, ready: false, delay: 1000 });
    this.connect();
  }

  connect() {
    const socket = new WebSocket(this.url, "mqtt");
    let buffer = new Uint8Array();
    let ping;
    const slow = setTimeout(() => socket.close(), 20_000);
    this.socket = socket;
    socket.binaryType = "arraybuffer";
    socket.onopen = () => socket.send(packet(0x10, [...text("MQTT"), 4, 2, 0, 60, ...text(this.clientId)]));
    socket.onmessage = ({ data }) => {
      const incoming = new Uint8Array(data);
      const joined = new Uint8Array(buffer.length + incoming.length);
      joined.set(buffer);
      joined.set(incoming, buffer.length);
      buffer = joined;
      try {
        if (buffer.length > 262_144) throw new Error("Za duża wiadomość");
        for (let found; (found = nextPacket(buffer)); ) {
          buffer = found[1];
          this.handle(found[0], socket);
        }
      } catch {
        socket.close();
      }
      if (this.ready && !ping) {
        clearTimeout(slow);
        ping = setInterval(() => socket.readyState === WebSocket.OPEN && socket.send(packet(0xc0, [])), 25_000);
      }
    };
    socket.onclose = () => {
      clearTimeout(slow);
      clearInterval(ping);
      this.ready = false;
      this.onState();
      setTimeout(() => this.connect(), this.delay);
      this.delay = Math.min(this.delay * 2, 30_000);
    };
  }

  handle({ type, flags, body }, socket) {
    if (type === 2) {
      if (body[1] !== 0) throw new Error("Odmowa");
      socket.send(packet(0x82, [0, 1, ...text(this.topic), 0]));
    } else if (type === 9) {
      if (body[2] === 0x80) throw new Error("Odmowa");
      this.ready = true;
      this.delay = 1000;
      this.onState();
      this.onOpen();
    } else if (type === 3) {
      const start = 2 + body[0] * 256 + body[1] + (flags & 6 ? 2 : 0);
      this.onMessage(decoder.decode(body.subarray(start)));
    }
  }

  publish(message) {
    if (this.ready && this.socket.readyState === WebSocket.OPEN) this.socket.send(packet(0x30, [...text(this.topic), ...encoder.encode(message)]));
  }
}
