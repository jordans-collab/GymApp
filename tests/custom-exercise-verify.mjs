#!/usr/bin/env node
/*
 * Verification for custom exercises (Jordan, Dec 7, 2026: "I need to
 * be able to add a custom exercise").
 *
 * Boots the real server on throwaway data dirs and drives it over
 * HTTP exactly like the phone would:
 *   signup -> onboarding -> the library starts with no customs
 *   -> POST /api/exercises/custom creates one with a loggable shape
 *   -> it comes back in GET /api/exercises flagged custom
 *   -> duplicate names (any case) return the existing entry, and a
 *      name matching a built-in returns the built-in, never a copy
 *   -> blank / overlong names are refused
 *   -> the custom exercise is added to a workout through the same
 *      /update the client uses and a set is logged on it
 *   -> it survives a server restart on the same data dir
 *   -> a second account does NOT see the first account's customs
 * plus static checks that the client wires the picker to the new
 * endpoint. No AI key is set, so the fallback engine builds the
 * program. Run: node tests/custom-exercise-verify.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) console.log(`  ok  ${name}`);
  else { failures++; console.log(`FAIL  ${name} ${extra}`); }
}

async function boot(port, dataDir) {
  const proc = spawn('node', ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, MODEL_API_KEY: '', META_MODEL_API_BASE: '', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '' },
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
  return async (method, p, body) => {
    const r = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const sc = r.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, json, text };
  };
}

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `wo-custom-${name}-`));

/* The logged-shape entry the client builds from a library pick
 * (loggedFromLibrary in public/app.js) — mirrored here so the test
 * proves the server's custom entry feeds it unchanged. */
function loggedFromLibrary(entry) {
  return {
    name: entry.name, muscle: entry.muscle, notes: entry.cue || '', restSeconds: entry.restSeconds ?? 60,
    sets: Array.from({ length: entry.sets || 3 }, () => ({
      reps: entry.reps, targetWeight: 'RPE 7', actualReps: null, actualWeight: null, done: false,
    })),
  };
}

console.log('— static client checks —');
check('client posts customs to the new endpoint', APP_JS.includes("addCustomExercise: (a) => api.call('/api/exercises/custom'"));
check('picker has the create-custom path', APP_JS.includes("'+ Create custom exercise'") && APP_JS.includes('submitCreate'));
check('picker groups customs under "Your exercises"', APP_JS.includes("'Your exercises'") && APP_JS.includes('e.custom'));
check('create lands the pick via onPick', APP_JS.includes('onPick(entry)'));

console.log('— custom exercise flow —');
const dir = tmp('main');
let workoutId = null;
{
  const { proc, base } = await boot(18751, dir);
  const api = client(base);
  try {
    let r = await api('POST', '/api/auth/signup', { username: 'jordan', password: 'test-pass-1' });
    check('sign-up works', r.status === 200 && r.json.ok === true);

    r = await api('POST', '/api/onboarding', {
      goal: 'Build muscle', experience: 'Intermediate — 1–3 years', daysPerWeek: 3,
      equipment: ['Barbell & rack', 'Dumbbells', 'Bench'], limitations: '', sessionMinutes: 60,
    });
    check('onboarding builds a program', r.status === 200 && !!r.json.programName, JSON.stringify(r.json));

    r = await api('GET', '/api/exercises');
    check('library loads', r.status === 200 && Array.isArray(r.json.exercises) && r.json.exercises.length > 20);
    check('library starts with no custom exercises', r.json.exercises.every(e => !e.custom));

    r = await api('POST', '/api/exercises/custom', { name: 'Sissy Squat', muscle: 'Quads' });
    check('create returns 200', r.status === 200, JSON.stringify(r.json));
    const created = r.json && r.json.exercise;
    check('created entry is flagged custom and not "existing"', !!created && created.custom === true && r.json.existing === false);
    check('created entry has a loggable scheme (3 × 8-12, 60s rest)',
      !!created && created.sets === 3 && created.reps === '8-12' && created.restSeconds === 60,
      JSON.stringify(created));

    r = await api('POST', '/api/exercises/custom', { name: '  sissy   squat ', muscle: 'Quads' });
    check('same name again (different case/spacing) returns the existing entry',
      r.status === 200 && r.json.existing === true && r.json.exercise.name === 'Sissy Squat', JSON.stringify(r.json));

    r = await api('POST', '/api/exercises/custom', { name: 'Push-Up' });
    check('a built-in name returns the built-in, not a custom copy',
      r.status === 200 && r.json.existing === true && r.json.exercise.custom === false, JSON.stringify(r.json));

    r = await api('POST', '/api/exercises/custom', { name: '   ' });
    check('blank name refused', r.status === 400);
    r = await api('POST', '/api/exercises/custom', { name: 'X'.repeat(61) });
    check('overlong name refused', r.status === 400);
    r = await api('POST', '/api/exercises/custom', {});
    check('missing name refused', r.status === 400);

    r = await api('GET', '/api/exercises');
    const mine = r.json.exercises.filter(e => e.custom);
    check('library now carries exactly one custom exercise', mine.length === 1 && mine[0].name === 'Sissy Squat', JSON.stringify(mine));

    /* Add it to today's workout and log a set — the exact calls the
     * client makes (update with the full exercise list, then update
     * again with the set filled in). */
    r = await api('GET', '/api/bootstrap');
    const w = r.json.workouts.find(x => x.status === 'planned');
    workoutId = w.id;
    const exs = JSON.parse(w.exercisesJson);
    exs.push(loggedFromLibrary(mine[0]));
    r = await api('POST', `/api/workouts/${workoutId}/update`, { exercisesJson: JSON.stringify(exs) });
    check('custom exercise added to the workout', r.status === 200);

    r = await api('POST', `/api/workouts/${workoutId}/start`, {});
    check('workout starts', r.status === 200);

    const logged = JSON.parse(JSON.stringify(exs));
    const target = logged.find(e => e.name === 'Sissy Squat');
    target.sets[0] = { ...target.sets[0], actualWeight: 25, actualReps: 10, done: true };
    r = await api('POST', `/api/workouts/${workoutId}/update`, { exercisesJson: JSON.stringify(logged) });
    check('a set logs on the custom exercise', r.status === 200);

    r = await api('GET', '/api/bootstrap');
    const saved = JSON.parse(r.json.workouts.find(x => x.id === workoutId).exercisesJson);
    const savedEx = saved.find(e => e.name === 'Sissy Squat');
    check('logged set persisted on the custom exercise',
      !!savedEx && savedEx.sets[0].done === true && savedEx.sets[0].actualWeight === 25 && savedEx.sets[0].actualReps === 10,
      JSON.stringify(savedEx));
    check('custom card carries its rest duration for the per-card timer', !!savedEx && savedEx.restSeconds === 60);
  } finally {
    proc.kill();
  }
}

console.log('— persistence + per-account isolation —');
{
  const { proc, base } = await boot(18752, dir);
  const api = client(base);
  const other = client(base);
  try {
    let r = await api('POST', '/api/auth/login', { username: 'jordan', password: 'test-pass-1' });
    check('sign back in after restart', r.status === 200);
    r = await api('GET', '/api/exercises');
    check('custom exercise survives a server restart',
      r.json.exercises.some(e => e.custom && e.name === 'Sissy Squat'));

    r = await other('POST', '/api/auth/signup', { username: 'someoneelse', password: 'test-pass-2' });
    check('second account signs up', r.status === 200);
    r = await other('GET', '/api/exercises');
    check("second account does not see the first account's customs",
      r.json.exercises.every(e => !e.custom));
  } finally {
    proc.kill();
  }
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL CHECKS PASSED');
process.exit(failures ? 1 : 0);
