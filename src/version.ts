import pkg from "../package.json";
import skillVersion from "../skill/VERSION.txt";

// App version: every deployable change bumps this. Not used by clients.
// 应用版本：任何部署改动都可以递增，客户端不比较它。
export const APP_VERSION: string = pkg.version;

// Skill contract version: only bumped when SKILL/CLI/API behaviour changes.
// Clients compare this against the version line in their local SKILL.md.
// 技能契约版本：只有技能或接口行为变化时才递增，客户端拿它和本地技能版本比对。
export const SKILL_VERSION: string = skillVersion.trim();

// Clients older than this must update before continuing.
// 低于这个版本的客户端必须先升级才能继续使用。
export const MIN_CLIENT = "0.2.0";
