import '/pwa/register.js';

const section = document.body.dataset.section || 'home';
const top = document.createElement('header'); top.className = 'global-header';
top.innerHTML = `<a class="global-brand" href="/"><span class="brand-monogram" aria-hidden="true"><img src="/pwa/starlight-mark.png" alt="" width="192" height="192"></span><span><span data-site-name>별빛공방</span><small>개인 작업실</small></span></a><nav class="global-tabs" aria-label="주 영역"><a href="/" data-section-tab="home">홈</a><a href="/chat/" data-section-tab="chat">AI 대화</a><a href="/study/" data-section-tab="study">학습</a><a href="/chat/news/" data-section-tab="news" hidden>소식</a><a href="/chat/insights/" data-section-tab="insights" hidden>인사이트</a><a href="/admin/" data-section-tab="manage" hidden>관리</a></nav><div class="account-summary" aria-label="현재 계정"><span class="account-identity" role="status">계정 확인 중</span><button class="keep-login" type="button" hidden>로그인 유지</button><a class="account-entry" href="/app/" hidden>로그인</a></div>`;
document.body.prepend(top);
// Re-selecting home should not reload every module, image and session lookup.
// Keep ordinary navigation (including query/hash cleanup and modified clicks).
top.querySelector('.global-brand').addEventListener('click', event => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (location.pathname !== '/' || location.search || location.hash) return;
  event.preventDefault();
  window.scrollTo({ top: 0, behavior: 'instant' });
});
top.querySelector(`[data-section-tab="${section === 'chat-access' ? 'chat' : section}"]`)?.setAttribute('aria-current', 'page');
fetch('/api/portfolio/public').then(response => response.ok ? response.json() : null).then(data => {
  if (typeof data?.profile?.name === 'string') top.querySelector('[data-site-name]').textContent = data.profile.name;
}).catch(() => {});
const isEditor = location.pathname.startsWith('/admin') && !location.pathname.startsWith('/admin/system');
const isManagement = /^\/(?:admin|accounts|app)(?:\/|$)/.test(location.pathname);
const isPrivate = /^\/(?:app|accounts|admin|chat|study)(?:\/|$)/.test(location.pathname) || section === 'chat' || section === 'study';
let sidebar;
function homeMenu(user) {
  if (section !== 'home') return;
  if (!sidebar) { sidebar = document.createElement('aside'); sidebar.className = 'section-sidebar'; document.body.insertBefore(sidebar, top.nextSibling); }
  sidebar.replaceChildren();
  const managing = isManagement && user?.isAdmin;
  const title = document.createElement('p'); title.className = 'sidebar-heading'; title.textContent = managing ? '관리' : '홈';
  const nav = document.createElement('nav'); nav.setAttribute('aria-label', managing ? '관리 하위 메뉴' : '홈 하위 메뉴');
  const querySection = new URLSearchParams(location.search).get('section');
  const selected = ['profile', 'projects', 'resume'].includes(querySection) ? querySection : 'profile';
  const menus = managing ? [['앱 설치·알림', '/app/'], ['콘텐츠 편집', '/admin/'], ['계정 관리', '/accounts/'], ['사이트 업데이트', '/admin/system/']] : [['소개', '/'], ['포트폴리오', '/portfolio/'], ['이력서', '/resume/']];
  if (managing && isEditor) menus.splice(2,0,['소개 편집', '/admin/?section=profile'], ['포트폴리오 편집', '/admin/?section=projects'], ['이력서 편집', '/admin/?section=resume']);
  for (const [label, href] of menus) {
    const anchor = document.createElement('a'); anchor.href = href; anchor.textContent = label;
    const active = isEditor && href.includes('?section=') ? href.includes(`section=${selected}`) : href === location.pathname || (href === '/portfolio/' && (location.pathname.startsWith('/projects/') || location.pathname.startsWith('/play/')));
    if (active) anchor.setAttribute('aria-current', 'page'); nav.append(anchor);
  }
  const note = document.createElement('p'); note.className = 'sidebar-bottom'; note.textContent = isEditor ? '변경한 내용은 저장 후 반영됩니다.' : '작은 시도와 꾸준한 기록.';
  sidebar.append(title, nav, note);
}
function applyUser(user) {
  const newsTab=top.querySelector('[data-section-tab="news"]');if(newsTab)newsTab.hidden=user?.id!=='owner';const insightTab=top.querySelector('[data-section-tab="insights"]');if(insightTab)insightTab.hidden=user?.id!=='owner';
  const manageTab=top.querySelector('[data-section-tab="manage"]');if(manageTab)manageTab.hidden=!user?.isAdmin;
  if (user?.isAdmin && isManagement) { top.querySelector('[data-section-tab="home"]')?.removeAttribute('aria-current'); manageTab?.setAttribute('aria-current','page'); }
  document.body.dataset.accountRole = user?.isAdmin ? 'admin' : user ? 'member' : 'guest';
  document.body.dataset.accountStudy = String(Boolean(user?.isAdmin || user?.permissions?.includes('study')));
  document.body.dataset.accountChat = String(Boolean(user?.isAdmin || user?.permissions?.includes('chat')));
  const identity = top.querySelector('.account-identity'), entry = top.querySelector('.account-entry');
  if (user) {
    const permissions = user.isAdmin ? '관리자' : [user.permissions?.includes('study') && '학습', user.permissions?.includes('chat') && 'AI 대화', user.permissions?.includes('play') && '비공개 게임'].filter(Boolean).join(' · ') || '권한 없음';
    identity.textContent = `${user.username} · ${permissions}`; identity.title = `${user.username} · ${permissions}`; entry.hidden = true;
    const keep=top.querySelector('.keep-login');keep.hidden=false;keep.disabled=true;keep.title='이 브라우저에서 30일 동안 로그인 유지';
    fetch('/api/portfolio/session',{credentials:'same-origin',cache:'no-store'}).then(r=>r.ok?r.json():null).then(data=>{keep.dataset.kept=String(Boolean(data?.loginKept));keep.textContent=data?.loginKept?'유지 해제':'로그인 유지';}).catch(()=>{}).finally(()=>{keep.disabled=false;});
  } else { identity.textContent = '공개 페이지'; entry.hidden = false; top.querySelector('.keep-login').hidden=true; }
  homeMenu(user);
  window.dispatchEvent(new CustomEvent('starlight:session', { detail: { user } }));
}
top.querySelector('.keep-login').addEventListener('click',async event=>{
  const button=event.currentTarget,kept=button.dataset.kept==='true';button.disabled=true;
  try{const response=await fetch('/api/portfolio/login-session',{method:kept?'DELETE':'POST',credentials:'same-origin'});if(!response.ok)throw Error();const result=await response.json();button.dataset.kept=String(result.loginKept);button.textContent=result.loginKept?'유지 해제':'로그인 유지';button.title=result.loginKept?'이 브라우저의 로그인 유지를 해제':'이 브라우저에서 30일 동안 로그인 유지';}
  catch{button.title='설정을 저장하지 못했어요. 다시 시도해 주세요.';button.textContent='다시 시도';}finally{button.disabled=false;}
});
homeMenu(null);
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), 10000);
const sessionAreas = { portfolio: '/api/portfolio/session', study: '/api/session', chat: '/api/chat/session' };
const sessionHintKey = 'starlight.session-area';
function rememberArea(area) {
  try { if (area) sessionStorage.setItem(sessionHintKey, area); else sessionStorage.removeItem(sessionHintKey); } catch { /* Browser storage is optional. Authorization always comes from a server. */ }
}
function rememberedArea() {
  try { const area = sessionStorage.getItem(sessionHintKey); return Object.hasOwn(sessionAreas, area) ? area : null; } catch { return null; }
}
async function sessionUser(path, signal = controller.signal) {
  let response;
  for(let attempt=0;attempt<3;attempt++) {
    response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', signal });
    if(response.status!==429||attempt===2)break;
    await new Promise(resolve=>setTimeout(resolve,700*(attempt+1)));
    if(signal.aborted)throw new Error('계정 확인 중단');
  }
  if (!response.ok) throw new Error('계정 확인 실패');
  const data = await response.json(); return data.user || null;
}
async function publicSession() {
  const hint = rememberedArea();
  const areas = [...(hint ? [hint] : []), ...Object.keys(sessionAreas).filter(area => area !== hint)];
  // Start every optional lookup together, but prefer the last server that recognized
  // the account. Each has a short deadline so a hung preferred service cannot hide it.
  const pending = areas.map(area => {
    const local = new AbortController(), abort = () => local.abort();
    controller.signal.addEventListener('abort', abort, { once: true });
    if (controller.signal.aborted) abort();
    const timeout = setTimeout(abort, 2500);
    return sessionUser(sessionAreas[area], local.signal).catch(() => null).finally(() => {
      clearTimeout(timeout); controller.signal.removeEventListener('abort', abort);
    });
  });
  for (let index = 0; index < areas.length; index++) {
    const user = await pending[index];
    if (user) { rememberArea(areas[index]); return user; }
  }
  rememberArea(null); return null;
}
async function resolveSession() {
  if (section === 'chat-access') return publicSession();
  if (!isPrivate) return publicSession();
  const area = section === 'study' ? 'study' : ['chat','news','insights'].includes(section) ? 'chat' : 'portfolio';
  const user = await sessionUser(area === 'study' ? '/api/me' : area === 'chat' ? '/api/chat/me' : '/api/portfolio/me');
  if (user) rememberArea(area);
  return user;
}
resolveSession().then(applyUser).catch(() => {
    applyUser(null);
    top.querySelector('.account-identity').textContent = '계정 확인 필요';
    top.querySelector('.account-entry').textContent = '로그인 확인';
  }).finally(() => { clearTimeout(timer); controller.abort(); });
