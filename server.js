'use strict';
/*
 * Workout — Jordan's standalone workout app (Gravl replacement).
 *
 * A faithful port of the workout-app Space (client/src/App.tsx +
 * server/src/actions.ts) to a small Express app, following the
 * investing-game app's pattern: JSON files in DATA_DIR, scrypt password
 * auth, httpOnly cookie sessions, generated PWA icons.
 *
 * Multi-user: anyone with the link can create their own account
 * (username + password, scrypt hash + salt in DATA_DIR/users.json) and
 * gets a fully private data space (DATA_DIR/stores.json, one store per
 * account). The Gravl data imported before accounts existed sits in an
 * unclaimed "pool" store; the FIRST account to sign up claims it
 * atomically. Every later sign-up starts fresh with onboarding.
 *
 * The AI engine lives in ai.js. Without a model key on the server it
 * answers from built-in templates/rules and says so — see ai.js and the
 * README for exactly which features are live vs pending a key.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const ai = require('./ai');
const nutrition = require('./nutrition');
const { parseGravlCsv } = require('./gravl-csv');

const app = express();
/* Railway (and any reverse proxy) connects to the container over the
 * public port and forwards the client IP in X-Forwarded-For. Trust
 * exactly one hop so req.ip and req.secure are the visitor, not the
 * proxy — login rate limits and the Secure cookie depend on it. */
app.set('trust proxy', 1);
app.disable('x-powered-by');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const IMPORT_SECRET = process.env.IMPORT_SECRET || '';

/* Railway's crash mail is what you get when this process exits
 * non-zero. Two ways that was happening:
 *   1. The start command was `npm start`. npm is PID 1, does not
 *      handle SIGTERM, and exits 143 when Railway stops or replaces
 *      a deployment — every redeploy looked like a crash. The
 *      process itself also had no SIGTERM handler, so `node server.js`
 *      alone still exits 143. The handler at the bottom exits 0.
 *   2. Express 4 does not catch a rejection from an async route.
 *      Node then kills the process. A model program whose days had
 *      no exercises array threw inside installProgram and took the
 *      whole server down (reproduced). asyncRoute forwards those
 *      failures to the error handler instead. */
function asyncRoute(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
function resolvePort() {
  const raw = process.env.PORT;
  if (raw === undefined || String(raw).trim() === '') return 3000;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    console.error(`PORT must be an integer from 0 to 65535 (got ${JSON.stringify(raw)}). Railway sets PORT itself — remove any non-numeric PORT variable.`);
    process.exit(1);
  }
  return n;
}
const PORT = resolvePort();
const HOST = '0.0.0.0';

const POOL = '__pool__'; // owner key for the unclaimed (pre-account) store
const SESSION_COOKIE = 'wo_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MIN_PASSWORD_LEN = 6;

app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');
  res.set('X-Frame-Options', 'DENY');
  next();
});
app.use((req, res, next) => {
  const tz = validTimeZone(req.get('x-timezone')) || validTimeZone(process.env.TZ) || 'UTC';
  tzStore.run(tz, next);
});
app.use(express.json({ limit: '2mb' }));

try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.accessSync(DATA_DIR, fs.constants.W_OK);
} catch (e) {
  console.error(`DATA_DIR ${DATA_DIR} is not writable (${e.message}). On Railway, add a volume and set DATA_DIR to that mount path (for example /data).`);
  process.exit(1);
}
if (!process.env.DATA_DIR) {
  console.warn('DATA_DIR is not set. Workouts will be stored next to the app, and Railway wipes that disk on every deploy. Mount a volume and set DATA_DIR to the mount path.');
}
const STORE_FILE = path.join(DATA_DIR, 'store.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

/* ---------- the store: one JSON file, the Space's tables as arrays ---- */
function emptyStore() {
  return {
    profile: null,          // { goal, experience, daysPerWeek, equipment[], limitations, sessionMinutes, createdAt, updatedAt }
    programs: [],           // { id, name, summary, rationale, weeklySplit, progressionRule, structureJson, isActive, source, createdAt }
    workouts: [],           // { id, programId, title, focus, dayLabel, status, exercisesJson, aiNote, scheduledFor, durationSec, bodyWeight, createdAt, completedAt }
    adjustments: [],        // { id, workoutId, nextWorkoutId, title, explanation, detailJson, source, createdAt }
    coachMessages: [],      // { id, role, content, suggestionJson, applied, createdAt }
    prs: [],                // { exercise, weight, reps, date } — from Gravl import
    exerciseHistory: {},    // name -> { sessions, lastDate, lastTopWeight, lastSets, maxWeight } — Gravl CSV import
    nextId: { program: 1, workout: 1, adjustment: 1, coachMessage: 1 },
  };
}
const STORES_FILE = path.join(DATA_DIR, 'stores.json');
const storeOwners = new WeakMap(); // store object -> owner key (POOL or a username key)
function loadAllStores() {
  let all = readJson(STORES_FILE, null);
  if (!all || typeof all !== 'object') {
    // Migrate the legacy single store.json: it becomes the unclaimed pool.
    const legacy = readJson(STORE_FILE, null);
    all = {
      pool: legacy && typeof legacy === 'object' ? Object.assign(emptyStore(), legacy) : emptyStore(),
      accounts: {},
    };
    writeJson(STORES_FILE, all);
  }
  if (!all.pool || typeof all.pool !== 'object') all.pool = emptyStore();
  if (!all.accounts || typeof all.accounts !== 'object') all.accounts = {};
  return all;
}
function loadStore(owner) {
  const all = loadAllStores();
  const raw = owner === POOL ? all.pool : all.accounts[owner];
  const s = Object.assign(emptyStore(), raw && typeof raw === 'object' ? raw : {});
  storeOwners.set(s, owner);
  seedGravlSettings(s);
  seedBeltDeadliftFix(s);
  return s;
}
function loadNutritionStore(owner) {
  const s = loadStore(owner);
  nutrition.ensureNutrition(s, ymdInZone(new Date(), currentTimeZone()));
  return s;
}
function saveStore(s) {
  const owner = storeOwners.get(s);
  if (!owner) throw new Error('saveStore: store has no owner (load it with loadStore(owner) first)');
  const all = loadAllStores();
  if (owner === POOL) all.pool = s; else all.accounts[owner] = s;
  writeJson(STORES_FILE, all);
}
function deleteAccountStore(owner) {
  const all = loadAllStores();
  delete all.accounts[owner];
  writeJson(STORES_FILE, all);
}
loadAllStores(); // trigger legacy migration at boot
if (!fs.existsSync(USERS_FILE)) writeJson(USERS_FILE, { users: {}, meta: { gravlClaimedBy: null } });
if (!fs.existsSync(SESSIONS_FILE)) writeJson(SESSIONS_FILE, {});

/* ---------- training settings (the Settings screen) --------------------
 * Beyond the onboarding basics, the profile carries the athlete's
 * training settings (Gravl-style): split, variety, set/rep schemes,
 * focused/excluded muscles, structure toggles, rest-timer preference.
 * Every one of them is fed to program generation (ai.js) and to the
 * coach's context — there are no decorative settings. effectiveProfile
 * merges a stored profile with the defaults so older profiles (and the
 * machine-derived Gravl one) always present the full field set. */
const SPLIT_OPTIONS = ['Auto', 'Push, Pull, Legs', 'Upper, Lower', 'Full Body', 'Body Part Split', 'Push, Pull, Legs, Upper, Lower', 'Custom'];
const VARIETY_OPTIONS = ['Consistent', 'Balanced', 'Varied'];
const REP_STYLE_OPTIONS = ['Standard', 'To failure', 'Tempo'];
const DELOAD_OPTIONS = ['None', 'Every 4 weeks', 'Every 6 weeks', 'Every 8 weeks'];
const MUSCLE_OPTIONS = ['Chest', 'Back', 'Shoulders', 'Biceps', 'Triceps', 'Quads', 'Hamstrings', 'Glutes', 'Calves', 'Core'];
/* Round-3 settings. Every one is wired to a behavior (see ai.js and
 * the client): units convert at the glass, training days place the
 * week's sessions, equipment access restricts generation, the rest
 * duration/auto-start drive the timer, warm-up sets become real
 * ramp sets, progression pace scales the rollover step, the cardio
 * finisher pre-adds to new workouts, the blocklist is enforced in
 * generation/coach/swaps, appearance drives the theme. */
const UNIT_OPTIONS = ['lb', 'kg'];
const ACCESS_OPTIONS = ['Full gym', 'Dumbbells + bodyweight', 'Home minimal'];
const PACE_OPTIONS = ['Conservative', 'Standard', 'Aggressive'];
const CARDIO_OPTIONS = ['Treadmill', 'Stationary Bike', 'Rowing Machine', 'Stair Climber', 'Elliptical'];
const APPEARANCE_OPTIONS = ['Auto', 'Light', 'Dark'];
const WEEKDAY_OPTIONS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const REST_SECONDS_OPTIONS = [60, 90, 120, 180];
/* Equipment access presets → the equipment tags generation may use.
 * ai.js resolves the identical mapping for its prompt; the server
 * injects the resolved tags onto the effective profile (below), so
 * exercise picking reads exactly one source. null = no restriction. */
const ACCESS_TAGS = {
  'Full gym': null,
  'Dumbbells + bodyweight': ['Dumbbells', 'Bench', 'Resistance bands'],
  'Home minimal': ['Dumbbells', 'Resistance bands'],
};
function cleanWeekdays(v) {
  if (!Array.isArray(v)) return null;
  if (v.some(d => !WEEKDAY_OPTIONS.includes(d))) return null;
  return WEEKDAY_OPTIONS.filter(d => v.includes(d)); // canonical order, deduped; [] = no pick
}
function cleanBlocked(v) {
  if (!Array.isArray(v) || v.length > 40) return null;
  const out = [];
  for (const raw of v) {
    if (typeof raw !== 'string') return null;
    const name = raw.trim().slice(0, 60);
    if (name && !out.some(n => n.toLowerCase() === name.toLowerCase())) out.push(name);
  }
  return out;
}
const WEEKDAY_NUM = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
function weekdayNums(p) {
  if (!p || !Array.isArray(p.trainingDays) || !p.trainingDays.length) return null;
  const nums = p.trainingDays.map(d => WEEKDAY_NUM[d]).filter(n => Number.isInteger(n));
  return nums.length ? nums : null;
}

function cleanSetsOptions(v) {
  if (!Array.isArray(v)) return null;
  const out = [...new Set(v.filter(n => Number.isInteger(n) && n >= 1 && n <= 8))];
  return out.length <= 5 ? out : null;
}
function cleanRepRanges(v) {
  if (!Array.isArray(v)) return null;
  const out = [...new Set(v
    .filter(s => typeof s === 'string')
    .map(s => s.replace(/\s+/g, ''))
    .filter(s => /^\d{1,3}-\d{1,3}$/.test(s) || /^\d{1,3}$/.test(s)))];
  return out.length <= 5 && out.length === v.length ? out : null;
}
function cleanMuscles(v) {
  if (!Array.isArray(v)) return null;
  const out = [...new Set(v.filter(m => MUSCLE_OPTIONS.includes(m)))];
  return out.length === v.length ? out : null;
}

function effectiveProfile(p) {
  if (!p) return null;
  const eff = {
    goal: p.goal || '', experience: p.experience || '',
    daysPerWeek: Number.isInteger(p.daysPerWeek) ? p.daysPerWeek : 3,
    equipment: Array.isArray(p.equipment) ? p.equipment : [],
    limitations: p.limitations || '',
    sessionMinutes: Number.isInteger(p.sessionMinutes) ? p.sessionMinutes : 60,
    split: SPLIT_OPTIONS.includes(p.split) ? p.split : 'Auto',
    splitCustom: typeof p.splitCustom === 'string' ? p.splitCustom.slice(0, 160) : '',
    variety: VARIETY_OPTIONS.includes(p.variety) ? p.variety : 'Consistent',
    setsOptions: cleanSetsOptions(p.setsOptions) || [],
    repRanges: cleanRepRanges(p.repRanges) || [],
    repStyle: REP_STYLE_OPTIONS.includes(p.repStyle) ? p.repStyle : 'Standard',
    deload: DELOAD_OPTIONS.includes(p.deload) ? p.deload : 'None',
    focusedMuscles: cleanMuscles(p.focusedMuscles) || [],
    excludedMuscles: cleanMuscles(p.excludedMuscles) || [],
    warmup: !!p.warmup, stretching: !!p.stretching, supersets: !!p.supersets,
    dropsets: !!p.dropsets, warmupSets: !!p.warmupSets,
    restTimer: p.restTimer !== false,
    restSeconds: REST_SECONDS_OPTIONS.includes(p.restSeconds) ? p.restSeconds : 90,
    restAutoStart: p.restAutoStart !== false,
    units: UNIT_OPTIONS.includes(p.units) ? p.units : 'lb',
    equipmentAccess: ACCESS_OPTIONS.includes(p.equipmentAccess) ? p.equipmentAccess : 'Full gym',
    trainingDays: cleanWeekdays(p.trainingDays) || [],
    progressionPace: PACE_OPTIONS.includes(p.progressionPace) ? p.progressionPace : 'Standard',
    cardioFinisher: CARDIO_OPTIONS.includes(p.cardioFinisher) ? p.cardioFinisher : '',
    cardioMinutes: Number.isInteger(p.cardioMinutes) ? Math.min(120, Math.max(5, p.cardioMinutes)) : 20,
    absFinisher: !!p.absFinisher,
    blockedExercises: cleanBlocked(p.blockedExercises) || [],
    appearance: APPEARANCE_OPTIONS.includes(p.appearance) ? p.appearance : 'Auto',
    source: p.source || 'onboarding',
    /* Deload weeks are counted from this date. Not a generation
     * input — generationSignature does not include it — so reading
     * it back never rebuilds a week by itself. */
    createdAt: typeof p.createdAt === 'string' ? p.createdAt : null,
  };
  /* The resolved access tags ride along (not a stored field): the
   * generator reads them instead of the raw equipment list when a
   * restricting preset is chosen. */
  eff.equipmentAccessTags = ACCESS_TAGS[eff.equipmentAccess];
  return eff;
}

/* Jordan's Gravl "Workout Settings" (from his Gravl screenshots,
 * 2026-12-01) are his real answers; the CSV-derived profile only
 * estimated them. Seed them once onto the imported profile — new
 * fields only, plus his stated experience/duration — and mark it so
 * it never runs twice. Focused/excluded muscle NAMES weren't visible
 * in the screenshots, so those stay for him to pick in Settings. */
const GRAVL_SETTINGS_SEED = {
  split: 'Push, Pull, Legs', variety: 'Consistent', sessionMinutes: 45,
  setsOptions: [3, 4, 5], repRanges: ['8-12', '12-15'], deload: 'None',
  warmup: false, stretching: false, supersets: true, dropsets: false,
  warmupSets: false, restTimer: true, focusedMuscles: [], excludedMuscles: [],
};
function seedGravlSettings(s) {
  const p = s.profile;
  if (!p || p.source !== 'gravl-csv' || p.settingsV2) return;
  Object.assign(p, GRAVL_SETTINGS_SEED);
  if (!p.experience) p.experience = 'Advanced — 3+ years';
  p.settingsV2 = true;
  try { saveStore(s); } catch { /* owner not wired yet (boot seed paths) — the in-memory copy still applies */ }
}

/* ---------- one-time correction: Belt Squat DEADLIFT, not squat -----
 * Jordan's new exercise (2026-12-01, form video) is the belt squat
 * DEADLIFT — a hip hinge on the belt squat machine — not the belt
 * squat (squat). The first seed that day appended a "Belt Squat" squat
 * entry to his Lower Body day; this correction removes that entry
 * everywhere it landed (program structure + planned sessions) and puts
 * the hinge in its place. His rotation already carried the movement
 * from Gravl ("Belt squat deadlift", verbatim), so that entry is
 * normalized to the hinge prescription below — title-cased name,
 * muscle 'Hamstrings' (the app's deadlift tag) — instead of adding a
 * second one. Same Gravl-import guard as every seed (profile source
 * 'gravl-csv', program source 'import'), marked on the program record
 * (beltDeadliftFixV2) so it runs exactly once; the squat seed is gone,
 * so the wrong movement can never be re-added. History, PRs, and
 * exercise history are never touched — completed sessions keep the
 * verbatim Gravl name. */
const BELT_DEADLIFT = {
  name: 'Belt Squat Deadlift', muscle: 'Hamstrings', sets: 4, reps: '6-10',
  targetWeight: '225 lb', restSeconds: 150,
  notes: 'Hinge at the hips, belt low on the pelvis, push the floor away, lock out with the glutes — load rides the hips, not the spine.',
};
const isBeltDeadlift = (e) => !!e && typeof e.name === 'string' && e.name.trim().toLowerCase() === 'belt squat deadlift';
function seedBeltDeadliftFix(s) {
  const p = s.profile;
  if (!p || p.source !== 'gravl-csv') return;
  const prog = activeProgram(s);
  if (!prog || prog.source !== 'import' || prog.beltDeadliftFixV2) return;
  const days = safeParse(prog.structureJson, []);
  const day = days.find(d => d && /lower|leg/i.test(d.title || ''))
    || days.find(d => d && Array.isArray(d.exercises) && d.exercises.some(e => e && e.name === 'Leg Extension'));
  if (!day || !Array.isArray(day.exercises)) return;
  // 1. The wrong movement goes: drop the seeded "Belt Squat" (squat).
  day.exercises = day.exercises.filter(e => !e || e.name !== 'Belt Squat');
  // 2. Exactly one Belt Squat Deadlift, carrying the hinge prescription.
  const first = day.exercises.find(isBeltDeadlift);
  if (first) {
    day.exercises = day.exercises.filter(e => e === first || !isBeltDeadlift(e));
    Object.assign(first, { ...BELT_DEADLIFT });
  } else {
    day.exercises.push({ ...BELT_DEADLIFT });
  }
  prog.structureJson = JSON.stringify(days);
  // 3. Same correction in this program's planned sessions: the squat
  // entry out everywhere; the Lower day's session gets the hinge in
  // logged form (fresh undone sets at the new prescription).
  for (const w of s.workouts) {
    if (w.programId !== prog.id || w.status !== 'planned') continue;
    let exs = safeParse(w.exercisesJson, []);
    exs = exs.filter(e => !e || e.name !== 'Belt Squat');
    if (w.dayLabel === day.label || w.title === day.title) {
      const logged = toLogged([{ ...BELT_DEADLIFT }])[0];
      const idx = exs.findIndex(isBeltDeadlift);
      if (idx >= 0) {
        exs = exs.filter((e, i) => i === idx || !isBeltDeadlift(e));
        exs[idx] = { ...exs[idx], ...logged };
      } else {
        exs.push(logged);
      }
    }
    w.exercisesJson = JSON.stringify(exs);
  }
  prog.beltDeadliftFixV2 = true;
  try { saveStore(s); } catch { /* owner not wired yet (boot seed paths) — the in-memory copy still applies */ }
}

function activeProgram(store) {
  const act = store.programs.filter(p => p.isActive);
  return act.length ? act[act.length - 1] : null;
}
/* Calendar dates follow the athlete's phone, not UTC. A US evening
 * session used to land on tomorrow's UTC date, so Today, streak, and
 * the planned week disagreed with the day on the gym clock. The
 * client sends its IANA zone on every API call; boot/import paths
 * with no request keep the process zone (UTC on Railway). */
const { AsyncLocalStorage } = require('async_hooks');
const tzStore = new AsyncLocalStorage();
function validTimeZone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 80) return '';
  try { Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date()); return tz; }
  catch { return ''; }
}
function currentTimeZone() {
  return tzStore.getStore() || validTimeZone(process.env.TZ) || 'UTC';
}
function ymdInZone(date, tz) {
  const zone = validTimeZone(tz) || currentTimeZone();
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}
function datePlus(days) {
  const today = ymdInZone(new Date(), currentTimeZone());
  const [y, m, d] = today.split('-').map(Number);
  const noonUtc = new Date(Date.UTC(y, m - 1, d + Number(days || 0), 12));
  return noonUtc.toISOString().slice(0, 10);
}
function safeParse(raw, fallback) {
  try { return JSON.parse(raw); } catch { return fallback; }
}

/* ---------- shared workout helpers (ported from actions.ts) ----------- */
function toLogged(planned) {
  /* A model (or a hand-built import) that omits `exercises` or
   * `sets` used to throw here — `planned.map` or Array.from(NaN) —
   * and because the caller is an async route, that rejection killed
   * the process. Missing pieces become a safe empty/default instead. */
  if (!Array.isArray(planned)) return [];
  return planned.filter(ex => ex && typeof ex.name === 'string' && ex.name.trim()).map(ex => {
    const count = Number(ex.sets);
    const n = Number.isFinite(count) ? Math.min(12, Math.max(1, Math.round(count))) : 3;
    return {
      name: String(ex.name).trim(),
      muscle: String(ex.muscle || ''),
      notes: String(ex.notes || ''),
      restSeconds: Number.isFinite(ex.restSeconds) ? ex.restSeconds : 90,
      sets: Array.from({ length: n }, () => ({
        reps: String(ex.reps ?? '8-12'),
        targetWeight: String(ex.targetWeight ?? 'RPE 7'),
        actualReps: null,
        actualWeight: null,
        done: false,
      })),
    };
  });
}

/* Deload (Workout Settings) is a real week, not a sentence in the
 * progression rule. "Every N weeks" means week N, 2N, 3N… counted
 * from the day the profile was created. In that week each new
 * session is built with about half the work sets and loads about
 * 40% lighter (numeric "NNN lb" targets only — effort cues stay). */
const DELOAD_EVERY = { 'Every 4 weeks': 4, 'Every 6 weeks': 6, 'Every 8 weeks': 8 };
function isDeloadDate(profile, isoDay) {
  const n = profile ? DELOAD_EVERY[profile.deload] : 0;
  if (!n || typeof isoDay !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(isoDay)) return false;
  const created = profile.createdAt ? String(profile.createdAt).slice(0, 10) : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(created)) return false;
  const days = Math.round((Date.parse(`${isoDay}T12:00:00Z`) - Date.parse(`${created}T12:00:00Z`)) / 86400000);
  if (!Number.isFinite(days) || days < 0) return false;
  const week = Math.floor(days / 7) + 1;
  return week % n === 0;
}
function lightenTarget(t) {
  const m = String(t || '').match(/^(\d+(?:\.\d+)?)\s*lb$/i);
  if (!m) return String(t || '');
  return `${Math.round(parseFloat(m[1]) * 0.6 * 10) / 10} lb`;
}
function applyDeloadLogged(logged) {
  const note = 'Deload week: about half the sets, loads about 40% lighter.';
  for (const ex of logged) {
    if (!ex || ex.muscle === 'Cardio' || ex.muscle === 'Warm-up' || ex.muscle === 'Cool-down') continue;
    if (Array.isArray(ex.sets) && ex.sets.length > 1) {
      ex.sets = ex.sets.slice(0, Math.max(1, Math.ceil(ex.sets.length / 2)));
    }
    for (const s of ex.sets || []) {
      if (s && typeof s.targetWeight === 'string') s.targetWeight = lightenTarget(s.targetWeight);
    }
    ex.notes = ex.notes ? `${ex.notes} ${note}` : note;
  }
}

function createWeekWorkouts(store, programId, gen, startOffset, opts = {}) {
  /* The update loop, made structural: when a week is built on top of
   * logged history (program installs, and the fresh week cloned when
   * the current one runs out), every exercise the athlete has
   * performed before starts from what they actually did last time —
   * progressed by the same bump/ease/hold rule the adaptation uses —
   * instead of the program's original targets. Without this, a
   * completed workout only ever nudged the NEXT day in line and the
   * progression evaporated when the week rolled over. Imports pass
   * no flag: their week is the athlete's real rotation, verbatim. */
  const hist = opts.seedFromHistory ? computeExerciseHistory(store) : null;
  if (!gen || !Array.isArray(gen.days) || !gen.days.length) return [];
  const n = gen.days.length;
  const ids = [];
  /* Training days (Settings): when the athlete picked their weekdays,
   * sessions land on those days — the first on the first chosen day
   * on/after the start offset, the rest in order across the week.
   * Without a pick, the classic even spread below stays. */
  const dayOffsets = [];
  if (Array.isArray(opts.weekdays) && opts.weekdays.length) {
    const base = new Date(); base.setDate(base.getDate() + startOffset);
    const chosen = [...new Set(opts.weekdays)].sort((a, b) => a - b);
    let cursor = 0;
    for (let i = 0; i < n; i++) {
      let add = i === 0 ? 0 : 1;
      while (!chosen.includes((base.getDay() + cursor + add) % 7)) add++;
      cursor += add;
      dayOffsets.push(cursor);
    }
  }
  for (let i = 0; i < n; i++) {
    const day = gen.days[i] || { title: `Day ${i + 1}`, focus: '', label: `Day ${i + 1}`, exercises: [] };
    const offset = startOffset + (dayOffsets.length ? dayOffsets[i] : (n <= 1 ? i * 2 : Math.round((i * 6) / Math.max(1, n - 1))));
    const logged = toLogged(day && day.exercises);
    if (hist) {
      for (const ex of logged) {
        const target = ai.progressedTargetFor({ reps: ex.sets[0] ? ex.sets[0].reps : '', muscle: ex.muscle }, hist[ex.name], opts.pace);
        if (target) for (const s of ex.sets) s.targetWeight = target;
      }
    }
    const scheduledFor = datePlus(offset);
    const deload = !!(opts.profile && isDeloadDate(opts.profile, scheduledFor));
    if (deload) applyDeloadLogged(logged);
    /* Warm-up sets (Settings) become real logged sets: the day's
     * first big lift gets its two ramp sets in front of the work
     * sets, flagged so History labels them. Runs AFTER the history
     * seeding above, so the ramp percentages come off the seeded
     * target. Imports pass no profile: their week stays verbatim. */
    if (opts.profile && opts.profile.warmupSets) {
      const first = logged.find(e => e.muscle !== 'Cardio' && e.muscle !== 'Warm-up' && e.muscle !== 'Cool-down');
      if (first && first.sets.length) {
        const wu = ai.warmupSetsFor({ reps: first.sets[0].reps, targetWeight: first.sets[0].targetWeight });
        if (wu.length) {
          first.sets = [
            ...wu.map(s => ({ reps: s.reps, targetWeight: s.targetWeight, actualReps: null, actualWeight: null, done: false, setType: 'Warm-up' })),
            ...first.sets,
          ];
        }
      }
    }
    const w = {
      id: store.nextId.workout++,
      programId,
      title: day.title,
      focus: day.focus,
      dayLabel: day.label,
      status: 'planned',
      exercisesJson: JSON.stringify(logged),
      aiNote: '',
      scheduledFor,
      deload,
      durationSec: null,
      bodyWeight: null, // the athlete's body weight that day (lb) — entered from any exercise card
      createdAt: new Date().toISOString(),
      completedAt: null,
    };
    store.workouts.push(w);
    ids.push(w.id);
  }
  return ids;
}

function perfSummary(workout) {
  const exs = safeParse(workout.exercisesJson, []);
  return exs
    .map(ex => {
      const sets = ex.sets ?? [];
      const done = sets.filter(s => s.done);
      const detail = sets
        .map((s, i) => `set ${i + 1}: target ${s.reps} @ ${s.targetWeight}${s.done ? ` → did ${s.actualReps ?? '?'} reps @ ${s.actualWeight ?? '?'} lb` : ' → NOT completed'}`)
        .join('; ');
      return `${ex.name} (${done.length}/${sets.length} sets done): ${detail}`;
    })
    .join('\n');
}

function perfByExercise(workout) {
  const out = {};
  for (const ex of safeParse(workout.exercisesJson, [])) {
    const sets = ex.sets ?? [];
    const doneSets = sets.filter(s => s.done);
    const reps = doneSets.map(s => s.actualReps).filter(v => typeof v === 'number');
    out[ex.name] = {
      totalSets: sets.length,
      doneSets: doneSets.length,
      minReps: reps.length ? Math.min(...reps) : null,
    };
  }
  return out;
}

/* Per-exercise history folded from EVERY completed workout in the
 * store (same shape the Gravl import stores in store.exerciseHistory),
 * merged with the stored exerciseHistory for any exercise that has no
 * session record. This is the full-history source generation and the
 * coach read — never a recent slice. */
function computeExerciseHistory(store) {
  const out = {};
  const done = store.workouts
    .filter(w => w.status === 'completed')
    .slice()
    .sort((a, b) => String(a.completedAt || a.createdAt || '').localeCompare(String(b.completedAt || b.createdAt || '')));
  for (const w of done) {
    const date = String(w.completedAt || w.createdAt || '').slice(0, 10);
    for (const ex of safeParse(w.exercisesJson, [])) {
      const allSets = ex.sets ?? [];
      const sets = allSets.filter(s => s.done);
      if (!sets.length) continue;
      const top = sets.reduce((m, s) => Math.max(m, s.actualWeight || 0), 0);
      const e = out[ex.name] || (out[ex.name] = { sessions: 0, lastDate: '', lastTopWeight: 0, lastSets: [], maxWeight: 0 });
      e.sessions++;
      if (top > e.maxWeight) e.maxWeight = top;
      if (date >= e.lastDate) {
        e.lastDate = date;
        e.lastTopWeight = top;
        e.lastSets = sets.map(s => ({ reps: s.actualReps, weight: s.actualWeight, setType: s.setType }));
        // What the progression rule needs to judge the last session:
        // how many sets existed, how many were done, and the lowest
        // rep count among the done sets.
        const reps = sets.map(s => s.actualReps).filter(v => typeof v === 'number');
        e.lastTotalSets = allSets.length;
        e.lastDoneSets = sets.length;
        e.lastMinReps = reps.length ? Math.min(...reps) : null;
      }
    }
  }
  for (const [name, e] of Object.entries(store.exerciseHistory || {})) {
    if (!out[name] && e && e.sessions > 0) out[name] = e;
  }
  return out;
}

/* One line per exercise ever logged: sessions, last performance
 * (date, top weight), best ever. Newest first. The line used to
 * spell out every set of the last session ("sets: 8 @ 225, 8 @ 230,
 * …") — that detail, plus per-set prose for the recent sessions,
 * is what bloated generation prompts to ~26k chars and fed the
 * multi-minute builds. The compact line keeps EVERY exercise in
 * the digest (the coach answers "what did I bench last time" from
 * it, and generation seeds starting weights from it) at roughly
 * half the characters. */
function exerciseDigestText(store) {
  const hist = computeExerciseHistory(store);
  const rows = Object.entries(hist)
    .filter(([, e]) => e && e.sessions > 0)
    .sort((a, b) => String(b[1].lastDate || '').localeCompare(String(a[1].lastDate || '')));
  if (!rows.length) return '';
  return rows.map(([name, e]) =>
    `${name} — ${e.sessions} session${e.sessions === 1 ? '' : 's'} · last ${e.lastDate || '?'}: top ${e.lastTopWeight || 0} lb · best ever ${e.maxWeight || 0} lb`
  ).join('\n');
}

/* A completed session in one breath per exercise — sets done/total
 * and the top weight. The per-set prose this replaces ran to
 * thousands of characters per session in the generation prompt. */
function compactSessionText(w) {
  const per = safeParse(w.exercisesJson, []).map(ex => {
    const sets = ex.sets ?? [];
    const done = sets.filter(s => s.done);
    const top = done.reduce((m, s) => Math.max(m, s.actualWeight || 0), 0);
    return `${ex.name} ${done.length}/${sets.length} sets${top ? `, top ${top} lb` : ''}`;
  }).join('; ');
  return `${w.title} (${String(w.completedAt || '').slice(0, 10)}): ${per}`;
}

/* The history context handed to program generation: the most recent
 * sessions in brief, then the per-exercise digest (capped), then the
 * PR list. */
function historyContextText(store) {
  const recent = store.workouts.filter(w => w.status === 'completed').slice(-3).reverse();
  const parts = [recent.length
    ? recent.map(compactSessionText).join('\n')
    : 'No completed workouts yet.'];
  const digest = exerciseDigestText(store);
  if (digest) parts.push(`FULL PER-EXERCISE HISTORY (every exercise ever logged — last performance and best ever):\n${digest}`);
  const prs = store.prs || [];
  if (prs.length) parts.push(`PERSONAL RECORDS: ${prs.map(p => `${p.exercise} ${p.weight} lb${p.reps ? ` × ${p.reps}` : ''}`).join('; ')}`);
  return parts.join('\n\n');
}

/* The history payload for ai.generateProgram: the context text plus
 * the structured per-exercise history the fallback generator seeds
 * starting weights from. */
function generationHistory(store) {
  return {
    historyText: historyContextText(store),
    history: { exerciseHistory: computeExerciseHistory(store), prs: store.prs || [] },
  };
}

function programOut(p) {
  if (!p) return null;
  return {
    id: p.id, name: p.name, summary: p.summary, rationale: p.rationale,
    weeklySplit: p.weeklySplit, progressionRule: p.progressionRule,
    structureJson: p.structureJson, source: p.source || 'ai', createdAt: p.createdAt,
  };
}
function workoutOut(w) {
  return {
    id: w.id, title: w.title, focus: w.focus, dayLabel: w.dayLabel, status: w.status,
    exercisesJson: w.exercisesJson, aiNote: w.aiNote, scheduledFor: w.scheduledFor,
    durationSec: w.durationSec ?? null,
    bodyWeight: w.bodyWeight ?? null,
    deload: !!w.deload,
    completedAt: w.completedAt || null, createdAt: w.createdAt,
  };
}
function bootstrap(store) {
  const prof = store.profile;
  nutrition.ensureNutrition(store, ymdInZone(new Date(), currentTimeZone()));
  return {
    profile: prof ? effectiveProfile(prof) : null,
    program: programOut(activeProgram(store)),
    workouts: store.workouts.slice().sort((a, b) => a.id - b.id).map(workoutOut),
    adjustments: store.adjustments.slice().sort((a, b) => b.id - a.id).slice(0, 20)
      .map(a => ({ id: a.id, title: a.title, explanation: a.explanation, detailJson: a.detailJson, source: a.source || 'ai', createdAt: a.createdAt })),
    coachMessages: store.coachMessages.slice().sort((a, b) => a.id - b.id).slice(-100)
      .map(m => ({ id: m.id, role: m.role, content: m.content, suggestionJson: m.suggestionJson, applied: m.applied, createdAt: m.createdAt })),
    prs: store.prs || [],
    exerciseHistory: store.exerciseHistory || {},
    ai: ai.aiStatus(),
    nutrition: nutrition.nutritionOut(store, ymdInZone(new Date(), currentTimeZone())),
  };
}

/* ---------- owner data readout + admin console --------------------------
 * The truth about an account's data, from inside the athlete's own
 * session — no admin secret. One counting helper serves every
 * surface, and the math is the same everywhere (completed workouts,
 * and the set rows inside their exercisesJson), so the History
 * readout, the owner console, /api/admin/accounts-summary, and the
 * merge report all agree by construction. */
function accountDataSummary(store) {
  const completed = store.workouts.filter(w => w.status === 'completed');
  const setsLogged = completed.reduce(
    (n, w) => n + safeParse(w.exercisesJson, []).reduce((m, e) => m + ((e.sets || []).length), 0), 0);
  const prog = activeProgram(store);
  return {
    workoutsCompleted: completed.length,
    workoutsTotal: store.workouts.length,
    setsLogged,
    exercisesInHistory: Object.keys(computeExerciseHistory(store)).length,
    prs: (store.prs || []).length,
    programName: prog ? prog.name : null,
    hasProgram: (store.programs || []).length > 0,
    hasProfile: !!store.profile,
  };
}
/* The merge-v2 report, trimmed to what the History line and the
 * owner console show: when it ran, who survived, the before counts
 * per account, which stray stores fed in, who was merged in and
 * deleted, how many overlapping sessions it resolved, and the
 * after counts. */
function mergeReportSummary() {
  const r = readJson(MERGE_V2_FLAG, null);
  if (!r) return null;
  const slim = (c) => c ? {
    username: c.username || null, completed: c.completed || 0, sets: c.sets || 0,
    exerciseHistory: c.exerciseHistory || 0, prs: c.prs || 0,
  } : null;
  return {
    at: r.at || null,
    survivor: r.survivor || null,
    nothingToMerge: !!r.nothingToMerge,
    before: (r.before || []).map(c => ({ ...slim(c), claimOwner: !!c.claimOwner })),
    straySources: (r.straySources || []).map(c => ({
      source: c.source || 'stray store', completed: c.completed || 0, sets: c.sets || 0,
      exerciseHistory: c.exerciseHistory || 0, prs: c.prs || 0,
    })),
    deleted: r.deleted || [],
    claimMoved: r.claimMoved || null,
    workoutsAdded: r.merged ? (r.merged.workoutsAdded || 0) : 0,
    conflictsResolved: r.merged ? (r.merged.workoutConflicts || []).length : 0,
    after: slim(r.after),
  };
}

/* The Gravl restore report, trimmed to what the History line and the
 * owner console show: when it ran, who the claim owner was, the
 * backup's totals, the before counts, how many sessions it added,
 * and the after counts. */
function restoreReportSummary() {
  const r = readJson(RESTORE_GRAVL_FLAG, null);
  if (!r) return null;
  return {
    at: r.at || null,
    claimOwner: r.claimOwner || null,
    source: r.source ? {
      sessions: r.source.sessions || 0, setRows: r.source.setRows || 0,
      exercises: r.source.exercises || 0, prs: r.source.prs || 0,
      firstDate: r.source.firstDate || '', lastDate: r.source.lastDate || '',
    } : null,
    before: r.before ? {
      username: r.before.username || null, completed: r.before.completed || 0,
      sets: r.before.sets || 0, exerciseHistory: r.before.exerciseHistory || 0, prs: r.before.prs || 0,
    } : null,
    addedWorkouts: (r.added && r.added.workouts) || 0,
    conflictsResolved: (r.added && r.added.workoutConflicts) ? r.added.workoutConflicts.length : 0,
    prsAdded: (r.added && r.added.prs) || 0,
    exerciseHistoryAdded: (r.added && r.added.exerciseHistory) || 0,
    program: (r.added && r.added.program) || null,
    profile: !!(r.added && r.added.profile),
    after: r.after ? {
      username: r.after.username || null, completed: r.after.completed || 0,
      sets: r.after.sets || 0, exerciseHistory: r.after.exerciseHistory || 0, prs: r.after.prs || 0,
    } : null,
  };
}

/* ---------- passwords + sessions (investing-app pattern) -------------- */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}
function verifyPassword(password, record) {
  if (!record || !record.salt || !record.hash) return false;
  const candidate = crypto.scryptSync(password, record.salt, 64);
  const stored = Buffer.from(record.hash, 'hex');
  return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored);
}
const USERNAME_RE = /^[A-Za-z0-9_.\-]{3,24}$/;
function usernameKey(name) { return String(name || '').trim().toLowerCase(); }
function loadUsers() {
  const raw = readJson(USERS_FILE, {});
  if (raw && typeof raw === 'object' && raw.users && typeof raw.users === 'object') {
    if (!raw.meta || typeof raw.meta !== 'object') raw.meta = { gravlClaimedBy: null };
    return raw;
  }
  // Legacy flat shape { "Jordan": {salt,hash} | null }: keep any account
  // that actually has a password; a null entry was never an account.
  const users = {};
  for (const [name, rec] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    if (rec && rec.hash && rec.salt) {
      users[usernameKey(name)] = { name: String(name), salt: rec.salt, hash: rec.hash, set_at: rec.set_at || null };
    }
  }
  return { users, meta: { gravlClaimedBy: null } };
}
function saveUsers(u) { writeJson(USERS_FILE, u); }

function loadSessions() {
  const all = readJson(SESSIONS_FILE, {});
  const now = Date.now();
  let pruned = false;
  for (const [token, s] of Object.entries(all)) {
    if (!s || typeof s.expires_at !== 'number' || s.expires_at <= now) { delete all[token]; pruned = true; }
  }
  if (pruned) writeJson(SESSIONS_FILE, all);
  return all;
}
function createSession(userKey) {
  const token = crypto.randomBytes(32).toString('hex');
  const sessions = loadSessions();
  sessions[token] = { user: userKey, created_at: Date.now(), expires_at: Date.now() + SESSION_TTL_MS };
  writeJson(SESSIONS_FILE, sessions);
  return token;
}
function destroyUserSessions(userKey) {
  const sessions = loadSessions();
  let changed = false;
  for (const [token, s] of Object.entries(sessions)) {
    if (s && s.user === userKey) { delete sessions[token]; changed = true; }
  }
  if (changed) writeJson(SESSIONS_FILE, sessions);
}
function destroySession(token) {
  if (!token) return;
  const sessions = loadSessions();
  if (sessions[token]) { delete sessions[token]; writeJson(SESSIONS_FILE, sessions); }
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}
function sessionUserKey(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const s = loadSessions()[token];
  if (!s || typeof s.user !== 'string') return null;
  const key = usernameKey(s.user); // legacy sessions stored the display name
  const users = loadUsers();
  return users.users[key] ? key : null;
}
function signedIn(req) { return sessionUserKey(req) !== null; }
function sessionCookieBase(req) {
  /* Secure only when the visitor is actually on HTTPS. Railway sets
   * RAILWAY_ENVIRONMENT and terminates TLS at the proxy (req.secure
   * is true because trust proxy is on). Local tests are plain HTTP,
   * and a Secure cookie there would never be stored by a browser. */
  const secure = !!(process.env.RAILWAY_ENVIRONMENT || (req && req.secure));
  return { httpOnly: true, sameSite: 'lax', path: '/', ...(secure ? { secure: true } : {}) };
}
function setSessionCookie(res, token, req) {
  res.cookie(SESSION_COOKIE, token, { ...sessionCookieBase(req), maxAge: SESSION_TTL_MS });
}
function headerSecretOk(req) {
  const header = req.get('x-import-secret');
  if (!IMPORT_SECRET || typeof header !== 'string') return false;
  const a = Buffer.from(header);
  const b = Buffer.from(IMPORT_SECRET);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
function clientIp(req) {
  return (req && (req.ip || (req.socket && req.socket.remoteAddress))) || 'unknown';
}
const LOGIN_FAILS = new Map();
const SIGNUP_HITS = new Map();
const AUTH_WINDOW_MS = 15 * 60 * 1000;
function rateLimited(map, key, max) {
  const rec = map.get(key);
  if (!rec) return false;
  if (Date.now() - rec.firstAt > AUTH_WINDOW_MS) { map.delete(key); return false; }
  return rec.count >= max;
}
function rateHit(map, key) {
  const now = Date.now();
  const rec = map.get(key);
  if (!rec || now - rec.firstAt > AUTH_WINDOW_MS) map.set(key, { count: 1, firstAt: now });
  else rec.count++;
}
function requireAuth(req, res, next) {
  const key = sessionUserKey(req);
  if (!key) {
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'not signed in' });
    return res.redirect('/login');
  }
  req.userKey = key;
  req.userName = loadUsers().users[key].name;
  next();
}

/* ---------- legacy owner migration --------------------------------------
 * Pre-upgrade there was exactly one possible account: the single-user
 * password in the legacy flat users.json. If that account exists (it has
 * a password), it IS the first account: the pool (its Gravl data,
 * program, coach history) becomes its store and it holds the Gravl
 * claim, so nobody signing up later can ever see or claim it. */
function migrateLegacyOwner() {
  const users = loadUsers();
  if (users.meta.gravlClaimedBy) return;
  const keys = Object.keys(users.users);
  if (keys.length !== 1) return;
  const key = keys[0];
  const all = loadAllStores();
  const pool = all.pool;
  if (pool && (pool.profile || (pool.workouts || []).length || (pool.programs || []).length || (pool.prs || []).length)) {
    all.accounts[key] = pool;
    all.pool = emptyStore();
    writeJson(STORES_FILE, all);
  }
  users.meta.gravlClaimedBy = key;
  saveUsers(users);
}

/* ---------- owner account consolidation (one-time, round 3) ----------
 * Jordan ended up with three accounts in the wild: the original
 * claim owner (all 75 Gravl workouts), an empty duplicate his phone
 * context created, and the "merlin-proof" throwaway. His ruling:
 * "Fix the login and I should only have one." This runs once on
 * boot — on the volume where the data lives, no passwords or import
 * secret needed — and is completion-flagged in the data dir
 * (consolidation-v1.json), so a second boot changes nothing:
 *   - SURVIVOR: the Gravl claim owner (users.meta.gravlClaimedBy).
 *     Its username, password hash, history, program, and settings
 *     are untouched except for fields merged in below.
 *   - Every other account: anything the survivor LACKS and it HAS is
 *     merged first, field-level (profile fields; the program only
 *     when the survivor has none). Survivor wins every conflict.
 *     History is never copied or overwritten.
 *   - Then the emptied account is deleted (user record, store,
 *     sessions), enumerated and logged by username BEFORE removal.
 *   - SAFETY: a non-survivor holding real history (completed
 *     workouts, PRs, exercise history) is left completely untouched
 *     — no merge, no delete — and logged loudly for a human.
 * The outcome is readable afterwards via GET /api/admin/accounts-summary
 * (the flag file is echoed there) — the deploy-time proof surface. */
const CONSOLIDATION_FLAG = path.join(DATA_DIR, 'consolidation-v1.json');
const PROFILE_MERGE_FIELDS = [
  'goal', 'experience', 'daysPerWeek', 'equipment', 'limitations', 'sessionMinutes',
  'split', 'splitCustom', 'variety', 'setsOptions', 'repRanges', 'repStyle', 'deload',
  'focusedMuscles', 'excludedMuscles', 'warmup', 'stretching', 'supersets', 'dropsets',
  'warmupSets', 'restTimer', 'restSeconds', 'restAutoStart', 'units', 'equipmentAccess',
  'trainingDays', 'progressionPace', 'cardioFinisher', 'cardioMinutes', 'absFinisher', 'blockedExercises', 'appearance',
];
function fieldEmpty(v) {
  return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
}
function consolidateOwnerAccounts() {
  if (fs.existsSync(CONSOLIDATION_FLAG)) return;
  const users = loadUsers();
  const survivorKey = users.meta && users.meta.gravlClaimedBy;
  if (!survivorKey || !users.users[survivorKey]) return; // no claim yet — nothing to consolidate; a later boot can still run it
  const all = loadAllStores();
  const survivorStore = Object.assign(emptyStore(), all.accounts[survivorKey] || {});
  const report = { at: new Date().toISOString(), survivor: users.users[survivorKey].name, merged: [], deleted: [], aborted: [] };
  let changed = false;

  for (const key of Object.keys(users.users)) {
    if (key === survivorKey) continue;
    const name = users.users[key].name;
    const raw = all.accounts[key];
    const store = Object.assign(emptyStore(), raw && typeof raw === 'object' ? raw : {});
    const completed = store.workouts.filter(w => w.status === 'completed').length;
    const prCount = (store.prs || []).length;
    const histCount = Object.keys(store.exerciseHistory || {}).length;
    if (completed > 0 || prCount > 0 || histCount > 0) {
      console.log(`[consolidation] ABORT "${name}": holds history (${completed} completed workouts, ${prCount} PRs, ${histCount} exercise-history entries) — left completely untouched`);
      report.aborted.push({ username: name, completed, prs: prCount, exerciseHistory: histCount });
      continue;
    }
    // Merge first: profile fields the survivor lacks.
    if (store.profile) {
      if (!survivorStore.profile) {
        survivorStore.profile = store.profile;
        report.merged.push({ from: name, field: 'profile (whole)' });
        console.log(`[consolidation] merged profile (whole) from "${name}" into survivor "${report.survivor}"`);
      } else {
        for (const f of PROFILE_MERGE_FIELDS) {
          if (fieldEmpty(survivorStore.profile[f]) && !fieldEmpty(store.profile[f])) {
            survivorStore.profile[f] = store.profile[f];
            report.merged.push({ from: name, field: `profile.${f}` });
            console.log(`[consolidation] merged profile.${f} from "${name}" into survivor "${report.survivor}"`);
          }
        }
      }
    }
    // Merge: the program only if the survivor has none. Its planned/
    // active sessions come with it (they are not history — completed
    // ones cannot exist here; the abort above fired on those).
    if ((!survivorStore.programs || !survivorStore.programs.length) && store.programs && store.programs.length) {
      survivorStore.programs = store.programs;
      const movable = store.workouts.filter(w => w.status === 'planned' || w.status === 'active');
      if (movable.length) survivorStore.workouts = [...survivorStore.workouts, ...movable];
      for (const w of movable) survivorStore.nextId.workout = Math.max(survivorStore.nextId.workout || 1, w.id + 1);
      for (const p of store.programs) survivorStore.nextId.program = Math.max(survivorStore.nextId.program || 1, p.id + 1);
      report.merged.push({ from: name, field: `program (${store.programs.length})` });
      console.log(`[consolidation] merged program from "${name}" into survivor "${report.survivor}"`);
    }
    // Delete: user record, store, sessions — logged before removal.
    console.log(`[consolidation] deleting account "${name}" (key ${key}): ${store.workouts.length} workouts (0 completed), profile ${store.profile ? 'yes' : 'no'}, programs ${(store.programs || []).length} — merged what the survivor lacked, removing the rest`);
    delete users.users[key];
    if (all.accounts[key]) delete all.accounts[key];
    destroyUserSessions(key);
    report.deleted.push({ username: name });
    changed = true;
  }

  if (changed) {
    all.accounts[survivorKey] = survivorStore;
    writeJson(STORES_FILE, all);
    saveUsers(users);
  }
  writeJson(CONSOLIDATION_FLAG, report);
  console.log(`[consolidation] done — survivor "${report.survivor}"; merged ${report.merged.length} item(s); deleted ${report.deleted.length} account(s); aborted ${report.aborted.length}`);
}

/* ---------- account merge v2 (one-time, Dec 2) ----------
 * Round 3's consolidation trusted the Gravl claim flag to name the
 * survivor and REFUSED to touch any non-survivor holding history.
 * On the live volume that left Jordan signed into an account whose
 * History reads "Nothing logged yet" while the history sits
 * somewhere else — the claim flag alone does not prove where the
 * data lives. Jordan's ruling (Dec 2, 06:49 CT): "Merge the 2
 * accounts."
 *
 * This runs once on boot, AFTER the v1 consolidation, and is
 * completion-flagged at DATA_DIR/merge-v2.json (the flag file IS
 * the report), so a second boot changes nothing. It is defensive
 * about where the history actually is:
 *   - Enumerate EVERY store on the volume: each user account's
 *     store, any orphaned account store (a stores.json key with no
 *     user record — e.g. keyed by a display name), and the
 *     unclaimed pool. Count per store: completed workouts, logged
 *     set rows, exercise-history size, PRs, hasProgram, claim flag.
 *   - SURVIVOR: the user account with the MOST completed workouts
 *     (tie-break: the claim owner, then the most logged sets, then
 *     key order). The claim flag alone never decides it. Orphaned
 *     stores and the pool can donate history but can never be the
 *     survivor — they have no credentials to sign in with.
 *   - MERGE every other store into the survivor as a UNION,
 *     nothing lost: workouts by session identity (id + date +
 *     title — the shape two copies of the same imported session
 *     share); on a same-session conflict the version with more
 *     LOGGED sets wins, under the survivor's existing id, and the
 *     conflict is recorded; a workout whose id is taken by a
 *     different session is renumbered, never dropped. PRs keep
 *     the strongest entry per exercise; exercise history keeps
 *     the larger entry per exercise, with best-ever weight the
 *     max of both; the program is the survivor's, or the first
 *     donor's when the survivor has none; profile/settings fill
 *     only the fields the survivor lacks. (Coach messages and
 *     adjustments stay the survivor's; donor counts are recorded
 *     in the report, not merged.)
 *   - Only after the union is built in memory is anything
 *     written: the survivor's store, the donors' stores and user
 *     records deleted, their sessions killed, and the Gravl
 *     claim flag landed on the survivor (when a claim existed or
 *     any history survives the merge).
 * A volume already at one account with nothing stray is written
 * up as such and disarmed; a volume with no accounts at all is
 * left unflagged so a later boot can still run the merge. The
 * report is echoed by GET /api/admin/accounts-summary. */
const MERGE_V2_FLAG = path.join(DATA_DIR, 'merge-v2.json');

function storeCountsV2(store) {
  const completed = store.workouts.filter(w => w.status === 'completed');
  const sets = completed.reduce(
    (n, w) => n + safeParse(w.exercisesJson, []).reduce((m, e) => m + ((e.sets || []).length), 0), 0);
  return {
    workoutsTotal: store.workouts.length,
    completed: completed.length,
    sets,
    exerciseHistory: Object.keys(computeExerciseHistory(store)).length,
    prs: (store.prs || []).length,
    hasProgram: (store.programs || []).length > 0,
    hasProfile: !!store.profile,
  };
}
function loggedSetsOf(w) {
  if (w.status !== 'completed') return 0;
  return safeParse(w.exercisesJson, []).reduce((m, e) => m + ((e.sets || []).length), 0);
}
function sessionKeyOf(w) {
  const date = String(w.scheduledFor || (w.completedAt ? String(w.completedAt).slice(0, 10) : '') || '');
  return `${w.id}|${date}|${String(w.title || '')}`;
}
function unionIntoStore(survivor, other, label, mrep) {
  // Programs first: the survivor's win; adopt the donor's only
  // when the survivor has none (workout program links resolve
  // against the post-adoption set).
  if ((!survivor.programs || !survivor.programs.length) && other.programs && other.programs.length) {
    survivor.programs = other.programs;
    for (const p of survivor.programs) survivor.nextId.program = Math.max(survivor.nextId.program || 1, (p.id || 0) + 1);
    mrep.programsAdoptedFrom.push(label);
    console.log(`[merge-v2] adopted program (${other.programs.length}) from ${label} — the survivor had none`);
  }
  const programIds = new Set((survivor.programs || []).map(p => p.id));
  const fitProgram = (w) => {
    if (w.programId != null && !programIds.has(w.programId)) w.programId = null;
    return w;
  };
  // Workouts: union by session identity.
  const byKey = new Map();
  for (const w of survivor.workouts) byKey.set(sessionKeyOf(w), w);
  const usedIds = new Set(survivor.workouts.map(w => w.id));
  let nextId = survivor.nextId.workout || 1;
  for (const w of survivor.workouts) nextId = Math.max(nextId, (w.id || 0) + 1);
  for (const w of other.workouts) {
    const k = sessionKeyOf(w);
    const existing = byKey.get(k);
    if (existing) {
      const keptSets = loggedSetsOf(existing);
      const offeredSets = loggedSetsOf(w);
      if (offeredSets > keptSets) {
        // The fuller log wins, under the survivor's existing id
        // so references to the session stay valid.
        const replacement = fitProgram({ ...w, id: existing.id });
        survivor.workouts[survivor.workouts.indexOf(existing)] = replacement;
        byKey.set(k, replacement);
        mrep.workoutConflicts.push({ session: k, from: label, kept: 'donor', keptSets: offeredSets, droppedSets: keptSets });
        console.log(`[merge-v2] session conflict "${k}" from ${label}: donor version kept (${offeredSets} logged sets over ${keptSets})`);
      } else {
        mrep.workoutConflicts.push({ session: k, from: label, kept: 'survivor', keptSets, droppedSets: offeredSets });
        console.log(`[merge-v2] session conflict "${k}" from ${label}: survivor version kept (${keptSets} logged sets over ${offeredSets})`);
      }
      continue;
    }
    const copy = fitProgram({ ...w });
    if (usedIds.has(copy.id)) {
      copy.id = nextId++;
      mrep.workoutsRenumbered.push({ from: label, title: copy.title || '', newId: copy.id });
      console.log(`[merge-v2] workout "${copy.title || ''}" from ${label} renumbered to id ${copy.id} (its id was taken by a different session)`);
    }
    usedIds.add(copy.id);
    nextId = Math.max(nextId, copy.id + 1);
    survivor.workouts.push(copy);
    byKey.set(k, copy);
    mrep.workoutsAdded++;
  }
  survivor.nextId.workout = Math.max(survivor.nextId.workout || 1, nextId);
  // PRs: the strongest entry per exercise survives.
  const prByExercise = new Map();
  for (const p of survivor.prs || []) if (p && typeof p.exercise === 'string') prByExercise.set(p.exercise, p);
  for (const p of other.prs || []) {
    if (!p || typeof p.exercise !== 'string') continue;
    const cur = prByExercise.get(p.exercise);
    if (!cur) { prByExercise.set(p.exercise, p); mrep.prsAdded++; continue; }
    const stronger = p.weight > cur.weight
      || (p.weight === cur.weight && (p.reps || 0) > (cur.reps || 0))
      || (p.weight === cur.weight && (p.reps || 0) === (cur.reps || 0) && String(p.date || '') > String(cur.date || ''));
    if (stronger) { prByExercise.set(p.exercise, p); mrep.prsUpgraded.push(p.exercise); }
  }
  survivor.prs = [...prByExercise.values()];
  // Exercise history: the larger entry per exercise survives,
  // with best-ever weight the max of both — neither side's best
  // is ever lost.
  if (!survivor.exerciseHistory || typeof survivor.exerciseHistory !== 'object') survivor.exerciseHistory = {};
  for (const [name, e] of Object.entries(other.exerciseHistory || {})) {
    if (!e || typeof e !== 'object') continue;
    const cur = survivor.exerciseHistory[name];
    if (!cur) { survivor.exerciseHistory[name] = e; mrep.exerciseHistoryAdded++; continue; }
    const donorWins = (e.sessions || 0) > (cur.sessions || 0)
      || ((e.sessions || 0) === (cur.sessions || 0) && String(e.lastDate || '') > String(cur.lastDate || ''));
    const winner = donorWins ? e : cur;
    survivor.exerciseHistory[name] = { ...winner, maxWeight: Math.max(cur.maxWeight || 0, e.maxWeight || 0) };
    mrep.exerciseHistoryMerged++;
  }
  nutrition.mergeNutrition(survivor, other);
  // Profile/settings: fill only the fields the survivor lacks.
  if (other.profile) {
    if (!survivor.profile) {
      survivor.profile = other.profile;
      mrep.profileFields.push({ from: label, field: 'profile (whole)' });
      console.log(`[merge-v2] merged profile (whole) from ${label} into the survivor`);
    } else {
      for (const f of PROFILE_MERGE_FIELDS) {
        if (fieldEmpty(survivor.profile[f]) && !fieldEmpty(other.profile[f])) {
          survivor.profile[f] = other.profile[f];
          mrep.profileFields.push({ from: label, field: `profile.${f}` });
          console.log(`[merge-v2] merged profile.${f} from ${label} into the survivor`);
        }
      }
    }
  }
}
function mergeAccountsV2() {
  if (fs.existsSync(MERGE_V2_FLAG)) return;
  const users = loadUsers();
  const keys = Object.keys(users.users);
  if (!keys.length) return; // no accounts yet — leave unflagged; a later boot can still run it
  const all = loadAllStores();
  const norm = (raw) => Object.assign(emptyStore(), raw && typeof raw === 'object' ? raw : {});
  const claimKey = (users.meta && users.meta.gravlClaimedBy) || null;

  const entries = keys.map(key => {
    const store = norm(all.accounts[key]);
    return { key, username: users.users[key].name, store, counts: storeCountsV2(store), claimOwner: key === claimKey };
  });
  // Donor-only sources: orphaned account stores (no user record)
  // and the unclaimed pool — history stranded in either still
  // belongs to the survivor.
  const sources = [];
  for (const k of Object.keys(all.accounts)) {
    if (users.users[k]) continue;
    const store = norm(all.accounts[k]);
    const counts = storeCountsV2(store);
    if (counts.workoutsTotal || counts.prs || counts.exerciseHistory || counts.hasProfile || counts.hasProgram) {
      sources.push({ key: k, label: `orphaned store "${k}"`, store, counts });
    }
  }
  const poolStore = norm(all.pool);
  const poolCounts = storeCountsV2(poolStore);
  if (poolCounts.workoutsTotal || poolCounts.prs || poolCounts.exerciseHistory || poolCounts.hasProfile || poolCounts.hasProgram) {
    sources.push({ key: null, label: 'unclaimed pool', store: poolStore, counts: poolCounts });
  }

  const ranked = [...entries].sort((a, b) =>
    (b.counts.completed - a.counts.completed)
    || ((b.claimOwner ? 1 : 0) - (a.claimOwner ? 1 : 0))
    || (b.counts.sets - a.counts.sets)
    || (a.key < b.key ? -1 : 1));
  const survivor = ranked[0];

  const report = {
    at: new Date().toISOString(),
    survivor: survivor.username,
    before: entries.map(e => ({ username: e.username, claimOwner: e.claimOwner, ...e.counts })),
    straySources: sources.map(s => ({ source: s.label, ...s.counts })),
    merged: {
      workoutsAdded: 0, workoutsRenumbered: [], workoutConflicts: [],
      prsAdded: 0, prsUpgraded: [], exerciseHistoryAdded: 0, exerciseHistoryMerged: 0,
      profileFields: [], programsAdoptedFrom: [],
    },
    notMerged: [],
    deleted: [],
    claimMoved: null,
    after: null,
    nothingToMerge: false,
  };

  const donors = [
    ...ranked.slice(1).map(e => ({ label: `account "${e.username}"`, store: e.store })),
    ...sources.map(s => ({ label: s.label, store: s.store })),
  ];
  if (!donors.length) {
    report.nothingToMerge = true;
    report.after = { username: survivor.username, ...storeCountsV2(survivor.store) };
    writeJson(MERGE_V2_FLAG, report);
    console.log(`[merge-v2] nothing to merge — one account ("${survivor.username}"), no stray stores; recorded and disarmed`);
    return;
  }

  for (const d of donors) {
    const dc = storeCountsV2(d.store);
    unionIntoStore(survivor.store, d.store, d.label, report.merged);
    report.notMerged.push({ from: d.label, coachMessages: (d.store.coachMessages || []).length, adjustments: (d.store.adjustments || []).length });
    console.log(`[merge-v2] merged ${d.label} into survivor "${survivor.username}" (donor held ${dc.completed} completed workouts, ${dc.sets} logged sets, ${dc.prs} PRs, ${dc.exerciseHistory} exercise-history entries)`);
  }

  // The Gravl claim flag lands on the survivor when a claim
  // existed or any history survives the merge.
  const afterCounts = storeCountsV2(survivor.store);
  if ((claimKey || afterCounts.completed > 0 || afterCounts.prs > 0 || afterCounts.exerciseHistory > 0) && claimKey !== survivor.key) {
    report.claimMoved = { from: claimKey ? ((users.users[claimKey] || {}).name || claimKey) : null, to: survivor.username };
    users.meta.gravlClaimedBy = survivor.key;
    console.log(`[merge-v2] Gravl claim moved to survivor "${survivor.username}"`);
  }

  // Commit — only now is anything written or deleted: the
  // survivor's store in, donors' stores and user records out,
  // donors' sessions killed (current key-based and legacy
  // name-based alike).
  all.accounts[survivor.key] = survivor.store;
  for (const e of ranked.slice(1)) {
    delete all.accounts[e.key];
    delete users.users[e.key];
    report.deleted.push(e.username);
    console.log(`[merge-v2] deleting account "${e.username}" (key ${e.key}) — its data is merged into "${survivor.username}"`);
  }
  for (const s of sources) {
    if (s.key === null) all.pool = emptyStore();
    else delete all.accounts[s.key];
  }
  writeJson(STORES_FILE, all);
  saveUsers(users);
  const deadKeys = new Set(ranked.slice(1).map(e => e.key));
  const sessions = loadSessions();
  let swept = false;
  for (const [token, s] of Object.entries(sessions)) {
    if (s && deadKeys.has(usernameKey(s.user))) { delete sessions[token]; swept = true; }
  }
  if (swept) writeJson(SESSIONS_FILE, sessions);

  report.after = { username: survivor.username, ...afterCounts };
  writeJson(MERGE_V2_FLAG, report);
  console.log(`[merge-v2] done — survivor "${survivor.username}": ${afterCounts.completed} completed workouts, ${afterCounts.sets} logged sets, ${afterCounts.exerciseHistory} exercises, ${afterCounts.prs} PRs; deleted ${report.deleted.length} account(s)`);
}

/* ---------- Gravl history restore (one-time, Dec 2) -------------------
 * The merge chase ended here: Jordan used the claim-reset and landed
 * on the claim-owner account, and that account is EMPTY — the Gravl
 * history the earlier rounds chased across accounts is not in its
 * store, wherever else it may sit. Jordan's ruling (Dec 2, 07:38 CT):
 * "Reload all of the information from gravel."
 *
 * So: on boot, once, load the shipped Gravl backup (the official CSV
 * export at gravl-injection/gravl-workouts-2026-12-01.csv — 75
 * sessions / 1,373 set rows / 128 exercises / 106 PRs, program
 * "My Gravl Rotation", parsed by the same gravl-csv.js the import
 * door uses) into the CLAIM OWNER's store — the account holding
 * users.meta.gravlClaimedBy, the one the claim-reset lands on.
 *
 * Union + dedupe, never a blind overwrite:
 *   - Sessions match by identity date + title (the backup carries
 *     no store ids); a session already present is never duplicated,
 *     and on conflict the version with more logged sets wins, under
 *     the existing session's id (merge-v2's rule).
 *   - PRs and exercise history merge per exercise exactly as
 *     merge-v2 unions them (strongest PR, larger history entry,
 *     best-ever weight preserved), via unionIntoStore.
 *   - The program and the derived profile land only when the
 *     account lacks them, through applyImport so the stored shape
 *     (and the first planned week) matches the original injection.
 * The end state for the claim owner is the backup's totals exactly.
 * Flag + report at DATA_DIR/restore-gravl-v1.json; a second boot
 * changes nothing. No claim owner yet → left unflagged so a later
 * boot can still run it. Safety gate: if the claim owner's store
 * holds completed sessions that are NOT in the backup (a foreign
 * data set), the restore leaves it completely untouched — this
 * reload only ever tops up an empty or Gravl-only store. */
const RESTORE_GRAVL_FLAG = path.join(DATA_DIR, 'restore-gravl-v1.json');
const RESTORE_GRAVL_CSV = path.join(__dirname, 'gravl-injection', 'gravl-workouts-2026-12-01.csv');

function restoreGravlHistory() {
  if (fs.existsSync(RESTORE_GRAVL_FLAG)) return;
  const users = loadUsers();
  const claimKey = users.meta && users.meta.gravlClaimedBy;
  if (!claimKey || !users.users[claimKey]) return; // no claim owner yet — a later boot can still run it
  const ownerName = users.users[claimKey].name;
  let parsed;
  try {
    parsed = parseGravlCsv(fs.readFileSync(RESTORE_GRAVL_CSV, 'utf8'));
  } catch (e) {
    console.error('[restore-gravl] backup CSV unreadable (left unflagged):', e.message);
    return;
  }
  const store = loadStore(claimKey);
  // Safety: this reload tops up the Gravl claim owner's account —
  // it must never land in an account holding sessions that are NOT
  // in the Gravl backup (a foreign data set; the smoke suite's
  // legacy fixture is exactly that shape, and its data must carry
  // over untouched). If any completed workout's identity is
  // foreign, leave the store untouched and the flag unwritten; a
  // later boot re-evaluates.
  const backupKeys = new Set(parsed.history.map(h => `${String(h.completedAt || '').slice(0, 10)}|${String(h.title || '')}`));
  const foreign = store.workouts.filter(w => w.status === 'completed'
    && !backupKeys.has(`${String(w.scheduledFor || (w.completedAt ? String(w.completedAt).slice(0, 10) : ''))}|${String(w.title || '')}`));
  if (foreign.length) {
    console.log(`[restore-gravl] skipped — the claim owner's store holds ${foreign.length} completed workout(s) that are not in the Gravl backup; left untouched`);
    return;
  }
  const report = {
    at: new Date().toISOString(),
    claimOwner: ownerName,
    source: { file: 'gravl-injection/gravl-workouts-2026-12-01.csv', ...parsed.stats, prs: parsed.prs.length },
    before: { username: ownerName, ...storeCountsV2(store) },
    added: { workouts: 0, workoutConflicts: [], prs: 0, exerciseHistory: 0, program: null, profile: false },
    after: null,
  };
  // Program + derived profile first (only what the account lacks),
  // through applyImport so the stored shape matches the original
  // injection — including the first planned week.
  const doc = {};
  if (!store.profile && parsed.profile) doc.profileDerived = parsed.profile;
  if ((!store.programs || !store.programs.length) && parsed.program) doc.program = parsed.program;
  if (Object.keys(doc).length) {
    const counts = applyImport(store, doc);
    report.added.profile = !!counts.profile;
    report.added.program = counts.program || null;
  }
  // The backup as a store, in the exact shape applyImport writes —
  // the donor for the union below.
  const donor = emptyStore();
  applyImport(donor, { history: parsed.history, prs: parsed.prs, exerciseHistory: parsed.exerciseHistory });
  // PRs + exercise history: merge-v2's per-exercise union.
  const mrep = {
    programsAdoptedFrom: [], workoutConflicts: [], workoutsRenumbered: [], workoutsAdded: 0,
    prsAdded: 0, prsUpgraded: [], exerciseHistoryAdded: 0, exerciseHistoryMerged: 0, profileFields: [],
  };
  unionIntoStore(store, { ...donor, workouts: [], programs: [], profile: null }, 'Gravl backup', mrep);
  report.added.prs = mrep.prsAdded;
  report.added.exerciseHistory = mrep.exerciseHistoryAdded;
  // Sessions: union by date + title identity.
  const keyOf = (w) => `${String(w.scheduledFor || (w.completedAt ? String(w.completedAt).slice(0, 10) : ''))}|${String(w.title || '')}`;
  const byKey = new Map();
  for (const w of store.workouts) if (w.status === 'completed') byKey.set(keyOf(w), w);
  const prog = activeProgram(store);
  let nextId = store.nextId.workout || 1;
  for (const w of store.workouts) nextId = Math.max(nextId, (w.id || 0) + 1);
  for (const w of donor.workouts) {
    const k = keyOf(w);
    const existing = byKey.get(k);
    if (existing) {
      const keptSets = loggedSetsOf(existing);
      const offeredSets = loggedSetsOf(w);
      if (offeredSets > keptSets) {
        const replacement = { ...w, id: existing.id, programId: existing.programId ?? (prog ? prog.id : null) };
        store.workouts[store.workouts.indexOf(existing)] = replacement;
        byKey.set(k, replacement);
        report.added.workoutConflicts.push({ session: k, kept: 'backup', keptSets: offeredSets, droppedSets: keptSets });
        console.log(`[restore-gravl] session conflict "${k}": backup version kept (${offeredSets} logged sets over ${keptSets})`);
      } else {
        report.added.workoutConflicts.push({ session: k, kept: 'existing', keptSets, droppedSets: offeredSets });
      }
      continue;
    }
    const copy = { ...w, id: nextId++, programId: prog ? prog.id : null };
    store.workouts.push(copy);
    byKey.set(k, copy);
    report.added.workouts++;
  }
  store.nextId.workout = Math.max(store.nextId.workout || 1, nextId);
  saveStore(store);
  const after = storeCountsV2(store);
  report.after = { username: ownerName, ...after };
  writeJson(RESTORE_GRAVL_FLAG, report);
  console.log(`[restore-gravl] done — claim owner reloaded from the Gravl backup: ${after.completed} completed workouts, ${after.sets} logged sets, ${after.exerciseHistory} exercises, ${after.prs} PRs (added ${report.added.workouts} workouts, resolved ${report.added.workoutConflicts.length} overlap(s))`);
}

/* ---------- pages ------------------------------------------------------ */
/* The app shell is never cached: HTML, JS, and CSS go out no-store so a
 * deploy reaches the installed phone app on its next open — a cached
 * shell kept showing the pre-makeover board after the Dec 1 deploy
 * (the same stale-view bug the investing app hit and fixed that day). */
const NO_STORE = 'no-cache, no-store, must-revalidate';
app.get('/healthz', (req, res) => {
  res.json({ ok: true });
});
app.get('/login', (req, res) => {
  if (signedIn(req)) return res.redirect('/');
  res.set('Cache-Control', NO_STORE);
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});
app.get('/', requireAuth, (req, res) => {
  res.set('Cache-Control', NO_STORE);
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.use(express.static(path.join(__dirname, 'public'), {
  index: false,
  setHeaders: (res, filePath) => {
    if (/\.(html|js|css)$/.test(filePath)) res.set('Cache-Control', NO_STORE);
  },
}));

/* ---------- auth routes ------------------------------------------------- */
app.get('/api/auth/status', (req, res) => {
  const key = sessionUserKey(req);
  const users = loadUsers();
  res.json({
    me: key ? users.users[key].name : null,
    username: key || null,
    hasAccounts: Object.keys(users.users).length > 0,
    gravlClaimed: !!users.meta.gravlClaimedBy,
  });
});

app.post('/api/auth/signup', (req, res) => {
  const signupKey = clientIp(req);
  if (rateLimited(SIGNUP_HITS, signupKey, 30)) {
    return res.status(429).json({ error: 'Too many new accounts from this network — wait 15 minutes and try again.' });
  }
  rateHit(SIGNUP_HITS, signupKey);
  const { username, password } = req.body || {};
  const display = String(username || '').trim();
  if (!USERNAME_RE.test(display)) {
    return res.status(400).json({ error: 'username must be 3-24 characters: letters, numbers, _ . -' });
  }
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LEN) {
    return res.status(400).json({ error: `password must be at least ${MIN_PASSWORD_LEN} characters` });
  }
  const key = usernameKey(display);
  const users = loadUsers();
  if (users.users[key]) {
    return res.status(409).json({ error: 'that username is taken — sign in, or pick another' });
  }
  users.users[key] = { name: display, ...hashPassword(password), set_at: new Date().toISOString() };
  // Gravl claim: the FIRST account ever registered claims the imported
  // pool (history, rotation, PRs). Everything here is synchronous, so
  // two simultaneous first sign-ups cannot both claim it — the second
  // one sees gravlClaimedBy already set and starts fresh.
  let claimedGravl = false;
  if (!users.meta.gravlClaimedBy) {
    const all = loadAllStores();
    const pool = all.pool;
    if (pool && (pool.profile || (pool.workouts || []).length || (pool.programs || []).length || (pool.prs || []).length)) {
      all.accounts[key] = pool;
      all.pool = emptyStore();
      writeJson(STORES_FILE, all);
      claimedGravl = true;
    }
    users.meta.gravlClaimedBy = key;
  }
  saveUsers(users);
  setSessionCookie(res, createSession(key), req);
  res.json({ ok: true, username: display, claimedGravl });
});

app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  const users = loadUsers();
  const key = usernameKey(username);
  const failKey = `${clientIp(req)}|${key}`;
  if (rateLimited(LOGIN_FAILS, failKey, 8)) {
    return res.status(429).json({ error: 'Too many sign-in attempts — wait 15 minutes and try again.' });
  }
  const rec = users.users[key];
  if (!rec) {
    rateHit(LOGIN_FAILS, failKey);
    return res.status(401).json({ error: 'No account with that username — if you already have an account, it is under your original username.' });
  }
  if (typeof password !== 'string' || !verifyPassword(password, rec)) {
    rateHit(LOGIN_FAILS, failKey);
    return res.status(401).json({ error: 'wrong password' });
  }
  LOGIN_FAILS.delete(failKey);
  setSessionCookie(res, createSession(key), req);
  res.json({ ok: true, username: rec.name });
});

app.post('/api/auth/logout', (req, res) => {
  destroySession(parseCookies(req)[SESSION_COOKIE]);
  res.clearCookie(SESSION_COOKIE, sessionCookieBase(req));
  res.json({ ok: true });
});

app.post('/api/auth/change-password', requireAuth, (req, res) => {
  const { current_password, new_password } = req.body || {};
  if (typeof new_password !== 'string' || new_password.length < MIN_PASSWORD_LEN) {
    return res.status(400).json({ error: `new password must be at least ${MIN_PASSWORD_LEN} characters` });
  }
  const users = loadUsers();
  if (typeof current_password !== 'string' || !verifyPassword(current_password, users.users[req.userKey])) {
    return res.status(401).json({ error: 'current password is wrong' });
  }
  users.users[req.userKey] = { ...users.users[req.userKey], ...hashPassword(new_password), set_at: new Date().toISOString() };
  saveUsers(users);
  /* A stolen session cookie must not survive the password change.
   * Drop every session this account had, then sign this browser
   * back in with a fresh one. */
  destroyUserSessions(req.userKey);
  setSessionCookie(res, createSession(req.userKey), req);
  res.json({ ok: true });
});

app.post('/api/auth/delete-account', requireAuth, (req, res) => {
  const { password } = req.body || {};
  const users = loadUsers();
  if (typeof password !== 'string' || !verifyPassword(password, users.users[req.userKey])) {
    return res.status(401).json({ error: 'password is wrong — account not deleted' });
  }
  delete users.users[req.userKey];
  if (users.meta.gravlClaimedBy === req.userKey) users.meta.gravlClaimedBy = null;
  saveUsers(users);
  deleteAccountStore(req.userKey);
  destroyUserSessions(req.userKey);
  res.clearCookie(SESSION_COOKIE, sessionCookieBase(req));
  res.json({ ok: true });
});

/* ---------- one-time claim-owner credential reset -----------------------
 * Jordan forgot BOTH the username and the password of the Gravl
 * claim-owner account (Dec 2) and there is no recovery email on file,
 * so Merlin generated a one-time reset code out of band. Only the
 * code's SHA-256 hash ships here — the plaintext never touches the
 * repo, the logs, or the data volume. POSTing the code with a NEW
 * username + password renames and re-keys ONLY the claim-owner
 * account (users.meta.gravlClaimedBy — the same survivor the
 * consolidation kept), moves its store to the new key, kills its
 * sessions, and then burns the code forever: the used-flag lives at
 * DATA_DIR/claim-reset-used.json, on the volume, so no restart or
 * redeploy can ever re-arm it. A test-only env override
 * (CLAIM_RESET_CODE_HASH) lets the suite exercise the flow with its
 * own throwaway code; production never sets it. Wrong codes are
 * refused in plain words and rate-limited per IP. */
const CLAIM_RESET_FLAG = path.join(DATA_DIR, 'claim-reset-used.json');
const CLAIM_RESET_CODE_HASH = process.env.CLAIM_RESET_CODE_HASH
  || 'c6cc81c3bed8a7896ce29387463dcce4174bfd361f157f2a82e1b103ebcf1ffb';
/* v2 (Dec 2, with the account merge): a FRESH one-time code,
 * because whether the v1 code was ever used is unknowable from
 * outside the volume — v2 works regardless. Its target is the
 * account holding the Gravl claim flag, which the merge has just
 * guaranteed is the merge survivor (the account with the history).
 * Own burn flag (claim-reset-used-v2.json), own rate-limit map;
 * the v1 door keeps its exact original semantics alongside. */
const CLAIM_RESET_V2_FLAG = path.join(DATA_DIR, 'claim-reset-used-v2.json');
const CLAIM_RESET_V2_CODE_HASH = process.env.CLAIM_RESET_CODE_HASH_V2
  || '683281cdb461c4ad1a0264506b8a7704ec28c59d89db3c35b628787c48624ecd';
const CLAIM_RESET_MAX_FAILS = 5;
const CLAIM_RESET_WINDOW_MS = 15 * 60 * 1000;
function claimResetRateLimited(fails, ip) {
  const rec = fails.get(ip);
  if (!rec) return false;
  if (Date.now() - rec.firstAt > CLAIM_RESET_WINDOW_MS) { fails.delete(ip); return false; }
  return rec.count >= CLAIM_RESET_MAX_FAILS;
}
function claimResetRecordFail(fails, ip) {
  const now = Date.now();
  const rec = fails.get(ip);
  if (!rec || now - rec.firstAt > CLAIM_RESET_WINDOW_MS) fails.set(ip, { count: 1, firstAt: now });
  else rec.count++;
}
function claimResetHandler({ flag, codeHash, tag }) {
  const fails = new Map(); // ip -> { count, firstAt }
  return (req, res) => {
    const ip = req.ip || 'unknown';
    if (fs.existsSync(flag)) {
      console.log(`[${tag}] refused — code already used (${new Date().toISOString()})`);
      return res.status(410).json({ error: 'That reset code has already been used — it only works once. Sign in with the new username and password you set with it.' });
    }
    if (claimResetRateLimited(fails, ip)) {
      console.log(`[${tag}] refused — rate limited (${new Date().toISOString()})`);
      return res.status(429).json({ error: 'Too many wrong codes — wait 15 minutes and try again.' });
    }
    const users = loadUsers();
    const ownerKey = users.meta && users.meta.gravlClaimedBy;
    if (!ownerKey || !users.users[ownerKey]) {
      console.log(`[${tag}] refused — no claim owner on this volume (${new Date().toISOString()})`);
      return res.status(409).json({ error: 'There is no account holding the workout history on this app yet, so there is nothing to reset.' });
    }
    const { code, username, password } = req.body || {};
    const submitted = typeof code === 'string'
      ? crypto.createHash('sha256').update(code.trim().toUpperCase(), 'utf8').digest()
      : null;
    const expected = Buffer.from(codeHash, 'hex');
    if (!submitted || submitted.length !== expected.length || !crypto.timingSafeEqual(submitted, expected)) {
      claimResetRecordFail(fails, ip);
      console.log(`[${tag}] failed attempt (${new Date().toISOString()})`);
      return res.status(401).json({ error: 'That code is not right — check it and try again.' });
    }
    // Code is right. Validate the NEW credentials before burning anything,
    // so a form mistake never spends the one-time code.
    const display = String(username || '').trim();
    if (!USERNAME_RE.test(display)) {
      return res.status(400).json({ error: 'username must be 3-24 characters: letters, numbers, _ . -' });
    }
    if (typeof password !== 'string' || password.length < MIN_PASSWORD_LEN) {
      return res.status(400).json({ error: `password must be at least ${MIN_PASSWORD_LEN} characters` });
    }
    const newKey = usernameKey(display);
    if (newKey !== ownerKey && users.users[newKey]) {
      return res.status(409).json({ error: 'that username is taken — pick another' });
    }
    // Apply: rename + rehash the claim-owner record, carry the Gravl
    // claim and the account's store to the new key, and kill every
    // session the account had (current key-based and legacy name-based).
    const oldName = users.users[ownerKey].name;
    delete users.users[ownerKey];
    users.users[newKey] = { name: display, ...hashPassword(password), set_at: new Date().toISOString() };
    users.meta.gravlClaimedBy = newKey;
    saveUsers(users);
    if (newKey !== ownerKey) {
      const all = loadAllStores();
      if (all.accounts[ownerKey]) {
        all.accounts[newKey] = all.accounts[ownerKey];
        delete all.accounts[ownerKey];
        writeJson(STORES_FILE, all);
      }
    }
    const sessions = loadSessions();
    let swept = false;
    for (const [token, s] of Object.entries(sessions)) {
      if (s && usernameKey(s.user) === ownerKey) { delete sessions[token]; swept = true; }
    }
    if (swept) writeJson(SESSIONS_FILE, sessions);
    // Burn the code — permanently, on the volume.
    writeJson(flag, { used_at: new Date().toISOString(), account_was: oldName, account_now: display });
    console.log(`[${tag}] success — claim-owner login reset (${new Date().toISOString()})`);
    setSessionCookie(res, createSession(newKey), req);
    res.json({ ok: true, username: display });
  };
}
app.post('/api/auth/claim-reset', claimResetHandler({ flag: CLAIM_RESET_FLAG, codeHash: CLAIM_RESET_CODE_HASH, tag: 'claim-reset' }));
app.post('/api/auth/claim-reset-v2', claimResetHandler({ flag: CLAIM_RESET_V2_FLAG, codeHash: CLAIM_RESET_V2_CODE_HASH, tag: 'claim-reset-v2' }));

/* ---------- app routes (the Space's actions, 1:1) ----------------------- */
app.get('/api/bootstrap', requireAuth, (req, res) => {
  const store = loadStore(req.userKey);
  const data = bootstrap(store);
  data.username = req.userName;
  /* The Admin nav item renders only for the owner — the account
   * holding the Gravl claim (the merge survivor). Everyone else's
   * bootstrap says false and the console endpoint refuses them. */
  data.isOwner = loadUsers().meta.gravlClaimedBy === req.userKey;
  /* The empty-History trap: training data is strictly per account,
   * and the imported Gravl history belongs to whichever account
   * claimed it. If THIS account has never completed a workout but
   * the claim owner's store holds the history, the History tab says
   * so (a count, never content) instead of a bare "nothing logged
   * yet" — the data exists; the athlete is signed in as someone
   * else. Diagnosis Dec 1: the live status endpoint confirms the
   * Gravl data was claimed (gravlClaimed: true), and Jordan's
   * in-app-browser context had already once returned an empty
   * program — a different account's store, not missing data. */
  data.historyHint = null;
  if (!store.workouts.some(w => w.status === 'completed')) {
    const claimedBy = loadUsers().meta.gravlClaimedBy;
    if (claimedBy && claimedBy !== req.userKey) {
      const n = loadStore(claimedBy).workouts.filter(w => w.status === 'completed').length;
      if (n > 0) data.historyHint = { claimedByOther: true, claimedWorkouts: n };
    }
  }
  res.json(data);
});

/* The signed-in account's own server-side counts — the History
 * tab's "On the server for this account" line. Session-auth only;
 * it returns the caller's own numbers and nobody else's, so the
 * athlete can see exactly what the server holds for the account
 * he is actually signed in as. */
app.get('/api/me/data-summary', requireAuth, (req, res) => {
  const users = loadUsers();
  const store = loadStore(req.userKey);
  res.json({
    username: req.userName,
    claimOwner: users.meta.gravlClaimedBy === req.userKey,
    ...accountDataSummary(store),
    merge: mergeReportSummary(),
    restore: restoreReportSummary(),
  });
});

/* The owner console's data: every account on the volume with the
 * same counts the data-summary uses, any stray store or pool that
 * still holds data, and the merge report. Owner-only — the
 * session must belong to the account holding the Gravl claim
 * (the merge survivor); any other signed-in account gets a plain
 * 403, and its bootstrap never flags the Admin nav item.
 * Read-only: nothing here writes. */
app.get('/api/admin/console', requireAuth, (req, res) => {
  const users = loadUsers();
  if (users.meta.gravlClaimedBy !== req.userKey) {
    return res.status(403).json({ error: 'the admin console belongs to the account that owns this app' });
  }
  const all = loadAllStores();
  const accounts = Object.keys(users.users).map(k => {
    const s = Object.assign(emptyStore(), all.accounts[k] || {});
    return {
      username: users.users[k].name,
      claimOwner: k === users.meta.gravlClaimedBy,
      current: k === req.userKey,
      ...accountDataSummary(s),
    };
  });
  const stray = [];
  for (const k of Object.keys(all.accounts)) {
    if (users.users[k]) continue;
    const s = Object.assign(emptyStore(), all.accounts[k] || {});
    const sum = accountDataSummary(s);
    if (sum.workoutsTotal || sum.prs || sum.exercisesInHistory || sum.hasProgram || sum.hasProfile) {
      stray.push({ label: `Store "${k}" — no account`, ...sum });
    }
  }
  const poolSum = accountDataSummary(Object.assign(emptyStore(), all.pool || {}));
  if (poolSum.workoutsTotal || poolSum.prs || poolSum.exercisesInHistory || poolSum.hasProgram || poolSum.hasProfile) {
    stray.push({ label: 'Unclaimed pool — no account', ...poolSum });
  }
  const cons = readJson(CONSOLIDATION_FLAG, null);
  res.json({
    accounts,
    stray,
    merge: mergeReportSummary(),
    restore: restoreReportSummary(),
    consolidation: cons ? {
      at: cons.at || null, survivor: cons.survivor || null,
      deleted: (cons.deleted || []).map(d => (d && d.username) || String(d)),
      aborted: (cons.aborted || []).map(a => (a && a.username) || String(a)),
    } : null,
  });
});

function validOnboarding(b) {
  return b && typeof b.goal === 'string' && b.goal.length >= 1
    && typeof b.experience === 'string' && b.experience.length >= 1
    && Number.isInteger(b.daysPerWeek) && b.daysPerWeek >= 1 && b.daysPerWeek <= 7
    && Array.isArray(b.equipment)
    && typeof b.limitations === 'string'
    && Number.isInteger(b.sessionMinutes) && b.sessionMinutes >= 20 && b.sessionMinutes <= 180
    && (b.split === undefined || SPLIT_OPTIONS.includes(b.split))
    && (b.splitCustom === undefined || typeof b.splitCustom === 'string');
}

async function installProgram(store, gen, source) {
  for (const p of store.programs) p.isActive = 0;
  store.workouts = store.workouts.filter(w => w.status !== 'planned' && w.status !== 'active');
  const prog = {
    id: store.nextId.program++,
    name: gen.name, summary: gen.summary, rationale: gen.rationale,
    weeklySplit: gen.weeklySplit, progressionRule: gen.progressionRule,
    structureJson: JSON.stringify(gen.days), isActive: 1, source,
    createdAt: new Date().toISOString(),
  };
  store.programs.push(prog);
  const effP = effectiveProfile(store.profile);
  createWeekWorkouts(store, prog.id, gen, 0, {
    seedFromHistory: true,
    profile: effP,
    weekdays: weekdayNums(effP),
    pace: effP ? effP.progressionPace : undefined,
  });
  return prog;
}

app.post('/api/onboarding', requireAuth, asyncRoute(async (req, res) => {
  const args = req.body || {};
  if (!validOnboarding(args)) return res.status(400).json({ error: 'onboarding answers are incomplete or out of range' });
  const store0 = loadStore(req.userKey);
  /* The questionnaire covers the basics plus the split. Everything
   * else the athlete already saved in Workout Settings — split
   * detail, set/rep schemes, focused/excluded muscles, toggles —
   * carries INTO generation and INTO the saved profile. The old
   * handler replaced the profile with the six basic fields, so an
   * existing user who re-ran this form silently lost their split
   * and every saved setting, and the rebuild ignored all of it. */
  const prev = store0.profile ? effectiveProfile(store0.profile) : null;
  const genProfile = {
    ...(prev || {}),
    goal: args.goal, experience: args.experience, daysPerWeek: args.daysPerWeek,
    equipment: args.equipment, limitations: args.limitations, sessionMinutes: args.sessionMinutes,
    split: args.split !== undefined ? args.split : (prev ? prev.split : 'Auto'),
    splitCustom: typeof args.splitCustom === 'string' ? args.splitCustom.slice(0, 160) : (prev ? prev.splitCustom : ''),
  };
  let gen;
  try {
    gen = await ai.generateProgram(genProfile, generationHistory(store0));
  } catch (e) {
    return res.status(502).json({ error: `program generation failed: ${e.message}` });
  }
  const store = loadStore(req.userKey);
  const now = new Date().toISOString();
  store.profile = {
    goal: genProfile.goal, experience: genProfile.experience, daysPerWeek: genProfile.daysPerWeek,
    equipment: genProfile.equipment, limitations: genProfile.limitations, sessionMinutes: genProfile.sessionMinutes,
    split: genProfile.split, splitCustom: genProfile.splitCustom,
    variety: genProfile.variety || 'Consistent',
    setsOptions: genProfile.setsOptions || [], repRanges: genProfile.repRanges || [],
    repStyle: genProfile.repStyle || 'Standard', deload: genProfile.deload || 'None',
    focusedMuscles: genProfile.focusedMuscles || [], excludedMuscles: genProfile.excludedMuscles || [],
    warmup: !!genProfile.warmup, stretching: !!genProfile.stretching, supersets: !!genProfile.supersets,
    dropsets: !!genProfile.dropsets, warmupSets: !!genProfile.warmupSets,
    restTimer: genProfile.restTimer !== false,
    restSeconds: prev ? prev.restSeconds : 90,
    restAutoStart: prev ? prev.restAutoStart : true,
    units: prev ? prev.units : 'lb',
    equipmentAccess: prev ? prev.equipmentAccess : 'Full gym',
    trainingDays: prev ? prev.trainingDays : [],
    progressionPace: prev ? prev.progressionPace : 'Standard',
    cardioFinisher: prev ? prev.cardioFinisher : '',
    cardioMinutes: prev ? prev.cardioMinutes : 20,
    absFinisher: prev ? !!prev.absFinisher : !!genProfile.absFinisher,
    blockedExercises: prev ? prev.blockedExercises : [],
    appearance: prev ? prev.appearance : 'Auto',
    source: (store.profile && store.profile.source) || 'onboarding',
    createdAt: (store.profile && store.profile.createdAt) || now, updatedAt: now,
    settingsV2: true,
  };
  const prog = await installProgram(store, gen.program, gen.source);
  store.coachMessages.push({
    id: store.nextId.coachMessage++, role: 'assistant',
    content: `Your program is built: ${gen.program.name}. ${gen.program.rationale} Ask me anything about it — why an exercise is in there, swaps, soreness, whatever comes up in the gym.`,
    suggestionJson: '', applied: 0, createdAt: now,
  });
  saveStore(store);
  res.json({ ok: true, programName: prog.name });
}));

app.post('/api/regenerate', requireAuth, asyncRoute(async (req, res) => {
  const steer = typeof (req.body || {}).steer === 'string' ? req.body.steer.slice(0, 500) : '';
  const store0 = loadStore(req.userKey);
  if (!store0.profile) return res.status(400).json({ error: 'Complete onboarding first.' });
  let gen;
  try {
    gen = await ai.generateProgram(effectiveProfile(store0.profile), { regenerate: true, steer, ...generationHistory(store0) });
  } catch (e) {
    return res.status(502).json({ error: `program generation failed: ${e.message}` });
  }
  const store = loadStore(req.userKey);
  const prog = await installProgram(store, gen.program, gen.source);
  saveStore(store);
  res.json({ ok: true, programName: prog.name });
}));

/* ---------- settings: update the profile, rebuild the planned week ----
 * The Settings screen's save. The basics are validated exactly like
 * onboarding; the training settings are validated against their option
 * sets. When anything that shapes generation changed, the planned week
 * is rebuilt through the same generate + install path onboarding uses —
 * completed history, PRs, and exercise history are never touched. When
 * only non-generation fields changed (e.g. the rest-timer preference),
 * the profile saves alone and the coach still sees the new values on
 * its next message (it reads the profile fresh every turn). */
function parseSettings(b, current) {
  if (!validOnboarding(b)) return null;
  const pick = (val, options, cur) => (val === undefined ? cur : (options.includes(val) ? val : undefined));
  const split = pick(b.split, SPLIT_OPTIONS, current.split);
  const variety = pick(b.variety, VARIETY_OPTIONS, current.variety);
  const repStyle = pick(b.repStyle, REP_STYLE_OPTIONS, current.repStyle);
  const deload = pick(b.deload, DELOAD_OPTIONS, current.deload);
  if (split === undefined || variety === undefined || repStyle === undefined || deload === undefined) return null;
  const splitCustom = b.splitCustom === undefined ? current.splitCustom
    : (typeof b.splitCustom === 'string' ? b.splitCustom.slice(0, 160) : null);
  if (splitCustom === null) return null;
  const setsOptions = b.setsOptions === undefined ? current.setsOptions : cleanSetsOptions(b.setsOptions);
  const repRanges = b.repRanges === undefined ? current.repRanges : cleanRepRanges(b.repRanges);
  const focusedRaw = b.focusedMuscles === undefined ? current.focusedMuscles : cleanMuscles(b.focusedMuscles);
  const excludedRaw = b.excludedMuscles === undefined ? current.excludedMuscles : cleanMuscles(b.excludedMuscles);
  if (setsOptions === null || repRanges === null || focusedRaw === null || excludedRaw === null) return null;
  const bool = (val, cur) => (val === undefined ? cur : !!val);
  const units = pick(b.units, UNIT_OPTIONS, current.units);
  const equipmentAccess = pick(b.equipmentAccess, ACCESS_OPTIONS, current.equipmentAccess);
  const progressionPace = pick(b.progressionPace, PACE_OPTIONS, current.progressionPace);
  const appearance = pick(b.appearance, APPEARANCE_OPTIONS, current.appearance);
  const restSeconds = b.restSeconds === undefined ? current.restSeconds
    : (REST_SECONDS_OPTIONS.includes(b.restSeconds) ? b.restSeconds : undefined);
  const cardioFinisher = b.cardioFinisher === undefined ? current.cardioFinisher
    : (b.cardioFinisher === '' || CARDIO_OPTIONS.includes(b.cardioFinisher) ? b.cardioFinisher : undefined);
  const cardioMinutes = b.cardioMinutes === undefined ? current.cardioMinutes
    : (Number.isInteger(b.cardioMinutes) ? Math.min(120, Math.max(5, b.cardioMinutes)) : undefined);
  const trainingDays = b.trainingDays === undefined ? current.trainingDays : cleanWeekdays(b.trainingDays);
  const blockedExercises = b.blockedExercises === undefined ? current.blockedExercises : cleanBlocked(b.blockedExercises);
  if (units === undefined || equipmentAccess === undefined || progressionPace === undefined || appearance === undefined
    || restSeconds === undefined || cardioFinisher === undefined || cardioMinutes === undefined
    || trainingDays === null || blockedExercises === null) return null;
  return {
    goal: b.goal, experience: b.experience, daysPerWeek: b.daysPerWeek,
    equipment: b.equipment, limitations: b.limitations, sessionMinutes: b.sessionMinutes,
    split, splitCustom, variety, repStyle, deload, setsOptions, repRanges,
    // Excluded wins any overlap — a muscle can't be both.
    focusedMuscles: focusedRaw.filter(m => !excludedRaw.includes(m)),
    excludedMuscles: excludedRaw,
    warmup: bool(b.warmup, current.warmup), stretching: bool(b.stretching, current.stretching),
    supersets: bool(b.supersets, current.supersets), dropsets: bool(b.dropsets, current.dropsets),
    warmupSets: bool(b.warmupSets, current.warmupSets), restTimer: bool(b.restTimer, current.restTimer),
    restSeconds, restAutoStart: bool(b.restAutoStart, current.restAutoStart),
    units, equipmentAccess, trainingDays, progressionPace,
    cardioFinisher, cardioMinutes, absFinisher: bool(b.absFinisher, current.absFinisher), blockedExercises, appearance,
  };
}

function generationSignature(p) {
  return JSON.stringify([
    p.goal, p.experience, p.daysPerWeek, [...p.equipment].sort(), p.limitations, p.sessionMinutes,
    p.split, p.splitCustom, p.variety, p.setsOptions, p.repRanges, p.repStyle, p.deload,
    p.focusedMuscles, p.excludedMuscles, p.warmup, p.stretching, p.supersets, p.dropsets, p.warmupSets,
    // Round-3 fields that change what generation produces. NOT here
    // (display/session-only, saving them must not rebuild the week):
    // units, restSeconds, restAutoStart, appearance.
    p.equipmentAccess, p.trainingDays, p.progressionPace, p.cardioFinisher, p.cardioMinutes, p.absFinisher, p.blockedExercises,
  ]);
}

app.post('/api/profile', requireAuth, asyncRoute(async (req, res) => {
  const store0 = loadStore(req.userKey);
  if (!store0.profile) return res.status(400).json({ error: 'Complete onboarding first.' });
  const parsed = parseSettings(req.body || {}, effectiveProfile(store0.profile));
  if (!parsed) return res.status(400).json({ error: 'settings are incomplete or out of range' });
  const regen = generationSignature(effectiveProfile(store0.profile)) !== generationSignature(parsed);
  let gen = null;
  if (regen) {
    try {
      gen = await ai.generateProgram(parsed, { regenerate: true, steer: '', ...generationHistory(store0) });
    } catch (e) {
      return res.status(502).json({ error: `program generation failed: ${e.message}` });
    }
  }
  const store = loadStore(req.userKey);
  const now = new Date().toISOString();
  store.profile = {
    ...parsed,
    source: store.profile.source,
    createdAt: store.profile.createdAt || now, updatedAt: now,
    settingsV2: true,
  };
  let programName = null;
  if (gen) {
    const prog = await installProgram(store, gen.program, gen.source);
    programName = prog.name;
  }
  saveStore(store);
  res.json({ ok: true, regenerated: !!gen, programName });
}));

function findWorkout(store, id) { return store.workouts.find(w => w.id === Number(id)) || null; }

/* The set logger posts the whole exercise list as a JSON string.
 * Anything else — a non-array, a missing sets list, a multi-megabyte
 * blob — used to be stored verbatim and could blank the Today screen
 * (the client assumes every exercise has a sets array). */
const MAX_SET_WEIGHT_LB = 2000;
const MAX_SET_REPS = 200;
function validLoggedExercises(raw) {
  if (typeof raw !== 'string' || raw.length > 500000) return false;
  let v;
  try { v = JSON.parse(raw); } catch { return false; }
  if (!Array.isArray(v) || v.length > 40) return false;
  return v.every(ex => {
    if (!ex || typeof ex.name !== 'string' || ex.name.length > 80 || !Array.isArray(ex.sets) || ex.sets.length > 20) return false;
    return ex.sets.every(s => {
      if (!s || typeof s !== 'object') return false;
      if (s.actualWeight !== null && s.actualWeight !== undefined && s.actualWeight !== '') {
        const w = Number(s.actualWeight);
        if (!Number.isFinite(w) || w < 0 || w > MAX_SET_WEIGHT_LB) return false;
      }
      if (s.actualReps !== null && s.actualReps !== undefined && s.actualReps !== '') {
        const r = Number(s.actualReps);
        if (!Number.isFinite(r) || r < 0 || r > MAX_SET_REPS) return false;
      }
      return true;
    });
  });
}
function recordSessionBests(store, workout) {
  if (!store.prs) store.prs = [];
  const date = String(workout.completedAt || workout.createdAt || '').slice(0, 10);
  for (const ex of safeParse(workout.exercisesJson, [])) {
    const done = (ex.sets || []).filter(s => s && s.done && Number(s.actualWeight) > 0);
    if (!done.length || !ex.name) continue;
    const top = done.reduce((a, b) => {
      const bw = Number(b.actualWeight) || 0;
      const aw = Number(a.actualWeight) || 0;
      if (bw > aw) return b;
      if (bw === aw && (Number(b.actualReps) || 0) > (Number(a.actualReps) || 0)) return b;
      return a;
    });
    const weight = Math.round(Number(top.actualWeight) * 10) / 10;
    const reps = Number.isFinite(Number(top.actualReps)) ? Number(top.actualReps) : null;
    const existing = store.prs.find(p => p.exercise === ex.name);
    if (!existing) store.prs.push({ exercise: ex.name, weight, reps, date });
    else if (weight > existing.weight || (weight === existing.weight && (reps || 0) > (existing.reps || 0))) {
      existing.weight = weight;
      existing.reps = reps;
      existing.date = date;
    }
  }
  store.exerciseHistory = computeExerciseHistory(store);
}

app.post('/api/workouts/:id/start', requireAuth, (req, res) => {
  const store = loadStore(req.userKey);
  const w = findWorkout(store, req.params.id);
  if (!w) return res.status(404).json({ error: 'Workout not found.' });
  for (const x of store.workouts) if (x.status === 'active') x.status = 'planned';
  w.status = 'active';
  saveStore(store);
  res.json({ ok: true });
});

app.post('/api/workouts/:id/update', requireAuth, (req, res) => {
  const store = loadStore(req.userKey);
  const w = findWorkout(store, req.params.id);
  if (!w) return res.status(404).json({ error: 'Workout not found.' });
  if (!validLoggedExercises(req.body && req.body.exercisesJson)) {
    return res.status(400).json({ error: 'exercisesJson must be a JSON array of exercises, each with a name and a sets array' });
  }
  w.exercisesJson = req.body.exercisesJson;
  saveStore(store);
  res.json({ ok: true });
});

/* Today's body weight lives on the day's workout record (Jordan,
 * Dec 4, 2026): every exercise card shows it, one entry from any
 * card sets it for the whole day. Stored in pounds like every other
 * weight in the app; the client converts for kg athletes. A null
 * weight clears it. */
app.post('/api/workouts/:id/bodyweight', requireAuth, (req, res) => {
  const store = loadNutritionStore(req.userKey);
  const w = findWorkout(store, req.params.id);
  if (!w) return res.status(404).json({ error: 'Workout not found.' });
  const raw = (req.body || {}).weight;
  if (raw === null || raw === undefined) {
    w.bodyWeight = null;
    saveStore(store);
    return res.json({ ok: true, bodyWeight: null });
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 30 || n > 1500) {
    return res.status(400).json({ error: 'Body weight must be a number between 30 and 1500 lb.' });
  }
  w.bodyWeight = Math.round(n * 10) / 10;
  nutrition.ensureNutrition(store, ymdInZone(new Date(), currentTimeZone()));
  saveStore(store);
  res.json({ ok: true, bodyWeight: w.bodyWeight });
});

/* Next-set weight (Jordan, Dec 4, 2026): after a set is logged, the
 * coach picks the weight for the next set of that exercise. The
 * client sends the set just logged (it has fresher state than the
 * debounced save), the server adds the exercise's history, and
 * ai.suggestNextSetWeight answers — model when it can, the built-in
 * rule when it can't. The client pre-fills the rule's answer
 * instantly and only swaps in this answer if the box is untouched,
 * so logging never waits on the model. */
app.post('/api/workouts/:id/next-set-weight', requireAuth, asyncRoute(async (req, res) => {
  const store = loadStore(req.userKey);
  const w = findWorkout(store, req.params.id);
  if (!w) return res.status(404).json({ error: 'Workout not found.' });
  const b = req.body || {};
  const justWeight = Number(b.weight);
  const justReps = Number(b.reps);
  if (!Number.isFinite(justWeight) || !(justWeight > 0) || !Number.isFinite(justReps)) {
    return res.json({ ok: true, weight: null, source: 'fallback' });
  }
  const name = typeof b.exerciseName === 'string' ? b.exerciseName.slice(0, 80) : '';
  const muscle = typeof b.muscle === 'string' ? b.muscle.slice(0, 40) : '';
  const targetReps = typeof b.targetReps === 'string' ? b.targetReps.slice(0, 20) : '';
  const todaySets = Array.isArray(b.todaySets)
    ? b.todaySets.slice(0, 12)
      .map(s => ({ weight: Number(s && s.weight) || 0, reps: Number(s && s.reps) || 0 }))
      .filter(s => s.weight > 0)
    : [];
  const history = name ? (computeExerciseHistory(store)[name] || null) : null;
  try {
    const out = await ai.suggestNextSetWeight({
      exerciseName: name, muscle, justWeight, justReps, targetReps, todaySets, history,
    });
    return res.json({ ok: true, weight: out.weight, source: out.source });
  } catch {
    return res.json({
      ok: true, source: 'fallback',
      weight: ai.nextSetFallbackWeight({ weight: justWeight, reps: justReps, targetReps, muscle }),
    });
  }
}));

app.post('/api/workouts/:id/complete', requireAuth, asyncRoute(async (req, res) => {
  const durationSec = Number.isInteger((req.body || {}).durationSec) ? Math.min(86400, Math.max(0, req.body.durationSec)) : 0;
  const store = loadStore(req.userKey);
  const workout = findWorkout(store, req.params.id);
  if (!workout) return res.status(404).json({ error: 'Workout not found.' });
  workout.status = 'completed';
  workout.completedAt = new Date().toISOString();
  workout.durationSec = durationSec || null;
  recordSessionBests(store, workout);

  // Find or create the next planned workout (new week cloned from the
  // program when this week is done) — same flow as the Space.
  let next = store.workouts.filter(w => w.status === 'planned').sort((a, b) => a.id - b.id)[0] || null;
  if (!next) {
    const prog = activeProgram(store);
    if (prog) {
      const days = safeParse(prog.structureJson, []);
      if (days.length) {
        const effP = effectiveProfile(store.profile);
        createWeekWorkouts(store, prog.id, {
          name: prog.name, summary: prog.summary, rationale: prog.rationale,
          weeklySplit: prog.weeklySplit, progressionRule: prog.progressionRule, days,
        }, 1, {
          seedFromHistory: true,
          profile: effP,
          weekdays: weekdayNums(effP),
          pace: effP ? effP.progressionPace : undefined,
        });
        next = store.workouts.filter(w => w.status === 'planned').sort((a, b) => a.id - b.id)[0] || null;
      }
    }
  }
  if (!next) { saveStore(store); return res.json({ ok: true, adaptation: null }); }

  const nextPlanned = safeParse(next.exercisesJson, []).map(e => ({
    name: e.name, muscle: e.muscle, sets: (e.sets ?? []).length || 3,
    reps: e.sets?.[0]?.reps ?? '8-10', targetWeight: e.sets?.[0]?.targetWeight ?? 'RPE 7',
    restSeconds: e.restSeconds ?? 90, notes: e.notes ?? '',
  }));

  let adapted;
  try {
    adapted = await ai.adaptNextSession({
      profile: effectiveProfile(store.profile),
      completedWorkout: { title: workout.title, focus: workout.focus, perfByExercise: perfByExercise(workout) },
      perfText: perfSummary(workout),
      nextWorkout: { title: next.title, focus: next.focus },
      nextPlanned,
    });
  } catch {
    saveStore(store);
    return res.json({ ok: true, adaptation: null });
  }

  const nextLogged = toLogged(adapted && adapted.adaptation && adapted.adaptation.nextExercises);
  if (!nextLogged.length) { saveStore(store); return res.json({ ok: true, adaptation: null }); }
  next.exercisesJson = JSON.stringify(nextLogged);
  next.aiNote = adapted.adaptation.explanation;
  store.adjustments.push({
    id: store.nextId.adjustment++,
    workoutId: workout.id, nextWorkoutId: next.id,
    title: `Next session adjusted: ${next.title}`,
    explanation: adapted.adaptation.explanation,
    detailJson: JSON.stringify(adapted.adaptation.changes),
    source: adapted.source,
    createdAt: new Date().toISOString(),
  });
  saveStore(store);
  res.json({
    ok: true,
    adaptation: {
      explanation: adapted.adaptation.explanation,
      nextTitle: next.title,
      changesJson: JSON.stringify(adapted.adaptation.changes),
    },
  });
}));

app.post('/api/workouts/:id/skip', requireAuth, (req, res) => {
  const store = loadStore(req.userKey);
  const w = findWorkout(store, req.params.id);
  if (!w) return res.status(404).json({ error: 'Workout not found.' });
  w.status = 'skipped';
  saveStore(store);
  res.json({ ok: true });
});

app.delete('/api/workouts/:id', requireAuth, (req, res) => {
  const store = loadStore(req.userKey);
  if (!findWorkout(store, req.params.id)) return res.status(404).json({ error: 'Workout not found.' });
  store.workouts = store.workouts.filter(w => w.id !== Number(req.params.id));
  saveStore(store);
  res.json({ ok: true });
});

/* ---------- coach program edits ---------------------------------------
 * Plain-language program edits — "remove all barbell exercises and
 * replace them with smith machine exercises", "add 20 minutes on the
 * treadmill at 10 incline" — are EXECUTED by the app, not proposed as
 * a suggestion card the athlete has to notice and tap (the old flow:
 * coach talked, a suggestion JSON sat on the message, and even a
 * tapped Apply rewrote exactly one workout while the program
 * template — and therefore every future week — kept the old lifts).
 * Two sources produce the same structured edit: the live model's
 * `edit` field (validated by ai.sanitizeCoachEdit) and the
 * deterministic parser below, which covers the common phrasings on
 * any engine, model or not. Either way applyProgramEdit runs: the
 * active program's template days AND every planned/active workout
 * instance change together, completed history is never touched, and
 * the reply reports the applier's own counts — never the model's. */
const EQUIPMENT_TOKENS = [
  { re: /smith\s*machine/i, match: 'smith machine', stem: 'Smith Machine' },
  { re: /barbell/i, match: 'barbell', stem: 'Barbell' },
  { re: /dumbbell/i, match: 'dumbbell', stem: 'Dumbbell' },
  { re: /kettlebell/i, match: 'kettlebell', stem: 'Kettlebell' },
  { re: /cable/i, match: 'cable', stem: 'Cable' },
  { re: /machine/i, match: 'machine', stem: 'Machine' },
];

function detectCoachEdit(content) {
  const lower = String(content || '').toLowerCase();
  // Add a cardio finisher: an add-verb + a device + a duration.
  const device = [
    { re: /treadmill/, name: 'Treadmill' },
    { re: /stair\s?(master|climber)/, name: 'Stair Climber' },
    { re: /rowing machine|rower/, name: 'Rowing Machine' },
    { re: /elliptical/, name: 'Elliptical' },
    { re: /stationary bike|\bbike\b|cycling/, name: 'Stationary Bike' },
  ].find(d => d.re.test(lower));
  const mins = lower.match(/(\d{1,3})\s*(?:min|minute)/);
  if (/\b(add|include|put|append|finish|throw in|stick)\b/.test(lower) && device && mins) {
    const minutes = Math.min(180, Math.max(1, parseInt(mins[1], 10)));
    const inc = lower.match(/incline\s*(?:of|at)?\s*(\d{1,2})/) || lower.match(/(\d{1,2})\s*(?:%|incline)/);
    const spd = lower.match(/(\d+(?:\.\d+)?)\s*(?:mph|speed)/);
    const bits = [];
    let target = 'Steady effort';
    if (inc) { target = `Incline ${inc[1]}`; bits.push(`incline ${inc[1]}`); }
    if (spd) { target = target === 'Steady effort' ? `${spd[1]} mph` : `${target} · ${spd[1]} mph`; bits.push(`${spd[1]} mph`); }
    return {
      kind: 'add_exercise', where: 'finisher',
      exercise: {
        name: device.name, muscle: 'Cardio', sets: 1, reps: `${minutes} min`,
        targetWeight: target, restSeconds: 0,
        notes: `Finisher — ${minutes} minutes${bits.length ? ` at ${bits.join(', ')}` : ''}.`,
      },
    };
  }
  // Replace or remove a whole equipment class.
  const hits = [];
  for (const t of EQUIPMENT_TOKENS) {
    const m = t.re.exec(lower);
    if (m) hits.push({ ...t, idx: m.index });
  }
  const filtered = hits
    .filter(ht => !(ht.match === 'machine' && hits.some(o => o.match === 'smith machine' && ht.idx > o.idx && ht.idx < o.idx + 14)))
    .sort((a, b) => a.idx - b.idx);
  const editVerb = /(remove|replace|swap|change|switch|drop|get rid|no more|instead of)/.test(lower);
  if (editVerb && filtered.length >= 2 && filtered[0].match !== filtered[filtered.length - 1].match) {
    return { kind: 'replace_all', matchName: filtered[0].match, stem: filtered[filtered.length - 1].stem };
  }
  if (filtered.length === 1 && /(remove|drop|get rid|no more|delete|take out)/.test(lower) && !/\bwith\b|\bfor\b/.test(lower)) {
    return { kind: 'remove_exercise', matchName: filtered[0].match };
  }
  return null;
}

function renameByStem(name, matchName, stem) {
  const i = name.toLowerCase().indexOf(matchName);
  if (i < 0) return null;
  return (name.slice(0, i) + stem + name.slice(i + matchName.length)).replace(/\s+/g, ' ').trim();
}

/* One exercise list (planned shape when logged=false, logged shape
 * when true) with the edit applied. Renames change the name only —
 * sets, targets, and anything already logged ride along untouched. */
function editExerciseList(list, edit, logged) {
  if (edit.kind === 'replace_all') {
    let changed = 0;
    const seen = new Set();
    const out = [];
    for (const ex of list) {
      const renamed = renameByStem(String(ex.name || ''), edit.matchName, edit.stem);
      // A rename that would land ON a blocked exercise doesn't happen:
      // the never-program list outranks even an explicit swap.
      const nx = renamed && !(edit.blocked && edit.blocked.has(renamed.toLowerCase())) ? { ...ex, name: renamed } : ex;
      const key = String(nx.name || '').toLowerCase();
      if (seen.has(key)) continue; // a rename landed on an exercise already there — one copy is enough
      seen.add(key);
      if (renamed) changed++;
      out.push(nx);
    }
    return { list: out, changed };
  }
  if (edit.kind === 'remove_exercise') {
    const m = edit.matchName.toLowerCase();
    const out = list.filter(ex => !String(ex.name || '').toLowerCase().includes(m));
    return { list: out, changed: list.length - out.length };
  }
  if (edit.kind === 'add_exercise') {
    const name = edit.exercise.name.toLowerCase();
    if (list.some(ex => String(ex.name || '').toLowerCase() === name)) return { list, changed: 0 };
    const entry = logged ? toLogged([edit.exercise])[0] : { ...edit.exercise };
    return { list: [...list, entry], changed: 1 };
  }
  return { list, changed: 0 };
}

function applyProgramEdit(store, edit) {
  const zero = { exercises: 0, days: 0, workouts: 0 };
  const prog = activeProgram(store);
  if (!prog) return { applied: false, counts: zero, summary: 'No program exists yet, so there was nothing to edit.' };
  /* The never-program list (Workout Settings) outranks coach edits:
   * an add of a blocked exercise is refused in plain words, and a
   * rename that would land on one is skipped (editExerciseList). */
  const effProf = effectiveProfile(store.profile);
  const blocked = new Set((effProf ? effProf.blockedExercises : []).map(n => n.toLowerCase()));
  if (edit.kind === 'add_exercise' && blocked.has(String(edit.exercise.name || '').toLowerCase())) {
    return {
      applied: false, counts: zero,
      summary: `${edit.exercise.name} is on your never-program list, so I didn't add it. Take it off the list in Workout Settings if you want it back.`,
    };
  }
  if (blocked.size) edit = { ...edit, blocked };
  const days = safeParse(prog.structureJson, []);
  let total = 0, daysHit = 0;
  const newDays = days.map(d => {
    const r = editExerciseList(Array.isArray(d.exercises) ? d.exercises : [], edit, false);
    if (r.changed) { daysHit++; total += r.changed; }
    return { ...d, exercises: r.list };
  });
  if (daysHit) prog.structureJson = JSON.stringify(newDays);
  let woHit = 0;
  for (const w of store.workouts) {
    if (w.programId !== prog.id || (w.status !== 'planned' && w.status !== 'active')) continue;
    const r = editExerciseList(safeParse(w.exercisesJson, []), edit, true);
    if (r.changed) { woHit++; w.exercisesJson = JSON.stringify(r.list); }
  }
  const counts = { exercises: total, days: daysHit, workouts: woHit };
  if (!total && !woHit) {
    return {
      applied: false, counts: zero,
      summary: edit.kind === 'add_exercise'
        ? `${edit.exercise.name} is already at the end of every workout — nothing to add.`
        : `No exercises matching "${edit.matchName}" in your program or upcoming workouts — nothing changed.`,
    };
  }
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  let summary;
  if (edit.kind === 'replace_all') {
    summary = `Swapped ${plural(total, edit.matchName + ' exercise')} for ${edit.stem} versions across ${plural(daysHit, 'program day')} and ${plural(woHit, 'upcoming workout')}. Completed history is untouched.`;
  } else if (edit.kind === 'remove_exercise') {
    summary = `Removed ${plural(total, edit.matchName + ' exercise')} from ${plural(daysHit, 'program day')} and ${plural(woHit, 'upcoming workout')}. Completed history is untouched.`;
  } else {
    summary = `Added ${edit.exercise.name} — ${edit.exercise.reps}${edit.exercise.targetWeight && edit.exercise.targetWeight !== 'Steady effort' ? ` · ${edit.exercise.targetWeight}` : ''} — to the end of ${plural(daysHit, 'program day')} and ${plural(woHit, 'upcoming workout')}.`;
  }
  return { applied: true, counts, summary };
}

app.post('/api/coach/send', requireAuth, asyncRoute(async (req, res) => {
  const content = (req.body || {}).content;
  if (typeof content !== 'string' || content.length < 1 || content.length > 2000) {
    return res.status(400).json({ error: 'content must be 1-2000 characters' });
  }
  const store = loadNutritionStore(req.userKey);
  store.coachMessages.push({
    id: store.nextId.coachMessage++, role: 'user', content, suggestionJson: '', applied: 0,
    createdAt: new Date().toISOString(),
  });

  const prof = effectiveProfile(store.profile);
  const prog = activeProgram(store);
  const active = store.workouts.find(w => w.status === 'active');
  const planned = store.workouts.filter(w => w.status === 'planned').sort((a, b) => a.id - b.id)[0];
  const target = active || planned || null;
  const recentDone = store.workouts.filter(w => w.status === 'completed').slice(-3).reverse();
  const convo = store.coachMessages.slice(-9).map(m => `${m.role === 'user' ? 'Athlete' : 'Coach'}: ${m.content}`).join('\n');
  const targetDesc = target
    ? `"${target.title}" (${target.focus}) — ${safeParse(target.exercisesJson, []).map(e => `${e.name} ${(e.sets ?? []).length}×${e.sets?.[0]?.reps ?? ''} @ ${e.sets?.[0]?.targetWeight ?? ''}`).join('; ')}`
    : 'No upcoming workout scheduled.';

  let result;
  try {
    result = await ai.coachReply({
      profile: prof, program: prog, target, targetDesc,
      recentDoneText: recentDone.map(w => `${w.title} on ${(w.completedAt || '').slice(0, 10)} — ${perfSummary(w)}`).join('\n\n'),
      historyDigestText: exerciseDigestText(store),
      nutritionText: nutrition.coachNutritionText(store, ymdInZone(new Date(), currentTimeZone())),
      convoText: convo,
    });
  } catch (e) {
    saveStore(store);
    return res.status(502).json({ error: `coach failed: ${e.message}` });
  }

  /* Program edits execute here — the deterministic parse of the
   * athlete's own words first (exact for the common phrasings, works
   * on any engine), the model's structured edit second. An executed
   * edit supersedes any one-workout suggestion from the same reply:
   * the suggestion was computed from the pre-edit state and applying
   * it later would stomp the edit. */
  const edit = detectCoachEdit(content) || ai.sanitizeCoachEdit(result.edit);
  const editOutcome = edit ? applyProgramEdit(store, edit) : null;

  const suggestion =
    !editOutcome && result.actionType !== 'none' && result.updatedExercises && result.updatedExercises.length && target
      ? JSON.stringify({ workoutId: target.id, workoutTitle: target.title, exercises: result.updatedExercises, actionType: result.actionType })
      : '';
  let replyText = result.reply;
  if (editOutcome) {
    replyText = result.source === 'ai' && replyText
      ? `${replyText}\n\n${editOutcome.applied ? '✓' : '—'} ${editOutcome.summary}`
      : `${editOutcome.applied ? 'Done' : 'Heads up'} — ${editOutcome.summary}`;
  }
  store.coachMessages.push({
    id: store.nextId.coachMessage++, role: 'assistant', content: replyText,
    suggestionJson: suggestion, applied: 0, createdAt: new Date().toISOString(),
  });
  saveStore(store);
  res.json({ ok: true, edit: editOutcome ? { applied: editOutcome.applied, summary: editOutcome.summary } : null });
}));

/* The exercise library for the Today screen's quick-edit picker:
 * the generation library plus the Smith-machine/cardio extras, plus
 * the athlete's own custom exercises (flagged custom so the picker
 * can group them under "Your exercises"). */
function exerciseShape(e, extra, custom) {
  return {
    name: e.name, muscle: e.muscle, sets: e.sets, reps: e.reps,
    restSeconds: e.restSeconds, cue: e.cue, extra: !!extra, custom: !!custom,
  };
}
app.get('/api/exercises', requireAuth, (req, res) => {
  const store = loadStore(req.userKey);
  const customs = Array.isArray(store.customExercises) ? store.customExercises : [];
  res.json({
    exercises: [
      ...ai.LIBRARY.map(e => exerciseShape(e, false, false)),
      ...ai.EXTRA_LIBRARY.map(e => exerciseShape(e, true, false)),
      ...customs.map(e => exerciseShape(e, false, true)),
    ],
  });
});

/* Add one of the athlete's own exercises to their library (Jordan,
 * Dec 7, 2026: "I need to be able to add a custom exercise"). Entries
 * live on the store as customExercises: [{ name, muscle, sets, reps,
 * restSeconds, cue, createdAt }] — created lazily by this endpoint
 * rather than in emptyStore, so stores that never use the feature
 * keep their exact on-disk shape. It is
 * stored on the athlete's own store, so it is theirs alone and it
 * survives across devices and workouts; the picker serves it back
 * through GET /api/exercises alongside the built-ins. A name that
 * already exists — built-in or custom — returns the existing entry
 * instead of making a duplicate, so the client can simply use what
 * comes back. Only the name is required; the rest defaults to a
 * plain 3 × 8-12 scheme the athlete can reshape in quick edits. */
app.post('/api/exercises/custom', requireAuth, (req, res) => {
  const b = req.body || {};
  const name = typeof b.name === 'string' ? b.name.trim().replace(/\s+/g, ' ') : '';
  if (!name || name.length > 60) {
    return res.status(400).json({ error: 'Give the exercise a name (up to 60 characters).' });
  }
  const key = name.toLowerCase();
  const builtin = [...ai.LIBRARY, ...ai.EXTRA_LIBRARY].find(e => e.name.toLowerCase() === key);
  if (builtin) {
    return res.json({ ok: true, existing: true, exercise: exerciseShape(builtin, ai.EXTRA_LIBRARY.includes(builtin), false) });
  }
  const store = loadStore(req.userKey);
  if (!Array.isArray(store.customExercises)) store.customExercises = [];
  const dupe = store.customExercises.find(e => e.name.toLowerCase() === key);
  if (dupe) return res.json({ ok: true, existing: true, exercise: exerciseShape(dupe, false, true) });
  if (store.customExercises.length >= 100) {
    return res.status(400).json({ error: 'Your exercise list is full (100 custom exercises).' });
  }
  const muscles = [...new Set([...ai.LIBRARY, ...ai.EXTRA_LIBRARY].map(e => e.muscle))];
  const muscle = muscles.includes(b.muscle) ? b.muscle : 'Other';
  const sets = Number.isInteger(b.sets) ? Math.min(10, Math.max(1, b.sets)) : 3;
  const reps = typeof b.reps === 'string' && b.reps.trim() ? b.reps.trim().slice(0, 12) : '8-12';
  const restSeconds = Number.isFinite(b.restSeconds) ? Math.min(600, Math.max(0, Math.round(b.restSeconds))) : 60;
  const cue = typeof b.cue === 'string' ? b.cue.trim().slice(0, 200) : '';
  const entry = { name, muscle, sets, reps, restSeconds, cue, createdAt: new Date().toISOString() };
  store.customExercises.push(entry);
  saveStore(store);
  res.json({ ok: true, existing: false, exercise: exerciseShape(entry, false, true) });
});

/* Merlin's door for applying a coach-style program edit directly —
 * the same IMPORT_SECRET gate and the same claim-owner routing as
 * the data imports, and the same applier the coach uses, so an edit
 * sent here behaves exactly like one the athlete asked for in chat.
 * Body: { edit: {...} } or { message: "plain-language request" }.
 * Completed history is never touched. */
app.post('/api/admin/coach-edit', (req, res) => {
  if (!importAllowed(req)) return res.status(401).json({ error: 'not authorized' });
  const b = req.body || {};
  const edit = ai.sanitizeCoachEdit(b.edit) || (typeof b.message === 'string' ? detectCoachEdit(b.message) : null);
  if (!edit) {
    return res.status(400).json({ error: 'send { edit: { kind: "replace_all" | "add_exercise" | "remove_exercise", ... } } or { message: "plain-language edit request" }' });
  }
  const store = loadStore(importOwner(req));
  const outcome = applyProgramEdit(store, edit);
  if (outcome.applied) saveStore(store);
  res.json({ ok: true, ...outcome });
});

/* The consolidation's proof surface: account usernames with
 * data-level counts only — no password hashes, no workout content.
 * Gated to the IMPORT_SECRET or the claim owner's own session (this
 * enumerates usernames, so a random signed-in user doesn't qualify).
 * Lets an outside check verify "exactly one Jordan account, history
 * intact, merlin-proof gone" after a deploy without signing in as
 * anyone. */
app.get('/api/admin/accounts-summary', (req, res) => {
  const secretOk = headerSecretOk(req);
  const key = sessionUserKey(req);
  const claimOk = !!key && loadUsers().meta.gravlClaimedBy === key;
  if (!secretOk && !claimOk) return res.status(401).json({ error: 'not authorized' });
  const users = loadUsers();
  const all = loadAllStores();
  const accounts = Object.keys(users.users).map(k => {
    const s = Object.assign(emptyStore(), all.accounts[k] || {});
    const completed = s.workouts.filter(w => w.status === 'completed');
    const setsLogged = completed.reduce(
      (n, w) => n + safeParse(w.exercisesJson, []).reduce((m, e) => m + ((e.sets || []).length), 0), 0);
    return {
      username: users.users[k].name,
      claimOwner: k === users.meta.gravlClaimedBy,
      workoutsTotal: s.workouts.length,
      workoutsCompleted: completed.length,
      setsLogged,
      exercisesInHistory: Object.keys(computeExerciseHistory(s)).length,
      prs: (s.prs || []).length,
      hasProfile: !!s.profile,
      hasProgram: (s.programs || []).length > 0,
    };
  });
  res.json({ accounts, consolidation: readJson(CONSOLIDATION_FLAG, null), merge: readJson(MERGE_V2_FLAG, null), restore: restoreReportSummary() });
});

app.post('/api/coach/apply', requireAuth, (req, res) => {
  const store = loadStore(req.userKey);
  const msg = store.coachMessages.find(m => m.id === Number((req.body || {}).messageId));
  if (!msg || !msg.suggestionJson) return res.status(400).json({ error: 'No suggestion on that message.' });
  const s = safeParse(msg.suggestionJson, { workoutId: 0, exercises: [] });
  if (!s.workoutId) return res.status(400).json({ error: 'Suggestion has no target workout.' });
  const w = findWorkout(store, s.workoutId);
  if (!w) return res.status(404).json({ error: 'Workout not found.' });
  const previous = safeParse(w.exercisesJson, []);
  const logged = toLogged(s.exercises);
  /* Applying a suggestion to the workout in progress must not erase
   * sets already logged: an exercise that survives the adjustment
   * keeps its logged sets exactly as they were. */
  for (const ne of logged) {
    const old = previous.find(e => e.name === ne.name);
    if (old && Array.isArray(old.sets) && old.sets.some(x => x.done || x.actualReps != null || x.actualWeight != null)) {
      ne.sets = old.sets;
    }
  }
  w.exercisesJson = JSON.stringify(logged);
  w.aiNote = 'Adjusted by your AI coach from your conversation.';
  msg.applied = 1;
  saveStore(store);
  res.json({ ok: true });
});

app.post('/api/substitutions', requireAuth, asyncRoute(async (req, res) => {
  const b = req.body || {};
  if (typeof b.exerciseName !== 'string' || !b.exerciseName || typeof b.reason !== 'string' || !b.reason || b.reason.length > 300) {
    return res.status(400).json({ error: 'exerciseName and a short reason are required' });
  }
  const store = loadStore(req.userKey);
  try {
    const eff = effectiveProfile(store.profile);
    const result = await ai.substitutions({
      exerciseName: b.exerciseName,
      muscle: typeof b.muscle === 'string' ? b.muscle : '',
      reason: b.reason,
      equipment: eff ? (eff.equipmentAccessTags || eff.equipment) : [],
      limitations: eff ? eff.limitations : '',
      excludedMuscles: eff ? eff.excludedMuscles : [],
      blockedExercises: eff ? eff.blockedExercises : [],
      experience: eff ? eff.experience : 'intermediate',
    });
    res.json({ alternatives: result.alternatives, source: result.source });
  } catch (e) {
    res.status(502).json({ error: `substitutions failed: ${e.message}` });
  }
}));

app.post('/api/replace-exercise', requireAuth, (req, res) => {
  const b = req.body || {};
  const store = loadStore(req.userKey);
  const w = findWorkout(store, b.workoutId);
  if (!w) return res.status(404).json({ error: 'Workout not found.' });
  const exs = safeParse(w.exercisesJson, []);
  const idx = exs.findIndex(e => e.name === b.oldName);
  if (idx < 0) return res.status(400).json({ error: 'Exercise not found in workout.' });
  const old = exs[idx];
  const sets = Number.isInteger(b.sets) ? Math.min(10, Math.max(1, b.sets)) : (old.sets || []).length || 3;
  exs[idx] = {
    name: String(b.newName || ''), muscle: String(b.muscle || ''),
    notes: b.cue || `Substitute for ${b.oldName}`,
    restSeconds: old.restSeconds ?? 90,
    sets: Array.from({ length: sets }, (_, i) => ({
      reps: String(b.reps || '8-12'),
      targetWeight: old.sets?.[i]?.targetWeight ?? 'RPE 7',
      actualReps: null, actualWeight: null, done: false,
    })),
  };
  w.exercisesJson = JSON.stringify(exs);
  saveStore(store);
  res.json({ ok: true });
});

app.post('/api/reset', requireAuth, (req, res) => {
  const store = emptyStore();
  storeOwners.set(store, req.userKey);
  saveStore(store);
  res.json({ ok: true });
});

/* ---------- meal prep, macros, grocery (per-user, DATA_DIR) ---------- */
function todayYmd() {
  return ymdInZone(new Date(), currentTimeZone());
}
function nutritionPayload(store) {
  return nutrition.nutritionOut(store, todayYmd());
}

app.get('/api/nutrition', requireAuth, (req, res) => {
  const store = loadNutritionStore(req.userKey);
  res.json(nutritionPayload(store));
});

app.post('/api/nutrition/targets', requireAuth, (req, res) => {
  const store = loadNutritionStore(req.userKey);
  const b = req.body || {};
  const next = nutrition.sanitizeTargets({ ...b, source: 'manual' }, store.nutrition.targets);
  store.nutrition.targets = { ...next, source: 'manual' };
  saveStore(store);
  res.json({ ok: true, nutrition: nutritionPayload(store) });
});

app.post('/api/nutrition/log', requireAuth, (req, res) => {
  const store = loadNutritionStore(req.userKey);
  const today = todayYmd();
  const b = req.body || {};
  let entry;
  if (b.mealId) {
    const meal = nutrition.mealById(store.nutrition.mealPlan, String(b.mealId));
    if (!meal) return res.status(404).json({ error: 'That meal is not on this week\'s plan.' });
    const already = nutrition.dayLogs(store.nutrition, today).find(x => x.mealId === meal.id);
    if (already) return res.json({ ok: true, nutrition: nutritionPayload(store) });
    entry = nutrition.sanitizeLogEntry({
      name: meal.name, calories: meal.calories, protein: meal.protein,
      carbs: meal.carbs, fat: meal.fat, source: 'plan', mealId: meal.id,
    }, store.nutrition.nextId.log++);
  } else {
    entry = nutrition.sanitizeLogEntry(b, store.nutrition.nextId.log++);
  }
  if (!entry) return res.status(400).json({ error: 'Give the food a name, calories, and protein.' });
  if (!Array.isArray(store.nutrition.logs[today])) store.nutrition.logs[today] = [];
  store.nutrition.logs[today].push(entry);
  saveStore(store);
  res.json({ ok: true, nutrition: nutritionPayload(store) });
});

app.post('/api/nutrition/unlog', requireAuth, (req, res) => {
  const store = loadNutritionStore(req.userKey);
  const today = todayYmd();
  const id = Number((req.body || {}).id);
  const mealId = typeof (req.body || {}).mealId === 'string' ? req.body.mealId : '';
  const list = Array.isArray(store.nutrition.logs[today]) ? store.nutrition.logs[today] : [];
  store.nutrition.logs[today] = list.filter(x => {
    if (Number.isInteger(id) && id > 0) return x.id !== id;
    if (mealId) return x.mealId !== mealId;
    return true;
  });
  saveStore(store);
  res.json({ ok: true, nutrition: nutritionPayload(store) });
});

app.post('/api/nutrition/plan/meal', requireAuth, (req, res) => {
  const store = loadNutritionStore(req.userKey);
  const b = req.body || {};
  const mealId = typeof b.mealId === 'string' ? b.mealId : '';
  const next = nutrition.applyMealEdit(store.nutrition.mealPlan, mealId, b);
  if (!next) return res.status(404).json({ error: 'That meal is not on this week\'s plan.' });
  store.nutrition.mealPlan = next;
  store.nutrition.grocery = nutrition.groceryFromPlan(next, store.nutrition.grocery);
  saveStore(store);
  res.json({ ok: true, nutrition: nutritionPayload(store) });
});

app.post('/api/nutrition/plan/refresh', requireAuth, asyncRoute(async (req, res) => {
  const store = loadNutritionStore(req.userKey);
  const weekStart = nutrition.mondayOf(todayYmd());
  const gen = await ai.generateMealPlan({ weekStart, targets: store.nutrition.targets });
  store.nutrition.mealPlan = gen.plan;
  store.nutrition.grocery = nutrition.groceryFromPlan(gen.plan, null);
  saveStore(store);
  res.json({ ok: true, source: gen.source, nutrition: nutritionPayload(store) });
}));

app.post('/api/nutrition/grocery/check', requireAuth, (req, res) => {
  const store = loadNutritionStore(req.userKey);
  const id = String((req.body || {}).id || '');
  const item = (store.nutrition.grocery.items || []).find(x => x.id === id);
  if (!item) return res.status(404).json({ error: 'That grocery item is not on the list.' });
  item.checked = !!(req.body || {}).checked;
  store.nutrition.grocery.updatedAt = new Date().toISOString();
  saveStore(store);
  res.json({ ok: true, nutrition: nutritionPayload(store) });
});

app.post('/api/nutrition/grocery/add', requireAuth, (req, res) => {
  const store = loadNutritionStore(req.userKey);
  const name = nutrition.cleanName((req.body || {}).name, 60);
  if (!name) return res.status(400).json({ error: 'Give the item a name.' });
  const items = store.nutrition.grocery.items || [];
  if (items.length >= 120) return res.status(400).json({ error: 'The grocery list is full.' });
  items.push({
    id: `g-c-${Date.now()}`,
    name,
    qty: nutrition.cleanName((req.body || {}).qty, 40),
    section: nutrition.cleanSection((req.body || {}).section),
    checked: false,
    custom: true,
  });
  store.nutrition.grocery.items = items;
  store.nutrition.grocery.updatedAt = new Date().toISOString();
  saveStore(store);
  res.json({ ok: true, nutrition: nutritionPayload(store) });
});

app.post('/api/nutrition/grocery/reset', requireAuth, (req, res) => {
  const store = loadNutritionStore(req.userKey);
  store.nutrition.grocery = nutrition.groceryFromPlan(store.nutrition.mealPlan, null);
  saveStore(store);
  res.json({ ok: true, nutrition: nutritionPayload(store) });
});

/* ---------- Gravl import ------------------------------------------------
 * Accepts Jordan's Gravl data as one JSON document and loads it as his
 * starting data: profile (skips onboarding), program (becomes active,
 * first week of planned workouts is built from its days), history (past
 * workouts, stored as completed), prs (personal records).
 *
 * Doors: a signed-in session, OR the x-import-secret header matching
 * the IMPORT_SECRET env var (for the data-gathering task to feed it).
 * The same shape dropped at DATA_DIR/import.json is applied once at
 * boot (only while no profile exists yet) and renamed to
 * import.applied.json so it never applies twice.
 * Full shape: README.md, "Gravl import". */
function importAllowed(req) {
  if (signedIn(req)) return true;
  if (headerSecretOk(req)) return true;
  return false;
}
// Where an import lands: a signed-in user imports into their own space;
// a secret-door import lands with the Gravl claim owner, or in the
// unclaimed pool if nobody has registered yet.
function importOwner(req) {
  const key = sessionUserKey(req);
  if (key) return key;
  return loadUsers().meta.gravlClaimedBy || POOL;
}

function validPlannedExercise(e) {
  return e && typeof e.name === 'string' && typeof e.muscle === 'string'
    && Number.isFinite(e.sets) && typeof e.reps === 'string'
    && typeof e.targetWeight === 'string' && Number.isFinite(e.restSeconds)
    && typeof e.notes === 'string';
}

function applyImport(store, doc) {
  const counts = { profile: false, program: null, programDays: 0, history: 0, prs: 0, exerciseHistory: 0 };
  if (!doc || typeof doc !== 'object') throw new Error('import document must be a JSON object');

  // A profile derived from real data (the Gravl CSV export proves
  // training frequency and session length, nothing more). Stored
  // as-is: goal/experience/equipment/limitations stay blank rather
  // than guessed, and the app does not gate on them once a program
  // exists. Jordan can fill the real answers in via Edit my answers.
  if (doc.profileDerived !== undefined && doc.profileDerived) {
    const now = new Date().toISOString();
    const d = doc.profileDerived;
    store.profile = {
      goal: String(d.goal || ''), experience: String(d.experience || ''),
      daysPerWeek: Number.isInteger(d.daysPerWeek) ? d.daysPerWeek : 3,
      equipment: Array.isArray(d.equipment) ? d.equipment : [],
      limitations: String(d.limitations || ''),
      sessionMinutes: Number.isInteger(d.sessionMinutes) ? d.sessionMinutes : 60,
      source: 'gravl-csv',
      createdAt: (store.profile && store.profile.createdAt) || now, updatedAt: now,
    };
    counts.profile = true;
  }

  if (doc.profile !== undefined) {
    if (!validOnboarding(doc.profile)) throw new Error('import.profile does not match the onboarding shape');
    const now = new Date().toISOString();
    store.profile = {
      goal: doc.profile.goal, experience: doc.profile.experience, daysPerWeek: doc.profile.daysPerWeek,
      equipment: doc.profile.equipment, limitations: doc.profile.limitations,
      sessionMinutes: doc.profile.sessionMinutes,
      createdAt: (store.profile && store.profile.createdAt) || now, updatedAt: now,
    };
    counts.profile = true;
  }

  if (doc.program !== undefined) {
    const p = doc.program;
    if (!p || typeof p.name !== 'string' || !Array.isArray(p.days) || !p.days.length) {
      throw new Error('import.program needs a name and a non-empty days array');
    }
    for (const day of p.days) {
      if (!day || typeof day.label !== 'string' || typeof day.title !== 'string' || !Array.isArray(day.exercises)) {
        throw new Error('each import.program day needs label, title, and exercises');
      }
      for (const ex of day.exercises) {
        if (!validPlannedExercise(ex)) throw new Error(`import.program exercise "${ex && ex.name}" is missing fields (name, muscle, sets, reps, targetWeight, restSeconds, notes)`);
      }
    }
    const prog = {
      id: store.nextId.program++,
      name: p.name, summary: String(p.summary || ''), rationale: String(p.rationale || ''),
      weeklySplit: String(p.weeklySplit || ''), progressionRule: String(p.progressionRule || ''),
      structureJson: JSON.stringify(p.days), isActive: 1, source: 'import',
      createdAt: new Date().toISOString(),
    };
    for (const x of store.programs) x.isActive = 0;
    store.programs.push(prog);
    store.workouts = store.workouts.filter(w => w.status !== 'planned' && w.status !== 'active');
    createWeekWorkouts(store, prog.id, { days: p.days }, 0);
    counts.program = p.name;
    counts.programDays = p.days.length;
  }

  if (doc.history !== undefined) {
    if (!Array.isArray(doc.history)) throw new Error('import.history must be an array');
    const prog = activeProgram(store);
    for (const h of doc.history) {
      if (!h || typeof h.title !== 'string' || !Array.isArray(h.exercises)) {
        throw new Error('each import.history entry needs a title and exercises');
      }
      const exercises = h.exercises.map(ex => ({
        name: String(ex.name || ''), muscle: String(ex.muscle || ''), notes: String(ex.notes || ''),
        restSeconds: Number.isFinite(ex.restSeconds) ? ex.restSeconds : 90,
        sets: (Array.isArray(ex.sets) ? ex.sets : []).map(s => ({
          reps: String(s.reps ?? ''), targetWeight: String(s.targetWeight ?? ''),
          actualReps: typeof s.actualReps === 'number' ? s.actualReps : null,
          actualWeight: typeof s.actualWeight === 'number' ? s.actualWeight : null,
          done: !!s.done,
          ...(typeof s.setType === 'string' ? { setType: s.setType } : {}),
        })),
      }));
      const completedAt = h.completedAt && !Number.isNaN(Date.parse(h.completedAt))
        ? new Date(h.completedAt).toISOString() : new Date().toISOString();
      store.workouts.push({
        id: store.nextId.workout++,
        programId: prog ? prog.id : null,
        title: h.title, focus: String(h.focus || ''), dayLabel: String(h.dayLabel || ''),
        status: 'completed', exercisesJson: JSON.stringify(exercises), aiNote: '',
        scheduledFor: completedAt.slice(0, 10),
        durationSec: Number.isFinite(h.durationSec) ? h.durationSec : null,
        createdAt: completedAt, completedAt,
      });
      counts.history++;
    }
  }

  if (doc.prs !== undefined) {
    if (!Array.isArray(doc.prs)) throw new Error('import.prs must be an array');
    store.prs = doc.prs
      .filter(p => p && typeof p.exercise === 'string' && Number.isFinite(p.weight))
      .map(p => ({
        exercise: p.exercise, weight: p.weight,
        reps: Number.isFinite(p.reps) ? p.reps : null,
        date: typeof p.date === 'string' ? p.date : '',
      }));
    counts.prs = store.prs.length;
  }

  if (doc.exerciseHistory !== undefined) {
    if (!doc.exerciseHistory || typeof doc.exerciseHistory !== 'object' || Array.isArray(doc.exerciseHistory)) {
      throw new Error('import.exerciseHistory must be an object keyed by exercise name');
    }
    store.exerciseHistory = doc.exerciseHistory;
    counts.exerciseHistory = Object.keys(doc.exerciseHistory).length;
  }
  return counts;
}

app.post('/api/import', (req, res) => {
  if (!importAllowed(req)) {
    if (!IMPORT_SECRET && !signedIn(req)) {
      return res.status(401).json({ error: 'sign in, or set IMPORT_SECRET on the server and send it as the x-import-secret header' });
    }
    return res.status(401).json({ error: 'not authorized to import' });
  }
  const store = loadStore(importOwner(req));
  try {
    const counts = applyImport(store, req.body);
    saveStore(store);
    res.json({ ok: true, imported: counts });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Gravl's own CSV export, wired straight in: history (every session,
// set-level), derived PRs, per-exercise history + current working
// weights, and his current rotation reconstructed from the most
// recent ~3 weeks. Same doors as /api/import. Body: the raw CSV as
// text/csv, or JSON { "csv": "<file contents>" }.
app.post('/api/import/gravl-csv', express.text({ type: 'text/csv', limit: '10mb' }), (req, res) => {
  if (!importAllowed(req)) {
    return res.status(401).json({ error: 'sign in, or set IMPORT_SECRET on the server and send it as the x-import-secret header' });
  }
  const text = typeof req.body === 'string' ? req.body : (req.body && typeof req.body.csv === 'string' ? req.body.csv : '');
  if (!text) return res.status(400).json({ error: 'send the CSV file as a text/csv body, or JSON { "csv": "..." }' });
  let parsed;
  try {
    parsed = parseGravlCsv(text);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  const store = loadStore(importOwner(req));
  try {
    const counts = applyImport(store, {
      profileDerived: parsed.profile,
      program: parsed.program,
      history: parsed.history,
      prs: parsed.prs,
      exerciseHistory: parsed.exerciseHistory,
    });
    saveStore(store);
    res.json({ ok: true, imported: counts, stats: parsed.stats });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Boot-time seed file: DATA_DIR/import.json, applied once while the
// store has no profile, then renamed so it never applies twice.
(function seedImport() {
  const file = path.join(DATA_DIR, 'import.json');
  if (!fs.existsSync(file)) return;
  const store = loadStore(POOL);
  if (store.profile) return;
  try {
    const counts = applyImport(store, readJson(file, null));
    saveStore(store);
    fs.renameSync(file, path.join(DATA_DIR, 'import.applied.json'));
    console.log('Applied DATA_DIR/import.json at boot:', JSON.stringify(counts));
  } catch (e) {
    console.error('DATA_DIR/import.json could not be applied (left in place):', e.message);
  }
})();

// Boot-time Gravl seed: DATA_DIR/gravl.csv, applied once while the
// store holds no workouts, then renamed so it never applies twice.
(function seedGravl() {
  const file = path.join(DATA_DIR, 'gravl.csv');
  if (!fs.existsSync(file)) return;
  const store = loadStore(POOL);
  if (store.workouts.length) return;
  try {
    const parsed = parseGravlCsv(fs.readFileSync(file, 'utf8'));
    const counts = applyImport(store, {
      profileDerived: parsed.profile,
      program: parsed.program,
      history: parsed.history,
      prs: parsed.prs,
      exerciseHistory: parsed.exerciseHistory,
    });
    saveStore(store);
    fs.renameSync(file, path.join(DATA_DIR, 'gravl.applied.csv'));
    console.log('Applied DATA_DIR/gravl.csv at boot:', JSON.stringify(counts), JSON.stringify(parsed.stats));
  } catch (e) {
    console.error('DATA_DIR/gravl.csv could not be applied (left in place):', e.message);
  }
})();

// Boot-time application of the per-store seeds for the Gravl claim
// owner's account: loadStore runs the seeds (Gravl settings, Belt
// Squat) and this persists the result, so a deploy applies them
// immediately instead of waiting for the owner's next request. The
// seeds are guarded and idempotent — a no-op once applied.
(function applyOwnerSeeds() {
  try {
    const meta = loadUsers().meta;
    const owner = meta && meta.gravlClaimedBy;
    if (!owner) return;
    saveStore(loadStore(owner));
  } catch (e) {
    console.error('Owner seed application at boot failed:', e.message);
  }
})();

/* ---------- PWA shell: manifest, service worker, icons ------------------
 * Same approach as the investing app: icons generated in memory with
 * stdlib zlib (lime bars climbing on near-black — the workout app's
 * colors) so no binary files ever enter the repo. */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
function makeIconPng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const setPx = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const i = (y * size + x) * 4;
    rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
  };
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) setPx(x, y, 17, 19, 20); // near-black
  // A barbell: center bar, two plates each side, lime on dark.
  const midY = Math.round(size * 0.50);
  const barH = Math.max(2, Math.round(size * 0.045));
  for (let x = Math.round(size * 0.08); x < Math.round(size * 0.92); x++)
    for (let y = midY - Math.floor(barH / 2); y < midY + Math.ceil(barH / 2); y++) setPx(x, y, 184, 230, 46);
  const plate = (cx, halfW, halfH) => {
    for (let x = cx - halfW; x <= cx + halfW; x++)
      for (let y = midY - halfH; y <= midY + halfH; y++) setPx(x, y, 184, 230, 46);
  };
  plate(Math.round(size * 0.30), Math.round(size * 0.045), Math.round(size * 0.26));
  plate(Math.round(size * 0.41), Math.round(size * 0.035), Math.round(size * 0.18));
  plate(Math.round(size * 0.70), Math.round(size * 0.045), Math.round(size * 0.26));
  plate(Math.round(size * 0.59), Math.round(size * 0.035), Math.round(size * 0.18));
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
const iconCache = {};
function iconPng(size) {
  if (!iconCache[size]) iconCache[size] = makeIconPng(size);
  return iconCache[size];
}
app.get('/icons/icon-192.png', (req, res) => res.type('png').send(iconPng(192)));
app.get('/icons/icon-512.png', (req, res) => res.type('png').send(iconPng(512)));
app.get('/icons/apple-touch-icon.png', (req, res) => res.type('png').send(iconPng(180)));
app.get('/apple-touch-icon.png', (req, res) => res.type('png').send(iconPng(180)));

const MANIFEST = {
  name: 'Workout',
  short_name: 'Workout',
  description: "Jordan's workout app — AI-built program, set-by-set logging, AI coach.",
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: '#111314',
  theme_color: '#111314',
  icons: [
    { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
  ],
};
app.get('/manifest.webmanifest', (req, res) => {
  res.set('Content-Type', 'application/manifest+json').send(JSON.stringify(MANIFEST, null, 2));
});
app.get('/sw.js', (req, res) => {
  res.set('Content-Type', 'application/javascript').set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'public', 'sw.js'));
});

/* Last: turn a thrown route (including a bad JSON body) into a
 * response. Without this, Express's default handler is fine for
 * sync throws, but an async rejection never reaches it — and with
 * no listener at all, Node exits. */
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = Number(err.status || err.statusCode) || 500;
  if (status >= 500) console.error('request failed:', err && (err.stack || err.message || err));
  const message = status >= 500 ? 'Something went wrong. Try again.' : (err.message || 'Bad request');
  res.status(status).json({ error: message });
});

function bootStep(name, fn) {
  try { fn(); }
  catch (e) { console.error(`[boot] ${name} failed — the server will still start:`, e && (e.stack || e.message || e)); }
}
bootStep('migrate legacy owner', migrateLegacyOwner);
bootStep('consolidate accounts', consolidateOwnerAccounts);
bootStep('merge accounts v2', mergeAccountsV2);
bootStep('restore Gravl history', restoreGravlHistory);

const server = app.listen(PORT, HOST, () => {
  const s = ai.aiStatus();
  console.log(`Workout app listening on ${HOST}:${PORT} (data: ${DATA_DIR}) — AI: ${s.live ? (s.label || `${s.provider}/${s.model}`) : 'not connected (built-in fallbacks)'}`);
});
server.on('error', (err) => {
  console.error(`Failed to listen on ${HOST}:${PORT}: ${err.message}`);
  process.exit(1);
});

/* Railway sends SIGTERM when it stops or replaces a deployment.
 * Exiting 0 is a clean stop. Exiting 143 (the default for an
 * unhandled SIGTERM, and what `npm start` always does) is the
 * "Deployment crashed" email. */
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, closing`);
  server.close(() => process.exit(0));
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  setTimeout(() => process.exit(0), 8000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (err) => {
  console.error('unhandledRejection (kept running):', err && (err.stack || err.message || err));
});
process.on('uncaughtException', (err) => {
  console.error('uncaughtException (kept running):', err && (err.stack || err.message || err));
});
