import { randomUUID } from "node:crypto";
import { CONVERSATION_ROWS } from "./message-store.js";

export const STAGES = ["NEW", "QUOTE", "BOOKED", "COMPLETED", "LOST"];
export const RULES = ["WELCOME", "FOLLOW_UP", "REMARKETING", "AFTER_SALES"];
export const AUDIENCES = ["PAST_CUSTOMERS", "OPTED_IN"];

const leadFields = `
  phone, name, stage, marketing_opt_in AS "marketingOptIn", consent_source AS "consentSource",
  created_at AS "createdAt", last_inbound_at AS "lastInboundAt"`;
const ruleFields = 'kind, enabled, template_name AS "templateName", language, delay_minutes AS "delayMinutes"';
const campaignFields = `
  c.id, c.name, c.audience, c.status, c.template_name AS "templateName", c.language,
  c.created_at AS "createdAt", c.started_at AS "startedAt",
  (SELECT COALESCE(jsonb_object_agg(t.status,t.total),'{}'::jsonb)
   FROM (SELECT status, count(*)::int total FROM mek_ops_jobs WHERE campaign_id=c.id GROUP BY status) t) counts`;
const jobFields = `
  q.id, q.phone, q.status, q.error, q.attempts, q.rule_kind AS "ruleKind", q.campaign_id AS "campaignId",
  q.template_name AS "templateName", q.language, q.provider_id AS "messageId", q.available_at AS "availableAt"`;
const eligibleAudience = "marketing_opt_in AND ($1 = 'OPTED_IN' OR ($1 = 'PAST_CUSTOMERS' AND stage = 'COMPLETED'))";

export class OperationsError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export async function ensureOperationsSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mek_ops_leads (
      phone text PRIMARY KEY, name text NOT NULL DEFAULT '',
      stage text NOT NULL DEFAULT 'NEW' CHECK (stage IN ('NEW','QUOTE','BOOKED','COMPLETED','LOST')),
      marketing_opt_in boolean NOT NULL DEFAULT false, consent_source text,
      consent_at timestamptz, last_inbound_at timestamptz, imported boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      CHECK (NOT marketing_opt_in OR (consent_source IS NOT NULL AND consent_at IS NOT NULL))
    );
    CREATE TABLE IF NOT EXISTS mek_ops_stage_events (
      id bigserial PRIMARY KEY, phone text NOT NULL REFERENCES mek_ops_leads(phone),
      stage text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS mek_ops_stage_events_date ON mek_ops_stage_events(created_at);
    CREATE TABLE IF NOT EXISTS mek_ops_opt_outs (message_id text PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS mek_ops_rules (
      kind text PRIMARY KEY CHECK (kind IN ('WELCOME','FOLLOW_UP','REMARKETING','AFTER_SALES')),
      enabled boolean NOT NULL DEFAULT false, template_name text NOT NULL DEFAULT '',
      language text NOT NULL DEFAULT 'pt_BR', delay_minutes integer NOT NULL DEFAULT 0 CHECK (delay_minutes >= 0)
    );
    INSERT INTO mek_ops_rules (kind, delay_minutes) VALUES
      ('WELCOME',0),('FOLLOW_UP',1440),('REMARKETING',43200),('AFTER_SALES',0)
      ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS mek_ops_campaigns (
      id uuid PRIMARY KEY, name text NOT NULL, audience text NOT NULL CHECK (audience IN ('PAST_CUSTOMERS','OPTED_IN')),
      template_name text NOT NULL, language text NOT NULL,
      status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','RUNNING','PAUSED','COMPLETED')),
      created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz
    );
    CREATE TABLE IF NOT EXISTS mek_ops_jobs (
      id bigserial PRIMARY KEY, campaign_id uuid REFERENCES mek_ops_campaigns(id),
      rule_kind text REFERENCES mek_ops_rules(kind), source_key text NOT NULL UNIQUE,
      phone text NOT NULL REFERENCES mek_ops_leads(phone), template_name text NOT NULL, language text NOT NULL,
      status text NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','SENDING','SUBMITTED','SENT','DELIVERED','READ','FAILED','UNCERTAIN','SKIPPED')),
      attempts integer NOT NULL DEFAULT 0, provider_id text UNIQUE, error text,
      available_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz, required_stage text,
      CHECK ((campaign_id IS NULL) <> (rule_kind IS NULL))
    );
    CREATE INDEX IF NOT EXISTS mek_ops_jobs_due ON mek_ops_jobs(available_at, id) WHERE status='PENDING';
    CREATE INDEX IF NOT EXISTS mek_ops_jobs_campaign ON mek_ops_jobs(campaign_id, id);
    CREATE INDEX IF NOT EXISTS mek_ops_jobs_welcome ON mek_ops_jobs(phone, available_at) WHERE rule_kind='WELCOME';
    CREATE TABLE IF NOT EXISTS mek_ops_worker (
      id integer PRIMARY KEY CHECK (id=1), next_send_at timestamptz NOT NULL
    );
    INSERT INTO mek_ops_worker (id,next_send_at) VALUES (1,now()) ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS mek_ops_channels (
      channel text NOT NULL, destination_id text NOT NULL, last_event_at timestamptz NOT NULL,
      PRIMARY KEY (channel,destination_id)
    );
  `);
}

export class OperationsStore {
  constructor(pool) {
    this.pool = pool;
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

  async getSummary() {
    const { rows } = await this.pool.query(`
      ${CONVERSATION_ROWS}, day AS (
        SELECT ((now() AT TIME ZONE 'America/Sao_Paulo')::date::timestamp AT TIME ZONE 'America/Sao_Paulo') start
      )
      SELECT
        (SELECT count(DISTINCT conversation_key)::int FROM chat_messages, day
         WHERE COALESCE(received_at,sent_at,created_at) >= day.start) "conversationsToday",
        (SELECT count(*)::int FROM mek_ops_leads, day WHERE created_at >= day.start AND NOT imported) "leadsToday",
        (SELECT count(DISTINCT phone)::int FROM mek_ops_stage_events, day WHERE created_at >= day.start AND stage='QUOTE') "quotesToday",
        (SELECT count(DISTINCT phone)::int FROM mek_ops_stage_events, day WHERE created_at >= day.start AND stage='BOOKED') "bookingsToday"
    `);
    return rows[0];
  }

  async recordChannelActivity(channel, destinationId) {
    await this.pool.query(`INSERT INTO mek_ops_channels VALUES ($1,$2,now())
      ON CONFLICT (channel,destination_id) DO UPDATE SET last_event_at=EXCLUDED.last_event_at`, [channel, destinationId]);
  }

  async getChannelActivity(whatsappId, pageId) {
    const {rows} = await this.pool.query(`SELECT channel,last_event_at AS "lastEventAt" FROM mek_ops_channels
      WHERE (channel='whatsappBusiness' AND destination_id=$1) OR (channel='messenger' AND destination_id=$2)`,
    [whatsappId || null, pageId || null]);
    return Object.fromEntries(rows.map(row => [row.channel, row.lastEventAt]));
  }

  async listLeads({search = "", before = null, limit = 50} = {}) {
    const digits = /^[\d+(). -]+$/.test(search) ? search.replace(/\D/g, "") : "";
    const {rows} = await this.pool.query(
      `SELECT ${leadFields} FROM mek_ops_leads
       WHERE ($1='' OR strpos(lower(name),lower($1))>0 OR ($2<>'' AND strpos(phone,$2)>0))
         AND ($3::text IS NULL OR phone > $3)
       ORDER BY phone LIMIT $4`, [search, digits, before, limit + 1]);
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

  async writeLead(client, {phone, name, stage, marketingOptIn, consentSource, skipAutomation = false}) {
    const {rowCount: created} = await client.query("INSERT INTO mek_ops_leads (phone,imported) VALUES ($1,$2) ON CONFLICT DO NOTHING",
      [phone, skipAutomation]);
    const {rows: [previous]} = await client.query("SELECT stage FROM mek_ops_leads WHERE phone=$1 FOR UPDATE", [phone]);
    const {rows: [lead]} = await client.query(
      `UPDATE mek_ops_leads SET
         name=CASE WHEN $6 AND $2='' THEN name ELSE $2 END,
         stage=CASE WHEN $6 AND NOT $7 THEN stage ELSE $3 END,
         marketing_opt_in=CASE WHEN $6 AND NOT $4 THEN marketing_opt_in ELSE $4 END,
         consent_source=CASE WHEN $6 AND NOT $4 THEN consent_source ELSE $5 END,
         consent_at=CASE WHEN $6 AND NOT $4 THEN consent_at
                         WHEN $4 AND consent_source IS NOT DISTINCT FROM $5 THEN COALESCE(consent_at,now())
                         WHEN $4 THEN now() ELSE NULL END, updated_at=now()
       WHERE phone=$1 RETURNING ${leadFields}`, [phone, name, stage, marketingOptIn, consentSource, skipAutomation, created === 1]);
    if (!skipAutomation) {
      await client.query(`UPDATE mek_ops_jobs SET status='SKIPPED',
          error='Contato já não atende aos critérios do envio.',updated_at=now()
        WHERE phone=$1 AND status='PENDING' AND
          ((required_stage IS NOT NULL AND required_stage<>$2)
           OR (rule_kind IS DISTINCT FROM 'WELCOME' AND NOT $3))`, [phone, stage, marketingOptIn]);
    }
    if (stage !== previous.stage && !skipAutomation) {
      const {rows: [event]} = await client.query(
        "INSERT INTO mek_ops_stage_events (phone,stage) VALUES ($1,$2) RETURNING id", [phone, stage]);
      await client.query(
        `INSERT INTO mek_ops_jobs (rule_kind,source_key,phone,template_name,language,available_at,required_stage)
         SELECT kind,'stage:' || $3::bigint || ':' || kind,$1,template_name,language,
                now() + delay_minutes * interval '1 minute',$2
         FROM mek_ops_rules WHERE enabled AND $4
           AND (($2='QUOTE' AND kind='FOLLOW_UP') OR ($2='COMPLETED' AND kind IN ('AFTER_SALES','REMARKETING')))
         ON CONFLICT DO NOTHING`, [phone, stage, event.id, marketingOptIn]);
    }
    return lead;
  }

  async recordInboundLead({phone, name = "", occurredAt, messageId, optOut = false}) {
    if (!phone) return;
    await this.transaction(async client => {
      await client.query(
        `INSERT INTO mek_ops_leads (phone,name,last_inbound_at) VALUES ($1,$2,$3)
         ON CONFLICT (phone) DO UPDATE SET last_inbound_at=GREATEST(mek_ops_leads.last_inbound_at,EXCLUDED.last_inbound_at),
           name=CASE WHEN mek_ops_leads.name='' THEN EXCLUDED.name ELSE mek_ops_leads.name END`,
        [phone,name,occurredAt]);
      if (optOut) {
        if (messageId) {
          const {rowCount: first} = await client.query(
            "INSERT INTO mek_ops_opt_outs VALUES ($1) ON CONFLICT DO NOTHING", [messageId]);
          if (!first) return;
        }
        const {rowCount} = await client.query(`UPDATE mek_ops_leads
          SET marketing_opt_in=false, consent_source=NULL, consent_at=NULL, updated_at=now()
          WHERE phone=$1 AND (consent_at IS NULL OR consent_at <= $2::timestamptz)`, [phone, occurredAt]);
        if (rowCount) await client.query(`UPDATE mek_ops_jobs
          SET status='SKIPPED',error='Contato cancelou os envios.',updated_at=now()
          WHERE phone=$1 AND status='PENDING'`, [phone]);
        return;
      }
      if (!messageId) return;
      await client.query(
        `INSERT INTO mek_ops_jobs (rule_kind,source_key,phone,template_name,language,available_at,expires_at)
         SELECT kind,'inbound:' || $3,$1,template_name,language,GREATEST(now(),$2::timestamptz + delay_minutes * interval '1 minute'),
                $2::timestamptz + interval '24 hours'
         FROM mek_ops_rules WHERE kind='WELCOME' AND enabled
           AND $2::timestamptz > now() - interval '24 hours'
           AND NOT EXISTS (SELECT 1 FROM mek_ops_jobs WHERE phone=$1 AND rule_kind='WELCOME'
                          AND available_at >= $2::timestamptz - interval '24 hours' AND status<>'SKIPPED')
         ON CONFLICT DO NOTHING`, [phone,occurredAt,messageId]);
    });
  }

  async listRules() {
    const {rows} = await this.pool.query(`SELECT ${ruleFields} FROM mek_ops_rules ORDER BY kind`);
    return rows;
  }

  async saveRule(kind, {enabled, templateName, language, delayMinutes}) {
    const {rows} = await this.pool.query(`UPDATE mek_ops_rules SET enabled=$2,template_name=$3,language=$4,delay_minutes=$5
      WHERE kind=$1 RETURNING ${ruleFields}`, [kind,enabled,templateName,language,delayMinutes]);
    return rows[0] || null;
  }

  async countAudience(audience) {
    const {rows} = await this.pool.query(`SELECT count(*)::int total FROM mek_ops_leads WHERE ${eligibleAudience}`, [audience]);
    return rows[0].total;
  }

  async listCampaigns() {
    const {rows} = await this.pool.query(`SELECT ${campaignFields} FROM mek_ops_campaigns c ORDER BY c.created_at DESC LIMIT 100`);
    return rows;
  }

  async getCampaign(id) {
    const {rows} = await this.pool.query(`SELECT ${campaignFields} FROM mek_ops_campaigns c WHERE c.id=$1`, [id]);
    return rows[0] || null;
  }

  async createCampaign({name,audience,templateName,language}) {
    const id = randomUUID();
    await this.pool.query("INSERT INTO mek_ops_campaigns (id,name,audience,template_name,language) VALUES ($1,$2,$3,$4,$5)",
      [id,name,audience,templateName,language]);
    return this.getCampaign(id);
  }

  async startCampaign(id, expectedAudienceCount) {
    await this.transaction(async client => {
      const {rows: [campaign]} = await client.query("SELECT * FROM mek_ops_campaigns WHERE id=$1 FOR UPDATE", [id]);
      if (!campaign) throw new OperationsError("CAMPAIGN_NOT_FOUND", "Campanha não encontrada.", 404);
      if (campaign.status === "RUNNING") return;
      if (campaign.status === "COMPLETED") throw new OperationsError("CAMPAIGN_COMPLETED", "Esta fila já foi concluída.");
      if (campaign.status === "DRAFT") {
        const result = await client.query(
          `INSERT INTO mek_ops_jobs (campaign_id,source_key,phone,template_name,language,required_stage)
           SELECT $2,'campaign:' || $2::uuid || ':' || phone,phone,$3,$4,
                  CASE WHEN $1='PAST_CUSTOMERS' THEN 'COMPLETED' END FROM mek_ops_leads
           WHERE ${eligibleAudience} ON CONFLICT DO NOTHING`, [campaign.audience,id,campaign.template_name,campaign.language]);
        if (!result.rowCount) throw new OperationsError("EMPTY_AUDIENCE", "Nenhum contato desse público tem autorização registrada.");
        if (result.rowCount !== expectedAudienceCount) {
          throw new OperationsError("AUDIENCE_CHANGED", "O público mudou. Confira o total antes de iniciar.");
        }
      }
      await client.query("UPDATE mek_ops_campaigns SET status='RUNNING',started_at=COALESCE(started_at,now()) WHERE id=$1", [id]);
    });
    return this.getCampaign(id);
  }

  async pauseCampaign(id) {
    await this.pool.query("UPDATE mek_ops_campaigns SET status='PAUSED' WHERE id=$1 AND status='RUNNING'", [id]);
    return this.getCampaign(id);
  }

  async listCampaignJobs(id, {limit=40,before=null} = {}) {
    const {rows} = await this.pool.query(`SELECT ${jobFields} FROM mek_ops_jobs q
      WHERE q.campaign_id=$1 AND ($2::bigint IS NULL OR q.id>$2) ORDER BY q.id LIMIT $3`, [id,before,limit+1]);
    const jobs = rows.slice(0,limit);
    return {jobs,nextBefore:rows.length > limit ? jobs.at(-1).id : null};
  }

  async claimJob() {
    return this.transaction(async client => {
      const {rowCount: permitted} = await client.query(
        "UPDATE mek_ops_worker SET next_send_at=now() + interval '3 seconds' WHERE id=1 AND next_send_at<=now()");
      if (!permitted) return null;
      await client.query(`UPDATE mek_ops_jobs SET status='UNCERTAIN',error='A tentativa anterior terminou sem confirmação.',updated_at=now()
        WHERE status='SENDING' AND updated_at < now() - interval '5 minutes'`);
      await client.query(`UPDATE mek_ops_jobs q SET status='SKIPPED',error='Contato ou regra já não atende aos critérios do envio.',updated_at=now()
        FROM mek_ops_leads l WHERE l.phone=q.phone AND q.status='PENDING' AND (
          q.expires_at<=now()
          OR (q.rule_kind IS DISTINCT FROM 'WELCOME' AND NOT l.marketing_opt_in)
          OR (q.required_stage IS NOT NULL AND l.stage<>q.required_stage)
          OR (q.rule_kind IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM mek_ops_rules r WHERE r.kind=q.rule_kind AND r.enabled
              AND r.template_name=q.template_name AND r.language=q.language))
        )`);
      await client.query(`UPDATE mek_ops_campaigns c SET status='COMPLETED' WHERE status='RUNNING'
        AND NOT EXISTS (SELECT 1 FROM mek_ops_jobs q WHERE q.campaign_id=c.id AND q.status IN ('PENDING','SENDING'))`);
      const {rows: [job]} = await client.query(`
        WITH next AS (
          SELECT q.id FROM mek_ops_jobs q LEFT JOIN mek_ops_campaigns c ON c.id=q.campaign_id
          WHERE q.status='PENDING' AND q.available_at<=now() AND (c.status='RUNNING' OR q.rule_kind IS NOT NULL)
          ORDER BY q.available_at,q.id FOR UPDATE OF q SKIP LOCKED LIMIT 1
        )
        UPDATE mek_ops_jobs q SET status='SENDING',attempts=q.attempts+1,updated_at=now()
        FROM next WHERE q.id=next.id RETURNING ${jobFields}`);
      return job || null;
    });
  }

  async canSendJob(job) {
    const {rowCount} = await this.pool.query(`
      SELECT 1 FROM mek_ops_jobs q JOIN mek_ops_leads l ON l.phone=q.phone
      LEFT JOIN mek_ops_campaigns c ON c.id=q.campaign_id LEFT JOIN mek_ops_rules r ON r.kind=q.rule_kind
      WHERE q.id=$1 AND q.status='SENDING'
        AND (q.rule_kind='WELCOME' OR l.marketing_opt_in)
        AND (q.expires_at IS NULL OR q.expires_at>now())
        AND (q.required_stage IS NULL OR l.stage=q.required_stage)
        AND (c.status='RUNNING' OR (r.enabled AND r.template_name=q.template_name AND r.language=q.language))
    `, [job.id]);
    return rowCount === 1;
  }

  async deferOrSkipJob(id) {
    await this.pool.query(`
      WITH decision AS (
        SELECT q.id, COALESCE(c.status='PAUSED' AND l.marketing_opt_in
          AND (q.required_stage IS NULL OR l.stage=q.required_stage),false) defer
        FROM mek_ops_jobs q JOIN mek_ops_leads l ON l.phone=q.phone
        LEFT JOIN mek_ops_campaigns c ON c.id=q.campaign_id
        WHERE q.id=$1
      )
      UPDATE mek_ops_jobs q SET status=CASE WHEN decision.defer THEN 'PENDING' ELSE 'SKIPPED' END,
        attempts=GREATEST(attempts-1,0), updated_at=now(),
        error=CASE WHEN decision.defer THEN NULL ELSE 'Contato ou regra já não atende aos critérios do envio.' END
      FROM decision WHERE q.id=decision.id AND q.status='SENDING'
    `, [id]);
  }

  async settleJob(id, {status,messageId=null,error=null,retryAfterSeconds=null}) {
    await this.transaction(async client => {
      const {rowCount} = await client.query(`
        UPDATE mek_ops_jobs SET status=$2,provider_id=COALESCE($3,provider_id),error=$4,
          available_at=CASE WHEN $5::integer IS NULL THEN available_at ELSE now()+$5*interval '1 second' END,
          updated_at=now() WHERE id=$1 AND status='SENDING'
      `, [id,status,messageId,error,retryAfterSeconds]);
      if (rowCount && retryAfterSeconds) await client.query(
        "UPDATE mek_ops_worker SET next_send_at=GREATEST(next_send_at,now()+$1::integer*interval '1 second') WHERE id=1",
        [retryAfterSeconds]);
      if (rowCount && messageId) await this.syncOutboundHistory(client, id);
    });
  }

  async recordReceipt({messageId,status,reference}) {
    const jobId = /^mek-ops-([1-9]\d{0,17})$/.exec(reference || "")?.[1] || null;
    await this.transaction(async client => {
      const {rows} = await client.query(`
      UPDATE mek_ops_jobs SET provider_id=COALESCE(provider_id,$1),status=$2,
        error=CASE WHEN $2='FAILED' THEN 'A Meta informou falha na entrega.' ELSE NULL END,updated_at=now()
      WHERE (provider_id=$1 OR (id=$3::bigint AND provider_id IS NULL))
        AND status IN ('SENDING','SUBMITTED','SENT','DELIVERED','READ','UNCERTAIN','FAILED')
        AND CASE
          WHEN $2='FAILED' THEN status IN ('SENDING','SUBMITTED','SENT','UNCERTAIN')
          ELSE COALESCE(array_position(ARRAY['SENT','DELIVERED','READ'],status),0)
            < array_position(ARRAY['SENT','DELIVERED','READ'],$2)
        END RETURNING id
      `, [messageId,status,jobId]);
      for (const {id} of rows) await this.syncOutboundHistory(client, id);
    });
  }

  async syncOutboundHistory(client, jobId) {
    await client.query(`INSERT INTO mek_whatsapp_messages AS previous
      (direction,remote_jid,phone,message_type,content,whatsapp_message_id,status,raw_payload,sent_at,delivered_at,read_at)
      SELECT 'OUTBOUND',phone || '@s.whatsapp.net',phone,'TEMPLATE','Modelo: ' || template_name,provider_id,
             CASE WHEN status='FAILED' THEN 'ERROR' ELSE status END,
             jsonb_build_object('channel','WHATSAPP_BUSINESS','templateName',template_name,'jobId',id::text),
             now(),CASE WHEN status IN ('DELIVERED','READ') THEN now() END,CASE WHEN status='READ' THEN now() END
      FROM mek_ops_jobs WHERE id=$1 AND provider_id IS NOT NULL
      ON CONFLICT (whatsapp_message_id) DO UPDATE SET status=EXCLUDED.status,updated_at=now(),
        delivered_at=COALESCE(previous.delivered_at,EXCLUDED.delivered_at),
        read_at=COALESCE(previous.read_at,EXCLUDED.read_at)
      WHERE previous.raw_payload->>'jobId' = EXCLUDED.raw_payload->>'jobId'`, [jobId]);
  }
}
