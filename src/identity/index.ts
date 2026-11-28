import { randomUUID } from "node:crypto";

// nodeId is not generated here: it comes from the config (Config.nodeId).

export function newBootId(): string {
  return randomUUID();
}

export function newConnectionId(): string {
  return randomUUID();
}
