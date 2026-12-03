import { randomUUID } from "node:crypto";
import { PHONE_PATTERN } from "./identity-resolver.js";

export const PRIMARY_ACCOUNT_ID = "primary";

const defaultLabels = [
  "Novo lead", "Orçamento enviado", "Aguardando resposta", "Repescagem 1", "Repescagem 2",
  "Sinal pago", "Contrato fechado", "Perdido", "Cliente recorrente",
];

const accountFields = `id, name, phone, provider,
  session_id AS "sessionId", lock_key AS "lockKey", pending_phone AS "pendingPhone", pending_session_id AS "pendingSessionId"`;
const profileKeys = ["prompt", "personality", "objective", "rules", "context"];
const phonePattern = new RegExp(PHONE_PATTERN);

export class AccountError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export async function ensureAccountsSchema(pool, { legacySession = "primary", legacyPhone = null } = {}) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mek_accounts (
      id text PRIMARY KEY, name text NOT NULL, phone text UNIQUE,
      provider text NOT NULL DEFAULT 'BAILEYS',
      session_id text NOT NULL UNIQUE, lock_key text NOT NULL UNIQUE,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS mek_account_settings (
      account_id text PRIMARY KEY REFERENCES mek_accounts(id), data jsonb NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS mek_ai_profiles (
      account_id text PRIMARY KEY REFERENCES mek_accounts(id), data jsonb NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS mek_labels (
      account_id text NOT NULL REFERENCES mek_accounts(id), id uuid NOT NULL,
      name text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (account_id,id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS mek_labels_name ON mek_labels(account_id,lower(name));
  `);
  await pool.query(`INSERT INTO mek_accounts(id,name,phone,session_id,lock_key)
    SELECT $1,'MEK Principal',COALESCE($2,(SELECT phone FROM mek_whatsapp_state WHERE session_id=$3 AND phone ~ '^[1-9][0-9]{9,14}$')),
      $3,$3 ON CONFLICT (id) DO NOTHING`, [PRIMARY_ACCOUNT_ID, legacyPhone, legacySession]);
  await pool.query(`
    SELECT pg_advisory_xact_lock(hashtext('mek_account_phone_schema'));
    ALTER TABLE mek_accounts ADD COLUMN IF NOT EXISTS pending_phone text,
      ADD COLUMN IF NOT EXISTS pending_session_id text;
    CREATE UNIQUE INDEX IF NOT EXISTS mek_accounts_pending_phone ON mek_accounts(pending_phone) WHERE pending_phone IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS mek_accounts_pending_session ON mek_accounts(pending_session_id) WHERE pending_session_id IS NOT NULL;
  `);
}

async function seedLabels(queryable, accountId) {
  await queryable.query(`INSERT INTO mek_labels(account_id,id,name)
    SELECT $1,entry.id,entry.name FROM unnest($2::uuid[],$3::text[]) AS entry(id,name)
    ON CONFLICT DO NOTHING`, [accountId, defaultLabels.map(() => randomUUID()), defaultLabels]);
}

export async function ensureCustomerLabelsSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mek_customer_labels (
      account_id text NOT NULL, customer_id bigint NOT NULL, label_id uuid NOT NULL,
      PRIMARY KEY (account_id,customer_id,label_id),
      FOREIGN KEY (account_id,customer_id) REFERENCES mek_customers(account_id,id),
      FOREIGN KEY (account_id,label_id) REFERENCES mek_labels(account_id,id)
    );
    CREATE TABLE IF NOT EXISTS mek_whatsapp_label_links (
      account_id text NOT NULL, session_id text NOT NULL, provider_id text NOT NULL, label_id uuid NOT NULL,
      PRIMARY KEY (account_id,session_id,provider_id),
      FOREIGN KEY (account_id,label_id) REFERENCES mek_labels(account_id,id)
    );
  `);
  await seedLabels(pool, PRIMARY_ACCOUNT_ID);
}

function conflict(error) {
  if (error.code === "23505" && ["mek_accounts_phone_key", "mek_accounts_pending_phone"].includes(error.constraint)) return numberInUse();
  return error;
}

function numberInUse() {
  return new AccountError("NUMBER_IN_USE", "Este número já está associado ou reservado por outra conta MEK.", 409);
}

function accountChanged() {
  return new AccountError("ACCOUNT_CHANGED", "A conta foi atualizada em outra solicitação.", 409);
}

function normalizedPhone(value) {
  const phone = typeof value === "string" ? value.trim().replace(/^\+/, "") : "";
  if (!phonePattern.test(phone)) throw new AccountError("INVALID_PHONE_NUMBER", "Informe um número de WhatsApp válido.");
  return phone;
}

async function lockPhone(client, phone) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('mek_account_phone'),hashtext($1))", [phone]);
}

async function assertPhoneAvailable(client, phone, id) {
  const {rowCount} = await client.query(`SELECT 1 FROM mek_accounts WHERE id<>$2 AND (phone=$1 OR pending_phone=$1)`, [phone, id]);
  if (rowCount) throw numberInUse();
}

async function lockAccount(client, id) {
  const {rows: [account]} = await client.query(`SELECT ${accountFields} FROM mek_accounts WHERE id=$1 FOR UPDATE`, [id]);
  if (!account) throw new AccountError("ACCOUNT_NOT_FOUND", "Conta MEK não encontrada.", 404);
  return account;
}

function samePending(account, current) {
  return (account.pendingSessionId ?? null) === current.pendingSessionId && (account.pendingPhone ?? null) === current.pendingPhone;
}

export class AccountsStore {
  constructor(pool) {
    this.pool = pool;
  }

  async list() {
    const {rows} = await this.pool.query(`SELECT ${accountFields} FROM mek_accounts ORDER BY (id=$1) DESC,created_at,id`,
      [PRIMARY_ACCOUNT_ID]);
    return rows;
  }

  async get(id) {
    const {rows: [account]} = await this.pool.query(`SELECT ${accountFields} FROM mek_accounts WHERE id=$1`, [id]);
    if (!account) throw new AccountError("ACCOUNT_NOT_FOUND", "Conta MEK não encontrada.", 404);
    return account;
  }

  async transact(work) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw conflict(error);
    } finally {
      client.release();
    }
  }

  async create({ name, phone }, initialize) {
    const id = randomUUID();
    const sessionId = `mek-${id}`;
    const pendingPhone = normalizedPhone(phone);
    return this.transact(async client => {
      await lockPhone(client, pendingPhone);
      await assertPhoneAvailable(client, pendingPhone, id);
      const {rows: [account]} = await client.query(`
        INSERT INTO mek_accounts(id,name,session_id,lock_key,pending_phone,pending_session_id)
        VALUES ($1,$2,$3,$3,$4,$3) RETURNING ${accountFields}`, [id, name, sessionId, pendingPhone]);
      await seedLabels(client, id);
      await initialize?.(client, id);
      return account;
    });
  }

  async replaceNumber(account, phone, { retrySameNumber = false } = {}) {
    const pendingPhone = normalizedPhone(phone);
    return this.transact(async client => {
      await lockPhone(client, pendingPhone);
      const current = await lockAccount(client, account.id);
      if (current.sessionId !== account.sessionId) throw accountChanged();
      if (current.pendingPhone === pendingPhone || (current.phone === pendingPhone && !retrySameNumber)) return current;
      if (!samePending(account, current)) throw accountChanged();
      await assertPhoneAvailable(client, pendingPhone, current.id);
      const {rows: [updated]} = await client.query(`
        UPDATE mek_accounts SET pending_phone=$2,pending_session_id=$3,updated_at=now()
        WHERE id=$1 RETURNING ${accountFields}`, [current.id, pendingPhone, `mek-${randomUUID()}`]);
      return updated;
    });
  }

  async confirmNumber(accountId, effectiveSessionId, actualPhone) {
    const phone = normalizedPhone(actualPhone);
    if (typeof effectiveSessionId !== "string" || !effectiveSessionId) throw accountChanged();
    return this.transact(async client => {
      await lockPhone(client, phone);
      const current = await lockAccount(client, accountId);
      const pending = effectiveSessionId === current.pendingSessionId;
      if (!pending && effectiveSessionId !== current.sessionId) throw accountChanged();
      const expected = pending ? current.pendingPhone : current.phone;
      if ((pending && expected !== phone) || (!pending && (expected ? expected !== phone : current.pendingPhone))) {
        throw new AccountError("NUMBER_MISMATCH", "O aparelho conectado usa um número diferente do autorizado nesta conta MEK.", 409);
      }
      if (!pending && expected) return current;
      await assertPhoneAvailable(client, phone, current.id);
      const {rows: [confirmed]} = await client.query(`
        UPDATE mek_accounts SET phone=$2,session_id=$3,pending_phone=NULL,pending_session_id=NULL,updated_at=now()
        WHERE id=$1 RETURNING ${accountFields}`, [current.id, phone, effectiveSessionId]);
      if (pending && current.sessionId !== effectiveSessionId) {
        await client.query("DELETE FROM mek_whatsapp_auth_keys WHERE session_id=$1", [current.sessionId]);
        await client.query("DELETE FROM mek_whatsapp_auth_creds WHERE session_id=$1", [current.sessionId]);
      }
      return confirmed;
    });
  }

  async cancelReplacement(account) {
    return this.transact(async client => {
      const current = await lockAccount(client, account.id);
      if (current.sessionId !== account.sessionId) throw accountChanged();
      if (!current.pendingSessionId || current.pendingSessionId === current.sessionId) return current;
      if (!samePending(account, current)) throw accountChanged();
      const {rows: [cancelled]} = await client.query(`
        UPDATE mek_accounts SET pending_phone=NULL,pending_session_id=NULL,updated_at=now()
        WHERE id=$1 RETURNING ${accountFields}`, [current.id]);
      return cancelled;
    });
  }

  async metrics(id) {
    const {rows: [metrics]} = await this.pool.query(`SELECT
      (SELECT count(*)::int FROM mek_chats WHERE account_id=$1 AND merged_into IS NULL) AS conversations,
      (SELECT count(*)::int FROM mek_customers WHERE account_id=$1 AND merged_into IS NULL) AS customers,
      (SELECT count(*)::int FROM mek_labels WHERE account_id=$1) AS labels`, [id]);
    return metrics;
  }

  async readSettings(id) {
    const {rows: [result]} = await this.pool.query(`SELECT
      COALESCE((SELECT data FROM mek_account_settings WHERE account_id=$1),'{}'::jsonb) settings,
      COALESCE((SELECT data FROM mek_ai_profiles WHERE account_id=$1),'{}'::jsonb) "aiProfile"`, [id]);
    return {settings: result.settings, aiProfile: {
      enabled: false, ...Object.fromEntries(profileKeys.map(key => [key, ""])), ...result.aiProfile,
    }};
  }

  async saveSettings(id, { settings, aiProfile }) {
    await this.pool.query(`
      WITH saved_settings AS (
        INSERT INTO mek_account_settings(account_id,data) VALUES ($1,$2)
        ON CONFLICT (account_id) DO UPDATE SET data=EXCLUDED.data
      )
      INSERT INTO mek_ai_profiles(account_id,data) VALUES ($1,$3)
      ON CONFLICT (account_id) DO UPDATE SET data=EXCLUDED.data`, [id, JSON.stringify(settings), JSON.stringify(aiProfile)]);
    return this.readSettings(id);
  }

  async listLabels(id) {
    const {rows} = await this.pool.query("SELECT id,name FROM mek_labels WHERE account_id=$1 ORDER BY lower(name)", [id]);
    return rows;
  }

  async createLabel(id, name) {
    const {rows: [label]} = await this.pool.query(`
      INSERT INTO mek_labels(account_id,id,name) VALUES ($1,$2,$3)
      ON CONFLICT (account_id,(lower(name))) DO UPDATE SET name=mek_labels.name RETURNING id,name`,
    [id, randomUUID(), name]);
    return label;
  }

  async mirrorLabel({ id, sessionId }, event) {
    const { settings } = await this.readSettings(id);
    if (settings.mirrorWhatsAppLabels !== true) return;
    const providerId = event.label?.id ?? event.association?.labelId;
    if (typeof providerId !== "string" || !providerId || providerId.length > 128) return;
    if (event.label?.deleted) {
      await this.pool.query("DELETE FROM mek_whatsapp_label_links WHERE account_id=$1 AND session_id=$2 AND provider_id=$3",
        [id, sessionId, providerId]);
    } else if (typeof event.label?.name === "string" && event.label.name.trim()) {
      const label = await this.createLabel(id, event.label.name.trim().slice(0, 80));
      await this.pool.query(`INSERT INTO mek_whatsapp_label_links VALUES ($1,$2,$3,$4)
        ON CONFLICT (account_id,session_id,provider_id) DO NOTHING`, [id, sessionId, providerId, label.id]);
    }
  }

  async mirrorLabelAssignment(context, association) {
    const { id, sessionId, messageStore } = context;
    if (association?.type !== "label_jid" || typeof association.labelId !== "string" ||
        typeof association.chatId !== "string" || !/@(?:s\.whatsapp\.net|c\.us|hosted|lid|hosted\.lid)$/.test(association.chatId)) return;
    const { settings } = await this.readSettings(id);
    if (settings.mirrorWhatsAppLabels !== true) return;
    const {rows: [link]} = await this.pool.query(`SELECT label_id FROM mek_whatsapp_label_links
      WHERE account_id=$1 AND session_id=$2 AND provider_id=$3`, [id, sessionId, association.labelId]);
    if (!link) return;
    const { customerId } = await messageStore.identity.resolve({ remoteJid: association.chatId, createChat: false });
    if (!customerId) return;
    await this.pool.query(`INSERT INTO mek_customer_labels VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [id, customerId, link.label_id]);
  }

  async getCustomerLabels(accountId, customerId) {
    const {rows: [result]} = await this.pool.query(`SELECT ARRAY(SELECT label_id::text FROM mek_customer_labels
      WHERE account_id=$1 AND customer_id=c.id ORDER BY label_id) AS "labelIds"
      FROM mek_customers c WHERE account_id=$1 AND id=$2 AND merged_into IS NULL`, [accountId, customerId]);
    if (!result) throw new AccountError("CUSTOMER_NOT_FOUND", "Cliente não encontrado nesta conta.", 404);
    return result.labelIds;
  }

  async setCustomerLabels(accountId, customerId, ids) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const customer = await client.query(`SELECT id FROM mek_customers
        WHERE account_id=$1 AND id=$2 AND merged_into IS NULL FOR UPDATE`, [accountId, customerId]);
      if (!customer.rowCount) throw new AccountError("CUSTOMER_NOT_FOUND", "Cliente não encontrado nesta conta.", 404);
      const {rowCount} = await client.query("SELECT id FROM mek_labels WHERE account_id=$1 AND id=ANY($2::uuid[])",
        [accountId, ids]);
      if (rowCount !== ids.length) throw new AccountError("LABEL_NOT_FOUND", "Uma etiqueta não pertence a esta conta.", 404);
      await client.query(`DELETE FROM mek_customer_labels WHERE account_id=$1 AND customer_id=$2
        AND NOT (label_id=ANY($3::uuid[]))`, [accountId, customerId, ids]);
      await client.query(`INSERT INTO mek_customer_labels(account_id,customer_id,label_id)
        SELECT $1,$2,id FROM unnest($3::uuid[]) AS i(id) ON CONFLICT DO NOTHING`, [accountId, customerId, ids]);
      await client.query("COMMIT");
      return ids;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
