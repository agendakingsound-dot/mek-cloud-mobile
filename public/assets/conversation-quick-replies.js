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
      shortcut.textContent = "/" + reply.shortcut;
      const message = document.createElement("span");
      message.textContent = reply.message;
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
        .filter(reply => reply.shortcut && reply.message.trim());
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
    close();
    textarea.value = text;
    textarea.focus();
    textarea.setSelectionRange(reply.message.length, reply.message.length);
    onInsert();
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
