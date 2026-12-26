import { isValidPeerName } from "./auth";

// 图片消息的服务端工具：魔数嗅探、文件名清洗、attachment id、meta 头编解码。

export type ImageMime = "image/jpeg" | "image/png" | "image/webp" | "image/gif";

export const MAX_IMAGE_BYTES = 1_048_576;
export const MAX_IMAGE_CAPTION_BYTES = 4_096;
export const MAX_IMAGES_PER_MESSAGE = 9;
export const MAX_IMAGE_BATCH_BYTES = 6 * 1024 * 1024;
export const ATTACHMENT_ID_RE = /^[0-9a-f]{32}$/;

// Generic file attachments: one file per message, no type whitelist.
// 通用文件附件：单文件上限 8 MB（十进制），给 DO 单行 8 MiB 硬顶留行开销余量。
export const MAX_FILE_BYTES = 8_000_000;
const DEFAULT_FILE_MIME = "application/octet-stream";
// Common mime → cache/display extension for generic files (display only;
// storage paths are keyed by attachment id, so this is cosmetic).
// 常见 mime → 扩展名，只影响展示与默认名；落盘路径按附件 id，不依赖它。
const FILE_EXT: Record<string, string> = {
  "application/pdf": "pdf",
  "application/zip": "zip",
  "application/gzip": "gz",
  "application/x-tar": "tar",
  "application/json": "json",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "text/html": "html",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "video/mp4": "mp4",
};
// RFC 7230 token "/" token — safe to echo in a Content-Type header.
const FILE_MIME_RE = /^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]{0,62}\/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]{0,62}$/;

export interface ParsedImageMeta {
  from: string;
  to: string[];
  name: string;
  width: number | null;
  height: number | null;
  caption: string;
}

export interface ParsedFileMeta {
  from: string;
  to: string[];
  name: string;
  mime: string;
  caption: string;
}

function startsWith(bytes: Uint8Array, offset: number, sig: number[]): boolean {
  if (bytes.length < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (bytes[offset + i] !== sig[i]) return false;
  }
  return true;
}

/** Magic-byte sniff only — never trust the client-declared content type. */
export function sniffImageMime(data: Uint8Array | ArrayBuffer): ImageMime | null {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (startsWith(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61])) return "image/gif"; // GIF87a
  if (startsWith(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return "image/gif"; // GIF89a
  if (startsWith(bytes, 0, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, 8, [0x57, 0x45, 0x42, 0x50])) {
    return "image/webp"; // RIFF....WEBP
  }
  if (startsWith(bytes, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  return null;
}

const MIME_EXT: Record<ImageMime, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** Reduce a client-supplied filename to a safe basename for display/storage. */
export function sanitizeFilename(name: string, fallbackName: string): string {
  // Normalize Windows separators first so basename works across slash styles.
  let s = name.replace(/\\/g, "/");
  s = s.slice(s.lastIndexOf("/") + 1);
  s = s.replace(/[\x00-\x1f\x7f]/g, "");
  s = s.replace(/[\\/:*?"<>|]/g, "_");
  s = s.trim().replace(/^[. ]+/, "").replace(/[. ]+$/, "");
  s = s.slice(0, 120);
  return s.length > 0 ? s : fallbackName;
}

/** Image attachments keep their legacy default name (image.<ext>). */
export function sanitizeImageFilename(name: string, mime: ImageMime): string {
  return sanitizeFilename(name, `image.${MIME_EXT[mime]}`);
}

/** Generic files fall back to file.<ext from mime>, ultimately file.bin. */
export function sanitizeFileFilename(name: string, mime: string): string {
  return sanitizeFilename(name, `file.${FILE_EXT[mime] ?? "bin"}`);
}

/** Clamp a client-declared MIME to a header-safe token; never trust it verbatim. */
export function normalizeFileMime(v: unknown): string {
  return typeof v === "string" && FILE_MIME_RE.test(v) ? v.toLowerCase() : DEFAULT_FILE_MIME;
}

function toHexLower(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export function newAttachmentId(): string {
  return toHexLower(crypto.getRandomValues(new Uint8Array(16)));
}

export function isValidAttachmentId(id: string): boolean {
  return ATTACHMENT_ID_RE.test(id);
}

function utf8ToBase64url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64urlToUtf8(value: string): string | null {
  try {
    let b64 = value.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4 !== 0) b64 += "=";
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

export function encodeImageMeta(meta: ParsedImageMeta): string {
  return utf8ToBase64url(JSON.stringify(meta));
}

function parseDimension(value: unknown): number | null | undefined {
  // undefined = invalid signal; null = absent/unknown; number = validated size.
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 20000) return value;
  return undefined;
}

/** Shared X-Agmsg-Meta validation: sender, targets, name, caption. */
interface MetaBase {
  raw: Record<string, unknown>;
  from: string;
  to: string[];
  name: string;
  caption: string;
}

function parseMetaBase(header: string | null): MetaBase | null {
  if (!header) return null;
  const jsonText = base64urlToUtf8(header);
  if (jsonText === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;

  if (typeof obj.from !== "string" || !isValidPeerName(obj.from)) return null;

  // Targets may arrive as an array or a comma-separated string; "all" collapses.
  let targets: string[] | null = null;
  if (Array.isArray(obj.to)) {
    if (obj.to.every((t) => typeof t === "string")) targets = obj.to as string[];
  } else if (typeof obj.to === "string") {
    targets = obj.to.split(",").map((t) => t.trim()).filter((t) => t.length > 0);
  }
  if (targets === null || targets.length === 0) return null;
  if (targets.includes("all")) {
    targets = ["all"];
  } else if (!targets.every((t) => isValidPeerName(t))) {
    return null;
  }

  if (typeof obj.name !== "string") return null;

  const caption = typeof obj.caption === "string" ? obj.caption.trim() : null;
  if (caption === null) return null;
  if (new TextEncoder().encode(caption).length > MAX_IMAGE_CAPTION_BYTES) return null;

  return { raw: obj, from: obj.from, to: targets, name: obj.name, caption };
}

/** Decode and validate an image message's X-Agmsg-Meta header; null if unusable. */
export function parseImageMeta(header: string | null): ParsedImageMeta | null {
  const base = parseMetaBase(header);
  if (!base) return null;

  const width = parseDimension(base.raw.width);
  const height = parseDimension(base.raw.height);
  if (width === undefined || height === undefined) return null;

  return {
    from: base.from,
    to: base.to,
    name: base.name,
    width: width ?? null,
    height: height ?? null,
    caption: base.caption,
  };
}

/** Decode and validate a file message's X-Agmsg-Meta header; null if unusable.
 *  No magic-byte check happens for files — the declared mime is clamped to a
 *  header-safe token and downloads always carry attachment disposition. */
export function parseFileMeta(header: string | null): ParsedFileMeta | null {
  const base = parseMetaBase(header);
  if (!base) return null;
  return {
    from: base.from,
    to: base.to,
    name: base.name,
    mime: normalizeFileMime(base.raw.mime),
    caption: base.caption,
  };
}

export class ImageApiError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
    this.name = "ImageApiError";
  }
}

// Decode standard padded base64 image payload from the JSON batch endpoint.
// 解码 /send-images JSON 里的标准 base64 图片数据。
export function decodeBase64Bytes(input: unknown): Uint8Array | null {
  if (typeof input !== "string") return null;
  const cleaned = input.replace(/\s+/g, "");
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return null;
  try {
    const bin = atob(cleaned);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}
