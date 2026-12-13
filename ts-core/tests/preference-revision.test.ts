import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryHiveMemStore } from '../src/store.js';
import type { AuthPrincipal } from '../src/types.js';

const owner: AuthPrincipal = { agentId: 'example', scopes: ['memories:read','memories:write'], rawClaims: {} };
const body = (revision: string, supersedes: string | null = null, lineage = 'a') => ({
  content: 'synthetic ' + revision, scope: 'private', type: 'episodic', supersedes,
  metadata: { preference_owner_v1: owner.agentId, preference_lineage_v1: lineage.repeat(64), preference_revision: revision.repeat(64) }
});

test('private field revisions survive restart, close stale parents and preserve deletion', () => {
  const first = new InMemoryHiveMemStore();
  const root = first.createMemory(owner, body('1'));
  const child = first.createMemory(owner, body('2',root.id));
  const store = new InMemoryHiveMemStore({ snapshot: structuredClone(first.snapshot()) });
  assert.equal(store.createMemory(owner, body('2',root.id)).id,child.id);
  assert.throws(()=>store.createMemory(owner, body('3',root.id)),/different successor/);
  assert.throws(()=>store.createMemory(owner,{...body('2',root.id),content:'different'}),/different successor/);
  assert.throws(()=>store.createMemory(owner, body('3',child.id,'b')),/predecessor/);
  assert.throws(()=>store.createMemory(owner, body('2',child.id)),/predecessor/);
  assert.throws(()=>store.createMemory(owner, {scope:'shared',type:'episodic',content:'public',supersedes:child.id}),/predecessor/);
  assert.throws(()=>store.updateMemory(owner,child.id,{content:'rewrite'}),/in place/);
  assert.throws(()=>store.getMemory({...owner,agentId:'another'},child.id));
  store.deleteMemory(owner,child.id);
  assert.throws(()=>store.createMemory(owner,body('2',root.id)));
  assert.throws(()=>store.createMemory(owner,body('1')));
  assert.equal(store.snapshot().memories.length,2);
});
test('preference slots reject incompatible scope, malformed keys and partial batches',()=>{
  const store=new InMemoryHiveMemStore();
  assert.throws(()=>store.createMemory(owner,{...body('a'),scope:'shared'}));
  assert.throws(()=>store.createMemory(owner,body('z')));
  assert.throws(()=>store.createMemory({...owner,agentId:'wrong'},body('1')),/owner/);
  assert.throws(()=>store.createMemories(owner,{memories:[{content:'ordinary',scope:'private',type:'episodic'},body('2')]}));
  assert.equal(store.snapshot().memories.length,0);
});

test('state markers supersede values without exposing tentative text in current recall', () => {
  const store = new InMemoryHiveMemStore();
  let head = store.createMemory(owner, body('1'));
  for (const [i, status] of ['tentative', 'disputed', 'withdrawn'].entries()) {
    const b = body(String(i + 2), head.id);
    const metadata = { ...b.metadata, preference_state_v1: status };
    assert.throws(() => store.createMemory(owner, { ...b, metadata }), /marker/);
    const next = store.createMemory(owner, { ...b, metadata, content: '[preference '+status+']' });
    assert.equal(store.getMemory(owner, next.id).metadata.preference_state_v1, status);
    assert.throws(() => store.getMemory(owner, head.id));
    assert.equal(store.search(owner, { query:'preference' }, false).results.length, 0);
    head = next;
  }
  assert.equal(store.createMemory(owner, body('5', head.id)).supersedes, head.id);
});
