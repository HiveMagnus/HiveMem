# Disposable Codex adapter

This integration exercises HiveMem's opt-in engineering domain with synthetic fixtures. It uses the TypeScript SDK, a temporary Lucent decision journal, and Emberfold for complete, bounded citations. It does not install hooks, classify live requests, copy uncommitted data, store transcripts, automate changes or enable real repository enrollment.

From the repository root, use the supported Node runtime and run:

```sh
npm run bootstrap
npm run build
npm --prefix integrations/codex ci --ignore-scripts
npm --prefix integrations/codex test
```

For the optional recovery test, set `TEST_ENGINEERING_QDRANT` to a fresh, disposable Qdrant HTTP endpoint on loopback. This test writes to the instance. Never use a shared database. CI provides a new container. The other tests use an isolated persistence double. `demo.mjs` accepts a new private scratch directory and creates two generated repositories, a divergent fork, a clone, linked worktrees, a register and fixture authority. It prints synthetic packets only. Remove the entire scratch tree after use.

## Trust and delivery

The trusted caller supplies a private, service-owned local register as illustrated by `fixtures.mjs`. Each generated root has a repository and worktree fingerprint, bound revision, paths, owner UID, expiry, classification, destinations and directed grants. Keep register, API token and review privileges outside any model-controlled checkout. Use the [server grant format](../../docs/decisions/0002-engineering-memory.md). The grant vocabulary is a set of permitted synthetic tags, not a list of enrolled projects. Only the fixture's five source types and their closed grammar are supported. Arbitrary markdown and arbitrary projects are deliberately outside this preview.

The only inspection commands read Git metadata and the approved paths. An enrolled root must still have the expected filesystem identity and descend from the approved commit. The server receives structured facts, revision locators and digests. The local client rechecks typed facts, working files and task identity before constructing a packet. The manual refresh operation reuses unchanged blob objects within an adapter instance. Launching a new process rebuilds the local parse cache. A changed or missing input suppresses delivery. The packet budget defaults to 600 with 300 and 1200 available for testing.

## CLI

Run `node /path/to/cli.mjs` from the enrolled synthetic worktree. Provide the local `HIVEMEM_API_URL` (loopback HTTP), `HIVEMEM_TOKEN`, `HIVEMEM_WORKSPACE_ID`, `ENGINEERING_REGISTER` and `ENGINEERING_PROJECT` via a trusted launcher. `ENGINEERING_MODE` defaults to Off. Use `observe` for non-delivering previews or `assist` for explicit actions. Off reads no project or memory data.

- `refresh` indexes the allowlisted committed sources. `inspect` returns owner state. `preview --topic history` shows sourced history and `preview --topic dependency --target beta` checks the local edge and the server grants.
- `checkpoint --task codec-task` accepts a JSON object on stdin with expected sequence, operation UUID and task fields. The adapter binds the current state. Verified steps require an operator-approved digest of the structured checkpoint with proof set to null. Inspect the synthetic verifier in `lab.mjs`.
- `resume --task codec-task --context` returns only a validated handoff for the synthetic destination. Use the local form without `--context` to diagnose omissions. A failed read, ambiguous task, stale tree or pending approval must never be interpreted as permission. The caller should continue without injected evidence when output is empty or the adapter fails.
- `pause`, `complete`, `forget`, `propose`, `amend`, `approve`, `reject`, `withdraw`, `expire` and `erase` accept the corresponding engineering write fields through stdin. Owner review must name the inspected revision. A durable convention correction is a new proposal referencing its predecessor. One-off instructions do not create proposals.
- To select a lesson explicitly, supply `ENGINEERING_SYMPTOM`, `ENGINEERING_CAUSE` and `ENGINEERING_ENVIRONMENT`. Match against the scoped evidence. Do not deliver all lessons automatically.

The example harness uses generated proofs for a synthetic regression. Production verification needs a trusted evidence producer separate from the model and enrollment authority. Do not execute arbitrary repository code to generate a proof.
