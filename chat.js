// Czat kanału: wiadomości, odpowiedzi, edycja, reakcje, pliki. Tekst nigdy nie trafia do HTML-a jako kod.
import { COLORS, icon, paintAvatar, settings } from "./settings.js";
import { randomId } from "./crypto.js";

const MAX_TEXT = 4000;
const MAX_MESSAGES = 300;
const EMOJI = [..."😀😂🤣😊😍😘😎🤔🙄😴😭😡🥳🤯😱🤡💀👻👍👎👏🙏💪🤝👋✌🤞👀🧠❤🔥✨💯🎉🎮🏆⚽🍕🍺☕🚀⏰✅❌❓❗"];
// Tylko te rodzaje pokazujemy na czacie. Wszystko inne, także SVG i HTML, można wyłącznie pobrać.
const PREVIEWS = {
  image: ["image/png", "image/jpeg", "image/gif", "image/webp"],
  video: ["video/mp4", "video/webm", "video/quicktime"],
  audio: ["audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/wav", "audio/ogg", "audio/webm", "audio/flac"],
};
export const previewKind = (type) => Object.keys(PREVIEWS).find((kind) => PREVIEWS[kind].includes(type));
const TOKENS = /```([\s\S]+?)```|`([^`\n]+)`|\*\*([\s\S]+?)\*\*|~~([\s\S]+?)~~|\*([^*\n]+)\*|(https?:\/\/[^\s<>"]+[^\s<>".,!?;:)\]])/;

function element(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

function button(label, content, action) {
  const node = element("button", "", content);
  node.type = "button";
  node.title = label;
  node.setAttribute("aria-label", label);
  node.addEventListener("click", action);
  return node;
}

function format(text) {
  const result = document.createDocumentFragment();
  let rest = text;
  for (let match; (match = TOKENS.exec(rest)); rest = rest.slice(match.index + match[0].length)) {
    result.append(rest.slice(0, match.index));
    const [, block, code, bold, strike, italic, link] = match;
    if (block) result.append(element("pre", "", block.trim()));
    else if (code) result.append(element("code", "", code));
    else if (bold) result.append(element("strong", "", format(bold)));
    else if (strike) result.append(element("s", "", format(strike)));
    else if (italic) result.append(element("em", "", format(italic)));
    else {
      const anchor = element("a", "", link);
      anchor.href = link;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      result.append(anchor);
    }
  }
  result.append(rest);
  return result;
}

export const fileSize = (bytes) => (bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1e3))} KB` : `${(bytes / 1e6).toFixed(1)} MB`);

// people() -> obecne osoby, deliver(dane, osoba), findPerson(numer) -> obecna osoba albo undefined
export function createChat({ people, findPerson, deliver, filesReady, onFiles, onIncoming, maxFile, toast }) {
  const $ = (id) => document.getElementById(id);
  let room;
  let messages = [];
  let replyTo = null;
  let editing = null;
  let reactingTo = null;
  let typingSent = 0;
  const typing = new Map(); // numer osoby -> { name, timer }

  /* ---------- zapis zaszyfrowany kluczem z linku ---------- */

  let saving = Promise.resolve();
  let queued = false;

  // Zwraca obietnicę zakończonego zapisu. Kilka zmian naraz łączy się w jeden zapis.
  function changed() {
    release(messages.slice(0, -MAX_MESSAGES));
    messages = messages.slice(-MAX_MESSAGES);
    render();
    if (!queued) {
      queued = true;
      saving = saving.then(async () => {
        queued = false;
        const stored = messages.map(({ file, ...rest }) => (file ? { ...rest, file: { name: file.name, size: file.size, type: file.type } } : rest));
        // Gdy brakuje miejsca, zapisujemy mniej najstarszych wiadomości.
        for (const count of [MAX_MESSAGES, 100, 20]) {
          try { return localStorage.setItem(`czat:${room.id}`, await room.seal(stored.slice(-count))); } catch { /* brak miejsca albo tryb prywatny */ }
        }
      });
    }
    return saving;
  }

  // Zwalnia pamięć zajętą przez pliki usuwanych wiadomości.
  const release = (removed) => removed.forEach(({ file }) => file?.url && URL.revokeObjectURL(file.url));

  // Historia zapisana, gdy kanał był dla dwóch osób.
  function upgrade({ sent, myReactions, theirReactions, reactionsPending, theirReactRev, ...message }) {
    return { got: [], author: null, reactions: myReactions?.length ? { [settings.person]: myReactions } : {}, ...message };
  }

  async function open(openedRoom) {
    room = openedRoom;
    try {
      const stored = localStorage.getItem(`czat:${room.id}`);
      if (stored) messages = [...(await room.unseal(stored)).map(upgrade), ...messages];
    } catch { /* uszkodzony zapis pomijamy */ }
    render();
  }

  /* ---------- wysyłanie i odbieranie ---------- */

  const find = (id) => messages.find((message) => message.id === id);

  // Każda osoba potwierdza osobno. Kto dołączy później, dostanie też wcześniejsze wiadomości od obecnych autorów.
  function push(message, to = people()) {
    const { id, rev, text, time, reply, edited, deleted } = message;
    for (const person of to) deliver({ op: "message", id, rev, text, time, reply, edited, deleted }, person);
  }

  function pushReactions(message, to = people()) {
    for (const person of to) deliver({ op: "react", id: message.id, rev: message.reactRev, emoji: message.reactions[settings.person] }, person);
  }

  // Powtarzamy to, czego ktoś jeszcze nie potwierdził. Kopie odrzuci po numerze i wersji.
  function resend() {
    const recent = messages.slice(-100);
    for (const person of people()) {
      const lacks = (list) => !list.includes(person.person);
      recent.filter((message) => message.mine && !message.file && lacks(message.got)).slice(0, 30).forEach((message) => push(message, [person]));
      recent.filter((message) => message.reactGot && lacks(message.reactGot)).slice(0, 30).forEach((message) => pushReactions(message, [person]));
    }
  }

  const signature = ({ person, name, color, avatar }) => ({ person, name, color, avatar });

  // Wstawia według godziny, bo spóźnione wiadomości dochodzą po nowszych.
  function insert(message) {
    const after = messages.findLastIndex((one) => one.time <= message.time);
    messages.splice(after + 1, 0, message);
  }

  function receive(data, from) {
    if (data.op === "typing") return showTyping(from);
    if (typeof data.id !== "string" || data.id.length > 40) return;
    const known = find(data.id);
    if (data.op === "ack") {
      const [list, rev] = data.reactions ? [known?.reactGot, known?.reactRev] : [known?.mine && known.got, known?.rev];
      if (!list || data.rev !== rev || list.includes(from.person)) return;
      list.push(from.person);
      return void changed();
    }
    if (data.op === "react") {
      if (!Array.isArray(data.emoji) || !Number.isInteger(data.rev)) return;
      const confirm = () => deliver({ op: "ack", id: data.id, rev: data.rev, reactions: true }, from);
      if (!known || data.rev <= (known.reactRevs?.[from.person] ?? 0)) return void saving.then(confirm);
      known.reactRevs = { ...known.reactRevs, [from.person]: data.rev };
      known.reactions = { ...known.reactions, [from.person]: data.emoji.filter((emoji) => EMOJI.includes(emoji)).slice(0, 10) };
      return void changed().then(confirm);
    }
    if (data.op !== "message" || typeof data.text !== "string" || known?.mine || !Number.isInteger(data.rev)) return;
    // Cudzej wiadomości nie można zmienić: poprawki przyjmujemy tylko od autora.
    if (known?.author && known.author.person !== from.person) return;
    // Potwierdzamy dopiero po zapisaniu, żeby zamknięcie karty nie zgubiło wiadomości uznanej za dostarczoną.
    const confirm = () => deliver({ op: "ack", id: data.id, rev: data.rev }, from);
    if (known && known.rev >= data.rev) return void saving.then(confirm);
    const fresh = { rev: data.rev, text: data.text.slice(0, MAX_TEXT), edited: data.edited === true, deleted: data.deleted === true, author: signature(from) };
    if (known) Object.assign(known, fresh);
    else {
      // Zegary komputerów trochę się różnią, więc świeża wiadomość dostaje naszą godzinę.
      const late = Number.isFinite(data.time) && Date.now() - data.time > 60_000;
      insert({ id: data.id, mine: false, got: [], time: late ? data.time : Date.now(), reply: typeof data.reply === "string" && data.reply.length <= 40 ? data.reply : null, reactions: {}, ...fresh });
      hideTyping(from.person);
      if (!late) onIncoming();
    }
    changed().then(confirm);
  }

  function submit() {
    const text = $("message").value.trim().slice(0, MAX_TEXT);
    const files = editing ? [] : tray.map(({ file }) => file);
    if (editing) {
      const message = find(editing);
      if (message && text && text !== message.text) {
        Object.assign(message, { text, edited: true, rev: message.rev + 1, got: [] });
        push(message);
      }
    } else if (text || files.length) {
      if (files.length && !filesReady()) return; // treść i pliki zostają w polu
      if (text) say(text);
      onFiles(files);
      unstage(tray);
    } else return;
    resetComposer();
    atBottom = true;
    changed();
  }

  function say(text) {
    const message = { id: randomId(), mine: true, rev: 1, text, time: Date.now(), reply: replyTo, got: [], reactions: {} };
    messages.push(message);
    push(message);
  }

  function remove(message) {
    Object.assign(message, { text: "", deleted: true, rev: message.rev + 1, got: [] });
    push(message);
    changed();
  }

  function react(message, emoji) {
    const mine = message.reactions[settings.person] ?? [];
    message.reactions = { ...message.reactions, [settings.person]: mine.includes(emoji) ? mine.filter((one) => one !== emoji) : [...mine, emoji].slice(-10) };
    message.reactRev = (message.reactRev ?? 0) + 1;
    message.reactGot = [];
    pushReactions(message);
    changed();
  }

  /* ---------- pliki ---------- */

  function addFile(file, author) {
    messages.push({ id: file.id, mine: file.mine, rev: 1, text: "", time: Date.now(), reply: null, got: [], reactions: {}, author: author && signature(author), file });
    if (!file.mine) onIncoming();
    changed();
  }

  function updateFile(id, changes) {
    const message = find(id);
    if (!message?.file) return;
    const finished = "url" in changes || "failed" in changes;
    Object.assign(message.file, changes);
    if (finished) return changed();
    const bar = document.querySelector(`[data-id="${CSS.escape(id)}"] progress`);
    if (bar) bar.value = message.file.done / message.file.size;
  }

  function saveLink(file, className, ...content) {
    const link = element("a", className, ...content);
    link.href = file.url;
    link.download = file.name;
    return link;
  }

  function view(file) {
    $("viewer-image").src = file.url;
    $("viewer-image").alt = file.name;
    Object.assign($("viewer-save"), { href: file.url, download: file.name });
    $("viewer").showModal();
  }

  function fileView(file) {
    const kind = previewKind(file.type);
    const about = element("div", "file-about", element("b", "", file.name), element("small", "", fileSize(file.size)));
    const box = element("div", "file", element("span", "file-kind", extension(file.name)), about);
    if (file.failed) about.append(element("small", "error", "Przesyłanie przerwane"));
    else if (!file.url && file.done !== undefined) {
      const bar = element("progress");
      bar.value = file.done / file.size;
      about.append(bar);
    }
    if (file.failed || (!file.url && file.done !== undefined)) return box;
    if (!file.url) about.append(element("small", "", "Plik był dostępny tylko w trakcie tamtej rozmowy"));
    else if (kind === "image") {
      const image = element("img");
      image.src = file.url;
      image.alt = file.name;
      image.addEventListener("load", stick);
      const open = button(`Powiększ: ${file.name}`, image, () => view(file));
      open.className = "picture";
      return open;
    } else {
      const link = saveLink(file, "download", icon("download"));
      link.title = "Pobierz";
      link.setAttribute("aria-label", `Pobierz: ${file.name}`);
      box.append(link);
      if (kind) {
        const player = element(kind);
        Object.assign(player, { src: file.url, controls: true, preload: "metadata" });
        player.addEventListener("loadedmetadata", stick);
        return element("div", "player", player, box);
      }
    }
    return box;
  }

  const extension = (name) => (/\.([a-z0-9]{1,5})$/i.exec(name)?.[1] ?? "plik").toUpperCase();

  /* ---------- pliki czekające na wysłanie ---------- */

  let tray = [];

  function stage(files) {
    for (const file of files) {
      if (!file.size || file.size > maxFile) toast(`„${file.name}” jest pusty albo większy niż 100 MB.`);
      else if (tray.length >= 10) { toast("Naraz można wysłać 10 plików."); break; }
      else tray.push({ file, url: previewKind(file.type) === "image" ? URL.createObjectURL(file) : "" });
    }
    drawTray();
    $("message").focus();
  }

  function unstage(items) {
    for (const { url } of items) if (url) URL.revokeObjectURL(url);
    tray = tray.filter((item) => !items.includes(item));
    drawTray();
  }

  function drawTray() {
    $("tray").hidden = !tray.length;
    $("tray").replaceChildren(...tray.map((item) => {
      const thumb = item.url ? Object.assign(element("img"), { src: item.url, alt: "" }) : element("span", "file-kind", extension(item.file.name));
      return element("li", "", thumb, element("span", "tray-name", item.file.name), element("small", "dim", fileSize(item.file.size)),
        button(`Usuń: ${item.file.name}`, icon("close"), () => unstage([item])));
    }));
  }

  /* ---------- lista ---------- */

  let atBottom = true;

  // Najwyżej jedno rysowanie na klatkę, żeby lawina drobnych zmian nie zawiesiła strony.
  let frame = 0;
  function render() {
    frame ||= requestAnimationFrame(draw);
  }

  const stick = () => atBottom && ($("messages").scrollTop = $("messages").scrollHeight);
  let rows = new Map(); // gotowe wiersze: bez zmian zostają na miejscu, żeby nowa wiadomość nie przerywała filmu

  // Obecną osobę pokazujemy taką, jaka jest teraz, a nieobecną tak, jak wyglądała przy pisaniu.
  const authorOf = (message) => (message.mine ? settings : findPerson(message.author?.person) ?? message.author ?? { name: "Znajomy", color: 0, avatar: 0 });

  function draw() {
    frame = 0;
    const list = $("messages");
    const next = new Map();
    let day;
    for (const message of messages) {
      const date = new Date(message.time);
      if (date.toDateString() !== day) {
        day = date.toDateString();
        next.set(day, rows.get(day) ?? { node: element("li", "day", date.toLocaleDateString("pl-PL", { day: "numeric", month: "long" })) });
      }
      const { name, color, avatar, image } = authorOf(message);
      const key = JSON.stringify([message, message.reply && find(message.reply)?.text, name, color, avatar, image]);
      const old = rows.get(message.id);
      next.set(message.id, old?.key === key ? old : { key, node: row(message) });
    }
    rows = next;
    const nodes = [...next.values()].map(({ node }) => node);
    const keep = new Set(nodes);
    for (const node of [...list.children]) if (!keep.has(node)) node.remove();
    nodes.forEach((node, i) => list.children[i] !== node && list.insertBefore(node, list.children[i] ?? null));
    $("chat-empty").hidden = messages.length > 0;
    stick();
  }

  function row(message) {
    const author = authorOf(message);
    const body = element("div", "body");
    const time = new Date(message.time).toLocaleTimeString("pl-PL", { hour: "2-digit", minute: "2-digit" });
    if (message.reply) {
      const original = find(message.reply);
      body.append(element("p", "quote", original ? original.text.slice(0, 120) || original.file?.name || "Usunięta wiadomość" : "Starsza wiadomość"));
    }
    const who = element("b", "who", author.name || "Znajomy");
    who.style.setProperty("--nick", COLORS[author.color] ?? COLORS[0]);
    body.append(element("time", "", time), who);
    if (message.deleted) body.append(element("div", "text dim", "Wiadomość usunięta"));
    else if (message.file) {
      body.append(fileView(message.file));
      if (message.file.missed) body.append(element("small", "error", `Nie doszło do: ${message.file.missed}`));
    }
    else {
      const text = element("div", "text", format(message.text));
      if (/^(\p{Extended_Pictographic}\uFE0F?\s*){1,6}$/u.test(message.text)) text.classList.add("jumbo");
      if (message.edited) text.append(element("small", "dim", " (edytowano)"));
      if (message.mine && !message.got.length) text.append(element("small", "dim pending", " · czeka na odbiorcę"));
      body.append(text);
    }
    const all = Object.values(message.reactions).flat();
    const emoji = [...new Set(all)];
    if (emoji.length) {
      body.append(element("div", "reactions", ...emoji.map((one) => {
        const count = all.filter((other) => other === one).length;
        const chip = button(`Reakcja ${one}`, `${one} ${count}`, () => react(message, one));
        chip.setAttribute("aria-pressed", String(message.reactions[settings.person]?.includes(one) ?? false));
        return chip;
      })));
    }
    const avatar = element("span", "avatar");
    paintAvatar(avatar, author);
    const item = element("li", "", avatar, body);
    item.dataset.id = message.id;
    if (!message.deleted) {
      const tools = element("div", "tools",
        button("Dodaj reakcję", "🙂", (event) => openEmoji(event.currentTarget, message.id)),
        button("Odpowiedz", "↩", () => startReply(message)));
      if (message.mine && !message.file) tools.append(button("Edytuj", "✎", () => startEdit(message)));
      if (message.mine && !message.file) tools.append(button("Usuń", "🗑", () => remove(message)));
      item.append(tools);
    }
    return item;
  }

  /* ---------- pole pisania ---------- */

  function setHint(text) {
    $("composer-hint").hidden = !text;
    $("composer-hint-text").textContent = text;
  }

  function startReply(message) {
    resetComposer();
    replyTo = message.id;
    setHint(`Odpowiadasz: ${(message.text || message.file?.name || "").slice(0, 60)}`);
    $("message").focus();
  }

  function startEdit(message) {
    resetComposer();
    editing = message.id;
    $("message").value = message.text;
    grow();
    setHint("Edytujesz wiadomość");
    $("message").focus();
  }

  function resetComposer() {
    replyTo = editing = null;
    $("message").value = "";
    grow();
    setHint("");
  }

  function grow() {
    const field = $("message");
    field.style.height = "auto";
    field.style.height = `${Math.min(field.scrollHeight, 180)}px`;
  }

  function showTyping({ person, name }) {
    clearTimeout(typing.get(person)?.timer);
    typing.set(person, { name, timer: setTimeout(() => hideTyping(person), 4000) });
    drawTyping();
  }

  function hideTyping(person) {
    clearTimeout(typing.get(person)?.timer);
    typing.delete(person);
    drawTyping();
  }

  function drawTyping() {
    const names = [...typing.values()].map(({ name }) => name);
    $("typing").textContent = names.length > 2 ? "Kilka osób pisze…" : names.length ? `${names.join(" i ")} ${names.length > 1 ? "piszą" : "pisze"}…` : "";
  }

  function openEmoji(anchor, messageId = null) {
    reactingTo = messageId;
    const picker = $("emoji");
    picker.showPopover();
    const place = anchor.getBoundingClientRect();
    picker.style.left = `${Math.max(8, Math.min(place.right - picker.offsetWidth, innerWidth - picker.offsetWidth - 8))}px`;
    picker.style.top = `${Math.max(8, place.top - picker.offsetHeight - 8)}px`;
  }

  function pickEmoji(emoji) {
    $("emoji").hidePopover();
    const message = reactingTo && find(reactingTo);
    if (message) return react(message, emoji);
    const field = $("message");
    field.setRangeText(emoji, field.selectionStart, field.selectionEnd, "end");
    field.focus();
  }

  $("emoji").append(...EMOJI.map((emoji) => button(emoji, emoji, () => pickEmoji(emoji))));
  $("emoji-button").addEventListener("click", (event) => openEmoji(event.currentTarget));
  $("composer").addEventListener("submit", (event) => { event.preventDefault(); submit(); });
  $("composer-cancel").addEventListener("click", resetComposer);
  $("messages").addEventListener("scroll", ({ target }) => (atBottom = target.scrollHeight - target.scrollTop - target.clientHeight < 60));
  $("message").addEventListener("input", () => {
    grow();
    if (Date.now() - typingSent > 2500 && $("message").value && !editing) {
      typingSent = Date.now();
      for (const person of people()) deliver({ op: "typing" }, person);
    }
  });
  $("message").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      submit();
      typingSent = 0;
    } else if (event.key === "Escape") resetComposer();
    else if (event.key === "ArrowUp" && !$("message").value) {
      const last = messages.findLast((message) => message.mine && !message.deleted && !message.file);
      if (last) { event.preventDefault(); startEdit(last); }
    }
  });
  $("message").addEventListener("paste", (event) => {
    if (event.clipboardData.files.length) { event.preventDefault(); stage(event.clipboardData.files); }
  });
  $("file").addEventListener("change", ({ target }) => { stage(target.files); target.value = ""; });
  for (const choice of document.querySelectorAll("#attach-menu [data-accept]")) {
    choice.addEventListener("click", () => {
      $("attach-menu").hidePopover();
      $("file").accept = choice.dataset.accept;
      $("file").click();
    });
  }
  $("attach-menu").addEventListener("beforetoggle", ({ newState }) => {
    if (newState !== "open") return;
    const place = $("attach").getBoundingClientRect();
    $("attach-menu").style.left = `${Math.max(8, Math.min(place.left, innerWidth - 316))}px`;
    $("attach-menu").style.bottom = `${innerHeight - place.top + 8}px`;
  });
  $("viewer").addEventListener("click", ({ target }) => target === $("viewer") && $("viewer").close());

  // Pliki można upuścić gdziekolwiek na stronie. Bez tego przeglądarka otworzyłaby plik zamiast rozmowy.
  let dropTimer;
  addEventListener("dragover", (event) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    if (!room) return;
    $("drop").hidden = false;
    clearTimeout(dropTimer);
    dropTimer = setTimeout(() => ($("drop").hidden = true), 300);
  });
  addEventListener("drop", (event) => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    if (room) stage(event.dataTransfer.files);
  });
  $("clear-chat").addEventListener("click", () => {
    if (!confirm("Usunąć historię czatu z tej przeglądarki? U znajomego zostanie.")) return;
    release(messages);
    messages = [];
    changed();
  });

  return { open, receive, resend, render, addFile, updateFile, has: (id) => Boolean(find(id)) };
}
