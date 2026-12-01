/* Round-2 verification (Dec 1) — Jordan's live reports, in order:
 *
 *   1. "i asked it to remove all barbell exercise and replace them
 *       with smith machine exercise and it changed nothing"
 *   2. "i asked it to add 20 minutes on the treadmill at 10 incline
 *       and it changed nothing"
 *   3. "the workout history is gone"
 *   4. "it also needs quick edits for the workout of the day"
 *
 * Root causes found by audit (see BUILD-NOTES.md round 2):
 *   - coach/send never mutated anything: it stored a *suggestion*
 *     behind a separate Apply tap, for ONE workout only; the program
 *     template was never edited, so future weeks cloned the old
 *     lifts back; the AI library had no Smith-machine or cardio
 *     entries at all, and coach output was never validated.
 *   - coach/apply rewrote the active workout from scratch, wiping
 *     sets already logged.
 *   - History renders from the signed-in account's own store; the
 *     Gravl import belongs to the first account that claimed it, and
 *     a second account context (Jordan's iOS in-app browser had
 *     already once returned program: null) sees an empty History
 *     with no explanation.
 *
 * Parts:
 *   A) history scope — the REAL Gravl CSV boot-seeded: the claim
 *      owner sees all 75 sessions; a second account sees zero plus
 *      a historyHint naming the situation; the IMPORT_SECRET
 *      re-import path also works on a fresh volume (throwaway only).
 *   B) coach edits (deterministic engine, fallback AI) — Jordan's
 *      exact two messages rewrite the program template AND the
 *      scheduled workouts, completed history stays verbatim, the
 *      treadmill add is idempotent, and the IMPORT_SECRET admin
 *      door applies the same edits server-side.
 *   C) model-supplied edits + apply preservation + quick edits —
 *      a stub model's structured `edit` is honored; coach/apply no
 *      longer wipes logged sets; /api/exercises serves the library
 *      incl. Smith/cardio; a hand-edited workout persists.
 *
 * Run: node tests/round2-verify.mjs — throwaway DATA_DIRs only.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, copyFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CSV = join(ROOT, 'gravl-injection', 'gravl-workouts-2026-12-01.csv');
let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function tmp(tag) { return mkdtempSync(join(tmpdir(), `r2-${tag}-`)); }

async function boot(port, dir, env = {}) {
  const proc = spawn('node', ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), DATA_DIR: dir, MODEL_API_KEY: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', d => process.stderr.write(`[server:${port}] ${d}`));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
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
const structDays = (program) => { const s = JSON.parse(program.structureJson); return Array.isArray(s) ? s : s.days; };
const dayNames = (program) => (program ? structDays(program).flatMap(d => d.exercises.map(e => e.name)) : []);
const workoutNames = (w) => JSON.parse(w.exercisesJson).map(e => e.name);

/* ============ A) history scope — the real Gravl CSV ============ */
{
  console.log('\nA) history scope (real Gravl CSV, boot-seeded)');
  const dir = tmp('hist');
  copyFileSync(CSV, join(dir, 'gravl.csv'));
  const { proc, base } = await boot(18791, dir, { IMPORT_SECRET: 'r2-secret' });
  const a = client(base);
  const b = client(base);
  try {
    let r = await raw(base, 'GET', '/api/auth/status');
    check('A0 the seeded pool is unclaimed before any signup', r.json.gravlClaimed === false, JSON.stringify(r.json));
    r = await a('POST', '/api/auth/signup', { username: 'ownerjordan', password: 'owner-pass-111' });
    check('A1 first signup claims the Gravl pool', r.json.claimedGravl === true, JSON.stringify(r.json).slice(0, 120));
    r = await a('GET', '/api/bootstrap');
    const completedA = r.json.workouts.filter(w => w.status === 'completed');
    check('A2 the claim owner sees all 75 imported sessions as history',
      completedA.length === 75, `got ${completedA.length}`);
    const months = {};
    for (const w of completedA) months[(w.completedAt || '').slice(0, 7)] = (months[(w.completedAt || '').slice(0, 7)] || 0) + 1;
    check('A3 history spans May–Nov 2026 (7 month groups, like the History tab renders)',
      Object.keys(months).length === 7 && Object.values(months).reduce((x, y) => x + y, 0) === 75,
      JSON.stringify(months));
    check('A4 the owner gets no wrong-account hint', r.json.historyHint === null, JSON.stringify(r.json.historyHint));

    r = await b('POST', '/api/auth/signup', { username: 'secondacct', password: 'second-pass-222' });
    check('A5 second signup does NOT claim the pool again', r.json.claimedGravl === false, JSON.stringify(r.json).slice(0, 120));
    r = await b('POST', '/api/onboarding', OB);
    check('A6 second account can build its own program', r.status === 200, JSON.stringify(r.json).slice(0, 120));
    r = await b('GET', '/api/bootstrap');
    const completedB = r.json.workouts.filter(w => w.status === 'completed');
    check('A7 second account history is empty (per-account scope — the reported symptom)',
      completedB.length === 0, `got ${completedB.length}`);
    check('A8 …but bootstrap now carries historyHint: 75 sessions live on the claim account',
      r.json.historyHint?.claimedByOther === true && r.json.historyHint?.claimedWorkouts === 75,
      JSON.stringify(r.json.historyHint));
    r = await a('GET', '/api/bootstrap');
    check('A9 the owner history is untouched by the second account',
      r.json.workouts.filter(w => w.status === 'completed').length === 75);
  } finally { proc.kill(); rmSync(dir, { recursive: true, force: true }); }
}

/* ===== A2) the IMPORT_SECRET re-import path (fresh volume) ====== */
{
  console.log('\nA2) re-import path via IMPORT_SECRET (throwaway volume)');
  const dir = tmp('reimport');
  const { proc, base } = await boot(18792, dir, { IMPORT_SECRET: 'r2-secret' });
  const a = client(base);
  try {
    const { readFileSync } = await import('node:fs');
    const csvText = readFileSync(CSV, 'utf8');
    let r = await raw(base, 'POST', '/api/import/gravl-csv', { body: { csv: csvText } });
    check('A10 import without the secret is refused', r.status === 401, `got ${r.status}`);
    r = await raw(base, 'POST', '/api/import/gravl-csv', { headers: { 'x-import-secret': 'r2-secret' }, body: { csv: csvText } });
    check('A11 import with the secret loads the canonical CSV into the pool',
      r.status === 200 && r.json.imported?.history === 75 && r.json.imported?.prs === 106,
      JSON.stringify(r.json).slice(0, 160));
    r = await a('POST', '/api/auth/signup', { username: 'restored', password: 'restore-pass-1' });
    check('A12 the next signup claims the restored pool', r.json.claimedGravl === true);
    r = await a('GET', '/api/bootstrap');
    check('A13 restored history shows all 75 sessions',
      r.json.workouts.filter(w => w.status === 'completed').length === 75);
  } finally { proc.kill(); rmSync(dir, { recursive: true, force: true }); }
}

/* ===== B) coach edits — Jordan's exact two messages ============= */
{
  console.log('\nB) coach edits actually apply (fallback engine)');
  const dir = tmp('coach');
  const { proc, base } = await boot(18793, dir, { IMPORT_SECRET: 'r2-secret' });
  const api = client(base);
  try {
    await api('POST', '/api/auth/signup', { username: 'coachtest', password: 'coach-pass-111' });
    let r = await api('POST', '/api/onboarding', OB);
    check('B0 onboarding built the fallback program', r.status === 200 && r.json.ok === true, JSON.stringify(r.json).slice(0, 120));
    r = await api('GET', '/api/bootstrap');
    const before = dayNames(r.json.program);
    check('B1 the template starts with barbell lifts',
      before.includes('Barbell Bench Press') && before.includes('Barbell Row') && before.includes('Barbell Back Squat'),
      before.join(' · '));
    const benchDay = structDays(r.json.program)
      .flatMap(d => d.exercises).find(e => e.name === 'Barbell Bench Press');
    const benchSets = benchDay.sets, benchReps = benchDay.reps;

    /* Complete the first workout (it contains Barbell Bench Press)
     * so the edit must prove completed history is untouchable. */
    const first = r.json.workouts.find(w => w.status === 'planned');
    const doneExs = JSON.parse(first.exercisesJson).map(ex => ({
      ...ex, sets: ex.sets.map(s => ({ ...s, done: true, actualReps: 8, actualWeight: 100 })),
    }));
    await api('POST', `/api/workouts/${first.id}/start`, {});
    await api('POST', `/api/workouts/${first.id}/update`, { exercisesJson: JSON.stringify(doneExs) });
    r = await api('POST', `/api/workouts/${first.id}/complete`, {});
    check('B2 first workout completed (barbell history now exists)', r.status === 200, JSON.stringify(r.json).slice(0, 120));

    r = await api('POST', '/api/coach/send', { content: 'remove all barbell exercise and replace them with smith machine exercise' });
    check('B3 his barbell→Smith message returns an applied edit',
      r.json.edit?.applied === true, JSON.stringify(r.json).slice(0, 200));
    r = await api('GET', '/api/bootstrap');
    const afterNames = dayNames(r.json.program);
    check('B4 program template has zero barbell exercises left',
      !afterNames.some(n => /barbell/i.test(n)), afterNames.join(' · '));
    const smithBench = structDays(r.json.program)
      .flatMap(d => d.exercises).find(e => e.name === 'Smith Machine Bench Press');
    check('B5 Smith Machine Bench Press carries the same sets/reps as the barbell original',
      !!smithBench && smithBench.sets === benchSets && smithBench.reps === benchReps,
      smithBench ? `${smithBench.sets}×${smithBench.reps} vs ${benchSets}×${benchReps}` : 'missing');
    const planned = r.json.workouts.filter(w => w.status === 'planned' || w.status === 'active');
    check('B6 every scheduled workout is barbell-free too',
      planned.length > 0 && planned.every(w => !workoutNames(w).some(n => /barbell/i.test(n))),
      planned.map(w => workoutNames(w).join(',')).join(' | '));
    const completed = r.json.workouts.find(w => w.status === 'completed');
    check('B7 completed history still says Barbell Bench Press, verbatim',
      workoutNames(completed).includes('Barbell Bench Press'), workoutNames(completed).join(' · '));
    const lastMsg = [...r.json.coachMessages].reverse().find(m => m.role === 'assistant');
    check('B8 the coach reply states the change as a fact (factual summary in chat)',
      /Swapped \d+ barbell exercises for Smith Machine/.test(lastMsg?.content || '')
        && /Completed history is untouched/.test(lastMsg?.content || ''),
      (lastMsg?.content || '').slice(0, 200));

    r = await api('POST', '/api/coach/send', { content: 'add 20 minutes on the treadmill at 10 incline' });
    check('B9 his treadmill message returns an applied edit',
      r.json.edit?.applied === true, JSON.stringify(r.json).slice(0, 200));
    r = await api('GET', '/api/bootstrap');
    const days = structDays(r.json.program);
    check('B10 every program day ends with a Treadmill finisher (20 min, Incline 10)',
      days.every(d => {
        const last = d.exercises[d.exercises.length - 1];
        return last.name === 'Treadmill' && last.reps === '20 min' && last.targetWeight === 'Incline 10';
      }), JSON.stringify(days.map(d => d.exercises[d.exercises.length - 1])).slice(0, 200));
    const planned2 = r.json.workouts.filter(w => w.status === 'planned' || w.status === 'active');
    check('B11 every scheduled workout ends with the same finisher in logged shape',
      planned2.length > 0 && planned2.every(w => {
        const exs = JSON.parse(w.exercisesJson);
        const last = exs[exs.length - 1];
        return last.name === 'Treadmill' && last.sets.length === 1
          && last.sets[0].reps === '20 min' && last.sets[0].targetWeight === 'Incline 10';
      }));
    r = await api('POST', '/api/coach/send', { content: 'add 20 minutes on the treadmill at 10 incline' });
    check('B12 re-asking is a no-op, not a duplicate finisher',
      r.json.edit?.applied === false, JSON.stringify(r.json).slice(0, 200));
    r = await api('GET', '/api/bootstrap');
    const days2 = structDays(r.json.program);
    check('B13 still exactly one Treadmill per day',
      days2.every(d => d.exercises.filter(e => e.name === 'Treadmill').length === 1));

    /* The admin door Merlin can use on the real program later. */
    r = await raw(base, 'POST', '/api/admin/coach-edit', { body: { message: 'remove all smith machine exercises and replace them with barbell exercises' } });
    check('B14 admin coach-edit without the secret is refused', r.status === 401, `got ${r.status}`);
    r = await raw(base, 'POST', '/api/admin/coach-edit', {
      headers: { 'x-import-secret': 'r2-secret' },
      body: { message: 'remove all smith machine exercises and replace them with barbell exercises' },
    });
    check('B15 admin coach-edit with the secret applies the same edit engine',
      r.status === 200 && r.json.applied === true, JSON.stringify(r.json).slice(0, 200));
    r = await api('GET', '/api/bootstrap');
    check('B16 the round-trip restored Barbell Bench Press and dropped every Smith name',
      dayNames(r.json.program).includes('Barbell Bench Press')
        && !dayNames(r.json.program).some(n => /smith machine/i.test(n)),
      dayNames(r.json.program).join(' · '));
    r = await raw(base, 'POST', '/api/admin/coach-edit', {
      headers: { 'x-import-secret': 'r2-secret' },
      body: { edit: { kind: 'remove_exercise', matchName: 'treadmill' } },
    });
    check('B17 a structured remove edit drops the finishers',
      r.status === 200 && r.json.applied === true, JSON.stringify(r.json).slice(0, 200));
    r = await api('GET', '/api/bootstrap');
    check('B18 no Treadmill remains in the template',
      !dayNames(r.json.program).some(n => /treadmill/i.test(n)));
  } finally { proc.kill(); rmSync(dir, { recursive: true, force: true }); }
}

/* ===== C) model edits + apply preservation + quick edits ======== */
{
  console.log('\nC) stub model edits, apply preservation, quick-edit contract');
  const mock = http.createServer((req, res) => {
    let rawBody = '';
    req.on('data', d => { rawBody += d; });
    req.on('end', () => {
      let content = '';
      try { content = JSON.parse(rawBody).messages[0].content; } catch { /* ignore */ }
      /* The coach prompt carries the whole conversation — branch on
       * the LAST athlete message, like the real coach would. */
      const athleteLines = [...content.matchAll(/Athlete: (.+)/g)].map(m => m[1]);
      const lastAsk = athleteLines[athleteLines.length - 1] || '';
      let payload;
      if (lastAsk.includes('purge every cable')) {
        payload = {
          reply: 'Swapping the cable work for dumbbells.',
          actionType: 'none', updatedExercises: [],
          edit: { kind: 'replace_all', matchName: 'cable', stem: 'Dumbbell' },
        };
      } else if (lastAsk.includes('shoulder is sore')) {
        payload = {
          reply: 'Easing the loads for today.',
          actionType: 'adjust_today',
          updatedExercises: [
            { name: 'Barbell Bench Press', muscle: 'Chest', sets: 4, reps: '6-8', targetWeight: '95 lb', restSeconds: 150, notes: 'Light — sore shoulder.' },
            { name: 'Dumbbell Fly', muscle: 'Chest', sets: 3, reps: '12-15', targetWeight: '25 lb', restSeconds: 60, notes: '' },
            { name: 'Dumbbell Curl', muscle: 'Biceps', sets: 3, reps: '12-15', targetWeight: '20 lb', restSeconds: 60, notes: '' },
          ],
          edit: null,
        };
      } else {
        payload = { reply: 'Got it.', actionType: 'none', updatedExercises: [], edit: null };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }));
    });
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const dir = tmp('stub');
  const { proc, base } = await boot(18794, dir, {
    MODEL_API_KEY: 'stub-key', META_MODEL_API_BASE: `http://127.0.0.1:${mock.address().port}/v1`,
  });
  const api = client(base);
  try {
    await api('POST', '/api/auth/signup', { username: 'stubuser', password: 'stub-pass-111' });
    await api('POST', '/api/onboarding', OB);
    let r = await api('POST', '/api/import', {
      program: {
        name: 'Stub Program', summary: 's', rationale: 'r', weeklySplit: 'One day', progressionRule: 'p',
        days: [{
          label: 'Day 1', title: 'Push', focus: 'Chest',
          exercises: [
            { name: 'Barbell Bench Press', muscle: 'Chest', sets: 4, reps: '6-8', targetWeight: '185 lb', restSeconds: 150, notes: '' },
            { name: 'Cable Fly', muscle: 'Chest', sets: 3, reps: '12-15', targetWeight: '40 lb', restSeconds: 60, notes: '' },
            { name: 'Cable Curl', muscle: 'Biceps', sets: 3, reps: '12-15', targetWeight: '30 lb', restSeconds: 60, notes: '' },
          ],
        }],
      },
    });
    check('C0 custom program imported (Cable Fly + Cable Curl in place)', r.status === 200 && r.json.imported?.programDays === 1, JSON.stringify(r.json).slice(0, 160));

    r = await api('POST', '/api/coach/send', { content: 'purge every cable movement and use dumbbells instead' });
    check('C1 a model-supplied structured edit is executed (not just talked about)',
      r.json.edit?.applied === true, JSON.stringify(r.json).slice(0, 200));
    r = await api('GET', '/api/bootstrap');
    const names = dayNames(r.json.program);
    check('C2 cable lifts became dumbbell lifts in the template',
      names.includes('Dumbbell Fly') && names.includes('Dumbbell Curl') && !names.some(n => /cable/i.test(n)),
      names.join(' · '));

    /* Apply preservation: log a set, then apply a coach adjustment —
     * the logged set must survive. */
    const w = r.json.workouts.find(x => x.status === 'planned');
    const exs = JSON.parse(w.exercisesJson);
    exs[0].sets[0] = { ...exs[0].sets[0], done: true, actualReps: 8, actualWeight: 185 };
    await api('POST', `/api/workouts/${w.id}/start`, {});
    await api('POST', `/api/workouts/${w.id}/update`, { exercisesJson: JSON.stringify(exs) });
    r = await api('POST', '/api/coach/send', { content: 'my shoulder is sore today' });
    check('C3 a non-edit coach message still stores an apply-able suggestion',
      r.json.edit === null, JSON.stringify(r.json).slice(0, 160));
    r = await api('GET', '/api/bootstrap');
    const msg = [...r.json.coachMessages].reverse().find(m => m.suggestionJson);
    check('C4 the suggestion targets the active workout', !!msg, 'no suggestion stored');
    r = await api('POST', '/api/coach/apply', { messageId: msg.id });
    check('C5 apply succeeds', r.status === 200, JSON.stringify(r.json).slice(0, 160));
    r = await api('GET', '/api/bootstrap');
    const after = r.json.workouts.find(x => x.id === w.id);
    const bench = JSON.parse(after.exercisesJson).find(e => e.name === 'Barbell Bench Press');
    check('C6 the logged set survives the apply (done, 8 reps @ 185)',
      bench?.sets[0]?.done === true && bench?.sets[0]?.actualReps === 8 && bench?.sets[0]?.actualWeight === 185,
      JSON.stringify(bench?.sets?.[0]));

    /* Quick-edit contract: the library endpoint + a hand edit that
     * persists through the same update route the Today screen uses. */
    r = await api('GET', '/api/exercises');
    const libNames = (r.json.exercises || []).map(e => e.name);
    check('C7 /api/exercises serves Smith-machine + cardio extras for the picker',
      libNames.includes('Smith Machine Bench Press') && libNames.includes('Treadmill') && libNames.includes('Barbell Bench Press'),
      `${libNames.length} entries`);
    const edited = JSON.parse(after.exercisesJson)
      .filter(e => e.name !== 'Dumbbell Curl')
      .map(e => e.name === 'Barbell Bench Press'
        ? { ...e, sets: e.sets.map((s, i) => (i === 0 ? { ...s, targetWeight: '205 lb', reps: '5' } : s)) }
        : e);
    edited.push({
      name: 'Treadmill', muscle: 'Cardio', notes: 'Finisher — 20 minutes at incline 10.', restSeconds: 0,
      sets: [{ reps: '20 min', targetWeight: 'Incline 10', actualReps: null, actualWeight: null, done: false }],
    });
    r = await api('POST', `/api/workouts/${w.id}/update`, { exercisesJson: JSON.stringify(edited) });
    check('C8 a quick edit (swap targets, remove, add finisher) saves', r.status === 200, JSON.stringify(r.json).slice(0, 120));
    r = await api('GET', '/api/bootstrap');
    const reread = JSON.parse(r.json.workouts.find(x => x.id === w.id).exercisesJson);
    check('C9 the edit survives a reload: finisher last, curl gone, set 1 retargeted',
      reread[reread.length - 1].name === 'Treadmill'
        && !reread.some(e => e.name === 'Dumbbell Curl')
        && reread.find(e => e.name === 'Barbell Bench Press').sets[0].targetWeight === '205 lb',
      reread.map(e => e.name).join(' · '));
  } finally { proc.kill(); mock.close(); rmSync(dir, { recursive: true, force: true }); }
}

/* ===== D) client wiring (static) ================================= */
{
  console.log('\nD) client wiring');
  const { readFileSync } = await import('node:fs');
  const appJs = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
  const loginHtml = readFileSync(join(ROOT, 'public', 'login.html'), 'utf8');
  check('D1 Today screen has the quick-edit mode', appJs.includes('Edit workout') && appJs.includes('Done editing'));
  check('D2 quick edits include swap/add/remove + cardio finisher',
    appJs.includes('showExercisePicker') && appJs.includes('Cardio finisher') && appJs.includes('Remove'));
  check('D3 History tab renders the wrong-account hint', appJs.includes('historyHint') && appJs.includes('different account'));
  check('D4 signup warns that a new account starts with empty history', loginHtml.includes('starts empty'));
  check('D5 the picker reads the server library endpoint', appJs.includes('/api/exercises'));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) console.log('failed checks:\n  ' + failures.join('\n  '));
process.exit(fail ? 1 : 0);
