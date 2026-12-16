// Disposable synthetic acceptance only. Never read operator configuration.
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { HiveMem } from "../../sdks/typescript/dist/index.js";
import { InMemoryHiveMemStore } from "../../ts-core/dist/src/store.js";
import { QdrantHiveMemPersistence } from "../../ts-core/dist/src/persistence.js";
import { createHiveMemHandler } from "../../ts-core/dist/src/server.js";
import { signToken } from "../../ts-core/dist/src/auth.js";
import { fixture } from "./fixtures.mjs";
import { adapter, names } from "./adapter.mjs";
import { hash } from "./source.mjs";
export const proof = (t) =>
  hash(
    JSON.stringify({ ...t, proof: null }, (_, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(
            Object.entries(v).sort(([a], [b]) => a.localeCompare(b)),
          )
        : v,
    ),
  );
export const terms = [
  ...names,
  ..."alpha beta linked map codec requires definition stable-order wire-compatibility bounded-allocation named-exports test-before-handoff preserve-insertion v1 v2 v3 encode serialize codec-task other-task preserve-order baseline-test add-nested-regression inspect-history permission missing-fields undefined-value encode-null node invalid-json output-order review sorted-keys previous-order new-order missing-default repair order restore audit release".split(
    " ",
  ),
];
export function task(state) {
  return {
    objective: "preserve-order",
    state,
    completed: [],
    attempted: [],
    failed: [],
    unverified: [],
    open: [],
    blockers: [],
    approvals: [],
    next: "add-nested-regression",
  };
}
export function temporary() {
  let rows = new Map();
  return {
    kind: "qdrant",
    rows,
    save: async () => {},
    readEngineering: async (id) => structuredClone(rows.get(id) ?? null),
    writeEngineering: async (id, value) => rows.set(id, structuredClone(value)),
  };
}
export async function lab(folder, backend = temporary()) {
  const f = fixture(folder);
  const directory = f.store;
  const grants = Object.values(f.grants).map((g) => ({
    workspace_id: "team",
    project: g.id,
    repository: g.repository,
    epoch: g.epoch,
    owner: "operator",
    expires: g.expires,
    retention_days: 1,
    classification: "synthetic",
    purpose: "engineering",
    destinations: g.destinations,
    targets: g.edges,
    proofs: [],
    vocabulary: terms,
  }));
  const sync = () => {
    writeFileSync(join(directory, "grants.json"), JSON.stringify(grants), {
      mode: 0o600,
    });
    chmodSync(join(directory, "grants.json"), 0o600);
  };
  sync();
  const store = new InMemoryHiveMemStore({ persistence: backend });
  const secret = randomBytes(48).toString("hex");
  const scopes = [
    "workspaces:read",
    "workspaces:write",
    "memories:read",
    "engineering:read",
    "engineering:write",
    "engineering:review",
    "engineering:admin",
  ];
  const principal = {
    agentId: "operator",
    scopes,
    rawClaims: { role: "agent" },
  };
  store.createWorkspace(principal, { workspace_id: "team", title: "Example" });
  await store.flushPersistence();
  const server = createServer(
    createHiveMemHandler({
      store,
      jwtSecret: secret,
      engineering: { directory, backend },
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = "http://127.0.0.1:" + server.address().port;
  function client(sub = "operator", granted = scopes, ws = ["team"]) {
    const token = signToken(secret, {
      role: "agent",
      scope: granted.join(" "),
      sub,
      workspace_ids: ws,
      exp: Math.floor(Date.now() / 1000) + 1200,
    });
    return new HiveMem({ baseUrl, workspaceId: "team", token, maxRetries: 0 });
  }
  function open(project = "alpha", options = {}) {
    return adapter({
      root: f[project],
      register: join(folder, "register.json"),
      project,
      mode: "assist",
      client: client(),
      ...options,
    });
  }
  return {
    f,
    grants,
    sync,
    open,
    client,
    store,
    server,
    close: () => server.close(),
    backend,
  };
}
export function disposableBackend() {
  const url = process.env.TEST_ENGINEERING_QDRANT;
  if (!url) return temporary();
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url))
    throw Error("Expected an isolated local fixture");
  return new QdrantHiveMemPersistence({ url });
}
