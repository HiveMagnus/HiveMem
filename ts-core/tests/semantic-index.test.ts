import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { signToken } from '../src/auth.js';
import { qdrantUrlFromEnv } from '../src/persistence.js';
import { semanticConfig, SemanticIndex } from '../src/semantic-index.js';
import { createHiveMemServer } from '../src/server.js';
test('requires explicit model identity and refuses malformed embedding vectors', async () => {
  assert.equal(semanticConfig({}), null);
  assert.throws(() => semanticConfig({ HIVEMEM_EMBEDDING_ENDPOINT: 'http://localhost:1' }), /Explicit/);
  const config = { endpoint: 'http://localhost/embeddings', model: 'fixture', revision: '1', dimensions: 2, collection: 'hivemem_shadow_fixture', qdrantUrl: 'http://localhost:6333' };
  const wrong = new SemanticIndex(config, async () => Response.json({ model: 'fixture', data: [{ embedding: [1] }] }));
  await assert.rejects(wrong.embed(['fixture']), /dimension/);
  const index = new SemanticIndex(config, async () => Response.json({ model: 'fixture', data: [{ embedding: [0, 1] }] }));
  assert.deepEqual(await index.embed(['fixture']), [[0, 1]]);
  assert.notEqual(index.identity, new SemanticIndex({ ...config, revision: '2' }).identity);
});
test('semantic responses are bounded at 8 MiB, streamed or declared', async () => {
  const config = { endpoint: 'http://localhost/embeddings', model: 'fixture', revision: '1', dimensions: 2, collection: 'hivemem_shadow_fixture', qdrantUrl: 'http://localhost:6333' };
  const limit = 8 * 1024 * 1024;
  let cancelled = false;
  const streamed = new SemanticIndex(config, async () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); },
    cancel() { cancelled = true; },
  })));
  await assert.rejects(streamed.embed(['fixture']), /larger than the limit/);
  assert.equal(cancelled, true);
  let read = false;
  const declared = new SemanticIndex(config, async () => new Response(new ReadableStream<Uint8Array>({ pull() { read = true; } }, { highWaterMark: 0 }), { headers: { 'content-length': String(limit + 1) } }));
  await assert.rejects(declared.embed(['fixture']), /larger than the limit/);
  assert.equal(read, false);
  const exact = JSON.stringify({ model: 'fixture', data: [{ embedding: [0, 1] }] });
  const padded = exact + ' '.repeat(limit - Buffer.byteLength(exact));
  const atLimit = new SemanticIndex(config, async () => new Response(padded));
  assert.deepEqual(await atLimit.embed(['fixture']), [[0, 1]]);
  await assert.rejects(new SemanticIndex(config, async () => new Response(null)).embed(['fixture']), /no body/);
});
const semanticEnv = { HIVEMEM_EMBEDDING_ENDPOINT: 'https://embeddings.example.com/v1/embeddings', HIVEMEM_EMBEDDING_MODEL: 'fixture', HIVEMEM_EMBEDDING_REVISION: '1', HIVEMEM_EMBEDDING_DIMENSIONS: '2', HIVEMEM_SEMANTIC_COLLECTION: 'hivemem_shadow_fixture' };
test('semantic search reaches the Qdrant that persistence uses, host/port fallbacks included', () => {
  for (const qdrant of [
    {},
    { QDRANT_HOST: 'qdrant.example.com', QDRANT_PORT: '7333' },
    { HIVEMEM_QDRANT_HOST: 'memory.example.com', QDRANT_HOST: 'other.example.com', QDRANT_PORT: '7333' },
    { HIVEMEM_QDRANT_PORT: '6334', QDRANT_PORT: '7333' },
    { QDRANT_URL: 'https://qdrant.example.com', QDRANT_HOST: 'other.example.com' },
    { HIVEMEM_QDRANT_URL: 'https://memory.example.com', QDRANT_URL: 'https://other.example.com' },
  ]) {
    const env = { ...semanticEnv, ...qdrant };
    assert.equal(semanticConfig(env)?.qdrantUrl, qdrantUrlFromEnv(env), JSON.stringify(qdrant));
  }
  assert.equal(semanticConfig({ ...semanticEnv, QDRANT_HOST: 'qdrant.example.com', QDRANT_PORT: '7333' })?.qdrantUrl, 'http://qdrant.example.com:7333');
});
test('a malformed upstream body is an upstream failure with a fixed message, not a client error', async () => {
  // JSON.parse quotes a truncated piece of its input, so look for a short prefix of the marker.
  const leaked = 'leak-fixture';
  const config = { endpoint: 'http://localhost/embeddings', model: 'fixture', revision: '1', dimensions: 2, collection: 'hivemem_shadow_fixture', qdrantUrl: 'http://localhost:6333' };
  await assert.rejects(new SemanticIndex(config, async () => new Response(`{"model": "fixture", ${leaked}`)).embed(['fixture']), (error: unknown) =>
    error instanceof Error && !(error instanceof SyntaxError) && error.message === 'Semantic dependency returned invalid JSON' && error.cause === undefined);

  // Over HTTP: the same 500 an upstream error status gets, and the body is never echoed.
  let mode: 'garbled' | 'failing' = 'garbled';
  const upstream = createServer((_request, response) => {
    if (mode === 'garbled') { response.writeHead(200, { 'content-type': 'application/json' }); response.end(`{"data":[${leaked}`); return; }
    response.writeHead(503, { 'content-type': 'text/plain' }); response.end(leaked);
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const saved = Object.fromEntries(Object.keys(semanticEnv).map((name) => [name, process.env[name]]));
  Object.assign(process.env, semanticEnv, { HIVEMEM_EMBEDDING_ENDPOINT: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1/embeddings` });
  const secret = randomBytes(32).toString('hex');
  const server = createHiveMemServer({ jwtSecret: secret });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const token = signToken(secret, { sub: 'semantic-fixture', role: 'admin', scope: '*', exp: Math.floor(Date.now() / 1000) + 300 });
  const search = () => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/memories/search`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ query: 'fixture', mode: 'semantic' }),
  });
  try {
    const garbled = await search();
    const body = await garbled.text();
    assert.equal(garbled.status, 500, body);
    assert.equal(body.includes('leak'), false);
    assert.equal((JSON.parse(body) as { detail: string }).detail, 'Internal server error');
    mode = 'failing';
    const failing = await search();
    assert.equal(failing.status, garbled.status);
    assert.equal((await failing.text()).includes('leak'), false);
  } finally {
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    server.closeAllConnections();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
