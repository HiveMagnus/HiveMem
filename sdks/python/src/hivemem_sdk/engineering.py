"""Engineering Memory v1. The same closed types validate both sync and async requests."""

import json
import re
from functools import lru_cache
from typing import Annotated, Any, Literal, TypedDict, Union, get_args, get_origin, get_type_hints, is_typeddict

Key = Annotated[str, re.compile(r"[a-z][a-z0-9_-]{0,47}")]
Digest = Annotated[str, re.compile(r"[a-f0-9]{64}")]
Commit = Annotated[str, re.compile(r"[a-f0-9]{40}")]
Operation = Annotated[str, re.compile(
    r"[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}", re.I
)]
Positive = Annotated[int, (1, 2**53 - 1)]
Sequence = Annotated[int, (0, 2**53 - 1)]
Steps = Annotated[list[Key], 16]


class EngineeringProject(TypedDict):
    workspace_id: Key
    project: Key
    expires: Positive


class EngineeringSource(TypedDict):
    revision: Commit
    locator: Key
    line: Annotated[int, (1, 100000)]
    digest: Digest
    kind: Literal["manifest", "guidance", "decision", "symbol", "test", "regression", "correction"]


class _OptionalFact(TypedDict, total=False):
    reason: Key
    previous: Key


class EngineeringFact(_OptionalFact):
    id: Key
    relation: Literal["depends-on", "implements", "tests", "convention", "decides", "invalidates"]
    subject: Key
    value: Key
    source: EngineeringSource


class EngineeringSnapshot(TypedDict):
    tree: Digest
    branch: Digest
    head: Commit
    base: Commit
    dirty: Digest
    detached: bool
    changed: Annotated[list[Key], 32]


class _Proof(TypedDict, total=False):
    proof: Digest


class EngineeringTask(_Proof):
    objective: Key
    state: EngineeringSnapshot
    completed: Steps
    attempted: Steps
    failed: Steps
    unverified: Steps
    open: Steps
    blockers: Steps
    approvals: Steps
    next: Key


class _OptionalLesson(_Proof, total=False):
    supersedes: Key


class EngineeringLesson(_OptionalLesson):
    kind: Literal["repair", "convention"]
    symptom: Key
    cause: Key
    fix: Key
    environment: Key
    counterexample: Key
    source: EngineeringSource
    applies: Digest


class _ReadOptions(TypedDict, total=False):
    destination: Literal["local", "synthetic-codex"]
    target: Key
    task: Key
    current: EngineeringSnapshot


class EngineeringRead(_ReadOptions):
    project: Key
    view: Literal["inspect", "preview", "history", "resume"]


class _Write(TypedDict):
    project: Key
    expected: Sequence
    operation: Operation
    id: Key


class Refresh(_Write):
    action: Literal["refresh"]
    revision: Commit
    facts: Annotated[list[EngineeringFact], 128]


class Checkpoint(_Write):
    action: Literal["checkpoint"]
    task: EngineeringTask


class Proposal(_Write):
    action: Literal["propose", "amend"]
    lesson: EngineeringLesson


class Transition(_Write):
    action: Literal["pause", "complete", "forget", "approve", "reject", "withdraw", "erase", "expire"]
    version: Digest


EngineeringWrite = Union[Refresh, Checkpoint, Proposal, Transition]


class _Stored(TypedDict):
    id: Key
    version: Digest
    updated: Positive
    expires: Positive


class StoredTask(_Stored):
    status: Literal["open", "paused", "complete"]
    task: EngineeringTask


class StoredLesson(_Stored):
    status: Literal["pending", "approved", "superseded", "withdrawn", "rejected"]
    lesson: EngineeringLesson


class _ResultOptions(TypedDict, total=False):
    indexed_at: Positive
    choices: list[Key]


class EngineeringResult(_ResultOptions):
    workspace_id: Key
    project: Key
    repository: Digest
    revision: Union[Commit, None]
    sequence: Sequence
    retention_days: Positive
    expires: Positive
    classification: Literal["synthetic", "private"]
    permissions: list[Literal["read", "write", "review", "admin"]]
    facts: list[EngineeringFact]
    tasks: list[StoredTask]
    lessons: list[StoredLesson]
    outcome: Literal["ok", "select-task", "drift", "blocked", "empty", "replay"]
    omissions: list[Literal["expired", "changed", "unverified", "conflict", "pending-approval"]]


@lru_cache
def _fields(schema: Any) -> dict[str, Any]:
    return get_type_hints(schema, include_extras=True)


def _matches(schema: Any, value: Any) -> bool:
    """Interpret only the SDK's static TypedDict definitions, never a remote schema."""
    if is_typeddict(schema):
        fields = _fields(schema)
        return (isinstance(value, dict) and schema.__required_keys__ <= value.keys() <= fields.keys()
                and all(_matches(fields[k], v) for k, v in value.items()))
    origin, args = get_origin(schema), get_args(schema)
    if origin is Annotated:
        base, constraint = args
        if not _matches(base, value):
            return False
        if base is str:
            return constraint.fullmatch(value) is not None
        if base is int:
            return constraint[0] <= value <= constraint[1]
        return len(value) <= constraint
    if origin is Union:
        return any(_matches(t, value) for t in args)
    if origin is list:
        return isinstance(value, list) and all(_matches(args[0], x) for x in value)
    if origin is Literal:
        return value in args
    return type(value) is schema


def require_capability(value: Any) -> None:
    if not isinstance(value, dict) or value.get("storage") != "qdrant" or value.get("engineering") != "v1":
        raise ValueError("Durable Engineering Memory unavailable")


def projects(value: Any, workspace: str) -> list[EngineeringProject]:
    if not isinstance(value, dict) or set(value) != {"projects"} or not _matches(list[EngineeringProject], value["projects"]):
        raise ValueError("Invalid engineering project list")
    return [p for p in value["projects"] if p["workspace_id"] == workspace]


def prepare(workspace: str, mode: str, request: EngineeringRead | EngineeringWrite,
            expected_repository: str | None) -> dict[str, Any]:
    # Capture the complete JSON body before token refresh, capability checks or retries.
    q = json.loads(json.dumps(request))
    if (not _matches(Key, workspace)
            or not _matches(EngineeringRead if mode == "read" else EngineeringWrite, q)
            or (expected_repository is not None and not _matches(Digest, expected_repository))):
        raise ValueError("Invalid engineering request")
    if "target" in q and (q["view"] != "preview" or q["target"] == q["project"]):
        raise ValueError("Invalid engineering target")
    if q.get("destination") == "synthetic-codex" and q["view"] not in ("preview", "resume"):
        raise ValueError("Invalid engineering destination")
    if expected_repository is not None:
        q["repository"] = expected_repository
    return {"destination": "local", **q, "workspace_id": workspace}


def receipt(q: dict[str, Any], value: Any) -> EngineeringResult:
    if (not _matches(EngineeringResult, value) or value["workspace_id"] != q["workspace_id"]
            or value["project"] != q.get("target", q["project"])
            or (value["classification"] == "private" and
                ("target" in q or q["destination"] != "local" or ("repository" not in q and q.get("view") != "inspect")))
            or ("repository" in q and value["repository"] != q["repository"])):
        raise ValueError("Mismatched engineering scope")
    tasks, lessons = value["tasks"], value["lessons"]
    records = tasks or lessons or value["facts"]
    if "action" in q:
        if records or "choices" in value or not ((value["outcome"] == "ok" and value["sequence"] == q["expected"] + 1)
                           or (value["outcome"] == "replay" and value["sequence"] > q["expected"])):
            raise ValueError("Mismatched engineering acknowledgment")
    else:
        reviewer = q["view"] == "inspect" and "review" in value["permissions"]
        if (("target" in q and (tasks or lessons))
                or ("choices" in value and not reviewer)
                or (q["view"] not in ("inspect", "resume") and tasks)
                or ("task" in q and any(t["id"] != q["task"] for t in tasks))
                or (not reviewer and any(r["status"] != "approved" for r in lessons))):
            raise ValueError("Mismatched engineering evidence")
        if q["view"] == "resume":
            if value["outcome"] != "ok":
                if records:
                    raise ValueError("Mismatched engineering resume")
            elif (len(tasks) != 1 or tasks[0]["status"] != "open" or tasks[0]["task"]["state"] != q.get("current")
                  or tasks[0]["task"]["approvals"] or tasks[0]["task"]["blockers"]
                  or q["current"]["detached"] or q["current"]["head"] != value["revision"]):
                raise ValueError("Mismatched engineering resume")
    return value
