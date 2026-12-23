const normalize = text => text.normalize("NFD").replace(/\p{M}/gu, "").trim().toLocaleLowerCase("pt-BR");

function slashCommand(text) {
  if (!text.startsWith("/") || text.startsWith("//")) return null;
  const firstLine = text.split("\n", 1)[0];
  return { query: normalize(firstLine.slice(1)), length: firstLine.length };
}

function matchingReplies(replies, query) {
  const shortcutMatches = [];
  const messageMatches = [];
  for (const reply of replies) {
    if (normalize(reply.shortcut).includes(query)) shortcutMatches.push(reply);
    else if (normalize(reply.message).includes(query)) messageMatches.push(reply);
  }
  return [...shortcutMatches, ...messageMatches];
}

export function createQuickReplyPicker({ root, textarea, popup, list, status, getAccount, load, onInsert }) {
  const document = root.ownerDocument;
  let accountId = "";
  let request = null;
  let replies = [];
  let matches = [];
  let selected = 0;
  let failed = false;

  function close() {
    request?.abort();
    request = null;
    accountId = "";
    replies = [];
    matches = [];
    popup.hidden = true;
    list.replaceChildren();
    textarea.removeAttribute("aria-activedescendant");
  }

  function select(index, scroll = false) {
    selected = index;
    for (const [position, option] of [...list.children].entries()) {
      option.setAttribute("aria-selected", String(position === selected));
    }
    const current = list.children[selected];
    if (current) {
      textarea.setAttribute("aria-activedescendant", current.id);
      if (scroll) current.scrollIntoView({ block: "nearest" });
    } else textarea.removeAttribute("aria-activedescendant");
  }

  function render(query) {
    matches = matchingReplies(replies, query);
    list.replaceChildren(...matches.map((reply, index) => {
      const option = document.createElement("li");
      option.id = list.id + "-" + index;
      option.dataset.index = String(index);
      option.setAttribute("role", "option");
      const shortcut = document.createElement("strong");
      shortcut.textContent = "/" + reply.shortcut + (reply.media ? " · Imagem" : "");
      const message = document.createElement("span");
      message.textContent = reply.message || reply.media?.fileName || "";
      option.append(shortcut, message);
      return option;
    }));
    list.hidden = !matches.length;
    status.textContent = request ? "Carregando respostas rápidas…" : failed ? "Não foi possível carregar as respostas rápidas."
      : matches.length ? "" : replies.length ? "Nenhuma resposta encontrada." : "Nenhuma resposta rápida cadastrada para esta conta.";
    popup.hidden = false;
    select(0);
  }

  async function loadForAccount(id, controller) {
    try {
      const result = await load(id, controller.signal);
      if (request !== controller) return;
      replies = result.filter(reply => typeof reply?.shortcut === "string" && typeof reply?.message === "string")
        .map(reply => ({ ...reply, shortcut: reply.shortcut.trim().replace(/^\/+/, "") }))
        .filter(reply => reply.shortcut && (reply.message.trim() || reply.media?.type === "IMAGE"));
    } catch {
      if (request !== controller) return;
      failed = true;
    }
    if (request !== controller) return;
    request = null;
    refresh();
  }

  function refresh() {
    const command = slashCommand(textarea.value);
    const id = getAccount();
    if (!command || !id) return close();
    if (id !== accountId) {
      close();
      accountId = id;
      failed = false;
      request = new AbortController();
      void loadForAccount(id, request);
    }
    render(command.query);
  }

  function insert(reply) {
    const command = slashCommand(textarea.value);
    if (!reply || !command || !accountId || getAccount() !== accountId) return;
    const text = reply.message + textarea.value.slice(command.length);
    if (textarea.maxLength >= 0 && text.length > textarea.maxLength) {
      status.textContent = "O texto excede o limite desta mensagem.";
      return;
    }
    const sender = accountId;
    close();
    textarea.value = text;
    textarea.focus();
    textarea.setSelectionRange(reply.message.length, reply.message.length);
    onInsert(reply, sender);
  }

  function onKeyDown(event) {
    if (popup.hidden || event.isComposing) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return true;
    }
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey || (!event.shiftKey && matches.length))) {
      event.preventDefault();
      if (!event.ctrlKey && !event.metaKey) insert(matches[selected]);
      return true;
    }
    if (!matches.length || !["ArrowDown", "ArrowUp"].includes(event.key)) return false;
    event.preventDefault();
    select((selected + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length, true);
    return true;
  }

  list.addEventListener("click", event => {
    const option = event.target.closest("[data-index]");
    if (option && list.contains(option)) insert(matches[Number(option.dataset.index)]);
  });
  const closeOutside = event => { if (!root.contains(event.target)) close(); };
  document.addEventListener("pointerdown", closeOutside);
  document.addEventListener("focusin", closeOutside);

  return { close, refresh, sync() { if (!popup.hidden && getAccount() !== accountId) refresh(); }, onKeyDown };
}

export function createQuickReplyMediaPreview({ image, status, load, onError }) {
  let current = null;
  let request = null;
  let url = null;

  function show(attachment) {
    if (attachment === current) return;
    request?.abort();
    request = null;
    if (url) URL.revokeObjectURL(url);
    url = null;
    image.removeAttribute("src");
    image.hidden = true;
    current = attachment;
    status.textContent = "";
    if (!attachment) return;

    const controller = new AbortController();
    request = controller;
    status.textContent = "Carregando prévia…";
    void loadImage(attachment, controller);
  }

  async function loadImage(attachment, controller) {
    try {
      const blob = await load(attachment, controller.signal);
      if (request !== controller) return;
      url = URL.createObjectURL(blob);
      image.src = url;
      image.hidden = false;
      status.textContent = "";
    } catch (error) {
      if (request !== controller) return;
      status.textContent = "Prévia indisponível.";
      onError?.(attachment, error);
    } finally {
      if (request === controller) request = null;
    }
  }

  image.addEventListener("error", () => {
    if (image.hidden || !url) return;
    image.hidden = true;
    status.textContent = "Prévia indisponível.";
  });

  return { show };
}

export function quickReplyLink(message) {
  const match = /https?:\/\/[^\s<>"']+/iu.exec(message);
  if (!match) return null;
  try {
    const url = new URL(match[0].replace(/[),.!?;:]+$/u, ""));
    return url.hostname && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function jpegDataUrl(value) {
  const prefix = "data:image/jpeg;base64,";
  if (typeof value !== "string" || !value.startsWith(prefix) || value.length > 350_000) return null;
  const bytes = value.slice(prefix.length);
  return bytes.length % 4 === 0 && /^\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(bytes) ? value : null;
}

export function createQuickReplyLinkPreview({ card, image, domain, title, description, load, debounceMs = 350 }) {
  let key = null;
  let latestMessage = "";
  let timer = null;
  let request = null;

  function clear() {
    clearTimeout(timer);
    timer = null;
    request?.abort();
    request = null;
    key = null;
    latestMessage = "";
    card.hidden = true;
    image.hidden = true;
    image.removeAttribute("src");
    domain.textContent = "";
    title.textContent = "";
    description.textContent = "";
  }

  async function fetchPreview(accountId, message) {
    timer = null;
    const controller = new AbortController();
    request = controller;
    try {
      const preview = await load(accountId, message, controller.signal);
      if (request !== controller || typeof preview?.domain !== "string" || !preview.domain) return;
      domain.textContent = preview.domain;
      title.textContent = typeof preview.title === "string" ? preview.title : "";
      description.textContent = typeof preview.description === "string" ? preview.description : "";
      const thumbnail = jpegDataUrl(preview.thumbnail);
      if (thumbnail) {
        image.src = thumbnail;
        image.hidden = false;
      }
      card.hidden = false;
    } catch {
      // A mensagem continua editável e pronta para envio quando a prévia falha.
    } finally {
      if (request === controller) request = null;
    }
  }

  function update(accountId, message) {
    const url = accountId && quickReplyLink(message);
    const next = url ? JSON.stringify([accountId, url]) : null;
    if (next === key) {
      latestMessage = message;
      return;
    }
    clear();
    if (!next) return;
    key = next;
    latestMessage = message;
    timer = setTimeout(() => void fetchPreview(accountId, latestMessage), debounceMs);
  }

  image.addEventListener("error", () => { image.hidden = true; });

  return { clear, update };
}
