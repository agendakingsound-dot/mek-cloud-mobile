import { randomUUID } from "node:crypto";
import { PRIMARY_ACCOUNT_ID } from "./accounts-store.js";
import { PHONE_PATTERN } from "./identity-resolver.js";
import { conversationRows, ensureCrmIdentityKey } from "./message-store.js";
import { isBulkSuppressed } from "./bulk-campaigns.js";

export const STAGES = ["NEW", "QUOTE", "BOOKED", "COMPLETED", "LOST"];
export const RULES = ["WELCOME", "FOLLOW_UP", "REMARKETING", "AFTER_SALES"];
export const AUDIENCES = ["PAST_CUSTOMERS", "OPTED_IN"];

const leadFields = `
  phone, name, stage, marketing_opt_in AS "marketingOptIn", consent_source AS "consentSource",
  created_at AS "createdAt", last_inbound_at AS "lastInboundAt"`;
const ruleFields = 'kind, enabled, template_name AS "templateName", language, delay_minutes AS "delayMinutes"';
const campaignFields = `
  c.id, c.name, c.audience, CASE WHEN c.cancelled_at IS NULL THEN c.status ELSE 'CANCELLED' END AS status,
  c.template_name AS "templateName", c.language, c.bulk_config AS bulk, c.scheduled_at AS "scheduledAt",
  c.bulk_preview AS "audienceReport",
  c.created_at AS "createdAt", c.started_at AS "startedAt",
  (SELECT COALESCE(jsonb_object_agg(t.status,t.total),'{}'::jsonb)
   FROM (SELECT COALESCE(bulk_outcome,status) AS status, count(*)::int total FROM mek_ops_jobs
         WHERE account_id=c.account_id AND campaign_id=c.id AND NOT is_test GROUP BY COALESCE(bulk_outcome,status)) t) counts`;
const jobFields = `
  q.id, q.phone, COALESCE(q.bulk_outcome,q.status) AS status, q.error, q.attempts,
  q.rule_kind AS "ruleKind", q.campaign_id AS "campaignId", q.is_test AS "isTest",
  q.sender_account_id AS "senderAccountId", q.bulk_payload AS "bulkPayload",
  q.template_name AS "templateName", q.language, q.provider_id AS "messageId", q.available_at AS "availableAt"`;
const eligibleAudience = "marketing_opt_in AND ($1 = 'OPTED_IN' OR ($1 = 'PAST_CUSTOMERS' AND stage = 'COMPLETED'))";
const dueJob = `
  (c.status='RUNNING' OR (q.is_test AND c.status='DRAFT') OR (q.rule_kind IS NOT NULL AND
   NOT EXISTS (SELECT 1 FROM mek_automation_control WHERE account_id=$1 AND paused)))
  AND (NOT $2::boolean OR q.bulk_payload IS NOT NULL)`;

export class OperationsError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const operationTables = [
  "leads", "stage_events", "opt_outs", "rules", "campaigns", "jobs", "worker", "channels",
];

async function migrateExistingOperations(client) {
  const { rows: [{ legacy }] } = await client.query(`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema()
        AND table_name='mek_ops_leads' AND column_name='phone'
    ) AND NOT EXISTS (
      SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema()
        AND table_name='mek_ops_leads' AND column_name='account_id'
    ) AS legacy
  `);
  if (!legacy) return;
  for (const table of operationTables) {
    await client.query(`ALTER TABLE mek_ops_${table}
      ADD COLUMN account_id text NOT NULL DEFAULT '${PRIMARY_ACCOUNT_ID}' REFERENCES mek_accounts(id)`);
  }
  await client.query(`
    ALTER TABLE mek_ops_stage_events DROP CONSTRAINT mek_ops_stage_events_phone_fkey;
    ALTER TABLE mek_ops_jobs DROP CONSTRAINT mek_ops_jobs_campaign_id_fkey,
      DROP CONSTRAINT mek_ops_jobs_rule_kind_fkey, DROP CONSTRAINT mek_ops_jobs_phone_fkey,
      DROP CONSTRAINT mek_ops_jobs_source_key_key, DROP CONSTRAINT mek_ops_jobs_provider_id_key;
    ALTER TABLE mek_ops_leads DROP CONSTRAINT mek_ops_leads_pkey, ADD PRIMARY KEY (account_id, phone);
    ALTER TABLE mek_ops_opt_outs DROP CONSTRAINT mek_ops_opt_outs_pkey, ADD PRIMARY KEY (account_id, message_id);
    ALTER TABLE mek_ops_rules DROP CONSTRAINT mek_ops_rules_pkey, ADD PRIMARY KEY (account_id, kind);
    ALTER TABLE mek_ops_worker DROP CONSTRAINT mek_ops_worker_pkey, ADD PRIMARY KEY (account_id, id);
    ALTER TABLE mek_ops_channels DROP CONSTRAINT mek_ops_channels_pkey, ADD PRIMARY KEY (account_id, channel, destination_id);
    ALTER TABLE mek_ops_campaigns ADD UNIQUE (account_id, id);
    ALTER TABLE mek_ops_stage_events ADD FOREIGN KEY (account_id, phone) REFERENCES mek_ops_leads(account_id, phone);
    ALTER TABLE mek_ops_jobs ADD FOREIGN KEY (account_id, campaign_id) REFERENCES mek_ops_campaigns(account_id, id),
      ADD FOREIGN KEY (account_id, rule_kind) REFERENCES mek_ops_rules(account_id, kind),
      ADD FOREIGN KEY (account_id, phone) REFERENCES mek_ops_leads(account_id, phone),
      ADD UNIQUE (account_id, source_key), ADD UNIQUE (account_id, provider_id);
  `);
}

const ruleDefaults = "(VALUES ('WELCOME',0),('FOLLOW_UP',1440),('REMARKETING',43200),('AFTER_SALES',0)) AS defaults(kind,delay)";

async function transaction(pool, work) {
  const client = await pool.connect();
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

export async function ensureOperationsSchema(pool) {
  await transaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':mek-operations', 0))");
    await migrateExistingOperations(client);
    await client.query(`
    CREATE TABLE IF NOT EXISTS mek_ops_leads (
      account_id text NOT NULL DEFAULT '${PRIMARY_ACCOUNT_ID}' REFERENCES mek_accounts(id),
      phone text NOT NULL, name text NOT NULL DEFAULT '',
      stage text NOT NULL DEFAULT 'NEW' CHECK (stage IN ('NEW','QUOTE','BOOKED','COMPLETED','LOST')),
      marketing_opt_in boolean NOT NULL DEFAULT false, consent_source text,
      consent_at timestamptz, last_inbound_at timestamptz, imported boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      CHECK (NOT marketing_opt_in OR (consent_source IS NOT NULL AND consent_at IS NOT NULL)),
      PRIMARY KEY (account_id, phone)
    );
    CREATE TABLE IF NOT EXISTS mek_ops_stage_events (
      account_id text NOT NULL DEFAULT '${PRIMARY_ACCOUNT_ID}' REFERENCES mek_accounts(id),
      id bigserial PRIMARY KEY, phone text NOT NULL,
      stage text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY (account_id, phone) REFERENCES mek_ops_leads(account_id, phone)
    );
    CREATE INDEX IF NOT EXISTS mek_ops_stage_events_account_date ON mek_ops_stage_events(account_id, created_at);
    CREATE TABLE IF NOT EXISTS mek_ops_opt_outs (
      account_id text NOT NULL DEFAULT '${PRIMARY_ACCOUNT_ID}' REFERENCES mek_accounts(id),
      message_id text NOT NULL, PRIMARY KEY (account_id, message_id)
    );
    CREATE TABLE IF NOT EXISTS mek_ops_rules (
      account_id text NOT NULL DEFAULT '${PRIMARY_ACCOUNT_ID}' REFERENCES mek_accounts(id),
      kind text NOT NULL CHECK (kind IN ('WELCOME','FOLLOW_UP','REMARKETING','AFTER_SALES')),
      enabled boolean NOT NULL DEFAULT false, template_name text NOT NULL DEFAULT '',
      language text NOT NULL DEFAULT 'pt_BR', delay_minutes integer NOT NULL DEFAULT 0 CHECK (delay_minutes >= 0),
      PRIMARY KEY (account_id, kind)
    );
    CREATE TABLE IF NOT EXISTS mek_ops_campaigns (
      account_id text NOT NULL DEFAULT '${PRIMARY_ACCOUNT_ID}' REFERENCES mek_accounts(id),
      id uuid PRIMARY KEY, name text NOT NULL, audience text NOT NULL CHECK (audience IN ('PAST_CUSTOMERS','OPTED_IN')),
      template_name text NOT NULL, language text NOT NULL,
      status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','RUNNING','PAUSED','COMPLETED')),
      created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz,
      UNIQUE (account_id, id)
    );
    CREATE TABLE IF NOT EXISTS mek_ops_jobs (
      account_id text NOT NULL DEFAULT '${PRIMARY_ACCOUNT_ID}' REFERENCES mek_accounts(id),
      id bigserial PRIMARY KEY, campaign_id uuid,
      rule_kind text, source_key text NOT NULL,
      phone text NOT NULL, template_name text NOT NULL, language text NOT NULL,
      status text NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','SENDING','SUBMITTED','SENT','DELIVERED','READ','FAILED','UNCERTAIN','SKIPPED')),
      attempts integer NOT NULL DEFAULT 0, provider_id text, error text,
      available_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz, required_stage text,
      CHECK ((campaign_id IS NULL) <> (rule_kind IS NULL)),
      FOREIGN KEY (account_id, campaign_id) REFERENCES mek_ops_campaigns(account_id, id),
      FOREIGN KEY (account_id, rule_kind) REFERENCES mek_ops_rules(account_id, kind),
      FOREIGN KEY (account_id, phone) REFERENCES mek_ops_leads(account_id, phone),
      UNIQUE (account_id, source_key), UNIQUE (account_id, provider_id)
    );
    CREATE INDEX IF NOT EXISTS mek_ops_jobs_account_due ON mek_ops_jobs(account_id, available_at, id) WHERE status='PENDING';
    CREATE INDEX IF NOT EXISTS mek_ops_jobs_campaign ON mek_ops_jobs(campaign_id, id);
    CREATE INDEX IF NOT EXISTS mek_ops_jobs_account_welcome ON mek_ops_jobs(account_id, phone, available_at) WHERE rule_kind='WELCOME';
    CREATE TABLE IF NOT EXISTS mek_ops_worker (
      account_id text NOT NULL DEFAULT '${PRIMARY_ACCOUNT_ID}' REFERENCES mek_accounts(id),
      id integer CHECK (id=1), next_send_at timestamptz NOT NULL,
      PRIMARY KEY (account_id, id)
    );
    CREATE TABLE IF NOT EXISTS mek_ops_channels (
      account_id text NOT NULL DEFAULT '${PRIMARY_ACCOUNT_ID}' REFERENCES mek_accounts(id),
      channel text NOT NULL, destination_id text NOT NULL, last_event_at timestamptz NOT NULL,
      PRIMARY KEY (account_id,channel,destination_id)
    );
    ALTER TABLE mek_ops_campaigns ADD COLUMN IF NOT EXISTS bulk_config jsonb,
      ADD COLUMN IF NOT EXISTS bulk_preview jsonb, ADD COLUMN IF NOT EXISTS scheduled_at timestamptz,
      ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;
    ALTER TABLE mek_ops_jobs ADD COLUMN IF NOT EXISTS bulk_payload jsonb,
      ADD COLUMN IF NOT EXISTS sender_account_id text REFERENCES mek_accounts(id),
      ADD COLUMN IF NOT EXISTS bulk_outcome text CHECK (bulk_outcome IN ('OPT_OUT','CANCELLED')),
      ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
    ALTER TABLE mek_ops_opt_outs ADD COLUMN IF NOT EXISTS phone text;
    UPDATE mek_ops_opt_outs o SET phone=substring(m.crm_conversation_id FROM '^phone:([1-9][0-9]{9,14})$')
    FROM mek_whatsapp_messages m
    WHERE o.phone IS NULL AND (o.account_id,o.message_id)=(m.account_id,m.whatsapp_message_id)
      AND m.crm_conversation_id ~ '^phone:[1-9][0-9]{9,14}$';
    CREATE INDEX IF NOT EXISTS mek_ops_opt_outs_phone ON mek_ops_opt_outs(phone) WHERE phone IS NOT NULL;
    CREATE INDEX IF NOT EXISTS mek_ops_jobs_sender_receipt ON mek_ops_jobs(sender_account_id,provider_id)
      WHERE sender_account_id IS NOT NULL;
    INSERT INTO mek_ops_rules (account_id,kind,delay_minutes)
      SELECT a.id,defaults.kind,defaults.delay FROM mek_accounts a CROSS JOIN ${ruleDefaults} ON CONFLICT DO NOTHING;
    INSERT INTO mek_ops_worker (account_id,id,next_send_at)
      SELECT id,1,now() FROM mek_accounts ON CONFLICT DO NOTHING;
    `);
  });
}

export class OperationsStore {
  constructor(pool, { accountId = PRIMARY_ACCOUNT_ID, crm = null, automationStore = null } = {}) {
    this.pool = pool;
    this.accountId = accountId;
    this.crm = crm;
    this.automationStore = automationStore;
  }

  async transaction(work) {
    return transaction(this.pool, work);
  }

  async initialize(client) {
    const seed = async client => {
      await client.query(`INSERT INTO mek_ops_rules (account_id,kind,delay_minutes)
        SELECT $1,kind,delay FROM ${ruleDefaults} ON CONFLICT DO NOTHING`, [this.accountId]);
      await client.query("INSERT INTO mek_ops_worker (account_id,id,next_send_at) VALUES ($1,1,now()) ON CONFLICT DO NOTHING",
        [this.accountId]);
    };
    if (client) await seed(client);
    else await this.transaction(seed);
  }

  async getSummary() {
    const { rows } = await this.pool.query(`
      ${conversationRows("$1")}, day AS (
        SELECT ((now() AT TIME ZONE 'America/Sao_Paulo')::date::timestamp AT TIME ZONE 'America/Sao_Paulo') start
      )
      SELECT
        (SELECT count(DISTINCT conversation_key)::int FROM chat_messages, day
         WHERE COALESCE(received_at,sent_at,created_at) >= day.start) "conversationsToday",
        (SELECT count(*)::int FROM mek_ops_leads, day WHERE account_id=$1 AND created_at >= day.start AND NOT imported) "leadsToday",
        (SELECT count(DISTINCT phone)::int FROM mek_ops_stage_events, day
         WHERE account_id=$1 AND created_at >= day.start AND stage='QUOTE') "quotesToday",
        (SELECT count(DISTINCT phone)::int FROM mek_ops_stage_events, day
         WHERE account_id=$1 AND created_at >= day.start AND stage='BOOKED') "bookingsToday"
    `, [this.accountId]);
    return rows[0];
  }

  async recordChannelActivity(channel, destinationId) {
    await this.pool.query(`INSERT INTO mek_ops_channels (account_id,channel,destination_id,last_event_at) VALUES ($1,$2,$3,now())
      ON CONFLICT (account_id,channel,destination_id) DO UPDATE SET last_event_at=EXCLUDED.last_event_at`,
    [this.accountId, channel, destinationId]);
  }

  async getChannelActivity(whatsappId, pageId) {
    const {rows} = await this.pool.query(`SELECT channel,last_event_at AS "lastEventAt" FROM mek_ops_channels
      WHERE account_id=$1 AND ((channel='whatsappBusiness' AND destination_id=$2) OR (channel='messenger' AND destination_id=$3))`,
    [this.accountId, whatsappId || null, pageId || null]);
    return Object.fromEntries(rows.map(row => [row.channel, row.lastEventAt]));
  }

  async listLeads({search = "", before = null, limit = 50} = {}) {
    const digits = /^[\d+(). -]+$/.test(search) ? search.replace(/\D/g, "") : "";
    const {rows} = await this.pool.query(
      `SELECT ${leadFields} FROM mek_ops_leads
       WHERE account_id=$5 AND ($1='' OR strpos(lower(name),lower($1))>0 OR ($2<>'' AND strpos(phone,$2)>0))
         AND ($3::text IS NULL OR phone > $3)
       ORDER BY phone LIMIT $4`, [search, digits, before, limit + 1, this.accountId]);
    const leads = rows.slice(0, limit);
    return {leads, nextBefore: rows.length > limit ? leads.at(-1).phone : null};
  }

  async saveLead(input) {
    return this.transaction(client => this.writeLead(client, input));
  }

  async importLeads(leads) {
    await this.transaction(async client => {
      for (const input of leads) await this.writeLead(client, {...input, skipAutomation:true});
    });
    return leads.length;
  }

  async writeLead(client, {phone, name, stage, marketingOptIn, consentSource, skipAutomation = false, suppressAutomation = false}) {
    const identity = await this.crm?.resolve({ remoteJid: `${phone}@s.whatsapp.net`, phone, name, createChat: false }, client);
    const {rowCount: created} = await client.query(
      "INSERT INTO mek_ops_leads (account_id,phone,imported) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
      [this.accountId, phone, skipAutomation]);
    const {rows: [previous]} = await client.query(
      "SELECT stage FROM mek_ops_leads WHERE account_id=$1 AND phone=$2 FOR UPDATE", [this.accountId, phone]);
    const {rows: [lead]} = await client.query(
      `UPDATE mek_ops_leads SET
         name=CASE WHEN $6 AND $2='' THEN name ELSE $2 END,
         stage=CASE WHEN $6 AND NOT $7 THEN stage ELSE $3 END,
         marketing_opt_in=CASE WHEN $6 AND NOT $4 THEN marketing_opt_in ELSE $4 END,
         consent_source=CASE WHEN $6 AND NOT $4 THEN consent_source ELSE $5 END,
         consent_at=CASE WHEN $6 AND NOT $4 THEN consent_at
                         WHEN $4 AND consent_source IS NOT DISTINCT FROM $5 THEN COALESCE(consent_at,now())
                         WHEN $4 THEN now() ELSE NULL END, updated_at=now()
       WHERE phone=$1 AND account_id=$8 RETURNING ${leadFields}`,
      [phone, name, stage, marketingOptIn, consentSource, skipAutomation, created === 1, this.accountId]);
    if (!skipAutomation) {
      await client.query(`UPDATE mek_ops_jobs SET status='SKIPPED',
          error='Contato já não atende aos critérios do envio.',updated_at=now()
        WHERE phone=$1 AND account_id=$4 AND status='PENDING' AND
          ((required_stage IS NOT NULL AND required_stage<>$2)
           OR (rule_kind IS DISTINCT FROM 'WELCOME' AND NOT $3))`, [phone, stage, marketingOptIn, this.accountId]);
    }
    if (stage !== previous.stage && !skipAutomation) {
      const {rows: [event]} = await client.query(
        "INSERT INTO mek_ops_stage_events (account_id,phone,stage) VALUES ($1,$2,$3) RETURNING id", [this.accountId, phone, stage]);
      if (!suppressAutomation) await client.query(
        `INSERT INTO mek_ops_jobs (account_id,rule_kind,source_key,phone,template_name,language,available_at,required_stage)
         SELECT account_id,kind,'stage:' || $3::bigint || ':' || kind,$1,template_name,language,
                now() + delay_minutes * interval '1 minute',$2
         FROM mek_ops_rules WHERE account_id=$5 AND enabled AND $4
           AND (($2='QUOTE' AND kind='FOLLOW_UP') OR ($2='COMPLETED' AND kind IN ('AFTER_SALES','REMARKETING')))
         ON CONFLICT DO NOTHING`, [phone, stage, event.id, marketingOptIn, this.accountId]);
      if (!suppressAutomation && this.automationStore && identity?.customerId) {
        await this.automationStore.ingestEvent({ id: `crm-stage:${event.id}`, type: "CRM_STAGE_CHANGED",
          customerId: `mek:${identity.customerId}`, timestamp: new Date().toISOString(),
          metadata: { customer: { name, phone, stage, previous_stage: previous.stage, segment: "LEAD" } } }, client);
      }
    }
    if (!skipAutomation && !suppressAutomation && created && this.automationStore && identity?.customerId) {
      await this.automationStore.ingestEvent({ id: `crm-lead:${identity.customerId}`, type: "CRM_LEAD_CREATED",
        customerId: `mek:${identity.customerId}`, timestamp: new Date().toISOString(),
        metadata: { customer: { name, phone, stage, segment: "LEAD" } } }, client);
    }
    return lead;
  }

  async recordInboundLead({phone, name = "", occurredAt, messageId, optOut = false}) {
    if (!phone) return;
    await this.transaction(async client => {
      await client.query(
        `INSERT INTO mek_ops_leads (account_id,phone,name,last_inbound_at) VALUES ($1,$2,$3,$4)
         ON CONFLICT (account_id,phone) DO UPDATE SET last_inbound_at=GREATEST(mek_ops_leads.last_inbound_at,EXCLUDED.last_inbound_at),
           name=CASE WHEN mek_ops_leads.name='' THEN EXCLUDED.name ELSE mek_ops_leads.name END`,
        [this.accountId,phone,name,occurredAt]);
      if (optOut) {
        if (messageId) {
          const {rowCount: first} = await client.query(`INSERT INTO mek_ops_opt_outs (account_id,message_id,phone)
            VALUES ($1,$2,$3) ON CONFLICT (account_id,message_id) DO UPDATE SET phone=EXCLUDED.phone
            WHERE mek_ops_opt_outs.phone IS NULL`, [this.accountId,messageId,phone]);
          if (!first) return;
        }
        await client.query(`UPDATE mek_ops_jobs SET status='SKIPPED',bulk_outcome='OPT_OUT',
          error='Contato cancelou os envios.',updated_at=now() WHERE phone=$1 AND status='PENDING' AND bulk_payload IS NOT NULL`,[phone]);
        const {rowCount} = await client.query(`UPDATE mek_ops_leads
          SET marketing_opt_in=false, consent_source=NULL, consent_at=NULL, updated_at=now()
          WHERE phone=$1 AND account_id=$3 AND (consent_at IS NULL OR consent_at <= $2::timestamptz)`,
        [phone, occurredAt, this.accountId]);
        if (rowCount) await client.query(`UPDATE mek_ops_jobs
          SET status='SKIPPED',error='Contato cancelou os envios.',updated_at=now()
          WHERE account_id=$1 AND phone=$2 AND status='PENDING'`, [this.accountId, phone]);
        return;
      }
      if (!messageId) return;
      await client.query(
        `INSERT INTO mek_ops_jobs (account_id,rule_kind,source_key,phone,template_name,language,available_at,expires_at)
         SELECT account_id,kind,'inbound:' || $3,$1,template_name,language,GREATEST(now(),$2::timestamptz + delay_minutes * interval '1 minute'),
                $2::timestamptz + interval '24 hours'
         FROM mek_ops_rules WHERE account_id=$4 AND kind='WELCOME' AND enabled
           AND $2::timestamptz > now() - interval '24 hours'
           AND NOT EXISTS (SELECT 1 FROM mek_ops_jobs WHERE account_id=$4 AND phone=$1 AND rule_kind='WELCOME'
                          AND available_at >= $2::timestamptz - interval '24 hours' AND status<>'SKIPPED')
         ON CONFLICT DO NOTHING`, [phone,occurredAt,messageId,this.accountId]);
    });
  }

  async listRules() {
    const {rows} = await this.pool.query(`SELECT ${ruleFields} FROM mek_ops_rules WHERE account_id=$1 ORDER BY kind`, [this.accountId]);
    return rows;
  }

  async saveRule(kind, {enabled, templateName, language, delayMinutes}) {
    const {rows} = await this.pool.query(`UPDATE mek_ops_rules SET enabled=$2,template_name=$3,language=$4,delay_minutes=$5
      WHERE kind=$1 AND account_id=$6 RETURNING ${ruleFields}`, [kind,enabled,templateName,language,delayMinutes,this.accountId]);
    return rows[0] || null;
  }

  async countAudience(audience) {
    const {rows} = await this.pool.query(`SELECT count(*)::int total FROM mek_ops_leads WHERE account_id=$2 AND ${eligibleAudience}`,
      [audience,this.accountId]);
    return rows[0].total;
  }

  async listCampaigns() {
    const {rows} = await this.pool.query(`SELECT ${campaignFields} FROM mek_ops_campaigns c
      WHERE c.account_id=$1 ORDER BY c.created_at DESC LIMIT 100`, [this.accountId]);
    return rows;
  }

  async getCampaign(id) {
    const {rows} = await this.pool.query(`SELECT ${campaignFields} FROM mek_ops_campaigns c WHERE c.id=$1 AND c.account_id=$2`,
      [id,this.accountId]);
    return rows[0] || null;
  }

  async createCampaign({name,audience,templateName,language,bulk=null}) {
    const id = randomUUID();
    await this.pool.query("INSERT INTO mek_ops_campaigns (account_id,id,name,audience,template_name,language,bulk_config) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [this.accountId,id,name,audience,templateName,language,bulk && JSON.stringify(bulk)]);
    return this.getCampaign(id);
  }

  async startCampaign(id, expectedAudienceCount) {
    await this.transaction(async client => {
      const {rows: [campaign]} = await client.query("SELECT * FROM mek_ops_campaigns WHERE id=$1 AND account_id=$2 FOR UPDATE",
        [id,this.accountId]);
      if (!campaign) throw new OperationsError("CAMPAIGN_NOT_FOUND", "Campanha não encontrada.", 404);
      if (campaign.status === "RUNNING") return;
      if (campaign.status === "COMPLETED") throw new OperationsError("CAMPAIGN_COMPLETED", "Esta fila já foi concluída.");
      if (campaign.status === "DRAFT") {
        const result = await client.query(
          `INSERT INTO mek_ops_jobs (account_id,campaign_id,source_key,phone,template_name,language,required_stage)
           SELECT account_id,$2,'campaign:' || $2::uuid || ':' || phone,phone,$3,$4,
                  CASE WHEN $1='PAST_CUSTOMERS' THEN 'COMPLETED' END FROM mek_ops_leads
           WHERE account_id=$5 AND ${eligibleAudience} ON CONFLICT DO NOTHING`,
          [campaign.audience,id,campaign.template_name,campaign.language,this.accountId]);
        if (!result.rowCount) throw new OperationsError("EMPTY_AUDIENCE", "Nenhum contato desse público tem autorização registrada.");
        if (result.rowCount !== expectedAudienceCount) {
          throw new OperationsError("AUDIENCE_CHANGED", "O público mudou. Confira o total antes de iniciar.");
        }
      }
      await client.query("UPDATE mek_ops_campaigns SET status='RUNNING',started_at=COALESCE(started_at,now()) WHERE id=$1 AND account_id=$2",
        [id,this.accountId]);
    });
    return this.getCampaign(id);
  }

  async pauseCampaign(id) {
    await this.pool.query("UPDATE mek_ops_campaigns SET status='PAUSED' WHERE id=$1 AND account_id=$2 AND status='RUNNING'", [id,this.accountId]);
    return this.getCampaign(id);
  }

  async listCampaignJobs(id, {limit=40,before=null} = {}) {
    const {rows} = await this.pool.query(`SELECT ${jobFields} FROM mek_ops_jobs q
      WHERE q.campaign_id=$1 AND q.account_id=$4 AND ($2::bigint IS NULL OR q.id>$2) ORDER BY q.id LIMIT $3`,
    [id,before,limit+1,this.accountId]);
    const jobs = rows.slice(0,limit).map(({ bulkPayload, ...job }) => job);
    return {jobs,nextBefore:rows.length > limit ? jobs.at(-1).id : null};
  }

  async claimJob({ bulkOnly = false } = {}) {
    return this.transaction(async client => {
      await client.query(`UPDATE mek_ops_jobs SET status='UNCERTAIN',error='A tentativa anterior terminou sem confirmação.',updated_at=now()
        WHERE account_id=$1 AND status='SENDING' AND updated_at < now() - interval '5 minutes'`, [this.accountId]);
      await client.query(`UPDATE mek_ops_jobs q SET status='SKIPPED',
        bulk_outcome=CASE WHEN q.bulk_payload IS NOT NULL AND ${isBulkSuppressed("q.phone")} THEN 'OPT_OUT' ELSE q.bulk_outcome END,
        error='Contato ou regra já não atende aos critérios do envio.',updated_at=now()
        FROM mek_ops_leads l WHERE q.account_id=$1 AND l.account_id=q.account_id AND l.phone=q.phone AND q.status='PENDING' AND (
          q.expires_at<=now()
          OR (q.bulk_payload IS NOT NULL AND ${isBulkSuppressed("q.phone")})
          OR (q.rule_kind IS DISTINCT FROM 'WELCOME' AND NOT l.marketing_opt_in)
          OR (q.required_stage IS NOT NULL AND l.stage<>q.required_stage)
          OR (q.rule_kind IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM mek_ops_rules r WHERE r.account_id=q.account_id AND r.kind=q.rule_kind AND r.enabled
              AND r.template_name=q.template_name AND r.language=q.language))
        )`, [this.accountId]);
      await client.query(`UPDATE mek_ops_campaigns c SET status='COMPLETED' WHERE c.account_id=$1 AND status='RUNNING'
        AND NOT EXISTS (SELECT 1 FROM mek_ops_jobs q WHERE q.account_id=c.account_id AND q.campaign_id=c.id
                        AND NOT q.is_test AND q.status IN ('PENDING','SENDING'))`, [this.accountId]);
      const {rowCount: permitted} = await client.query(
        `UPDATE mek_ops_worker SET next_send_at=now() + interval '3 seconds'
         WHERE id=1 AND account_id=$1 AND next_send_at<=now()
           AND EXISTS (SELECT 1 FROM mek_ops_jobs q LEFT JOIN mek_ops_campaigns c ON c.account_id=q.account_id AND c.id=q.campaign_id
             WHERE q.account_id=$1 AND q.status='PENDING' AND q.available_at<=now() AND
               ${dueJob})`,
        [this.accountId,bulkOnly]);
      if (!permitted) return null;
      const {rows: [job]} = await client.query(`
        WITH next AS (
          SELECT q.id FROM mek_ops_jobs q LEFT JOIN mek_ops_campaigns c ON c.account_id=q.account_id AND c.id=q.campaign_id
          WHERE q.account_id=$1 AND q.status='PENDING' AND q.available_at<=now()
            AND ${dueJob}
          ORDER BY q.available_at,q.id FOR UPDATE OF q SKIP LOCKED LIMIT 1
        )
        UPDATE mek_ops_jobs q SET status='SENDING',attempts=q.attempts+1,updated_at=now()
        FROM next WHERE q.id=next.id AND q.account_id=$1 RETURNING ${jobFields}`, [this.accountId,bulkOnly]);
      return job || null;
    });
  }

  async canSendJob(job) {
    const {rowCount} = await this.pool.query(`
      SELECT 1 FROM mek_ops_jobs q JOIN mek_ops_leads l ON l.account_id=q.account_id AND l.phone=q.phone
      LEFT JOIN mek_ops_campaigns c ON c.account_id=q.account_id AND c.id=q.campaign_id
      LEFT JOIN mek_ops_rules r ON r.account_id=q.account_id AND r.kind=q.rule_kind
      WHERE q.id=$1 AND q.account_id=$2 AND q.status='SENDING'
        AND (q.rule_kind='WELCOME' OR l.marketing_opt_in)
        AND (q.expires_at IS NULL OR q.expires_at>now())
        AND (q.required_stage IS NULL OR l.stage=q.required_stage)
        AND (c.status='RUNNING' OR (r.enabled AND r.template_name=q.template_name AND r.language=q.language
          AND NOT EXISTS (SELECT 1 FROM mek_automation_control WHERE account_id=$2 AND paused)))
    `, [job.id,this.accountId]);
    return rowCount === 1;
  }

  async assignBulkSender(job, senderAccountId) {
    return this.transaction(async client => {
      if (senderAccountId !== this.accountId) {
        const { rowCount } = await client.query(`UPDATE mek_ops_worker SET next_send_at=now()+interval '3 seconds'
          WHERE id=1 AND account_id=$1 AND next_send_at<=now()`,[senderAccountId]);
        if (!rowCount) return "WAIT";
      }
      const {rowCount} = await client.query(`UPDATE mek_ops_jobs q SET sender_account_id=$3
        FROM mek_ops_leads l,mek_ops_campaigns c
        WHERE q.id=$1 AND q.account_id=$2 AND q.status='SENDING' AND q.bulk_payload IS NOT NULL
          AND (q.account_id,q.phone)=(l.account_id,l.phone) AND l.marketing_opt_in
          AND (q.account_id,q.campaign_id)=(c.account_id,c.id)
          AND (c.status='RUNNING' OR (q.is_test AND c.status='DRAFT'))
          AND NOT ${isBulkSuppressed("q.phone")}`,[job.id,this.accountId,senderAccountId]);
      return rowCount === 1 ? "READY" : "INELIGIBLE";
    });
  }

  async deferOrSkipJob(id) {
    await this.pool.query(`
      WITH decision AS (
        SELECT q.id, (COALESCE(c.status='PAUSED' AND l.marketing_opt_in
          AND (q.required_stage IS NULL OR l.stage=q.required_stage),false) OR
          (q.rule_kind IS NOT NULL AND EXISTS (SELECT 1 FROM mek_automation_control WHERE account_id=$2 AND paused))) defer,
          q.bulk_payload IS NOT NULL AND ${isBulkSuppressed("q.phone")} AS opt_out,c.cancelled_at IS NOT NULL AS cancelled
        FROM mek_ops_jobs q JOIN mek_ops_leads l ON l.account_id=q.account_id AND l.phone=q.phone
        LEFT JOIN mek_ops_campaigns c ON c.account_id=q.account_id AND c.id=q.campaign_id
        WHERE q.id=$1 AND q.account_id=$2
      )
      UPDATE mek_ops_jobs q SET status=CASE WHEN decision.defer AND NOT decision.opt_out THEN 'PENDING' ELSE 'SKIPPED' END,
        bulk_outcome=CASE WHEN decision.opt_out THEN 'OPT_OUT' WHEN decision.cancelled THEN 'CANCELLED' ELSE q.bulk_outcome END,
        attempts=GREATEST(attempts-1,0), updated_at=now(),
        error=CASE WHEN decision.defer THEN NULL ELSE 'Contato ou regra já não atende aos critérios do envio.' END
      FROM decision WHERE q.id=decision.id AND q.account_id=$2 AND q.status='SENDING'
    `, [id,this.accountId]);
  }

  async settleJob(id, {status,messageId=null,error=null,retryAfterSeconds=null,historyStore=this,refundAttempt=false}) {
    await this.transaction(async client => {
      if (status === "PENDING") {
        const { rowCount } = await client.query(`UPDATE mek_ops_jobs q
          SET status='SKIPPED',bulk_outcome=CASE WHEN ${isBulkSuppressed("q.phone")} THEN 'OPT_OUT' ELSE 'CANCELLED' END,
            error=NULL,updated_at=now()
          FROM mek_ops_campaigns c WHERE (c.account_id,c.id)=(q.account_id,q.campaign_id)
            AND q.id=$1 AND q.account_id=$2 AND q.status='SENDING' AND q.bulk_payload IS NOT NULL
            AND (c.cancelled_at IS NOT NULL OR ${isBulkSuppressed("q.phone")})`,[id,this.accountId]);
        if (rowCount) return;
      }
      const {rowCount} = await client.query(`
        UPDATE mek_ops_jobs SET status=$2,provider_id=COALESCE($3,provider_id),error=$4,
          available_at=CASE WHEN $5::integer IS NULL THEN available_at ELSE now()+$5*interval '1 second' END,
          attempts=CASE WHEN $7 THEN GREATEST(0,attempts-1) ELSE attempts END,
          updated_at=now() WHERE id=$1 AND account_id=$6 AND status='SENDING'
      `, [id,status,messageId,error,retryAfterSeconds,this.accountId,refundAttempt]);
      if (rowCount && retryAfterSeconds) await client.query(
        "UPDATE mek_ops_worker SET next_send_at=GREATEST(next_send_at,now()+$1::integer*interval '1 second') WHERE id=1 AND account_id=$2",
        [retryAfterSeconds,this.accountId]);
      if (rowCount && messageId) await historyStore.syncOutboundHistory(client, id);
    });
  }

  async recordReceipt({messageId,status,reference}) {
    const jobId = /^mek-ops-([1-9]\d{0,17})$/.exec(reference || "")?.[1] || null;
    await this.transaction(async client => {
      const {rows} = await client.query(`
      UPDATE mek_ops_jobs SET provider_id=COALESCE(provider_id,$1),status=$2,
        error=CASE WHEN $2='FAILED' THEN 'A Meta informou falha na entrega.' ELSE NULL END,updated_at=now()
      WHERE COALESCE(sender_account_id,account_id)=$4 AND (provider_id=$1 OR (id=$3::bigint AND provider_id IS NULL))
        AND status IN ('SENDING','SUBMITTED','SENT','DELIVERED','READ','UNCERTAIN','FAILED')
        AND CASE
          WHEN $2='FAILED' THEN status IN ('SENDING','SUBMITTED','SENT','UNCERTAIN')
          ELSE COALESCE(array_position(ARRAY['SENT','DELIVERED','READ'],status),0)
            < array_position(ARRAY['SENT','DELIVERED','READ'],$2)
        END RETURNING id
      `, [messageId,status,jobId,this.accountId]);
      for (const {id} of rows) await this.syncOutboundHistory(client, id);
    });
  }

  async syncOutboundHistory(client, jobId) {
    let identity = {};
    if (this.crm) {
      const {rows: [job]} = await client.query("SELECT phone FROM mek_ops_jobs WHERE id=$1 AND COALESCE(sender_account_id,account_id)=$2", [jobId,this.accountId]);
      if (!job) return;
      identity = await this.crm.resolve({ remoteJid: `${job.phone}@s.whatsapp.net`, phone: job.phone }, client);
    }
    const { rows: [written] } = await client.query(`INSERT INTO mek_whatsapp_messages AS previous
      (account_id,direction,remote_jid,phone,message_type,content,whatsapp_message_id,status,raw_payload,sent_at,delivered_at,read_at,
       customer_id,chat_id,lid,crm_conversation_id)
      SELECT COALESCE(sender_account_id,account_id),'OUTBOUND',phone || '@s.whatsapp.net',phone,'TEMPLATE','Modelo: ' || template_name,provider_id,
             CASE WHEN status='FAILED' THEN 'ERROR' ELSE status END,
             jsonb_build_object('channel','WHATSAPP_BUSINESS','templateName',template_name,'jobId',id::text),
             now(),CASE WHEN status IN ('DELIVERED','READ') THEN now() END,CASE WHEN status='READ' THEN now() END,
             $3::bigint,$4::bigint,$5::text,CASE WHEN phone ~ '${PHONE_PATTERN}' THEN 'phone:' || phone END
      FROM mek_ops_jobs WHERE id=$1 AND COALESCE(sender_account_id,account_id)=$2 AND provider_id IS NOT NULL
      ON CONFLICT (account_id,whatsapp_message_id) DO UPDATE SET status=EXCLUDED.status,updated_at=now(),
        crm_conversation_id=COALESCE(previous.crm_conversation_id,EXCLUDED.crm_conversation_id),
        delivered_at=COALESCE(previous.delivered_at,EXCLUDED.delivered_at),
        read_at=COALESCE(previous.read_at,EXCLUDED.read_at),
        customer_id=COALESCE(previous.customer_id,EXCLUDED.customer_id),chat_id=COALESCE(previous.chat_id,EXCLUDED.chat_id)
      WHERE previous.raw_payload->>'jobId' = EXCLUDED.raw_payload->>'jobId'
      RETURNING crm_conversation_id`,
    [jobId,this.accountId,identity.customerId,identity.chatId,identity.lid]);
    if (written?.crm_conversation_id) await ensureCrmIdentityKey(client, written.crm_conversation_id);
  }
}
