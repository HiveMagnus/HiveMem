import { z } from "zod";

// Closed wire format. Only operator-approved identifiers may carry meaning.
// A source path, a command line or a chat message is never a record.
export const key = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/);
export const digest = z.string().regex(/^[0-9a-f]{64}$/);
const commit = z.string().regex(/^[0-9a-f]{40}$/);
const time = z.number().int().positive();
const destination = z.enum(["local", "synthetic-codex"]);
const scope = {
  workspace_id: key,
  project: key,
  destination,
  repository: digest.optional(),
};
export const source = z.strictObject({
  revision: commit,
  locator: key,
  line: z.number().int().min(1).max(100000),
  digest,
  kind: z.enum([
    "manifest",
    "guidance",
    "decision",
    "symbol",
    "test",
    "regression",
    "correction",
  ]),
});
export const fact = z.strictObject({
  id: key,
  relation: z.enum([
    "depends-on",
    "implements",
    "tests",
    "convention",
    "decides",
    "invalidates",
  ]),
  subject: key,
  value: key,
  reason: key.optional(),
  previous: key.optional(),
  source,
});
export const snapshot = z.strictObject({
  tree: digest,
  branch: digest,
  head: commit,
  base: commit,
  dirty: digest,
  detached: z.boolean(),
  changed: z.array(key).max(32),
});
const fields = {
  objective: key,
  state: snapshot,
  completed: z.array(key).max(16),
  attempted: z.array(key).max(16),
  failed: z.array(key).max(16),
  unverified: z.array(key).max(16),
  open: z.array(key).max(16),
  blockers: z.array(key).max(16),
  approvals: z.array(key).max(16),
  next: key,
  proof: digest.optional(),
};
export const task = z.strictObject(fields);
export const lesson = z.strictObject({
  kind: z.enum(["repair", "convention"]),
  symptom: key,
  cause: key,
  fix: key,
  environment: key,
  counterexample: key,
  source,
  applies: digest,
  proof: digest.optional(),
  supersedes: key.optional(),
});
export const read = z.strictObject({
  ...scope,
  view: z.enum(["inspect", "preview", "resume", "history"]),
  target: key.optional(),
  task: key.optional(),
  current: snapshot.optional(),
});
const writeBase = {
  ...scope,
  expected: z.number().int().nonnegative(),
  operation: z.uuid(),
  id: key,
};
export const write = z.discriminatedUnion("action", [
  z.strictObject({
    ...writeBase,
    action: z.literal("refresh"),
    revision: commit,
    facts: z.array(fact).max(128),
  }),
  z.strictObject({ ...writeBase, action: z.literal("checkpoint"), task }),
  z.strictObject({
    ...writeBase,
    action: z.enum(["propose", "amend"]),
    lesson,
  }),
  z.strictObject({
    ...writeBase,
    action: z.enum([
      "approve",
      "reject",
      "withdraw",
      "erase",
      "expire",
      "pause",
      "complete",
      "forget",
    ]),
    version: digest,
  }),
]);
export const storedTask = z.strictObject({
  id: key,
  version: digest,
  status: z.enum(["open", "paused", "complete"]),
  task,
  updated: time,
  expires: time,
});
export const storedLesson = z.strictObject({
  id: key,
  version: digest,
  status: z.enum([
    "pending",
    "approved",
    "superseded",
    "withdrawn",
    "rejected",
  ]),
  lesson,
  updated: time,
  expires: time,
});
export const result = z.strictObject({
  workspace_id: key,
  project: key,
  repository: digest,
  revision: commit.nullable(),
  sequence: z.number().int().nonnegative(),
  retention_days: z.number().int(),
  expires: time,
  classification: z.enum(["synthetic", "private"]),
  choices: z.array(key).optional(),
  indexed_at: time.optional(),
  permissions: z.array(z.enum(["read", "write", "review", "admin"])),
  facts: z.array(fact),
  tasks: z.array(storedTask),
  lessons: z.array(storedLesson),
  outcome: z.enum(["ok", "select-task", "drift", "blocked", "empty", "replay"]),
  omissions: z.array(
    z.enum([
      "expired",
      "changed",
      "unverified",
      "conflict",
      "pending-approval",
    ]),
  ),
});
export const projectGrant = z.strictObject({
  workspace_id: key,
  project: key,
  owner: z.string().min(1).max(128),
  repository: digest,
  epoch: z.uuid(),
  expires: time,
  retention_days: z.number().int().min(1).max(90),
  classification: z.enum(["synthetic", "private"]),
  purpose: z.literal("engineering"),
  vocabulary: z.array(key).min(1).max(400),
  destinations: z.array(destination).min(1),
  targets: z.array(key).max(32),
  proofs: z.array(digest).max(128),
}).refine((grant) => grant.classification !== "private" ||
  (grant.destinations.length === 1 && grant.destinations[0] === "local" && !grant.targets.length),
  "Private projects require local-only access without linked projects");
export type Grant = z.infer<typeof projectGrant>;
export type Read = z.infer<typeof read>;
export type Write = z.infer<typeof write>;
export type View = z.infer<typeof result>;
export const projects = z.strictObject({
  projects: z.array(
    z.strictObject({ workspace_id: key, project: key, expires: time }),
  ),
});
