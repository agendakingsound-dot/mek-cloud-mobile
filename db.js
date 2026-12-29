import pg from "pg";
import { ensureAccountsSchema, ensureCustomerLabelsSchema } from "./accounts-store.js";
import { ensureMessagingAccountsSchema } from "./message-store.js";
import { ensureOutboundQueueSchema } from "./outbound-queue.js";
import { ensureAutomationSchema } from "./automation-store.js";
import { ensureQuickRepliesSchema } from "./quick-replies.js";
import { ensureConversationArchiveSchema } from "./inbox-store.js";

const { Pool } = pg;

export function createPool() {
  const databaseUrl = process.env.DATABASE_URL || "";

  if (!databaseUrl) {
    return null;
  }

  const url = new URL(databaseUrl);
  const localFixture = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    && url.searchParams.get("sslmode") === "disable";
  for (const option of ["sslmode", "ssl", "uselibpqcompat"]) url.searchParams.delete(option);
  return new Pool({
    connectionString: url.href,
    ssl: localFixture ? false : { rejectUnauthorized: true, ...(process.env.DATABASE_CA_CERT
      ? { ca: process.env.DATABASE_CA_CERT.replace(/\\n/g, "\n") } : {}) },
    max: Number(process.env.DATABASE_POOL_SIZE || 20),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 8000,
  });
}

export async function ensureSchema(pool, accountOptions = {}) {
  if (!pool) {
    throw new Error("DATABASE_URL não configurada.");
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS mek_whatsapp_auth_creds (
      session_id TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS mek_whatsapp_auth_keys (
      session_id TEXT NOT NULL,
      category TEXT NOT NULL,
      key_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (session_id, category, key_id)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS mek_whatsapp_state (
      session_id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'DISCONNECTED',
      phone TEXT,
      display_name TEXT,
      last_connected_at TIMESTAMPTZ,
      last_disconnect_reason TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_mek_whatsapp_auth_keys_session_category
    ON mek_whatsapp_auth_keys (session_id, category)
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS mek_whatsapp_messages (
      id BIGSERIAL PRIMARY KEY,
      request_id TEXT UNIQUE,
      direction TEXT NOT NULL CHECK (direction IN ('INBOUND', 'OUTBOUND')),
      remote_jid TEXT NOT NULL,
      phone TEXT,
      whatsapp_message_id TEXT UNIQUE,
      message_type TEXT NOT NULL DEFAULT 'TEXT',
      content TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      error_code TEXT,
      error_message TEXT,
      raw_payload JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      sent_at TIMESTAMPTZ,
      received_at TIMESTAMPTZ,
      delivered_at TIMESTAMPTZ,
      read_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_mek_whatsapp_messages_phone_created
    ON mek_whatsapp_messages (phone, created_at DESC)
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_mek_whatsapp_messages_direction_created
    ON mek_whatsapp_messages (direction, created_at DESC)
  `);

  await ensureAccountsSchema(pool, accountOptions);
  await ensureConversationArchiveSchema(pool);
  await ensureMessagingAccountsSchema(pool);
  await ensureOutboundQueueSchema(pool);
  await ensureCustomerLabelsSchema(pool);
  await ensureQuickRepliesSchema(pool);
  await ensureAutomationSchema(pool);
}

export async function databaseStatus(pool) {
  if (!pool) {
    return {
      connected: false,
      status: "NOT_CONFIGURED",
      message: "DATABASE_URL não foi encontrada no ambiente.",
    };
  }

  try {
    const result = await pool.query("SELECT NOW() AS now");
    return {
      connected: true,
      status: "CONNECTED",
      serverTime: result.rows[0].now,
    };
  } catch (error) {
    console.error("[DATABASE]", error.code || error.name);
    return {
      connected: false,
      status: "ERROR",
      message: "Falha ao conectar ao PostgreSQL.",
    };
  }
}
