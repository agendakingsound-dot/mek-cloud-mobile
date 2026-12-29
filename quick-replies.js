import { createHash } from "node:crypto";

export const MAX_QUICK_REPLY_MEDIA_BYTES = 5 * 1024 * 1024;

const imageExtensions = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const replyId = /^[1-9]\d{0,18}$/;

const replyFields = `reply.id::text,reply.shortcut,reply.message,
  CASE WHEN reply.media_bytes IS NOT NULL THEN jsonb_build_object(
    'type','IMAGE','mimeType',reply.media_mime_type,'fileName',reply.media_file_name,
    'size',octet_length(reply.media_bytes),'source','LOCAL','sha256',reply.media_sha256
  ) END AS media,
  reply.cta,
  'unavailable_from_provider' AS "mediaSyncStatus"`;

function validId(id) {
  return typeof id === "string" && replyId.test(id) && BigInt(id) <= 9223372036854775807n;
}

function imageError(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}

function isPng(bytes) {
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(pngSignature) ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii", 12, 16) !== "IHDR" ||
      !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20)) return false;
  let hasData = false;
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + size + 12;
    if (end > bytes.length) return false;
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (type === "IDAT" && size > 0) hasData = true;
    if (type === "IEND") return hasData && size === 0 && end === bytes.length;
    offset = end;
  }
  return false;
}

function isJpeg(bytes) {
  if (bytes.length < 16 || bytes.readUInt16BE(0) !== 0xffd8 ||
      bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false;
  let hasFrame = false;
  for (let offset = 2; offset + 4 <= bytes.length;) {
    if (bytes[offset++] !== 0xff) return false;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (offset + 2 > bytes.length) return false;
    const size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size >= bytes.length) return false;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (size < 8 || !bytes.readUInt16BE(offset + 3) || !bytes.readUInt16BE(offset + 5)) return false;
      hasFrame = true;
    }
    if (marker === 0xda) return hasFrame && size >= 6 && offset + size < bytes.length - 2;
    offset += size;
  }
  return false;
}

function isWebP(bytes) {
  if (bytes.length < 20 || bytes.toString("latin1", 0, 4) !== "RIFF" ||
      bytes.readUInt32LE(4) !== bytes.length - 8 || bytes.toString("latin1", 8, 12) !== "WEBP") return false;
  let hasImage = false;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const data = offset + 8;
    offset = data + size + (size % 2);
    if (offset > bytes.length) return false;
    if ((type === "VP8 " && size >= 10 && bytes.readUIntBE(data + 3, 3) === 0x9d012a) ||
        (type === "VP8L" && size >= 5 && bytes[data] === 0x2f) ||
        (type === "ANMF" && size > 16)) hasImage = true;
  }
  return hasImage && offset === bytes.length;
}

const imageChecks = { "image/jpeg": isJpeg, "image/png": isPng, "image/webp": isWebP };

function attachmentName(fileName, extension) {
  if (typeof fileName !== "string") return "resposta-rapida." + extension;
  const safeName = fileName.normalize("NFC").split(/[\\/]/).at(-1)
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "").replace(/[<>:"|?*]/g, "_")
    .replace(/^[.\s]+|[.\s]+$/gu, "").replace(/\.[^.]+$/, "");
  const stem = Array.from(safeName).slice(0, 144).join("") || "resposta-rapida";
  return stem + "." + extension;
}

function validateAttachment({ buffer, mimeType, fileName }) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw imageError("QUICK_REPLY_IMAGE_REQUIRED", "Selecione uma imagem para anexar à resposta.", 400);
  }
  if (buffer.length > MAX_QUICK_REPLY_MEDIA_BYTES) {
    throw imageError("QUICK_REPLY_MEDIA_TOO_LARGE", "A imagem deve ter até 5 MiB.", 413);
  }
  const declared = typeof mimeType === "string" ? mimeType.trim().toLowerCase() : "";
  const mime = declared === "image/jpg" ? "image/jpeg" : declared;
  if (!Object.hasOwn(imageChecks, mime) || !imageChecks[mime](buffer)) {
    throw imageError("QUICK_REPLY_INVALID_IMAGE", "Selecione uma imagem JPEG, PNG ou WebP válida.", 415);
  }
  return { buffer, mime, name: attachmentName(fileName, imageExtensions[mime]),
    sha256: createHash("sha256").update(buffer).digest("hex") };
}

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
    );
    ALTER TABLE mek_quick_replies
      ADD COLUMN IF NOT EXISTS media_bytes bytea,
      ADD COLUMN IF NOT EXISTS media_mime_type text,
      ADD COLUMN IF NOT EXISTS media_file_name text,
      ADD COLUMN IF NOT EXISTS media_sha256 text,
      ADD COLUMN IF NOT EXISTS cta jsonb`);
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
    SELECT ${replyFields} FROM mek_quick_replies reply
    JOIN mek_accounts account ON (account.id,account.session_id)=(reply.account_id,reply.session_id)
    WHERE reply.account_id=$1 AND reply.active
    ORDER BY lower(reply.shortcut),reply.id`, [accountId]);
  return rows;
}

export async function setQuickReplyCta(pool, accountId, id, cta) {
  if (!validId(id)) return null;
  const { rows } = await pool.query(`
    WITH current_account AS (
      SELECT id,session_id FROM mek_accounts WHERE id=$1 AND retired_at IS NULL FOR SHARE
    )
    UPDATE mek_quick_replies reply SET cta=$3::jsonb,updated_at=now()
    FROM current_account account
    WHERE (account.id,account.session_id)=(reply.account_id,reply.session_id)
      AND reply.id=$2 AND reply.active
    RETURNING ${replyFields}`, [accountId, id, cta]);
  return rows[0] ?? null;
}

async function writeQuickReplyMedia(pool, accountId, id, media) {
  const { rows } = await pool.query(`
    WITH current_account AS (
      SELECT id,session_id FROM mek_accounts WHERE id=$1 FOR SHARE
    )
    UPDATE mek_quick_replies reply
    SET media_bytes=$3,media_mime_type=$4,media_file_name=$5,media_sha256=$6,updated_at=now()
    FROM current_account account
    WHERE (account.id,account.session_id)=(reply.account_id,reply.session_id) AND reply.id=$2 AND reply.active
    RETURNING ${replyFields}`,
  [accountId, id, media?.buffer ?? null, media?.mime ?? null, media?.name ?? null, media?.sha256 ?? null]);
  return rows[0] ?? null;
}

export async function replaceQuickReplyMedia(pool, accountId, id, attachment = {}) {
  if (!validId(id)) return null;
  return writeQuickReplyMedia(pool, accountId, id, validateAttachment(attachment));
}

export async function removeQuickReplyMedia(pool, accountId, id) {
  if (!validId(id)) return null;
  return writeQuickReplyMedia(pool, accountId, id, null);
}

export async function getQuickReplyMedia(pool, accountId, id) {
  if (!validId(id)) return null;
  const { rows } = await pool.query(`
    SELECT reply.media_bytes AS buffer,'IMAGE' AS type,reply.media_mime_type AS "mimeType",
      reply.media_file_name AS "fileName",octet_length(reply.media_bytes) AS size,'LOCAL' AS source,
      reply.media_sha256 AS sha256,reply.session_id AS "sessionId"
    FROM mek_quick_replies reply
    JOIN mek_accounts account ON (account.id,account.session_id)=(reply.account_id,reply.session_id)
    WHERE reply.account_id=$1 AND reply.id=$2 AND reply.active AND reply.media_bytes IS NOT NULL`, [accountId, id]);
  return rows[0] ?? null;
}
