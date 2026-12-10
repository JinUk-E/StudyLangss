import { renderReport } from './report-format.js';
const $=s=>document.querySelector(s),el=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n;};
const labels={jpop:'J-POP 공연 알림',twins:'LG 트윈스 소식',milan:'AC 밀란 소식',jobs:'주간 채용 소식'};
const artwork={jpop:['♫','LIVE & MUSIC'],twins:['⚾','TWINS CLUB'],milan:['⚽','ROSSONERI'],jobs:['⌘','NEXT CHAPTER'],
  'custom-db321561-abfc-4bbc-bacc-18bb5e119bef':['🎬','ANIME NEWS'],
  'custom-bbcc5cb3-b922-4ccc-a12c-de766a74e1bf':['🎸','BOCCHI THE ROCK!'],
  'custom-68b41f8f-aaee-44c1-8a94-4b229d3530e8':['◈','UNITY UPDATES'],
  'custom-d6f2d31e-e8aa-4d99-8fcd-360a0a3d3afd':['◆','UNREAL ENGINE']};
let reportGeneration=0,topicItems=[],editingTopic=null,topicRequestId=null,topicSaving=false;
const params=new URLSearchParams(location.search);let topic=params.get('topic')||'jpop',generation=0,connected=false;
async function api(path,options={}){const r=await fetch('/api/chat/news'+path,{...options,headers:{'Content-Type':'application/json',...options.headers},cache:'no-store'});const data=await r.json().catch(()=>({}));if(!r.ok)throw Error(data.error||'소식을 불러오지 못했습니다.');return data;}
const note=text=>{$('#notice').textContent=text;};
const time=value=>new Date(value).toLocaleString('ko-KR',{timeZone:'Asia/Seoul'});
const shortTime=value=>new Date(value).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
const DAYS=['일','월','화','수','목','금','토'];
let autoView=null,autoTimer=null,autoWasRunning=false;
/** The server's own words about a topic's automatic news: off, resting, or the next check. */
function autoNote(id){const t=autoView?.topics.find(x=>x.id===id);if(!t)return null;if(t.excluded)return '자동 소식 제외';if(!autoView.settings.enabled)return '자동 소식 꺼짐';if(!t.enabled)return '자동 소식 쉬는 중';return t.nextLabel?'다음 확인 '+t.nextLabel:'자동 소식 켜짐';}
async function loadTopics(preferred=topic){
  const {topics}=await api('/topics');topicItems=topics;try{autoView=await api('/auto');}catch{autoView=null;}
  for(const key of Object.keys(labels))delete labels[key];
  for(const item of topics)labels[item.id]=item.name;
  topic=Object.hasOwn(labels,preferred)?preferred:'jpop';
  const tabs=$('.topic-tabs'),select=$('#prompt-topic'),oldPrompt=select.value;tabs.replaceChildren();select.replaceChildren();
  for(const item of topics){
    const button=el('button');button.type='button';button.id='tab-'+item.id;button.dataset.topic=item.id;button.dataset.theme=item.theme||'';button.setAttribute('role','tab');button.setAttribute('aria-controls','news-panel');button.setAttribute('aria-selected',String(item.id===topic));button.tabIndex=item.id===topic?0:-1;
    const icon=el('span',(artwork[item.id]||['✦'])[0]);icon.className='topic-icon';icon.setAttribute('aria-hidden','true');
    const label=el('span');label.append(el('strong',item.name),el('small',item.custom?(autoNote(item.id)||'나의 관심 주제'):(autoNote(item.id)&&item.id!=='jobs'?autoNote(item.id):item.description)));button.append(icon,label);tabs.append(button);
    const option=el('option',item.name);option.value=item.id;select.append(option);
  }
  select.value=Object.hasOwn(labels,oldPrompt)?oldPrompt:topic;deliveryPrompt();
}
function openTopicForm(edit=false){
  editingTopic=edit?topicItems.find(t=>t.id===topic&&t.custom):null;topicRequestId=crypto.randomUUID();$('#topic-form').reset();
  $('#topic-name').value=editingTopic?.name||'';$('#topic-query').value=editingTopic?.query||'';$('#topic-sources').value=editingTopic?.sourceUrls.join('\n')||'';$('#topic-theme').value=editingTopic?.theme||'violet';$('#topic-auto').checked=editingTopic?.autoCollect??true;
  $('#topic-form-heading').textContent=editingTopic?'관심 주제 설정':'관심 주제 추가';$('#save-topic').textContent=editingTopic?'변경 저장':'주제 추가';$('#topic-form-notice').textContent='';$('#topic-dialog').showModal();$('#topic-name').focus();
}
$('#add-topic').onclick=()=>openTopicForm();$('#edit-topic').onclick=()=>openTopicForm(true);$('#close-topic').onclick=()=>{if(!topicSaving)$('#topic-dialog').close();};
$('#topic-dialog').addEventListener('cancel',e=>{if(topicSaving)e.preventDefault();});
$('#topic-form').addEventListener('input',()=>{topicRequestId=crypto.randomUUID();});
$('#topic-form').onsubmit=async e=>{
  e.preventDefault();if(topicSaving)return;topicSaving=true;$('#save-topic').disabled=true;$('#close-topic').disabled=true;
  const value={name:$('#topic-name').value.trim(),query:$('#topic-query').value.trim(),sourceUrls:$('#topic-sources').value.split(/\n/).map(s=>s.trim()).filter(Boolean),theme:$('#topic-theme').value,autoCollect:$('#topic-auto').checked,...(editingTopic?{revision:editingTopic.revision}:{requestId:topicRequestId})};
  try{
    const result=await api('/topics'+(editingTopic?'/'+editingTopic.id:''),{method:editingTopic?'PATCH':'POST',body:JSON.stringify(value)});
    topic=result.topic.id;history.replaceState(null,'','?topic='+topic);$('#topic-dialog').close();
    await loadTopics(topic);await refresh();note(value.autoCollect?'저장했어요. 자동 소식이 켜져 있으면 다음 확인부터 새 소식을 찾아와요.':'저장했어요. 이 주제의 자동 소식은 쉬는 중이에요.');
  }catch(error){if($('#topic-dialog').open)$('#topic-form-notice').textContent=error.message;else note('주제는 저장됐지만 목록을 갱신하지 못했어요. 새로고침해 주세요.');}
  finally{topicSaving=false;$('#save-topic').disabled=false;$('#close-topic').disabled=false;}
};
async function reloadNews(){try{await loadTopics();await refresh();}catch(e){note(e.message);$('#report-count').textContent='새로고침으로 다시 확인해 주세요.';}}
$('#open-naver-mail').onclick=()=>$('#naver-mail-dialog').showModal();
$('#close-naver-mail').onclick=()=>$('#naver-mail-dialog').close();
$('#refresh-naver-mail').onclick=async()=>{const b=$('#refresh-naver-mail'),status=$('#naver-mail-status'),list=$('#naver-mail-results');b.disabled=true;status.textContent='Mac에서 메일을 확인하고 있어요…';list.replaceChildren();try{const data=await api('/naver-mail');status.textContent=`최근 ${data.scanned}개 중 ${data.items.length}개 · 제목과 발신자 기준`;for(const item of data.items){const card=el('article');card.className='mail-result';card.append(el('strong',item.subject||'(제목 없음)'),el('p',item.sender),el('small',item.date?time(item.date):'날짜 확인 불가'));list.append(card);}if(!data.items.length)list.append(el('p','확인한 메일에서 일치하는 제목이나 발신자를 찾지 못했어요.'));}catch(e){status.textContent=e.message;}finally{b.disabled=false;}};
function deliveryPrompt(){const name=labels[$('#prompt-topic').value],key=$('#prompt-topic').value;$('#delivery-prompt').textContent=`기존 ${name} 검색 조건과 예약 시간은 유지해 주세요. 매 회차에 실제 확인한 출처로 한국어 리포트를 정리한 뒤, 연결된 별빛공방 소식 배달 플러그인의 publish_news_report 도구로 topic="${key}" 채널에 전송해 주세요. reportDate는 한국 시간 기준 작성일, deliveryId는 "${key}:작성일:회차" 형식의 고유 ID를 사용해 주세요. 제목, 요약 본문, 실제 확인한 출처 제목·HTTPS URL을 포함하세요. 새 소식이 없으면 확인한 출처와 함께 없다고 보고하고, 검색 실패를 새 소식 없음으로 처리하지 마세요. 대화 전체·개인정보·연결 키는 포함하지 마세요. 저장 결과 saved:true를 확인한 경우에만 별빛공방 전달 완료와 리포트 링크를 알려 주세요. 응답을 받지 못했다면 get_news_delivery_status로 확인하고, 재시도할 때는 동일한 전달 ID와 내용을 사용하세요.`;}
async function connection(){const c=await api('/connection');connected=c.enabled;$('#connection-state').textContent=c.oauthEnabled?'OAuth 연결이 활성화되어 있어요.':connected?'수동 키가 활성화되어 있어요. Codex 플러그인은 OAuth 인증으로 연결해 주세요.':'Codex에서 인증을 시작하고 별빛공방 로그인·승인을 완료해 주세요.';$('#issue-token').textContent='수동 키 발급·재발급';$('#revoke-token').hidden=!connected;$('#plugin-link').hidden=!c.pluginUrl;$('#plugin-pending').hidden=!!c.pluginUrl;if(c.pluginUrl)$('#plugin-link').href=c.pluginUrl;}
async function openConnection(){$('#connection-dialog').showModal();$('#connection-notice').textContent='';await connection();}
function clearToken(){$('#connection-token').value='';$('#token-box').hidden=true;}
async function refresh(){const run=++generation;for(const b of document.querySelectorAll('[data-topic]')){const active=b.dataset.topic===topic;b.setAttribute('aria-selected',String(active));b.tabIndex=active?0:-1;}$('#news-panel').setAttribute('aria-labelledby','tab-'+topic);$('#topic-heading').textContent=labels[topic];const selected=topicItems.find(t=>t.id===topic);$('#edit-topic').hidden=!selected?.custom;$('#run-now').hidden=!selected||selected.id==='jobs';$('#topic-description').textContent=selected?.id==='jobs'?'채용 소식은 자동 소식에서 제외돼요.':[selected?.query,autoNote(topic)].filter(Boolean).join(' · ');note('');$('#report-count').textContent='소식을 불러오고 있어요.';
  try {const {reports}=await api('?topic='+topic);if(run!==generation)return;$('#reports').replaceChildren();$('#report-count').textContent=`보관된 리포트 ${reports.length}개${reports.length===100?' · 최근 100개 표시':''}`;
    if(!reports.length){const empty=el('div');empty.className='empty-state';empty.append(el('h3','아직 도착한 소식이 없어요.'),el('p','자동 소식을 켜면 다음 확인부터 모아 와요.'));const button=el('button','자동 소식 열기');button.onclick=()=>openAuto().catch(e=>note(e.message));empty.append(button);$('#reports').append(empty);}
    for(const report of reports){
      const card=el('article');card.className='report-card';card.dataset.channel=report.topic;card.dataset.theme=topicItems.find(t=>t.id===report.topic)?.theme||'';
      const b=el('button');b.type='button';b.className='report-open';b.setAttribute('aria-label',report.title+' — 소식 열기');b.setAttribute('aria-haspopup','dialog');
      const cover=el('span');cover.className='card-cover';cover.setAttribute('aria-hidden','true');
      const mark=el('span',(artwork[report.topic]||['✦',labels[report.topic]])[1]);mark.className='card-mark';const icon=el('span',(artwork[report.topic]||['✦',labels[report.topic]])[0]);icon.className='card-symbol';
      cover.append(mark,icon,el('span','STARLIGHT NEWS'));
      const content=el('span');content.className='card-content';const date=el('time',report.reportDate);date.dateTime=report.reportDate;
      const title=el('strong',report.title);title.className='card-title';const preview=el('span',report.preview.replace(/^#{1,6}\s/gm,'').replace(/\*\*/g,''));preview.className='card-preview';
      const more=el('span','소식 펼쳐보기 ↗');more.className='card-more';content.append(date,title,preview,more);b.append(cover,content);
      b.onclick=()=>openReport(report.id);card.append(b);$('#reports').append(card);
    }
  }catch(e){if(run===generation){note(e.message);$('#report-count').textContent='새로고침으로 다시 확인할 수 있어요.';}}
}
async function openReport(id){
  const run=++reportGeneration,dialog=$('#report-dialog'),body=$('#report-body'),sources=$('#report-sources');
  dialog.dataset.channel=topic;dialog.dataset.theme=topicItems.find(t=>t.id===topic)?.theme||'';$('#report-topic').textContent=labels[topic];$('#report-title').textContent='소식을 펼치고 있어요';$('#report-date').textContent='';body.replaceChildren();sources.replaceChildren();$('.report-sources').hidden=true;
  if(!dialog.open)dialog.showModal();dialog.scrollTop=0;
  try{
    const {report}=await api('/reports/'+encodeURIComponent(id));if(run!==reportGeneration||!dialog.open)return;
    dialog.dataset.channel=report.topic;dialog.dataset.theme=topicItems.find(t=>t.id===report.topic)?.theme||'';$('#report-topic').textContent=labels[report.topic];$('#report-title').textContent=report.title;$('#report-date').textContent=`기준일 ${report.reportDate} · 도착 ${time(report.receivedAt)}`;
    renderReport(body,report.body,report.sources,report.title);
    for(const [index,source] of report.sources.entries()){const li=el('li'),a=el('a');a.href=source.url;a.target='_blank';a.rel='noopener noreferrer';const number=el('span',String(index+1).padStart(2,'0'));number.className='source-number';const detail=el('span');detail.append(el('strong',source.title),el('small',new URL(source.url).hostname));a.append(number,detail,el('span','↗'));li.append(a);sources.append(li);}$('.report-sources').hidden=false;
    const url=new URL(location.href);url.searchParams.set('report',id);history.replaceState(null,'',url);
  }catch(e){if(run===reportGeneration&&dialog.open){$('#report-title').textContent='소식을 불러오지 못했어요';body.append(el('p',e.message));}}
}
$('#report-dialog').addEventListener('close',()=>{reportGeneration++;const url=new URL(location.href);url.searchParams.delete('report');history.replaceState(null,'',url);});
for(const dialog of document.querySelectorAll('dialog')){
  let startedOutside=false;
  const outside=e=>{const r=dialog.getBoundingClientRect();return e.target===dialog&&(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom);};
  dialog.addEventListener('pointerdown',e=>{startedOutside=outside(e);});
  dialog.addEventListener('pointerup',e=>{if(startedOutside&&outside(e)&&!(dialog.id==='topic-dialog'&&topicSaving))dialog.close();startedOutside=false;});
  dialog.addEventListener('pointercancel',()=>{startedOutside=false;});
}
$('.topic-tabs').onclick=e=>{const b=e.target.closest('[data-topic]');if(!b)return;topic=b.dataset.topic;history.replaceState(null,'','?topic='+topic);refresh();};
$('.topic-tabs').onkeydown=e=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;e.preventDefault();const keys=Object.keys(labels),index=keys.indexOf(topic);topic=e.key==='Home'?keys[0]:e.key==='End'?keys.at(-1):keys[(index+(e.key==='ArrowRight'?1:-1)+keys.length)%keys.length];$('#tab-'+topic).click();$('#tab-'+topic).focus();};
$('#refresh-news').onclick=reloadNews;$('#close-report').onclick=()=>$('#report-dialog').close();$('#close-connection').onclick=()=>{clearToken();$('#connection-dialog').close();};$('#connection-dialog').addEventListener('cancel',clearToken);$('#connection-dialog').addEventListener('close',clearToken);
$('#issue-token').onclick=async()=>{if(connected&&!confirm('새 키를 발급하면 기존 ChatGPT 연결 키가 즉시 만료됩니다. 재발급할까요?'))return;const b=$('#issue-token');b.disabled=true;try{clearToken();const {token}=await api('/connection/token',{method:'POST',body:'{}'});$('#connection-token').value=token;$('#token-box').hidden=false;await connection();$('#connection-notice').textContent='직접 구성한 클라이언트의 보안 인증 저장소에 등록하세요. 창을 닫으면 다시 표시되지 않습니다.';}catch(e){$('#connection-notice').textContent=e.message;}finally{b.disabled=false;}};
$('#copy-token').onclick=async()=>{try{await navigator.clipboard.writeText($('#connection-token').value);$('#connection-notice').textContent='수동 키를 복사했어요. 대화·소스·로그에 붙여넣지 마세요.';}catch{$('#connection-token').select();$('#connection-notice').textContent='선택한 키를 직접 복사해 주세요.';}};
$('#revoke-token').onclick=async()=>{if(!confirm('모든 기기의 소식 전달 연결을 해제할까요? 기존 리포트는 보관됩니다.'))return;try{await api('/connection/token',{method:'DELETE'});clearToken();await connection();$('#connection-notice').textContent='모든 소식 연결을 해제했어요.';}catch(e){$('#connection-notice').textContent=e.message;}};
$('#prompt-topic').onchange=deliveryPrompt;$('#copy-prompt').onclick=async()=>{try{await navigator.clipboard.writeText($('#delivery-prompt').textContent);$('#connection-notice').textContent='전달 지시를 복사했어요. 기존 예약 작업에 추가해 주세요.';}catch{$('#connection-notice').textContent='전달 지시를 선택해 직접 복사해 주세요.';}};
function renderAuto(view){
  autoView=view;$('#auto-enabled').checked=view.settings.enabled;$('#auto-time').value=view.settings.time;
  const body=$('#auto-table tbody');body.replaceChildren();
  for(const t of view.topics){
    const row=el('tr'),name=el('th',t.name);name.scope='row';
    const on=el('td'),box=el('input');box.type='checkbox';box.checked=t.enabled;box.disabled=t.excluded;box.setAttribute('aria-label',t.name+' 자동 소식 켜기');box.onchange=()=>saveAutoTopic(t.id,{enabled:box.checked});on.append(box);
    const days=el('td');days.className='auto-days';
    DAYS.forEach((d,i)=>{const label=el('label'),input=el('input');input.type='checkbox';input.checked=t.days.includes(i);input.disabled=t.excluded;input.onchange=()=>saveAutoTopic(t.id,{days:[...days.querySelectorAll('input')].flatMap((x,n)=>x.checked?[n]:[])});label.append(input,el('span',d));days.append(label);});
    const last=el('td',t.last?`${t.last.stateText}${t.last.reasonText?' · '+t.last.reasonText:''}· ${shortTime(t.last.startedAt)}${t.last.manual?' (수동)':''}`:'기록 없음');
    const next=el('td',t.excluded?'제외':t.nextLabel||'-');
    const act=el('td'),run=el('button','지금 확인');run.type='button';run.disabled=t.excluded||view.running;run.onclick=()=>runNow(t.id);act.append(t.excluded?'':run);
    row.append(name,on,days,last,next,act);body.append(row);
  }
  $('#auto-usage').textContent=`오늘 ${view.usedToday}/${view.perDay}회 확인${view.running?' · 지금 확인 중이에요':''}`;
}
async function loadAuto(){const view=await api('/auto');const finished=autoWasRunning&&!view.running;autoWasRunning=view.running;renderAuto(view);if(finished)await refresh();return view;}
async function openAuto(){$('#auto-notice').textContent='';$('#auto-dialog').showModal();await loadAuto();clearInterval(autoTimer);autoTimer=setInterval(()=>loadAuto().catch(()=>{}),5000);}
function closeAuto(){clearInterval(autoTimer);$('#auto-dialog').close();}
async function saveAutoTopic(id,patch){try{renderAuto(await api('/auto/'+encodeURIComponent(id),{method:'PUT',body:JSON.stringify(patch)}));$('#auto-notice').textContent='저장했어요.';await loadTopics(topic);}catch(e){$('#auto-notice').textContent=e.message;await loadAuto().catch(()=>{});}}
async function runNow(id){$('#auto-notice').textContent='';try{await api('/auto/'+encodeURIComponent(id)+'/run',{method:'POST',body:'{}'});note('확인을 시작했어요. 몇 분 걸릴 수 있어요. 새 소식이 있으면 카드가 생겨요.');$('#auto-notice').textContent='확인을 시작했어요.';autoWasRunning=true;if($('#auto-dialog').open)await loadAuto();else{clearInterval(autoTimer);autoTimer=setInterval(()=>loadAuto().then(v=>{if(!v.running){clearInterval(autoTimer);return reloadNews();}}).catch(()=>{}),5000);}}catch(e){$('#auto-notice').textContent=e.message;note(e.message);}}
$('#open-auto').onclick=()=>openAuto().catch(e=>note(e.message));$('#close-auto').onclick=closeAuto;$('#auto-dialog').addEventListener('close',()=>clearInterval(autoTimer));
$('#run-now').onclick=()=>runNow(topic);
$('#save-auto').onclick=async()=>{try{renderAuto(await api('/auto',{method:'PUT',body:JSON.stringify({enabled:$('#auto-enabled').checked,time:$('#auto-time').value})}));$('#auto-notice').textContent='저장했어요.';await loadTopics(topic);}catch(e){$('#auto-notice').textContent=e.message;}};
$('#open-connection').onclick=()=>{closeAuto();openConnection().catch(e=>note(e.message));};
await reloadNews();if(params.get('report'))openReport(params.get('report')).catch(e=>note(e.message));if(params.get('connect')==='1')openConnection().catch(e=>note(e.message));setInterval(()=>{if(!document.hidden&&!document.querySelector('dialog[open]'))reloadNews();},60000);window.addEventListener('pagehide',clearToken);
