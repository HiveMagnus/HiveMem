import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { AgentMemoryPageSchema, MemoryDetailSchema, MemoryOptionsSchema, MemoryQueueRunbookSchema } from "../src/browser-memory-contracts.js";
import { signToken } from "../src/auth.js";
import { createHiveMemServer, dashboardRequiredScope } from "../src/server.js";
import { InMemoryHiveMemStore } from "../src/store.js";

const jwtSecret = "c".repeat(64);
const token = (sub: string, scope: string, role = "agent") => signToken(jwtSecret, { sub, role, scope, exp: Math.floor(Date.now() / 1000) + 600 });
const cookie = (value: string) => ({ cookie: "hivemem_dash=" + encodeURIComponent(value), "content-type": "application/json" });

async function withServer(run: (base: string, store: InMemoryHiveMemStore) => Promise<void>): Promise<void> {
  const store = new InMemoryHiveMemStore();
  const server = createHiveMemServer({ jwtSecret, store });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, store); }
  finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

function checkNotice(response: Response): void {
  assert.equal(response.headers.get("link"), '<https://github.com/HiveMagnus/HiveMem/blob/main/HIVEMEM_API.md#dashboard-migration-map>; rel="deprecation"');
  assert.equal(response.headers.has("sunset"), false);
}

async function counters(base: string): Promise<string[]> {
  const authorization = "Bearer " + token("fixture-scraper", "admin:all", "admin");
  const response = await fetch(base + "/metrics", { headers: { authorization } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.has("link"), false);
  const metrics = await response.text();
  assert.match(metrics, /^# TYPE hivemem_ts_dashboard_requests_total counter$/mu);
  return metrics.split("\n").filter(line => line.startsWith("hivemem_ts_dashboard_requests_total{")).sort();
}

function sample(method: string, route: string, outcome: string, count = 1): string {
  return `hivemem_ts_dashboard_requests_total{method="${method}",route="${route}",outcome="${outcome}"} ${count}`;
}

test("dashboard migration counters are protected and aggregate stale cookies, denied writes and valid requests", async () => {
  await withServer(async (base) => {
    assert.deepEqual(await counters(base), []);
    const reader = token("fixture-reader", "memories:read");
    const bearer = { authorization: "Bearer " + reader };
    const legacy = async (path: string, expected: number, init?: RequestInit) => {
      const response = await fetch(base + path, init);
      assert.equal(response.status, expected);
      checkNotice(response);
      return response;
    };
    await legacy("/dashboard", 200);
    await legacy("/dashboard/memories/synthetic-id", 200);
    const login = (value: string, expected: number) => legacy("/dashboard/login", expected, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: value }),
    });
    const stale = signToken(jwtSecret, { sub: "fixture-reader", scope: "memories:read", exp: 1 });
    assert.equal((await login(stale, 401)).headers.has("set-cookie"), false);
    const valid = await login(reader, 200);
    assert.match(valid.headers.get("set-cookie") ?? "", /; HttpOnly; Secure; SameSite=Strict; Path=\/dashboard; Max-Age=86400$/u);
    const headers = { cookie: valid.headers.get("set-cookie")!.split(";")[0]! };
    const options = "/dashboard/api/memory-options";
    await legacy(options, 401, { headers: cookie(stale) });
    await legacy(options, 401, { headers: bearer });
    await legacy(options, 200, { headers });
    for (const id of ["synthetic-one", "synthetic-two"]) {
      const denied = await legacy("/dashboard/api/memories/" + id + "?agent_id=synthetic", 403, {
        method: "DELETE", headers: { ...headers, "x-request-id": id },
      });
      assert.equal((await denied.json() as { detail: string }).detail, "memories:write scope is required");
    }
    await legacy("/dashboard/unrecognized", 401, { method: "PROPFIND" });
    const direct = await fetch(base + "/v1/memory-options", { headers: bearer });
    assert.equal(direct.status, 200);
    assert.equal(direct.headers.has("link"), false);
    assert.equal((await fetch(base + "/dashboard-data")).headers.has("link"), false);
    assert.equal((await fetch(base + "/metrics")).status, 401);
    assert.equal((await fetch(base + "/metrics", { headers })).status, 401);
    assert.equal((await fetch(base + "/metrics", { headers: bearer })).status, 403);
    assert.deepEqual(await counters(base), [
      sample("GET", "/dashboard", "success"),
      sample("GET", "/dashboard/memories/*", "success"),
      sample("POST", "/dashboard/login", "unauthorized"),
      sample("POST", "/dashboard/login", "success"),
      sample("GET", options, "unauthorized", 2),
      sample("GET", options, "success"),
      sample("DELETE", "/dashboard/api/memories/*", "forbidden", 2),
      sample("OTHER", "other", "unauthorized"),
    ].sort());
  });
});

test("compatibility option, navigation and search routes require memory read scope", async () => {
  await withServer(async (base) => {
    const narrow = cookie(token("fixture-narrow", "sessions:read"));
    const reader = cookie(token("fixture-reader", "memories:read"));
    const search = { method: "POST", body: JSON.stringify({ query: "anything" }) };
    assert.equal((await fetch(base + "/dashboard/api/search/explain", { ...search, headers: narrow })).status, 403);
    assert.equal((await fetch(base + "/dashboard/api/memory-options", { headers: narrow })).status, 403);
    assert.equal((await fetch(base + "/dashboard/api/command-palette", { headers: narrow })).status, 403);
    assert.equal((await fetch(base + "/dashboard/api/search/explain", { ...search, headers: reader })).status, 200);
    assert.equal((await fetch(base + "/dashboard/api/memory-options", { headers: reader })).status, 200);
    assert.equal((await fetch(base + "/dashboard/api/command-palette", { headers: reader })).status, 200);
  });
});

test("a compatibility route no scope covers is refused, never served unscoped", () => {
  assert.equal(dashboardRequiredScope("POST", "/dashboard/api/search/explain"), "memories:read");
  assert.equal(dashboardRequiredScope("DELETE", "/dashboard/api/memories/fixture-id"), "memories:write");
  assert.equal(dashboardRequiredScope("POST", "/dashboard/api/context/preview"), "context:read");
  assert.equal(dashboardRequiredScope("GET", "/dashboard/api/not-a-route"), null);
  assert.equal(dashboardRequiredScope("PUT", "/dashboard/api/search/explain"), null);
});

test("mutations through compatibility routes reach the audit export; reads do not", async () => {
  await withServer(async (base) => {
    const writer = cookie(token("fixture-writer", "memories:read memories:write"));
    const admin = { authorization: "Bearer " + token("fixture-admin", "admin:all", "admin") };
    const created = await fetch(base + "/dashboard/api/memories", { method: "POST", headers: writer,
      body: JSON.stringify({ content: "Fixture note written through the compatibility route.", type: "episodic", scope: "private" }) });
    assert.equal(created.status, 201);
    const id = (await created.json() as { id: string }).id;
    assert.equal((await fetch(base + "/dashboard/api/search/explain", { method: "POST", headers: writer, body: JSON.stringify({ query: "fixture" }) })).status, 200);
    assert.equal((await fetch(base + "/dashboard/api/context/preview", { method: "POST", headers: writer, body: JSON.stringify({ query: "fixture" }) })).status, 403);
    assert.equal((await fetch(base + "/dashboard/api/memories/" + id, { method: "DELETE", headers: writer })).status, 200);
    const page = await (await fetch(base + "/v1/audit/export", { headers: admin })).json() as { data: Array<{ action: string; actor: { id: string }; target?: { type: string; id?: string }; details: Record<string, unknown> }> };
    const own = page.data.filter((record) => record.actor.id === "fixture-writer" && record.details.native_kind === "api.mutation");
    assert.deepEqual(own.map((record) => [record.action, record.details.method, record.details.path, record.target?.id]), [
      ["memory.create", "POST", "/dashboard/api/memories", undefined],
      ["memory.delete", "DELETE", "/dashboard/api/memories/" + id, id],
    ]);
  });
});

test("queue runbook reads agree across transports and honor job visibility", async () => {
  await withServer(async (base, store) => {
    const owner = "fixture-owner";
    store.createMemory({ agentId: owner, scopes: ["memories:write"], rawClaims: {} },
      { content: "Synthetic job source", type: "semantic", scope: "shared" });
    const job = store.snapshot().queueJobs[0]!;
    const path = "/queue/jobs/" + job.id + "/runbook";
    const viewer = token(owner, "queue:read");
    const constrained = signToken(jwtSecret, { sub: owner, role: "admin", scope: "*", workspace_ids: ["other"], exp: Math.floor(Date.now() / 1000) + 600 });
    const before = structuredClone(store.snapshot());
    const answers: unknown[] = [];
    for (const prefix of ["/v1", "/dashboard/api"]) {
      const read = (value: string) => fetch(base + prefix + path, {
        headers: prefix === "/v1" ? { authorization: "Bearer " + value } : cookie(value),
      });
      const response = await read(viewer);
      assert.equal(response.status, 200, prefix);
      const body = MemoryQueueRunbookSchema.parse(await response.json());
      answers.push(body);
      assert.equal(body.job.id, job.id);
      assert.deepEqual(body.actions, ["inspect", "copy_curl"]);
      assert.match(body.curl, /--request GET/);
      assert.ok(!body.curl.includes(viewer));
      assert.equal((await read(token(owner, "memories:read"))).status, 403);
      assert.equal((await read(token("fixture-other", "queue:read"))).status, 404);
      assert.equal((await read(constrained)).status, 403);
    }
    assert.deepEqual(answers[0], answers[1]);
    assert.deepEqual(store.snapshot(), before);
  });
});

test("the dashboard migration map covers the cookie handlers and their direct route scopes", async () => {
  const guide = readFileSync(new URL("../../../HIVEMEM_API.md", import.meta.url), "utf8");
  const routes = [...guide.matchAll(/^\| `(\w+)` \| `(\/dashboard\/api\/[^`\n]+)` \| (?:`(\/v1\/[^`\n]+)`|—) \| `([^`\n]+)` \|/gmu)];
  // Each dashboard method has one branch, including the two HTML placeholders and login.
  // Catch newly added methods omitted from the guide, including a second verb on a known path.
  const source = readFileSync(new URL("../../src/server.ts", import.meta.url), "utf8");
  const start = source.indexOf('if (method === "GET" && (url.pathname === "/dashboard"');
  const end = source.indexOf("const principal = auth(request,", start);
  assert.ok(start >= 0 && end > start);
  const handlers = source.slice(start, end).match(/method\s*===\s*["'](?:GET|POST|PUT|PATCH|DELETE)["']/gu);
  assert.equal(handlers?.length, routes.length + 2, "Document every dashboard method alongside its scope");
  const methods = new Set(routes.map(([, method, path]) => method + " " + path));
  assert.equal(methods.size, routes.length, "Duplicate dashboard method");
  const template = (path: string) => path.replace(/\{\w+\}/gu, "fixture");
  await withServer(async (base) => {
    const narrow = token("fixture-reader", "workspaces:read");
    const admin = token("fixture-admin", "*", "admin");
    const expected: string[] = [];
    for (const [, method, path, direct, scope] of routes) {
      assert.ok(method && path && scope);
      const legacy = template(path);
      assert.equal(dashboardRequiredScope(method, legacy), scope, path);
      const target = direct ?? path.replace("/dashboard/api/", "/v1/");
      const migrated = legacy === "/dashboard/api/context/preview" ? "/v1/context"
        : legacy === "/dashboard/api/search/explain" ? "/v1/memories/search?explain=true"
        : legacy.replace("/dashboard/api/", "/v1/");
      assert.equal(template(target), migrated, path);
      assert.equal(!direct, path === "/dashboard/api/command-palette", path);
      const request = (url: string, headers: Record<string, string>) => fetch(base + template(url), {
        method, headers: { "content-type": "application/json", ...headers },
        ...(method === "GET" || method === "DELETE" ? {} : { body: "{}" }),
      });
      // A bearer alone cannot replace the cookie, nor a cookie the bearer.
      const missing = await request(path, { authorization: "Bearer " + admin });
      assert.equal(missing.status, 401, path);
      checkNotice(missing);
      assert.equal((await request(target, cookie(admin))).status, 401, target);
      const denied = await request(path, cookie(narrow));
      assert.equal(denied.status, 403, path);
      checkNotice(denied);
      assert.equal((await denied.json() as { detail: string }).detail, scope + " scope is required", path);
      if (direct) {
        const refusal = await request(direct, { authorization: "Bearer " + narrow });
        assert.equal(refusal.status, 403, direct);
        assert.equal((await refusal.json() as { detail: string }).detail, scope + " scope is required", direct);
      }
      // Missing IDs and invalid bodies are expected. Distinguish a missing record
      // from the router fallback and a missed dashboard handler (bearer required).
      const compatibility = await request(path, cookie(admin));
      assert.ok([200, 201, 202, 400, 404, 409, 422, 501].includes(compatibility.status), method + " " + path + " " + compatibility.status);
      checkNotice(compatibility);
      const route = path.replace(/\{\w+\}/gu, "*");
      expected.push(sample(method, route, "unauthorized"), sample(method, route, "forbidden"),
        sample(method, route, compatibility.status === 501 ? "server_error" : compatibility.status >= 400 ? "client_error" : "success"));
      const current = await request(target, { authorization: "Bearer " + admin });
      assert.equal(current.headers.has("link"), false);
      if (!direct) {
        assert.equal(current.status, 404, target);
        assert.equal((await current.json() as { detail: string }).detail, "Not found", target);
      } else {
        assert.equal(current.status, compatibility.status, method + " " + target);
        if (current.status === 404) assert.notEqual((await current.json() as { detail: string }).detail, "Not found", target);
      }
    }
    assert.deepEqual(await counters(base), expected.sort());
  });
});

test("a native client can continue a dashboard session and memory with the documented differences", async () => {
  await withServer(async (base, store) => {
    const agentId = "fixture-author";
    const credential = token(agentId, "memories:read memories:write sessions:read");
    const browser = cookie(credential);
    const native = { authorization: "Bearer " + credential, "content-type": "application/json" };
    const session = "fixture-session";
    store.createSession({ agentId, scopes: ["sessions:write"], rawClaims: {} }, { session_id: session });
    for (const content of ["first", "second"]) {
      const response = await fetch(base + "/dashboard/api/memories", {
        method: "POST", headers: browser, body: JSON.stringify({ type: "episodic", scope: "private", session_id: session, content }),
      });
      assert.equal(response.status, 201);
    }
    const history = "/sessions/" + session + "/memories?limit=1&offset=1";
    const page = await (await fetch(base + "/dashboard/api" + history, { headers: browser })).json() as { results: unknown[]; total: number };
    const rows = await (await fetch(base + "/v1" + history, { headers: native })).json() as { id: string }[];
    assert.equal(page.total, 2);
    assert.equal(rows.length, 2);
    assert.deepEqual(page.results, rows.slice(1));
    const path = "/memories/" + rows[0]!.id;
    assert.equal((await fetch(base + "/v1" + path, { method: "PUT", headers: native, body: JSON.stringify({ content: "amended" }) })).status, 200);
    const read = () => fetch(base + "/dashboard/api" + path, { headers: browser });
    assert.equal((await (await read()).json() as { content: string }).content, "amended");
    const deleted = await fetch(base + "/v1" + path, { method: "DELETE", headers: native });
    assert.equal(deleted.status, 204);
    assert.equal(await deleted.text(), "");
    assert.equal((await read()).status, 404);
  });
});

test("memory options, combined detail and agent pages honor the selected workspace on both transports", async () => {
  await withServer(async (base, store) => {
    const owner = { agentId: "fixture-owner", scopes: ["*"], rawClaims: {} };
    store.createWorkspace(owner, { workspace_id: "other", title: "Second workspace" });
    const create = (workspace_id: string, label: string) => store.createMemory(owner, {
      scope: "shared", type: "semantic", workspace_id, tags: [label], content: label,
    });
    const first = create("default", "first");
    create("default", "second");
    const hidden = create("other", "secret-tag");
    const restricted = signToken(jwtSecret, { sub: owner.agentId, role: "agent", scope: "memories:read agents:read queue:read",
      workspace_ids: ["default"], exp: Math.floor(Date.now() / 1000) + 600 });
    const detail = "/memories/" + first.id + "/detail";
    const list = "/agents/" + owner.agentId + "/memories";
    const page = list + "?workspace_id=default&offset=1&limit=1";
    const read = (prefix: string, path: string, value = restricted) => fetch(base + prefix + path, {
      headers: prefix === "/v1" ? { authorization: "Bearer " + value } : cookie(value),
    });
    const before = structuredClone(store.snapshot());
    for (const prefix of ["/dashboard/api", "/v1"]) {
      for (const path of ["/memory-options", detail, page]) {
        const response = await read(prefix, path);
        assert.equal(response.status, 200, prefix + path);
        const body = await response.json();
        assert.ok(!JSON.stringify(body).includes("secret-tag"));
        if (path === "/memory-options") assert.deepEqual(MemoryOptionsSchema.parse(body).tags, ["first", "second"]);
        if (path === detail) {
          const parsed = MemoryDetailSchema.parse(body);
          assert.equal(parsed.memory.id, first.id);
          assert.equal(parsed.audit_status, "requires_admin");
          assert.deepEqual(parsed.audit_events, []);
        }
        if (path === page) {
          const parsed = AgentMemoryPageSchema.parse(body);
          assert.equal(parsed.is_own, true);
          assert.equal(parsed.offset, 1);
          assert.equal(parsed.limit, 1);
          assert.equal(parsed.total, 2);
          assert.equal(parsed.results.length, 1);
        }
        if (prefix === "/v1") assert.deepEqual(body, await (await read("/dashboard/api", path)).json());
      }
      assert.equal((await read(prefix, list + "?workspace_id=other")).status, 403);
      assert.equal((await read(prefix, list)).status, 403, "Restricted users cannot request the default wildcard");
      assert.equal((await read(prefix, "/memories/" + hidden.id + "/detail")).status, 404);
    }
    const agentOnly = token(owner.agentId, "agents:read");
    const memoryOnly = token(owner.agentId, "memories:read");
    assert.equal((await read("/dashboard/api", page, agentOnly)).status, 200);
    assert.equal((await read("/v1", page, agentOnly)).status, 403);
    assert.equal((await read("/dashboard/api", detail, memoryOnly)).status, 200);
    assert.equal((await read("/v1", detail, memoryOnly)).status, 403);
    assert.deepEqual(store.snapshot(), before);
  });
});
