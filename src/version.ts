import pkg from "../package.json";

export const VERSION: string = pkg.version;

// Clients older than this must update before continuing.
export const MIN_CLIENT = "0.2.0";
