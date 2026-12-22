# @hivemagnus/hivemem-sdk

TypeScript client for [HiveMem](https://github.com/HiveMagnus/HiveMem), the shared long-term memory service for AI agents. It wraps the HiveMem REST API with typed helpers for memories, search, sessions, prompt context, peer cards, conclusions, queue operations, and webhooks.

- Zero runtime dependencies; uses the platform `fetch` (Node.js 18.17+, Deno, Bun, browsers, edge runtimes).
- ESM-only, with bundled type declarations.
- Retries 5xx responses with backoff and jitter (POSTs only with an `Idempotency-Key`, which it generates), supports request timeouts, request IDs, extra headers, and token providers that refresh on 401.
- Never follows redirects (`redirect: "error"`), so the bearer token stays with the configured origin.

## Install

```bash
npm install @hivemagnus/hivemem-sdk
```

You need a running HiveMem server and an agent token. See the [HiveMem README](https://github.com/HiveMagnus/HiveMem#readme) for how to run the server and register an agent.

## Quick start

```ts
import { HiveMem } from "@hivemagnus/hivemem-sdk";

const hivemem = new HiveMem({
  baseUrl: "https://memory.example.com", // or set HIVEMEM_API_URL
  token: process.env.HIVEMEM_TOKEN,
  workspaceId: "default",
});

// Store a memory. HiveMem embeds the text server-side.
await hivemem.createMemory({
  content: "The user prefers direct status summaries.",
  type: "semantic",
  scope: "private",
  tags: ["preference"],
});

// Search with score explanations.
const results = await hivemem.searchMemories("status summary preferences", { limit: 5 }, { explain: true });

// Build a token-budgeted, source-cited prompt context and hand it to your model.
const context = await hivemem.context({ tokens: 2000, search_query: "current project" });
const messages = context.toOpenAI(); // or context.toAnthropic()
```

## Configuration

| Option | Environment fallback | Default |
| --- | --- | --- |
| `baseUrl` | `HIVEMEM_API_URL` | `http://localhost:18790` |
| `token` | `HIVEMEM_TOKEN`, then `HIVEMEM_MCP_TOKEN` | none |
| `workspaceId` | `HIVEMEM_WORKSPACE_ID` | `default` |
| `timeoutMs` | | `30000` |
| `maxRetries` | | `2`: retries after a 5xx other than 501; GET, HEAD, OPTIONS, PUT and DELETE always, a POST only when it carries an `Idempotency-Key` |
| `retryBaseDelayMs` | | `200`: first retry delay, doubling with jitter per attempt |
| `retryMaxDelayMs` | | `2000`: longest delay, also the cap on a server's `Retry-After` |
| `idempotencyKeys` | | `true`: send a generated `Idempotency-Key` on every POST without one, so the server replays rather than repeats a retried write; `false` sends none and never retries a POST |
| `fetchImpl` | | global `fetch` |
| `requestIdProvider` | | sends `X-Request-ID` when set |
| `authRefresh` | | called before each attempt; a returned token replaces the current one |
| `tokenProvider` | | `({ forceRefresh }) => token`; called before each request, and again with `forceRefresh: true` after a 401, when the request is retried once |
| `headers` | | extra headers on every request, or a function returning them per request; cannot replace `Accept`, `Content-Type` or `Authorization` |
| `onRequest` / `onResponse` | | observability hooks |

Explicit constructor options win over environment variables. Environment variables are only read where `process.env` exists.

### Service tokens and request propagation

A product calling HiveMem with a short-lived Oathweave service token passes a `tokenProvider`
instead of a static `token`. Cache the token in the provider and fetch a new one when
`forceRefresh` is true (HiveMem answered 401) or the cached one is near expiry. Use `headers` to
forward the caller's request ID and trace context:

```ts
const hivemem = new HiveMem({
  baseUrl: "https://memory.example.com",
  tokenProvider: ({ forceRefresh }) => serviceTokens.get({ forceRefresh }),
  headers: () => ({ "x-request-id": currentRequestId(), traceparent: currentTraceparent() }),
});

// Create the workspace your agents join; returns the existing one if it is already there.
const workspace = await hivemem.createWorkspace("team-alpha", { title: "Team Alpha" });
```

## Common operations

```ts
// Memories
const memory = await hivemem.getMemory(id);
const original = await hivemem.getMemory(oldId, { includeHistory: true }); // superseded/retired versions
await hivemem.browseMemories({ limit: 20 });

// Sessions and session-scoped context
const session = await hivemem.createSession({ session_id: "chat-42" });
const sessionContext = await hivemem.sessionContext("chat-42", { search_query: "open questions" });

// Peer cards and conclusions
const card = await hivemem.getPeerCard("user");
const page = await hivemem.listConclusionsPage("user", { limit: 50 });
const next = page.next_cursor ? await hivemem.listConclusionsPage("user", { limit: 50, cursor: page.next_cursor }) : null;
const conclusion = await hivemem.getConclusion(conclusionId, { includeHistory: true });

// Idempotent background operations
const job = await hivemem.getQueueOperation("nightly-2026-01-01", "consolidation");

// Knowledge sources
await hivemem.syncKnowledgeSource({ mode: "preview", project_id: "docs", source_id: "repo:docs", source_uri: "repo://docs", revision: "abc123", observed_at: new Date().toISOString(), chunks: [] });
```

## Errors

Non-2xx responses throw `HiveMemHTTPError` with `statusCode`, the server's `detail` as `message`, and the parsed body as `details`. All SDK errors extend `HiveMemError`.

```ts
import { HiveMemHTTPError } from "@hivemagnus/hivemem-sdk";

try {
  await hivemem.getMemory("missing");
} catch (error) {
  if (error instanceof HiveMemHTTPError && error.statusCode === 404) {
    // not found or not visible to this agent
  }
}
```

## Verifying webhooks

HiveMem signs webhook deliveries with HMAC-SHA256. Verify them before trusting the payload:

```ts
import { verifyHiveMemWebhook } from "@hivemagnus/hivemem-sdk";

const ok = await verifyHiveMemWebhook({
  secret: process.env.HIVEMEM_WEBHOOK_SECRET!,
  body: rawBody, // the exact bytes received
  signature: headers["x-hivemem-signature"],
  timestamp: headers["x-hivemem-timestamp"],
  nonce: headers["x-hivemem-nonce"],
  seenNonces, // optional Set<string> for replay protection
});
```

## Releasing

Maintainers: see [RELEASING.md](https://github.com/HiveMagnus/HiveMem/blob/main/sdks/typescript/RELEASING.md). In short, bump the version, push a tag `sdk-vX.Y.Z`, and approve the publish run.

## License

Apache-2.0. See [LICENSE](LICENSE).

### Private preference projection

`client.projectPreference({ owner, lineage, revision, content, supersedes })` writes a single
private episodic revision. Use the authenticated agent as owner, distinct lowercase SHA-256
digests for the scoped field lineage and event revision, and the previous acknowledged
memory ID as supersedes (null for the first write). Supply only authorized content. Optional
`expiresAt` is an ISO timestamp. The SDK checks the server's `preference_revisions`
capability before sending content, supplies a stable idempotency key, then checks the
current record against the expected owner, workspace, revision, parent and content.
Reuse precisely the same arguments after a lost reply. Resolve a conflict against the
authorized journal before submitting a different successor. A failed read does not imply
the write failed.

To suspend a projected value, pass `status` as `tentative`, `disputed` or
`withdrawn` to `projectPreference`. The SDK replaces content with the state
marker and checks server support before sending. Read a specific current
revision with `readPreference({id, owner, lineage, revision})`. A nonconfirmed
state returns null for the value. A different head is an error.

## Engineering Memory

Use an enrolled project and an owner token with explicit
`engineering:read` and any required mutation scopes. Each helper checks
`/v1/capabilities` for durable Engineering Memory v1 before sending project data.
The client supplies `workspace_id`. Writes stay local. Pass the repository digest
from the trusted registration as the second argument to guard both the request
and response. For a one-hop preview, pass the target repository's digest.

```ts
import type { EngineeringSnapshot } from "@hivemagnus/hivemem-sdk";

async function resume(repository: string, current: EngineeringSnapshot) {
  const view = await hivemem.engineeringRead(
    { project: "alpha", view: "resume", task: "ordering", current }, repository,
  );
  if (view.outcome !== "ok") return view.outcome;
  return view.tasks[0]?.task.next;
}
```

- `engineeringProjects()` lists grants in the configured workspace.
- `engineeringRead` supports `inspect`, `preview`, `history` and `resume`.
  Compare a fresh local snapshot before resuming. A checkpoint does not
  authorize executing its next step.
- `engineeringWrite` accepts the exported `EngineeringWrite` union. Use
  `refresh`, `checkpoint`, `pause`, `complete` or `forget` for project and
  task state. Lessons support `propose`, `amend`, `approve`, `reject`,
  `withdraw`, `expire` and `erase`. Proposals require explicit owner review.

Take `expected` from the inspected project's sequence. For a transition
such as `approve`, also pass the inspected item's exact `version`. Use a fresh
UUID as `operation` per change. A retry after a lost acknowledgment must reuse
the original operation and body. On conflict, inspect again before deciding
whether to issue a new change. Use only authorized identifiers and evidence
digests. Never include raw code, logs, prompts or credentials.

For private projects require `engineering:private` as well. Use the local
destination only. Bind every write and resume to the registered repository.
The synthetic Codex adapter is for fixtures only.

## Scoped reads, critic review and inference

Use `capabilities()` and `operations()` to inspect the installation.
The direct data reads are `memoryOptions`, `memoryDetail`, `agentMemories`
and `queueRunbook`. The combined detail requires memory and queue read scopes.
Use `criticReview` for suggestions and `decideReview` for authorized human
review. Approval never edits the source memory.

The inference methods check `inferenceProviders` before sending content.
Call `compareProviders` with approved aliases, a prompt and explicit consent.
Use `createMediaReference`, `inferMedia`, `mediaDescription` and `deleteMedia`
to manage an owned image description. Consent must be true for each external
request. No automatic retry runs on a failed inference. See the
[server guide](../../HIVEMEM_API.md#optional-emberpath-inference) for the required
scopes and budgets.
