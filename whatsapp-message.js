const wrappers = [
  "ephemeralMessage", "viewOnceMessage", "viewOnceMessageV2", "viewOnceMessageV2Extension",
  "documentWithCaptionMessage", "editedMessage", "associatedChildMessage", "groupMentionedMessage",
  "groupStatusMessage", "groupStatusMessageV2",
];

const mediaFields = [
  ["imageMessage", "IMAGE"], ["audioMessage", "AUDIO"], ["videoMessage", "VIDEO"],
  ["documentMessage", "DOCUMENT"], ["stickerMessage", "STICKER"],
];

function plainText(value, limit) {
  if (typeof value !== "string") return null;
  const clean = value.replace(/\0/g, "").slice(0, limit).toWellFormed();
  return clean.trim() ? clean : null;
}

function unsignedNumber(value) {
  if (value == null) return null;
  const raw = typeof value === "object" ? String(value) : value;
  if (typeof raw === "number") {
    return Number.isFinite(raw) && Number.isInteger(raw) && raw >= 0 ? Math.min(raw, Number.MAX_SAFE_INTEGER) : null;
  }
  if (typeof raw !== "string" || !/^\d{1,24}$/.test(raw)) return null;
  return Math.min(Number(raw), Number.MAX_SAFE_INTEGER);
}

export function providerMessageTime(value) {
  const seconds = unsignedNumber(value);
  const milliseconds = seconds == null ? NaN : seconds * 1000;
  if (!seconds || !Number.isFinite(milliseconds) || milliseconds > 8.64e15) return null;
  return { seconds, occurredAt: new Date(milliseconds).toISOString() };
}

function unwrap(input) {
  let content = input?.message ?? input;
  let viewOnce = false;
  for (let depth = 0; depth < 20; depth++) {
    const key = wrappers.find(field => content?.[field]?.message && typeof content[field].message === "object");
    if (!key) break;
    if (key.startsWith("viewOnce")) viewOnce = true;
    content = content[key].message;
  }
  return { content, viewOnce };
}

function readContact(contact) {
  const name = plainText(contact?.displayName, 180);
  const card = plainText(contact?.vcard, 16000);
  const phones = new Set();
  for (const line of card?.replace(/\r?\n[ \t]/g, "").split(/\r?\n/) ?? []) {
    const match = /^(?:[a-z0-9-]+\.)?TEL(?:;[^:]*)?:(?:tel:)?([+\d\s().-]+)$/i.exec(line);
    if (!match) continue;
    const value = match[1].replace(/[^\d+]/g, "");
    if (/^\+?[1-9]\d{6,14}$/.test(value)) phones.add(value);
    if (phones.size >= 10) break;
  }
  return { name, phones: [...phones] };
}

function readLocation(location, live) {
  const latitude = location?.degreesLatitude;
  const longitude = location?.degreesLongitude;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null;
  return { latitude, longitude, name: plainText(location.name, 180), address: plainText(location.address, 520),
    ...(live ? { live: true } : {}) };
}

export function safeWhatsAppMediaUrl(value) {
  if (!(value instanceof URL) && (typeof value !== "string" || value.length > 4096)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !url.hostname.endsWith(".whatsapp.net")) return null;
    return url.href;
  } catch {
    return null;
  }
}

function mediaPacket(key, field, value) {
  if (!(value.mediaKey instanceof Uint8Array) || value.mediaKey.byteLength !== 32) return null;
  const url = safeWhatsAppMediaUrl(value.url);
  const directPath = typeof value.directPath === "string" && value.directPath.length <= 4096 &&
    /^\/(?!\/)[^\s\\\x00-\x1f\x7f]*$/.test(value.directPath) ? value.directPath : null;
  if (!url && !directPath) return null;
  return { key, message: { [field]: { mediaKey: value.mediaKey, url, directPath } } };
}

// Accepts a Baileys message or its inner payload. The provider packet remains
// private to the lazy loader and never becomes part of the visible metadata.
export function extractMessageContent(message, openMedia) {
  const { content, viewOnce } = unwrap(message);
  const wrapperDetails = viewOnce ? { viewOnce: true } : {};
  const text = [content?.conversation, content?.extendedTextMessage?.text, content?.buttonsResponseMessage?.selectedDisplayText,
    content?.listResponseMessage?.title, content?.templateButtonReplyMessage?.selectedDisplayText,
    content?.interactiveResponseMessage?.body?.text].map(value => plainText(value, 65536)).find(Boolean);
  if (text) return { type: "TEXT", text, details: wrapperDetails, media: null };

  for (const [field, mediaType] of mediaFields) {
    const value = content?.[field];
    if (!value || typeof value !== "object") continue;
    const type = mediaType === "AUDIO" && value.ptt === true ? "PTT" : mediaType;
    const mime = typeof value.mimetype === "string" ? value.mimetype.split(";", 1)[0].trim().toLowerCase() : null;
    const metadata = {
      mediaType: type,
      mimeType: mime && /^[a-z\d][a-z\d!#$&^_.+-]{0,63}\/[a-z\d][a-z\d!#$&^_.+-]{0,127}$/.test(mime) ? mime : null,
      fileName: typeof value.fileName === "string"
        ? plainText(value.fileName.split(/[\\/]/).at(-1).replace(/[\x00-\x1f\x7f]/g, ""), 255) : null,
      duration: unsignedNumber(value.seconds),
      caption: plainText(value.caption, 4096),
      declaredSize: unsignedNumber(value.fileLength),
    };
    const packet = typeof openMedia === "function" ? mediaPacket(message?.key, field, value) : null;
    return {
      type, text: metadata.caption ?? metadata.fileName, details: { ...wrapperDetails, ...metadata },
      media: packet ? { ...metadata, download: signal => openMedia(packet, signal) } : null,
    };
  }

  if (content?.contactMessage || content?.contactsArrayMessage) {
    const contacts = content.contactMessage ? [readContact(content.contactMessage)] :
      (Array.isArray(content.contactsArrayMessage.contacts) ? content.contactsArrayMessage.contacts.slice(0, 20).map(readContact) : []);
    return { type: "CONTACT", text: plainText(content.contactsArrayMessage?.displayName, 180) ?? contacts[0]?.name ?? null,
      details: { ...wrapperDetails, contact: contacts[0] ?? null, ...(contacts.length > 1 ? { contacts } : {}) }, media: null };
  }

  if (content?.locationMessage || content?.liveLocationMessage) {
    const value = content.locationMessage ?? content.liveLocationMessage;
    const location = readLocation(value, Boolean(content.liveLocationMessage && !content.locationMessage));
    return { type: "LOCATION", text: location?.name ?? null, details: { ...wrapperDetails, location }, media: null };
  }

  const key = Object.keys(content || {}).find(field => field.endsWith("Message") && field !== "senderKeyDistributionMessage");
  return { type: key?.replace(/Message$/, "").toUpperCase() || "UNKNOWN", text: null, details: wrapperDetails, media: null };
}
