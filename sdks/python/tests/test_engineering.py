"""Synthetic engineering clients. No project data is sent over a network."""
import asyncio
import json
import uuid

import httpx
import pytest

from hivemem_sdk import AsyncHiveMemClient, HiveMemClient

CAPS = dict(engineering="v1", storage="qdrant")
REPOSITORY = "a" * 64
REVISION = "b" * 40
SNAPSHOT = dict(tree=REPOSITORY, branch=REPOSITORY, dirty=REPOSITORY, head=REVISION,
                base=REVISION, detached=False, changed=["codec"])
TASK = dict(objective="ordering", state=SNAPSHOT, completed=[], attempted=[], failed=[], unverified=[],
            open=[], blockers=[], approvals=[], next="verify")
SOURCE = dict(revision=REVISION, digest=REPOSITORY, kind="correction", line=5, locator="guide")
LESSON = dict(kind="convention", symptom="order", cause="parser", fix="sort", environment="test",
              counterexample="cache", source=SOURCE, applies=REPOSITORY)
STORED = dict(id="ordering", version=REPOSITORY, updated=1, expires=2)
RECORD = dict(**STORED, status="open", task=TASK)
RESULT = dict(workspace_id="demo", project="alpha", repository=REPOSITORY, revision=REVISION,
              classification="synthetic", permissions=["read"], sequence=3, retention_days=7, expires=3,
              outcome="ok", omissions=[], facts=[], tasks=[], lessons=[])
READ = dict(project="alpha", view="inspect")
BASE = dict(project="alpha", expected=2, id="ordering", operation=str(uuid.uuid4()))
WRITE = dict(**BASE, action="checkpoint", task=TASK)


def config(reply):
    return dict(base_url="https://memory.example.com", token="example", workspace_id="demo",
                retry_base_delay=0, transport=httpx.MockTransport(reply))


def response(data):
    def reply(request):
        assert request.headers["authorization"] == "Bearer example"
        if request.url.path == "/v1/capabilities":
            return httpx.Response(200, json=CAPS)
        return httpx.Response(200, json=data)

    return reply


def test_capability_guard_and_validation_precede_disclosure():
    paths = []

    def unavailable(request):
        paths.append(request.url.path)
        return httpx.Response(200, json=dict(CAPS, storage="volatile"))

    with HiveMemClient(**config(unavailable)) as c:
        for method, args in [(c.engineering_projects, ()), (c.engineering_read, (READ,)),
                             (c.engineering_write, (WRITE,))]:
            with pytest.raises(ValueError, match="unavailable"):
                method(*args)
        for invalid in [dict(WRITE, workspace_id="other"), dict(WRITE, destination="synthetic-codex"),
                        dict(WRITE, expected=True), dict(WRITE, task=dict(TASK, notes="raw")),
                        dict(WRITE, task=dict(TASK, next="arbitrary sentence")), dict(WRITE, operation="bad")]:
            with pytest.raises(ValueError, match="Invalid"):
                c.engineering_write(invalid)
        with pytest.raises(ValueError, match="Invalid"):
            c.engineering_read(dict(READ, target="beta"))
        with pytest.raises(ValueError, match="Invalid"):
            c.engineering_read(READ, expected_repository="bad")
    assert paths == ["/v1/capabilities"] * 3


def test_write_preserves_operation_and_checks_acknowledgment():
    sent = []

    def retry(request):
        if request.method == "GET":
            return httpx.Response(200, json=CAPS)
        assert request.url.path == "/v1/engineering/write"
        sent.append(json.loads(request.content))
        return httpx.Response(503) if len(sent) == 1 else httpx.Response(200, json=dict(RESULT, outcome="replay"))

    with HiveMemClient(**config(retry)) as c:
        assert c.engineering_write(WRITE, expected_repository=REPOSITORY)["outcome"] == "replay"
    assert sent == [dict(WRITE, destination="local", workspace_id="demo", repository=REPOSITORY)] * 2
    for bad in [dict(sequence=2), dict(sequence=4), dict(project="beta"), dict(tasks=[RECORD])]:
        with HiveMemClient(**config(response(dict(RESULT, **bad)))) as c:
            with pytest.raises(ValueError, match="Mismatched"):
                c.engineering_write(WRITE)


def test_resume_requires_matching_task_and_fresh_worktree():
    q = dict(READ, view="resume", task=RECORD["id"], current=SNAPSHOT)
    with HiveMemClient(**config(response(dict(RESULT, tasks=[RECORD])))) as c:
        assert c.engineering_read(q)["tasks"] == [RECORD]
    with HiveMemClient(**config(response(dict(RESULT, outcome="drift")))) as c:
        assert c.engineering_read(q)["outcome"] == "drift"
    for bad in [dict(RECORD, id="other"), dict(RECORD, status="paused"),
                dict(RECORD, task=dict(TASK, state=dict(SNAPSHOT, dirty="c" * 64)))]:
        with HiveMemClient(**config(response(dict(RESULT, tasks=[bad])))) as c:
            with pytest.raises(ValueError, match="Mismatched"):
                c.engineering_read(q)
    with HiveMemClient(**config(response(dict(RESULT, outcome="blocked", tasks=[RECORD])))) as c:
        with pytest.raises(ValueError, match="Mismatched"):
            c.engineering_read(q)


def test_async_project_list_and_one_hop_preview():
    project = dict(workspace_id="demo", project="alpha", expires=10)
    q = dict(READ, view="preview", target="beta", destination="synthetic-codex")

    def reply(request):
        if request.url.path.endswith("/projects"):
            return httpx.Response(200, json=dict(projects=[project, dict(project, workspace_id="other")]))
        if request.method == "POST":
            assert request.url.path == "/v1/engineering/read"
            assert json.loads(request.content) == dict(q, workspace_id="demo", repository=REPOSITORY)
        return response(dict(RESULT, project="beta"))(request)

    async def run():
        async with AsyncHiveMemClient(**config(reply)) as c:
            assert await c.engineering_projects() == [project]
            assert (await c.engineering_read(q, expected_repository=REPOSITORY))["project"] == "beta"
        for bad in [dict(workspace_id="other"), dict(project="alpha"), dict(repository="c" * 64),
                    dict(classification="private"), dict(tasks=[RECORD])]:
            data = dict(dict(RESULT, project="beta"), **bad)
            async with AsyncHiveMemClient(**config(response(data))) as c:
                with pytest.raises(ValueError, match="Mismatched"):
                    await c.engineering_read(q, expected_repository=REPOSITORY)
    asyncio.run(run())


def test_async_revision_actions_and_pending_review():
    async def run():
        data = dict(RESULT, permissions=["read", "review"], choices=["sort"],
                    lessons=[dict(**STORED, status="pending", lesson=LESSON)])
        async with AsyncHiveMemClient(**config(response(data))) as c:
            assert (await c.engineering_read(READ))["lessons"][0]["lesson"] == LESSON
            with pytest.raises(ValueError, match="Mismatched"):
                await c.engineering_read(dict(READ, view="history"))
        async with AsyncHiveMemClient(**config(response(RESULT))) as c:
            for action in ["propose", "amend", "approve", "reject", "withdraw", "erase", "expire",
                           "pause", "complete", "forget"]:
                fields = dict(lesson=LESSON) if action in ("propose", "amend") else dict(version=REPOSITORY)
                req = dict(BASE, action=action, operation=str(uuid.uuid4()), **fields)
                assert (await c.engineering_write(req))["sequence"] == 3
    asyncio.run(run())


def test_private_project_is_local_and_repository_bound():
    with HiveMemClient(**config(response(dict(RESULT, classification="private")))) as c:
        assert c.engineering_read(READ)["classification"] == "private"
        assert c.engineering_write(WRITE, expected_repository=REPOSITORY)["sequence"] == 3
        with pytest.raises(ValueError, match="Mismatched"):
            c.engineering_write(WRITE)
        with pytest.raises(ValueError, match="Mismatched"):
            c.engineering_read(dict(READ, view="preview", destination="synthetic-codex"),
                               expected_repository=REPOSITORY)
