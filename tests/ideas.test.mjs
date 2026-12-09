import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createIdeas} from '../lib/ideas.mjs';
import {runChatAgent} from '../lib/chat-agent.mjs';

test('private idea storage searches text, validates images, and deletes attachments',()=>{
 const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');const ideas=createIdeas(db);
 const {item}=ideas.create({title:'별 게임',content:'우주 탐험',project:'프로젝트'});assert.equal(ideas.list('탐험')[0].id,item.id);
 assert.throws(()=>ideas.addImage(item.id,'data:image/png;base64,YWJj'));
 const image='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
 const added=ideas.addImage(item.id,image);assert.equal(ideas.get(item.id).images.length,1);assert.equal(ideas.image(added.id).mime,'image/png');
 ideas.remove(item.id);assert.equal(ideas.image(added.id),undefined);db.close();
});
test('agent uses the shared store only when requested through a tool',async()=>{
 const db=new DatabaseSync(':memory:');const ideas=createIdeas(db);let round=0;
 const upstream={async *generate(){if(round++===0)yield {message:{tool_calls:[{function:{name:'save_idea',arguments:{title:'행성',content:'탐험 게임'}}}]}};else yield {message:{content:'저장했어요'}};}};
 const result=await runChatAgent({upstream,model:'test',messages:[{role:'system',content:'test'},{role:'user',content:'아이디어 저장해줘'}],planner:{},ideas,assistantId:'test',signal:AbortSignal.timeout(5000),emit(){},checkAccess(){},capabilities:['tools']});assert.match(result,/행성/);assert.equal(ideas.list().length,1);db.close();
});
