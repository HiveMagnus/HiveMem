import assert from "node:assert/strict";
import test from "node:test";
import { canonicalJson, queueOperationReceiptKey } from "../src/operation-keys.js";
import { requestFingerprint } from "../src/idempotency.js";

// Stored receipt keys, payload hashes and cursor scopes are built from these: the output is a
// persisted format and must stay byte-identical across releases.
test("canonical JSON orders object keys with localeCompare and keeps its stored form", () => {
  assert.equal(
    canonicalJson({ b: 1, B: 2, a: [{ _: 1, Z: 2, z: null, "é": "x", e: undefined }], "10": true, "9": false, "a-b": 1, a_b: 2, aB: 3 }),
    '{"10":true,"9":false,"a":[{"_":1,"e":null,"é":"x","z":null,"Z":2}],"a_b":2,"a-b":1,"aB":3,"b":1,"B":2}',
  );
  assert.equal(canonicalJson({ nested: { y: [1, "two", { k: 3.5 }], x: "Über" } }), '{"nested":{"x":"Über","y":[1,"two",{"k":3.5}]}}');
  assert.equal(canonicalJson([undefined, () => 1]), "[null,null]");
  assert.equal(canonicalJson("plain"), '"plain"');
  assert.equal(canonicalJson(null), "null");
});

test("queue operation receipt keys keep their stored form", () => {
  assert.equal(queueOperationReceiptKey("agent-a", "default", "consolidation", "op-1"), "queue-operation:e0e32180568d2c0acf1574a2da1c213964f0315240742b9686bb99a9ab0fc780");
  assert.equal(queueOperationReceiptKey("svc:router", "team:example", "dream", "Op.2:x"), "queue-operation:35de75dc1a165de65cd0294d7cee4d7d2447c85d87e61d7a4ad88fde83cb47e3");
});

test("the Idempotency-Key fingerprint is a separate format that orders keys by code unit", () => {
  // sha256 of 'POST\n/v1/memories\n\n{"B":2,"a":1,"c":[{"Y":2,"z":1}]}': "B" sorts before "a" here.
  assert.equal(requestFingerprint("POST", "/v1/memories", "", { a: 1, B: 2, c: [{ z: 1, Y: 2 }] }), "979be96a4a3452415e184a8458b146540254d724f34b24995a6df73642e6d0ca");
  assert.equal(canonicalJson({ a: 1, B: 2 }), '{"a":1,"B":2}');
});
