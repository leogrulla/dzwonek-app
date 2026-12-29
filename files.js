// Wysyłanie i odbieranie plików bezpośrednio między przeglądarkami, osobno do każdej osoby.
import { previewKind } from "./chat.js";
import { randomId } from "./crypto.js";

export const MAX_FILE = 100_000_000;
const MAX_RECEIVED = 1_000_000_000; // łącznie od otwarcia strony, żeby nie zapchać pamięci
const CHUNK = 64 * 1024;
let received = 0;

// Stan od drugiej osoby dowodzi, że ma już kod i przyjmie plik.
export const canReceive = (link) => Boolean(link?.code) && link.remote.muted !== undefined && link.files.readyState === "open";

// people: [{ name, link }]
export function sendFiles(files, people, chat) {
  for (const file of files) {
    const id = randomId();
    const progress = new Map(people.map(({ link }) => [link, 0]));
    chat.addFile({ id, mine: true, name: file.name, size: file.size, type: file.type, done: 0 });
    const report = (link, done) => {
      progress.set(link, done);
      chat.updateFile(id, { done: [...progress.values()].reduce((sum, one) => sum + one, 0) / progress.size });
    };
    Promise.all(people.map(({ name, link }) => new Promise((resolve) => {
      link.fileQueue = link.fileQueue.then(() => sendFile(link, file, id, (done) => report(link, done))).then(() => resolve(null), () => {
        if (link.files.readyState === "open") link.files.send(JSON.stringify({ id, failed: true }));
        resolve(name);
      });
    }))).then((results) => {
      const missed = results.filter((name) => name !== null);
      if (missed.length === people.length) chat.updateFile(id, { failed: true });
      else chat.updateFile(id, { url: URL.createObjectURL(file), missed: missed.join(", ") });
    });
  }
}

async function sendFile(link, file, id, report) {
  if (link.closed) throw new Error("Koniec rozmowy");
  const channel = link.files;
  const arrived = new Promise((resolve) => (link.fileArrived = { id, resolve }));
  channel.send(JSON.stringify({ id, name: file.name.slice(0, 200), size: file.size, type: file.type }));
  for (let done = 0; done < file.size; done += CHUNK) {
    if (channel.bufferedAmount > 4_000_000) {
      await Promise.race([new Promise((resolve) => channel.addEventListener("bufferedamountlow", resolve, { once: true })), link.ended]);
    }
    const part = await file.slice(done, done + CHUNK).arrayBuffer();
    if (link.closed) throw new Error("Koniec rozmowy");
    channel.send(part);
    report(Math.min(done + CHUNK, file.size));
  }
  // Wysłany jest dopiero wtedy, gdy druga osoba potwierdzi, że ma całość.
  if (!(await Promise.race([arrived, link.ended]))) throw new Error("Plik nie doszedł");
}

export function fileConfirmed(link, { id, ok }) {
  if (link.fileArrived?.id === id) link.fileArrived.resolve(ok === true);
}

export function dropIncoming(link, chat) {
  if (link.incoming) chat.updateFile(link.incoming.id, { failed: true });
  link.incoming = null;
}

export function onFileData(data, link, author, chat) {
  if (typeof data === "string") {
    const { id, name, size, type, failed } = JSON.parse(data);
    if (typeof id !== "string" || id.length > 40) return;
    dropIncoming(link, chat);
    if (failed) return;
    if (!(size > 0 && size <= MAX_FILE && received + size <= MAX_RECEIVED) || chat.has(id)) return link.tell({ type: "file", id, ok: false });
    received += size;
    link.incoming = { id, size, type: String(type).slice(0, 100), parts: [], done: 0 };
    chat.addFile({ id, mine: false, name: String(name).slice(0, 200), size, type: link.incoming.type, done: 0 }, author);
    return;
  }
  const file = link.incoming;
  if (!file || !data.byteLength) return;
  file.parts.push(data);
  file.done += data.byteLength;
  if (file.done < file.size) return chat.updateFile(file.id, { done: file.done });
  link.incoming = null;
  link.tell({ type: "file", id: file.id, ok: file.done === file.size });
  if (file.done > file.size) return chat.updateFile(file.id, { failed: true });
  // Typ podany przez drugą stronę nadajemy tylko temu, co umiemy bezpiecznie pokazać. Reszta to zwykłe pobieranie.
  const type = previewKind(file.type) ? file.type : "application/octet-stream";
  chat.updateFile(file.id, { url: URL.createObjectURL(new Blob(file.parts, { type })) });
}
