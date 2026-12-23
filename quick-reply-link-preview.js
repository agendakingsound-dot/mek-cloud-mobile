import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Agent, request } from "undici";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.resolve("@whiskeysockets/baileys")), "utf8"));
const [major, minor, patch] = version.split(".").map(Number);
const previewEnabled = /^\d+\.\d+\.\d+$/.test(version) && (major > 7 || major === 7 && (minor > 0 || patch >= 2));

function isPublicIPv4(address) {
  if (isIP(address) !== 4) return false;
  const [a, b, c] = address.split(".").map(Number);
  return a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 100 && b >= 64 && b <= 127) &&
    !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || b === 0 && [0, 2].includes(c) || b === 88 && c === 99)) &&
    !(a === 198 && ([18, 19].includes(b) || b === 51 && c === 100)) &&
    !(a === 203 && b === 0 && c === 113);
}

function publicUrl(value, base) {
  const url = new URL(value, base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port ||
      !url.hostname.includes(".") || url.hostname.length > 253) return null;
  const host = url.hostname.replace(/\.$/, "");
  if (isIP(host)) return isPublicIPv4(host) ? url : null;
  if (!host.includes(".") || /\.(?:localhost|local|internal|lan|onion|test|invalid|home\.arpa)$/i.test(host)) return null;
  return url;
}

async function fetchBounded(url, { resolve, send, signal, limit, type }) {
  signal.throwIfAborted();
  const records = isIP(url.hostname) ? [{ address: url.hostname }] : await Promise.race([
    resolve(url.hostname, { family: 4, all: true }),
    delay(900, [], { ref: false }),
  ]);
  if (!records.length || records.some(({ address }) => !isPublicIPv4(address))) return null;
  signal.throwIfAborted();
  const [{ address }] = records;
  // Pin the checked address for the connection while preserving Host and TLS verification.
  const dispatcher = new Agent({ connect: { lookup: (_host, options, callback) => {
    if (options.all) callback(null, [{ address, family: 4 }]);
    else callback(null, address, 4);
  } } });
  let body;
  try {
    const response = await send(url, { dispatcher, signal, maxRedirections: 0,
      headersTimeout: 1500, bodyTimeout: 1500, headers: { accept: type, "accept-encoding": "identity" } });
    body = response.body;
    const mime = String(response.headers["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase();
    const encoding = response.headers["content-encoding"];
    if (response.statusCode !== 200 || mime !== type || (encoding && encoding !== "identity") ||
        Number(response.headers["content-length"] || 0) > limit) return null;
    const chunks = [];
    let size = 0;
    for await (const chunk of body) {
      size += chunk.length;
      if (size > limit) return null;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  } finally {
    body?.destroy?.();
    await dispatcher.destroy().catch(() => {});
  }
}

function readableText(value, limit = 240) {
  const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return (value ?? "").replace(/&(#x[\da-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|nbsp);/gi, (literal, code) => {
    if (code[0] !== "#") return entities[code.toLowerCase()] ?? literal;
    const number = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return number > 0 && number <= 0x10ffff && (number < 0xd800 || number > 0xdfff) ? String.fromCodePoint(number) : "";
  }).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit);
}

function pageMetadata(html) {
  const head = html.split(/<\/head\s*>|<body\b/i, 1)[0]
    .replace(/<!--[\s\S]*?-->|<(script|style|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  const tags = new Map();
  for (const [meta] of head.matchAll(/<meta\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi)) {
    const attributes = Object.fromEntries([...meta.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))/g)]
      .map(([, name, double, single, plain]) => [name.toLowerCase(), double ?? single ?? plain]));
    const key = (attributes.property ?? attributes.name)?.toLowerCase();
    if (key && attributes.content && !tags.has(key)) tags.set(key, attributes.content);
  }
  return {
    title: readableText(tags.get("og:title") || head.match(/<title\b[^>]*>([^<]*)<\/title\s*>/i)?.[1], 160),
    description: readableText(tags.get("og:description") || tags.get("description")),
    image: readableText(tags.get("og:image:secure_url") || tags.get("og:image"), 1500),
  };
}

function smallJpeg(data) {
  if (!data || data.length < 12 || data.readUInt16BE(0) !== 0xffd8 || data.readUInt16BE(data.length - 2) !== 0xffd9) return false;
  for (let index = 2; index + 8 < data.length;) {
    if (data[index] !== 0xff) return false;
    const marker = data[index + 1];
    const length = data.readUInt16BE(index + 2);
    if (length < 2 || index + 2 + length > data.length) return false;
    if (marker === 0xc0 || marker === 0xc2) {
      const height = data.readUInt16BE(index + 5);
      const width = data.readUInt16BE(index + 7);
      return length >= 8 && height > 0 && width > 0 && height <= 1024 && width <= 1024;
    }
    index += length + 2;
  }
  return false;
}

export async function getQuickReplyLinkPreview(text, { enabled = previewEnabled, resolve = lookup, send = request } = {}) {
  if (!enabled || typeof text !== "string" || text.length > 4000) return null;
  const matchedText = text.match(/https?:\/\/[^\s<>"']+/i)?.[0]?.replace(/[.,;!?()[\]{}]+$/, "");
  if (!matchedText || matchedText.length > 1500) return null;
  try {
    const url = publicUrl(matchedText);
    if (!url) return null;
    const signal = AbortSignal.timeout(2500);
    const page = await fetchBounded(url, { resolve, send, signal, limit: 192 * 1024, type: "text/html" });
    if (!page) return null;
    const { title, description, image } = pageMetadata(page.toString("utf8"));
    if (!title) return null;
    let thumbnail = null;
    if (image) {
      try {
        const target = publicUrl(image, url);
        const bytes = target && await fetchBounded(target, { resolve, send, signal, limit: 48 * 1024, type: "image/jpeg" });
        if (smallJpeg(bytes)) thumbnail = "data:image/jpeg;base64," + bytes.toString("base64");
      } catch { /* The preview title is still usable. */ }
    }
    return { url: url.href, matchedText, domain: url.hostname, title, description, thumbnail };
  } catch {
    return null;
  }
}

export function toWhatsAppLinkPreview(preview) {
  if (!preview) return null;
  return {
    "canonical-url": preview.url, "matched-text": preview.matchedText, title: preview.title,
    ...(preview.description && { description: preview.description }),
    ...(preview.thumbnail && { jpegThumbnail: Buffer.from(preview.thumbnail.slice("data:image/jpeg;base64,".length), "base64") }),
  };
}
