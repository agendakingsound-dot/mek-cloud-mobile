import { createHmac, timingSafeEqual } from 'node:crypto';

const GRAPH_ORIGIN = 'https://graph.facebook.com';
const GRAPH_VERSION = /^v\d+\.\d+$/;
const GRAPH_ID = /^\d{1,32}$/;
const PHONE_NUMBER = /^\d{8,15}$/;
const TEMPLATE_NAME = /^[a-z0-9_]{1,512}$/;
const TEMPLATE_LANGUAGE = /^[a-z]{2,3}(?:_[A-Za-z]{2,4})?$/;
const TEMPLATE_CATEGORIES = new Set(['MARKETING', 'UTILITY', 'AUTHENTICATION']);
const STATIC_BUTTON_TYPES = new Set(['URL', 'PHONE_NUMBER']);
const CAMPAIGN_COMPONENT_TYPES = new Set(['HEADER', 'BODY', 'FOOTER', 'BUTTONS']);
const MEDIA_HEADER_TYPES = new Set(['IMAGE', 'VIDEO', 'DOCUMENT']);
const RECEIPT_STATUSES = new Set(['sent', 'delivered', 'read', 'failed']);
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80006, 80008, 130429, 131056]);
const REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_RETRY_SECONDS = 60;
const MAX_RETRY_SECONDS = 3_600;

export class MetaGraphError extends Error {
  constructor(code, message, { status = null, retryAfterSeconds = null, retryable = false, uncertain = false } = {}) {
    super(message);
    this.name = 'MetaGraphError';
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    this.retryable = retryable;
    this.uncertain = uncertain;
  }
}

function channelStatus(configured) {
  return configured
    ? { status: 'CONFIGURED', label: 'Configurado' }
    : { status: 'SETUP_REQUIRED', label: 'Configuração pendente' };
}

function trim(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function items(value) {
  return Array.isArray(value) ? value : [];
}

function requireTemplateIdentity(templateName, language) {
  if (typeof templateName !== 'string' || !TEMPLATE_NAME.test(templateName)
    || typeof language !== 'string' || !TEMPLATE_LANGUAGE.test(language)) {
    throw new MetaGraphError('META_TEMPLATE_INVALID', 'Informe um modelo e um idioma válidos da Meta.');
  }
}

function staticButtons(component) {
  return Array.isArray(component.buttons) && component.buttons.every((button) => STATIC_BUTTON_TYPES.has(button?.type)
    && !/\{\{|%7b%7b/i.test(button.url ?? ''));
}

function staticText(text) {
  return typeof text === 'string' && !text.includes('{{');
}

function isStaticTemplate(template) {
  const components = items(template.components);
  if (!components.some((component) => component?.type === 'BODY')) return false;

  return components.every((component) => {
    if (component?.type === 'BUTTONS') return staticButtons(component);

    return ['HEADER', 'BODY', 'FOOTER'].includes(component?.type)
      && (component.type !== 'HEADER' || component.format === 'TEXT')
      && staticText(component.text);
  });
}

function isApproved(template) {
  return template?.status === 'APPROVED' && TEMPLATE_CATEGORIES.has(template.category);
}

function templateSummary(template) {
  return { templateName: template.name, language: template.language, category: template.category };
}

function positionalBodyCount(text) {
  if (!trim(text)) return null;
  const positions = new Set();
  const unmarked = text.replace(/\{\{([1-9]\d*)\}\}/g, (_variable, index) => {
    positions.add(Number(index));
    return '';
  });
  if (/\{\{|\}\}/.test(unmarked) || [...positions].some((index) => index > positions.size)) return null;
  return positions.size;
}

function campaignTemplateSummary(template) {
  if (!isApproved(template) || template.category !== 'MARKETING'
    || (template.parameter_format != null && template.parameter_format !== 'POSITIONAL')) return null;

  const components = new Map();
  for (const component of items(template.components)) {
    if (!CAMPAIGN_COMPONENT_TYPES.has(component?.type) || components.has(component.type)) return null;
    components.set(component.type, component);
  }
  const bodyParameterCount = positionalBodyCount(components.get('BODY')?.text);
  const header = components.get('HEADER');
  const footer = components.get('FOOTER');
  const buttons = components.get('BUTTONS');
  const headerMediaType = MEDIA_HEADER_TYPES.has(header?.format) ? header.format : null;
  if (bodyParameterCount === null
    || (header && !headerMediaType && (header.format !== 'TEXT' || !staticText(header.text)))
    || (footer && !staticText(footer.text))
    || (buttons && !staticButtons(buttons))) return null;
  return { ...templateSummary(template), bodyParameterCount, headerMediaType };
}

function invalidTemplateParameters(message) {
  return new MetaGraphError('META_TEMPLATE_PARAMETERS_INVALID', message);
}

function textParameter(text) {
  if (!trim(text)) throw invalidTemplateParameters('Preencha todos os parâmetros de texto do modelo.');
  return { type: 'text', text };
}

function mediaParameter(media) {
  const type = trim(media?.type).toUpperCase();
  const id = trim(media?.id);
  if (!MEDIA_HEADER_TYPES.has(type) || !GRAPH_ID.test(id) || media.link != null) {
    throw invalidTemplateParameters('Informe o ID oficial da Meta para a mídia do cabeçalho.');
  }
  const name = type.toLowerCase();
  return { type: name, [name]: { id } };
}

export function buildWhatsAppTemplateComponents({ template, values = [], media = null }) {
  const headerType = template?.headerMediaType;
  const count = template?.bodyParameterCount;
  if (template?.category !== 'MARKETING' || !Number.isSafeInteger(count) || count < 0
    || (headerType !== null && !MEDIA_HEADER_TYPES.has(headerType))) {
    throw invalidTemplateParameters('Escolha um modelo de marketing aprovado para a campanha.');
  }
  if (!Array.isArray(values) || values.length !== count) {
    throw invalidTemplateParameters('Informe a quantidade de parâmetros de texto exigida pelo modelo.');
  }
  if (headerType ? trim(media?.type).toUpperCase() !== headerType : media != null) {
    throw invalidTemplateParameters('A mídia deve corresponder ao cabeçalho do modelo aprovado.');
  }

  const components = [];
  if (headerType) components.push({ type: 'header', parameters: [mediaParameter(media)] });
  if (count) components.push({ type: 'body', parameters: Array.from(values, textParameter) });
  return components;
}

function sendComponents(components) {
  if (!Array.isArray(components) || components.length > 2) {
    throw invalidTemplateParameters('Os componentes de envio do modelo são inválidos.');
  }
  const types = new Set();
  return Array.from(components, (component) => {
    const type = component?.type;
    const parameters = component?.parameters;
    if (types.has(type) || !Array.isArray(parameters) || !parameters.length) {
      throw invalidTemplateParameters('Os componentes de envio do modelo são inválidos.');
    }
    types.add(type);
    if (type === 'body') {
      return { type, parameters: Array.from(parameters, (parameter) => {
        if (parameter?.type !== 'text' || parameter.parameter_name != null) {
          throw invalidTemplateParameters('O corpo do modelo aceita apenas parâmetros posicionais de texto.');
        }
        return textParameter(parameter.text);
      }) };
    }
    if (type === 'header' && parameters.length === 1) {
      const mediaType = parameters[0]?.type;
      const media = parameters[0]?.[mediaType];
      return { type, parameters: [mediaParameter({ type: mediaType, id: media?.id, link: media?.link })] };
    }
    throw invalidTemplateParameters('Os componentes de envio do modelo são inválidos.');
  });
}

function retryAfterSeconds(header) {
  if (!header) return DEFAULT_RETRY_SECONDS;
  const delay = /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - Date.now()) / 1000;
  return Number.isFinite(delay) ? Math.min(MAX_RETRY_SECONDS, Math.max(1, Math.ceil(delay))) : DEFAULT_RETRY_SECONDS;
}

function temporaryError(status, retryAfter = DEFAULT_RETRY_SECONDS) {
  return new MetaGraphError('META_TEMPORARY', 'A Meta pediu uma nova tentativa mais tarde.', {
    status,
    retryable: true,
    retryAfterSeconds: retryAfter,
  });
}

function uncertainError(status = null) {
  return new MetaGraphError('META_SEND_UNCERTAIN', 'A Meta não confirmou o envio. Aguarde o retorno da plataforma.', {
    status,
    uncertain: true,
  });
}

export class MetaChannels {
  #env;
  #fetch;

  constructor({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
    this.#env = env;
    this.#fetch = fetchImpl;
  }

  getChannelStatus() {
    const pageConfigured = this.#hasCredentials('META_PAGE_ID', 'META_PAGE_ACCESS_TOKEN');
    const webhookConfigured = Boolean(trim(this.#env.META_APP_SECRET) && trim(this.#env.META_WEBHOOK_VERIFY_TOKEN));
    const whatsappConfigured = GRAPH_ID.test(trim(this.#env.META_WHATSAPP_BUSINESS_ACCOUNT_ID))
      && this.#hasCredentials('META_WHATSAPP_PHONE_NUMBER_ID', 'META_WHATSAPP_ACCESS_TOKEN');

    return {
      facebook: channelStatus(pageConfigured),
      messenger: channelStatus(pageConfigured && webhookConfigured),
      whatsappBusiness: channelStatus(whatsappConfigured && webhookConfigured),
    };
  }

  async listApprovedTemplates({ bulk = false } = {}) {
    const templates = await this.#readTemplates(undefined, bulk);
    if (bulk) return templates.map(campaignTemplateSummary).filter(Boolean);
    return templates.filter((template) => isApproved(template) && isStaticTemplate(template)).map(templateSummary);
  }

  async approvedTemplate({ templateName, language }, { bulk = false } = {}) {
    requireTemplateIdentity(templateName, language);
    const templates = await this.#readTemplates(templateName, bulk);
    const approved = templates.find((template) => template?.name === templateName
      && template.language === language && isApproved(template) && (!bulk || template.category === 'MARKETING'));

    if (!approved) {
      throw new MetaGraphError('META_TEMPLATE_NOT_APPROVED', bulk
        ? 'Escolha um modelo de marketing aprovado pela Meta no idioma da campanha.'
        : 'Este modelo e idioma precisam de aprovação da Meta.');
    }
    if (bulk) {
      const summary = campaignTemplateSummary(approved);
      if (summary) return summary;
      throw new MetaGraphError('META_TEMPLATE_UNSUPPORTED', 'Use parâmetros posicionais no corpo e mídia compatível no cabeçalho.');
    }
    if (!isStaticTemplate(approved)) {
      throw new MetaGraphError('META_TEMPLATE_UNSUPPORTED', 'Use um modelo de texto aprovado sem parâmetros dinâmicos.');
    }
    return templateSummary(approved);
  }

  async sendWhatsAppTemplate({ phone, templateName, language, reference, components }) {
    requireTemplateIdentity(templateName, language);
    const recipient = trim(phone).replace(/^\+/, '');
    if (!PHONE_NUMBER.test(recipient)) {
      throw new MetaGraphError('META_RECIPIENT_INVALID', 'Informe o número do destinatário com código do país e DDD.');
    }
    if (reference != null && (typeof reference !== 'string' || !reference || Buffer.byteLength(reference) > 512)) {
      throw new MetaGraphError('META_REFERENCE_INVALID', 'A referência de envio é inválida.');
    }

    const { id, token } = this.#credentials('META_WHATSAPP_PHONE_NUMBER_ID', 'META_WHATSAPP_ACCESS_TOKEN');
    const body = {
      messaging_product: 'whatsapp',
      to: recipient,
      type: 'template',
      template: { name: templateName, language: { code: language } },
    };
    if (components !== undefined) {
      const normalized = sendComponents(components);
      if (normalized.length) body.template.components = normalized;
    }
    if (reference != null) body.biz_opaque_callback_data = reference;

    const { data, status } = await this.#request(id, 'messages', token, { body });
    const messageId = trim(data?.messages?.[0]?.id);
    if (!messageId) throw uncertainError(status);
    return { messageId };
  }

  async sendMessengerText({ recipient, text }) {
    if (!GRAPH_ID.test(trim(recipient))) {
      throw new MetaGraphError('META_RECIPIENT_INVALID', 'O identificador do destinatário no Messenger é inválido.');
    }
    if (!trim(text) || [...text].length > 2_000) {
      throw new MetaGraphError('META_MESSAGE_INVALID', 'Escreva uma mensagem de até 2.000 caracteres.');
    }

    const { id, token } = this.#credentials('META_PAGE_ID', 'META_PAGE_ACCESS_TOKEN');
    const { data, status } = await this.#request(id, 'messages', token, {
      body: { recipient: { id: recipient.trim() }, messaging_type: 'RESPONSE', message: { text } },
    });
    const messageId = trim(data?.message_id);
    if (!messageId) throw uncertainError(status);
    return { messageId };
  }

  #hasCredentials(idKey, tokenKey) {
    return GRAPH_VERSION.test(trim(this.#env.META_GRAPH_VERSION))
      && GRAPH_ID.test(trim(this.#env[idKey])) && Boolean(trim(this.#env[tokenKey]));
  }

  #credentials(idKey, tokenKey) {
    if (!this.#hasCredentials(idKey, tokenKey)) {
      throw new MetaGraphError('META_CONFIG_REQUIRED', 'Complete a configuração da integração com a Meta.');
    }
    return { id: trim(this.#env[idKey]), token: trim(this.#env[tokenKey]) };
  }

  async #readTemplates(templateName, bulk) {
    const { id, token } = this.#credentials('META_WHATSAPP_BUSINESS_ACCOUNT_ID', 'META_WHATSAPP_ACCESS_TOKEN');
    const fields = 'name,language,status,category,components' + (bulk ? ',parameter_format' : '');
    const query = { fields, limit: '100' };
    if (templateName) query.name = templateName;
    const templates = [];
    const cursors = new Set();

    for (;;) {
      const { data, status } = await this.#request(id, 'message_templates', token, { query });
      if (!Array.isArray(data?.data)) throw temporaryError(status);
      templates.push(...data.data);
      if (!data.paging?.next) return templates;

      const after = trim(data.paging.cursors?.after);
      if (!after || cursors.has(after) || cursors.size >= 99) {
        throw new MetaGraphError('META_TEMPLATE_LIST_INCOMPLETE', 'A Meta retornou uma lista de modelos incompleta.');
      }
      cursors.add(after);
      query.after = after;
    }
  }

  async #request(id, resource, token, { query, body } = {}) {
    const version = trim(this.#env.META_GRAPH_VERSION);
    const url = new URL(`/${version}/${id}/${resource}`, GRAPH_ORIGIN);
    if (query) url.search = new URLSearchParams(query);
    const isSend = body != null;
    const headers = { Authorization: `Bearer ${token}` };
    if (isSend) headers['Content-Type'] = 'application/json';

    let response;
    try {
      response = await this.#fetch(url, {
        method: isSend ? 'POST' : 'GET',
        headers,
        body: isSend ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw isSend ? uncertainError() : temporaryError(null);
    }

    const { status } = response;
    const retryAfter = retryAfterSeconds(response.headers.get('retry-after'));
    if (status === 429) throw temporaryError(status, retryAfter);
    if (status >= 500 || status === 408) throw isSend ? uncertainError(status) : temporaryError(status, retryAfter);

    let data;
    try {
      data = await response.json();
    } catch {
      if (response.ok) throw isSend ? uncertainError(status) : temporaryError(status);
    }

    if (!response.ok) {
      if (status >= 400 && status < 500 && RATE_LIMIT_CODES.has(Number(data?.error?.code))) {
        throw temporaryError(status, retryAfter);
      }
      throw new MetaGraphError('META_REJECTED', 'A Meta recusou a solicitação. Verifique a configuração e as permissões.', { status });
    }
    return { data, status };
  }
}

export function verifyMetaWebhookSignature(rawBody, header, appSecret) {
  const bodySupported = typeof rawBody === 'string' || rawBody instanceof Uint8Array;
  if (!bodySupported || typeof header !== 'string' || !/^sha256=[0-9a-f]{64}$/i.test(header) || !trim(appSecret)) {
    return false;
  }

  const supplied = Buffer.from(header.slice(7), 'hex');
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  return timingSafeEqual(supplied, expected);
}

function toIsoTimestamp(value, scale = 1) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
  const milliseconds = Number(value) * scale;
  if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0 || milliseconds > 8.64e15) return null;
  return new Date(milliseconds).toISOString();
}

function messageType(type) {
  return typeof type === 'string' && /^[a-z_]+$/i.test(type) ? type.toUpperCase() : 'UNKNOWN';
}

function whatsappText(message) {
  switch (message.type) {
    case 'text': return trim(message.text?.body) || null;
    case 'button': return trim(message.button?.text) || null;
    case 'interactive': return trim(message.interactive?.button_reply?.title ?? message.interactive?.list_reply?.title) || null;
    case 'image':
    case 'video':
    case 'document': return trim(message[message.type]?.caption) || null;
    default: return null;
  }
}

function parseWhatsAppEntry(entry, messages, receipts) {
  for (const change of items(entry?.changes)) {
    if (change?.field !== 'messages') continue;
    const value = change.value;
    const destinationId = trim(value?.metadata?.phone_number_id);
    if (!GRAPH_ID.test(destinationId)) continue;

    const names = new Map(items(value.contacts).map((contact) => [trim(contact?.wa_id), trim(contact?.profile?.name)]));
    for (const message of items(value.messages)) {
      const sender = trim(message?.from);
      const id = trim(message?.id);
      const timestamp = toIsoTimestamp(message?.timestamp, 1_000);
      if (!PHONE_NUMBER.test(sender) || !id || !timestamp) continue;
      messages.push({
        channel: 'WHATSAPP', sender, id, timestamp, destinationId,
        text: whatsappText(message), name: names.get(sender) || null, type: messageType(message.type),
      });
    }

    for (const receipt of items(value.statuses)) {
      const messageId = trim(receipt?.id);
      const status = trim(receipt?.status).toLowerCase();
      const occurredAt = toIsoTimestamp(receipt?.timestamp, 1_000);
      if (!messageId || !occurredAt || !RECEIPT_STATUSES.has(status)) continue;
      receipts.push({
        messageId, status: status.toUpperCase(), occurredAt, destinationId,
        reference: trim(receipt.biz_opaque_callback_data) || null,
      });
    }
  }
}

function parseMessengerEntry(entry, messages) {
  const pageId = trim(entry?.id);
  for (const event of items(entry?.messaging)) {
    const message = event?.message;
    const id = trim(message?.mid);
    const sender = trim(event?.sender?.id);
    const destinationId = trim(event?.recipient?.id) || pageId;
    const timestamp = toIsoTimestamp(event?.timestamp);
    if (message?.is_echo || !id || !timestamp || sender === destinationId) continue;
    if (!GRAPH_ID.test(sender) || !GRAPH_ID.test(destinationId) || (pageId && pageId !== destinationId)) continue;

    const text = trim(message.text) || null;
    const attachmentType = items(message.attachments)[0]?.type;
    messages.push({
      channel: 'MESSENGER', sender, id, timestamp, destinationId,
      text, name: null, type: text ? 'TEXT' : messageType(attachmentType),
    });
  }
}

export function parseMetaWebhook(payload) {
  const messages = [];
  const receipts = [];
  for (const entry of items(payload?.entry)) {
    if (payload.object === 'whatsapp_business_account') parseWhatsAppEntry(entry, messages, receipts);
    if (payload.object === 'page') parseMessengerEntry(entry, messages);
  }
  return { messages, receipts };
}
