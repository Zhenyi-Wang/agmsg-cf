// Per-room avatar emojis, assigned once at join time and stored on the peer
// row: deterministic by name, unique within the room, stable across
// reconnects. 房间成员 emoji 头像：join 时分配并落库，按名字确定性、
// 房间内唯一、重连不变。

// 64 visually distinct, widely supported emojis (single codepoint or common
// sequences that render as emoji everywhere without needing VS16).
// 64 个区分度高、各平台渲染稳定的 emoji，按头像用途挑选。
export const AVATAR_EMOJIS: string[] = [
  "😀", "😎", "🤖", "👻", "🤠", "🎧", "🎃", "🐶",
  "🐱", "🦊", "🐸", "🐼", "🐻", "🦁", "🐷", "🐮",
  "🐵", "🐔", "🐧", "🦋", "🐢", "🐙", "🦀", "🐳",
  "🦈", "🦉", "🦖", "🦄", "🐝", "🦎", "🐘", "🦍",
  "🌵", "🌻", "🌴", "🌸", "🍄", "🌈", "⭐", "🌙",
  "🌟", "⚡", "🔥", "💧", "🍀", "🌍", "💎", "🎯",
  "🍓", "🍉", "🍊", "🍋", "🍇", "🍎", "🍍", "🥑",
  "🍕", "🍔", "🍟", "🍩", "🍪", "🎂", "☕", "🧁",
];

// FNV-1a: stable across runtimes, no dependencies. Unsigned 32-bit via imul.
function nameHash(name: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** Pick the emoji for a member: hash start, then linear probe past taken ones.
 *  同名同占用集合 → 同结果；房间内 emoji 经探测保证互不重复。 */
export function avatarEmojiFor(name: string, taken: Iterable<string>): string {
  const takenSet = new Set(taken);
  const base = nameHash(name) % AVATAR_EMOJIS.length;
  for (let step = 0; step < AVATAR_EMOJIS.length; step++) {
    const cand = AVATAR_EMOJIS[(base + step) % AVATAR_EMOJIS.length]!;
    if (!takenSet.has(cand)) return cand;
  }
  // Table exhausted (impossible below the room member cap): fall back.
  // 表耗尽（成员数不可能到 64）：兜底返回起始位。
  return AVATAR_EMOJIS[base]!;
}
