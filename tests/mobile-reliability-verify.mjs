#!/usr/bin/env node
/*
 * Mobile logging reliability: typing a set must not rebuild the card
 * (the first ✓ tap used to land on a destroyed button), absurd
 * weights are refused, login fields are styled, and History counts
 * exercises from logged sessions — not only from a Gravl import.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_JS = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
const CSS = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
const LOGIN = fs.readFileSync(path.join(ROOT, 'public', 'login.html'), 'utf8');

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) console.log(`  ok  ${name}`);
  else { failures++; console.log(`FAIL  ${name} ${extra}`); }
}

async function boot(port, dataDir) {
  const proc = spawn('node', ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, TZ: 'UTC', MODEL_API_KEY: '', META_MODEL_API_BASE: '', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`${base}/api/auth/status`); if (r.ok) return { proc, base }; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  proc.kill();
  throw new Error(`server on ${port} never came up`);
}

function client(base) {
  let cookie = '';
  const call = async (method, p, body, headers = {}) => {
    const r = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const sc = r.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, json, text };
  };
  return { call, getCookie: () => cookie };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label, timeoutMs = 8000) {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for: ${label}`);
    await sleep(80);
  }
}

function openTab(base, cookie) {
  const dom = new JSDOM('<!doctype html><html><head><meta charset="utf-8"></head><body><div id="app"></div></body></html>', {
    url: `${base}/`,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.fetch = (url, opts = {}) => {
        const { signal, ...rest } = opts || {};
        const target = new URL(url, base).toString();
        return fetch(target, {
          ...rest,
          headers: { ...(rest.headers || {}), Cookie: cookie },
        });
      };
      window.scrollTo = () => {};
      if (!window.matchMedia) {
        window.matchMedia = (q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} });
      }
    },
  });
  const script = dom.window.document.createElement('script');
  script.textContent = APP_JS;
  dom.window.document.body.appendChild(script);
  return dom;
}

console.log('— static mobile/login wiring —');
check('login stylesheet sizes text inputs, not only passwords',
  CSS.includes('.login-card input[type="text"]') && CSS.includes('.login-card input[type="password"]'));
check('login tabs share one height instead of a second Sign-in style CTA',
  LOGIN.includes("mode === 'signin' ? 'btn-soft chip-on'") && !LOGIN.includes("mode === 'signin' ? 'login-go'"));
check('program day rows can stack on a narrow phone', CSS.includes('flex-direction: column') && CSS.includes('.day-ex'));
check('page overflow clip does not break sticky coach/nav scrolling', CSS.includes('overflow-x: clip') && !/html, body \{[^}]*overflow-x: hidden/.test(CSS));
check('client sends the phone timezone', APP_JS.includes("X-Timezone"));
check('typing a set does not rebuild the card', APP_JS.includes('if (!fromTyping) draw()'));
check('set weight boxes select their value on focus', APP_JS.includes('e.target.select()'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-mobile-'));
const PORT = 18900 + Math.floor(Math.random() * 80);
const { proc, base } = await boot(PORT, tmp);
const api = client(base);
try {
  let r = await api.call('POST', '/api/auth/signup', { username: 'mobileqa', password: 'test-pass-1' });
  check('sign-up works', r.status === 200);
  r = await api.call('POST', '/api/onboarding', {
    goal: 'Build muscle', experience: 'Intermediate — 1–3 years', daysPerWeek: 3,
    equipment: ['Barbell & rack', 'Dumbbells', 'Bench'], limitations: '', sessionMinutes: 45,
    split: 'Push, Pull, Legs',
  }, { 'X-Timezone': 'America/Chicago' });
  check('onboarding builds a program', r.status === 200 && !!r.json.programName, JSON.stringify(r.json));
  r = await api.call('GET', '/api/bootstrap');
  const first = r.json.workouts.find((w) => w.status === 'planned');
  check('first session is scheduled on a calendar day', /^\d{4}-\d{2}-\d{2}$/.test(first.scheduledFor), first.scheduledFor);
  check('fallback rationale names the split in plain words',
    /Push\/Pull\/Legs/.test(r.json.program.rationale) && !/Push, Pull, Legs, Upper, Lower/.test(r.json.program.rationale),
    r.json.program.rationale);

  const huge = JSON.parse(first.exercisesJson);
  huge[0].sets[0] = { ...huge[0].sets[0], actualWeight: 114145035, actualReps: 6, done: true };
  r = await api.call('POST', `/api/workouts/${first.id}/update`, { exercisesJson: JSON.stringify(huge) });
  check('an absurd set weight is refused', r.status === 400, String(r.status));

  const tab = openTab(base, api.getCookie());
  await waitFor(() => tab.window.document.querySelector('.done-btn'), 'today cards');
  const weight = tab.window.document.querySelector('input[aria-label*="set 1 weight"]');
  const reps = tab.window.document.querySelector('input[aria-label*="set 1 reps"]');
  const doneBtn = tab.window.document.querySelector('.done-btn');
  check('set 1 inputs and ✓ are on the first card', !!(weight && reps && doneBtn));
  weight.value = '135';
  weight.dispatchEvent(new tab.window.Event('input', { bubbles: true }));
  check('typing weight does not destroy the ✓ button', doneBtn.isConnected);
  reps.value = '8';
  reps.dispatchEvent(new tab.window.Event('input', { bubbles: true }));
  check('typing reps does not destroy the ✓ button', doneBtn.isConnected);
  doneBtn.click();
  await waitFor(() => {
    const w = tab.window.document.querySelector('input[aria-label*="set 1 weight"]');
    const rps = tab.window.document.querySelector('input[aria-label*="set 1 reps"]');
    return tab.window.document.querySelector('.done-btn.on') && w && String(w.value) === '135' && rps && String(rps.value) === '8';
  }, 'set marked done with typed numbers');
  const doneWeight = tab.window.document.querySelector('input[aria-label*="set 1 weight"]');
  const doneReps = tab.window.document.querySelector('input[aria-label*="set 1 reps"]');
  check('first ✓ tap after typing marks the set done and keeps 135 × 8',
    !!tab.window.document.querySelector('.done-btn.on')
    && doneWeight && String(doneWeight.value) === '135'
    && doneReps && String(doneReps.value) === '8',
    `weight=${doneWeight && doneWeight.value} reps=${doneReps && doneReps.value}`);
  await sleep(800);
  r = await api.call('GET', '/api/bootstrap');
  const logged = JSON.parse(r.json.workouts.find((w) => w.id === first.id).exercisesJson);
  check('the typed set landed on the server',
    logged[0].sets[0].done === true && logged[0].sets[0].actualWeight === 135 && logged[0].sets[0].actualReps === 8,
    JSON.stringify(logged[0].sets[0]));

  r = await api.call('POST', `/api/workouts/${first.id}/complete`, { durationSec: 1200 });
  check('workout completes', r.status === 200);
  r = await api.call('GET', '/api/me/data-summary');
  check('history exercise count includes lifts logged in the app',
    r.json.workoutsCompleted === 1 && r.json.exercisesInHistory >= 1,
    JSON.stringify(r.json));
  r = await api.call('GET', '/api/bootstrap');
  check('finishing a session records a PR for the logged lift',
    Array.isArray(r.json.prs) && r.json.prs.some((p) => p.exercise === logged[0].name && p.weight === 135),
    JSON.stringify(r.json.prs));
  tab.window.close();
} finally {
  proc.kill();
}

if (failures) {
  console.log(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log('\nall mobile reliability checks passed');
