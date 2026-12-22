import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HiveMem } from '../dist/index.js';

const caps = { engineering: 'v1', storage: 'qdrant' };
const repository = 'a'.repeat(64);
const revision = 'b'.repeat(40);
const snapshot = { tree: repository, branch: repository, dirty: repository, head: revision, base: revision, detached: false, changed: ['codec'] };
const task = { state: snapshot, objective: 'ordering', completed: [], attempted: [], failed: [], unverified: [],
  open: [], blockers: [], approvals: [], next: 'verify' };
const source = { revision, digest: repository, kind: 'correction', line: 5, locator: 'guide' };
const lesson = { kind: 'convention', symptom: 'order', cause: 'parser', fix: 'sort', environment: 'test',
  counterexample: 'cache', source, applies: repository };
const record = { id: 'ordering', status: 'open', version: repository, updated: 1, expires: 2, task };
const envelope = { workspace_id: 'demo', project: 'alpha', repository, revision, classification: 'synthetic',
  permissions: ['read'], sequence: 3, retention_days: 7, expires: 2, outcome: 'ok', omissions: [], facts: [], tasks: [], lessons: [] };
const read = { project: 'alpha', view: 'inspect' };
const write = { project: 'alpha', action: 'checkpoint', task, expected: 2, id: 'ordering', operation: randomUUID() };

function fixture(send, capabilities = caps) {
  const calls = [];
  const client = new HiveMem({ workspaceId: 'demo', baseUrl: 'https://memory.example.com',
    token: 'example', retryBaseDelayMs: 0, fetchImpl: async (url, init) => {
      const path = url.pathname;
      calls.push(path);
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.get('Authorization'), 'Bearer example');
      if (path === '/v1/capabilities') return Response.json(capabilities);
      return send(path, init);
    } });
  return { client, calls };
}

test('Engineering checks the capability before sending any project data', async () => {
  for (const config of [{}, { ...caps, storage: 'volatile' }, { ...caps, engineering: 'v2' }]) {
    const { client, calls } = fixture(() => assert.fail('unexpected request'), config);
    await assert.rejects(client.engineeringProjects(), /unavailable/);
    await assert.rejects(client.engineeringRead(read), /unavailable/);
    await assert.rejects(client.engineeringWrite(write), /unavailable/);
    assert.deepEqual(calls, Array(3).fill('/v1/capabilities'));
  }
});

test('Engineering scopes project listings and binds one-hop reads to the target', async () => {
  const project = { workspace_id: 'demo', project: 'alpha', expires: 10 };
  const q = { ...read, view: 'preview', target: 'beta', destination: 'synthetic-codex' };
  const { client } = fixture((path, init) => {
    if (path.endsWith('/projects')) return Response.json({ projects: [project, { ...project, workspace_id: 'other' }] });
    assert.equal(path, '/v1/engineering/read');
    assert.deepEqual(JSON.parse(init.body), { ...q, workspace_id: 'demo', repository });
    return Response.json({ ...envelope, project: 'beta' });
  });
  assert.deepEqual(await client.engineeringProjects(), [project]);
  assert.equal((await client.engineeringRead(q, repository)).project, 'beta');
  for (const override of [{ workspace_id: 'other' }, { project: 'alpha' }, { repository: 'c'.repeat(64) },
    { classification: 'private' }, { tasks: [record] }]) {
    const bad = fixture(() => Response.json({ ...envelope, project: 'beta', ...override }));
    await assert.rejects(bad.client.engineeringRead(q, repository), /Mismatched/);
  }
});

test('Engineering rejects arbitrary payloads before sending, including nested fields', async () => {
  const { client, calls } = fixture(() => assert.fail());
  for (const invalid of [{ ...write, workspace_id: 'other' }, { ...write, destination: 'synthetic-codex' },
    { ...write, expected: -1 }, { ...write, task: { ...task, notes: 'raw' } },
    { ...write, task: { ...task, next: 'arbitrary sentence' } }, { ...write, operation: 'bad' }]) {
    await assert.rejects(client.engineeringWrite(invalid), /Invalid/);
  }
  await assert.rejects(client.engineeringRead({ ...read, target: 'beta' }), /Invalid/);
  await assert.rejects(client.engineeringRead(read, 'bad'), /Invalid/);
  assert.deepEqual(calls, []);
});

test('Engineering preserves the exact operation and workspace on retry and verifies sequence', async () => {
  const bodies = [];
  const { client } = fixture((path, init) => {
    assert.equal(path, '/v1/engineering/write');
    bodies.push(JSON.parse(init.body));
    return bodies.length === 1 ? new Response('', { status: 503 }) : Response.json({ ...envelope, outcome: 'replay' });
  });
  const mutable = structuredClone(write);
  const result = client.engineeringWrite(mutable, repository);
  mutable.task.next = 'other';
  assert.equal((await result).outcome, 'replay');
  assert.deepEqual(bodies, Array(2).fill({ ...write, destination: 'local', workspace_id: 'demo', repository }));
  for (const override of [{ sequence: 2 }, { sequence: 4 }, { project: 'beta' }, { tasks: [record] }]) {
    const bad = fixture(() => Response.json({ ...envelope, ...override }));
    await assert.rejects(bad.client.engineeringWrite(write), /Mismatched/);
  }
});

test('Engineering never resumes the wrong or stale task, and surfaces an empty drift outcome', async () => {
  const q = { ...read, view: 'resume', current: snapshot, task: record.id };
  const resume = value => fixture(() => Response.json({ ...envelope, ...value })).client.engineeringRead(q);
  assert.deepEqual((await resume({ tasks: [record] })).tasks, [record]);
  assert.equal((await resume({ outcome: 'drift' })).outcome, 'drift');
  for (const invalid of [{ ...record, id: 'other' }, { ...record, status: 'paused' },
    { ...record, task: { ...task, state: { ...snapshot, dirty: 'c'.repeat(64) } } }]) {
    await assert.rejects(resume({ tasks: [invalid] }), /Mismatched/);
  }
  await assert.rejects(resume({ outcome: 'blocked', tasks: [record] }), /Mismatched/);
});

test('Engineering supports version-bound task actions and lesson review with no implicit promotion', async () => {
  const { task: _, ...base } = write;
  const { client } = fixture((path, init) => {
    const body = JSON.parse(init.body);
    if (path.endsWith('/read')) return Response.json({ ...envelope, permissions: ['read','review'], choices: ['sort'],
      lessons: [{ ...recordWithoutTask, status: 'pending', lesson }] });
    assert.equal(path, '/v1/engineering/write');
    assert.equal(body.destination, 'local');
    return Response.json(envelope);
  });
  const { task: ignored, ...recordWithoutTask } = record;
  const inspected = await client.engineeringRead(read);
  assert.equal(inspected.lessons[0].lesson.fix, 'sort');
  await assert.rejects(client.engineeringRead({ ...read, view: 'history' }), /Mismatched/);
  for (const action of ['propose','amend','approve','reject','withdraw','erase','expire','pause','complete','forget']) {
    const args = ['propose','amend'].includes(action) ? { lesson } : { version: repository };
    assert.equal((await client.engineeringWrite({ ...base, action, ...args, operation: randomUUID() })).sequence, 3);
  }
});

test('private projects can be inspected locally and require a pinned repository for writes', async () => {
  const { client } = fixture(() => Response.json({ ...envelope, classification: 'private' }));
  assert.equal((await client.engineeringRead(read)).classification, 'private');
  assert.equal((await client.engineeringWrite(write, repository)).sequence, 3);
  await assert.rejects(client.engineeringWrite(write), /Mismatched/);
  await assert.rejects(client.engineeringRead({ ...read, destination: 'synthetic-codex', view: 'preview' }, repository), /Mismatched/);
});
