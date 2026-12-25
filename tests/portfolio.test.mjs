import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm, mkdir, symlink } from 'node:fs/promises';
import { request } from 'node:http';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createCredentials } from '../lib/auth.mjs';
import { createPortfolioStore, defaultProfile, profileInput, projectInput, resumeInput } from '../lib/portfolio-store.mjs';
import { starterProfile, starterProjects, starterResume } from '../content/portfolio-defaults.mjs';
import { careerProfile, careerResume, careerProjects, careerAssets } from '../content/career-content.mjs';
import previousCareerResume from '../content/career-resume-v1.json' with { type: 'json' };
import previousProjects from '../content/portfolio-projects-v1.json' with { type: 'json' };
import { refreshedAssets, projectRefresh } from '../content/portfolio-latest.mjs';
import { baseballProject, baseballAsset } from '../content/baseball-project.mjs';
import { projectFDownload } from '../content/projectf-download.mjs';
import { webGames, webPlayPath } from '../content/web-games.mjs';
import { projectGroup } from '../content/portfolio-groups.mjs';

let directory, child, base;
const authorization = `Basic ${Buffer.from('portfolio-test:portfolio-test-only-2026').toString('base64')}`;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=', 'base64');
const fixture = () => ({ title: '작업 <script>alert(1)</script>', category: '웹', summary: '소개', description: '상세 설명', role: '개발', year: '2026', tags: ['Node'], link: 'https://example.com', repository: '', cover: '', gallery: [], published: false, featured: false, order: 0 });
// Synchronous migration checks can outlast an idle keep-alive socket between HTTP tests.
const call = (path, options = {}, auth = true) => fetch(base + path, { ...options, headers: { ...(auth ? { Authorization: authorization } : {}), 'Content-Type': 'application/json', Connection: 'close', ...options.headers } });
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'starlight-portfolio-test-'));
  await writeFile(join(directory, 'auth.json'), JSON.stringify(await createCredentials('portfolio-test', 'portfolio-test-only-2026')), { mode: 0o600 });
  const build = join(directory, 'private-play', 'secret-demo');
  await mkdir(join(build, 'Build'), { recursive: true });
  await writeFile(join(build, 'index.html'), '<!doctype html><title>demo</title>'); await writeFile(join(build, 'Build', 'x.loader.js'), 'void 0;');
  await writeFile(join(build, 'Build', 'x.wasm.unityweb'), gzipSync(Buffer.from('\0asm demo'))); await writeFile(join(build, '.hidden'), 'hidden');
  await writeFile(join(directory, 'outside.txt'), 'outside'); await symlink(join(directory, 'outside.txt'), join(build, 'link.txt'));
  child = spawn(process.execPath, ['--import', './tests/fixtures/github-visibility.mjs', 'portfolio-server.mjs'], { cwd: new URL('..', import.meta.url), env: { ...process.env, AUTH_FILE: join(directory, 'auth.json'), AUTH_USERS_FILE: join(directory, 'accounts.sqlite'), PORTFOLIO_DATA_DIR: directory, PRIVATE_PLAY_DIR: join(directory, 'private-play'), PUSH_DATA_DIR: join(directory, 'push'), PUSH_CONFIG_FILE: join(directory, 'push', 'missing.json'), PORTFOLIO_PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  base = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Portfolio startup timed out')), 10000);
    child.once('exit', code => { clearTimeout(timeout); reject(new Error(`Portfolio exited ${code}`)); });
    child.stdout.on('data', chunk => { const match = chunk.toString().match(/http:\/\/127.0.0.1:\d+/); if (match) { clearTimeout(timeout); resolve(match[0]); } });
  });
});
after(async () => {
  if (child && child.exitCode === null) { const exit = once(child, 'exit'); child.kill('SIGTERM'); await exit; }
  if (directory) await rm(directory, { recursive: true, force: true });
});
test('portfolio is public while administration, uploads, and writes require login and same-origin requests', async () => {
  for (const path of ['/', '/portfolio/', '/resume/', '/api/portfolio/resume', '/site/styles.css', '/site/app.js', '/site/shared.js', '/api/portfolio/public', '/robots.txt']) {
    const response = await call(path, {}, false); assert.equal(response.status, 200, path); assert.equal(response.headers.get('www-authenticate'), null, path);
  }
  const { projects } = await (await call('/api/portfolio/public', {}, false)).json();
  assert.ok(projects.length > 0);
  for (const project of projects) assert.equal((await call(`/projects/${project.id}`, {}, false)).status, 200);
  for (const path of ['/admin/', '/site/admin.js', '/api/portfolio/manage']) assert.equal((await call(path, {}, false)).status, 401, path);
  for (const path of ['/api/portfolio/projects', '/api/portfolio/images']) assert.equal((await call(path, { method: 'POST', body: '{}' }, false)).status, 401);
  assert.equal((await call('/api/portfolio/profile', { method: 'PUT', body: '{}' }, false)).status, 401);
  const evil = await call('/api/portfolio/projects', { method: 'POST', headers: { Origin: 'https://evil.example' }, body: JSON.stringify(fixture()) }); assert.equal(evil.status, 403);
  assert.equal((await call('/api/portfolio/projects', { method: 'POST', body: '[' })).status, 400);
  for (const path of ['/data/auth.json', '/data/duckdns-token', '/api/state', '/api/chat/threads', '/site/../../auth.json']) assert.equal((await call(path, {}, false)).status, 404, path);
});
test('draft projects and images remain private until published and become private again after unpublishing', async () => {
  const image = await (await call('/api/portfolio/images', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png })).json();
  const value = { ...fixture(), cover: image.path, gallery: [image.path] };
  const created = await call('/api/portfolio/projects', { method: 'POST', body: JSON.stringify(value) }); assert.equal(created.status, 201);
  const { project } = await created.json();
  assert.equal((await call(image.path, {}, false)).status, 401);
  assert.equal((await call(`/projects/${project.id}`, {}, false)).status, 404);
  assert.ok(!(await (await call('/api/portfolio/public', {}, false)).json()).projects.some(p => p.id === project.id));
  const publish = await call(`/api/portfolio/projects/${project.id}`, { method: 'PUT', body: JSON.stringify({ ...value, published: true }) }); assert.equal(publish.status, 200);
  const publicData = await (await call('/api/portfolio/public', {}, false)).json(); assert.ok(publicData.projects.some(p => p.id === project.id));
  const response = await call(image.path, {}, false); assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'image/png'); assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal((await call(`/projects/${project.id}`, {}, false)).status, 200);
  await call(`/api/portfolio/projects/${project.id}`, { method: 'PUT', body: JSON.stringify(value) });
  assert.equal((await call(image.path, {}, false)).status, 401);
  assert.equal((await call(`/projects/${project.id}`, {}, false)).status, 404);
  assert.equal((await call(`/api/portfolio/projects/${project.id}`, { method: 'DELETE' })).status, 200);
});
test('unsafe URLs, unsupported files, oversized uploads, and nonexistent image paths are rejected', async () => {
  for (const body of [Buffer.from('<svg onload="alert(1)"></svg>'), Buffer.from('<html>not an image</html>')]) assert.equal((await call('/api/portfolio/images', { method: 'POST', body })).status, 415);
  assert.equal((await call('/api/portfolio/images', { method: 'POST', body: Buffer.alloc(8 * 1024 * 1024 + 1) })).status, 413);
  for (const change of [{ link: 'javascript:alert(1)' }, { repository: 'https://user:password@example.com' }, { cover: '/data/auth.json' }, { cover: '/media/00000000-0000-0000-0000-000000000000.png' }, { published: 'true' }, { tags: Array(9).fill('x') }]) {
    assert.equal((await call('/api/portfolio/projects', { method: 'POST', body: JSON.stringify({ ...fixture(), ...change }) })).status, 400);
  }
});
test('profile editing publishes only validated fields; portfolio data survives reopening', async () => {
  const { profile } = await (await call('/api/portfolio/manage')).json();
  assert.equal((await call('/api/portfolio/profile', { method: 'PUT', body: JSON.stringify({ ...profile, githubUrl: 'file:///etc/passwd' }) })).status, 400);
  const updated = { ...profile, name: '별빛공방 테스트', tagline: '외부 AI로 만든 소개를 붙여넣을 수 있어요.', secret: 'must-not-save' };
  assert.equal((await call('/api/portfolio/profile', { method: 'PUT', body: JSON.stringify(updated) })).status, 200);
  const publicData = await (await call('/api/portfolio/public', {}, false)).json(); assert.equal(publicData.profile.name, updated.name); assert.equal(publicData.profile.secret, undefined);
  const isolated = join(directory, 'persistence'); let store = createPortfolioStore(isolated);
  const project = store.saveProject(fixture()); store.db.close(); store = createPortfolioStore(isolated);
  assert.equal(store.project(project.id).title, fixture().title); store.db.close();
});

test('home glass artwork is a public PNG while arbitrary asset paths stay unavailable', async () => {
  const path = '/site/assets/starlight-glass-star.png';
  const response = await call(path, {}, false);
  assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'image/png');
  const content = Buffer.from(await response.arrayBuffer());
  assert.deepEqual(content.subarray(0, 8), Buffer.from('89504e470d0a1a0a', 'hex'));
  assert.equal(content[25], 6, 'artwork retains RGBA transparency');
  const head = await call(path, { method: 'HEAD' }, false);
  assert.equal(head.status, 200); assert.equal(head.headers.get('content-type'), 'image/png'); assert.equal(await head.text(), '');
  assert.equal((await call('/site/assets/missing.png', {}, false)).status, 404);
});

test('group selection preserves legacy genre, old-client updates, visibility and stored choices after restart', async () => {
  for (const group of ['unknown', '', null, 7]) assert.equal((await call('/api/portfolio/projects', { method: 'POST', body: JSON.stringify({ ...fixture(), group }) })).status, 400);
  const created = await (await call('/api/portfolio/projects', { method: 'POST', body: JSON.stringify({ ...fixture(), group: 'games', category: '직접 쓴 장르', order: 41, published: true }) })).json();
  const id = created.project.id;
  try {
    const oldClient = { ...created.project, title: '옛 편집기에서 바꾼 제목' }; delete oldClient.group;
    const updated = await (await call(`/api/portfolio/projects/${id}`, { method: 'PUT', body: JSON.stringify(oldClient) })).json();
    assert.equal(updated.project.group, 'games'); assert.equal(updated.project.category, '직접 쓴 장르'); assert.equal(updated.project.order, 41); assert.equal(updated.project.published, true);
    const explicit = await (await call(`/api/portfolio/projects/${id}`, { method: 'PUT', body: JSON.stringify({ ...updated.project, group: 'tools', published: false }) })).json();
    assert.equal(explicit.project.group, 'tools'); assert.equal(explicit.project.category, '직접 쓴 장르');
    assert.ok(!(await (await call('/api/portfolio/public', {}, false)).json()).projects.some(value => value.id === id));
  } finally { await call(`/api/portfolio/projects/${id}`, { method: 'DELETE' }); }
  const isolated = join(directory, 'groups'); let store = createPortfolioStore(isolated);
  const counts = store.projects().reduce((value, project) => { const group = projectGroup(project); value[group] = (value[group] || 0) + 1; return value; }, {});
  assert.deepEqual(counts, { games: 7, learning: 1, tools: 2, web: 1 });
  const legacy = store.projects().find(value => value.id === webGames[0].projectId);
  assert.equal(legacy.group, undefined); assert.equal(projectGroup(legacy), 'games');
  store.saveProject({ ...legacy, group: 'web', title: '수동으로 분류한 작품' }, legacy.id); store.db.close();
  store = createPortfolioStore(isolated);
  assert.equal(store.project(legacy.id).group, 'web'); assert.equal(store.project(legacy.id).title, '수동으로 분류한 작품');
  assert.equal(store.project(legacy.id).category, legacy.category); assert.equal(store.project(legacy.id).order, legacy.order);
  assert.equal(projectGroup({ id: 'constructor' }), 'other'); assert.equal(projectGroup({ id: 'new-mac-work' }), 'other');
  store.db.close();
});

test('private GitHub links are omitted from public and signed-in reading while management preserves originals', async () => {
  const repository = 'https://www.github.com/Example/private-project.git/';
  const link = 'https://github.com/example/private-project/releases/latest';
  const { project } = await (await call('/api/portfolio/projects', { method: 'POST', body: JSON.stringify({ ...fixture(), title: '비공개 소스·공개 소개', published: true, repository, link }) })).json();
  try {
    for (const path of ['/api/portfolio/public', '/api/portfolio/resume']) for (const auth of [false, true]) {
      const response = await call(path, {}, auth); assert.equal(response.status, 200);
      const text = await response.text(); assert.ok(!text.includes('private-project'));
      const shown = JSON.parse(text).projects.find(value => value.id === project.id);
      assert.equal(shown.title, project.title); assert.equal(shown.repository, ''); assert.equal(shown.link, '');
    }
    const managed = (await (await call('/api/portfolio/manage')).json()).projects.find(value => value.id === project.id);
    assert.equal(managed.repository, repository); assert.equal(managed.link, link);
    const database = new DatabaseSync(join(directory, 'portfolio.sqlite'));
    try { assert.equal(JSON.parse(database.prepare('SELECT json FROM projects WHERE id=?').get(project.id).json).repository, repository); }
    finally { database.close(); }
  } finally { await call(`/api/portfolio/projects/${project.id}`, { method: 'DELETE' }); }
});

test('baseball is publicly listed in portfolio and resume with its detail route, screenshot and repository', async () => {
  const portfolio = await (await call('/api/portfolio/public', {}, false)).json();
  assert.ok(portfolio.projects.some(project => project.id === baseballProject.id && project.repository === baseballProject.repository));
  const resume = await (await call('/api/portfolio/resume', {}, false)).json();
  assert.ok(resume.projects.some(project => project.id === baseballProject.id));
  assert.equal((await call(`/projects/${baseballProject.id}`, {}, false)).status, 200);
  const image = await call(baseballAsset.path, {}, false);
  assert.equal(image.status, 200); assert.equal(image.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()).subarray(0, 8), Buffer.from('89504e470d0a1a0a', 'hex'));
});

test('resume defaults public but deliberate private settings remain enforced and persist after reopening', async () => {
  assert.equal((await call('/resume/', {}, false)).status, 200);
  assert.equal((await call('/api/portfolio/resume', {}, false)).status, 200);
  assert.equal((await call('/api/portfolio/resume', { method: 'PUT', body: '{}' }, false)).status, 401);
  const { resume } = await (await call('/api/portfolio/manage')).json();
  const value = { ...resume, headline: '프로젝트 이력서', summary: '직접 입력한 소개', experience: [{ title: '실제 입력 경력', organization: '테스트 기관', period: '2026', description: '입력한 설명' }], education: [], published: false };
  assert.equal((await call('/api/portfolio/resume', { method: 'PUT', body: JSON.stringify(value) })).status, 200);
  assert.equal((await call('/resume/', {}, false)).status, 401);
  assert.equal((await call('/api/portfolio/resume', {}, false)).status, 401);
  assert.equal((await call('/resume/')).status, 200);
  assert.equal((await call('/api/portfolio/resume', { method: 'PUT', body: JSON.stringify({ ...value, published: true }) })).status, 200);
  assert.equal((await call('/resume/', {}, false)).status, 200);
  assert.equal((await (await call('/api/portfolio/resume', {}, false)).json()).resume.summary, value.summary);
  assert.equal((await call('/api/portfolio/resume', { method: 'PUT', headers: { Origin: 'https://other.example' }, body: JSON.stringify(value) })).status, 403);
  assert.equal((await call('/api/portfolio/resume', { method: 'PUT', body: JSON.stringify({ ...value, skills: Array(41).fill('x') }) })).status, 400);
  await call('/api/portfolio/resume', { method: 'PUT', body: JSON.stringify(value) });
  assert.equal((await call('/resume/', {}, false)).status, 401);
  const isolated = join(directory, 'resume-persistence'); let store = createPortfolioStore(isolated);
  store.saveResume(value); store.db.close(); store = createPortfolioStore(isolated); assert.deepEqual(store.resume(), value); store.db.close();
});

test('starter and career content is seeded once and user edits and deletions survive restart', () => {
  const isolated = join(directory, 'content-migration'); let store = createPortfolioStore(isolated);
  assert.equal(store.projects().length, starterProjects.length + careerProjects.length + 2); assert.ok(store.profile().intro.length > 20);
  assert.deepEqual(store.profile(), profileInput(careerProfile));
  assert.deepEqual(store.resume(), resumeInput(careerResume));
  assert.equal(store.resume().published, true);
  assert.equal(store.db.prepare('SELECT COUNT(*) count FROM images').get().count, careerAssets.length + 1);
  for (const asset of careerAssets) assert.ok(store.image(asset.path).content.length > 0);
  for (const project of store.projects()) for (const path of [project.cover, ...project.gallery].filter(Boolean)) assert.ok(store.publicImage(path));
  const id = careerProjects[0].id, editedId = careerProjects[1].id;
  const custom = { ...store.profile(), tagline: '직접 작성한 문구', intro: '사용자가 수정한 소개' };
  store.saveProfile(custom); store.saveProject({ ...store.project(editedId), title: '직접 수정한 프로젝트' }, editedId);
  store.remove(id); store.db.close(); store = createPortfolioStore(isolated);
  assert.equal(store.profile().tagline, custom.tagline); assert.equal(store.profile().intro, custom.intro);
  assert.equal(store.projects().length, starterProjects.length + careerProjects.length + 1); assert.equal(store.project(id), undefined);
  assert.equal(store.project(editedId).title, '직접 수정한 프로젝트'); store.db.close();
});

// Construct the exact data state of an installation before career-import-v1.
function beforeCareerImport(store, profile = starterProfile, resume = starterResume) {
  store.db.prepare('DELETE FROM migrations WHERE id=?').run('career-import-v1');
  for (const project of careerProjects) store.remove(project.id);
  for (const asset of careerAssets) store.db.prepare('DELETE FROM images WHERE path=?').run(asset.path);
  store.db.prepare('UPDATE profile SET json=? WHERE id=1').run(JSON.stringify(profile));
  store.db.prepare('UPDATE documents SET json=? WHERE id=?').run(JSON.stringify(resume), 'resume');
}

test('career import upgrades previous default text and preserves the existing three web projects', () => {
  const isolated = join(directory, 'previous-career-content'); let store = createPortfolioStore(isolated);
  beforeCareerImport(store, { ...defaultProfile, intro: starterProfile.intro });
  const originals = store.projects(); store.db.close(); store = createPortfolioStore(isolated);
  assert.deepEqual(store.profile(), profileInput(careerProfile));
  assert.deepEqual(store.resume(), resumeInput(careerResume));
  for (const project of originals) assert.deepEqual(store.project(project.id), project);
  for (const project of careerProjects) assert.deepEqual(({ ...store.project(project.id), updatedAt: undefined }), { id: project.id, ...projectInput(project, () => true), updatedAt: undefined });
  assert.equal(store.projects().length, starterProjects.length + careerProjects.length + 2);
  assert.ok(store.db.prepare('SELECT 1 FROM migrations WHERE id=?').get('career-import-v1')); store.db.close();
});

test('career import preserves custom profile fields, custom resume, and projects already using a career ID', () => {
  const isolated = join(directory, 'custom-career-content'); let store = createPortfolioStore(isolated);
  const customProfile = profileInput({ ...starterProfile, name: '사용자 이름', intro: '사용자가 쓴 홈 소개', email: 'custom@example.com', bio: '직접 작성한 소개' });
  const customResume = resumeInput({ ...starterResume, summary: '직접 작성한 이력서', published: true });
  beforeCareerImport(store, customProfile, customResume);
  const customProject = store.saveProject(fixture(), careerProjects[0].id);
  const otherProject = store.saveProject(fixture()); store.db.close(); store = createPortfolioStore(isolated);
  for (const key of ['name', 'intro', 'email', 'bio']) assert.equal(store.profile()[key], customProfile[key]);
  assert.equal(store.profile().role, careerProfile.role);
  assert.deepEqual(store.resume(), customResume);
  assert.equal(store.project(customProject.id).title, customProject.title);
  assert.equal(store.project(otherProject.id).title, otherProject.title);
  assert.equal(store.projects().length, starterProjects.length + careerProjects.length + 3); store.db.close();
});

test('replacing untouched starter resume text preserves its existing public visibility', () => {
  const isolated = join(directory, 'public-starter-resume'); let store = createPortfolioStore(isolated);
  beforeCareerImport(store, starterProfile, { ...starterResume, published: true }); store.db.close(); store = createPortfolioStore(isolated);
  assert.deepEqual(store.resume(), resumeInput({ ...careerResume, published: true })); store.db.close();
});

test('readability refresh upgrades the exact previous resume once and preserves public visibility', () => {
  const isolated = join(directory, 'readable-resume'); let store = createPortfolioStore(isolated);
  store.saveResume({ ...previousCareerResume, published: true });
  store.db.prepare('DELETE FROM migrations WHERE id=?').run('resume-readable-copy-v1');
  const previousProjects = store.projects(), previousProfile = store.profile();
  store.db.close(); store = createPortfolioStore(isolated);
  assert.deepEqual(store.resume(), { ...resumeInput(careerResume), published: true });
  assert.deepEqual(store.projects(), previousProjects); assert.deepEqual(store.profile(), previousProfile);
  const custom = { ...store.resume(), summary: '이후 직접 다듬은 소개', published: false };
  store.saveResume(custom); store.db.close(); store = createPortfolioStore(isolated);
  assert.deepEqual(store.resume(), custom); store.db.close();
});

test('readability refresh preserves even a single user edit to the previous generated resume', () => {
  for (const [index, patch] of [{ headline: '직접 정한 제목' }, { summary: '새로 작성한 소개', published: true }, { skills: ['Unity', '직접 추가한 기술'] }].entries()) {
    const isolated = join(directory, `custom-readable-resume-${index}`); let store = createPortfolioStore(isolated);
    const custom = resumeInput({ ...previousCareerResume, ...patch });
    store.saveResume(custom); store.db.prepare('DELETE FROM migrations WHERE id=?').run('resume-readable-copy-v1');
    store.db.close(); store = createPortfolioStore(isolated);
    assert.deepEqual(store.resume(), custom); store.db.close();
  }
});

test('career migration rolls back profile, resume, images, projects, and marker if its final project fails', () => {
  const isolated = join(directory, 'failed-career-content'); let store = createPortfolioStore(isolated);
  beforeCareerImport(store);
  store.db.exec(`CREATE TRIGGER fail_career_project BEFORE INSERT ON projects WHEN NEW.id='${careerProjects.at(-1).id}' BEGIN SELECT RAISE(ABORT, 'injected career import failure'); END`);
  store.db.close();
  assert.throws(() => createPortfolioStore(isolated), /injected career import failure/);
  const db = new DatabaseSync(join(isolated, 'portfolio.sqlite'));
  assert.deepEqual(JSON.parse(db.prepare('SELECT json FROM profile WHERE id=1').get().json), starterProfile);
  assert.deepEqual(JSON.parse(db.prepare('SELECT json FROM documents WHERE id=?').get('resume').json), starterResume);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM images').get().count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM projects').get().count, 5);
  assert.equal(db.prepare('SELECT 1 FROM migrations WHERE id=?').get('career-import-v1'), undefined);
  db.exec('DROP TRIGGER fail_career_project'); db.close();
  store = createPortfolioStore(isolated); assert.equal(store.projects().length, starterProjects.length + careerProjects.length + 2); store.db.close();
});

test('imported screenshots follow project visibility and the career resume template requires login', async () => {
  assert.equal((await call('/api/portfolio/career-template', {}, false)).status, 401);
  const template = await call('/api/portfolio/career-template'); assert.equal(template.status, 200);
  assert.deepEqual((await template.json()).resume, careerResume);
  const { projects } = await (await call('/api/portfolio/manage')).json();
  const project = projects.find(value => value.id === careerProjects[1].id);
  assert.ok(project.cover);
  const publicImage = await call(project.cover, {}, false); assert.equal(publicImage.status, 200);
  assert.ok((await publicImage.arrayBuffer()).byteLength > 0);
  assert.equal((await call(`/api/portfolio/projects/${project.id}`, { method: 'PUT', body: JSON.stringify({ ...project, published: false }) })).status, 200);
  assert.equal((await call(project.cover, {}, false)).status, 401);
  const privateImage = await call(project.cover); assert.equal(privateImage.status, 200);
  assert.ok((await privateImage.arrayBuffer()).byteLength > 0);
  await call(`/api/portfolio/projects/${project.id}`, { method: 'PUT', body: JSON.stringify(project) });
});

test('public rollout publishes every existing item once without altering copy, images, IDs or later private choices', () => {
  const isolated = join(directory, 'public-rollout'); let store = createPortfolioStore(isolated);
  const resume = { ...store.resume(), summary: '직접 쓴 소개와 경력은 그대로', published: false };
  store.saveResume(resume);
  const { path } = store.addImage(png);
  const draft = store.saveProject({ ...fixture(), cover: path, gallery: [path] });
  const before = store.projects();
  store.db.prepare('DELETE FROM migrations WHERE id=?').run('public-career-content-v1');
  store.db.close(); store = createPortfolioStore(isolated);
  assert.deepEqual(store.resume(), { ...resume, published: true });
  assert.deepEqual(store.projects(), before.map(project => ({ ...project, published: true })));
  assert.equal(store.publicImage(path), true);
  assert.deepEqual(Buffer.from(store.image(path).content), png);
  store.saveResume(resume); store.saveProject(draft, draft.id);
  store.db.close(); store = createPortfolioStore(isolated);
  assert.deepEqual(store.resume(), resume);
  assert.equal(store.project(draft.id).published, false);
  assert.equal(store.publicImage(path), false);
  assert.ok(store.db.prepare('SELECT 1 FROM migrations WHERE id=?').get('public-career-content-v1'));
  store.db.close();
});

test('public rollout rolls back resume and marker if a project cannot be published', () => {
  const isolated = join(directory, 'failed-public-rollout'); let store = createPortfolioStore(isolated);
  const resume = { ...store.resume(), published: false }; store.saveResume(resume);
  const draft = store.saveProject(fixture());
  store.db.prepare('DELETE FROM migrations WHERE id=?').run('public-career-content-v1');
  store.db.exec(`CREATE TRIGGER fail_public_project BEFORE UPDATE ON projects BEGIN SELECT RAISE(ABORT, 'injected public rollout failure'); END`);
  store.db.close(); assert.throws(() => createPortfolioStore(isolated), /injected public rollout failure/);
  const db = new DatabaseSync(join(isolated, 'portfolio.sqlite'));
  assert.deepEqual(JSON.parse(db.prepare('SELECT json FROM documents WHERE id=?').get('resume').json), resume);
  assert.equal(JSON.parse(db.prepare('SELECT json FROM projects WHERE id=?').get(draft.id).json).published, false);
  assert.equal(db.prepare('SELECT 1 FROM migrations WHERE id=?').get('public-career-content-v1'), undefined);
  db.exec('DROP TRIGGER fail_public_project'); db.close();
  store = createPortfolioStore(isolated); assert.equal(store.resume().published, true); assert.equal(store.project(draft.id).published, true); store.db.close();
});

function beforeScreenRefresh(store) {
  for (const { id, ...project } of previousProjects) store.saveProject(project, id);
  for (const asset of refreshedAssets) store.db.prepare('DELETE FROM images WHERE path=?').run(asset.path);
  store.db.prepare('DELETE FROM migrations WHERE id=?').run('portfolio-screens-20261023-v1');
}

test('latest screens refresh previous defaults once while preserving edits, private flags, custom images and deleted projects', () => {
  const isolated = join(directory, 'latest-screens'); let store = createPortfolioStore(isolated);
  beforeScreenRefresh(store);
  const ids = previousProjects.map(project => project.id), editedId = ids[1], deletedId = ids[3];
  const { path } = store.addImage(png);
  store.saveProject({ ...store.project(editedId), summary: '직접 다듬은 소개', cover: path, gallery: [path], published: false, featured: false, order: 800 }, editedId);
  store.remove(deletedId);
  const extra = store.project(store.saveProject(fixture()).id);
  const customResume = store.saveResume({ ...store.resume(), summary: '직접 쓴 이력서', published: false });
  const profile = store.profile();
  store.db.close(); store = createPortfolioStore(isolated);
  for (const id of ids.filter(id => id !== deletedId && id !== editedId)) {
    const current = store.project(id);
    for (const [field, value] of Object.entries(projectRefresh[id])) assert.deepEqual(current[field], value, `${id}/${field}`);
    assert.equal(store.publicImage(current.cover), true);
  }
  const edited = store.project(editedId);
  assert.equal(edited.summary, '직접 다듬은 소개'); assert.equal(edited.cover, path); assert.deepEqual(edited.gallery, [path]);
  assert.equal(edited.published, false); assert.equal(edited.featured, false); assert.equal(edited.order, 800);
  assert.equal(edited.description, projectRefresh[editedId].description);
  assert.equal(store.project(deletedId), undefined); assert.deepEqual(store.project(extra.id), extra);
  assert.deepEqual(store.resume(), customResume); assert.deepEqual(store.profile(), profile);
  store.saveProject({ ...edited, description: '갱신 후 편집' }, editedId);
  const future = store.project(editedId), projects = store.projects();
  store.db.close(); store = createPortfolioStore(isolated);
  assert.deepEqual(store.project(editedId), future); assert.deepEqual(store.projects(), projects); store.db.close();
});

test('screen refresh rolls back image imports, earlier project updates and marker together on failure', () => {
  const isolated = join(directory, 'failed-screen-refresh'); let store = createPortfolioStore(isolated);
  beforeScreenRefresh(store);
  const previous = store.projects(), imageCount = store.db.prepare('SELECT COUNT(*) count FROM images').get().count;
  store.db.exec(`CREATE TRIGGER fail_screen_update BEFORE UPDATE ON projects WHEN NEW.id='${previousProjects[1].id}' BEGIN SELECT RAISE(ABORT, 'injected screen refresh failure'); END`);
  store.db.close(); assert.throws(() => createPortfolioStore(isolated), /injected screen refresh failure/);
  const db = new DatabaseSync(join(isolated, 'portfolio.sqlite'));
  assert.equal(db.prepare('SELECT COUNT(*) count FROM images').get().count, imageCount);
  assert.equal(db.prepare('SELECT 1 FROM migrations WHERE id=?').get('portfolio-screens-20261023-v1'), undefined);
  for (const project of previous) assert.deepEqual(JSON.parse(db.prepare('SELECT json FROM projects WHERE id=?').get(project.id).json), projectInput(project, () => true));
  db.exec('DROP TRIGGER fail_screen_update'); db.close();
  store = createPortfolioStore(isolated); assert.ok(previousProjects.every(project => store.project(project.id)?.cover)); store.db.close();
});

const previousCareerIntro = 'Unity와 C#으로 게임을 만들고, 출시 이후에도 개발을 이어 갈 수 있는 기반을 다듬습니다. SDK 연동, 모바일 출시, 빌드 자동화와 런타임 안정성을 네 개의 프로젝트에 담았습니다.';
function beforeBaseballAddition(store) {
  store.remove(baseballProject.id);
  store.db.prepare('DELETE FROM images WHERE path=?').run(baseballAsset.path);
  store.db.prepare('DELETE FROM migrations WHERE id=?').run('baseball-life-20261024-v1');
}

test('baseball addition upgrades an existing installation once without changing other projects or resurrecting a later deletion', () => {
  const isolated = join(directory, 'baseball-addition'); let store = createPortfolioStore(isolated);
  beforeBaseballAddition(store);
  store.saveProfile({ ...store.profile(), intro: previousCareerIntro });
  const projects = store.projects(), resume = store.resume();
  store.db.close(); store = createPortfolioStore(isolated);
  for (const project of projects) assert.deepEqual(store.project(project.id), project);
  assert.deepEqual(projectInput(store.project(baseballProject.id), () => true), projectInput(baseballProject, () => true));
  assert.ok(store.publicImage(baseballProject.cover)); assert.ok(store.image(baseballProject.cover).content.length > 0);
  assert.equal(store.profile().intro, careerProfile.intro); assert.deepEqual(store.resume(), resume);
  store.saveProject({ ...store.project(baseballProject.id), title: '직접 수정한 야구게임', published: false, order: 900 }, baseballProject.id);
  const edited = store.project(baseballProject.id);
  store.db.close(); store = createPortfolioStore(isolated);
  assert.deepEqual(store.project(baseballProject.id), edited); assert.equal(store.publicImage(baseballProject.cover), false);
  store.remove(baseballProject.id); store.db.close(); store = createPortfolioStore(isolated);
  assert.equal(store.project(baseballProject.id), undefined); assert.equal(store.projects().length, projects.length); store.db.close();
});

test('baseball addition preserves an existing custom entry and manually edited home introduction', () => {
  const isolated = join(directory, 'baseball-custom'); let store = createPortfolioStore(isolated);
  beforeBaseballAddition(store);
  store.saveProject({ ...baseballProject, summary: '직접 쓴 설명', cover: '', published: false, featured: false }, baseballProject.id);
  store.saveProfile({ ...store.profile(), intro: '직접 쓴 홈 소개' });
  const project = store.project(baseballProject.id), profile = store.profile();
  store.db.close(); store = createPortfolioStore(isolated);
  assert.deepEqual(store.project(baseballProject.id), project); assert.deepEqual(store.profile(), profile); store.db.close();
});

test('baseball addition rolls back image, project and profile if its migration marker cannot be saved', () => {
  const isolated = join(directory, 'baseball-rollback'); let store = createPortfolioStore(isolated);
  beforeBaseballAddition(store);
  store.saveProfile({ ...store.profile(), intro: previousCareerIntro });
  const profile = store.profile(), projects = store.projects();
  store.db.exec("CREATE TRIGGER fail_baseball_marker BEFORE INSERT ON migrations WHEN NEW.id='baseball-life-20261024-v1' BEGIN SELECT RAISE(ABORT, 'injected baseball failure'); END");
  store.db.close(); assert.throws(() => createPortfolioStore(isolated), /injected baseball failure/);
  const db = new DatabaseSync(join(isolated, 'portfolio.sqlite'));
  assert.equal(db.prepare('SELECT 1 FROM migrations WHERE id=?').get('baseball-life-20261024-v1'), undefined);
  assert.equal(db.prepare('SELECT 1 FROM images WHERE path=?').get(baseballAsset.path), undefined);
  assert.equal(db.prepare('SELECT 1 FROM projects WHERE id=?').get(baseballProject.id), undefined);
  assert.deepEqual(JSON.parse(db.prepare('SELECT json FROM profile WHERE id=1').get().json), profile);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM projects').get().count, projects.length);
  db.exec('DROP TRIGGER fail_baseball_marker'); db.close();
  store = createPortfolioStore(isolated); assert.ok(store.project(baseballProject.id)); store.db.close();
});

test('ProjectF download fills an empty existing link once and preserves edits, privacy, other projects and deletion', () => {
  const isolated = join(directory, 'projectf-download'); let store = createPortfolioStore(isolated);
  store.saveProject({ ...store.project(projectFDownload.projectId), link: '', summary: '직접 쓴 소개', published: false }, projectFDownload.projectId);
  store.db.prepare('DELETE FROM migrations WHERE id=?').run('projectf-download-20261027-v1');
  const others = store.projects().filter(project => project.id !== projectFDownload.projectId);
  store.db.close(); store = createPortfolioStore(isolated);
  assert.equal(store.project(projectFDownload.projectId).link, projectFDownload.url);
  assert.equal(store.project(projectFDownload.projectId).summary, '직접 쓴 소개'); assert.equal(store.project(projectFDownload.projectId).published, false);
  for (const project of others) assert.deepEqual(store.project(project.id), project);
  store.saveProject({ ...store.project(projectFDownload.projectId), link: 'https://example.com/custom' }, projectFDownload.projectId);
  store.db.prepare('DELETE FROM migrations WHERE id=?').run('projectf-download-20261027-v1');
  store.db.close(); store = createPortfolioStore(isolated);
  assert.equal(store.project(projectFDownload.projectId).link, 'https://example.com/custom');
  store.remove(projectFDownload.projectId); store.db.prepare('DELETE FROM migrations WHERE id=?').run('projectf-download-20261027-v1');
  store.db.close(); store = createPortfolioStore(isolated); assert.equal(store.project(projectFDownload.projectId), undefined); store.db.close();
});

test('ProjectF link and marker roll back together when the download migration fails', () => {
  const isolated = join(directory, 'projectf-download-rollback'); let store = createPortfolioStore(isolated);
  store.saveProject({ ...store.project(projectFDownload.projectId), link: '' }, projectFDownload.projectId);
  store.db.prepare('DELETE FROM migrations WHERE id=?').run('projectf-download-20261027-v1');
  store.db.exec("CREATE TRIGGER fail_download_marker BEFORE INSERT ON migrations WHEN NEW.id='projectf-download-20261027-v1' BEGIN SELECT RAISE(ABORT, 'injected download failure'); END");
  store.db.close(); assert.throws(() => createPortfolioStore(isolated), /injected download failure/);
  const db = new DatabaseSync(join(isolated, 'portfolio.sqlite'));
  assert.equal(JSON.parse(db.prepare('SELECT json FROM projects WHERE id=?').get(projectFDownload.projectId).json).link, '');
  assert.equal(db.prepare('SELECT 1 FROM migrations WHERE id=?').get('projectf-download-20261027-v1'), undefined);
  db.exec('DROP TRIGGER fail_download_marker'); db.close();
  store = createPortfolioStore(isolated); assert.equal(store.project(projectFDownload.projectId).link, projectFDownload.url); store.db.close();
});

test('shared navigation assets and portfolio routes are served on the public site', async () => {
  for (const path of ['/shared/shell.css', '/shared/shell.js', '/portfolio/', '/site/editorial.css', '/site/resume.js', '/site/portfolio-groups.mjs']) assert.equal((await call(path, {}, false)).status, 200, path);
  const html = await (await call('/')).text(); assert.match(html, /data-section="home"/); assert.match(html, /href="\/resume\/"/);
});

test('published web games have public player documents with a per-game frame policy and safe canonical routes', async () => {
  for (const game of webGames) {
    const response = await call(webPlayPath(game) + '?url=https://untrusted.invalid/', {}, false);
    assert.equal(response.status, 200); assert.match(response.headers.get('content-type'), /text\/html/);
    const csp = response.headers.get('content-security-policy');
    assert.ok(csp.includes(`frame-src ${game.url};`)); assert.ok(!csp.includes('frame-src *'));
    assert.match(csp, /frame-ancestors 'none'/); assert.equal(response.headers.get('x-frame-options'), 'DENY');
    const html = await response.text(); assert.doesNotMatch(html, /untrusted\.invalid|<iframe/);
    assert.match(html, /이 페이지에서 플레이/); assert.match(html, /새 탭에서 열기/);
    const head = await call(webPlayPath(game), { method: 'HEAD' }, false); assert.equal(head.status, 200); assert.equal(await head.text(), '');
    const canonical = await call(webPlayPath(game).slice(0, -1), { redirect: 'manual' }, false);
    assert.equal(canonical.status, 302); assert.equal(canonical.headers.get('location'), webPlayPath(game));
  }
  const normal = await call('/', {}, false); assert.ok(!normal.headers.get('content-security-policy').includes('frame-src https:'));
  for (const path of ['/play/projectrun/', '/play/projectm/', '/play/not-a-game/', '/play/%2funknown/', '/site/play.html']) assert.equal((await call(path, {}, false)).status, 404, path);
  for (const path of ['/site/play.js', '/site/play.css', '/site/web-games.mjs']) assert.equal((await call(path, {}, false)).status, 200);
});

test('private and deleted projects cannot be opened through the public player route', async () => {
  const managed = await (await call('/api/portfolio/manage')).json();
  for (const game of webGames) {
    const project = managed.projects.find(project => project.id === game.projectId);
    try {
      const saved = await call(`/api/portfolio/projects/${game.projectId}`, { method: 'PUT', body: JSON.stringify({ ...project, published: false }) }); assert.equal(saved.status, 200);
      const denied = await call(webPlayPath(game), { headers: { Accept: 'text/html' } }, false);
      assert.equal(denied.status, 404); assert.doesNotMatch(await denied.text(), /<iframe|game-frame-slot/);
      const publicData = await (await call('/api/portfolio/public', {}, false)).json(); assert.ok(!publicData.projects.some(project => project.id === game.projectId));
    } finally { await call(`/api/portfolio/projects/${game.projectId}`, { method: 'PUT', body: JSON.stringify(project) }); }
  }
  const isolated = join(directory, 'deleted-web-game'); let store = createPortfolioStore(isolated);
  store.remove(webGames[0].projectId); store.db.prepare('DELETE FROM migrations WHERE id=?').run('web-play-20261030-v1');
  store.db.close(); store = createPortfolioStore(isolated); assert.equal(store.project(webGames[0].projectId), undefined); store.db.close();
});

test('web game migration replaces only generated download or empty links once and preserves custom copy and privacy', () => {
  const isolated = join(directory, 'web-game-links'); let store = createPortfolioStore(isolated);
  const f = store.project(webGames[0].projectId), dugout = store.project(webGames[1].projectId);
  store.saveProject({ ...f, link: projectFDownload.url, summary: '수동 소개', published: false }, f.id);
  store.saveProject({ ...dugout, link: '' }, dugout.id);
  store.db.prepare('DELETE FROM migrations WHERE id=?').run('web-play-20261030-v1');
  store.db.close(); store = createPortfolioStore(isolated);
  for (const game of webGames) assert.equal(store.project(game.projectId).link, game.url);
  assert.equal(store.project(f.id).summary, '수동 소개'); assert.equal(store.project(f.id).published, false);
  store.saveProject({ ...store.project(f.id), link: 'https://example.com/custom' }, f.id);
  store.db.prepare('DELETE FROM migrations WHERE id=?').run('web-play-20261030-v1');
  store.db.close(); store = createPortfolioStore(isolated); assert.equal(store.project(f.id).link, 'https://example.com/custom'); store.db.close();
});

test('web game migration rolls back both links if its marker cannot be saved', () => {
  const isolated = join(directory, 'web-game-rollback'); let store = createPortfolioStore(isolated);
  for (const game of webGames) store.saveProject({ ...store.project(game.projectId), link: '' }, game.projectId);
  store.db.prepare('DELETE FROM migrations WHERE id=?').run('web-play-20261030-v1');
  store.db.exec("CREATE TRIGGER fail_web_marker BEFORE INSERT ON migrations WHEN NEW.id='web-play-20261030-v1' BEGIN SELECT RAISE(ABORT, 'injected web game failure'); END");
  store.db.close(); assert.throws(() => createPortfolioStore(isolated), /injected web game failure/);
  const db = new DatabaseSync(join(isolated, 'portfolio.sqlite'));
  for (const game of webGames) assert.equal(JSON.parse(db.prepare('SELECT json FROM projects WHERE id=?').get(game.projectId).json).link, '');
  assert.equal(db.prepare('SELECT 1 FROM migrations WHERE id=?').get('web-play-20261030-v1'), undefined);
  db.exec('DROP TRIGGER fail_web_marker'); db.close();
  store = createPortfolioStore(isolated); for (const game of webGames) assert.equal(store.project(game.projectId).link, game.url); store.db.close();
});

test('private play builds open only for the owner and look like a missing game to everyone else', async () => {
  const guest = { username: 'play-guest', password: 'play-guest-only-2026', permissions: ['study'] };
  assert.equal((await call('/api/portfolio/accounts', { method: 'POST', body: JSON.stringify(guest) })).status, 201);
  const basic = (user, pass) => ({ Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` });
  const missing = await (await call('/play/not-a-game/', {}, false)).text();
  for (const [headers, auth] of [[{}, false], [basic(guest.username, guest.password), false], [basic('portfolio-test', 'wrong-password'), false]]) {
    for (const path of ['/play/secret-demo/', '/play/secret-demo/Build/x.loader.js', '/play/secret-demo']) {
      const response = await call(path, { headers, redirect: 'manual' }, auth); assert.equal(response.status, 404, path);
      assert.equal(response.headers.get('www-authenticate'), null); assert.equal(await response.text(), missing);
    }
  }
  const page = await call('/play/secret-demo/'); assert.equal(page.status, 200); assert.match(page.headers.get('content-type'), /^text\/html/);
  assert.equal(page.headers.get('cache-control'), 'private, no-cache'); assert.match(page.headers.get('content-security-policy'), /'wasm-unsafe-eval'/); assert.match(page.headers.get('content-security-policy'), /style-src 'self' 'unsafe-inline'/);   // a build template may carry its layout in an inline <style>
  const wasm = await call('/play/secret-demo/Build/x.wasm.unityweb'); assert.equal(wasm.status, 200);
  assert.equal(wasm.headers.get('content-type'), 'application/wasm'); assert.equal(wasm.headers.get('content-encoding'), 'gzip');
  assert.equal(wasm.headers.get('content-length'), String(gzipSync(Buffer.from('\0asm demo')).length));
  const head = await call('/play/secret-demo/', { method: 'HEAD' }); assert.equal(head.status, 200); assert.equal(await head.text(), '');
  const tag = page.headers.get('etag'); assert.ok(tag);
  assert.equal((await call('/play/secret-demo/', { headers: { 'If-None-Match': tag } })).status, 304);
  const redirect = await call('/play/secret-demo', { redirect: 'manual' }); assert.equal(redirect.status, 302); assert.equal(redirect.headers.get('location'), '/play/secret-demo/');
  const raw = (path, headers = {}) => new Promise((done, fail) => { const url = new URL(base); request({ host: url.hostname, port: url.port, path, headers: { ...basic('portfolio-test', 'portfolio-test-only-2026'), Connection: 'close', ...headers } }, r => { const chunks = []; r.on('data', c => chunks.push(c)); r.on('end', () => done({ status: r.statusCode, text: Buffer.concat(chunks).toString() })); }).on('error', fail).end(); });
  await mkdir(join(directory, 'escape-target'), { recursive: true }); await writeFile(join(directory, 'escape-target', 'index.html'), 'escaped-marker');
  await symlink(join(directory, 'escape-target'), join(directory, 'private-play', 'escape-demo'));
  await writeFile(join(directory, 'private-play', 'outside.txt'), 'outside-marker');
  for (const path of ['/play/secret-demo/../auth.json', '/play/secret-demo/%2e%2e/auth.json', '/play/secret-demo/.hidden', '/play/secret-demo/link.txt', '/play/secret-demo/Build/', '/play/secret-demo/Build', '/play/no-folder/', '/play/escape-demo/',
    '/play/secret-demo/Build/..%2f..%2foutside.txt', '/play/secret-demo/Build/%2e%2e%2f%2e%2e%2foutside.txt', '/play/secret-demo//index.html', '/play/secret-demo/Build/..\\..\\outside.txt']) {
    const result = await raw(path); assert.equal(result.status, 404, path); assert.ok(!/outside-marker|escaped-marker|demo/.test(result.text), path);
  }
  assert.equal((await call('/play/projectf/', {}, false)).status, 200);
});

test('private play works for a persistent-login owner, hides itself from other accounts and stays indistinguishable from a missing game', async () => {
  const guest = { username: 'cookie-guest', password: 'cookie-guest-only-2026', permissions: ['study'] };
  assert.equal((await call('/api/portfolio/accounts', { method: 'POST', body: JSON.stringify(guest) })).status, 201);
  const cookieFor = async (user, pass) => {
    const issued = await call('/api/portfolio/login-session', { method: 'POST', headers: { Origin: base, Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` } }, false);
    assert.equal(issued.status, 200); return issued.headers.get('set-cookie').split(';')[0];
  };
  const owner = await cookieFor('portfolio-test', 'portfolio-test-only-2026'), other = await cookieFor(guest.username, guest.password);
  assert.equal((await call('/play/secret-demo/', { headers: { Cookie: owner } }, false)).status, 200);
  assert.equal((await call('/play/secret-demo/', { headers: { Cookie: other } }, false)).status, 404);
  const names = ['cache-control', 'content-security-policy', 'vary', 'set-cookie', 'www-authenticate', 'location'];
  for (const options of [{}, { headers: { Accept: 'text/html' } }, { method: 'HEAD' }]) {
    const hidden = await call('/play/secret-demo/', { ...options, headers: { ...options.headers, Cookie: other } }, false);
    const missing = await call('/play/not-a-game/', { ...options, headers: { ...options.headers, Cookie: other } }, false);
    assert.equal(hidden.status, 404); assert.equal(missing.status, 404); assert.equal(await hidden.text(), await missing.text());
    for (const name of names) assert.equal(hidden.headers.get(name), missing.headers.get(name), `${options.method || 'GET'} ${name}`);
    assert.equal(hidden.headers.get('set-cookie'), null); assert.equal(hidden.headers.get('www-authenticate'), null); assert.equal(hidden.headers.get('location'), null);
  }
  assert.equal((await call('/play/projectf/Build/x', { headers: { Cookie: owner } }, false)).status, 404);
  const publicPlay = await call('/play/projectf/', { headers: { Cookie: owner } }, false); assert.equal(publicPlay.status, 200);
  assert.doesNotMatch(publicPlay.headers.get('content-security-policy'), /wasm-unsafe-eval/);
});

test('a play-only account opens private games and the game list but nothing administrative', async t => {
  const account = (username, permissions) => ({ username, password: `${username}-only-2026-pass`, permissions });
  const player = account('play-only-guest', ['play']), learner = account('read-only-guest', ['study']);
  for (const item of [player, learner]) assert.equal((await call('/api/portfolio/accounts', { method: 'POST', body: JSON.stringify(item) })).status, 201);
  const basic = item => `Basic ${Buffer.from(`${item.username}:${item.password}`).toString('base64')}`;
  const issued = await call('/api/portfolio/login-session', { method: 'POST', headers: { Origin: base, Authorization: basic(player) } }, false);
  assert.equal(issued.status, 200); const cookie = issued.headers.get('set-cookie').split(';')[0];
  t.after(() => rm(join(directory, 'private-play', 'shared.txt'), { force: true }));
  await writeFile(join(directory, 'private-play', 'shared.txt'), ['secret-demo', 'escape-link', 'empty-demo', webGames[0].slug, 'ghost-demo'].join('\n'));   // names that must still stay out of the list
  assert.equal((await call('/play/secret-demo/', { headers: { Cookie: cookie } }, false)).status, 200);
  assert.equal((await call('/play/secret-demo/', { headers: { Authorization: basic(player) } }, false)).status, 200);
  const missing = await call('/play/not-a-game/', {}, false);
  for (const headers of [{}, { Authorization: basic(learner) }]) {
    const hidden = await call('/play/secret-demo/', { headers }, false);
    assert.equal(hidden.status, 404); assert.equal(await hidden.text(), await missing.clone().text());
  }
  for (const path of ['/admin/', '/admin/system/', '/api/portfolio/accounts', '/api/portfolio/updates', '/accounts/']) assert.equal((await call(path, { headers: { Cookie: cookie } }, false)).status, 403, path);
  const created = await (await call('/api/portfolio/accounts')).json(), self = created.accounts.find(item => item.username === player.username);
  assert.equal((await call(`/api/portfolio/accounts/${self.id}`, { method: 'PATCH', body: JSON.stringify({ permissions: ['study'] }), headers: { Cookie: cookie, Origin: base } }, false)).status, 403);
  const plays = join(directory, 'private-play');   // this test builds its own odd entries so it also passes when run alone
  await mkdir(join(directory, 'link-target')); await writeFile(join(directory, 'link-target', 'index.html'), 'outside');
  await symlink(join(directory, 'link-target'), join(plays, 'escape-link'));
  for (const name of ['.tmp-upload', 'empty-demo', webGames[0].slug]) await mkdir(join(plays, name));
  await writeFile(join(plays, webGames[0].slug, 'index.html'), 'shadowed'); await writeFile(join(plays, 'notes.txt'), 'file');
  assert.equal((await call('/play/escape-link/', { headers: { Cookie: cookie } }, false)).status, 404);
  assert.doesNotMatch(await (await call(`/play/${webGames[0].slug}/`, { headers: { Cookie: cookie } }, false)).text(), /shadowed/);
  const list = await call('/api/portfolio/private-play', { headers: { Cookie: cookie } }, false);
  assert.equal(list.status, 200); const { games } = await list.json();
  assert.ok(games.includes('secret-demo')); for (const hidden of ['escape-link', 'escape-demo', '.tmp-upload', 'empty-demo', 'notes.txt', webGames[0].slug]) assert.ok(!games.includes(hidden), hidden);
  assert.equal((await call('/api/portfolio/private-play', { headers: { Authorization: basic(learner) } }, false)).status, 403);
  assert.equal((await call('/api/portfolio/private-play', {}, false)).status, 401);
  assert.equal((await call('/api/portfolio/private-play')).status, 200);
});

test('names.txt gives listed games a display name without leaking owner-only names', async t => {
  const plays = join(directory, 'private-play'), shared = join(plays, 'shared.txt'), titles = join(plays, 'names.txt'), password = 'name-guest-only-2026-pass';
  t.after(() => Promise.all([rm(shared, { force: true }), rm(titles, { force: true })]));
  assert.equal((await call('/api/portfolio/accounts', { method: 'POST', body: JSON.stringify({ username: 'name-guest', password, permissions: ['play'] }) })).status, 201);
  const issued = await call('/api/portfolio/login-session', { method: 'POST', headers: { Origin: base, Authorization: `Basic ${Buffer.from(`name-guest:${password}`).toString('base64')}` } }, false);
  const headers = { Cookie: issued.headers.get('set-cookie').split(';')[0] }, guest = async () => (await call('/api/portfolio/private-play', { headers }, false)).json(), owner = async () => (await call('/api/portfolio/private-play')).json();
  for (const slug of ['owner-demo', 'shared-demo', 'nameless-demo']) { await mkdir(join(plays, slug), { recursive: true }); await writeFile(join(plays, slug, 'index.html'), 'x'); }
  await writeFile(shared, 'shared-demo\n');
  await rm(titles, { force: true });   // no file: no names, the list still works
  assert.deepEqual((await guest()).names, {}); assert.deepEqual((await guest()).games, ['shared-demo']); assert.deepEqual((await owner()).names, {});
  await writeFile(titles, '# comment\n\n  shared-demo   My Shared  Game \r\nowner-demo My Secret\nghost-demo Ghost\nnameless-demo\n  # indented\n');
  assert.deepEqual((await guest()).names, { 'shared-demo': 'My Shared  Game' }); assert.equal('ownerOnly' in await guest(), false);
  assert.deepEqual((await owner()).names, { 'shared-demo': 'My Shared  Game', 'owner-demo': 'My Secret' });
  for (const cut of ['\r', '\u2028']) { await writeFile(titles, `shared-demo Shared${cut}owner-demo My Secret`); assert.deepEqual((await guest()).names, { 'shared-demo': 'Shared' }); }   // an odd line break must not glue an owner-only name on
  assert.equal((await call('/play/names.txt')).status, 404); assert.equal((await call('/play/names.txt', { headers }, false)).status, 404);
});

test('private games are owner-only unless named in shared.txt, which is read on every request', async t => {
  t.after(() => rm(join(directory, 'private-play', 'shared.txt'), { force: true }));
  const plays = join(directory, 'private-play'), shared = join(plays, 'shared.txt'), password = 'share-guest-only-2026-pass';
  assert.equal((await call('/api/portfolio/accounts', { method: 'POST', body: JSON.stringify({ username: 'share-guest', password, permissions: ['play'] }) })).status, 201);
  const issued = await call('/api/portfolio/login-session', { method: 'POST', headers: { Origin: base, Authorization: `Basic ${Buffer.from(`share-guest:${password}`).toString('base64')}` } }, false);
  const headers = { Cookie: issued.headers.get('set-cookie').split(';')[0] }, guest = path => call(path, { headers }, false);
  await mkdir(join(plays, 'owner-demo', 'Build'), { recursive: true }); await writeFile(join(plays, 'owner-demo', 'index.html'), 'mine'); await writeFile(join(plays, 'owner-demo', 'Build', 'a.js'), 'void 0;');
  const names = async (request) => (await (await request('/api/portfolio/private-play')).json());
  const missing = await guest('/play/nope/');
  const same = async path => { const hidden = await guest(path); assert.equal(hidden.status, 404, path); assert.equal(await hidden.text(), await missing.clone().text()); for (const name of ['cache-control', 'content-security-policy', 'vary', 'set-cookie', 'www-authenticate', 'location', 'content-type', 'content-length', 'etag', 'x-robots-tag']) assert.equal(hidden.headers.get(name), missing.headers.get(name), `${path} ${name}`); };
  await symlink(join(plays, 'secret-demo'), join(plays, 'alias-demo')); await mkdir(join(plays, 'Upper-Demo')); await writeFile(join(plays, 'Upper-Demo', 'index.html'), 'upper');
  await rm(shared, { force: true });   // no list: nothing is shared
  for (const path of ['/play/owner-demo/', '/play/secret-demo/', '/play/owner-demo/Build/a.js']) await same(path);
  assert.equal((await call('/play/owner-demo/', {})).status, 200); assert.equal((await call('/play/secret-demo/')).status, 200);
  assert.deepEqual((await names(path => guest(path))).games, []);
  const all = await names(path => call(path)); assert.ok(all.games.includes('owner-demo') && all.ownerOnly.includes('owner-demo') && all.ownerOnly.includes('secret-demo'));
  await writeFile(shared, '# comment\n\n  owner-demo  \n   # indented comment\nghost-demo\n');   // takes effect without a restart
  assert.equal((await guest('/play/owner-demo/')).status, 200); assert.equal((await guest('/play/owner-demo/Build/a.js')).status, 200);
  await same('/play/secret-demo/'); await same('/play/ghost-demo/'); await same('/play/shared.txt'); await same('/play/shared.txt/');
  const mine = await names(path => guest(path)); assert.deepEqual(mine.games, ['owner-demo']); assert.equal('ownerOnly' in mine, false);
  const owner = await names(path => call(path)); assert.ok(owner.games.includes('secret-demo') && !owner.ownerOnly.includes('owner-demo') && owner.ownerOnly.includes('secret-demo') && !owner.games.includes('ghost-demo'));
  assert.equal((await call('/play/shared.txt')).status, 404); assert.equal((await call('/play/owner-demo/shared.txt')).status, 404);
  const redirects = [];   // the slash-less redirect is the same for shared, unshared and missing slugs
  for (const slug of ['owner-demo', 'secret-demo', 'nope']) { const r = await call(`/play/${slug}`, { headers, redirect: 'manual' }, false); redirects.push([r.status, r.headers.get('location')]); assert.deepEqual(redirects.at(-1), [302, `/play/${slug}/`]); }
  const etag = (await call('/play/secret-demo/')).headers.get('etag'), probe = async (path, options) => { const r = await call(path, { ...options, headers: { ...options.headers, ...headers } }, false); return [r.status, await r.text()]; };
  for (const options of [{ method: 'HEAD' }, { headers: { 'If-None-Match': etag } }]) assert.deepEqual(await probe('/play/secret-demo/', options), await probe('/play/nope/', options));
  await writeFile(shared, '\uFEFFowner-demo\r\nsecret-demo # not a comment here\r\n');   // BOM and CRLF are fine, a trailing comment breaks only that line
  assert.equal((await guest('/play/owner-demo/')).status, 200); await same('/play/secret-demo/');
  await writeFile(shared, 'alias-demo\nupper-demo\nUpper-Demo\n');   // links and other-case folders are not games, whatever the disk is
  for (const path of ['/play/alias-demo/', '/play/upper-demo/', '/play/Upper-Demo/']) assert.ok([200, 404].includes((await call(path)).status) && (await guest(path)).status === 404, path);
  const listed = (await names(path => guest(path))).games, ownerListed = (await names(path => call(path))).games;
  for (const slug of ['alias-demo', 'upper-demo']) assert.ok(!listed.includes(slug) && !ownerListed.includes(slug), slug);
  await rm(shared, { force: true });
});
