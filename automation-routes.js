import express from "express";
import { createHash } from "node:crypto";
import { AutomationError, EVENT_TYPES, eligible, normalizeERPEvent, normalizeRule, scheduledEvent, scope } from "./automation-model.js";

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const ACCOUNT = /^[A-Za-z0-9_-]{1,64}$/;
const unavailable = { error: "AUTOMATION_NOT_READY", message: "O motor de automações está indisponível." };

function ruleId(value) {
  if (typeof value !== "string" || !UUID.test(value)) throw new AutomationError("RULE_NOT_FOUND", "Automação não encontrada.", 404);
  return value;
}

function found(rule) {
  if (!rule) throw new AutomationError("RULE_NOT_FOUND", "Automação não encontrada.", 404);
  return rule;
}

function quoteHash(parts) {
  return createHash("sha256").update(parts.join("|")).digest("hex");
}

export function automationRoutes({ requireAdmin, requireApi, selectAccount, registry, ready, limitEvents }) {
  const router = express.Router();
  const base = "/api/admin/automation-engine";
  const status = (_req, res, next) => ready() ? next() : res.status(503).json(unavailable);
  router.use(base, requireAdmin, status, selectAccount);
  router.get(base, async (req, res) => {
    const { automationStore } = req.mekAccount;
    const [rules, state] = await Promise.all([automationStore.listRules(), automationStore.getStatus()]);
    res.json({ rules, ...state, eventTypes: EVENT_TYPES });
  });

  router.post(base + "/rules", async (req, res) => {
    const rule = await req.mekAccount.automationStore.createRule(normalizeRule(req.body));
    res.status(201).json({ rule });
  });
  router.put(base + "/rules/:id", async (req, res) => {
    const rule = await req.mekAccount.automationStore.updateRule(ruleId(req.params.id), normalizeRule(req.body));
    res.json({ rule: found(rule) });
  });
  router.post(base + "/rules/:id/duplicate", async (req, res) => {
    const rule = await req.mekAccount.automationStore.duplicateRule(ruleId(req.params.id));
    res.status(201).json({ rule: found(rule) });
  });
  router.post(base + "/rules/:id/reset-customer", async (req, res) => {
    const store = req.mekAccount.automationStore;
    const id = ruleId(req.params.id);
    const customer = req.body?.customerId;
    if (typeof customer !== "string" || !customer.startsWith("crm:") || !UUID.test(customer.slice(4))) {
      throw new AutomationError("INVALID_CUSTOMER", "Identidade do cliente inválida.");
    }
    if (found(await store.getRule(id)).trigger.type !== "KEYWORD") {
      throw new AutomationError("INVALID_TRIGGER", "Esta automação não tem uma trava por cliente.", 409);
    }
    const reset = await store.resetKeyword(id, customer.slice(4));
    res.json({ ok: true, reset });
  });
  router.delete(base + "/rules/:id", async (req, res) => {
    found(await req.mekAccount.automationStore.deleteRule(ruleId(req.params.id)));
    res.json({ ok: true });
  });
  router.put(base + "/pause", async (req, res) => {
    if (typeof req.body?.paused !== "boolean") throw new AutomationError("INVALID_PAUSE", "Informe se as automações estão pausadas.");
    res.json(await req.mekAccount.automationStore.setPaused(req.body.paused));
  });
  router.get(base + "/history", async (req, res) => {
    const id = req.query.ruleId === undefined ? null : ruleId(req.query.ruleId);
    const before = req.query.before ?? null;
    if (before !== null && (typeof before !== "string" || !/^[1-9]\d{0,17}$/.test(before))) {
      throw new AutomationError("INVALID_CURSOR", "Página do histórico inválida.");
    }
    res.json(await req.mekAccount.automationStore.listHistory({ ruleId: id, before, limit: 50 }));
  });
  router.post(base + "/preview", async (req, res) => {
    const rule = normalizeRule(req.body);
    const { automationStore, name } = req.mekAccount;
    let matched = 0;
    let after = null;
    let examined = 0;
    const samples = [];
    do {
      const page = await automationStore.listSubjects({ after, limit: 200 });
      examined += page.subjects.length;
      for (const subject of page.subjects) {
        const item = rule.trigger.type === "BIRTHDAY" ? scheduledEvent(rule, subject) : null;
        if (rule.trigger.type === "BIRTHDAY" && !item) continue;
        const event = item?.event ?? { metadata: { customer: subject.customer } };
        if (!eligible(rule, scope(event, name, rule.promotion))) continue;
        matched++;
        if (samples.length < 5 && typeof subject.customer.name === "string" && subject.customer.name) {
          samples.push({ name: subject.customer.name });
        }
      }
      after = page.next;
    } while (after && examined < 4000);
    res.json({ estimated: matched, matched, samples, examined, partial: Boolean(after) });
  });

  router.post("/api/v1/erp/events", requireApi, status, limitEvents, async (req, res) => {
    const accountId = req.body?.account_id;
    const selected = req.get("X-MEK-Account");
    if (typeof accountId !== "string" || !ACCOUNT.test(accountId) || (selected && selected !== accountId)) {
      throw new AutomationError("INVALID_EVENT_ACCOUNT", "Informe a conta explicitamente no evento ERP.");
    }
    const event = normalizeERPEvent(req.body);
    const { automationStore, messageStore } = await registry.get(accountId);
    if (event.type === "QUOTE_SENT") {
      const key = event.quoteId || "contract:" + event.contractId;
      if (event.id !== "mek-erp-" + quoteHash([accountId, event.type, key])) {
        throw new AutomationError("INVALID_QUOTE_EVENT_ID", "O identificador do orçamento não corresponde à conta.");
      }
      if (event.source === "MEK_CLOUD_WHATSAPP" && !await automationStore.getEvent(event.id)) {
        const proof = event.metadata.quote;
        const requestId = "mek-quote-" + quoteHash([accountId, key]);
        const sent = proof?.request_id === requestId ? await messageStore.getByRequestId(requestId) : null;
        if (!sent || sent.account_id !== accountId || sent.direction !== "OUTBOUND" ||
            !sent.whatsapp_message_id || sent.whatsapp_message_id !== proof.message_id ||
            sent.phone !== String(event.metadata.customer?.phone || "").replace(/^\+/, "") ||
            !["SENT", "SERVER_ACK", "DELIVERED", "READ", "PLAYED"].includes(sent.status)) {
          throw new AutomationError("QUOTE_NOT_SENT", "O MEK Cloud ainda não confirmou a mensagem desta conta.", 409);
        }
      }
    }
    const result = await automationStore.ingestEvent(event);
    if (result.conflict) throw new AutomationError("EVENT_ID_CONFLICT", "O evento já existe com dados diferentes.", 409);
    res.status(result.duplicate ? 200 : 202).json({ ok: true, event_id: event.id, duplicate: result.duplicate });
  });

  router.use((error, _req, res, next) => {
    if (error instanceof AutomationError) return res.status(error.status).json({ error: error.code, message: error.message });
    next(error);
  });
  return router;
}
