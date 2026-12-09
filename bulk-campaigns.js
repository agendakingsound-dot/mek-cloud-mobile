import { createHash } from "node:crypto";
import { bulkAudience, normalizeBulkFilters } from "./bulk-audience.js";
import { OperationsError } from "./operations-store.js";

const fields = new Set(["nome", "data_evento", "servico", "cupom"]);
const senderId = /^[A-Za-z0-9_-]{1,64}$/;

export function bulkConfig(data) {
  const { senderAccountId = "AUTO", variables = [], media = null } = data;
  if (typeof senderAccountId !== "string" || !senderId.test(senderAccountId)) {
    throw new OperationsError("INVALID_SENDER", "Selecione uma conta de envio válida.", 400);
  }
  if (!Array.isArray(variables) || variables.length > 20 || variables.some(value =>
    typeof value !== "string" || !value.trim() || value.length > 500 ||
    [...value.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].some(([, key]) => !fields.has(key)) ||
    /[{}]/.test(value.replace(/\{\{\s*\w+\s*\}\}/g, "")))) {
    throw new OperationsError("INVALID_PARAMETERS", "Confira os valores e variáveis do modelo.", 400);
  }
  if (media && (!["image","video","document"].includes(media.type) || typeof media.id !== "string" || !/^\d{5,40}$/.test(media.id))) {
    throw new OperationsError("INVALID_MEDIA", "Informe o tipo e o ID oficial da mídia.", 400);
  }
  return { senderAccountId, filters: normalizeBulkFilters(data.filters), variables,
    media: media ? { type: media.type.toUpperCase(), id: media.id } : null };
}

export function bulkSenders(owner, accounts, selector = "AUTO") {
  return [...new Map([owner, ...accounts].filter(Boolean).map(account => [account.id, account])).values()]
    .filter(account => !account.retiring && (selector === "AUTO" || account.id === selector) &&
      account.meta?.getChannelStatus().whatsappBusiness.status === "CONFIGURED");
}

export const isBulkSuppressed = (phone) => `EXISTS (SELECT 1 FROM mek_ops_opt_outs o WHERE o.phone=${phone})`;

function parameters(config, recipient) {
  return config.variables.map(value => value.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key) => {
    const variable = recipient.variables[key];
    return variable == null || String(variable).trim() === "" ? "\0" : String(variable);
  }));
}

export class BulkCampaigns {
  constructor(store) {
    this.store = store;
    this.accountId = store.accountId;
  }

  async audience(campaign, client = this.store.pool, testPhone = null) {
    const { bulk, audience } = campaign;
    const result = await bulkAudience(client, this.accountId, testPhone
      ? { audience: "OPTED_IN", filters: { phones: [testPhone] } } : { audience, filters: bulk.filters });
    const recipients = result.recipients.map(recipient => ({
      phone: recipient.phone, customerKey: recipient.customerKey, bodyValues: parameters(bulk, recipient),
    })).filter(recipient => recipient.bodyValues.every(value => !value.includes("\0") && value.trim().length <= 500));
    const ineligible = result.ineligible + result.recipients.length - recipients.length;
    const digest = createHash("sha256").update(JSON.stringify([result.digest, recipients])).digest("hex");
    return { found: result.found, duplicates: result.duplicates, optOut: result.optOut, invalid: result.invalid,
      eligible: recipients.length, ineligible, digest, recipients };
  }

  preview(campaign) {
    return this.audience(campaign).then(({ recipients, ...preview }) => preview);
  }

  async lock(client, id) {
    const { rows: [campaign] } = await client.query(`
      SELECT c.id,c.name,c.audience,c.status,c.bulk_config AS bulk,c.template_name AS "templateName",c.language,
        c.cancelled_at FROM mek_ops_campaigns c WHERE c.id=$1 AND c.account_id=$2 FOR UPDATE`, [id, this.accountId]);
    if (!campaign?.bulk) throw new OperationsError("CAMPAIGN_NOT_FOUND", "Campanha em massa não encontrada.", 404);
    return campaign;
  }

  async queue(client, campaign, recipients, scheduledAt, isTest = false) {
    const { bulk } = campaign;
    const { rows, rowCount } = await client.query(`
      INSERT INTO mek_ops_jobs(account_id,campaign_id,source_key,phone,template_name,language,available_at,bulk_payload,is_test)
      SELECT $1,$2,$3 || COALESCE(NULLIF(r."customerKey",''),r.phone),r.phone,$4,$5,COALESCE($6::timestamptz,now()),
        jsonb_build_object('senderAccountId',$7::text,'values',r."bodyValues",'media',$8::jsonb),$9
      FROM jsonb_to_recordset($10::jsonb) AS r(phone text,"customerKey" text,"bodyValues" jsonb)
      JOIN mek_ops_leads l ON (l.account_id,l.phone)=($1,r.phone)
      WHERE l.marketing_opt_in AND NOT ${isBulkSuppressed("r.phone")}
      ON CONFLICT (account_id,source_key) DO NOTHING
      RETURNING id,status,is_test AS "isTest"`,
    [this.accountId,campaign.id,`bulk:${campaign.id}:${isTest ? "test" : "send"}:`,campaign.templateName,campaign.language,
      scheduledAt,bulk.senderAccountId,JSON.stringify(bulk.media),isTest,JSON.stringify(recipients)]);
    return { rows, rowCount };
  }

  async start(id, digest, scheduledAt) {
    await this.store.transaction(async client => {
      const campaign = await this.lock(client, id);
      if (campaign.cancelled_at || campaign.status === "COMPLETED") {
        throw new OperationsError("CAMPAIGN_COMPLETED", "Esta fila já foi encerrada.");
      }
      if (campaign.status === "RUNNING") return;
      if (campaign.status === "DRAFT") {
        const { recipients, ...preview } = await this.audience(campaign, client);
        if (digest !== preview.digest) throw new OperationsError("AUDIENCE_CHANGED", "Confira a prévia atual antes de iniciar.");
        if (!preview.eligible) throw new OperationsError("EMPTY_AUDIENCE", "Nenhum contato está apto para esta campanha.");
        const { rowCount } = await this.queue(client, campaign, recipients, scheduledAt);
        if (rowCount !== preview.eligible) throw new OperationsError("AUDIENCE_CHANGED", "O público mudou. Atualize a prévia.");
        await client.query("UPDATE mek_ops_campaigns SET bulk_preview=$3,scheduled_at=$4 WHERE id=$1 AND account_id=$2",
          [id,this.accountId,JSON.stringify(preview),scheduledAt]);
      }
      await client.query("UPDATE mek_ops_campaigns SET status='RUNNING',started_at=COALESCE(started_at,now()) WHERE id=$1 AND account_id=$2",
        [id,this.accountId]);
    });
    return this.store.getCampaign(id);
  }

  async test(id, phone) {
    return this.store.transaction(async client => {
      const campaign = await this.lock(client,id);
      if (campaign.status !== "DRAFT" && campaign.status !== "RUNNING") {
        throw new OperationsError("TEST_NOT_AVAILABLE", "O teste está disponível para campanhas em edição ou em execução.");
      }
      const { recipients } = await this.audience(campaign,client,phone);
      if (!recipients.length) throw new OperationsError("TEST_CONTACT_NOT_ELIGIBLE", "Use um contato de teste com autorização e dados do modelo.");
      const { rows: [job] } = await this.queue(client,campaign,recipients,null,true);
      if (job) return job;
      const { rows: [existing] } = await client.query(`SELECT id,status,is_test AS "isTest" FROM mek_ops_jobs
        WHERE account_id=$1 AND campaign_id=$2 AND phone=$3 AND is_test`,[this.accountId,id,phone]);
      if (!existing) throw new OperationsError("TEST_CONTACT_NOT_ELIGIBLE", "A autorização do contato mudou.");
      return existing;
    });
  }

  async cancel(id) {
    await this.store.transaction(async client => {
      const campaign = await this.lock(client,id);
      if (campaign.cancelled_at || campaign.status === "COMPLETED") return;
      await client.query("UPDATE mek_ops_campaigns SET status='COMPLETED',cancelled_at=now() WHERE id=$1 AND account_id=$2",[id,this.accountId]);
      await client.query(`UPDATE mek_ops_jobs SET status='SKIPPED',bulk_outcome='CANCELLED',updated_at=now()
        WHERE account_id=$1 AND campaign_id=$2 AND status='PENDING'`,[this.accountId,id]);
    });
    return this.store.getCampaign(id);
  }

  async retry(id) {
    const retried = await this.store.transaction(async client => {
      const campaign = await this.lock(client,id);
      if (campaign.cancelled_at || campaign.status === "DRAFT") return 0;
      const { rowCount } = await client.query(`UPDATE mek_ops_jobs q
        SET status='PENDING',available_at=now(),updated_at=now(),error=NULL
        FROM mek_ops_leads l WHERE q.account_id=$1 AND q.campaign_id=$2 AND q.status='FAILED'
          AND q.provider_id IS NULL AND NOT q.is_test AND q.attempts<8 AND NOT ${isBulkSuppressed("q.phone")}
          AND (l.account_id,l.phone)=(q.account_id,q.phone) AND l.marketing_opt_in`,[this.accountId,id]);
      if (rowCount && campaign.status === "COMPLETED") {
        await client.query("UPDATE mek_ops_campaigns SET status='RUNNING' WHERE id=$1 AND account_id=$2",[id,this.accountId]);
      }
      return rowCount;
    });
    return { campaign: await this.store.getCampaign(id), retried };
  }
}
