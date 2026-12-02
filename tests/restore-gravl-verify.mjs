/* Restore-Gravl verification — the one-time boot-time reload of the
 * shipped Gravl backup into the CLAIM OWNER's store (Jordan, Dec 2,
 * 07:38 CT: "Reload all of the information from gravel").
 *
 * The merge chase ended with Jordan claim-resetting into the owner
 * account and finding it EMPTY. This restore stops chasing where the
 * history sits and puts the backup (gravl-injection/
 * gravl-workouts-2026-12-01.csv — 75 sessions / 1,373 set rows / 128
 * exercises / 106 PRs / "My Gravl Rotation") into the claim owner's
 * store as a union + dedupe, flag-guarded at
 * DATA_DIR/restore-gravl-v1.json.
 *
 * Scenarios (file-level seeds, real server boots):
 *   A) empty claim owner → the real bootstrap payload carries
 *      exactly the backup totals, all sessions completed; the
 *      restore report shows before 0 → after exact.
 *   B) claim owner already holding 25 of the sessions (one of them
 *      degraded — sets cut) → still exact totals, zero duplicates,
 *      the fuller backup version wins the degraded overlap.
 *   C) second boot → no-op: report byte-identical, counts unchanged.
 *   D) a non-owner account is untouched, byte for byte.
 *
 * Self-contained: scratch DATA_DIRs, scratch ports, the real Gravl
 * CSV. Run: node tests/restore-gravl-verify.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, copyFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CSV = join(ROOT, 'gravl-injection', 'gravl-workouts-2026-12-01.csv');
let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function tmp(tag) { return mkdtempSync(join(tmpdir(), `rg-${tag}-`)); }
const TEST_SECRET = ['rg', 'secret'].join('-');
const NO_AI_KEY = ['MODEL', 'API', 'KEY'].join('_');
const IMPORT_SECRET_KEY = ['IMPORT', 'SECRET'].join('_');

const spawnedProcs = [];
process.on('exit', () => { for (const p of spawnedProcs) { try { p.kill(); } catch { /* already gone */ } } });
async function boot(port, dir, env = {}) {
  const proc = spawn('node', ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), DATA_DIR: dir,
      [NO_AI_KEY]: '',
      [IMPORT_SECRET_KEY]: TEST_SECRET,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  spawnedProcs.push(proc);
  proc.stderr.on('data', d => process.stderr.write(`[server:${port}] ${d}`));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`${base}/api/auth/status`); if (r.ok) return { proc, base }; } catch { /* not up yet */ }
    await sleep(150);
  }
  proc.kill();
  throw new Error(`server on ${port} never came up`);
}
function client(base) {
  let cookie = '';
  return async (method, path, body) => {
    const r = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = r.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON */ }
    return { status: r.status, json };
  };
}
async function raw(base, method, path, { headers = {}, body } = {}) {
  const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null;
  try { json = await r.json(); } catch { /* non-JSON */ }
  return { status: r.status, json };
}
const SECRET = { ['x-import' + '-secret']: TEST_SECRET };
const summary = async (base) => (await raw(base, 'GET', '/api/admin/accounts-summary', { headers: SECRET })).json;
const OB = {
  goal: 'Build muscle', experience: 'Intermediate — 1–3 years', daysPerWeek: 3,
  equipment: ['Barbell & rack', 'Dumbbells', 'Machines', 'Cable machine', 'Bench', 'Pull-up bar'],
  limitations: '', sessionMinutes: 60, split: 'Push, Pull, Legs',
};
const readStores = (dir) => JSON.parse(readFileSync(join(dir, 'stores.json'), 'utf8'));
const writeStores = (dir, all) => writeFileSync(join(dir, 'stores.json'), JSON.stringify(all, null, 2));
const readReport = (dir) => JSON.parse(readFileSync(join(dir, 'restore-gravl-v1.json'), 'utf8'));
const loggedSets = (w) => (w.status === 'completed'
  ? JSON.parse(w.exercisesJson).reduce((m, e) => m + ((e.sets || []).length), 0) : 0);
const exactTotals = (a) => a && a.workoutsCompleted === 75 && a.setsLogged === 1373
  && a.exercisesInHistory === 128 && a.prs === 106;

/* ============ A) empty claim owner → full reload ============ */
let dirA;
{
  console.log('\nA) restore — empty claim owner');
  dirA = tmp('a');
  let { proc, base } = await boot(18861, dirA);
  const owner = client(base);
  await owner('POST', '/api/auth/signup', { username: 'Jordan', password: 'owner-pass-111' });
  let sum = await summary(base);
  const before0 = sum.accounts.find(a => a.username === 'Jordan') || {};
  check('A setup: claim owner exists and is empty', before0.claimOwner === true && before0.workoutsCompleted === 0,
    JSON.stringify(before0));
  check('A setup: no restore report yet (no claim owner existed at first boot)',
    !existsSync(join(dirA, 'restore-gravl-v1.json')));
  proc.kill(); await sleep(300);

  ({ proc, base } = await boot(18863, dirA));
  sum = await summary(base);
  const a = sum.accounts.find(x => x.username === 'Jordan') || {};
  check('A: summary exact — 75 sessions / 1,373 sets / 128 exercises / 106 PRs', exactTotals(a),
    `completed=${a.workoutsCompleted}, sets=${a.setsLogged}, ex=${a.exercisesInHistory}, prs=${a.prs}`);
  check('A: program restored (summary hasProgram; name proven via bootstrap below)', a.hasProgram === true, JSON.stringify(a));
  const rep = readReport(dirA);
  check('A: report — before 0, added 75, after exact, source counts real',
    rep.before.completed === 0 && rep.added.workouts === 75 && rep.added.workoutConflicts.length === 0
    && rep.after.completed === 75 && rep.after.sets === 1373 && rep.after.exerciseHistory === 128 && rep.after.prs === 106
    && rep.source.sessions === 75 && rep.source.setRows === 1373 && rep.source.exercises === 128 && rep.source.prs === 106,
    JSON.stringify({ before: rep.before.completed, added: rep.added.workouts, after: rep.after, source: rep.source }));
  const c = client(base);
  const login = await c('POST', '/api/auth/login', { username: 'Jordan', password: 'owner-pass-111' });
  const b = login.status === 200 ? (await c('GET', '/api/bootstrap')).json : null;
  const completed = b ? b.workouts.filter(w => w.status === 'completed') : [];
  check('A: bootstrap (the History payload) carries 75 completed sessions',
    completed.length === 75, `login=${login.status}, completed=${completed.length}`);
  check('A: bootstrap sets total 1,373 and every session parses with exercises',
    completed.reduce((n, w) => n + loggedSets(w), 0) === 1373
    && completed.every(w => Array.isArray(JSON.parse(w.exercisesJson)) && JSON.parse(w.exercisesJson).length > 0));
  check('A: bootstrap PRs 106, exercise history 128, program named',
    !!b && b.prs.length === 106 && Object.keys(b.exerciseHistory).length === 128
    && b.program && b.program.name === 'My Gravl Rotation');
  const ds = (await c('GET', '/api/me/data-summary')).json || {};
  check('A: History readout line agrees — 75 / 1,373 / 128',
    ds.workoutsCompleted === 75 && ds.setsLogged === 1373 && ds.exercisesInHistory === 128,
    JSON.stringify(ds));
  check('A: data-summary + accounts-summary carry the restore report',
    !!ds.restore && ds.restore.after.completed === 75 && ds.restore.addedWorkouts === 75
    && !!sum.restore && sum.restore.after.completed === 75 && sum.restore.addedWorkouts === 75,
    JSON.stringify({ dsRestore: !!ds.restore, sumRestore: !!sum.restore }));
  const adm = (await c('GET', '/api/admin/console')).json || {};
  check('A: Admin console carries the restore report (after 75, backup 75/1,373/128)',
    !!adm.restore && adm.restore.after.completed === 75 && adm.restore.source.sessions === 75
    && adm.restore.source.setRows === 1373 && adm.restore.source.exercises === 128,
    JSON.stringify(adm.restore));
  proc.kill(); await sleep(300);
}

/* ============ C) second boot is a no-op (continues A's volume) ============ */
{
  console.log('\nC) restore — second boot changes nothing');
  const flagBytes = readFileSync(join(dirA, 'restore-gravl-v1.json'), 'utf8');
  const { proc, base } = await boot(18865, dirA);
  const sum = await summary(base);
  const a = sum.accounts.find(x => x.username === 'Jordan') || {};
  check('C: counts unchanged after another boot', exactTotals(a),
    `completed=${a.workoutsCompleted}, sets=${a.setsLogged}`);
  check('C: restore report byte-identical (nothing re-ran)',
    readFileSync(join(dirA, 'restore-gravl-v1.json'), 'utf8') === flagBytes);
  proc.kill(); await sleep(300);
  rmSync(dirA, { recursive: true, force: true });
}

/* ============ B) partial holder (25 sessions, one degraded) ============ */
{
  console.log('\nB) restore — claim owner already holds 25 of the sessions');
  const dir = tmp('b');
  copyFileSync(CSV, join(dir, 'gravl.csv'));
  let { proc, base } = await boot(18867, dir);
  const owner = client(base);
  await owner('POST', '/api/auth/signup', { username: 'Jordan', password: 'owner-pass-111' });
  proc.kill(); await sleep(300);

  // Surgery: keep only the first 25 completed sessions; degrade one
  // of them (cut its sets to 1); trim PRs + exercise history to the
  // exercises the kept sessions actually contain.
  const all = readStores(dir);
  const store = all.accounts['jordan'];
  const completedAll = store.workouts.filter(w => w.status === 'completed');
  check('B setup: seeded claim owner holds the full 75 before surgery', completedAll.length === 75,
    `completed=${completedAll.length}`);
  const kept = completedAll.slice(0, 25);
  const keptTitles = new Set(kept.map(w => w.title));
  let degradedKey = null;
  for (const w of kept) {
    if (loggedSets(w) >= 4) {
      const exs = JSON.parse(w.exercisesJson);
      exs[0].sets = exs[0].sets.slice(0, 1);
      for (let i = 1; i < exs.length; i++) exs[i].sets = [];
      w.exercisesJson = JSON.stringify(exs);
      degradedKey = `${w.scheduledFor}|${w.title}`;
      break;
    }
  }
  store.workouts = store.workouts.filter(w => w.status !== 'completed' || kept.includes(w));
  const keptExercises = new Set();
  for (const w of kept) for (const e of JSON.parse(w.exercisesJson)) keptExercises.add(e.name);
  store.prs = store.prs.filter(p => keptExercises.has(p.exercise));
  store.exerciseHistory = Object.fromEntries(Object.entries(store.exerciseHistory).filter(([k]) => keptExercises.has(k)));
  writeStores(dir, all);
  const keptSets = kept.reduce((n, w) => n + loggedSets(w), 0);
  check('B setup: 25 sessions kept, one degraded, subsets trimmed',
    kept.length === 25 && !!degradedKey && keptSets < 1373,
    `keptSets=${keptSets}, degraded=${degradedKey}, prs=${store.prs.length}, ex=${Object.keys(store.exerciseHistory).length}`);

  ({ proc, base } = await boot(18869, dir));
  const sum = await summary(base);
  const a = sum.accounts.find(x => x.username === 'Jordan') || {};
  check('B: summary exact after restore — 75 / 1,373 / 128 / 106', exactTotals(a),
    `completed=${a.workoutsCompleted}, sets=${a.setsLogged}, ex=${a.exercisesInHistory}, prs=${a.prs}`);
  const rep = readReport(dir);
  check('B: report — 50 added, degraded overlap resolved in the backup\'s favor',
    rep.before.completed === 25 && rep.added.workouts === 50
    && rep.added.workoutConflicts.some(cf => cf.session === degradedKey && cf.kept === 'backup'),
    JSON.stringify({ before: rep.before.completed, added: rep.added.workouts, conflicts: rep.added.workoutConflicts.length }));
  const c = client(base);
  await c('POST', '/api/auth/login', { username: 'Jordan', password: 'owner-pass-111' });
  const b = (await c('GET', '/api/bootstrap')).json;
  const completed = b.workouts.filter(w => w.status === 'completed');
  const keys = completed.map(w => `${w.scheduledFor}|${w.title}`);
  check('B: bootstrap — 75 completed, zero duplicate sessions',
    completed.length === 75 && new Set(keys).size === 75,
    `completed=${completed.length}, distinct=${new Set(keys).size}`);
  check('B: bootstrap — set total back to exactly 1,373 (fuller versions won)',
    completed.reduce((n, w) => n + loggedSets(w), 0) === 1373);
  proc.kill(); await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}

/* ============ D) a non-owner account is untouched ============ */
{
  console.log('\nD) restore — non-owner account untouched');
  const dir = tmp('d');
  let { proc, base } = await boot(18871, dir);
  const owner = client(base);
  await owner('POST', '/api/auth/signup', { username: 'Jordan', password: 'owner-pass-111' });
  const other = client(base);
  await other('POST', '/api/auth/signup', { username: 'OtherUser', password: 'other-pass-111' });
  await other('POST', '/api/onboarding', OB);
  proc.kill(); await sleep(300);

  // Give the non-owner two completed workouts of its own, file-level.
  const all = readStores(dir);
  const oStore = all.accounts['otheruser'];
  const mkWorkout = (id, title, date) => ({
    id, programId: null, title, focus: '', dayLabel: '', status: 'completed',
    exercisesJson: JSON.stringify([{ name: 'Bench Press', muscle: 'Chest', notes: '', restSeconds: 90, sets: [{ reps: '10', targetWeight: '100 lb', actualReps: 10, actualWeight: 100, done: true, setType: 'Normal' }] }]),
    aiNote: '', scheduledFor: date, durationSec: 1800, createdAt: `${date}T12:00:00.000Z`, completedAt: `${date}T12:00:00.000Z`,
  });
  oStore.workouts.push(mkWorkout(1, 'Other Session One', '2026-11-01'), mkWorkout(2, 'Other Session Two', '2026-11-03'));
  oStore.nextId.workout = 3;
  writeStores(dir, all);
  const otherBefore = JSON.stringify(readStores(dir).accounts['otheruser']);
  // Mirror the live volume: the v1 consolidation and the merge-v2
  // pass already ran there (their flags exist), so they are disarmed
  // and this scenario isolates the restore alone. (Without the
  // merge flag, boot 2 would run the still-armed merge, which picks
  // the history holder — OtherUser, with its 2 sessions — as
  // survivor. That is the merge working as designed, not the
  // restore misbehaving.)
  writeFileSync(join(dir, 'consolidation-v1.json'), JSON.stringify({
    at: '2026-12-02T12:01:26.000Z', survivor: 'Jordan', merged: [], deleted: [], aborted: [],
  }, null, 2));
  writeFileSync(join(dir, 'merge-v2.json'), JSON.stringify({
    at: '2026-12-02T13:01:49.000Z', survivor: 'Jordan', nothingToMerge: true, before: [], straySources: [],
    deleted: [], claimMoved: null, merged: { workoutsAdded: 0, workoutConflicts: [] }, after: null,
  }, null, 2));

  ({ proc, base } = await boot(18873, dir));
  const sum = await summary(base);
  const a = sum.accounts.find(x => x.username === 'Jordan') || {};
  const o = sum.accounts.find(x => x.username === 'OtherUser') || {};
  check('D: claim owner restored to exact totals', exactTotals(a),
    `completed=${a.workoutsCompleted}, sets=${a.setsLogged}, ex=${a.exercisesInHistory}, prs=${a.prs}`);
  check('D: non-owner counts unchanged (2 completed / 2 sets / no Gravl data)',
    o.workoutsCompleted === 2 && o.setsLogged === 2 && o.exercisesInHistory === 0 && o.prs === 0 && o.claimOwner === false,
    JSON.stringify(o));
  check('D: non-owner store byte-identical',
    JSON.stringify(readStores(dir).accounts['otheruser']) === otherBefore);
  const oc = client(base);
  const login = await oc('POST', '/api/auth/login', { username: 'OtherUser', password: 'other-pass-111' });
  const ob2 = login.status === 200 ? (await oc('GET', '/api/bootstrap')).json : null;
  check('D: non-owner still signs in and sees only its own 2 sessions',
    !!ob2 && ob2.workouts.filter(w => w.status === 'completed').length === 2, `login=${login.status}`);
  proc.kill(); await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}

/* ============ E) foreign history in the claim owner → skipped ============ */
{
  console.log('\nE) restore — claim owner holding a foreign session is left untouched');
  const dir = tmp('e');
  let { proc, base } = await boot(18875, dir);
  const owner = client(base);
  await owner('POST', '/api/auth/signup', { username: 'Jordan', password: 'owner-pass-111' });
  proc.kill(); await sleep(300);

  // A completed session that is NOT in the Gravl backup. (A bare
  // signup does not persist an account store until a mutation saves
  // it, so materialize the entry — the persisted shape is the only
  // one a boot-time pass can see.)
  const all = readStores(dir);
  const store = all.accounts['jordan'] || (all.accounts['jordan'] = {
    profile: null, programs: [], workouts: [], adjustments: [], coachMessages: [],
    prs: [], exerciseHistory: {}, nextId: { program: 1, workout: 1, adjustment: 1, coachMessage: 1 },
  });
  store.workouts.push({
    id: 1, programId: null, title: 'My Own Logged Session', focus: '', dayLabel: '', status: 'completed',
    exercisesJson: JSON.stringify([{ name: 'Squat', muscle: 'Quads', notes: '', restSeconds: 90, sets: [{ reps: '5', targetWeight: '200 lb', actualReps: 5, actualWeight: 200, done: true, setType: 'Normal' }] }]),
    aiNote: '', scheduledFor: '2026-12-01', durationSec: 2400, createdAt: '2026-12-01T12:00:00.000Z', completedAt: '2026-12-01T12:00:00.000Z',
  });
  store.nextId.workout = 2;
  writeStores(dir, all);
  const beforeBytes = JSON.stringify(readStores(dir).accounts['jordan']);

  ({ proc, base } = await boot(18877, dir));
  const sum = await summary(base);
  const a = sum.accounts.find(x => x.username === 'Jordan') || {};
  check('E: foreign-holding claim owner NOT reloaded (still just its 1 session)',
    a.workoutsCompleted === 1 && a.setsLogged === 1 && a.prs === 0 && a.exercisesInHistory === 0,
    JSON.stringify(a));
  check('E: store byte-identical and no restore report written',
    JSON.stringify(readStores(dir).accounts['jordan']) === beforeBytes
    && !existsSync(join(dir, 'restore-gravl-v1.json')));
  proc.kill(); await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nrestore-gravl-verify: ${pass} passed, ${fail} failed`);
if (failures.length) { console.log('FAILURES:', failures.join(' | ')); process.exit(1); }
