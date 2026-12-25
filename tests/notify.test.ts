import { describe, expect, it } from "vitest";
import {
  EVENT_NAME,
  MAX_MCP_ATTEMPTS,
  MAX_WEBHOOK_ATTEMPTS,
  buildMcpEventPayload,
  buildWebhookPayload,
  canonicalJson,
  collectRecipients,
  eventDefinition,
  generateWebhookSecret,
  isValidWebhookSecret,
  isValidWebhookUrl,
  mergeMessageIds,
  mcpSubscriptionId,
  retryDelayMs,
  signWebhook,
  verifyWebhookSignature,
} from "../src/notify";

describe("webhook secret", () => {
  it("generates whsec_ secrets that validate", () => {
    const a = generateWebhookSecret();
    const b = generateWebhookSecret();
    expect(a.startsWith("whsec_")).toBe(true);
    expect(a).not.toBe(b);
    expect(isValidWebhookSecret(a)).toBe(true);
  });

  it("rejects short, unprefixed or non-base64 secrets", () => {
    expect(isValidWebhookSecret("")).toBe(false);
    expect(isValidWebhookSecret("not_a_secret")).toBe(false);
    expect(isValidWebhookSecret("whsec_")).toBe(false);
    expect(isValidWebhookSecret(`whsec_${btoa("short")}`)).toBe(false);
    expect(isValidWebhookSecret("whsec_!!!notbase64!!!")).toBe(false);
  });
});

describe("Standard Webhooks signing", () => {
  it("matches the reference test vector", async () => {
    // From the Standard Webhooks specification examples.
    const sig = await signWebhook(
      "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
      "msg_p5jXN8AQM9LWM0D4loKWxJek",
      1614265330,
      '{"test": 2432232314}',
    );
    expect(sig).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });

  it("verifies its own signature and rejects tampering", async () => {
    const secret = generateWebhookSecret();
    const sig = await signWebhook(secret, "evt_1", 1766000000, '{"a":1}');
    expect(await verifyWebhookSignature(secret, "evt_1", 1766000000, '{"a":1}', sig)).toBe(true);
    expect(await verifyWebhookSignature(secret, "evt_1", 1766000000, '{"a":2}', sig)).toBe(false);
    expect(await verifyWebhookSignature(secret, "evt_2", 1766000000, '{"a":1}', sig)).toBe(false);
    expect(await verifyWebhookSignature(generateWebhookSecret(), "evt_1", 1766000000, '{"a":1}', sig)).toBe(false);
    expect(await verifyWebhookSignature(secret, "evt_1", 1766000000, '{"a":1}', "")).toBe(false);
  });

  it("accepts a rotated list of signatures", async () => {
    const oldSecret = generateWebhookSecret();
    const newSecret = generateWebhookSecret();
    const body = '{"k":"v"}';
    const oldSig = await signWebhook(oldSecret, "evt_r", 1700000000, body);
    const newSig = await signWebhook(newSecret, "evt_r", 1700000000, body);
    expect(await verifyWebhookSignature(newSecret, "evt_r", 1700000000, body, `${oldSig} ${newSig}`)).toBe(true);
    expect(await verifyWebhookSignature(oldSecret, "evt_r", 1700000000, body, `${oldSig} ${newSig}`)).toBe(true);
  });
});

describe("isValidWebhookUrl", () => {
  it("accepts public https URLs", () => {
    expect(isValidWebhookUrl("https://hooks.example.com/agmsg")).toBe(true);
    expect(isValidWebhookUrl("https://n8n.example.org:8443/webhook/abc?x=1")).toBe(true);
    expect(isValidWebhookUrl("https://8.8.8.8/hook")).toBe(true);
  });

  it("rejects http, credentials and internal targets", () => {
    expect(isValidWebhookUrl("http://hooks.example.com/a")).toBe(false);
    expect(isValidWebhookUrl("https://user:pass@hooks.example.com/a")).toBe(false);
    expect(isValidWebhookUrl("https://localhost/hook")).toBe(false);
    expect(isValidWebhookUrl("https://foo.localhost/hook")).toBe(false);
    expect(isValidWebhookUrl("https://box.local/hook")).toBe(false);
    expect(isValidWebhookUrl("https://metadata.google.internal/x")).toBe(false);
    expect(isValidWebhookUrl("https://intranet/hook")).toBe(false);
    expect(isValidWebhookUrl("https://127.0.0.1/hook")).toBe(false);
    expect(isValidWebhookUrl("https://10.0.0.5/hook")).toBe(false);
    expect(isValidWebhookUrl("https://192.168.1.2/hook")).toBe(false);
    expect(isValidWebhookUrl("https://172.16.0.1/hook")).toBe(false);
    expect(isValidWebhookUrl("https://169.254.169.254/latest")).toBe(false);
    expect(isValidWebhookUrl("https://[::1]/hook")).toBe(false);
    expect(isValidWebhookUrl("ftp://example.com/x")).toBe(false);
    expect(isValidWebhookUrl("not a url")).toBe(false);
    expect(isValidWebhookUrl("")).toBe(false);
  });
});

describe("collectRecipients", () => {
  const msgs = [
    { id: 1, from: "cc", to: "dot" },
    { id: 2, from: "dot", to: "dot" }, // self message never wakes
    { id: 3, from: "cc", to: "all" },
    { id: 4, from: "cc", to: "nobody" },
    { id: 5, from: "n8n", to: "all" },
  ];

  it("wakes direct targets and expands all, excluding the sender", () => {
    const got = collectRecipients(msgs, ["dot", "cc"]);
    expect(got.get("dot")).toEqual([1, 3, 5]);
    expect(got.get("cc")).toEqual([5]);
  });

  it("ignores peers without a subscription", () => {
    const got = collectRecipients(msgs, ["dot"]);
    expect([...got.keys()]).toEqual(["dot"]);
    expect(got.get("dot")).toEqual([1, 3, 5]);
  });

  it("returns nothing when nobody is subscribed", () => {
    expect(collectRecipients(msgs, []).size).toBe(0);
  });
});

describe("mergeMessageIds", () => {
  it("dedupes, keeps order and trims to the newest entries", () => {
    expect(mergeMessageIds([1, 2], [2, 3])).toEqual([1, 2, 3]);
    expect(mergeMessageIds([1, 2, 3], [4, 5], 3)).toEqual([3, 4, 5]);
    expect(mergeMessageIds([], [7])).toEqual([7]);
  });
});

describe("retryDelayMs", () => {
  it("uses the webhook schedule and gives up after 5 attempts", () => {
    expect([1, 2, 3, 4].map((n) => retryDelayMs("webhook", n))).toEqual([
      30_000, 120_000, 600_000, 1_800_000,
    ]);
    expect(MAX_WEBHOOK_ATTEMPTS).toBe(5);
    expect(retryDelayMs("webhook", 5)).toBeNull();
  });

  it("uses the longer MCP schedule and gives up after 7 attempts", () => {
    expect(retryDelayMs("mcp", 1)).toBe(30_000);
    expect(retryDelayMs("mcp", 6)).toBe(7_200_000);
    expect(MAX_MCP_ATTEMPTS).toBe(7);
    expect(retryDelayMs("mcp", 7)).toBeNull();
  });
});

describe("payloads", () => {
  const ev = {
    eventId: "evt_abc",
    room: "demo",
    recipient: "dot",
    roomInstance: "inst",
    highwater: 12,
    messageIds: [11, 12],
    count: 2,
    createdAt: 1766000000000,
  };

  it("builds the generic webhook payload without message text", () => {
    const p = buildWebhookPayload(ev);
    expect(p).toEqual({
      v: 1,
      type: EVENT_NAME,
      event_id: "evt_abc",
      room: "demo",
      recipient: "dot",
      room_instance: "inst",
      highwater: 12,
      message_ids: [11, 12],
      count: 2,
      created_at: new Date(1766000000000).toISOString(),
    });
    expect(JSON.stringify(p)).not.toContain("text");
  });

  it("builds the MCP Events payload shape", () => {
    const p = buildMcpEventPayload(ev);
    expect(p).toEqual({
      eventId: "evt_abc",
      name: EVENT_NAME,
      timestamp: new Date(1766000000000).toISOString(),
      data: { room: "demo", recipient: "dot", highwater: 12, message_ids: [11, 12], count: 2 },
      cursor: null,
    });
  });

  it("embeds recipient-visible messages only when include_text is on", () => {
    const messages = [
      { id: 11, from: "cc", to: "dot", ts: 1766000000000, kind: "text" as const, text: "hello" },
      {
        id: 12,
        from: "cc",
        to: "dot",
        ts: 1766000000001,
        kind: "image" as const,
        text: "[image]",
        attachments: [{ id: "a".repeat(32), name: "x.png", mime: "image/png", size: 10, width: 1, height: 1 }],
      },
    ];
    const pointer = buildMcpEventPayload(ev);
    expect("messages" in pointer.data).toBe(false);
    expect("truncated" in pointer.data).toBe(false);

    const withText = buildMcpEventPayload(ev, messages, false);
    expect(withText.data.messages).toEqual(messages);
    expect(withText.data.truncated).toBe(false);

    const truncated = buildMcpEventPayload(ev, messages.slice(0, 1), true);
    expect(truncated.data.messages).toHaveLength(1);
    expect(truncated.data.truncated).toBe(true);

    const hook = buildWebhookPayload(ev, messages, true);
    expect(hook.messages).toEqual(messages);
    expect(hook.truncated).toBe(true);
    expect("messages" in buildWebhookPayload(ev)).toBe(false);
  });

  it("canonicalJson ignores key order for subscription ids", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(mcpSubscriptionId("room:demo", "https://x.test/cb", EVENT_NAME, { recipient: "dot", room: "demo" })).toBe(
      mcpSubscriptionId("room:demo", "https://x.test/cb", EVENT_NAME, { room: "demo", recipient: "dot" }),
    );
  });

  it("advertises the event definition with recipient filter", () => {
    const def = eventDefinition("demo");
    expect(def.name).toBe(EVENT_NAME);
    expect(def.delivery).toEqual(["webhook"]);
    expect(def.inputSchema.required).toEqual(["recipient"]);
    expect(Object.keys(def.inputSchema.properties).sort()).toEqual(["include_text", "recipient", "room"]);
    expect(def.inputSchema.required).toEqual(["recipient"]);
    expect(def.inputSchema.properties.include_text.type).toBe("boolean");
    expect(def.payloadSchema.properties.messages).toBeTruthy();
    expect(def.payloadSchema.properties.truncated).toBeTruthy();
  });
});
