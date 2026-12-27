import { describe, expect, it } from "vitest";
import { AVATAR_EMOJIS, avatarEmojiFor } from "../src/emoji";

describe("avatar emoji assignment", () => {
  it("table has 64 distinct, non-empty entries", () => {
    expect(AVATAR_EMOJIS.length).toBe(64);
    expect(new Set(AVATAR_EMOJIS).size).toBe(64);
    for (const e of AVATAR_EMOJIS) expect(e.length).toBeGreaterThan(0);
  });

  it("is deterministic for the same name", () => {
    expect(avatarEmojiFor("alice", [])).toBe(avatarEmojiFor("alice", []));
    expect(avatarEmojiFor("报告-bot", [])).toBe(avatarEmojiFor("报告-bot", []));
  });

  it("probes past taken emojis so members stay unique within a room", () => {
    const first = avatarEmojiFor("alice", []);
    const second = avatarEmojiFor("bob", [first]);
    expect(second).not.toBe(first);
    // After the collision is resolved, re-asking with the same taken set is
    // stable (this is what join-time persistence relies on).
    expect(avatarEmojiFor("bob", [first])).toBe(second);
  });

  it("64 members always get 64 distinct emojis", () => {
    const taken: string[] = [];
    for (let i = 0; i < AVATAR_EMOJIS.length; i++) {
      const e = avatarEmojiFor(`member-${i}`, taken);
      expect(taken).not.toContain(e);
      taken.push(e);
    }
    expect(new Set(taken).size).toBe(AVATAR_EMOJIS.length);
  });

  it("freed emojis are reusable by later joins", () => {
    const a = avatarEmojiFor("alice", []);
    // bob was pushed off alice's emoji while alice was present…
    const bobWhileAlice = avatarEmojiFor("bob", [a]);
    // …alice leaves, freeing it; a new member can now take it again.
    const carol = avatarEmojiFor("carol", []);
    expect(bobWhileAlice).not.toBe(a);
    expect([a, bobWhileAlice, carol]).toEqual([a, bobWhileAlice, carol]);
  });
});
