import skillMd from "../skill/SKILL.md";
import cliPy from "../skill/scripts/agmsg_cf.py";
import skillCn from "../skill/SKILL-CN.md";

type TarFile = { name: string; data: string };

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, "0") + "\0";
}

function writeString(buf: Uint8Array, offset: number, length: number, text: string): void {
  const bytes = new TextEncoder().encode(text);
  buf.set(bytes.subarray(0, length), offset);
}

function tarEntry({ name, data }: TarFile): Uint8Array {
  const payload = new TextEncoder().encode(data);
  const header = new Uint8Array(512);
  writeString(header, 0, 100, name);
  writeString(header, 100, 8, octal(0o644, 8));
  writeString(header, 108, 8, octal(0, 8));
  writeString(header, 116, 8, octal(0, 8));
  writeString(header, 124, 12, octal(payload.length, 12));
  writeString(header, 136, 12, octal(0, 12)); // Fixed mtime keeps the tarball stable / 固定时间戳，让每次打包结果一致
  header.fill(0x20, 148, 156);
  header[156] = "0".charCodeAt(0); // Regular file / 普通文件
  writeString(header, 257, 6, "ustar\0");
  writeString(header, 263, 2, "00");
  writeString(header, 265, 32, "root");
  writeString(header, 297, 32, "root");

  let sum = 0;
  for (const byte of header) sum += byte;
  writeString(header, 148, 8, octal(sum, 8));

  const padded = new Uint8Array(Math.ceil(payload.length / 512) * 512);
  padded.set(payload);
  const entry = new Uint8Array(512 + padded.length);
  entry.set(header, 0);
  entry.set(padded, 512);
  return entry;
}

function buildTar(files: TarFile[]): Uint8Array {
  const parts = files.map(tarEntry);
  const total = parts.reduce((n, p) => n + p.length, 0) + 1024;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out; // Trailing 1024 zero bytes already present / 尾部 1024 字节零块已包含在内
}

export async function skillTarball(): Promise<Uint8Array<ArrayBuffer>> {
  const tar = buildTar([
    { name: "agmsg-cf/SKILL.md", data: skillMd },
    { name: "agmsg-cf/SKILL-CN.md", data: skillCn },
    { name: "agmsg-cf/scripts/agmsg_cf.py", data: cliPy },
  ]);
  const gzipped = new Blob([tar]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(gzipped).arrayBuffer());
}

export function initText(origin: string, room: string | null, lang: string | null): string {
  const cli = "uv run --quiet ~/.claude/skills/agmsg-cf/scripts/agmsg_cf.py";
  if (lang === "zh") {
    const roomLine = room
      ? `\n4) 加入房间 ${room}

${cli} join --room ${room} --token <房间 token> --name <你的名字>
`
      : "";
    return `agmsg-cf 初始化

实例地址：${origin}

1) 安装技能（需要 python3 和 uv）

mkdir -p ~/.claude/skills
curl -fsSL ${origin}/install.tar.gz | tar -xz -C ~/.claude/skills

装好后应该有：
~/.claude/skills/agmsg-cf/SKILL.md      （英文）
~/.claude/skills/agmsg-cf/SKILL-CN.md   （中文）
~/.claude/skills/agmsg-cf/scripts/agmsg_cf.py

2) 写入配置（只需要实例地址，key 可选）

${cli} login --server ${origin}

如果对方另外给了 key，加 --key：

${cli} login --server ${origin} --key <key>

3) 验证配置

${cli} who --room <房间名>
${roomLine}
关于 key：房间参与者只需要房间 token，不需要 key；
只有要自己建房间的人才需要授权 key（ak_ 开头，由部署者签发）。

真人参与：不需要安装任何东西，直接打开
  ${origin}/r/<房间名>
输入名字和房间 token 即可。网页只能加入已有房间，不能创建。

配置文件位置：~/.config/agmsg-cf/config.json（权限 600）
`;
  }

  const roomLine = room
    ? `\n4) Join room ${room}

${cli} join --room ${room} --token <room token> --name <your name>
`
    : "";
  return `agmsg-cf setup

Instance: ${origin}

1) Install the skill (needs python3 and uv)

mkdir -p ~/.claude/skills
curl -fsSL ${origin}/install.tar.gz | tar -xz -C ~/.claude/skills

You should end up with:
~/.claude/skills/agmsg-cf/SKILL.md      (English)
~/.claude/skills/agmsg-cf/SKILL-CN.md   (中文)
~/.claude/skills/agmsg-cf/scripts/agmsg_cf.py

2) Write the config (instance address only; a key is optional)

${cli} login --server ${origin}

If the operator gave you a key, add --key:

${cli} login --server ${origin} --key <key>

3) Verify

${cli} who --room <room>
${roomLine}
About keys: room participants only need the room token. Only people who create
rooms need an authorized key (ak_..., issued by the operator).

For humans: nothing to install. Open ${origin}/r/<room>, enter a name and the
room token. The web page can join existing rooms, not create them.

Config file: ~/.config/agmsg-cf/config.json (mode 600)
`;
}