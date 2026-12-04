import { generateMessageIDV2 } from "@whiskeysockets/baileys";
import { isDeepStrictEqual } from "node:util";
import { AccountsStore } from "./accounts-store.js";
import { LID_JID_PATTERN } from "./identity-resolver.js";
import { normalizePairingPhone } from "./whatsapp.js";
import { AutomationError, eligible, inPeriod, nextAllowed, planEvent, renderMessage, scheduledEvent, scope, timeValue } from "./automation-model.js";

const delay = (milliseconds, code) => ({ status: "PENDING", retryAt: new Date(Date.now() + milliseconds), error: code, deferred: true });
const skipped = (error) => ({ status: "SKIPPED", error });
const done = (result) => ({ status: "DONE", result });
const asError = (code) => new AutomationError(code, "A ação não pôde ser executada.", 409);
const reconnect = job => job.attempts >= 4 ? { status: "FAILED", error: "WHATSAPP_NOT_CONNECTED" }
  : { status: "PENDING", error: "WHATSAPP_NOT_CONNECTED", retryAt: new Date(Date.now() + 30000 * 2 ** (job.attempts - 1)) };
const numericId = /^[1-9]\d{0,18}$/;
const maxId = 9223372036854775807n;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const validLocalId = id => typeof id === "string" && numericId.test(id) && BigInt(id) <= maxId;

function phoneOf(input) {
  if (typeof input !== "string" || !/^[+\d\s().-]+$/.test(input)) return null;
  try { return normalizePairingPhone(input); } catch { return null; }
}

export async function scheduleRules(store, now = Date.now()) {
  const rules = (await store.listRules({ enabledOnly: true })).filter(rule => !["EVENT", "KEYWORD"].includes(rule.trigger.type));
  if (!rules.length || (await store.getStatus()).paused) return;
  let after = null;
  do {
    const page = await store.listSubjects({ limit: 200, after });
    const jobs = rules.flatMap(rule => page.subjects.flatMap(subject => {
      const occurrence = scheduledEvent(rule, subject, now);
      return occurrence ? planEvent(occurrence.event, [rule], now, occurrence.anniversary) : [];
    }));
    await store.enqueueJobs(jobs);
    after = page.next;
  } while (after);
}

async function customerTarget(account, event, data, keyword = false) {
  const store = account.automationStore;
  const local = typeof event.customerId === "string" && event.customerId.startsWith("mek:") ? event.customerId.slice(4) : "";
  const id = keyword || /^[1-9]\d{0,17}$/.test(local) ? local : null;
  if (keyword && !validLocalId(id)) return null;
  const phone = keyword ? null : phoneOf(data.customer?.phone);
  const { rows: [known] } = await store.pool.query(`
    SELECT c.id,c.phone,c.name,c.crm_status AS status,l.stage,
      (SELECT value || '@lid' FROM mek_customer_identities WHERE account_id=c.account_id AND customer_id=c.id
        AND kind='LID' ORDER BY value LIMIT 1) AS jid
    FROM mek_customers c LEFT JOIN mek_ops_leads l ON l.account_id=c.account_id AND l.phone=c.phone
    WHERE c.account_id=$1 AND c.merged_into IS NULL
      AND (($2::bigint IS NOT NULL AND c.id=CASE WHEN $4::boolean THEN
        (SELECT COALESCE(former.merged_into,former.id) FROM mek_customers former WHERE former.account_id=$1 AND former.id=$2)
        ELSE $2 END) OR ($2::bigint IS NULL AND $3::text IS NOT NULL AND c.phone=$3))
    ORDER BY c.id LIMIT 1`, [account.id, id, phone, keyword]);
  if (keyword && !known) return null;
  const address = known?.phone || phone;
  return { id: known?.id || null, phone: address, jid: address ? `${address}@s.whatsapp.net` : known?.jid, known };
}

async function keywordLineage(store, job, event) {
  const run = event.metadata?.keywordRun;
  const direct = event.type === "WHATSAPP_KEYWORD";
  if (!direct && (event.type !== "AUTOMATION_CHAINED" || !run)) return {};
  const localId = typeof run?.sourceCustomerId === "string" && run.sourceCustomerId.startsWith("mek:")
    ? run.sourceCustomerId.slice(4) : null;
  if (typeof event.customerId !== "string" || !event.customerId.startsWith("crm:") ||
      !uuid.test(event.customerId.slice(4)) || typeof run?.ruleId !== "string" || !uuid.test(run.ruleId) ||
      !validLocalId(localId) || typeof run.sourceAccountId !== "string" || !run.sourceAccountId ||
      typeof run.sourceSessionId !== "string" || !run.sourceSessionId) {
    return { outcome: skipped("KEYWORD_SOURCE_UNVERIFIED") };
  }
  if (direct && run.ruleId === job.ruleId) return { run };

  // Follow persisted parent jobs so ERP metadata cannot authorize a source account.
  const statuses = [];
  let parentEvent = event;
  let targetRule = job.ruleId;
  for (let depth = 0; parentEvent?.type === "AUTOMATION_CHAINED" && depth < 5; depth++) {
    const parentId = /^auto-chain:([1-9]\d{0,18})$/.exec(parentEvent.id)?.[1];
    if (!validLocalId(parentId)) break;
    const parent = await store.getJob(parentId);
    if (!parent || parent.payload?.action?.type !== "QUEUE_RULE" || parent.payload.action.ruleId !== targetRule) break;
    statuses.push(parent.status);
    targetRule = parent.ruleId;
    parentEvent = parent.payload.event;
    if (parentEvent?.type !== "WHATSAPP_KEYWORD") continue;
    if (targetRule !== run.ruleId || parentEvent.customerId !== event.customerId ||
        !isDeepStrictEqual(parentEvent.metadata?.keywordRun, run)) break;
    if (statuses.some(status => !["PENDING", "RUNNING", "DONE"].includes(status))) {
      return { outcome: skipped("KEYWORD_PREVIOUS_ACTION_FAILED") };
    }
    if (statuses.some(status => status !== "DONE")) return { outcome: delay(2500, "KEYWORD_WAITING_FOR_PREVIOUS_ACTION") };
    return { run };
  }
  return { outcome: skipped("KEYWORD_SOURCE_UNVERIFIED") };
}

async function keywordPrerequisite(store, job) {
  if (!job.actionIndex) return null;
  const { rows } = await store.pool.query(`
    SELECT status,available_at FROM mek_automation_jobs
    WHERE account_id=$1 AND rule_id=$2 AND event_id=$3 AND action_index<$4 ORDER BY action_index`,
  [store.accountId, job.ruleId, job.eventId, job.actionIndex]);
  if (rows.length !== job.actionIndex || rows.some(row => !["PENDING", "RUNNING", "DONE"].includes(row.status))) {
    return skipped("KEYWORD_PREVIOUS_ACTION_FAILED");
  }
  const waiting = rows.find(row => row.status !== "DONE");
  if (!waiting) return null;
  const milliseconds = waiting.status === "PENDING" ? new Date(waiting.available_at).getTime() - Date.now() : 0;
  return delay(Math.max(2500, milliseconds), "KEYWORD_WAITING_FOR_PREVIOUS_ACTION");
}

async function keywordTarget(account, target, run) {
  const { rows: [observed] } = await account.automationStore.pool.query(`
    SELECT EXISTS(SELECT 1 FROM mek_customer_identities WHERE account_id=$1 AND customer_id=$2
      AND kind='PN' AND value=$3) AS verified_phone,
      (SELECT m.remote_jid FROM mek_whatsapp_messages m JOIN mek_customers c
        ON (c.account_id,c.id)=(m.account_id,m.customer_id)
        WHERE m.account_id=$1 AND COALESCE(c.merged_into,c.id)=$2 AND m.session_id=$4
          AND m.direction='INBOUND' AND m.remote_jid ~ '${LID_JID_PATTERN}'
        ORDER BY m.received_at DESC,m.id DESC LIMIT 1) AS jid`,
  [account.id, target.id, target.phone, run.sourceSessionId]);
  if (observed?.verified_phone) return target;
  return { ...target, phone: null, jid: account.sessionId === run.sourceSessionId ? observed?.jid : null };
}

async function reservationIsCurrent(store, event) {
  if (!event.reservationId || event.type === "RESERVATION_CANCELLED") return true;
  const { rows: [current] } = await store.pool.query(`
    SELECT payload FROM mek_automation_events
    WHERE account_id=$1 AND payload->>'reservationId'=$2 AND payload->>'type' = ANY($3)
    ORDER BY (payload->>'timestamp') DESC, received_at DESC LIMIT 1`,
  [store.accountId, event.reservationId, ["RESERVATION_UPDATED", "RESERVATION_CONFIRMED", "RESERVATION_CANCELLED"]]);
  if (!current) return true;
  if (current.payload.type === "RESERVATION_CANCELLED") return false;
  if (event.eventDate && current.payload.eventDate && timeValue(event.eventDate) !== timeValue(current.payload.eventDate)) {
    return current.payload.timestamp <= event.timestamp;
  }
  return true;
}

export async function evaluateStoredEvent(event, rules, client) {
  const tasks = planEvent(event, rules);
  if (event.type !== "RESERVATION_UPDATED" || !event.reservationId || !event.eventDate) return tasks;
  const { rows: [previous] } = await client.query(`
    SELECT payload FROM mek_automation_events
    WHERE account_id=$1 AND payload->>'reservationId'=$2
      AND payload->>'type' IN ('RESERVATION_CONFIRMED','RESERVATION_CANCELLED')
      AND payload->>'timestamp' <= $3
    ORDER BY payload->>'timestamp' DESC,received_at DESC LIMIT 1`,
  [event.accountId, event.reservationId, event.timestamp]);
  if (previous?.payload.type !== "RESERVATION_CONFIRMED") return tasks;
  const revision = { ...event, type: "RESERVATION_CONFIRMED",
    metadata: { ...previous.payload.metadata, ...event.metadata } };
  const reminders = planEvent(revision, rules).filter(job =>
    ["BEFORE_DATE", "AFTER_DATE"].includes(job.payload.action.when.mode));
  return [...tasks, ...reminders];
}

async function contactState(account, target, event, keyword) {
  const { rows: [state] } = await account.automationStore.pool.query(`
    SELECT
      EXISTS(SELECT 1 FROM mek_whatsapp_messages m WHERE m.account_id=$1 AND direction='INBOUND'
        AND (m.customer_id=$2 OR m.phone=$3 OR m.remote_jid=$4) AND received_at > now() - interval '24 hours'
        AND received_at <= now() + interval '1 minute'
        AND ${keyword ? "m.session_id" : "raw_payload->>'sessionId'"}=$5) AS "recentInbound",
      EXISTS(SELECT 1 FROM mek_whatsapp_messages m WHERE m.account_id=$1 AND direction='INBOUND'
        AND (m.customer_id=$2 OR m.phone=$3 OR m.remote_jid=$4) AND received_at > $6) AS "hasResponded",
      COALESCE((SELECT marketing_opt_in FROM mek_ops_leads WHERE account_id=$1 AND phone=$3),false) AS consent,
      EXISTS(SELECT 1 FROM mek_whatsapp_messages m WHERE m.account_id=$1 AND direction='INBOUND'
        AND (m.customer_id=$2 OR m.phone=$3 OR m.remote_jid=$4) AND received_at > now() - interval '24 hours'
        AND trim(lower(m.content)) ~ '^(sair|stop|parar|cancelar)[.!]?$') AS "optedOut"`,
  [account.id, target.id, target.phone, target.jid, account.sessionId, event.timestamp]);
  return state;
}

async function nativeText(account, job, target, content) {
  const { messageStore, manager } = account;
  const requestId = `mek-automation-${job.id}`;
  const messageId = generateMessageIDV2();
  const reservation = await messageStore.reserveOutbound({ requestId, phone: target.phone, remoteJid: target.jid, content, messageId });
  if (reservation.duplicate) {
    const old = reservation.message;
    if (["SENT", "SERVER_ACK", "DELIVERED", "READ", "PLAYED"].includes(old.status)) return done({ provider: "BAILEYS", messageId: old.whatsapp_message_id });
    return { status: "UNCERTAIN", error: "PREVIOUS_SEND_NOT_CONFIRMED" };
  }
  let result;
  try {
    result = await manager.sendText({ remoteJid: target.jid, text: content, messageId });
  } catch (error) {
    if (error.code === "WHATSAPP_NOT_CONNECTED") {
      await messageStore.markError(requestId, messageId, error);
      return reconnect(job);
    }
    await messageStore.markUnconfirmed(requestId, messageId).catch(() => {});
    return { status: "UNCERTAIN", error: "SEND_UNCONFIRMED" };
  }
  try {
    const row = await messageStore.markSent(requestId, messageId, result);
    if (!row) throw asError("SEND_CONFIRMATION_UNAVAILABLE");
  } catch {
    await messageStore.markUnconfirmed(requestId, messageId, true).catch(() => {});
    return { status: "UNCERTAIN", error: "SENT_BUT_PERSISTENCE_UNCONFIRMED" };
  }
  return done({ provider: "BAILEYS", messageId: result.id });
}

async function send(account, job, rule, event, action, target, data, { dryRun, owner, keyword }) {
  const store = owner.automationStore;
  if (dryRun) return delay(60000, "MEK_DRY_RUN_BLOCKED");
  if (!target.jid || (action.provider === "META" && !target.phone)) return skipped("CUSTOMER_CONTACT_MISSING");
  const now = Date.now();
  const permitted = nextAllowed(rule, now);
  if (permitted > now) return delay(permitted - now, "OUTSIDE_ALLOWED_HOURS");
  if (!await reservationIsCurrent(store, event)) return skipped("RESERVATION_CHANGED_OR_CANCELLED");
  const promotion = rule.promotion;
  if (promotion && (!promotion.enabled || !inPeriod(promotion, now))) return skipped("PROMOTION_INACTIVE");
  const contact = await contactState(account, target, event, keyword);
  if (contact.optedOut) return skipped("CUSTOMER_OPTED_OUT");
  if (event.type === "WHATSAPP_NO_RESPONSE" && contact.hasResponded) return skipped("CUSTOMER_ALREADY_RESPONDED");
  const marketing = Boolean(promotion || ["MARKETING", "PROMOTION", "REMARKETING"].includes(rule.category.toUpperCase()));
  let content;
  let model;
  if (action.provider === "BAILEYS") {
    if (marketing) return skipped("OFFICIAL_MARKETING_REQUIRED");
    if (!contact.recentInbound) return skipped("WHATSAPP_RESPONSE_WINDOW_CLOSED");
    if (!account.manager.getPublicStatus().connected) return reconnect(job);
    content = renderMessage(action.message, data);
    if (content.length > 4000 || !content.trim()) return skipped("INVALID_RENDERED_MESSAGE");
  } else {
    if (!contact.consent) return skipped("WHATSAPP_OPT_IN_REQUIRED");
    if (account.meta.getChannelStatus().whatsappBusiness.status !== "CONFIGURED") return skipped("META_CONFIGURATION_REQUIRED");
    model = { templateName: action.templateId, language: action.language };
    const template = await account.meta.approvedTemplate(model);
    if (template.category !== (marketing ? "MARKETING" : "UTILITY")) return skipped("TEMPLATE_CATEGORY_MISMATCH");
  }
  if (!await account.automationStore.reserveSendSlot() || !await account.automationStore.takeRecipientSlot(target.phone || target.jid)) {
    return delay(35000, "RATE_LIMITED");
  }
  if (!await store.canExecute(job) || owner.retiring || account.retiring) return delay(30000, "AUTOMATION_PAUSED");
  if (promotion?.usageLimit && !await store.reservePromotion(job, promotion.usageLimit)) return skipped("PROMOTION_LIMIT_REACHED");
  if (action.provider === "BAILEYS") return nativeText(account, job, target, content);
  try {
    const response = await account.meta.sendWhatsAppTemplate({ ...model, phone: target.phone, reference: `mek-auto-${job.id}` });
    return done({ provider: "META", messageId: response.messageId, deliveryStatus: "SUBMITTED" });
  } catch (error) {
    if (error.uncertain) return { status: "UNCERTAIN", error: error.code || "META_SEND_UNCERTAIN" };
    throw error;
  }
}

async function crmAction(account, job, event, action, target, data, { owner, keyword }) {
  const store = account.automationStore;
  if (action.type === "LOG_ACTIVITY" || action.type === "CREATE_REMINDER") {
    return done({ kind: action.type, title: action.title, detail: renderMessage(action.message, data),
      customerId: target.id, reservationId: event.reservationId ?? null, scheduledAt: job.dueAt });
  }
  if (action.type === "QUEUE_RULE") {
    const catalog = owner.automationStore;
    const visited = [...job.payload.chain, job.ruleId];
    if (visited.length >= 5 || visited.includes(action.ruleId)) return skipped("AUTOMATION_CHAIN_LOOP");
    if (!(await catalog.getRule(action.ruleId))?.enabled) return skipped("TARGET_RULE_DISABLED");
    const metadata = { ...event.metadata, workflow: { targetRuleId: action.ruleId, visited } };
    if (!keyword) delete metadata.keywordRun;
    const result = await catalog.ingestEvent({ ...event, id: `auto-chain:${job.id}`, type: "AUTOMATION_CHAINED",
      timestamp: new Date().toISOString(), metadata });
    return done({ eventId: result.event.id });
  }
  if (!target.id && !target.phone) return skipped("CUSTOMER_CONTACT_MISSING");
  const customerId = target.id ?? (await account.messageStore.identity.resolve({
    remoteJid: target.jid, phone: target.phone, name: data.customer?.name, createChat: false,
  })).customerId;
  if (!customerId) return skipped("CRM_CUSTOMER_MISSING");
  if (action.type === "APPLY_LABEL") {
    const { rows: [label] } = await store.pool.query("SELECT id,name FROM mek_labels WHERE account_id=$1 AND id=$2",
      [owner.id, action.labelId]);
    if (!label) return skipped("LABEL_NOT_FOUND");
    const selected = owner.id === account.id ? label : await new AccountsStore(store.pool).createLabel(account.id, label.name);
    await store.pool.query(`INSERT INTO mek_customer_labels(account_id,customer_id,label_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [account.id, customerId, selected.id]);
  }
  if (action.type === "UPDATE_CRM") {
    const date = timeValue(event.eventDate);
    await store.pool.query(`UPDATE mek_customers SET notes=COALESCE($3,notes),crm_status=COALESCE($4,crm_status),
      event_date=COALESCE($5,event_date) WHERE account_id=$1 AND id=$2`,
    [account.id, customerId, action.notes ? renderMessage(action.notes, data) : null, action.status || null,
      Number.isFinite(date) ? new Date(date) : null]);
  }
  if (action.type === "SET_STAGE") {
    if (!target.phone) return skipped("CRM_PHONE_MISSING");
    await account.operationsStore.transaction(async client => {
      const { rows: [lead] } = await client.query(
        "SELECT name,marketing_opt_in,consent_source FROM mek_ops_leads WHERE account_id=$1 AND phone=$2 FOR UPDATE", [account.id, target.phone]);
      await account.operationsStore.writeLead(client, { phone: target.phone, stage: action.stage,
        name: lead?.name || data.customer?.name || "", marketingOptIn: lead?.marketing_opt_in === true,
        consentSource: lead?.consent_source ?? null, suppressAutomation: true });
    });
  }
  return done({ customerId, kind: action.type });
}

export async function executeAutomationJob(account, job, { dryRun = false, resolveAccount } = {}) {
  const store = account.automationStore;
  const settle = state => store.settleJob(job.id, { ...state, claimId: job.claimId });
  try {
    const rule = await store.getRule(job.ruleId);
    if (!rule) return await settle(skipped("RULE_REMOVED"));
    if (!await store.canExecute(job) || account.retiring) return await settle(delay(30000, "AUTOMATION_PAUSED"));
    if (!inPeriod(rule, Date.now())) return await settle(skipped("RULE_OUTSIDE_VALIDITY"));
    const { event, action } = job.payload;
    if (!isDeepStrictEqual(rule.actions[job.actionIndex], action)) {
      return await settle(skipped("ACTION_CHANGED"));
    }
    const { run: keyword, outcome: blocked } = await keywordLineage(store, job, event);
    if (blocked) return await settle(blocked);
    let source = account;
    if (keyword) {
      const prerequisite = await keywordPrerequisite(store, job);
      if (prerequisite) return await settle(prerequisite);
      if (keyword.sourceAccountId !== account.id) source = await resolveAccount?.(keyword.sourceAccountId);
      if (source?.id !== keyword.sourceAccountId || source.retiring || source.initialized === false) {
        return await settle(delay(30000, "KEYWORD_SOURCE_ACCOUNT_UNAVAILABLE"));
      }
      if (source !== account && (await source.automationStore.getStatus()).paused) {
        return await settle(delay(30000, "AUTOMATION_PAUSED"));
      }
    }
    const customerId = keyword?.sourceCustomerId ?? event.customerId;
    const customer = await source.automationStore.getSubject(customerId);
    const data = scope(event, source.name, rule.promotion);
    if (customer) data.customer = { ...data.customer, ...customer };
    let target = await customerTarget(source, { ...event, customerId }, data, Boolean(keyword));
    if (!target) return await settle(skipped("CRM_CUSTOMER_NOT_FOUND"));
    if (keyword) {
      target = await keywordTarget(source, target, keyword);
      data.customer = { ...data.customer, phone: target.phone, ...(target.known.name ? { name: target.known.name } : {}) };
      if (action.type === "SEND_WHATSAPP" && !target.phone && source.sessionId !== keyword.sourceSessionId) {
        return await settle(skipped("KEYWORD_IDENTITY_SESSION_CHANGED"));
      }
    }
    if (target.known) data.customer = { ...data.customer, ...Object.fromEntries(
      Object.entries({ stage: target.known.stage, status: target.known.status }).filter(([, value]) => value != null),
    ) };
    if (!eligible(rule, data)) return await settle(skipped("CUSTOMER_NOT_ELIGIBLE"));
    if ((action.type === "CREATE_REMINDER" || ["BEFORE_DATE", "AFTER_DATE"].includes(action.when.mode)) &&
        !await reservationIsCurrent(store, event)) return await settle(skipped("RESERVATION_CHANGED_OR_CANCELLED"));
    const context = { owner: account, keyword, dryRun };
    const outcome = action.type === "SEND_WHATSAPP"
      ? await send(source, job, rule, event, action, target, data, context)
      : await crmAction(source, job, event, action, target, data, context);
    return await settle(outcome);
  } catch (error) {
    if (error.retryable && !error.uncertain && job.attempts < 4) {
      return settle({ status: "PENDING", error: error.code || "TEMPORARY",
        retryAt: new Date(Date.now() + Math.max(10, error.retryAfterSeconds || 0) * 1000) });
    }
    return settle({ status: error.uncertain ? "UNCERTAIN" : "FAILED", error: error.code || error.name || "ACTION_FAILED" });
  }
}

export function startAutomationWorker(account, { ready, dryRun, resolveAccount }) {
  const store = account.automationStore;
  let nextScan = 0;
  let busy = false;
  return setInterval(async () => {
    if (!ready() || busy || account.retiring) return;
    busy = true;
    try {
      await store.processEvents(evaluateStoredEvent, { limit: 12 });
      if (Date.now() >= nextScan) {
        nextScan = Date.now() + 60000;
        await scheduleRules(store);
      }
      const job = await store.claimJob();
      if (job) await executeAutomationJob(account, job, { dryRun, resolveAccount });
    } catch (error) {
      console.error("[AUTOMATIONS][WORKER]", error.code || error.name);
    } finally {
      busy = false;
    }
  }, 2500).unref();
}
