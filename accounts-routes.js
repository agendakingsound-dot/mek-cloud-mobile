import express from "express";
import { AccountError, PRIMARY_ACCOUNT_ID } from "./accounts-store.js";
import { archiveAccountConversations } from "./inbox-store.js";
import { OperationsStore } from "./operations-store.js";
import { normalizePairingPhone } from "./whatsapp.js";

const accountPattern = /^[A-Za-z0-9_-]{1,64}$/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const profileFields = ["prompt", "personality", "objective", "rules", "context"];

function text(value, label, max, required = false) {
  if (typeof value !== "string" || value.trim().length > max || (required && !value.trim())) {
    throw new AccountError("INVALID_FIELD", `Informe ${label} com até ${max} caracteres.`);
  }
  return value.trim();
}

function phone(value) {
  if (typeof value === "string") {
    try { return normalizePairingPhone(value); } catch {}
  }
  throw new AccountError("INVALID_PHONE_NUMBER", "Informe o DDD ou use + com o DDI.");
}

function customerId(value) {
  if (!/^[1-9]\d{0,18}$/.test(value) || BigInt(value) > 9223372036854775807n) {
    throw new AccountError("CUSTOMER_NOT_FOUND", "Cliente não encontrado nesta conta.", 404);
  }
  return value;
}

function settingsPayload(body, previous) {
  const settings = body?.settings ?? previous.settings;
  const profile = body?.aiProfile ?? previous.aiProfile;
  if (!settings || typeof settings !== "object" || Array.isArray(settings) ||
      JSON.stringify(settings).length > 32000 || !profile || typeof profile.enabled !== "boolean") {
    throw new AccountError("INVALID_SETTINGS", "Confira as configurações da conta.");
  }
  const aiProfile = { enabled: profile.enabled };
  for (const field of profileFields) aiProfile[field] = text(profile[field] ?? "", field, 12000);
  return { settings, aiProfile };
}

export function accountsRouter({ registry, requireAdmin, selectAccount, sensitive, ready }) {
  const router = express.Router();
  router.use(["/accounts", "/labels", "/customers"], requireAdmin, (_req, res, next) => {
    if (!ready()) return res.status(503).json({ error: "OPERATIONS_NOT_READY" });
    next();
  });
  router.use(["/labels", "/customers"], selectAccount);
  router.param("id", (_req, _res, next, id) => {
    next(accountPattern.test(id) ? undefined : new AccountError("INVALID_ACCOUNT", "Conta inválida."));
  });

  router.get("/accounts", async (_req, res) => {
    const rows = await registry.store.list();
    const accounts = await Promise.all(rows.map(async row => registry.describe(await registry.resolve(row))));
    res.json({ accounts });
  });

  router.post("/accounts", sensitive("create-account", 12), async (req, res) => {
    const row = await registry.store.create({
      name: text(req.body?.name, "o nome da conta", 120, true),
      phone: phone(req.body?.phone),
    }, (client, accountId) => new OperationsStore(registry.pool, { accountId }).initialize(client));
    const account = await registry.resolve(row);
    res.status(201).json({ account: await registry.describe(account) });
  });

  router.post("/accounts/:id/replace-number", sensitive("replace-number", 8), async (req, res) => {
    const current = await registry.get(req.params.id);
    const account = await registry.replace(current, phone(req.body?.phone));
    if (!account) throw new AccountError("ACCOUNT_BUSY", "A conta está em uso pelo pareamento. Aguarde para substituir o número.", 409);
    res.json({ account: await registry.describe(account) });
  });

  router.post("/accounts/:id/archive-conversations", sensitive("archive-account-conversations", 8), async (req, res) => {
    const { count } = await registry.store.archiveConversations(req.params.id, archiveAccountConversations);
    res.json({ ok: true, archivedCount: count });
  });

  router.delete("/accounts/:id", sensitive("retire-account", 6), async (req, res) => {
    const { id } = req.params;
    if (req.body?.confirmAccountId !== id || typeof req.body?.archiveConversations !== "boolean") {
      throw new AccountError("ACCOUNT_RETIRE_CONFIRMATION_REQUIRED", "Confirme a conta e a opção de arquivamento.");
    }
    const archive = req.body.archiveConversations ? archiveAccountConversations : undefined;
    const { account, archivedCount } = await registry.deactivate(id, archive);
    res.json({
      ok: true,
      account: {
        id: account.id, name: account.name, phone: account.phone, provider: account.provider,
        status: "RETIRED", connected: false, isPrimary: account.id === PRIMARY_ACCOUNT_ID, retiredAt: account.retiredAt,
      },
      archivedCount,
    });
  });

  router.get("/accounts/:id/settings", async (req, res) => {
    const {id} = await registry.store.get(req.params.id);
    res.json(await registry.store.readSettings(id));
  });

  router.put("/accounts/:id/settings", async (req, res) => {
    const {id} = await registry.store.get(req.params.id);
    const previous = await registry.store.readSettings(id);
    res.json(await registry.store.saveSettings(id, settingsPayload(req.body, previous)));
  });

  router.get("/labels", async (req, res) => {
    res.json({ labels: await registry.store.listLabels(req.mekAccount.id) });
  });

  router.post("/labels", async (req, res) => {
    const name = text(req.body?.name, "o nome da etiqueta", 80, true);
    res.status(201).json({ label: await registry.store.createLabel(req.mekAccount.id, name) });
  });

  router.get("/customers/:customerId/labels", async (req, res) => {
    const labelIds = await registry.store.getCustomerLabels(req.mekAccount.id, customerId(req.params.customerId));
    res.json({ labelIds });
  });

  router.patch("/customers/:customerId/labels", async (req, res) => {
    const input = req.body?.labelIds;
    if (!Array.isArray(input) || input.length > 100 || input.some(id => typeof id !== "string" || !uuidPattern.test(id))) {
      throw new AccountError("INVALID_LABELS", "Selecione etiquetas válidas.");
    }
    const labelIds = await registry.store.setCustomerLabels(
      req.mekAccount.id, customerId(req.params.customerId), [...new Set(input)],
    );
    res.json({ labelIds });
  });
  return router;
}
