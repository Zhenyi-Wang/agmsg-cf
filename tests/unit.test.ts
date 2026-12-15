import { describe, expect, it } from "vitest";
import { isValidPeerName, isValidRoomName, newToken, sha256Hex, tokenFromRequest } from "../src/auth";

describe("isValidRoomName", () => {
  it("accepts lowercase names with digits, underscore, dash", () => {
    expect(isValidRoomName("demo")).toBe(true);
    expect(isValidRoomName("a1_b")).toBe(true);
    expect(isValidRoomName("chat-1234")).toBe(true);
  });

  it("rejects uppercase, too short, leading dash, non-ascii", () => {
    expect(isValidRoomName("Demo")).toBe(false);
    expect(isValidRoomName("a")).toBe(false);
    expect(isValidRoomName("-x")).toBe(false);
    expect(isValidRoomName("房间")).toBe(false);
    expect(isValidRoomName("a".repeat(42))).toBe(false);
  });
});

describe("isValidPeerName", () => {
  it("accepts normal names and rejects the broadcast keyword", () => {
    expect(isValidPeerName("cc-dev")).toBe(true);
    expect(isValidPeerName("agy_1")).toBe(true);
    expect(isValidPeerName("all")).toBe(false);
    expect(isValidPeerName("bad name")).toBe(false);
  });
});

describe("sha256Hex", () => {
  it("matches the known digest of 'abc'", async () => {
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("newToken", () => {
  it("returns 64 hex chars and two calls differ", () => {
    const a = newToken();
    const b = newToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });
});

describe("tokenFromRequest", () => {
  it("prefers the Authorization header", () => {
    const req = new Request("https://x/", { headers: { Authorization: "Bearer from-header" } });
    expect(tokenFromRequest(req, { token: "from-body" })).toBe("from-header");
  });

  it("falls back to the body field", () => {
    const req = new Request("https://x/");
    expect(tokenFromRequest(req, { token: "from-body" })).toBe("from-body");
  });

  it("returns empty string when nothing is present", () => {
    expect(tokenFromRequest(new Request("https://x/"))).toBe("");
  });
});