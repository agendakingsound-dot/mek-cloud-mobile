import { randomUUID } from "node:crypto";
import { IdentityResolver, parseIdentity, PHONE_PATTERN } from "./identity-resolver.js";

export const PRIMARY_ACCOUNT_ID = "primary";

const defaultLabels = [
  "Novo lead", "Orçamento enviado", "Aguardando resposta", "Repescagem 1", "Repescagem 2",
  "Sinal pago", "Contrato fechado", "Perdido", "Cliente recorrente",
];

const accountFields = `id, name, phone, provider,
  session_id AS "sessionId", lock_key AS "lockKey", pending_phone AS "pendingPhone",
  pending_session_id AS "pendingSessionId", retired_at AS "retiredAt"`;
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
      id text PRIMARY KEY, name text NOT NULL, phone text,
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
    ALTER TABLE mek_labels ADD COLUMN IF NOT EXISTS color integer CHECK (color BETWEEN 0 AND 19),
      ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true,
      ADD COLUMN IF NOT EXISTS remote_only boolean NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
    CREATE UNIQUE INDEX IF NOT EXISTS mek_labels_local_name ON mek_labels(account_id,lower(name)) WHERE NOT remote_only;
    DROP INDEX IF EXISTS mek_labels_name;
  `);
  await pool.query(`
    SELECT pg_advisory_xact_lock(hashtext('mek_account_phone_schema'));
    ALTER TABLE mek_accounts ADD COLUMN IF NOT EXISTS pending_phone text,
      ADD COLUMN IF NOT EXISTS pending_session_id text,
      ADD COLUMN IF NOT EXISTS retired_at timestamptz;
    ALTER TABLE mek_accounts DROP CONSTRAINT IF EXISTS mek_accounts_phone_key;
    DROP INDEX IF EXISTS mek_accounts_pending_phone;
    CREATE UNIQUE INDEX IF NOT EXISTS mek_accounts_active_phone ON mek_accounts(phone)
      WHERE retired_at IS NULL AND phone IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS mek_accounts_active_pending_phone ON mek_accounts(pending_phone)
      WHERE retired_at IS NULL AND pending_phone IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS mek_accounts_pending_session ON mek_accounts(pending_session_id) WHERE pending_session_id IS NOT NULL;
  `);
  await pool.query(`INSERT INTO mek_accounts(id,name,phone,session_id,lock_key)
    SELECT $1,'MEK Principal',COALESCE($2,(SELECT phone FROM mek_whatsapp_state WHERE session_id=$3 AND phone ~ '^[1-9][0-9]{9,14}$')),
      $3,$3 WHERE NOT EXISTS (SELECT 1 FROM mek_accounts WHERE id=$1)
      ON CONFLICT (id) DO NOTHING`, [PRIMARY_ACCOUNT_ID, legacyPhone, legacySession]);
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
    ALTER TABLE mek_whatsapp_label_links ALTER COLUMN label_id DROP NOT NULL,
      ADD COLUMN IF NOT EXISTS provider_name text,
      ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true,
      ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
    CREATE INDEX IF NOT EXISTS mek_whatsapp_label_catalog
      ON mek_whatsapp_label_links(account_id,label_id,session_id) WHERE active;
    ALTER TABLE mek_customer_labels ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now(),
      ADD COLUMN IF NOT EXISTS sync_status text NOT NULL DEFAULT 'LOCAL';
    CREATE TABLE IF NOT EXISTS mek_whatsapp_label_assignments (
      account_id text NOT NULL REFERENCES mek_accounts(id), session_id text NOT NULL,
      provider_id text NOT NULL, remote_jid text NOT NULL,
      customer_id bigint, label_id uuid, active boolean NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (account_id,session_id,provider_id,remote_jid),
      FOREIGN KEY (account_id,customer_id) REFERENCES mek_customers(account_id,id),
      FOREIGN KEY (account_id,label_id) REFERENCES mek_labels(account_id,id)
    );
    CREATE INDEX IF NOT EXISTS mek_whatsapp_label_assignment_active
      ON mek_whatsapp_label_assignments(account_id,label_id,customer_id) WHERE active;
    CREATE TABLE IF NOT EXISTS mek_customer_label_sync (
      account_id text NOT NULL, customer_id bigint NOT NULL, label_id uuid NOT NULL,
      active boolean NOT NULL, local_active boolean NOT NULL DEFAULT false,
      sync_status text NOT NULL DEFAULT 'LOCAL', session_id text, attempt_id uuid,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (account_id,customer_id,label_id),
      FOREIGN KEY (account_id,customer_id) REFERENCES mek_customers(account_id,id),
      FOREIGN KEY (account_id,label_id) REFERENCES mek_labels(account_id,id)
    );
  `);
  await seedLabels(pool, PRIMARY_ACCOUNT_ID);
}

function providerLabelId(value) {
  return typeof value === "string" && value.length <= 128 && value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
}

function providerLabelColor(value) {
  return Number.isInteger(value) && value >= 0 && value <= 19 ? value : null;
}

function providerLabelName(value) {
  return typeof value === "string" && value.length <= 256 && value.trim() ? value.replace(/\u0000/g, "").toWellFormed() : "";
}

function observedTime(event) {
  return event?.observedAt instanceof Date && Number.isFinite(event.observedAt.getTime()) ? event.observedAt : new Date();
}

async function labelCustomer(client, identity, remoteJid, create) {
  const address = parseIdentity(remoteJid);
  if (!["PN", "LID"].includes(address?.kind)) return null;
  if (create) return (await identity.resolve({ remoteJid, createChat: false }, client)).customerId;
  const { rows: [customer] } = await client.query(`
    SELECT COALESCE(c.merged_into,c.id) AS id FROM mek_customer_identities i
    JOIN mek_customers c ON (c.account_id,c.id)=(i.account_id,i.customer_id)
    WHERE i.account_id=$1 AND i.kind=$2 AND i.value=$3`, [identity.accountId, address.kind, address.value]);
  return customer?.id ?? null;
}

async function writeMirroredAssignment(client, { accountId, sessionId, providerId, remoteJid, customerId, labelId, active, at }) {
  const { rowCount } = await client.query(`
    INSERT INTO mek_whatsapp_label_assignments AS saved
      (account_id,session_id,provider_id,remote_jid,customer_id,label_id,active,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT (account_id,session_id,provider_id,remote_jid) DO UPDATE
      SET customer_id=COALESCE(EXCLUDED.customer_id,saved.customer_id),label_id=COALESCE(EXCLUDED.label_id,saved.label_id),
          active=EXCLUDED.active,updated_at=EXCLUDED.updated_at
    WHERE saved.updated_at<=EXCLUDED.updated_at`,
  [accountId, sessionId, providerId, remoteJid, customerId, labelId, active, at]);
  if (!rowCount || active || !customerId) return rowCount !== 0;
  // A contact resolved from both a PN and a LID can have two historical provider addresses.
  await client.query(`
    UPDATE mek_whatsapp_label_assignments a SET active=false,updated_at=$5
    FROM mek_customers c
    WHERE a.account_id=$1 AND a.session_id=$2 AND a.provider_id=$3 AND a.active AND a.updated_at<=$5
      AND (c.account_id,c.id)=(a.account_id,a.customer_id) AND COALESCE(c.merged_into,c.id)=$4`,
  [accountId, sessionId, providerId, customerId, at]);
  return true;
}

async function reconcileMirroredLabel(client, { accountId, sessionId, customerId, labelId, at }) {
  const ids = [accountId, customerId, labelId];
  const { rows: [saved] } = await client.query(`
    SELECT active,local_active,sync_status,session_id,attempt_id,updated_at FROM mek_customer_label_sync
    WHERE account_id=$1 AND customer_id=$2 AND label_id=$3 FOR UPDATE`, ids);
  if (saved?.updated_at > at || ["PENDING", "OFFLINE"].includes(saved?.sync_status)) return;
  const { rows: [evidence] } = await client.query(`
    SELECT EXISTS(SELECT 1 FROM mek_customer_labels
      WHERE account_id=$1 AND customer_id=$2 AND label_id=$3) AS projected,
      EXISTS(SELECT 1 FROM mek_whatsapp_label_assignments a JOIN mek_whatsapp_label_links l
        USING(account_id,session_id,provider_id)
        JOIN mek_customers c ON (c.account_id,c.id)=(a.account_id,a.customer_id)
        WHERE a.account_id=$1 AND COALESCE(c.merged_into,c.id)=$2 AND l.label_id=$3 AND a.active AND l.active
          AND a.session_id=$4) AS current,
      EXISTS(SELECT 1 FROM mek_whatsapp_label_assignments a JOIN mek_whatsapp_label_links l
        USING(account_id,session_id,provider_id)
        JOIN mek_customers c ON (c.account_id,c.id)=(a.account_id,a.customer_id)
        WHERE a.account_id=$1 AND COALESCE(c.merged_into,c.id)=$2 AND l.label_id=$3 AND a.active AND l.active
          AND a.session_id<>$4) AS historical`, [...ids, sessionId]);
  if (saved?.attempt_id && ["APPLIED", "FAILED", "UNSUPPORTED"].includes(saved.sync_status) &&
      saved.active === evidence.current) return;
  let local = saved?.local_active ?? evidence.projected;
  if (["SYNCED","APPLIED"].includes(saved?.sync_status) && saved.session_id === sessionId && !evidence.current && !evidence.historical) local = false;
  const active = Boolean(local || evidence.current || evidence.historical);
  const status = evidence.current ? "SYNCED" : "LOCAL";
  await client.query(`
    INSERT INTO mek_customer_label_sync
      (account_id,customer_id,label_id,active,local_active,sync_status,session_id,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT (account_id,customer_id,label_id) DO UPDATE
      SET active=EXCLUDED.active,local_active=EXCLUDED.local_active,sync_status=EXCLUDED.sync_status,
          session_id=EXCLUDED.session_id,attempt_id=NULL,updated_at=EXCLUDED.updated_at`,
  [...ids, active, local, status, sessionId, at]);
  if (active) await client.query(`
    INSERT INTO mek_customer_labels (account_id,customer_id,label_id,sync_status,updated_at)
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT (account_id,customer_id,label_id)
    DO UPDATE SET sync_status=EXCLUDED.sync_status,updated_at=EXCLUDED.updated_at`, [...ids, status, at]);
  else await client.query("DELETE FROM mek_customer_labels WHERE account_id=$1 AND customer_id=$2 AND label_id=$3", ids);
}

function conflict(error) {
  if (error.code === "23505" && ["mek_accounts_active_phone", "mek_accounts_active_pending_phone"].includes(error.constraint)) return numberInUse();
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
  const {rowCount} = await client.query(`SELECT 1 FROM mek_accounts
    WHERE retired_at IS NULL AND id<>$2 AND (phone=$1 OR pending_phone=$1)`, [phone, id]);
  if (rowCount) throw numberInUse();
}

async function lockAccount(client, id, { includeRetired = false } = {}) {
  const {rows: [account]} = await client.query(`SELECT ${accountFields} FROM mek_accounts
    WHERE id=$1 AND ($2 OR retired_at IS NULL) FOR UPDATE`, [id, includeRetired]);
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

  async list({ includeRetired = false } = {}) {
    const {rows} = await this.pool.query(`SELECT ${accountFields} FROM mek_accounts
      WHERE $2 OR retired_at IS NULL ORDER BY (id=$1) DESC,created_at,id`, [PRIMARY_ACCOUNT_ID, includeRetired]);
    return rows;
  }

  async get(id, { includeRetired = false } = {}) {
    const {rows: [account]} = await this.pool.query(`SELECT ${accountFields} FROM mek_accounts
      WHERE id=$1 AND ($2 OR retired_at IS NULL)`, [id, includeRetired]);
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

  async archiveConversations(id, archive) {
    return this.transact(async client => {
      await lockAccount(client, id);
      return archive(client, id);
    });
  }

  async retire(id, archive) {
    return this.transact(async client => {
      const current = await lockAccount(client, id, { includeRetired: true });
      if (current.retiredAt) return { account: current, archivedCount: 0 };
      const {rows: [account]} = await client.query(`UPDATE mek_accounts SET retired_at=now(),updated_at=now()
        WHERE id=$1 RETURNING ${accountFields}`, [id]);
      const archived = archive ? await archive(client, id) : null;
      return { account, archivedCount: archived?.count ?? 0 };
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
    const {rows} = await this.pool.query(`
      SELECT l.id,COALESCE(link.provider_name,l.name) AS name,l.color,link.provider_id AS "providerId"
      FROM mek_labels l JOIN mek_accounts a ON a.id=l.account_id
      LEFT JOIN LATERAL (
        SELECT provider_name,provider_id FROM mek_whatsapp_label_links x
        WHERE (x.account_id,x.label_id)=(l.account_id,l.id) AND active
        ORDER BY (x.session_id=a.session_id) DESC,updated_at DESC,provider_id LIMIT 1
      ) link ON true WHERE l.account_id=$1 AND l.active ORDER BY lower(COALESCE(link.provider_name,l.name)),l.id`, [id]);
    return rows;
  }

  async createLabel(id, name) {
    const {rows: [label]} = await this.pool.query(`
      INSERT INTO mek_labels(account_id,id,name) VALUES ($1,$2,$3)
      ON CONFLICT (account_id,(lower(name))) WHERE NOT remote_only
      DO UPDATE SET name=mek_labels.name RETURNING id,name`,
    [id, randomUUID(), name]);
    return label;
  }

  async withLabelMirroring(context, work) {
    const { id, sessionId } = context;
    if (!id || !sessionId || context.retiring) return;
    return this.transact(async client => {
      const identity = new IdentityResolver(this.pool, id);
      await identity.lock(client);
      const current = await client.query(`
        SELECT 1 FROM mek_accounts a LEFT JOIN mek_account_settings s ON s.account_id=a.id
        WHERE a.id=$1 AND a.session_id=$2 AND a.pending_session_id IS NULL AND a.provider='BAILEYS'
          AND s.data->'mirrorWhatsAppLabels' IS DISTINCT FROM 'false'::jsonb FOR NO KEY UPDATE OF a`, [id, sessionId]);
      if (!current.rowCount || context.retiring) return;
      return work(client, identity);
    });
  }

  async mirrorLabel(context, event) {
    const { id: accountId, sessionId } = context;
    const providerId = event.label?.id;
    const name = providerLabelName(event.label?.name);
    const color = providerLabelColor(event.label?.color);
    const deleted = event.label?.deleted === true;
    const at = observedTime(event);
    if (!providerLabelId(providerId) || (!deleted && !name && color === null)) return;
    return this.withLabelMirroring(context, async (client, identity) => {
      const source = [accountId, sessionId, providerId];
      const { rows: [current] } = await client.query(`
        SELECT label_id,updated_at FROM mek_whatsapp_label_links WHERE account_id=$1 AND session_id=$2 AND provider_id=$3`, source);
      if (current?.updated_at > at) return;
      let labelId = current?.label_id ?? null;
      if (!deleted && !labelId) {
        if (!name) return;
        const { rows: [local] } = await client.query(`
          SELECT id FROM mek_labels l WHERE account_id=$1 AND active AND NOT remote_only AND lower(name)=lower($2)
            AND NOT EXISTS (SELECT 1 FROM mek_whatsapp_label_links x
              WHERE (x.account_id,x.label_id)=(l.account_id,l.id) AND x.session_id=$3)`, [accountId, name, sessionId]);
        labelId = local?.id ?? randomUUID();
        if (!local) await client.query(`
          INSERT INTO mek_labels(account_id,id,name,color,remote_only)
          VALUES ($1,$2,$3,$4,true)`, [accountId, labelId, name, color]);
      }
      await client.query(`
        INSERT INTO mek_whatsapp_label_links AS link
          (account_id,session_id,provider_id,label_id,provider_name,active,updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (account_id,session_id,provider_id) DO UPDATE
        SET label_id=COALESCE(EXCLUDED.label_id,link.label_id),provider_name=COALESCE(EXCLUDED.provider_name,link.provider_name),
            active=EXCLUDED.active,updated_at=EXCLUDED.updated_at`,
      [...source, labelId, name || null, !deleted, at]);
      if (!labelId) {
        await client.query(`
          UPDATE mek_whatsapp_label_assignments SET active=false,updated_at=$4
          WHERE account_id=$1 AND session_id=$2 AND provider_id=$3 AND active AND updated_at<=$4`, [...source, at]);
        return;
      }
      if (deleted) {
        const { rows: customers } = await client.query(`
          WITH removed AS (
            UPDATE mek_whatsapp_label_assignments SET active=false,updated_at=$4
            WHERE account_id=$1 AND session_id=$2 AND provider_id=$3 AND active AND updated_at<=$4 RETURNING customer_id
          )
          SELECT DISTINCT COALESCE(c.merged_into,c.id) AS customer_id FROM removed JOIN mek_customers c
            ON c.account_id=$1 AND c.id=removed.customer_id`, [...source, at]);
        for (const { customer_id: customerId } of customers) {
          await reconcileMirroredLabel(client, { accountId, sessionId, customerId, labelId, at });
        }
        await client.query(`
          UPDATE mek_labels l SET active=false,updated_at=$3 WHERE account_id=$1 AND id=$2 AND remote_only
            AND NOT EXISTS (SELECT 1 FROM mek_whatsapp_label_links x
              WHERE (x.account_id,x.label_id)=(l.account_id,l.id) AND x.active)`, [accountId, labelId, at]);
        return;
      }
      await client.query(`
        UPDATE mek_labels SET color=COALESCE($3,color),name=CASE WHEN remote_only THEN COALESCE($4,name) ELSE name END,
          active=true,updated_at=$5 WHERE account_id=$1 AND id=$2`, [accountId, labelId, color, name || null, at]);
      const { rows: pending } = await client.query(`
        SELECT remote_jid,active,updated_at FROM mek_whatsapp_label_assignments
        WHERE account_id=$1 AND session_id=$2 AND provider_id=$3 AND label_id IS NULL ORDER BY updated_at,remote_jid`, source);
      const affected = new Set();
      for (const row of pending) {
        const customerId = await labelCustomer(client, identity, row.remote_jid, row.active);
        const saved = await writeMirroredAssignment(client, { accountId, sessionId, providerId, remoteJid: row.remote_jid,
          customerId, labelId, active: row.active, at: row.updated_at });
        if (saved && customerId) affected.add(customerId);
      }
      for (const customerId of affected) await reconcileMirroredLabel(client, { accountId, sessionId, customerId, labelId, at });
    });
  }

  async mirrorLabelAssignment(context, update, type = "add") {
    const { id: accountId, sessionId } = context;
    const association = update?.association ?? update;
    const operation = update?.association ? update.type : type;
    const address = parseIdentity(association?.chatId);
    if (association?.type !== "label_jid" || !providerLabelId(association.labelId) ||
        !["PN", "LID"].includes(address?.kind) || !["add", "remove"].includes(operation)) return;
    const { labelId: providerId } = association;
    const remoteJid = address.kind === "PN" ? `${address.value}@s.whatsapp.net` : `${address.value}@lid`;
    const active = operation === "add";
    const at = observedTime(update);
    return this.withLabelMirroring(context, async (client, identity) => {
      const { rows: [link] } = await client.query(`
        SELECT label_id,active,updated_at FROM mek_whatsapp_label_links WHERE account_id=$1 AND session_id=$2 AND provider_id=$3`,
      [accountId, sessionId, providerId]);
      if (link && !link.active && link.updated_at > at) return;
      const labelId = link?.active ? link.label_id : null;
      const customerId = await labelCustomer(client, identity, remoteJid, active && Boolean(labelId));
      const saved = await writeMirroredAssignment(client, { accountId, sessionId, providerId, remoteJid, customerId, labelId, active, at });
      if (saved && labelId && customerId) await reconcileMirroredLabel(client, { accountId, sessionId, customerId, labelId, at });
    });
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
