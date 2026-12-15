import pkg from "../package.json";

export const VERSION: string = pkg.version;

// Clients older than this must update before continuing.
// 低于这个版本的客户端必须先升级才能继续使用。
export const MIN_CLIENT = "0.2.0";
