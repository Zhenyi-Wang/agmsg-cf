import { describe, expect, it } from "vitest";
import {
  ImageApiError, MAX_FILE_BYTES, MAX_IMAGE_BYTES, encodeImageMeta, isValidAttachmentId,
  newAttachmentId, normalizeFileMime, parseFileMeta, parseImageMeta, sanitizeFilename,
  sanitizeFileFilename, sanitizeImageFilename, sniffImageMime,
} from "../src/images";

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
const gif = new TextEncoder().encode("GIF89a\x00\x00");
const webp = new TextEncoder().encode("RIFF\x04\x00\x00\x00WEBP");

describe("sniffImageMime", () => {
  it("detects allowed bitmap formats", () => {
    expect(sniffImageMime(jpeg)).toBe("image/jpeg");
    expect(sniffImageMime(png)).toBe("image/png");
    expect(sniffImageMime(webp)).toBe("image/webp");
    expect(sniffImageMime(gif)).toBe("image/gif");
  });
  it("rejects SVG, HTML, empty, short, fake WebP", () => {
    expect(sniffImageMime(new TextEncoder().encode("<svg xmlns='x'>"))).toBeNull();
    expect(sniffImageMime(new TextEncoder().encode("<html>"))).toBeNull();
    expect(sniffImageMime(new Uint8Array())).toBeNull();
    expect(sniffImageMime(new Uint8Array([0xff, 0xd8]))).toBeNull();
    expect(sniffImageMime(new TextEncoder().encode("RIFFxxxxWEBX"))).toBeNull();
  });
});

describe("sanitizeFilename", () => {
  it("takes basename across slash styles and replaces unsafe chars", () => {
    expect(sanitizeFilename("C:\\\\tmp\\\\..\\\\my photo?.png", "file.bin")).toBe("my photo_.png");
    expect(sanitizeFilename("../../a:b*c.png", "file.bin")).toBe("a_b_c.png");
    expect(sanitizeFilename("  ", "file.bin")).toBe("file.bin");
    expect(sanitizeFilename("x".repeat(200), "file.bin").length).toBe(120);
  });
  it("image/files defaults keep their legacy fallbacks", () => {
    expect(sanitizeImageFilename("  ", "image/jpeg")).toBe("image.jpg");
    expect(sanitizeFileFilename("  ", "application/pdf")).toBe("file.pdf");
    expect(sanitizeFileFilename("  ", "weird/mime")).toBe("file.bin");
  });
});

describe("attachment ids", () => {
  it("newAttachmentId is 32 lowercase hex and unique", () => {
    const a = newAttachmentId(), b = newAttachmentId();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
    expect(isValidAttachmentId(a)).toBe(true);
    expect(isValidAttachmentId("../evil")).toBe(false);
  });
});

describe("image meta codec", () => {
  const base = { from: "alice", to: ["bob"], name: "a.png", width: 1200, height: 800, caption: "hi" };
  it("roundtrips string or array targets, including CJK caption/name", () => {
    expect(parseImageMeta(encodeImageMeta(base))).toEqual(base);
    const cjk = { ...base, name: "截图.png", caption: "看这张图" };
    expect(parseImageMeta(encodeImageMeta(cjk))).toEqual(cjk);
    const encoded = btoa(JSON.stringify({ ...base, to: "bob, carol" })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(parseImageMeta(encoded)?.to).toEqual(["bob", "carol"]);
  });
  it("rejects bad sender/targets/caption/dimensions", () => {
    expect(parseImageMeta(null)).toBeNull();
    expect(parseImageMeta("not-json")).toBeNull();
    expect(parseImageMeta(encodeImageMeta({ ...base, from: "all" }))).toBeNull();
    expect(parseImageMeta(encodeImageMeta({ ...base, to: [] }))).toBeNull();
    expect(parseImageMeta(encodeImageMeta({ ...base, caption: "x".repeat(4097) }))).toBeNull();
    expect(parseImageMeta(encodeImageMeta({ ...base, width: 20001 }))).toBeNull();
    expect(parseImageMeta(encodeImageMeta({ ...base, width: 0 }))).toBeNull();
    expect(parseImageMeta(encodeImageMeta({ ...base, width: null, height: null }))?.width).toBeNull();
  });
});

describe("limits", () => {
  it("exports 1 MiB hard cap and ImageApiError carries status/code", () => {
    expect(MAX_IMAGE_BYTES).toBe(1_048_576);
    const e = new ImageApiError(415, "unsupported image type");
    expect(e.status).toBe(415);
    expect(e.code).toBe("unsupported image type");
  });
});

describe("file meta codec", () => {
  const base = { from: "alice", to: ["bob"], name: "报告.pdf", caption: "看这个" };
  // encodeImageMeta is typed for image meta; file metas share the wire format.
  const enc = (m: Record<string, unknown>) => encodeImageMeta(m as never);
  it("parses file meta with declared mime", () => {
    const meta = parseFileMeta(enc({ ...base, mime: "application/pdf" }));
    expect(meta).toEqual({ ...base, mime: "application/pdf" });
  });
  it("falls back to octet-stream and clamps hostile mimes", () => {
    expect(parseFileMeta(enc(base))?.mime).toBe("application/octet-stream");
    expect(parseFileMeta(enc({ ...base, mime: "text/html" }))?.mime).toBe("text/html");
    expect(parseFileMeta(enc({ ...base, mime: "x\r\nSet-Cookie: 1" }))?.mime).toBe("application/octet-stream");
    expect(parseFileMeta(enc({ ...base, mime: 42 }))?.mime).toBe("application/octet-stream");
    expect(parseFileMeta(enc({ ...base, mime: "APPlication/PDF" }))?.mime).toBe("application/pdf");
  });
  it("shares image-meta validation for sender/targets/caption", () => {
    expect(parseFileMeta(null)).toBeNull();
    expect(parseFileMeta(enc({ ...base, from: "all" }))).toBeNull();
    expect(parseFileMeta(enc({ ...base, to: [] }))).toBeNull();
    expect(parseFileMeta(enc({ ...base, caption: "x".repeat(4097) }))).toBeNull();
    expect(parseFileMeta(enc({ ...base, to: "bob, carol" }))?.to).toEqual(["bob", "carol"]);
  });
  it("8 MB decimal cap leaves row-overhead headroom under the 8 MiB DO limit", () => {
    expect(MAX_FILE_BYTES).toBe(8_000_000);
  });
});
