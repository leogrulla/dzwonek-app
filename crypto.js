// Szyfrowanie wiadomości zestawiających rozmowę i kod bezpieczeństwa.
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const AAD = encoder.encode("dzwonek/v1");

export function toBase64Url(bytes) {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function fromBase64Url(text) {
  const plain = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(plain, (char) => char.charCodeAt(0));
}

export const randomId = (size = 16) => toBase64Url(crypto.getRandomValues(new Uint8Array(size)));

export const isSecret = (text) => /^[A-Za-z0-9_-]{43}$/.test(text);

// Z tajnego klucza kanału powstają dwie niezależne wartości: jawny numer pokoju i tajny klucz.
export async function openRoom(secret) {
  const base = await crypto.subtle.importKey("raw", fromBase64Url(secret), "HKDF", false, ["deriveBits", "deriveKey"]);
  const hkdf = (info) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: encoder.encode(info) });
  const id = toBase64Url(new Uint8Array(await crypto.subtle.deriveBits(hkdf("dzwonek/v1/room"), base, 128)));
  const key = await crypto.subtle.deriveKey(hkdf("dzwonek/v1/signal"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  return {
    id,
    async seal(message) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: AAD }, key, encoder.encode(JSON.stringify(message)));
      const packed = new Uint8Array(12 + data.byteLength);
      packed.set(iv);
      packed.set(new Uint8Array(data), 12);
      return toBase64Url(packed);
    },
    async unseal(text) {
      const packed = fromBase64Url(text);
      const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv: packed.slice(0, 12), additionalData: AAD }, key, packed.slice(12));
      return JSON.parse(decoder.decode(data));
    },
  };
}

export async function digest(...parts) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(parts))));
}

// Odcisk certyfikatu, którym WebRTC szyfruje głos i ekran. Musi być dokładnie jeden.
export function fingerprint(sdp) {
  const found = new Set([...sdp.matchAll(/^a=fingerprint:(.+?)\s*$/gim)].map((match) => match[1].toUpperCase()));
  const [only] = found;
  if (found.size !== 1 || !/^SHA-256 ([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(only)) throw new Error("Nieprawidłowy odcisk certyfikatu");
  return only;
}

// Dzwoniący zobowiązuje się do swojej liczby, zanim pozna liczbę drugiej strony.
// Dzięki temu podsłuchujący nie może dobrać certyfikatów tak, by kody się zgadzały.
export const commitment = async (nonce, callerPrint) => toBase64Url(await digest("commit", nonce, callerPrint));

export async function safetyCode({ callerPrint, calleePrint, callerNonce, calleeNonce }) {
  const bytes = await digest("code", callerPrint, calleePrint, callerNonce, calleeNonce);
  const digits = String(new DataView(bytes.buffer).getUint32(0) % 1_000_000).padStart(6, "0");
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}
