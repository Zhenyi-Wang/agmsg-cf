import type { Admin } from "./admin";
import type { Room } from "./room";

export interface AppEnv extends Omit<Env, "ROOM" | "ADMIN"> {
  ROOM: DurableObjectNamespace<Room>;
  ADMIN: DurableObjectNamespace<Admin>;
  MASTER_KEY: string;
}

export interface PeerView {
  name: string;
  device: string;
  note: string;
  online: boolean;
}

export interface Msg {
  id: number;
  from: string;
  to: string;
  text: string;
  ts: number;
}

export interface KeyView {
  id: string;
  label: string;
  created: number;
  lastUsed: number | null;
  revoked: boolean;
  expires: number; // epoch ms, 0 = never
}

export interface RoomView {
  name: string;
  owner: string;
  created: number;
}