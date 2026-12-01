#!/usr/bin/env node
/*
 * Fix verification for the 2026-12-01 gym-app complaints:
 *   1. slow / "Load failed" program builds
 *   2. "doesn't know what splits are"
 *   3. "doesn't update the workouts"
 *   4. the literal "nullnull" under the Build button (static checks)
 *
 * Boots the real server three ways on throwaway data dirs:
 *   A) no AI key (built-in fallback engine)
 *   B) a stub Meta-shaped model endpoint (records prompts, can
 *      return wrong day structures, can be told to be slow)
 *   C) the same stub told to hang 30s, with the server's generation
 *      deadline lowered to 3s — Build must still succeed, fast,
 *      on the fallback engine.
 * Every account is a throwaway created here; no real data is read.
 * Run: node tests/fix-verify.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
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
  return async (method, p, body) => {
    const r = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const sc = r.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* keep null */ }
    return { status: r.status, json };
  };
}

const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `gym-fix-${tag}-`));
const EQUIP_ALL = ['Barbell & rack', 'Dumbbells', 'Kettlebells', 'Cable machine', 'Machines', 'Bench', 'Pull-up bar', 'Resistance bands'];
const OB = { goal: 'General fitness', experience: 'Advanced — 3+ years', equipment: EQUIP_ALL, limitations: '', sessionMinutes: 45 };
const dayTitles = (boot) => JSON.parse(boot.json.program.structureJson).map(d => d.title);
const exOf = (w, name) => JSON.parse(w.exercisesJson).find(e => e.name === name);

/* ================= A) fallback engine: splits + update loop ====== */
{
  const { proc, base } = await boot(18771, tmp('fallback'));
  const api = client(base);
  try {
    // --- A1: Push/Pull/Legs, 3 days -> exactly Push · Pull · Legs
    await api('POST', '/api/auth/signup', { username: 'ppluser', password: 'ppl-pass-1' });
    let r = await api('POST', '/api/onboarding', { ...OB, daysPerWeek: 3, split: 'Push, Pull, Legs' });
    check('A1 onboarding (PPL) accepted', r.status === 200, JSON.stringify(r.json).slice(0, 160));
    r = await api('GET', '/api/bootstrap');
    check('A1 program days are exactly Push/Pull/Legs', JSON.stringify(dayTitles(r)) === JSON.stringify(['Push', 'Pull', 'Legs']), dayTitles(r).join(','));
    check('A1 weeklySplit reads Push · Pull · Legs', r.json.program.weeklySplit === 'Push · Pull · Legs', r.json.program.weeklySplit);
    check('A1 profile saved the split + 45 min', r.json.profile.split === 'Push, Pull, Legs' && r.json.profile.sessionMinutes === 45,
      `${r.json.profile.split} / ${r.json.profile.sessionMinutes}`);

    // --- A2: Upper/Lower, 4 days
    await api('POST', '/api/auth/logout', {});
    await api('POST', '/api/auth/signup', { username: 'uluser', password: 'ul-pass-11' });
    r = await api('POST', '/api/onboarding', { ...OB, daysPerWeek: 4, split: 'Upper, Lower' });
    r = await api('GET', '/api/bootstrap');
    check('A2 program days are exactly Upper A/Lower A/Upper B/Lower B',
      JSON.stringify(dayTitles(r)) === JSON.stringify(['Upper A', 'Lower A', 'Upper B', 'Lower B']), dayTitles(r).join(','));

    // --- A3: Push/Pull/Legs + Upper/Lower, 5 days
    await api('POST', '/api/auth/logout', {});
    await api('POST', '/api/auth/signup', { username: 'ppluluser', password: 'pplul-pass' });
    r = await api('POST', '/api/onboarding', { ...OB, daysPerWeek: 5, split: 'Push, Pull, Legs, Upper, Lower' });
    r = await api('GET', '/api/bootstrap');
    check('A3 program days are exactly Push/Pull/Legs/Upper A/Lower A',
      JSON.stringify(dayTitles(r)) === JSON.stringify(['Push', 'Pull', 'Legs', 'Upper A', 'Lower A']), dayTitles(r).join(','));

    // --- A4: Custom split — the athlete's own day names, verbatim
    await api('POST', '/api/auth/logout', {});
    await api('POST', '/api/auth/signup', { username: 'customuser', password: 'custom-pass' });
    r = await api('POST', '/api/onboarding', { ...OB, daysPerWeek: 3, split: 'Custom', splitCustom: 'Push Day, Pull Day, Leg Day' });
    r = await api('GET', '/api/bootstrap');
    check('A4 custom split builds exactly the named days',
      JSON.stringify(dayTitles(r)) === JSON.stringify(['Push Day', 'Pull Day', 'Leg Day']), dayTitles(r).join(','));

    // --- A5: saved Workout Settings drive generation, and re-running
    //         the questionnaire does NOT wipe them
    await api('POST', '/api/auth/logout', {});
    await api('POST', '/api/auth/signup', { username: 'keeper', password: 'keeper-pass' });
    await api('POST', '/api/onboarding', { ...OB, daysPerWeek: 3 });
    r = await api('POST', '/api/profile', {
      ...OB, daysPerWeek: 4, split: 'Upper, Lower', splitCustom: '',
      variety: 'Consistent', setsOptions: [4], repRanges: ['8-12'], repStyle: 'Standard',
      deload: 'None', focusedMuscles: ['Back'], excludedMuscles: [],
      warmup: false, stretching: false, supersets: true, dropsets: false, warmupSets: false, restTimer: true,
    });
    check('A5 settings save regenerated the program', r.status === 200 && r.json.regenerated === true, JSON.stringify(r.json).slice(0, 160));
    r = await api('GET', '/api/bootstrap');
    check('A5 program rebuilt on the saved Upper/Lower split',
      JSON.stringify(dayTitles(r)) === JSON.stringify(['Upper A', 'Lower A', 'Upper B', 'Lower B']), dayTitles(r).join(','));
    // Re-run the questionnaire the way "edit answers" does — basics only.
    r = await api('POST', '/api/onboarding', { ...OB, daysPerWeek: 4 });
    check('A5 re-onboarding accepted', r.status === 200, JSON.stringify(r.json).slice(0, 160));
    r = await api('GET', '/api/bootstrap');
    check('A5 saved split survived re-onboarding', r.json.profile.split === 'Upper, Lower', r.json.profile.split);
    check('A5 saved schemes survived (sets [4], supersets on, focus Back)',
      JSON.stringify(r.json.profile.setsOptions) === '[4]' && r.json.profile.supersets === true
      && JSON.stringify(r.json.profile.focusedMuscles) === '["Back"]',
      JSON.stringify({ s: r.json.profile.setsOptions, ss: r.json.profile.supersets, f: r.json.profile.focusedMuscles }));
    check('A5 regenerated program still follows the saved split',
      JSON.stringify(dayTitles(r)) === JSON.stringify(['Upper A', 'Lower A', 'Upper B', 'Lower B']), dayTitles(r).join(','));

    // --- A6: THE UPDATE LOOP — beat the target, next week's same day moves up
    await api('POST', '/api/auth/logout', {});
    await api('POST', '/api/auth/signup', { username: 'loopuser', password: 'loop-pass-1' });
    await api('POST', '/api/onboarding', { ...OB, daysPerWeek: 3, split: 'Push, Pull, Legs' });
    r = await api('GET', '/api/bootstrap');
    const push1 = r.json.workouts.find(w => w.title === 'Push' && w.status === 'planned');
    const bench1 = exOf(push1, 'Barbell Bench Press');
    check('A6 week-1 bench starts at the generic effort cue', !!bench1 && /RPE/.test(bench1.sets[0].targetWeight), bench1 && bench1.sets[0].targetWeight);
    // Log bench: every set done at the TOP of the 6-8 range, 95 lb.
    const logged = JSON.parse(push1.exercisesJson).map(ex => ex.name !== 'Barbell Bench Press' ? ex : {
      ...ex, sets: ex.sets.map(s => ({ ...s, done: true, actualReps: 8, actualWeight: 95 })),
    });
    await api('POST', `/api/workouts/${push1.id}/start`, {});
    await api('POST', `/api/workouts/${push1.id}/update`, { exercisesJson: JSON.stringify(logged) });
    r = await api('POST', `/api/workouts/${push1.id}/complete`, { durationSec: 2700 });
    check('A6 completing Push returns an adaptation', r.status === 200 && !!r.json.adaptation, JSON.stringify(r.json).slice(0, 160));
    // Finish the rest of the week untouched -> the week rolls over.
    r = await api('GET', '/api/bootstrap');
    for (const w of r.json.workouts.filter(w => w.status === 'planned')) {
      await api('POST', `/api/workouts/${w.id}/complete`, { durationSec: 1800 });
    }
    r = await api('GET', '/api/bootstrap');
    const push2 = r.json.workouts.filter(w => w.title === 'Push' && w.status === 'planned').sort((a, b) => b.id - a.id)[0];
    check('A6 week 2 Push exists (week cloned)', !!push2);
    const bench2 = push2 && exOf(push2, 'Barbell Bench Press');
    check('A6 week-2 bench target moved 95 -> 97.5 lb because of what was logged',
      !!bench2 && bench2.sets[0].targetWeight === '97.5 lb', bench2 && bench2.sets[0].targetWeight);

    // --- A7: THE UPDATE LOOP, ease-off — miss most sets, target steps back
    await api('POST', '/api/auth/logout', {});
    await api('POST', '/api/auth/signup', { username: 'easeuser', password: 'ease-pass-1' });
    await api('POST', '/api/onboarding', { ...OB, daysPerWeek: 3, split: 'Push, Pull, Legs' });
    r = await api('GET', '/api/bootstrap');
    const pushE = r.json.workouts.find(w => w.title === 'Push' && w.status === 'planned');
    const loggedE = JSON.parse(pushE.exercisesJson).map(ex => ex.name !== 'Barbell Bench Press' ? ex : {
      ...ex, sets: ex.sets.map((s, i) => i === 0 ? { ...s, done: true, actualReps: 8, actualWeight: 95 } : s),
    });
    await api('POST', `/api/workouts/${pushE.id}/start`, {});
    await api('POST', `/api/workouts/${pushE.id}/update`, { exercisesJson: JSON.stringify(loggedE) });
    await api('POST', `/api/workouts/${pushE.id}/complete`, { durationSec: 1500 });
    r = await api('GET', '/api/bootstrap');
    for (const w of r.json.workouts.filter(w => w.status === 'planned')) {
      await api('POST', `/api/workouts/${w.id}/complete`, { durationSec: 1800 });
    }
    r = await api('GET', '/api/bootstrap');
    const pushE2 = r.json.workouts.filter(w => w.title === 'Push' && w.status === 'planned').sort((a, b) => b.id - a.id)[0];
    const benchE2 = pushE2 && exOf(pushE2, 'Barbell Bench Press');
    check('A7 week-2 bench target eased 95 -> 85.5 lb after missing most sets',
      !!benchE2 && benchE2.sets[0].targetWeight === '85.5 lb', benchE2 && benchE2.sets[0].targetWeight);
  } finally { proc.kill(); }
}

/* ================= B) stub model: structure enforcement + timing = */
{
  const prompts = [];
  let mode = 'wrong-then-right'; // 'wrong-then-right' | 'always-wrong'
  let delayMs = 0;
  const wrongProgram = (n) => ({
    name: 'Stub Program', summary: 's', rationale: 'r', weeklySplit: 'x', progressionRule: 'p',
    days: Array.from({ length: n }, (_, i) => ({
      label: `Day ${i + 1}`, title: ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'][i] || `Day ${i + 1}`, focus: 'Everything',
      exercises: [{ name: 'Barbell Bench Press', muscle: 'Chest', sets: 4, reps: '6-8', targetWeight: '100 lb', restSeconds: 120, notes: 'n' }],
    })),
  });
  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      let content = '';
      try { content = JSON.parse(raw).messages[0].content; } catch { /* ignore */ }
      prompts.push(content);
      const isCorrection = content.includes('IMPORTANT CORRECTION');
      const dayCount = /exactly (\d+) days/.test(content) ? Number(content.match(/exactly (\d+) days/)[1]) : 3;
      let program;
      if (mode === 'wrong-then-right' && isCorrection) {
        // Second attempt obeys: titles lifted from the correction text.
        const titles = [...content.matchAll(/"([A-Za-z][^"]*)"/g)].map(m => m[1]).filter(t => ['Push', 'Pull', 'Legs'].includes(t));
        program = { ...wrongProgram(titles.length || 3), days: wrongProgram(titles.length || 3).days.map((d, i) => ({ ...d, title: titles[i] || d.title })) };
      } else {
        program = wrongProgram(dayCount);
      }
      const send = () => {
        if (res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(program) } }] }));
      };
      if (delayMs) setTimeout(send, delayMs); else send();
    });
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const { proc, base } = await boot(18772, tmp('stub'), {
    MODEL_API_KEY: 'stub-key', META_MODEL_API_BASE: `http://127.0.0.1:${mock.address().port}/v1`,
  });
  const api = client(base);
  try {
    await api('POST', '/api/auth/signup', { username: 'aiuser', password: 'ai-pass-111' });
    let t0 = Date.now();
    let r = await api('POST', '/api/onboarding', { ...OB, daysPerWeek: 3, split: 'Push, Pull, Legs' });
    const fastMs = Date.now() - t0;
    check('B1 stub-AI onboarding accepted', r.status === 200, JSON.stringify(r.json).slice(0, 160));
    r = await api('GET', '/api/bootstrap');
    check('B1 program days are exactly Push/Pull/Legs even though the model first ignored the split',
      JSON.stringify(dayTitles(r)) === JSON.stringify(['Push', 'Pull', 'Legs']), dayTitles(r).join(','));
    check('B1 program source is ai (the model really built it)', r.json.program.source === 'ai', r.json.program.source);
    check('B1 the model was told the exact day structure', prompts.some(p => p.includes('DAY STRUCTURE') && p.includes('"Push"')));
    check('B1 a corrective retry went out after the wrong structure', prompts.some(p => p.includes('IMPORTANT CORRECTION')));

    mode = 'always-wrong';
    await api('POST', '/api/auth/logout', {});
    await api('POST', '/api/auth/signup', { username: 'aiuser2', password: 'ai-pass-222' });
    r = await api('POST', '/api/onboarding', { ...OB, daysPerWeek: 4, split: 'Upper, Lower' });
    r = await api('GET', '/api/bootstrap');
    check('B2 stubbornly-wrong model output is still normalized onto the split',
      JSON.stringify(dayTitles(r)) === JSON.stringify(['Upper A', 'Lower A', 'Upper B', 'Lower B']), dayTitles(r).join(','));

    mode = 'wrong-then-right';
    delayMs = 1200;
    await api('POST', '/api/auth/logout', {});
    await api('POST', '/api/auth/signup', { username: 'aiuser3', password: 'ai-pass-333' });
    t0 = Date.now();
    r = await api('POST', '/api/onboarding', { ...OB, daysPerWeek: 3, split: 'Push, Pull, Legs' });
    const slowMs = Date.now() - t0;
    check(`B3 build with a 1.2s model completes in ${slowMs}ms (< 6000ms, no timeout death)`,
      r.status === 200 && slowMs < 6000, `status ${r.status}`);
    console.log(`  info  timings: stub 0ms onboarding ${fastMs}ms · stub 1.2s onboarding ${slowMs}ms`);
  } finally { proc.kill(); mock.close(); }
}

/* ================= C) hanging model: Build can never dead-end ==== */
{
  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: '{}' } }] }));
        }
      }, 30000);
      req.on('close', () => clearTimeout(t));
    });
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const { proc, base } = await boot(18773, tmp('hang'), {
    MODEL_API_KEY: 'stub-key', META_MODEL_API_BASE: `http://127.0.0.1:${mock.address().port}/v1`,
    AI_GEN_TIMEOUT_MS: '3000',
  });
  const api = client(base);
  try {
    await api('POST', '/api/auth/signup', { username: 'hanguser', password: 'hang-pass-1' });
    const t0 = Date.now();
    const r = await api('POST', '/api/onboarding', { ...OB, daysPerWeek: 3, split: 'Push, Pull, Legs' });
    const ms = Date.now() - t0;
    check(`C1 build with a HANGING model still succeeds in ${ms}ms (< 9000ms)`, r.status === 200 && ms < 9000,
      `status ${r.status} ${JSON.stringify(r.json).slice(0, 120)}`);
    const b = await api('GET', '/api/bootstrap');
    check('C1 the program came from the built-in fallback (honestly sourced)', b.json.program.source === 'fallback', b.json.program.source);
    check('C1 fallback program still honors the split',
      JSON.stringify(dayTitles(b)) === JSON.stringify(['Push', 'Pull', 'Legs']), dayTitles(b).join(','));
  } finally { proc.kill(); mock.close(); }
}

/* ================= D) client statics: nullnull + split question == */
{
  check('D1 els() sanitizer exists and guards the multi-child renders',
    APP_JS.includes('function els(') && (APP_JS.match(/\.\.\.els\(/g) || []).length >= 4,
    `sites=${(APP_JS.match(/\.\.\.els\(/g) || []).length}`);
  check('D2 onboarding asks the split and submits it',
    APP_JS.includes("section('Training split'") && APP_JS.includes('split: ob.split'));
  check('D3 split list carries PPL+Upper/Lower and Custom',
    APP_JS.includes("'Push, Pull, Legs, Upper, Lower'") && APP_JS.includes("'Custom'"));
  check('D4 API calls carry a deadline and a human network error',
    APP_JS.includes('AbortController') && APP_JS.includes('could not reach the app'));
  check('D5 settings submits splitCustom with the split',
    APP_JS.includes('splitCustom: f.split === \'Custom\' ? f.splitCustom : \'\''));
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL GREEN');
process.exit(failures ? 1 : 0);
