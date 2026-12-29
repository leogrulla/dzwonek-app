// Wejście na kanał po PIN-ie. PIN jest krótki, więc nie może być kluczem: ktoś obcy zgadłby go z podsłuchanych danych.
// Zamiast tego obie strony robią wymianę kluczy zależną od PIN-u (CPace na krzywej P-256). Z podsłuchu nie da się PIN-u
// sprawdzić, a każda próba na żywo to jedno zgadywanie, które osoba na kanale liczy i ogranicza.
import { digest, isSecret, openRoom, randomId, fromBase64Url, toBase64Url } from "./crypto.js";
import { Mailbox } from "./mqtt.js";

// Wspólny temat dla wszystkich kanałów. Osobny temat dla każdego PIN-u zdradzałby PIN.
const TOPIC = "dzwonek/v3/wejscie";
const CREATE_SECONDS = 3;
const JOIN_SECONDS = 9;
const OFFLINE_SECONDS = 15;
const BURST = 10; // tyle prób naraz, a potem
const PER_MINUTE = 6;

/* ---------- krzywa P-256: przeglądarka liczy wszystko poza znalezieniem punktu ---------- */

const P = 2n ** 256n - 2n ** 224n + 2n ** 192n + 2n ** 96n - 1n;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const CURVE = { name: "ECDH", namedCurve: "P-256" };

const toNumber = (bytes) => BigInt(`0x${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`);
const toBytes = (number) => Uint8Array.from(number.toString(16).padStart(64, "0").match(/../g), (hex) => parseInt(hex, 16));

function power(base, exponent) {
  let result = 1n;
  for (let b = base, e = exponent; e; e >>= 1n, b = (b * b) % P) if (e & 1n) result = (result * b) % P;
  return result;
}

// Punkt o podanej współrzędnej x albo null. Znak y nie ma znaczenia, bo używamy tylko x wyniku.
function point(bytes) {
  const x = toNumber(bytes);
  if (bytes.length !== 32 || x >= P) return null;
  const square = (((x * x * x - 3n * x + B) % P) + P) % P;
  const y = power(square, (P + 1n) / 4n);
  return (y * y) % P === square ? Uint8Array.of(4, ...toBytes(x), ...toBytes(y)) : null;
}

async function pinPoint(pin) {
  for (let i = 0; ; i++) {
    const found = point(await digest("dzwonek/pin", pin, i));
    if (found) return found;
  }
}

async function multiply(raw, key) {
  const other = await crypto.subtle.importKey("raw", raw, CURVE, false, []);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: other }, key, 256));
}

const newKey = async () => (await crypto.subtle.generateKey(CURVE, false, ["deriveBits"])).privateKey;
const sharedRoom = async (id, x, y, secret) => openRoom(toBase64Url(await digest("dzwonek/door", id, x, y, toBase64Url(secret))));

/* ---------- pukanie i otwieranie ---------- */

export function createDoor(urls) {
  let asking = null; // nasze pukanie: { id, x, key, create, round, found }
  let guarding = null; // kanał, na który wpuszczamy: { base, secret, rank }
  let tokens = BURST;
  let refilled = Date.now();
  const answered = new Map(); // numer pukającego -> gotowa odpowiedź
  const handled = new Set(); // ta sama wiadomość przychodzi z trzech skrzynek

  const mailboxes = urls.map((url) => new Mailbox(url, TOPIC, `dz${randomId(15).replace(/[-_]/g, "0")}`, { onOpen: knock, onMessage: receive, onState() {} }));
  const publish = (message) => mailboxes.forEach((mailbox) => mailbox.publish(JSON.stringify(message)));

  function knock() {
    if (asking) publish({ id: asking.id, x: asking.x, create: asking.create, round: asking.round });
  }

  let queue = Promise.resolve();
  function receive(text) {
    if (text.length > 2000) return;
    queue = queue.then(async () => {
      let message;
      try { message = JSON.parse(text); } catch { return; } // temat jest publiczny, więc śmieci pomijamy
      if (typeof message?.to === "string") await opened(message);
      else if (typeof message?.id === "string" && typeof message.x === "string" && message.id.length < 40) await letIn(message);
    }).catch(() => {});
  }

  // Ktoś z jakiegoś kanału odpowiedział. Jeśli zna ten sam PIN, odczytamy klucz kanału.
  async function opened({ to, y, box }) {
    const mine = asking;
    if (!mine || to !== mine.id || mine.found || typeof y !== "string" || mine.tried.has(y) || mine.tried.size >= 40) return;
    mine.tried.add(y);
    const raw = point(fromBase64Url(y));
    if (!raw) return;
    try {
      const { secret } = await (await sharedRoom(mine.id, mine.x, y, await multiply(raw, mine.key))).unseal(box);
      if (isSecret(secret)) mine.done(secret);
    } catch { /* inny PIN */ }
  }

  async function letIn({ id, x, create, round }) {
    if (!guarding || id === asking?.id || handled.has(`${id} ${round}`)) return;
    if (handled.size > 500) handled.clear();
    handled.add(`${id} ${round}`);
    // Gdy dwie osoby tworzą naraz kanał z tym samym PIN-em, zostaje kanał tej z niższym numerem.
    if (asking && !(create && asking.id < id)) return;
    // Najpierw odpowiada jedna osoba z kanału, a kolejne dopiero, gdy pukanie się powtarza.
    if (guarding.rank() > round) return;
    if (!answered.has(id)) {
      tokens = Math.min(BURST, tokens + ((Date.now() - refilled) / 60_000) * PER_MINUTE);
      refilled = Date.now();
      if (tokens < 1) return;
      tokens--;
      const raw = point(fromBase64Url(x));
      if (!raw) return;
      const key = await newKey();
      const y = toBase64Url(await multiply(guarding.base, key));
      const box = await (await sharedRoom(id, x, y, await multiply(raw, key))).seal({ secret: guarding.secret });
      if (answered.size > 100) answered.clear();
      answered.set(id, { to: id, y, box });
    }
    publish(answered.get(id));
  }

  // Zwraca klucz kanału z tym PIN-em albo null, gdy nikt nie odpowiada. Bez sieci rzuca błąd.
  // Przy tworzeniu `secret` to klucz nowego kanału, żeby druga osoba tworząca w tej samej chwili go poznała.
  async function ask(pin, secret) {
    const base = await pinPoint(pin);
    const key = await newKey();
    const mine = { id: randomId(), key, x: toBase64Url(await multiply(base, key)), create: Boolean(secret), round: 0, tried: new Set() };
    asking = mine;
    guarding = secret ? { base, secret, rank: () => 0 } : null;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        mine.done = (found) => { mine.found = true; resolve(found); };
        let online = 0;
        let offline = 0;
        knock();
        timer = setInterval(() => {
          if (!mailboxes.some((mailbox) => mailbox.ready)) return void (++offline > OFFLINE_SECONDS && reject(new Error("Nie mogę połączyć się z siecią. Sprawdź internet i spróbuj jeszcze raz.")));
          if (++online > (secret ? CREATE_SECONDS : JOIN_SECONDS)) return resolve(null);
          mine.round++;
          knock();
        }, 1000);
      });
    } finally {
      clearInterval(timer);
      asking = guarding = null;
    }
  }

  async function guard(pin, secret, rank) {
    guarding = { base: await pinPoint(pin), secret, rank };
  }

  return { ask, guard };
}
