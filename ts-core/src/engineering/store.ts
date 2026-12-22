import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { durableJson } from "../durable-file.js";
import type { AuthPrincipal, JsonObject } from "../types.js";
import {
  projectGrant,
  read,
  write,
  result,
  type Grant,
  type View,
  type Read,
  type Write,
} from "./contract.js";

export interface EngineeringBackend {
  readEngineering(id: string): Promise<JsonObject | null>;
  writeEngineering(id: string, value: JsonObject): Promise<void>;
}
function fail(status = 404): never {
  throw Object.assign(
    new Error(
      status === 409
        ? "Engineering revision changed"
        : status === 400
          ? "Invalid engineering request"
          : "Engineering memory unavailable",
    ),
    { status },
  );
}
function check(value: unknown, status = 404): asserts value {
  if (!value) fail(status);
}
function hash(value: unknown) {
  return createHash("sha256")
    .update(
      JSON.stringify(value, (_key, v: unknown) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(
              Object.entries(v).sort(([a], [b]) => a.localeCompare(b)),
            )
          : v,
      ),
    )
    .digest("hex");
}
function trusted(path: string, dir = false) {
  const s = lstatSync(path);
  check(
    realpathSync(path) === path &&
      s.uid === process.getuid!() &&
      !(s.mode & 0o077) &&
      (dir
        ? s.isDirectory()
        : s.isFile() && s.nlink === 1 && s.size <= 1048576),
    503,
  );
}
const schema = z.array(projectGrant).max(64);
type State = {
  factDeadline?: number;
  vocabulary?: string;
  view: View;
  receipts: { id: string; request: string }[];
  retired: string[];
};
type Fence = {
  head: string;
  pending?: { request: string; next: string; at: number };
};
type CheckWorkspace = (actor: AuthPrincipal, workspace: string) => boolean;
const active = (s: View["lessons"][number]) => s.status === "approved";

// One Qdrant point per owner/project/grant epoch. The separate, operator-
// protected digest never contains lesson data and must survive data restores.
export class EngineeringStore {
  private queue = Promise.resolve();
  constructor(
    private root: string,
    private backend: EngineeringBackend,
    private membership: CheckWorkspace,
  ) {}
  private grants() {
    try {
      trusted(this.root, true);
      const file = join(this.root, "grants.json");
      trusted(file);
      const grants = schema.parse(JSON.parse(readFileSync(file, "utf8")));
      check(
        new Set(grants.map((g) => JSON.stringify([g.workspace_id, g.project])))
          .size === grants.length,
        503,
      );
      return grants;
    } catch {
      return fail(503);
    }
  }
  private allowed(a: AuthPrincipal, g: Grant, destination: string) {
    const ws = a.rawClaims.workspace_ids;
    return (
      a.agentId === g.owner &&
      g.expires > Date.now() &&
      g.destinations.some((x) => x === destination) &&
      a.scopes.includes("engineering:read") &&
      (g.classification !== "private" || (destination === "local" && a.scopes.includes("engineering:private"))) &&
      (ws === undefined ||
        (Array.isArray(ws) && ws.includes(g.workspace_id))) &&
      this.membership(a, g.workspace_id)
    );
  }
  projects(a: AuthPrincipal) {
    return {
      projects: this.grants()
        .filter((g) => this.allowed(a, g, "local"))
        .map(({ workspace_id, project, expires }) => ({
          workspace_id,
          project,
          expires,
        })),
    };
  }
  private authorize(a: AuthPrincipal, q: Read | Write) {
    const grants = this.grants();
    const get = (project: string) => {
      const g = grants.find(
        (v) => v.project === project && v.workspace_id === q.workspace_id,
      );
      check(g && this.allowed(a, g, q.destination));
      return g;
    };
    const g = get(q.project);
    if ("view" in q && q.target) {
      check(
        q.view === "preview" &&
          g.targets.includes(q.target) &&
          q.target !== g.project,
      );
      const target = get(q.target);
      check(target.classification === g.classification);
      return target;
    }
    return g;
  }
  execute(a: AuthPrincipal, mode: "read" | "write", body: unknown) {
    const parsed = (mode === "read" ? read : write).safeParse(body);
    if (!parsed.success)
      return Promise.reject(
        Object.assign(new Error("Invalid engineering request"), {
          status: 400,
        }),
      );
    const q = parsed.data;
    const job = this.queue.then(() => this.run(a, q));
    this.queue = job.then(
      () => {},
      () => {},
    );
    return job;
  }
  private async run(a: AuthPrincipal, q: Read | Write): Promise<View> {
    const g = this.authorize(a, q);
    // Local inspection discovers the binding used by the browser review flow.
    // Every other private operation must supply the expected repository.
    if (g.classification === "private" && !("view" in q && q.view === "inspect"))
      check(q.repository === g.repository);
    check(!q.repository || q.repository === g.repository);
    const permissions = (["read", "write", "review", "admin"] as const).filter(
      (k) => a.scopes.includes("engineering:" + k),
    );
    if ("action" in q) {
      const admin = ["erase", "forget"].includes(q.action);
      const review = [
        "approve",
        "reject",
        "withdraw",
        "expire",
        "amend",
      ].includes(q.action);
      check(
        q.destination === "local" &&
          permissions.includes(admin ? "admin" : review ? "review" : "write"),
      );
    } else
      check(
        q.destination === "local" ||
          q.view === "preview" ||
          q.view === "resume",
      );
    const id = hash([
      g.workspace_id,
      g.project,
      g.repository,
      g.owner,
      g.epoch,
    ]);
    const file = join(this.root, id + ".json");
    const raw = await this.backend.readEngineering(id);
    const state: State =
      raw === null
        ? {
            view: {
              workspace_id: g.workspace_id,
              project: g.project,
              repository: g.repository,
              classification: g.classification,
              sequence: 0,
              revision: null,
              retention_days: g.retention_days,
              expires: g.expires,
              permissions: [],
              tasks: [],
              facts: [],
              lessons: [],
              outcome: "empty",
              omissions: [],
            },
            receipts: [],
            retired: [],
          }
        : (raw as unknown as State);
    let fence: Fence = { head: hash(null) };
    if (existsSync(file)) {
      trusted(file);
      fence = JSON.parse(readFileSync(file, "utf8")) as Fence;
    }
    const current = hash(raw);
    if (fence.pending?.next === current) {
      fence = { head: current };
      durableJson(file, fence);
    }
    check(fence.head === current, 503);
    const request = hash(q);
    check(!fence.pending || fence.pending.request === request, 503);
    check(hash(g) === hash(this.authorize(a, q)));
    const v = result.parse(state.view);
    // Vocabulary changes can hide or change the meaning of any stored tag.
    // Require a fresh enrollment epoch instead of reinterpreting records.
    check(!raw || state.vocabulary === hash(g.vocabulary), 503);
    check(
      v.classification === g.classification &&
        v.repository === g.repository &&
        v.project === g.project &&
        v.workspace_id === g.workspace_id,
      503,
    );
    const now = fence.pending?.at ?? Date.now();
    const expires = Math.min(g.expires, now + g.retention_days * 86400000);
    const live = (r: { expires: number; updated: number }) =>
      r.expires > now && r.updated + g.retention_days * 86400000 > now;
    const fresh =
      (state.factDeadline ?? 0) > now &&
      v.indexed_at !== undefined &&
      v.indexed_at + g.retention_days * 86400000 > now;
    if (!fresh) v.facts = [];
    if ("view" in q) {
      const grants = this.grants();
      v.facts = v.facts.filter(
        (f) =>
          f.relation !== "depends-on" ||
          (!q.target &&
            g.targets.includes(f.value) &&
            grants.some(
              (candidate) =>
                candidate.workspace_id === g.workspace_id &&
                candidate.project === f.value &&
                candidate.classification === g.classification &&
                this.allowed(a, candidate, q.destination),
            )),
      );
      return present(v, g, permissions, q, live, fresh);
    }
    const prior = state.receipts.find((r) => r.id === q.operation);
    if (prior) {
      check(prior.request === request, 409);
      return ack(v, permissions, true);
    }
    check(q.expected === v.sequence, 409);
    // Expired rows can never become heads again. Compact them under the same write fence.
    for (const items of [v.tasks, v.lessons]) {
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i]!;
        if (
          live(item) ||
          (item.id === q.id && ["expire", "erase", "forget"].includes(q.action))
        )
          continue;
        state.retired.push(hash(item.id));
        items.splice(i, 1);
      }
    }
    // Refresh replaces the fact map. Its operation label can coincide with a
    // closed task or lesson ID without ever restoring that retired record.
    if (q.action !== "refresh") check(!state.retired.includes(hash(q.id)), 409);
    transition(v, g, q, now, expires, state.retired, live);
    v.sequence++;
    v.expires = expires;
    v.retention_days = g.retention_days;
    v.outcome = "ok";
    const next = {
      vocabulary: hash(g.vocabulary),
      factDeadline:
        q.action === "refresh" ? expires : (state.factDeadline ?? 0),
      view: v,
      receipts: [...state.receipts.slice(-127), { id: q.operation, request }],
      retired: state.retired,
    };
    check(
      next.retired.length <= 4096 &&
        Buffer.byteLength(JSON.stringify(next)) <= 512 * 1024,
      413,
    );
    const digest = hash(next);
    if (fence.pending) check(fence.pending.next === digest, 503);
    durableJson(file, {
      head: current,
      pending: { next: digest, request, at: now },
    });
    await this.backend.writeEngineering(id, next as unknown as JsonObject);
    durableJson(file, { head: digest });
    check(hash(g) === hash(this.authorize(a, q)));
    return ack(v, permissions, false);
  }
}
function ack(v: View, permissions: View["permissions"], replay: boolean): View {
  return {
    ...v,
    facts: [],
    tasks: [],
    lessons: [],
    permissions,
    outcome: replay ? "replay" : "ok",
  };
}
type Live = (r: { expires: number; updated: number }) => boolean;
function transition(
  v: View,
  g: Grant,
  q: Write,
  now: number,
  expires: number,
  retired: string[],
  live: Live,
) {
  const named = (...values: (string | undefined)[]) =>
    check(
      values.every((x) => x === undefined || g.vocabulary.includes(x)),
      400,
    );
  named(q.id);
  const version = hash([v.sequence, q]);
  const i = v.tasks.findIndex((t) => t.id === q.id),
    task = v.tasks[i];
  const j = v.lessons.findIndex((t) => t.id === q.id),
    pending = v.lessons[j];
  const retire = (id: string) => retired.push(hash(id));
  switch (q.action) {
    case "refresh": {
      const ids = new Set<string>(),
        parents = new Set<string>();
      for (const row of q.facts) {
        named(row.id, row.subject, row.value, row.reason, row.source.locator);
        check(row.source.revision === q.revision && !ids.has(row.id), 400);
        const expectedKind = {
          "depends-on": "manifest",
          implements: "symbol",
          tests: "test",
          convention: "guidance",
          decides: "decision",
          invalidates: "decision",
        };
        check(expectedKind[row.relation] === row.source.kind, 400);
        if (row.previous) {
          const parent = q.facts.find((f) => f.id === row.previous);
          check(
            ids.has(row.previous) &&
              !parents.has(row.previous) &&
              parent?.subject === row.subject &&
              (row.relation === "decides" || row.relation === "invalidates") &&
              parent.relation === "decides",
            400,
          );
          parents.add(row.previous);
        }
        if (row.relation === "depends-on") check(g.targets.includes(row.value));
        if (row.relation === "decides")
          check(row.source.kind === "decision" && row.reason, 400);
        ids.add(row.id);
      }
      v.revision = q.revision;
      v.facts = q.facts;
      v.indexed_at = now;
      return;
    }
    case "checkpoint": {
      const t = q.task;
      named(
        t.objective,
        t.next,
        ...t.completed,
        ...t.failed,
        ...t.attempted,
        ...t.unverified,
        ...t.open,
        ...t.blockers,
        ...t.approvals,
        ...t.state.changed,
      );
      check(
        t.state.head === v.revision &&
          !pending &&
          (!task ||
            (live(task) &&
              task.status !== "complete" &&
              task.task.state.tree === t.state.tree)),
        409,
      );
      if (t.completed.length)
        check(
          t.proof &&
            g.proofs.includes(t.proof) &&
            t.proof === hash({ ...t, proof: null }),
          400,
        );
      const entry: View["tasks"][number] = {
        id: q.id,
        task: t,
        version,
        status: "open",
        updated: now,
        expires,
      };
      if (task) v.tasks[i] = entry;
      else {
        check(v.tasks.length < 64, 413);
        v.tasks.push(entry);
      }
      return;
    }
    case "pause":
    case "complete":
    case "forget": {
      check(task && task.version === q.version, 409);
      if (q.action === "forget") {
        v.tasks.splice(i, 1);
        retire(q.id);
        return;
      }
      check(live(task) && task.status !== "complete", 409);
      task.status = q.action === "pause" ? "paused" : "complete";
      task.version = version;
      return;
    }
    case "propose":
    case "amend": {
      const t = q.lesson;
      named(
        t.symptom,
        t.cause,
        t.environment,
        t.fix,
        t.counterexample,
        t.source.locator,
      );
      check(
        !task &&
          t.source.revision === v.revision &&
          t.cause !== t.counterexample,
        400,
      );
      check(
        t.kind === "repair"
          ? t.source.kind === "regression" &&
              t.proof &&
              g.proofs.includes(t.proof) &&
              t.proof === hash({ ...t, proof: null })
          : t.source.kind === "correction" && !t.proof,
        400,
      );
      check(
        v.facts.some((f) => f.source.digest === t.applies),
        409,
      );
      if (t.supersedes)
        check(
          v.lessons.some(
            (x) =>
              active(x) &&
              x.id === t.supersedes &&
              x.lesson.symptom === t.symptom &&
              x.lesson.kind === t.kind,
          ),
          409,
        );
      if (q.action === "amend")
        check(pending && pending.status === "pending" && live(pending), 409);
      else check(!pending && v.lessons.length < 64, 409);
      const entry: View["lessons"][number] = {
        id: q.id,
        lesson: t,
        version,
        status: "pending",
        updated: now,
        expires,
      };
      if (pending) v.lessons[j] = entry;
      else v.lessons.push(entry);
      return;
    }
    default: {
      check("version" in q && pending && pending.version === q.version, 409);
      if (q.action === "erase" || q.action === "expire") {
        if (q.action === "expire") check(!live(pending), 409);
        v.lessons.splice(j, 1);
        retire(q.id);
        return;
      }
      if (q.action === "withdraw") {
        check(active(pending), 409);
        pending.status = "withdrawn";
      } else {
        check(pending.status === "pending" && live(pending), 409);
        if (q.action === "reject") pending.status = "rejected";
        else {
          const t = pending.lesson;
          check(
            t.source.revision === v.revision &&
              v.facts.some((f) => f.source.digest === t.applies) &&
              (!t.proof || g.proofs.includes(t.proof)),
            409,
          );
          const prior = v.lessons.find(
            (x) =>
              active(x) &&
              x.lesson.symptom === t.symptom &&
              x.lesson.kind === t.kind,
          );
          check(prior?.id === t.supersedes, 409);
          if (prior) {
            prior.status = "superseded";
            prior.version = hash([prior.version, version]);
          }
          pending.status = "approved";
        }
      }
      pending.version = version;
    }
  }
}

function present(
  v: View,
  g: Grant,
  permissions: View["permissions"],
  q: Read,
  live: Live,
  fresh: boolean,
): View {
  v.permissions = permissions;
  v.expires = g.expires;
  v.retention_days = g.retention_days;
  const inspect = q.view === "inspect" && q.destination === "local";
  if (inspect && permissions.includes("review")) v.choices = g.vocabulary;

  if (!fresh) {
    v.facts = [];
    if (v.revision) v.omissions.push("expired");
  }
  const previous = new Set(v.facts.map((f) => f.previous));
  const heads = v.facts.filter((f) => !previous.has(f.id));
  const decisions = heads.filter((f) => f.relation === "decides");
  if (
    decisions.some((d) =>
      heads.some(
        (f) =>
          f.subject === d.subject &&
          f.id !== d.id &&
          (f.relation === "decides" || f.relation === "implements") &&
          f.value !== d.value,
      ),
    )
  )
    v.omissions.push("conflict");
  if (q.view !== "history" && !inspect) v.facts = heads;
  v.tasks = v.tasks.filter((t) => live(t) && (!q.task || q.task === t.id));
  const available = v.lessons.filter((t) => live(t));
  v.lessons = available.filter(
    (x) =>
      (inspect && permissions.includes("review")) ||
      (active(x) &&
        x.lesson.source.revision === v.revision &&
        heads.some((f) => f.source.digest === x.lesson.applies) &&
        (!x.lesson.proof || g.proofs.includes(x.lesson.proof))),
  );
  if (!inspect) v.tasks = v.tasks.filter((t) => t.status !== "complete");
  if (q.view === "resume" && v.omissions.includes("conflict"))
    return { ...v, outcome: "blocked", facts: [], tasks: [], lessons: [] };
  if (q.view === "resume") {
    const t = v.tasks[0];
    if (v.tasks.length > 1) {
      v.tasks = [];
      v.outcome = "select-task";
    } else if (!t) v.outcome = "empty";
    else if (
      !fresh ||
      !q.current ||
      q.current.detached ||
      t.task.state.head !== v.revision ||
      hash(t.task.state) !== hash(q.current) ||
      (t.task.proof && !g.proofs.includes(t.task.proof))
    ) {
      v.tasks = [];
      v.outcome = "drift";
      v.omissions.push("changed");
    } else if (
      t.status === "paused" ||
      t.task.approvals.length ||
      t.task.blockers.length
    ) {
      v.outcome = "blocked";
      v.omissions.push("pending-approval");
    } else v.outcome = "ok";
    if (v.outcome !== "ok") {
      v.tasks = [];
      v.facts = [];
      v.lessons = [];
    }
  } else if (!inspect) v.tasks = [];
  if (q.target) {
    v.tasks = [];
    v.lessons = [];
  }
  return v;
}
