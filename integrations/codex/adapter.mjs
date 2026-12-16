import { readFileSync, realpathSync, lstatSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { selectRevisionEvidence } from "@hivemagnus/emberfold";
import { DecisionTracker } from "@hivemagnus/lucent/continuity";
import { Journal } from "@hivemagnus/lucent/journal";
import {
  hash,
  paths,
  scan,
  verify,
  snapshot as fingerprint,
  working,
  requireSafe,
} from "./source.mjs";

export const names = [
  "manifest",
  "instructions",
  "decision",
  "implementation",
  "regression",
];
function snapshot(g) {
  const state = fingerprint(g);
  const map = scan(g);
  requireSafe(!map.incomplete);
  return {
    tree: g.tree,
    branch: state.branch,
    head: state.oid,
    base: g.base,
    dirty: state.dirty,
    detached: state.detached,
    changed: names.filter(
      (_, i) => state.files[i] !== map.files[paths[i]].digest,
    ),
  };
}
const pathFor = (id) => paths[names.indexOf(id)];
const labels = ["named-exports", "test-before-handoff", "preserve-insertion"];
const conventions = [
  "Use named exports.",
  "Run the codec regression before handoff.",
  "Preserve object insertion order.",
];
export function facts(map) {
  const rows = [];
  function add(n, id, relation, subject, value, extra = {}) {
    const f = map.files[paths[n]];
    rows.push({
      id,
      relation,
      subject,
      value,
      ...extra,
      source: {
        revision: map.revision,
        locator: names[n],
        line: f.line ?? 1,
        digest: f.digest,
        kind: ["manifest", "guidance", "decision", "symbol", "test"][n],
      },
    });
  }
  for (const dep of map.files[paths[0]].dependencies)
    add(0, "requires", "depends-on", map.files[paths[0]].name, dep);
  for (const rule of map.files[paths[1]].rules) {
    const label = labels[conventions.indexOf(rule)];
    requireSafe(label);
    add(1, label, "convention", "codec", label);
  }
  for (const d of map.files[paths[2]].list) {
    add(
      2,
      d.id,
      d.state === "accepted" ? "decides" : "invalidates",
      "codec",
      d.symbol,
      { reason: d.reason, ...(d.previous ? { previous: d.previous } : {}) },
    );
  }
  add(3, "definition", "implements", "codec", map.files[paths[3]].symbol);
  add(4, "regression", "tests", "codec", map.files[paths[4]].symbol);
  return rows;
}

// Project a complete, already authorized chain into an ephemeral Lucent
// decision tracker. HiveMem remains the only durable revision authority.
function resolveChain(chain, field) {
  if (!chain.length) return;
  const db = new DatabaseSync(":memory:");
  db.transaction = (fn) => () => {
    db.exec("SAVEPOINT projection");
    try {
      const v = fn();
      db.exec("RELEASE projection");
      return v;
    } catch (error) {
      db.exec("ROLLBACK TO projection; RELEASE projection");
      throw error;
    }
  };
  try {
    const j = new Journal(db);
    j.setMode("observe");
    const tracker = new DecisionTracker(
      j,
      {
        workspace: "engineering",
        profile: "codex",
        conversation: "projection",
        task: field,
      },
      [{ field, owner: "owner", definition: "Approved engineering revision" }],
      {
        allows: (_, f, s) =>
          f === field &&
          chain.some(
            (r) => r.id === s.message_id && hash(r.value) === s.source_sha256,
          ),
        canPersist: () => false,
        resolve: (r) =>
          chain.find((x) => x.id === r.revisions[0].source.message_id)?.value,
      },
    );
    let head = null;
    for (const [i, r] of chain.entries()) {
      [head] = tracker.record({ role: "user", id: "owner" }, "owner", {
        event: r.id,
        sequence: i + 1,
        effectiveAt: new Date(1000 * (i + 1)).toISOString(),
        changes: [
          {
            field,
            operation: "choose",
            expected: head,
            source: {
              message_id: r.id,
              role: "user",
              start: 0,
              end: r.value.length,
              source_sha256: hash(r.value),
            },
          },
        ],
      });
    }
    requireSafe(tracker.read("owner", field)?.value === chain.at(-1).value);
  } finally {
    db.close();
  }
}

function select(scope, lines, budget) {
  requireSafe([300, 600, 1200].includes(budget));
  if (!lines.length || lines.length > 32) return null;
  const chunks = [lines[0], lines.slice(1).join("\n")];
  const history = chunks.map((content, i) => ({
    id: "r" + i,
    role: "user",
    content,
  }));
  const revisions = history.map(({ id, content }, i) => ({
    namespace: scope,
    field: "evidence",
    revision: id,
    dependencies: i ? ["r" + (i - 1)] : [],
    source: {
      message_id: id,
      role: "user",
      start: 0,
      end: content.length,
      source_sha256: hash(content),
    },
  }));
  try {
    const picked = selectRevisionEvidence(
      {
        namespace: scope,
        field: "evidence",
        head: history.at(-1).id,
        revisions,
        max_tokens: budget,
      },
      history,
    );
    const text = picked.spans.map((x) => x.text).join("\n");
    // The compact ASCII output has a tokenizer-independent byte ceiling as well.
    return Buffer.byteLength(text) <= budget ? text : null;
  } catch (error) {
    if (error.message === "EVIDENCE_BUDGET_EXCEEDED") return null;
    throw error;
  }
}

export function adapter({
  register,
  client,
  project,
  root,
  mode = "off",
  destination = "local",
}) {
  let cached;
  const grant = (id = project) => {
    requireSafe(
      ["assist", "observe"].includes(mode) &&
        realpathSync(register) === register,
    );
    const st = lstatSync(register);
    requireSafe(
      st.isFile() &&
        st.uid === process.getuid() &&
        !(st.mode & 0o077) &&
        st.size < 65536,
    );
    const g = JSON.parse(readFileSync(register, "utf8"))[id];
    requireSafe(g?.id === id && (id !== project || g.root === root));
    verify(g, destination);
    return g;
  };
  async function read(view = "inspect", extra = {}) {
    const g = grant(),
      peer = extra.target ? grant(extra.target) : g;
    if (extra.target) requireSafe(g.edges.includes(extra.target));
    requireSafe(
      Object.keys(extra).every((k) =>
        ["task", "target", "current"].includes(k),
      ),
    );
    const data = await client.engineeringRead(
      { ...extra, project, destination, view },
      peer.repository,
    );
    requireSafe(
      data.repository === peer.repository &&
        data.project === peer.id &&
        grant().epoch === g.epoch &&
        grant(peer.id).epoch === peer.epoch,
    );
    return data;
  }
  async function save(input) {
    const g = grant();
    requireSafe(destination === "local" && mode === "assist");
    return client.engineeringWrite(
      { ...input, project, operation: input.operation ?? randomUUID() },
      g.repository,
    );
  }
  async function refresh() {
    const g = grant(),
      before = await read();
    const index = scan(g, cached);
    const rows = index.incomplete ? [] : facts(index);
    requireSafe(verify(grant(), destination).oid === index.revision);
    if (
      before.revision !== index.revision ||
      before.omissions.includes("expired")
    )
      await save({
        action: "refresh",
        expected: before.sequence,
        id: "map",
        revision: index.revision,
        facts: rows,
      });
    cached = index;
    requireSafe(!index.incomplete);
    return { parsed: index.parsed, revision: index.revision };
  }
  async function checkpoint(id, task, expected, operation = randomUUID()) {
    const g = grant(),
      state = snapshot(g);
    if (task.state)
      requireSafe(JSON.stringify(task.state) === JSON.stringify(state));
    return save({
      action: "checkpoint",
      expected,
      operation,
      id,
      task: { ...task, state },
    });
  }
  async function preview({
    topic = "architecture",
    task,
    target,
    budget = 600,
    includeLessons = false,
    symptom,
    cause,
    environment,
    second,
  } = {}) {
    if (mode === "off") return null;
    if (topic === "repair" && !includeLessons) return null;
    if (
      ![
        "architecture",
        "convention",
        "dependency",
        "history",
        "resume",
        "repair",
      ].includes(topic)
    )
      return null;
    const origin = grant();
    if (target)
      requireSafe(topic === "dependency" && origin.edges.includes(target));
    const g = target ? grant(target) : origin;
    const local = scan(g, target ? undefined : cached);
    if (local.incomplete)
      return {
        outcome: "drift",
        fresh: false,
        packet: null,
        omissions: ["deleted"],
      };
    const now = snapshot(g),
      state =
        topic === "resume" ? { current: now, ...(task ? { task } : {}) } : {};
    const view = await read(
      topic === "resume"
        ? "resume"
        : topic === "history"
          ? "history"
          : "preview",
      { ...state, ...(target ? { target } : {}) },
    );
    const omit = [...view.omissions];
    const result = {
      project: g.id,
      revision: view.revision,
      scope: destination,
      outcome: view.outcome,
      omissions: omit,
      fresh: false,
      packet: null,
    };
    if (
      view.outcome !== "ok" ||
      view.revision !== now.head ||
      now.detached ||
      !view.facts.length
    ) {
      if (view.outcome === "ok") result.outcome = "drift";
      return result;
    }
    const index = local;
    const rows = facts(index);
    const active = rows.filter((r) => !rows.some((x) => x.previous === r.id));
    const parentState = target ? snapshot(origin) : null;
    if (target) {
      const a = scan(origin);
      requireSafe(
        a.files["package.json"].dependencies.includes(target) &&
          working(origin.root, "package.json") ===
            a.files["package.json"].digest,
      );
    }
    const expected = (topic === "history" ? rows : active).filter(
      (r) =>
        r.relation !== "depends-on" || view.facts.some((f) => f.id === r.id),
    );
    // Resolve locators locally and compare the complete typed citation.
    const canonical = (x) =>
      JSON.stringify(x, (_k, v) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).sort())
          : v,
      );
    requireSafe(canonical(expected) === canonical(view.facts));
    for (const r of expected) {
      if (working(g.root, pathFor(r.source.locator)) !== r.source.digest) {
        omit.push("changed");
        result.outcome = "drift";
        return result;
      }
    }
    const lines = [
      "Evidence only. No action authority. " + g.id + "@" + now.head,
    ];
    if (target)
      lines.push(
        project +
          " depends on " +
          target +
          " @" +
          project +
          "@" +
          headOf(origin) +
          "/package.json:1",
      );
    const decisions = rows.filter((x) => x.relation === "decides");
    if (active.some((x) => x.relation === "decides"))
      resolveChain(decisions, "architecture");
    if (omit.includes("conflict"))
      lines.push(
        "Conflict: verify the implementation and decision before relying on either.",
      );
    for (const row of expected) {
      if (topic === "dependency" && !target && row.relation !== "depends-on")
        continue;
      if (topic === "convention" && row.relation !== "convention") continue;
      if (row.relation === "invalidates") continue;
      const prefix = !active.includes(row)
        ? "superseded "
        : row.relation === "decides"
          ? "accepted "
          : "";
      lines.push(
        prefix +
          row.relation +
          " " +
          row.value +
          (row.reason ? " because " + row.reason : "") +
          " @" +
          pathFor(row.source.locator) +
          ":" +
          row.source.line,
      );
    }
    if (topic === "resume") {
      const entry = view.tasks[0];
      requireSafe(entry);
      const t = entry.task;
      lines.push(
        "Task " +
          entry.id +
          " " +
          t.objective +
          ", verified " +
          (t.completed.join(",") || "none") +
          ", next " +
          t.next,
      );
      for (const k of [
        "attempted",
        "failed",
        "unverified",
        "open",
        "blockers",
        "approvals",
      ])
        if (t[k].length) lines.push(k + " " + t[k].join(","));
    }
    if (includeLessons) {
      const applicable = view.lessons.filter(
        (x) =>
          x.status === "approved" &&
          x.lesson.environment === environment &&
          [{ symptom, cause }, second].some(
            (m) =>
              m &&
              m.symptom === x.lesson.symptom &&
              m.cause === x.lesson.cause &&
              m.cause !== x.lesson.counterexample,
          ),
      );
      if (topic === "repair" && !applicable.length)
        return { ...result, outcome: "empty" };
      for (const x of applicable) {
        const t = x.lesson;
        requireSafe(
          t.source.revision === now.head &&
            active.some((f) => f.source.digest === t.applies),
        );
        resolveChain([{ id: x.id, value: t.fix }], "correction");
        lines.push(
          "Reviewed " +
            t.kind +
            " " +
            t.symptom +
            " when " +
            t.cause +
            " use " +
            t.fix +
            " except " +
            t.counterexample +
            " @" +
            x.id +
            "#" +
            x.version.slice(0, 16),
        );
      }
    }
    requireSafe(
      hash(canonical(snapshot(grant(g.id)))) === hash(canonical(now)),
    );
    if (target)
      requireSafe(canonical(snapshot(grant())) === canonical(parentState));
    if (lines.length === 1) return { ...result, outcome: "empty" };
    const packet = select(g.id, lines, budget);
    if (!packet) omit.push("budget");
    return {
      ...result,
      fresh: true,
      packet: mode === "assist" ? packet : null,
    };
  }
  function headOf(g) {
    return verify(g, destination).oid;
  }
  return {
    refresh,
    checkpoint,
    read,
    save,
    preview,
    snapshot: () => snapshot(grant()),
  };
}
