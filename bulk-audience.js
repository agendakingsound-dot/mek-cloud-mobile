import { createHash } from "node:crypto";
import { ERP_EVENTS } from "./automation-model.js";
import { PHONE_PATTERN } from "./identity-resolver.js";
import { normalizePairingPhone } from "./whatsapp.js";

const audiences = ["OPTED_IN", "PAST_CUSTOMERS"];
const stages = ["NEW", "QUOTE", "BOOKED", "COMPLETED", "LOST"];
const keys = ["labelId", "stage", "source", "from", "to", "birthdayMonth", "reservation", "quote", "phones"];
const phonePattern = new RegExp(PHONE_PATTERN);
const uuidPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const calendar = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
});

function invalid(field) {
  throw Object.assign(new Error(`Confira o filtro ${field}.`), { code: "INVALID_BULK_FILTERS", status: 400 });
}

function day(value) {
  if (typeof value !== "string" || !dayPattern.test(value) || value.startsWith("0000-")) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
}

function localDay(value) {
  if (!value) return null;
  if (typeof value === "string" && dayPattern.test(value)) return day(value);
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? calendar.format(date) : null;
}

function localPhone(value) {
  if (typeof value !== "string") return null;
  try { return normalizePairingPhone(value); } catch { return null; }
}

function storedPhone(value) {
  return typeof value === "string" && phonePattern.test(value.trim()) ? value.trim() : localPhone(value);
}

export function normalizeBulkFilters(filters = {}) {
  if (!filters || typeof filters !== "object" || Array.isArray(filters) ||
      Object.keys(filters).some(key => !keys.includes(key))) invalid("público");
  const result = {};
  for (const field of ["labelId", "stage", "source", "from", "to"]) {
    const value = filters[field];
    if (value == null || value === "") continue;
    if (typeof value !== "string" || value.length > 120 || !value.trim()) invalid(field);
    result[field] = value.trim();
  }
  if (result.labelId) {
    if (!uuidPattern.test(result.labelId)) invalid("etiqueta");
    result.labelId = result.labelId.toLowerCase();
  }
  if (result.stage && !stages.includes(result.stage)) invalid("etapa");
  if ((result.from && !day(result.from)) || (result.to && !day(result.to)) ||
      (result.from && result.to && result.from > result.to)) invalid("período");
  if (filters.birthdayMonth != null) {
    if (!Number.isInteger(filters.birthdayMonth) || filters.birthdayMonth < 1 || filters.birthdayMonth > 12) invalid("mês de aniversário");
    result.birthdayMonth = filters.birthdayMonth;
  }
  for (const field of ["reservation", "quote"]) {
    if (filters[field] == null) continue;
    if (typeof filters[field] !== "boolean") invalid(field);
    if (filters[field]) result[field] = true;
  }
  if (filters.phones != null) {
    if (!Array.isArray(filters.phones) || filters.phones.length > 1000 ||
        filters.phones.some(phone => typeof phone !== "string" || phone.length > 120)) invalid("lista de telefones");
    result.phones = filters.phones.map(phone => phone.trim());
  }
  return result;
}

const audienceRows = `
  WITH event_data AS (
    SELECT payload->>'customerId' AS customer_id,payload->>'type' AS kind,
           payload->>'timestamp' AS event_at,received_at,id,
           COALESCE(payload->>'eventDate',payload#>>'{metadata,event,date}') AS event_date,
           COALESCE(payload#>>'{metadata,service,name}',payload#>>'{metadata,event,service}') AS service,
           payload#>>'{metadata,promotion,code}' AS coupon
    FROM mek_automation_events
    WHERE account_id=$1 AND payload->>'customerId' IS NOT NULL AND payload->>'type'=ANY($3::text[])
  ), event_facts AS (
    SELECT customer_id,
      bool_or(kind IN ('RESERVATION_CREATED','RESERVATION_CONFIRMED','RESERVATION_UPDATED')) AS has_reservation,
      bool_or(kind IN ('QUOTE_CREATED','QUOTE_SENT')) AS has_quote,
      min(event_at) FILTER (WHERE kind IN ('CUSTOMER_CREATED','REGISTRATION_COMPLETED')) AS registration,
      (array_agg(event_date ORDER BY event_at DESC NULLS LAST,received_at DESC,id DESC)
        FILTER (WHERE event_date IS NOT NULL))[1] AS event_date,
      (array_agg(service ORDER BY event_at DESC NULLS LAST,received_at DESC,id DESC)
        FILTER (WHERE service IS NOT NULL))[1] AS service,
      (array_agg(coupon ORDER BY event_at DESC NULLS LAST,received_at DESC,id DESC)
        FILTER (WHERE coupon IS NOT NULL))[1] AS coupon
    FROM event_data GROUP BY customer_id
  ), people AS (
    SELECT 'LEAD' AS kind,phone AS key,phone,name,stage,NULL::text AS source,created_at AS observed_at,
      created_at::text AS registered_at,NULL::text AS birth_date,false AS labeled,
      marketing_opt_in AND NULLIF(btrim(consent_source),'') IS NOT NULL AND consent_at<=now() AS consent,
      false AS has_reservation,false AS has_quote,NULL::text AS event_date,NULL::text AS service,NULL::text AS coupon
    FROM mek_ops_leads WHERE account_id=$1
    UNION ALL
    SELECT 'CRM','mek:' || c.id,c.phone,c.name,NULL,c.source,c.created_at,c.created_at::text,NULL,
      EXISTS(SELECT 1 FROM mek_customer_labels label WHERE label.account_id=$1 AND label.customer_id=c.id AND label.label_id=$2),
      false,f.has_reservation,f.has_quote,COALESCE(to_char(c.event_date AT TIME ZONE 'America/Sao_Paulo','YYYY-MM-DD'),f.event_date),
      f.service,f.coupon
    FROM mek_customers c LEFT JOIN event_facts f ON f.customer_id='mek:' || c.id
    WHERE c.account_id=$1 AND c.merged_into IS NULL
    UNION ALL
    SELECT 'ERP',s.customer_id,s.customer->>'phone',s.customer->>'name',s.customer->>'stage',
      COALESCE(s.customer->>'source',s.customer->>'origin',s.customer->>'origem'),s.observed_at,
      COALESCE(s.customer->>'created_at',s.customer->>'registration_date',f.registration),
      COALESCE(s.customer->>'birth_date',s.customer->>'data_nascimento'),false,false,
      f.has_reservation,f.has_quote,COALESCE(f.event_date,s.customer->>'event_date'),
      COALESCE(f.service,s.customer->>'service'),COALESCE(s.customer->>'coupon',s.customer->>'cupom',f.coupon)
    FROM mek_automation_subjects s LEFT JOIN event_facts f ON f.customer_id=s.customer_id
    WHERE s.account_id=$1
  )
  SELECT people.*,directory.id AS crm_id FROM people
  LEFT JOIN mek_crm_identity_directory directory ON directory.identity_key='phone:' || people.phone
  ORDER BY kind,observed_at DESC,key`;

function cleanValue(value, size) {
  return typeof value === "string" ? (value.trim().slice(0, size) || null) : null;
}

function combine(rows) {
  const lead = rows.find(row => row.kind === "LEAD");
  const crm = rows.find(row => row.kind === "CRM");
  const stage = lead?.stage ?? rows.find(row => stages.includes(row.stage))?.stage;
  const registered = rows.map(row => localDay(row.registered_at)).filter(Boolean).sort()[0];
  const birthDate = rows.map(row => day(row.birth_date)).find(Boolean);
  const values = field => rows.map(row => cleanValue(row[field], 120)).filter(Boolean);
  const globalId = rows.find(row => row.crm_id)?.crm_id;
  return {
    eligible: rows.some(row => row.kind === "LEAD" && row.consent),
    stage, registered, birthdayMonth: birthDate ? Number(birthDate.slice(5, 7)) : null,
    sources: values("source").map(source => source.toLocaleLowerCase("pt-BR")),
    labeled: rows.some(row => row.labeled),
    reservation: stage === "BOOKED" || rows.some(row => row.has_reservation),
    quote: stage === "QUOTE" || rows.some(row => row.has_quote),
    customerKey: globalId ? `crm:${globalId}` : crm?.key,
    variables: { nome: cleanValue(lead?.name, 120) ?? values("name")[0] ?? null,
      data_evento: rows.map(row => localDay(row.event_date)).find(Boolean) ?? null,
      servico: values("service")[0] ?? null, cupom: values("coupon")[0] ?? null },
  };
}

function includesContact(contact, audience, filters) {
  return (audience !== "PAST_CUSTOMERS" || contact.stage === "COMPLETED") &&
    (!filters.stage || contact.stage === filters.stage) &&
    (!filters.labelId || contact.labeled) &&
    (!filters.source || contact.sources.includes(filters.source.toLocaleLowerCase("pt-BR"))) &&
    (!filters.from || (contact.registered && contact.registered >= filters.from)) &&
    (!filters.to || (contact.registered && contact.registered <= filters.to)) &&
    (!filters.birthdayMonth || contact.birthdayMonth === filters.birthdayMonth) &&
    (!filters.reservation || contact.reservation) &&
    (!filters.quote || contact.quote);
}

export async function bulkAudienceChoices(client, ownerAccountId) {
  const { rows: labels } = await client.query(
    "SELECT id,name FROM mek_labels WHERE account_id=$1 ORDER BY lower(name),id", [ownerAccountId],
  );
  return { labels };
}

export async function bulkAudience(client, ownerAccountId, { audience, filters: input } = {}) {
  if (!audiences.includes(audience)) throw Object.assign(new Error("Selecione um público válido."),
    { code: "INVALID_BULK_AUDIENCE", status: 400 });
  const filters = normalizeBulkFilters(input);
  const { rows } = await client.query(audienceRows, [ownerAccountId, filters.labelId ?? null, ERP_EVENTS]);
  // The period is the first recorded registration date in the Brasília time zone.
  const groups = new Map();
  const stats = { found: 0, duplicates: 0, optOut: 0, invalid: 0, ineligible: 0, eligible: 0 };
  for (const row of rows) {
    const phone = storedPhone(row.phone);
    if (!phone) {
      if (!filters.phones && includesContact(combine([row]), audience, filters)) {
        stats.found++;
        stats.invalid++;
      }
      continue;
    }
    if (!groups.has(phone)) groups.set(phone, []);
    groups.get(phone).push(row);
  }

  const contacts = new Map([...groups].map(([phone, records]) => [phone, combine(records)]));
  const counts = new Map();
  if (filters.phones) {
    stats.found += filters.phones.length;
    for (const entry of filters.phones) {
      const phone = groups.has(entry) ? entry : localPhone(entry);
      if (phone) counts.set(phone, (counts.get(phone) ?? 0) + 1);
      else stats.invalid++;
    }
  } else {
    for (const [phone, contact] of contacts) {
      if (!includesContact(contact, audience, filters)) continue;
      const count = groups.get(phone).length;
      counts.set(phone, count);
      stats.found += count;
    }
  }

  const phones = [...counts.keys()].sort();
  const { rows: optOuts } = phones.length ? await client.query(
    "SELECT DISTINCT phone FROM mek_ops_opt_outs WHERE phone=ANY($1::text[])", [phones],
  ) : { rows: [] };
  const optedOut = new Set(optOuts.map(row => row.phone));
  const recipients = [];
  for (const phone of phones) {
    stats.duplicates += counts.get(phone) - 1;
    if (optedOut.has(phone)) {
      stats.optOut++;
      continue;
    }
    const contact = contacts.get(phone);
    if (!contact?.eligible || !includesContact(contact, audience, filters)) {
      stats.ineligible++;
      continue;
    }
    recipients.push({ phone, customerKey: contact.customerKey ?? `phone:${phone}`, variables: contact.variables });
  }
  stats.eligible = recipients.length;
  const digest = createHash("sha256").update(JSON.stringify([ownerAccountId, audience, filters, stats, recipients])).digest("hex");
  return { ...stats, digest, recipients };
}
