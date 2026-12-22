import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { signToken } from "../src/auth.js";
import type { EngineeringBackend } from "../src/engineering/store.js";
import type { Grant } from "../src/engineering/contract.js";
import { HIVE_EVENTS_PATH } from "../src/hive-events.js";
import { createHiveMemHandler } from "../src/server.js";
import { InMemoryHiveMemStore } from "../src/store.js";
import type { AuthPrincipal, JsonObject } from "../src/types.js";

const workspace_id = "example";
const owner: AuthPrincipal = {
  agentId: "operator",
  scopes: ["workspaces:read", "workspaces:write", "engineering:read", "engineering:write"],
  rawClaims: { role: "agent" },
};
const admin: AuthPrincipal = { agentId: "admin", scopes: ["admin:all"], rawClaims: { role: "admin" } };
const repository = "a".repeat(64);
const revision = "b".repeat(40);
const digest = "c".repeat(64);
const sentinel = "private-engineering-example";
const scope = { project: "alpha", workspace_id, repository, destination: "local" };
const preview = { ...scope, view: "preview" };
const fact = {
  id: "implementation", subject: "codec", relation: "implements", value: sentinel,
  source: { revision, locator: "implementation", line: 1, digest, kind: "symbol" },
};
const refresh = { ...scope, id: "map", action: "refresh", operation: randomUUID(), expected: 0, revision, facts: [fact] };
const base = "/v1/engineering";

async function fixture(t: TestContext, mode: "enabled" | "off" | "volatile" = "enabled") {
  const directory = mkdtempSync(join(tmpdir(), "engineering-api-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const grant: Grant = {
    workspace_id, project: "alpha", owner: owner.agentId, repository,
    epoch: randomUUID(), expires: Date.now() + 60000,
    retention_days: 1, classification: "synthetic", purpose: "engineering",
    vocabulary: ["map", "codec", "implementation", sentinel],
    destinations: ["local"], targets: [], proofs: [],
  };
  const publish = (grants: Grant[]) => writeFileSync(join(directory, "grants.json"), JSON.stringify(grants), {mode: 0o600});
  publish([grant]);
  const records = new Map<string, JsonObject>();
  let accesses = 0;
  const backend: EngineeringBackend = {
    async readEngineering(id) {
      accesses++;
      return structuredClone(records.get(id) ?? null);
    },
    async writeEngineering(id, value) {
      accesses++;
      records.set(id, structuredClone(value));
    },
  };
  const persistence = {
    kind: "qdrant" as const,
    load: async () => new InMemoryHiveMemStore().snapshot(),
    save: async () => {},
  };
  const store = new InMemoryHiveMemStore(mode === "volatile" ? {} : { persistence });
  for (const id of [owner.agentId, "colleague"]) {
    store.registerAgent(admin, { agent_id: id, display_name: "Synthetic" }, "example-" + id);
  }
  store.createWorkspace(owner, { workspace_id, members: [{ agent_id: "colleague", role: "admin" }] });
  const jwtSecret = randomUUID() + randomUUID();
  const server = createServer(createHiveMemHandler({
    store, jwtSecret, ...(mode === "off" ? {} : {engineering: { directory, backend }}),
  })).listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const call = async (path: string, body?: unknown, actor = owner) => {
    const token = signToken(jwtSecret, { ...actor.rawClaims, sub: actor.agentId, scope: actor.scopes.join(" "),
      exp: Math.floor(Date.now() / 1000) + 300 });
    return fetch("http://127.0.0.1:" + address.port + path, {
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
  };
  return { grant, publish, store, records, call, accesses: () => accesses };
}

for (const mode of ["volatile", "off"] as const) {
  test("engineering is unavailable with " + mode + " storage or configuration", async (t) => {
    const { call, accesses } = await fixture(t, mode);
    assert.equal((await (await call("/v1/capabilities")).json()).engineering, undefined);
    assert.equal((await call(base + "/projects")).status, 404);
    assert.equal((await call(base + "/read", preview)).status, 404);
    assert.equal((await call(base + "/write", refresh)).status, 404);
    assert.equal(accesses(), 0);
  });
}

test("engineering HTTP refuses broad credentials, wrong owners, workspaces and revoked grants before lookup", async (t) => {
  const { call, publish, grant, accesses } = await fixture(t);
  assert.equal((await (await call("/v1/capabilities")).json()).engineering, "v1");
  const allowed = await call(base + "/projects");
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get("cache-control"), "no-store");
  assert.deepEqual((await allowed.json()).projects, [{ workspace_id, project: "alpha", expires: grant.expires }]);
  for (const actor of [
    { ...admin, agentId: owner.agentId },
    { ...owner, scopes: ["*"] },
    { ...owner, scopes: ["engineering:*"] },
    { ...owner, agentId: "colleague" },
    { ...owner, rawClaims: { role: "agent", workspace_ids: ["other"] } },
  ]) {
    for (const [route, request] of [["/read", preview], ["/write", refresh]] as const) {
      const denied = await call(base + route, request, actor);
      assert.equal(denied.status, 404);
      assert.doesNotMatch(await denied.text(), /alpha|example|codec/);
    }
  }
  assert.equal((await call(base + "/write", refresh, { ...owner, scopes: ["engineering:read"] })).status, 404);
  assert.equal((await call(base + "/read", { ...preview, repository: digest })).status, 404);
  assert.equal((await call(base + "/read", { ...preview, destination: "synthetic-codex" })).status, 404);
  assert.equal((await call(base + "/read", { ...preview, workspace_id: "*" })).status, 400);
  const unknown = await call(base + "/read", { ...preview, project: "unknown" });
  assert.equal(unknown.status, 404);
  publish([{ ...grant, expires: Date.now() - 1 }]);
  assert.equal((await call(base + "/read", preview)).status, 404);
  publish([]);
  assert.deepEqual((await (await call(base + "/projects")).json()).projects, []);
  const revoked = await call(base + "/read", preview);
  assert.equal(revoked.status, 404);
  assert.equal((await revoked.json()).detail, (await unknown.json()).detail);
  assert.equal(accesses(), 0);
});

test("engineering HTTP rejects unapproved fields and values without echoing or persisting input", async (t) => {
  const { call, records, store } = await fixture(t);
  const canary = "prohibited-example-canary";
  for (const body of [
    { ...refresh, prompt: canary },
    { ...refresh, facts: [{ ...fact, value: canary }] },
    { ...refresh, facts: [{ ...fact, source: { ...fact.source, path: canary } }] },
  ]) {
    const response = await call(base + "/write", body);
    assert.equal(response.status, 400);
    assert.ok(!(await response.text()).includes(canary));
  }
  assert.equal(records.size, 0);
  assert.ok(!JSON.stringify(store.snapshot()).includes(canary));
});

test("engineering source data is absent from ordinary memory and administrative surfaces", async (t) => {
  const { call, store, publish } = await fixture(t);
  const write = await call(base + "/write", refresh);
  assert.equal(write.status, 200);
  const view = await call(base + "/read", preview);
  assert.equal(view.status, 200);
  assert.equal((await view.json()).facts[0].value, sentinel);
  for (const [path, body] of [
    ["/v1/memories/search", { query: "codec", workspace_id: "*" }],
    ["/v1/memories/browse?workspace_id=*"],
    ["/v1/graph/entities?workspace_id=*"],
    ["/v1/graph/relations?workspace_id=*"],
    ["/v1/admin/workspaces/example/export"],
    ["/v1/audit/export"],
    [HIVE_EVENTS_PATH],
  ] as const) {
    const response = await call(path, body, admin);
    assert.equal(response.status, 200, path);
    const text = await response.text();
    for (const value of [sentinel, digest, revision, repository]) assert.ok(!text.includes(value), path);
  }
  assert.ok(!JSON.stringify(store.snapshot()).includes(sentinel));
  publish([]);
  assert.equal((await call(base + "/read", preview)).status, 404);
  assert.equal((await call(base + "/write", refresh)).status, 404);
});

test("a direct dependency grant cannot disclose a revoked peer or a second hop", async (t) => {
  const { call, publish, grant } = await fixture(t);
  const enrolled = ["alpha", "beta", "gamma"].map((project, i): Grant => ({
    ...grant,
    project,
    repository: ["a", "b", "c"][i]!.repeat(64),
    epoch: randomUUID(),
    vocabulary: [...grant.vocabulary, "alpha", "beta", "gamma", "link", "manifest"],
    targets: [["beta"], ["gamma"], []][i]!,
  }));
  publish(enrolled);
  for (const { project, targets, repository } of enrolled.slice(0, 2)) {
    const link = {
      id: "link", relation: "depends-on", subject: project, value: targets[0],
      source: { revision, locator: "manifest", line: 1, digest, kind: "manifest" },
    };
    const created = await call(base + "/write", {
      ...refresh, project, repository, operation: randomUUID(), facts: [fact, link],
    });
    assert.equal(created.status, 200);
  }
  const view = await call(base + "/read", preview);
  assert.equal(view.status, 200);
  assert.deepEqual((await view.json()).facts.map((f: { value:string }) => f.value), [sentinel, "beta"]);
  const hop = { ...preview, target: "beta", repository: enrolled[1]!.repository };
  const peer = await call(base + "/read", hop);
  assert.equal(peer.status, 200);
  assert.deepEqual((await peer.json()).facts, [fact]);
  assert.equal((await call(base + "/read", { ...hop, target: "gamma", repository: enrolled[2]!.repository })).status, 404);
  publish([enrolled[0]!]);
  assert.equal((await call(base + "/read", hop)).status, 404);
  assert.deepEqual((await (await call(base + "/read", preview)).json()).facts, [fact]);
});

test("retiring a task called map closes that task ID without blocking refresh", async (t) => {
  const { call } = await fixture(t);
  const canForget = { ...owner, scopes: [...owner.scopes, "engineering:admin"] };
  const checkpoint = {
    ...scope, id: "map", action: "checkpoint", expected: 1, operation: randomUUID(),
    task: {
      objective: "codec", next: "codec", completed: [], failed: [], attempted: [],
      unverified: [], open: [], blockers: [], approvals: [],
      state: { tree: digest, branch: digest, head: revision, base: revision, dirty: digest, detached: false, changed: [] },
    },
  };
  assert.equal((await call(base + "/write", refresh)).status, 200);
  assert.equal((await call(base + "/write", checkpoint)).status, 200);
  const { tasks } = await (await call(base + "/read", { ...scope, view: "inspect" })).json();
  assert.equal((await call(base + "/write", {
    ...scope, id: "map", action: "forget", operation: randomUUID(), expected: 2, version: tasks[0].version,
  }, canForget)).status, 200);
  const update = { ...refresh, expected: 3, operation: randomUUID() };
  assert.equal((await call(base + "/write", update)).status, 200);
  assert.equal((await call(base + "/write", {
    ...checkpoint, expected: 4, operation: randomUUID(),
  })).status, 409);
});

test("a refresh compacts expired lessons without reading their version or reopening their ID", async (t) => {
  const { call, publish, grant, records } = await fixture(t);
  const reviewer = { ...owner, scopes: [...owner.scopes, "engineering:review"] };
  const inspect = { ...scope, view: "inspect" };
  const propose = {
    ...scope, id: "map", action: "propose", expected: 1, operation: randomUUID(),
    lesson: {
      kind: "convention", symptom: "codec", cause: "implementation", fix: "codec",
      counterexample: "map", environment: "codec", applies: digest,
      source: { ...fact.source, kind: "correction" },
    },
  };
  const now = Date.now();
  assert.equal((await call(base + "/write", refresh)).status, 200);
  publish([{ ...grant, expires: now + 20_000 }]);
  assert.equal((await call(base + "/write", propose)).status, 200);
  publish([grant]);
  t.mock.method(Date, "now", () => now + 25_000);
  const read = await call(base + "/read", inspect, reviewer);
  assert.equal(read.status, 200);
  assert.deepEqual((await read.json()).lessons, []);
  assert.match(JSON.stringify([...records.values()]), /"counterexample"/);
  const update = { ...refresh, expected: 2, operation: randomUUID() };
  assert.equal((await call(base + "/write", update)).status, 200);
  assert.doesNotMatch(JSON.stringify([...records.values()]), /"counterexample"/);
  assert.equal((await call(base + "/write", {
    ...propose, expected: 3, operation: randomUUID(),
  })).status, 409);
  assert.equal((await call(base + "/write", {
    ...update, expected: 3, operation: randomUUID(),
  })).status, 200);
});

test("private grants require separate scope, local access and repository binding before mutation", async (t) => {
  const { call, grant, publish, accesses, records } = await fixture(t);
  const local = { ...grant, classification: "private" as const };
  publish([local]);
  const operator = { ...owner, scopes: [...owner.scopes, "engineering:private", "engineering:review", "engineering:admin"] };
  assert.deepEqual((await (await call(base + "/projects")).json()).projects, []);
  assert.equal((await call(base + "/write", refresh)).status, 404);
  assert.equal((await call(base + "/write", { ...refresh, repository: undefined }, operator)).status, 404);
  assert.equal((await call(base + "/read", { ...preview, destination: "synthetic-codex" }, operator)).status, 404);
  assert.equal((await call(base + "/read", preview, { ...operator, rawClaims: { workspace_ids: ["other"] } })).status, 404);
  publish([{ ...local, destinations: ["synthetic-codex", "local"] }]);
  assert.equal((await call(base + "/projects", undefined, operator)).status, 503);
  publish([local, { ...grant, project: "beta", targets: ["alpha"] }]);
  assert.equal((await call(base + "/read", { ...preview, project: "beta", target: "alpha" }, operator)).status, 404);
  assert.equal(accesses(), 0);
  assert.equal((await call(base + "/write", refresh, operator)).status, 200);
  const state = { tree: digest, branch: digest, head: revision, base: revision, dirty: digest, detached: false, changed: [] };
  const task = { objective: "codec", next: "map", completed: [], failed: [], attempted: [], unverified: [], open: [], blockers: [], approvals: [], state };
  const checkpoint = { ...scope, id: "codec", action: "checkpoint", expected: 1, operation: randomUUID(), task };
  assert.equal((await call(base + "/write", checkpoint, operator)).status, 200);
  const proposal = { ...scope, id: "map", action: "propose", expected: 2, operation: randomUUID(),
    lesson: { kind: "convention", symptom: "codec", cause: "implementation", fix: sentinel,
      counterexample: "map", environment: "codec", applies: digest, source: { ...fact.source, kind: "correction" } } };
  assert.equal((await call(base + "/write", proposal, operator)).status, 200);
  const view = async (request: object) => (await call(base + "/read", { ...scope, ...request }, operator)).json();
  const before = await view({ view: "resume", current: state });
  assert.equal(before.classification, "private");
  assert.deepEqual(before.lessons, []);
  assert.equal(before.tasks[0].task.next, "map");
  const inspect = await view({ view: "inspect", repository: undefined });
  const approve = { ...scope, id: "map", action: "approve", expected: 3, operation: randomUUID(), version: inspect.lessons[0].version };
  assert.equal((await call(base + "/write", approve, { ...owner, scopes: [...owner.scopes, "engineering:private"] })).status, 404);
  assert.equal((await call(base + "/write", approve, operator)).status, 200);
  const after = await view({ view: "resume", current: state });
  assert.equal(after.lessons[0].lesson.fix, sentinel);
  const stale = await view({ view: "resume", current: { ...state, dirty: repository } });
  assert.equal(stale.outcome, "drift");
  assert.deepEqual([stale.tasks, stale.facts, stale.lessons], [[], [], []]);
  const erase = { ...scope, id: "map", action: "erase", expected: 4, operation: randomUUID(), version: after.lessons[0].version };
  assert.equal((await call(base + "/write", erase, operator)).status, 200);
  assert.deepEqual((await view({ view: "inspect" })).lessons, []);
  assert.ok(!JSON.stringify([...records.values()]).includes('"symptom"'));
  // Relabeling an existing enrollment must never disclose it to a synthetic caller.
  publish([grant]);
  const changed = await call(base + "/read", preview);
  assert.equal(changed.status, 503);
  assert.ok(!(await changed.text()).includes(sentinel));
  publish([]);
  assert.equal((await call(base + "/read", preview, operator)).status, 404);
});
