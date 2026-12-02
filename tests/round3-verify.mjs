/* Round-3 verification — "working better + more settings" + the
 * owner account consolidation (Jordan, Dec 1, 21:51–21:54 CT).
 *
 *   K) CONSOLIDATION (the top item): a seeded 3-account volume —
 *      claim owner (real Gravl CSV: 75 sessions / 1,373 sets / 128
 *      exercises), an empty duplicate holding one stray setting, and
 *      the merlin-proof throwaway — boots into the migration. After:
 *      exactly ONE account, the survivor's history counts intact,
 *      the stray setting merged in, both other stores gone, a second
 *      boot changing nothing (flag file byte-identical). Plus the
 *      safety abort: a non-survivor WITH history is left untouched
 *      BY THE CONSOLIDATION — since Dec 2 the boot-time merge v2
 *      then folds it into the survivor (Jordan: "Merge the 2
 *      accounts"); K2 asserts that combined behavior.
 *      Plus the login fix (unknown username says so in plain words)
 *      and multi-user still working end to end (fresh account →
 *      sign in → delete via its own password).
 *   S) SETTINGS EFFECTS (fallback generation): flip each new setting
 *      on a test account, regenerate, and show the output changed
 *      the right way — training-day scheduling, equipment access,
 *      warm-up sets, cardio finisher, blocklist, progression pace
 *      (three accounts, three rollover steps), and the no-regen
 *      settings (units / rest / appearance) persisting cleanly.
 *      Jordan's saved seed values round-trip unchanged.
 *   M) MODEL-PATH ENFORCEMENT (stub model): the model returns a
 *      blocked exercise in its program, its substitutions, and a
 *      coach add — none of them land; the prompts carry the rules.
 *   C) CLIENT LOGIC: the served bundle carries the resilience/theme
 *      wiring; the units converters and the local-draft helpers run
 *      correctly when extracted and executed.
 *
 * Self-contained: scratch DATA_DIRs, scratch ports, the real Gravl
 * CSV for the claim. Run: node tests/round3-verify.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, copyFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import http from 'node:http';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CSV = join(ROOT, 'gravl-injection', 'gravl-workouts-2026-12-01.csv');
const ai = createRequire(import.meta.url)('../ai.js');
let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function tmp(tag) { return mkdtempSync(join(tmpdir(), `r3-${tag}-`)); }

const spawnedProcs = [];
process.on('exit', () => { for (const p of spawnedProcs) { try { p.kill(); } catch { /* already gone */ } } });
async function boot(port, dir, env = {}) {
  const proc = spawn('node', ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), DATA_DIR: dir, MODEL_API_KEY: '', META_MODEL_API_BASE: '', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', ...env },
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
const OB = {
  goal: 'Build muscle', experience: 'Intermediate — 1–3 years', daysPerWeek: 3,
  equipment: ['Barbell & rack', 'Dumbbells', 'Machines', 'Cable machine', 'Bench', 'Pull-up bar'],
  limitations: '', sessionMinutes: 60, split: 'Push, Pull, Legs',
};
const SECRET = { 'x-import-secret': 'r3-secret' };
const structDays = (program) => { const s = JSON.parse(program.structureJson); return Array.isArray(s) ? s : s.days; };
const programNames = (program) => (program ? structDays(program).flatMap(d => d.exercises.map(e => e.name)) : []);
const workoutExs = (w) => JSON.parse(w.exercisesJson);
const workoutNames = (w) => workoutExs(w).map(e => e.name);
const plannedOf = (data) => data.workouts.filter(w => w.status === 'planned');
async function saveSettings(c, overrides = {}) {
  const b = (await c('GET', '/api/bootstrap')).json;
  const p = b.profile;
  return c('POST', '/api/profile', {
    goal: p.goal, experience: p.experience, daysPerWeek: p.daysPerWeek, equipment: p.equipment,
    limitations: p.limitations, sessionMinutes: p.sessionMinutes, split: p.split, splitCustom: p.splitCustom || '',
    variety: p.variety, setsOptions: p.setsOptions, repRanges: p.repRanges, repStyle: p.repStyle, deload: p.deload,
    focusedMuscles: p.focusedMuscles, excludedMuscles: p.excludedMuscles,
    warmup: p.warmup, stretching: p.stretching, supersets: p.supersets, dropsets: p.dropsets,
    warmupSets: p.warmupSets, restTimer: p.restTimer, restSeconds: p.restSeconds, restAutoStart: p.restAutoStart,
    units: p.units, equipmentAccess: p.equipmentAccess, trainingDays: p.trainingDays,
    progressionPace: p.progressionPace, cardioFinisher: p.cardioFinisher, cardioMinutes: p.cardioMinutes,
    blockedExercises: p.blockedExercises, appearance: p.appearance,
    ...overrides,
  });
}

/* ============ K) consolidation — the top item ============ */
{
  console.log('\nK) owner account consolidation (3-account volume, real Gravl CSV)');
  const dir = tmp('consol');
  copyFileSync(CSV, join(dir, 'gravl.csv'));

  // Phase 1: build the three accounts in the wild.
  let { proc, base } = await boot(18771, dir, { IMPORT_SECRET: 'r3-secret' });
  const owner = client(base);
  await owner('POST', '/api/auth/signup', { username: 'Jordan', password: 'owner-pass-111' });
  let b = (await owner('GET', '/api/bootstrap')).json;
  check('K setup: claim owner holds the Gravl history', b.workouts.filter(w => w.status === 'completed').length === 75,
    `completed=${b.workouts.filter(w => w.status === 'completed').length}`);
  const dup = client(base);
  await dup('POST', '/api/auth/signup', { username: 'JordanSouth', password: 'dup-pass-1111' });
  await dup('POST', '/api/onboarding', OB);
  const dupSave = await saveSettings(dup, { focusedMuscles: ['Chest'] });
  check('K setup: duplicate saved one stray setting (focused Chest)', dupSave.status === 200, JSON.stringify(dupSave.json).slice(0, 160));
  const proof = client(base);
  await proof('POST', '/api/auth/signup', { username: 'merlin-proof', password: 'proof-pass-11' });
  let sum = (await raw(base, 'GET', '/api/admin/accounts-summary', { headers: SECRET })).json;
  check('K setup: three accounts before the migration', sum.accounts.length === 3, JSON.stringify(sum.accounts.map(a => a.username)));
  proc.kill(); await sleep(300);

  // Phase 2: the migration runs on boot.
  ({ proc, base } = await boot(18773, dir, { IMPORT_SECRET: 'r3-secret' }));
  sum = (await raw(base, 'GET', '/api/admin/accounts-summary', { headers: SECRET })).json;
  check('K: exactly ONE account remains', sum.accounts.length === 1, JSON.stringify(sum.accounts.map(a => a.username)));
  const surv = sum.accounts[0] || {};
  check('K: the survivor is the claim owner "Jordan"', surv.username === 'Jordan' && surv.claimOwner === true, JSON.stringify(surv));
  check('K: survivor history intact — 75 sessions', surv.workoutsCompleted === 75, `completed=${surv.workoutsCompleted}`);
  check('K: survivor history intact — 1,373 sets', surv.setsLogged === 1373, `sets=${surv.setsLogged}`);
  check('K: survivor history intact — 128 exercises', surv.exercisesInHistory === 128, `exercises=${surv.exercisesInHistory}`);
  const deleted = ((sum.consolidation || {}).deleted || []).map(d => d.username).sort();
  check('K: duplicate + merlin-proof deleted, by username', JSON.stringify(deleted) === JSON.stringify(['JordanSouth', 'merlin-proof']), JSON.stringify(deleted));
  const merged = (sum.consolidation || {}).merged || [];
  check('K: the stray setting merged (focusedMuscles from the duplicate)',
    merged.some(m => m.from === 'JordanSouth' && m.field === 'profile.focusedMuscles'), JSON.stringify(merged));
  check('K: nothing aborted on the happy path', ((sum.consolidation || {}).aborted || []).length === 0, JSON.stringify(sum.consolidation));

  const owner2 = client(base);
  const login = await owner2('POST', '/api/auth/login', { username: 'Jordan', password: 'owner-pass-111' });
  check('K: survivor still signs in with its own password', login.status === 200, `status ${login.status}`);
  b = (await owner2('GET', '/api/bootstrap')).json;
  check('K: merged setting reads back on the survivor', (b.profile.focusedMuscles || []).includes('Chest'), JSON.stringify(b.profile.focusedMuscles));
  check('K: survivor program intact', !!b.program && b.program.name === 'My Gravl Rotation', b.program && b.program.name);

  // Jordan's saved seed values round-trip unchanged through the new shape.
  const seedBody = {
    goal: 'General Fitness', experience: 'Advanced — 3+ years', daysPerWeek: 3,
    equipment: ['Barbell & rack', 'Dumbbells', 'Bench'], limitations: '', sessionMinutes: 45,
    split: 'Push, Pull, Legs', splitCustom: '', variety: 'Consistent',
    setsOptions: [3, 4, 5], repRanges: ['8-12', '12-15'], repStyle: 'Standard', deload: 'None',
    focusedMuscles: [], excludedMuscles: [],
    warmup: false, stretching: false, supersets: true, dropsets: false, warmupSets: false, restTimer: true,
    restSeconds: 90, restAutoStart: true, units: 'lb', equipmentAccess: 'Full gym', trainingDays: [],
    progressionPace: 'Standard', cardioFinisher: '', cardioMinutes: 20, blockedExercises: [], appearance: 'Auto',
  };
  const seedSave = await owner2('POST', '/api/profile', seedBody);
  check('K: seed settings save cleanly', seedSave.status === 200, JSON.stringify(seedSave.json).slice(0, 200));
  b = (await owner2('GET', '/api/bootstrap')).json;
  const p = b.profile;
  check('K: seed values read back unchanged',
    p.split === 'Push, Pull, Legs' && p.goal === 'General Fitness' && p.experience === 'Advanced — 3+ years'
    && p.variety === 'Consistent' && p.sessionMinutes === 45 && JSON.stringify(p.setsOptions) === '[3,4,5]'
    && JSON.stringify(p.repRanges) === '["8-12","12-15"]' && p.deload === 'None' && p.supersets === true && p.restTimer === true,
    JSON.stringify({ split: p.split, goal: p.goal, exp: p.experience, variety: p.variety, mins: p.sessionMinutes, sets: p.setsOptions, reps: p.repRanges, deload: p.deload, supersets: p.supersets, restTimer: p.restTimer }));
  const touch = await owner2('POST', '/api/profile', { ...seedBody, appearance: 'Dark' });
  b = (await owner2('GET', '/api/bootstrap')).json;
  check('K: an unrelated save leaves every seed value untouched',
    touch.status === 200 && b.profile.appearance === 'Dark' && b.profile.split === 'Push, Pull, Legs'
    && b.profile.sessionMinutes === 45 && JSON.stringify(b.profile.setsOptions) === '[3,4,5]' && b.profile.supersets === true,
    JSON.stringify({ appearance: b.profile.appearance, split: b.profile.split }));

  // Login fix + multi-user end to end.
  const ghost = client(base);
  const badLogin = await ghost('POST', '/api/auth/login', { username: 'JordanSouth', password: 'dup-pass-1111' });
  check('K: the deleted duplicate can no longer sign in', badLogin.status === 401, `status ${badLogin.status}`);
  const unknown = await ghost('POST', '/api/auth/login', { username: 'no-such-person', password: 'whatever-11' });
  check('K: unknown username says so in plain words (no silent fresh account)',
    unknown.status === 401 && /No account with that username/.test(unknown.json.error || ''), JSON.stringify(unknown.json));
  const fresh = client(base);
  const su = await fresh('POST', '/api/auth/signup', { username: 'TestPerson', password: 'test-pass-111' });
  const fb = (await fresh('GET', '/api/bootstrap')).json;
  check('K: multi-user still works — a genuinely new person signs up fresh', su.status === 200 && fb.username === 'TestPerson' && fb.workouts.length === 0,
    `signup ${su.status}, workouts ${fb.workouts && fb.workouts.length}`);
  const del = await fresh('POST', '/api/auth/delete-account', { password: 'test-pass-111' });
  sum = (await raw(base, 'GET', '/api/admin/accounts-summary', { headers: SECRET })).json;
  check('K: the fresh account deletes itself via its own sign-in',
    del.status === 200 && !sum.accounts.some(a => a.username === 'TestPerson'), `delete ${del.status}, accounts ${JSON.stringify(sum.accounts.map(a => a.username))}`);
  const flagAfterPhase2 = readFileSync(join(dir, 'consolidation-v1.json'), 'utf8');
  proc.kill(); await sleep(300);

  // Phase 3: idempotent — a second boot changes nothing.
  ({ proc, base } = await boot(18775, dir, { IMPORT_SECRET: 'r3-secret' }));
  sum = (await raw(base, 'GET', '/api/admin/accounts-summary', { headers: SECRET })).json;
  check('K: second boot — still exactly one account, history intact',
    sum.accounts.length === 1 && sum.accounts[0].workoutsCompleted === 75 && sum.accounts[0].setsLogged === 1373,
    JSON.stringify(sum.accounts.map(a => [a.username, a.workoutsCompleted, a.setsLogged])));
  check('K: second boot — consolidation flag byte-identical (nothing re-ran)',
    readFileSync(join(dir, 'consolidation-v1.json'), 'utf8') === flagAfterPhase2);
  proc.kill(); await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}

/* ============ K2) consolidation safety abort ============ */
{
  console.log('\nK2) consolidation safety abort — then merge v2 (Dec 2) folds the account in');
  const dir = tmp('abort');
  copyFileSync(CSV, join(dir, 'gravl.csv'));
  let { proc, base } = await boot(18777, dir, { IMPORT_SECRET: 'r3-secret' });
  const owner = client(base);
  await owner('POST', '/api/auth/signup', { username: 'Jordan', password: 'owner-pass-111' });
  const keeper = client(base);
  await keeper('POST', '/api/auth/signup', { username: 'keeper', password: 'keeper-pass-1' });
  await keeper('POST', '/api/onboarding', OB);
  let kb = (await keeper('GET', '/api/bootstrap')).json;
  const w0 = kb.workouts.find(w => w.status === 'planned');
  await keeper('POST', `/api/workouts/${w0.id}/start`, {});
  const exs = workoutExs(w0);
  exs[0].sets[0] = { ...exs[0].sets[0], done: true, actualReps: 10, actualWeight: 100 };
  await keeper('POST', `/api/workouts/${w0.id}/update`, { exercisesJson: JSON.stringify(exs) });
  await keeper('POST', `/api/workouts/${w0.id}/complete`, { durationSec: 1200 });
  kb = (await keeper('GET', '/api/bootstrap')).json;
  check('K2 setup: keeper holds one completed workout', kb.workouts.filter(w => w.status === 'completed').length === 1);
  proc.kill(); await sleep(300);

  ({ proc, base } = await boot(18779, dir, { IMPORT_SECRET: 'r3-secret' }));
  const sum = (await raw(base, 'GET', '/api/admin/accounts-summary', { headers: SECRET })).json;
  check('K2: the abort is recorded loudly in the consolidation report',
    ((sum.consolidation || {}).aborted || []).some(a => a.username === 'keeper'), JSON.stringify(sum.consolidation));
  // Dec 2 directive supersedes the abort's "leave untouched"
  // ending: Jordan ordered the accounts merged ("Merge the 2
  // accounts"), so merge v2 — which runs after the consolidation
  // at boot — folds keeper's history into the survivor instead of
  // leaving a second account standing. Proven end-to-end in
  // tests/merge-v2-verify.mjs; asserted here so this suite tracks
  // the shipped behavior.
  check('K2: merge v2 folds keeper into the survivor — one account, keeper\'s session preserved in the union',
    sum.accounts.length === 1 && sum.accounts[0].username === 'Jordan' && sum.accounts[0].workoutsCompleted === 76
    && ((sum.merge || {}).deleted || []).includes('keeper'),
    JSON.stringify(sum.accounts.map(a => [a.username, a.workoutsCompleted])));
  const keeper2 = client(base);
  const keeperLogin = await keeper2('POST', '/api/auth/login', { username: 'keeper', password: 'keeper-pass-1' });
  check('K2: keeper\'s own login is gone (merged away)', keeperLogin.status === 401, `status ${keeperLogin.status}`);
  const jordan2 = client(base);
  await jordan2('POST', '/api/auth/login', { username: 'Jordan', password: 'owner-pass-111' });
  kb = (await jordan2('GET', '/api/bootstrap')).json;
  check('K2: the survivor\'s logbook holds both histories (75 + keeper\'s 1)',
    kb.workouts.filter(w => w.status === 'completed').length === 76,
    `completed=${kb.workouts.filter(w => w.status === 'completed').length}`);
  proc.kill(); await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}

/* ============ S) settings effects (fallback generation) ============ */
{
  console.log('\nS) settings effects — flip it, regenerate, output changes');
  const dir = tmp('settings');
  const { proc, base } = await boot(18781, dir, {});
  const c = client(base);
  await c('POST', '/api/auth/signup', { username: 'setter', password: 'setter-pass-1' });
  await c('POST', '/api/onboarding', OB);
  let b = (await c('GET', '/api/bootstrap')).json;
  check('S setup: fallback week planned', plannedOf(b).length === 3, `planned=${plannedOf(b).length}`);

  // Units / rest / appearance persist and do NOT rebuild the week.
  let r = await saveSettings(c, { units: 'kg', restSeconds: 120, restAutoStart: false, appearance: 'Dark' });
  check('S: units+rest+appearance save without a rebuild', r.status === 200 && r.json.regenerated === false, JSON.stringify(r.json).slice(0, 160));
  b = (await c('GET', '/api/bootstrap')).json;
  check('S: units/rest/appearance read back', b.profile.units === 'kg' && b.profile.restSeconds === 120 && b.profile.restAutoStart === false && b.profile.appearance === 'Dark',
    JSON.stringify({ units: b.profile.units, rest: b.profile.restSeconds, auto: b.profile.restAutoStart, app: b.profile.appearance }));
  await saveSettings(c, { units: 'lb' });

  // Training days: sessions land on the chosen weekdays.
  r = await saveSettings(c, { trainingDays: ['Mon', 'Wed', 'Fri'] });
  b = (await c('GET', '/api/bootstrap')).json;
  const weekdays = plannedOf(b).map(w => new Date(`${w.scheduledFor}T12:00:00`).getDay());
  check('S: training days — sessions land on Mon/Wed/Fri', r.json.regenerated === true && weekdays.length === 3 && weekdays.every(d => [1, 3, 5].includes(d)),
    `regenerated=${r.json.regenerated}, weekdays=${JSON.stringify(weekdays)}`);

  // Equipment access: generation only picks allowed lifts.
  r = await saveSettings(c, { equipmentAccess: 'Home minimal' });
  b = (await c('GET', '/api/bootstrap')).json;
  const allowed = ['Dumbbells', 'Resistance bands'];
  const libByName = new Map([...ai.LIBRARY, ...ai.EXTRA_LIBRARY].map(e => [e.name, e]));
  const badPick = [];
  for (const w of plannedOf(b)) for (const ex of workoutExs(w)) {
    if (['Warm-up', 'Cool-down', 'Cardio'].includes(ex.muscle)) continue;
    const lib = libByName.get(ex.name);
    if (!lib) { badPick.push(`${ex.name} (not in library)`); continue; }
    if (lib.equipment.length && !lib.equipment.some(t => allowed.includes(t))) badPick.push(`${ex.name} [${lib.equipment.join('/')}]`);
  }
  check('S: Home minimal — every generated lift fits the access', r.json.regenerated === true && badPick.length === 0, badPick.join('; '));
  await saveSettings(c, { equipmentAccess: 'Full gym' });

  // Give the account history first: warm-up ramp sets are computed
  // from a known working weight, and a brand-new account's template
  // targets are effort cues. Log the first lift heavy, finish it.
  {
    const w = plannedOf((await c('GET', '/api/bootstrap')).json)[0];
    await c('POST', `/api/workouts/${w.id}/start`, {});
    const exs = workoutExs(w);
    exs[0].sets = exs[0].sets.map(s => ({ ...s, done: true, actualWeight: 200, actualReps: 12 }));
    await c('POST', `/api/workouts/${w.id}/update`, { exercisesJson: JSON.stringify(exs) });
    await c('POST', `/api/workouts/${w.id}/complete`, { durationSec: 1800 });
  }

  // Warm-up sets: real ramp sets appear/disappear with the toggle.
  r = await saveSettings(c, { warmupSets: true });
  b = (await c('GET', '/api/bootstrap')).json;
  const first = plannedOf(b)[0];
  const firstBig = workoutExs(first).find(e => !['Cardio', 'Warm-up', 'Cool-down'].includes(e.muscle));
  const wu = firstBig.sets.filter(s => s.setType === 'Warm-up');
  check('S: warm-up sets ON — two ramp sets lead the first big lift', wu.length === 2 && firstBig.sets[0].setType === 'Warm-up' && firstBig.sets[1].setType === 'Warm-up',
    JSON.stringify(firstBig.sets.map(s => s.setType || 'work')));
  r = await saveSettings(c, { warmupSets: false });
  b = (await c('GET', '/api/bootstrap')).json;
  const anyWu = plannedOf(b).some(w => workoutExs(w).some(e => e.sets.some(s => s.setType === 'Warm-up')));
  check('S: warm-up sets OFF — no ramp sets anywhere', r.json.regenerated === true && !anyWu);

  // Cardio finisher: pre-added to every new workout when on.
  r = await saveSettings(c, { cardioFinisher: 'Rowing Machine', cardioMinutes: 15 });
  b = (await c('GET', '/api/bootstrap')).json;
  const finOk = plannedOf(b).every(w => { const rm = workoutExs(w).find(e => e.name === 'Rowing Machine'); return rm && rm.sets[0].reps === '15 min'; });
  check('S: cardio finisher ON — every session ends with 15 min on the rower', r.json.regenerated === true && finOk,
    JSON.stringify(plannedOf(b).map(w => workoutNames(w))));
  r = await saveSettings(c, { cardioFinisher: '' });
  b = (await c('GET', '/api/bootstrap')).json;
  check('S: cardio finisher OFF — gone again', r.json.regenerated === true && plannedOf(b).every(w => !workoutNames(w).includes('Rowing Machine')));

  // Blocklist (fallback generation): a lift that IS generated disappears.
  b = (await c('GET', '/api/bootstrap')).json;
  const victim = workoutNames(plannedOf(b)[0])[0];
  r = await saveSettings(c, { blockedExercises: [victim] });
  b = (await c('GET', '/api/bootstrap')).json;
  check(`S: blocklist — "${victim}" is never generated again`,
    r.json.regenerated === true && plannedOf(b).every(w => !workoutNames(w).includes(victim)) && !programNames(b.program).includes(victim));

  // Blocklist (fallback substitutions): swaps never suggest it.
  await saveSettings(c, { blockedExercises: ['Dumbbell Bench Press', 'Incline Dumbbell Bench Press', 'Dumbbell Fly'] });
  const subs = await c('POST', '/api/substitutions', { exerciseName: 'Barbell Bench Press', muscle: 'Chest', reason: 'Machine is taken' });
  const altNames = (subs.json.alternatives || []).map(a => a.name);
  check('S: blocklist — substitutions never suggest a blocked lift',
    subs.status === 200 && altNames.length > 0 && !altNames.some(n => ['Dumbbell Bench Press', 'Incline Dumbbell Bench Press', 'Dumbbell Fly'].includes(n)),
    JSON.stringify(altNames));
  await saveSettings(c, { blockedExercises: [] });

  // Progression pace: the rollover step scales with the setting.
  const paceCases = [['Standard', '205 lb'], ['Conservative', '202.5 lb'], ['Aggressive', '207.5 lb']];
  for (const [pace, expected] of paceCases) {
    const pc = client(base);
    const uname = `pace-${pace.toLowerCase()}`;
    await pc('POST', '/api/auth/signup', { username: uname, password: 'pace-pass-111' });
    await pc('POST', '/api/onboarding', OB);
    await saveSettings(pc, { progressionPace: pace });
    let pb = (await pc('GET', '/api/bootstrap')).json;
    const w = pb.workouts.find(x => x.status === 'planned');
    await pc('POST', `/api/workouts/${w.id}/start`, {});
    const exs = workoutExs(w);
    exs[0].sets = exs[0].sets.map(s => ({ ...s, done: true, actualWeight: 200, actualReps: 99 }));
    await pc('POST', `/api/workouts/${w.id}/update`, { exercisesJson: JSON.stringify(exs) });
    await pc('POST', `/api/workouts/${w.id}/complete`, { durationSec: 1800 });
    // The next week is cloned when the whole week is done — finish
    // the remaining sessions (nothing logged) to trigger the clone.
    for (let guard = 0; guard < 5; guard++) {
      pb = (await pc('GET', '/api/bootstrap')).json;
      if (pb.workouts.some(x => x.status === 'planned' && x.title === w.title && x.id !== w.id)) break;
      const rest = pb.workouts.find(x => x.status === 'planned');
      if (!rest) break;
      await pc('POST', `/api/workouts/${rest.id}/start`, {});
      await pc('POST', `/api/workouts/${rest.id}/complete`, { durationSec: 900 });
    }
    pb = (await pc('GET', '/api/bootstrap')).json;
    const next = pb.workouts.find(x => x.status === 'planned' && x.title === w.title && x.id !== w.id);
    const got = next ? workoutExs(next)[0].sets[0].targetWeight : '(no next session)';
    check(`S: pace ${pace} — a beaten 200 lb lift rolls to ${expected}`, got === expected, `got ${got} (${exs[0].name})`);
  }

  /* ===== C) client logic, against this live server ===== */
  console.log('\nC) client — served bundle wiring + extracted logic');
  const appJs = await (await fetch(`${base}/app.js`)).text();
  const css = await (await fetch(`${base}/styles.css`)).text();
  const indexHtml = await (await fetch(`${base}/`)).text();
  for (const [label, needle] of [
    ['local drafts persist sets on-device', 'wo_draft_'],
    ['offline save note in plain words', 'saved on this phone'],
    ['busy-state helper wired', 'withBusy'],
    ['failed taps offer a retry', "Didn't go through — tap to retry"],
    ['loading skeleton', 'skel'],
    ['Today wrong-account banner', 'Your history is on your other account'],
    ['History banner keeps "different account"', 'different account'],
    ['appearance mirror', 'wo_appearance'],
    ['rest duration from settings', 'restSeconds'],
    ['training days in settings', 'trainingDays'],
    ['blocklist in settings', 'blockedExercises'],
    ['progression pace in settings', 'progressionPace'],
    ['cardio finisher in settings', 'cardioFinisher'],
    ['equipment access in settings', 'equipmentAccess'],
  ]) check(`C: bundle carries ${label}`, appJs.includes(needle), `missing: ${needle}`);
  check('C: stylesheet carries the pinned dark theme + skeleton', css.includes(':root[data-theme="dark"]') && css.includes('.skel'));
  check('C: app shell applies the theme before first paint', indexHtml.includes('wo_appearance'));

  const uStart = appJs.indexOf('const LB_PER_KG');
  const uEnd = appJs.indexOf('/* ---------- appearance', uStart);
  const units = new Function('state', `${appJs.slice(uStart, uEnd)}; return { dispW, toLb, convTarget, unconvTarget };`)({ data: { profile: { units: 'kg' } } });
  check('C: kg display converts (225 lb → 102.1 kg)', units.dispW(225) === 102.1, `got ${units.dispW(225)}`);
  check('C: kg input converts back (100 kg → 220.5 lb)', units.toLb(100) === 220.5, `got ${units.toLb(100)}`);
  check('C: target strings convert, effort cues pass through',
    units.convTarget('225 lb') === '102.1 kg' && units.convTarget('RPE 7 — leaves about 3 reps in reserve') === 'RPE 7 — leaves about 3 reps in reserve'
    && units.unconvTarget('102.1 kg') === '225.1 lb',
    `${units.convTarget('225 lb')} / ${units.unconvTarget('102.1 kg')}`);
  const unitsLb = new Function('state', `${appJs.slice(uStart, uEnd)}; return { dispW, convTarget };`)({ data: { profile: { units: 'lb' } } });
  check('C: lb mode is a pass-through', unitsLb.dispW(225) === 225 && unitsLb.convTarget('225 lb') === '225 lb');

  const dStart = appJs.indexOf('function draftKey');
  const dEnd = appJs.indexOf('/* Pending server flushes', dStart);
  const store = new Map();
  const fakeLs = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  const drafts = new Function('localStorage', `${appJs.slice(dStart, dEnd)}; return { readDraft, writeDraft, clearDraft, loggedDataCount };`)(fakeLs);
  const loggedExs = [{ name: 'Bench', sets: [{ done: true, actualReps: 8, actualWeight: 200 }, { done: false, actualReps: null, actualWeight: null }] }];
  drafts.writeDraft(42, loggedExs);
  check('C: draft round-trips through local storage', JSON.stringify(drafts.readDraft(42)) === JSON.stringify(loggedExs));
  check('C: logged-data count ranks a worked draft above an empty server copy',
    drafts.loggedDataCount(loggedExs) === 5 && drafts.loggedDataCount([{ name: 'Bench', sets: [{ done: false, actualReps: null, actualWeight: null }] }]) === 0,
    `got ${drafts.loggedDataCount(loggedExs)}`);
  drafts.clearDraft(42);
  check('C: draft clears', drafts.readDraft(42) === null);

  proc.kill(); await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}

/* ============ M) model-path enforcement (stub model) ============ */
{
  console.log('\nM) blocklist vs the model — program, swaps, and coach adds');
  const prompts = [];
  const stubProgram = {
    name: 'Stub Program', summary: 's', rationale: 'r', weeklySplit: 'Push · Pull · Legs', progressionRule: 'p',
    days: ['Push', 'Pull', 'Legs'].map((t, i) => ({
      label: `Day ${i + 1}`, title: t, focus: 'Everything',
      exercises: [
        { name: 'Barbell Bench Press', muscle: 'Chest', sets: 4, reps: '6-8', targetWeight: '100 lb', restSeconds: 120, notes: 'n' },
        { name: 'Overhead Press', muscle: 'Shoulders', sets: 3, reps: '8-12', targetWeight: '60 lb', restSeconds: 90, notes: 'n' },
      ],
    })),
  };
  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      let content = '';
      try { content = JSON.parse(raw).messages[0].content; } catch { /* ignore */ }
      prompts.push(content);
      let out;
      if (content.includes('Give exactly 3 alternatives')) {
        out = {
          alternatives: [
            { name: 'Dumbbell Bench Press', muscle: 'Chest', sets: 4, reps: '8-12', why: 'stub', cue: 'stub' },
            { name: 'Push-Up', muscle: 'Chest', sets: 3, reps: '12-15', why: 'stub', cue: 'stub' },
            { name: 'Cable Fly', muscle: 'Chest', sets: 3, reps: '12-15', why: 'stub', cue: 'stub' },
          ],
        };
      } else if (content.includes('actionType')) {
        out = {
          reply: 'Added it to your Push day.', actionType: 'none', updatedExercises: [],
          edit: { kind: 'add_exercise', dayTitle: 'Push', exercise: { name: 'Barbell Bench Press', muscle: 'Chest', sets: 3, reps: '8-12', targetWeight: '100 lb', restSeconds: 90, notes: '' } },
        };
      } else {
        out = stubProgram;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(out) } }] }));
    });
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const dir = tmp('model');
  const { proc, base } = await boot(18783, dir, {
    MODEL_API_KEY: 'stub-key', META_MODEL_API_BASE: `http://127.0.0.1:${mock.address().port}/v1`,
  });
  const c = client(base);
  await c('POST', '/api/auth/signup', { username: 'modeluser', password: 'model-pass-11' });
  await c('POST', '/api/onboarding', OB);
  let b = (await c('GET', '/api/bootstrap')).json;
  check('M setup: the stub program installed (bench present)', programNames(b.program).includes('Barbell Bench Press'), JSON.stringify(programNames(b.program)));

  const r = await saveSettings(c, { blockedExercises: ['Barbell Bench Press'] });
  b = (await c('GET', '/api/bootstrap')).json;
  check('M: model program is rebuilt without the blocked lift',
    r.json.regenerated === true && !programNames(b.program).includes('Barbell Bench Press') && plannedOf(b).every(w => !workoutNames(w).includes('Barbell Bench Press')),
    JSON.stringify(programNames(b.program)));
  check('M: the generation prompt carries the blocklist rule',
    prompts.some(p => p.includes('NEVER program these exercises') && p.includes('Barbell Bench Press')));

  const sent = await c('POST', '/api/coach/send', { content: 'Add barbell bench press to my Push day' });
  b = (await c('GET', '/api/bootstrap')).json;
  check('M: a coach add of a blocked lift never lands',
    sent.status === 200 && !programNames(b.program).includes('Barbell Bench Press') && plannedOf(b).every(w => !workoutNames(w).includes('Barbell Bench Press')),
    JSON.stringify(programNames(b.program)));
  check('M: the coach prompt carries the blocklist rule', prompts.some(p => p.includes('BLOCKLIST') && p.includes('Barbell Bench Press')));

  const subs = await c('POST', '/api/substitutions', { exerciseName: 'Incline Barbell Bench Press', muscle: 'Chest', reason: 'Machine is taken' });
  await saveSettings(c, { blockedExercises: ['Barbell Bench Press', 'Dumbbell Bench Press'] });
  const subs2 = await c('POST', '/api/substitutions', { exerciseName: 'Incline Barbell Bench Press', muscle: 'Chest', reason: 'Machine is taken' });
  const altNames2 = (subs2.json.alternatives || []).map(a => a.name);
  check('M: model substitutions lose the blocked alternative',
    subs.status === 200 && subs2.status === 200 && altNames2.length > 0 && !altNames2.includes('Dumbbell Bench Press'),
    JSON.stringify(altNames2));

  proc.kill(); mock.close(); await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) { console.log(`failures: ${failures.join(' · ')}`); process.exit(1); }
console.log('ALL GREEN');
