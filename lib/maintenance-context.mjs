import { createHash } from 'node:crypto';

// A compact index is kept locally; only a small batch of changed document
// excerpts goes to the model. Unprocessed changes remain pending for next run.
export function maintenanceContext(snapshot, previous, read) {
  const index=Array.isArray(snapshot.index)?snapshot.index:[],current=Object.fromEntries(index.map(d=>[d.path,d.revision]));
  const prior=previous||{}, changes=[...index.filter(d=>prior[d.path]!==d.revision).map(d=>({path:d.path,revision:d.revision})),...Object.keys(prior).filter(path=>!(path in current)).map(path=>({path,revision:null}))];
  changes.sort((a,b)=>{const rank=p=>p==='_timeline.md'?0:p==='_shared.md'?1:p==='_project.md'?2:3;return rank(a.path)-rank(b.path)||a.path.localeCompare(b.path);});
  const batch=changes.slice(0,3),sources=[];
  const clean=doc=>doc.path==='_timeline.md'?doc.text.split('\n').filter(line=>!line.includes('<!-- stella:')).join('\n'):doc.text;
  for(const item of batch){
    if(!item.revision)continue;
    if(item.path==='_timeline.md'){const doc=read(item.path,{limit:1800,tail:true});sources.push({path:item.path,text:clean(doc),truncated:doc.truncated});continue;}
    const first=read(item.path,{limit:900});
    if(first.truncated){const last=read(item.path,{limit:900,tail:true});sources.push({path:item.path,text:clean(first)+'\n[중간 생략]\n'+clean(last),truncated:true});}
    else sources.push({path:item.path,text:clean(first),truncated:false});
  }
  if(!sources.some(s=>s.path==='_timeline.md')&&current['_timeline.md']){const timeline=read('_timeline.md',{limit:800,tail:true});sources.push({path:timeline.path,text:clean(timeline),truncated:timeline.truncated,contextOnly:true});}
  const next={...prior};for(const item of batch){if(item.revision)next[item.path]=item.revision;else delete next[item.path];}
  const fingerprint=createHash('sha256').update(JSON.stringify(batch)).digest('hex').slice(0,16);
  return {sources,changes:batch,remaining:Math.max(0,changes.length-batch.length),next,fingerprint};
}
