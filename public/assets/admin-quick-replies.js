import { messageWithCta, normalizeMessageCta } from "./message-cta.js";

const endpoint = "/api/admin/inbox/quick-replies";
const imageTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
const imageExtensions = new Map([
  ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"], ["png", "image/png"], ["webp", "image/webp"],
]);
const maxImageBytes = 5 * 1024 * 1024;
const syncStatuses = {
  text_synced: ["Texto sincronizado", "good"],
  media_synced: ["Imagem sincronizada", "good"],
  unavailable_from_provider: ["Imagem do WhatsApp indisponível", "warn"],
};
const number = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 });

function notice(element, message = "", tone = "neutral") {
  element.textContent = message;
  element.dataset.tone = tone;
  element.hidden = !message;
}

function element(tag, text, className = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

function searchable(value) {
  return String(value ?? "").toLocaleLowerCase("pt-BR").normalize("NFD").replace(/\p{M}/gu, "");
}

function shortcutLabel(reply) {
  return "/" + reply.shortcut.replace(/^\/+/, "");
}

function imageSize(bytes) {
  if (bytes >= 1024 * 1024) return number.format(bytes / (1024 * 1024)) + " MiB";
  if (bytes >= 1024) return number.format(bytes / 1024) + " KiB";
  return bytes > 0 ? number.format(bytes) + " B" : "";
}

async function request(url, token, controller, { method = "GET", body, contentType } = {}) {
  const headers = { Accept: "application/json", Authorization: "Bearer " + token };
  if (contentType) headers["Content-Type"] = contentType;
  if (body?.name) headers["X-File-Name"] = encodeURIComponent(body.name);
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const response = await fetch(url, { method, headers, body, signal: controller.signal, cache: "no-store" });
    const data = await response.json().catch(() => ({}));
    if (response.ok) return data;
    const error = new Error("A solicitação não foi concluída.");
    error.status = response.status;
    error.code = data.error;
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export function createQuickReplyMedia({ panel, dialog, onUnauthorized }) {
  const search = panel.querySelector("#quickReplySearch");
  const refresh = panel.querySelector("#quickReplyRefresh");
  const list = panel.querySelector("#quickReplyList");
  const empty = panel.querySelector("#quickReplyEmpty");
  const listNotice = panel.querySelector("#quickReplyNotice");
  const form = dialog.querySelector("form");
  const heading = dialog.querySelector("#quickReplyMediaTitle");
  const contextLabel = dialog.querySelector("#quickReplyMediaContext");
  const fileField = dialog.querySelector("#quickReplyMediaFileField");
  const fileInput = dialog.querySelector("#quickReplyMediaFile");
  const formNotice = dialog.querySelector("#quickReplyMediaNotice");
  const cancel = dialog.querySelector("#quickReplyMediaCancel");
  const submit = dialog.querySelector("#quickReplyMediaSubmit");
  let scope = null;
  let replies = null;
  let selection = null;
  let listRequest = null;
  let mediaRequest = null;

  function urlFor(accountId, replyId) {
    const path = replyId === undefined ? endpoint : endpoint + "/" + encodeURIComponent(replyId) + "/media";
    return path + "?" + new URLSearchParams({ accountId });
  }

  function renderCtaEditor(reply) {
    const editor = document.createElement("details");
    const form = document.createElement("form");
    const title = document.createElement("input");
    const url = document.createElement("input");
    title.maxLength = 60;
    url.maxLength = 2048;
    url.inputMode = "url";
    title.value = reply.cta?.title ?? "";
    url.value = reply.cta?.url ?? "";
    const titleField = element("label", "Título", "field");
    const urlField = element("label", "URL HTTPS", "field");
    titleField.append(title);
    urlField.append(url);
    const preview = element("p", reply.cta ? messageWithCta("", reply.cta) : "", "form-help");
    preview.setAttribute("aria-live", "polite");
    const save = element("button", "Salvar link", "button button-secondary");
    const remove = element("button", "Remover link", "button button-quiet");
    remove.type = "button";
    remove.hidden = !reply.cta;
    form.append(titleField, urlField, preview, save, remove);
    editor.append(element("summary", reply.cta ? "Editar botão/link" : "Adicionar botão/link"), form);
    let busy = false;
    const currentCta = () => normalizeMessageCta({ title: title.value, url: url.value });
    form.addEventListener("input", () => {
      const cta = currentCta();
      preview.textContent = cta ? messageWithCta("", cta) : "Informe um título e uma URL HTTPS válida.";
    });
    async function persist(cta) {
      if (!scope || busy) return;
      const current = scope;
      busy = save.disabled = remove.disabled = true;
      try {
        const url = endpoint + "/" + encodeURIComponent(reply.id) + "/cta?" + new URLSearchParams({ accountId: current.id });
        await request(url, current.token, new AbortController(), {
          method: "PATCH", contentType: "application/json", body: JSON.stringify({ cta }),
        });
        if (scope?.id === current.id && scope?.token === current.token) await loadReplies("Link atualizado.");
      } catch (error) {
        if (scope?.id !== current.id || scope?.token !== current.token) return;
        if (error.status === 401) onUnauthorized();
        else preview.textContent = "Não foi possível salvar o link.";
      } finally {
        busy = save.disabled = remove.disabled = false;
      }
    }
    form.addEventListener("submit", event => {
      event.preventDefault();
      const cta = currentCta();
      if (cta) void persist(cta);
      else preview.textContent = "Informe um título e uma URL HTTPS válida.";
    });
    remove.addEventListener("click", () => { void persist(null); });
    return editor;
  }

  function renderReply(reply) {
    const item = document.createElement("li");
    const content = element("div", "", "admin-quick-reply-content");
    const title = element("div", "", "admin-quick-reply-heading");
    const [label, tone] = syncStatuses[reply.mediaSyncStatus] || ["Sincronizada", "neutral"];
    const badge = element("span", label, "admin-badge");
    badge.dataset.tone = tone;
    title.append(element("strong", shortcutLabel(reply)), badge);
    content.append(title, element("p", reply.message, "admin-quick-reply-message"));
    const local = reply.media?.source === "LOCAL";
    if (reply.media) {
      const origin = local ? "Imagem local" : "Imagem do WhatsApp";
      const info = [origin, reply.media.fileName, imageSize(reply.media.size)].filter(Boolean).join(" · ");
      content.append(element("p", info, "form-help admin-quick-reply-file"));
    }
    content.append(renderCtaEditor(reply));
    item.append(content);
    if (!reply.media || local) {
      const actions = element("div", "", "admin-actions");
      const add = element("button", local ? "Substituir imagem" : "Adicionar imagem", "button button-secondary");
      add.type = "button";
      add.setAttribute("aria-label", add.textContent + " de " + shortcutLabel(reply));
      add.addEventListener("click", () => openEditor(reply, false));
      actions.append(add);
      if (local) {
        const remove = element("button", "Remover imagem", "button button-quiet");
        remove.type = "button";
        remove.setAttribute("aria-label", "Remover imagem de " + shortcutLabel(reply));
        remove.addEventListener("click", () => openEditor(reply, true));
        actions.append(remove);
      }
      item.append(actions);
    }
    return item;
  }

  function renderList() {
    const query = searchable(search.value.trim()).replace(/^\/+/, "");
    const matches = (replies || []).filter(reply =>
      searchable(reply.shortcut).includes(query) || searchable(reply.message).includes(query));
    list.replaceChildren(...matches.map(renderReply));
    list.hidden = !matches.length;
    const noResults = replies && !matches.length;
    notice(empty, noResults ? (query ? "Nenhuma resposta encontrada." : "Nenhuma resposta rápida sincronizada nesta conta.") : "");
  }

  async function loadReplies(successMessage = "") {
    if (!scope || !panel.open) return;
    listRequest?.abort();
    const controller = new AbortController();
    listRequest = controller;
    refresh.disabled = true;
    notice(listNotice, successMessage || "Carregando respostas rápidas…");
    try {
      const data = await request(urlFor(scope.id), scope.token, controller);
      if (listRequest !== controller) return;
      if (!Array.isArray(data.quickReplies)) throw new Error("Lista de respostas inválida.");
      replies = data.quickReplies;
      renderList();
      notice(listNotice, successMessage);
    } catch (error) {
      if (listRequest !== controller) return;
      if (error.status === 401) onUnauthorized();
      else notice(listNotice, [successMessage, "Não foi possível atualizar as respostas rápidas. Tente novamente."].filter(Boolean).join(" "), "error");
    } finally {
      if (listRequest === controller) {
        listRequest = null;
        refresh.disabled = false;
      }
    }
  }

  function openEditor(reply, removing) {
    if (!scope || dialog.open || mediaRequest) return;
    selection = { reply, removing };
    const action = removing ? "Remover imagem local" : reply.media ? "Substituir imagem" : "Adicionar imagem";
    form.reset();
    heading.textContent = removing ? action + "?" : action;
    contextLabel.textContent = [shortcutLabel(reply), scope.caption].filter(Boolean).join(" · ");
    fileField.hidden = removing;
    fileInput.required = !removing;
    submit.textContent = removing ? "Remover imagem" : "Salvar imagem";
    submit.classList.toggle("button-danger", removing);
    submit.classList.toggle("button-primary", !removing);
    notice(formNotice);
    dialog.showModal();
    (removing ? cancel : fileInput).focus();
  }

  function setEditorBusy(busy) {
    submit.disabled = busy;
    fileInput.disabled = busy;
    cancel.disabled = busy;
  }

  async function saveMedia(event) {
    event.preventDefault();
    if (!scope || !selection || mediaRequest) return;
    const { reply, removing } = selection;
    const file = removing ? undefined : fileInput.files[0];
    const type = file?.type || imageExtensions.get(file?.name.split(".").at(-1).toLowerCase());
    if (!removing && (!file?.size || !imageTypes.has(type) || file.size > maxImageBytes)) {
      notice(formNotice, "Escolha um arquivo JPG, PNG ou WebP de até 5 MiB.", "error");
      return;
    }
    const controller = new AbortController();
    mediaRequest = controller;
    setEditorBusy(true);
    notice(formNotice, removing ? "Removendo imagem…" : "Salvando imagem…");
    try {
      await request(urlFor(scope.id, reply.id), scope.token, controller, {
        method: removing ? "DELETE" : "PUT", body: file, contentType: type,
      });
      if (mediaRequest !== controller) return;
      dialog.close();
      search.focus();
      await loadReplies(removing ? "Imagem local removida." : "Imagem local salva.");
    } catch (error) {
      if (mediaRequest !== controller) return;
      if (error.status === 401) {
        onUnauthorized();
      } else {
        const message = error.status === 413 || error.status === 415
          ? "Verifique o formato e o tamanho do arquivo. Use JPG, PNG ou WebP, até 5 MiB."
          : error.status === 404 || error.status === 409
            ? "A resposta rápida ou a imagem mudou. Feche esta janela e atualize as respostas."
            : "Não foi possível salvar a alteração. Tente novamente.";
        notice(formNotice, message, "error");
      }
    } finally {
      if (mediaRequest === controller) {
        mediaRequest = null;
        setEditorBusy(false);
      }
    }
  }

  panel.addEventListener("toggle", () => {
    if (panel.open && !listRequest) void loadReplies();
  });
  search.addEventListener("input", renderList);
  refresh.addEventListener("click", () => { void loadReplies(); });
  form.addEventListener("submit", event => { void saveMedia(event); });
  fileInput.addEventListener("change", () => notice(formNotice));
  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", event => {
    if (mediaRequest) event.preventDefault();
  });
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    selection = null;
    form.reset();
    notice(formNotice);
  });

  return {
    setContext(next) {
      if (scope?.id === next?.id && scope?.token === next?.token) {
        scope = next;
        return;
      }
      scope = next;
      listRequest?.abort();
      mediaRequest?.abort();
      listRequest = null;
      mediaRequest = null;
      selection = null;
      replies = null;
      if (dialog.open) dialog.close();
      form.reset();
      contextLabel.textContent = "";
      setEditorBusy(false);
      search.value = "";
      notice(listNotice);
      notice(formNotice);
      renderList();
      refresh.disabled = false;
      panel.hidden = !scope;
      if (!scope) panel.open = false;
      else if (panel.open) void loadReplies();
    },
  };
}
