#!/usr/bin/env node
/*
 * Railway crash + the two features that were stored but not finished.
 *
 *   1. The process listens on 0.0.0.0, /healthz is 200 with no session,
 *      and SIGTERM exits 0 (Railway emails "Deployment crashed" when
 *      the process exits 143, which `npm start` and a bare node both do).
 *   2. A model program whose days have no exercises used to throw in
 *      an async route and kill the process. The server must answer
 *      and still be up afterwards.
 *   3. Deload "Every 4 weeks" builds a lighter week on week 4 and
 *      leaves week 1 alone.
 *   4. Change-password rotates the session; delete-account removes it.
 *   5. Eight bad passwords lock that username, and the process stays up.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
function check(name, cond, extra = '') {
  if (cond) console.log(`  ok  ${name}`);
  else { failures++; console.log(`FAIL  ${name} ${extra}`); }
}

function tmp(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `wo-deploy-${name}-`));
}

async function boot(port, dataDir, extraEnv = {}) {
  let log = '';
  const proc = spawn('node', ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      TZ: 'UTC',
      MODEL_API_KEY: '',
      META_MODEL_API_BASE: '',
      ANTHROPIC_API_KEY: '',
      OPENAI_API_KEY: '',
      RAILWAY_ENVIRONMENT: '',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', d => { log += d; });
  proc.stderr.on('data', d => { log += d; process.stderr.write(`[server] ${d}`); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${base}/healthz`);
      if (r.ok) return { proc, base, log: () => log };
    } catch { /* not up yet */ }
    if (proc.exitCode !== null) break;
    await new Promise(r => setTimeout(r, 100));
  }
  proc.kill('SIGKILL');
  throw new Error(`server on ${port} never came up\n${log}`);
}

function client(base) {
  let cookie = '';
  const api = async (method, p, body, headers = {}) => {
    const r = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = r.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, json, text, cookie };
  };
  api.cookie = () => cookie;
  api.setCookie = (c) => { cookie = c; };
  return api;
}

const OB = {
  goal: 'Build muscle', experience: 'Intermediate — 1–3 years', daysPerWeek: 3,
  equipment: ['Barbell & rack', 'Dumbbells', 'Bench'], limitations: '', sessionMinutes: 45,
};

/* ================= 1. bind, health, SIGTERM ================= */
console.log('— listen address, health, SIGTERM —');
{
  const dir = tmp('sig');
  const { proc, base, log } = await boot(18881, dir);
  try {
    const health = await fetch(`${base}/healthz`);
    check('healthz is 200 with no session', health.status === 200 && (await health.json()).ok === true);
    const root = await fetch(`${base}/`, { redirect: 'manual' });
    check('site root still sends a signed-out visitor to login', root.status === 302 && (root.headers.get('location') || '').includes('/login'));
    await new Promise(r => setTimeout(r, 50));
    check('startup log binds 0.0.0.0', log().includes('listening on 0.0.0.0:18881'), log().slice(0, 240));
  } finally {
    const exited = new Promise(resolve => proc.once('exit', (code, signal) => resolve({ code, signal })));
    proc.kill('SIGTERM');
    const result = await Promise.race([
      exited,
      new Promise(resolve => setTimeout(() => resolve({ code: 'timeout', signal: null }), 3000)),
    ]);
    check('SIGTERM exits 0 (not 143)', result.code === 0, JSON.stringify(result));
    if (result.code === 'timeout') proc.kill('SIGKILL');
  }
}

/* ================= 2. bad model output does not kill the process ================= */
console.log('— bad model program does not crash the process —');
{
  const bad = {
    name: 'Bad Program', summary: 's', rationale: 'r', weeklySplit: 'Push', progressionRule: 'p',
    days: [{ label: 'Day 1', title: 'Push', focus: 'Push' }],
  };
  const mock = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(bad) } }] }));
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const dir = tmp('badmodel');
  const { proc, base } = await boot(18882, dir, {
    MODEL_API_KEY: 'stub-key',
    META_MODEL_API_BASE: `http://127.0.0.1:${mock.address().port}/v1`,
    AI_GEN_TIMEOUT_MS: '5000',
  });
  const api = client(base);
  try {
    let r = await api('POST', '/api/auth/signup', { username: 'crashuser', password: 'crash-pass-1' });
    check('crash setup: signed up', r.status === 200, JSON.stringify(r.json));
    r = await api('POST', '/api/onboarding', OB);
    check('onboarding with a days-without-exercises model still returns 200', r.status === 200, `${r.status} ${r.text.slice(0, 200)}`);
    r = await api('GET', '/api/bootstrap');
    const planned = (r.json.workouts || []).filter(w => w.status === 'planned');
    const exs = planned[0] ? JSON.parse(planned[0].exercisesJson) : [];
    check('the installed program is the fallback, with real sets',
      r.status === 200 && r.json.program && r.json.program.source === 'fallback'
      && planned.length >= 2 && exs.length >= 1 && Array.isArray(exs[0].sets) && exs[0].sets.length >= 1,
      `source=${r.json.program && r.json.program.source} planned=${planned.length} sets=${exs[0] && exs[0].sets && exs[0].sets.length}`);
    const health = await fetch(`${base}/healthz`);
    check('process still answers /healthz after the bad model', health.status === 200 && proc.exitCode === null);
    r = await api('POST', `/api/workouts/${planned[0].id}/update`, { exercisesJson: 'not json' });
    check('a garbage set log is refused', r.status === 400, String(r.status));
    const health2 = await fetch(`${base}/healthz`);
    check('process still answers after the bad set log', health2.status === 200 && proc.exitCode === null);
  } finally {
    proc.kill('SIGTERM');
    mock.close();
  }
}

/* ================= 3. deload weeks are real ================= */
console.log('— deload week is built lighter, week 1 is not —');
{
  const dir = tmp('deload');
  let { proc, base } = await boot(18883, dir);
  const api = client(base);
  try {
    await api('POST', '/api/auth/signup', { username: 'deloaduser', password: 'deload-pass-1' });
    let r = await api('POST', '/api/onboarding', OB);
    check('deload setup: onboarded', r.status === 200, JSON.stringify(r.json));
    r = await api('GET', '/api/bootstrap');
    const before = r.json.workouts.filter(w => w.status === 'planned');
    const beforeSets = JSON.parse(before[0].exercisesJson)[0].sets.length;
    check('week 1 is not a deload', before.every(w => !w.deload) && beforeSets >= 2, `sets=${beforeSets}`);
    r = await api('POST', '/api/profile', {
      goal: r.json.profile.goal, experience: r.json.profile.experience,
      daysPerWeek: r.json.profile.daysPerWeek, equipment: r.json.profile.equipment,
      limitations: r.json.profile.limitations, sessionMinutes: r.json.profile.sessionMinutes,
      deload: 'Every 4 weeks',
    });
    check('saving deload rebuilds the week', r.status === 200 && r.json.regenerated === true, JSON.stringify(r.json));
    r = await api('GET', '/api/bootstrap');
    const week1 = r.json.workouts.filter(w => w.status === 'planned');
    const week1Sets = JSON.parse(week1[0].exercisesJson)[0].sets.length;
    check('a profile created today is still week 1, full sets',
      week1.every(w => !w.deload) && week1Sets === beforeSets, `before=${beforeSets} now=${week1Sets} deload=${week1.map(w => w.deload).join(',')}`);
  } finally {
    const exited = new Promise(resolve => proc.once('exit', resolve));
    proc.kill('SIGTERM');
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 3000))]);
  }

  const all = JSON.parse(fs.readFileSync(path.join(dir, 'stores.json'), 'utf8'));
  const store = all.accounts.deloaduser;
  const created = new Date();
  created.setUTCDate(created.getUTCDate() - 21);
  store.profile.createdAt = created.toISOString();
  store.profile.deload = 'Every 4 weeks';
  fs.writeFileSync(path.join(dir, 'stores.json'), JSON.stringify(all));
  for (const flag of ['restore-gravl-v1.json', 'consolidation-v1.json', 'merge-v2.json']) {
    fs.writeFileSync(path.join(dir, flag), '{}\n');
  }

  ({ proc, base } = await boot(18884, dir));
  const api2 = client(base);
  try {
    let r = await api2('POST', '/api/auth/login', { username: 'deloaduser', password: 'deload-pass-1' });
    check('deload restart: signed back in', r.status === 200, JSON.stringify(r.json));
    r = await api2('POST', '/api/regenerate', { steer: '' });
    check('regenerate on week 4 succeeds', r.status === 200, `${r.status} ${JSON.stringify(r.json).slice(0, 160)}`);
    r = await api2('GET', '/api/bootstrap');
    const planned = r.json.workouts.filter(w => w.status === 'planned');
    const exs = JSON.parse(planned[0].exercisesJson);
    const work = exs.filter(e => e.muscle !== 'Cardio' && e.muscle !== 'Warm-up' && e.muscle !== 'Cool-down');
    check('week 4 sessions are flagged deload', planned.length >= 1 && planned.every(w => w.deload === true), JSON.stringify(planned.map(w => w.deload)));
    check('work sets are about half, and the note says so',
      work.length >= 1 && work.every(e => e.sets.length >= 1 && e.sets.length < 4 && /Deload week/.test(e.notes || '')),
      work.map(e => `${e.name}:${e.sets.length}`).join(', '));
    const served = await (await fetch(`${base}/app.js`)).text();
    check('the client tells the athlete it is a deload week', served.includes('Deload week') && served.includes('Change password') && served.includes('Delete account'));
  } finally { proc.kill('SIGTERM'); }
}

/* ================= 4. password change + delete account ================= */
console.log('— password change rotates the session; delete removes the account —');
{
  const dir = tmp('acct');
  const { proc, base } = await boot(18885, dir);
  const api = client(base);
  try {
    let r = await api('POST', '/api/auth/signup', { username: 'acctuser', password: 'old-pass-111' });
    check('account setup', r.status === 200);
    const oldCookie = api.cookie();
    r = await api('POST', '/api/auth/change-password', { current_password: 'wrong-pass', new_password: 'new-pass-222' });
    check('wrong current password is refused', r.status === 401, String(r.status));
    r = await api('POST', '/api/auth/change-password', { current_password: 'old-pass-111', new_password: 'new-pass-222' });
    check('password change succeeds and sets a new cookie', r.status === 200 && api.cookie() && api.cookie() !== oldCookie, `status=${r.status}`);
    const fresh = api.cookie();
    api.setCookie(oldCookie);
    r = await api('GET', '/api/bootstrap');
    check('the previous session cookie is dead', r.status === 401, String(r.status));
    api.setCookie(fresh);
    r = await api('GET', '/api/bootstrap');
    check('the new session still works', r.status === 200 && r.json.username === 'acctuser');
    r = await api('POST', '/api/auth/login', { username: 'acctuser', password: 'old-pass-111' });
    check('the old password no longer signs in', r.status === 401, String(r.status));
    r = await api('POST', '/api/auth/login', { username: 'acctuser', password: 'new-pass-222' });
    check('the new password signs in', r.status === 200, String(r.status));
    r = await api('POST', '/api/auth/delete-account', { password: 'wrong-pass' });
    check('delete with the wrong password is refused', r.status === 401, String(r.status));
    r = await api('POST', '/api/auth/delete-account', { password: 'new-pass-222' });
    check('delete with the right password succeeds', r.status === 200, String(r.status));
    r = await api('POST', '/api/auth/login', { username: 'acctuser', password: 'new-pass-222' });
    check('the deleted account cannot sign in', r.status === 401, r.json && r.json.error);
    r = await api('GET', '/api/auth/status');
    check('no accounts remain', r.json.hasAccounts === false, JSON.stringify(r.json));
  } finally { proc.kill('SIGTERM'); }
}

/* ================= 5. login rate limit keeps the process up ================= */
console.log('— login rate limit —');
{
  const dir = tmp('rate');
  const { proc, base } = await boot(18886, dir);
  const api = client(base);
  try {
    await api('POST', '/api/auth/signup', { username: 'rateuser', password: 'rate-pass-111' });
    let last = 0;
    for (let i = 0; i < 8; i++) {
      const r = await api('POST', '/api/auth/login', { username: 'rateuser', password: 'nope-nope' });
      last = r.status;
    }
    check('eight wrong passwords are 401s', last === 401, String(last));
    const blocked = await api('POST', '/api/auth/login', { username: 'rateuser', password: 'rate-pass-111' });
    check('the next attempt is rate limited, even with the right password', blocked.status === 429, `${blocked.status} ${JSON.stringify(blocked.json)}`);
    const health = await fetch(`${base}/healthz`);
    check('rate limiting does not take the process down', health.status === 200 && proc.exitCode === null);
  } finally { proc.kill('SIGTERM'); }
}

if (failures) {
  console.log(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log('\nall deploy checks passed');
