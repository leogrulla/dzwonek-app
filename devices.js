// Mikrofon, głośnik i kamera: wybór musi trafić dokładnie w to urządzenie, które wskazał użytkownik.
import { save, settings } from "./settings.js";

const KINDS = { micId: "audioinput", speakerId: "audiooutput", cameraId: "videoinput" };
const isDefault = ({ deviceId }) => ["", "default", "communications"].includes(deviceId);

const all = () => navigator.mediaDevices.enumerateDevices();

// Zapisany identyfikator zmienia się np. po wyczyszczeniu danych strony, więc szukamy też po nazwie.
export async function findDevice(setting) {
  const id = settings[setting];
  if (!id) return null;
  const devices = (await all()).filter((device) => device.kind === KINDS[setting] && !isDefault(device));
  const found = devices.find((device) => device.deviceId === id) ?? devices.find((device) => device.label && device.label === settings.labels[setting]);
  if (found && found.deviceId !== id) save({ [setting]: found.deviceId });
  return found ?? null;
}

// Chrome podaje w nazwie, co jest teraz domyślne w systemie: „Default - Słuchawki (…)”.
export async function defaultLabel(setting) {
  const found = (await all()).find((device) => device.kind === KINDS[setting] && device.deviceId === "default");
  return found?.label.replace(/^[^-]{1,20} - /, "") ?? "";
}

// „ideal” nie wystarcza: Chrome bierze wtedy mikrofon domyślny, mimo że wskazany jest podłączony. Musi być „exact”.
export async function openInput(kind, setting, constraints) {
  const open = (deviceId) => navigator.mediaDevices.getUserMedia({ [kind]: { ...constraints, ...(deviceId && { deviceId }) } });
  const system = kind === "audio" ? { ideal: "default" } : null;
  let missing = false;
  let stream;
  if (settings[setting]) {
    try {
      stream = await open({ exact: settings[setting] });
    } catch (error) {
      if (!["OverconstrainedError", "NotFoundError"].includes(error.name)) throw error;
      stream = await open(system);
      // Dopiero po zgodzie widać nazwy, więc teraz można odszukać urządzenie, któremu zmienił się identyfikator.
      const found = await findDevice(setting);
      if (found) {
        stream.getTracks().forEach((track) => track.stop());
        stream = await open({ exact: found.deviceId });
      } else missing = true;
    }
  } else stream = await open(system);
  return { track: stream.getTracks()[0], missing };
}

export async function chooseDevice(setting, id) {
  const device = (await all()).find(({ kind, deviceId }) => kind === KINDS[setting] && deviceId === id);
  save({ [setting]: id, labels: { ...settings.labels, [setting]: device?.label ?? "" } });
}

// Pełna lista jest widoczna dopiero po zgodzie na mikrofon.
export async function namesHidden() {
  const devices = await all();
  return devices.some(({ kind }) => kind === "audioinput") && !devices.some(({ kind, label }) => kind === "audioinput" && label);
}

export async function listDevices(selects) {
  const devices = await all();
  for (const [setting, select] of Object.entries(selects)) {
    const found = devices.filter((device) => device.kind === KINDS[setting] && !isDefault(device));
    const usual = await defaultLabel(setting);
    const options = [new Option(usual ? `Domyślne: ${usual}` : "Domyślne", ""), ...found.map((device, i) => new Option(device.label || `Urządzenie ${i + 1}`, device.deviceId))];
    const id = settings[setting];
    if (id && !found.some((device) => device.deviceId === id)) options.push(new Option(`${settings.labels[setting] || "Wybrane urządzenie"} (niepodłączone)`, id));
    select.replaceChildren(...options);
    select.value = id;
  }
}
