#!/usr/bin/env node
/*
 * Body-weight regression test (Jordan, Dec 7, 2026 — verbatim report:
 * "The body weight only gets centered once. It's on every card.").
 *
 * Drives the REAL server + the REAL public/app.js in jsdom, exactly
 * like the phone would: sign up -> onboard (fallback template) ->
 * open today's session and exercise the body-weight row on every
 * exercise card.
 *
 * Checks:
 *   1. the entry form is on every card of a fresh workout
 *   2. entering 184.6 on ONE card shows it on EVERY card
 *   3. logging a set (a draw()) keeps it on every card
 *   4. a reload keeps it on every card (server persistence)
 *   5. Edit from any card updates every card
 *   6. the row is still there while "Edit workout" is on
 *   7. enter-then-Start-immediately keeps it (save-then-start race)
 *   8. an unsaved typed value survives a draw() triggered by logging
 *
 * Run: node tests/bodyweight-verify.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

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
  const call = async (method, p, body) => {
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
  return { call, getCookie: () => cookie };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label, timeoutMs = 8000) {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for: ${label}`);
    await sleep(100);
  }
}

/* One browser tab: the real app.js running in jsdom against the real
 * server. `delayBodyweightMs` holds the /bodyweight POST back, to
 * make the save-then-Start race deterministic. */
function openTab(base, cookie, { delayBodyweightMs = 0 } = {}) {
  const dom = new JSDOM('<!doctype html><html><head><meta charset="utf-8"></head><body><div id="app"></div></body></html>', {
    url: `${base}/`,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.fetch = (url, opts = {}) => {
        // Drop the jsdom AbortSignal: Node's fetch rejects a foreign
        // signal object. The test never needs the 150s deadline.
        const { signal, ...rest } = opts || {};
        const target = new URL(url, base).toString();
        const run = () => fetch(target, {
          ...rest,
          headers: { ...(rest.headers || {}), Cookie: cookie },
        });
        if (delayBodyweightMs > 0 && target.endsWith('/bodyweight') && (opts.method || 'GET') === 'POST') {
          return sleep(delayBodyweightMs).then(run);
        }
        return run();
      };
      window.scrollTo = () => {};
      if (!window.matchMedia) {
        window.matchMedia = (q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} });
      }
    },
  });
  const { window } = dom;
  const script = window.document.createElement('script');
  script.textContent = APP_JS;
  window.document.body.appendChild(script);
  return dom;
}

/* Exercise cards only: in "Edit workout" mode the list also holds the
 * add-exercise card, which is not an exercise and carries no bw row. */
const cards = (dom) => [...dom.window.document.querySelectorAll('.stack3 > section.card')].filter((c) => c.querySelector('h3.h-ex'));
const bwRows = (dom) => cards(dom).map((c) => c.querySelector('.bw-row'));
const bwTexts = (dom) => bwRows(dom).map((r) => (r ? r.textContent.replace(/\s+/g, ' ').trim() : '<none>'));
const bwInputs = (dom) => bwRows(dom).map((r) => (r ? r.querySelector('input.bw-input') : null));
const bwShownCount = (dom) => bwTexts(dom).filter((t) => /184\.6|185/.test(t)).length;

function clickButton(row, label) {
  const btn = [...row.querySelectorAll('button')].find((b) => b.textContent.trim() === label);
  if (!btn) throw new Error(`no "${label}" button in bw row`);
  btn.click();
  return btn;
}
function typeWeight(dom, cardIdx, value) {
  const input = bwInputs(dom)[cardIdx];
  if (!input) throw new Error(`card ${cardIdx} has no body-weight input`);
  input.value = value;
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-bw-'));
const PORT = 18700 + Math.floor(Math.random() * 200);
const { proc, base } = await boot(PORT, tmp);
const api = client(base);
try {
  let r = await api.call('POST', '/api/auth/signup', { username: 'jordan', password: 'test-pass-1' });
  check('sign-up works', r.status === 200 && r.json.ok === true);
  r = await api.call('POST', '/api/onboarding', {
    goal: 'Build muscle', experience: 'Intermediate — 1–3 years', daysPerWeek: 3,
    equipment: ['Barbell & rack', 'Dumbbells', 'Bench'], limitations: '', sessionMinutes: 60,
  });
  check('onboarding builds a program', r.status === 200 && !!r.json.programName);
  r = await api.call('GET', '/api/bootstrap');
  const planned = r.json.workouts.filter((w) => w.status === 'planned');
  check('first week planned (3 workouts)', planned.length === 3);
  const first = planned[0];
  const nEx = JSON.parse(first.exercisesJson).length;
  check('today workout has several cards', nEx >= 3, `nEx=${nEx}`);

  /* ---- tab 1: the session, fresh ---- */
  const tab = openTab(base, api.getCookie());
  await waitFor(() => bwRows(tab).length === nEx, 'bw rows on every card');
  check('1. entry form is on EVERY card of a fresh workout',
    bwInputs(tab).every((i) => i !== null) && bwTexts(tab).every((t) => /Body weight today/.test(t)),
    JSON.stringify(bwTexts(tab)));

  /* ---- 2. enter once on card 1, Save ---- */
  typeWeight(tab, 0, '184.6');
  clickButton(bwRows(tab)[0], 'Save');
  await waitFor(() => bwInputs(tab).every((i) => i === null) && bwTexts(tab).every((t) => /184\.6 lb/.test(t)), 'all cards show 184.6');
  check('2. entering 184.6 on ONE card shows it on EVERY card',
    bwTexts(tab).every((t) => /Body weight today: 184\.6 lb/.test(t)),
    JSON.stringify(bwTexts(tab)));
  await sleep(300); // let the /bodyweight POST land
  r = await api.call('GET', '/api/bootstrap');
  check('   server stored it on the workout',
    r.json.workouts.find((w) => w.id === first.id).bodyWeight === 184.6);

  /* ---- 3. log a set on card 2 (draw) ---- */
  const card2 = cards(tab)[1];
  const doneBtn = card2.querySelector('.done-btn');
  doneBtn.click();
  await sleep(1200); // draw() + debounced /update flush
  check('3. logging a set keeps 184.6 on EVERY card',
    bwTexts(tab).every((t) => /184\.6 lb/.test(t)),
    JSON.stringify(bwTexts(tab)));
  r = await api.call('GET', '/api/bootstrap');
  check('   set log did not clobber the stored weight',
    r.json.workouts.find((w) => w.id === first.id).bodyWeight === 184.6);

  /* ---- 4. reload: fresh tab, same server data ---- */
  tab.window.close();
  const tab2 = openTab(base, api.getCookie());
  await waitFor(() => bwRows(tab2).length === nEx, 'bw rows after reload');
  check('4. after a reload, 184.6 is still on EVERY card',
    bwTexts(tab2).every((t) => /184\.6 lb/.test(t)),
    JSON.stringify(bwTexts(tab2)));

  /* ---- 5. Edit from card 3 ---- */
  clickButton(bwRows(tab2)[2], 'Edit');
  await waitFor(() => bwInputs(tab2).every((i) => i !== null), 'all cards back to edit form');
  check('5a. Edit on one card puts the form on EVERY card',
    bwInputs(tab2).every((i) => i !== null && i.value === '184.6'),
    JSON.stringify(bwInputs(tab2).map((i) => (i ? i.value : null))));
  typeWeight(tab2, 2, '185');
  clickButton(bwRows(tab2)[2], 'Save');
  await waitFor(() => bwTexts(tab2).every((t) => /185 lb/.test(t)), 'all cards show 185');
  check('5b. editing to 185 on card 3 updates EVERY card',
    bwTexts(tab2).every((t) => /Body weight today: 185 lb/.test(t)),
    JSON.stringify(bwTexts(tab2)));
  await sleep(300);

  /* ---- 6. "Edit workout" mode ---- */
  const editToggle = [...tab2.window.document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Edit workout');
  editToggle.click();
  await sleep(200);
  check('6. body-weight row still present while "Edit workout" is on',
    bwRows(tab2).length === nEx && bwRows(tab2).every((x) => x !== null),
    `rows=${bwRows(tab2).length}/${nEx} texts=${JSON.stringify(bwTexts(tab2))}`);
  const doneEditing = [...tab2.window.document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Done editing');
  doneEditing.click();
  await sleep(200);

  /* ---- 8. unsaved typed value survives a draw() ---- */
  clickButton(bwRows(tab2)[0], 'Edit');
  await waitFor(() => bwInputs(tab2).every((i) => i !== null), 'edit form again');
  typeWeight(tab2, 0, '186');
  cards(tab2)[1].querySelector('.done-btn').click(); // log a set -> draw()
  await sleep(300);
  check('8. a typed-but-unsaved value survives logging a set',
    bwInputs(tab2).every((i) => i !== null && i.value === '186'),
    JSON.stringify(bwInputs(tab2).map((i) => (i ? i.value : null))));
  // leave it saved at 185, not 186, so the next scenario starts clean
  clickButton(bwRows(tab2)[0], 'Cancel');
  await sleep(200);

  /* ---- 7. save-then-Start race, on the SECOND planned workout ---- */
  const second = planned[1];
  // open the second workout: click its "Coming up" button
  const upcoming = [...tab2.window.document.querySelectorAll('button.upcoming-btn')];
  const secondBtn = upcoming.find((b) => b.textContent.includes(second.title));
  if (!secondBtn) throw new Error('second planned workout not listed under Coming up');
  tab2.window.close();
  const tab3 = openTab(base, api.getCookie(), { delayBodyweightMs: 400 });
  await waitFor(() => bwRows(tab3).length >= 1, 'first workout cards in race tab');
  // switch to the second workout from inside the race tab
  const up2 = [...tab3.window.document.querySelectorAll('button.upcoming-btn')].find((b) => b.textContent.includes(second.title));
  up2.click();
  const nEx2 = JSON.parse(second.exercisesJson).length;
  await waitFor(() => bwRows(tab3).length === nEx2, 'second workout cards');
  check('7a. second workout of the day starts with a blank form on every card',
    bwInputs(tab3).every((i) => i !== null), JSON.stringify(bwTexts(tab3)));
  typeWeight(tab3, 0, '184.6');
  clickButton(bwRows(tab3)[0], 'Save');
  // tap Start IMMEDIATELY — the /bodyweight POST is still in flight (400ms hold)
  const startBtn = [...tab3.window.document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Start workout');
  startBtn.click();
  await waitFor(() => tab3.window.document.querySelector('.btn-finish') !== null, 'workout started (Finish button present)');
  await sleep(800); // let the delayed POST land + any re-render settle
  check('7b. weight entered then Start tapped at once is still on EVERY card',
    bwTexts(tab3).every((t) => /184\.6 lb/.test(t)),
    JSON.stringify(bwTexts(tab3)));
  r = await api.call('GET', '/api/bootstrap');
  check('   server has the weight on the second workout after the race',
    r.json.workouts.find((w) => w.id === second.id).bodyWeight === 184.6);
  tab3.window.close();

  /* ---- 7c. typed-but-unsaved value + Start tapped at once ---- */
  const third = planned[2];
  const tab4 = openTab(base, api.getCookie(), { delayBodyweightMs: 400 });
  await waitFor(() => tab4.window.document.querySelectorAll('button.upcoming-btn').length >= 1, 'upcoming list in draft tab');
  const up3 = [...tab4.window.document.querySelectorAll('button.upcoming-btn')].find((b) => b.textContent.includes(third.title));
  up3.click();
  const nEx3 = JSON.parse(third.exercisesJson).length;
  await waitFor(() => bwRows(tab4).length === nEx3, 'third workout cards');
  typeWeight(tab4, 0, '184.6'); // NO Save tap — straight to Start
  const startBtn3 = [...tab4.window.document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Start workout');
  startBtn3.click();
  await waitFor(() => tab4.window.document.querySelector('.btn-finish') !== null, 'third workout started (Finish button present)');
  await sleep(800);
  check('7c. typed-but-unsaved weight + Start tapped at once is still on EVERY card',
    bwTexts(tab4).every((t) => /184\.6 lb/.test(t)),
    JSON.stringify(bwTexts(tab4)));
  r = await api.call('GET', '/api/bootstrap');
  check('   server has the weight on the third workout after the draft flush',
    r.json.workouts.find((w) => w.id === third.id).bodyWeight === 184.6);
  tab4.window.close();

  console.log(failures === 0 ? '\nAll body-weight checks passed.' : `\n${failures} check(s) FAILED.`);
  proc.kill(); // before process.exit — exit() skips finally blocks
  process.exit(failures === 0 ? 0 : 1);
} finally {
  proc.kill();
}
