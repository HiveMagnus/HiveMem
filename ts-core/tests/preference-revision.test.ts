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

const persistence = {
  kind: "qdrant" as const, load: async () => new InMemoryHiveMemStore().snapshot(), save: async () => {}
};

test('durable support, verified termination, marker visibility and closed slots', async () => {
  const volatile = new InMemoryHiveMemStore();
  assert.equal(volatile.capabilities().preference_revisions,undefined);
  assert.equal(volatile.capabilities().preference_states,undefined);
  const store = new InMemoryHiveMemStore({persistence});
  assert.equal(store.capabilities().preference_reconciliation,'v1');
  const root = store.createMemory(owner,body('1'));
  const input={owner:owner.agentId,workspace_id:'default',lineage:'a'.repeat(64),revision:'2'.repeat(64),
    supersedes:root.id, pending:null, mode:'restart'};
  assert.throws(()=>volatile.reconcilePreference(owner,input));
  assert.throws(()=>store.reconcilePreference(owner,input),/termination/);
  assert.throws(()=>store.reconcilePreference(owner,{...input,supersedes:'missing'}),/not found/);
  assert.throws(()=>store.reconcilePreference({...owner,agentId:'other'},input),/owner/);
  assert.throws(()=>store.reconcilePreference(owner,{...input,lineage:'b'.repeat(64)}));
  assert.throws(()=>store.reconcilePreference(owner,{...input,workspace_id:'other'}));
  assert.throws(()=>store.reconcilePreference(owner,{...input,content:'leak'}));
  store.deleteMemory(owner,root.id);
  const m=store.reconcilePreference(owner,input);
  assert.equal(store.reconcilePreference(owner,input).id,m.id);
  assert.throws(()=>store.reconcilePreference(owner,{...input,mode:"erase"}));
  assert.deepEqual(store.listAgentMemories(owner,owner.agentId,new URLSearchParams('workspace_id=default')),[]);
  assert.deepEqual(store.exportWorkspace(owner,'default').memories,[]);
  assert.throws(()=>store.dashboardMemory(owner,m.id));
  assert.ok(!JSON.stringify(store.browse(owner,new URLSearchParams())).includes(m.id));
  assert.ok(store.snapshot().memories.some(v=>v.id===m.id));
  assert.throws(()=>store.createMemory(owner,body('4',root.id)));
  assert.equal(store.createMemory(owner,body('3',m.id)).supersedes,m.id);
  assert.throws(()=>store.reconcilePreference(owner,input));
  await store.flushPersistence();
});

test('failed checkpoints refuse durable success and disable advertised support',async()=>{
  const s=new InMemoryHiveMemStore({persistence:{...persistence,save:async()=>{throw Error('offline')}}});
  s.createMemory(owner,body('1'));
  await assert.rejects(s.flushPersistence(),/indeterminate/);
  assert.equal(s.capabilities().preference_revisions,undefined);
});

test('a competing successor cannot be displaced by an interrupted writer',()=>{
  const s=new InMemoryHiveMemStore({persistence});
  const root=s.createMemory(owner,body('1'));
  const winner=s.createMemory(owner,body('2',root.id));
  const input={owner:owner.agentId,workspace_id:'default',lineage:'a'.repeat(64),revision:'3'.repeat(64),
    supersedes:root.id,pending:'4'.repeat(64),mode:'suppress'};
  assert.throws(()=>s.reconcilePreference(owner,input),/Another writer/);
  assert.equal(s.getMemory(owner,winner.id).content,winner.content);
});

test('erasure hides historical values, is idempotent and never crosses a field',()=>{
  const s=new InMemoryHiveMemStore({persistence});
  const a=s.createMemory(owner,body('1'));
  const as_of=a.created_at;
  assert.ok(JSON.stringify(s.search(owner,{query:'synthetic 1',as_of},false)).includes(a.id));
  const b=s.createMemory(owner,body('2',a.id));
  const other=s.createMemory(owner,body('1',null,'b'));
  const request={workspace_id:'default',owner:owner.agentId,lineage:'a'.repeat(64),revision:'3'.repeat(64),supersedes:b.id,pending:null,mode:'erase'};
  const marker=s.reconcilePreference(owner,request);
  assert.equal(s.reconcilePreference(owner,request).id,marker.id);
  for(const id of [a.id,b.id])assert.throws(()=>s.getMemory(owner,id,true));
  for (const flags of [{},{as_of},{include_deleted:true},{as_of,include_deleted:true}]) {
    const results=s.search(owner,{query:'synthetic 1',...flags},false).results;
    assert.ok(!results.some(r=>[a.id,b.id].includes(r.memory.id)));
  }
  assert.ok(!JSON.stringify(s.context(owner,{query:'synthetic 1',as_of})).includes(a.id));
  assert.equal(s.getMemory(owner,other.id).content,other.content);
});
