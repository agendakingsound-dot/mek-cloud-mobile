"use strict";

import { accountCaption } from "./account-selection.js";
import { createQuickReplyLinkPreview, createQuickReplyMediaPreview, createQuickReplyPicker, quickReplyLink } from "./conversation-quick-replies.js";

import { normalizeMessageCta } from "./message-cta.js";

const byId = (id) => document.getElementById(id);
const ui = {
  gate: byId("conversation-gate"),
  login: byId("conversation-login"),
  token: byId("conversation-token"),
  loginButton: byId("conversation-login-button"),
  loginStatus: byId("conversation-login-status"),
  signOut: byId("conversation-sign-out"),
  connection: byId("conversation-connection"),
  workspace: byId("conversation-workspace"),
  accounts: byId("conversation-accounts"),
  accountsStatus: byId("conversation-accounts-status"),
  accountName: byId("conversation-account-name"),
  archiveFromAccounts: byId("conversation-archive-from-accounts"),
  archiveToggle: byId("conversation-archive-toggle"),
  archiveOriginField: byId("conversation-archive-origin-field"),
  archiveOrigin: byId("conversation-archive-origin"),
  archiveSelect: byId("conversation-archive-select"),
  archiveBulk: byId("conversation-archive-bulk"),
  archiveStatus: byId("conversation-archive-status"),
  backAccounts: byId("back-to-accounts"),
  search: byId("conversation-search"),
  folderNav: byId("conversation-folder-nav"),
  folders: byId("conversation-folders"),
  foldersStatus: byId("conversation-folders-status"),
  list: byId("conversation-list"),
  listTitle: byId("conversation-list-title"),
  listStatus: byId("conversation-list-status"),
  moreConversations: byId("load-more-conversations"),
  emptyThread: byId("conversation-no-selection"),
  selected: byId("conversation-selected"),
  back: byId("back-to-conversations"),
  title: byId("conversation-thread-title"),
  detail: byId("conversation-thread-detail"),
  threadArchive: byId("conversation-thread-archive"),
  threadArchiveStatus: byId("conversation-thread-archive-status"),
  log: byId("conversation-log"),
  threadStatus: byId("conversation-thread-status"),
  messages: byId("conversation-messages"),
  older: byId("load-older-messages"),
  readonly: byId("conversation-readonly"),
  composer: byId("conversation-composer"),
  takeover: byId("conversation-takeover"),
  assume: byId("conversation-assume"),
  replyAccount: byId("conversation-reply-account"),
  draft: byId("conversation-draft"),
  draftAttachment: byId("conversation-draft-attachment"),
  draftAttachmentImage: byId("conversation-draft-attachment-image"),
  draftAttachmentName: byId("conversation-draft-attachment-name"),
  draftAttachmentStatus: byId("conversation-draft-attachment-status"),
  draftAttachmentRemove: byId("conversation-draft-attachment-remove"),
  draftLinkPreviewRemove: byId("conversation-draft-link-preview-remove"),
  send: byId("conversation-send"),
  sendStatus: byId("conversation-send-status"),
  openNew: byId("open-new-conversation"),
  newDialog: byId("conversation-new-dialog"),
  newForm: byId("conversation-new-form"),
  newAccount: byId("conversation-new-account"),
  newPhone: byId("conversation-new-phone"),
  newStatus: byId("conversation-new-status"),
  newCancel: byId("conversation-new-cancel"),
  labels: byId("conversation-labels"),
  labelList: byId("conversation-label-list"),
  labelEdit: byId("conversation-edit-labels"),
  labelDialog: byId("conversation-label-dialog"),
  labelOptions: byId("conversation-label-options"),
  labelStatus: byId("conversation-label-status"),
  labelCancel: byId("conversation-label-cancel"),
  createLabel: byId("conversation-new-label-form"),
  createLabelInput: byId("conversation-new-label"),
  createLabelSave: byId("conversation-new-label-save"),
};

const sessionKey = "mekAdminToken";
const inbox = "/api/admin/inbox/conversations";
const inboxAccounts = "/api/admin/inbox/accounts";
const inboxLabels = "/api/admin/inbox/labels";
const ctaEditor = byId("conversation-cta");
const ctaTitle = byId("conversation-cta-title");
const ctaUrl = byId("conversation-cta-url");
const ctaPreview = byId("conversation-cta-preview");
const ctaRemove = byId("conversation-cta-remove");

const inboxQuickReplies = "/api/admin/inbox/quick-replies";
const allAccounts = "all";
const archiveBatchLimit = 100;
const labelColors = [
  "#e27979", "#e5a143", "#d5ac38", "#9ab249", "#55ac6b", "#47a795", "#43a9b5",
  "#5799d1", "#627ec7", "#8877c5", "#ac79c0", "#d16da9", "#ce8570", "#ad8b71",
  "#8e9b56", "#429785", "#567a97", "#7c829d", "#a57994", "#a19580",
];
const labelSyncLabels = {
  LOCAL: "No painel",
  PENDING: "Aguardando sincronização",
  OFFLINE: "WhatsApp offline",
  APPLIED: "Enviada ao WhatsApp",
  SYNCED: "Sincronizada",
  FAILED: "Falha na sincronização",
  UNSUPPORTED: "No painel",
};
const countFormat = new Intl.NumberFormat("pt-BR");
const clock = new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit" });
const shortDate = new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "short" });
const longDate = new Intl.DateTimeFormat("pt-BR", { dateStyle: "long" });
const messageTypeLabels = {
  IMAGE: "Imagem",
  VIDEO: "Vídeo",
  AUDIO: "Áudio",
  VOICE: "Mensagem de voz",
  PTT: "Mensagem de voz",
  DOCUMENT: "Documento",
  STICKER: "Figurinha",
  CONTACT: "Contato",
  LOCATION: "Localização",
};
const attachmentTypes = new Set(["IMAGE", "VIDEO", "AUDIO", "VOICE", "PTT", "DOCUMENT", "STICKER"]);
const imageTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"]);
const audioTypes = new Set(["audio/ogg", "audio/opus", "audio/mpeg", "audio/mp4", "audio/aac", "audio/wav", "audio/webm", "audio/x-m4a", "audio/flac", "audio/amr"]);
const videoTypes = new Set(["video/mp4", "video/webm", "video/ogg", "video/quicktime", "video/3gpp"]);
const previewLimit = 4 * 1024 * 1024;
const attachmentLimit = 25 * 1024 * 1024;
const cacheLimit = 48 * 1024 * 1024;
const maxCachedAttachments = 12;
const queuedMessageStatuses = {
  CTA_PENDING: "Na fila",
  PENDING: "Na fila de envio",
  RETRY_WAIT: "Aguardando nova tentativa",
  PROCESSING: "Enviando",
};
const messageStatusLabels = {
  ...queuedMessageStatuses,
  UNCERTAIN: "Envio sem confirmação",
  SEND_UNCONFIRMED: "Envio sem confirmação",
  SUBMITTED: "Aceita para envio",
  SENT: "Enviada",
  SERVER_ACK: "Confirmada pelo WhatsApp",
  DELIVERED: "Entregue",
  READ: "Lida",
  PLAYED: "Reproduzida",
  ERROR: "Falha no envio",
  FAILED: "Falha no envio",
};
const sendErrors = {
  WHATSAPP_NOT_CONNECTED: "A conta de envio está offline. Confira as contas disponíveis neste chat.",
  CONVERSATION_PHONE_UNAVAILABLE: "O CRM ainda não tem um telefone confirmado para este contato.",
  MEK_DRY_RUN_BLOCKED: "O envio está indisponível enquanto o modo de teste estiver ativo.",
  CTA_UNSUPPORTED_PROVIDER: "A conta de envio não oferece suporte ao botão.",
  INVALID_CTA_URL: "Informe um título e uma URL HTTPS válida para o botão.",
  REQUEST_ID_CONFLICT: "O envio anterior já está registrado. Confira o histórico da conversa.",
  INVALID_PHONE_NUMBER: "Confira o número de destino.",
  INVALID_MESSAGE: "Escreva uma mensagem de até 4.000 caracteres.",
  INVALID_MESSENGER_MESSAGE: "Escreva uma mensagem de até 2.000 caracteres para o Messenger.",
  MESSENGER_REPLY_UNAVAILABLE: "O Messenger recebe respostas por até 24 horas após a última mensagem do contato.",
  MESSENGER_SEND_UNCONFIRMED: "O Messenger ainda não confirmou o envio. Confira o histórico.",
  SEND_UNCONFIRMED: "O envio ainda não foi confirmado. Acompanhe o histórico desta conversa.",
  SENT_BUT_PERSISTENCE_UNCONFIRMED: "O canal aceitou a mensagem e o registro ainda aguarda confirmação.",
  MESSENGER_SEND_FAILED: "A Meta recusou o envio. Confira a conexão da Página.",
  MESSAGE_STATE_UNAVAILABLE: "A resposta do WhatsApp chegou. Aguarde a atualização do histórico para verificar o envio.",
  SENT_BUT_PERSISTENCE_UNCONFIRMED: "O WhatsApp confirmou o envio. Aguarde a atualização do histórico.",
  SEND_FAILED: "O WhatsApp informou uma falha no envio.",
};
const rejectedSendCodes = new Set([
  "ACCOUNT_NOT_FOUND", "CONVERSATION_NOT_FOUND", "CONVERSATION_PHONE_UNAVAILABLE", "INVALID_CONVERSATION_QUERY",
  "INVALID_MESSAGE", "INVALID_MESSENGER_MESSAGE", "INVALID_PHONE_NUMBER", "INVALID_REQUEST_ID",
  "MEK_DRY_RUN_BLOCKED", "MESSENGER_REPLY_UNAVAILABLE",
]);
const quickReplyMediaErrors = {
  QUICK_REPLY_MEDIA_CHANGED: "A imagem mudou. Selecione a resposta rápida novamente para anexá-la.",
  QUICK_REPLY_MEDIA_NOT_FOUND: "A imagem foi removida. Selecione outra resposta rápida para anexar um arquivo.",
};
const state = {
  token: "",
  session: 0,
  accountRequest: null,
  accountsLoadedAt: 0,
  conversations: new Map(),
  drafts: new Map(),
  search: "",
  searchTimer: null,
  listCursor: null,
  listLoaded: false,
  listRequest: null,
  active: null,
  accounts: [],
  historicalAccounts: [],
  accountFilter: allAccounts,
  archivedView: false,
  archiveOrigin: "",
  archiveSelecting: false,
  archiveSelection: new Set(),
  archiveRequest: null,
  labelFolder: null,
  folders: new Map(),
  foldersTotal: null,
  foldersRequest: null,
  foldersLoadedAt: 0,
};
let authAttempt = 0;
const quickReplies = createQuickReplyPicker({
  root: byId("conversation-draft-area"),
  textarea: ui.draft,
  popup: byId("conversation-quick-replies"),
  list: byId("conversation-quick-reply-list"),
  status: byId("conversation-quick-reply-status"),
  getAccount: () => state.token && state.active && !ui.composer.hidden && !ui.draft.disabled ? ui.replyAccount.value : "",
  load: async (accountId, signal) => {
    const query = new URLSearchParams({ accountId });
    const { quickReplies } = await request(inboxQuickReplies + "?" + query, { signal });
    return quickReplies.filter(reply => !reply.media || Boolean(replyTarget(state.active)?.inboxConversationKey &&
      reply.media.type === "IMAGE" && /^[a-f0-9]{64}$/i.test(reply.media.sha256) &&
      imageTypes.has(mimeName(reply.media.mimeType))));
  },
  onInsert: insertQuickReply,
});
const draftMediaPreview = createQuickReplyMediaPreview({
  image: ui.draftAttachmentImage,
  status: ui.draftAttachmentStatus,
  load: loadDraftMedia,
  onError: (attachment, error) => {
    const thread = state.active;
    const draft = thread && state.drafts.get(thread.contact.key);
    if (draft?.media === attachment && !draft.attempt && discardUnavailableDraftMedia(draft, error.code)) {
      updateComposer();
    }
  },
});
const draftLinkPreview = createQuickReplyLinkPreview({
  card: byId("conversation-draft-link-preview"),
  image: byId("conversation-draft-link-preview-image"),
  domain: byId("conversation-draft-link-preview-domain"),
  title: byId("conversation-draft-link-preview-title"),
  description: byId("conversation-draft-link-preview-description"),
  load: async (accountId, message, signal) => {
    const { preview } = await request(inboxQuickReplies + "/link-preview", { body: { accountId, message }, signal });
    return preview;
  },
});

function savedToken() {
  try { return sessionStorage.getItem(sessionKey) || ""; }
  catch { return ""; }
}

function persistToken(token) {
  try {
    if (token) sessionStorage.setItem(sessionKey, token);
    else sessionStorage.removeItem(sessionKey);
  } catch {
    // A sessão continua disponível nesta página se o armazenamento estiver bloqueado.
  }
}

function note(element, message = "", tone = "") {
  if (element.textContent !== message) element.textContent = message;
  element.dataset.tone = tone;
}

function make(tag, className, text = "") {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

async function request(path, options = {}) {
  const { token = state.token, signal, body, method = body ? "POST" : "GET", expire = true, raw = false,
    accountId } = options;
  const session = state.session;
  const headers = { Accept: "application/json" };
  if (accountId) headers["X-MEK-Account"] = accountId;
  if (token) headers.Authorization = "Bearer " + token;
  if (body) headers["Content-Type"] = "application/json";
  const response = await fetch(path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
    signal,
  });
  if (response.status === 401 && expire && session === state.session) {
    lock("Entre novamente para acessar as conversas.");
  }
  if (raw && response.ok) return response;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || "A solicitação encontrou um erro.");
    error.status = response.status;
    error.code = data.error;
    throw error;
  }
  return data;
}

function clearConversationState() {
  ++state.session;
  quickReplies.close();
  draftMediaPreview.show(null);
  draftLinkPreview.clear();
  state.accountRequest?.abort();
  state.accountRequest = null;
  state.accountsLoadedAt = 0;
  state.listRequest?.abort();
  state.listRequest = null;
  state.archiveRequest?.abort();
  state.archiveRequest = null;
  state.archivedView = false;
  state.archiveOrigin = "";
  state.archiveSelecting = false;
  state.archiveSelection.clear();
  note(ui.archiveStatus);
  note(ui.threadArchiveStatus);
  clearFolders();
  releaseThread(state.active);
  state.active = null;
  state.listLoaded = false;
  state.listCursor = null;
  state.conversations.clear();
  state.drafts.clear();
  clearTimeout(state.searchTimer);
  state.searchTimer = null;
  state.search = "";
  ui.search.value = "";
  ui.draft.value = "";
  ui.newPhone.value = "";
  ui.newAccount.replaceChildren();
  ui.replyAccount.replaceChildren();
  delete ui.replyAccount.dataset.version;
  ui.list.replaceChildren();
  ui.messages.replaceChildren();
  ui.title.textContent = "";
  ui.detail.textContent = "";
  note(ui.listStatus);
  note(ui.threadStatus);
  note(ui.sendStatus);
  if (ui.newDialog.open) ui.newDialog.close();
  if (ui.labelDialog.open) ui.labelDialog.close();
  ui.labels.hidden = true;
  ui.labelList.replaceChildren();
  ui.emptyThread.hidden = false;
  ui.selected.hidden = true;
  ui.connection.hidden = true;
}

function lock(message = "", focus = false) {
  ++authAttempt;
  clearConversationState();
  persistToken("");
  state.token = "";
  state.accounts = [];
  state.historicalAccounts = [];
  state.accountFilter = allAccounts;
  ui.accounts.replaceChildren();
  ui.token.value = "";
  note(ui.loginStatus, message);
  ui.gate.hidden = false;
  ui.workspace.hidden = true;
  ui.openNew.hidden = true;
  ui.connection.hidden = true;
  ui.signOut.hidden = true;
  ui.loginButton.disabled = false;
  if (focus) ui.token.focus();
}

async function authenticate(token, remembered = false) {
  const attempt = ++authAttempt;
  ui.loginButton.disabled = true;
  note(ui.loginStatus, "Verificando acesso…");
  try {
    const access = await request("/api/admin/verify", { token, expire: false });
    if (!access.ok) throw new Error("Autorização indisponível.");
    const { accounts, historicalAccounts = accounts } = await request(inboxAccounts, { token, expire: false });
    if (attempt !== authAttempt) return;
    ++state.session;
    state.token = token;
    persistToken(token);
    ui.token.value = "";
    note(ui.loginStatus);
    ui.gate.hidden = true;
    ui.workspace.hidden = false;
    ui.signOut.hidden = false;
    state.accounts = accounts;
    state.historicalAccounts = historicalAccounts;
    state.accountsLoadedAt = Date.now();
    applyAccountFilter(allAccounts, "accounts");
    if (!remembered) ui.accounts.querySelector('[aria-pressed="true"]')?.focus();
  } catch (error) {
    if (attempt !== authAttempt) return;
    if (error.status === 401) persistToken("");
    note(ui.loginStatus, error.status === 401 ? "Confira o token administrativo." : "Não foi possível verificar o acesso. Tente novamente.", "error");
  } finally {
    if (attempt === authAttempt) ui.loginButton.disabled = false;
  }
}

function renderAccounts() {
  const focused = ui.accounts.contains(document.activeElement) ? document.activeElement.dataset.account : "";
  let nextFocus;
  const filters = [{ id: allAccounts, name: "Todas as contas" }, ...state.accounts];
  ui.accounts.replaceChildren(...filters.map(account => {
    const entry = make("li");
    const button = make("button", "conversation-row");
    const content = make("span", "conversation-row-content");
    const number = account.phone ? formatPhone(account.phone) : "";
    button.type = "button";
    button.dataset.account = account.id;
    button.setAttribute("aria-pressed", String(!state.archivedView && account.id === state.accountFilter));
    const status = account.connected ? "Conectado" : ({
      DRY_RUN: "Modo de teste", ERROR: "Erro", QR: "Pareamento pendente",
      DISCONNECTED: "Desconectado", LOGGED_OUT: "Desconectado",
    }[account.status] || "Aguardando conexão");
    content.append(make("span", "conversation-row-title", accountCaption(account)));
    if (account.id !== allAccounts) {
      content.append(make("span", "conversation-row-preview", [number, status].filter(Boolean).join(" · ")));
    }
    button.append(content);
    entry.append(button);
    if (account.id === focused) nextFocus = button;
    return entry;
  }));
  nextFocus?.focus({ preventScroll: true });
}

function accountFor(id) {
  return state.accounts.find(account => account.id === id);
}

function displayAccountFor(id) {
  return accountFor(id) || state.historicalAccounts.find(account => account.id === id);
}

function renderArchiveOrigins() {
  const all = make("option", "", "Todas as origens");
  all.value = "";
  ui.archiveOrigin.replaceChildren(all, ...state.historicalAccounts.map(account => {
    const name = accountCaption(account) || account.id;
    const option = make("option", "", account.retired ? name + " (conta removida)" : name);
    option.value = account.id;
    return option;
  }));
  ui.archiveOrigin.value = state.archiveOrigin;
}

function renderArchiveView() {
  const archived = state.archivedView;
  ui.listTitle.textContent = archived ? "Arquivadas" : "Histórico";
  ui.archiveToggle.textContent = archived ? "Voltar ao histórico" : "Arquivadas";
  ui.archiveToggle.setAttribute("aria-pressed", String(archived));
  ui.accountName.hidden = archived;
  ui.folderNav.hidden = archived;
  ui.foldersStatus.hidden = archived;
  ui.archiveOriginField.hidden = !archived || !state.historicalAccounts.length;
  ui.openNew.hidden = archived || !state.accounts.some(account => account.provider === "BAILEYS");
  renderArchiveOrigins();
}

function showArchive(archived) {
  if (state.archivedView !== archived) {
    clearTimeout(state.searchTimer);
    state.searchTimer = null;
    state.search = ui.search.value.trim();
    state.archivedView = archived;
    state.archiveOrigin = "";
    if (!archived && state.accountFilter !== allAccounts && !accountFor(state.accountFilter)) {
      state.accountFilter = allAccounts;
      ui.accountName.textContent = "Todas as contas";
      clearFolders();
      renderFolders();
    }
    state.foldersRequest?.abort();
    state.foldersRequest = null;
    note(ui.archiveStatus);
    renderArchiveView();
    renderAccounts();
    resetList();
    if (!archived) void loadLabelFolders();
  }
  ui.workspace.dataset.view = "list";
  ui.search.focus({ preventScroll: true });
}

function applyAccountFilter(id, view = "list") {
  state.accountFilter = id;
  state.archivedView = false;
  state.archiveOrigin = "";
  note(ui.archiveStatus);
  clearFolders();
  ui.accountName.textContent = id === allAccounts ? "Todas as contas" : accountCaption(accountFor(id));
  ui.workspace.dataset.view = view;
  renderArchiveView();
  note(ui.accountsStatus, state.accounts.length ? "" : "Cadastre uma conta em Administração.");
  renderAccounts();
  renderFolders();
  void loadLabelFolders();
  resetList();
  if (view === "list") ui.search.focus({ preventScroll: true });
}

const asDate = (input) => {
  const parsed = input ? new Date(input) : null;
  return parsed && Number.isFinite(parsed.getTime()) ? parsed : null;
};

function conversationTime(input) {
  const date = asDate(input);
  if (!date) return "";
  return date.toDateString() === new Date().toDateString() ? clock.format(date) : shortDate.format(date);
}

function compareIds(first, second) {
  const a = String(first ?? 0);
  const b = String(second ?? 0);
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

function compareTimes(first, second) {
  const milliseconds = (asDate(first)?.getTime() || 0) - (asDate(second)?.getTime() || 0);
  if (milliseconds) return milliseconds;
  const micros = value => Number(/\.\d{3}(\d{1,3})(?:Z|[+-]\d{2}:?\d{2})$/i.exec(value || "")?.[1]?.padEnd(3, "0") || 0);
  return micros(first) - micros(second);
}

function formatPhone(phone) {
  const digits = String(phone);
  const brazilian = /^55(\d{2})(\d{4,5})(\d{4})$/.exec(digits);
  return brazilian ? `+55 (${brazilian[1]}) ${brazilian[2]}-${brazilian[3]}` : "+" + digits;
}

function titleFor(contact) {
  if (contact.customerName) return contact.customerName;
  if (contact.phone) return formatPhone(contact.phone);
  const jid = contact.jid || contact.key.slice(4);
  const label = isMessenger(contact) ? "Messenger" : jid.endsWith("@g.us") ? "Grupo" : "Contato";
  const identifier = jid.split("@", 1)[0];
  return identifier ? `${label} · ${identifier}` : label;
}

function isMessenger(contact) {
  return /^(?:jid:)?[1-9]\d{3,29}@messenger$/.test(contact?.jid || contact?.key || "");
}

function replyTarget(thread) {
  if (!thread?.ownerAccountId) return null;
  const { contact, phone } = thread;
  const key = thread.localKey || (contact.jid ? "jid:" + contact.jid : contact.key);
  const messenger = /^jid:([1-9]\d{3,29})@messenger$/.exec(key);
  if (messenger) {
    return { messenger: true, recipient: messenger[1] };
  }
  const inboxKey = thread.inboxKey || contact.key;
  if (!contact.isNew && /^phone:[1-9]\d{9,14}$/.test(inboxKey)) return { inboxConversationKey: inboxKey };
  if (contact.isNew && /^[1-9]\d{9,14}$/.test(phone || "")) return { phone: "+" + phone };
  if (thread.replyRoute?.account_id === thread.ownerAccountId && inboxKey.startsWith("account:" + thread.ownerAccountId + ":jid:")) {
    return { inboxConversationKey: inboxKey };
  }
  return null;
}

function eligibleReplyAccounts(thread, target = replyTarget(thread)) {
  if (!target) return [];
  const owner = accountFor(thread.ownerAccountId);
  if (target.messenger) return owner && thread.messengerReplyAvailable ? [owner] : [];

  const sharedPhone = target.inboxConversationKey?.startsWith("phone:");
  const connected = state.accounts.filter(account => account.provider === "BAILEYS" && account.connected === true &&
    (account.id === owner?.id || sharedPhone));
  if (connected.length) return connected;
  return owner?.provider === "BAILEYS" && owner.status !== "DRY_RUN" ? [owner] : [];
}

function selectReplyAccount(thread, accounts, draft) {
  if (draft.sending) return;
  if (draft.attempt) {
    thread.replyAccountId = draft.attempt.account.id;
    return;
  }
  const candidates = [thread.preferredReplyAccountId, thread.ownerAccountId, thread.replyAccountId];
  thread.replyAccountId = candidates.find(id => accounts.some(account => account.id === id)) || accounts[0]?.id || null;
}

function contentFor(content, type) {
  return content || messageTypeLabels[type] || "Conteúdo indisponível";
}

function labelGroupKey(label) {
  return JSON.stringify([label.name, label.color ?? null]);
}

function groupLabels(labels) {
  const groups = new Map();
  for (const label of labels) {
    const key = labelGroupKey(label);
    if (!groups.has(key)) groups.set(key, { name: label.name, color: label.color, labels: [] });
    groups.get(key).labels.push(label);
  }
  return new Map([...groups].sort(([, a], [, b]) => a.name.localeCompare(b.name, "pt-BR")));
}

function labelDot(index) {
  const dot = make("span", "conversation-label-dot");
  dot.setAttribute("aria-hidden", "true");
  if (Number.isInteger(index) && labelColors[index]) dot.style.setProperty("--label-color", labelColors[index]);
  return dot;
}

function labelCount(value) {
  if (value == null) return null;
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

function folderCount(group) {
  return labelCount(group.labels[0].groupCount) ??
    group.labels.reduce((total, label) => total + (labelCount(label.count) ?? 0), 0);
}

function renderFolders() {
  const focused = ui.folders.contains(document.activeElement) ? document.activeElement.dataset.folder : undefined;
  let focus;
  const entry = (key, name, color, count) => {
    const item = make("li");
    const button = make("button", "conversation-folder");
    button.type = "button";
    button.dataset.folder = key ?? "";
    button.setAttribute("aria-pressed", String(state.labelFolder === key));
    if (key !== null) button.append(labelDot(color));
    button.append(make("span", "conversation-folder-name", name));
    if (count !== null) button.append(make("span", "conversation-folder-count", countFormat.format(count)));
    button.title = name;
    item.append(button);
    if (button.dataset.folder === focused) focus = button;
    return item;
  };
  ui.folders.replaceChildren(entry(null, "Todas", null, state.foldersTotal),
    ...[...state.folders].map(([key, group]) => entry(key, group.name, group.color, folderCount(group))));
  if (focused !== undefined) (focus || ui.folders.querySelector('[aria-pressed="true"]'))?.focus({ preventScroll: true });
}

function clearFolders() {
  state.foldersRequest?.abort();
  state.foldersRequest = null;
  state.foldersLoadedAt = 0;
  state.folders = new Map();
  state.foldersTotal = null;
  state.labelFolder = null;
  ui.folders.replaceChildren();
  note(ui.foldersStatus);
}

async function loadLabelFolders({ force = false, refreshList = true } = {}) {
  if (!state.token || state.archivedView || (!force && (state.foldersRequest || Date.now() - state.foldersLoadedAt < 25_000))) return;
  state.foldersRequest?.abort();
  const controller = new AbortController();
  state.foldersRequest = controller;
  const filter = state.accountFilter;
  const query = filter === allAccounts ? "" : "?" + new URLSearchParams({ accountId: filter });
  try {
    const result = await request(inboxLabels + query, { signal: controller.signal });
    if (state.foldersRequest !== controller) return;
    state.foldersLoadedAt = Date.now();
    const prior = state.folders.get(state.labelFolder);
    state.folders = groupLabels(result.labels);
    state.foldersTotal = labelCount(result.totalCount);
    const current = state.folders.get(state.labelFolder);
    if (!current) state.labelFolder = null;
    renderFolders();
    note(ui.foldersStatus);
    const ids = group => group.labels.map(label => label.id).sort().join(",");
    if (prior && (!current || ids(prior) !== ids(current) || (refreshList && folderCount(prior) !== folderCount(current)))) {
      resetList();
    }
  } catch (error) {
    if (error.name !== "AbortError" && state.foldersRequest === controller) {
      note(ui.foldersStatus, "Não foi possível carregar as etiquetas.", "error");
    }
  } finally {
    if (state.foldersRequest === controller) state.foldersRequest = null;
  }
}

function renderConversations() {
  const focused = ui.list.contains(document.activeElement) ? document.activeElement.dataset : {};
  const conversations = [...state.conversations.values()].sort((a, b) =>
    compareTimes(b.lastAt, a.lastAt) || compareIds(b.lastId, a.lastId));
  const fragment = document.createDocumentFragment();
  let nextFocus;
  for (const item of conversations) {
    const row = make("button", "conversation-row");
    row.type = "button";
    row.dataset.key = item.key;
    row.setAttribute("aria-pressed", String(state.active?.contact.key === item.key));
    const preview = make("span", "conversation-row-content");
    const direction = item.lastDirection === "OUTBOUND" ? "Você: " : "";
    preview.append(
      make("span", "conversation-row-title", titleFor(item)),
      make("span", "conversation-row-preview", direction + contentFor(item.lastContent, item.lastType)),
    );
    const lastAccount = displayAccountFor(item.lastAccountId);
    if (lastAccount) preview.append(make("span", "conversation-row-origin", accountCaption(lastAccount)));
    const date = make("time", "conversation-row-time", conversationTime(item.lastAt));
    if (asDate(item.lastAt)) date.dateTime = item.lastAt;
    row.append(preview, date);
    const entry = make("li");
    if (state.archiveSelecting) {
      entry.className = "conversation-list-choice";
      const check = make("input");
      check.type = "checkbox";
      check.dataset.archiveKey = item.key;
      check.checked = state.archiveSelection.has(item.key);
      check.disabled = Boolean(state.archiveRequest) || (!check.checked && state.archiveSelection.size >= archiveBatchLimit);
      check.setAttribute("aria-label", "Selecionar " + titleFor(item));
      const label = make("label", "conversation-list-choice-check");
      label.append(check);
      entry.append(label);
      if (item.key === focused.archiveKey) nextFocus = check;
    }
    entry.append(row);
    fragment.append(entry);
    if (item.key === focused.key) nextFocus = row;
  }
  ui.list.replaceChildren(fragment);
  nextFocus?.focus({ preventScroll: true });
  renderArchiveActions();
}

function renderArchiveActions() {
  const count = state.archiveSelection.size;
  const selecting = state.archiveSelecting && state.conversations.size > 0;
  const busy = Boolean(state.archiveRequest);
  ui.archiveSelect.hidden = !state.conversations.size;
  ui.archiveSelect.disabled = busy;
  ui.archiveSelect.textContent = selecting ? "Cancelar seleção" : "Selecionar";
  ui.archiveSelect.setAttribute("aria-pressed", String(selecting));
  ui.archiveBulk.hidden = !selecting;
  ui.archiveBulk.disabled = busy || !count;
  ui.archiveBulk.textContent = (state.archivedView ? "Desarquivar" : "Arquivar") + (count ? " (" + countFormat.format(count) + ")" : "");
}

function resetList() {
  state.listRequest?.abort();
  state.listRequest = null;
  state.listLoaded = false;
  state.listCursor = null;
  state.conversations.clear();
  state.archiveSelecting = false;
  state.archiveSelection.clear();
  ui.list.replaceChildren();
  renderArchiveActions();
  ui.moreConversations.hidden = true;
  void loadConversations();
}

async function loadConversations({ more = false, quiet = false } = {}) {
  if (!state.token || state.listRequest || (more && !state.listCursor)) return;
  const controller = new AbortController();
  state.listRequest = controller;
  const archived = state.archivedView;
  const search = new URLSearchParams({ account: archived ? allAccounts : state.accountFilter, search: state.search, limit: "30" });
  const folder = archived ? null : state.folders.get(state.labelFolder);
  if (archived) {
    search.set("archived", "1");
    if (state.archiveOrigin) search.set("originAccountId", state.archiveOrigin);
  }
  if (folder) search.set("labels", folder.labels.map(label => label.id).join(","));
  if (more) search.set("before", state.listCursor);
  if (!quiet) note(ui.listStatus, "Carregando conversas…");
  ui.moreConversations.disabled = true;
  try {
    const result = await request(inbox + "?" + search, { signal: controller.signal });
    if (state.listRequest !== controller) return;
    let changed = !state.listLoaded;
    if (!state.listLoaded || more) state.listCursor = result.nextBefore;
    if (!more && state.listLoaded) {
      const visible = new Set(result.conversations.map(item => item.key));
      const boundary = result.conversations.at(-1);
      if (!result.nextBefore) state.listCursor = null;
      for (const [key, item] of state.conversations) {
        if (visible.has(key)) continue;
        if (!result.nextBefore || (boundary && (compareTimes(item.lastAt, boundary.lastAt) ||
            compareIds(item.lastId, boundary.lastId)) >= 0)) {
          state.conversations.delete(key);
          state.archiveSelection.delete(key);
          changed = true;
        }
      }
    }
    state.listLoaded = true;
    for (const item of result.conversations) {
      const previous = state.conversations.get(item.key);
      if (!previous || previous.lastId !== item.lastId || previous.lastContent !== item.lastContent ||
          previous.lastAt !== item.lastAt || previous.customerName !== item.customerName ||
          previous.lastAccountId !== item.lastAccountId) changed = true;
      state.conversations.set(item.key, item);
      if (typeof item.archived === "boolean" && state.active?.contact.key === item.key &&
          state.active.archived !== item.archived && !state.archiveRequest) {
        state.active.archived = item.archived;
        renderThreadHeading(state.active);
      }
    }
    if (changed) renderConversations();
    ui.moreConversations.hidden = !state.listCursor;
    note(ui.listStatus, state.conversations.size ? "" : state.search ? "Nenhuma conversa encontrada." :
      archived ? "Nenhuma conversa arquivada." : folder ? "Nenhuma conversa nesta pasta." : "Ainda não há conversas no histórico.");
  } catch (error) {
    if (error.name !== "AbortError" && state.listRequest === controller) {
      note(ui.listStatus, "Não foi possível carregar as conversas. Tentando novamente.", "error");
    }
  } finally {
    if (state.listRequest === controller) {
      state.listRequest = null;
      ui.moreConversations.disabled = false;
    }
  }
}

async function setArchived(keys, archived, thread = null) {
  if (!state.token || state.archiveRequest || !keys.length || keys.length > archiveBatchLimit) return;
  const controller = new AbortController();
  state.archiveRequest = controller;
  const focus = document.activeElement;
  const status = () => thread && state.active === thread ? ui.threadArchiveStatus : ui.archiveStatus;
  note(status(), "Atualizando…");
  renderConversations();
  if (state.active) renderThreadHeading(state.active);
  let changed = false;
  try {
    const result = await request(inbox + "/archive", { method: "PATCH", body: { keys, archived }, signal: controller.signal });
    if (state.archiveRequest !== controller) return;
    const current = state.active;
    const currentKey = current?.inboxKey || current?.contact.key;
    if (currentKey && (keys.includes(currentKey) || result.keys?.includes(currentKey))) current.archived = archived;
    const count = result.count ?? keys.length;
    const label = count === 1 ? "1 conversa" : countFormat.format(count) + " conversas";
    note(status(), label + (archived ? (count === 1 ? " arquivada." : " arquivadas.") :
      (count === 1 ? " desarquivada." : " desarquivadas.")), "success");
    changed = true;
    state.foldersLoadedAt = 0;
    resetList();
    void loadLabelFolders();
  } catch (error) {
    if (state.archiveRequest !== controller) return;
    note(status(), error.message || "Não foi possível atualizar o arquivamento.", "error");
  } finally {
    if (state.archiveRequest === controller) {
      state.archiveRequest = null;
      renderConversations();
      if (state.active) renderThreadHeading(state.active);
      if (focus === ui.threadArchive && state.active === thread) ui.threadArchive.focus({ preventScroll: true });
      if (focus === ui.archiveBulk && changed) ui.search.focus({ preventScroll: true });
    }
  }
}

function draftFor(key) {
  if (!state.drafts.has(key)) {
    state.drafts.set(key, { text: "", media: null, cta: null, linkPreviewAccountId: null, attempt: null, sending: false, notice: "", tone: "" });
  }
  return state.drafts.get(key);
}

function renderDraftMedia(attachment, sending = false) {
  ui.draftAttachment.hidden = !attachment;
  ui.draftAttachmentName.textContent = attachment ? downloadName(attachment.fileName, "IMAGE") : "";
  ui.draftAttachmentRemove.disabled = sending;
  draftMediaPreview.show(attachment);
}

async function loadDraftMedia(attachment, signal) {
  const query = new URLSearchParams({ accountId: attachment.accountId, revision: attachment.revision });
  const path = inboxQuickReplies + "/" + encodeURIComponent(attachment.id) + "/media?" + query;
  const response = await request(path, { signal, raw: true });
  const mime = mimeName(response.headers.get("Content-Type"));
  if (!imageTypes.has(mime) || mime !== mimeName(attachment.mimeType)) {
    await response.body?.cancel().catch(() => {});
    throw new Error("ATTACHMENT_TYPE_UNAVAILABLE");
  }
  return readAttachment(response, mime, attachmentLimit);
}

function discardUnavailableDraftMedia(draft, code) {
  if (!Object.hasOwn(quickReplyMediaErrors, code)) return false;
  draft.media = null;
  draft.attempt = null;
  draft.notice = quickReplyMediaErrors[code];
  draft.tone = "error";
  return true;
}

function wantsDraftLinkPreview(draft, target, accountId) {
  return Boolean(!draft.media && target.inboxConversationKey && accountId &&
    !draft.cta && draft.linkPreviewAccountId === accountId && quickReplyLink(draft.text));
}

function updateDraftCta(draft, locked, limit) {
  const fields = draft.cta;
  const cta = normalizeMessageCta(fields);
  const tooLong = draft.text.trim().length > limit;
  if (ctaTitle.value !== (fields?.title ?? "")) ctaTitle.value = fields?.title ?? "";
  if (ctaUrl.value !== (fields?.url ?? "")) ctaUrl.value = fields?.url ?? "";
  ctaPreview.textContent = fields && !cta ? "Informe um título e uma URL HTTPS válida."
    : tooLong ? "A mensagem ultrapassa o limite de caracteres."
    : cta ? "Botão · " + cta.title + " → " + cta.url
    : "O botão abre o endereço no WhatsApp do destinatário.";
  ctaTitle.disabled = ctaUrl.disabled = ctaRemove.disabled = locked;
  ctaRemove.hidden = !fields;
  return { cta, invalid: Boolean(fields && !cta) || tooLong };
}

function updateComposer() {
  const thread = state.active;
  const target = replyTarget(thread);
  ui.composer.hidden = !target;
  ui.readonly.hidden = Boolean(target);
  if (!target) {
    quickReplies.close();
    renderDraftMedia(null);
    draftLinkPreview.clear();
    return;
  }
  const draft = draftFor(thread.contact.key);
  const accounts = draft.attempt
    ? [accountFor(draft.attempt.account.id) || draft.attempt.account] : eligibleReplyAccounts(thread, target);
  selectReplyAccount(thread, accounts, draft);
  if (draft.media && (!target.inboxConversationKey || draft.media.accountId !== thread.replyAccountId)) {
    draft.media = null;
    draft.attempt = null;
  }
  if (draft.linkPreviewAccountId !== thread.replyAccountId || !target.inboxConversationKey) {
    draft.linkPreviewAccountId = null;
  }
  if (draft.cta?.accountId && draft.cta.accountId !== thread.replyAccountId) draft.cta = null;
  const unavailable = !accounts.some(account => account.id === thread.replyAccountId);
  const senderLocked = draft.sending || Boolean(draft.attempt);
  renderReplyOptions(thread, accounts, senderLocked);
  renderTakeover(thread, target, accounts, senderLocked);
  if (ui.draft.value !== draft.text) ui.draft.value = draft.text;
  renderDraftMedia(draft.media, draft.sending);
  const previewAccount = !draft.sending && ui.workspace.dataset.view === "thread" &&
    wantsDraftLinkPreview(draft, target, thread.replyAccountId) ? thread.replyAccountId : "";
  draftLinkPreview.update(previewAccount, draft.text);
  ui.draftLinkPreviewRemove.disabled = Boolean(draft.attempt);
  ui.draft.maxLength = target.messenger ? 2000 : 4000;
  ctaEditor.hidden = Boolean(target.messenger);
  if (target.messenger) ctaEditor.open = false;
  const { cta, invalid } = updateDraftCta(draft, senderLocked, ui.draft.maxLength);
  ui.draft.required = !draft.media && !cta;
  ui.draft.placeholder = draft.media ? "Adicione uma legenda, se quiser" : "Escreva uma mensagem ou digite /";
  ui.draft.disabled = draft.sending || (target.messenger && unavailable);
  ui.send.disabled = draft.sending || unavailable || invalid || (!draft.media && !draft.text.trim() && !cta);
  ui.send.textContent = draft.sending ? "Enviando…" : "Enviar";
  const queuedNote = !target.messenger && !unavailable && !accountFor(thread.replyAccountId)?.connected
    ? "Conta de envio offline. A mensagem entrará na fila." : "";
  const unavailableNote = target.messenger
    ? thread.loaded ? "A resposta fica disponível por 24 horas após a última mensagem, com a Página conectada." : ""
    : accounts.length ? "Escolha a conta para continuar o envio."
      : "Nenhuma conta elegível está disponível para este envio.";
  note(ui.sendStatus, draft.notice || (unavailable ? unavailableNote : queuedNote), draft.tone);
  quickReplies.sync();
}

function renderTakeover(thread, target, accounts, sending) {
  const owner = accountFor(thread.ownerAccountId);
  const offline = owner && !owner.connected && !thread.contact.isNew && !target.messenger;
  ui.takeover.hidden = !offline;
  const alternates = offline ? accounts.filter(account => account.id !== owner.id) : [];
  const account = alternates.find(item => item.id === thread.replyAccountId) || alternates[0];
  ui.assume.hidden = !account;
  ui.assume.disabled = sending;
  ui.assume.dataset.accountId = account?.id || "";
  if (account) ui.assume.textContent = "Assumir com " + accountCaption(account);
}

function renderReplyOptions(thread, accounts, sending) {
  const selected = accounts.some(account => account.id === thread.replyAccountId) ? thread.replyAccountId : "";
  const options = accounts.map(account => ({ id: account.id, caption: accountCaption(account) }));
  if (!selected) options.unshift({ id: "", caption: accounts.length ? "Selecione uma conta" : "Nenhuma conta disponível" });
  const version = JSON.stringify(options);
  if (ui.replyAccount.dataset.version !== version) {
    ui.replyAccount.replaceChildren(...options.map(account => {
      const option = make("option", "", account.caption);
      option.value = account.id;
      option.disabled = !account.id;
      return option;
    }));
    ui.replyAccount.dataset.version = version;
  }
  ui.replyAccount.value = selected;
  ui.replyAccount.disabled = sending || accounts.length === 0 || (accounts.length === 1 && Boolean(selected));
}

function renderThreadHeading(thread) {
  const { contact, ownerAccountId } = thread;
  ui.title.textContent = titleFor(contact);
  const target = replyTarget(thread);
  const channel = target?.messenger ? "Messenger" : target ? "WhatsApp" : "Histórico em modo de consulta";
  const details = [accountCaption(displayAccountFor(ownerAccountId)), channel, thread.archived ? "Arquivada" : ""];
  if (contact.customerName && thread.phone) details.push(formatPhone(thread.phone));
  ui.detail.textContent = details.filter(Boolean).join(" · ");
  ui.labels.hidden = !thread.loaded || !thread.inboxKey || !ownerAccountId;
  ui.threadArchive.hidden = !thread.inboxKey;
  ui.threadArchive.disabled = Boolean(state.archiveRequest);
  ui.threadArchive.textContent = thread.archived ? "Desarquivar" : "Arquivar";
}

function openConversation(contact, focus = "title") {
  if (state.active?.contact.key !== contact.key) {
    releaseThread(state.active);
    state.active = {
      contact, records: new Map(), views: new Map(), attachments: new Map(), cache: new Map(),
      cacheBytes: 0, previewQueue: new Set(), previewsLoading: 0,
      cursor: null, loaded: false, request: null, labels: new Map(), labelEdits: new Set(),
      labelRequest: null, labelsLoadedAt: 0, labelsRevision: 0,
      ownerAccountId: contact.ownerAccountId, phone: contact.phone, archived: contact.archived === true,
    };
    ui.messages.replaceChildren();
    ui.log.scrollTop = 0;
    ui.older.hidden = true;
    note(ui.threadStatus);
    note(ui.threadArchiveStatus);
    ui.labelList.replaceChildren();
  } else if (typeof contact.archived === "boolean") {
    state.active.archived = contact.archived;
  }
  const thread = state.active;
  ui.workspace.dataset.view = "thread";
  ui.emptyThread.hidden = true;
  ui.selected.hidden = false;
  renderThreadHeading(thread);
  updateComposer();
  renderConversations();
  if (focus === "draft" && replyTarget(thread) && !ui.draft.disabled) ui.draft.focus();
  else ui.title.focus({ preventScroll: true });
  if (!thread.loaded) void loadMessages();
  renderConnection();
}

function releaseThread(thread) {
  if (!thread) return;
  quickReplies.close();
  draftMediaPreview.show(null);
  draftLinkPreview.clear();
  thread.request?.abort();
  thread.labelRequest?.abort();
  thread.imageObserver?.disconnect();
  thread.previewQueue.clear();
  for (const attachment of thread.attachments.values()) {
    attachment.controller?.abort();
    clearAttachment(thread, attachment);
  }
  thread.attachments.clear();
}

function conversationLabelsPath(thread) {
  return inbox + "/" + encodeURIComponent(thread.inboxKey || thread.contact.key) + "/labels";
}

function renderCustomerLabels(thread) {
  const labels = [...thread.labels.values()].filter(label => label.assigned);
  ui.labelList.replaceChildren(...[...groupLabels(labels).values()].map(group => {
    const item = make("li");
    item.append(labelDot(group.color), make("span", "", group.name));
    return item;
  }));
}

function accountLabelKey(label) {
  return JSON.stringify([label.accountId, label.id]);
}

function labelOption(thread, label, grouped) {
  const key = accountLabelKey(label);
  const pending = thread.labelEdits.has(key);
  const wrapper = make("label", "conversation-label-option");
  const check = make("input");
  check.type = "checkbox";
  check.dataset.label = key;
  check.checked = label.assigned === true;
  check.disabled = label.editable === false || !accountFor(label.accountId);
  check.setAttribute("aria-disabled", String(pending || check.disabled));
  const content = make("span", "conversation-label-option-content");
  const account = accountCaption(accountFor(label.accountId)) || label.accountId;
  const title = make("span", "conversation-label-option-title");
  if (!grouped) title.append(labelDot(label.color));
  title.append(document.createTextNode(grouped ? account : label.name));
  content.append(title);
  const sync = pending ? "Atualizando…" : (label.assigned || ["PENDING", "OFFLINE", "FAILED", "APPLIED"].includes(label.syncStatus))
    ? labelSyncLabels[label.syncStatus] : "";
  const details = [grouped ? "" : account, sync].filter(Boolean);
  if (details.length) content.append(make("small", "conversation-label-option-detail", details.join(" · ")));
  wrapper.append(check, content);
  return wrapper;
}

function renderLabelOptions(thread) {
  const focused = ui.labelOptions.contains(document.activeElement) ? document.activeElement.dataset.label : null;
  const groups = [...groupLabels(thread.labels.values()).values()];
  ui.labelOptions.replaceChildren(...groups.map(group => {
    if (group.labels.length === 1) return labelOption(thread, group.labels[0], false);
    const fieldset = make("fieldset", "conversation-label-group");
    const legend = make("legend");
    const title = make("span", "conversation-label-option-title");
    title.append(labelDot(group.color), document.createTextNode(group.name));
    legend.append(title);
    fieldset.append(legend, ...group.labels.map(label => labelOption(thread, label, true)));
    return fieldset;
  }));
  if (focused) {
    [...ui.labelOptions.querySelectorAll("input")].find(input => input.dataset.label === focused)?.focus({ preventScroll: true });
  }
}

async function loadCustomerLabels(thread, edit = false) {
  if (state.active !== thread || !thread.inboxKey) return;
  if (edit) {
    ui.createLabel.hidden = !thread.contact.customerId || !accountFor(thread.ownerAccountId);
    ui.createLabelSave.disabled = Boolean(thread.creatingLabel);
    ui.createLabel.reset();
    renderLabelOptions(thread);
    note(ui.labelStatus, "Carregando etiquetas…");
    if (!ui.labelDialog.open) {
      ui.labelDialog.showModal();
      ui.labelCancel.focus({ preventScroll: true });
    }
  }
  if (thread.labelEdits.size) {
    if (edit) note(ui.labelStatus);
    return;
  }
  if (!edit && (thread.labelRequest || Date.now() - thread.labelsLoadedAt < 25_000)) return;
  thread.labelRequest?.abort();
  const controller = new AbortController();
  thread.labelRequest = controller;
  try {
    const { labels } = await request(conversationLabelsPath(thread), { signal: controller.signal });
    if (state.active !== thread || thread.labelRequest !== controller || thread.labelEdits.size) return;
    thread.labelsLoadedAt = Date.now();
    thread.labels = new Map(labels.map(label => [accountLabelKey(label), label]));
    renderCustomerLabels(thread);
    if (ui.labelDialog.open) {
      renderLabelOptions(thread);
      if (!labels.length || edit) note(ui.labelStatus, labels.length ? "" : "Ainda não há etiquetas para esta conversa.");
    }
  } catch (error) {
    if (error.name !== "AbortError" && edit && state.active === thread && ui.labelDialog.open) {
      note(ui.labelStatus, "Não foi possível carregar as etiquetas.", "error");
    }
  } finally {
    if (thread.labelRequest === controller) thread.labelRequest = null;
  }
}

async function setConversationLabel(thread, label, assigned) {
  const key = accountLabelKey(label);
  if (thread.labelEdits.has(key) || label.editable === false || !accountFor(label.accountId) || label.assigned === assigned) return;
  const session = state.session;
  const revision = thread.labelsRevision;
  const current = () => state.session === session && state.active === thread && thread.labelsRevision === revision;
  thread.labelRequest?.abort();
  thread.labelRequest = null;
  thread.labelEdits.add(key);
  thread.labels.set(key, { ...label, assigned });
  if (current()) {
    renderCustomerLabels(thread);
    if (ui.labelDialog.open) {
      renderLabelOptions(thread);
      note(ui.labelStatus);
    }
  }
  try {
    const { label: changed } = await request(conversationLabelsPath(thread), {
      method: "PATCH", body: { accountId: label.accountId, labelId: label.id, assigned },
    });
    if (!changed) throw new Error("Etiqueta indisponível.");
    if (state.session !== session) return;
    if (current()) thread.labels.set(key, { ...label, ...changed });
    void loadLabelFolders({ force: true, refreshList: false });
    if (state.labelFolder !== null) resetList();
  } catch (error) {
    if (!current()) return;
    thread.labels.set(key, label);
    note(ui.labelDialog.open ? ui.labelStatus : ui.threadStatus, error.message || "Não foi possível atualizar a etiqueta.", "error");
  } finally {
    thread.labelEdits.delete(key);
    if (current()) {
      renderCustomerLabels(thread);
      if (ui.labelDialog.open) renderLabelOptions(thread);
    }
  }
}

function mimeName(value) {
  return typeof value === "string" ? value.split(";", 1)[0].trim().toLowerCase() : "";
}

function attachmentMode(type, mime) {
  if (["IMAGE", "STICKER"].includes(type) && imageTypes.has(mime)) return "image";
  if (["AUDIO", "VOICE", "PTT"].includes(type) && audioTypes.has(mime)) return "audio";
  if (type === "VIDEO" && videoTypes.has(mime)) return "video";
  return "download";
}

function downloadName(value, type) {
  const clean = typeof value === "string" ? value.replace(/[\/\\<>:"|?*\u0000-\u001f\u007f]/g, "_").trim() : "";
  const extensions = { IMAGE: ".img", AUDIO: ".audio", PTT: ".audio", VOICE: ".audio", VIDEO: ".video", STICKER: ".webp" };
  return clean.slice(0, 120) || "anexo" + (extensions[type] || "");
}

function attachmentDetails(info) {
  const size = Number(info.size);
  const length = Math.floor(Number(info.duration));
  const details = [];
  if (Number.isFinite(size) && size > 0) {
    const mb = size >= 1024 * 1024;
    const count = Math.round(size / (mb ? 1024 * 1024 : 1024) * 10) / 10;
    details.push(count.toLocaleString("pt-BR") + (mb ? " MB" : " KB"));
  }
  if (Number.isSafeInteger(length) && length > 0) {
    details.push(`${Math.floor(length / 60)}:${String(length % 60).padStart(2, "0")}`);
  }
  return details.join(" · ");
}

function clearAttachment(thread, attachment) {
  const asset = attachment.asset;
  if (!asset) return;
  attachment.preview.querySelectorAll("audio, video").forEach(node => node.pause());
  URL.revokeObjectURL(asset.url);
  thread.cache.delete(attachment.id);
  thread.cacheBytes -= asset.size;
  attachment.asset = null;
  attachment.preview.replaceChildren();
  attachment.button.hidden = false;
}

function renderAttachment(thread, attachment, blob, mode) {
  while (thread.cache.size && (thread.cache.size >= maxCachedAttachments || thread.cacheBytes + blob.size > cacheLimit)) {
    clearAttachment(thread, thread.cache.values().next().value);
  }
  const url = URL.createObjectURL(blob);
  attachment.asset = { size: blob.size, url };
  thread.cache.set(attachment.id, attachment);
  thread.cacheBytes += blob.size;
  let element;
  let imageLink;
  if (mode === "image") {
    element = make("img", "conversation-media-image");
    element.src = url;
    element.decoding = "async";
    element.alt = attachment.caption || attachment.label;
    imageLink = make("a", "conversation-media-open");
    imageLink.href = url;
    imageLink.target = "_blank";
    imageLink.rel = "noopener noreferrer";
    imageLink.setAttribute("aria-label", "Abrir visualização");
    imageLink.append(element);
  } else if (mode === "download") {
    element = make("a", "button button-secondary", "Baixar " + attachment.label.toLowerCase());
    element.href = url;
    element.download = attachment.fileName;
  } else {
    element = make(mode, "conversation-media-player");
    element.controls = true;
    element.preload = "metadata";
    element.playsInline = true;
    element.src = url;
    element.setAttribute("aria-label", attachment.label);
  }
  element.addEventListener("error", () => {
    if (state.active !== thread || attachment.asset?.url !== url) return;
    attachment.preview.replaceChildren();
    const link = make("a", "button button-secondary", "Baixar arquivo");
    link.href = url;
    link.download = attachment.fileName;
    attachment.preview.append(link);
    note(attachment.status, "Prévia indisponível neste navegador.");
  }, { once: true });
  attachment.preview.replaceChildren(imageLink ?? element);
  attachment.button.hidden = true;
}

async function readAttachment(response, mimeType, limit) {
  if (Number(response.headers.get("Content-Length")) > limit) {
    await response.body?.cancel().catch(() => {});
    throw new Error("ATTACHMENT_TOO_LARGE");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("ATTACHMENT_EMPTY");
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("ATTACHMENT_TOO_LARGE");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (size === 0) throw new Error("ATTACHMENT_EMPTY");
  return new Blob(chunks, { type: mimeType });
}

async function loadAttachment(thread, attachment, automatic = false) {
  if (state.active !== thread || attachment.controller || attachment.asset) return;
  thread.imageObserver?.unobserve(attachment.container);
  const controller = new AbortController();
  attachment.controller = controller;
  attachment.button.disabled = true;
  note(attachment.status, "Carregando…");
  const key = encodeURIComponent(attachment.conversationKey);
  const path = `/api/admin/conversations/${key}/messages/${encodeURIComponent(attachment.id)}/media`;
  const current = () => state.active === thread && attachment.controller === controller &&
    thread.attachments.get(attachment.id) === attachment;
  try {
    const response = await request(path, { signal: controller.signal, raw: true, accountId: attachment.accountId });
    const mime = mimeName(response.headers.get("Content-Type"));
    const mode = attachmentMode(attachment.type, mime);
    const limit = automatic ? previewLimit : attachmentLimit;
    const blob = await readAttachment(response, mode === "download" ? "application/octet-stream" : mime, limit);
    if (!current()) return;
    renderAttachment(thread, attachment, blob, mode);
    note(attachment.status);
  } catch (error) {
    if (!current() || error.name === "AbortError") return;
    const message = error.message === "ATTACHMENT_TOO_LARGE"
      ? automatic ? "Use o botão para carregar a imagem." : "O arquivo excede o limite de visualização."
      : "Anexo indisponível. Tente novamente.";
    note(attachment.status, message, automatic ? "" : "error");
  } finally {
    if (current()) {
      attachment.controller = null;
      attachment.button.disabled = false;
    }
  }
}

function observeImage(thread, attachment) {
  if (typeof IntersectionObserver !== "function") return;
  thread.imageObserver ??= new IntersectionObserver(entries => {
    if (state.active !== thread) return;
    for (const visible of entries) {
      if (!visible.isIntersecting) continue;
      const item = thread.attachments.get(visible.target.dataset.attachmentId);
      if (item?.container === visible.target) {
        thread.imageObserver.unobserve(item.container);
        thread.previewQueue.add(item);
      }
    }
    loadImagePreviews(thread);
  }, { root: ui.log, rootMargin: "72px" });
  thread.imageObserver.observe(attachment.container);
}

function loadImagePreviews(thread) {
  while (state.active === thread && thread.previewsLoading < 2 && thread.previewQueue.size) {
    const item = thread.previewQueue.values().next().value;
    thread.previewQueue.delete(item);
    thread.previewsLoading += 1;
    void loadAttachment(thread, item, true).finally(() => {
      thread.previewsLoading -= 1;
      loadImagePreviews(thread);
    });
  }
}

function createAttachment(thread, message, type, caption) {
  const info = message.media;
  const id = String(message.id);
  const label = messageTypeLabels[type];
  const container = make("div", "conversation-media");
  container.dataset.attachmentId = id;
  const heading = make("p", "conversation-media-title", type === "DOCUMENT" && info.file_name ? info.file_name : label);
  const details = [type === "DOCUMENT" ? mimeName(info.mime_type) : "", attachmentDetails(info)].filter(Boolean).join(" · ");
  const preview = make("div", "conversation-media-preview");
  const button = make("button", "button button-secondary", type === "DOCUMENT" ? "Preparar download" : "Carregar " + label.toLowerCase());
  const status = make("p", "conversation-note");
  status.setAttribute("role", "status");
  button.type = "button";
  container.append(heading);
  if (details) container.append(make("p", "conversation-media-detail", details));
  container.append(preview, button, status);
  const attachment = {
    id, type, label, fileName: downloadName(info.file_name, type), caption, container, preview, button, status,
    accountId: message.account_id, conversationKey: message.conversation_key,
  };
  thread.attachments.set(id, attachment);
  button.addEventListener("click", () => void loadAttachment(thread, attachment));
  const size = Number(info.size);
  if (attachmentMode(type, mimeName(info.mime_type)) === "image" && (!Number.isFinite(size) || size <= previewLimit)) {
    observeImage(thread, attachment);
  }
  return container;
}

function appendContact(container, contact) {
  if (typeof contact.name === "string" && contact.name) {
    container.append(make("strong", "conversation-media-title", contact.name));
  }
  for (const phone of Array.isArray(contact.phones) ? contact.phones : []) {
    if (typeof phone !== "string" || !/^[+\d][\d ().-]{4,30}$/.test(phone)) continue;
    const digits = phone.replace(/[^\d+]/g, "");
    if (digits.length < 5) continue;
    const link = make("a", "conversation-contact-phone", phone);
    link.href = "tel:" + digits;
    container.append(link);
  }
}

function appendLocation(container, location) {
  for (const field of ["name", "address"]) {
    if (typeof location[field] === "string" && location[field]) {
      container.append(make("p", "conversation-message-text", location[field]));
    }
  }
  const latitude = location.latitude;
  const longitude = location.longitude;
  if (latitude == null || longitude == null || latitude === "" || longitude === "" ||
      !Number.isFinite(Number(latitude)) || !Number.isFinite(Number(longitude)) ||
      Math.abs(Number(latitude)) > 90 || Math.abs(Number(longitude)) > 180) return;
  const coords = new URLSearchParams({ query: `${Number(latitude)},${Number(longitude)}`, api: "1" });
  container.append(make("p", "conversation-media-detail", `${Number(latitude).toFixed(6)}, ${Number(longitude).toFixed(6)}`));
  const link = make("a", "conversation-contact-phone", "Abrir no mapa");
  link.href = "https://www.google.com/maps/search/?" + coords;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  container.append(link);
}

function renderMessageBody(thread, view, message) {
  const id = String(message.id);
  const oldAttachment = thread.attachments.get(id);
  if (oldAttachment) {
    thread.imageObserver?.unobserve(oldAttachment.container);
    thread.previewQueue.delete(oldAttachment);
    oldAttachment.controller?.abort();
    clearAttachment(thread, oldAttachment);
    thread.attachments.delete(id);
  }
  const details = message.details || {};
  const messageType = String(message.message_type || "").toUpperCase();
  const mediaType = String(message.media?.media_type || "").toUpperCase();
  const attachmentType = attachmentTypes.has(messageType) ? messageType : mediaType;
  const bodyText = message.content === details.fileName || message.content === message.media?.file_name ? "" : message.content;
  const caption = [details.caption, message.media?.caption, bodyText].find(value => typeof value === "string" && value.trim());
  const isAttachment = attachmentTypes.has(attachmentType);
  view.body.replaceChildren();
  if (isAttachment && message.media && message.account_id && message.conversation_key) {
    view.body.append(createAttachment(thread, message, attachmentType, caption));
    if (caption) view.body.append(make("p", "conversation-message-text", caption));
  } else if (messageType === "CONTACT" && (details.contact || details.contacts?.length)) {
    view.body.append(make("p", "conversation-media-title", messageTypeLabels.CONTACT));
    const contacts = Array.isArray(details.contacts) && details.contacts.length ? details.contacts : [details.contact];
    for (const contact of contacts) {
      if (!contact) continue;
      const contactCard = make("div", "conversation-contact-card");
      appendContact(contactCard, contact);
      view.body.append(contactCard);
    }
  } else if (messageType === "LOCATION" && details.location) {
    view.body.append(make("p", "conversation-media-title", details.location.live ? "Localização em tempo real" : messageTypeLabels.LOCATION));
    appendLocation(view.body, details.location);
  } else {
    view.body.append(make("p", "conversation-message-text", contentFor(message.content || caption, messageType)));
    if (isAttachment) view.body.append(make("p", "conversation-media-detail", "Anexo indisponível."));
  }
}

function messageSignature(message) {
  return JSON.stringify([message.message_type, message.content, message.details, message.media,
    message.account_id, message.conversation_key]);
}

function timestampFor(message) {
  return message.timestamp || (message.direction === "OUTBOUND"
    ? message.sent_at || message.created_at
    : message.received_at || message.created_at);
}

function renderMessages(thread, { more = false, first = false } = {}) {
  const previousHeight = ui.log.scrollHeight;
  const previousTop = ui.log.scrollTop;
  const atBottom = previousHeight - previousTop - ui.log.clientHeight < 70;
  const messages = [...thread.records.values()].sort((a, b) =>
    compareTimes(timestampFor(a), timestampFor(b)) || compareIds(a.id, b.id));
  const nodes = [];
  let lastDay;
  for (const message of messages) {
    const timestamp = timestampFor(message);
    const date = asDate(timestamp);
    const day = date?.toDateString();
    if (date && day !== lastDay) nodes.push(make("li", "conversation-message-day", longDate.format(date)));
    lastDay = day;
    const outbound = message.direction === "OUTBOUND";
    const id = String(message.id);
    let view = thread.views.get(id);
    if (!view) {
      const entry = make("li", outbound ? "conversation-message conversation-message--outbound" : "conversation-message");
      const direction = make("span", "conversation-visually-hidden", outbound ? "Enviada: " : "Recebida: ");
      const body = make("div", "conversation-message-body");
      const meta = make("div", "conversation-message-meta");
      entry.append(direction, body, meta);
      view = { entry, body, meta };
      thread.views.set(id, view);
    }
    const signature = messageSignature(message);
    if (signature !== view.signature) {
      renderMessageBody(thread, view, message);
      view.signature = signature;
    }
    const { meta } = view;
    meta.replaceChildren();
    const origin = accountCaption(displayAccountFor(message.account_id)) || "Conta não identificada";
    meta.append(make("span", "conversation-message-origin", (outbound ? "Enviado por: " : "Recebido por: ") + origin));
    if (date) {
      const time = make("time", "", clock.format(date));
      time.dateTime = timestamp;
      meta.append(time);
    }
    if (outbound && messageStatusLabels[message.status]) {
      meta.dataset.status = message.status;
      meta.append(make("span", "", messageStatusLabels[message.status]));
    }
    nodes.push(view.entry);
  }
  const retained = new Set(nodes);
  for (const node of [...ui.messages.children]) {
    if (!retained.has(node)) node.remove();
  }
  let position = ui.messages.firstElementChild;
  for (const node of nodes) {
    if (node === position) position = position.nextElementSibling;
    else ui.messages.insertBefore(node, position);
  }
  if (more) ui.log.scrollTop = previousTop + ui.log.scrollHeight - previousHeight;
  else if (first || atBottom) ui.log.scrollTop = ui.log.scrollHeight;
}

async function loadMessages({ more = false, quiet = false } = {}) {
  const thread = state.active;
  if (!state.token || !thread || thread.request || (more && !thread.cursor)) return;
  const controller = new AbortController();
  thread.request = controller;
  const query = new URLSearchParams({ limit: "50" });
  if (more) query.set("before", thread.cursor);
  if (!quiet) note(ui.threadStatus, more ? "Carregando mensagens anteriores…" : "Carregando mensagens…");
  ui.older.disabled = true;
  try {
    const id = encodeURIComponent(thread.contact.key);
    const data = await request(`${inbox}/${id}/messages?${query}`, { signal: controller.signal });
    if (state.active !== thread || thread.request !== controller) return;
    const first = !thread.loaded;
    if (first || more) thread.cursor = data.nextBefore;
    thread.loaded = true;
    updateThread(thread, data, first);
    let changed = first;
    for (const message of data.messages) {
      const id = String(message.id);
      const previous = thread.records.get(id);
      if (!previous || previous.status !== message.status || timestampFor(previous) !== timestampFor(message) ||
          messageSignature(previous) !== messageSignature(message)) changed = true;
      thread.records.set(id, message);
    }
    ui.older.hidden = !thread.cursor;
    note(ui.threadStatus, thread.records.size ? "" : "Ainda não há mensagens nesta conversa.");
    if (changed) renderMessages(thread, { first, more });
  } catch (error) {
    if (error.name !== "AbortError" && state.active === thread) {
      if (thread.contact.isNew && error.code === "CONVERSATION_NOT_FOUND") {
        thread.loaded = true;
        note(ui.threadStatus, "Ainda não há mensagens nesta conversa.");
      } else {
        note(ui.threadStatus, "Não foi possível carregar as mensagens. Tentando novamente.", "error");
      }
    }
  } finally {
    if (thread.request === controller) {
      thread.request = null;
      if (state.active === thread) ui.older.disabled = false;
    }
  }
}

function updateThread(thread, data, first) {
  const previousOwner = thread.ownerAccountId;
  const previousCustomer = thread.contact.customerId;
  const previousKey = thread.inboxKey;
  const owner = data.ownerAccountId || previousOwner;
  const ownerChanged = owner !== previousOwner;
  thread.ownerAccountId = owner;
  thread.localKey = data.conversationKey || data.messages.find(message => message.account_id === owner)?.conversation_key || thread.localKey;
  if (data.ownerAccountId) {
    thread.phone = data.phone;
    thread.inboxKey = data.key || thread.contact.key;
    thread.replyRoute = data.reply_route;
  }
  if (typeof data.archived === "boolean" && !state.archiveRequest) thread.archived = data.archived;
  thread.messengerReplyAvailable = data.messengerReplyAvailable === true;
  thread.contact = {
    ...thread.contact,
    ...(data.ownerAccountId ? { isNew: false } : {}),
    ...(data.customerName ? { customerName: data.customerName } : {}),
    customerId: data.customerId ?? (ownerChanged ? null : previousCustomer),
  };
  if (first || thread.inboxKey !== previousKey) {
    if (ui.labelDialog.open) ui.labelDialog.close();
    thread.labelRequest?.abort();
    thread.labelRequest = null;
    thread.labelsRevision += 1;
    thread.labelsLoadedAt = 0;
    thread.labels.clear();
    ui.labelList.replaceChildren();
    if (thread.inboxKey) void loadCustomerLabels(thread);
  }
  renderThreadHeading(thread);
  updateComposer();
  renderConnection();
}

function renderConnection() {
  const thread = state.active;
  const account = accountFor(thread?.replyAccountId || thread?.ownerAccountId);
  const target = replyTarget(thread);
  if (!account || !target) {
    ui.connection.hidden = true;
    return;
  }
  const connected = target.messenger ? thread.messengerReplyAvailable : account.connected;
  const channel = target.messenger ? "Messenger" : "WhatsApp";
  const status = connected ? "conectado" : account.status === "DRY_RUN" ? "em modo de teste" : "indisponível";
  ui.connection.hidden = false;
  ui.connection.dataset.state = connected ? "connected" : "unavailable";
  const text = accountCaption(account) + " · " + channel + " " + status;
  if (ui.connection.textContent !== text) ui.connection.textContent = text;
}

async function refreshAccounts() {
  if (!state.token || state.accountRequest || Date.now() - state.accountsLoadedAt < 25_000) return;
  const controller = new AbortController();
  state.accountRequest = controller;
  try {
    const { accounts, historicalAccounts = accounts } = await request(inboxAccounts, { signal: controller.signal });
    if (state.accountRequest !== controller) return;
    state.accountsLoadedAt = Date.now();
    const changed = JSON.stringify(accounts) !== JSON.stringify(state.accounts) ||
      JSON.stringify(historicalAccounts) !== JSON.stringify(state.historicalAccounts);
    if (!changed) return;
    state.accounts = accounts;
    state.historicalAccounts = historicalAccounts;
    if (!state.archivedView && state.accountFilter !== allAccounts && !accountFor(state.accountFilter)) {
      applyAccountFilter(allAccounts, ui.workspace.dataset.view);
    }
    renderArchiveView();
    renderAccounts();
    renderConversations();
    if (!state.active) return;
    renderThreadHeading(state.active);
    renderMessages(state.active);
    updateComposer();
    renderConnection();
  } catch {
    // O histórico e o rascunho continuam visíveis durante uma falha pontual.
  } finally {
    if (state.accountRequest === controller) state.accountRequest = null;
  }
}

function requestId() {
  if (typeof crypto.randomUUID === "function") return "painel-" + crypto.randomUUID();
  return "painel-" + Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sendDraft() {
  const thread = state.active;
  const target = replyTarget(thread);
  if (!state.token || !target) return;
  const { messenger, ...destination } = target;
  const originalSession = state.session;
  const draft = draftFor(thread.contact.key);
  const cta = messenger ? null : normalizeMessageCta(draft.cta);
  const message = draft.text.trim();
  if ((!message && !draft.media) || (draft.cta && !cta) || message.length > ui.draft.maxLength || draft.sending) return;
  if (!draft.attempt) {
    const account = eligibleReplyAccounts(thread, target).find(item => item.id === thread.replyAccountId);
    if (!account) return;
    const media = draft.media;
    if (media && (!destination.inboxConversationKey || media.accountId !== account.id)) {
      updateComposer();
      return;
    }
    draft.attempt = {
      account, path: messenger ? "/api/admin/messages/messenger" :
        cta ? "/api/admin/messages/cta-url" : "/api/admin/messages/text",
      body: {
        ...destination, message, requestId: requestId(),
        ...(cta ? { cta } : {}),
        ...(media ? { quickReplyMediaId: media.id, quickReplyMediaRevision: media.revision } : {}),
        ...(wantsDraftLinkPreview(draft, target, account.id) ? { quickReplyLinkPreview: true } : {}),
      },
    };
  }
  const { account, path, body } = draft.attempt;
  draft.sending = true;
  draft.notice = "";
  draft.tone = "";
  updateComposer();
  try {
    const result = await request(path, {
      accountId: account.id,
      body,
      signal: typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(20_000) : undefined,
    });
    if (originalSession !== state.session) return;
    const status = result.status || result.message?.status;
    const queued = !messenger && Object.hasOwn(queuedMessageStatuses, status);
    if (result.ok === false || status === "ERROR" || status === "FAILED") {
      const code = result.error || result.message?.error_code;
      if (!discardUnavailableDraftMedia(draft, code)) {
        if (rejectedSendCodes.has(code)) draft.attempt = null;
        draft.notice = sendErrors[code] || "O histórico registra uma falha neste envio.";
        draft.tone = "error";
      }
    } else if ((messenger && status === "PENDING") || ["UNCERTAIN", "SEND_UNCONFIRMED"].includes(status)) {
      draft.notice = status === "PENDING" ? "Envio em processamento. Confira o histórico desta conversa."
        : "Envio sem confirmação. Confira o histórico desta conversa.";
    } else {
      draft.text = "";
      draft.cta = null;
      if (state.active === thread) ctaEditor.open = false;
      draft.media = null;
      draft.linkPreviewAccountId = null;
      draft.attempt = null;
      draft.notice = queued ? "Mensagem aceita na fila. Acompanhe o envio no histórico." : "Mensagem enviada.";
      draft.tone = "success";
    }
  } catch (error) {
    if (originalSession !== state.session) return;
    if (!discardUnavailableDraftMedia(draft, error.code)) {
      if (rejectedSendCodes.has(error.code)) draft.attempt = null;
      draft.notice = sendErrors[error.code] || "Não foi possível confirmar o envio. Confira o histórico ou tente novamente pela mesma conta.";
      draft.tone = "error";
    }
  } finally {
    if (originalSession === state.session) {
      draft.sending = false;
      if (state.active === thread) {
        updateComposer();
        void loadMessages({ quiet: true });
      }
      void loadConversations({ quiet: true });
      void refreshAccounts();
    }
  }
}

function normalizePhone(input) {
  const value = input.trim();
  if (!/^\+?[\d().\s-]+$/.test(value)) return null;
  let digits = value.replace(/\D/g, "");
  if (!value.startsWith("+") && (digits.length === 10 || digits.length === 11)) digits = "55" + digits;
  return /^[1-9]\d{9,14}$/.test(digits) ? digits : null;
}

function refreshVisible() {
  if (!state.token || document.visibilityState === "hidden") return;
  if (!state.searchTimer) void loadConversations({ quiet: true });
  void loadMessages({ quiet: true });
  void refreshAccounts();
  void loadLabelFolders();
  if (state.active?.inboxKey) void loadCustomerLabels(state.active);
}

ui.login.addEventListener("submit", (event) => {
  event.preventDefault();
  const token = ui.token.value.trim();
  if (token) void authenticate(token);
});
ui.signOut.addEventListener("click", () => lock("Sessão encerrada.", true));
ui.accounts.addEventListener("click", event => {
  const id = event.target.closest("button[data-account]")?.dataset.account;
  if (id !== allAccounts && !accountFor(id)) return;
  if (id !== state.accountFilter || state.archivedView) applyAccountFilter(id);
  else {
    ui.workspace.dataset.view = "list";
    ui.search.focus({ preventScroll: true });
  }
});
ui.backAccounts.addEventListener("click", () => {
  ui.workspace.dataset.view = "accounts";
  const current = state.archivedView ? ui.archiveFromAccounts : ui.accounts.querySelector('[aria-pressed="true"]');
  current?.focus({ preventScroll: true });
});
ui.archiveFromAccounts.addEventListener("click", () => showArchive(true));
ui.archiveToggle.addEventListener("click", () => showArchive(!state.archivedView));
ui.archiveOrigin.addEventListener("change", () => {
  const value = ui.archiveOrigin.value;
  if (!state.archivedView || value === state.archiveOrigin) return;
  state.archiveOrigin = value;
  note(ui.archiveStatus);
  resetList();
});
ui.archiveSelect.addEventListener("click", () => {
  if (state.archiveRequest) return;
  state.archiveSelecting = !state.archiveSelecting;
  state.archiveSelection.clear();
  note(ui.archiveStatus);
  renderConversations();
});
ui.archiveBulk.addEventListener("click", () => {
  void setArchived([...state.archiveSelection], !state.archivedView);
});
ui.threadArchive.addEventListener("click", () => {
  const thread = state.active;
  if (thread?.inboxKey) void setArchived([thread.inboxKey], !thread.archived, thread);
});
ui.folders.addEventListener("click", event => {
  const button = event.target.closest("button[data-folder]");
  if (!button) return;
  const folder = button.dataset.folder || null;
  if (folder === state.labelFolder || (folder !== null && !state.folders.has(folder))) return;
  state.labelFolder = folder;
  renderFolders();
  resetList();
});
ui.labelEdit.addEventListener("click", () => {
  if (state.active?.inboxKey) void loadCustomerLabels(state.active, true);
});
ui.labelCancel.addEventListener("click", () => ui.labelDialog.close());
ui.labelOptions.addEventListener("change", event => {
  const thread = state.active;
  const check = event.target;
  const label = thread?.labels.get(check.dataset.label);
  if (!label) return;
  if (thread.labelEdits.has(check.dataset.label) || label.editable === false) {
    check.checked = label.assigned === true;
    return;
  }
  void setConversationLabel(thread, label, check.checked);
});
ui.createLabel.addEventListener("submit", async event => {
  event.preventDefault();
  const thread = state.active;
  if (!thread?.contact.customerId || !accountFor(thread.ownerAccountId) || thread.creatingLabel) return;
  const name = ui.createLabelInput.value.trim();
  if (!name) return;
  const session = state.session;
  const accountId = thread.ownerAccountId;
  thread.creatingLabel = true;
  ui.createLabelSave.disabled = true;
  try {
    const { label } = await request("/api/admin/labels", { accountId, body: { name } });
    if (state.session !== session) return;
    const created = { ...label, accountId, assigned: false, syncStatus: label.syncStatus || "LOCAL" };
    const candidate = thread.labels.get(accountLabelKey(created)) || created;
    if (state.active === thread && ui.labelDialog.open) ui.createLabel.reset();
    void loadLabelFolders({ force: true });
    if (!candidate.assigned) await setConversationLabel(thread, candidate, true);
  } catch (error) {
    if (state.active === thread && ui.labelDialog.open) note(ui.labelStatus, error.message || "Não foi possível criar a etiqueta.", "error");
  } finally {
    thread.creatingLabel = false;
    if (state.active === thread) ui.createLabelSave.disabled = false;
  }
});
ui.search.addEventListener("input", () => {
  state.listRequest?.abort();
  state.listRequest = null;
  clearTimeout(state.searchTimer);
  state.searchTimer = setTimeout(() => {
    state.searchTimer = null;
    const input = ui.search.value.trim();
    if (input !== state.search) {
      state.search = input;
      resetList();
    } else void loadConversations();
  }, 230);
});
ui.list.addEventListener("click", (event) => {
  const key = event.target.closest("button[data-key]")?.dataset.key;
  if (state.conversations.has(key)) openConversation(state.conversations.get(key));
});
ui.list.addEventListener("change", event => {
  const check = event.target;
  const key = check.dataset.archiveKey;
  if (state.archiveRequest || !state.archiveSelecting || !state.conversations.has(key)) return;
  if (check.checked && state.archiveSelection.size < archiveBatchLimit) state.archiveSelection.add(key);
  else state.archiveSelection.delete(key);
  renderConversations();
});
ui.moreConversations.addEventListener("click", () => void loadConversations({ more: true }));
ui.older.addEventListener("click", () => void loadMessages({ more: true }));
ui.back.addEventListener("click", () => {
  quickReplies.close();
  draftLinkPreview.clear();
  ui.messages.querySelectorAll("audio, video").forEach(node => node.pause());
  ui.workspace.dataset.view = "list";
  const selected = ui.list.querySelector('[aria-pressed="true"]');
  (selected || ui.search).focus({ preventScroll: true });
});
function updateDraft() {
  if (!replyTarget(state.active)) return;
  const draft = draftFor(state.active.contact.key);
  if (draft.text.trim() !== ui.draft.value.trim()) draft.attempt = null;
  draft.text = ui.draft.value;
  if (!draft.text.trim()) draft.linkPreviewAccountId = null;
  draft.notice = "";
  draft.tone = "";
  updateComposer();
}
function insertQuickReply(reply, accountId) {
  const thread = state.active;
  const target = replyTarget(thread);
  if (!target || thread.replyAccountId !== accountId) return;
  const draft = draftFor(thread.contact.key);
  const cta = normalizeMessageCta(reply.cta);
  if (cta || draft.cta?.accountId) draft.cta = cta ? { ...cta, accountId } : null;
  if (cta) ctaEditor.open = true;
  const media = reply.media;
  draft.media = media && target.inboxConversationKey
    ? { ...media, id: reply.id, accountId, revision: media.sha256 } : null;
  draft.linkPreviewAccountId = !media && target.inboxConversationKey && quickReplyLink(reply.message) ? accountId : null;
  draft.attempt = null;
  updateDraft();
}
function editDraftCta(remove = false) {
  if (!replyTarget(state.active)) return;
  const draft = draftFor(state.active.contact.key);
  if (draft.sending || draft.attempt) return;
  draft.cta = remove || (!ctaTitle.value && !ctaUrl.value) ? null : {
    title: ctaTitle.value, url: ctaUrl.value, accountId: draft.cta?.accountId,
  };
  updateComposer();
}

for (const field of [ctaTitle, ctaUrl]) {
  field.addEventListener("input", () => editDraftCta());
  field.addEventListener("keydown", event => {
    if (event.key === "Enter") event.preventDefault();
  });
}
ctaRemove.addEventListener("click", () => {
  editDraftCta(true);
  ctaEditor.open = false;
});

ui.draftAttachmentRemove.addEventListener("click", () => {
  const thread = state.active;
  if (!thread) return;
  const draft = draftFor(thread.contact.key);
  if (draft.sending || !draft.media) return;
  draft.media = null;
  draft.attempt = null;
  draft.notice = "";
  draft.tone = "";
  updateComposer();
  ui.draft.focus();
});
ui.draftLinkPreviewRemove.addEventListener("click", () => {
  const thread = state.active;
  if (!thread) return;
  const draft = draftFor(thread.contact.key);
  if (draft.sending || draft.attempt) return;
  draft.linkPreviewAccountId = null;
  draft.attempt = null;
  updateComposer();
  ui.draft.focus();
});
ui.draft.addEventListener("input", event => {
  updateDraft();
  if (!event.isComposing) quickReplies.refresh();
});
ui.draft.addEventListener("compositionend", quickReplies.refresh);
function chooseReplyAccount(selected) {
  const thread = state.active;
  if (!thread || !eligibleReplyAccounts(thread).some(account => account.id === selected)) return false;
  const draft = draftFor(thread.contact.key);
  if (draft.sending || draft.attempt) return false;
  thread.preferredReplyAccountId = selected;
  thread.replyAccountId = selected;
  updateComposer();
  quickReplies.refresh();
  renderConnection();
  return true;
}
ui.replyAccount.addEventListener("change", () => chooseReplyAccount(ui.replyAccount.value));
ui.assume.addEventListener("click", () => {
  if (chooseReplyAccount(ui.assume.dataset.accountId)) ui.draft.focus();
});
ui.draft.addEventListener("keydown", (event) => {
  if (event.isComposing || quickReplies.onKeyDown(event)) return;
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !ui.send.disabled) {
    event.preventDefault();
    ui.composer.requestSubmit();
  }
});
ui.composer.addEventListener("submit", (event) => {
  event.preventDefault();
  void sendDraft();
});
ui.openNew.addEventListener("click", () => {
  if (ui.workspace.dataset.view === "thread") return;
  ui.newForm.reset();
  const accounts = state.accounts.filter(account => account.provider === "BAILEYS");
  const placeholder = make("option", "", "Selecione a conta");
  placeholder.value = "";
  ui.newAccount.replaceChildren(placeholder, ...accounts.map(account => {
    const option = make("option", "", accountCaption(account));
    option.value = account.id;
    return option;
  }));
  if (accounts.length === 1) ui.newAccount.value = accounts[0].id;
  else if (accounts.some(account => account.id === state.accountFilter)) ui.newAccount.value = state.accountFilter;
  note(ui.newStatus);
  ui.newDialog.showModal();
  ui.newPhone.focus();
});
ui.newCancel.addEventListener("click", () => ui.newDialog.close());
ui.newForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const phone = normalizePhone(ui.newPhone.value);
  if (!phone) {
    note(ui.newStatus, "Informe um número válido com DDD.", "error");
    ui.newPhone.focus();
    return;
  }
  const account = accountFor(ui.newAccount.value);
  if (account?.provider !== "BAILEYS") return;
  const key = "phone:" + phone;
  ui.newDialog.close();
  openConversation(state.conversations.get(key) || { key, phone, ownerAccountId: account.id, isNew: true }, "draft");
});
document.addEventListener("visibilitychange", refreshVisible);
setInterval(refreshVisible, 6000);

const remembered = savedToken();
if (remembered) void authenticate(remembered, true);
