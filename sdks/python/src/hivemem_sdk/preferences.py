"""Private preference wire contract shared by synchronous and asynchronous clients."""

import re

STATES = {"confirmed", "tentative", "disputed", "withdrawn"}


def validate(owner, lineage, revision):
    if not isinstance(owner, str) or not owner.strip() or not all(
        isinstance(x, str) and re.fullmatch("[a-f0-9]{64}", x) for x in (lineage, revision)
    ):
        raise ValueError("Invalid preference identity")


def check_capabilities(caps, *, reconcile=False, state="confirmed"):
    if (caps.get("storage") != "qdrant" or caps.get("preference_revisions") != "private-v1"
            or (state != "confirmed" and caps.get("preference_states") != "v1")
            or (reconcile and caps.get("preference_reconciliation") != "v1")):
        raise ValueError("Durable preference operation unavailable")


def projection(workspace, owner, lineage, revision, content, supersedes, status, expires_at):
    validate(owner, lineage, revision)
    if (status not in STATES or not isinstance(content, str) or not content.strip()
            or (supersedes is not None and not supersedes.strip())):
        raise ValueError("Invalid preference")
    metadata = dict(preference_owner_v1=owner, preference_lineage_v1=lineage, preference_revision=revision)
    if status != "confirmed":
        metadata["preference_state_v1"] = status
        content = f"[preference {status}]"
    return dict(workspace_id=workspace, type="episodic", scope="private", content=content,
                supersedes=supersedes, metadata=metadata, expires_at=expires_at)


def reconciliation(workspace, owner, lineage, revision, supersedes, pending, mode):
    validate(owner, lineage, revision)
    if pending is not None:
        validate(owner, lineage, pending)
    if not (supersedes or pending) or mode not in ("suppress", "restart", "erase"):
        raise ValueError("Invalid reconciliation")
    return dict(workspace_id=workspace, owner=owner, lineage=lineage, revision=revision,
                supersedes=supersedes, pending=pending, mode=mode)


def check(record, workspace, memory_id, owner, lineage, revision, status=None):
    validate(owner, lineage, revision)
    meta = record.get("metadata") or {}
    state = meta.get("preference_state_v1", "confirmed")
    if (not memory_id or record.get("id") != memory_id or record.get("agent_id") != owner
            or record.get("workspace_id") != workspace or record.get("scope") != "private"
            or record.get("type") != "episodic" or record.get("deleted_at") or record.get("superseded_by")
            or not isinstance(meta.get("preference_fingerprint_v1"), str)
            or meta.get("preference_revision") != revision or meta.get("preference_lineage_v1") != lineage
            or state not in STATES or (status is not None and status != state)
            or (state != "confirmed" and record.get("content") != f"[preference {state}]")):
        raise ValueError("Invalid preference receipt")
    return {"state": state, "value": record["content"] if state == "confirmed" else None}
