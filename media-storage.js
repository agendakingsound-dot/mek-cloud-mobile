import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { link, lstat, mkdir, open as openFile, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const downloadTimeoutMs = 60000;

const accountPattern = /^[A-Za-z0-9_-]{1,64}$/;
const objectKeyPattern = /^[a-f0-9]{64}$/;
const messageIdPattern = /^[\x21-\x7e]{1,256}$/;

const audioFormats = {
  "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac",
  "audio/wav": "wav", "audio/amr": "amr", "audio/webm": "webm", "audio/flac": "flac",
};

const mediaFormats = new Map(Object.entries({
  IMAGE: {
    "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/avif": "avif",
  },
  VIDEO: {
    "video/mp4": "mp4", "video/3gpp": "3gp", "video/quicktime": "mov", "video/webm": "webm",
  },
  AUDIO: audioFormats,
  PTT: audioFormats,
  DOCUMENT: {
    "application/octet-stream": "bin",
    "application/pdf": "pdf",
    "application/msword": "doc",
    "application/vnd.ms-excel": "xls",
    "application/vnd.ms-powerpoint": "ppt",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
    "application/vnd.oasis.opendocument.text": "odt",
    "application/vnd.oasis.opendocument.spreadsheet": "ods",
    "application/rtf": "rtf",
    "application/zip": "zip",
    "text/plain": "txt",
    "text/csv": "csv",
  },
  STICKER: { "image/webp": "webp" },
}));

const mimeAliases = new Map([
  ["image/jpg", "image/jpeg"],
  ["audio/mp3", "audio/mpeg"],
  ["audio/x-wav", "audio/wav"],
  ["audio/x-m4a", "audio/mp4"],
  ["application/x-pdf", "application/pdf"],
]);

function mediaError(code) {
  return Object.assign(new Error(code), { code });
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function validateDeclaredSize(value) {
  if (value === undefined || value === null) return null;
  if (!["number", "bigint", "string"].includes(typeof value) || !/^\d+$/.test(String(value))) {
    throw mediaError("MEDIA_INVALID_SIZE");
  }
  const size = Number(value);
  if (!size) return null;
  if (size > MAX_MEDIA_BYTES) throw mediaError("MEDIA_TOO_LARGE");
  return size;
}

function sanitizeFileName(fileName, extension) {
  if (typeof fileName !== "string") return "anexo." + extension;
  const name = fileName.normalize("NFC").split(/[\\/]/).at(-1)
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "")
    .replace(/[<>:"|?*]/g, "_")
    .replace(/^[.\s]+|[.\s]+$/gu, "");
  return Array.from(name).slice(0, 160).join("") || "anexo." + extension;
}

function normalizeMetadata({ mediaType, mimeType, fileName, duration, caption }) {
  const type = typeof mediaType === "string" ? mediaType.trim().toUpperCase() : "";
  const formats = mediaFormats.get(type);
  if (!formats) throw mediaError("MEDIA_UNSUPPORTED_TYPE");
  const declaredMime = typeof mimeType === "string" ? mimeType.split(";", 1)[0].trim().toLowerCase() : "";
  const mime = mimeAliases.get(declaredMime) ?? (declaredMime || Object.keys(formats)[0]);
  if (!Object.hasOwn(formats, mime)) throw mediaError("MEDIA_UNSUPPORTED_MIME");
  return {
    mediaType: type,
    mimeType: mime,
    fileName: sanitizeFileName(fileName, formats[mime]),
    duration: Number.isFinite(duration) && duration >= 0 && duration <= 86400 ? duration : null,
    caption: typeof caption === "string" ? Array.from(caption.replace(/\0/g, "")).slice(0, 4000).join("") : null,
  };
}

function accountDirectory(root, accountId) {
  if (typeof accountId !== "string" || !accountPattern.test(accountId)) {
    throw mediaError("MEDIA_INVALID_REFERENCE");
  }
  return join(root, sha256(accountId));
}

function missing(error) {
  return error.code === "ENOENT" || error.code === "ELOOP";
}

export function createMediaStorage({ directory = process.env.MEK_MEDIA_DIR } = {}) {
  if (directory === undefined || directory === null || directory === "") return null;
  if (typeof directory !== "string" || !isAbsolute(directory)) {
    throw mediaError("MEDIA_INVALID_DIRECTORY");
  }
  const root = resolve(directory);

  return {
    async put(input) {
      const { accountId, messageId, declaredSize, download } = input;
      const directory = accountDirectory(root, accountId);
      if (typeof messageId !== "string" || !messageIdPattern.test(messageId) || typeof download !== "function") {
        throw mediaError("MEDIA_INVALID_REFERENCE");
      }
      const metadata = normalizeMetadata(input);
      const expectedSize = validateDeclaredSize(declaredSize);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (!(await lstat(directory)).isDirectory()) throw mediaError("MEDIA_INVALID_DIRECTORY");

      const temporaryPath = join(directory, ".upload-" + randomUUID());
      const controller = new AbortController();
      const signal = controller.signal;
      const timedOut = mediaError("MEDIA_DOWNLOAD_TIMEOUT");
      const timeout = setTimeout(() => controller.abort(timedOut), downloadTimeoutMs).unref();
      const hash = createHash("sha256");
      let size = 0;
      async function* checkedChunks() {
        const source = await download(signal);
        signal.throwIfAborted();
        const chunks = source instanceof Uint8Array ? [source] : source;
        if (typeof chunks?.[Symbol.asyncIterator] !== "function" && typeof chunks?.[Symbol.iterator] !== "function") {
          throw mediaError("MEDIA_INVALID_DOWNLOAD");
        }
        for await (const chunk of chunks) {
          if (!(chunk instanceof Uint8Array)) throw mediaError("MEDIA_INVALID_DOWNLOAD");
          size += chunk.byteLength;
          if (size > MAX_MEDIA_BYTES) throw mediaError("MEDIA_TOO_LARGE");
          if (expectedSize !== null && size > expectedSize) throw mediaError("MEDIA_SIZE_MISMATCH");
          hash.update(chunk);
          yield chunk;
        }
        if (!size) throw mediaError("MEDIA_INVALID_SIZE");
        if (expectedSize !== null && size !== expectedSize) throw mediaError("MEDIA_SIZE_MISMATCH");
      }

      try {
        await pipeline(Readable.from(checkedChunks(), { objectMode: false }), createWriteStream(temporaryPath, {
          flags: "wx", mode: 0o600, flush: true,
        }), { signal });
        const digest = hash.digest("hex");
        const objectKey = sha256(JSON.stringify([accountId, messageId, metadata.mediaType, digest]));
        const targetPath = join(directory, objectKey);
        try {
          await link(temporaryPath, targetPath);
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
          const existing = await lstat(targetPath);
          if (!existing.isFile() || existing.size !== size) throw mediaError("MEDIA_OBJECT_CONFLICT");
        }
        return { ...metadata, objectKey, size, sha256: digest };
      } catch (error) {
        if (signal.reason === timedOut) throw timedOut;
        controller.abort();
        throw error;
      } finally {
        clearTimeout(timeout);
        await unlink(temporaryPath).catch(error => { if (error.code !== "ENOENT") throw error; });
      }
    },

    async open(accountId, objectKey) {
      const directory = accountDirectory(root, accountId);
      if (typeof objectKey !== "string" || !objectKeyPattern.test(objectKey)) {
        throw mediaError("MEDIA_INVALID_REFERENCE");
      }
      const path = join(directory, objectKey);
      let handle;
      try {
        if (!(await lstat(directory)).isDirectory() || !(await lstat(path)).isFile()) return null;
        handle = await openFile(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        const info = await handle.stat();
        if (!info.isFile() || !info.size || info.size > MAX_MEDIA_BYTES) {
          await handle.close();
          return null;
        }
        return { stream: handle.createReadStream(), size: info.size };
      } catch (error) {
        if (handle) await handle.close().catch(() => {});
        if (missing(error)) return null;
        throw error;
      }
    },
  };
}
