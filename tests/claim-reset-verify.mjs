/* Claim-reset verification — the one-time credential reset for the
 * Gravl claim-owner account (Jordan, Dec 2: "I don't remember the
 * login" — neither username nor password).
 *
 *   R) FULL CYCLE on a seeded volume (real Gravl CSV → claim owner
 *      with 75 sessions): wrong code refused, right code + a taken
 *      username refused WITHOUT burning the code, then the real
 *      reset — new credentials sign in, the history rides along to
 *      the new username, old username/password are dead, the old
 *      session is dead, a second account is untouched, the code's
 *      second use is refused, and the used-flag survives a restart.
 *   S) RATE LIMIT: five wrong codes from one IP, then even the
 *      RIGHT code is refused with 429 inside the window.
 *   T) NO CLAIM OWNER: on a volume where nobody has claimed the
 *      history, the endpoint refuses — there is nothing to reset.
 *
 * The suite drives the flow through the test-only env override
 * (CLAIM_RESET_CODE_HASH) with its own throwaway code — the real
 * code's plaintext exists nowhere in this repo.
 *
 * Self-contained: scratch DATA_DIRs, scratch ports. Run:
 * node tests/claim-reset-verify.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, copyFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CSV = join(ROOT, 'gravl-injection', 'gravl-workouts-2026-12-01.csv');
const TEST_CODE = 'RESET-TEST-99';
const TEST_HASH = createHash('sha256').update(TEST_CODE, 'utf8').digest('hex');
let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function tmp(tag) { return mkdtempSync(join(tmpdir(), `cr-${tag}-`)); }

const spawnedProcs = [];
process.on('exit', () => { for (const p of spawnedProcs) { try { p.kill(); } catch { /* already gone */ } } });
async function boot(port, dir, env = {}) {
  const proc = spawn('node', ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), DATA_DIR: dir, MODEL_API_KEY: '', META_MODEL_API_BASE: '', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', CLAIM_RESET_CODE_HASH: TEST_HASH, ...env },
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
  return { status: r.status, json, setCookie: r.headers.get('set-cookie') };
}
const OB = {
  goal: 'Build muscle', experience: 'Intermediate — 1–3 years', daysPerWeek: 3,
  equipment: ['Barbell & rack', 'Dumbbells', 'Machines', 'Cable machine', 'Bench', 'Pull-up bar'],
  limitations: '', sessionMinutes: 60, split: 'Push, Pull, Legs',
};

/* ============ R) the full cycle ============ */
{
  console.log('\nR) claim-owner reset — full cycle (real Gravl CSV)');
  const dir = tmp('cycle');
  copyFileSync(CSV, join(dir, 'gravl.csv'));
  let { proc, base } = await boot(18811, dir);

  const owner = client(base);
  await owner('POST', '/api/auth/signup', { username: 'Jordan', password: 'owner-pass-111' });
  let b = (await owner('GET', '/api/bootstrap')).json;
  check('R setup: claim owner holds the Gravl history', b.workouts.filter(w => w.status === 'completed').length === 75,
    `completed=${b.workouts.filter(w => w.status === 'completed').length}`);

  const other = client(base);
  await other('POST', '/api/auth/signup', { username: 'OtherPerson', password: 'other-pass-111' });
  await other('POST', '/api/onboarding', OB);

  // The owner's pre-reset session — the reset must kill it.
  const loginA = await raw(base, 'POST', '/api/auth/login', { body: { username: 'Jordan', password: 'owner-pass-111' } });
  check('R setup: owner signs in before the reset', loginA.status === 200 && !!loginA.setCookie, `status ${loginA.status}`);
  const cookieA = (loginA.setCookie || '').split(';')[0];

  const page = await (await fetch(`${base}/login`)).text();
  check('R: login page carries the reset surface', page.includes('Forgot your login') && page.includes('/api/auth/claim-reset'));

  const anon = client(base);
  const wrong = await anon('POST', '/api/auth/claim-reset', { code: 'WRONG-CODE-1', username: 'JordanNew', password: 'new-pass-2222' });
  check('R: wrong code refused in plain words', wrong.status === 401 && /not right/.test(wrong.json.error || ''), JSON.stringify(wrong.json));

  const taken = await anon('POST', '/api/auth/claim-reset', { code: TEST_CODE, username: 'OtherPerson', password: 'new-pass-2222' });
  check('R: right code + a taken username refused — and the code is NOT burned', taken.status === 409, `status ${taken.status}`);

  const resetter = client(base);
  const done = await resetter('POST', '/api/auth/claim-reset', { code: TEST_CODE, username: 'JordanNew', password: 'new-pass-2222' });
  check('R: the reset itself succeeds', done.status === 200 && done.json.username === 'JordanNew', JSON.stringify(done.json));
  b = (await resetter('GET', '/api/bootstrap')).json;
  check('R: signed in by the reset — history rode along (75 sessions)',
    !!b && b.workouts.filter(w => w.status === 'completed').length === 75 && b.username === 'JordanNew',
    `completed=${b && b.workouts ? b.workouts.filter(w => w.status === 'completed').length : '?'}, username=${b && b.username}`);
  check('R: the program rode along too', !!b.program && b.program.name === 'My Gravl Rotation', b.program && b.program.name);
  check('R: the used-flag is written on the volume', existsSync(join(dir, 'claim-reset-used.json')));

  const ghost = client(base);
  const oldName = await ghost('POST', '/api/auth/login', { username: 'Jordan', password: 'owner-pass-111' });
  check('R: old username is dead', oldName.status === 401 && /No account with that username/.test(oldName.json.error || ''), JSON.stringify(oldName.json));
  const oldPw = await ghost('POST', '/api/auth/login', { username: 'JordanNew', password: 'owner-pass-111' });
  check('R: old password is dead', oldPw.status === 401 && /wrong password/.test(oldPw.json.error || ''), JSON.stringify(oldPw.json));
  const newLogin = await ghost('POST', '/api/auth/login', { username: 'JordanNew', password: 'new-pass-2222' });
  check('R: new username + new password sign in', newLogin.status === 200, `status ${newLogin.status}`);

  const stale = await raw(base, 'GET', '/api/bootstrap', { headers: { Cookie: cookieA } });
  check('R: the pre-reset session was invalidated', stale.status === 401, `status ${stale.status}`);

  const otherAgain = client(base);
  const otherLogin = await otherAgain('POST', '/api/auth/login', { username: 'OtherPerson', password: 'other-pass-111' });
  const ob = otherLogin.status === 200 ? (await otherAgain('GET', '/api/bootstrap')).json : null;
  check('R: the other account is untouched (login + its own profile)', otherLogin.status === 200 && !!ob && !!ob.profile && ob.profile.goal === 'Build muscle',
    `login=${otherLogin.status}, goal=${ob && ob.profile && ob.profile.goal}`);

  const second = await anon('POST', '/api/auth/claim-reset', { code: TEST_CODE, username: 'JordanNew2', password: 'new-pass-3333' });
  check('R: second use of the code refused', second.status === 410 && /already been used/.test(second.json.error || ''), JSON.stringify(second.json));
  proc.kill(); await sleep(300);

  // Restart: the burn survives — the flag lives on the volume.
  ({ proc, base } = await boot(18813, dir));
  const third = await client(base)('POST', '/api/auth/claim-reset', { code: TEST_CODE, username: 'JordanNew3', password: 'new-pass-4444' });
  check('R: after a restart the code is STILL burned', third.status === 410, `status ${third.status}`);
  const stillIn = await client(base)('POST', '/api/auth/login', { username: 'JordanNew', password: 'new-pass-2222' });
  check('R: after a restart the new login still works', stillIn.status === 200, `status ${stillIn.status}`);
  const status = (await raw(base, 'GET', '/api/auth/status')).json;
  check('R: status still shows the claim held', status.gravlClaimed === true && status.hasAccounts === true, JSON.stringify(status));
  proc.kill(); await sleep(300);
}

/* ============ S) rate limit ============ */
{
  console.log('\nS) claim-reset rate limit');
  const dir = tmp('rate');
  copyFileSync(CSV, join(dir, 'gravl.csv'));
  const { proc, base } = await boot(18815, dir);
  await client(base)('POST', '/api/auth/signup', { username: 'Jordan', password: 'owner-pass-111' });
  const anon = client(base);
  let last = null;
  for (let i = 0; i < 5; i++) last = await anon('POST', '/api/auth/claim-reset', { code: `WRONG-${i}`, username: 'JordanNew', password: 'new-pass-2222' });
  check('S: five wrong codes are plain 401 refusals', !!last && last.status === 401, `status ${last && last.status}`);
  const sixth = await anon('POST', '/api/auth/claim-reset', { code: TEST_CODE, username: 'JordanNew', password: 'new-pass-2222' });
  check('S: the sixth attempt is rate-limited — even with the right code', sixth.status === 429 && /Too many/.test(sixth.json.error || ''), JSON.stringify(sixth.json));
  check('S: the rate limit did NOT burn the code (no flag written)', !existsSync(join(dir, 'claim-reset-used.json')));
  proc.kill(); await sleep(300);
}

/* ============ T) no claim owner ============ */
{
  console.log('\nT) no claim owner — nothing to reset');
  const dir = tmp('noowner');
  const { proc, base } = await boot(18817, dir);
  const r = await client(base)('POST', '/api/auth/claim-reset', { code: TEST_CODE, username: 'Whoever', password: 'new-pass-2222' });
  check('T: endpoint refuses when no account holds the history', r.status === 409 && /nothing to reset/.test(r.json.error || ''), JSON.stringify(r.json));
  check('T: the refusal did NOT burn the code', !existsSync(join(dir, 'claim-reset-used.json')));
  proc.kill(); await sleep(300);
}

console.log(`\nclaim-reset-verify: ${pass} passed, ${fail} failed`);
if (failures.length) console.log('failures:', failures.join(' · '));
process.exit(fail ? 1 : 0);
