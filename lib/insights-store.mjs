import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { assert } from './validation.mjs';
import { LIMITS } from './stella-research/limits.mjs';
import { parseBody } from './insight-render.mjs';
import { latestSlot, slotGapsOk, TIME_PATTERN } from './insight/schedule.mjs';

/** Insight board storage. The chat server owns every write; the portfolio server only calls createInsightsReader().
 * Pure SQLite and plain data: no persona, planner, library or chat imports (spec §5). */
export const ACTIVE_STATES = Object.freeze(['queued', 'researching', 'outlining', 'drafting', 'checking', 'reviewing']);
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const REPORT_TRIES = 3;
/** An automatic run that found no news is not reported job by job: the scheduler follows up with the next topic and tells once per round (spec §8.3, §14.4). With `topicTries` at 1 there is no follow-up, so every job is reported as before. */
const QUIET_ROUND = LIMITS.schedule.topicTries > 1 ? "AND NOT (trigger='schedule' AND failure IN ('no_news','too_few_sources'))" : '';
const JOB_JSON = ['queries', 'pack', 'outline', 'checks', 'review', 'findings'];
const JOB_FIELDS = ['state', 'step', 'draftRev', 'autoFixUsed', 'redrafts', 'interruptions', 'deferrals', 'queries', 'pack', 'outline', 'draft', 'checks', 'review', 'failure', 'note', 'startedAt', 'lengthExpanded', 'spotFixUsed', 'pruneUsed', 'findings'];
const SCHEMA = `
CREATE TABLE IF NOT EXISTS insight_topics (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, direction TEXT NOT NULL, exclude TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, lastUsedAt TEXT, createdAt TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS insight_jobs (id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, topicId INTEGER, topicText TEXT NOT NULL, trigger TEXT NOT NULL, state TEXT NOT NULL, step TEXT, draftRev INTEGER NOT NULL DEFAULT 1, autoFixUsed INTEGER NOT NULL DEFAULT 0, redrafts INTEGER NOT NULL DEFAULT 0, interruptions INTEGER NOT NULL DEFAULT 0, deferrals INTEGER NOT NULL DEFAULT 0, queries TEXT, pack TEXT, outline TEXT, draft TEXT, checks TEXT, review TEXT, failure TEXT, note TEXT, requestKey TEXT NOT NULL UNIQUE, createdAt TEXT NOT NULL, startedAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS insight_jobs_state ON insight_jobs(state, createdAt);
CREATE TABLE IF NOT EXISTS insight_posts (id TEXT PRIMARY KEY, jobId TEXT NOT NULL UNIQUE, draftRev INTEGER NOT NULL, digest TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, body TEXT NOT NULL, tags TEXT NOT NULL, topic TEXT NOT NULL, status TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'public', author TEXT NOT NULL DEFAULT 'stella', revision INTEGER NOT NULL DEFAULT 1, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, publishedAt TEXT, unpublishedAt TEXT, unpublishReason TEXT, editedByOwner INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS insight_posts_public ON insight_posts(status, publishedAt DESC);
CREATE TABLE IF NOT EXISTS insight_sources (postId TEXT NOT NULL, n INTEGER NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL, publisher TEXT NOT NULL, publishedAt TEXT, fetchedAt TEXT NOT NULL, method TEXT NOT NULL, PRIMARY KEY (postId, n));
CREATE TABLE IF NOT EXISTS insight_approvals (id TEXT PRIMARY KEY, postId TEXT NOT NULL, draftRev INTEGER NOT NULL, digest TEXT NOT NULL, status TEXT NOT NULL, createdAt TEXT NOT NULL, expiresAt TEXT NOT NULL, sentAt TEXT, decidedAt TEXT, telegramChatId TEXT, telegramMessageId INTEGER, decisionUpdateId INTEGER UNIQUE);
CREATE INDEX IF NOT EXISTS insight_approvals_post ON insight_approvals(postId, createdAt);
CREATE TABLE IF NOT EXISTS insight_suggestions (id TEXT PRIMARY KEY, jobId TEXT, name TEXT NOT NULL, direction TEXT NOT NULL, status TEXT NOT NULL, createdAt TEXT NOT NULL, expiresAt TEXT NOT NULL, sentAt TEXT, decidedAt TEXT, telegramChatId TEXT, telegramMessageId INTEGER, decisionUpdateId INTEGER UNIQUE);
CREATE TABLE IF NOT EXISTS insight_schedule (id INTEGER PRIMARY KEY CHECK (id=1), enabled INTEGER NOT NULL DEFAULT 0, days TEXT NOT NULL, time TEXT NOT NULL, lastSlot TEXT, lastOutcome TEXT, lastAt TEXT);
CREATE TABLE IF NOT EXISTS insight_events (id INTEGER PRIMARY KEY AUTOINCREMENT, jobId TEXT, postId TEXT, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, revision INTEGER, approvalId TEXT, detail TEXT);`;

const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])])) : value;
export const insightDigest = ({ title, summary, body, tags, visibility, sources }) => createHash('sha256').update(JSON.stringify(stable({ title, summary, body, tags, visibility, sources: sources.map(s => [s.n, s.url]) }))).digest('hex');
const jsonOrNull = value => value === undefined || value === null ? null : JSON.stringify(value);
const parse = text => { if (text == null) return null; try { return JSON.parse(text); } catch { return null; } };

function validateContent(input) {
  const { title, summary, body, tags = [], visibility = 'public' } = input;
  const { body: limit } = LIMITS;
  assert(typeof title === 'string' && title.trim() && title.length <= limit.title && !/[\n\r]/.test(title), `제목은 한 줄, ${limit.title}자 이내여야 해요.`);
  assert(typeof summary === 'string' && summary.trim() && summary.length <= limit.summary, `요약은 ${limit.summary}자 이내여야 해요.`);
  assert(typeof body === 'string' && body.trim() && body.length <= limit.stored, `본문은 ${limit.stored}자 이내여야 해요.`);
  assert(Array.isArray(tags) && tags.length <= 5 && tags.every(t => typeof t === 'string' && t.trim() && t.length <= 20 && !/[\n\r]/.test(t)), '태그는 20자 이내로 5개까지예요.');
  assert(['public', 'members'].includes(visibility), '공개 범위를 확인해 주세요.');
  return { title: title.trim(), summary: summary.trim(), body: body.trim(), tags: [...new Set(tags.map(t => t.trim()))], visibility };
}
function validateSources(sources) {
  assert(Array.isArray(sources) && sources.length >= 1 && sources.length <= 12, '출처가 필요해요.');
  return sources.map((s, i) => {
    let url; try { url = new URL(s.url); } catch { assert(false, '출처 주소를 확인해 주세요.'); }
    assert(url.protocol === 'https:' && !url.username && !url.password, '출처는 HTTPS 주소여야 해요.');
    return { n: Number.isInteger(s.n) ? s.n : i + 1, title: String(s.title || url.hostname).slice(0, 250), url: url.href, publisher: String(s.publisher || '').slice(0, 120), publishedAt: /^\d{4}-\d{2}-\d{2}$/.test(s.publishedAt || '') ? s.publishedAt : null, method: s.method === 'original' ? 'original' : 'snippet' };
  });
}

function checkTopicFields(direction, exclude) {
  assert(typeof direction === 'string' && direction.length <= LIMITS.topicDirection, `방향은 ${LIMITS.topicDirection}자 이내예요.`);
  assert(Array.isArray(exclude) && exclude.length <= LIMITS.topicExclude && exclude.every(x => typeof x === 'string' && x.trim() && x.length <= 40), '제외어는 40자 이내로 10개까지예요.');
}
/** An intake refusal that callers can tell apart without reading the message (spec §14.2). */
const refuse = (ok, message, status, reason) => { if (!ok) throw Object.assign(new Error(message), { status, reason }); };

const publicSources = rows => rows.map(s => ({ n: s.n, title: s.title, url: s.url, publisher: s.publisher, publishedAt: s.publishedAt, method: s.method }));
function publicView(post, sources) {
  return { id: post.id, title: post.title, summary: post.summary, tags: parse(post.tags) || [], topic: post.topic, author: post.author, visibility: post.visibility, publishedAt: post.publishedAt, updatedAt: post.updatedAt, blocks: parseBody(post.body), sources: publicSources(sources) };
}
const listItem = post => ({ id: post.id, title: post.title, summary: post.summary, tags: parse(post.tags) || [], topic: post.topic, author: post.author, visibility: post.visibility, publishedAt: post.publishedAt });

export function createInsightsStore({ file, clock = () => new Date() }) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
  db.exec(SCHEMA);
  const jobColumns = db.prepare('PRAGMA table_info(insight_jobs)').all().map(c => c.name);
  for (const column of ['reportedRev', 'reportTries', 'lengthExpanded', 'spotFixUsed', 'pruneUsed']) if (!jobColumns.includes(column)) db.exec(`ALTER TABLE insight_jobs ADD COLUMN ${column} INTEGER${column === 'reportedRev' ? '' : ' NOT NULL DEFAULT 0'}`);
  if (!jobColumns.includes('reportedRev')) {
    // First start with this column: jobs that stopped before today's stop reports existed are marked reported, except those that stopped in the last 24 hours (an old notice cannot be told apart).
    db.prepare("UPDATE insight_jobs SET reportedRev=draftRev WHERE state IN ('held','failed') AND updatedAt<?").run(new Date(clock().getTime() - 86400000).toISOString());
  }
  try { chmodSync(dirname(file), 0o700); chmodSync(file, 0o600); } catch { /* shared test directories */ }
  migrate();
  /** New columns, added in one transaction with a per-column existence check: a start that dies halfway leaves nothing behind, and the next start finishes the job (spec §14.1). */
  function migrate() {
    const columnsOf = table => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
    db.exec('BEGIN IMMEDIATE');
    try {
      const schedule = columnsOf('insight_schedule'), topics = columnsOf('insight_topics');
      for (const [column, type] of [['times', 'TEXT'], ['perDay', 'INTEGER'], ['autoRegister', 'INTEGER NOT NULL DEFAULT 1'], ['indexAllowed', 'INTEGER NOT NULL DEFAULT 0'], ['suggestDaily', 'INTEGER NOT NULL DEFAULT 1'], ['lastSuggestSlot', 'TEXT'], ['lastSuggestOutcome', 'TEXT']]) if (!schedule.has(column)) db.exec(`ALTER TABLE insight_schedule ADD COLUMN ${column} ${type}`);
      if (!columnsOf('insight_jobs').has('findings')) db.exec('ALTER TABLE insight_jobs ADD COLUMN findings TEXT');
      if (!topics.has('source')) db.exec("ALTER TABLE insight_topics ADD COLUMN source TEXT NOT NULL DEFAULT 'owner'");
      // A row without `times` still has the single-time settings: the single `time` and the 1~2 weekdays become the new defaults (3 slots, every day). An enabled run is marked as having handled the latest new slot, so nothing fires on deploy.
      const old = db.prepare('SELECT enabled FROM insight_schedule WHERE id=1 AND times IS NULL').get(), { defaultDays: days, defaultTimes: times } = LIMITS.schedule;
      if (old) db.prepare('UPDATE insight_schedule SET days=?, times=?, lastSlot=? WHERE id=1').run(JSON.stringify(days), JSON.stringify(times), old.enabled ? latestSlot({ now: clock(), days, times }) : null);
      db.exec('COMMIT');
    } catch (error) { try { db.exec('ROLLBACK'); } catch { /* already closed */ } throw error; }
  }
  const now = () => clock().toISOString();
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); db.exec('COMMIT'); return value; } catch (error) { try { db.exec('ROLLBACK'); } catch { /* already closed */ } throw error; }
  }
  const event = (actor, action, { jobId = null, postId = null, revision = null, approvalId = null, detail = null } = {}) =>
    run('INSERT INTO insight_events (jobId,postId,at,actor,action,revision,approvalId,detail) VALUES (?,?,?,?,?,?,?,?)', jobId, postId, now(), actor, action, revision, approvalId, detail && String(detail).slice(0, 300));

  const jobRow = row => row && { ...row, topicId: row.topicId ?? null, ...Object.fromEntries(JOB_JSON.map(k => [k, parse(row[k])])) };
  const getJob = ref => ref ? jobRow(get('SELECT * FROM insight_jobs WHERE id=? OR code=?', String(ref), String(ref).toUpperCase())) : null;
  const postRow = row => row && { ...row, tags: parse(row.tags) || [], editedByOwner: !!row.editedByOwner };
  const postSources = id => all('SELECT * FROM insight_sources WHERE postId=? ORDER BY n', id);
  const newCode = () => { for (;;) { const code = Array.from(randomBytes(4), b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join(''); if (!get('SELECT 1 FROM insight_jobs WHERE code=?', code)) return code; } };
  const newApproval = (post, jobId) => {
    const id = randomBytes(16).toString('base64url'), created = clock();
    run("INSERT INTO insight_approvals (id,postId,draftRev,digest,status,createdAt,expiresAt) VALUES (?,?,?,?,'pending',?,?)", id, post.id, post.draftRev, post.digest, created.toISOString(), new Date(created.getTime() + LIMITS.approvalMs).toISOString());
    event('stella', 'approval_requested', { jobId, postId: post.id, revision: post.revision, approvalId: id });
    return get('SELECT * FROM insight_approvals WHERE id=?', id);
  };
  const supersedeOpen = postId => run(`UPDATE insight_approvals SET status='superseded', decidedAt=? WHERE postId=? AND status IN ('pending','sending','sent')`, now(), postId);
  const koreaDayStart = () => { const t = clock().getTime(), local = new Date(t + 9 * 3600000); return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - 9 * 3600000).toISOString(); };

  function updateJob(id, patch) {
    const keys = Object.keys(patch);
    assert(keys.every(k => JOB_FIELDS.includes(k)), '작업 항목을 확인해 주세요.');
    if (!keys.length) return getJob(id);
    const values = keys.map(k => JOB_JSON.includes(k) ? jsonOrNull(patch[k]) : patch[k] ?? null);
    run(`UPDATE insight_jobs SET ${keys.map(k => `${k}=?`).join(',')}, updatedAt=? WHERE id=?`, ...values, now(), id);
    return getJob(id);
  }

  const store = {
    file,
    db,
    // ---- topics
    addTopic({ name, direction = '', exclude = [], source = 'owner' }) {
      assert(['owner', 'auto'].includes(source), '주제 출처를 확인해 주세요.');
      assert(typeof name === 'string' && name.trim().length >= 2 && name.trim().length <= LIMITS.topicName && !/[\n\r]/.test(name), `주제 이름은 2~${LIMITS.topicName}자예요.`);
      checkTopicFields(direction, exclude);
      assert(!get('SELECT 1 FROM insight_topics WHERE name=?', name.trim()), '같은 이름의 주제가 있어요.', 409);
      const result = run('INSERT INTO insight_topics (name,direction,exclude,source,createdAt) VALUES (?,?,?,?,?)', name.trim(), direction.trim(), JSON.stringify(exclude.map(x => x.trim())), source, now());
      return store.getTopic(Number(result.lastInsertRowid));
    },
    /** Only the direction and the excluded words change; the name stays, so past posts keep their link (spec §14.4). */
    updateTopic(id, { direction, exclude }) {
      const current = store.getTopic(id);
      assert(current, '주제를 찾을 수 없어요.', 404);
      checkTopicFields(direction, exclude);
      // an owner's edit of the direction makes it the owner's own instruction (an auto-registered direction is only a reference, spec §15.5)
      run('UPDATE insight_topics SET direction=?, exclude=?, source=? WHERE id=?', direction.trim(), JSON.stringify(exclude.map(x => x.trim())), direction.trim() !== current.direction ? 'owner' : current.source, id);
      return store.getTopic(id);
    },
    /** Each topic's latest job: {topicId, code, state, failure, trigger}. */
    topicLastJobs() { return all("SELECT topicId, code, state, failure, trigger FROM insight_jobs WHERE rowid IN (SELECT MAX(rowid) FROM insight_jobs WHERE topicId IS NOT NULL GROUP BY topicId)"); },
    /** A topic's earlier posts (not counting `exceptJobId`): {latestAt, urls}, or null for the first one. */
    topicHistory(topicId, exceptJobId = '') {
      const posts = all("SELECT p.id id, p.createdAt createdAt FROM insight_posts p JOIN insight_jobs j ON j.id=p.jobId WHERE j.topicId=? AND p.status IN ('review','published','unpublished') AND j.id!=? ORDER BY p.createdAt DESC", topicId, exceptJobId);
      if (!posts.length) return null;
      return { latestAt: posts[0].createdAt, urls: all(`SELECT url FROM insight_sources WHERE postId IN (${posts.map(() => '?').join(',')})`, ...posts.map(p => p.id)).map(r => r.url) };
    },
    /** Removes a topic from the list. Past posts keep their text; a suggestion of the same name stays in the 90-day history, so it is not offered again. */
    deleteTopic(id) { assert(store.getTopic(id), '주제를 찾을 수 없어요.', 404); run('DELETE FROM insight_topics WHERE id=?', id); event('owner', 'topic_deleted', { detail: id }); },
    getTopic(id) { const t = get('SELECT * FROM insight_topics WHERE id=?', id); return t && { ...t, exclude: parse(t.exclude) || [], enabled: !!t.enabled }; },
    listTopics() { return all('SELECT * FROM insight_topics ORDER BY id').map(t => ({ ...t, exclude: parse(t.exclude) || [], enabled: !!t.enabled })); },
    setTopicEnabled(id, enabled) { assert(store.getTopic(id), '주제를 찾을 수 없어요.', 404); run('UPDATE insight_topics SET enabled=? WHERE id=?', enabled ? 1 : 0, id); return store.getTopic(id); },

    // ---- automatic run settings (a single row; off until the owner turns it on)
    getSchedule() {
      const row = get('SELECT * FROM insight_schedule WHERE id=1'), { defaultDays, defaultTimes, perDayMax } = LIMITS.schedule;
      const times = parse(row?.times) || [...defaultTimes];
      return { enabled: !!row?.enabled, days: parse(row?.days) || [...defaultDays], times, time: times[0], perDay: row?.perDay ?? perDayMax, autoRegister: row ? !!row.autoRegister : true, indexAllowed: !!row?.indexAllowed, suggestDaily: row ? !!row.suggestDaily : true, lastSuggestSlot: row?.lastSuggestSlot ?? null, lastSuggestOutcome: row?.lastSuggestOutcome ?? null, lastSlot: row?.lastSlot ?? null, lastOutcome: row?.lastOutcome ?? null, lastAt: row?.lastAt ?? null };
    },
    /** Fields left out keep their value, so an old client that sends `{enabled, days, time}` still works (`time` = one slot). Turning it on, or changing the days or times, marks the latest slot as already handled, so nothing runs the moment the owner saves. */
    setSchedule(input) {
      const old = store.getSchedule(), { maxDays, maxTimes, minGapMin, perDayMax } = LIMITS.schedule;
      const enabled = input.enabled ?? old.enabled, days = input.days ?? old.days, perDay = input.perDay ?? old.perDay, autoRegister = input.autoRegister ?? old.autoRegister, indexAllowed = input.indexAllowed ?? old.indexAllowed, suggestDaily = input.suggestDaily ?? old.suggestDaily;
      const times = input.times ?? (input.time !== undefined ? [input.time] : old.times);
      assert(typeof enabled === 'boolean' && typeof autoRegister === 'boolean' && typeof indexAllowed === 'boolean' && typeof suggestDaily === 'boolean', '켜기·끄기 값을 확인해 주세요.');
      assert(Array.isArray(days) && days.length >= 1 && days.length <= maxDays && new Set(days).size === days.length && days.every(d => Number.isInteger(d) && d >= 0 && d <= 6), `요일은 1~${maxDays}개예요.`);
      assert(Array.isArray(times) && times.length >= 1 && times.length <= maxTimes && new Set(times).size === times.length && times.every(t => typeof t === 'string' && TIME_PATTERN.test(t)), `시각은 HH:MM 형식으로 1~${maxTimes}개예요.`);
      assert(slotGapsOk(times, minGapMin, days), `시각 사이는 ${minGapMin}분 이상 띄워 주세요(작업 한 편이 끝나야 다음이 돌아요).`);
      assert(Number.isInteger(perDay) && perDay >= 1 && perDay <= perDayMax, `하루 한도는 1~${perDayMax}편이에요.`);
      const sortedDays = [...days].sort((a, b) => a - b), sortedTimes = [...times].sort();
      const changed = !old.enabled || JSON.stringify(old.times) !== JSON.stringify(sortedTimes) || JSON.stringify(old.days) !== JSON.stringify(sortedDays);
      const lastSlot = enabled && changed ? latestSlot({ now: clock(), days: sortedDays, times: sortedTimes }) : old.lastSlot;
      run('INSERT INTO insight_schedule (id,enabled,days,time,times,perDay,autoRegister,indexAllowed,suggestDaily,lastSlot,lastOutcome,lastAt) VALUES (1,?,?,?,?,?,?,?,?,?,NULL,NULL) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled, days=excluded.days, time=excluded.time, times=excluded.times, perDay=excluded.perDay, autoRegister=excluded.autoRegister, indexAllowed=excluded.indexAllowed, suggestDaily=excluded.suggestDaily, lastSlot=excluded.lastSlot', enabled ? 1 : 0, JSON.stringify(sortedDays), sortedTimes[0], JSON.stringify(sortedTimes), perDay, autoRegister ? 1 : 0, indexAllowed ? 1 : 0, suggestDaily ? 1 : 0, lastSlot);
      return store.getSchedule();
    },
    /** `lastSlot` is left alone when omitted (a busy refusal is retried within the grace time). */
    recordSchedule({ lastSlot, outcome }) {
      if (!get('SELECT 1 FROM insight_schedule WHERE id=1')) { const d = store.getSchedule(); run('INSERT INTO insight_schedule (id,enabled,days,time,times,perDay,autoRegister,indexAllowed) VALUES (1,0,?,?,?,?,?,?)', JSON.stringify(d.days), d.time, JSON.stringify(d.times), d.perDay, d.autoRegister ? 1 : 0, d.indexAllowed ? 1 : 0); }
      run('UPDATE insight_schedule SET lastSlot=COALESCE(?,lastSlot), lastOutcome=?, lastAt=? WHERE id=1', lastSlot ?? null, outcome, now());
    },

    /** The daily suggestion's own record (spec §15.7), kept apart from the run's `lastSlot`/`lastOutcome`. `slot` is left alone when omitted. */
    recordSuggest({ slot, outcome }) {
      if (!get('SELECT 1 FROM insight_schedule WHERE id=1')) { const d = store.getSchedule(); run('INSERT INTO insight_schedule (id,enabled,days,time,times,perDay,autoRegister,indexAllowed) VALUES (1,0,?,?,?,?,?,?)', JSON.stringify(d.days), d.time, JSON.stringify(d.times), d.perDay, d.autoRegister ? 1 : 0, d.indexAllowed ? 1 : 0); }
      run('UPDATE insight_schedule SET lastSuggestSlot=COALESCE(?,lastSuggestSlot), lastSuggestOutcome=? WHERE id=1', slot ?? null, outcome);
      event('stella', 'suggest_daily', { detail: outcome });
    },
    /** Name of the newest suggestion made (any status), for the «마지막 제안» line. */
    latestSuggestionName() { return get('SELECT name FROM insight_suggestions ORDER BY createdAt DESC, rowid DESC LIMIT 1')?.name ?? null; },
    /** The newest job of the last `days` days that still holds a source pack and is not withdrawn and not being worked on (stored, held, published, or failed with a kept pack such as no_news): the daily suggestion's material. */
    latestPackJob(days) {
      const since = new Date(clock().getTime() - days * 86400000).toISOString();
      return jobRow(get(`SELECT * FROM insight_jobs WHERE pack IS NOT NULL AND updatedAt>=? AND state!='withdrawn' AND state NOT IN (${ACTIVE_STATES.map(() => '?').join(',')}) ORDER BY updatedAt DESC, rowid DESC LIMIT 1`, since, ...ACTIVE_STATES));
    },

    // ---- topic suggestions (spec §15): a new topic the model noticed while writing, offered to the owner
    /** True when another suggestion may be made now (daily, weekly and open caps); the runner asks before spending a model call. */
    suggestionRoom() {
      const { suggest } = LIMITS, weekAgo = new Date(clock().getTime() - 7 * 86400000).toISOString();
      return get('SELECT COUNT(*) n FROM insight_suggestions WHERE createdAt>=?', weekAgo).n < suggest.perWeek
        && get('SELECT COUNT(*) n FROM insight_suggestions WHERE createdAt>=?', koreaDayStart()).n < suggest.perDay
        && get("SELECT COUNT(*) n FROM insight_suggestions WHERE status IN ('pending','sending','sent','send_failed') AND expiresAt>?", now()).n < suggest.openMax;
    },
    /** Returns the new row (with `topic` when it was registered by itself), or null when a daily, weekly or open cap is reached (never throws for a cap). Name checks happen in suggest.mjs. */
    addSuggestion({ name, direction, jobId = null }) {
      const { suggest } = LIMITS;
      assert(typeof name === 'string' && name.trim().length >= 2 && name.trim().length <= LIMITS.topicName && typeof direction === 'string' && direction.trim() && direction.length <= LIMITS.topicDirection, '제안 내용을 확인해 주세요.');
      return tx(() => {
        if (!store.suggestionRoom()) return null;
        const id = randomBytes(16).toString('base64url'), created = clock();
        run("INSERT INTO insight_suggestions (id,jobId,name,direction,status,createdAt,expiresAt) VALUES (?,?,?,?,'pending',?,?)", id, jobId, name.trim(), direction.trim(), created.toISOString(), new Date(created.getTime() + suggest.expiresMs).toISOString());
        event('stella', 'suggestion_created', { jobId, detail: name.trim() });
        const row = get('SELECT * FROM insight_suggestions WHERE id=?', id);
        // Auto-registration (spec §15.5): the suggestion becomes an enabled topic right away, unless the switch is off, the active topics are at the cap, or the name is taken. Then it stays an ordinary open suggestion for the owner.
        if (store.getSchedule().autoRegister && get('SELECT COUNT(*) n FROM insight_topics WHERE enabled=1').n < suggest.activeTopicsMax && !get('SELECT 1 FROM insight_topics WHERE name=?', row.name)) {
          const topic = store.addTopic({ name: row.name, direction: row.direction, source: 'auto' });
          run("UPDATE insight_suggestions SET status='auto_registered', decidedAt=? WHERE id=?", now(), id);
          event('stella', 'suggestion_auto_registered', { jobId, detail: row.name });
          return { ...get('SELECT * FROM insight_suggestions WHERE id=?', id), topic };
        }
        return row;
      });
    },
    /** Names of suggestions from the last `days` days, whatever happened to them (a dismissed one is never offered again). */
    recentSuggestionNames(days = LIMITS.suggest.recentDays) { return all('SELECT name FROM insight_suggestions WHERE createdAt>=?', new Date(clock().getTime() - days * 86400000).toISOString()).map(r => r.name); },
    /** Read-only: an open suggestion past its time shows as expired, but only the Telegram tick closes it (so its buttons get removed). */
    listSuggestions({ limit = 20 } = {}) {
      return all("SELECT id,name,direction,status,createdAt,expiresAt,decidedAt FROM insight_suggestions ORDER BY (status IN ('pending','sending','sent','send_failed')) DESC, createdAt DESC LIMIT ?", Math.min(limit, 100))
        .map(r => ['pending', 'sending', 'sent', 'send_failed'].includes(r.status) && r.expiresAt <= now() ? { ...r, status: 'expired' } : r);
    },
    /** The next auto-registered topic whose quiet notice has not gone out (last 24 hours); marked as sent at claim time. */
    claimNextAutoNotice() {
      return tx(() => {
        const row = get("SELECT * FROM insight_suggestions WHERE status='auto_registered' AND sentAt IS NULL AND createdAt>? ORDER BY createdAt LIMIT 1", new Date(clock().getTime() - 86400000).toISOString());
        if (row) run('UPDATE insight_suggestions SET sentAt=? WHERE id=?', now(), row.id);
        return row;
      });
    },
    markAutoNoticeSent(id, { chatId, messageId }) { return run("UPDATE insight_suggestions SET telegramChatId=?, telegramMessageId=? WHERE id=? AND status='auto_registered'", String(chatId), messageId, id).changes === 1; },
    /** [끄기] under the notice: disables that auto-registered topic. outcome: off | duplicate | invalid. Never calls a model. */
    turnOffAutoTopic({ id, updateId, chatId, messageId }) {
      if (!Number.isSafeInteger(updateId)) return { outcome: 'invalid' };
      try {
        return tx(() => {
          const row = get('SELECT * FROM insight_suggestions WHERE id=?', String(id));
          if (!row || row.status !== 'auto_registered' || String(chatId) !== row.telegramChatId || messageId !== row.telegramMessageId) return { outcome: 'invalid' };
          if (row.decisionUpdateId !== null) return { outcome: 'duplicate' };
          run('UPDATE insight_suggestions SET decisionUpdateId=?, decidedAt=? WHERE id=?', updateId, now(), row.id);
          const topic = get('SELECT id FROM insight_topics WHERE name=?', row.name);
          if (topic) run('UPDATE insight_topics SET enabled=0 WHERE id=?', topic.id);
          event('nijika', 'topic_auto_off', { jobId: row.jobId, detail: row.name });
          return { outcome: 'off', name: row.name };
        });
      } catch (error) { if (/UNIQUE/i.test(error.message)) return { outcome: 'duplicate' }; throw error; }
    },
    claimNextSuggestion() {
      return tx(() => {
        const row = get("SELECT * FROM insight_suggestions WHERE status='pending' AND expiresAt>? ORDER BY createdAt LIMIT 1", now());
        if (!row) return null;
        run("UPDATE insight_suggestions SET status='sending' WHERE id=?", row.id);
        return { ...row, status: 'sending' };
      });
    },
    markSuggestionSent(id, { chatId, messageId }) {
      assert(/^\d{1,20}$/.test(String(chatId)) && Number.isSafeInteger(messageId), '전송 정보를 확인해 주세요.');
      return run("UPDATE insight_suggestions SET status='sent', sentAt=?, telegramChatId=?, telegramMessageId=? WHERE id=? AND status='sending'", now(), String(chatId), messageId, id).changes === 1;
    },
    markSuggestionSendFailed(id) { return run("UPDATE insight_suggestions SET status='send_failed' WHERE id=? AND status='sending'", id).changes === 1; },
    /** Open suggestions past their seven days. Returns the ones that had a Telegram message so the messenger can remove the buttons. */
    expireSuggestions() {
      return tx(() => {
        const due = all("SELECT * FROM insight_suggestions WHERE status IN ('pending','sending','sent','send_failed') AND expiresAt<=?", now());
        for (const row of due) run("UPDATE insight_suggestions SET status='expired', decidedAt=? WHERE id=?", now(), row.id);
        return due.filter(row => row.telegramMessageId);
      });
    },
    /** action: register | dismiss. From Telegram (`updateId`, chat and message ids required, status must be `sent`) or from the owner's screen (`updateId` omitted).
     * outcome: registered | dismissed | exists | expired | duplicate | invalid. Never calls a model. */
    decideSuggestion({ id, action, updateId = null, chatId = null, messageId = null }) {
      const telegram = updateId !== null;
      if (!['register', 'dismiss'].includes(action) || (telegram && !Number.isSafeInteger(updateId))) return { outcome: 'invalid' };
      try {
        return tx(() => {
          const row = get('SELECT * FROM insight_suggestions WHERE id=?', String(id));
          if (!row) return { outcome: 'invalid' };
          if (telegram && row.decisionUpdateId === updateId) return { outcome: 'duplicate' };
          if (['registered', 'auto_registered', 'dismissed'].includes(row.status)) return { outcome: 'duplicate' };
          if (row.status === 'expired') return { outcome: 'expired' };
          if (telegram ? row.status !== 'sent' || String(chatId) !== row.telegramChatId || messageId !== row.telegramMessageId : !['pending', 'sending', 'sent', 'send_failed'].includes(row.status)) return { outcome: 'invalid' };
          if (now() >= row.expiresAt) return { outcome: 'expired' };   // left open for the tick, which removes the Telegram buttons
          const close = (status, extra = {}) => { run('UPDATE insight_suggestions SET status=?, decidedAt=?, decisionUpdateId=? WHERE id=?', status, now(), telegram ? updateId : null, row.id); event(telegram ? 'nijika' : 'owner', `suggestion_${status}`, { jobId: row.jobId, detail: row.name }); return { outcome: extra.outcome || status, name: row.name }; };
          if (action === 'dismiss') return close('dismissed');
          if (get('SELECT 1 FROM insight_topics WHERE name=?', row.name)) return close('dismissed', { outcome: 'exists' });
          const topic = store.addTopic({ name: row.name, direction: row.direction });
          return { ...close('registered'), topic };
        });
      } catch (error) { if (/UNIQUE/i.test(error.message)) return { outcome: 'duplicate' }; throw error; }
    },

    // ---- jobs
    /** Intake. Expected refusals throw with a user-facing message; a repeated requestKey returns the same job. */
    createJob({ topicId = null, topicText, trigger, requestKey }) {
      assert(['chat', 'telegram', 'web', 'schedule'].includes(trigger), '시작 경로를 확인해 주세요.');
      assert(typeof topicText === 'string' && topicText.trim().length >= 2 && topicText.length <= LIMITS.topicText, `주제는 2~${LIMITS.topicText}자예요.`);
      assert(typeof requestKey === 'string' && /^[A-Za-z0-9:._-]{4,120}$/.test(requestKey), '요청 번호를 확인해 주세요.');
      return tx(() => {
        const old = get('SELECT id FROM insight_jobs WHERE requestKey=?', requestKey);
        if (old) return { job: getJob(old.id), duplicate: true };
        const running = get(`SELECT code FROM insight_jobs WHERE state IN (${ACTIVE_STATES.map(() => '?').join(',')}) LIMIT 1`, ...ACTIVE_STATES);
        refuse(!running, `인사이트 작업 #${running?.code}를 진행 중이에요. 끝난 뒤에 다시 요청해 주세요.`, 409, 'running');
        const counted = "state NOT IN ('failed','withdrawn')", perDay = store.getSchedule().perDay;   // manual, chat, Telegram and automatic jobs share this limit
        refuse(get(`SELECT COUNT(*) n FROM insight_jobs WHERE ${counted} AND createdAt>=?`, koreaDayStart()).n < perDay, `오늘 인사이트는 ${perDay}편까지예요.`, 429, 'day');
        refuse(get("SELECT COUNT(*) n FROM insight_posts WHERE status='review'").n < LIMITS.openReviews, `검토 대기 글이 ${LIMITS.openReviews}편이에요. 먼저 승인하거나 거두어 주세요.`, 409, 'reviews');
        const id = randomUUID(), at = now();
        run("INSERT INTO insight_jobs (id,code,topicId,topicText,trigger,state,requestKey,createdAt,startedAt,updatedAt) VALUES (?,?,?,?,?,'queued',?,?,?,?)", id, newCode(), topicId, topicText.trim(), trigger, requestKey, at, at, at);
        if (topicId) run('UPDATE insight_topics SET lastUsedAt=? WHERE id=?', at, topicId);
        event(trigger === 'web' ? 'owner' : trigger === 'telegram' ? 'nijika' : 'stella', 'job_created', { jobId: id, detail: trigger });
        return { job: getJob(id), duplicate: false };
      });
    },
    getJob,
    getJobByRequestKey(key) { return jobRow(get('SELECT * FROM insight_jobs WHERE requestKey=?', key)); },
    listJobs({ state = null, limit = 50 } = {}) { return all(`SELECT * FROM insight_jobs ${state ? 'WHERE state=?' : ''} ORDER BY createdAt DESC, rowid DESC LIMIT ?`, ...(state ? [state] : []), Math.min(limit, 200)).map(jobRow); },
    updateJob,
    setState(id, state, patch = {}) { const job = updateJob(id, { ...patch, state }); event('stella', `job_${state}`, { jobId: id, detail: patch.failure }); return job; },
    /** Jobs that ended held/failed and were not yet reported to the owner for this draftRev (spec §8.3). Marks the rev as reported at claim time. */
    claimNextReport() {
      return tx(() => {
        const since = new Date(clock().getTime() - 7 * 86400000).toISOString();
        const job = jobRow(get(`SELECT * FROM insight_jobs WHERE state IN ('held','failed') AND failure IS NOT NULL AND failure NOT IN ('approval_hold','approval_expired') ${QUIET_ROUND} AND (reportedRev IS NULL OR reportedRev<draftRev) AND updatedAt>? ORDER BY reportTries, updatedAt LIMIT 1`, since));
        if (!job) return null;
        run('UPDATE insight_jobs SET reportTries=CASE WHEN reportedRev IS NULL THEN reportTries ELSE 0 END, reportedRev=? WHERE id=?', job.draftRev, job.id);
        return job;
      });
    },
    /** A send that did not go out: a later tick may report this rev again, up to REPORT_TRIES times, then it is given up (marked reported) so it cannot block later reports. */
    releaseReport(id, rev) { return run(`UPDATE insight_jobs SET reportTries=reportTries+1, reportedRev=CASE WHEN reportTries+1>=${REPORT_TRIES} THEN reportedRev ELSE NULL END WHERE id=? AND reportedRev=?`, id, rev).changes === 1; },
    nextRunnable() { return jobRow(get("SELECT * FROM insight_jobs WHERE state='queued' ORDER BY createdAt LIMIT 1")); },
    /** After a restart: jobs left mid-stage resume once, then fail. */
    recoverInterrupted() {
      return tx(() => all(`SELECT id, interruptions FROM insight_jobs WHERE state IN ('researching','outlining','drafting','checking','reviewing')`).map(job => {
        const failed = job.interruptions + 1 >= 2;
        updateJob(job.id, failed ? { interruptions: job.interruptions + 1, state: 'failed', failure: 'interrupted' } : { interruptions: job.interruptions + 1, state: 'queued' });
        event('stella', failed ? 'job_failed' : 'job_resumed', { jobId: job.id, detail: 'interrupted' });
        return { id: job.id, failed };
      }));
    },
    redraft(ref, note = '') {
      const job = getJob(ref);
      assert(job, '작업을 찾을 수 없어요.', 404);
      assert(['held', 'stored'].includes(job.state), '지금은 다시 쓸 수 없어요.', 409);
      assert(job.redrafts < LIMITS.redrafts, `다시 쓰기는 작업당 ${LIMITS.redrafts}번까지예요.`, 409);
      assert(typeof note === 'string' && note.length <= 300, '메모는 300자 이내예요.');
      return tx(() => {
        const post = get('SELECT id FROM insight_posts WHERE jobId=?', job.id);
        if (post) supersedeOpen(post.id);
        const next = updateJob(job.id, { state: 'queued', draftRev: job.draftRev + 1, redrafts: job.redrafts + 1, autoFixUsed: 0, lengthExpanded: 0, spotFixUsed: 0, pruneUsed: 0, deferrals: 0, outline: null, draft: null, checks: null, review: null, failure: null, step: null, note: note.trim() || null, startedAt: now() });
        event('owner', 'redraft', { jobId: job.id, revision: next.draftRev, detail: note });
        return next;
      });
    },
    /** 거두기: stop a job and take a review copy out of circulation. Published posts are taken down with unpublish() instead. */
    withdraw(ref) {
      const job = getJob(ref) || getJob(get('SELECT jobId FROM insight_posts WHERE id=?', ref)?.jobId);
      assert(job, '작업을 찾을 수 없어요.', 404);
      assert(job.state !== 'published', '공개한 글은 내리기로 처리해 주세요.', 409);
      return tx(() => {
        const post = get('SELECT * FROM insight_posts WHERE jobId=?', job.id);
        if (post) { supersedeOpen(post.id); if (post.status === 'review') run("UPDATE insight_posts SET status='withdrawn', updatedAt=? WHERE id=?", now(), post.id); }
        updateJob(job.id, { state: 'withdrawn' });
        event('owner', 'withdraw', { jobId: job.id, postId: post?.id });
        return getJob(job.id);
      });
    },

    // ---- review copy + approval (one transaction)
    saveReview(jobId, input) {
      const content = validateContent(input), sources = validateSources(input.sources);
      return tx(() => {
        const job = getJob(jobId);
        assert(job && !['published', 'withdrawn'].includes(job.state), '작업 상태를 확인해 주세요.', 409);
        const existing = get('SELECT * FROM insight_posts WHERE jobId=?', jobId);
        assert(!existing || existing.status === 'review', '이미 처리된 글이에요.', 409);
        const digest = insightDigest({ ...content, sources }), at = now();
        let postId = existing?.id, revision = 1;
        if (existing) {
          revision = existing.revision + 1; supersedeOpen(existing.id);
          run('UPDATE insight_posts SET draftRev=?, digest=?, title=?, summary=?, body=?, tags=?, topic=?, visibility=?, revision=?, updatedAt=? WHERE id=?', job.draftRev, digest, content.title, content.summary, content.body, JSON.stringify(content.tags), String(input.topic || job.topicText).slice(0, 40), content.visibility, revision, at, existing.id);
          run('DELETE FROM insight_sources WHERE postId=?', existing.id);
        } else {
          postId = randomUUID();
          run("INSERT INTO insight_posts (id,jobId,draftRev,digest,title,summary,body,tags,topic,status,visibility,revision,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?,?,?,'review',?,1,?,?)", postId, jobId, job.draftRev, digest, content.title, content.summary, content.body, JSON.stringify(content.tags), String(input.topic || job.topicText).slice(0, 40), content.visibility, at, at);
        }
        for (const s of sources) run('INSERT INTO insight_sources (postId,n,title,url,publisher,publishedAt,fetchedAt,method) VALUES (?,?,?,?,?,?,?,?)', postId, s.n, s.title, s.url, s.publisher, s.publishedAt, at, s.method);
        const post = get('SELECT * FROM insight_posts WHERE id=?', postId);
        const approval = newApproval(post, jobId);
        updateJob(jobId, { state: 'stored', failure: null });
        event('stella', 'review_saved', { jobId, postId, revision });
        return { post: postRow(post), approval };
      });
    },

    // ---- posts (owner view)
    getPost(id) {
      const post = postRow(get('SELECT * FROM insight_posts WHERE id=?', id));
      if (!post) return null;
      const job = getJob(post.jobId);
      return { ...post, sources: postSources(id), approval: get('SELECT * FROM insight_approvals WHERE postId=? ORDER BY createdAt DESC, rowid DESC LIMIT 1', id) || null, job: job && { id: job.id, code: job.code, state: job.state, failure: job.failure, redrafts: job.redrafts, checks: job.checks, review: job.review }, blocks: parseBody(post.body) };
    },
    listPosts({ status = null, limit = 100 } = {}) {
      return all(`SELECT p.*, (SELECT status FROM insight_approvals a WHERE a.postId=p.id ORDER BY a.createdAt DESC, a.rowid DESC LIMIT 1) approvalStatus FROM insight_posts p ${status ? 'WHERE p.status=?' : ''} ORDER BY p.updatedAt DESC LIMIT ?`, ...(status ? [status] : []), Math.min(limit, 200))
        .map(p => ({ id: p.id, jobId: p.jobId, title: p.title, summary: p.summary, topic: p.topic, status: p.status, visibility: p.visibility, revision: p.revision, updatedAt: p.updatedAt, publishedAt: p.publishedAt, unpublishReason: p.unpublishReason, approvalStatus: p.approvalStatus }));
    },
    editPost(id, input) {
      return tx(() => {
        const post = get('SELECT * FROM insight_posts WHERE id=?', id);
        assert(post, '글을 찾을 수 없어요.', 404);
        assert(post.status !== 'withdrawn', '거둔 글은 고칠 수 없어요.', 409);
        assert(post.status !== 'published', '공개 중인 글은 내린 뒤 고쳐 주세요.', 409);
        assert(Number.isInteger(input.expectedRevision) && input.expectedRevision === post.revision, '다른 곳에서 글이 바뀌었어요. 새로 불러와 주세요.', 409);
        const sources = postSources(id);
        const content = validateContent({ title: input.title ?? post.title, summary: input.summary ?? post.summary, body: input.body ?? post.body, tags: input.tags ?? parse(post.tags), visibility: input.visibility ?? post.visibility });
        const digest = insightDigest({ ...content, sources });
        const changed = digest !== post.digest;
        run('UPDATE insight_posts SET title=?, summary=?, body=?, tags=?, visibility=?, digest=?, revision=revision+1, editedByOwner=1, updatedAt=? WHERE id=?', content.title, content.summary, content.body, JSON.stringify(content.tags), content.visibility, digest, now(), id);
        event('owner', 'edit', { jobId: post.jobId, postId: id, revision: post.revision + 1 });
        if (changed && post.status === 'review') { supersedeOpen(id); newApproval(get('SELECT * FROM insight_posts WHERE id=?', id), post.jobId); }
        return store.getPost(id);
      });
    },
    unpublish(id, reason) {
      assert(typeof reason === 'string' && reason.trim() && reason.length <= 200, '내리는 이유를 200자 이내로 적어 주세요.');
      return tx(() => {
        const post = get('SELECT * FROM insight_posts WHERE id=?', id);
        assert(post, '글을 찾을 수 없어요.', 404);
        assert(post.status === 'published', '공개 중인 글만 내릴 수 있어요.', 409);
        run("UPDATE insight_posts SET status='unpublished', unpublishedAt=?, unpublishReason=?, updatedAt=? WHERE id=?", now(), reason.trim(), now(), id);
        event('owner', 'unpublish', { jobId: post.jobId, postId: id, revision: post.revision, detail: reason });
        return store.getPost(id);
      });
    },
    /** 다시 공개: only a copy that was approved exactly as it is now. Anything edited since needs a new approval. */
    republish(id) {
      return tx(() => {
        const post = get('SELECT * FROM insight_posts WHERE id=?', id);
        assert(post, '글을 찾을 수 없어요.', 404);
        assert(post.status === 'unpublished', '내린 글만 다시 공개할 수 있어요.', 409);
        assert(get("SELECT 1 FROM insight_approvals WHERE postId=? AND status='approved' AND digest=?", id, post.digest), '내린 뒤 글이 바뀌었어요. 승인 요청을 다시 보내 주세요.', 409);
        run("UPDATE insight_posts SET status='published', unpublishedAt=NULL, unpublishReason=NULL, updatedAt=? WHERE id=?", now(), id);
        event('owner', 'republish', { jobId: post.jobId, postId: id, revision: post.revision });
        return store.getPost(id);
      });
    },
    requestApproval(id) {
      return tx(() => {
        const post = get('SELECT * FROM insight_posts WHERE id=?', id);
        assert(post, '글을 찾을 수 없어요.', 404);
        assert(['review', 'unpublished'].includes(post.status), '이 글은 승인 요청을 보낼 수 없어요.', 409);
        supersedeOpen(id);
        return newApproval(post, post.jobId);
      });
    },

    // ---- approvals
    getApproval: id => get('SELECT * FROM insight_approvals WHERE id=?', id) || null,
    claimNextApproval() {
      return tx(() => {
        const a = get("SELECT * FROM insight_approvals WHERE status='pending' AND expiresAt>? ORDER BY createdAt LIMIT 1", now());
        if (!a) return null;
        run("UPDATE insight_approvals SET status='sending' WHERE id=?", a.id);
        const post = get('SELECT id,title,jobId FROM insight_posts WHERE id=?', a.postId);
        return { approval: { ...a, status: 'sending' }, post };
      });
    },
    markSent(id, { chatId, messageId }) {
      assert(/^\d{1,20}$/.test(String(chatId)) && Number.isSafeInteger(messageId), '전송 정보를 확인해 주세요.');
      const r = run("UPDATE insight_approvals SET status='sent', sentAt=?, telegramChatId=?, telegramMessageId=? WHERE id=? AND status='sending'", now(), String(chatId), messageId, id);
      return r.changes === 1;
    },
    markSendFailed(id) { return run("UPDATE insight_approvals SET status='send_failed' WHERE id=? AND status='sending'", id).changes === 1; },
    recoverSending() { return run("UPDATE insight_approvals SET status='send_failed' WHERE status='sending'").changes + run("UPDATE insight_suggestions SET status='send_failed' WHERE status='sending'").changes; },
    /** Requests past their 48 hours. Returns the sent ones so the messenger can remove their buttons. */
    expireDue() {
      return tx(() => {
        const due = all("SELECT * FROM insight_approvals WHERE status IN ('pending','sent') AND expiresAt<=?", now());
        for (const a of due) {
          run("UPDATE insight_approvals SET status='expired', decidedAt=? WHERE id=?", now(), a.id);
          const post = get('SELECT jobId FROM insight_posts WHERE id=?', a.postId);
          if (post) { run("UPDATE insight_jobs SET state='held', failure='approval_expired', updatedAt=? WHERE id=? AND state='stored'", now(), post.jobId); event('stella', 'approval_expired', { jobId: post.jobId, postId: a.postId, approvalId: a.id }); }
        }
        return due.filter(a => a.status === 'sent' || a.telegramMessageId);
      });
    },
    /** The only way a post becomes public. Never calls a model. outcome: published | held | stale | expired | duplicate | invalid */
    decide({ approvalId, action, updateId, chatId, messageId }) {
      if (!['approve', 'hold'].includes(action) || !Number.isSafeInteger(updateId)) return { outcome: 'invalid' };
      try {
        return tx(() => {
          const a = get('SELECT * FROM insight_approvals WHERE id=?', String(approvalId));
          if (!a) return { outcome: 'invalid' };
          if (a.decisionUpdateId === updateId || ['approved', 'held'].includes(a.status)) return { outcome: 'duplicate' };
          if (a.status === 'expired') return { outcome: 'expired' };
          if (a.status === 'stale' || a.status === 'superseded') return { outcome: 'stale' };
          if (a.status !== 'sent' || String(chatId) !== a.telegramChatId || messageId !== a.telegramMessageId) return { outcome: 'invalid' };
          if (now() >= a.expiresAt) { run("UPDATE insight_approvals SET status='expired', decidedAt=? WHERE id=?", now(), a.id); return { outcome: 'expired' }; }
          const post = get('SELECT * FROM insight_posts WHERE id=?', a.postId);
          if (!post || post.digest !== a.digest || post.draftRev !== a.draftRev || !['review', 'unpublished'].includes(post.status)) {
            run("UPDATE insight_approvals SET status='stale', decidedAt=? WHERE id=?", now(), a.id);
            return { outcome: 'stale', post: post && { id: post.id, title: post.title } };
          }
          if (action === 'hold') {
            run("UPDATE insight_approvals SET status='held', decidedAt=?, decisionUpdateId=? WHERE id=?", now(), updateId, a.id);
            run("UPDATE insight_jobs SET state='held', failure='approval_hold', updatedAt=? WHERE id=? AND state='stored'", now(), post.jobId);
            event('nijika', 'hold', { jobId: post.jobId, postId: post.id, revision: post.revision, approvalId: a.id });
            return { outcome: 'held', post: { id: post.id, title: post.title } };
          }
          run("UPDATE insight_approvals SET status='approved', decidedAt=?, decisionUpdateId=? WHERE id=?", now(), updateId, a.id);
          run("UPDATE insight_posts SET status='published', publishedAt=COALESCE(publishedAt,?), unpublishedAt=NULL, unpublishReason=NULL, updatedAt=? WHERE id=?", now(), now(), post.id);
          run("UPDATE insight_jobs SET state='published', failure=NULL, updatedAt=? WHERE id=?", now(), post.jobId);
          event('nijika', 'publish', { jobId: post.jobId, postId: post.id, revision: post.revision, approvalId: a.id });
          return { outcome: 'published', post: { id: post.id, title: post.title } };
        });
      } catch (error) { if (/UNIQUE/i.test(error.message)) return { outcome: 'duplicate' }; throw error; }
    },

    // ---- upkeep
    recentSources(days = 90, exceptJobId = '') {
      const since = new Date(clock().getTime() - days * 86400000).toISOString();
      return all("SELECT p.id id, GROUP_CONCAT(s.url, char(10)) urls FROM insight_posts p JOIN insight_sources s ON s.postId=p.id WHERE p.createdAt>=? AND p.status!='withdrawn' AND p.jobId!=? GROUP BY p.id", since, exceptJobId).map(r => ({ id: r.id, urls: String(r.urls || '').split('\n').filter(Boolean) }));
    },
    purge() {
      const before = new Date(clock().getTime() - LIMITS.retentionMs).toISOString();
      return run("UPDATE insight_jobs SET pack=NULL, draft=NULL, review=NULL, outline=NULL WHERE state IN ('published','failed','withdrawn','held') AND updatedAt<? AND (pack IS NOT NULL OR draft IS NOT NULL OR review IS NOT NULL)", before).changes;
    },
    events(ref, limit = 100) { return all('SELECT at,actor,action,revision,approvalId,detail FROM insight_events WHERE jobId=? OR postId=? ORDER BY id DESC LIMIT ?', ref, ref, limit); },
    close() { db.close(); }
  };
  return store;
}

/** Read-only view for the portfolio server. Opens lazily with a read-only connection, so a missing file is just an empty board. */
export function createInsightsReader(file) {
  let db = null;
  const open = () => {
    if (db) return db;
    if (!existsSync(file)) return null;
    try { db = new DatabaseSync(file, { readOnly: true }); db.exec('PRAGMA busy_timeout=2000'); } catch { db = null; }
    return db;
  };
  const visible = includeMembers => includeMembers ? "status='published'" : "status='published' AND visibility='public'";
  return {
    listPublic({ tag = null, cursor = null, limit = 20, includeMembers = false } = {}) {
      const handle = open();
      if (!handle) return { items: [], nextCursor: null };
      limit = Math.min(Math.max(Number(limit) || 20, 1), 50);
      const where = [visible(includeMembers)], args = [];
      if (tag) { where.push('EXISTS (SELECT 1 FROM json_each(tags) WHERE value=?)'); args.push(String(tag).slice(0, 20)); }
      if (cursor) {
        let at, id;
        try { [at, id] = Buffer.from(String(cursor), 'base64url').toString('utf8').split('|'); } catch { /* ignored */ }
        if (at && id) { where.push('(publishedAt<? OR (publishedAt=? AND id<?))'); args.push(at, at, id); }
      }
      const rows = handle.prepare(`SELECT * FROM insight_posts WHERE ${where.join(' AND ')} ORDER BY publishedAt DESC, id DESC LIMIT ?`).all(...args, limit + 1);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return { items: page.map(listItem), nextCursor: rows.length > limit && last ? Buffer.from(`${last.publishedAt}|${last.id}`).toString('base64url') : null };
    },
    /** One page of the public list for the server-rendered board (public posts only, never members-only): {items, total}. */
    listPage({ page = 1, perPage = 20, tag = null } = {}) {
      const handle = open();
      if (!handle) return { items: [], total: 0 };
      perPage = Math.min(Math.max(Number(perPage) || 20, 1), 50); page = Math.min(Math.max(Math.floor(Number(page)) || 1, 1), 100000);
      const where = [visible(false)], args = [];
      if (tag) { where.push('EXISTS (SELECT 1 FROM json_each(tags) WHERE value=?)'); args.push(String(tag).slice(0, 20)); }
      const total = handle.prepare(`SELECT COUNT(*) n FROM insight_posts WHERE ${where.join(' AND ')}`).get(...args).n;
      return { items: handle.prepare(`SELECT * FROM insight_posts WHERE ${where.join(' AND ')} ORDER BY publishedAt DESC, id DESC LIMIT ? OFFSET ?`).all(...args, perPage, (page - 1) * perPage).map(listItem), total };
    },
    /** null = not published (or unknown); {restricted:true} = members-only copy and the caller is not signed in. */
    getPublic(id, { includeMembers = false } = {}) {
      const handle = open();
      if (!handle || !/^[a-f0-9-]{36}$/.test(String(id))) return null;
      const post = handle.prepare("SELECT * FROM insight_posts WHERE id=? AND status='published'").get(id);
      if (!post) return null;
      if (post.visibility === 'members' && !includeMembers) return { restricted: true };
      return publicView(post, handle.prepare('SELECT * FROM insight_sources WHERE postId=? ORDER BY n').all(id));
    },
    /** Public posts only (members-only copies never reach a feed), newest first: {id, title, summary, publishedAt}. */
    feed(limit = 30) {
      const handle = open();
      return handle ? handle.prepare("SELECT id,title,summary,publishedAt FROM insight_posts WHERE status='published' AND visibility='public' ORDER BY publishedAt DESC, id DESC LIMIT ?").all(Math.min(Math.max(Number(limit) || 30, 1), 5000)) : [];
    },
    /** The owner's search-engine switch (off by default, also when the column or the file does not exist yet). */
    indexAllowed() {
      try { return !!open()?.prepare('SELECT indexAllowed FROM insight_schedule WHERE id=1').get()?.indexAllowed; } catch { return false; }
    },
    close() { db?.close(); db = null; }
  };
}
