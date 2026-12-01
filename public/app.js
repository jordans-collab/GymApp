'use strict';
/*
 * Workout — client. A faithful port of the Space's client/src/App.tsx
 * to vanilla JS: same screens, same words, same flows.
 *   Onboarding -> Today (session + set logging + rest timer + swaps)
 *   Program -> Coach -> History. Data comes from GET /api/bootstrap;
 *   every action is a POST to the matching /api route (see server.js).
 */

const $app = document.getElementById('app');

const api = {
  async call(path, opts = {}) {
    const r = await fetch(path, {
      headers: { 'Content-Type': 'application/json' },
      ...opts,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    if (r.status === 401) { location.href = '/login'; throw new Error('not signed in'); }
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `request failed (${r.status})`);
    return d;
  },
  bootstrap: () => api.call('/api/bootstrap'),
  completeOnboarding: (a) => api.call('/api/onboarding', { method: 'POST', body: a }),
  regenerateProgram: (steer) => api.call('/api/regenerate', { method: 'POST', body: { steer } }),
  startWorkout: (id) => api.call(`/api/workouts/${id}/start`, { method: 'POST', body: {} }),
  updateWorkout: (id, exercisesJson) => api.call(`/api/workouts/${id}/update`, { method: 'POST', body: { exercisesJson } }),
  completeWorkout: (id, durationSec) => api.call(`/api/workouts/${id}/complete`, { method: 'POST', body: { durationSec } }),
  skipWorkout: (id) => api.call(`/api/workouts/${id}/skip`, { method: 'POST', body: {} }),
  coachSend: (content) => api.call('/api/coach/send', { method: 'POST', body: { content } }),
  applyCoachSuggestion: (messageId) => api.call('/api/coach/apply', { method: 'POST', body: { messageId } }),
  getSubstitutions: (a) => api.call('/api/substitutions', { method: 'POST', body: a }),
  replaceExercise: (a) => api.call('/api/replace-exercise', { method: 'POST', body: a }),
  resetAll: () => api.call('/api/reset', { method: 'POST', body: {} }),
  logout: () => api.call('/api/auth/logout', { method: 'POST', body: {} }),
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

/* ---------- shared shapes (from App.tsx) ---------- */
function parseEx(raw) {
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch { return []; }
}
function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(`${iso}T12:00:00`);
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}
function isToday(iso) { return iso === new Date().toISOString().slice(0, 10); }
function volumeOf(w) {
  return parseEx(w.exercisesJson).reduce(
    (sum, ex) => sum + ex.sets.reduce((s, set) => s + (set.done ? (set.actualWeight ?? 0) * (set.actualReps ?? 0) : 0), 0), 0);
}
function setsDone(w) {
  let done = 0, total = 0;
  for (const ex of parseEx(w.exercisesJson)) for (const s of ex.sets) { total++; if (s.done) done++; }
  return { done, total };
}

/* ---------- global state ---------- */
const state = {
  data: null,           // bootstrap
  tab: 'today',
  selectedId: null,
  adaptFlash: null,
  editProfile: false,
  steer: '',
  confirmReset: false,
};

async function refresh() {
  state.data = await api.bootstrap();
  render();
}

/* ================= Onboarding ================= */
const GOALS = ['Build muscle', 'Get stronger', 'Lose fat', 'General fitness', 'Sports performance'];
const LEVELS = ['Beginner — under a year', 'Intermediate — 1–3 years', 'Advanced — 3+ years'];
const EQUIP = ['Barbell & rack', 'Dumbbells', 'Kettlebells', 'Cable machine', 'Machines', 'Bench', 'Pull-up bar', 'Resistance bands', 'Bodyweight only'];

function renderOnboarding(root) {
  const pre = state.data && state.data.profile;
  const ob = {
    goal: (pre && GOALS.includes(pre.goal)) ? pre.goal : GOALS[0],
    experience: (pre && LEVELS.includes(pre.experience)) ? pre.experience : LEVELS[1],
    days: pre ? pre.daysPerWeek : 3,
    equip: pre && pre.equipment.length ? [...pre.equipment] : ['Barbell & rack', 'Dumbbells', 'Bench'],
    limitations: pre ? pre.limitations : '',
    minutes: pre ? pre.sessionMinutes : 60,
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

    root.replaceChildren(
      h('p', { class: 'kicker' }, 'AI-built program'),
      h('h1', { class: 'h1', html: 'Tell the coach<br>about you.' }),
      h('p', { class: 'dim', style: 'margin-top:12px' },
        'Sixty seconds of answers. The AI builds your weekly split, exercises, sets, reps, and starting weights from them — then keeps adapting it from every workout you log.'),
      section('Your goal', h('div', { class: 'chip-row' },
        GOALS.map(g => chip(ob.goal === g, g, () => { ob.goal = g; draw(); })))),
      section('Experience', h('div', { class: 'chip-row' },
        LEVELS.map(l => chip(ob.experience === l, l, () => { ob.experience = l; draw(); })))),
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
        'The AI is writing your split, picking exercises, and setting starting weights. This takes a few seconds.') : null,
      ob.equip.length === 0 ? h('p', { style: 'text-align:center;font-size:14px;margin-top:12px;color:var(--hot)' },
        'Pick at least one equipment option so the AI knows what you can train with.') : null,
    );
  }
  draw();
}

/* ================= Rest timer ================= */
function showRestTimer(seconds) {
  document.querySelector('.timer')?.remove();
  let left = seconds;
  let running = true;
  const clock = h('p', { class: 'clock tnum' }, '');
  const hint = h('p', { style: 'margin-top:8px;font-size:14px;font-weight:600;color:var(--hot)' }, '');
  const pauseBtn = h('button', { type: 'button', onclick: () => { running = !running; pauseBtn.textContent = running ? 'Pause' : 'Resume'; } }, 'Pause');
  const box = h('div', { class: 'timer', role: 'dialog', 'aria-label': 'Rest timer' },
    h('div', { class: 'row-between' },
      h('div', {},
        h('p', { style: 'font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.1em;color:var(--dim);margin:0' }, 'Rest'),
        clock),
      h('div', { class: 'row', style: 'flex-wrap:wrap;justify-content:flex-end' },
        h('button', { type: 'button', 'aria-label': 'Add 30 seconds', onclick: () => { left += 30; paint(); } }, '+30s'),
        pauseBtn,
        h('button', { type: 'button', class: 'done', 'aria-label': 'Close timer', onclick: close }, 'Done'))),
    hint);
  function paint() {
    const mm = Math.floor(left / 60), ss = left % 60;
    clock.textContent = `${mm}:${String(ss).padStart(2, '0')}`;
    clock.style.color = left === 0 ? 'var(--hot)' : 'var(--text)';
    hint.textContent = left === 0 ? "Time's up — next set." : '';
  }
  const iv = setInterval(() => { if (running) { left = Math.max(0, left - 1); paint(); } }, 1000);
  function close() { clearInterval(iv); box.remove(); }
  paint();
  document.body.append(box);
}

/* ================= Substitution sheet ================= */
function showSubSheet(workout, exercise, onDone) {
  const REASONS = ['No equipment for it today', 'It bothers a joint / hurts', 'Machine is taken', 'Too hard / too easy', "Just don't like it"];
  let reason = REASONS[0];
  let alts = null;
  let error = '';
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
      sheet.append(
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
        }, asking ? 'Asking the AI…' : 'Get substitutes'));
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
              replacing = true; draw();
              try {
                await api.replaceExercise({ workoutId: workout.id, oldName: exercise.name, newName: a.name, muscle: a.muscle, sets: a.sets, reps: a.reps, cue: a.cue });
                close();
                await refresh();
                onDone && onDone();
              } catch { replacing = false; draw(); }
            },
          }, 'Use this instead')));
      }
      list.append(h('button', { type: 'button', class: 'btn-ghost', onclick: () => { alts = null; draw(); } }, '← Different reason'));
      sheet.append(list);
    }
    overlay.replaceChildren(sheet);
  }
  draw();
  document.body.append(overlay);
}

/* ================= Workout session ================= */
function sessionView(workout, onFinished) {
  const container = h('div', {});
  let exs = parseEx(workout.exercisesJson);
  const startedAt = Date.now();
  let saveTimer = null;
  let dirty = false;
  const isActive = workout.status === 'active';

  function persist(next) {
    exs = next;
    dirty = true;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      dirty = false;
      api.updateWorkout(workout.id, JSON.stringify(next)).catch(() => {});
    }, 600);
  }

  function draw() {
    container.replaceChildren();
    if (workout.aiNote) {
      container.append(h('div', { class: 'note-box' },
        h('p', {}, 'AI adjusted this session'),
        h('p', {}, workout.aiNote)));
    }
    const list = h('div', { class: 'stack3', style: 'margin-top:0' });
    exs.forEach((ex, ei) => {
      const sec = h('section', { class: 'card' },
        h('div', { class: 'row-between' },
          h('div', {},
            h('h3', { class: 'h-ex' }, ex.name),
            h('p', { class: 'dim', style: 'font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;margin-top:2px' }, `${ex.muscle} · rest ${ex.restSeconds}s`)),
          h('button', {
            type: 'button', class: 'btn-swap', 'aria-label': `Substitute for ${ex.name}`,
            onclick: () => showSubSheet(workout, ex),
          }, 'Swap ⇄')),
        ex.notes ? h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' }, ex.notes) : null,
        h('div', { style: 'margin-top:12px;display:flex;flex-direction:column;gap:8px' },
          h('div', { class: 'set-head' }, h('span', {}, 'Set'), h('span', {}, 'Weight (lb)'), h('span', {}, 'Reps'), h('span', { style: 'text-align:center' }, 'Done')),
          ex.sets.map((s, si) => {
            const row = h('div', { class: `set-row${s.done ? ' done' : ''}` },
              h('span', { class: 'set-num tnum' }, si + 1),
              h('input', {
                type: 'number', inputmode: 'decimal', class: 'set-input tnum',
                'aria-label': `${ex.name} set ${si + 1} weight in pounds`,
                placeholder: (s.targetWeight || '').replace(/[^0-9.]/g, '') || '—',
                value: s.actualWeight ?? '', disabled: !isActive,
                onchange: (e) => patchSet(ei, si, { actualWeight: e.target.value === '' ? null : Number(e.target.value) }),
              }),
              h('input', {
                type: 'number', inputmode: 'numeric', class: 'set-input tnum',
                'aria-label': `${ex.name} set ${si + 1} reps done`,
                placeholder: s.reps, value: s.actualReps ?? '', disabled: !isActive,
                onchange: (e) => patchSet(ei, si, { actualReps: e.target.value === '' ? null : Number(e.target.value) }),
              }),
              h('button', {
                type: 'button', class: `done-btn${s.done ? ' on' : ''}`,
                'aria-label': `Mark ${ex.name} set ${si + 1} done`, 'aria-pressed': s.done, disabled: !isActive,
                onclick: () => patchSet(ei, si, {
                  done: !s.done,
                  actualReps: s.actualReps ?? (parseInt(s.reps, 10) || null),
                  actualWeight: s.actualWeight,
                }, !s.done),
              }, '✓'));
            return row;
          })),
        h('p', { class: 'dim', style: 'margin-top:8px;padding:0 4px;font-size:12px' },
          `Target: ${ex.sets[0]?.reps ?? ''} reps @ ${ex.sets[0]?.targetWeight ?? ''} per set`));
      list.append(sec);
    });
    container.append(list);

    let done = 0, total = 0;
    for (const ex of exs) for (const s of ex.sets) { total++; if (s.done) done++; }

    const actions = h('div', { style: 'margin-top:20px;display:flex;flex-direction:column;gap:8px;padding-bottom:16px' });
    if (!isActive && workout.status === 'planned') {
      actions.append(
        h('button', {
          type: 'button', class: 'btn-big', style: 'margin-top:0',
          onclick: async (e) => { e.target.disabled = true; try { await api.startWorkout(workout.id); await refresh(); } catch { e.target.disabled = false; } },
        }, 'Start workout'),
        h('button', {
          type: 'button', class: 'btn-ghost',
          onclick: async (e) => { e.target.disabled = true; try { await api.skipWorkout(workout.id); await refresh(); } catch { e.target.disabled = false; } },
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
            const d = await api.completeWorkout(workout.id, Math.round((Date.now() - startedAt) / 1000));
            state.data = await api.bootstrap();
            onFinished(d.adaptation);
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

  function patchSet(ei, si, patch, openTimer = false) {
    const next = exs.map((ex, i) => i !== ei ? ex : { ...ex, sets: ex.sets.map((s, j) => j !== si ? s : { ...s, ...patch }) });
    persist(next);
    if (openTimer) showRestTimer(exs[ei]?.restSeconds ?? 90);
    draw();
  }

  draw();
  return container;
}

/* ================= Coach ================= */
const QUICK = ['Why is this exercise in my program?', 'My shoulder is sore today — adjust my next workout', 'No barbell available today', 'Swap my hardest lift for something easier on my back'];

function coachView(messages) {
  const wrap = h('div', { style: 'display:flex;flex-direction:column' });
  const list = h('div', { style: 'display:flex;flex-direction:column;gap:12px;padding-bottom:16px' });
  let draft = '';
  let sending = false;

  function draw() {
    list.replaceChildren();
    if (messages.length === 0) {
      list.append(h('p', { class: 'card dim', style: 'font-size:14px' },
        "Your coach knows your program, your equipment, and what you've logged. Ask why something is programmed, report soreness, or ask for a swap."));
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
            onclick: async (e) => {
              e.target.disabled = true;
              try { await api.applyCoachSuggestion(m.id); await refresh(); }
              catch { e.target.disabled = false; }
            },
          }, `Apply to ${targetTitle || 'next workout'}`));
        }
      }
      list.append(h('div', { class: `msg-row ${m.role}` }, bubble));
    }
    if (sending) list.append(h('p', { class: 'dim', style: 'font-size:14px' }, 'Coach is thinking…'));
    wrap.replaceChildren(list, bar);
    list.lastElementChild?.scrollIntoView({ behavior: 'smooth' });
  }

  async function send(content) {
    const t = (content ?? draft).trim();
    if (!t || sending) return;
    sending = true; draw();
    try { await api.coachSend(t); draft = ''; input.value = ''; await refresh(); }
    catch (e) {
      sending = false; draw();
      list.append(h('p', { class: 'err-text', role: 'alert' }, `The coach didn't answer — ${e.message}. Try again.`));
    }
  }

  const input = h('input', {
    id: 'coach-input', class: 'input', style: 'flex:1;min-width:0', placeholder: 'Ask your coach…',
    oninput: (e) => { draft = e.target.value; },
  });
  const bar = h('div', { class: 'coach-bar' },
    h('div', { class: 'chip-row-nowrap' }, QUICK.map(q => h('button', {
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
  const daySet = new Set(completed.map(w => (w.completedAt ?? '').slice(0, 10)));
  let streak = 0; const cursor = new Date();
  if (!daySet.has(cursor.toISOString().slice(0, 10))) cursor.setDate(cursor.getDate() - 1);
  while (daySet.has(cursor.toISOString().slice(0, 10))) { streak++; cursor.setDate(cursor.getDate() - 1); }

  const frag = h('div', {});
  frag.append(h('div', { class: 'row-end' },
    h('div', {},
      h('p', { class: 'kicker' }, data.program.name),
      h('h1', { class: 'h1' }, showing ? (isToday(showing.scheduledFor) ? 'Today' : fmtDate(showing.scheduledFor)) : 'Rest up')),
    h('div', { class: 'stats' },
      h('div', { class: 'stat' }, h('b', { class: 'tnum' }, streak), h('span', {}, 'Day streak')),
      h('div', { class: 'stat' }, h('b', { class: 'tnum' }, doneThisWeek.length), h('span', {}, 'This week')),
      h('div', { class: 'stat' }, h('b', { class: 'tnum' }, weekVolume >= 1000 ? `${(weekVolume / 1000).toFixed(1)}k` : weekVolume), h('span', {}, 'Lb lifted')))));

  if (state.adaptFlash) {
    const af = state.adaptFlash;
    let changes = [];
    try { changes = JSON.parse(af.changesJson); } catch { /* ignore */ }
    const flash = h('div', { class: 'flash', role: 'status' },
      h('div', { class: 'row-between' },
        h('h3', {}, "Workout done — AI adapted what's next"),
        h('button', {
          type: 'button', 'aria-label': 'Dismiss adaptation summary',
          style: 'background:none;border:none;font-weight:700;padding:0 8px;font-size:16px',
          onclick: () => { state.adaptFlash = null; render(); },
        }, '✕')),
      h('p', { style: 'margin-top:8px;font-size:15px;font-weight:500' }, af.explanation),
      changes.length ? h('ul', {}, changes.map(c => h('li', { html: `<strong>${esc(c.exercise)}:</strong> ${esc(c.change)} — ${esc(c.reason)}` }))) : null,
      h('p', { style: 'margin-top:8px;font-size:14px;font-weight:700' }, `Next up: ${af.nextTitle}`));
    frag.append(flash);
  }

  if (showing) {
    const box = h('div', { style: 'margin-top:20px' },
      h('h2', { class: 'h-workout' }, showing.title),
      h('p', { class: 'dim', style: 'font-weight:500' }, `${showing.focus} · ${showing.dayLabel} · ${parseEx(showing.exercisesJson).length} exercises`));
    box.append(sessionView(showing, (a) => { state.adaptFlash = a; state.selectedId = null; render(); }));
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
            h('span', { class: 's' }, `${fmtDate(w.scheduledFor)} · ${w.focus} · ${sd.total} sets${w.aiNote ? ' · AI-adjusted' : ''}`)),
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
  frag.append(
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
      h('span', { style: 'font-weight:700' }, 'Programming around: '), prof.limitations) : null);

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
            h('span', { class: 'r tnum' }, `${e.sets} × ${e.reps} `, h('span', {}, `@ ${e.targetWeight}`)))))));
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
      h('button', { type: 'button', class: 'btn-soft', onclick: () => { state.editProfile = true; render(); } }, 'Edit my answers'),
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
    state.confirmReset ? h('p', { class: 'err-text', style: 'margin-top:8px' }, 'This deletes your program, workout history, and coach chat for good.') : null);
  frag.append(rebuild);
  return frag;
}

function historyTab(data) {
  const completed = data.workouts.filter(w => w.status === 'completed').slice().reverse();
  const frag = h('div', {});
  frag.append(
    h('p', { class: 'kicker' }, 'Logbook'),
    h('h1', { class: 'h1' }, 'History'));

  if (data.prs && data.prs.length) {
    frag.append(h('section', { class: 'section' },
      h('h2', { class: 'h-sec' }, 'Personal records'),
      h('div', { class: 'stack' }, data.prs.slice(0, 12).map(pr =>
        h('div', { class: 'card-sm row-between', style: 'align-items:baseline' },
          h('span', { style: 'font-weight:600' }, pr.exercise),
          h('span', { class: 'tnum dim' }, `${pr.weight} lb${pr.reps ? ` × ${pr.reps}` : ''}${pr.date ? ` · ${pr.date}` : ''}`))))));
  }

  if (completed.length === 0) {
    frag.append(h('p', { class: 'card dim', style: 'margin-top:16px' },
      "Nothing logged yet. Finish your first session and it'll land here — and the AI will adapt the next one from it."));
  }
  const list = h('div', { class: 'stack3' });
  for (const w of completed) {
    const sd = setsDone(w);
    const exs = parseEx(w.exercisesJson);
    const best = exs.flatMap(e => e.sets.filter(s => s.done && s.actualWeight).map(s => ({ name: e.name, w: s.actualWeight ?? 0, r: s.actualReps ?? 0 })))
      .sort((a, b) => b.w - a.w)[0];
    list.append(h('article', { class: 'card' },
      h('div', { class: 'row-between', style: 'align-items:baseline' },
        h('h3', { class: 'h-ex' }, w.title),
        h('p', { class: 'dim', style: 'font-size:14px;flex-shrink:0' }, w.completedAt ? new Date(w.completedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '')),
      h('p', { class: 'dim', style: 'margin-top:4px;font-size:14px' },
        `${sd.done}/${sd.total} sets · ${volumeOf(w).toLocaleString()} lb total volume${best ? ` · Top set: ${best.name} ${best.w} lb × ${best.r}` : ''}`),
      h('ul', { class: 'plain' }, exs.map(e => {
        const doneSets = e.sets.filter(s => s.done);
        if (!doneSets.length) return h('li', { class: 'dim' }, `${e.name} — skipped`);
        const top = doneSets.reduce((a, b) => ((b.actualWeight ?? 0) > (a.actualWeight ?? 0) ? b : a));
        return h('li', { class: 'day-ex' },
          h('span', { class: 'n' }, e.name),
          h('span', { class: 'r tnum dim' }, `${doneSets.length} sets · best ${top.actualWeight ?? '—'} lb × ${top.actualReps ?? '—'}`));
      }))));
  }
  frag.append(list);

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

/* ================= App shell ================= */
function render() {
  const data = state.data;
  if (!data) {
    $app.replaceChildren(h('div', { class: 'center-msg' }, h('p', { class: 'h-ex' }, 'Loading your training…')));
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

  const main = h('main', { class: 'wrap' });
  if (state.tab === 'today') main.append(todayTab(data));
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

  const nav = h('nav', { class: 'nav', 'aria-label': 'Main' },
    h('div', { class: 'nav-inner' },
      [['today', 'Today'], ['program', 'Program'], ['coach', 'Coach'], ['history', 'History']].map(([t, label]) =>
        h('button', {
          type: 'button', class: state.tab === t ? 'on' : '', 'aria-current': state.tab === t ? 'page' : null,
          onclick: () => { state.tab = t; render(); window.scrollTo(0, 0); },
        }, label)),
      h('button', {
        type: 'button', 'aria-label': 'Sign out',
        onclick: async () => { try { await api.logout(); } catch { /* session gone either way */ } location.href = '/login'; },
      }, 'Sign out')));
  $app.replaceChildren(main, nav);
}

(async function init() {
  render();
  try {
    state.data = await api.bootstrap();
  } catch (e) {
    $app.replaceChildren(h('div', { class: 'center-msg' },
      h('p', { class: 'h-ex' }, "Couldn't load"),
      h('p', { class: 'dim', style: 'margin-top:8px' }, e.message),
      h('button', { type: 'button', class: 'btn-mid', style: 'margin-top:16px;max-width:12rem', onclick: () => location.reload() }, 'Retry')));
    return;
  }
  render();
})();
