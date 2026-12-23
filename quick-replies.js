export async function ensureQuickRepliesSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mek_quick_replies (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      account_id text NOT NULL REFERENCES mek_accounts(id),
      session_id text NOT NULL,
      provider_id text NOT NULL,
      provider_timestamp bigint,
      source text NOT NULL DEFAULT 'WHATSAPP',
      shortcut text NOT NULL,
      message text NOT NULL,
      active boolean NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (account_id,session_id,provider_id)
    )`);
}

export async function saveWhatsAppQuickReply(pool, accountId, sessionId, event) {
  const { providerId, providerTimestamp } = event ?? {};
  if (typeof providerId !== "string" || !providerId.trim() || providerId.length > 128 ||
      /[\u0000-\u001f\u007f]/.test(providerId)) return;
  const active = event.deleted !== true;
  const shortcut = typeof event.shortcut === "string" ? event.shortcut.trim().replace(/^\/+/, "") : "";
  const message = typeof event.message === "string" ? event.message : "";
  if (active && (!shortcut || shortcut.length > 100 || !message.trim() || message.length > 65536 ||
      shortcut.includes("\0") || message.includes("\0"))) return;
  const timestamp = typeof providerTimestamp === "string" && /^\d{1,19}$/.test(providerTimestamp) &&
    BigInt(providerTimestamp) <= 9223372036854775807n ? providerTimestamp : null;
  await pool.query(`
    INSERT INTO mek_quick_replies AS saved
      (account_id,session_id,provider_id,provider_timestamp,shortcut,message,active)
    SELECT id,$2,$3,$4,$5,$6,$7 FROM mek_accounts
    WHERE id=$1 AND provider='BAILEYS' AND ($2=session_id OR $2=pending_session_id)
    ON CONFLICT (account_id,session_id,provider_id) DO UPDATE
      SET provider_timestamp=EXCLUDED.provider_timestamp,shortcut=EXCLUDED.shortcut,
          message=EXCLUDED.message,active=EXCLUDED.active,updated_at=now()
    WHERE (saved.provider_timestamp IS NULL OR EXCLUDED.provider_timestamp >= saved.provider_timestamp)
      AND (saved.active OR NOT EXCLUDED.active OR
        (EXCLUDED.provider_timestamp IS NOT NULL AND
          (saved.provider_timestamp IS NULL OR EXCLUDED.provider_timestamp > saved.provider_timestamp)))
      AND (saved.provider_timestamp,saved.shortcut,saved.message,saved.active)
        IS DISTINCT FROM (EXCLUDED.provider_timestamp,EXCLUDED.shortcut,EXCLUDED.message,EXCLUDED.active)`,
  [accountId, sessionId, providerId, timestamp, active ? shortcut : "", active ? message : "", active]);
}

export async function listQuickReplies(pool, accountId) {
  const { rows } = await pool.query(`
    SELECT reply.id::text,reply.shortcut,reply.message FROM mek_quick_replies reply
    JOIN mek_accounts account ON (account.id,account.session_id)=(reply.account_id,reply.session_id)
    WHERE reply.account_id=$1 AND reply.active
    ORDER BY lower(reply.shortcut),reply.id`, [accountId]);
  return rows;
}
