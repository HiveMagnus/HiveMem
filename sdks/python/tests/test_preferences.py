import asyncio
import httpx
import pytest
from hivemem_sdk import HiveMemClient, AsyncHiveMemClient

args = dict(owner="lab", lineage="a" * 64, revision="b" * 64)
def test_unavailable_server_refuses_content():
    def reply(request):
        assert request.method == "GET"
        return httpx.Response(200, json={"preference_revisions":"private-v1","storage":"volatile"})
    with HiveMemClient(base_url="https://example.com",token="test",transport=httpx.MockTransport(reply)) as c:
        with pytest.raises(ValueError):
            c.project_preference(**args, content="private value", supersedes=None)

def test_async_marker_is_value_free_and_verified():
    saved = {}
    def reply(request):
        import json
        if request.url.path.endswith("capabilities"):
            return httpx.Response(200,json={"storage":"qdrant","preference_states":"v1","preference_revisions":"private-v1"})
        if request.method=="POST":
            assert b"private value" not in request.content
            saved.update(json.loads(request.content), id="marker", agent_id="lab")
            saved["metadata"]["preference_fingerprint_v1"]="c"*64
        return httpx.Response(200,json=saved)
    async def run():
        async with AsyncHiveMemClient(base_url="https://example.com",token="test",transport=httpx.MockTransport(reply)) as c:
            await c.project_preference(**args,content="private value",status="disputed",supersedes=None)
            assert await c.read_preference("marker",**args)==dict(state="disputed",value=None)
            saved["agent_id"]="other"
            with pytest.raises(ValueError):
                await c.read_preference("marker",**args)
    asyncio.run(run())
