/* Merge-v2 verification — the defensive boot-time account merge
 * (Jordan, Dec 2, 06:49 CT: "Merge the 2 accounts") plus the fresh
 * one-time claim-reset code (v2).
 *
 * Round 3's consolidation trusted the claim flag and refused to
 * touch a history-holding non-survivor; on the live volume Jordan
 * ended up signed into an account with an empty History. These
 * scenarios seed volumes at the file level (the migration is a
 * file-level boot event; the consolidation-v1 flag is pre-written
 * to mirror the live volume, where v1 already ran) and prove:
 *
 *   A) history on the claim owner + an empty duplicate → the
 *      duplicate folds in, exactly one account, counts exact.
 *   B) history on the NON-claim account, claim owner empty → the
 *      history holder is the survivor, the claim flag moves to
 *      it, ITS password signs in, and the v2 reset targets it.
 *   C) history SPLIT across both accounts (50 + 25 sessions, one
 *      overlapping session in a degraded state, split PRs and
 *      exercise history) → the union is exact: 75 sessions /
 *      1,373 sets / 128 exercises, the fuller overlap wins, the
 *      stronger PR wins, the larger history entry wins with the
 *      best-ever weight preserved.
 *   Every scenario: a second boot changes nothing (merge report
 *   byte-identical), and the deleted account cannot sign in.
 *
 * The v2 reset is exercised through the test-only env override
 * (CLAIM_RESET_CODE_HASH_V2) with a throwaway code — the real
 * code's plaintext exists nowhere in this repo.
 *
 * Self-contained: scratch DATA_DIRs, scratch ports, the real
 * Gravl CSV. Run: node tests/merge-v2-verify.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, copyFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CSV = join(ROOT, 'gravl-injection', 'gravl-workouts-2026-12-01.csv');
const V1_CODE = 'RESET-TEST-99';
const V1_HASH = createHash('sha256').update(V1_CODE, 'utf8').digest('hex');
const V2_CODE = 'MERGE-TEST-77';
const V2_HASH = createHash('sha256').update(V2_CODE, 'utf8').digest('hex');
let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function tmp(tag) { return mkdtempSync(join(tmpdir(), `m2-${tag}-`)); }

const spawnedProcs = [];
process.on('exit', () => { for (const p of spawnedProcs) { try { p.kill(); } catch { /* already gone */ } } });
async function boot(port, dir, env = {}) {
  const proc = spawn('node', ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), DATA_DIR: dir,
      MODEL_API_KEY: '', META_MODEL_API_BASE: '', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '',
      IMPORT_SECRET: 'm2-secret', CLAIM_RESET_CODE_HASH: V1_HASH, CLAIM_RESET_CODE_HASH_V2: V2_HASH,
      ...env,
    },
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
const SECRET = { 'x-import-secret': 'm2-secret' };
const summary = async (base) => (await raw(base, 'GET', '/api/admin/accounts-summary', { headers: SECRET })).json;
const OB = {
  goal: 'Build muscle', experience: 'Intermediate — 1–3 years', daysPerWeek: 3,
  equipment: ['Barbell & rack', 'Dumbbells', 'Machines', 'Cable machine', 'Bench', 'Pull-up bar'],
  limitations: '', sessionMinutes: 60, split: 'Push, Pull, Legs',
};
const emptyStore = () => ({
  profile: null, programs: [], workouts: [], adjustments: [], coachMessages: [],
  prs: [], exerciseHistory: {}, nextId: { program: 1, workout: 1, adjustment: 1, coachMessage: 1 },
});
const readStores = (dir) => JSON.parse(readFileSync(join(dir, 'stores.json'), 'utf8'));
const writeStores = (dir, all) => writeFileSync(join(dir, 'stores.json'), JSON.stringify(all, null, 2));
const seedV1Flag = (dir, aborted = []) => writeFileSync(join(dir, 'consolidation-v1.json'), JSON.stringify({
  at: '2026-12-02T12:01:26.000Z', survivor: '(v1 already ran on a prior deploy)', merged: [], deleted: [], aborted,
}, null, 2));
const loggedSets = (w) => (w.status === 'completed'
  ? JSON.parse(w.exercisesJson).reduce((m, e) => m + ((e.sets || []).length), 0) : 0);

/* ============ A) history on the claim owner + empty duplicate ============ */
{
  console.log('\nA) merge — history on the claim owner, duplicate empty');
  const dir = tmp('a');
  copyFileSync(CSV, join(dir, 'gravl.csv'));
  let { proc, base } = await boot(18821, dir);
  const owner = client(base);
  await owner('POST', '/api/auth/signup', { username: 'Jordan', password: 'owner-pass-111' });
  const dup = client(base);
  await dup('POST', '/api/auth/signup', { username: 'JordanSouth', password: 'dup-pass-1111' });
  await dup('POST', '/api/onboarding', OB);
  let sum = await summary(base);
  check('A setup: two accounts, owner holds 75/1373/128',
    sum.accounts.length === 2 && sum.accounts.find(a => a.username === 'Jordan').workoutsCompleted === 75
    && sum.accounts.find(a => a.username === 'Jordan').setsLogged === 1373
    && sum.accounts.find(a => a.username === 'Jordan').exercisesInHistory === 128,
    JSON.stringify(sum.accounts.map(a => [a.username, a.workoutsCompleted])));
  proc.kill(); await sleep(300);
  seedV1Flag(dir);

  ({ proc, base } = await boot(18823, dir));
  sum = await summary(base);
  check('A: exactly ONE account remains', sum.accounts.length === 1, JSON.stringify(sum.accounts.map(a => a.username)));
  const surv = sum.accounts[0] || {};
  check('A: survivor is the claim owner "Jordan"', surv.username === 'Jordan' && surv.claimOwner === true, JSON.stringify(surv));
  check('A: counts exact — 75 sessions / 1,373 sets / 128 exercises',
    surv.workoutsCompleted === 75 && surv.setsLogged === 1373 && surv.exercisesInHistory === 128,
    `completed=${surv.workoutsCompleted}, sets=${surv.setsLogged}, ex=${surv.exercisesInHistory}`);
  const m = sum.merge || {};
  check('A: merge report names the survivor and the deleted duplicate',
    m.survivor === 'Jordan' && JSON.stringify(m.deleted) === JSON.stringify(['JordanSouth']) && m.nothingToMerge === false,
    JSON.stringify({ survivor: m.survivor, deleted: m.deleted }));
  check('A: merge report after-counts match the summary',
    !!m.after && m.after.completed === 75 && m.after.sets === 1373 && m.after.exerciseHistory === 128, JSON.stringify(m.after));
  const owner2 = client(base);
  const login = await owner2('POST', '/api/auth/login', { username: 'Jordan', password: 'owner-pass-111' });
  const b = login.status === 200 ? (await owner2('GET', '/api/bootstrap')).json : null;
  check('A: survivor signs in with its own password, history present',
    login.status === 200 && !!b && b.workouts.filter(w => w.status === 'completed').length === 75, `login=${login.status}`);
  const ghost = await client(base)('POST', '/api/auth/login', { username: 'JordanSouth', password: 'dup-pass-1111' });
  check('A: the deleted duplicate can no longer sign in', ghost.status === 401, `status ${ghost.status}`);
  const flagBytes = readFileSync(join(dir, 'merge-v2.json'), 'utf8');
  proc.kill(); await sleep(300);

  ({ proc, base } = await boot(18825, dir));
  sum = await summary(base);
  check('A: second boot — still one account, counts unchanged',
    sum.accounts.length === 1 && sum.accounts[0].workoutsCompleted === 75 && sum.accounts[0].setsLogged === 1373);
  check('A: second boot — merge report byte-identical (nothing re-ran)',
    readFileSync(join(dir, 'merge-v2.json'), 'utf8') === flagBytes);
  proc.kill(); await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}

/* ============ B) history on the NON-claim account ============ */
{
  console.log('\nB) merge — history on the non-claim account, claim owner empty');
  const dir = tmp('b');
  copyFileSync(CSV, join(dir, 'gravl.csv'));
  let { proc, base } = await boot(18827, dir);
  const first = client(base);
  await first('POST', '/api/auth/signup', { username: 'ClaimHolder', password: 'first-pass-111' });
  const second = client(base);
  await second('POST', '/api/auth/signup', { username: 'HistoryReal', password: 'second-pass-111' });
  proc.kill(); await sleep(300);

  // Surgery: the stores trade places — the claim owner's store is
  // the empty one; the history (75/1373/128) sits under HistoryReal.
  const all = readStores(dir);
  const historyStore = all.accounts['claimholder'];
  all.accounts['claimholder'] = all.accounts['historyreal'] || emptyStore();
  all.accounts['historyreal'] = historyStore;
  writeStores(dir, all);
  seedV1Flag(dir, [{ username: 'HistoryReal', completed: 75, prs: 106, exerciseHistory: 128 }]);

  ({ proc, base } = await boot(18829, dir));
  const sum = await summary(base);
  check('B: exactly ONE account remains', sum.accounts.length === 1, JSON.stringify(sum.accounts.map(a => a.username)));
  const surv = sum.accounts[0] || {};
  check('B: the survivor is the HISTORY holder, not the claim owner',
    surv.username === 'HistoryReal', JSON.stringify(surv));
  check('B: the claim flag moved to the survivor', surv.claimOwner === true, JSON.stringify(surv));
  check('B: counts exact — 75 sessions / 1,373 sets / 128 exercises',
    surv.workoutsCompleted === 75 && surv.setsLogged === 1373 && surv.exercisesInHistory === 128,
    `completed=${surv.workoutsCompleted}, sets=${surv.setsLogged}, ex=${surv.exercisesInHistory}`);
  const m = sum.merge || {};
  check('B: merge report records the claim move and the deletion',
    !!m.claimMoved && m.claimMoved.from === 'ClaimHolder' && m.claimMoved.to === 'HistoryReal'
    && JSON.stringify(m.deleted) === JSON.stringify(['ClaimHolder']),
    JSON.stringify({ claimMoved: m.claimMoved, deleted: m.deleted }));
  const real = client(base);
  const login = await real('POST', '/api/auth/login', { username: 'HistoryReal', password: 'second-pass-111' });
  const b = login.status === 200 ? (await real('GET', '/api/bootstrap')).json : null;
  check('B: survivor signs in with the HISTORY account\'s password, history present',
    login.status === 200 && !!b && b.workouts.filter(w => w.status === 'completed').length === 75, `login=${login.status}`);
  const ghost = await client(base)('POST', '/api/auth/login', { username: 'ClaimHolder', password: 'first-pass-111' });
  check('B: the emptied claim account can no longer sign in', ghost.status === 401, `status ${ghost.status}`);

  // The v2 reset targets the post-merge survivor (the claim flag).
  const resetter = client(base);
  const done = await resetter('POST', '/api/auth/claim-reset-v2', { code: V2_CODE, username: 'JordanMerged', password: 'merged-pass-111' });
  check('B: the v2 reset succeeds against the survivor', done.status === 200 && done.json.username === 'JordanMerged', JSON.stringify(done.json));
  const rb = done.status === 200 ? (await resetter('GET', '/api/bootstrap')).json : null;
  check('B: reset lands signed-in on the history (75 sessions)',
    !!rb && rb.workouts.filter(w => w.status === 'completed').length === 75 && rb.username === 'JordanMerged',
    `completed=${rb && rb.workouts ? rb.workouts.filter(w => w.status === 'completed').length : '?'}`);
  check('B: the v2 burn flag is written (and v1\'s is untouched)',
    existsSync(join(dir, 'claim-reset-used-v2.json')) && !existsSync(join(dir, 'claim-reset-used.json')));
  const secondUse = await client(base)('POST', '/api/auth/claim-reset-v2', { code: V2_CODE, username: 'JordanMerged2', password: 'merged-pass-222' });
  check('B: second use of the v2 code refused', secondUse.status === 410, `status ${secondUse.status}`);
  proc.kill(); await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}

/* ============ C) history SPLIT across both accounts ============ */
{
  console.log('\nC) merge — split history (50 + 25) with an overlapping session');
  const dir = tmp('c');
  copyFileSync(CSV, join(dir, 'gravl.csv'));
  let { proc, base } = await boot(18831, dir);
  const a = client(base);
  await a('POST', '/api/auth/signup', { username: 'Alpha', password: 'alpha-pass-111' });
  const bClient = client(base);
  await bClient('POST', '/api/auth/signup', { username: 'Beta', password: 'beta-pass-1111' });
  let sum = await summary(base);
  const alphaBefore = sum.accounts.find(x => x.username === 'Alpha') || {};
  const PR_COUNT = alphaBefore.prs;
  check('C setup: Alpha holds the full import (75 sessions, PRs counted)',
    alphaBefore.workoutsCompleted === 75 && PR_COUNT > 10, `completed=${alphaBefore.workoutsCompleted}, prs=${PR_COUNT}`);
  proc.kill(); await sleep(300);

  // Surgery: split Alpha's history — 50 sessions stay, 25 move to
  // Beta; one kept session (id 30) ALSO exists in Beta, degraded
  // (last exercise stripped → fewer logged sets). PRs split, with
  // Beta holding the true value of one PR Alpha's copy understates.
  // Exercise history split, with Beta's copy of one shared entry
  // "larger" (more sessions) but a lower best-ever weight.
  const all = readStores(dir);
  const alpha = all.accounts['alpha'];
  const beta = emptyStore();
  const completed = alpha.workouts.filter(w => w.status === 'completed').slice().sort((x, y) => x.id - y.id);
  const rest = alpha.workouts.filter(w => w.status !== 'completed');
  const keep = completed.slice(0, 50);
  const move = completed.slice(50);
  const overlap = keep.find(w => w.id === 30);
  const degraded = JSON.parse(JSON.stringify(overlap));
  const degradedExs = JSON.parse(degraded.exercisesJson);
  degradedExs.pop();
  degraded.exercisesJson = JSON.stringify(degradedExs);
  check('C setup: the overlap copy is genuinely degraded',
    loggedSets(degraded) < loggedSets(overlap), `degraded=${loggedSets(degraded)} vs original=${loggedSets(overlap)}`);
  beta.workouts = [...move, degraded];
  beta.nextId.workout = 500;
  alpha.workouts = [...keep, ...rest];

  const prs = alpha.prs;
  const half = Math.ceil(prs.length / 2);
  const alphaPrs = prs.slice(0, half);
  const betaPrs = prs.slice(half);
  const victim = alphaPrs[0];
  betaPrs.push({ ...victim });
  alphaPrs[0] = { ...victim, weight: victim.weight - 5 };
  alpha.prs = alphaPrs;
  beta.prs = betaPrs;

  const histKeys = Object.keys(alpha.exerciseHistory);
  const alphaKeys = histKeys.slice(0, 64);
  const betaKeys = histKeys.slice(64);
  const sharedKey = alphaKeys[0];
  const sharedAlpha = alpha.exerciseHistory[sharedKey];
  const betaHist = {};
  for (const k of betaKeys) betaHist[k] = alpha.exerciseHistory[k];
  betaHist[sharedKey] = { ...sharedAlpha, sessions: sharedAlpha.sessions + 5, maxWeight: Math.max(0, (sharedAlpha.maxWeight || 0) - 10) };
  const alphaHist = {};
  for (const k of alphaKeys) alphaHist[k] = alpha.exerciseHistory[k];
  alpha.exerciseHistory = alphaHist;
  beta.exerciseHistory = betaHist;
  all.accounts['beta'] = beta;
  writeStores(dir, all);
  seedV1Flag(dir, [{ username: 'Beta', completed: 26, prs: betaPrs.length, exerciseHistory: Object.keys(betaHist).length }]);

  ({ proc, base } = await boot(18833, dir));
  sum = await summary(base);
  check('C: exactly ONE account remains', sum.accounts.length === 1, JSON.stringify(sum.accounts.map(x => x.username)));
  const surv = sum.accounts[0] || {};
  check('C: survivor is Alpha (50 completed beat 26)', surv.username === 'Alpha' && surv.claimOwner === true, JSON.stringify(surv));
  check('C: union counts exact — 75 sessions / 1,373 sets / 128 exercises / all PRs',
    surv.workoutsCompleted === 75 && surv.setsLogged === 1373 && surv.exercisesInHistory === 128 && surv.prs === PR_COUNT,
    `completed=${surv.workoutsCompleted}, sets=${surv.setsLogged}, ex=${surv.exercisesInHistory}, prs=${surv.prs} vs ${PR_COUNT}`);
  const m = sum.merge || {};
  check('C: merge report — 25 workouts added, exactly one conflict, survivor\'s fuller version kept',
    !!m.merged && m.merged.workoutsAdded === 25 && m.merged.workoutConflicts.length === 1 && m.merged.workoutConflicts[0].kept === 'survivor',
    JSON.stringify(m.merged && { added: m.merged.workoutsAdded, conflicts: m.merged.workoutConflicts }));
  check('C: merge report — the understated PR was upgraded from the donor',
    !!m.merged && m.merged.prsUpgraded.includes(victim.exercise), JSON.stringify(m.merged && m.merged.prsUpgraded));
  const mergedStore = readStores(dir).accounts['alpha'];
  const mergedPr = (mergedStore.prs || []).find(p => p.exercise === victim.exercise);
  check('C: the merged PR carries the TRUE weight', !!mergedPr && mergedPr.weight === victim.weight,
    `weight=${mergedPr && mergedPr.weight} vs ${victim.weight}`);
  const mergedHist = (mergedStore.exerciseHistory || {})[sharedKey];
  check('C: shared history entry — donor\'s larger session count, survivor\'s best-ever weight',
    !!mergedHist && mergedHist.sessions === sharedAlpha.sessions + 5 && mergedHist.maxWeight === sharedAlpha.maxWeight,
    JSON.stringify(mergedHist));
  const a2 = client(base);
  const login = await a2('POST', '/api/auth/login', { username: 'Alpha', password: 'alpha-pass-111' });
  const bb = login.status === 200 ? (await a2('GET', '/api/bootstrap')).json : null;
  check('C: survivor signs in with its own password — 75 sessions in the logbook',
    login.status === 200 && !!bb && bb.workouts.filter(w => w.status === 'completed').length === 75, `login=${login.status}`);
  const ghost = await client(base)('POST', '/api/auth/login', { username: 'Beta', password: 'beta-pass-1111' });
  check('C: the merged-away account can no longer sign in', ghost.status === 401, `status ${ghost.status}`);

  // v2 reset on the merged survivor: wrong code burns nothing,
  // right code renames and the union rides along.
  const anon = client(base);
  const wrong = await anon('POST', '/api/auth/claim-reset-v2', { code: 'WRONG-CODE-2', username: 'AlphaNew', password: 'alpha-new-pass-1' });
  check('C: v2 reset — wrong code refused, nothing burned',
    wrong.status === 401 && !existsSync(join(dir, 'claim-reset-used-v2.json')), `status ${wrong.status}`);
  const resetter = client(base);
  const done = await resetter('POST', '/api/auth/claim-reset-v2', { code: V2_CODE, username: 'AlphaNew', password: 'alpha-new-pass-1' });
  const rb = done.status === 200 ? (await resetter('GET', '/api/bootstrap')).json : null;
  check('C: v2 reset renames the survivor — the union rides along (75 sessions)',
    done.status === 200 && !!rb && rb.workouts.filter(w => w.status === 'completed').length === 75 && rb.username === 'AlphaNew',
    `status ${done.status}`);
  const flagBytes = readFileSync(join(dir, 'merge-v2.json'), 'utf8');
  proc.kill(); await sleep(300);

  ({ proc, base } = await boot(18835, dir));
  sum = await summary(base);
  check('C: second boot — still one account (AlphaNew), union intact',
    sum.accounts.length === 1 && sum.accounts[0].username === 'AlphaNew' && sum.accounts[0].workoutsCompleted === 75 && sum.accounts[0].setsLogged === 1373,
    JSON.stringify(sum.accounts.map(x => [x.username, x.workoutsCompleted, x.setsLogged])));
  check('C: second boot — merge report byte-identical (nothing re-ran)',
    readFileSync(join(dir, 'merge-v2.json'), 'utf8') === flagBytes);
  const stillIn = await client(base)('POST', '/api/auth/login', { username: 'AlphaNew', password: 'alpha-new-pass-1' });
  check('C: the reset credentials still sign in after a restart', stillIn.status === 200, `status ${stillIn.status}`);
  proc.kill(); await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nmerge-v2-verify: ${pass} passed, ${fail} failed`);
if (failures.length) console.log('failures:', failures.join(' · '));
process.exit(fail ? 1 : 0);
