import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import test, { type TestContext } from "node:test";
import { signToken } from "../src/auth.js";
import { createHiveMemHandler } from "../src/server.js";
import { InMemoryHiveMemStore } from "../src/store.js";
import { inferenceSettings } from "../src/emberpath-inference.js";
import { MemoryComparisonSchema, MemoryCriticReviewSchema, MemoryMediaInferenceSchema } from "../src/browser-memory-contracts.js";
import type { AuthPrincipal } from "../src/types.js";
import type { HiveMemSnapshot } from "../src/persistence.js";

const jwtSecret = randomUUID() + randomUUID();
const owner: AuthPrincipal = { agentId: "owner", scopes: ["memories:read","memories:write"], rawClaims: {} };
const operator: AuthPrincipal = { ...owner, scopes: [...owner.scopes, "memories:review"], rawClaims: { role: "admin" } };
const tester: AuthPrincipal = { ...owner, scopes: [...owner.scopes, "inference:compare","inference:media"] };
const token = (a: AuthPrincipal) => signToken(jwtSecret, { sub: a.agentId, scope: a.scopes.join(" "), exp: Math.floor(Date.now()/1000) + 300, ...a.rawClaims });
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/VscvDQAAAABJRU5ErkJggg==";
const actorKey = randomUUID();
async function url(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address === "object");
  return "http://127.0.0.1:" + address.port;
}

async function fixture(t: TestContext, store = new InMemoryHiveMemStore()) {
  const base = await url(t, createServer(createHiveMemHandler({ store, jwtSecret })));
  const send = (path: string, body?: unknown, principal = tester, method = body ? "POST" : "GET") => fetch(base + "/v1/" + path, {
    method, headers: { authorization: "Bearer " + token(principal), "content-type": "application/json", "idempotency-key": "fixture" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { send, store };
}

async function provider(t: TestContext, requestsPerMinute = 6) {
  const seen: { model: string; messages: unknown; max_tokens: number }[] = [];
  const base = await url(t, createServer(async (req, res) => {
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.authorization, "Bearer " + actorKey);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    seen.push(input);
    if (input.model === "timeout") return;
    if (input.model === "bad") { res.writeHead(502).end("secret diagnostic"); return; }
    if (input.model === "redirect") { res.writeHead(307, { location: "/forbidden" }).end(); return; }
    if (input.model === "large") { res.end("x".repeat(150000)); return; }
    res.end(JSON.stringify({ choices: [{ message: { content: "inference fixture" } }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }));
  }));
  const settings = {
    HIVEMEM_EMBERPATH_ENDPOINT: base + "/v1/chat/completions",
    HIVEMEM_EMBERPATH_API_KEY: actorKey, HIVEMEM_EMBERPATH_ALIASES: "one,bad,timeout,large,redirect",
    HIVEMEM_EMBERPATH_MEDIA_ALIAS: "vision", HIVEMEM_EMBERPATH_MAX_OUTPUT_TOKENS: "128",
    HIVEMEM_EMBERPATH_REQUESTS_PER_MINUTE: String(requestsPerMinute), HIVEMEM_EMBERPATH_TIMEOUT_MS: "500",
  };
  const original = { ...process.env };
  Object.assign(process.env, settings);
  t.after(() => {
    for (const key of Object.keys(settings)) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });
  return seen;
}

test("critic dispositions persist, bind current evidence and never edit the memory", async t => {
  let saved: HiveMemSnapshot = new InMemoryHiveMemStore().snapshot();
  const persistence = { kind: "qdrant" as const, load: async () => saved, save: async (next: HiveMemSnapshot) => { saved = structuredClone(next); } };
  const { send, store } = await fixture(t, new InMemoryHiveMemStore({ persistence }));
  const memory = store.createMemory(owner, { scope: "private", type: "semantic", content: "sample facts", confidence: 0.1 });
  const propose = { memory_id: memory.id };
  const route = "memories/critic/review";
  const read = async (input: object, actor = owner) => MemoryCriticReviewSchema.parse(await (await send(route, input, actor)).json());
  assert.equal((await send(route, propose, { ...owner, scopes: ["memories:write"] })).status, 403);
  assert.equal((await send(route, propose, { ...owner, agentId: "other" })).status, 404);
  assert.equal((await send(route, propose, { ...owner, rawClaims: { workspace_ids: ["other"] } })).status, 404);
  const review = await read(propose);
  assert.equal(review.status, "pending");
  assert.ok(review.suggestions.includes("Verify this low-confidence memory against an independent source."));
  assert.deepEqual(await read(propose), review);
  const decide = { review_id: review.review_id, decision: "approve" };
  assert.equal((await send(route, decide, owner)).status, 403);
  assert.equal((await send(route, decide, { ...operator, rawClaims: { role: "agent" } })).status, 403);
  assert.equal((await send(route, decide, { ...operator, scopes: ["*"] })).status, 403);
  assert.equal((await send(route, decide, { ...operator, rawClaims: { role: "admin", workspace_ids: ["other"] } })).status, 404);
  const approved = await read(decide, operator);
  assert.equal(approved.status, "approved");
  assert.deepEqual(await read(decide, operator), approved);
  assert.equal((await send(route, { ...decide, decision: "reject" }, operator)).status, 409);
  assert.deepEqual(store.getMemory(owner, memory.id), memory);
  const recovered = new InMemoryHiveMemStore({ snapshot: saved });
  assert.deepEqual(recovered.criticReview(owner, propose), approved);
  const decisions = recovered.auditExport(operator, new URLSearchParams()).data.filter(entry => entry.action === "critic.decision");
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0]?.details.resolution, "approve");
  assert.ok(!JSON.stringify(decisions).includes(memory.content));
  store.updateMemory(owner, memory.id, { content: "changed facts" });
  assert.equal((await send(route, decide, operator)).status, 409);
  const replacement = await read(propose);
  assert.notEqual(replacement.evidence_sha256, review.evidence_sha256);
  assert.equal((await read({ ...decide, review_id: replacement.review_id, decision: "reject" }, operator)).status, "rejected");
});

test("comparison is consented, bounded and isolated from ordinary reasoning and persisted content", async t => {
  const seen = await provider(t, 2);
  const { send, store } = await fixture(t);
  const route = "reasoning/providers/compare";
  const request = { providers: ["one", "bad"], prompt: "private prompt example", consent: true };
  assert.equal((await (await send("capabilities")).json()).provider_comparison, "emberpath-v1");
  assert.deepEqual((await (await send("reasoning/providers", undefined, owner)).json()).providers, []);
  assert.equal((await send(route, request, { ...operator, scopes: ["*"] })).status, 403);
  for (const patch of [{ consent: false }, { providers: ["one","unknown"] }, { providers: ["one","one"] }, { prompt: "X".repeat(4097) }, { url: "https://example.com" }]) {
    assert.equal((await send(route, { ...request, ...patch })).status, 422);
  }
  assert.equal(seen.length, 0);
  const results = MemoryComparisonSchema.parse(await (await send(route, request)).json()).results;
  assert.equal(results[0]?.status, "ok");
  assert.equal(results[0]?.usage?.total_tokens, 6);
  assert.deepEqual(results[1], { provider: "bad", status: "failed" });
  assert.deepEqual(seen.map(call => call.max_tokens), [64,64]);
  const failures = await send(route, { ...request, providers: ["timeout", "redirect", "large"] });
  assert.deepEqual((await failures.json()).results.map((item: {status:string}) => item.status), ["failed","failed","failed"]);
  assert.equal((await send(route, request)).status, 429);
  assert.equal(seen.length, 5);
  const materialized = JSON.stringify(store.snapshot());
  for (const input of [request.prompt, actorKey, "inference fixture", "secret diagnostic"]) assert.ok(!materialized.includes(input));
});

test("a media reference never fetches an URL. Only approved owned bytes leave and deletion removes the description", async t => {
  const seen = await provider(t);
  const { send, store } = await fixture(t);
  const route = "memories/multimodal";
  const created = await send(route, { media_type: "image/png", metadata: { url: "https://example.com", note: "metadata sentinel" } });
  const { reference_id } = await created.json();
  const path = route + "/" + reference_id;
  const request = { reference_id, data_base64: png, consent: true };
  const infer = (patch: object, principal = tester) => send(route + "/infer", { ...request, ...patch }, principal);
  assert.equal((await send(path)).status, 404);
  assert.equal((await infer({}, owner)).status, 403);
  assert.equal((await infer({}, { ...tester, agentId: "other" })).status, 404);
  assert.equal((await infer({}, { ...tester, rawClaims: { workspace_ids: ["other"] } })).status, 403);
  for (const patch of [{ data_base64: png + "!" }, { data_base64: "AAAA" }, { data_base64: "A".repeat(700000) }, { consent: false }])
    assert.equal((await infer(patch)).status, 422);
  assert.equal(seen.length, 0);
  const answer = MemoryMediaInferenceSchema.parse(await (await infer({})).json());
  assert.equal(answer.provider, "vision");
  assert.equal(answer.text, "inference fixture");
  assert.equal(seen.length, 1);
  assert.ok(!JSON.stringify(seen).includes("metadata sentinel"));
  assert.ok(!JSON.stringify(store.snapshot()).includes(png));
  assert.equal((await infer({})).status, 409);
  assert.deepEqual(await (await send(path, undefined, owner)).json(), answer);
  assert.equal((await send(path, undefined, { ...owner, agentId: "other" }, "DELETE")).status, 404);
  assert.equal((await send(path, undefined, owner, "DELETE")).status, 204);
  assert.equal((await send(path)).status, 404);
  assert.ok(!JSON.stringify(store.snapshot()).includes(answer.text));
  assert.equal((await infer({})).status, 404);
  assert.equal(seen.length, 1);
});

test("Emberpath configuration rejects untrusted transport, inline credentials, missing limits and shared keys", () => {
  assert.equal(inferenceSettings({}), null);
  const settings = { HIVEMEM_EMBERPATH_ENDPOINT: "https://gateway.example.com/v1/chat/completions", HIVEMEM_EMBERPATH_API_KEY: actorKey, HIVEMEM_EMBERPATH_ALIASES: "one,two" };
  for (const overrides of [{ HIVEMEM_EMBERPATH_ENDPOINT: "http://gateway.example.com/v1/chat/completions" },
    { HIVEMEM_EMBERPATH_ENDPOINT: "https://user@gateway.example.com/v1/chat/completions" }, { HIVEMEM_JWT_SECRET: actorKey },
    { HIVEMEM_EMBERPATH_API_KEY: "" }, { HIVEMEM_EMBERPATH_MAX_OUTPUT_TOKENS: "0" }])
    assert.throws(() => inferenceSettings({ ...settings, ...overrides }), /HIVEMEM_EMBERPATH/);
});

test("a linked user can record a decision but a ceiling cannot turn wildcard permissions into operator authority", async t => {
  const store = new InMemoryHiveMemStore();
  store.registerAgent(operator, { agent_id: owner.agentId, display_name: "Sample owner" }, "obviously-fake-example");
  const memory = store.createMemory(owner, { content: "Source", type: "semantic", scope: "private" });
  const issuer = "https://identity.example.com";
  const subject = "sample-person";
  const scopes = ["memories:read", "memories:write", "memories:review"];
  let permissions = ["hivemem:*"];
  const base = await url(t, createServer(createHiveMemHandler({
    store, jwtSecret,
    oathweaveAccountLinks: [{ issuer, subject, localId: owner.agentId, scopes }],
    verifyOathweave: async () => ({ subject, issuer, sessionId: "sample-session", tokenId: "sample-jti", roles: [], permissions, displayName: "Sample" }),
  })));
  const call = (body: unknown) => fetch(base + "/v1/memories/critic/review", {
    method: "POST", headers: { authorization: `Bearer ${Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url")}.fixture.signature`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const review = MemoryCriticReviewSchema.parse(await (await call({ memory_id: memory.id })).json());
  const decision = { review_id: review.review_id, decision: "reject" };
  assert.equal((await call(decision)).status, 403);
  permissions = scopes.map(scope => "hivemem:" + scope);
  assert.equal((await (await call(decision)).json()).status, "rejected");
});

test("deleting a reference during inference prevents late recreation", { timeout: 5000 }, async t => {
  const seen = await provider(t);
  const { send, store } = await fixture(t);
  const route = "memories/multimodal";
  const { reference_id } = await (await send(route, { media_type: "image/png" })).json();
  const source = { reference_id, data_base64: png, consent: true };
  const original = globalThis.fetch;
  let signal!: () => void; const waiting = new Promise<void>(resolve => { signal = resolve; });
  let release!: () => void; const resume = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/v1/chat/completions")) { signal(); await resume; }
    return original(url, init);
  });
  const pending = send(route + "/infer", source);
  await waiting;
  try {
    assert.equal((await send(route + "/infer", source)).status, 409);
    assert.equal((await send(route + "/" + reference_id, undefined, owner, "DELETE")).status, 204);
  } finally { release(); }
  assert.equal((await pending).status, 404);
  assert.equal(seen.length, 1);
  assert.ok(!JSON.stringify(store.snapshot()).includes("inference fixture"));
});
