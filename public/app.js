'use strict';
/*
 * Workout — client. A faithful port of the Space's client/src/App.tsx
 * to vanilla JS: same screens, same words, same flows.
 *   Onboarding -> Today (session + set logging + rest timer + swaps)
 *   Eat (macros) -> Prep (meal plan + grocery) -> Coach -> More
 *   (Program, History). Data comes from GET /api/bootstrap;
 *   every action is a POST to the matching /api route (see server.js).
 */

const $app = document.getElementById('app');

const api = {
  async call(path, opts = {}) {
    /* Every call gets a deadline and a human error. Without one, a
     * slow generation died inside the webview as a bare TypeError
     * ("Load failed" on iOS) and the UI parroted it at the athlete.
     * The deadline sits above the server's own model budget, so a
     * server answer — real or fallback — almost always lands first. */
    const { timeoutMs = 150000, ...fetchOpts } = opts;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    let r;
    try {
      r = await fetch(path, {
        ...fetchOpts,
        headers: {
          'Content-Type': 'application/json',
          'X-Timezone': Intl.DateTimeFormat().resolvedOptions().timeZone || '',
          ...(fetchOpts.headers || {}),
        },
        body: fetchOpts.body !== undefined ? JSON.stringify(fetchOpts.body) : undefined,
        signal: ctl.signal,
      });
    } catch (e) {
      if (e && e.name === 'AbortError') {
        throw new Error('that took too long — the coach may be busy. Your answers are still on this screen; try again in a moment');
      }
      throw new Error('could not reach the app — check your connection and try again');
    } finally {
      clearTimeout(timer);
    }
    if (r.status === 401) { location.href = '/login'; throw new Error('not signed in'); }
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `request failed (${r.status})`);
    return d;
  },
  bootstrap: () => api.call('/api/bootstrap'),
  dataSummary: () => api.call('/api/me/data-summary'),
  adminConsole: () => api.call('/api/admin/console'),
  completeOnboarding: (a) => api.call('/api/onboarding', { method: 'POST', body: a }),
  saveProfile: (a) => api.call('/api/profile', { method: 'POST', body: a }),
  regenerateProgram: (steer) => api.call('/api/regenerate', { method: 'POST', body: { steer } }),
  startWorkout: (id) => api.call(`/api/workouts/${id}/start`, { method: 'POST', body: {} }),
  updateWorkout: (id, exercisesJson) => api.call(`/api/workouts/${id}/update`, { method: 'POST', body: { exercisesJson } }),
  setBodyWeight: (id, weight) => api.call(`/api/workouts/${id}/bodyweight`, { method: 'POST', body: { weight } }),
  nextSetWeight: (id, body) => api.call(`/api/workouts/${id}/next-set-weight`, { method: 'POST', body, timeoutMs: 25000 }),
  completeWorkout: (id, durationSec) => api.call(`/api/workouts/${id}/complete`, { method: 'POST', body: { durationSec } }),
  skipWorkout: (id) => api.call(`/api/workouts/${id}/skip`, { method: 'POST', body: {} }),
  coachSend: (content) => api.call('/api/coach/send', { method: 'POST', body: { content }, timeoutMs: 100000 }),
  applyCoachSuggestion: (messageId) => api.call('/api/coach/apply', { method: 'POST', body: { messageId } }),
  getSubstitutions: (a) => api.call('/api/substitutions', { method: 'POST', body: a }),
  replaceExercise: (a) => api.call('/api/replace-exercise', { method: 'POST', body: a }),
  getExercises: () => api.call('/api/exercises'),
  addCustomExercise: (a) => api.call('/api/exercises/custom', { method: 'POST', body: a }),
  resetAll: () => api.call('/api/reset', { method: 'POST', body: {} }),
  logout: () => api.call('/api/auth/logout', { method: 'POST', body: {} }),
  changePassword: (current_password, new_password) => api.call('/api/auth/change-password', { method: 'POST', body: { current_password, new_password } }),
  deleteAccount: (password) => api.call('/api/auth/delete-account', { method: 'POST', body: { password } }),
  saveTargets: (a) => api.call('/api/nutrition/targets', { method: 'POST', body: a }),
  logFood: (a) => api.call('/api/nutrition/log', { method: 'POST', body: a }),
  unlogFood: (a) => api.call('/api/nutrition/unlog', { method: 'POST', body: a }),
  editMeal: (a) => api.call('/api/nutrition/plan/meal', { method: 'POST', body: a }),
  refreshMealPlan: () => api.call('/api/nutrition/plan/refresh', { method: 'POST', body: {}, timeoutMs: 100000 }),
  checkGrocery: (id, checked) => api.call('/api/nutrition/grocery/check', { method: 'POST', body: { id, checked } }),
  addGrocery: (a) => api.call('/api/nutrition/grocery/add', { method: 'POST', body: a }),
  resetGrocery: () => api.call('/api/nutrition/grocery/reset', { method: 'POST', body: {} }),
};

/* ---------- tiny DOM helpers ---------- */
function h(tag, attrs, ...children) {
  const e = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'style') e.setAttribute('style', v);
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (k === 'html') e.innerHTML = v;
      else e.setAttribute(k, v === true ? '' : v);
    }
  }
  for (const c of children.flat(9)) {
    if (c === null || c === undefined || c === false) continue;
    e.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return e;
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
/* Node-list sanitizer for append/replaceChildren: those DOM methods
 * stringify non-Node arguments, so a conditional `null` child became
 * the literal text "null" on screen (the "nullnull" under the Build
 * button). h() skips nulls itself; raw append/replaceChildren calls
 * must filter through this first. */
function els(...args) {
  return args.filter(c => c !== null && c !== undefined && c !== false);
}

/* ---------- shared shapes (from App.tsx) ---------- */
function parseEx(raw) {
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch { return []; }
}
function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(`${iso}T12:00:00`);
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}
function localYmd(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function isToday(iso) { return iso === localYmd(); }
const MAX_SET_WEIGHT_LB = 2000;
const MAX_SET_REPS = 200;
function parseLoggedWeight(raw) {
  if (raw === '' || raw === null || raw === undefined) return null;
  const lb = toLb(raw);
  if (!Number.isFinite(lb) || lb < 0 || lb > MAX_SET_WEIGHT_LB) return undefined;
  return Math.round(lb * 10) / 10;
}
function parseLoggedReps(raw) {
  if (raw === '' || raw === null || raw === undefined) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > MAX_SET_REPS) return undefined;
  return n;
}
function setsOf(ex) { return ex && Array.isArray(ex.sets) ? ex.sets : []; }
function volumeOf(w) {
  return parseEx(w.exercisesJson).reduce(
    (sum, ex) => sum + setsOf(ex).reduce((s, set) => s + (set.done ? (set.actualWeight ?? 0) * (set.actualReps ?? 0) : 0), 0), 0);
}
function setsDone(w) {
  let done = 0, total = 0;
  for (const ex of parseEx(w.exercisesJson)) for (const s of setsOf(ex)) { total++; if (s.done) done++; }
  return { done, total };
}

/* ---------- units (Workout Settings) ----------
 * Weights are stored in pounds everywhere (server, history, PRs).
 * The units setting is display + input conversion at the glass:
 * kg mode shows kilograms and converts what the athlete types back
 * to pounds before anything is saved. */
const LB_PER_KG = 2.2046226218;
function unit() {
  const p = state.data && state.data.profile;
  return p && p.units === 'kg' ? 'kg' : 'lb';
}
function round1(n) { return Math.round(n * 10) / 10; }
function dispW(lb) {
  if (lb === null || lb === undefined || lb === '') return lb;
  const n = Number(lb);
  if (!Number.isFinite(n)) return lb;
  return unit() === 'kg' ? round1(n / LB_PER_KG) : n;
}
function toLb(x) {
  const n = Number(x);
  if (!Number.isFinite(n)) return x;
  return unit() === 'kg' ? Math.round(n * LB_PER_KG * 10) / 10 : n;
}
/* Convert a "225 lb" target string for display; effort cues and
 * anything else pass through untouched. */
function convTarget(t) {
  if (typeof t !== 'string' || unit() !== 'kg') return t;
  const m = t.match(/^(\d+(?:\.\d+)?)\s*lb$/i);
  return m ? `${round1(parseFloat(m[1]) / LB_PER_KG)} kg` : t;
}
/* Convert a displayed target back to the stored pounds form when it
 * is a plain number or "N kg"; effort cues pass through as typed. */
function unconvTarget(t) {
  const s = String(t ?? '').trim();
  if (unit() !== 'kg') return s;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(kg)?$/i);
  return m ? `${Math.round(parseFloat(m[1]) * LB_PER_KG * 10) / 10} lb` : s;
}

/* ---------- appearance (Workout Settings; default Auto) ---------- */
function applyAppearance(mode) {
  const m = ['Auto', 'Light', 'Dark'].includes(mode) ? mode : 'Auto';
  state.appearance = m;
  try { localStorage.setItem('wo_appearance', m); } catch { /* private mode */ }
  if (m === 'Auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', m.toLowerCase());
}

/* ---------- tap feedback ----------
 * Every action that can take a moment gets a visible working state:
 * the button disables, says what it's doing, and on failure comes
 * back with "Didn't go through — tap to retry" instead of a silent
 * dead tap. fn runs the action; on success the caller usually
 * re-renders, so the button state rarely needs restoring. */
async function withBusy(btn, busyLabel, fn) {
  if (!btn || btn.disabled) return;
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = busyLabel;
  try {
    await fn();
  } catch (e) {
    btn.disabled = false;
    btn.textContent = "Didn't go through — tap to retry";
    setTimeout(() => { if (btn.isConnected && btn.textContent.startsWith("Didn't")) btn.textContent = orig; }, 4000);
    throw e;
  }
}

/* ---------- local drafts (logging resilience) ----------
 * A session's exercises are mirrored to localStorage the moment they
 * change — before the server save is even attempted — so a dropped
 * connection, a refresh, or a killed app can never eat a logged set.
 * On open, a draft carrying MORE logged work than the server copy is
 * adopted and re-synced; the draft clears once the workout finishes. */
function draftKey(id) { return `wo_draft_${id}`; }
function readDraft(id) {
  try {
    const raw = localStorage.getItem(draftKey(id));
    if (!raw) return null;
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : null;
  } catch { return null; }
}
function writeDraft(id, exs) {
  try { localStorage.setItem(draftKey(id), JSON.stringify(exs)); } catch { /* quota/private mode */ }
}
function clearDraft(id) {
  try { localStorage.removeItem(draftKey(id)); } catch { /* ignore */ }
}
function loggedDataCount(exs) {
  let n = 0;
  for (const ex of exs || []) for (const s of ex.sets || []) {
    if (s.done) n += 3;
    if (s.actualReps !== null && s.actualReps !== undefined) n += 1;
    if (s.actualWeight !== null && s.actualWeight !== undefined) n += 1;
  }
  return n;
}
/* Pending server flushes, keyed by workout id; the 'online' listener
 * below re-runs them when the connection comes back. */
const draftFlushers = new Map();
window.addEventListener('online', () => { for (const fn of draftFlushers.values()) fn(); });

/* ---------- share a finished workout ---------- */
// Pure text builder (no DOM): the summary Jordan sends by text or
// posts online. info = { title, dateLabel, exercises, durationSec }
// with exercises in logged shape; prs = bootstrap's PR list
// ({ exercise, weight, reps }). A set counts as a new PR when the
// session's top set beats the listed PR (or none is listed yet).
function buildShareText(info, prs) {
  /* Display conversion resolves defensively: this builder is kept
   * pure and is exercised standalone by the smoke suite, where the
   * units helpers may not be in scope — pounds pass through then. */
  const dw = typeof dispW === 'function' ? dispW : (x => x);
  const un = typeof unit === 'function' ? unit() : 'lb';
  const lines = [`💪 ${info.title}${info.dateLabel ? ` — ${info.dateLabel}` : ''}`];
  const prLines = [];
  const exLines = [];
  let volume = 0;
  for (const ex of info.exercises || []) {
    const done = (ex.sets || []).filter(s => s.done);
    if (!done.length) continue;
    let top = null;
    for (const s of done) {
      const w = s.actualWeight ?? 0;
      const r = s.actualReps ?? 0;
      volume += w * r;
      if (!top || w > top.w || (w === top.w && r > top.r)) top = { w, r };
    }
    exLines.push(`${ex.name} — ${done.length} set${done.length === 1 ? '' : 's'} · ${top.w > 0 ? `top set ${dw(top.w)} ${un} × ${top.r}` : `best set ${top.r} reps`}`);
    const pr = (prs || []).find(p => p.exercise === ex.name);
    if (top.w > 0 && (!pr || top.w > pr.weight || (top.w === pr.weight && top.r > (pr.reps ?? 0)))) {
      prLines.push(`🏆 New PR: ${ex.name} ${dw(top.w)} ${un} × ${top.r}`);
    }
  }
  lines.push(...prLines);
  if (prLines.length) lines.push('');
  lines.push(...exLines);
  const bits = [];
  if (volume > 0) bits.push(`Total volume ${Math.round(dw(volume)).toLocaleString("en-US")} ${un}`);
  if (info.durationSec > 0) {
    const mins = Math.round(info.durationSec / 60);
    bits.push(mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`);
  }
  if (bits.length) { lines.push(''); lines.push(bits.join(' · ')); }
  lines.push('— via my workout app');
  return lines.join('\n');
}

async function copyTextToClipboard(t) {
  try { await navigator.clipboard.writeText(t); return true; } catch { /* older browser path below */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = t;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return !!ok;
  } catch { return false; }
}

/* ---------- global state ---------- */
const state = {
  data: null,           // bootstrap
  tab: 'today',
  selectedId: null,
  adaptFlash: null,
  shareInfo: null,      // snapshot of the just-finished workout, for the Share button on the completion flash
  shareFallback: false, // share sheet unavailable -> show copy / text-it options instead
  shareCopied: false,
  editProfile: false,
  steer: '',
  confirmReset: false,
  settingsFlash: '',
  historyOpen: [],      // History tab: workout ids whose full set list is expanded
  dataSummary: null,    // /api/me/data-summary — the signed-in account's server counts
  dataSummaryBusy: false,
  adminData: null,      // /api/admin/console — owner only
  adminBusy: false,
  adminError: '',
  morePage: null,       // More tab: null | program | history | admin
  prepView: 'plan',     // Prep tab: plan | list
  mealEdit: null,       // { mealId } sheet
  targetsEdit: false,
  quickAddOpen: false,
  foodFlash: '',
};

async function refresh() {
  state.data = await api.bootstrap();
  state.dataSummary = null;
  state.adminData = null;
  state.adminError = '';
  render();
}

/* ================= Onboarding ================= */
const GOALS = ['Build muscle', 'Get stronger', 'Lose fat', 'General fitness', 'Sports performance'];
const LEVELS = ['Beginner — under a year', 'Intermediate — 1–3 years', 'Advanced — 3+ years'];
const EQUIP = ['Barbell & rack', 'Dumbbells', 'Kettlebells', 'Cable machine', 'Machines', 'Bench', 'Pull-up bar', 'Resistance bands', 'Bodyweight only'];
/* The split values the server understands (SPLIT_OPTIONS there), with
 * the labels a person would use. One list for onboarding + Settings. */
const SPLIT_VALUES = ['Auto', 'Push, Pull, Legs', 'Upper, Lower', 'Full Body', 'Body Part Split', 'Push, Pull, Legs, Upper, Lower', 'Custom'];
function splitLabel(s) {
  if (s === 'Auto') return 'Auto — coach picks';
  if (s === 'Body Part Split') return 'Bro split';
  if (s === 'Push, Pull, Legs, Upper, Lower') return 'Push/Pull/Legs + Upper/Lower';
  if (s === 'Custom') return 'Custom — my own days';
  return s.replace(/, /g, '/');
}

function renderOnboarding(root) {
  const pre = state.data && state.data.profile;
  const ob = {
    goal: (pre && GOALS.find(g => g.toLowerCase() === String(pre.goal).toLowerCase())) || GOALS[0],
    experience: (pre && LEVELS.includes(pre.experience)) ? pre.experience : LEVELS[1],
    days: pre ? pre.daysPerWeek : 3,
    equip: pre && pre.equipment.length ? [...pre.equipment] : ['Barbell & rack', 'Dumbbells', 'Bench'],
    limitations: pre ? pre.limitations : '',
    minutes: pre ? pre.sessionMinutes : 60,
    split: (pre && SPLIT_VALUES.includes(pre.split)) ? pre.split : 'Auto',
    splitCustom: pre ? (pre.splitCustom || '') : '',
    error: '',
    pending: false,
  };
  function draw() {
    const chip = (active, label, fn, extra = {}) => h('button', {
      type: 'button', class: `chip${active ? ' chip-on' : ''}`, 'aria-pressed': active, onclick: fn, ...extra,
    }, label);
    const section = (title, ...kids) => h('section', { class: 'section' },
      h('h2', { class: 'h-sec' }, title), ...kids);

    const buildBtn = h('button', {
      type: 'button', class: 'btn-big', disabled: ob.pending || ob.equip.length === 0,
      onclick: async () => {
        ob.pending = true; ob.error = ''; draw();
        try {
          await api.completeOnboarding({
            goal: ob.goal, experience: ob.experience, daysPerWeek: ob.days,
            equipment: ob.equip, limitations: ob.limitations, sessionMinutes: ob.minutes,
            split: ob.split, splitCustom: ob.split === 'Custom' ? ob.splitCustom : '',
          });
          state.editProfile = false;
          await refresh();
        } catch (e) {
          ob.pending = false;
          ob.error = `The AI couldn't build your program — ${e.message}. Check your answers and try again.`;
          draw();
        }
      },
    }, ob.pending ? 'Building your program…' : 'Build my program');

    root.replaceChildren(...els(
      h('p', { class: 'kicker' }, 'AI-built program'),
      h('h1', { class: 'h1', html: 'Tell the coach<br>about you.' }),
      h('p', { class: 'dim', style: 'margin-top:12px' },
        'Sixty seconds of answers. The AI builds your weekly split, exercises, sets, reps, and starting weights from them — then keeps adapting it from every workout you log.'),
      section('Your goal', h('div', { class: 'chip-row' },
        GOALS.map(g => chip(ob.goal === g, g, () => { ob.goal = g; draw(); })))),
      section('Experience', h('div', { class: 'chip-row' },
        LEVELS.map(l => chip(ob.experience === l, l, () => { ob.experience = l; draw(); })))),
      section('Training split', h('div', { class: 'chip-row' },
        SPLIT_VALUES.map(s => chip(ob.split === s, splitLabel(s), () => { ob.split = s; draw(); })))),
      ob.split === 'Custom' ? h('section', { class: 'section' },
        h('label', { class: 'h-sec', for: 'split-custom' }, 'Your days, in order'),
        h('p', { class: 'dim', style: 'font-size:14px' }, 'Name your training days separated by commas — the coach builds exactly these, in this order.'),
        h('input', {
          id: 'split-custom', class: 'input', style: 'margin-top:8px',
          placeholder: 'e.g. Push, Pull, Legs, Arms, Conditioning',
          value: ob.splitCustom,
          oninput: (e) => { ob.splitCustom = e.target.value; },
        })) : null,
      section('Days per week', h('div', { class: 'chip-row' },
        [2, 3, 4, 5, 6].map(d => h('button', {
          type: 'button', class: `day-btn${ob.days === d ? ' day-btn-on' : ''}`,
          'aria-label': `${d} days per week`, 'aria-pressed': ob.days === d,
          onclick: () => { ob.days = d; draw(); },
        }, d)))),
      section('Equipment you have', h('div', { class: 'chip-row' },
        EQUIP.map(e => chip(ob.equip.includes(e), e, () => {
          ob.equip = ob.equip.includes(e) ? ob.equip.filter(x => x !== e) : [...ob.equip, e]; draw();
        })))),
      section('Session length', h('div', { class: 'chip-row' },
        [45, 60, 75, 90].map(m => h('button', {
          type: 'button', class: `min-btn${ob.minutes === m ? ' min-btn-on' : ''}`,
          'aria-label': `${m} minutes per session`, 'aria-pressed': ob.minutes === m,
          onclick: () => { ob.minutes = m; draw(); },
        }, `${m} min`)))),
      h('section', { class: 'section' },
        h('label', { class: 'h-sec', for: 'limitations' }, 'Injuries or limitations'),
        h('p', { class: 'dim', style: 'font-size:14px' }, 'Bad shoulder, cranky knees, no overhead pressing — anything the AI should program around.'),
        h('textarea', {
          id: 'limitations', class: 'input', rows: 3, style: 'margin-top:8px',
          placeholder: 'e.g. Left shoulder hurts on overhead press; avoid heavy deadlifts',
          value: ob.limitations,
          oninput: (e) => { ob.limitations = e.target.value; },
        })),
      ob.error ? h('p', { class: 'err-box', role: 'alert' }, ob.error) : null,
      buildBtn,
      ob.pending ? h('p', { class: 'dim', style: 'text-align:center;font-size:14px;margin-top:12px' },
        'The AI is writing your split, picking exercises, and setting starting weights. This can take up to a minute — keep the app open on this screen.') : null,
      ob.equip.length === 0 ? h('p', { style: 'text-align:center;font-size:14px;margin-top:12px;color:var(--hot)' },
        'Pick at least one equipment option so the AI knows what you can train with.') : null,
    ));
  }
  draw();
}

/* ================= Rest timer ================= */
/* Duration and auto-start come from Workout Settings (Tools). With
 * auto-start off the timer opens paused — the athlete starts it when
 * they're actually resting. */
/* The rest timer lives on each exercise card now — see
 * startRestTimer / restTimerRow inside sessionView. */

/* ================= Substitution sheet ================= */
function showSubSheet(workout, exercise, onDone) {
  const REASONS = ['No equipment for it today', 'It bothers a joint / hurts', 'Machine is taken', 'Too hard / too easy', "Just don't like it"];
  let reason = REASONS[0];
  let alts = null;
  let error = '';
  let replaceErr = '';
  let asking = false;
  let replacing = false;

  const overlay = h('div', { class: 'overlay' });
  function close() { overlay.remove(); }
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

  function draw() {
    const sheet = h('div', { class: 'sheet', role: 'dialog', 'aria-label': `Substitute for ${exercise.name}` },
      h('div', { class: 'row-between' },
        h('div', {},
          h('p', { style: 'font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.1em;color:var(--accent);margin:0' }, 'AI substitution'),
          h('h3', { class: 'h-ex', style: 'margin-top:4px' }, `Swap ${exercise.name}`)),
        h('button', { type: 'button', class: 'close', 'aria-label': 'Close substitution panel', onclick: close }, '✕')));

    if (!alts) {
      sheet.append(...els(
        h('p', { class: 'dim', style: 'margin-top:12px;font-size:14px' }, "What's the problem?"),
        h('div', { class: 'chip-row' }, REASONS.map(r => h('button', {
          type: 'button', class: `chip${reason === r ? ' chip-on' : ''}`, 'aria-pressed': reason === r,
          onclick: () => { reason = r; draw(); },
        }, r))),
        error ? h('p', { class: 'err-text', role: 'alert', style: 'margin-top:12px' }, error) : null,
        h('button', {
          type: 'button', class: 'btn-mid', style: 'margin-top:20px', disabled: asking,
          onclick: async () => {
            asking = true; error = ''; draw();
            try {
              const d = await api.getSubstitutions({ exerciseName: exercise.name, muscle: exercise.muscle, reason });
              alts = d.alternatives;
            } catch (e) { error = `Couldn't reach the AI coach — ${e.message}`; }
            asking = false; draw();
          },
        }, asking ? 'Asking the AI…' : 'Get substitutes')));
    } else {
      const list = h('div', { class: 'stack3' });
      for (const a of alts) {
        list.append(h('div', { class: 'card' },
          h('p', { class: 'h-card' }, a.name),
          h('p', { class: 'dim', style: 'font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;margin-top:4px' }, `${a.muscle} · ${a.sets} × ${a.reps}`),
          h('p', { style: 'margin-top:8px;font-size:14px' }, a.why),
          h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' }, `Cue: ${a.cue}`),
          h('button', {
            type: 'button', class: 'btn-mid', style: 'margin-top:12px;font-size:20px;padding:10px', disabled: replacing,
            onclick: async () => {
              replacing = true; replaceErr = ''; draw();
              try {
                await api.replaceExercise({ workoutId: workout.id, oldName: exercise.name, newName: a.name, muscle: a.muscle, sets: a.sets, reps: a.reps, cue: a.cue });
                close();
                await refresh();
                onDone && onDone();
              } catch (e) { replacing = false; replaceErr = `Couldn't make the swap — ${e.message}. Tap "Use this instead" to retry.`; draw(); }
            },
          }, replacing ? 'Swapping…' : 'Use this instead')));
      }
      if (replaceErr) list.append(h('p', { class: 'err-text', role: 'alert' }, replaceErr));
      list.append(h('button', { type: 'button', class: 'btn-ghost', onclick: () => { alts = null; draw(); } }, '← Different reason'));
      sheet.append(list);
    }
    overlay.replaceChildren(sheet);
  }
  draw();
  document.body.append(overlay);
}

/* ================= Exercise picker (quick edits) ================= */
let exerciseLibraryCache = null;
async function loadExerciseLibrary() {
  if (!exerciseLibraryCache) {
    const d = await api.getExercises();
    exerciseLibraryCache = d.exercises || [];
  }
  return exerciseLibraryCache;
}

/* A searchable sheet over the exercise library (generation library +
 * Smith-machine/cardio extras + the athlete's own custom exercises,
 * grouped first under "Your exercises"). Used by the Today screen's
 * quick edits: swap this exercise, add an exercise. The footer's
 * "Create custom exercise" swaps the list for a two-field form —
 * name + muscle group — and the new exercise is picked straight
 * into the workout and saved to the athlete's own list server-side
 * (Jordan, Dec 7, 2026). */
const CUSTOM_MUSCLES = ['Chest', 'Back', 'Quads', 'Hamstrings', 'Glutes', 'Calves', 'Shoulders', 'Biceps', 'Triceps', 'Core', 'Cardio', 'Other'];
function showExercisePicker({ heading, onPick }) {
  let query = '';
  let lib = null;
  let loadErr = '';
  let creating = false;
  let createName = '';
  let createMuscle = 'Other';
  let createErr = '';
  let createBusy = false;
  const overlay = h('div', { class: 'overlay' });
  function close() { overlay.remove(); }
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

  const listBox = h('div', { class: 'stack3', style: 'margin-top:12px' });
  const footBox = h('div', {});

  function pickRow(e) {
    return h('button', {
      type: 'button', class: 'upcoming-btn',
      onclick: () => { close(); onPick(e); },
    },
      h('span', {},
        h('span', { class: 't' }, e.name),
        h('span', { class: 's' }, `${e.sets} × ${e.reps}`)),
      h('span', { class: 'arrow', 'aria-hidden': 'true' }, '+'));
  }
  function groupLabel(text) {
    return h('p', { class: 'dim', style: 'font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;margin-top:8px' }, text);
  }

  async function submitCreate() {
    const name = createName.trim();
    if (!name) { createErr = 'Type the exercise name first.'; drawList(); return; }
    createBusy = true; createErr = ''; drawList();
    try {
      const d = await api.addCustomExercise({ name, muscle: createMuscle });
      const entry = d.exercise;
      // Keep the cached library (and this sheet's copy) in step, so
      // the new exercise is pickable everywhere without a reload.
      if (exerciseLibraryCache && !exerciseLibraryCache.some(e => e.name.toLowerCase() === entry.name.toLowerCase())) {
        exerciseLibraryCache.push(entry);
      }
      if (lib && !lib.some(e => e.name.toLowerCase() === entry.name.toLowerCase())) lib.push(entry);
      close();
      onPick(entry);
    } catch (e) {
      createBusy = false;
      createErr = `Couldn't save it — ${e.message}`;
      drawList();
    }
  }

  function drawCreateForm() {
    listBox.append(
      h('p', { class: 'dim', style: 'font-size:14px' }, 'Your own exercise — it lands on this workout now and stays in your list for next time.'),
      h('label', { style: 'display:block;margin-top:12px' },
        h('span', { class: 'dim', style: 'font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em' }, 'Exercise name'),
        h('input', {
          class: 'input', style: 'margin-top:4px', value: createName,
          placeholder: 'e.g. Sissy Squat', 'aria-label': 'Custom exercise name',
          oninput: (e) => { createName = e.target.value; },
          onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); submitCreate(); } },
        })),
      h('p', { class: 'dim', style: 'font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;margin-top:12px' }, 'Muscle group'),
      h('div', { class: 'chip-row' }, CUSTOM_MUSCLES.map(m => h('button', {
        type: 'button', class: `chip${createMuscle === m ? ' chip-on' : ''}`, 'aria-pressed': createMuscle === m,
        onclick: () => { createMuscle = m; drawList(); },
      }, m))),
      createErr ? h('p', { class: 'err-text', role: 'alert', style: 'margin-top:12px' }, createErr) : null,
      h('div', { class: 'row', style: 'margin-top:16px' },
        h('button', {
          type: 'button', class: 'btn-mid', disabled: createBusy,
          onclick: () => submitCreate(),
        }, createBusy ? 'Adding…' : 'Add to workout'),
        h('button', {
          type: 'button', class: 'btn-ghost',
          onclick: () => { creating = false; createErr = ''; drawAll(); },
        }, 'Cancel')));
    const nameInput = listBox.querySelector('input');
    if (nameInput) nameInput.focus();
  }

  function drawList() {
    listBox.replaceChildren();
    if (creating) { drawCreateForm(); return; }
    if (loadErr) { listBox.append(h('p', { class: 'err-text', role: 'alert' }, loadErr)); return; }
    if (!lib) { listBox.append(h('p', { class: 'dim' }, 'Loading the library…')); return; }
    const q = query.trim().toLowerCase();
    const hits = lib.filter(e => !q || e.name.toLowerCase().includes(q) || e.muscle.toLowerCase().includes(q));
    if (!hits.length) {
      listBox.append(h('p', { class: 'dim' }, 'No exercises match that search — create it as a custom exercise below.'));
      return;
    }
    const customs = hits.filter(e => e.custom);
    if (customs.length) {
      listBox.append(groupLabel('Your exercises'));
      for (const e of customs) listBox.append(pickRow(e));
    }
    const builtin = hits.filter(e => !e.custom);
    const muscles = [...new Set(builtin.map(e => e.muscle))].sort();
    for (const m of muscles) {
      listBox.append(groupLabel(m));
      for (const e of builtin.filter(x => x.muscle === m)) listBox.append(pickRow(e));
    }
  }

  function drawFoot() {
    footBox.replaceChildren();
    if (creating) return;
    footBox.append(h('button', {
      type: 'button', class: 'btn-mid', style: 'margin-top:16px',
      onclick: () => { creating = true; createName = query.trim(); createErr = ''; drawAll(); },
    }, '+ Create custom exercise'));
  }
  function drawAll() { drawList(); drawFoot(); }

  const sheet = h('div', { class: 'sheet', role: 'dialog', 'aria-label': heading },
    h('div', { class: 'row-between' },
      h('div', {},
        h('p', { style: 'font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.1em;color:var(--accent);margin:0' }, 'Exercise library'),
        h('h3', { class: 'h-ex', style: 'margin-top:4px' }, heading)),
      h('button', { type: 'button', class: 'close', 'aria-label': 'Close exercise picker', onclick: close }, '✕')),
    h('input', {
      class: 'input', placeholder: 'Search exercises…', style: 'margin-top:12px',
      'aria-label': 'Search exercises',
      oninput: (e) => { query = e.target.value; if (!creating) drawList(); },
    }),
    listBox,
    footBox);
  overlay.append(sheet);
  drawAll();
  document.body.append(overlay);
  loadExerciseLibrary()
    .then((loaded) => { lib = loaded; if (!creating) drawList(); })
    .catch((e) => { loadErr = `Couldn't load the library — ${e.message}`; drawList(); });
}

/* Logged-shape entries built from a library pick. A swap keeps the
 * old exercise's set count and per-set target weights (the same
 * contract as the server-side replace), with the new exercise's rep
 * scheme; an add uses the library's own scheme. */
function loggedFromLibrary(entry, setCount) {
  const n = Math.max(1, setCount || entry.sets || 3);
  return {
    name: entry.name, muscle: entry.muscle, notes: entry.cue || '', restSeconds: entry.restSeconds ?? 60,
    sets: Array.from({ length: n }, () => ({
      reps: entry.reps,
      targetWeight: entry.muscle === 'Cardio' ? 'Steady effort' : 'RPE 7',
      actualReps: null, actualWeight: null, done: false,
    })),
  };
}
function swappedEntry(old, entry) {
  const base = loggedFromLibrary(entry, (old.sets || []).length);
  base.restSeconds = old.restSeconds ?? base.restSeconds;
  base.notes = entry.cue || `Substitute for ${old.name}`;
  base.sets = base.sets.map((s, i) => ({ ...s, targetWeight: old.sets?.[i]?.targetWeight ?? s.targetWeight }));
  return base;
}

/* ================= Workout session ================= */
function sessionView(workout, onFinished) {
  const container = h('div', {});
  let exs = parseEx(workout.exercisesJson);
  /* Logging resilience: a local draft holding MORE logged work than
   * the server copy means the last session ended mid-sync (dead
   * connection, killed app). Adopt it — the persist below re-syncs
   * it to the server right away. */
  const draft = (workout.status === 'active' || workout.status === 'planned') ? readDraft(workout.id) : null;
  if (draft && loggedDataCount(draft) > loggedDataCount(exs)) exs = draft;
  let startedAt = Date.now();
  let saveTimer = null;
  let startPromise = null;
  let dirty = false;
  let saveState = ''; // '', 'saving', 'offline', 'saved'
  const saveNote = h('p', { class: 'dim', 'aria-live': 'polite', style: 'font-size:13px;margin:4px 0 0' }, '');
  let isActive = workout.status === 'active';
  /* Today's body weight, on every exercise card (Jordan, Dec 4,
   * 2026): one value for the day, stored on the workout record
   * server-side. Until it's entered, every card carries the entry
   * form; one save — from any card — fills every card, because all
   * of them render from these same closure values on draw(). Stored
   * in pounds like every other weight; dispW/toLb convert at the
   * glass for kg athletes. */
  let bodyWeight = typeof workout.bodyWeight === 'number' ? workout.bodyWeight : null;
  let bwEditing = bodyWeight === null;
  let bwDraft = bodyWeight === null ? '' : String(dispW(bodyWeight));
  let bwError = '';
  /* The /bodyweight POST now in flight, if any. Start waits for it
   * before the refresh re-reads the workout (see the Start button
   * below): without the wait, a save tapped just before Start lands
   * after the bootstrap, and the re-rendered cards come back blank
   * even though the server stored the weight (Jordan, Dec 7, 2026). */
  let bwSavePromise = null;
  /* Next-set weight suggestions (Jordan, Dec 4, 2026): when a set is
   * checked off, the next set's weight box is pre-filled — instantly
   * with the built-in rule, then swapped for the AI coach's pick if
   * it lands while the box is still the suggestion. Keys are
   * "ei:si" of the SUGGESTED set; typing in the box removes the key
   * (the box is the athlete's from then on). */
  const suggestedSets = new Set();
  /* Quick edits (job: direct editing of the workout of the day) —
   * swap / add / remove exercises, edit set targets inline, add a
   * cardio finisher. Every change rides the same debounced persist
   * as set logging, so it is server-saved and survives a reload. */
  let editing = false;
  let cardioOpen = false;
  let cardioMins = '20';
  let cardioIncline = '10';
  let cardioSpeed = '';

  function paintSaveNote() {
    saveNote.textContent =
      saveState === 'saving' ? 'Saving…'
      : saveState === 'offline' ? "Couldn't reach the server — your sets are saved on this phone and will sync when you're back."
      : saveState === 'saved' ? 'Saved ✓'
      : '';
  }
  function flushSave() {
    dirty = false;
    saveState = 'saving'; paintSaveNote();
    const send = () => api.updateWorkout(workout.id, JSON.stringify(exs)).then(() => {
      saveState = 'saved'; paintSaveNote();
      draftFlushers.delete(workout.id);
    }).catch(() => {
      // The draft in localStorage still holds every set — nothing is
      // lost. Retry when the connection returns (the 'online'
      // listener re-runs registered flushers) or on the next change.
      saveState = 'offline'; paintSaveNote();
      draftFlushers.set(workout.id, flushSave);
    });
    // An auto-start fired by the first logged set must land before
    // the update, so the server sees start → sets in that order.
    if (startPromise) { const p = startPromise; startPromise = null; p.then(send, send); }
    else send();
  }
  function persist(next) {
    exs = next;
    dirty = true;
    writeDraft(workout.id, next); // local first — survives anything
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSave, 600);
  }

  /* Logging a set IS starting the workout. The Today tab opens on
   * the next planned session, and its set controls used to render
   * disabled until a "Start workout" button at the very bottom of
   * the page was tapped — the cards looked ready but every weight
   * box, reps box and ✓ was dead (Jordan, at the gym, Dec 4, 2026).
   * Now the first logged set starts the session: controls are live
   * on a planned workout, and the start call rides ahead of the
   * first save (see flushSave). */
  function ensureStarted() {
    if (isActive) return;
    isActive = true;
    startedAt = Date.now();
    if (!startPromise) {
      startPromise = api.startWorkout(workout.id).catch(() => {
        // The sets still save — /update accepts a planned workout —
        // and Finish works from either state, so a lost start call
        // never costs the athlete a logged set.
      });
    }
  }

  /* Per-card rest timers (Jordan, Dec 4, 2026): every exercise card
   * carries its own countdown. Checking a set off starts that
   * exercise's timer at its rest duration; the row on the card can
   * be adjusted (−30s / +30s), paused, or skipped; at zero the row
   * turns hot with "Time's up — next set" and buzzes where the
   * device supports it. State lives here, not in the DOM, so a
   * countdown survives the re-render every interaction causes; one
   * 1-second clock paints the visible rows in place and cleans
   * itself up when this view leaves the screen. The Settings
   * toggles (Rest timer on/off, auto-start) are honored as before;
   * the duration is the exercise's own programmed rest, with the
   * Settings duration as fallback (see startRestTimer). */
  const restTimers = new Map(); // ei -> { left, total, running, done }
  let restClock = null;
  function fmtRestClock(s) { return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }
  function buzz() { try { if (navigator.vibrate) navigator.vibrate(200); } catch { /* no buzzer — the hot row is the signal */ } }
  function startRestTimer(ei) {
    const prof = state.data && state.data.profile;
    if (prof && prof.restTimer === false) return; // Settings → Rest timer is off
    // The exercise's own programmed rest wins. The Settings duration
    // is only the fallback: the server resolves the profile's
    // restSeconds to 90 whenever the user never picked one, so
    // reading the profile first (as the old popup did) would pin
    // every exercise to 90s and the programmed rests (e.g. 150s on
    // bench) would never show. A rest of 0 (cardio finisher) means
    // no timer at all.
    const total = exs[ei]?.restSeconds ?? (prof && prof.restSeconds) ?? 90;
    if (!(total > 0)) return;
    restTimers.set(ei, { left: total, total, running: !(prof && prof.restAutoStart === false), done: false });
    ensureRestClock();
  }
  function ensureRestClock() {
    if (restClock) return;
    restClock = setInterval(() => {
      if (!document.contains(container)) { clearInterval(restClock); restClock = null; return; }
      for (const [ei, t] of restTimers) {
        if (t.running && !t.done) {
          t.left = Math.max(0, t.left - 1);
          if (t.left === 0) { t.done = true; t.running = false; buzz(); }
        }
        paintRestTimer(ei);
      }
    }, 1000);
  }
  function paintRestTimer(ei) {
    const slot = container.querySelector(`[data-rest-slot="${ei}"]`);
    if (!slot) return;
    const t = restTimers.get(ei);
    if (!t) { slot.style.display = 'none'; return; }
    slot.style.display = '';
    slot.classList.toggle('rest-done', t.done);
    const clock = slot.querySelector('.rest-clock');
    if (clock) clock.textContent = fmtRestClock(t.left);
    const msg = slot.querySelector('.rest-msg');
    if (msg) msg.textContent = t.done ? "Time's up — next set" : (t.running ? 'Rest' : 'Rest — tap Start');
    const tog = slot.querySelector('.rest-toggle');
    if (tog) tog.textContent = t.running ? 'Pause' : 'Start';
  }
  function adjustRest(ei, d) {
    const t = restTimers.get(ei);
    if (!t) return;
    t.left = Math.min(3600, Math.max(0, t.left + d));
    if (t.left === 0) { if (!t.done) { t.done = true; t.running = false; buzz(); } }
    else if (t.done) { t.done = false; t.running = true; }
    paintRestTimer(ei);
  }
  function restTimerRow(ei) {
    const t = restTimers.get(ei);
    return h('div', {
      class: `rest-timer${t && t.done ? ' rest-done' : ''}`, 'data-rest-slot': ei,
      style: t ? '' : 'display:none',
    },
      h('span', { class: 'rest-msg' }, t ? (t.done ? "Time's up — next set" : (t.running ? 'Rest' : 'Rest — tap Start')) : ''),
      h('span', { class: 'rest-clock tnum' }, t ? fmtRestClock(t.left) : ''),
      h('div', { class: 'row', style: 'gap:6px;margin-left:auto' },
        h('button', { type: 'button', class: 'rest-btn', 'aria-label': 'Rest timer minus 30 seconds', onclick: () => adjustRest(ei, -30) }, '−30s'),
        h('button', { type: 'button', class: 'rest-btn', 'aria-label': 'Rest timer plus 30 seconds', onclick: () => adjustRest(ei, 30) }, '+30s'),
        h('button', {
          type: 'button', class: 'rest-btn rest-toggle', 'aria-label': 'Pause or resume the rest timer',
          onclick: () => { const x = restTimers.get(ei); if (x) { x.running = !x.running; if (x.running) x.done = false; paintRestTimer(ei); } },
        }, t && t.running ? 'Pause' : 'Start'),
        h('button', {
          type: 'button', class: 'rest-btn', 'aria-label': 'Skip the rest timer',
          onclick: () => { restTimers.delete(ei); paintRestTimer(ei); },
        }, 'Skip')));
  }

  /* Save the body-weight entry. The value lands on every card at
   * once (optimistic local set + draw), then the server call stores
   * it on the workout record so a reload keeps it; a failed save
   * says so on the row instead of silently dropping the number. */
  function saveBodyWeight() {
    const v = String(bwDraft ?? '').trim();
    if (!v) { bwError = 'Type your body weight first.'; draw(); return; }
    const lb = toLb(v);
    if (!Number.isFinite(lb) || lb <= 0) { bwError = "That doesn't look like a weight — try again."; draw(); return; }
    bwError = '';
    bodyWeight = lb;
    bwEditing = false;
    workout.bodyWeight = lb;
    draw();
    bwSavePromise = api.setBodyWeight(workout.id, lb).catch(() => {
      bwError = "Couldn't save your body weight — it's showing here, but enter it again if it's gone after a reload.";
      draw();
    });
  }

  /* The body-weight row rendered on every exercise card: the day's
   * value once entered (with a small Edit), otherwise the quick
   * tap-to-enter form. One row builder for all cards keeps them in
   * lockstep by construction — the normal cards AND the quick-edit
   * cards (editSection), so the row never vanishes while editing. */
  function bwRow() {
    if (!bwEditing && bodyWeight !== null) {
      return h('div', { class: 'bw-row' },
        h('span', {}, 'Body weight today: ', h('strong', {}, `${dispW(bodyWeight)} ${unit()}`)),
        h('button', {
          type: 'button', class: 'bw-btn', 'aria-label': "Edit today's body weight",
          onclick: () => { bwEditing = true; bwDraft = String(dispW(bodyWeight)); bwError = ''; draw(); },
        }, 'Edit'));
    }
    return h('div', { class: 'bw-row' },
      h('span', {}, 'Body weight today:'),
      h('input', {
        type: 'number', inputmode: 'decimal', class: 'bw-input tnum',
        'aria-label': `Today's body weight in ${unit() === 'kg' ? 'kilograms' : 'pounds'}`,
        placeholder: unit(), value: bwDraft,
        oninput: (e) => { bwDraft = e.target.value; },
        onchange: (e) => { bwDraft = e.target.value; },
      }),
      h('button', { type: 'button', class: 'bw-btn', onclick: () => saveBodyWeight() }, 'Save'),
      bodyWeight !== null ? h('button', {
        type: 'button', class: 'bw-btn', 'aria-label': 'Cancel editing body weight',
        onclick: () => { bwEditing = false; bwError = ''; draw(); },
      }, 'Cancel') : null,
      bwError ? h('span', { class: 'err-text', style: 'font-size:12px' }, bwError) : null);
  }

  function patchExercise(ei, nextEx) {
    persist(exs.map((ex, i) => (i === ei ? nextEx : ex)));
    draw();
  }
  function buildCardioEntry() {
    const mins = Math.min(180, Math.max(1, parseInt(cardioMins, 10) || 20));
    const bits = [];
    let target = 'Steady effort';
    const inc = parseInt(cardioIncline, 10);
    if (cardioIncline !== '' && Number.isFinite(inc)) { target = `Incline ${inc}`; bits.push(`incline ${inc}`); }
    const spd = parseFloat(cardioSpeed);
    if (cardioSpeed !== '' && Number.isFinite(spd)) {
      target = target === 'Steady effort' ? `${spd} mph` : `${target} · ${spd} mph`;
      bits.push(`${spd} mph`);
    }
    return {
      name: 'Treadmill', muscle: 'Cardio', restSeconds: 0,
      notes: `Finisher — ${mins} minutes${bits.length ? ` at ${bits.join(', ')}` : ''}.`,
      sets: [{ reps: `${mins} min`, targetWeight: target, actualReps: null, actualWeight: null, done: false }],
    };
  }

  function editSection(ex, ei) {
    const setRows = ex.sets.map((s, si) => h('div', { class: 'set-row' },
      h('span', { class: 'set-num tnum' }, si + 1),
      h('input', {
        type: 'text', class: 'set-input', 'aria-label': `${ex.name} set ${si + 1} target weight`,
        value: convTarget(s.targetWeight ?? ''), placeholder: 'Weight / effort',
        onchange: (e) => patchExercise(ei, { ...ex, sets: ex.sets.map((x, j) => (j === si ? { ...x, targetWeight: unconvTarget(e.target.value) } : x)) }),
      }),
      h('input', {
        type: 'text', class: 'set-input', 'aria-label': `${ex.name} set ${si + 1} target reps`,
        value: s.reps ?? '', placeholder: 'Reps',
        onchange: (e) => patchExercise(ei, { ...ex, sets: ex.sets.map((x, j) => (j === si ? { ...x, reps: e.target.value } : x)) }),
      }),
      h('button', {
        type: 'button', class: 'done-btn', 'aria-label': `Remove set ${si + 1} of ${ex.name}`,
        disabled: ex.sets.length <= 1,
        onclick: () => patchExercise(ei, { ...ex, sets: ex.sets.filter((_, j) => j !== si) }),
      }, '×')));
    return h('section', { class: 'card' },
      h('div', { class: 'row-between' },
        h('div', {},
          h('h3', { class: 'h-ex' }, ex.name),
          h('p', { class: 'dim', style: 'font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;margin-top:2px' }, `${ex.muscle} · rest ${ex.restSeconds}s`)),
        h('div', { class: 'row' },
          h('button', {
            type: 'button', class: 'btn-swap', 'aria-label': `Swap ${ex.name} for another exercise`,
            onclick: () => showExercisePicker({ heading: `Swap ${ex.name}`, onPick: (entry) => patchExercise(ei, swappedEntry(ex, entry)) }),
          }, 'Swap ⇄'),
          h('button', {
            type: 'button', class: 'btn-swap', 'aria-label': `Remove ${ex.name} from this workout`,
            onclick: () => { persist(exs.filter((_, i) => i !== ei)); draw(); },
          }, 'Remove'))),
      bwRow(),
      h('div', { style: 'margin-top:12px;display:flex;flex-direction:column;gap:8px' },
        h('div', { class: 'set-head' }, h('span', {}, 'Set'), h('span', {}, 'Target weight'), h('span', {}, 'Reps'), h('span', {})),
        ...setRows),
      h('button', {
        type: 'button', class: 'btn-ghost', style: 'margin-top:8px',
        onclick: () => {
          const last = ex.sets[ex.sets.length - 1] || { reps: '8-12', targetWeight: 'RPE 7' };
          patchExercise(ei, { ...ex, sets: [...ex.sets, { reps: last.reps, targetWeight: last.targetWeight, actualReps: null, actualWeight: null, done: false }] });
        },
      }, '+ Add set'));
  }

  function addSection() {
    const kids = [
      h('div', { class: 'row' },
        h('button', {
          type: 'button', class: 'btn-mid',
          onclick: () => showExercisePicker({ heading: 'Add an exercise', onPick: (entry) => { persist([...exs, loggedFromLibrary(entry)]); draw(); } }),
        }, '+ Add exercise'),
        h('button', {
          type: 'button', class: 'btn-mid',
          onclick: () => { cardioOpen = !cardioOpen; draw(); },
        }, cardioOpen ? 'Close cardio' : '+ Cardio finisher')),
    ];
    if (cardioOpen) {
      const field = (label, val, set, attrs = {}) => h('label', { style: 'flex:1;min-width:90px' },
        h('span', { class: 'dim', style: 'font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em' }, label),
        h('input', { class: 'input', style: 'margin-top:4px', value: val, oninput: (e) => set(e.target.value), ...attrs }));
      kids.push(h('div', { style: 'margin-top:12px' },
        h('div', { class: 'row', style: 'align-items:flex-end' },
          field('Minutes', cardioMins, (v) => { cardioMins = v; }, { type: 'number', inputmode: 'numeric', min: '1', max: '180' }),
          field('Incline', cardioIncline, (v) => { cardioIncline = v; }, { type: 'number', inputmode: 'numeric', min: '0', max: '40' }),
          field('Speed (mph)', cardioSpeed, (v) => { cardioSpeed = v; }, { type: 'number', inputmode: 'decimal', step: '0.1' })),
        h('button', {
          type: 'button', class: 'btn-mid', style: 'margin-top:10px',
          onclick: () => {
            const entry = buildCardioEntry();
            const idx = exs.findIndex(e => e.name.toLowerCase() === 'treadmill');
            cardioOpen = false;
            if (idx >= 0) patchExercise(idx, entry);
            else { persist([...exs, entry]); draw(); }
          },
        }, 'Add treadmill finisher')));
    }
    return h('section', { class: 'card' }, ...kids);
  }

  function draw() {
    container.replaceChildren();
    // Set controls are live on planned workouts too — the first
    // logged set auto-starts the session (ensureStarted). Only a
    // non-planned, non-active workout (e.g. skipped) stays locked.
    const controlsOff = !isActive && workout.status !== 'planned';
    if (workout.aiNote) {
      container.append(h('div', { class: 'note-box' },
        h('p', {}, 'AI adjusted this session'),
        h('p', {}, workout.aiNote)));
    }
    container.append(h('div', { class: 'row-between', style: 'margin:12px 0' },
      h('p', { class: 'dim', style: 'font-size:13px;padding-right:12px' },
        editing ? 'Quick edits save automatically and apply to this workout. For program-wide changes, ask your coach.' : ''),
      h('button', {
        type: 'button', class: 'btn-swap', 'aria-pressed': editing,
        onclick: () => { editing = !editing; draw(); },
      }, editing ? 'Done editing' : 'Edit workout')));
    container.append(saveNote);
    paintSaveNote();
    const list = h('div', { class: 'stack3', style: 'margin-top:0' });
    exs.forEach((ex, ei) => {
      if (editing) { list.append(editSection(ex, ei)); return; }
      const sec = h('section', { class: 'card' },
        h('div', { class: 'row-between' },
          h('div', {},
            h('h3', { class: 'h-ex' }, ex.name),
            h('p', { class: 'dim', style: 'font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;margin-top:2px' }, `${ex.muscle} · rest ${ex.restSeconds}s`)),
          h('button', {
            type: 'button', class: 'btn-swap', 'aria-label': `Substitute for ${ex.name}`,
            onclick: () => showSubSheet(workout, ex),
          }, 'Swap ⇄')),
        bwRow(),
        ex.notes ? h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' }, ex.notes) : null,
        h('div', { style: 'margin-top:12px;display:flex;flex-direction:column;gap:8px' },
          h('div', { class: 'set-head' }, h('span', {}, 'Set'), h('span', {}, `Weight (${unit()})`), h('span', {}, 'Reps'), h('span', { style: 'text-align:center' }, 'Done')),
          ex.sets.map((s, si) => {
            const isWu = s.setType === 'Warm-up';
            const row = h('div', { class: `set-row${s.done ? ' done' : ''}` },
              h('span', { class: 'set-num tnum', title: isWu ? 'Warm-up set' : '' }, isWu ? 'WU' : si + 1),
              h('input', {
                type: 'number', inputmode: 'decimal', class: 'set-input tnum',
                'aria-label': `${ex.name} set ${si + 1} weight in ${unit() === 'kg' ? 'kilograms' : 'pounds'}`,
                placeholder: (convTarget(s.targetWeight || '') || '').replace(/[^0-9.]/g, '') || '—',
                value: s.actualWeight === null || s.actualWeight === undefined ? '' : dispW(s.actualWeight), disabled: controlsOff,
                onfocus: (e) => { try { e.target.select(); } catch { /* some mobile browsers */ } },
                oninput: (e) => {
                  const raw = e.target.value;
                  if (raw !== '' && parseLoggedWeight(raw) === undefined) {
                    e.target.value = s.actualWeight === null || s.actualWeight === undefined ? '' : dispW(s.actualWeight);
                    return;
                  }
                  patchSet(ei, si, { actualWeight: raw === '' ? null : raw }, false, true);
                },
              }),
              h('input', {
                type: 'number', inputmode: 'numeric', class: 'set-input tnum',
                'aria-label': `${ex.name} set ${si + 1} reps done`,
                placeholder: s.reps, value: s.actualReps ?? '', disabled: controlsOff,
                onfocus: (e) => { try { e.target.select(); } catch { /* some mobile browsers */ } },
                oninput: (e) => {
                  const raw = e.target.value;
                  if (raw !== '' && parseLoggedReps(raw) === undefined) {
                    e.target.value = s.actualReps ?? '';
                    return;
                  }
                  patchSet(ei, si, { actualReps: raw === '' ? null : raw }, false, true);
                },
              }),
              h('button', {
                type: 'button', class: `done-btn${s.done ? ' on' : ''}`,
                'aria-label': `Mark ${ex.name} set ${si + 1} done`, 'aria-pressed': s.done, disabled: controlsOff,
                onclick: () => {
                  /* Read the live set, not the closure from the last
                   * draw: typing no longer rebuilds the card, so the
                   * closed-over set is stale and would wipe the
                   * weight/reps the athlete just entered. */
                  const cur = (exs[ei] && exs[ei].sets[si]) || s;
                  patchSet(ei, si, {
                    done: !cur.done,
                    actualReps: cur.actualReps ?? (parseInt(cur.reps, 10) || null),
                    actualWeight: cur.actualWeight,
                  }, !cur.done);
                },
              }, '✓'));
            return row;
          })),
        restTimerRow(ei),
        h('p', { class: 'dim', style: 'margin-top:8px;padding:0 4px;font-size:12px' },
          `Target: ${ex.sets[0]?.reps ?? ''} reps @ ${convTarget(ex.sets[0]?.targetWeight ?? '')} per set`));
      list.append(sec);
    });
    if (editing) list.append(addSection());
    container.append(list);

    let done = 0, total = 0;
    for (const ex of exs) for (const s of ex.sets) { total++; if (s.done) done++; }

    const actions = h('div', { style: 'margin-top:20px;display:flex;flex-direction:column;gap:8px;padding-bottom:16px' });
    if (!isActive && workout.status === 'planned') {
      actions.append(
        h('button', {
          type: 'button', class: 'btn-big', style: 'margin-top:0',
          onclick: (e) => withBusy(e.currentTarget, 'Starting…', async () => {
            // A body-weight save still in flight when Start is tapped
            // must land BEFORE the refresh re-reads the workout, or
            // the re-rendered cards come back blank (Jordan, Dec 7,
            // 2026 — the entered weight vanished on Start). A typed
            // but unsaved value is flushed the same way, so Start
            // never discards it.
            if (bwEditing && String(bwDraft ?? '').trim() !== '') saveBodyWeight();
            if (bwSavePromise) await bwSavePromise;
            await api.startWorkout(workout.id);
            await refresh();
          }).catch(() => {}),
        }, 'Start workout'),
        h('button', {
          type: 'button', class: 'btn-ghost',
          onclick: (e) => withBusy(e.currentTarget, 'Skipping…', async () => { await api.skipWorkout(workout.id); await refresh(); }).catch(() => {}),
        }, 'Skip this session'));
    }
    if (isActive) {
      const fin = h('button', {
        type: 'button', class: 'btn-big btn-finish',
        onclick: async () => {
          fin.disabled = true;
          fin.textContent = 'AI is adapting your next session…';
          try {
            if (saveTimer) clearTimeout(saveTimer);
            await api.updateWorkout(workout.id, JSON.stringify(exs));
            clearDraft(workout.id); // finished — the server copy is the record now
            draftFlushers.delete(workout.id);
            const durSec = Math.round((Date.now() - startedAt) / 1000);
            const d = await api.completeWorkout(workout.id, durSec);
            state.data = await api.bootstrap();
            onFinished(d.adaptation, {
              title: workout.title,
              dateLabel: fmtDate(workout.scheduledFor),
              exercises: exs,
              durationSec: durSec,
            });
            window.scrollTo(0, 0);
          } catch (err) {
            fin.disabled = false;
            fin.textContent = `Finish workout · ${done}/${total} sets`;
            actions.append(h('p', { class: 'err-text', role: 'alert' }, `Couldn't finish — ${err.message}. Your logged sets are saved; try again.`));
          }
        },
      }, `Finish workout · ${done}/${total} sets`);
      actions.append(fin);
    }
    container.append(actions);
  }

  /* The built-in next-set rule, mirrored from the server (storage
   * is pounds): target reps met or beaten -> +5 lb upper-body /
   * +10 lb lower-body; fell short -> same weight. */
  const LOWER_BODY = ['Quads', 'Hamstrings', 'Glutes', 'Calves'];
  function repTopOf(reps) {
    const parts = String(reps || '').split('-').map(x => parseInt(x, 10)).filter(Number.isFinite);
    return parts.length ? parts[parts.length - 1] : null;
  }
  function fallbackNextWeight(ex, set) {
    const w = Number(set.actualWeight);
    if (!Number.isFinite(w) || !(w > 0)) return null;
    const top = repTopOf(set.reps);
    const r = Number(set.actualReps);
    if (top === null || !Number.isFinite(r)) return Math.round(w * 10) / 10;
    if (r >= top) return Math.round((w + (LOWER_BODY.includes(ex.muscle) ? 10 : 5)) * 10) / 10;
    return Math.round(w * 10) / 10;
  }

  /* After a set is checked off: pre-fill the NEXT set's weight box.
   * The rule's answer goes in immediately (logging never waits);
   * the coach's pick replaces it only if the box still holds the
   * rule's answer untouched and the set hasn't been logged. Warm-up
   * sets are programmed ramps — never suggested over. */
  function maybeSuggestNext(ei, si) {
    const ex = exs[ei];
    if (!ex || !Array.isArray(ex.sets)) return;
    const logged = ex.sets[si];
    const nxt = ex.sets[si + 1];
    if (!logged || !nxt) return;
    if (logged.setType === 'Warm-up' || nxt.setType === 'Warm-up') return;
    if (!(Number(logged.actualWeight) > 0) || nxt.done) return;
    if (nxt.actualWeight !== null && nxt.actualWeight !== undefined && nxt.actualWeight !== '') return;
    const fb = fallbackNextWeight(ex, logged);
    if (fb === null) return;
    const key = `${ei}:${si + 1}`;
    suggestedSets.add(key);
    persist(exs.map((e2, i) => i !== ei ? e2 : {
      ...e2, sets: e2.sets.map((s, j) => j !== si + 1 ? s : { ...s, actualWeight: fb }),
    }));
    const todaySets = ex.sets.slice(0, si)
      .filter(s => s.done && Number(s.actualWeight) > 0)
      .map(s => ({ weight: s.actualWeight, reps: s.actualReps }));
    api.nextSetWeight(workout.id, {
      exerciseName: ex.name, muscle: ex.muscle,
      weight: logged.actualWeight, reps: logged.actualReps, targetReps: logged.reps,
      todaySets,
    }).then(d => {
      if (!d || !(Number(d.weight) > 0) || d.weight === fb) return;
      if (!suggestedSets.has(key)) return; // the athlete made the box theirs
      const cur = exs[ei] && exs[ei].sets[si + 1];
      if (!cur || cur.done || Number(cur.actualWeight) !== fb) return;
      persist(exs.map((e2, i) => i !== ei ? e2 : {
        ...e2, sets: e2.sets.map((s, j) => j !== si + 1 ? s : { ...s, actualWeight: d.weight }),
      }));
      draw();
    }).catch(() => { /* the rule's answer is already in the box */ });
  }

  function patchSet(ei, si, patch, openTimer = false, fromTyping = false) {
    ensureStarted();
    const nextPatch = { ...patch };
    if (fromTyping && patch.actualWeight !== undefined) {
      const parsed = parseLoggedWeight(patch.actualWeight);
      if (parsed === undefined) return; // keep the previous valid value
      nextPatch.actualWeight = parsed;
    }
    if (fromTyping && patch.actualReps !== undefined) {
      const parsed = parseLoggedReps(patch.actualReps);
      if (parsed === undefined) return;
      nextPatch.actualReps = parsed;
    }
    // Typing a weight by hand takes the box out of suggestion land.
    if (nextPatch.actualWeight !== undefined && nextPatch.done === undefined) suggestedSets.delete(`${ei}:${si}`);
    const next = exs.map((ex, i) => i !== ei ? ex : { ...ex, sets: ex.sets.map((s, j) => j !== si ? s : { ...s, ...nextPatch }) });
    persist(next);
    // Checking a set off starts that exercise's own rest timer on
    // its card (Settings toggles honored inside startRestTimer).
    if (openTimer) startRestTimer(ei);
    if (nextPatch.done === true) maybeSuggestNext(ei, si);
    /* Typing must NOT rebuild the card. A redraw on the weight/reps
     * change event destroyed the ✓ button before the tap landed, so
     * the first Done tap after typing did nothing — and moving from
     * weight to reps dropped the keyboard mid-set. */
    if (!fromTyping) draw();
  }

  // An adopted draft re-syncs to the server on open.
  if (draft && loggedDataCount(draft) > loggedDataCount(parseEx(workout.exercisesJson))) persist(exs);
  draw();
  return container;
}

/* ================= Coach ================= */
const QUICK = ['How am I doing on protein today?', 'What should I eat after my workout?', 'Why is this exercise in my program?', 'My shoulder is sore today — adjust my next workout'];

function coachView(messages) {
  const wrap = h('div', { class: 'coach-wrap', style: 'display:flex;flex-direction:column' });
  const list = h('div', { class: 'coach-thread', style: 'display:flex;flex-direction:column;gap:12px;padding-bottom:16px' });
  let draft = '';
  let sending = false;

  function draw() {
    list.replaceChildren();
    if (messages.length === 0) {
      list.append(h('p', { class: 'card dim', style: 'font-size:14px' },
        "Your coach knows your training, today's protein, and this week's meal plan. Ask about a lift, a meal, or how the two fit together."));
    }
    for (const m of messages) {
      let targetTitle = '';
      if (m.suggestionJson) { try { targetTitle = JSON.parse(m.suggestionJson).workoutTitle ?? ''; } catch { /* ignore */ } }
      const bubble = h('div', { class: `msg ${m.role}` }, h('p', { style: 'margin:0' }, m.content));
      if (m.suggestionJson && m.role === 'assistant') {
        if (m.applied) {
          bubble.append(h('p', { class: 'applied' }, `✓ Applied to ${targetTitle || 'your next workout'}`));
        } else {
          bubble.append(h('button', {
            type: 'button', class: 'btn-mid', style: 'margin-top:12px;font-size:20px;padding:10px',
            onclick: (e) => withBusy(e.currentTarget, 'Applying…', async () => { await api.applyCoachSuggestion(m.id); await refresh(); })
              .catch((err) => { bubble.append(h('p', { class: 'err-text', role: 'alert', style: 'margin-top:8px' }, `Couldn't apply it — ${err.message}`)); }),
          }, `Apply to ${targetTitle || 'next workout'}`));
        }
      }
      list.append(h('div', { class: `msg-row ${m.role}` }, bubble));
    }
    if (sending) list.append(h('p', { class: 'dim', style: 'font-size:14px' }, 'Coach is thinking…'));
    wrap.replaceChildren(list, bar);
    /* Keep the newest bubble above the sticky composer and the
     * bottom nav. scrollIntoView alone left the reply tucked under
     * the input bar on a phone. */
    requestAnimationFrame(() => {
      const last = list.lastElementChild;
      if (!last) return;
      const nav = document.querySelector('.nav');
      const barH = bar.getBoundingClientRect().height;
      const navH = nav ? nav.getBoundingClientRect().height : 56;
      const limit = window.innerHeight - barH - navH - 28;
      const overflow = last.getBoundingClientRect().bottom - limit;
      if (overflow > 0) window.scrollBy(0, overflow);
    });
  }

  async function send(content) {
    const t = (content ?? draft).trim();
    if (!t || sending) return;
    sending = true; draw();
    try { await api.coachSend(t); draft = ''; input.value = ''; await refresh(); }
    catch (e) {
      sending = false; draw();
      // Plain-words failure + a real Retry — never a spinner forever,
      // never a blank. The draft is still in the box either way.
      list.append(h('div', { role: 'alert', style: 'display:flex;flex-direction:column;gap:8px' },
        h('p', { class: 'err-text', style: 'margin:0' }, `The coach didn't answer — ${e.message}. Your message is still in the box below.`),
        h('button', { type: 'button', class: 'btn-mid', style: 'max-width:10rem', onclick: () => send(t) }, 'Retry')));
    }
  }

  const input = h('input', {
    id: 'coach-input', class: 'input', style: 'flex:1;min-width:0', placeholder: 'Ask your coach…',
    oninput: (e) => { draft = e.target.value; },
  });
  const bar = h('div', { class: 'coach-bar' },
    h('div', { class: 'chip-row' }, QUICK.map(q => h('button', {
      type: 'button', class: 'quick-chip', disabled: sending, onclick: () => send(q),
    }, q))),
    h('form', {
      class: 'row', onsubmit: (e) => { e.preventDefault(); send(); },
    },
      h('label', { class: 'sr-only', for: 'coach-input' }, 'Message your AI coach'),
      input,
      h('button', { type: 'submit', class: 'send-btn', disabled: sending }, 'Send')));

  draw();
  return wrap;
}

/* ================= Settings ================= */
const SPLITS_UI = SPLIT_VALUES;
const VARIETY_UI = ['Consistent', 'Balanced', 'Varied'];
const REP_STYLES_UI = ['Standard', 'To failure', 'Tempo'];
const DELOADS_UI = ['None', 'Every 4 weeks', 'Every 6 weeks', 'Every 8 weeks'];
const MUSCLES_UI = ['Chest', 'Back', 'Shoulders', 'Biceps', 'Triceps', 'Quads', 'Hamstrings', 'Glutes', 'Calves', 'Core'];

/* Workout Settings — a section of the Program tab (Jordan's ruling,
 * Dec 1: no separate Settings tab). Account line + the full training
 * profile form; saving posts to /api/profile like it always did. */
function workoutSettingsSection(data) {
  const pre = data.profile || {};
  const f = {
    split: SPLITS_UI.includes(pre.split) ? pre.split : 'Auto',
    splitCustom: pre.splitCustom || '',
    goal: GOALS.includes(pre.goal) ? pre.goal : GOALS[0],
    experience: LEVELS.includes(pre.experience) ? pre.experience : LEVELS[1],
    variety: VARIETY_UI.includes(pre.variety) ? pre.variety : 'Consistent',
    days: pre.daysPerWeek || 3,
    minutes: pre.sessionMinutes || 60,
    equip: pre.equipment && pre.equipment.length ? [...pre.equipment] : ['Barbell & rack', 'Dumbbells', 'Bench'],
    setsText: (pre.setsOptions || []).join(', '),
    repsText: (pre.repRanges || []).join(', '),
    repStyle: REP_STYLES_UI.includes(pre.repStyle) ? pre.repStyle : 'Standard',
    deload: DELOADS_UI.includes(pre.deload) ? pre.deload : 'None',
    focused: [...(pre.focusedMuscles || [])],
    excluded: [...(pre.excludedMuscles || [])],
    limitations: pre.limitations || '',
    warmup: !!pre.warmup, stretching: !!pre.stretching, supersets: !!pre.supersets,
    dropsets: !!pre.dropsets, warmupSets: !!pre.warmupSets,
    restTimer: pre.restTimer !== false,
    restSeconds: [60, 90, 120, 180].includes(pre.restSeconds) ? pre.restSeconds : 90,
    restAutoStart: pre.restAutoStart !== false,
    units: pre.units === 'kg' ? 'kg' : 'lb',
    equipmentAccess: ['Full gym', 'Dumbbells + bodyweight', 'Home minimal'].includes(pre.equipmentAccess) ? pre.equipmentAccess : 'Full gym',
    trainingDays: [...(pre.trainingDays || [])],
    progressionPace: ['Conservative', 'Standard', 'Aggressive'].includes(pre.progressionPace) ? pre.progressionPace : 'Standard',
    cardioOn: !!pre.cardioFinisher,
    cardioFinisher: ['Treadmill', 'Stationary Bike', 'Rowing Machine', 'Stair Climber', 'Elliptical'].includes(pre.cardioFinisher) ? pre.cardioFinisher : 'Treadmill',
    cardioMinutes: pre.cardioMinutes || 20,
    absFinisher: !!pre.absFinisher,
    blocked: [...(pre.blockedExercises || [])],
    blockQuery: '',
    lib: null,
    libErr: '',
    appearance: ['Auto', 'Light', 'Dark'].includes(pre.appearance) ? pre.appearance : 'Auto',
    error: '',
    pending: false,
    curPw: '', newPw: '', newPw2: '', pwMsg: '', pwErr: '',
    delPw: '', delErr: '', confirmDelete: false,
  };
  const root = h('div', {});
  /* The blocklist picker reads the same library as the quick-edit
   * picker; load it once (cached) and redraw when it lands. */
  loadExerciseLibrary()
    .then(lib => { f.lib = lib; draw(); })
    .catch(() => { f.lib = []; f.libErr = "The exercise list couldn't load — you can still remove entries below."; draw(); });

  function draw() {
    const chip = (active, label, fn) => h('button', {
      type: 'button', class: `chip${active ? ' chip-on' : ''}`, 'aria-pressed': active, onclick: fn,
    }, label);
    const section = (title, ...kids) => h('section', { class: 'section' },
      h('h2', { class: 'h-sec' }, title), ...kids);
    const toggle = (title, desc, key) => h('div', { class: 'toggle-row' },
      h('div', {},
        h('p', { class: 't' }, title),
        h('p', { class: 'd' }, desc)),
      h('button', {
        type: 'button', class: `chip${f[key] ? ' chip-on' : ''}`, 'aria-pressed': f[key],
        'aria-label': `${title} ${f[key] ? 'on' : 'off'}`,
        onclick: () => { f[key] = !f[key]; draw(); },
      }, f[key] ? 'On' : 'Off'));

    const saveBtn = h('button', {
      type: 'button', class: 'btn-big', disabled: f.pending || f.equip.length === 0,
      onclick: async () => {
        // Parse the free-text schemes here so typos surface as a plain
        // error instead of silently saving something else.
        const setsOptions = [];
        if (f.setsText.trim()) {
          for (const tok of f.setsText.split(',').map(s => s.trim()).filter(Boolean)) {
            const n = Number(tok);
            if (!Number.isInteger(n) || n < 1 || n > 8) { f.error = 'Number of sets: use whole numbers separated by commas, like 3, 4, 5.'; draw(); return; }
            if (!setsOptions.includes(n)) setsOptions.push(n);
          }
        }
        const repRanges = [];
        if (f.repsText.trim()) {
          for (const tok of f.repsText.split(',').map(s => s.trim()).filter(Boolean)) {
            const norm = tok.replace(/\s+/g, '');
            if (!/^\d{1,3}-\d{1,3}$/.test(norm) && !/^\d{1,3}$/.test(norm)) { f.error = 'Rep ranges: use ranges separated by commas, like 8-12, 12-15.'; draw(); return; }
            if (!repRanges.includes(norm)) repRanges.push(norm);
          }
        }
        f.pending = true; f.error = ''; draw();
        try {
          const d = await api.saveProfile({
            goal: f.goal, experience: f.experience, daysPerWeek: f.days,
            equipment: f.equip, limitations: f.limitations, sessionMinutes: f.minutes,
            split: f.split, splitCustom: f.split === 'Custom' ? f.splitCustom : '', variety: f.variety, setsOptions, repRanges,
            repStyle: f.repStyle, deload: f.deload,
            focusedMuscles: f.focused, excludedMuscles: f.excluded,
            warmup: f.warmup, stretching: f.stretching, supersets: f.supersets,
            dropsets: f.dropsets, warmupSets: f.warmupSets, restTimer: f.restTimer,
            restSeconds: f.restSeconds, restAutoStart: f.restAutoStart,
            units: f.units, equipmentAccess: f.equipmentAccess, trainingDays: f.trainingDays,
            progressionPace: f.progressionPace,
            cardioFinisher: f.cardioOn ? f.cardioFinisher : '', cardioMinutes: f.cardioMinutes,
            absFinisher: f.absFinisher,
            blockedExercises: f.blocked, appearance: f.appearance,
          });
          state.settingsFlash = d.regenerated
            ? 'Saved — your planned week was rebuilt to match. Completed history and PRs are untouched.'
            : 'Saved. Your coach works from these on its next message.';
          await refresh();
        } catch (e) {
          f.pending = false;
          f.error = `Couldn't save — ${e.message}`;
          draw();
        }
      },
    }, f.pending ? 'Saving…' : 'Save settings');

    /* Blocklist search results live in their own box so typing in
     * the search field doesn't redraw (and defocus) the whole form. */
    const blockResultsBox = h('div', { class: 'stack3', style: 'margin-top:8px' });
    function drawBlockResults() {
      blockResultsBox.replaceChildren();
      const q = f.blockQuery.trim().toLowerCase();
      if (!q) return;
      if (!f.lib) { blockResultsBox.append(h('p', { class: 'dim', style: 'font-size:14px' }, 'Loading the exercise list…')); return; }
      const hits = f.lib.filter(e => e.name.toLowerCase().includes(q) && !f.blocked.includes(e.name)).slice(0, 8);
      if (!hits.length) { blockResultsBox.append(h('p', { class: 'dim', style: 'font-size:14px' }, 'No matches.')); return; }
      for (const e of hits) {
        blockResultsBox.append(h('div', { class: 'card-sm row-between' },
          h('span', {}, h('span', { style: 'font-weight:600' }, e.name), h('span', { class: 'dim' }, ` · ${e.muscle}`)),
          h('button', {
            type: 'button', class: 'btn-swap', 'aria-label': `Block ${e.name}`,
            onclick: () => { f.blocked = [...f.blocked, e.name]; draw(); },
          }, 'Block')));
      }
    }
    drawBlockResults();

    root.replaceChildren(...els(
      h('h2', { class: 'h-sec', style: 'margin-top:32px' }, 'Workout Settings'),
      h('p', { class: 'dim', style: 'font-size:14px;margin-top:4px' }, 'Your account, and the answers your coach builds your program from.'),
      state.settingsFlash ? h('div', { class: 'flash', role: 'status', style: 'margin-top:16px' },
        h('p', { style: 'font-size:15px;font-weight:600' }, state.settingsFlash)) : null,
      h('div', { class: 'profile-grid' },
        h('div', { class: 'cell' }, h('p', { class: 'k' }, 'Username'), h('p', { class: 'v' }, data.username || '—')),
        h('div', { class: 'cell' }, h('p', { class: 'k' }, 'AI brain'),
          h('p', { class: 'v' }, data.ai && data.ai.live ? data.ai.label : 'Not connected'))),
      data.ai && data.ai.live ? null
        : h('p', { class: 'dim', style: 'margin-top:8px;font-size:14px' }, 'No AI brain is connected on the server — built-in program rules answer instead, and say so.'),
      h('div', { class: 'row', style: 'margin-top:12px' },
        h('button', {
          type: 'button', class: 'btn-soft',
          onclick: async () => { try { await api.logout(); } catch { /* session gone either way */ } location.href = '/login'; },
        }, 'Sign out')),
      section('Account',
        h('p', { class: 'dim', style: 'font-size:14px' }, 'Change the password on this account, or delete the account and everything in it. Deleting cannot be undone.'),
        h('label', { class: 'dim', style: 'font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em', for: 'pw-current' }, 'Current password'),
        h('input', {
          id: 'pw-current', type: 'password', class: 'input', style: 'margin-top:4px', autocomplete: 'current-password',
          value: f.curPw, oninput: (e) => { f.curPw = e.target.value; },
        }),
        h('label', { class: 'dim', style: 'font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;display:block;margin-top:10px', for: 'pw-new' }, 'New password'),
        h('input', {
          id: 'pw-new', type: 'password', class: 'input', style: 'margin-top:4px', autocomplete: 'new-password',
          placeholder: '6+ characters', value: f.newPw, oninput: (e) => { f.newPw = e.target.value; },
        }),
        h('label', { class: 'dim', style: 'font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;display:block;margin-top:10px', for: 'pw-new2' }, 'Confirm new password'),
        h('input', {
          id: 'pw-new2', type: 'password', class: 'input', style: 'margin-top:4px', autocomplete: 'new-password',
          value: f.newPw2, oninput: (e) => { f.newPw2 = e.target.value; },
        }),
        h('button', {
          type: 'button', class: 'btn-mid', style: 'margin-top:12px',
          onclick: async (e) => {
            f.pwErr = ''; f.pwMsg = '';
            if (f.newPw !== f.newPw2) { f.pwErr = 'The two new passwords don\'t match.'; draw(); return; }
            await withBusy(e.currentTarget, 'Saving…', async () => {
              await api.changePassword(f.curPw, f.newPw);
              f.curPw = ''; f.newPw = ''; f.newPw2 = '';
              f.pwMsg = 'Password changed. Other signed-in devices will need the new one.';
              draw();
            }).catch((err) => { f.pwErr = err.message; draw(); });
          },
        }, 'Change password'),
        f.pwMsg ? h('p', { class: 'dim', style: 'margin-top:8px;font-size:14px' }, f.pwMsg) : null,
        f.pwErr ? h('p', { class: 'err-text', role: 'alert', style: 'margin-top:8px' }, f.pwErr) : null,
        h('label', { class: 'dim', style: 'font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;display:block;margin-top:18px', for: 'del-pw' }, 'Password to delete this account'),
        h('input', {
          id: 'del-pw', type: 'password', class: 'input', style: 'margin-top:4px', autocomplete: 'current-password',
          value: f.delPw, oninput: (e) => { f.delPw = e.target.value; },
        }),
        h('button', {
          type: 'button', class: 'btn-ghost', style: 'margin-top:8px;color:var(--hot)',
          onclick: async (e) => {
            f.delErr = '';
            if (!f.confirmDelete) { f.confirmDelete = true; draw(); return; }
            await withBusy(e.currentTarget, 'Deleting…', async () => {
              await api.deleteAccount(f.delPw);
              location.href = '/login';
            }).catch((err) => { f.confirmDelete = false; f.delErr = err.message; draw(); });
          },
        }, f.confirmDelete ? 'Tap again to delete this account' : 'Delete account'),
        f.delErr ? h('p', { class: 'err-text', role: 'alert' }, f.delErr) : null),
      /* Focus + exclusions sit at the TOP of Settings (round 3):
       * they're the strongest steering the athlete has, and they
       * were buried below a dozen other sections. */
      section('Focused muscles', h('p', { class: 'dim', style: 'font-size:14px' }, 'Muscles you want MORE of — they get extra exercises and lead their sessions.'),
        h('div', { class: 'chip-row' },
          MUSCLES_UI.map(m => chip(f.focused.includes(m), m, () => {
            f.focused = f.focused.includes(m) ? f.focused.filter(x => x !== m) : [...f.focused, m];
            f.excluded = f.excluded.filter(x => x !== m); draw();
          })))),
      section('Excluded muscles', h('p', { class: 'dim', style: 'font-size:14px' }, 'Muscles to leave alone — nothing gets programmed for these, ever.'),
        h('div', { class: 'chip-row' },
          MUSCLES_UI.map(m => chip(f.excluded.includes(m), m, () => {
            f.excluded = f.excluded.includes(m) ? f.excluded.filter(x => x !== m) : [...f.excluded, m];
            f.focused = f.focused.filter(x => x !== m); draw();
          })))),
      section('Split', h('div', { class: 'chip-row' },
        SPLITS_UI.map(s => chip(f.split === s, splitLabel(s), () => { f.split = s; draw(); })))),
      f.split === 'Custom' ? h('section', { class: 'section' },
        h('label', { class: 'h-sec', for: 'split-custom-set' }, 'Your days, in order'),
        h('p', { class: 'dim', style: 'font-size:14px' }, 'Your training days separated by commas — programs build exactly these, in this order.'),
        h('input', {
          id: 'split-custom-set', class: 'input', style: 'margin-top:8px',
          placeholder: 'e.g. Push, Pull, Legs, Arms, Conditioning',
          value: f.splitCustom,
          oninput: (e) => { f.splitCustom = e.target.value; },
        })) : null,
      section('Your goal', h('div', { class: 'chip-row' },
        GOALS.map(g => chip(f.goal === g, g, () => { f.goal = g; draw(); })))),
      section('Experience', h('div', { class: 'chip-row' },
        LEVELS.map(l => chip(f.experience === l, l, () => { f.experience = l; draw(); })))),
      section('Variety', h('div', { class: 'chip-row' },
        VARIETY_UI.map(v => chip(f.variety === v, v, () => { f.variety = v; draw(); })))),
      section('Workouts per week', h('div', { class: 'chip-row' },
        [2, 3, 4, 5, 6].map(d => h('button', {
          type: 'button', class: `day-btn${f.days === d ? ' day-btn-on' : ''}`,
          'aria-label': `${d} workouts per week`, 'aria-pressed': f.days === d,
          onclick: () => { f.days = d; draw(); },
        }, d)))),
      section('Training days', h('p', { class: 'dim', style: 'font-size:14px' }, 'The weekdays your sessions land on. Leave all off and the week spreads out evenly.'),
        h('div', { class: 'chip-row' },
          ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(d => chip(f.trainingDays.includes(d), d, () => {
            f.trainingDays = f.trainingDays.includes(d) ? f.trainingDays.filter(x => x !== d) : [...f.trainingDays, d]; draw();
          })))),
      section('Workout duration', h('div', { class: 'chip-row' },
        [45, 60, 75, 90].map(m => h('button', {
          type: 'button', class: `min-btn${f.minutes === m ? ' min-btn-on' : ''}`,
          'aria-label': `${m} minutes per workout`, 'aria-pressed': f.minutes === m,
          onclick: () => { f.minutes = m; draw(); },
        }, `${m} min`)))),
      section('Equipment you have', h('div', { class: 'chip-row' },
        EQUIP.map(e => chip(f.equip.includes(e), e, () => {
          f.equip = f.equip.includes(e) ? f.equip.filter(x => x !== e) : [...f.equip, e]; draw();
        })))),
      section('Equipment access', h('p', { class: 'dim', style: 'font-size:14px' }, 'Where you train — generation only picks lifts that fit. A limited access overrides the list above.'),
        h('div', { class: 'chip-row' },
          ['Full gym', 'Dumbbells + bodyweight', 'Home minimal'].map(a => chip(f.equipmentAccess === a, a, () => { f.equipmentAccess = a; draw(); })))),
      h('section', { class: 'section' },
        h('label', { class: 'h-sec', for: 'sets-options' }, 'Number of sets'),
        h('p', { class: 'dim', style: 'font-size:14px' }, 'The set counts the generator can give an exercise. Blank = coach\'s choice.'),
        h('input', {
          id: 'sets-options', class: 'input', style: 'margin-top:8px', inputmode: 'numeric',
          placeholder: 'e.g. 3, 4, 5', value: f.setsText,
          oninput: (e) => { f.setsText = e.target.value; },
        })),
      h('section', { class: 'section' },
        h('label', { class: 'h-sec', for: 'rep-ranges' }, 'Rep ranges'),
        h('p', { class: 'dim', style: 'font-size:14px' }, 'The rep ranges the generator can use. Blank = coach\'s choice.'),
        h('input', {
          id: 'rep-ranges', class: 'input', style: 'margin-top:8px',
          placeholder: 'e.g. 8-12, 12-15', value: f.repsText,
          oninput: (e) => { f.repsText = e.target.value; },
        })),
      section('Rep style', h('div', { class: 'chip-row' },
        REP_STYLES_UI.map(r => chip(f.repStyle === r, r, () => { f.repStyle = r; draw(); })))),
      section('Deload periods', h('p', { class: 'dim', style: 'font-size:14px' }, 'Every 4th, 6th, or 8th week — counted from the day this profile was first saved — new sessions are built with about half the sets and loads about 40% lighter. None keeps every week at full weight.'),
        h('div', { class: 'chip-row' },
          DELOADS_UI.map(d => chip(f.deload === d, d, () => { f.deload = d; draw(); })))),
      h('section', { class: 'section' },
        h('label', { class: 'h-sec', for: 'set-limitations' }, 'Injuries or limitations'),
        h('p', { class: 'dim', style: 'font-size:14px' }, 'Anything the coach should program around.'),
        h('textarea', {
          id: 'set-limitations', class: 'input', rows: 3, style: 'margin-top:8px',
          placeholder: 'e.g. Left shoulder hurts on overhead press; avoid heavy deadlifts',
          value: f.limitations,
          oninput: (e) => { f.limitations = e.target.value; },
        })),
      section('Units', h('p', { class: 'dim', style: 'font-size:14px' }, 'Weights show and log in these. Your history converts — nothing is re-entered.'),
        h('div', { class: 'chip-row' },
          ['lb', 'kg'].map(u => chip(f.units === u, u === 'lb' ? 'Pounds (lb)' : 'Kilograms (kg)', () => { f.units = u; draw(); })))),
      section('Progression pace', h('p', { class: 'dim', style: 'font-size:14px' }, 'How much weight gets added when you beat a lift: Conservative +2.5 lb, Standard +5 lb, Aggressive +7.5 lb on upper-body lifts over 100 lb (smaller lifts and lower body scale too).'),
        h('div', { class: 'chip-row' },
          ['Conservative', 'Standard', 'Aggressive'].map(p => chip(f.progressionPace === p, p, () => { f.progressionPace = p; draw(); })))),
      h('section', { class: 'section' },
        h('h2', { class: 'h-sec' }, 'Cardio finisher'),
        toggle('Cardio finisher', 'New workouts come with a finisher already added at the end.', 'cardioOn'),
        f.cardioOn ? h('div', { style: 'margin-top:10px' },
          h('div', { class: 'chip-row' },
            ['Treadmill', 'Stationary Bike', 'Rowing Machine', 'Stair Climber', 'Elliptical'].map(c => chip(f.cardioFinisher === c, c, () => { f.cardioFinisher = c; draw(); }))),
          h('div', { class: 'chip-row', style: 'margin-top:8px' },
            [10, 15, 20, 30].map(m => h('button', {
              type: 'button', class: `min-btn${f.cardioMinutes === m ? ' min-btn-on' : ''}`,
              'aria-label': `${m} minute finisher`, 'aria-pressed': f.cardioMinutes === m,
              onclick: () => { f.cardioMinutes = m; draw(); },
            }, `${m} min`)))) : null),
      h('section', { class: 'section' },
        h('h2', { class: 'h-sec' }, 'Abs finisher'),
        toggle('Abs finisher', 'Every workout ends with 3 core movements that progress over the weeks — climb the reps, then move to the harder version.', 'absFinisher')),
      h('section', { class: 'section' },
        h('h2', { class: 'h-sec' }, 'Never program these'),
        h('p', { class: 'dim', style: 'font-size:14px' }, 'Exercises the coach must never give you — generation skips them, swaps never suggest them, and the coach refuses to add them.'),
        f.libErr ? h('p', { class: 'err-text', role: 'alert', style: 'margin-top:8px' }, f.libErr) : null,
        h('input', {
          class: 'input', style: 'margin-top:8px', placeholder: 'Search exercises to block…',
          'aria-label': 'Search exercises to block', value: f.blockQuery,
          oninput: (e) => { f.blockQuery = e.target.value; drawBlockResults(); },
        }),
        blockResultsBox,
        f.blocked.length ? h('div', { class: 'chip-row', style: 'margin-top:10px' },
          f.blocked.map(n => h('button', {
            type: 'button', class: 'chip chip-on', 'aria-label': `Remove ${n} from the never-program list`,
            onclick: () => { f.blocked = f.blocked.filter(x => x !== n); draw(); },
          }, `${n} ✕`))) : h('p', { class: 'dim', style: 'font-size:14px;margin-top:8px' }, 'Nothing blocked yet.')),
      h('section', { class: 'section' },
        h('h2', { class: 'h-sec' }, 'Workout options'),
        toggle('Warmup', 'Start every workout with a 5-minute warm-up.', 'warmup'),
        toggle('Stretching', 'End every workout with a 5-minute stretch.', 'stretching'),
        toggle('Supersets', 'Pair exercises back-to-back with rest after the pair.', 'supersets'),
        toggle('Dropsets', 'The last exercise of each day finishes with a dropset.', 'dropsets'),
        toggle('Warmup sets', 'Two ramp-up sets (about 50% and 75%) are added before the first big lift of each workout.', 'warmupSets')),
      h('section', { class: 'section' },
        h('h2', { class: 'h-sec' }, 'Tools'),
        toggle('Rest timer', 'Pop the rest timer after each set you check off.', 'restTimer'),
        f.restTimer ? h('div', { style: 'margin-top:10px' },
          h('p', { class: 'dim', style: 'font-size:14px;margin-bottom:6px' }, 'Rest length'),
          h('div', { class: 'chip-row' },
            [60, 90, 120, 180].map(s => h('button', {
              type: 'button', class: `min-btn${f.restSeconds === s ? ' min-btn-on' : ''}`,
              'aria-label': `${s} second rest`, 'aria-pressed': f.restSeconds === s,
              onclick: () => { f.restSeconds = s; draw(); },
            }, `${s}s`))),
          h('div', { style: 'margin-top:6px' },
            toggle('Auto-start timer', 'The timer starts counting on its own. Off = it opens paused, you start it.', 'restAutoStart'))) : null),
      section('Appearance', h('p', { class: 'dim', style: 'font-size:14px' }, 'Applies right away, and on this device immediately.'),
        h('div', { class: 'chip-row' },
          ['Auto', 'Light', 'Dark'].map(a => chip(f.appearance === a, a, () => { f.appearance = a; applyAppearance(a); draw(); })))),
      f.error ? h('p', { class: 'err-box', role: 'alert' }, f.error) : null,
      f.equip.length === 0 ? h('p', { style: 'text-align:center;font-size:14px;margin-top:12px;color:var(--hot)' },
        'Pick at least one equipment option so the coach knows what you can train with.') : null,
      saveBtn,
      h('p', { class: 'dim', style: 'text-align:center;font-size:14px;margin-top:12px' },
        'Saving rebuilds your planned week to match — completed history and PRs are never touched.'),
    ));
  }
  draw();
  return root;
}

/* ================= Tabs ================= */
function todayTab(data) {
  const workouts = data.workouts;
  const active = workouts.find(w => w.status === 'active') ?? null;
  const planned = workouts.filter(w => w.status === 'planned');
  const completed = workouts.filter(w => w.status === 'completed').slice().reverse();
  const nextUp = active ?? planned[0] ?? null;
  const selected = state.selectedId != null ? workouts.find(w => w.id === state.selectedId) ?? null : null;
  const showing = selected && selected.status !== 'completed' ? selected : nextUp;

  const weekStart = new Date(); weekStart.setDate(weekStart.getDate() - 6);
  const doneThisWeek = completed.filter(w => w.completedAt && new Date(w.completedAt) >= weekStart);
  const weekVolume = doneThisWeek.reduce((s, w) => s + volumeOf(w), 0);
  const daySet = new Set(completed.map(w => w.completedAt ? localYmd(new Date(w.completedAt)) : '').filter(Boolean));
  let streak = 0; const cursor = new Date();
  if (!daySet.has(localYmd(cursor))) cursor.setDate(cursor.getDate() - 1);
  while (daySet.has(localYmd(cursor))) { streak++; cursor.setDate(cursor.getDate() - 1); }

  const frag = h('div', {});
  frag.append(h('div', { class: 'row-end' },
    h('div', {},
      h('p', { class: 'kicker' }, data.program.name),
      h('h1', { class: 'h1' }, showing ? (isToday(showing.scheduledFor) ? 'Today' : fmtDate(showing.scheduledFor)) : 'Rest up')),
    h('div', { class: 'stats' },
      h('div', { class: 'stat' }, h('b', { class: 'tnum' }, streak), h('span', {}, 'Day streak')),
      h('div', { class: 'stat' }, h('b', { class: 'tnum' }, doneThisWeek.length), h('span', {}, 'This week')),
      h('div', { class: 'stat' }, h('b', { class: 'tnum' }, (() => { const v = dispW(weekVolume); return v >= 1000 ? `${(v / 1000).toFixed(1)}k` : v; })()), h('span', {}, unit() === 'kg' ? 'Kg lifted' : 'Lb lifted')))));

  /* Wrong-account safety net (round 3): if this account has logged
   * nothing while the Gravl history lives on another account, say so
   * at the TOP of Today — unmissable, from first paint — not buried
   * on the History tab. The account consolidation is the real fix;
   * this is the net for anyone who still lands on the wrong one. */
  if (data.historyHint && data.historyHint.claimedByOther) {
    frag.append(h('div', { class: 'note-box', role: 'alert', style: 'margin-top:16px;border-color:var(--hot)' },
      h('p', { style: 'font-size:17px' }, 'Your history is on your other account'),
      h('p', {}, `This account has no workouts yet, but your ${data.historyHint.claimedWorkouts} logged sessions — your full Gravl history — are on your original account. Sign out and sign in with your original username to see it.`),
      h('button', {
        type: 'button', class: 'btn-mid', style: 'margin-top:10px',
        onclick: async () => { try { await api.logout(); } catch { /* session gone either way */ } location.href = '/login'; },
      }, 'Sign out')));
  }

  if (state.adaptFlash || state.shareInfo) {
    const af = state.adaptFlash;
    let changes = [];
    if (af) { try { changes = JSON.parse(af.changesJson); } catch { /* ignore */ } }
    const kids = [
      h('div', { class: 'row-between' },
        h('h3', {}, af ? "Workout done — AI adapted what's next" : 'Workout done'),
        h('button', {
          type: 'button', 'aria-label': 'Dismiss workout summary',
          style: 'background:none;border:none;font-weight:700;padding:0 8px;font-size:16px',
          onclick: () => { state.adaptFlash = null; state.shareInfo = null; state.shareFallback = false; state.shareCopied = false; render(); },
        }, '✕')),
    ];
    if (af) {
      kids.push(
        h('p', { style: 'margin-top:8px;font-size:15px;font-weight:500' }, af.explanation),
        changes.length ? h('ul', {}, changes.map(c => h('li', { html: `<strong>${esc(c.exercise)}:</strong> ${esc(c.change)} — ${esc(c.reason)}` }))) : null,
        h('p', { style: 'margin-top:8px;font-size:14px;font-weight:700' }, `Next up: ${af.nextTitle}`));
    }
    if (state.shareInfo) {
      const shareText = buildShareText(state.shareInfo, data.prs || []);
      kids.push(h('button', {
        type: 'button', class: 'btn-mid', style: 'margin-top:12px;background:var(--accent-ink);color:var(--accent-bright)',
        onclick: async () => {
          if (navigator.share) {
            try {
              await navigator.share({ title: `${state.shareInfo.title} — workout`, text: shareText });
            } catch (e) {
              // A cancelled share sheet is not an error: no message, no
              // state change. Anything else earns the fallback options.
              if (!e || e.name !== 'AbortError') { state.shareFallback = true; render(); }
            }
          } else {
            state.shareFallback = true;
            render();
          }
        },
      }, 'Share this workout'));
      if (state.shareFallback) {
        kids.push(h('div', { style: 'margin-top:10px;display:flex;flex-direction:column;gap:8px' },
          h('div', { class: 'row' },
            h('button', {
              type: 'button', class: 'btn-soft',
              onclick: async () => { if (await copyTextToClipboard(shareText)) { state.shareCopied = true; render(); } },
            }, state.shareCopied ? 'Copied ✓' : 'Copy summary'),
            h('a', { class: 'btn-soft', href: `sms:?&body=${encodeURIComponent(shareText)}`, style: 'text-decoration:none' }, 'Text it')),
          state.shareCopied ? h('p', { class: 'dim', style: 'font-size:14px' }, 'Copied — paste it anywhere') : null));
      }
    }
    frag.append(h('div', { class: 'flash', role: 'status' }, ...kids));
  }

  if (showing) {
    const box = h('div', { style: 'margin-top:20px' },
      h('h2', { class: 'h-workout' }, showing.title),
      h('p', { class: 'dim', style: 'font-weight:500' }, `${showing.focus} · ${showing.dayLabel} · ${parseEx(showing.exercisesJson).length} exercises`),
      showing.deload ? h('div', { class: 'note-box', style: 'margin-top:12px' },
        h('p', { style: 'font-size:16px;font-weight:700' }, 'Deload week'),
        h('p', {}, 'This session is lighter on purpose: about half the sets, and loads about 40% under your working weights. Train it. The next block climbs again.')) : null);
    box.append(sessionView(showing, (a, share) => {
      state.adaptFlash = a;
      state.shareInfo = share || null;
      state.shareFallback = false;
      state.shareCopied = false;
      state.selectedId = null;
      render();
    }));
    frag.append(box);
  } else {
    frag.append(h('div', { class: 'card', style: 'margin-top:24px' },
      h('p', { class: 'h-ex' }, 'No session queued'),
      h('p', { class: 'dim', style: 'margin-top:4px' }, 'Your week is complete. Finishing any session auto-builds the next week — or rebuild the program from the Program tab.')));
  }

  const upcoming = planned.filter(w => w.id !== showing?.id);
  if (planned.length > (active ? 0 : 1) && upcoming.length) {
    frag.append(h('section', { class: 'section' },
      h('h2', { class: 'h-sec' }, 'Coming up'),
      h('div', { class: 'stack' }, upcoming.map(w => {
        const sd = setsDone(w);
        return h('button', {
          type: 'button', class: 'upcoming-btn',
          onclick: () => { state.selectedId = w.id; render(); },
        },
          h('span', {},
            h('span', { class: 't' }, w.title),
            h('span', { class: 's' }, `${fmtDate(w.scheduledFor)} · ${w.focus} · ${sd.total} sets${w.deload ? ' · Deload' : ''}${w.aiNote ? ' · AI-adjusted' : ''}`)),
          h('span', { class: 'arrow', 'aria-hidden': 'true' }, '→'));
      }))));
  }

  if (data.adjustments.length > 0) {
    frag.append(h('section', { class: 'section' },
      h('h2', { class: 'h-sec' }, 'How the AI is adapting you'),
      h('div', { class: 'stack' }, data.adjustments.slice(0, 3).map(a =>
        h('article', { class: 'card' },
          h('p', { style: 'font-weight:600' }, a.title),
          h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' }, a.explanation))))));
  }
  return frag;
}

function programTab(data) {
  const p = data.program;
  const prof = data.profile;
  const frag = h('div', {});
  frag.append(...els(
    h('p', { class: 'kicker' }, 'Your AI program'),
    h('h1', { class: 'h1' }, p.name),
    p.source === 'import'
      ? h('p', { class: 'dim', style: 'margin-top:8px;font-size:14px' }, 'Reconstructed from your Gravl history — your actual rotation and working weights, not a generated plan.')
      : p.source === 'fallback'
        ? h('p', { class: 'dim', style: 'margin-top:8px;font-size:14px' }, 'Built from the app\'s built-in starter template — the AI engine connects when a model key is added on the server.')
        : null,
    h('p', { style: 'margin-top:8px;font-weight:500' }, p.summary),
    h('p', { class: 'dim', style: 'margin-top:4px' }, p.weeklySplit),
    h('div', { class: 'card', style: 'margin-top:16px' },
      h('p', { style: 'font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.1em;color:var(--accent);margin:0' }, "Why it's built this way"),
      h('p', { style: 'margin-top:4px;font-size:15px' }, p.rationale),
      h('p', { style: 'font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.1em;color:var(--accent);margin:12px 0 0' }, 'Progression rule'),
      h('p', { style: 'margin-top:4px;font-size:15px' }, p.progressionRule)),
    h('div', { class: 'profile-grid' },
      h('div', { class: 'cell' }, h('p', { class: 'k' }, 'Goal'), h('p', { class: 'v' }, prof.goal || '—')),
      h('div', { class: 'cell' }, h('p', { class: 'k' }, 'Experience'), h('p', { class: 'v' }, prof.experience || '—')),
      h('div', { class: 'cell' }, h('p', { class: 'k' }, 'Schedule'), h('p', { class: 'v' }, `${prof.daysPerWeek} days · ${prof.sessionMinutes} min`)),
      h('div', { class: 'cell' }, h('p', { class: 'k' }, 'Equipment'), h('p', { class: 'v' }, prof.equipment.join(', ') || 'Full gym'))),
    prof.limitations ? h('p', { class: 'card-sm', style: 'margin-top:8px;font-size:14px' },
      h('span', { style: 'font-weight:700' }, 'Programming around: '), prof.limitations) : null));

  let days = [];
  try { days = JSON.parse(p.structureJson); } catch { /* handled below */ }
  if (days.length) {
    const list = h('div', { class: 'stack3' });
    for (const day of days) {
      list.append(h('section', { class: 'card' },
        h('p', { class: 'dim', style: 'font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.1em' }, day.label),
        h('h3', { class: 'h-ex' }, day.title),
        h('p', { class: 'dim', style: 'font-size:14px' }, day.focus),
        h('ul', { class: 'plain' }, day.exercises.map(e =>
          h('li', { class: 'day-ex' },
            h('span', { class: 'n' }, e.name, h('span', { class: 'm' }, ` · ${e.muscle}`)),
            h('span', { class: 'r tnum' }, `${e.sets} × ${e.reps} `, h('span', {}, `@ ${convTarget(e.targetWeight)}`)))))));
    }
    frag.append(list);
  } else {
    frag.append(h('p', { class: 'dim', style: 'margin-top:16px' }, "Program structure couldn't be read."));
  }

  const steerInput = h('input', {
    id: 'steer', class: 'input input-bg', style: 'margin-top:12px',
    placeholder: 'Optional: e.g. more arms, less squatting', value: state.steer,
    oninput: (e) => { state.steer = e.target.value; },
  });
  const regenErr = h('p', {});
  const rebuild = h('div', { class: 'card', style: 'margin-top:32px' },
    h('h3', { class: 'h-sec' }, 'Rebuild with AI'),
    h('p', { class: 'dim', style: 'font-size:14px' }, "Uses your saved answers plus what you've actually logged. Completed history is kept; planned sessions are replaced."),
    h('label', { class: 'sr-only', for: 'steer' }, 'Anything to steer the rebuild'),
    steerInput,
    h('button', {
      type: 'button', class: 'btn-mid', style: 'margin-top:12px',
      onclick: async (e) => {
        e.target.disabled = true; e.target.textContent = 'Rebuilding…';
        try { await api.regenerateProgram(state.steer); state.steer = ''; await refresh(); }
        catch (err) { e.target.disabled = false; e.target.textContent = 'Regenerate program'; regenErr.replaceChildren(h('span', { class: 'err-text', role: 'alert' }, `Rebuild failed — ${err.message}`)); }
      },
    }, 'Regenerate program'),
    regenErr,
    h('div', { class: 'row', style: 'margin-top:16px' },
      h('button', {
        type: 'button', class: 'btn-soft', style: 'color:var(--hot)',
        onclick: async (e) => {
          if (state.confirmReset) {
            e.target.disabled = true;
            try { await api.resetAll(); state.selectedId = null; state.editProfile = false; state.confirmReset = false; await refresh(); }
            catch { e.target.disabled = false; }
          } else { state.confirmReset = true; render(); }
        },
      }, state.confirmReset ? 'Tap again to delete everything' : 'Start over')),
    state.confirmReset ? h('p', { class: 'err-text', style: 'margin-top:8px' }, 'This deletes your program, workout history, meals, grocery list, and coach chat for good.') : null);
  frag.append(rebuild);
  frag.append(workoutSettingsSection(data));
  return frag;
}

function historyCard(w) {
  const sd = setsDone(w);
  const exs = parseEx(w.exercisesJson);
  const best = exs.flatMap(e => setsOf(e).filter(s => s.done && s.actualWeight).map(s => ({ name: e.name, w: s.actualWeight ?? 0, r: s.actualReps ?? 0 })))
    .sort((a, b) => b.w - a.w)[0];
  const open = state.historyOpen.includes(w.id);
  return h('article', { class: 'card' },
    h('div', { class: 'row-between', style: 'align-items:baseline' },
      h('h3', { class: 'h-ex' }, w.title),
      h('p', { class: 'dim', style: 'font-size:14px;flex-shrink:0' }, w.completedAt ? new Date(w.completedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '')),
      h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' },
      `${sd.done}/${sd.total} sets · ${Number(dispW(volumeOf(w))).toLocaleString()} ${unit()} total volume${w.deload ? ' · Deload' : ''}${best ? ` · Top set: ${best.name} ${dispW(best.w)} ${unit()} × ${best.r}` : ''}`),
    h('ul', { class: 'plain' }, exs.map(e => {
      const doneSets = setsOf(e).filter(s => s.done);
      if (!doneSets.length) return h('li', { class: 'dim' }, `${e.name} — skipped`);
      const top = doneSets.reduce((a, b) => ((b.actualWeight ?? 0) > (a.actualWeight ?? 0) ? b : a));
      return h('li', { class: 'day-ex' },
        h('span', { class: 'n' }, e.name),
        h('span', { class: 'r tnum dim' }, `${doneSets.length} sets · best ${top.actualWeight === null || top.actualWeight === undefined ? '—' : dispW(top.actualWeight)} ${unit()} × ${top.actualReps ?? '—'}`));
    })),
    h('button', {
      type: 'button', class: 'btn-mid', style: 'margin-top:10px', 'aria-expanded': open,
      onclick: () => {
        state.historyOpen = open ? state.historyOpen.filter(id => id !== w.id) : [...state.historyOpen, w.id];
        render();
      },
    }, open ? 'Hide all sets' : 'Show all sets'),
    open ? h('div', { style: 'margin-top:6px' }, exs.map(e => {
      const rows = setsOf(e).map((s, i) => ({ s, i })).filter(({ s }) => s.done);
      if (!rows.length) return h('p', { class: 'dim', style: 'font-size:14px;margin-top:6px' }, `${e.name} — skipped`);
      return h('div', { style: 'margin-top:8px' },
        h('p', { style: 'font-weight:600;font-size:14px' }, e.name),
        h('ul', { class: 'plain' }, rows.map(({ s, i }) =>
          h('li', { class: 'dim', style: 'font-size:14px' },
            `Set ${i + 1}${s.setType && s.setType !== 'Normal' ? ` (${s.setType})` : ''} — ${s.actualReps ?? '—'} reps @ ${s.actualWeight === null || s.actualWeight === undefined ? '—' : dispW(s.actualWeight)} ${unit()}`))));
    })) : null);
}

/* The server's own count for the signed-in account, in one plain
 * line — the History tab's ground truth. If the list below and
 * this line ever disagree, the line is what the server holds and
 * the disagreement itself is the bug report. */
function serverCountsText(ds) {
  return `On the server for this account: ${ds.workoutsCompleted} workout${ds.workoutsCompleted === 1 ? '' : 's'} · ${Number(ds.setsLogged || 0).toLocaleString()} sets · ${ds.exercisesInHistory} exercises`;
}

function historyTab(data) {
  const completed = data.workouts.filter(w => w.status === 'completed').slice().reverse();
  const ds = state.dataSummary && !state.dataSummary.error ? state.dataSummary : null;
  const frag = h('div', {});
  frag.append(
    h('p', { class: 'kicker' }, 'Logbook'),
    h('h1', { class: 'h1' }, 'History'));

  if (ds) {
    frag.append(h('p', { class: 'dim', style: 'margin-top:6px;font-size:14px' }, serverCountsText(ds)));
    const mergedNames = ds.merge ? (ds.merge.deleted || []) : [];
    if (mergedNames.length) {
      frag.append(h('p', { class: 'dim', style: 'font-size:14px' },
        `Accounts merged into this one: ${mergedNames.join(', ')}`));
    }
  }

  if (data.historyHint && data.historyHint.claimedByOther) {
    frag.append(h('div', { class: 'note-box', role: 'alert', style: 'margin-top:16px;border-color:var(--hot)' },
      h('p', { style: 'font-size:17px' }, 'Your history is on your other account'),
      h('p', {}, `Your history is on a different account: ${data.historyHint.claimedWorkouts} logged sessions — including your imported Gravl history — live on the account that first signed up and claimed them. This account hasn't logged a workout yet, so there's nothing to show here. Sign out and sign in with your original username to see it.`),
      h('button', {
        type: 'button', class: 'btn-mid', style: 'margin-top:10px',
        onclick: async () => { try { await api.logout(); } catch { /* session gone either way */ } location.href = '/login'; },
      }, 'Sign out')));
  }

  if (completed.length) {
    const dates = completed.map(w => w.completedAt || w.createdAt).filter(Boolean).sort();
    const fmtFull = iso => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    frag.append(h('p', { class: 'dim', style: 'margin-top:4px;font-size:15px' },
      `${completed.length} session${completed.length === 1 ? '' : 's'} logged${dates.length ? ` · ${fmtFull(dates[0])} – ${fmtFull(dates[dates.length - 1])}` : ''}`));
  }

  if (data.prs && data.prs.length) {
    frag.append(h('section', { class: 'section' },
      h('h2', { class: 'h-sec' }, `Personal records (${data.prs.length})`),
      h('div', { class: 'stack' }, data.prs.map(pr =>
        h('div', { class: 'card-sm row-between', style: 'align-items:baseline' },
          h('span', { style: 'font-weight:600' }, pr.exercise),
          h('span', { class: 'tnum dim' }, `${dispW(pr.weight)} ${unit()}${pr.reps ? ` × ${pr.reps}` : ''}${pr.date ? ` · ${pr.date}` : ''}`))))));
  }

  if (completed.length === 0) {
    frag.append(h('p', { class: 'card dim', style: 'margin-top:16px' },
      ds ? `${serverCountsText(ds)}. ` : '',
      "Nothing logged yet. Finish your first session and it'll land here — and the AI will adapt the next one from it."));
  }
  // Grouped by month, newest month first (completed is newest-first),
  // so the whole log back to the oldest session is reachable by scroll
  // and countable at a glance.
  const monthKeys = [];
  const byMonth = new Map();
  for (const w of completed) {
    const key = String(w.completedAt || w.createdAt || '').slice(0, 7);
    if (!byMonth.has(key)) { byMonth.set(key, []); monthKeys.push(key); }
    byMonth.get(key).push(w);
  }
  for (const key of monthKeys) {
    const group = byMonth.get(key);
    const label = /^\d{4}-\d{2}$/.test(key)
      ? new Date(`${key}-02T12:00:00`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
      : 'Earlier';
    frag.append(h('section', { class: 'section' },
      h('h2', { class: 'h-sec' }, `${label} — ${group.length} session${group.length === 1 ? '' : 's'}`),
      h('div', { class: 'stack3' }, group.map(w => historyCard(w)))));
  }

  if (data.adjustments.length > 0) {
    frag.append(h('section', { class: 'section' },
      h('h2', { class: 'h-sec' }, 'AI adaptation log'),
      h('div', { class: 'stack' }, data.adjustments.map(a => {
        let detail = [];
        try { detail = JSON.parse(a.detailJson); } catch { /* ignore */ }
        return h('article', { class: 'card' },
          h('p', { style: 'font-weight:600' }, a.title),
          h('p', { class: 'dim', style: 'font-size:12px' }, new Date(a.createdAt).toLocaleString()),
          h('p', { style: 'margin-top:4px;font-size:14px' }, a.explanation),
          detail.length ? h('ul', { class: 'plain' }, detail.map(c =>
            h('li', { class: 'dim', style: 'font-size:14px', html: `<strong style="color:var(--text)">${esc(c.exercise)}:</strong> ${esc(c.change)} — ${esc(c.reason)}` }))) : null);
      }))));
  }
  return frag;
}

/* ================= Admin (owner only) =================
 * Renders only when bootstrap flags this account as the owner
 * (isOwner) — the nav item doesn't exist for anyone else, and the
 * endpoint behind it refuses non-owner sessions anyway. Read-only:
 * every account's counts, any store with no account, and the
 * merge report, in plain words on one phone screen. */
function countsText(c) {
  return `${c.workoutsCompleted} workout${c.workoutsCompleted === 1 ? '' : 's'} · ${Number(c.setsLogged || 0).toLocaleString()} sets · ${c.exercisesInHistory} exercises · ${c.prs} PR${c.prs === 1 ? '' : 's'}`;
}

function adminTab(data) {
  const frag = h('div', {});
  frag.append(
    h('p', { class: 'kicker' }, 'Owner'),
    h('h1', { class: 'h1' }, 'Admin'));
  const ad = state.adminData;
  if (state.adminError) {
    frag.append(h('p', { class: 'card dim', style: 'margin-top:16px' }, `Couldn't load the console: ${state.adminError}`));
    return frag;
  }
  if (!ad) {
    frag.append(h('p', { class: 'dim', style: 'margin-top:16px' }, 'Loading…'));
    return frag;
  }
  frag.append(h('section', { class: 'section' },
    h('h2', { class: 'h-sec' }, `Accounts on this app (${ad.accounts.length})`),
    h('div', { class: 'stack' }, ad.accounts.map(a =>
      h('article', { class: 'card' },
        h('p', { style: 'font-weight:600;font-size:17px' },
          a.username,
          a.current ? h('span', { class: 'dim', style: 'font-weight:400;font-size:14px' }, ' — this account') : null),
        a.claimOwner
          ? h('p', { class: 'dim', style: 'font-size:14px' }, 'Owner account — first signup on this app, holds the history claim')
          : null,
        h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' }, countsText(a)),
        h('p', { class: 'dim', style: 'font-size:14px' }, a.programName ? `Program: ${a.programName}` : 'No program'))))));
  if (ad.stray && ad.stray.length) {
    frag.append(h('section', { class: 'section' },
      h('h2', { class: 'h-sec' }, 'Stores with no account'),
      h('div', { class: 'stack' }, ad.stray.map(s =>
        h('article', { class: 'card' },
          h('p', { style: 'font-weight:600' }, s.label),
          h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' }, countsText(s)))))));
  }
  const m = ad.merge;
  const mergeBody = !m
    ? h('p', { class: 'card dim' }, 'No merge report on this app yet — the merge has not run here.')
    : h('article', { class: 'card' },
        h('p', { style: 'font-size:14px' }, `Ran ${m.at ? new Date(m.at).toLocaleString() : '—'} · survivor: ${m.survivor || '—'}`),
        m.nothingToMerge
          ? h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' }, 'It found nothing to merge — one account and no stray stores at the time.')
          : null,
        ...(m.before || []).map(b => h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' },
          `Before — ${b.username}${b.claimOwner ? ' (claim owner)' : ''}: ${b.completed} workouts · ${Number(b.sets || 0).toLocaleString()} sets · ${b.exerciseHistory} exercises · ${b.prs} PRs`)),
        ...(m.straySources || []).map(s => h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' },
          `Before — ${s.source}: ${s.completed} workouts · ${Number(s.sets || 0).toLocaleString()} sets · ${s.exerciseHistory} exercises · ${s.prs} PRs`)),
        (m.deleted || []).length
          ? h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' }, `Merged in and removed: ${m.deleted.join(', ')}`)
          : null,
        m.claimMoved
          ? h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' }, `The Gravl claim moved from ${m.claimMoved.from || 'no account'} to ${m.claimMoved.to}.`)
          : null,
        h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' },
          `${m.workoutsAdded || 0} workouts added · ${m.conflictsResolved || 0} overlapping session${m.conflictsResolved === 1 ? '' : 's'} resolved`),
        m.after
          ? h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' },
              `After — ${m.after.username}: ${m.after.completed} workouts · ${Number(m.after.sets || 0).toLocaleString()} sets · ${m.after.exerciseHistory} exercises · ${m.after.prs} PRs`)
          : null);
  frag.append(h('section', { class: 'section' },
    h('h2', { class: 'h-sec' }, 'Account merge'),
    mergeBody));
  const rs = ad.restore;
  const restoreBody = !rs
    ? h('p', { class: 'card dim' }, 'No Gravl restore has run on this app yet.')
    : h('article', { class: 'card' },
        h('p', { style: 'font-size:14px' }, `Ran ${rs.at ? new Date(rs.at).toLocaleString() : '—'} · claim owner: ${rs.claimOwner || '—'}`),
        rs.source
          ? h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' },
              `Backup: ${rs.source.sessions} workouts · ${Number(rs.source.setRows || 0).toLocaleString()} sets · ${rs.source.exercises} exercises · ${rs.source.prs} PRs (${rs.source.firstDate} → ${rs.source.lastDate})`)
          : null,
        rs.before
          ? h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' },
              `Before — ${rs.before.username}: ${rs.before.completed} workouts · ${Number(rs.before.sets || 0).toLocaleString()} sets · ${rs.before.exerciseHistory} exercises · ${rs.before.prs} PRs`)
          : null,
        h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' },
          `${rs.addedWorkouts || 0} workouts added from the Gravl backup · ${rs.conflictsResolved || 0} overlapping session${rs.conflictsResolved === 1 ? '' : 's'} resolved · ${rs.prsAdded || 0} PRs added`),
        rs.after
          ? h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' },
              `After — ${rs.after.username}: ${rs.after.completed} workouts · ${Number(rs.after.sets || 0).toLocaleString()} sets · ${rs.after.exerciseHistory} exercises · ${rs.after.prs} PRs`)
          : null);
  frag.append(h('section', { class: 'section' },
    h('h2', { class: 'h-sec' }, 'Gravl restore'),
    restoreBody));
  return frag;
}

/* ================= Eat / Prep / More ================= */
function macroBar(label, value, target, unitLabel, emphasis) {
  const pct = target > 0 ? Math.min(100, Math.round((value / target) * 100)) : 0;
  return h('div', { class: emphasis ? 'macro-row macro-protein' : 'macro-row' },
    h('div', { class: 'row-between' },
      h('span', { class: 'macro-label' }, label),
      h('span', { class: 'tnum macro-nums' }, `${Math.round(value)} / ${Math.round(target)} ${unitLabel}`)),
    h('div', { class: 'macro-track', 'aria-hidden': 'true' },
      h('div', { class: 'macro-fill', style: `width:${pct}%` })));
}

function eatTab(data) {
  const n = data.nutrition || {};
  const t = n.targets || { calories: 2200, protein: 180, carbs: 200, fat: 70 };
  const tot = n.totals || { calories: 0, protein: 0, carbs: 0, fat: 0 };
  const leftP = Math.max(0, Math.round(t.protein - tot.protein));
  const frag = h('div', {});
  frag.append(
    h('p', { class: 'kicker' }, 'Body recomp'),
    h('h1', { class: 'h1' }, 'Eat'),
    h('p', { class: 'dim', style: 'margin-top:8px' }, leftP > 0
      ? `${leftP}g protein left today. Hit protein first, then fill the rest.`
      : 'Protein target hit for today. Nice work.'));

  frag.append(h('section', { class: 'card', style: 'margin-top:16px' },
    macroBar('Protein', tot.protein, t.protein, 'g', true),
    macroBar('Calories', tot.calories, t.calories, 'cal', false),
    macroBar('Carbs', tot.carbs, t.carbs, 'g', false),
    macroBar('Fat', tot.fat, t.fat, 'g', false),
    h('p', { class: 'dim', style: 'margin:10px 0 0;font-size:13px' },
      t.source === 'weight' && t.bodyWeightLb
        ? `Targets from your logged weight (${dispW(t.bodyWeightLb)} ${unit()}).`
        : t.source === 'manual'
          ? 'You set these targets.'
          : 'Starter targets for fat loss + muscle. Edit anytime.'),
    h('button', {
      type: 'button', class: 'btn-ghost', style: 'margin-top:4px',
      onclick: () => { state.targetsEdit = !state.targetsEdit; render(); },
    }, state.targetsEdit ? 'Close target editor' : 'Edit targets')));

  if (state.targetsEdit) {
    const fields = { calories: t.calories, protein: t.protein, carbs: t.carbs, fat: t.fat };
    const err = h('p', {});
    const num = (key, label) => h('label', { class: 'target-field' },
      h('span', {}, label),
      h('input', {
        class: 'input', type: 'number', inputmode: 'numeric', value: String(fields[key]),
        'aria-label': label,
        oninput: (e) => { fields[key] = e.target.value; },
      }));
    frag.append(h('section', { class: 'card', style: 'margin-top:8px' },
      h('div', { class: 'target-grid' },
        num('protein', 'Protein (g)'),
        num('calories', 'Calories'),
        num('carbs', 'Carbs (g)'),
        num('fat', 'Fat (g)')),
      h('button', {
        type: 'button', class: 'btn-mid', style: 'margin-top:12px',
        onclick: async (e) => {
          e.currentTarget.disabled = true;
          try {
            await api.saveTargets({
              calories: Number(fields.calories), protein: Number(fields.protein),
              carbs: Number(fields.carbs), fat: Number(fields.fat),
            });
            state.targetsEdit = false;
            await refresh();
          } catch (ex) {
            e.currentTarget.disabled = false;
            err.replaceChildren(h('span', { class: 'err-text', role: 'alert' }, ex.message));
          }
        },
      }, 'Save targets'),
      err));
  }

  if (state.foodFlash) {
    frag.append(h('div', { class: 'flash', role: 'status', style: 'margin-top:12px' },
      h('p', { style: 'margin:0;font-weight:600' }, state.foodFlash)));
  }

  const todayMeals = n.todayMeals || [];
  if (todayMeals.length) {
    const list = h('div', { class: 'stack' });
    for (const row of todayMeals) {
      const meal = row.meal;
      list.append(h('div', { class: 'card-sm meal-row' },
        h('div', { class: 'meal-copy' },
          h('p', { class: 'dim', style: 'margin:0;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em' }, row.slot),
          h('p', { style: 'margin:2px 0 0;font-weight:600' }, meal.name),
          h('p', { class: 'dim', style: 'margin:2px 0 0;font-size:13px' }, `${meal.calories} cal · ${meal.protein}g protein`)),
        h('button', {
          type: 'button', class: row.logged ? 'btn-swap' : 'btn-mid meal-log-btn',
          onclick: async (e) => {
            e.currentTarget.disabled = true;
            try {
              if (row.logged) await api.unlogFood({ mealId: meal.id });
              else await api.logFood({ mealId: meal.id });
              state.foodFlash = row.logged ? `Removed ${meal.name} from today.` : `Logged ${meal.name}.`;
              await refresh();
            } catch (ex) {
              e.currentTarget.disabled = false;
              state.foodFlash = ex.message;
              render();
            }
          },
        }, row.logged ? 'Logged' : 'Log')));
    }
    frag.append(h('section', { class: 'section' },
      h('h2', { class: 'h-sec' }, "Today's meals"),
      h('p', { class: 'dim', style: 'font-size:14px;margin-top:4px' }, 'One tap logs the meal to today.'),
      list));
  }

  const logs = n.logs || [];
  frag.append(h('section', { class: 'section' },
    h('h2', { class: 'h-sec' }, 'Logged today'),
    logs.length
      ? h('div', { class: 'stack' }, logs.map(x => h('div', { class: 'card-sm meal-row' },
        h('div', { class: 'meal-copy' },
          h('p', { style: 'margin:0;font-weight:600' }, x.name),
          h('p', { class: 'dim', style: 'margin:2px 0 0;font-size:13px' }, `${x.calories} cal · ${x.protein}g protein`)),
        h('button', {
          type: 'button', class: 'btn-swap',
          onclick: async () => { await api.unlogFood({ id: x.id }); await refresh(); },
        }, 'Remove'))))
      : h('p', { class: 'dim', style: 'margin-top:8px' }, 'Nothing logged yet. Tap a meal above or add a snack.')));

  const q = { name: '', calories: '', protein: '', carbs: '', fat: '' };
  const qErr = h('p', {});
  frag.append(h('section', { class: 'section' },
    h('button', {
      type: 'button', class: 'btn-mid',
      onclick: () => { state.quickAddOpen = !state.quickAddOpen; render(); },
    }, state.quickAddOpen ? 'Close quick add' : 'Quick add food'),
    state.quickAddOpen ? h('div', { class: 'card', style: 'margin-top:8px' },
      h('label', { class: 'sr-only', for: 'qa-name' }, 'Food name'),
      h('input', { id: 'qa-name', class: 'input', placeholder: 'Name, like chicken wrap', oninput: (e) => { q.name = e.target.value; } }),
      h('div', { class: 'target-grid', style: 'margin-top:8px' },
        h('input', { class: 'input', type: 'number', inputmode: 'numeric', placeholder: 'Calories', 'aria-label': 'Calories', oninput: (e) => { q.calories = e.target.value; } }),
        h('input', { class: 'input', type: 'number', inputmode: 'numeric', placeholder: 'Protein g', 'aria-label': 'Protein grams', oninput: (e) => { q.protein = e.target.value; } }),
        h('input', { class: 'input', type: 'number', inputmode: 'numeric', placeholder: 'Carbs g (optional)', 'aria-label': 'Carbs grams', oninput: (e) => { q.carbs = e.target.value; } }),
        h('input', { class: 'input', type: 'number', inputmode: 'numeric', placeholder: 'Fat g (optional)', 'aria-label': 'Fat grams', oninput: (e) => { q.fat = e.target.value; } })),
      h('button', {
        type: 'button', class: 'btn-mid', style: 'margin-top:12px',
        onclick: async (e) => {
          e.currentTarget.disabled = true;
          try {
            await api.logFood({
              name: q.name, calories: Number(q.calories), protein: Number(q.protein),
              carbs: q.carbs === '' ? 0 : Number(q.carbs), fat: q.fat === '' ? 0 : Number(q.fat),
            });
            state.quickAddOpen = false;
            state.foodFlash = 'Logged.';
            await refresh();
          } catch (ex) {
            e.currentTarget.disabled = false;
            qErr.replaceChildren(h('span', { class: 'err-text', role: 'alert' }, ex.message));
          }
        },
      }, 'Add to today'),
      qErr) : null));
  return frag;
}

function mealCard(meal, data) {
  return h('section', { class: 'card' },
    h('p', { class: 'dim', style: 'margin:0;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em' },
      meal.kind === 'grab' ? 'Grab and go' : `Batch prep · ${meal.servings} servings`),
    h('h3', { class: 'h-ex', style: 'margin-top:4px' }, meal.name),
    h('p', { style: 'margin:6px 0 0;font-weight:600' }, `${meal.protein}g protein · ${meal.calories} cal`),
    h('p', { class: 'dim', style: 'margin:4px 0 0;font-size:14px' }, `${meal.carbs}g carbs · ${meal.fat}g fat`),
    meal.notes ? h('p', { class: 'dim', style: 'margin:6px 0 0;font-size:14px' }, meal.notes) : null,
    h('div', { class: 'row', style: 'margin-top:12px' },
      h('button', {
        type: 'button', class: 'btn-mid meal-log-btn',
        onclick: async (e) => {
          e.currentTarget.disabled = true;
          try {
            await api.logFood({ mealId: meal.id });
            state.foodFlash = `Logged ${meal.name}.`;
            state.tab = 'eat';
            await refresh();
          } catch (ex) {
            e.currentTarget.disabled = false;
            state.foodFlash = ex.message;
            render();
          }
        },
      }, 'Log this meal'),
      h('button', {
        type: 'button', class: 'btn-soft',
        onclick: () => { state.mealEdit = { mealId: meal.id }; render(); },
      }, 'Swap / edit')));
}

function prepTab(data) {
  const n = data.nutrition || {};
  const plan = n.mealPlan;
  const frag = h('div', {});
  frag.append(
    h('p', { class: 'kicker' }, 'This week'),
    h('h1', { class: 'h1' }, 'Prep'),
    h('div', { class: 'chip-row', style: 'margin-top:12px' },
      h('button', {
        type: 'button', class: state.prepView === 'plan' ? 'chip chip-on' : 'chip',
        onclick: () => { state.prepView = 'plan'; render(); },
      }, 'Meals'),
      h('button', {
        type: 'button', class: state.prepView === 'list' ? 'chip chip-on' : 'chip',
        onclick: () => { state.prepView = 'list'; render(); },
      }, 'Grocery list')));

  if (state.foodFlash) {
    frag.append(h('div', { class: 'flash', role: 'status', style: 'margin-top:12px' },
      h('p', { style: 'margin:0;font-weight:600' }, state.foodFlash)));
  }

  if (state.prepView === 'list') {
    frag.append(grocerySection(n));
    return frag;
  }

  frag.append(h('p', { class: 'dim', style: 'margin-top:12px' },
    'Cook 2–3 simple mains, then keep high-protein grab-and-go food ready.'));
  if (plan && plan.source === 'fallback') {
    frag.append(h('p', { class: 'dim', style: 'font-size:14px' },
      data.ai && data.ai.live
        ? 'This is the built-in week. Refresh if you want a new mix.'
        : 'Built-in meal plan — it works with or without the AI coach connected.'));
  }

  if (plan) {
    frag.append(h('h2', { class: 'h-sec', style: 'margin-top:20px' }, 'Batch mains'));
    const mains = h('div', { class: 'stack3' });
    for (const m of plan.mains || []) mains.append(mealCard(m, data));
    frag.append(mains);
    frag.append(h('h2', { class: 'h-sec', style: 'margin-top:24px' }, 'Grab and go'));
    const grabs = h('div', { class: 'stack3' });
    for (const m of plan.grabAndGo || []) grabs.append(mealCard(m, data));
    frag.append(grabs);
  }

  const refreshErr = h('p', {});
  frag.append(h('button', {
    type: 'button', class: 'btn-soft', style: 'width:100%;margin-top:20px;min-height:48px',
    onclick: async (e) => {
      e.currentTarget.disabled = true;
      e.currentTarget.textContent = 'Refreshing…';
      try {
        const d = await api.refreshMealPlan();
        state.foodFlash = d.source === 'ai' ? 'New meal plan is ready.' : 'Reset to the built-in meal plan.';
        await refresh();
      } catch (ex) {
        e.currentTarget.disabled = false;
        e.currentTarget.textContent = 'Refresh meal plan';
        refreshErr.replaceChildren(h('span', { class: 'err-text', role: 'alert' }, ex.message));
      }
    },
  }, 'Refresh meal plan'), refreshErr);
  return frag;
}

function grocerySection(n) {
  const grocery = n.grocery || { items: [] };
  const sections = ['Protein', 'Produce', 'Pantry', 'Dairy & Grab-and-Go'];
  const frag = h('div', {});
  frag.append(h('p', { class: 'dim', style: 'margin-top:12px' }, 'Built from this week\'s meals. Tap an item when it is in the cart.'));
  for (const section of sections) {
    const items = (grocery.items || []).filter(x => x.section === section);
    if (!items.length) continue;
    frag.append(h('h2', { class: 'h-sec', style: 'margin-top:20px' }, section));
    const list = h('div', { class: 'stack' });
    for (const item of items) {
      list.append(h('button', {
        type: 'button',
        class: item.checked ? 'groc-item groc-on' : 'groc-item',
        'aria-pressed': item.checked ? 'true' : 'false',
        onclick: async () => { await api.checkGrocery(item.id, !item.checked); await refresh(); },
      },
        h('span', { class: 'groc-check' }, item.checked ? '✓' : ''),
        h('span', { class: 'groc-name' }, item.name),
        h('span', { class: 'groc-qty' }, item.qty || '')));
    }
    frag.append(list);
  }
  const add = { name: '', section: 'Pantry' };
  const err = h('p', {});
  frag.append(h('section', { class: 'card', style: 'margin-top:20px' },
    h('h3', { class: 'h-sec' }, 'Add an item'),
    h('input', { class: 'input', style: 'margin-top:8px', placeholder: 'Item name', 'aria-label': 'Grocery item name', oninput: (e) => { add.name = e.target.value; } }),
    h('div', { class: 'chip-row' }, sections.map(s => h('button', {
      type: 'button', class: add.section === s ? 'chip chip-on' : 'chip',
      onclick: (e) => {
        add.section = s;
        const row = e.currentTarget.parentNode;
        [...row.children].forEach(c => c.classList.remove('chip-on'));
        e.currentTarget.classList.add('chip-on');
      },
    }, s))),
    h('button', {
      type: 'button', class: 'btn-mid', style: 'margin-top:12px',
      onclick: async (e) => {
        e.currentTarget.disabled = true;
        try { await api.addGrocery({ name: add.name, section: add.section }); await refresh(); }
        catch (ex) { e.currentTarget.disabled = false; err.replaceChildren(h('span', { class: 'err-text' }, ex.message)); }
      },
    }, 'Add to list'),
    err));
  let confirmReset = false;
  const resetBtn = h('button', {
    type: 'button', class: 'btn-ghost', style: 'margin-top:8px',
    onclick: async (e) => {
      if (!confirmReset) {
        confirmReset = true;
        e.currentTarget.textContent = 'Tap again to reset the list';
        return;
      }
      await api.resetGrocery();
      await refresh();
    },
  }, 'Reset for a new week');
  frag.append(resetBtn);
  return frag;
}

function mealEditSheet(data) {
  const n = data.nutrition || {};
  const plan = n.mealPlan || { mains: [], grabAndGo: [] };
  const meal = [...(plan.mains || []), ...(plan.grabAndGo || [])].find(m => m.id === (state.mealEdit && state.mealEdit.mealId));
  const close = () => { state.mealEdit = null; render(); };
  if (!meal) {
    return h('div', { class: 'overlay', onclick: close },
      h('div', { class: 'sheet' }, h('p', {}, 'That meal is gone.'),
        h('button', { type: 'button', class: 'btn-mid', style: 'margin-top:12px', onclick: close }, 'Close')));
  }
  const fields = { name: meal.name, calories: meal.calories, protein: meal.protein, carbs: meal.carbs, fat: meal.fat };
  const err = h('p', {});
  const swaps = (n.swapLibrary || []).filter(s => s.kind === meal.kind && s.id !== meal.id);
  return h('div', { class: 'overlay', onclick: (e) => { if (e.target.classList.contains('overlay')) close(); } },
    h('div', { class: 'sheet', role: 'dialog', 'aria-label': 'Edit meal' },
      h('div', { class: 'row-between' },
        h('h2', { class: 'h-sec' }, 'Swap or edit'),
        h('button', { type: 'button', class: 'close', onclick: close }, 'Close')),
      h('p', { class: 'dim', style: 'margin-top:8px' }, meal.name),
      swaps.length ? h('div', { class: 'stack', style: 'margin-top:12px' },
        swaps.map(s => h('button', {
          type: 'button', class: 'upcoming-btn',
          onclick: async () => {
            await api.editMeal({ mealId: meal.id, swapId: s.id });
            state.mealEdit = null;
            await refresh();
          },
        },
          h('span', {}, h('span', { class: 't' }, s.name), h('span', { class: 's' }, `${s.protein}g protein · ${s.calories} cal`)),
          h('span', { class: 'arrow' }, 'Swap')))) : null,
      h('h3', { class: 'h-sec', style: 'margin-top:20px' }, 'Edit this meal'),
      h('input', { class: 'input', value: fields.name, 'aria-label': 'Meal name', oninput: (e) => { fields.name = e.target.value; } }),
      h('div', { class: 'target-grid', style: 'margin-top:8px' },
        h('input', { class: 'input', type: 'number', value: String(fields.protein), 'aria-label': 'Protein', oninput: (e) => { fields.protein = e.target.value; } }),
        h('input', { class: 'input', type: 'number', value: String(fields.calories), 'aria-label': 'Calories', oninput: (e) => { fields.calories = e.target.value; } }),
        h('input', { class: 'input', type: 'number', value: String(fields.carbs), 'aria-label': 'Carbs', oninput: (e) => { fields.carbs = e.target.value; } }),
        h('input', { class: 'input', type: 'number', value: String(fields.fat), 'aria-label': 'Fat', oninput: (e) => { fields.fat = e.target.value; } })),
      h('button', {
        type: 'button', class: 'btn-mid', style: 'margin-top:12px',
        onclick: async (e) => {
          e.currentTarget.disabled = true;
          try {
            await api.editMeal({
              mealId: meal.id, name: fields.name,
              calories: Number(fields.calories), protein: Number(fields.protein),
              carbs: Number(fields.carbs), fat: Number(fields.fat),
            });
            state.mealEdit = null;
            await refresh();
          } catch (ex) {
            e.currentTarget.disabled = false;
            err.replaceChildren(h('span', { class: 'err-text' }, ex.message));
          }
        },
      }, 'Save meal'),
      err));
}

function moreTab(data) {
  if (state.morePage === 'program') {
    const frag = h('div', {});
    frag.append(h('button', {
      type: 'button', class: 'btn-ghost', style: 'text-align:left;padding-left:0',
      onclick: () => { state.morePage = null; render(); },
    }, '← More'));
    frag.append(programTab(data));
    return frag;
  }
  if (state.morePage === 'history') {
    const frag = h('div', {});
    frag.append(h('button', {
      type: 'button', class: 'btn-ghost', style: 'text-align:left;padding-left:0',
      onclick: () => { state.morePage = null; render(); },
    }, '← More'));
    frag.append(historyTab(data));
    return frag;
  }
  if (state.morePage === 'admin' && data.isOwner) {
    const frag = h('div', {});
    frag.append(h('button', {
      type: 'button', class: 'btn-ghost', style: 'text-align:left;padding-left:0',
      onclick: () => { state.morePage = null; render(); },
    }, '← More'));
    frag.append(adminTab(data));
    return frag;
  }
  const frag = h('div', {});
  frag.append(
    h('p', { class: 'kicker' }, data.username || 'Account'),
    h('h1', { class: 'h1' }, 'More'),
    h('div', { class: 'stack3' },
      h('button', {
        type: 'button', class: 'upcoming-btn',
        onclick: () => { state.morePage = 'program'; render(); window.scrollTo(0, 0); },
      }, h('span', {}, h('span', { class: 't' }, 'Program'), h('span', { class: 's' }, 'Your training plan and settings')), h('span', { class: 'arrow' }, '›')),
      h('button', {
        type: 'button', class: 'upcoming-btn',
        onclick: () => { state.morePage = 'history'; render(); window.scrollTo(0, 0); },
      }, h('span', {}, h('span', { class: 't' }, 'History'), h('span', { class: 's' }, 'Past workouts and records')), h('span', { class: 'arrow' }, '›')),
      data.isOwner ? h('button', {
        type: 'button', class: 'upcoming-btn',
        onclick: () => { state.morePage = 'admin'; render(); window.scrollTo(0, 0); },
      }, h('span', {}, h('span', { class: 't' }, 'Admin'), h('span', { class: 's' }, 'Account readout')), h('span', { class: 'arrow' }, '›')) : null,
      h('button', {
        type: 'button', class: 'upcoming-btn',
        onclick: async () => { try { await api.logout(); } catch { /* session gone either way */ } location.href = '/login'; },
      }, h('span', {}, h('span', { class: 't' }, 'Sign out'), h('span', { class: 's' }, 'Leave this account')), h('span', { class: 'arrow' }, '›'))));
  return frag;
}

/* ================= App shell ================= */
function render() {
  const data = state.data;
  if (!data) {
    /* Skeleton, not a blank screen: the shape of the Today screen
     * while the bootstrap lands (his real history is 75 workouts —
     * the first paint must never sit empty for seconds). */
    $app.replaceChildren(h('div', { class: 'wrap', 'aria-busy': 'true', 'aria-label': 'Loading your training' },
      h('div', { class: 'skel', style: 'width:38%;height:14px' }),
      h('div', { class: 'skel', style: 'width:62%;height:34px;margin-top:10px' }),
      h('div', { class: 'skel', style: 'width:100%;height:120px;margin-top:20px' }),
      h('div', { class: 'skel', style: 'width:100%;height:120px;margin-top:12px' }),
      h('p', { class: 'dim', style: 'margin-top:14px;font-size:14px' }, 'Loading your training…')));
    return;
  }
  // No program yet (fresh start) -> onboarding. An imported program
  // (Gravl) skips it even though its profile is the derived one.
  if (!data.program || state.editProfile) {
    const wrap = h('div', { class: 'wrap-onboard' });
    $app.replaceChildren(wrap);
    renderOnboarding(wrap);
    return;
  }

  /* Lazy one-time loads for the tabs that need a second endpoint.
   * Each fires once per refresh cycle; a failure parks an error
   * marker instead of refetching on every render. */
  if ((state.tab === 'history' || (state.tab === 'more' && state.morePage === 'history')) && !state.dataSummary && !state.dataSummaryBusy) {
    state.dataSummaryBusy = true;
    api.dataSummary()
      .then(ds => { state.dataSummary = ds; })
      .catch(() => { state.dataSummary = { error: true }; })
      .finally(() => { state.dataSummaryBusy = false; render(); });
  }
  if ((state.tab === 'admin' || (state.tab === 'more' && state.morePage === 'admin')) && data.isOwner && !state.adminData && !state.adminBusy && !state.adminError) {
    state.adminBusy = true;
    api.adminConsole()
      .then(ad => { state.adminData = ad; })
      .catch(e => { state.adminError = e.message; })
      .finally(() => { state.adminBusy = false; render(); });
  }

  const main = h('main', { class: 'wrap' });
  if (state.tab === 'today') main.append(todayTab(data));
  else if (state.tab === 'eat') main.append(eatTab(data));
  else if (state.tab === 'prep') main.append(prepTab(data));
  else if (state.tab === 'program') main.append(programTab(data));
  else if (state.tab === 'coach') {
    // Name the brain that is actually answering, straight from bootstrap —
    // only when one is live. No brain connected: no label, never a fake one
    // (the coach's own replies say plainly that it isn't connected).
    const brainOn = !!(data.ai && data.ai.live && data.ai.label);
    main.append(
      h('p', { class: 'kicker' }, 'AI Coach'),
      h('h1', { class: 'h1', html: 'Talk to<br>your coach', style: brainOn ? 'margin-bottom:2px' : 'margin-bottom:16px' }),
      ...(brainOn ? [h('p', { class: 'brain-label' }, data.ai.label)] : []),
      coachView(data.coachMessages));
  } else if (state.tab === 'history') main.append(historyTab(data));
  else if (state.tab === 'admin' && data.isOwner) main.append(adminTab(data));
  else if (state.tab === 'more') main.append(moreTab(data));

  const nav = h('nav', { class: 'nav', 'aria-label': 'Main' },
    h('div', { class: 'nav-inner' },
      [['today', 'Today'], ['eat', 'Eat'], ['prep', 'Prep'], ['coach', 'Coach'], ['more', 'More']].map(([t, label]) =>
        h('button', {
          type: 'button', class: state.tab === t ? 'on' : '', 'aria-current': state.tab === t ? 'page' : null,
          onclick: () => { state.tab = t; state.settingsFlash = ''; state.foodFlash = ''; if (t !== 'more') state.morePage = null; render(); window.scrollTo(0, 0); },
        }, label))));
  $app.replaceChildren(main, nav);
  if (state.mealEdit) $app.append(mealEditSheet(data));
}

(async function init() {
  /* Appearance first, from this device's mirror — the saved account
   * setting re-applies after bootstrap and wins any disagreement. */
  try { applyAppearance(localStorage.getItem('wo_appearance') || 'Auto'); } catch { /* ignore */ }
  render();
  try {
    state.data = await api.bootstrap();
    if (state.data && state.data.profile && state.data.profile.appearance) applyAppearance(state.data.profile.appearance);
  } catch (e) {
    $app.replaceChildren(h('div', { class: 'center-msg' },
      h('p', { class: 'h-ex' }, "Couldn't load"),
      h('p', { class: 'dim', style: 'margin-top:8px' }, e.message),
      h('button', { type: 'button', class: 'btn-mid', style: 'margin-top:16px;max-width:12rem', onclick: () => location.reload() }, 'Retry')));
    return;
  }
  render();
})();
