import { randomUUID } from "node:crypto";
import { matchesKeyword, planEvent } from "./automation-model.js";
import { IdentityResolver, parseIdentity } from "./identity-resolver.js";

const rulesTable = "mek_automation_rules";
const eventsTable = "mek_automation_events";
const jobsTable = "mek_automation_jobs";
const keywordRunsTable = "mek_automation_keyword_runs";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const nativeId = /^[1-9]\d{0,18}$/;
const ruleFields = 'id, account_id AS "accountId", config, enabled, created_at AS "createdAt", updated_at AS "updatedAt"';
const jobFields = `q.id, q.account_id AS "accountId", q.rule_id AS "ruleId", q.event_id AS "eventId",
  q.payload #>> '{event,customerId}' AS "customerId",
  q.payload #>> '{event,metadata,conversationId}' AS "conversationId",
  q.payload #>> '{action,provider}' AS provider,
  q.action_index AS "actionIndex", q.dedupe_key AS "dedupeKey", q.payload, q.status,
  q.due_at AS "dueAt", q.available_at AS "availableAt", q.expires_at AS "expiresAt",
  q.attempts, q.claim_id AS "claimId", q.claimed_at AS "claimedAt", q.result, q.error,
  q.executed_at AS "executedAt", q.created_at AS "createdAt"`;

function rule(row) {
  if (!row) return null;
  const { config, ...identity } = row;
  return { ...config, ...identity };
}

function lockKeywordCustomer(client, accountId, ruleId, crmId) {
  return client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [`mek.keyword:${accountId}:${ruleId}:${crmId}`]);
}

// An earlier account-scoped LID follows the saved source message after verified PN refinement.
const currentKeywordRuns = `
  SELECT runs.source_account_id,runs.provider_message_id,runs.created_at,source.received_at
  FROM ${keywordRunsTable} runs
  JOIN mek_whatsapp_messages source ON (source.account_id,source.id)=(runs.source_account_id,runs.source_message_id)
  LEFT JOIN mek_crm_identity_directory canonical ON canonical.identity_key=source.crm_conversation_id
  WHERE runs.account_id=$1 AND runs.rule_id=$2 AND runs.claimed AND runs.reset_at IS NULL
    AND COALESCE(canonical.id,runs.crm_customer_id)=$3`;

async function keywordConsumed(client, rule, message) {
  const { mode, intervalMinutes } = rule.trigger.repetition ?? { mode: rule.singleExecution === false ? "ALWAYS" : "ONCE" };
  if (mode === "ALWAYS") return false;
  const customer = [rule.accountId, rule.id, message.crm_id];
  if (mode === "ONCE") return (await client.query(`${currentKeywordRuns} LIMIT 1`, customer)).rowCount > 0;
  if (mode === "COOLDOWN") {
    const { rowCount } = await client.query(`${currentKeywordRuns}
      AND runs.created_at > statement_timestamp()-make_interval(mins => $4) LIMIT 1`, [...customer, intervalMinutes]);
    return rowCount > 0;
  }

  // Any quiet gap since the last run rearms the rule, even if the next message was not a match.
  const { rows: [state] } = await client.query(`
    WITH previous AS (
      SELECT max(received_at) AS last_at FROM (${currentKeywordRuns}) runs
    ), activity AS (
      SELECT COALESCE(m.received_at,m.sent_at) AS occurred_at
      FROM mek_whatsapp_messages m CROSS JOIN previous
      WHERE m.crm_conversation_id=$4 AND COALESCE(m.received_at,m.sent_at)>previous.last_at
        AND COALESCE(m.received_at,m.sent_at)<$5 AND ($6 OR m.direction='INBOUND')
      UNION ALL SELECT $5::timestamptz
    ), gaps AS (
      SELECT occurred_at-lag(occurred_at,1,last_at) OVER (ORDER BY occurred_at) AS quiet
      FROM activity CROSS JOIN previous
    )
    SELECT last_at IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM gaps WHERE quiet>=make_interval(mins => $7)
    ) AS consumed FROM previous`,
  [...customer, message.crm_conversation_id, message.received_at.toISOString(), mode === "INACTIVITY",
    mode === "CONVERSATION" ? 1440 : intervalMinutes]);
  return state.consumed;
}

export async function ensureAutomationSchema(pool) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':mek-automations', 0))");
    await client.query(`
      CREATE TABLE IF NOT EXISTS mek_automation_rules (
        account_id text NOT NULL REFERENCES mek_accounts(id),
        id uuid NOT NULL,
        config jsonb NOT NULL,
        enabled boolean NOT NULL,
        priority integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        PRIMARY KEY (account_id,id)
      );
      CREATE TABLE IF NOT EXISTS mek_automation_control (
        account_id text PRIMARY KEY REFERENCES mek_accounts(id),
        paused boolean NOT NULL DEFAULT false
      );
      CREATE TABLE IF NOT EXISTS mek_automation_events (
        account_id text NOT NULL REFERENCES mek_accounts(id),
        id text NOT NULL,
        payload jsonb NOT NULL,
        received_at timestamptz NOT NULL DEFAULT now(),
        available_at timestamptz NOT NULL DEFAULT now(),
        processed_at timestamptz,
        attempts integer NOT NULL DEFAULT 0,
        error text,
        PRIMARY KEY (account_id,id)
      );
      CREATE INDEX IF NOT EXISTS mek_automation_events_pending
        ON mek_automation_events(account_id,available_at,received_at,id) WHERE processed_at IS NULL;
      CREATE TABLE IF NOT EXISTS mek_automation_subjects (
        account_id text NOT NULL REFERENCES mek_accounts(id),
        customer_id text NOT NULL,
        customer jsonb NOT NULL,
        observed_at timestamptz NOT NULL,
        PRIMARY KEY (account_id,customer_id)
      );
      CREATE TABLE IF NOT EXISTS mek_automation_jobs (
        account_id text NOT NULL REFERENCES mek_accounts(id),
        id bigint GENERATED ALWAYS AS IDENTITY,
        rule_id uuid NOT NULL,
        event_id text,
        action_index integer NOT NULL CHECK (action_index >= 0),
        dedupe_key text NOT NULL,
        payload jsonb NOT NULL,
        due_at timestamptz NOT NULL,
        available_at timestamptz NOT NULL,
        expires_at timestamptz,
        status text NOT NULL DEFAULT 'PENDING'
          CHECK (status IN ('PENDING','RUNNING','DONE','FAILED','UNCERTAIN','SKIPPED')),
        attempts integer NOT NULL DEFAULT 0,
        claim_id uuid,
        claimed_at timestamptz,
        result jsonb,
        error text,
        executed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (account_id,id),
        UNIQUE (account_id,rule_id,action_index,dedupe_key),
        FOREIGN KEY (account_id,rule_id) REFERENCES mek_automation_rules(account_id,id),
        FOREIGN KEY (account_id,event_id) REFERENCES mek_automation_events(account_id,id)
      );
      CREATE INDEX IF NOT EXISTS mek_automation_jobs_pending
        ON mek_automation_jobs(account_id,available_at,id) WHERE status='PENDING';
      CREATE INDEX IF NOT EXISTS mek_automation_jobs_running
        ON mek_automation_jobs(account_id,claimed_at) WHERE status='RUNNING';
      CREATE TABLE IF NOT EXISTS ${keywordRunsTable} (
        account_id text NOT NULL,
        rule_id uuid NOT NULL,
        crm_customer_id uuid NOT NULL REFERENCES mek_crm_identity_directory(id),
        source_account_id text NOT NULL,
        source_message_id bigint NOT NULL,
        provider_message_id text NOT NULL,
        claimed boolean NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        reset_at timestamptz,
        PRIMARY KEY (source_account_id,provider_message_id),
        FOREIGN KEY (source_account_id,source_message_id) REFERENCES mek_whatsapp_messages(account_id,id),
        FOREIGN KEY (account_id,rule_id) REFERENCES mek_automation_rules(account_id,id)
      );
      CREATE INDEX IF NOT EXISTS mek_automation_keyword_once
        ON ${keywordRunsTable}(account_id,rule_id,crm_customer_id) WHERE claimed AND reset_at IS NULL;
      CREATE INDEX IF NOT EXISTS mek_automation_keyword_activity
        ON mek_whatsapp_messages(crm_conversation_id,(COALESCE(received_at,sent_at)))
        WHERE crm_conversation_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS mek_automation_promotion_uses (
        account_id text NOT NULL,
        rule_id uuid NOT NULL,
        job_id bigint NOT NULL,
        PRIMARY KEY (account_id,rule_id,job_id),
        FOREIGN KEY (account_id,rule_id) REFERENCES mek_automation_rules(account_id,id),
        FOREIGN KEY (account_id,job_id) REFERENCES mek_automation_jobs(account_id,id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS mek_automation_birthday_send
        ON mek_automation_jobs(account_id,dedupe_key) WHERE dedupe_key LIKE 'birthday:%';
      CREATE TABLE IF NOT EXISTS mek_automation_recipient_limits (
        account_id text NOT NULL REFERENCES mek_accounts(id), recipient text NOT NULL,
        next_at timestamptz NOT NULL, PRIMARY KEY(account_id,recipient)
      );
      ALTER TABLE mek_customers ADD COLUMN IF NOT EXISTS crm_status text,
        ADD COLUMN IF NOT EXISTS event_date timestamptz;
    `);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export class AutomationStore {
  constructor(pool, accountId) {
    if (typeof accountId !== "string" || !accountId.length) throw new TypeError("accountId obrigatório");
    this.pool = pool;
    this.accountId = accountId;
  }

  async transaction(work) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async listRules({ enabledOnly = false } = {}, client = this.pool) {
    const { rows } = await client.query(`
      SELECT ${ruleFields} FROM ${rulesTable}
      WHERE account_id=$1 AND deleted_at IS NULL AND (NOT $2 OR enabled)
      ORDER BY priority DESC,created_at,id`, [this.accountId, enabledOnly]);
    return rows.map(rule);
  }

  async getRule(id) {
    const { rows: [row] } = await this.pool.query(`
      SELECT ${ruleFields} FROM ${rulesTable} WHERE account_id=$1 AND id=$2 AND deleted_at IS NULL`, [this.accountId, id]);
    return rule(row);
  }

  async createRule(config) {
    const { rows: [row] } = await this.pool.query(`
      INSERT INTO ${rulesTable}(account_id,id,config,enabled,priority)
      VALUES ($1,$2,$3,$4,$5) RETURNING ${ruleFields}`,
    [this.accountId, randomUUID(), JSON.stringify(config), config.enabled === true, config.priority ?? 0]);
    return rule(row);
  }

  async updateRule(id, config) {
    const { rows: [row] } = await this.pool.query(`
      UPDATE ${rulesTable} SET config=config || $3::jsonb,enabled=COALESCE($4,enabled),
        priority=COALESCE($5,priority),updated_at=now()
      WHERE account_id=$1 AND id=$2 AND deleted_at IS NULL RETURNING ${ruleFields}`,
    [this.accountId, id, JSON.stringify(config), config.enabled ?? null, config.priority ?? null]);
    return rule(row);
  }

  async duplicateRule(id) {
    const original = await this.getRule(id);
    if (!original) return null;
    const { id: _id, accountId: _accountId, createdAt: _createdAt, updatedAt: _updatedAt, ...config } = original;
    return this.createRule({ ...config, name: `Cópia de ${config.name}`.slice(0, 120), enabled: false });
  }

  async deleteRule(id) {
    return this.transaction(async client => {
      const { rowCount } = await client.query(`
        UPDATE ${rulesTable} SET deleted_at=now(),updated_at=now(),enabled=false
        WHERE account_id=$1 AND id=$2 AND deleted_at IS NULL`, [this.accountId, id]);
      if (!rowCount) return false;
      await client.query(`
        UPDATE ${jobsTable} SET status='SKIPPED',executed_at=now(),error='RULE_DELETED'
        WHERE account_id=$1 AND rule_id=$2 AND status='PENDING'`, [this.accountId, id]);
      return true;
    });
  }

  async getStatus() {
    const { rows: [row] } = await this.pool.query(`
      SELECT COALESCE((SELECT paused FROM mek_automation_control WHERE account_id=$1),false) paused,
             (SELECT count(*)::integer FROM ${jobsTable} WHERE account_id=$1 AND status='PENDING') pending`, [this.accountId]);
    return row;
  }

  async setPaused(paused) {
    await this.pool.query(`
      INSERT INTO mek_automation_control(account_id,paused) VALUES ($1,$2)
      ON CONFLICT (account_id) DO UPDATE SET paused=EXCLUDED.paused`, [this.accountId, paused]);
    return this.getStatus();
  }

  async ingestEvent(event, client) {
    if (!client) return this.transaction(session => this.ingestEvent(event, session));
    const scoped = { ...event, accountId: this.accountId };
    const encoded = JSON.stringify(scoped);
    const { rows: [inserted] } = await client.query(`
      INSERT INTO ${eventsTable}(account_id,id,payload) VALUES ($1,$2,$3)
      ON CONFLICT (account_id,id) DO NOTHING RETURNING payload`, [this.accountId, event.id, encoded]);
    if (!inserted) {
      const { rows: [saved] } = await client.query(`
        SELECT payload,payload=$3::jsonb AS identical FROM ${eventsTable}
        WHERE account_id=$1 AND id=$2`, [this.accountId, event.id, encoded]);
      return { event: saved.payload, duplicate: true, conflict: !saved.identical };
    }

    const customer = event.metadata?.customer;
    if (event.customerId && customer && typeof customer === "object" && !Array.isArray(customer)) {
      await client.query(`
        INSERT INTO mek_automation_subjects AS existing(account_id,customer_id,customer,observed_at)
        VALUES ($1,$2,$3,$4)
        ON CONFLICT (account_id,customer_id) DO UPDATE SET
          customer=CASE WHEN EXCLUDED.observed_at>=existing.observed_at
            THEN existing.customer || EXCLUDED.customer ELSE EXCLUDED.customer || existing.customer END,
          observed_at=GREATEST(existing.observed_at,EXCLUDED.observed_at)`,
      [this.accountId, event.customerId, JSON.stringify(customer), event.timestamp]);
    }
    return { event: inserted.payload, duplicate: false, conflict: false };
  }

  async getEvent(id) {
    const { rows: [row] } = await this.pool.query(`
      SELECT payload FROM ${eventsTable} WHERE account_id=$1 AND id=$2`, [this.accountId, id]);
    return row?.payload ?? null;
  }

  async listSubjects({ limit = 100, after = null } = {}) {
    const { rows } = await this.pool.query(`
      SELECT customer_id AS "customerId",customer,observed_at AS "observedAt"
      FROM mek_automation_subjects WHERE account_id=$1 AND ($2::text IS NULL OR customer_id>$2)
      ORDER BY customer_id LIMIT $3`, [this.accountId, after, limit + 1]);
    const subjects = rows.slice(0, limit);
    return { subjects, next: rows.length > limit ? subjects.at(-1).customerId : null };
  }

  async getSubject(id) {
    if (!id) return null;
    const { rows: [row] } = await this.pool.query(
      "SELECT customer FROM mek_automation_subjects WHERE account_id=$1 AND customer_id=$2", [this.accountId, id]);
    return row?.customer ?? null;
  }

  async takeRecipientSlot(recipient) {
    const { rowCount } = await this.pool.query(`INSERT INTO mek_automation_recipient_limits AS current
      VALUES ($1,$2,now()+interval '30 seconds')
      ON CONFLICT (account_id,recipient) DO UPDATE SET next_at=EXCLUDED.next_at WHERE current.next_at<=now()`,
    [this.accountId, recipient]);
    return rowCount === 1;
  }

  async enqueueJobs(tasks, client) {
    if (!tasks.length) return [];
    if (!client) return this.transaction(session => this.enqueueJobs(tasks, session));
    const input = tasks.map(task => ({
      rule_id: task.ruleId,
      event_id: task.eventId ?? null,
      action_index: task.actionIndex,
      dedupe_key: task.dedupeKey,
      due_at: task.dueAt,
      expires_at: task.expiresAt ?? null,
      payload: task.payload ?? {},
    }));
    const { rows } = await client.query(`
      INSERT INTO ${jobsTable} AS q(account_id,rule_id,event_id,action_index,dedupe_key,due_at,available_at,expires_at,payload)
      SELECT r.account_id,t.rule_id,t.event_id,t.action_index,t.dedupe_key,t.due_at,t.due_at,t.expires_at,t.payload
      FROM jsonb_to_recordset($2::jsonb) AS t(rule_id uuid,event_id text,action_index integer,dedupe_key text,
        due_at timestamptz,expires_at timestamptz,payload jsonb)
      JOIN ${rulesTable} r ON r.account_id=$1 AND r.id=t.rule_id AND r.deleted_at IS NULL
      ON CONFLICT DO NOTHING RETURNING ${jobFields}`,
    [this.accountId, JSON.stringify(input)]);
    return rows;
  }

  async planKeywordEvent(event, client) {
    if (event.type !== "WHATSAPP_MESSAGE_RECEIVED") return 0;
    const rowId = event.metadata?.whatsappMessageRowId;
    if (typeof rowId !== "string" || !nativeId.test(rowId) || BigInt(rowId) > 9223372036854775807n) return 0;
    // Keep the canonical identity stable while processing this account's observed message.
    await new IdentityResolver(this.pool, this.accountId).lock(client);
    const { rows: [message] } = await client.query(`
      SELECT m.remote_jid,m.session_id,m.whatsapp_message_id,m.customer_id,m.chat_id,m.received_at,m.crm_conversation_id,
        CASE WHEN m.message_type='TEXT' THEN m.content
             WHEN m.message_type IN ('IMAGE','VIDEO','DOCUMENT') THEN m.message_details->>'caption' END AS content,
        directory.id AS crm_id,substring(directory.identity_key FROM '^phone:([1-9][0-9]{9,14})$') AS verified_phone,
        customer.name,customer.crm_status
      FROM mek_whatsapp_messages m
      JOIN mek_customers customer ON (customer.account_id,customer.id)=(m.account_id,m.customer_id)
      JOIN mek_crm_identity_directory directory ON directory.identity_key=m.crm_conversation_id
      WHERE m.account_id=$1 AND m.id=$2 AND m.direction='INBOUND' AND m.session_id IS NOT NULL
        AND m.received_at IS NOT NULL AND m.whatsapp_message_id IS NOT NULL AND m.raw_payload->>'channel' IS NULL
        AND NOT EXISTS (SELECT 1 FROM ${keywordRunsTable} logged
          WHERE logged.source_account_id=m.account_id AND logged.provider_message_id=m.whatsapp_message_id)`,
    [this.accountId, rowId]);
    if (!message?.content || !["PN", "LID"].includes(parseIdentity(message.remote_jid)?.kind) ||
        /^(?:sair|stop|parar|cancelar)[.!]?$/i.test(message.content.trim())) return 0;

    const { rows: candidates } = await client.query(`
      SELECT ${ruleFields} FROM ${rulesTable} r
      WHERE enabled AND deleted_at IS NULL AND config #>> '{trigger,type}'='KEYWORD'
        AND (account_id=$1 OR config #>> '{trigger,accountScope}'='ALL')
        AND NOT EXISTS (SELECT 1 FROM mek_automation_control c WHERE c.account_id=r.account_id AND c.paused)
      ORDER BY priority DESC,created_at,account_id,id FOR SHARE OF r`, [this.accountId]);
    for (const candidate of candidates.map(rule)) {
      if (!matchesKeyword(candidate.trigger, message.content)) continue;
      const keywordRun = { ruleId: candidate.id, sourceAccountId: this.accountId,
        sourceCustomerId: `mek:${message.customer_id}`, sourceSessionId: message.session_id };
      const customer = { ...event.metadata?.customer };
      delete customer.phone;
      if (message.verified_phone) customer.phone = message.verified_phone;
      if (message.name) customer.name = message.name;
      if (message.crm_status) customer.status = message.crm_status;
      const planned = { id: `keyword:${this.accountId}:${rowId}`, type: "WHATSAPP_KEYWORD",
        accountId: candidate.accountId, customerId: `crm:${message.crm_id}`, timestamp: message.received_at.toISOString(),
        metadata: { ...event.metadata, customer, keywordRun, conversationId: message.chat_id,
          message: { text: message.content.slice(0, 1500) } } };
      const tasks = planEvent(planned, [candidate]);
      if (!tasks.length) continue;

      await lockKeywordCustomer(client, candidate.accountId, candidate.id, message.crm_id);
      const consumed = await keywordConsumed(client, candidate, message);
      // Retain suppressed matches so a reset only applies to genuinely new inbound messages.
      const { rowCount } = await client.query(`
        INSERT INTO ${keywordRunsTable}
          (account_id,rule_id,crm_customer_id,source_account_id,source_message_id,provider_message_id,claimed,created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,statement_timestamp()) ON CONFLICT DO NOTHING`,
      [candidate.accountId, candidate.id, message.crm_id, this.accountId, rowId, message.whatsapp_message_id, !consumed]);
      if (!rowCount || consumed) return 0;
      await client.query(`
        INSERT INTO ${eventsTable}(account_id,id,payload,processed_at) VALUES ($1,$2,$3,now())`,
      [candidate.accountId, planned.id, JSON.stringify(planned)]);
      const destination = candidate.accountId === this.accountId ? this : new AutomationStore(this.pool, candidate.accountId);
      return (await destination.enqueueJobs(tasks, client)).length;
    }
    return 0;
  }

  async resetKeyword(ruleId, crmId) {
    if (typeof ruleId !== "string" || typeof crmId !== "string" || !uuid.test(ruleId) || !uuid.test(crmId)) return 0;
    return this.transaction(async client => {
      await lockKeywordCustomer(client, this.accountId, ruleId.toLowerCase(), crmId.toLowerCase());
      const { rowCount } = await client.query(`
        WITH previous AS (${currentKeywordRuns})
        UPDATE ${keywordRunsTable} run SET reset_at=now() FROM previous
        WHERE (run.source_account_id,run.provider_message_id)=(previous.source_account_id,previous.provider_message_id)
          AND run.reset_at IS NULL`,
      [this.accountId, ruleId, crmId]);
      return rowCount;
    });
  }

  async processEvents(evaluate, { limit = 25 } = {}) {
    const counts = { processed: 0, queued: 0 };
    const rules = await this.listRules({ enabledOnly: true });
    for (let index = 0; index < limit; index += 1) {
      const outcome = await this.transaction(async client => {
        const { rows: [eventRow] } = await client.query(`
          SELECT e.id,e.payload,e.attempts FROM ${eventsTable} e
          WHERE e.account_id=$1 AND e.processed_at IS NULL AND e.available_at<=now()
            AND NOT EXISTS (SELECT 1 FROM mek_automation_control WHERE account_id=$1 AND paused)
          ORDER BY e.available_at,e.received_at,e.id FOR UPDATE SKIP LOCKED LIMIT 1`, [this.accountId]);
        if (!eventRow) return null;
        let tasks;
        try {
          tasks = await evaluate(eventRow.payload, rules, client);
        } catch (error) {
          const terminal = eventRow.attempts >= 3;
          await client.query(`
            UPDATE ${eventsTable} SET attempts=attempts+1,error=$3,available_at=now()+interval '1 minute',
              processed_at=CASE WHEN $4 THEN now() END WHERE account_id=$1 AND id=$2`,
          [this.accountId, eventRow.id, String(error?.code || error?.name || "EVENT_EVALUATION_FAILED").slice(0, 120), terminal]);
          return { processed: 0, queued: 0 };
        }
        const jobs = await this.enqueueJobs(tasks.map(task => ({
          ...task, eventId: eventRow.id, dedupeKey: task.dedupeKey ?? eventRow.id,
        })), client);
        const keywordJobs = await this.planKeywordEvent(eventRow.payload, client);
        await client.query(`
          UPDATE ${eventsTable} SET processed_at=now(),error=NULL WHERE account_id=$1 AND id=$2`,
        [this.accountId, eventRow.id]);
        return { processed: 1, queued: jobs.length + keywordJobs };
      });
      if (!outcome) break;
      counts.processed += outcome.processed;
      counts.queued += outcome.queued;
    }
    return counts;
  }

  async claimJob() {
    return this.transaction(async client => {
      await client.query(`
        UPDATE ${jobsTable} SET status='UNCERTAIN',executed_at=now(),error='LEASE_EXPIRED'
        WHERE account_id=$1 AND status='RUNNING' AND claimed_at < now() - interval '10 minutes'`, [this.accountId]);
      await client.query(`
        UPDATE ${jobsTable} SET status='SKIPPED',executed_at=now(),error='JOB_EXPIRED'
        WHERE account_id=$1 AND status='PENDING' AND expires_at<=now()`, [this.accountId]);
      const { rows: [row] } = await client.query(`
        WITH next AS (
          SELECT q.id FROM ${jobsTable} q
          JOIN ${rulesTable} r ON r.account_id=q.account_id AND r.id=q.rule_id
          WHERE q.account_id=$1 AND q.status='PENDING' AND q.available_at<=now()
            AND (q.expires_at IS NULL OR q.expires_at>now()) AND r.enabled AND r.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM mek_automation_control WHERE account_id=$1 AND paused)
          ORDER BY r.priority DESC,q.available_at,q.id FOR UPDATE OF q SKIP LOCKED LIMIT 1
        )
        UPDATE ${jobsTable} q SET status='RUNNING',attempts=q.attempts+1,claim_id=$2,claimed_at=now()
        FROM next WHERE q.account_id=$1 AND q.id=next.id RETURNING ${jobFields}`,
      [this.accountId, randomUUID()]);
      return row || null;
    });
  }

  async canExecute({ id, claimId }) {
    const { rowCount } = await this.pool.query(`
      SELECT 1 FROM ${jobsTable} q JOIN ${rulesTable} r ON r.account_id=q.account_id AND r.id=q.rule_id
      WHERE q.account_id=$1 AND q.id=$2 AND q.claim_id=$3 AND q.status='RUNNING'
        AND (q.expires_at IS NULL OR q.expires_at>now()) AND r.enabled AND r.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM mek_automation_control WHERE account_id=$1 AND paused)`, [this.accountId, id, claimId]);
    return rowCount === 1;
  }

  async settleJob(id, { status, claimId = null, result = null, error = null, retryAt = null, deferred = false }) {
    const { rows: [row] } = await this.pool.query(`
      UPDATE ${jobsTable} q SET status=$3,result=$4,error=$5,
        available_at=COALESCE($6,available_at),
        executed_at=CASE WHEN $3='PENDING' THEN NULL ELSE now() END,
        attempts=attempts-($8::boolean)::integer,
        claim_id=NULL,claimed_at=NULL
      WHERE q.account_id=$1 AND q.id=$2 AND q.status='RUNNING' AND ($7::uuid IS NULL OR q.claim_id=$7)
      RETURNING ${jobFields}`,
    [this.accountId, id, status, result === null ? null : JSON.stringify(result), error, retryAt, claimId, deferred]);
    return row || null;
  }

  async getJob(id) {
    const { rows: [row] } = await this.pool.query(`
      SELECT ${jobFields} FROM ${jobsTable} q WHERE q.account_id=$1 AND q.id=$2`, [this.accountId, id]);
    return row || null;
  }

  async recordReceipt({ messageId, status, reference }) {
    const id = /^mek-auto-([1-9]\d{0,17})$/.exec(reference || "")?.[1] ?? null;
    if (!["SENT", "DELIVERED", "READ", "FAILED"].includes(status)) return;
    await this.pool.query(`UPDATE mek_automation_jobs q SET
      result=COALESCE(result,'{}'::jsonb) || jsonb_build_object('provider','META','messageId',$2::text,'deliveryStatus',$3::text),
      status=CASE WHEN $3='FAILED' THEN 'FAILED' ELSE 'DONE' END,
      error=CASE WHEN $3='FAILED' THEN 'META_DELIVERY_FAILED' ELSE NULL END,
      executed_at=COALESCE(executed_at,now()),claim_id=NULL,claimed_at=NULL
      WHERE account_id=$1 AND payload #>> '{action,provider}'='META' AND status IN ('RUNNING','DONE','FAILED','UNCERTAIN')
      AND (result->>'messageId'=$2 OR (id=$4::bigint AND result->>'messageId' IS NULL))
      AND (CASE WHEN $3='FAILED' THEN COALESCE(result->>'deliveryStatus','') NOT IN ('DELIVERED','READ')
        ELSE COALESCE(array_position(ARRAY['SENT','DELIVERED','READ'],result->>'deliveryStatus'),0) <
          array_position(ARRAY['SENT','DELIVERED','READ'],$3) END)`,
    [this.accountId, messageId, status, id]);
  }

  async listHistory({ limit = 50, before = null, ruleId = null } = {}) {
    const { rows } = await this.pool.query(`
      SELECT ${jobFields} FROM ${jobsTable} q
      WHERE q.account_id=$1 AND ($2::bigint IS NULL OR q.id<$2) AND ($3::uuid IS NULL OR q.rule_id=$3)
      ORDER BY q.id DESC LIMIT $4`, [this.accountId, before, ruleId, limit + 1]);
    const jobs = rows.slice(0, limit);
    return { jobs, next: rows.length > limit ? jobs.at(-1).id : null };
  }

  async reserveSendSlot(seconds = 3) {
    const { rowCount } = await this.pool.query(`
      UPDATE mek_ops_worker SET next_send_at=now() + make_interval(secs=>$2)
      WHERE account_id=$1 AND id=1 AND next_send_at<=now()`, [this.accountId, seconds]);
    return rowCount === 1;
  }

  async reservePromotion({ id, ruleId, claimId }, limit) {
    return this.transaction(async client => {
      const { rowCount } = await client.query(`
        SELECT 1 FROM ${rulesTable} r JOIN ${jobsTable} q ON q.account_id=r.account_id AND q.rule_id=r.id
        WHERE r.account_id=$1 AND r.id=$2 AND q.id=$3 AND q.claim_id=$4 AND q.status='RUNNING'
        FOR UPDATE OF r`, [this.accountId, ruleId, id, claimId]);
      if (!rowCount) return false;
      const { rows: [row] } = await client.query(`
        SELECT count(*)::int AS total, COALESCE(bool_or(job_id=$3),false) AS reserved
        FROM mek_automation_promotion_uses WHERE account_id=$1 AND rule_id=$2`, [this.accountId, ruleId, id]);
      if (row.reserved) return true;
      if (row.total >= limit) return false;
      await client.query(`
        INSERT INTO mek_automation_promotion_uses(account_id,rule_id,job_id) VALUES ($1,$2,$3)`,
      [this.accountId, ruleId, id]);
      return true;
    });
  }
}
