import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STELLA_PERSONA, STELLA_ROLE, STELLA_VOICE } from '../lib/persona.mjs';
import { createResearchRunner, RUNNER_DEPENDENCIES } from '../lib/stella-research/runner.mjs';
import { createInsightSubmitter, parseInsightCommand } from '../lib/insight/trigger.mjs';
import { queriesMessages, outlineMessages, draftMessages } from '../lib/insight/writer.mjs';
import { createLeakGuard } from '../lib/stella-research/leak-guard.mjs';
import { renderPack } from '../lib/stella-research/pack.mjs';
import { pack } from './fixtures/insight-fixture.mjs';

const lib = resolve(dirname(fileURLToPath(import.meta.url)), '../lib');
const FORBIDDEN = ['team-library', 'library-agent', 'morae-tasks', 'maintenance-context', 'planner', 'ideas', 'sketch-workflow', 'news-store', 'chat-store', 'chat-agent', 'library-maintenance', 'telegram-agent', 'chat-upstream'];
const INSIGHT_FILES = [...readdirSync(join(lib, 'stella-research')).map(f => `stella-research/${f}`), ...readdirSync(join(lib, 'insight')).map(f => `insight/${f}`), 'insights-store.mjs', 'insight-render.mjs', 'insight-telegram.mjs', 'insight-routes.mjs'];

function closure(file, seen = new Set()) {
  const path = resolve(lib, file);
  if (seen.has(path)) return seen;
  seen.add(path);
  const source = readFileSync(path, 'utf8');
  for (const m of source.matchAll(/(?:import|export)\s[^'"]*?from\s*['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
    const target = resolve(dirname(path), m[1] || m[2]);
    if (target.startsWith(lib)) closure(target.slice(lib.length + 1), seen);
    else seen.add(target);
  }
  return seen;
}

test('insight modules never reach the library, tasks, planner, ideas, news or chat history, directly or through imports', () => {
  for (const file of INSIGHT_FILES) {
    const names = [...closure(file)].map(p => p.split('/').at(-1).replace(/\.mjs$/, ''));
    for (const banned of FORBIDDEN) assert.ok(!names.includes(banned), `${file} reaches ${banned}`);
  }
});

test('the runner accepts exactly the fixed dependency list and refuses anything else', () => {
  assert.deepEqual([...RUNNER_DEPENDENCIES], ['upstream', 'search', 'fetchSource', 'store', 'clock', 'isBusy', 'lock', 'notify']);
  const ok = Object.fromEntries(RUNNER_DEPENDENCIES.map(k => [k, () => {}]));
  assert.throws(() => createResearchRunner({ ...ok, library: {} }, { leakGuard: createLeakGuard(), auto: false }), /library/);
  for (const extra of ['planner', 'ideas', 'news', 'teamTasks', 'chatStore', 'persona']) assert.throws(() => createResearchRunner({ ...ok, [extra]: {} }, { leakGuard: createLeakGuard(), auto: false }), new RegExp(extra));
  createResearchRunner(ok, { leakGuard: createLeakGuard(), auto: false }).close();
});

test('the persona is split without changing it, and insight prompts carry the voice only', () => {
  assert.equal(STELLA_PERSONA, `${STELLA_ROLE}\n${STELLA_VOICE}`);
  assert.match(STELLA_ROLE, /모래게임즈 어드민/);
  assert.doesNotMatch(STELLA_VOICE, /모래게임즈|어드민|태스크/);
  const topic = { text: '로컬 모델', direction: '', exclude: [] };
  const prompts = [queriesMessages({ topic }), outlineMessages({ topic, packText: renderPack(pack()) }), draftMessages({ topic, outline: { thesis: 't', outline: [] }, packText: renderPack(pack()) })].flat();
  for (const message of prompts) {
    assert.doesNotMatch(message.content, /모래게임즈|어드민|MoraeGames|태스크/);
    assert.ok(!message.content.includes(STELLA_ROLE));
    if (message.role === 'system') assert.ok(message.content.includes(STELLA_VOICE));
  }
});

test('the chat trigger is a plain rule and hands over the topic string only', () => {
  assert.deepEqual(parseInsightCommand('인사이트 로컬 모델 동향'), { topicText: '로컬 모델 동향' });
  assert.deepEqual(parseInsightCommand('인사이트   3'), { topicNumber: 3 });
  for (const text of ['인사이트 결과 알려 줘', '인사이트 어때?', '인사이트 상태', '인사이트', '인사이트 a', '안녕 인사이트 로컬', '인사이트 줄\n바꿈', '인사이트 ' + 'x'.repeat(201)]) assert.equal(parseInsightCommand(text), null, text);
  const seen = [];
  const store = { getTopic: () => null, createJob: arg => { seen.push(arg); return { job: { code: 'AB12' }, duplicate: false }; } };
  const submitter = createInsightSubmitter({ store, leakGuard: createLeakGuard() });
  const result = submitter.submit({ text: '로컬 모델', trigger: 'chat', requestKey: 'chat:abcd' });
  assert.equal(result.ok, true);
  assert.deepEqual(Object.keys(seen[0]).sort(), ['requestKey', 'topicId', 'topicText', 'trigger']);
});

test('topics with blocked words are refused before anything is created or searched', () => {
  let created = 0;
  const store = { getTopic: () => null, createJob: () => { created++; } };
  const submitter = createInsightSubmitter({ store, leakGuard: createLeakGuard({ terms: () => ['비밀프로젝트'] }) });
  for (const text of ['모래게임즈 매출', 'ProjectP 출시', 'Project P', '모 래 게 임 즈', 'MORAEGAMES', '어드민 태스크', 'a@b.com 정리', '비밀 프로젝트 소개', '10.0.0.5 서버']) assert.equal(submitter.submit({ text, trigger: 'chat', requestKey: 'chat:abcd' }).ok, false, text);
  assert.equal(created, 0);
  for (const text of ['BlindMaze2', 'ProjectP3', 'MoraeGames2026', 'blind maze 2 출시']) assert.equal(createLeakGuard().check(text).ok, false, text);
  assert.equal(createLeakGuard().check('스텔라와 니지카의 별빛공방 이야기, project plan').ok, true);
});

test('the sentence step is pure: spots.mjs imports only the renderer and the limits', () => {
  const source = readFileSync(join(lib, 'insight/spots.mjs'), 'utf8');
  const imports = [...source.matchAll(/^import[^'"]*from\s*['"]([^'"]+)['"]/gm)].map(m => m[1]).sort();
  assert.deepEqual(imports, ['../insight-render.mjs', '../stella-research/limits.mjs']);
  assert.ok(!/\b(await|async|fetch|setTimeout|Date\.now|Math\.random)\b/.test(source));
  assert.ok(INSIGHT_FILES.includes('insight/spots.mjs'));
});

test('the runner still takes exactly eight injected things and imports only inside the insight set (the daily suggestion adds schedule.mjs, nothing outside)', () => {
  assert.equal(RUNNER_DEPENDENCIES.length, 8);
  assert.deepEqual([...RUNNER_DEPENDENCIES], ['upstream', 'search', 'fetchSource', 'store', 'clock', 'isBusy', 'lock', 'notify']);
  const source = readFileSync(join(lib, 'stella-research/runner.mjs'), 'utf8');
  const local = [...source.matchAll(/^import[^'"]*from\s*['"](\.[^'"]+)['"]/gm)].map(m => resolve(lib, 'stella-research', m[1]).slice(lib.length + 1));
  assert.ok(local.includes('insight/schedule.mjs'));
  for (const file of local) assert.ok(INSIGHT_FILES.includes(file), `${file} is outside the insight set`);
  assert.ok(!/from\s*['"]\.\.\/insights-store/.test(source));   // the store arrives by injection, never by import
});
