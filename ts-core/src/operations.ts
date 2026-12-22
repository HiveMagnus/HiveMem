/** Public operation promises. Partial operations name their actual limits. */
export const memoryOperations = [
  { id: "engineering", state: "partial", routes: ["GET /v1/engineering/projects","POST /v1/engineering/read","POST /v1/engineering/write"], effect: "Project grants require explicit scopes and Qdrant. Private projects require engineering:private and stay local." },
  { id: 'memory-write', state: 'implemented', routes: ['POST /v1/memories/preferences/reconcile', 'POST /v1/memories', 'POST /v1/memories/batch', 'PUT /v1/memories/:id', 'DELETE /v1/memories/:id'], effect: 'Authorized records change and durable persistence completes before success.' },
  { id: 'identity-and-workspace', state: 'implemented', routes: ['POST /v1/agents/register', 'PUT /v1/agents/:id', 'POST /v1/auth/tokens', 'POST /v1/auth/revoke', 'POST /v1/workspaces', 'PUT /v1/workspaces/:id', 'DELETE /v1/workspaces/:id'], effect: 'Scoped identities, credential generations, revocations and workspace state persist.' },
  { id: 'session-and-episode', state: 'implemented', routes: ['POST /v1/sessions', 'PUT /v1/sessions/:id', 'DELETE /v1/sessions/:id', 'POST /v1/episodes', 'POST /v1/episodes/:id/messages'], effect: 'Session/message records persist; requested extraction queues deterministic derived memories.' },
  { id: 'reasoning', state: 'partial', routes: ['POST /v1/memories/consolidate', 'POST /v1/peers/:id/dream', 'POST /v1/chat'], effect: 'Local deterministic conclusions and cited answers. Optional provider comparison is a separate operation.' },
  { id: 'peer-artifacts', state: 'implemented', routes: ['POST /v1/peers/:id/conclusions', 'DELETE /v1/conclusions/:id', 'POST /v1/peers/:id/card', 'PUT /v1/peers/:id/card/:cardId', 'DELETE /v1/peers/:id/card/:cardId'], effect: 'Authorized conclusion/card state persists and withdrawn sources are excluded from current views.' },
  { id: 'lifecycle', state: 'implemented', routes: ['POST /v1/lifecycle/forget-me', 'POST /v1/lifecycle/retention/apply'], effect: 'Preview is inert; explicit apply forgets or archives matching authorized records and invalidates derived content.' },
  { id: 'queue-controls', state: 'partial', routes: ['GET /v1/queue/jobs/:id/runbook', 'POST /v1/queue/jobs/:id/run', 'POST /v1/queue/jobs/:id/retry', 'DELETE /v1/queue/jobs/:id'], effect: 'Persisted job results and explicit failed/dead-letter states. Running/completed work cannot be cancelled or retried; no arbitrary job-submission API.' },
  { id: 'webhooks', state: 'implemented', routes: ['POST /v1/webhooks', 'PUT /v1/webhooks/:id', 'DELETE /v1/webhooks/:id', 'POST /v1/webhooks/test'], effect: 'Endpoint state persists; accepted test emission queues work, while delivery history records actual HTTPS receiver outcomes.' },
  { id: 'media', state: 'partial', routes: ['POST /v1/memories/multimodal', 'GET /v1/memories/multimodal/:id', 'DELETE /v1/memories/multimodal/:id'], effect: 'Retains metadata and any previous description. No inference without an explicit vision alias, consent and permission.' },
  { id: 'http-backup', state: 'unavailable', routes: ['POST /v1/backup'], effect: '501. Use the installation-bound backup script.' },
  { id: 'http-restore', state: 'unavailable', routes: ['POST /v1/restore'], effect: '501. Use isolated staging and the recovery runbook.' },
  { id: 'workspace-import', state: 'implemented', routes: ['POST /v1/admin/workspaces/:id/import'], effect: 'Workspace export format 1 into an existing workspace; dry run by default; IDs kept, identical records unchanged, differing IDs skipped or refused; durable before success.' },
  { id: 'unscoped-cleanup', state: 'unavailable', routes: ['POST /v1/admin/test-data/cleanup', 'POST /v1/admin/prune'], effect: '501. Use explicit workspace lifecycle preview/apply.' },
  { id: 'critic-review', state: 'implemented', routes: ['POST /v1/memories/critic/review', 'POST /dashboard/api/memories/critic/review'], effect: 'Evidence-bound suggestions. Decisions require the bearer API and an explicit reviewer. The source stays unchanged.' },
  { id: 'provider-comparison', state: 'partial', routes: ['POST /v1/reasoning/providers/compare'], effect: 'Provider comparison needs explicit permission, a consented prompt and authorized Emberpath aliases.' },
  { id: 'issued-token-inventory', state: 'unavailable', routes: ['GET /v1/auth/tokens'], effect: '501. JWT issuance does not maintain a complete token inventory; use generations and revocation IDs for containment.' },
] as const;


/** Runtime settings and caller grants narrow what clients may offer. */
export function availableOperations(compare: boolean, media: boolean) {
  return memoryOperations.map(operation => {
    if (operation.id === "provider-comparison") {
      return compare ? operation : {
        ...operation, state: "unavailable", routes: [...operation.routes, "POST /dashboard/api/reasoning/providers/compare"], effect: "No authorized Emberpath comparison aliases. Cookie comparison is unavailable.",
      };
    }
    if (operation.id === "media" && media) return {
      ...operation, routes: [...operation.routes, "POST /v1/memories/multimodal/infer"],
      effect: "Metadata plus consented PNG and JPEG descriptions through Emberpath. Audio and video remain metadata-only.",
    };
    return operation;
  });
}
