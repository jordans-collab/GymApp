#!/usr/bin/env node
/*
 * End-to-end smoke for the standalone workout app.
 *
 * Boots the real server on a throwaway PORT + DATA_DIR and drives it
 * over HTTP exactly like the phone would:
 *   auth setup -> onboarding (fallback template) -> start -> log sets
 *   -> finish (fallback adaptation) -> history
 * then, on fresh data dirs:
 *   the JSON import shape (tests/fixtures/sample-import.json)
 *   the REAL Gravl CSV export (gravl-injection/gravl-workouts-2026-12-01.csv)
 *     — 75 sessions, the 2026-11-30 "Lower Body + Core" session,
 *       PRs Leg Press 850 / Deadlift 495, reconstructed rotation
 *   the DATA_DIR/gravl.csv boot seed loader
 * and checks the PWA shell (manifest, service worker, icons).
 *
 * No AI key is set for the test server, so this also proves the honest
 * fallback paths. Run: npm test
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const REAL_CSV = path.join(ROOT, 'gravl-injection', 'gravl-workouts-2026-12-01.csv');

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) console.log(`  ok  ${name}`);
  else { failures++; console.log(`FAIL  ${name} ${extra}`); }
}

async function boot(port, dataDir, extraEnv = {}) {
  const proc = spawn('node', ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, MODEL_API_KEY: '', META_MODEL_API_BASE: '', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', d => process.stderr.write(`[server] ${d}`));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`${base}/api/auth/status`); if (r.ok) return { proc, base }; } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 200));
  }
  proc.kill();
  throw new Error(`server on ${port} never came up`);
}

function client(base) {
  let cookie = '';
  return async (method, p, body, headers = {}) => {
    const r = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    });
    const setCookie = r.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, json, text, headers: r.headers };
  };
}

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `wo-smoke-${name}-`));

/* =============== 1. core flow on the fallback engine =============== */
console.log('— core flow (onboarding → log → adapt → history) —');
{
  const { proc, base } = await boot(18741, tmp('core'));
  const api = client(base);
  try {
    let r = await api('GET', '/api/bootstrap');
    check('bootstrap requires sign-in', r.status === 401);

    r = await api('GET', '/api/auth/status');
    check('auth status: no accounts yet', r.json.hasAccounts === false && r.json.me === null);

    r = await api('POST', '/api/auth/signup', { username: 'jordan', password: 'test-pass-1' });
    check('sign-up creates the account and signs in', r.status === 200 && r.json.ok === true && r.json.username === 'jordan');

    r = await api('POST', '/api/auth/signup', { username: 'Jordan', password: 'second-try' });
    check('duplicate username refused (case-insensitive)', r.status === 409);

    r = await api('GET', '/api/bootstrap');
    check('fresh bootstrap is empty', r.json.profile === null && r.json.program === null && r.json.workouts.length === 0);
    check('AI honestly reported as not connected', r.json.ai.live === false);
    check('no brain label when not connected', r.json.ai.label === null);

    r = await api('POST', '/api/onboarding', {
      goal: 'Build muscle', experience: 'Intermediate — 1–3 years', daysPerWeek: 3,
      equipment: ['Barbell & rack', 'Dumbbells', 'Bench'], limitations: '', sessionMinutes: 60,
    });
    check('onboarding builds a program', r.status === 200 && !!r.json.programName, JSON.stringify(r.json));

    r = await api('GET', '/api/bootstrap');
    check('program is the labeled template fallback', r.json.program.source === 'fallback');
    check('first week planned (3 workouts)', r.json.workouts.filter(w => w.status === 'planned').length === 3);
    check('coach welcome message exists', r.json.coachMessages.length === 1 && r.json.coachMessages[0].role === 'assistant');

    const first = r.json.workouts.find(w => w.status === 'planned');
    const exs = JSON.parse(first.exercisesJson);
    check('planned workout carries logged-set structure', exs.length >= 3 && Array.isArray(exs[0].sets) && exs[0].sets[0].done === false);

    r = await api('POST', `/api/workouts/${first.id}/start`, {});
    check('workout starts', r.status === 200);

    // Log every set of the first exercise at the top of its rep range.
    const logged = exs.map((ex, i) => i !== 0 ? ex : {
      ...ex,
      sets: ex.sets.map(s => ({ ...s, done: true, actualReps: parseInt(String(s.reps).split('-').pop(), 10) || 10, actualWeight: 100 })),
    });
    r = await api('POST', `/api/workouts/${first.id}/update`, { exercisesJson: JSON.stringify(logged) });
    check('set log saves', r.status === 200);

    r = await api('POST', `/api/workouts/${first.id}/complete`, { durationSec: 2700 });
    check('workout completes with an adaptation', r.status === 200 && r.json.adaptation !== null, JSON.stringify(r.json));
    check('fallback adaptation says what it is', /Built-in progression rules/.test(r.json.adaptation.explanation));

    r = await api('GET', '/api/bootstrap');
    const done = r.json.workouts.filter(w => w.status === 'completed');
    check('history holds the finished workout', done.length === 1 && done[0].id === first.id);
    check('next session carries the adjustment note', r.json.workouts.some(w => w.status === 'planned' && w.aiNote.length > 0));
    check('adaptation log entry recorded', r.json.adjustments.length === 1 && r.json.adjustments[0].source === 'fallback');

    // Coach without a key: must answer honestly, never fake coaching.
    r = await api('POST', '/api/coach/send', { content: 'Why is this exercise in my program?' });
    check('coach send accepted', r.status === 200);
    r = await api('GET', '/api/bootstrap');
    const lastCoach = r.json.coachMessages[r.json.coachMessages.length - 1];
    check('coach fallback is honest about not being connected', /isn't connected/.test(lastCoach.content) && lastCoach.suggestionJson === '');

    // Substitutions from the built-in library.
    const target = JSON.parse(done[0].exercisesJson)[0];
    r = await api('POST', '/api/substitutions', { exerciseName: target.name, muscle: target.muscle, reason: 'No equipment for it today' });
    check('library substitutions return alternatives', r.status === 200 && Array.isArray(r.json.alternatives) && r.json.source === 'fallback', JSON.stringify(r.json).slice(0, 200));
    if (r.json.alternatives.length) {
      const alt = r.json.alternatives[0];
      const nextPlanned = (await api('GET', '/api/bootstrap')).json.workouts.find(w => w.status === 'planned');
      const swapTarget = JSON.parse(nextPlanned.exercisesJson)[0];
      r = await api('POST', '/api/replace-exercise', {
        workoutId: nextPlanned.id, oldName: swapTarget.name, newName: alt.name, muscle: alt.muscle,
        sets: alt.sets, reps: alt.reps, cue: alt.cue,
      });
      check('exercise swap applies', r.status === 200);
      const after = (await api('GET', '/api/bootstrap')).json.workouts.find(w => w.id === nextPlanned.id);
      check('swap is in the workout', JSON.parse(after.exercisesJson)[0].name === alt.name);
    }
  } finally { proc.kill(); }
}

/* =============== 2. JSON import shape =============== */
console.log('— JSON import (sample Gravl-shaped payload) —');
{
  const { proc, base } = await boot(18742, tmp('import'));
  const api = client(base);
  try {
    await api('POST', '/api/auth/signup', { username: 'jordan', password: 'test-pass-1' });
    const sample = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'sample-import.json'), 'utf8'));
    let r = await api('POST', '/api/import', sample);
    check('import accepted', r.status === 200 && r.json.imported.program === 'Sample Imported Program', JSON.stringify(r.json));
    check('import counts: 1 history, 2 PRs', r.json.imported.history === 1 && r.json.imported.prs === 2);

    r = await api('GET', '/api/bootstrap');
    check('onboarding skipped — profile from import', r.json.profile && r.json.profile.goal === 'Get stronger');
    check('program screen shows imported structure', (() => {
      const days = JSON.parse(r.json.program.structureJson);
      return days.length === 3 && days[0].exercises[0].name === 'Barbell Bench Press' && days[0].exercises[0].targetWeight === '185 lb';
    })());
    check('imported history is completed', r.json.workouts.filter(w => w.status === 'completed').length === 1);
    check('planned week built from imported days', r.json.workouts.filter(w => w.status === 'planned').length === 3);
    check('PRs loaded', r.json.prs.length === 2 && r.json.prs[0].exercise === 'Barbell Bench Press' && r.json.prs[0].weight === 225);
    check('imported program labeled as import', r.json.program.source === 'import');
  } finally { proc.kill(); }
}

/* =============== 3. the REAL Gravl CSV =============== */
console.log('— real Gravl CSV export —');
{
  check('real CSV fixture exists', fs.existsSync(REAL_CSV), REAL_CSV);
  const csvText = fs.readFileSync(REAL_CSV, 'utf8');
  const { proc, base } = await boot(18743, tmp('gravl'));
  const api = client(base);
  try {
    await api('POST', '/api/auth/signup', { username: 'jordan', password: 'test-pass-1' });
    let r = await api('POST', '/api/import/gravl-csv', csvText, { 'Content-Type': 'text/csv' });
    check('CSV import accepted', r.status === 200, JSON.stringify(r.json).slice(0, 300));
    check('stats: 1,373 set rows', r.json.stats.setRows === 1373, JSON.stringify(r.json.stats));
    check('stats: 75 sessions', r.json.stats.sessions === 75, JSON.stringify(r.json.stats));
    check('stats: 128 exercises', r.json.stats.exercises === 128, JSON.stringify(r.json.stats));
    check('stats: range 2026-05-23 → 2026-11-30', r.json.stats.firstDate === '2026-05-23' && r.json.stats.lastDate === '2026-11-30');
    check('imported counts match', r.json.imported.history === 75 && r.json.imported.exerciseHistory === 128);

    r = await api('GET', '/api/bootstrap');
    const completed = r.json.workouts.filter(w => w.status === 'completed');
    check('bootstrap: 75 completed sessions', completed.length === 75, `got ${completed.length}`);

    // The known session: 2026-11-30 "Lower Body + Core".
    const nov30 = completed.find(w => w.title === 'Lower Body + Core' && (w.completedAt || '').startsWith('2026-11-30'));
    check('2026-11-30 "Lower Body + Core" session present', !!nov30);
    if (nov30) {
      const exs = JSON.parse(nov30.exercisesJson);
      const lunge = exs.find(e => e.name === 'Barbell Lunge');
      check('Barbell Lunge sets are 95/135/135', !!lunge && lunge.sets.map(s => s.actualWeight).join('/') === '95/135/135',
        lunge ? lunge.sets.map(s => s.actualWeight).join('/') : 'exercise missing');
      const legExt = exs.find(e => e.name === 'Leg Extension');
      check('Leg Extension tops at 250', !!legExt && Math.max(...legExt.sets.map(s => s.actualWeight || 0)) === 250);
      check('session duration carried (61 min)', nov30.durationSec === 3660, `got ${nov30.durationSec}`);
    }

    const prLegPress = r.json.prs.find(p => p.exercise === 'Leg Press');
    const prDeadlift = r.json.prs.find(p => p.exercise === 'Deadlift');
    check('PR: Leg Press 850', !!prLegPress && prLegPress.weight === 850, JSON.stringify(prLegPress));
    check('PR: Deadlift 495', !!prDeadlift && prDeadlift.weight === 495, JSON.stringify(prDeadlift));

    check('per-exercise history: Leg Press max 850', r.json.exerciseHistory['Leg Press']?.maxWeight === 850);
    check('working weight: Barbell Lunge last top 135', r.json.exerciseHistory['Barbell Lunge']?.lastTopWeight === 135
      && r.json.exerciseHistory['Barbell Lunge']?.lastDate === '2026-11-30');

    // Reconstructed rotation: derived from the last ~3 weeks of actuals.
    check('program reconstructed from Gravl', r.json.program && r.json.program.source === 'import' && r.json.program.name === 'My Gravl Rotation');
    const days = JSON.parse(r.json.program.structureJson);
    const lowerDay = days.find(d => d.title === 'Lower Body + Core');
    check('rotation includes a Lower Body + Core day', !!lowerDay, days.map(d => d.title).join(', '));
    if (lowerDay) {
      const legExt = lowerDay.exercises.find(e => e.name === 'Leg Extension');
      check('rotation Leg Extension target = 250 lb (last session)', !!legExt && legExt.targetWeight === '250 lb', JSON.stringify(legExt));
      const lunge = lowerDay.exercises.find(e => e.name === 'Barbell Lunge');
      check('rotation Barbell Lunge target = 135 lb (last session)', !!lunge && lunge.targetWeight === '135 lb');
    }
    check('planned week built from the rotation', r.json.workouts.filter(w => w.status === 'planned').length === days.length);
    check('derived profile: no invented goal', r.json.profile.source === 'gravl-csv' && r.json.profile.goal === '' && r.json.profile.daysPerWeek >= 1);

    // Belt Squat DEADLIFT correction (2026-12-01): Jordan's new exercise
    // is the belt squat deadlift (a hinge), not the belt squat (squat).
    // The rotation's Gravl entry is normalized to the hinge prescription
    // — exactly one, no "Belt Squat" squat entry anywhere; history/PRs
    // untouched; stable across a re-read.
    const beltDl = lowerDay && lowerDay.exercises.filter(e => e.name === 'Belt Squat Deadlift');
    check('Belt Squat Deadlift: exactly one, hinge prescription (4 x 6-10 @ 225 lb, rest 150)', !!lowerDay
      && beltDl.length === 1 && beltDl[0].sets === 4 && beltDl[0].reps === '6-10'
      && beltDl[0].targetWeight === '225 lb' && beltDl[0].restSeconds === 150
      && beltDl[0].muscle === 'Hamstrings' && /Hinge at the hips/.test(beltDl[0].notes || ''),
      JSON.stringify(beltDl));
    check('no "Belt Squat" squat entry in the rotation Lower Body day', !!lowerDay
      && !lowerDay.exercises.some(e => e.name === 'Belt Squat'));
    check('original leg exercises kept', !!lowerDay
      && ['Barbell Lunge', 'Leg Extension', 'Seated Leg Curl'].every(n => lowerDay.exercises.some(e => e.name === n)));
    const plannedLower = r.json.workouts.find(w => w.status === 'planned' && w.title === 'Lower Body + Core');
    const plannedExs = plannedLower && JSON.parse(plannedLower.exercisesJson);
    const plannedDl = plannedExs && plannedExs.filter(e => e.name === 'Belt Squat Deadlift');
    check('Belt Squat Deadlift in the planned Lower Body session (4 sets, 6-10 @ 225 lb)', !!plannedDl
      && plannedDl.length === 1 && plannedDl[0].sets.length === 4
      && plannedDl[0].sets.every(s => s.reps === '6-10' && s.targetWeight === '225 lb' && s.done === false)
      && plannedDl[0].restSeconds === 150,
      JSON.stringify(plannedDl && plannedDl[0] && plannedDl[0].sets));
    check('no "Belt Squat" squat entry in the planned session', !!plannedExs
      && !plannedExs.some(e => e.name === 'Belt Squat'));
    check('PRs untouched by the correction (106)', r.json.prs.length === 106, `got ${r.json.prs.length}`);

    r = await api('GET', '/api/bootstrap');
    const daysAgain = JSON.parse(r.json.program.structureJson);
    const lowerAgain = daysAgain.find(d => d.title === 'Lower Body + Core');
    check('correction is idempotent (still exactly one deadlift, no squat)', !!lowerAgain
      && lowerAgain.exercises.filter(e => e.name === 'Belt Squat Deadlift').length === 1
      && !lowerAgain.exercises.some(e => e.name === 'Belt Squat'));
    check('history still 75 completed after re-read', r.json.workouts.filter(w => w.status === 'completed').length === 75);
  } finally { proc.kill(); }
}

/* =============== 3b. production correction: squat seed -> deadlift ====
 * Reproduces Jordan's live store as the FIRST (wrong) seed left it —
 * "Belt Squat" squat entry in the day + planned session, the Gravl
 * "Belt squat deadlift" still at its CSV shape, beltSquatSeeded set,
 * no fix marker — then reboots and proves the correction seed rewrites
 * it to exactly one Belt Squat Deadlift at the hinge prescription. */
console.log('— production correction (Belt Squat seed → Belt Squat Deadlift) —');
{
  const dir = tmp('beltfix');
  const csvText = fs.readFileSync(REAL_CSV, 'utf8');
  {
    const { proc, base } = await boot(18751, dir);
    const api = client(base);
    try {
      await api('POST', '/api/auth/signup', { username: 'jordan', password: 'test-pass-1' });
      const r = await api('POST', '/api/import/gravl-csv', csvText, { 'Content-Type': 'text/csv' });
      check('beltfix setup: CSV import accepted', r.status === 200);
    } finally { proc.kill(); }
  }
  // Rewind the store to the exact post-first-seed production shape.
  const storesPath = path.join(dir, 'stores.json');
  const all = JSON.parse(fs.readFileSync(storesPath, 'utf8'));
  const store = Object.values(all.accounts).find(s => s.programs && s.programs.some(p => p.name === 'My Gravl Rotation')) || all.pool;
  const prog = store.programs.find(p => p.name === 'My Gravl Rotation');
  prog.beltSquatSeeded = true;
  delete prog.beltDeadliftFixV2;
  const GRAVL_DL = {
    name: 'Belt squat deadlift', muscle: 'Quads', sets: 3, reps: '15',
    targetWeight: '225 lb', restSeconds: 90,
    notes: 'Working weight from your last Gravl session (2026-11-30).',
  };
  const OLD_SQUAT = {
    name: 'Belt Squat', muscle: 'Quads', sets: 4, reps: '8-12',
    targetWeight: '180 lb', restSeconds: 120,
    notes: 'Belt squat machine, total load — a starting weight the coach will progress. Belt low on the hips, chest tall, sit between your heels, drive through mid-foot.',
  };
  const loggedOf = (e) => ({
    name: e.name, muscle: e.muscle, notes: e.notes, restSeconds: e.restSeconds,
    sets: Array.from({ length: e.sets }, () => ({ reps: e.reps, targetWeight: e.targetWeight, actualReps: null, actualWeight: null, done: false })),
  });
  const days = JSON.parse(prog.structureJson);
  const lower = days.find(d => d.title === 'Lower Body + Core');
  const dlIdx = lower.exercises.findIndex(e => e.name.toLowerCase() === 'belt squat deadlift');
  lower.exercises[dlIdx] = { ...GRAVL_DL };
  lower.exercises.push({ ...OLD_SQUAT });
  prog.structureJson = JSON.stringify(days);
  const planned = store.workouts.find(w => w.programId === prog.id && w.status === 'planned' && w.title === 'Lower Body + Core');
  const pExs = JSON.parse(planned.exercisesJson);
  const pIdx = pExs.findIndex(e => e.name.toLowerCase() === 'belt squat deadlift');
  pExs[pIdx] = loggedOf(GRAVL_DL);
  pExs.push(loggedOf(OLD_SQUAT));
  planned.exercisesJson = JSON.stringify(pExs);
  fs.writeFileSync(storesPath, JSON.stringify(all));
  check('beltfix setup: store rewound to the post-seed production shape', dlIdx >= 0 && pIdx >= 0);

  const { proc, base } = await boot(18752, dir);
  const api = client(base);
  try {
    await api('POST', '/api/auth/login', { username: 'jordan', password: 'test-pass-1' });
    let r = await api('GET', '/api/bootstrap');
    const days2 = JSON.parse(r.json.program.structureJson);
    const lower2 = days2.find(d => d.title === 'Lower Body + Core');
    const dls = lower2.exercises.filter(e => e.name === 'Belt Squat Deadlift');
    check('correction: squat entry removed from the rotation day', !lower2.exercises.some(e => e.name === 'Belt Squat'));
    check('correction: exactly one Belt Squat Deadlift at the hinge prescription', dls.length === 1
      && dls[0].sets === 4 && dls[0].reps === '6-10' && dls[0].targetWeight === '225 lb'
      && dls[0].restSeconds === 150 && dls[0].muscle === 'Hamstrings' && /Hinge at the hips/.test(dls[0].notes || ''),
      JSON.stringify(dls));
    const planned2 = r.json.workouts.find(w => w.status === 'planned' && w.title === 'Lower Body + Core');
    const pExs2 = JSON.parse(planned2.exercisesJson);
    const pDls = pExs2.filter(e => e.name === 'Belt Squat Deadlift');
    check('correction: planned session fixed too (no squat, one deadlift, 4 x 6-10 @ 225)', !pExs2.some(e => e.name === 'Belt Squat')
      && pDls.length === 1 && pDls[0].sets.length === 4
      && pDls[0].sets.every(s => s.reps === '6-10' && s.targetWeight === '225 lb' && s.done === false)
      && pDls[0].restSeconds === 150,
      JSON.stringify(pDls));
    check('correction: history + PRs untouched (75 / 106)', r.json.workouts.filter(w => w.status === 'completed').length === 75
      && r.json.prs.length === 106);
    r = await api('GET', '/api/bootstrap');
    const lower3 = JSON.parse(r.json.program.structureJson).find(d => d.title === 'Lower Body + Core');
    check('correction: stable on re-read (marker holds, no re-add)', lower3.exercises.filter(e => e.name === 'Belt Squat Deadlift').length === 1
      && !lower3.exercises.some(e => e.name === 'Belt Squat'));
  } finally { proc.kill(); }
}

/* =============== 4. boot seed loader (DATA_DIR/gravl.csv) =============== */
console.log('— boot seed loader —');
{
  const dir = tmp('seed');
  fs.copyFileSync(REAL_CSV, path.join(dir, 'gravl.csv'));
  const { proc, base } = await boot(18744, dir);
  const api = client(base);
  try {
    await api('POST', '/api/auth/signup', { username: 'jordan', password: 'test-pass-1' });
    const r = await api('GET', '/api/bootstrap');
    check('seed loader loaded 75 sessions at boot', r.json.workouts.filter(w => w.status === 'completed').length === 75);
    check('seed file renamed after applying', fs.existsSync(path.join(dir, 'gravl.applied.csv')) && !fs.existsSync(path.join(dir, 'gravl.csv')));
  } finally { proc.kill(); }
}

/* =============== 5. PWA shell =============== */
console.log('— PWA shell —');
{
  const { proc, base } = await boot(18745, tmp('pwa'));
  try {
    let r = await fetch(`${base}/manifest.webmanifest`);
    const manifest = await r.json();
    check('manifest served, name "Workout", standalone', r.status === 200 && manifest.name === 'Workout' && manifest.display === 'standalone');
    r = await fetch(`${base}/sw.js`);
    const sw = await r.text();
    check('service worker served, pass-through (no cache)', r.status === 200 && /pass-through/.test(sw) && !/caches\.open/.test(sw));
    for (const p of ['/icons/icon-192.png', '/icons/icon-512.png', '/icons/apple-touch-icon.png']) {
      r = await fetch(base + p);
      const buf = Buffer.from(await r.arrayBuffer());
      check(`${p} is a real PNG`, r.status === 200 && buf.length > 500 && buf[0] === 0x89 && buf[1] === 0x50);
    }
    r = await fetch(`${base}/login`);
    check('login page served', r.status === 200 && (await r.text()).includes('Sign In — Workout'));
    r = await fetch(`${base}/`);
    check('home bounces to login when signed out', r.status === 200 && (await r.text()).includes('Sign In — Workout'));
  } finally { proc.kill(); }
}

/* =============== 6. multi-user: Gravl claim + isolation =============== */
console.log('— multi-user (first sign-up claims Gravl, everyone else fresh + private) —');
{
  const { proc, base } = await boot(18746, tmp('multi'), { IMPORT_SECRET: 'test-secret' });
  const a = client(base);
  const b = client(base);
  try {
    const csvText = fs.readFileSync(REAL_CSV, 'utf8');
    let r = await a('POST', '/api/import/gravl-csv', csvText, { 'Content-Type': 'text/csv', 'x-import-secret': 'test-secret' });
    check('secret import lands in the unclaimed pool', r.status === 200 && r.json.imported.history === 75, JSON.stringify(r.json).slice(0, 200));

    r = await a('POST', '/api/auth/signup', { username: 'firstlifter', password: 'first-pass-1' });
    check('first sign-up claims the Gravl data', r.status === 200 && r.json.claimedGravl === true, JSON.stringify(r.json));
    r = await a('GET', '/api/bootstrap');
    check('first account sees all 75 sessions', r.json.workouts.filter(w => w.status === 'completed').length === 75);
    check('first account sees the PRs', r.json.prs.some(p => p.exercise === 'Leg Press' && p.weight === 850));
    const aWorkoutId = r.json.workouts[0].id;

    r = await b('POST', '/api/auth/signup', { username: 'secondlifter', password: 'second-pass-1' });
    check('second sign-up does NOT claim Gravl', r.status === 200 && r.json.claimedGravl === false, JSON.stringify(r.json));
    r = await b('GET', '/api/bootstrap');
    check('second account starts fresh (onboarding)', r.json.profile === null && r.json.program === null && r.json.workouts.length === 0);
    check('second account has no PRs or exercise history', r.json.prs.length === 0 && Object.keys(r.json.exerciseHistory).length === 0);

    r = await b('POST', `/api/workouts/${aWorkoutId}/start`, {});
    check("second account cannot start the first account's workout", r.status === 404);
    r = await b('POST', `/api/workouts/${aWorkoutId}/update`, { exercisesJson: '[]' });
    check("second account cannot edit the first account's workout", r.status === 404);
    r = await b('DELETE', `/api/workouts/${aWorkoutId}`);
    check("second account cannot delete the first account's workout", r.status === 404);

    const c = client(base);
    r = await c('POST', '/api/auth/login', { username: 'firstlifter', password: 'wrong-pass' });
    check('wrong-password sign-in fails', r.status === 401);
    r = await c('POST', '/api/auth/login', { username: 'nosuchuser', password: 'first-pass-1' });
    check('unknown-username sign-in fails', r.status === 401);
    r = await c('POST', '/api/auth/login', { username: 'FirstLifter', password: 'first-pass-1' });
    check('sign-in works with any username casing', r.status === 200 && r.json.username === 'firstlifter');

    r = await b('POST', '/api/auth/logout', {});
    check('sign-out works', r.status === 200);
    r = await b('GET', '/api/bootstrap');
    check('signed-out bootstrap is refused', r.status === 401);
    r = await b('POST', '/api/auth/login', { username: 'secondlifter', password: 'second-pass-1' });
    check('second account signs back in', r.status === 200);
    r = await b('GET', '/api/bootstrap');
    check('second account still fresh after re-sign-in', r.json.workouts.length === 0);

    r = await a('GET', '/api/bootstrap');
    check("first account's data untouched by all of it", r.json.workouts.filter(w => w.status === 'completed').length === 75);
  } finally { proc.kill(); }
}

/* =============== 7. legacy migration: claimed single-user account =============== */
console.log('— legacy migration (existing password + data carry over, nothing lost) —');
{
  const crypto = await import('node:crypto');
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync('legacy-pass-1', salt, 64).toString('hex');
  const dir = tmp('legacy');
  fs.writeFileSync(path.join(dir, 'users.json'), JSON.stringify({ Jordan: { salt, hash, set_at: '2026-12-01T00:00:00.000Z' } }));
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({
    profile: { goal: 'Get stronger', experience: 'Advanced — 3+ years', daysPerWeek: 4, equipment: ['Barbell & rack'], limitations: '', sessionMinutes: 60, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z' },
    programs: [{ id: 1, name: 'Legacy Program', summary: 's', rationale: 'r', weeklySplit: 'w', progressionRule: 'p', structureJson: '[]', isActive: 1, source: 'import', createdAt: '2026-11-01T00:00:00.000Z' }],
    workouts: [{ id: 1, programId: 1, title: 'Legacy Session', focus: 'Pull', dayLabel: 'Day 1', status: 'completed', exercisesJson: '[]', aiNote: '', scheduledFor: '2026-11-20', durationSec: 3600, createdAt: '2026-11-20T00:00:00.000Z', completedAt: '2026-11-20T01:00:00.000Z' }],
    adjustments: [],
    coachMessages: [{ id: 1, role: 'assistant', content: 'saved coach note from before the upgrade', suggestionJson: '', applied: 0, createdAt: '2026-11-20T01:00:00.000Z' }],
    prs: [{ exercise: 'Deadlift', weight: 495, reps: 5, date: '2026-11-01' }],
    exerciseHistory: { Deadlift: { sessions: 9, lastDate: '2026-11-20', lastTopWeight: 495, lastSets: [], maxWeight: 495 } },
    nextId: { program: 2, workout: 2, adjustment: 1, coachMessage: 2 },
  }));
  fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify({
    legacytoken: { user: 'Jordan', created_at: Date.now(), expires_at: Date.now() + 3600000 },
  }));

  const { proc, base } = await boot(18747, dir);
  const api = client(base);
  try {
    let r = await api('GET', '/api/auth/status');
    check('migration: account exists and holds the claim', r.json.hasAccounts === true && r.json.gravlClaimed === true, JSON.stringify(r.json));

    // His pre-upgrade session (user stored as the display name) still works.
    const sessRes = await fetch(`${base}/api/bootstrap`, { headers: { Cookie: 'wo_session=legacytoken' } });
    const sessJson = await sessRes.json();
    check('migration: pre-upgrade session still signed in', sessRes.status === 200 && sessJson.profile && sessJson.profile.goal === 'Get stronger');

    const stranger = client(base);
    r = await stranger('POST', '/api/auth/login', { username: 'jordan', password: 'not-the-password' });
    check('migration: wrong password still fails', r.status === 401);

    r = await api('POST', '/api/auth/login', { username: 'jordan', password: 'legacy-pass-1' });
    check('migration: the SAME password signs in', r.status === 200 && r.json.username === 'Jordan', JSON.stringify(r.json));

    r = await api('GET', '/api/bootstrap');
    check('migration: profile intact', r.json.profile && r.json.profile.goal === 'Get stronger');
    check('migration: program intact', r.json.program && r.json.program.name === 'Legacy Program');
    check('migration: workout history intact', r.json.workouts.filter(w => w.status === 'completed').length === 1 && r.json.workouts[0].title === 'Legacy Session');
    check('migration: coach history intact', r.json.coachMessages.length === 1 && /saved coach note/.test(r.json.coachMessages[0].content));
    check('migration: PRs intact', r.json.prs.some(p => p.exercise === 'Deadlift' && p.weight === 495));

    const stores = JSON.parse(fs.readFileSync(path.join(dir, 'stores.json'), 'utf8'));
    check('migration: data moved under the owner account, pool empty',
      stores.accounts.jordan.workouts.length === 1 && stores.pool.workouts.length === 0);

    r = await stranger('POST', '/api/auth/signup', { username: 'newbie', password: 'newbie-pass-1' });
    check('migration: later sign-up cannot claim his data', r.status === 200 && r.json.claimedGravl === false);
    r = await stranger('GET', '/api/bootstrap');
    check('migration: later sign-up starts empty', r.json.workouts.length === 0 && r.json.prs.length === 0);
  } finally { proc.kill(); }
}


/* =============== 8. Meta Model API provider (mocked — no real key) =============== */
console.log('— Meta Model API provider (local mock, dummy key) —');
{
  // A local stand-in for https://api.meta.ai/v1: captures the request the
  // app builds and answers with a canned OpenAI-shaped coach reply. The
  // real API is never called — there is no real key in the test env.
  const captured = [];
  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      captured.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(raw || '{}') });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ reply: 'Mock Wonder coach reply.', actionType: 'none', updatedExercises: [] }) } }],
      }));
    });
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const mockBase = `http://127.0.0.1:${mock.address().port}/v1`;
  // An Anthropic key is set TOO: Meta must still win the provider order.
  const { proc, base } = await boot(18748, tmp('meta'), {
    MODEL_API_KEY: 'dummy-meta-key',
    ANTHROPIC_API_KEY: 'dummy-anthropic-key',
    META_MODEL_API_BASE: mockBase,
  });
  const api = client(base);
  try {
    await api('POST', '/api/auth/signup', { username: 'metalifter', password: 'meta-pass-1' });
    let r = await api('GET', '/api/bootstrap');
    check('meta: status reports live', r.json.ai.live === true, JSON.stringify(r.json.ai));
    check('meta: provider picked over Anthropic', r.json.ai.provider === 'meta', JSON.stringify(r.json.ai));
    check('meta: model is Muse Wonder', r.json.ai.model === 'muse-wonder-1.0', JSON.stringify(r.json.ai));
    check('meta: brain named honestly', r.json.ai.label === 'Muse Wonder via Meta', JSON.stringify(r.json.ai));

    // The Coach screen must actually show that label: the served client
    // renders a .brain-label line fed by bootstrap's ai.label when live.
    const clientRes = await fetch(`${base}/app.js`);
    const clientJs = await clientRes.text();
    check('meta: coach screen renders the brain label', clientRes.status === 200 && clientJs.includes('brain-label') && clientJs.includes('data.ai.label'), `status ${clientRes.status}`);
    const cssRes = await fetch(`${base}/styles.css`);
    check('meta: brain label is styled', cssRes.status === 200 && (await cssRes.text()).includes('.brain-label'), `status ${cssRes.status}`);

    r = await api('POST', '/api/coach/send', { content: 'Why is this exercise in my program?' });
    check('meta: coach send accepted', r.status === 200, JSON.stringify(r.json).slice(0, 200));
    r = await api('GET', '/api/bootstrap');
    const lastCoach = r.json.coachMessages[r.json.coachMessages.length - 1];
    check('meta: coach answer came from the model, not the fallback', lastCoach.content === 'Mock Wonder coach reply.', lastCoach.content);

    check('meta: exactly one API call was made', captured.length === 1, `got ${captured.length}`);
    if (captured.length) {
      const c = captured[0];
      check('meta: request hits Chat Completions', c.method === 'POST' && c.url === '/v1/chat/completions', `${c.method} ${c.url}`);
      check('meta: key sent as Bearer token', c.auth === 'Bearer dummy-meta-key', String(c.auth));
      check('meta: request model is Muse Wonder', c.body.model === 'muse-wonder-1.0', JSON.stringify(c.body).slice(0, 200));
      check('meta: request carries the coached prompt', Array.isArray(c.body.messages) && /personal AI coach/.test(c.body.messages[0].content || ''));
    }
  } finally { proc.kill(); mock.close(); }
}

/* =============== 9. settings (profile save, planned-week rebuild) =============== */
console.log('— settings (Gravl-style training settings, all wired) —');
{
  const { proc, base } = await boot(18749, tmp('settings'));
  const a = client(base);
  const b = client(base);
  try {
    let r = await a('POST', '/api/auth/signup', { username: 'settingslifter', password: 'settings-pass-1' });
    check('settings: sign-up works', r.status === 200);

    r = await a('GET', '/api/bootstrap');
    check('settings: bootstrap names the account', r.json.username === 'settingslifter', JSON.stringify(r.json.username));

    r = await a('POST', '/api/profile', { goal: 'Build muscle', experience: 'Intermediate — 1–3 years', daysPerWeek: 3, equipment: ['Dumbbells'], limitations: '', sessionMinutes: 60 });
    check('settings: save before onboarding is refused', r.status === 400);

    r = await a('POST', '/api/onboarding', {
      goal: 'Build muscle', experience: 'Intermediate — 1–3 years', daysPerWeek: 3,
      equipment: ['Barbell & rack', 'Dumbbells', 'Bench'], limitations: '', sessionMinutes: 60,
    });
    check('settings: onboarding builds the starting program', r.status === 200, JSON.stringify(r.json));

    r = await a('GET', '/api/bootstrap');
    check('settings: defaults ride the profile', r.json.profile.split === 'Auto' && r.json.profile.variety === 'Consistent'
      && r.json.profile.restTimer === true && r.json.profile.supersets === false && r.json.profile.setsOptions.length === 0,
      JSON.stringify(r.json.profile));

    // Log one completed workout so there is history the save must not touch.
    const first = r.json.workouts.find(w => w.status === 'planned');
    const exs = JSON.parse(first.exercisesJson);
    await a('POST', `/api/workouts/${first.id}/start`, {});
    const logged = exs.map((ex, i) => i !== 0 ? ex : {
      ...ex, sets: ex.sets.map(s => ({ ...s, done: true, actualReps: 10, actualWeight: 100 })),
    });
    await a('POST', `/api/workouts/${first.id}/update`, { exercisesJson: JSON.stringify(logged) });
    r = await a('POST', `/api/workouts/${first.id}/complete`, { durationSec: 2700 });
    check('settings: one workout logged', r.status === 200);
    r = await a('GET', '/api/bootstrap');
    const historyBefore = r.json.workouts.filter(w => w.status === 'completed').length;
    const prsBefore = JSON.stringify(r.json.prs);
    const exerciseHistoryBefore = JSON.stringify(r.json.exerciseHistory);
    check('settings: history holds the finished workout', historyBefore === 1);

    // The big save: new goal, 4 days, 45 min, PPL split, structure on.
    const bigSave = {
      goal: 'Lose fat', experience: 'Intermediate — 1–3 years', daysPerWeek: 4,
      equipment: ['Barbell & rack', 'Dumbbells', 'Bench'], limitations: 'Left knee cranky', sessionMinutes: 45,
      split: 'Push, Pull, Legs', variety: 'Consistent', setsOptions: [3, 4, 5], repRanges: ['8-12', '12-15'],
      repStyle: 'Standard', deload: 'None', focusedMuscles: ['Glutes'], excludedMuscles: ['Calves'],
      warmup: true, stretching: false, supersets: true, dropsets: false, warmupSets: false, restTimer: true,
    };
    r = await a('POST', '/api/profile', bigSave);
    check('settings: save accepted', r.status === 200 && r.json.ok === true, JSON.stringify(r.json).slice(0, 200));
    check('settings: save rebuilt the program', r.json.regenerated === true, JSON.stringify(r.json));

    r = await a('GET', '/api/bootstrap');
    check('settings: profile carries the new answers', r.json.profile.goal === 'Lose fat' && r.json.profile.daysPerWeek === 4
      && r.json.profile.sessionMinutes === 45 && r.json.profile.split === 'Push, Pull, Legs' && r.json.profile.supersets === true,
      JSON.stringify(r.json.profile));
    const planned = r.json.workouts.filter(w => w.status === 'planned');
    check('settings: planned week matches the new days/week', planned.length === 4, `got ${planned.length}`);
    check('settings: completed history untouched', r.json.workouts.filter(w => w.status === 'completed').length === historyBefore);
    check('settings: PRs and exercise history untouched', JSON.stringify(r.json.prs) === prsBefore && JSON.stringify(r.json.exerciseHistory) === exerciseHistoryBefore);

    const days = planned.map(w => ({ w, exs: JSON.parse(w.exercisesJson) }));
    check('settings: warmup leads every generated day', days.every(({ exs }) => exs.length > 0 && /Warm-Up/.test(exs[0].name)),
      JSON.stringify(days.map(({ w, exs }) => [w.title, exs[0] && exs[0].name])));
    check('settings: excluded muscle never programmed', days.every(({ exs }) => exs.every(e => e.muscle !== 'Calves')));
    const main = days.flatMap(({ exs }) => exs.filter(e => e.muscle !== 'Warm-up' && e.muscle !== 'Cool-down'));
    check('settings: set counts come from the saved scheme', main.length > 0 && main.every(e => [3, 4, 5].includes(e.sets.length)),
      JSON.stringify(main.map(e => e.sets.length)));
    check('settings: rep ranges come from the saved scheme', main.every(e => ['8-12', '12-15'].includes(e.sets[0].reps)),
      JSON.stringify([...new Set(main.map(e => e.sets[0].reps))]));
    check('settings: supersets are marked in the plan', days.some(({ exs }) => exs.some(e => /Superset/.test(e.notes || ''))));
    const legs = days.find(({ w }) => w.title === 'Legs');
    check('settings: focused muscle leads its session', !!legs && legs.exs.filter(e => e.muscle !== 'Warm-up')[0].muscle === 'Glutes',
      legs ? JSON.stringify(legs.exs.map(e => e.muscle)) : 'no Legs day');

    // A tools-only change saves without rebuilding the week.
    const plannedIds = planned.map(w => w.id).join(',');
    r = await a('POST', '/api/profile', { ...bigSave, restTimer: false });
    check('settings: tools-only save does not rebuild', r.status === 200 && r.json.regenerated === false, JSON.stringify(r.json));
    r = await a('GET', '/api/bootstrap');
    check('settings: rest-timer preference saved', r.json.profile.restTimer === false);
    check('settings: planned week kept on a tools-only save',
      r.json.workouts.filter(w => w.status === 'planned').map(w => w.id).join(',') === plannedIds);

    r = await a('POST', '/api/profile', { goal: 'Lose fat', experience: 'Intermediate — 1–3 years', daysPerWeek: 9, equipment: [], limitations: '', sessionMinutes: 45 });
    check('settings: out-of-range days refused', r.status === 400);
    r = await a('POST', '/api/profile', {
      goal: 'Lose fat', experience: 'Intermediate — 1–3 years', daysPerWeek: 4, equipment: ['Dumbbells'], limitations: '', sessionMinutes: 45, split: 'Banana',
    });
    check('settings: unknown split refused', r.status === 400);

    // Isolation: a second account's profile is its own.
    r = await b('POST', '/api/auth/signup', { username: 'otherlifter', password: 'other-pass-1' });
    check('settings: second sign-up works', r.status === 200 && r.json.claimedGravl === false);
    await b('POST', '/api/onboarding', {
      goal: 'Get stronger', experience: 'Beginner — under a year', daysPerWeek: 3,
      equipment: ['Dumbbells'], limitations: '', sessionMinutes: 60,
    });
    r = await b('GET', '/api/bootstrap');
    check("settings: second account keeps its own answers", r.json.profile.daysPerWeek === 3 && r.json.profile.supersets === false && r.json.profile.goal === 'Get stronger',
      JSON.stringify(r.json.profile));
    r = await a('GET', '/api/bootstrap');
    check("settings: first account unaffected by the second", r.json.profile.daysPerWeek === 4 && r.json.profile.supersets === true);

    // The served client carries Workout Settings as a Program-tab section.
    const clientRes = await fetch(`${base}/app.js`);
    const clientJs = await clientRes.text();
    check('settings: client ships Workout Settings under Program', clientJs.includes('workoutSettingsSection') && clientJs.includes('/api/profile') && clientJs.includes("'Workout Settings'") && clientJs.includes('frag.append(workoutSettingsSection(data))'));
    check('settings: no standalone Settings tab remains', !clientJs.includes('settingsTab') && !clientJs.includes("['settings', 'Settings']") && !clientJs.includes('Edit my answers'));
    // Bottom nav: five phone tabs. Program, History, and Sign out live under More.
    const navAt = clientJs.indexOf("class: 'nav'");
    check('nav: five phone tabs, Program and History under More',
      navAt > -1
      && clientJs.includes("['today', 'Today'], ['eat', 'Eat'], ['prep', 'Prep'], ['coach', 'Coach'], ['more', 'More']")
      && clientJs.includes("h('span', { class: 't' }, 'Program')")
      && clientJs.includes("h('span', { class: 't' }, 'History')")
      && clientJs.includes("h('span', { class: 't' }, 'Sign out')")
      && !clientJs.slice(navAt, navAt + 900).includes('Settings'));
    // The shell is never cacheable — a deploy must show on the next open.
    const loginRes = await fetch(`${base}/login`);
    check('cache: login HTML goes out no-store', (loginRes.headers.get('cache-control') || '').includes('no-store'),
      loginRes.headers.get('cache-control') || 'no header');
    check('cache: app.js goes out no-store', (clientRes.headers.get('cache-control') || '').includes('no-store'),
      clientRes.headers.get('cache-control') || 'no header');
  } finally { proc.kill(); }
}

/* =============== 10. settings feed generation + coach (Meta mock) =============== */
console.log('— settings feed generation + coach context (Meta mock) —');
{
  const prompts = [];
  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const content = (body.messages && body.messages[0] && body.messages[0].content) || '';
      prompts.push(content);
      const payload = content.includes('"weeklySplit"')
        ? {
            name: 'Mock Program', summary: 'Built by the mock.', rationale: 'Mock rationale.',
            weeklySplit: 'Push · Pull · Legs', progressionRule: 'Mock rule.',
            days: [1, 2, 3].map(i => ({
              label: `Day ${i}`, title: `Mock Day ${i}`, focus: 'Full body',
              exercises: [{ name: 'Barbell Bench Press', muscle: 'Chest', sets: 3, reps: '8-12', targetWeight: 'RPE 7', restSeconds: 90, notes: 'Mock cue.' }],
            })),
          }
        : { reply: 'Mock Wonder coach reply.', actionType: 'none', updatedExercises: [] };
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }));
    });
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const mockBase = `http://127.0.0.1:${mock.address().port}/v1`;
  const { proc, base } = await boot(18750, tmp('settingsmeta'), {
    MODEL_API_KEY: 'dummy-meta-key', META_MODEL_API_BASE: mockBase,
  });
  const api = client(base);
  try {
    await api('POST', '/api/auth/signup', { username: 'coachlifter', password: 'coach-pass-1' });
    const sample = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'sample-import.json'), 'utf8'));
    let r = await api('POST', '/api/import', sample);
    check('settings+coach: import gives a starting profile', r.status === 200 && r.json.imported.program === 'Sample Imported Program', JSON.stringify(r.json).slice(0, 200));

    r = await api('POST', '/api/profile', {
      goal: 'Sports performance', experience: 'Intermediate — 1–3 years', daysPerWeek: 3,
      equipment: ['Barbell & rack', 'Dumbbells', 'Bench'], limitations: '', sessionMinutes: 60,
      split: 'Auto', variety: 'Consistent', setsOptions: [], repRanges: [],
      repStyle: 'Standard', deload: 'None', focusedMuscles: ['Back'], excludedMuscles: [],
      warmup: false, stretching: false, supersets: true, dropsets: false, warmupSets: false, restTimer: true,
    });
    check('settings+coach: save accepted + rebuilt via the model', r.status === 200 && r.json.regenerated === true, JSON.stringify(r.json).slice(0, 200));
    check('settings+coach: generation prompt carried the new goal + settings',
      prompts.some(p => p.includes('Sports performance') && p.includes('Focused muscles') && p.includes('Back')),
      prompts.length ? prompts[0].slice(0, 200) : 'no prompts captured');

    r = await api('GET', '/api/bootstrap');
    check('settings+coach: profile shows the new goal', r.json.profile.goal === 'Sports performance' && r.json.profile.supersets === true);

    prompts.length = 0;
    r = await api('POST', '/api/coach/send', { content: 'What should I focus on?' });
    check('settings+coach: coach send accepted', r.status === 200, JSON.stringify(r.json).slice(0, 200));
    check('settings+coach: coach context carries the saved settings',
      prompts.some(p => p.includes('Sports performance') && p.includes('focused muscles: Back') && p.includes('supersets on')),
      prompts.length ? prompts[prompts.length - 1].slice(0, 300) : 'no prompts captured');
  } finally { proc.kill(); mock.close(); }
}

/* =============== 11. share a finished workout =============== */
console.log('— share (completion flash share button + text builder + fallback) —');
{
  const { proc, base } = await boot(18751, tmp('share'));
  try {
    const clientRes = await fetch(`${base}/app.js`);
    const clientJs = await clientRes.text();
    check('share: served client carries the builder + flash wiring',
      clientRes.status === 200 && clientJs.includes('function buildShareText(') && clientJs.includes('buildShareText(state.shareInfo') && clientJs.includes('state.shareInfo'),
      `status ${clientRes.status}`);
    check('share: completion flash renders the Share button', clientJs.includes("'Share this workout'") && clientJs.includes("class: 'btn-mid'"));
    check('share: native share sheet wired, cancel-safe', clientJs.includes('navigator.share') && clientJs.includes('AbortError'));
    check('share: fallback exists when navigator.share is undefined',
      clientJs.includes('state.shareFallback = true') && clientJs.includes('sms:?&body=') && clientJs.includes("'Text it'")
      && clientJs.includes('copyTextToClipboard') && clientJs.includes('Copied — paste it anywhere'));

    // Behavioral: run the real builder out of the served client.
    const fnStart = clientJs.indexOf('function buildShareText(');
    const fnEnd = clientJs.indexOf('/* ---------- global state', fnStart);
    const buildShareText = new Function(`${clientJs.slice(fnStart, fnEnd)}; return buildShareText;`)();
    const prs = [
      { exercise: 'Leg Press', weight: 850, reps: 8, date: '2026-11-30' },
      { exercise: 'Barbell Bench Press', weight: 225, reps: 8, date: '2026-11-20' },
    ];
    const prText = buildShareText({
      title: 'Lower Body + Core', dateLabel: 'Mon, Dec 1', durationSec: 52 * 60,
      exercises: [
        { name: 'Leg Press', sets: [
          { actualWeight: 800, actualReps: 8, done: true },
          { actualWeight: 875, actualReps: 6, done: true },
          { actualWeight: null, actualReps: null, done: false },
        ] },
        { name: 'Barbell Bench Press', sets: [{ actualWeight: 225, actualReps: 8, done: true }] },
        { name: 'Pull-Up', sets: [{ actualWeight: null, actualReps: 12, done: true }] },
      ],
    }, prs);
    check('share: text opens with title + date', prText.startsWith('💪 Lower Body + Core — Mon, Dec 1'), prText.split('\n')[0]);
    check('share: a beaten PR headlines the text', prText.includes('🏆 New PR: Leg Press 875 lb × 6'), prText);
    check('share: matching the listed PR exactly is not a new PR', !prText.includes('New PR: Barbell Bench Press'), prText);
    check('share: exercise lines carry sets done + top set',
      prText.includes('Leg Press — 2 sets · top set 875 lb × 6') && prText.includes('Pull-Up — 1 set · best set 12 reps'), prText);
    check('share: volume + duration + sign-off',
      prText.includes('Total volume 13,450 lb · 52 min') && prText.trimEnd().endsWith('— via my workout app'), prText);

    const plainText = buildShareText({
      title: 'Push', dateLabel: 'Tue, Dec 2', durationSec: 0,
      exercises: [{ name: 'Leg Press', sets: [{ actualWeight: 800, actualReps: 8, done: true }] }],
    }, prs);
    check('share: no PR set -> no PR line, no duration invented',
      !plainText.includes('New PR') && plainText.includes('Total volume 6,400 lb') && !plainText.includes('min'), plainText);
  } finally { proc.kill(); }
}

/* =============== 12. full Gravl history: visible + used =============== */
console.log('— full history (75 sessions visible w/ set detail; generation + coach read ALL of it) —');
{
  // (a) Boot-seed path — Jordan's production shape. The History tab's
  // data source is the bootstrap payload: it must carry every session
  // and every set row, not summaries.
  const dir = tmp('histseed');
  fs.copyFileSync(REAL_CSV, path.join(dir, 'gravl.csv'));
  const { proc, base } = await boot(18753, dir);
  const api = client(base);
  try {
    let r = await api('POST', '/api/auth/signup', { username: 'jordan', password: 'hist-pass-1' });
    check('history: first sign-up claims the seeded Gravl pool', r.status === 200 && r.json.claimedGravl === true, JSON.stringify(r.json));

    r = await api('GET', '/api/bootstrap');
    const completed = r.json.workouts.filter(w => w.status === 'completed');
    check('history: payload carries all 75 completed sessions', completed.length === 75, `got ${completed.length}`);
    const sorted = completed.slice().sort((a, b) => String(a.completedAt).localeCompare(String(b.completedAt)));
    check('history: oldest session is 2026-05-23, newest 2026-11-30',
      String(sorted[0].completedAt).startsWith('2026-05-23') && String(sorted[sorted.length - 1].completedAt).startsWith('2026-11-30'),
      `${sorted[0].completedAt} .. ${sorted[sorted.length - 1].completedAt}`);
    const may = sorted[0];
    const mayExs = JSON.parse(may.exercisesJson);
    check('history: the May 23 session carries its exercises + set rows',
      may.title === 'Cardio' && mayExs.length >= 1 && mayExs[0].sets.length >= 1 && mayExs[0].sets.every(s => s.done === true),
      `${may.title} ${JSON.stringify(mayExs).slice(0, 120)}`);
    const totalSets = completed.reduce((a, w) => a + JSON.parse(w.exercisesJson).reduce((b, e) => b + e.sets.filter(s => s.done).length, 0), 0);
    check('history: payload carries all 1,373 set rows (no summary-only truncation)', totalSets === 1373, `got ${totalSets}`);
    check('history: all 106 PRs in the payload', r.json.prs.length === 106, `got ${r.json.prs.length}`);
    check('history: all 128 exercises in exerciseHistory', Object.keys(r.json.exerciseHistory).length === 128,
      `got ${Object.keys(r.json.exerciseHistory).length}`);
    const monthCounts = {};
    for (const w of completed) monthCounts[String(w.completedAt).slice(0, 7)] = (monthCounts[String(w.completedAt).slice(0, 7)] || 0) + 1;
    check('history: sessions span 7 months (May–Nov 2026), incl. the oldest month',
      Object.keys(monthCounts).length === 7 && monthCounts['2026-05'] >= 1 && monthCounts['2026-11'] >= 1,
      JSON.stringify(monthCounts));

    // The served History tab: month groups, the complete PR list, and
    // a per-session expansion to full set-by-set detail.
    const clientRes = await fetch(`${base}/app.js`);
    const clientJs = await clientRes.text();
    check('history: client groups sessions by month (long month + year headings)',
      clientJs.includes('byMonth') && clientJs.includes("month: 'long', year: 'numeric'"), `status ${clientRes.status}`);
    check('history: client shows ALL personal records (top-12 cap removed)',
      !clientJs.includes('prs.slice(0, 12)') && clientJs.includes('Personal records (${data.prs.length})'));
    check('history: every session expands to its full set-by-set detail',
      clientJs.includes("'Show all sets'") && clientJs.includes('state.historyOpen') && clientJs.includes('`Set ${i + 1}'));

    // Fallback generation builds off the FULL history: every lift in
    // the rebuilt program that exists in the history carries its last
    // top weight — including lifts last performed months before the
    // most recent 4 sessions (the old recent-only window).
    const histBefore = r.json.exerciseHistory;
    const windowStart = sorted.slice(-4).map(w => String(w.completedAt).slice(0, 10))[0];
    r = await api('POST', '/api/regenerate', {});
    check('history: regenerate accepted on the fallback engine', r.status === 200, JSON.stringify(r.json).slice(0, 200));
    r = await api('GET', '/api/bootstrap');
    const days = JSON.parse(r.json.program.structureJson);
    let seeded = 0; const beyond = []; const mismatches = [];
    for (const d of days) for (const e of d.exercises) {
      const hx = histBefore[e.name];
      if (hx && hx.lastTopWeight > 0) {
        if (e.targetWeight === `${hx.lastTopWeight} lb`) { seeded++; if (hx.lastDate < windowStart) beyond.push(e.name); }
        else mismatches.push(`${e.name}: ${e.targetWeight} != ${hx.lastTopWeight} lb`);
      }
    }
    check('history: fallback program seeds starting weights from the full history', mismatches.length === 0 && seeded >= 3,
      `seeded=${seeded} mismatches=${mismatches.join('; ')}`);
    check('history: seeded lifts include one last performed before the recent-4 window', beyond.length >= 1, beyond.join(', '));
    const bench = days.flatMap(d => d.exercises).find(e => e.name === 'Barbell Bench Press');
    check('history: Barbell Bench Press target = 235 lb (last performed 2026-08-11)', !!bench && bench.targetWeight === '235 lb', bench && bench.targetWeight);
    check('history: regenerate left all 75 sessions in place', r.json.workouts.filter(w => w.status === 'completed').length === 75);
  } finally { proc.kill(); }
}
{
  // (b) AI paths: with a live brain, the generation prompt and the
  // coach context both carry the FULL per-exercise digest — last
  // performance + best ever for every exercise ever logged.
  const prompts = [];
  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const content = (body.messages && body.messages[0] && body.messages[0].content) || '';
      prompts.push(content);
      const payload = content.includes('"weeklySplit"')
        ? {
            name: 'Mock Program', summary: 'Built by the mock.', rationale: 'Mock rationale.',
            weeklySplit: 'Push · Pull · Legs', progressionRule: 'Mock rule.',
            days: [1, 2, 3].map(i => ({
              label: `Day ${i}`, title: `Mock Day ${i}`, focus: 'Full body',
              exercises: [{ name: 'Barbell Bench Press', muscle: 'Chest', sets: 3, reps: '8-12', targetWeight: 'RPE 7', restSeconds: 90, notes: 'Mock cue.' }],
            })),
          }
        : { reply: 'Mock Wonder coach reply.', actionType: 'none', updatedExercises: [] };
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }));
    });
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const mockBase = `http://127.0.0.1:${mock.address().port}/v1`;
  const { proc, base } = await boot(18754, tmp('histmeta'), {
    MODEL_API_KEY: 'dummy-meta-key', META_MODEL_API_BASE: mockBase,
  });
  const api = client(base);
  try {
    const csvText = fs.readFileSync(REAL_CSV, 'utf8');
    await api('POST', '/api/auth/signup', { username: 'histlifter', password: 'hist-pass-1' });
    let r = await api('POST', '/api/import/gravl-csv', csvText, { 'Content-Type': 'text/csv' });
    check('history+AI: CSV import accepted', r.status === 200, JSON.stringify(r.json).slice(0, 200));

    prompts.length = 0;
    r = await api('POST', '/api/regenerate', {});
    check('history+AI: regenerate accepted via the model', r.status === 200, JSON.stringify(r.json).slice(0, 200));
    const genPrompt = prompts.find(p => p.includes('"weeklySplit"')) || '';
    check('history+AI: generation prompt carries the FULL per-exercise history + PRs',
      genPrompt.includes('FULL PER-EXERCISE HISTORY') && genPrompt.includes('Incline Dumbbell Curl') && genPrompt.includes('PERSONAL RECORDS'),
      genPrompt.slice(0, 200));
    check('history+AI: generation prompt knows Barbell Bench Press last went 235 lb on 2026-08-11',
      genPrompt.includes('Barbell Bench Press — 2 sessions · last 2026-08-11: top 235 lb'),
      (genPrompt.match(/Barbell Bench Press[^\n]*/) || ['line missing'])[0]);

    prompts.length = 0;
    r = await api('POST', '/api/coach/send', { content: 'What is my best leg press, and what did I bench last time I benched?' });
    check('history+AI: coach send accepted', r.status === 200, JSON.stringify(r.json).slice(0, 200));
    const coachPrompt = prompts[prompts.length - 1] || '';
    check('history+AI: coach context carries the FULL per-exercise history',
      coachPrompt.includes('FULL PER-EXERCISE HISTORY') && coachPrompt.includes('Leg Press — 6 sessions · last 2026-10-29: top 420 lb') && coachPrompt.includes('best ever 850 lb'),
      (coachPrompt.match(/Leg Press[^\n]*/) || ['line missing'])[0]);
  } finally { proc.kill(); mock.close(); }
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL GREEN');
process.exit(failures ? 1 : 0);
