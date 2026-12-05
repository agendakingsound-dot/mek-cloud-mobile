
const base = "/api/admin/automation-engine";
const byId = id => document.getElementById(id);
const timeFormat = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" });
const categories = { GENERAL: "Geral", SERVICE: "Serviço", FOLLOW_UP: "Follow-up", BIRTHDAY: "Aniversário", MARKETING: "Promoção", REMINDER: "Lembrete" };
const eventNames = {
  CUSTOMER_CREATED: "Cliente cadastrado", CUSTOMER_UPDATED: "Cliente atualizado", REGISTRATION_COMPLETED: "Cadastro finalizado",
  QUOTE_CREATED: "Orçamento criado", QUOTE_SENT: "Orçamento enviado", CONTRACT_CREATED: "Contrato criado",
  CONTRACT_FINALIZED: "Contrato finalizado", RESERVATION_CREATED: "Reserva criada",
  RESERVATION_CONFIRMED: "Reserva confirmada", RESERVATION_UPDATED: "Reserva atualizada", RESERVATION_CANCELLED: "Reserva cancelada",
  PAYMENT_PENDING: "Pagamento pendente", DEPOSIT_PAID: "Sinal pago", PAYMENT_COMPLETED: "Pagamento concluído",
  EVENT_UPCOMING: "Evento próximo", SERVICE_STARTED: "Serviço iniciado", SERVICE_COMPLETED: "Serviço finalizado",
  EQUIPMENT_DELIVERY_UPCOMING: "Entrega próxima", EQUIPMENT_RETURN_UPCOMING: "Retirada ou devolução próxima", POST_SALE: "Pós-venda",
  WHATSAPP_FIRST_MESSAGE: "Primeira mensagem no WhatsApp", WHATSAPP_MESSAGE_RECEIVED: "Mensagem recebida no WhatsApp",
  WHATSAPP_OUTSIDE_HOURS: "Mensagem fora do expediente", WHATSAPP_NO_RESPONSE: "Mensagem sem resposta",
  CRM_LEAD_CREATED: "Novo lead", CRM_STAGE_CHANGED: "Mudança de etapa do funil",
};
const triggers = { EVENT: "Evento do ERP, CRM ou WhatsApp", KEYWORD: "Palavra-chave recebida", BIRTHDAY: "Aniversário do cliente no ERP", DATE: "Data específica", RECURRING: "Recorrência" };
const crmCustomerId = /^crm:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const recurrence = { DAILY: "Diária", WEEKLY: "Semanal", MONTHLY: "Mensal", ANNUAL: "Anual" };
const keywordRepetitions = {
  ALWAYS: "Responder sempre",
  ONCE: "Uma vez por cliente",
  COOLDOWN: "Respeitar intervalo entre respostas",
  CONVERSATION: "Uma vez por atendimento",
  INACTIVITY: "Após um período de inatividade",
};
const intervalUnits = { 1: "Minutos", 60: "Horas", 1440: "Dias" };
const maxKeywordInterval = 525600;
const segments = { ALL: "Todos", CUSTOMER: "Clientes", LEAD: "Leads", RECURRING: "Clientes recorrentes", BIRTHDAY: "Aniversariantes" };
const comparisons = { EQ: "Igual a", NE: "Diferente de", GT: "Maior que", GTE: "Maior ou igual", LT: "Menor que", LTE: "Menor ou igual", CONTAINS: "Contém", EXISTS: "Existe" };
const actions = {
  SEND_WHATSAPP: "Enviar mensagem no WhatsApp", UPDATE_CRM: "Atualizar o CRM", SET_STAGE: "Alterar etapa do funil",
  APPLY_LABEL: "Aplicar etiqueta", CREATE_REMINDER: "Criar lembrete", QUEUE_RULE: "Agendar outra automação", LOG_ACTIVITY: "Registrar atividade",
};
const timings = { AFTER_EVENT: "Após o gatilho", BEFORE_DATE: "Antes de uma data do evento", AFTER_DATE: "Depois de uma data do evento", AT_DATE: "Em data e hora específicas" };
const stages = { NEW: "Novo lead", QUOTE: "Orçamento", BOOKED: "Reserva", COMPLETED: "Concluído", LOST: "Perdido" };
const statuses = { PENDING: "Na fila", SENDING: "Em execução", RUNNING: "Em execução", EXECUTED: "Concluída", DONE: "Concluída",
  COMPLETED: "Concluída", RETRY: "Nova tentativa agendada", SENT: "Enviada", SUBMITTED: "Aceita pela Meta",
  FAILED: "Falhou", UNCERTAIN: "Sem confirmação", SKIPPED: "Ignorada", CANCELLED: "Cancelada" };

function node(tag, copy, className) {
  const element = document.createElement(tag);
  if (copy != null) element.textContent = copy;
  if (className) element.className = className;
  return element;
}

function button(copy, kind = "secondary") {
  const control = node("button", copy, "button button-" + kind);
  control.type = "button";
  return control;
}

function input(type, value, attributes = {}) {
  return Object.assign(node("input"), { type, value: value ?? "" }, attributes);
}

function area(value, maxLength = 4000) {
  return Object.assign(node("textarea"), { rows: 3, maxLength, value: value || "" });
}

function select(options, current) {
  const control = node("select");
  for (const [value, title] of Object.entries(options)) control.add(new Option(title, value));
  if (current != null && current !== "" && !Object.hasOwn(options, current)) control.add(new Option(current, current));
  if (current != null) control.value = current;
  return control;
}

function field(label, control, help) {
  const wrapper = node("label", null, "field");
  wrapper.append(node("span", label), control);
  if (help) wrapper.append(node("span", help, "form-help"));
  return wrapper;
}

function pair(...fields) {
  const wrapper = node("div", null, "ops-form-pair");
  wrapper.append(...fields);
  return wrapper;
}

function check(label, checked) {
  const control = input("checkbox", "", { checked: Boolean(checked) });
  const wrapper = node("label", null, "ops-check");
  wrapper.append(control, node("span", label));
  return { control, wrapper };
}

function group(label) {
  const wrapper = node("fieldset", null, "ops-automation-group");
  wrapper.append(node("legend", label));
  return wrapper;
}

function show(wrapper, visible) {
  wrapper.hidden = !visible;
  for (const control of wrapper.querySelectorAll("input, textarea, select")) control.disabled = !visible;
}

function savedKeywordRepetition(rule) {
  return rule.trigger?.repetition || { mode: rule.singleExecution === false ? "ALWAYS" : "ONCE" };
}

function keywordUsesInterval(mode) {
  return mode === "COOLDOWN" || mode === "INACTIVITY";
}

function keywordIntervalUnit(minutes) {
  if (minutes && minutes % 1440 === 0) return 1440;
  return minutes && minutes % 60 === 0 ? 60 : 1;
}

function note(element, copy = "", tone = "") {
  element.textContent = copy;
  element.dataset.tone = tone;
  element.hidden = !copy;
}

function displayDate(value) {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime()) ? timeFormat.format(date) : "";
}

function localTime(value) {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function iso(control) {
  return control.value ? new Date(control.value).toISOString() : null;
}

function compareValue(value) {
  if (value === "true" || value === "false") return value === "true";
  if (value === "null") return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value))) return Number(value);
  return value;
}

function conditionEditor(items = [], initialOperator) {
  const section = group("Condições");
  const operator = select({ AND: "Todas (E)", OR: "Qualquer (OU)" }, initialOperator ?? "AND");
  const list = node("div", null, "ops-automation-fields");
  const add = button("+ Adicionar condição");
  const rows = [];

  function append(item = {}) {
    const wrapper = node("div", null, "ops-automation-fields ops-automation-row");
    const key = input("text", item.field, { required: true, maxLength: 120, placeholder: "cliente.status" });
    const compare = select(comparisons, item.op || "EQ");
    const criterion = input("text", item.value ?? "", { maxLength: 500, placeholder: "Exemplo: ativo" });
    const criterionField = field("Valor", criterion);
    const sync = () => show(criterionField, compare.value !== "EXISTS");
    const remove = button("Remover condição", "quiet");
    const row = { wrapper, read: () => ({ field: key.value.trim(), op: compare.value, value: compareValue(criterion.value.trim()) }) };
    wrapper.append(pair(field("Campo", key), field("Comparação", compare)), criterionField, remove);
    compare.addEventListener("change", sync);
    remove.addEventListener("click", () => {
      rows.splice(rows.indexOf(row), 1);
      wrapper.remove();
      add.disabled = false;
    });
    rows.push(row);
    add.disabled = rows.length >= 20;
    list.append(wrapper);
    sync();
  }

  section.append(field("Executar se as condições corresponderem", operator), list, add);
  for (const item of items) append(item);
  add.addEventListener("click", () => append());
  return { section, read: () => ({ operator: operator.value, items: rows.map(row => row.read()) }) };
}

function promotionEditor(initial) {
  const section = group("Promoção");
  const enabled = check("Vincular promoção", initial);
  const fields = node("div", null, "ops-automation-fields");
  const name = input("text", initial?.name, { maxLength: 100, required: true });
  const message = area(initial?.message);
  const discountType = select({ PERCENT: "Percentual", FIXED: "Valor em reais" }, initial?.discountType ?? "PERCENT");
  const amount = input("number", initial?.amount, { min: 0.01, step: 0.01, required: true });
  const code = input("text", initial?.code, { maxLength: 80 });
  const limit = input("number", initial?.usageLimit, { min: 1, step: 1 });
  const from = input("datetime-local", localTime(initial?.validFrom), { required: true });
  const to = input("datetime-local", localTime(initial?.validTo), { required: true });
  fields.append(field("Nome da promoção", name), field("Mensagem da promoção", message),
    pair(field("Tipo de desconto", discountType), field("Percentual ou valor", amount)),
    pair(field("Cupom", code), field("Limite de uso", limit)),
    pair(field("Início da promoção", from), field("Fim da promoção", to)));
  section.append(enabled.wrapper, fields);
  const sync = () => show(fields, enabled.control.checked);
  enabled.control.addEventListener("change", sync);
  sync();
  return {
    section,
    read: () => enabled.control.checked ? {
      name: name.value.trim(), message: message.value.trim(), discountType: discountType.value,
      amount: Number(amount.value), code: code.value.trim(), validFrom: iso(from), validTo: iso(to),
      usageLimit: limit.value ? Number(limit.value) : null,
    } : null,
  };
}

function actionEditor(items, availableLabels, availableRules) {
  const section = group("Ações");
  const list = node("div", null, "ops-automation-fields");
  const add = button("+ Adicionar ação");
  const rows = [];
  let keywordMode = false;

  function append(action = {}) {
    const wrapper = node("div", null, "ops-automation-fields ops-automation-row");
    const type = select(actions, action.type || "SEND_WHATSAPP");
    const mode = select(timings, action.when?.mode || "AFTER_EVENT");
    const minutes = input("number", action.when?.minutes ?? 0, { min: 0, max: 525600, step: 1, required: true });
    const dateField = input("text", action.when?.dateField || "event_date", { maxLength: 120 });
    const at = input("datetime-local", localTime(action.when?.date), { required: true });
    const provider = select({ BAILEYS: "Texto livre", META: "Modelo WhatsApp Business" }, action.provider || "BAILEYS");
    const message = area(action.message);
    const templateId = input("text", action.templateId, { required: true, maxLength: 128 });
    const language = input("text", action.language || "pt_BR", { required: true, maxLength: 15 });
    const stage = select(stages, action.stage || "NEW");
    const notes = area(action.notes, 2000);
    const status = input("text", action.status, { maxLength: 80 });
    const labelId = select({ "": "Selecione", ...availableLabels }, action.labelId || "");
    labelId.required = true;
    const ruleId = select({ "": "Selecione", ...availableRules }, action.ruleId || "");
    ruleId.required = true;
    const title = input("text", action.title, { required: true, maxLength: 180 });
    const fields = {
      type: field("Ação", type),
      minutes: field("Intervalo em minutos", minutes, "60 para 1 hora ou 1440 para 1 dia."),
      dateField: field("Campo de data do ERP", dateField),
      at: field("Data e hora", at),
      provider: field("Modo de envio", provider),
      text: field("Mensagem", message, "Use variáveis como {{nome}}, {{data_evento}}, {{hora_evento}}, {{cupom}} e {{empresa}}. O texto livre usa a janela da conversa."),
      template: pair(field("Modelo aprovado", templateId), field("Idioma", language)),
      stage: field("Etapa", stage),
      crm: pair(field("Status do cliente", status), field("Observação", notes)),
      label: field("Etiqueta", labelId),
      rule: field("Automação de destino", ruleId),
      title: field("Descrição", title),
    };
    message.required = true;
    const titleTag = node("strong");
    const remove = button("Remover ação", "quiet");
    const response = () => keywordMode && rows[0] === row;
    const selectedType = () => response() ? "SEND_WHATSAPP" : type.value;
    const selectedProvider = () => response() ? "BAILEYS" : provider.value;
    const row = {
      titleTag, remove, sync,
      read() {
        const when = { mode: mode.value };
        if (mode.value === "AT_DATE") when.date = iso(at);
        else when.minutes = Number(minutes.value);
        if (["BEFORE_DATE", "AFTER_DATE"].includes(mode.value)) when.dateField = dateField.value.trim() || "event_date";
        const properties = { type: selectedType(), when };
        if (properties.type === "SEND_WHATSAPP") {
          properties.provider = selectedProvider();
          if (properties.provider === "BAILEYS") properties.message = message.value.trim();
          else Object.assign(properties, { templateId: templateId.value.trim(), language: language.value.trim() });
        }
        if (properties.type === "SET_STAGE") properties.stage = stage.value;
        if (properties.type === "UPDATE_CRM") Object.assign(properties, { notes: notes.value.trim(), status: status.value.trim() });
        if (properties.type === "APPLY_LABEL") properties.labelId = labelId.value;
        if (properties.type === "QUEUE_RULE") properties.ruleId = ruleId.value;
        if (["CREATE_REMINDER", "LOG_ACTIVITY"].includes(properties.type)) properties.title = title.value.trim();
        return properties;
      },
    };
    function sync() {
      const currentAction = selectedType();
      const sending = currentAction === "SEND_WHATSAPP";
      show(fields.type, !response());
      fields.minutes.firstElementChild.textContent = response() ? "Atraso da resposta em minutos" : "Intervalo em minutos";
      show(fields.minutes, mode.value !== "AT_DATE");
      show(fields.dateField, ["BEFORE_DATE", "AFTER_DATE"].includes(mode.value));
      show(fields.at, mode.value === "AT_DATE");
      show(fields.provider, sending && !response());
      show(fields.text, sending && selectedProvider() === "BAILEYS");
      show(fields.template, sending && selectedProvider() === "META");
      show(fields.stage, currentAction === "SET_STAGE");
      show(fields.crm, currentAction === "UPDATE_CRM");
      show(fields.label, currentAction === "APPLY_LABEL");
      show(fields.rule, currentAction === "QUEUE_RULE");
      show(fields.title, ["CREATE_REMINDER", "LOG_ACTIVITY"].includes(currentAction));
    }
    const { type: actionType, ...actionFields } = fields;
    wrapper.append(titleTag, pair(actionType, field("Quando executar", mode)), ...Object.values(actionFields), remove);
    for (const control of [type, mode, provider]) control.addEventListener("change", sync);
    remove.addEventListener("click", () => {
      rows.splice(rows.indexOf(row), 1);
      wrapper.remove();
      renumber();
    });
    rows.push(row);
    list.append(wrapper);
    renumber();
  }

  function renumber() {
    rows.forEach((row, index) => {
      row.titleTag.textContent = keywordMode && index === 0 ? "Resposta automática em texto livre" : "Ação " + (index + 1);
      row.remove.hidden = rows.length <= 1 || (keywordMode && index === 0);
      row.sync();
    });
    add.disabled = rows.length >= 20;
  }

  section.append(list, add);
  for (const action of items?.length ? items : [{}]) append(action);
  add.addEventListener("click", () => append());
  return {
    section,
    read: () => rows.map(row => row.read()),
    setKeywordMode(enabled) {
      keywordMode = enabled;
      renumber();
    },
  };
}

function ruleEditor(rule, eventTypes, accountName, labels, availableRules) {
  const content = node("div", null, "ops-automation-fields");
  const identity = group("Regra");
  const name = input("text", rule.name, { required: true, maxLength: 100 });
  const category = select(categories, rule.category || "GENERAL");
  const account = input("text", accountName, { readOnly: true });
  const enabled = check("Regra ativa", rule.enabled);
  const singleExecution = check("Execução única por evento", rule.singleExecution !== false);
  const priority = input("number", rule.priority ?? 0, { min: 0, max: 100, step: 1, required: true });
  const audience = select(segments, rule.audience?.segment || "ALL");
  const from = input("datetime-local", localTime(rule.validFrom));
  const to = input("datetime-local", localTime(rule.validTo));
  identity.append(field("Nome", name), pair(field("Conta", account), field("Categoria", category)),
    pair(field("Público", audience), field("Prioridade", priority)), pair(field("Válida a partir de", from), field("Válida até", to)),
    enabled.wrapper, singleExecution.wrapper);

  const schedule = rule.schedule || {};
  const triggering = group("Gatilho e horário");
  const trigger = select(triggers, rule.trigger?.type || "EVENT");
  const eventType = select(eventTypes, rule.trigger?.eventType);
  eventType.required = true;
  const keywords = area(rule.trigger?.keywords?.join("\n"), 8100);
  keywords.required = true;
  const matchMode = select({ CONTAINS: "Contém a palavra ou expressão", EXACT: "Mensagem exatamente igual" }, rule.trigger?.matchMode || "CONTAINS");
  const foldAccents = check("Ignorar acentos", rule.trigger?.foldAccents ?? true);
  const accountScope = select({ ACCOUNT: "Esta conta", ALL: "Todas as contas" }, rule.trigger?.accountScope || "ACCOUNT");
  const savedRepeat = savedKeywordRepetition(rule);
  const keywordMode = select(keywordRepetitions, savedRepeat.mode);
  const savedUnit = keywordIntervalUnit(savedRepeat.intervalMinutes);
  const unit = select(intervalUnits, String(savedUnit));
  const interval = input("number", savedRepeat.intervalMinutes ? savedRepeat.intervalMinutes / savedUnit : "",
    { min: 1, step: 1, required: true });
  const intervalField = pair(field("Intervalo da regra", interval), field("Unidade do intervalo", unit));
  const repeatHelp = node("p", null, "form-help");
  const keywordFields = node("div", null, "ops-automation-fields");
  keywordFields.append(field("Palavras-chave e sinônimos", keywords, "Escreva uma palavra ou expressão por linha. Até 50 expressões de 160 caracteres."),
    pair(field("Correspondência", matchMode), field("Contas que podem acionar a regra", accountScope)), foldAccents.wrapper,
    field("Repetição", keywordMode), intervalField, repeatHelp);
  const readKeywords = () => [...new Set(keywords.value.split(/\r?\n/).map(word => word.trim()).filter(Boolean))];
  function validateKeywords() {
    const entries = readKeywords();
    let message = "";
    if (trigger.value === "KEYWORD") {
      if (!entries.length) message = "Informe pelo menos uma palavra-chave.";
      else if (entries.length > 50 || entries.some(word => word.length > 160)) message = "Use até 50 expressões de 160 caracteres.";
    }
    keywords.setCustomValidity(message);
  }
  const date = input("date", schedule.date, { required: true });
  const time = input("time", schedule.time || "09:00", { required: true });
  const repetition = select(recurrence, schedule.recurrence && schedule.recurrence !== "NONE" ? schedule.recurrence : "DAILY");
  const daysBefore = input("number", Math.max(0, -(schedule.offsetMinutes || 0) / 1440), { min: 0, max: 365, step: 1 });
  const start = input("number", schedule.startHour ?? 0, { min: 0, max: 23, step: 1, required: true });
  const end = input("number", schedule.endHour ?? 24, { min: 1, max: 24, step: 1, required: true });
  const officeStart = input("number", schedule.officeStartHour ?? 9, { min: 0, max: 23, step: 1, required: true });
  const officeEnd = input("number", schedule.officeEndHour ?? 18, { min: 1, max: 24, step: 1, required: true });
  const officeFields = pair(field("Início do expediente", officeStart), field("Fim do expediente", officeEnd));
  const eventField = field("Evento", eventType);
  const dateField = field("Data de referência", date);
  const timeField = field("Horário em Brasília", time);
  const recurrenceField = field("Repetição", repetition);
  const birthdayField = field("Dias antes do aniversário", daysBefore, "Use 0 para o dia do aniversário.");
  triggering.append(field("Quando", trigger), eventField, keywordFields, dateField, timeField, recurrenceField, birthdayField,
    officeFields, pair(field("Permitir a partir da hora", start), field("Permitir até a hora", end)));

  const editor = actionEditor(rule.actions, labels, availableRules);

  function syncKeywordRepetition() {
    const mode = keywordMode.value;
    show(intervalField, trigger.value === "KEYWORD" && keywordUsesInterval(mode));
    interval.max = Math.floor(maxKeywordInterval / Number(unit.value));
    const help = {
      COOLDOWN: "Conte a partir do último disparo desta regra.",
      CONVERSATION: "Um novo atendimento começa após 24 horas sem mensagem do cliente.",
      INACTIVITY: "Um período sem mensagens do cliente ou da equipe libera o próximo disparo.",
    };
    note(repeatHelp, help[mode]);
  }

  function syncTrigger() {
    const isKeyword = trigger.value === "KEYWORD";
    show(eventField, trigger.value === "EVENT");
    show(keywordFields, isKeyword);
    show(dateField, ["DATE", "RECURRING"].includes(trigger.value));
    show(timeField, ["DATE", "BIRTHDAY", "RECURRING"].includes(trigger.value));
    show(recurrenceField, trigger.value === "RECURRING");
    show(birthdayField, trigger.value === "BIRTHDAY");
    show(officeFields, trigger.value === "EVENT" && eventType.value === "WHATSAPP_OUTSIDE_HOURS");
    show(singleExecution.wrapper, !isKeyword);
    validateKeywords();
    syncKeywordRepetition();
    editor.setKeywordMode(isKeyword);
  }

  trigger.addEventListener("change", syncTrigger);
  eventType.addEventListener("change", syncTrigger);
  keywords.addEventListener("input", validateKeywords);
  keywordMode.addEventListener("change", syncKeywordRepetition);
  unit.addEventListener("change", syncKeywordRepetition);
  syncTrigger();
  const conditions = conditionEditor(rule.conditions?.items, rule.conditions?.operator);
  const promotion = promotionEditor(rule.promotion);
  content.append(identity, triggering, conditions.section, editor.section, promotion.section);
  return {
    content, name,
    read() {
      const type = trigger.value;
      const isKeyword = type === "KEYWORD";
      const selectedTrigger = { type };
      if (type === "EVENT") selectedTrigger.eventType = eventType.value;
      if (isKeyword) Object.assign(selectedTrigger, {
        keywords: readKeywords(), matchMode: matchMode.value,
        foldAccents: foldAccents.control.checked, accountScope: accountScope.value,
        repetition: { mode: keywordMode.value, ...(keywordUsesInterval(keywordMode.value) && {
          intervalMinutes: Number(interval.value) * Number(unit.value),
        }) },
      });
      const selectedSchedule = {
        time: time.value,
        recurrence: type === "BIRTHDAY" ? "ANNUAL" : type === "RECURRING" ? repetition.value : "NONE",
        offsetMinutes: type === "BIRTHDAY" ? -Number(daysBefore.value || 0) * 1440 : 0,
        startHour: Number(start.value), endHour: Number(end.value),
        officeStartHour: Number(officeStart.value), officeEndHour: Number(officeEnd.value),
      };
      if (["DATE", "RECURRING"].includes(type)) selectedSchedule.date = date.value;
      return {
        name: name.value.trim(), category: category.value, enabled: enabled.control.checked,
        trigger: selectedTrigger,
        conditions: conditions.read(), audience: { segment: audience.value }, schedule: selectedSchedule,
        priority: Number(priority.value), validFrom: iso(from), validTo: iso(to),
        singleExecution: isKeyword ? keywordMode.value !== "ALWAYS" : singleExecution.control.checked,
        actions: editor.read(), promotion: promotion.read(),
      };
    },
  };
}

function triggerTitle(rule, events) {
  const { trigger = {}, schedule = {} } = rule;
  if (trigger.type === "EVENT") return events[trigger.eventType] || trigger.eventType || triggers.EVENT;
  if (trigger.type === "KEYWORD") {
    const { mode, intervalMinutes } = savedKeywordRepetition(rule);
    return [triggers.KEYWORD, trigger.accountScope === "ALL" ? "Todas as contas" : "Esta conta",
      keywordRepetitions[mode], intervalMinutes ? intervalMinutes + " min" : null].filter(Boolean).join(" · ");
  }
  if (trigger.type === "BIRTHDAY") {
    const priorDays = -(schedule.offsetMinutes || 0) / 1440;
    return priorDays > 0
      ? "Anual, " + priorDays + (priorDays === 1 ? " dia" : " dias") + " antes, às " + schedule.time
      : "Aniversário anual às " + schedule.time;
  }
  if (trigger.type === "RECURRING") return [recurrence[schedule.recurrence], schedule.time && "às " + schedule.time].filter(Boolean).join(" ");
  if (trigger.type === "DATE" && schedule.date) return new Intl.DateTimeFormat("pt-BR", { dateStyle: "short" })
    .format(new Date(schedule.date.slice(0, 10) + "T12:00:00")) + " às " + schedule.time;
  return triggers[trigger.type] || "Automação";
}

function rulePayload(rule) {
  const { name, category, enabled, trigger, conditions, audience, priority, validFrom, validTo, singleExecution, schedule, promotion, actions } = rule;
  return { name, category, enabled, trigger, conditions, audience, priority, validFrom, validTo, singleExecution, schedule, promotion, actions };
}

export function automationPanel({ api, confirmAction, accountName }) {
  const pageStatus = byId("ops-automation-status");
  const list = byId("ops-automation-list");
  const controls = byId("ops-automation-controls");
  const pause = byId("ops-automation-pause");
  const create = byId("ops-automation-create");
  const dialog = byId("ops-automation-dialog");
  const form = byId("ops-automation-form");
  const status = byId("ops-automation-form-status");
  const save = byId("ops-automation-save");
  const preview = byId("ops-automation-preview");
  const fields = byId("ops-automation-fields");
  const history = byId("ops-automation-history");
  const historyStatus = byId("ops-automation-history-status");
  const historyList = byId("ops-automation-history-list");
  let epoch = 0;
  let revision = 0;
  let rules = [];
  let events = {};
  let labels = {};
  let paused = false;
  let activeRule;
  let editing;
  let saving = false;

  function error(target, reason) {
    if (!reason?.stale) note(target, reason?.message || "Não foi possível concluir esta ação.", "error");
  }

  function path(rule, suffix = "") {
    return base + "/rules/" + encodeURIComponent(rule.id) + suffix;
  }

  function reset() {
    epoch += 1;
    rules = [];
    labels = {};
    events = {};
    paused = false;
    editing = null;
    controls.hidden = true;
    list.replaceChildren();
    fields.replaceChildren();
    historyList.replaceChildren();
    note(pageStatus);
    note(status);
    note(historyStatus);
  }

  function open(rule = {}) {
    activeRule = rule.id ? rule : null;
    const alternatives = Object.fromEntries(rules.filter(item => item.id !== rule.id).map(item => [item.id, item.name]));
    editing = ruleEditor(rule, events, accountName(), labels, alternatives);
    fields.replaceChildren(editing.content);
    byId("ops-automation-title").textContent = activeRule ? "Editar automação" : "Nova automação";
    note(status);
    if (!dialog.open) dialog.showModal();
    editing.name.focus();
  }

  async function update(task) {
    const started = epoch;
    try {
      await task();
      if (started === epoch) await load();
    } catch (reason) { if (started === epoch) error(pageStatus, reason); }
  }

  async function remove(rule) {
    const started = epoch;
    const accepted = await confirmAction("Excluir automação", "A regra “" + rule.name + "” será desativada e removida da lista.", "Excluir");
    if (accepted && started === epoch) await update(() => api(path(rule), { method: "DELETE" }));
  }

  async function releaseKeywordReply(rule, customerId, control) {
    const started = epoch;
    control.disabled = true;
    try {
      const accepted = await confirmAction("Liberar nova resposta", "A regra poderá responder novamente a este cliente quando ele enviar uma palavra-chave.", "Liberar resposta");
      if (!accepted || started !== epoch || !history.open) return;
      await api(path(rule, "/reset-customer"), { method: "POST", body: { customerId } });
      if (started === epoch && history.open) await historyFor(rule, "Nova resposta liberada para este cliente.");
    } catch (reason) { if (started === epoch && history.open) error(historyStatus, reason); }
    finally { control.disabled = false; }
  }

  async function historyFor(rule, feedback = "") {
    const started = epoch;
    byId("ops-automation-history-title").textContent = rule.name;
    historyList.replaceChildren();
    note(historyStatus, "Carregando histórico…");
    if (!history.open) history.showModal();
    try {
      const { jobs = [] } = await api(base + "/history?ruleId=" + encodeURIComponent(rule.id));
      if (started !== epoch) return;
      historyList.replaceChildren(...jobs.map(job => {
        const row = node("li");
        const detail = node("div");
        const action = job.action?.type || job.actionType || job.action_type || job.payload?.action?.type;
        const due = job.executedAt || job.executed_at || job.dueAt || job.scheduledAt || job.scheduled_at;
        detail.append(node("strong", actions[action] || action || "Execução"));
        if (due) detail.append(node("small", displayDate(due), "ops-subline"));
        if (typeof job.error === "string" && /^[A-Z0-9_]{1,64}$/.test(job.error)) {
          detail.append(node("small", job.error, "ops-subline"));
        }
        const controls = node("div", null, "ops-automation-actions");
        controls.append(node("span", statuses[job.status] || job.status || "Pendente", "ops-badge"));
        if (rule.trigger?.type === "KEYWORD" && typeof job.customerId === "string" && crmCustomerId.test(job.customerId)) {
          const customer = job.customerName || job.payload?.event?.metadata?.customer?.name || "Cliente " + job.customerId.slice(-8);
          detail.append(node("small", customer, "ops-subline"));
          const release = button("Liberar nova resposta", "quiet");
          release.setAttribute("aria-label", "Liberar nova resposta para " + customer);
          release.addEventListener("click", () => releaseKeywordReply(rule, job.customerId, release));
          controls.append(release);
        }
        row.append(detail, controls);
        return row;
      }));
      note(historyStatus, feedback || (jobs.length ? "" : "Ainda não há execuções para esta automação."));
    } catch (reason) { if (started === epoch) error(historyStatus, reason); }
  }

  function render() {
    controls.hidden = false;
    pause.textContent = paused ? "Retomar automações" : "Pausar automações";
    note(pageStatus, paused ? "A execução está pausada nesta conta." :
      rules.length ? "" : "Crie uma automação para começar.", paused ? "warn" : "");
    list.replaceChildren(...rules.map(rule => {
      const card = node("article", null, "ops-card ops-rule-card");
      const headline = node("div", null, "ops-detail-heading");
      const identity = node("div");
      identity.append(node("h3", rule.name), node("p", triggerTitle(rule, events)));
      const state = node("span", rule.enabled ? "Ativa" : "Inativa", "ops-badge");
      state.dataset.tone = rule.enabled ? "good" : "neutral";
      headline.append(identity, state);
      const summary = node("p", (rule.actions?.length || 0) + (rule.actions?.length === 1 ? " ação" : " ações") +
        " · " + (segments[rule.audience?.segment] || segments.ALL), "form-help");
      const options = node("div", null, "ops-automation-actions");
      const controls = [
        [button("Editar"), () => open(rule)],
        [button("Duplicar"), () => update(() => api(path(rule, "/duplicate"), { method: "POST", body: {} }))],
        [button(rule.enabled ? "Desativar" : "Ativar"), () => update(() => api(path(rule), {
          method: "PUT", body: { ...rulePayload(rule), enabled: !rule.enabled },
        }))],
        [button("Histórico", "quiet"), () => historyFor(rule)],
        [button("Excluir", "danger"), () => remove(rule)],
      ];
      for (const [control, click] of controls) {
        control.addEventListener("click", async () => {
          control.disabled = true;
          try { await click(); } finally { control.disabled = false; }
        });
        options.append(control);
      }
      card.append(headline, summary, options);
      return card;
    }));
  }

  async function load() {
    const started = epoch;
    const refresh = ++revision;
    const tags = api("/api/admin/labels").catch(() => null);
    try {
      const data = await api(base);
      const catalog = await tags;
      if (started !== epoch || refresh !== revision) return;
      rules = (data.rules || []).map(rule => ({ ...rule.config, ...rule }));
      paused = Boolean(data.paused);
      const types = Array.isArray(data.eventTypes) ? data.eventTypes : Object.keys(data.eventTypes || {});
      events = Object.fromEntries(types.map(value => {
        const code = typeof value === "string" ? value : value?.type || value?.id;
        return [code, eventNames[code] || value?.label || code];
      }).filter(([code]) => code));
      labels = Object.fromEntries((catalog?.labels || []).map(item => [item.id, item.name]));
      render();
    } catch (reason) { if (started === epoch && refresh === revision) error(pageStatus, reason); }
  }

  create.addEventListener("click", () => open());
  pause.addEventListener("click", async () => {
    pause.disabled = true;
    try { await update(() => api(base + "/pause", { method: "PUT", body: { paused: !paused } })); }
    finally { pause.disabled = false; }
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (!editing || saving) return;
    saving = true;
    save.disabled = true;
    const started = epoch;
    const target = activeRule ? path(activeRule) : base + "/rules";
    note(status);
    try {
      await api(target, { method: activeRule ? "PUT" : "POST", body: editing.read() });
      if (started !== epoch) return;
      dialog.close();
      await load();
    } catch (reason) { if (started === epoch) error(status, reason); }
    finally { saving = false; save.disabled = false; }
  });
  preview.addEventListener("click", async () => {
    if (!editing || !form.reportValidity()) return;
    const started = epoch;
    preview.disabled = true;
    note(status, "Calculando o público…");
    try {
      const data = await api(base + "/preview", { method: "POST", body: editing.read() });
      if (started !== epoch) return;
      const matched = Number(data.matched ?? data.estimated ?? 0);
      const samples = (data.samples || []).slice(0, 5).map(item => typeof item === "string" ? item : item.name).filter(Boolean);
      const text = "Prévia estimada de " + matched.toLocaleString("pt-BR") +
        (matched === 1 ? " contato elegível." : " contatos elegíveis.");
      note(status, samples.length ? text + " Exemplos: " + samples.join(", ") + "." : text);
    } catch (reason) { if (started === epoch) error(status, reason); }
    finally { preview.disabled = false; }
  });
  return { load, reset };
}
