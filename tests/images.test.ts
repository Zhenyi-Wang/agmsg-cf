import { describe, expect, it } from "vitest";
import {
  ImageApiError, MAX_IMAGE_BYTES, encodeImageMeta, isValidAttachmentId,
  newAttachmentId, parseImageMeta, sanitizeFilename, sniffImageMime,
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
    expect(sanitizeFilename("C:\\\\tmp\\\\..\\\\my photo?.png", "image/png")).toBe("my photo_.png");
    expect(sanitizeFilename("../../a:b*c.png", "image/png")).toBe("a_b_c.png");
    expect(sanitizeFilename("  ", "image/jpeg")).toBe("image.jpg");
    expect(sanitizeFilename("x".repeat(200), "image/webp").length).toBe(120);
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
