# Engineering Memory in HiveMem

## Status

Opt-in synthetic preview. The existing server and SDKs own this capability. No additional service or background learning job runs. Ordinary memory APIs do not enroll projects.

## Data and authorization

The operator provisions an absolute directory in `HIVEMEM_ENGINEERING_DIR` outside the checkout. The directory and `grants.json` must be service-owned, private (0700 and 0600), and use canonical paths. This option requires Qdrant. An absent option disables the routes. Use a separate disposable instance with generated data and credentials. Do not use an operating store or real repositories.

Each entry in the JSON array uses the strict [grant schema](../../ts-core/src/engineering/contract.ts). It names one workspace, owner, project, repository fingerprint, grant epoch, expiry in Unix milliseconds, retention in days, allowed tag vocabulary, destinations, target projects and trusted proof digests. Only synthetic engineering data is accepted. Use a new random epoch when re-enrolling or changing identity, vocabulary or visibility. Never restore an earlier grant. Removing an entry revokes access. Existing data is isolated by epoch, so remove retired data under the operator's retention procedures as well.

Requests require the actual workspace owner, membership in the token's workspace set when restricted, an active grant and the literal engineering read scope. Neither administrator nor wildcard privileges imply these capabilities. A read crossing a project boundary also requires a directed edge and an authorized destination project in the same workspace. It returns no further edges, tasks or lessons. Protected lookup happens before querying project data. Local ownership is distinct from permission to send data to a model. `synthetic-codex` supports only preview and resume of generated examples. All mutations and review operations use the local destination.

## Persistence and recovery

Use one bounded document per workspace, project, repository, owner and enrollment epoch in the separate Qdrant collection `_engineering_v1`. The existing Qdrant adapter issues an acknowledged point upsert. This is outside ordinary snapshot hydration, workspace import/export, browsing, embeddings, graph, reasoning jobs, events and webhook dispatch. No changes to historical migrations are required. The current design limits a project to 128 facts, 64 tasks, 64 lesson revisions, 128 recent replay receipts, 4096 retired identifiers and a 512 KiB document. Rotate to a new enrollment if the retirement budget is exhausted.

One writer with the normal service writer lock must own the Qdrant endpoint and the fence directory. Do not run independent server processes against the same collection. The host serializes access and takes an expected project sequence and operation UUID. It checks the precise review version before status changes. Retry with the original request after loss of the acknowledgement. Reusing a UUID with changed content conflicts. After receipt eviction the previous sequence still prevents duplicate application.

A private digest file in the grants directory records the authorized head. A pending write records the old and intended digests, operation hash and timestamp before network I/O. A read can finalize a write already present in storage. If the write never landed, only the identical retry can complete it. A mismatch or missing fence on existing data blocks access. Keep the current fences and grants independent of data backups. Rolling data and fences back together defeats this protection. Never clear the fence to recover access. After a restore, retain the current fences, reconcile with an independently verified current copy, or retire the grant and enroll a clean epoch. Rehearse a restore with the capability disabled before considering a pilot.

Expired items stop participating in reads and are compacted on later writes. Withdrawn and superseded lessons are review history only. Erasure removes the lesson body, closes its identifier and retains non-content integrity hashes. Ordinary workspace export and deletion are not an engineering backup or erasure mechanism. Backup retention and removal of retired epochs remain operator responsibilities. No live activation is proposed.
