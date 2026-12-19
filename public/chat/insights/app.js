import { renderBlocks, renderSources } from '/shared/insight-blocks.js';
const $ = s => document.querySelector(s);
const el = (tag, text, cls) => { const n = document.createElement(tag); if (text !== undefined) n.textContent = text; if (cls) n.className = cls; return n; };
const api = async (path, options = {}) => {
  const r = await fetch('/api/chat/insights' + path, { ...options, headers: { 'Content-Type': 'application/json', ...options.headers }, cache: 'no-store' });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Error(data.error || '요청을 처리하지 못했어요.');
  return data;
};
const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body || {}) });
const time = v => v ? new Date(v).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' }) : '';
const STATE = { queued: '대기', researching: '자료 찾는 중', outlining: '개요 쓰는 중', drafting: '글 쓰는 중', checking: '검사 중', reviewing: '대조 검수 중', stored: '승인 대기', held: '멈춤', failed: '실패', withdrawn: '거둠', published: '공개됨' };
const REASON = { search_unavailable: '검색 연결 실패', too_few_sources: '자료 부족', no_thesis: '쓸 거리 없음', model_error: '모델 오류', busy: '대화에 밀림', timeout: '시간 초과', interrupted: '재시작으로 끊김', check_failed: '검사 미통과', review_unparsable: '검수 답 못 읽음', approval_hold: '보류함', approval_expired: '승인 만료', leak_queries: '안전한 검색어 없음', review_queue_full: '검토 대기 가득', no_news: '새 소식 적음' };
const DAYS = ['일', '월', '화', '수', '목', '금', '토'];
const OUTCOME = { skipped_limit: '하루 한도라 쉼', skipped_reviews: '검토 대기가 가득해 쉼', skipped_leak: '주제에 금지어가 있어 쉼', skipped_no_topic: '켜진 주제가 없어 쉼', skipped_news: '새 소식이 없어 쉬었어요', missed: '시각을 놓침(서버가 꺼져 있었어요)', missed_busy: '앞 작업이 길어져 유예 시간을 넘겨 건너뜀', busy: '앞 작업이 끝나기를 기다리는 중' };
/** One line of numbers under a failed job that found too little (spec §14.3, failure record). */
function findingsText(f) {
  if (!f) return '';
  const head = `찾은 자료 ${f.pages} · 원문 ${f.originals}`;
  if (f.fresh === undefined) return head;
  const x = f.excluded || {}, skipped = [['topic', '이 주제 지난 글'], ['other', '다른 주제'], ['dup', '중복'], ['old', '오래됨']].filter(([k]) => x[k]).map(([k, label]) => `${label} ${x[k]}`);
  return `${head} · 새 ${f.fresh}(날짜 있는 ${f.dated}) / 필요 ${f.need?.minNew}(${f.need?.minDated})${skipped.length ? ' · 제외: ' + skipped.join(' · ') : ''}`;
}
const SUGGEST_OUTCOME = { made: '제안함', none: '제안할 만한 것 없음', rejected: '비슷한 주제라 버림', no_room: '제안 한도', no_material: '재료 없음', off: '꺼져 있음', missed: '놓침', error: '오류' };
const slotText = iso => iso ? new Date(iso).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }) : '';
let tab = 'jobs', refreshTimer = null;

const pill = (text, kind = '') => el('span', text, `ins-pill ${kind}`);
function note(message) { $('#job-notice').textContent = message; }
async function guarded(button, work) {
  button.disabled = true;
  try { await work(); } catch (error) { alert(error.message); } finally { button.disabled = false; }
}

async function renderJobs(panel) {
  const { jobs } = await api('/jobs');
  if (!jobs.length) panel.append(el('p', '아직 작업이 없어요.', 'muted'));
  for (const job of jobs) {
    const card = el('div', undefined, 'ins-item'), info = el('div');
    info.append(el('h3', `#${job.code} ${job.topicText}`), job.trigger === 'schedule' ? pill('자동') : el('span'), pill(STATE[job.state] || job.state, ['failed', 'held'].includes(job.state) ? 'bad' : job.state === 'published' ? 'ok' : ''), el('span', `${time(job.updatedAt)}${job.failure ? ' · ' + (REASON[job.failure] || job.failure) : ''}`, 'muted'));
    if (job.findings) info.append(el('p', findingsText(job.findings), 'muted'));
    const actions = el('div', undefined, 'ins-row');
    if (['held', 'stored'].includes(job.state) && job.redrafts < 2) { const b = el('button', '다시 쓰기'); b.onclick = () => guarded(b, async () => { const memo = prompt('다시 쓸 때 반영할 메모(선택)', ''); if (memo === null) return; await post(`/jobs/${job.id}/redraft`, { note: memo }); await show(); }); actions.append(b); }
    if (!['published', 'withdrawn'].includes(job.state)) { const b = el('button', '거두기', 'danger'); b.onclick = () => guarded(b, async () => { if (!confirm('이 작업을 거둘까요?')) return; await post(`/jobs/${job.id}/withdraw`); await show(); }); actions.append(b); }
    card.append(info, actions); panel.append(card);
  }
  if (jobs.some(j => ['queued', 'researching', 'outlining', 'drafting', 'checking', 'reviewing'].includes(j.state))) refreshTimer = setTimeout(() => { if (tab === 'jobs' && !$('#list-view').hidden) show().catch(() => {}); }, 15000);
}
async function renderPosts(panel, status) {
  const { posts } = await api('/posts?status=' + status);
  if (!posts.length) panel.append(el('p', '글이 없어요.', 'muted'));
  for (const p of posts) {
    const card = el('div', undefined, 'ins-item'), info = el('div'), link = el('a', p.title);
    link.href = '/chat/insights/' + p.id; const h = el('h3'); h.append(link);
    info.append(h, el('p', p.summary, 'muted'), pill(p.topic), pill(p.visibility === 'members' ? '로그인 계정만' : '전체 공개'), pill(p.approvalStatus ? '승인 요청 ' + p.approvalStatus : '요청 없음', p.approvalStatus === 'sent' ? 'warn' : ''), el('span', time(p.publishedAt || p.updatedAt), 'muted'));
    card.append(info); panel.append(card);
  }
}
function lastText(schedule) {
  if (!schedule.lastOutcome) return '아직 없어요';
  const o = schedule.lastOutcome, j = schedule.lastJob;
  const result = o.startsWith('queued:') ? (j ? (j.failure ? (REASON[j.failure] || j.failure) : STATE[j.state] || j.state) : '접수함') : (o === 'skipped_news' && schedule.attempts ? `새 소식이 없어 쉬었어요(주제 ${schedule.attempts}개 시도)` : OUTCOME[o]) || o;
  return `${time(schedule.lastAt)} · ${result}`;
}
function scheduleCard(schedule) {
  const card = el('div', undefined, 'ins-card'), on = Object.assign(el('input'), { type: 'checkbox', checked: schedule.enabled });
  const clocks = [0, 1, 2].map(i => Object.assign(el('input'), { type: 'time', value: schedule.times[i] || '', required: i === 0 }));
  const days = el('div', undefined, 'ins-row'), boxes = DAYS.map((name, d) => { const b = Object.assign(el('input'), { type: 'checkbox', checked: schedule.days.includes(d) }), label = el('label', undefined, 'ins-day'); label.append(b, document.createTextNode(name)); days.append(label); return b; });
  const limit = el('select'); for (const n of [1, 2, 3]) limit.append(Object.assign(el('option', `${n}편`), { value: String(n), selected: n === schedule.perDay }));
  const auto = Object.assign(el('input'), { type: 'checkbox', checked: schedule.autoRegister });
  const daily = Object.assign(el('input'), { type: 'checkbox', checked: schedule.suggestDaily }), dailyLabel = el('label', undefined, 'ins-day');
  const index = Object.assign(el('input'), { type: 'checkbox', checked: schedule.indexAllowed }), indexLabel = el('label', undefined, 'ins-day');
  indexLabel.append(index, document.createTextNode('검색 엔진 색인 허용 (기본 꺼짐)'));
  const save = el('button', '저장', 'primary'), onLabel = el('label', undefined, 'ins-day'), autoLabel = el('label', undefined, 'ins-day');
  onLabel.append(on, document.createTextNode('자동 실행 켜기')); autoLabel.append(auto, document.createTextNode('스텔라가 제안한 새 주제를 자동으로 등록')); dailyLabel.append(daily, document.createTextNode('매일 주제 제안 (아침 7시 30분, 최근 자료로 한 번)'));
  save.onclick = () => guarded(save, async () => {
    const picked = boxes.flatMap((b, d) => b.checked ? [d] : []), times = clocks.map(c => c.value).filter(Boolean);
    if (picked.length < 1) throw Error('요일을 하나 이상 고르세요.');
    await api('/schedule', { method: 'PUT', body: JSON.stringify({ enabled: on.checked, days: picked, times, perDay: Number(limit.value), autoRegister: auto.checked, indexAllowed: index.checked, suggestDaily: daily.checked }) }); await show();
  });
  const times = el('div', undefined, 'ins-row'); times.append(...clocks);
  card.append(el('h3', '자동 실행'), onLabel, el('label', '요일'), days, el('label', '시각 (한국 시간, 하루 최대 3번, 90분 이상 띄우기)'), times, el('label', '하루 글 한도 (자동·수동 합쳐서)'), limit, el('p'), autoLabel, el('p', '켜 두면 글이 끝난 뒤 스텔라가 뽑은 새 주제가 바로 «켜짐»으로 등록돼요(켜진 주제 20개까지, 하루 2개까지). 싫은 주제는 아래에서 끄거나 지우세요. 끄면 예전처럼 텔레그램 버튼으로 물어요.', 'muted'), el('p'), dailyLabel, el('p', `마지막 제안: ${schedule.lastSuggestOutcome ? `${slotText(schedule.lastSuggestSlot)} · ${SUGGEST_OUTCOME[schedule.lastSuggestOutcome] || schedule.lastSuggestOutcome}${schedule.lastSuggestName ? ` «${schedule.lastSuggestName}»` : ''}` : '아직 없어요'}`, 'muted'), el('p'), indexLabel, el('p', '켜면 /insights/ 의 robots 규칙과 메타 태그가 검색 허용으로 바뀌고, 사이트맵 주소(/insights/sitemap.xml)가 robots.txt에 실려요. 꺼져 있어도 RSS(/insights/rss.xml)와 사이트맵 파일은 열려 있어요.', 'muted'), el('p'), save,
    el('p', schedule.enabled ? `다음 실행: ${slotText(schedule.next)}${schedule.nextTopic ? ` · 주제 «${schedule.nextTopic}»` : ' · 켜진 주제가 없어요'}` : '꺼져 있어요. 켜기 전에는 아무것도 돌지 않아요.', 'muted'), el('p', `마지막: ${lastText(schedule)}`, 'muted'));
  return card;
}
const SUGGESTION = { pending: '대기', sending: '대기', sent: '대기', send_failed: '대기', registered: '등록함', auto_registered: '자동 등록', dismissed: '넘김', expired: '만료' };
function suggestionRows(suggestions) {
  const card = el('div', undefined, 'ins-card');
  card.append(el('h3', '제안된 주제'));
  if (!suggestions.length) card.append(el('p', '아직 제안이 없어요. 글이 검토본까지 가면 스텔라가 새 주제를 하나 뽑을 수 있어요.', 'muted'));
  for (const s of suggestions) {
    const open = SUGGESTION[s.status] === '대기', row = el('div', undefined, 'ins-item'), info = el('div');
    info.append(el('h3', s.name), el('p', s.direction, 'muted'), pill(SUGGESTION[s.status] || s.status, open ? 'warn' : ['registered', 'auto_registered'].includes(s.status) ? 'ok' : ''), el('span', open ? `${time(s.expiresAt)}까지` : time(s.decidedAt), 'muted'));
    row.append(info);
    if (open) {
      const actions = el('div', undefined, 'ins-row'), register = el('button', '등록'), dismiss = el('button', '넘기기');
      register.onclick = () => guarded(register, async () => { await post(`/suggestions/${s.id}/register`); await show(); });
      dismiss.onclick = () => guarded(dismiss, async () => { await post(`/suggestions/${s.id}/dismiss`); await show(); });
      actions.append(register, dismiss); row.append(actions);
    }
    card.append(row);
  }
  return card;
}
async function renderTopics(panel) {
  const [{ topics }, { schedule }, { suggestions }] = await Promise.all([api('/topics'), api('/schedule'), api('/suggestions')]);
  panel.append(scheduleCard(schedule), suggestionRows(suggestions), el('h3', '주제 (다음 차례 순)'));
  const form = el('form', undefined, 'ins-card');
  form.append(el('label', '주제 추가'), Object.assign(el('input'), { id: 'topic-name', placeholder: '이름 (40자 이내)', maxLength: 40, required: true }), el('label', '방향 (선택)'), Object.assign(el('input'), { id: 'topic-direction', placeholder: '어떤 관점으로 쓸지', maxLength: 300 }), el('label', '제외어 (쉼표로 구분, 선택)'), Object.assign(el('input'), { id: 'topic-exclude' }));
  const add = el('button', '주제 추가', 'primary'); add.type = 'submit'; form.append(el('p'), add);
  form.onsubmit = e => { e.preventDefault(); guarded(add, async () => { await post('/topics', { name: $('#topic-name').value, direction: $('#topic-direction').value, exclude: $('#topic-exclude').value.split(',').map(s => s.trim()).filter(Boolean) }); await show(); }); };
  panel.append(form);
  for (const t of topics) {
    const card = el('div', undefined, 'ins-item'), info = el('div'); const lj = t.lastJob; info.append(el('h3', `${t.nextUp ? t.nextUp + '번째 · ' : ''}${t.id}. ${t.name}`), el('p', t.direction || '방향 없음', 'muted'), pill(t.enabled ? '켜짐' : '꺼짐', t.enabled ? 'ok' : ''), el('span', `마지막 ${t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric' }) : '—'}${lj ? ' · 최근 결과 ' + (lj.failure ? (REASON[lj.failure] || lj.failure) : STATE[lj.state] || lj.state) : ''}`, 'muted'));
    const actions = el('div', undefined, 'ins-row'), now = el('button', '지금 쓰기'), edit = el('button', '고치기'), toggle = el('button', t.enabled ? '끄기' : '켜기'), remove = el('button', '지우기');
    remove.onclick = () => guarded(remove, async () => { if (!confirm(`«${t.name}» 주제를 지울까요? 이미 쓴 글은 그대로 남아요.`)) return; await api('/topics/' + t.id, { method: 'DELETE' }); await show(); });
    edit.onclick = () => guarded(edit, async () => { const direction = prompt('방향 (300자 이내)', t.direction); if (direction === null) return; const exclude = prompt('제외어 (쉼표로 구분)', t.exclude.join(', ')); if (exclude === null) return; await api('/topics/' + t.id, { method: 'PATCH', body: JSON.stringify({ direction, exclude: exclude.split(',').map(x => x.trim()).filter(Boolean) }) }); await show(); });
    now.onclick = () => guarded(now, async () => { await post('/jobs', { topicId: t.id, requestId: crypto.randomUUID() }); tab = 'jobs'; await show(); });
    toggle.onclick = () => guarded(toggle, async () => { await api('/topics/' + t.id, { method: 'PATCH', body: JSON.stringify({ enabled: !t.enabled }) }); await show(); });
    actions.append(now, edit, toggle, remove); card.append(info, actions); panel.append(card);
  }
  const { base, terms } = await api('/blocklist'), box = el('div', undefined, 'ins-card'), area = el('textarea');
  area.style.minHeight = '110px'; area.value = terms.join('\n');
  const save = el('button', '금지어 저장'); save.onclick = () => guarded(save, async () => { await api('/blocklist', { method: 'PUT', body: JSON.stringify({ terms: area.value.split('\n').map(s => s.trim()).filter(Boolean) }) }); alert('저장했어요.'); });
  box.append(el('label', '추가 금지어 (한 줄에 하나)'), el('p', '기본 금지어는 코드에 들어 있어요: ' + base.join(', '), 'muted'), area, el('p'), save);
  const sync = el('button', '버튼 켜기');
  sync.onclick = () => guarded(sync, async () => { const r = await post('/webhook/sync'); alert(r.changed ? '니지카 웹훅에 승인 버튼을 켰어요.' : '이미 켜져 있어요.'); });
  box.append(el('label', '니지카 승인 버튼'), el('p', '텔레그램 웹훅이 버튼 누름을 받도록 한 번 맞춰요. 주소·비밀·짝짓기는 그대로예요.', 'muted'), sync);
  panel.append(box);
}

async function show() {
  clearTimeout(refreshTimer);
  for (const b of document.querySelectorAll('[data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
  const panel = $('#panel'); panel.replaceChildren();
  try { if (tab === 'jobs') await renderJobs(panel); else if (tab === 'topics') await renderTopics(panel); else await renderPosts(panel, tab); }
  catch (error) { panel.append(el('p', error.message, 'muted')); }
}

async function detail(id) {
  $('#list-view').hidden = true; const view = $('#detail-view'); view.hidden = false; view.replaceChildren();
  let p;
  try { p = (await api('/posts/' + id)).post; } catch (error) { view.append(el('p', error.message)); return; }
  const back = el('a', '← 목록'); back.href = '/chat/insights/';
  const head = el('div', undefined, 'ins-card'); head.append(el('h2', p.title), el('p', p.summary, 'muted'), pill(p.status, p.status === 'published' ? 'ok' : 'warn'), pill(`r${p.revision}`), p.approval ? pill('승인 요청 ' + p.approval.status) : el('span'));
  const article = el('article', undefined, 'insight-article ins-card'); article.append(renderBlocks(p.blocks), el('h3', '출처'), renderSources(p.sources));
  const warnings = p.job?.checks?.warnings || [], caution = el('div', undefined, 'ins-card');
  if (warnings.length) { caution.append(el('h3', '주의 사항'), el('p', '막을 만한 문제는 아니라서 검토본으로 올렸어요. 승인 전에 확인해 주세요.', 'muted')); for (const w of warnings) caution.append(el('p', w)); }
  const checks = el('div', undefined, 'ins-card'); checks.append(el('h3', '검사·검수'));
  const list = el('div', undefined, 'ins-checks');
  for (const r of p.job?.checks?.results || []) list.append(el('span', `${r.level === 'pass' ? '통과' : r.level === 'warn' ? '경고' : '실패'} · ${r.code}${r.detail ? ' — ' + r.detail : ''}`));
  if (p.job?.review) list.append(el('span', `대조 검수 ${p.job.review.verdict} (문단 ${p.job.review.paragraphs}개, 지적 ${p.job.review.problems.length}건)`));
  checks.append(list);
  const actions = el('div', undefined, 'ins-actions');
  const act = (label, kind, run) => { const b = el('button', label, kind); b.onclick = () => guarded(b, async () => { await run(); await detail(id); }); actions.append(b); };
  if (['review', 'unpublished'].includes(p.status)) act('승인 요청 다시 보내기', '', () => post(`/posts/${id}/request-approval`));
  if (p.status === 'published') act('내리기', 'danger', async () => { const reason = prompt('내리는 이유(200자 이내)'); if (reason) await post(`/posts/${id}/unpublish`, { reason }); });
  if (p.status === 'unpublished') act('다시 공개', '', () => post(`/posts/${id}/republish`));
  if (p.job && ['held', 'stored'].includes(p.job.state) && p.job.redrafts < 2) act('다시 쓰기', '', async () => { const memo = prompt('반영할 메모(선택)', ''); if (memo !== null) await post(`/jobs/${p.job.id}/redraft`, { note: memo }); });
  if (p.job && !['published', 'withdrawn'].includes(p.job.state)) act('거두기', 'danger', async () => { if (confirm('이 글을 거둘까요?')) await post(`/jobs/${p.job.id}/withdraw`); });
  const edit = el('form', undefined, 'ins-card'), title = Object.assign(el('input'), { value: p.title, maxLength: 80 }), summary = Object.assign(el('input'), { value: p.summary, maxLength: 300 }), body = Object.assign(el('textarea'), { value: p.body }), tags = Object.assign(el('input'), { value: p.tags.join(', ') });
  const vis = el('select'); for (const [v, t] of [['public', '전체 공개'], ['members', '로그인 계정만']]) { const o = el('option', t); o.value = v; vis.append(o); } vis.value = p.visibility;
  const save = el('button', '고쳐 저장', 'primary'); save.type = 'submit';
  edit.append(el('h3', '고치기'), el('label', '제목'), title, el('label', '요약'), summary, el('label', '본문'), body, el('label', '태그 (쉼표)'), tags, el('label', '공개 범위'), vis, el('p', p.status === 'review' ? '고치면 열려 있던 승인 요청은 무효가 되고 새 요청이 나가요.' : '공개 중인 글은 먼저 내린 뒤 고칠 수 있어요. 고친 뒤에는 새 승인이 있어야 다시 공개돼요.', 'muted'), save);
  if (p.status === 'published') for (const n of edit.querySelectorAll('input,textarea,select,button')) n.disabled = true;
  edit.onsubmit = e => { e.preventDefault(); guarded(save, async () => { await api('/posts/' + id, { method: 'PUT', body: JSON.stringify({ expectedRevision: p.revision, title: title.value, summary: summary.value, body: body.value, tags: tags.value.split(',').map(s => s.trim()).filter(Boolean), visibility: vis.value }) }); await detail(id); }); };
  view.append(back, head, ...(warnings.length ? [caution] : []), actions, article, checks, edit);
}

for (const b of document.querySelectorAll('[data-tab]')) b.onclick = () => { tab = b.dataset.tab; show(); };
$('#new-job').onsubmit = async e => {
  e.preventDefault(); const button = e.submitter; button.disabled = true;
  try { const r = await post('/jobs', { topicText: $('#job-topic').value.trim(), requestId: crypto.randomUUID() }); note(`작업 #${r.job.code}를 시작했어요.`); $('#job-topic').value = ''; tab = 'jobs'; await show(); }
  catch (error) { note(error.message); } finally { button.disabled = false; }
};
const match = /^\/chat\/insights\/([a-f0-9-]{36})$/.exec(location.pathname);
if (match) detail(match[1]); else show();
