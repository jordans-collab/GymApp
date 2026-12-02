/* Data-summary + owner admin console verification (Dec 2).
 *
 * Jordan, signed in after the merge, still saw an empty History,
 * and the merge's own report sits behind the IMPORT_SECRET door.
 * These surfaces answer from inside the athlete's own session:
 *
 *   GET /api/me/data-summary — the signed-in account's OWN
 *     server-side counts (completed workouts, set rows, exercise
 *     history, PRs, program name, claim flag) plus the merge
 *     report summary. Session-auth only; never another account's
 *     numbers.
 *   GET /api/admin/console — owner-only (the Gravl claim holder,
 *     i.e. the merge survivor): every account with the same
 *     counts, stray stores, and the merge report. Non-owners get
 *     403, and bootstrap's isOwner flag keeps the Admin nav item
 *     off their screen entirely.
 *
 * Scenarios:
 *   D) a post-merge-shaped volume: the survivor holds the full
 *      Gravl import (75 / 1,373 / 128), a merge report is on file,
 *      and a second account exists (created after the merge). The
 *      readout tells each account its own truth; the console
 *      agrees with /api/admin/accounts-summary to the digit.
 *   E) the real merge, end to end (history on the NON-claim
 *      account): after the boot merge, the survivor's bootstrap —
 *      the exact payload the History tab lists — carries all 75
 *      completed sessions, and the readout + console agree.
 *
 * Self-contained: scratch DATA_DIRs, scratch ports, the real
 * Gravl CSV. Run: node tests/data-summary-verify.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CSV = join(ROOT, 'gravl-injection', 'gravl-workouts-2026-12-01.csv');
const V1_HASH = createHash('sha256').update('RESET-TEST-99', 'utf8').digest('hex');
const V2_HASH = createHash('sha256').update('MERGE-TEST-77', 'utf8').digest('hex');
let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function tmp(tag) { return mkdtempSync(join(tmpdir(), `ds-${tag}-`)); }

const spawnedProcs = [];
process.on('exit', () => { for (const p of spawnedProcs) { try { p.kill(); } catch { /* already gone */ } } });
async function boot(port, dir, env = {}) {
  const proc = spawn('node', ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), DATA_DIR: dir,
      MODEL_API_KEY: '', META_MODEL_API_BASE: '', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '',
      IMPORT_SECRET: 'ds-secret', CLAIM_RESET_CODE_HASH: V1_HASH, CLAIM_RESET_CODE_HASH_V2: V2_HASH,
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
const SECRET = { 'x-import-secret': 'ds-secret' };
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
const seedV1Flag = (dir) => writeFileSync(join(dir, 'consolidation-v1.json'), JSON.stringify({
  at: '2026-12-02T12:01:26.000Z', survivor: 'Jordan', merged: [], deleted: [{ username: 'merlin-proof' }], aborted: [],
}, null, 2));

/* ============ D) readout + console on a post-merge volume ============ */
{
  console.log('\nD) data-summary + admin console — post-merge-shaped volume');
  const dir = tmp('d');
  copyFileSync(CSV, join(dir, 'gravl.csv'));
  let { proc, base } = await boot(18851, dir);
  const owner = client(base);
  await owner('POST', '/api/auth/signup', { username: 'Jordan', password: 'owner-pass-111' });
  const guest = client(base);
  await guest('POST', '/api/auth/signup', { username: 'Guest', password: 'guest-pass-111' });
  await guest('POST', '/api/onboarding', OB);
  const sum0 = await summary(base);
  const jordanRow = (sum0.accounts || []).find(a => a.username === 'Jordan') || {};
  const PRS = jordanRow.prs;
  check('D setup: owner holds the Gravl import (75/1373/128)',
    jordanRow.workoutsCompleted === 75 && jordanRow.setsLogged === 1373 && jordanRow.exercisesInHistory === 128 && PRS > 10,
    JSON.stringify(jordanRow));
  proc.kill(); await sleep(300);

  // The post-merge shape: v1 + v2 reports on file (the merge ran on
  // an earlier boot and disarmed itself); the second account was
  // created afterwards and is NOT the merge's business anymore.
  seedV1Flag(dir);
  writeFileSync(join(dir, 'merge-v2.json'), JSON.stringify({
    at: '2026-12-02T13:01:49.000Z', survivor: 'Jordan',
    before: [
      { username: 'Jordan', claimOwner: true, workoutsTotal: 75, completed: 75, sets: 1373, exerciseHistory: 128, prs: PRS, hasProgram: true, hasProfile: true },
      { username: 'JordanSouth', claimOwner: false, workoutsTotal: 0, completed: 0, sets: 0, exerciseHistory: 0, prs: 0, hasProgram: true, hasProfile: true },
    ],
    straySources: [],
    merged: {
      workoutsAdded: 0, workoutsRenumbered: [],
      workoutConflicts: [{ session: '3|2026-09-14|Push Day', from: 'account "JordanSouth"', kept: 'survivor', keptSets: 12, droppedSets: 4 }],
      prsAdded: 0, prsUpgraded: [], exerciseHistoryAdded: 0, exerciseHistoryMerged: 0,
      profileFields: [], programsAdoptedFrom: [],
    },
    notMerged: [], deleted: ['JordanSouth'], claimMoved: null,
    after: { username: 'Jordan', workoutsTotal: 75, completed: 75, sets: 1373, exerciseHistory: 128, prs: PRS, hasProgram: true, hasProfile: true },
    nothingToMerge: false,
  }, null, 2));

  ({ proc, base } = await boot(18853, dir));

  const anonSummary = await raw(base, 'GET', '/api/me/data-summary');
  check('D: data-summary refuses signed-out (401)', anonSummary.status === 401, `status ${anonSummary.status}`);
  const anonConsole = await raw(base, 'GET', '/api/admin/console');
  check('D: admin console refuses signed-out (401)', anonConsole.status === 401, `status ${anonConsole.status}`);

  const g = client(base);
  await g('POST', '/api/auth/login', { username: 'Guest', password: 'guest-pass-111' });
  const gBoot = (await g('GET', '/api/bootstrap')).json || {};
  check('D: non-owner bootstrap does NOT flag the Admin nav (isOwner false)', gBoot.isOwner === false, `isOwner=${gBoot.isOwner}`);
  const gds = await g('GET', '/api/me/data-summary');
  check('D: non-owner data-summary returns its OWN counts (0 completed, no history)',
    gds.status === 200 && gds.json.username === 'Guest' && gds.json.claimOwner === false
    && gds.json.workoutsCompleted === 0 && gds.json.setsLogged === 0 && gds.json.exercisesInHistory === 0 && gds.json.prs === 0,
    JSON.stringify(gds.json));
  check('D: non-owner data-summary never leaks the owner\'s numbers',
    !!gds.json && gds.json.workoutsCompleted !== 75 && gds.json.setsLogged !== 1373);
  const gConsole = await g('GET', '/api/admin/console');
  check('D: admin console refuses a non-owner session (403)', gConsole.status === 403, `status ${gConsole.status}`);

  const o = client(base);
  await o('POST', '/api/auth/login', { username: 'Jordan', password: 'owner-pass-111' });
  const oBoot = (await o('GET', '/api/bootstrap')).json || {};
  check('D: owner bootstrap flags the Admin nav (isOwner true)', oBoot.isOwner === true, `isOwner=${oBoot.isOwner}`);
  const ods = await o('GET', '/api/me/data-summary');
  check('D: owner data-summary — 75 workouts / 1,373 sets / 128 exercises',
    ods.status === 200 && ods.json.workoutsCompleted === 75 && ods.json.setsLogged === 1373 && ods.json.exercisesInHistory === 128,
    JSON.stringify(ods.json));
  check('D: owner data-summary — claim flag, PR count, program name agree with bootstrap',
    ods.json.claimOwner === true && ods.json.prs === PRS && !!oBoot.program && ods.json.programName === oBoot.program.name,
    `prs=${ods.json.prs} vs ${PRS}; program=${ods.json.programName} vs ${oBoot.program && oBoot.program.name}`);
  check('D: owner data-summary carries the merge report (survivor, deleted, after, conflicts)',
    !!ods.json.merge && ods.json.merge.survivor === 'Jordan'
    && JSON.stringify(ods.json.merge.deleted) === JSON.stringify(['JordanSouth'])
    && !!ods.json.merge.after && ods.json.merge.after.completed === 75 && ods.json.merge.after.sets === 1373
    && ods.json.merge.conflictsResolved === 1 && ods.json.merge.before.length === 2,
    JSON.stringify(ods.json.merge));

  const oc = await o('GET', '/api/admin/console');
  check('D: owner console loads (200) with both accounts',
    oc.status === 200 && !!oc.json && oc.json.accounts.length === 2, `status ${oc.status}`);
  const cJordan = (oc.json.accounts || []).find(a => a.username === 'Jordan') || {};
  const cGuest = (oc.json.accounts || []).find(a => a.username === 'Guest') || {};
  check('D: console marks the owner current + claim owner, the guest neither',
    cJordan.current === true && cJordan.claimOwner === true && cGuest.current === false && cGuest.claimOwner === false,
    JSON.stringify(oc.json.accounts));
  check('D: console counts for the owner MATCH the data-summary exactly',
    cJordan.workoutsCompleted === ods.json.workoutsCompleted && cJordan.setsLogged === ods.json.setsLogged
    && cJordan.exercisesInHistory === ods.json.exercisesInHistory && cJordan.prs === ods.json.prs,
    `console=${JSON.stringify(cJordan)} summary=${JSON.stringify(ods.json)}`);
  const sum1 = await summary(base);
  const sJordan = (sum1.accounts || []).find(a => a.username === 'Jordan') || {};
  check('D: console counts MATCH /api/admin/accounts-summary to the digit',
    cJordan.workoutsCompleted === sJordan.workoutsCompleted && cJordan.setsLogged === sJordan.setsLogged
    && cJordan.exercisesInHistory === sJordan.exercisesInHistory && cJordan.prs === sJordan.prs,
    `console=${JSON.stringify(cJordan)} accounts-summary=${JSON.stringify(sJordan)}`);
  check('D: console carries the merge + consolidation reports',
    !!oc.json.merge && oc.json.merge.survivor === 'Jordan' && !!oc.json.consolidation
    && JSON.stringify(oc.json.consolidation.deleted) === JSON.stringify(['merlin-proof']),
    JSON.stringify({ merge: !!oc.json.merge, cons: oc.json.consolidation }));

  const bundle = await (await fetch(`${base}/app.js`)).text();
  check('D: served client carries the readout + console wiring',
    bundle.includes('/api/me/data-summary') && bundle.includes('/api/admin/console')
    && bundle.includes('On the server for this account') && bundle.includes('Accounts merged into this one')
    && bundle.includes('isOwner') && bundle.includes('adminTab'),
    `bundle ${bundle.length} bytes`);
  proc.kill(); await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}

/* ============ E) the real merge — merged sessions reach History ============ */
{
  console.log('\nE) data-summary + console after the real boot merge (history on the non-claim account)');
  const dir = tmp('e');
  copyFileSync(CSV, join(dir, 'gravl.csv'));
  let { proc, base } = await boot(18855, dir);
  const first = client(base);
  await first('POST', '/api/auth/signup', { username: 'ClaimHolder', password: 'first-pass-111' });
  const second = client(base);
  await second('POST', '/api/auth/signup', { username: 'HistoryReal', password: 'second-pass-111' });
  proc.kill(); await sleep(300);

  const all = readStores(dir);
  const historyStore = all.accounts['claimholder'];
  all.accounts['claimholder'] = all.accounts['historyreal'] || emptyStore();
  all.accounts['historyreal'] = historyStore;
  writeStores(dir, all);
  seedV1Flag(dir);

  ({ proc, base } = await boot(18857, dir));
  const real = client(base);
  const login = await real('POST', '/api/auth/login', { username: 'HistoryReal', password: 'second-pass-111' });
  const b = login.status === 200 ? (await real('GET', '/api/bootstrap')).json : null;
  check('E: survivor bootstrap — the History list payload — carries all 75 completed sessions',
    login.status === 200 && !!b && b.workouts.filter(w => w.status === 'completed').length === 75,
    `login=${login.status}, completed=${b && b.workouts ? b.workouts.filter(w => w.status === 'completed').length : '?'}`);
  check('E: survivor bootstrap flags the owner (isOwner true)', !!b && b.isOwner === true, `isOwner=${b && b.isOwner}`);
  const ds = await real('GET', '/api/me/data-summary');
  check('E: survivor data-summary agrees with bootstrap (75 / 1,373 / 128, claim held)',
    ds.status === 200 && ds.json.workoutsCompleted === 75 && ds.json.setsLogged === 1373
    && ds.json.exercisesInHistory === 128 && ds.json.claimOwner === true,
    JSON.stringify(ds.json));
  check('E: data-summary merge block names the survivor, the deleted account, exact after-counts',
    !!ds.json.merge && ds.json.merge.survivor === 'HistoryReal'
    && JSON.stringify(ds.json.merge.deleted) === JSON.stringify(['ClaimHolder'])
    && !!ds.json.merge.after && ds.json.merge.after.completed === 75 && ds.json.merge.after.sets === 1373,
    JSON.stringify(ds.json.merge));
  const oc = await real('GET', '/api/admin/console');
  check('E: console shows exactly ONE account — the survivor, current',
    oc.status === 200 && oc.json.accounts.length === 1 && oc.json.accounts[0].username === 'HistoryReal'
    && oc.json.accounts[0].current === true && oc.json.accounts[0].workoutsCompleted === 75,
    JSON.stringify(oc.json && oc.json.accounts));
  const ghost = await client(base)('POST', '/api/auth/login', { username: 'ClaimHolder', password: 'first-pass-111' });
  check('E: the merged-away account can no longer sign in', ghost.status === 401, `status ${ghost.status}`);
  proc.kill(); await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\ndata-summary-verify: ${pass} passed, ${fail} failed`);
if (failures.length) { console.log('failures:', failures.join(' | ')); process.exit(1); }
