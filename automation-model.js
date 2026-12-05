export const ERP_EVENTS = [
  "CUSTOMER_CREATED", "CUSTOMER_UPDATED", "REGISTRATION_COMPLETED", "QUOTE_CREATED", "QUOTE_SENT",
  "CONTRACT_CREATED", "CONTRACT_FINALIZED", "RESERVATION_CREATED", "RESERVATION_CONFIRMED", "RESERVATION_UPDATED",
  "RESERVATION_CANCELLED", "PAYMENT_PENDING", "DEPOSIT_PAID", "PAYMENT_COMPLETED", "EVENT_UPCOMING",
  "SERVICE_STARTED", "SERVICE_COMPLETED", "EQUIPMENT_DELIVERY_UPCOMING", "EQUIPMENT_RETURN_UPCOMING", "POST_SALE",
];

export const EVENT_TYPES = [...ERP_EVENTS, "WHATSAPP_FIRST_MESSAGE", "WHATSAPP_MESSAGE_RECEIVED",
  "WHATSAPP_OUTSIDE_HOURS", "WHATSAPP_NO_RESPONSE", "CRM_LEAD_CREATED", "CRM_STAGE_CHANGED"];
const ACTIONS = ["SEND_WHATSAPP", "UPDATE_CRM", "SET_STAGE", "APPLY_LABEL", "CREATE_REMINDER", "QUEUE_RULE", "LOG_ACTIVITY"];
const TYPES = ["EVENT", "BIRTHDAY", "DATE", "RECURRING", "KEYWORD"];
const RECURRENCES = ["NONE", "DAILY", "WEEKLY", "MONTHLY", "ANNUAL"];
const SEGMENTS = ["ALL", "CUSTOMER", "LEAD", "RECURRING", "BIRTHDAY"];
const MODES = ["AFTER_EVENT", "BEFORE_DATE", "AFTER_DATE", "AT_DATE"];
const OPS = ["EQ", "NE", "GT", "GTE", "LT", "LTE", "CONTAINS", "EXISTS"];
const STAGES = ["NEW", "QUOTE", "BOOKED", "COMPLETED", "LOST"];
const PATH = /^[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*){0,4}$/;
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const AREA = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/Sao_Paulo", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit",
});
const vars = {
  nome: "customer.name", primeiro_nome: "customer.name", data_evento: "event_date",
  hora_evento: "event.time", servico: "service.name", valor: "payment.amount", saldo: "payment.balance",
  codigo_contrato: "contract.code", link_contrato: "contract.link", cupom: "promotion.code",
  validade: "promotion.validTo", empresa: "account.name",
};
const maxDelay = 525600;

export class AutomationError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function invalid(field) {
  throw new AutomationError("INVALID_AUTOMATION", `Confira o campo ${field}.`);
}

function text(value, max, field, required = false) {
  const string = value ?? "";
  if (typeof string !== "string" || string.length > max || (required && !string.trim())) invalid(field);
  return string.trim();
}

function choice(value, items, field) {
  if (!items.includes(value)) invalid(field);
  return value;
}

function integer(value, min, max, field) {
  if (!Number.isInteger(value) || value < min || value > max) invalid(field);
  return value;
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function date(value, field, required = false) {
  const item = text(value, 45, field, required);
  if (item && (Number.isNaN(Date.parse(item)) || (DATE.test(item) && new Date(item).toISOString().slice(0, 10) !== item))) {
    invalid(field);
  }
  return item || null;
}

export function atBusinessTime(day, time = "09:00") {
  const wall = Date.parse(`${day}T${time.length === 5 ? time + ":00" : time}Z`);
  let instant = wall;
  for (let attempt = 0; attempt < 2; attempt++) {
    const adjusted = Date.parse(AREA.format(new Date(instant)).replace(" ", "T") + "Z");
    instant += wall - adjusted;
  }
  return instant;
}

export function timeValue(value, time = "00:00") {
  if (!value) return NaN;
  if (DATE.test(value)) return atBusinessTime(value, time);
  const local = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(?::\d{2})?)$/.exec(value);
  return local ? atBusinessTime(local[1], local[2]) : Date.parse(value);
}

export function readField(data, path) {
  if (typeof path !== "string" || !PATH.test(path)) return undefined;
  let node = data;
  for (const key of path.split(".")) {
    if (!object(node) || !Object.hasOwn(node, key) || ["constructor", "prototype", "__proto__"].includes(key)) return undefined;
    node = node[key];
  }
  return node;
}

export function scope(event, name = "", promotion = null) {
  return { ...event.metadata, event_date: event.eventDate ?? event.metadata?.event?.date,
    account: { name }, promotion: promotion ?? event.metadata?.promotion };
}

function messageVariables(message) {
  const names = [...message.matchAll(/{{\s*([\w]+)\s*}}/g)].map(match => match[1]);
  if (names.some(name => !Object.hasOwn(vars, name)) || /{{|}}/.test(message.replace(/{{\s*[\w]+\s*}}/g, ""))) {
    throw new AutomationError("UNKNOWN_VARIABLE", "A mensagem tem uma variável desconhecida.");
  }
}

export function renderMessage(message, data) {
  messageVariables(message);
  return message.replace(/{{\s*([\w]+)\s*}}/g, (_match, name) => {
    let value = readField(data, vars[name]);
    if (name === "servico") value ??= readField(data, "event.service");
    if (name === "hora_evento") value ??= readField(data, "reservation.time");
    if (name === "valor") value ??= readField(data, "payment.value") ?? readField(data, "contract.value");
    if (typeof value !== "string" && typeof value !== "number") {
      throw new AutomationError("MISSING_VARIABLE", `O evento não contém ${name}.`, 409);
    }
    if (name === "primeiro_nome") return String(value).trim().split(/\s+/)[0];
    return String(value);
  });
}

function normalizeConditions(input = {}) {
  if (!object(input) || !Array.isArray(input.items ?? [])) invalid("condições");
  const items = input.items ?? [];
  if (items.length > 20) invalid("condições");
  return { operator: choice(input.operator ?? "AND", ["AND", "OR"], "combinação"), items: items.map(item => {
    if (!object(item) || !PATH.test(item.field) || (item.value != null && !["string", "boolean", "number"].includes(typeof item.value))) invalid("condição");
    return { field: item.field, op: choice(item.op, OPS, "operador"), value: item.value ?? null };
  }) };
}

function normalizeAction(input) {
  if (!object(input)) invalid("ação");
  const type = choice(input.type, ACTIONS, "tipo de ação");
  const when = input.when ?? {};
  if (!object(when)) invalid("horário da ação");
  const mode = choice(when.mode ?? "AFTER_EVENT", MODES, "tempo da ação");
  const dateField = when.dateField || "event_date";
  if (!PATH.test(dateField)) invalid("campo da data");
  const action = {
    type, when: { mode, minutes: integer(when.minutes ?? 0, 0, maxDelay, "atraso"),
      date: date(when.date, "data da ação", mode === "AT_DATE"), dateField },
  };
  if (type === "SEND_WHATSAPP") {
    action.provider = choice(input.provider ?? "BAILEYS", ["BAILEYS", "META"], "canal do WhatsApp");
    action.message = text(input.message, 4000, "mensagem", action.provider === "BAILEYS");
    action.templateId = text(input.templateId, 128, "modelo", action.provider === "META") || null;
    action.language = text(input.language || "pt_BR", 12, "idioma");
    if (action.provider === "META" && (!/^[a-z0-9_]+$/.test(action.templateId) || !/^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(action.language))) invalid("modelo ou idioma");
    if (action.provider === "BAILEYS") action.templateId = null;
    messageVariables(action.message);
  }
  if (type === "SET_STAGE") action.stage = choice(input.stage, STAGES, "etapa");
  if (type === "APPLY_LABEL" || type === "QUEUE_RULE") {
    const field = type === "APPLY_LABEL" ? "labelId" : "ruleId";
    const id = text(input[field], 36, type === "APPLY_LABEL" ? "etiqueta" : "regra de destino", true);
    if (!UUID.test(id)) invalid("destino da ação");
    action[field] = id;
  }
  if (type === "UPDATE_CRM") {
    action.notes = text(input.notes ?? input.message, 2000, "observação");
    action.status = text(input.status, 80, "status CRM");
    if (!action.notes && !action.status) invalid("observação ou status CRM");
    messageVariables(action.notes);
  }
  if (["CREATE_REMINDER", "LOG_ACTIVITY"].includes(type)) {
    action.title = text(input.title, 120, "título da atividade", true);
    action.message = text(input.message, 1000, "detalhe");
    messageVariables(action.message);
  }
  return action;
}

function keywordText(input, foldAccents) {
  const normalized = input.normalize(foldAccents ? "NFD" : "NFC").toLowerCase().trim().replace(/\s+/gu, " ");
  return foldAccents ? normalized.replace(/\p{M}/gu, "") : normalized;
}

function normalizeKeywordRepetition(input, singleExecution) {
  if (input === undefined) return { mode: singleExecution === false ? "ALWAYS" : "ONCE" };
  if (!object(input)) invalid("repetição");
  const mode = choice(input.mode, ["ALWAYS", "ONCE", "COOLDOWN", "CONVERSATION", "INACTIVITY"], "repetição");
  if (mode === "COOLDOWN" || mode === "INACTIVITY") {
    return { mode, intervalMinutes: integer(input.intervalMinutes, 1, maxDelay, "intervalo da regra") };
  }
  return { mode };
}

function normalizeKeywordTrigger(input, singleExecution) {
  const { foldAccents = true, matchMode = "CONTAINS", accountScope = "ACCOUNT" } = input;
  if (typeof foldAccents !== "boolean" || !Array.isArray(input.keywords) ||
      !input.keywords.length || input.keywords.length > 50) invalid("palavras-chave");
  const keywords = new Map();
  for (const word of input.keywords) {
    const original = text(word, 160, "palavra-chave", true);
    const normalized = keywordText(original, foldAccents);
    if (!normalized) invalid("palavra-chave");
    if (!keywords.has(normalized)) keywords.set(normalized, original);
  }
  return { type: "KEYWORD", keywords: [...keywords.values()], foldAccents,
    matchMode: choice(matchMode, ["CONTAINS", "EXACT"], "modo de correspondência"),
    accountScope: choice(accountScope, ["ACCOUNT", "ALL"], "escopo"),
    repetition: normalizeKeywordRepetition(input.repetition, singleExecution) };
}

export function matchesKeyword(trigger, content) {
  if (trigger.type !== "KEYWORD" || typeof content !== "string") return false;
  const phrase = keywordText(content, trigger.foldAccents);
  if (!phrase) return false;
  return trigger.keywords.some(word => {
    const keyword = keywordText(word, trigger.foldAccents);
    return trigger.matchMode === "EXACT" ? phrase === keyword : phrase.includes(keyword);
  });
}

export function normalizeRule(input) {
  if (!object(input) || !object(input.trigger) || !Array.isArray(input.actions) || !input.actions.length || input.actions.length > 20) invalid("gatilho e ações");
  const type = choice(input.trigger.type, TYPES, "gatilho");
  const trigger = type === "KEYWORD" ? normalizeKeywordTrigger(input.trigger, input.singleExecution)
    : { type, eventType: type === "EVENT" ? choice(input.trigger.eventType, EVENT_TYPES, "evento") : null };
  const schedule = input.schedule ?? {};
  const audience = input.audience ?? {};
  if (!object(schedule) || !object(audience) || (input.enabled !== undefined && typeof input.enabled !== "boolean")) invalid("agendamento");
  const time = schedule.time || "09:00";
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) invalid("horário");
  const startHour = integer(schedule.startHour ?? 0, 0, 23, "início permitido");
  const endHour = integer(schedule.endHour ?? 24, 1, 24, "fim permitido");
  const officeStartHour = integer(schedule.officeStartHour ?? 9, 0, 23, "início do expediente");
  const officeEndHour = integer(schedule.officeEndHour ?? 18, 1, 24, "fim do expediente");
  if (startHour >= endHour) invalid("janela permitida");
  if (officeStartHour >= officeEndHour) invalid("expediente");
  const actions = input.actions.map(normalizeAction);
  const category = text(input.category || "GENERAL", 50, "categoria");
  const validFrom = date(input.validFrom, "validade inicial");
  const validTo = date(input.validTo, "validade final");
  if (validFrom && validTo && timeValue(validFrom) > timeValue(validTo, "23:59")) invalid("validade");
  let promotion = null;
  if (input.promotion != null) {
    const promo = input.promotion;
    if (!object(promo) || !Number.isFinite(promo.amount) || promo.amount <= 0) invalid("promoção");
    promotion = { name: text(promo.name, 100, "nome da promoção", true),
      message: text(promo.message, 1000, "mensagem da promoção"),
      amount: promo.amount, discountType: choice(promo.discountType, ["PERCENT", "FIXED"], "tipo de desconto"),
      code: text(promo.code, 60, "cupom"), validFrom: date(promo.validFrom, "início da promoção", true),
      validTo: date(promo.validTo, "fim da promoção", true),
      usageLimit: promo.usageLimit == null ? null : integer(promo.usageLimit, 1, 1000000, "limite de uso"),
      enabled: promo.enabled !== false,
    };
    if ((promotion.discountType === "PERCENT" && promotion.amount > 100) ||
        timeValue(promotion.validFrom) > timeValue(promotion.validTo, "23:59")) invalid("validade ou percentual da promoção");
    messageVariables(promotion.message);
  }
  const recurrence = type === "BIRTHDAY" ? "ANNUAL" : choice(schedule.recurrence || "NONE", RECURRENCES, "recorrência");
  if (type === "RECURRING" && recurrence === "NONE") invalid("recorrência");
  return {
    name: text(input.name, 120, "nome", true), category, trigger,
    enabled: input.enabled === true, conditions: normalizeConditions(input.conditions), actions,
    audience: { segment: choice(audience.segment ?? "ALL", SEGMENTS, "público") },
    priority: integer(input.priority ?? 0, 0, 100, "prioridade"), validFrom, validTo,
    singleExecution: type === "KEYWORD" ? trigger.repetition.mode !== "ALWAYS" : input.singleExecution !== false,
    promotion,
    schedule: { date: date(schedule.date, "data", type === "DATE" || (type === "RECURRING" && recurrence !== "DAILY")),
      time, recurrence, offsetMinutes: integer(schedule.offsetMinutes ?? 0, -maxDelay, maxDelay, "antecedência"),
      startHour, endHour, officeStartHour, officeEndHour },
  };
}

export function normalizeERPEvent(body) {
  if (!object(body) || !(ERP_EVENTS.includes(body.event_type) || body.event_type === "CUSTOMER_SNAPSHOT")) {
    throw new AutomationError("INVALID_ERP_EVENT", "Informe um tipo de evento ERP válido.");
  }
  const id = text(body.event_id, 128, "ID do evento", true);
  if (!/^[\w.:-]+$/.test(id)) invalid("ID do evento");
  function reference(value, field) {
    return value == null ? null : text(typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value, 128, field, true);
  }
  const timestamp = date(body.timestamp, "data do evento", true);
  const metadata = body.metadata ?? {};
  if (!object(metadata) || JSON.stringify(metadata).length > 24000 || (metadata.customer != null && !object(metadata.customer))) invalid("metadados");
  if (!Number.isFinite(timeValue(timestamp))) invalid("data do evento");
  const customerId = reference(body.customer_id, "cliente");
  const contractId = reference(body.contract_id, "contrato");
  const quote = ["QUOTE_CREATED", "QUOTE_SENT"].includes(body.event_type);
  const quoteId = quote ? reference(body.quote_id ?? metadata.quote?.id, "orçamento") : null;
  const source = quote ? reference(body.source, "origem") : null;
  if (body.event_type === "QUOTE_SENT" && (!customerId || !(quoteId || contractId) ||
      !["MEK_CLOUD_WHATSAPP", "ERP_MANUAL_CONFIRMED"].includes(source) ||
      (source === "ERP_MANUAL_CONFIRMED" && metadata.quote?.operator_confirmed !== true))) {
    throw new AutomationError("QUOTE_CONFIRMATION_REQUIRED", "Informe a referência, o cliente e a confirmação do orçamento.");
  }
  return { id, type: body.event_type, timestamp: new Date(timeValue(timestamp)).toISOString(),
    customerId, contractId, ...(quoteId ? { quoteId } : {}), ...(source ? { source } : {}),
    reservationId: reference(body.reservation_id, "reserva"), serviceId: reference(body.service_id, "serviço"),
    eventDate: date(body.event_date, "data agendada"), metadata,
  };
}

function compare({ field, op, value }, data, now) {
  const actual = readField(data, field);
  const expected = value === "$today" ? AREA.format(new Date(now)).slice(0, 10) : value;
  if (op === "EXISTS") return (actual !== undefined && actual !== null && actual !== "") === (value !== false);
  if (actual === undefined || actual === null) return false;
  if (op === "EQ") return actual === expected;
  if (op === "NE") return actual !== expected;
  if (op === "CONTAINS") return Array.isArray(actual) ? actual.includes(expected)
    : typeof actual === "string" && typeof expected === "string" && actual.toLocaleLowerCase().includes(expected.toLocaleLowerCase());
  if (typeof actual !== typeof expected || !["string", "number"].includes(typeof actual)) return false;
  if (op === "GT") return actual > expected;
  if (op === "GTE") return actual >= expected;
  if (op === "LT") return actual < expected;
  return actual <= expected;
}

export function inPeriod(value, time) {
  return (!value.validFrom || time >= timeValue(value.validFrom)) && (!value.validTo || time <= timeValue(value.validTo, "23:59:59"));
}

export function eligible(rule, data, now = Date.now()) {
  const customer = data.customer ?? {};
  const segment = String(customer.segment || customer.status || "").toUpperCase();
  const audience = rule.audience.segment;
  if (audience === "CUSTOMER" && !["CUSTOMER", "CLIENTE", "CLIENT"].includes(segment)) return false;
  if (audience === "LEAD" && segment !== "LEAD" && !customer.stage) return false;
  if (audience === "RECURRING" && customer.recurring !== true && !(customer.event_count >= 2)) return false;
  if (audience === "BIRTHDAY" && !DATE.test(customer.birth_date ?? "")) return false;
  const { operator, items } = rule.conditions;
  return !items.length || (operator === "OR" ? items.some(item => compare(item, data, now)) : items.every(item => compare(item, data, now)));
}

function actionTime(action, data, when, schedule) {
  const { mode, minutes, date, dateField } = action.when;
  if (mode === "AT_DATE") return timeValue(date, schedule.time);
  if (mode === "AFTER_EVENT") return when + minutes * 60000;
  return timeValue(readField(data, dateField), schedule.time) + (mode === "BEFORE_DATE" ? -minutes : minutes) * 60000;
}

export function nextAllowed(rule, time) {
  const { startHour, endHour } = rule.schedule;
  const [day, clock] = AREA.format(new Date(time)).split(" ");
  const hour = Number(clock.slice(0, 2));
  if (hour >= startHour && hour < endHour) return time;
  const allowedDay = hour < startHour ? day : new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10);
  return atBusinessTime(allowedDay, String(startHour).padStart(2, "0") + ":00");
}

export function planEvent(event, rules, now = Date.now(), anniversary = null) {
  const chain = event.type === "AUTOMATION_CHAINED" ? event.metadata?.workflow : null;
  const keyword = event.type === "WHATSAPP_KEYWORD";
  return rules.flatMap(rule => {
    if (!rule.enabled) return [];
    if (keyword || rule.trigger.type === "KEYWORD") {
      if (!keyword || rule.trigger.type !== "KEYWORD" || event.metadata?.keywordRun?.ruleId !== rule.id) return [];
    } else if (chain ? rule.id !== chain.targetRuleId : !anniversary && (rule.trigger.type !== "EVENT" ||
        (rule.trigger.eventType !== event.type && !(rule.trigger.eventType === "WHATSAPP_OUTSIDE_HOURS" && event.type === "WHATSAPP_MESSAGE_RECEIVED")))) return [];
    if (!chain && rule.trigger.eventType === "WHATSAPP_OUTSIDE_HOURS") {
      const hour = Number(AREA.format(new Date(timeValue(event.timestamp))).slice(11, 13));
      if (hour >= (rule.schedule.officeStartHour ?? 9) && hour < (rule.schedule.officeEndHour ?? 18)) return [];
    }
    const data = scope(event, "", rule.promotion);
    if (!eligible(rule, data, now)) return [];
    return rule.actions.flatMap((action, actionIndex) => {
      const anchor = timeValue(event.timestamp);
      let due = actionTime(action, data, anchor, rule.schedule);
      if (!Number.isFinite(due)) return [];
      if (action.type === "SEND_WHATSAPP") due = nextAllowed(rule, due);
      if (!inPeriod(rule, due)) return [];
      const annualSend = anniversary?.year && action.type === "SEND_WHATSAPP";
      const dedupeKey = annualSend ? `birthday:${String(data.customer?.phone ?? "").replace(/\D/g, "") || event.customerId}:${anniversary.year}`
        : `${rule.id}:${event.id}:${actionIndex}`;
      return [{ ruleId: rule.id, eventId: anniversary ? null : event.id, actionIndex, dueAt: new Date(due),
        expiresAt: action.type === "SEND_WHATSAPP" ? new Date(due + 86400000) : null,
        dedupeKey, payload: { event, action, priority: rule.priority, chain: chain?.visited ?? [] } }];
    });
  });
}

export function scheduledEvent(rule, subject, now = Date.now()) {
  const { schedule, trigger } = rule;
  if (trigger.type === "KEYWORD") return null;
  const day = AREA.format(new Date(now)).slice(0, 10);
  const year = Number(day.slice(0, 4));
  let occurrence = day;
  let anniversaryYear;
  let due = NaN;
  if (trigger.type === "BIRTHDAY") {
    const birthday = subject.customer.birth_date;
    if (!DATE.test(birthday ?? "") || !Number.isFinite(Date.parse(birthday)) ||
        new Date(birthday).toISOString().slice(0, 10) !== birthday) return null;
    const monthDay = birthday.slice(5);
    const years = [year - 1, year, year + 1];
    for (const candidate of years) {
      occurrence = `${candidate}-${monthDay}`;
      if (!Number.isFinite(Date.parse(occurrence)) || new Date(Date.parse(occurrence)).toISOString().slice(0, 10) !== occurrence) occurrence = `${candidate}-02-28`;
      due = atBusinessTime(occurrence, schedule.time) + schedule.offsetMinutes * 60000;
      if (due <= now + 86400000 && due >= now - 86400000) {
        anniversaryYear = candidate;
        break;
      }
    }
    if (!anniversaryYear) return null;
  } else {
    const base = schedule.date?.slice(0, 10);
    if (trigger.type === "DATE") occurrence = base;
    if (trigger.type === "RECURRING" && base) {
      if (day < base) return null;
      if (schedule.recurrence === "WEEKLY" && new Date(day).getUTCDay() !== new Date(base).getUTCDay()) return null;
      if (schedule.recurrence === "MONTHLY" && day.slice(8) !== base.slice(8)) return null;
      if (schedule.recurrence === "ANNUAL" && day.slice(5) !== base.slice(5)) return null;
    }
    due = atBusinessTime(occurrence, schedule.time) + schedule.offsetMinutes * 60000;
    if (due > now + 86400000 || due < now - 86400000) return null;
  }
  return { anniversary: anniversaryYear ? { year: anniversaryYear } : {},
    event: { id: `schedule:${trigger.type}:${occurrence}:${subject.customerId}`, type: trigger.type,
      timestamp: new Date(due).toISOString(), eventDate: occurrence,
      customerId: subject.customerId, metadata: { customer: subject.customer } } };
}
