/** Closed Engineering Memory v1 wire contract. No free-form text or arbitrary metadata. */
type Check<T> = (value: unknown) => value is T;
type Shape = Record<string, Check<unknown>>;
type Fields<S extends Shape> = { [P in keyof S]: S[P] extends Check<infer T> ? T : never };
type Checked<C> = C extends Check<infer T> ? T : never;
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function record<R extends Shape, O extends Shape = {}>(required: R, optional?: O): Check<Fields<R> & Partial<Fields<O>>> {
  return (value): value is Fields<R> & Partial<Fields<O>> => object(value) &&
    Object.entries(required).every(([k, check]) => Object.hasOwn(value, k) && check(value[k])) &&
    Object.keys(value).every(k => Object.hasOwn(required, k) ||
      (!!optional && Object.hasOwn(optional, k) && optional[k]!(value[k])));
}
function list<T>(check: Check<T>, limit = Infinity): Check<T[]> {
  return (value): value is T[] => Array.isArray(value) && value.length <= limit && value.every(check);
}
function oneOf<T extends string>(...choices: T[]): Check<T> {
  return (value): value is T => typeof value === "string" && choices.includes(value as T);
}
function text(pattern: RegExp): Check<string> {
  return (value): value is string => typeof value === "string" && pattern.test(value);
}
const key = text(/^[a-z][a-z0-9_-]{0,47}$/);
const digest = text(/^[a-f0-9]{64}$/);
const commit = text(/^[a-f0-9]{40}$/);
const time: Check<number> = (v): v is number => Number.isSafeInteger(v) && Number(v) > 0;
const sequence: Check<number> = (v): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const source = record({
  revision: commit, locator: key, line: (v): v is number => time(v) && v <= 100000, digest,
  kind: oneOf("manifest", "guidance", "decision", "symbol", "test", "regression", "correction"),
});
const fact = record({
  id: key, relation: oneOf("depends-on", "implements", "tests", "convention", "decides", "invalidates"),
  subject: key, value: key, source,
}, { reason: key, previous: key });
const snapshot = record({
  tree: digest, branch: digest, head: commit, base: commit, dirty: digest,
  detached: (v): v is boolean => typeof v === "boolean", changed: list(key, 32),
});
const steps = list(key, 16);
const task = record({
  objective: key, state: snapshot, completed: steps, attempted: steps, failed: steps, unverified: steps,
  open: steps, blockers: steps, approvals: steps, next: key,
}, { proof: digest });
const lesson = record({
  kind: oneOf("repair", "convention"), symptom: key, cause: key, fix: key, environment: key,
  counterexample: key, source, applies: digest,
}, { proof: digest, supersedes: key });
const read = record({
  project: key, view: oneOf("inspect", "preview", "history", "resume"),
}, { destination: oneOf("local", "synthetic-codex"), target: key, task: key, current: snapshot });
const write = {
  project: key, expected: sequence, operation: text(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i), id: key,
};
const refresh = record({ ...write, action: oneOf("refresh"), revision: commit, facts: list(fact, 128) });
const checkpoint = record({ ...write, action: oneOf("checkpoint"), task });
const proposal = record({ ...write, action: oneOf("propose", "amend"), lesson });
const transition = record({
  ...write, action: oneOf("pause", "complete", "forget", "approve", "reject", "withdraw", "erase", "expire"), version: digest,
});
const stored = { id: key, version: digest, updated: time, expires: time };
const project = record({ workspace_id: key, project: key, expires: time });
const projects = record({ projects: list(project) });
const result = record({
  workspace_id: key, project: key, repository: digest, sequence,
  revision: (v): v is string | null => v === null || commit(v),
  retention_days: time, expires: time, classification: oneOf("synthetic", "private"),
  permissions: list(oneOf("read", "write", "review", "admin")), facts: list(fact),
  tasks: list(record({ ...stored, status: oneOf("open", "paused", "complete"), task })),
  lessons: list(record({ ...stored, status: oneOf("pending", "approved", "superseded", "withdrawn", "rejected"), lesson })),
  outcome: oneOf("ok", "select-task", "drift", "blocked", "empty", "replay"),
  omissions: list(oneOf("expired", "changed", "unverified", "conflict", "pending-approval")),
}, { indexed_at: time, choices: list(key) });

export type EngineeringProject = Checked<typeof project>;
export type EngineeringSource = Checked<typeof source>;
export type EngineeringFact = Checked<typeof fact>;
export type EngineeringSnapshot = Checked<typeof snapshot>;
export type EngineeringTask = Checked<typeof task>;
export type EngineeringLesson = Checked<typeof lesson>;
export type EngineeringRead = Checked<typeof read>;
export type EngineeringWrite = Checked<typeof refresh | typeof checkpoint | typeof proposal | typeof transition>;
export type EngineeringResult = Checked<typeof result>;

export function requireEngineering(value: unknown): void {
  if (!object(value) || value.storage !== "qdrant" || value.engineering !== "v1")
    throw new Error("Durable Engineering Memory unavailable");
}
export function scopedProjects(value: unknown, workspace: string): EngineeringProject[] {
  if (!projects(value)) throw new Error("Invalid engineering project list");
  return value.projects.filter(p => p.workspace_id === workspace);
}

/** Snapshot input before awaiting any capability check, header provider or retry. */
export function prepareEngineering(workspace: string, mode: "read" | "write",
    input: EngineeringRead | EngineeringWrite, expectedRepository?: string) {
  const request: unknown = JSON.parse(JSON.stringify(input));
  const reading = mode === "read";
  if (!key(workspace) || (expectedRepository !== undefined && !digest(expectedRepository)) ||
      !(reading ? read(request) : refresh(request) || checkpoint(request) || proposal(request) || transition(request)))
    throw new TypeError("Invalid engineering request");
  const q = request as EngineeringRead | EngineeringWrite;
  const target = "target" in q ? q.target : undefined;
  if (target && (!("view" in q) || q.view !== "preview" || target === q.project))
    throw new TypeError("Invalid engineering target");
  if ("view" in q && q.destination === "synthetic-codex" && q.view !== "preview" && q.view !== "resume")
    throw new TypeError("Invalid engineering destination");
  const body = JSON.stringify({ destination: "local", ...q, workspace_id: workspace, repository: expectedRepository });
  function receipt(value: unknown): EngineeringResult {
    if (!result(value) || value.workspace_id !== workspace || value.project !== (target ?? q.project) ||
        (value.classification === "private" && (target || ("destination" in q && q.destination !== undefined && q.destination !== "local") ||
          (!expectedRepository && !("view" in q && q.view === "inspect")))) ||
        (expectedRepository !== undefined && value.repository !== expectedRepository))
      throw new Error("Mismatched engineering scope");
    if ("action" in q) {
      if ((value.outcome === "ok" ? value.sequence !== q.expected + 1 :
          value.outcome !== "replay" || value.sequence <= q.expected) ||
          value.tasks.length || value.lessons.length || value.facts.length || value.choices !== undefined)
        throw new Error("Mismatched engineering acknowledgment");
    } else {
      const reviewer = q.view === "inspect" && value.permissions.includes("review");
      if ((target && (value.tasks.length || value.lessons.length)) ||
          (value.choices !== undefined && !reviewer) ||
          (q.view !== "inspect" && q.view !== "resume" && value.tasks.length > 0) ||
          (q.task && value.tasks.some(t => t.id !== q.task)) ||
          (!reviewer && value.lessons.some(l => l.status !== "approved")))
        throw new Error("Mismatched engineering evidence");
      if (q.view === "resume") {
        const state = value.tasks[0]?.task.state;
        const current = q.current;
        if (value.outcome !== "ok" ? !!(value.tasks.length || value.lessons.length || value.facts.length) :
          !state || !current || value.tasks.length !== 1 || value.tasks[0]?.status !== "open" ||
          value.tasks[0].task.approvals.length > 0 || value.tasks[0].task.blockers.length > 0 ||
          current.detached || state.detached || state.head !== value.revision ||
          state.tree !== current.tree || state.branch !== current.branch || state.head !== current.head ||
          state.base !== current.base || state.dirty !== current.dirty ||
          JSON.stringify(state.changed) !== JSON.stringify(current.changed))
          throw new Error("Mismatched engineering resume");
      }
    }
    return value;
  }
  return { body, receipt };
}
