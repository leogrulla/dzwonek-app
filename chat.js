// Czat kanału: wiadomości, odpowiedzi, edycja, reakcje, pliki. Tekst nigdy nie trafia do HTML-a jako kod.
import { paintAvatar, settings } from "./settings.js";
import { randomId } from "./crypto.js";

const MAX_TEXT = 4000;
const MAX_MESSAGES = 300;
const GROUP_MS = 5 * 60_000;
const EMOJI = [..."😀😂🤣😊😍😘😎🤔🙄😴😭😡🥳🤯😱🤡💀👻👍👎👏🙏💪🤝👋✌🤞👀🧠❤🔥✨💯🎉🎮🏆⚽🍕🍺☕🚀⏰✅❌❓❗"];
const PREVIEWS = ["image/png", "image/jpeg", "image/gif", "image/webp"];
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

export function createChat({ deliver, onFiles, onIncoming, peerInfo }) {
  const $ = (id) => document.getElementById(id);
  let room;
  let messages = [];
  let replyTo = null;
  let editing = null;
  let reactingTo = null;
  let typingSent = 0;
  let typingTimer;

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

  async function open(openedRoom) {
    room = openedRoom;
    try {
      const stored = localStorage.getItem(`czat:${room.id}`);
      if (stored) messages = [...(await room.unseal(stored)), ...messages];
    } catch { /* uszkodzony zapis pomijamy */ }
    render();
  }

  /* ---------- wysyłanie i odbieranie ---------- */

  const find = (id) => messages.find((message) => message.id === id);

  function push(message) {
    message.sent = false;
    const { id, rev, text, time, reply, edited, deleted } = message;
    deliver({ op: "message", id, rev, text, time, reply, edited, deleted });
  }

  const pushReactions = (message) => deliver({ op: "react", id: message.id, rev: message.reactRev, emoji: message.myReactions });

  // Powtarzamy to, czego druga osoba jeszcze nie potwierdziła. Kopie odrzuci po numerze i wersji.
  function resend() {
    const waiting = messages.filter((message) => (message.mine && !message.sent && !message.file) || message.reactionsPending);
    for (const message of waiting.slice(0, 30)) {
      if (message.mine && !message.sent && !message.file) push(message);
      if (message.reactionsPending) pushReactions(message);
    }
  }

  function receive(data) {
    if (data.op === "typing") return showTyping();
    if (typeof data.id !== "string" || data.id.length > 40) return;
    const known = find(data.id);
    if (data.op === "ack") {
      if (data.reactions) {
        if (!known?.reactionsPending || data.rev !== known.reactRev) return;
        known.reactionsPending = false;
      } else {
        if (!known?.mine || known.sent || data.rev !== known.rev) return;
        known.sent = true;
      }
      return void changed();
    }
    if (data.op === "react") {
      if (!Array.isArray(data.emoji) || !Number.isInteger(data.rev)) return;
      const confirm = () => deliver({ op: "ack", id: data.id, rev: data.rev, reactions: true });
      if (!known || data.rev <= (known.theirReactRev ?? 0)) return void saving.then(confirm);
      known.theirReactRev = data.rev;
      known.theirReactions = data.emoji.filter((emoji) => EMOJI.includes(emoji)).slice(0, 10);
      return void changed().then(confirm);
    }
    if (data.op !== "message" || typeof data.text !== "string" || known?.mine || !Number.isInteger(data.rev)) return;
    // Potwierdzamy dopiero po zapisaniu, żeby zamknięcie karty nie zgubiło wiadomości uznanej za dostarczoną.
    const confirm = () => deliver({ op: "ack", id: data.id, rev: data.rev });
    if (known && known.rev >= data.rev) return void saving.then(confirm);
    const fresh = { rev: data.rev, text: data.text.slice(0, MAX_TEXT), edited: data.edited === true, deleted: data.deleted === true };
    if (known) Object.assign(known, fresh);
    else {
      messages.push({ id: data.id, mine: false, time: Date.now(), reply: typeof data.reply === "string" && data.reply.length <= 40 ? data.reply : null, myReactions: [], theirReactions: [], ...fresh });
      hideTyping();
      onIncoming();
    }
    changed().then(confirm);
  }

  function submit() {
    const text = $("message").value.trim().slice(0, MAX_TEXT);
    if (editing) {
      const message = find(editing);
      if (message && text && text !== message.text) {
        Object.assign(message, { text, edited: true, rev: message.rev + 1 });
        push(message);
      }
    } else if (text) {
      const message = { id: randomId(), mine: true, rev: 1, text, time: Date.now(), reply: replyTo, myReactions: [], theirReactions: [] };
      messages.push(message);
      push(message);
    } else return;
    resetComposer();
    atBottom = true;
    changed();
  }

  function remove(message) {
    Object.assign(message, { text: "", deleted: true, rev: message.rev + 1 });
    push(message);
    changed();
  }

  function react(message, emoji) {
    message.myReactions = message.myReactions.includes(emoji) ? message.myReactions.filter((one) => one !== emoji) : [...message.myReactions, emoji].slice(-10);
    message.reactRev = (message.reactRev ?? 0) + 1;
    message.reactionsPending = true;
    pushReactions(message);
    changed();
  }

  /* ---------- pliki ---------- */

  function addFile(file) {
    messages.push({ id: file.id, mine: file.mine, rev: 1, text: "", time: Date.now(), reply: null, myReactions: [], theirReactions: [], sent: true, file });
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

  function fileView(file) {
    if (file.url && PREVIEWS.includes(file.type)) {
      const image = element("img");
      image.src = file.url;
      image.alt = file.name;
      image.addEventListener("load", () => atBottom && ($("messages").scrollTop = $("messages").scrollHeight));
      const link = element("a", "picture", image);
      link.href = file.url;
      link.download = file.name;
      link.title = `Pobierz: ${file.name}`;
      return link;
    }
    const box = element("div", "file", element("b", "", file.name), element("small", "", fileSize(file.size)));
    if (file.failed) box.append(element("small", "error", "Przesyłanie przerwane"));
    else if (file.url && !file.mine) {
      const link = element("a", "download", "Pobierz");
      link.href = file.url;
      link.download = file.name;
      box.append(link);
    } else if (file.done !== undefined && !file.url) {
      const bar = element("progress");
      bar.value = file.done / file.size;
      box.append(bar);
    } else if (!file.url) box.append(element("small", "", "Plik był dostępny tylko w trakcie tamtej rozmowy"));
    return box;
  }

  /* ---------- lista ---------- */

  let atBottom = true;

  // Najwyżej jedno rysowanie na klatkę, żeby lawina drobnych zmian nie zawiesiła strony.
  let frame = 0;
  function render() {
    frame ||= requestAnimationFrame(draw);
  }

  function draw() {
    frame = 0;
    const list = $("messages");
    const items = [];
    let previous;
    for (const message of messages) {
      const day = new Date(message.time).toDateString();
      if (!previous || new Date(previous.time).toDateString() !== day) {
        items.push(element("li", "day", new Date(message.time).toLocaleDateString("pl-PL", { day: "numeric", month: "long" })));
        previous = null;
      }
      const joined = previous && previous.mine === message.mine && message.time - previous.time < GROUP_MS && !message.reply;
      items.push(row(message, joined));
      previous = message;
    }
    list.replaceChildren(...items);
    $("chat-empty").hidden = messages.length > 0;
    if (atBottom) list.scrollTop = list.scrollHeight;
  }

  function row(message, joined) {
    const author = message.mine ? settings : peerInfo();
    const body = element("div", "body");
    const time = new Date(message.time).toLocaleTimeString("pl-PL", { hour: "2-digit", minute: "2-digit" });
    if (message.reply) {
      const original = find(message.reply);
      body.append(element("p", "quote", original ? original.text.slice(0, 120) || original.file?.name || "Usunięta wiadomość" : "Starsza wiadomość"));
    }
    if (!joined) body.append(element("p", "who", element("b", "", author.name || "Znajomy"), element("time", "", time)));
    if (message.deleted) body.append(element("p", "text dim", "Wiadomość usunięta"));
    else if (message.file) body.append(fileView(message.file));
    else {
      const text = element("div", "text", format(message.text));
      if (/^(\p{Extended_Pictographic}\uFE0F?\s*){1,6}$/u.test(message.text)) text.classList.add("jumbo");
      if (message.edited) text.append(element("small", "dim", " (edytowano)"));
      if (message.mine && !message.sent) text.append(element("small", "dim pending", " · czeka na odbiorcę"));
      body.append(text);
    }
    const emoji = [...new Set([...message.theirReactions, ...message.myReactions])];
    if (emoji.length) {
      body.append(element("div", "reactions", ...emoji.map((one) => {
        const count = message.theirReactions.includes(one) + message.myReactions.includes(one);
        const chip = button(`Reakcja ${one}`, `${one} ${count}`, () => react(message, one));
        chip.setAttribute("aria-pressed", String(message.myReactions.includes(one)));
        return chip;
      })));
    }
    const avatar = element("span", joined ? "avatar ghost" : "avatar");
    if (!joined) paintAvatar(avatar, author.name, author.color);
    const item = element("li", joined ? "joined" : "", avatar, body);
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

  function showTyping() {
    $("typing").textContent = `${peerInfo().name || "Znajomy"} pisze…`;
    clearTimeout(typingTimer);
    typingTimer = setTimeout(hideTyping, 4000);
  }

  function hideTyping() {
    $("typing").textContent = "";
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
      deliver({ op: "typing" });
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
    if (event.clipboardData.files.length) { event.preventDefault(); onFiles(event.clipboardData.files); }
  });
  $("file").addEventListener("change", ({ target }) => { onFiles(target.files); target.value = ""; });
  $("attach").addEventListener("click", () => $("file").click());
  $("chat").addEventListener("dragover", (event) => event.preventDefault());
  $("chat").addEventListener("drop", (event) => { event.preventDefault(); onFiles(event.dataTransfer.files); });
  $("clear-chat").addEventListener("click", () => {
    if (!confirm("Usunąć historię czatu z tej przeglądarki? U znajomego zostanie.")) return;
    release(messages);
    messages = [];
    changed();
  });

  return { open, receive, resend, render, addFile, updateFile };
}
