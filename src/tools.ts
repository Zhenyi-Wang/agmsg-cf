// Minimal MCP tool definitions for the unified connector: get_skill / pull / send / join.
// Each tool reuses the existing room service layer; authorization is always
// checked server-side against grants for the authenticated principal.

import skillMd from "../skill/SKILL.md";
import skillCn from "../skill/SKILL-CN.md";
import { sha256Hex } from "./auth";
import { SKILL_VERSION } from "./version";

export const MAX_PULL_LIMIT = 200;
export const DEFAULT_PULL_LIMIT = 50;

export const TOOL_DEFINITIONS = [
  {
    name: "get_skill",
    description:
      "Return the authoritative agmsg-cf skill instructions (SKILL.md) with its version and sha256. Call this once at the start of a session before using any other agmsg tool, and again only when the version changes. Read-only; does not cache anything server-side.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        lang: { type: "string", enum: ["en", "zh"], description: "Instructions language (default en)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "pull",
    description:
      "Pull new messages addressed to you (or broadcast) in an agmsg room, starting after message id `after`. Returns recipient-visible messages, next_after, and has_more. Read-only; does not mark anything as processed.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        room: { type: "string", description: "Room name (must be granted to this connection)." },
        after: { type: "integer", description: "Return messages with id > after (default 0)." },
        limit: { type: "integer", description: `Max messages to return (default ${DEFAULT_PULL_LIMIT}, max ${MAX_PULL_LIMIT}).` },
        recipient: {
          type: "string",
          description: "Optional granted recipient identity; defaults to the connection's identity.",
        },
      },
      required: ["room"],
      additionalProperties: false,
    },
  },
  {
    name: "send",
    description:
      "Send a text message to the given peer (or 'all') in an agmsg room, as the granted recipient identity of this connection.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        room: { type: "string", description: "Room name (must be granted to this connection)." },
        to: { type: "string", description: "Target peer name, or 'all' for broadcast." },
        text: { type: "string", description: "Message text." },
        recipient: {
          type: "string",
          description: "Optional granted recipient identity to send as; defaults to the connection's identity.",
        },
      },
      required: ["room", "to", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "join",
    description:
      "Join an agmsg room using its invite token (the room token). Verifies the token, registers this connection's identity as a room member, and grants this connection pointer-only event access to the room. No web UI or admin action needed.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        room: { type: "string", description: "Room name from the invite." },
        token: { type: "string", description: "Room token from the invite (not stored or echoed back)." },
      },
      required: ["room", "token"],
      additionalProperties: false,
    },
  },
] as const;

export type ToolName = "pull" | "send" | "join";

// Authoritative skill text for get_skill: the exact SKILL.md / SKILL-CN.md
// bundled into /install.tar.gz (one source, no second copy of the prompt).
export async function skillText(lang: string): Promise<{ text: string; version: string; sha256: string; lang: "en" | "zh" }> {
  const l: "en" | "zh" = lang === "zh" || lang === "zh-CN" ? "zh" : "en";
  const content = l === "zh" ? skillCn : skillMd;
  const sha256 = await sha256Hex(content);
  return {
    text: `<!-- agmsg-cf skill version: ${SKILL_VERSION} sha256: ${sha256} lang: ${l} -->\n${content}`,
    version: SKILL_VERSION,
    sha256,
    lang: l,
  };
}
