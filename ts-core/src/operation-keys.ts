import { createHash } from "node:crypto";

/**
 * Canonical JSON for stored digests and keys: object keys ordered by `localeCompare`. Queue
 * operation receipt keys, their payload hashes and conclusion cursor scopes are built from it and
 * persisted or handed to clients, so the output must never change. (The `Idempotency-Key`
 * fingerprint in idempotency.ts orders keys by code unit instead and is a separate format.)
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value !== null && typeof value === "object") return "{" + Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => JSON.stringify(key) + ":" + canonicalJson(entry)).join(",") + "}";
  return JSON.stringify(value) ?? "null";
}

/** The ID a queue operation receipt is stored under in the `operations` map. */
export function queueOperationReceiptKey(owner: string, workspace: string, task: string, id: string): string {
  return "queue-operation:" + createHash("sha256").update(canonicalJson([owner, workspace, task, id])).digest("hex");
}
