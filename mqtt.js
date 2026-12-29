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

// Zwraca początek treści i koniec pierwszego pakietu albo null, gdy nagłówek jeszcze nie doszedł w całości.
function packetBounds(buffer) {
  let size = 0;
  for (let i = 1; i < 5; i++) {
    if (i >= buffer.length) return null;
    size += (buffer[i] & 127) * 128 ** (i - 1);
    if (buffer[i] < 128) return { start: i + 1, end: i + 1 + size };
  }
  throw new Error("Nieprawidłowy pakiet");
}

const MAX_PACKET = 262_144;

export class Mailbox {
  constructor(url, topic, clientId, { onOpen, onMessage, onState }) {
    Object.assign(this, { url, topic, clientId, onOpen, onMessage, onState, ready: false, delay: 1000 });
    this.connect();
  }

  connect() {
    const socket = new WebSocket(this.url, "mqtt");
    let buffer = new Uint8Array();
    let skip = 0; // tyle bajtów za dużego pakietu trzeba jeszcze pominąć
    let ping;
    let heard = Date.now();
    const slow = setTimeout(() => socket.close(), 20_000);
    this.socket = socket;
    socket.binaryType = "arraybuffer";
    socket.onopen = () => socket.send(packet(0x10, [...text("MQTT"), 4, 2, 0, 60, ...text(this.clientId)]));
    socket.onmessage = ({ data }) => {
      heard = Date.now();
      const incoming = new Uint8Array(data).subarray(skip);
      skip -= data.byteLength - incoming.length;
      const joined = new Uint8Array(buffer.length + incoming.length);
      joined.set(buffer);
      joined.set(incoming, buffer.length);
      buffer = joined;
      try {
        for (let bounds; (bounds = packetBounds(buffer)); ) {
          const { start, end } = bounds;
          // Temat jest publiczny, więc ktoś obcy może wrzucać śmieci. Pomijamy je bez zrywania połączenia.
          if (end > MAX_PACKET) skip = Math.max(0, end - buffer.length);
          else if (buffer.length < end) break;
          else this.handle({ type: buffer[0] >> 4, flags: buffer[0] & 15, body: buffer.subarray(start, end) }, socket);
          buffer = buffer.slice(end);
        }
      } catch {
        socket.close();
      }
      if (this.ready && !ping) {
        clearTimeout(slow);
        ping = setInterval(() => {
          // Serwer odpowiada na każdy ping. Cisza oznacza martwe połączenie, na przykład po uśpieniu komputera.
          this.delay = 1000;
          if (Date.now() - heard > 60_000) drop();
          else if (socket.readyState === WebSocket.OPEN) socket.send(packet(0xc0, []));
        }, 25_000);
      }
    };
    // Zamykanie martwego połączenia trwa nawet minutę, więc nie czekamy na jego zdarzenie.
    const drop = () => {
      socket.onclose = null;
      socket.close();
      closed();
    };
    const closed = () => {
      clearTimeout(slow);
      clearInterval(ping);
      this.ready = false;
      this.onState();
      setTimeout(() => this.connect(), this.delay);
      this.delay = Math.min(this.delay * 2, 30_000);
    };
    socket.onclose = closed;
  }

  handle({ type, flags, body }, socket) {
    if (type === 2) {
      if (body[1] !== 0) throw new Error("Odmowa");
      socket.send(packet(0x82, [0, 1, ...text(this.topic), 0]));
    } else if (type === 9) {
      if (body[2] === 0x80) throw new Error("Odmowa");
      this.ready = true;
      this.onState();
      this.onOpen();
    } else if (type === 3 && !(flags & 1)) { // zachowanych na serwerze wiadomości nigdy nie wysyłamy, więc są obce
      const start = 2 + body[0] * 256 + body[1] + (flags & 6 ? 2 : 0);
      this.onMessage(decoder.decode(body.subarray(start)));
    }
  }

  publish(message) {
    if (this.ready && this.socket.readyState === WebSocket.OPEN) this.socket.send(packet(0x30, [...text(this.topic), ...encoder.encode(message)]));
  }
}
