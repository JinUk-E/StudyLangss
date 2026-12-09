import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maintenanceContext } from '../lib/maintenance-context.mjs';

test('changed-document batches remain bounded and keep unprocessed changes for later',()=>{
  const files={'_timeline.md':'원문\n자동 기록 <!-- stella:123 -->','_shared.md':'공유 내용','notes/a.md':'문서 A','notes/b.md':'문서 B','notes/c.md':'문서 C'};
  const snapshot={index:Object.keys(files).map((path,i)=>({path,revision:'r'+i}))};
  const read=(path)=>({path,text:files[path],truncated:false});
  const first=maintenanceContext(snapshot,{},read);
  assert.equal(first.changes.length,3);assert.equal(first.remaining,2);assert.equal(first.sources.some(s=>s.text.includes('stella:')),false);
  const second=maintenanceContext(snapshot,first.next,read);
  assert.equal(second.changes.length,2);assert.equal(second.remaining,0);assert.ok(second.sources.some(s=>s.contextOnly&&s.path==='_timeline.md'));
  assert.notEqual(first.fingerprint,second.fingerprint);
});

test('deleted paths are recorded without reading nonexistent content',()=>{
  const result=maintenanceContext({index:[]},{'notes/removed.md':'old'},()=>{throw new Error('deleted file must not be read');});
  assert.deepEqual(result.changes,[{path:'notes/removed.md',revision:null}]);assert.deepEqual(result.next,{});assert.equal(result.remaining,0);
});
