import type { Admin } from "./admin";
import type { ImageMime } from "./images";
import type { Room } from "./room";

export interface AppEnv extends Omit<Env, "ROOM" | "ADMIN"> {
  ROOM: DurableObjectNamespace<Room>;
  ADMIN: DurableObjectNamespace<Admin>;
  MASTER_KEY: string;
  ATTACHMENT_ROOM_CAP_BYTES?: string;
  ATTACHMENT_GLOBAL_CAP_BYTES?: string;
  NOTIFY_ALLOW_LOCAL_WEBHOOKS?: string;
  NOTIFY_BACKOFF_MS?: string;
}

export interface PeerView {
  name: string;
  device: string;
  note: string;
  online: boolean;
}

export type MessageKind = "text" | "image";

export interface AttachmentMeta {
  id: string;
  name: string;
  mime: ImageMime;
  size: number;
  width: number | null;
  height: number | null;
  expired: boolean;
}

export interface Msg {
  id: number;
  from: string;
  to: string;
  text: string;
  ts: number;
  kind: MessageKind;
  attachment?: AttachmentMeta;
  attachments?: AttachmentMeta[];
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

export type SubscriptionKind = "webhook" | "mcp";

export interface SubscriptionView {
  id: string;
  peer: string;
  kind: SubscriptionKind;
  target: string;
  created: number;
  expires: number; // epoch ms, 0 = never
  active: boolean;
  includeText: boolean;
  lastSuccess: number | null;
  lastError: string | null;
}
