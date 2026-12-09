import {readFileSync,lstatSync} from 'node:fs';
const DEFAULT_FILE='/Users/Shared/MoraeAdminPage/projects/task-status.json';
// Fixed, read-only export. It is a snapshot, never proof of a verified completion.
export function readMoraeTasks({file=DEFAULT_FILE,now=()=>new Date()}={}) {
 try {
  const stat=lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>1048576)throw Error();
  const raw=JSON.parse(readFileSync(file,'utf8'));if(raw.version!==1||!Array.isArray(raw.projects)||raw.projects.length>64||typeof raw.generated_at!=='string'||!Number.isFinite(Date.parse(raw.generated_at)))throw Error();
  const ids=new Set(),projects=new Set(),tasks=[];
  for(const project of raw.projects){if(!project||typeof project.context_id!=='string'||!/^[a-z0-9][a-z0-9._:-]{0,63}$/i.test(project.context_id)||projects.has(project.context_id.toLowerCase())||!Array.isArray(project.tasks)||project.tasks.length>500)throw Error();projects.add(project.context_id.toLowerCase());
   for(const t of project.tasks){if(!t||typeof t.id!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(t.id)||ids.has(t.id)||typeof t.title!=='string'||!t.title.trim()||t.title.length>200||/[\x00-\x1f]/.test(t.title)||!['todo','in_progress','blocked','done'].includes(t.status)||typeof t.updated_at!=='string'||!Number.isFinite(Date.parse(t.updated_at))||(t.due_date!=null&&(!/^\d{4}-\d{2}-\d{2}$/.test(t.due_date)||!Number.isFinite(Date.parse(t.due_date+'T00:00:00Z'))||new Date(t.due_date+'T00:00:00Z').toISOString().slice(0,10)!==t.due_date)))throw Error();ids.add(t.id);if(t.status!=='done')tasks.push({project:project.context_id,id:t.id,title:t.title,status:t.status,dueDate:t.due_date||null,assignee:typeof t.assignee==='string'?t.assignee.slice(0,100):'',updatedAt:t.updated_at});}
  }
  const rank={blocked:0,in_progress:1,todo:2};tasks.sort((a,b)=>(rank[a.status]-rank[b.status])||(a.dueDate||'9999').localeCompare(b.dueDate||'9999')||a.title.localeCompare(b.title));
  const age=now().getTime()-Date.parse(raw.generated_at);if(age< -300000)throw Error();
  return {available:true,generatedAt:raw.generated_at,stale:age>36*3600000,total:tasks.length,items:tasks.slice(0,100),truncated:tasks.length>100};
 }catch{return {available:false,reason:'모래게임즈 태스크 상태 파일을 읽거나 검증하지 못했어요.'};}
}
