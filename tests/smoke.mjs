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
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', ...extraEnv },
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
    check('auth status: no password yet', r.json.user.has_password === false && r.json.me === null);

    r = await api('POST', '/api/auth/setup', { password: 'test-pass-1' });
    check('first-run password set', r.status === 200 && r.json.ok === true);

    r = await api('POST', '/api/auth/setup', { password: 'second-try' });
    check('password door closes once set', r.status === 409);

    r = await api('GET', '/api/bootstrap');
    check('fresh bootstrap is empty', r.json.profile === null && r.json.program === null && r.json.workouts.length === 0);
    check('AI honestly reported as not connected', r.json.ai.live === false);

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
    await api('POST', '/api/auth/setup', { password: 'test-pass-1' });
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
    await api('POST', '/api/auth/setup', { password: 'test-pass-1' });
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
    await api('POST', '/api/auth/setup', { password: 'test-pass-1' });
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

console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL GREEN');
process.exit(failures ? 1 : 0);
