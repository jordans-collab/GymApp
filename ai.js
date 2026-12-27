'use strict';
/*
 * ai.js — the workout app's AI engine, behind one small interface.
 *
 * The Space version called the artifact runtime's `ctx.inference.complete`
 * with a JSON schema. This standalone version keeps the SAME prompts and
 * the SAME output shapes, and calls a real model API when a key is
 * configured on the server:
 *
 *   MODEL_API_KEY      -> Meta Model API, Muse Wonder (AI_MODEL optional)
 *                         PREFERRED brain when present (OpenAI-shaped
 *                         Chat Completions at api.meta.ai/v1;
 *                         META_MODEL_API_BASE overrides the base URL)
 *   ANTHROPIC_API_KEY  -> Anthropic Messages API   (AI_MODEL optional)
 *   OPENAI_API_KEY     -> OpenAI Chat Completions  (AI_MODEL optional)
 *
 * When NO key is configured the engine does not pretend. Each function
 * falls back to a deterministic, programmatic answer and tags it
 * `source: "fallback"` so the server/UI can say plainly that it came
 * from built-in rules, not a model:
 *   - generateProgram  -> a template program built from the exercise
 *                         library below, matched to the answers given.
 *   - adaptNextSession -> simple progression rules (beat the target on
 *                         every set -> small bump; missed most sets ->
 *                         small reduction), with a factual explanation.
 *   - substitutions    -> same-muscle picks from the exercise library
 *                         that fit the athlete's equipment.
 *   - coachReply       -> no canned "coaching": it answers honestly that
 *                         the coach needs a model key on the server.
 *
 * Interface (all async):
 *   aiStatus()                       -> { live, provider, model }
 *   generateProgram(profile, opts)   -> { source, program }
 *   adaptNextSession(input)          -> { source, adaptation } (throws if
 *                                        it cannot adapt — caller treats
 *                                        a throw as "no adaptation", the
 *                                        same contract the Space had)
 *   coachReply(input)                -> { source, reply, actionType, updatedExercises }
 *   substitutions(input)             -> { source, alternatives }
 *   generateMealPlan(input)          -> { source, plan }
 *
 * Shapes (identical to the Space's zod schemas):
 *   PlannedExercise { name, muscle, sets, reps, targetWeight, restSeconds, notes }
 *   ProgramGen      { name, summary, rationale, weeklySplit, progressionRule,
 *                     days: [{ label, title, focus, exercises: [PlannedExercise] }] }
 *   Adaptation      { explanation, changes: [{ exercise, change, reason }],
 *                     nextExercises: [PlannedExercise] }
 *   Coach           { reply, actionType: "none"|"adjust_today"|"substitute",
 *                     updatedExercises: [PlannedExercise] }
 *   Substitutions   { alternatives: [{ name, muscle, why, sets, reps, cue }] }
 */

const MODEL_API_KEY = process.env.MODEL_API_KEY || '';
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const AI_MODEL = process.env.AI_MODEL || '';
const META_MODEL_API_BASE = (process.env.META_MODEL_API_BASE || 'https://api.meta.ai/v1').replace(/\/+$/, '');

/* Hard deadlines on model calls. A program build that outlives the
 * phone webview's patience dies as a network error ("Load failed" on
 * iOS) no matter how healthy the server is — so generation gets a
 * generous but real budget, and every other call a tighter one. When
 * a deadline is hit the caller falls back to the built-in rules
 * instead of failing the athlete's tap. Env-tunable for tests. */
const AI_GEN_TIMEOUT_MS = Number(process.env.AI_GEN_TIMEOUT_MS) || 110000;
const AI_CALL_TIMEOUT_MS = Number(process.env.AI_CALL_TIMEOUT_MS) || 60000;

async function fetchWithTimeout(url, opts, timeoutMs) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctl.signal });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error(`model call timed out after ${Math.round(timeoutMs / 1000)}s`);
    throw e;
  } finally {
    clearTimeout(t);
  }
}

/* Provider order: Meta (Muse Wonder) first — it is the brain the owner
 * chose for every app — then Anthropic, then OpenAI, then no key at all
 * and the honest fallback below takes over. */
function provider() {
  if (MODEL_API_KEY) return { name: 'meta', model: AI_MODEL || 'muse-wonder-1.0' };
  if (ANTHROPIC_API_KEY) return { name: 'anthropic', model: AI_MODEL || 'claude-sonnet-4-5' };
  if (OPENAI_API_KEY) return { name: 'openai', model: AI_MODEL || 'gpt-4o' };
  return null;
}

/* The brain's name as a person would say it — the status must never
 * claim a brain the app doesn't actually have. */
function brainLabel(p) {
  if (p.name === 'meta') return 'Muse Wonder via Meta';
  if (p.name === 'anthropic') return `${p.model} via Anthropic`;
  if (p.name === 'openai') return `${p.model} via OpenAI`;
  return p.model;
}

function aiStatus() {
  const p = provider();
  return p
    ? { live: true, provider: p.name, model: p.model, label: brainLabel(p) }
    : { live: false, provider: null, model: null, label: null };
}

/* ---------- live model call: prompt in, JSON out ---------- */

function extractJson(text) {
  const t = String(text || '').trim();
  try { return JSON.parse(t); } catch { /* fall through */ }
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) { try { return JSON.parse(fenced[1]); } catch { /* fall through */ } }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) { try { return JSON.parse(t.slice(start, end + 1)); } catch { /* fall through */ } }
  throw new Error('model did not return valid JSON');
}

async function completeJson(prompt, shapeHint, timeoutMs = AI_CALL_TIMEOUT_MS) {
  const p = provider();
  if (!p) throw new Error('no AI provider configured');
  const full = `${prompt}\n\nRespond with a single JSON object only — no prose, no markdown fences. Shape:\n${shapeHint}`;
  if (p.name === 'anthropic') {
    const r = await fetchWithTimeout('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: p.model,
        max_tokens: 4096,
        messages: [{ role: 'user', content: full }],
      }),
    }, timeoutMs);
    if (!r.ok) throw new Error(`anthropic API ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const d = await r.json();
    const text = (d.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    return extractJson(text);
  }
  /* OpenAI-shaped Chat Completions: the Meta Model API (preferred) and
   * OpenAI itself share this shape — same request, different door. */
  const isMeta = p.name === 'meta';
  const url = isMeta ? `${META_MODEL_API_BASE}/chat/completions` : 'https://api.openai.com/v1/chat/completions';
  const body = {
    model: p.model,
    /* Bound the output: a full program is ~2-3k tokens; an unbounded
     * generation is where the multi-minute builds came from. */
    max_tokens: 4096,
    messages: [{ role: 'user', content: full }],
  };
  /* OpenAI takes an explicit JSON mode; the Meta surface answers the
   * same prompt instruction without it, and extractJson tolerates
   * fences either way — so only OpenAI gets the extra field. */
  if (!isMeta) body.response_format = { type: 'json_object' };
  const r = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${isMeta ? MODEL_API_KEY : OPENAI_API_KEY}` },
    body: JSON.stringify(body),
  }, timeoutMs);
  if (!r.ok) throw new Error(`${p.name} API ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const d = await r.json();
  return extractJson(d.choices && d.choices[0] && d.choices[0].message.content);
}

/* ---------- exercise library (drives every fallback) ---------- */
/* equipment: [] means bodyweight — always available. Otherwise the
 * exercise needs at least one of the listed equipment tags. */
const LIBRARY = [
  // Chest
  { name: 'Barbell Bench Press', muscle: 'Chest', equipment: ['Barbell & rack'], sets: 4, reps: '6-8', restSeconds: 150, cue: 'Shoulder blades pinched, bar to mid-chest, press up and slightly back.' },
  { name: 'Dumbbell Bench Press', muscle: 'Chest', equipment: ['Dumbbells'], sets: 3, reps: '8-12', restSeconds: 90, cue: 'Dumbbells at chest level, press until arms are nearly straight.' },
  { name: 'Push-Up', muscle: 'Chest', equipment: [], sets: 3, reps: '10-20', restSeconds: 60, cue: 'Body in one line, chest to an inch off the floor.' },
  { name: 'Machine Chest Press', muscle: 'Chest', equipment: ['Machines'], sets: 3, reps: '10-12', restSeconds: 90, cue: 'Handles at mid-chest, press without shrugging.' },
  { name: 'Cable Fly', muscle: 'Chest', equipment: ['Cable machine'], sets: 3, reps: '12-15', restSeconds: 60, cue: 'Soft elbows, hug the cables together in front of your chest.' },
  { name: 'Incline Dumbbell Press', muscle: 'Chest', equipment: ['Dumbbells', 'Bench'], sets: 3, reps: '8-12', restSeconds: 90, cue: 'Bench at 30-45°, press up over your upper chest.' },
  // Back
  { name: 'Barbell Row', muscle: 'Back', equipment: ['Barbell & rack'], sets: 4, reps: '6-10', restSeconds: 120, cue: 'Flat back, pull the bar to your lower ribs.' },
  { name: 'Pull-Up', muscle: 'Back', equipment: ['Pull-up bar'], sets: 3, reps: '5-10', restSeconds: 120, cue: 'Full hang to chin over the bar, no swinging.' },
  { name: 'One-Arm Dumbbell Row', muscle: 'Back', equipment: ['Dumbbells'], sets: 3, reps: '10-12', restSeconds: 90, cue: 'Knee on bench, pull the dumbbell to your hip.' },
  { name: 'Lat Pulldown', muscle: 'Back', equipment: ['Cable machine', 'Machines'], sets: 3, reps: '10-12', restSeconds: 90, cue: 'Chest up, bar to your upper chest, control the way up.' },
  { name: 'Seated Cable Row', muscle: 'Back', equipment: ['Cable machine'], sets: 3, reps: '10-12', restSeconds: 90, cue: 'Sit tall, pull to your stomach, squeeze your shoulder blades.' },
  { name: 'Band Row', muscle: 'Back', equipment: ['Resistance bands'], sets: 3, reps: '12-15', restSeconds: 60, cue: 'Anchor at chest height, row without leaning back.' },
  // Legs — quads
  { name: 'Barbell Back Squat', muscle: 'Quads', equipment: ['Barbell & rack'], sets: 4, reps: '5-8', restSeconds: 180, cue: 'Brace hard, sit between your heels, drive up through mid-foot.' },
  { name: 'Goblet Squat', muscle: 'Quads', equipment: ['Dumbbells', 'Kettlebells'], sets: 3, reps: '10-12', restSeconds: 90, cue: 'Weight at your chest, elbows inside your knees at the bottom.' },
  { name: 'Leg Press', muscle: 'Quads', equipment: ['Machines'], sets: 3, reps: '10-12', restSeconds: 120, cue: 'Feet mid-platform, knees track over toes, no lockout slam.' },
  { name: 'Bodyweight Squat', muscle: 'Quads', equipment: [], sets: 3, reps: '15-20', restSeconds: 60, cue: 'Hips below parallel if you can, heels down.' },
  { name: 'Walking Lunge', muscle: 'Quads', equipment: ['Dumbbells'], sets: 3, reps: '10-12', restSeconds: 90, cue: 'Long step, torso tall, drive through the front heel.' },
  { name: 'Leg Extension', muscle: 'Quads', equipment: ['Machines'], sets: 3, reps: '12-15', restSeconds: 60, cue: 'Pause a second at the top of each rep.' },
  // Legs — posterior
  { name: 'Romanian Deadlift', muscle: 'Hamstrings', equipment: ['Barbell & rack', 'Dumbbells'], sets: 3, reps: '8-10', restSeconds: 120, cue: 'Hinge at the hips, bar slides down your thighs, flat back.' },
  { name: 'Hip Thrust', muscle: 'Glutes', equipment: ['Barbell & rack', 'Bench'], sets: 3, reps: '8-12', restSeconds: 90, cue: 'Chin tucked, squeeze your glutes hard at the top.' },
  { name: 'Kettlebell Swing', muscle: 'Glutes', equipment: ['Kettlebells'], sets: 3, reps: '12-15', restSeconds: 90, cue: 'It is a hinge, not a squat — snap your hips through.' },
  { name: 'Lying Leg Curl', muscle: 'Hamstrings', equipment: ['Machines'], sets: 3, reps: '10-12', restSeconds: 60, cue: 'Hips pressed into the pad, curl without lifting them.' },
  { name: 'Glute Bridge', muscle: 'Glutes', equipment: [], sets: 3, reps: '12-15', restSeconds: 60, cue: 'Ribs down, pause and squeeze at the top.' },
  { name: 'Standing Calf Raise', muscle: 'Calves', equipment: ['Dumbbells', 'Machines'], sets: 3, reps: '12-15', restSeconds: 60, cue: 'Full stretch at the bottom, pause at the top.' },
  // Shoulders
  { name: 'Barbell Overhead Press', muscle: 'Shoulders', equipment: ['Barbell & rack'], sets: 4, reps: '5-8', restSeconds: 120, cue: 'Glutes tight, bar path straight, head through at the top.' },
  { name: 'Dumbbell Shoulder Press', muscle: 'Shoulders', equipment: ['Dumbbells'], sets: 3, reps: '8-12', restSeconds: 90, cue: 'Press from ear height, no bouncing off the bottom.' },
  { name: 'Lateral Raise', muscle: 'Shoulders', equipment: ['Dumbbells', 'Cable machine'], sets: 3, reps: '12-15', restSeconds: 60, cue: 'Lead with your elbows, raise to shoulder height.' },
  { name: 'Pike Push-Up', muscle: 'Shoulders', equipment: [], sets: 3, reps: '8-12', restSeconds: 60, cue: 'Hips high, head between your arms at the bottom.' },
  { name: 'Band Overhead Press', muscle: 'Shoulders', equipment: ['Resistance bands'], sets: 3, reps: '12-15', restSeconds: 60, cue: 'Stand on the band, press without leaning back.' },
  // Arms
  { name: 'Barbell Curl', muscle: 'Biceps', equipment: ['Barbell & rack'], sets: 3, reps: '8-12', restSeconds: 60, cue: 'Elbows pinned, no swinging the weight up.' },
  { name: 'Dumbbell Curl', muscle: 'Biceps', equipment: ['Dumbbells'], sets: 3, reps: '10-12', restSeconds: 60, cue: 'Turn your pinky up slightly at the top.' },
  { name: 'Hammer Curl', muscle: 'Biceps', equipment: ['Dumbbells', 'Kettlebells'], sets: 3, reps: '10-12', restSeconds: 60, cue: 'Neutral grip, thumbs up the whole way.' },
  { name: 'Cable Curl', muscle: 'Biceps', equipment: ['Cable machine'], sets: 3, reps: '12-15', restSeconds: 60, cue: 'Step away from the stack so tension never lets off.' },
  { name: 'Triceps Pushdown', muscle: 'Triceps', equipment: ['Cable machine'], sets: 3, reps: '10-15', restSeconds: 60, cue: 'Elbows locked at your sides, full lockout each rep.' },
  { name: 'Overhead Dumbbell Extension', muscle: 'Triceps', equipment: ['Dumbbells'], sets: 3, reps: '10-12', restSeconds: 60, cue: 'Elbows point forward, lower behind your head slowly.' },
  { name: 'Bench Dip', muscle: 'Triceps', equipment: ['Bench'], sets: 3, reps: '10-15', restSeconds: 60, cue: 'Shoulders down away from your ears as you dip.' },
  { name: 'Diamond Push-Up', muscle: 'Triceps', equipment: [], sets: 3, reps: '8-15', restSeconds: 60, cue: 'Hands under your sternum, elbows tight to your ribs.' },
  // Core
  { name: 'Plank', muscle: 'Core', equipment: [], sets: 3, reps: '30-60s', restSeconds: 45, cue: 'One straight line — squeeze glutes and brace like a punch is coming.' },
  { name: 'Dead Bug', muscle: 'Core', equipment: [], sets: 3, reps: '8-10', restSeconds: 45, cue: 'Lower back glued to the floor the whole set.' },
  { name: 'Cable Woodchopper', muscle: 'Core', equipment: ['Cable machine'], sets: 3, reps: '10-12', restSeconds: 45, cue: 'Rotate through your ribs, hips stay square.' },
  { name: 'Hanging Knee Raise', muscle: 'Core', equipment: ['Pull-up bar'], sets: 3, reps: '10-15', restSeconds: 60, cue: 'Curl your pelvis up — do not just lift your legs.' },
];

/* Extra library: Smith-machine and cardio entries. These are NOT
 * part of LIBRARY on purpose — the template generator and the
 * substitution engine keep picking from LIBRARY exactly as before.
 * The extras exist for the quick-edit picker (Today screen) and as
 * the naming reference for coach-driven equipment swaps: the names
 * match the athlete's own Gravl history ("Smith Machine Bench
 * Press", "Smith Machine Bent Over Row", "Treadmill"). */
const EXTRA_LIBRARY = [
  { name: 'Smith Machine Bench Press', muscle: 'Chest', equipment: ['Machines'], sets: 4, reps: '6-8', restSeconds: 150, cue: 'Bar at mid-chest, elbows at 45°, press up in the fixed path — rack the hooks if a rep stalls.' },
  { name: 'Smith Machine Incline Bench Press', muscle: 'Chest', equipment: ['Machines'], sets: 3, reps: '8-12', restSeconds: 90, cue: 'Bench at 30-45° under the bar, press over your upper chest.' },
  { name: 'Smith Machine Bent Over Row', muscle: 'Back', equipment: ['Machines'], sets: 4, reps: '6-10', restSeconds: 120, cue: 'Flat back, hinge to 45°, pull the bar to your lower ribs.' },
  { name: 'Smith Machine Squat', muscle: 'Quads', equipment: ['Machines'], sets: 4, reps: '5-8', restSeconds: 180, cue: 'Feet slightly forward of the bar, sit down between your heels, drive up through mid-foot.' },
  { name: 'Smith Machine Romanian Deadlift', muscle: 'Hamstrings', equipment: ['Machines'], sets: 3, reps: '8-10', restSeconds: 120, cue: 'Hinge at the hips, soft knees, bar slides down your thighs, flat back.' },
  { name: 'Smith Machine Hip Thrust', muscle: 'Glutes', equipment: ['Machines'], sets: 3, reps: '8-12', restSeconds: 90, cue: 'Upper back on a bench, bar over your hips, squeeze your glutes hard at the top.' },
  { name: 'Smith Machine Shoulder Press', muscle: 'Shoulders', equipment: ['Machines'], sets: 4, reps: '5-8', restSeconds: 120, cue: 'Seat set so the bar starts at chin height, press straight up, no lean-back.' },
  { name: 'Smith Machine Calf Raise', muscle: 'Calves', equipment: ['Machines'], sets: 3, reps: '12-15', restSeconds: 60, cue: 'Balls of your feet on a step, full stretch at the bottom, pause at the top.' },
  { name: 'Treadmill', muscle: 'Cardio', equipment: ['Machines'], sets: 1, reps: '20 min', restSeconds: 0, cue: 'Steady climb — hold the pace for the full time, breathe through your nose while you can.' },
  { name: 'Stationary Bike', muscle: 'Cardio', equipment: ['Machines'], sets: 1, reps: '20 min', restSeconds: 0, cue: 'Steady aerobic effort — you could speak in short sentences.' },
  { name: 'Rowing Machine', muscle: 'Cardio', equipment: ['Machines'], sets: 1, reps: '20 min', restSeconds: 0, cue: 'Legs, hips, then arms on the pull; reverse the order on the way back.' },
  { name: 'Stair Climber', muscle: 'Cardio', equipment: ['Machines'], sets: 1, reps: '20 min', restSeconds: 0, cue: 'Full steps, tall posture, light touch on the rails only for balance.' },
  { name: 'Elliptical', muscle: 'Cardio', equipment: ['Machines'], sets: 1, reps: '20 min', restSeconds: 0, cue: 'Steady rhythm — tall posture, full foot on the pedals, breathe easy.' },
];

function equipmentOk(ex, equipment) {
  if (!ex.equipment.length) return true; // bodyweight
  if (!equipment.length) return true;    // "full gym" — nothing recorded
  return ex.equipment.some(tag => equipment.includes(tag));
}

/* ---------- round-3 settings: access, blocklist, warm-ups ---------- */

/* Equipment access presets (Workout Settings) → the equipment tags
 * generation may use. The server resolves the same mapping and
 * injects it as profile.equipmentAccessTags; the preset table here
 * is the fallback for direct callers. null = no restriction (the
 * athlete's own equipment list, or full gym when that's empty). */
const ACCESS_PRESETS = {
  'Full gym': null,
  'Dumbbells + bodyweight': ['Dumbbells', 'Bench', 'Resistance bands'],
  'Home minimal': ['Dumbbells', 'Resistance bands'],
};
function accessTags(profile) {
  if (!profile) return null;
  if (Array.isArray(profile.equipmentAccessTags)) return profile.equipmentAccessTags;
  const preset = ACCESS_PRESETS[profile.equipmentAccess];
  return preset === undefined ? null : preset;
}
function effectiveEquipment(profile) {
  const tags = accessTags(profile);
  return tags || (profile && profile.equipment) || [];
}
function equipmentLine(profile) {
  const tags = accessTags(profile);
  if (tags) return `${profile.equipmentAccess} — ${tags.join(', ') || 'bodyweight only'}`;
  const eq = (profile && profile.equipment) || [];
  return eq.length ? eq.join(', ') : 'Full gym';
}

/* The athlete's never-program list (Workout Settings). Matched on
 * exact exercise names, case-insensitive — the list is built from
 * the library picker, so names are canonical. */
function blockedNames(profile) {
  const list = profile && Array.isArray(profile.blockedExercises) ? profile.blockedExercises : [];
  return new Set(list.map(n => String(n).toLowerCase()));
}
function isBlocked(name, blocked) {
  return !!blocked && blocked.has(String(name || '').toLowerCase());
}

function avoidByLimitation(ex, limitations) {
  const lim = String(limitations || '').toLowerCase();
  if (!lim) return false;
  const name = ex.name.toLowerCase();
  if (/overhead|shoulder press|pike/.test(name) && /shoulder|overhead/.test(lim)) return true;
  if (/squat|lunge|leg press/.test(name) && /knee/.test(lim)) return true;
  if (/deadlift|swing|row/.test(name) && /back|deadlift/.test(lim)) return true;
  return false;
}

function pickExercises(muscles, equipment, limitations, count, opts = {}) {
  const excluded = opts.excluded || [];
  const rotate = opts.rotate || 0;
  const out = [];
  for (const m of muscles) {
    if (excluded.includes(m)) continue;
    let candidates = LIBRARY.filter(e => e.muscle === m && !excluded.includes(e.muscle) && equipmentOk(e, equipment) && !avoidByLimitation(e, limitations) && !(opts.blocked && opts.blocked.has(e.name.toLowerCase())));
    // Variety: rotate where the pick starts inside each muscle group, so
    // a "Varied" athlete sees different exercises across days instead of
    // always the first ones in the library. "Consistent" never rotates.
    if (rotate && candidates.length > 1) {
      const k = rotate % candidates.length;
      candidates = [...candidates.slice(k), ...candidates.slice(0, k)];
    }
    for (const c of candidates) {
      if (out.length >= count) break;
      if (!out.some(e => e.name === c.name)) out.push(c);
    }
    if (out.length >= count) break;
  }
  return out;
}

function toPlanned(ex, goal, scheme = {}) {
  let sets = ex.sets;
  let reps = ex.reps;
  if (goal === 'Get stronger') { sets = Math.min(5, sets + 1); }
  if (goal === 'Lose fat') { reps = ex.reps.includes('s') ? ex.reps : '12-15'; }
  // The athlete's own set/rep scheme (Settings) wins over goal tweaks.
  if (scheme.sets != null) sets = scheme.sets;
  if (scheme.reps) reps = scheme.reps;
  let notes = ex.cue;
  if (scheme.repStyle === 'To failure') notes += ' Take the final set to technical failure.';
  if (scheme.repStyle === 'Tempo') notes += ' Slow 3-second lowering on every rep.';
  return {
    name: ex.name,
    muscle: ex.muscle,
    sets,
    reps,
    targetWeight: 'RPE 7 — leaves about 3 reps in reserve',
    restSeconds: ex.restSeconds,
    notes,
  };
}

/* Warm-up sets for the day's first big lift (Workout Settings:
 * warm-up sets ON — round 3 made them real sets, not a note): two
 * ramp sets at about 50% and 75% of the first work set's weight,
 * reps stepping down toward the work scheme. Only when the target
 * is a plain number of pounds — an effort cue ("RPE 7") gets no
 * invented weights, so it gets no ramp sets. The planned shape is
 * { reps, targetWeight, warmup: true }; the server turns these into
 * logged sets flagged setType "Warm-up" when it builds the week. */
function warmupSetsFor(planned) {
  const m = String((planned && planned.targetWeight) || '').match(/^\s*([\d.]+)\s*lb\s*$/i);
  if (!m) return [];
  const w = parseFloat(m[1]);
  if (!(w > 0)) return [];
  const top = repTop(planned.reps) || 8;
  const r1 = Math.max(1, Math.round((w * 0.5) / 2.5) * 2.5);
  const r2 = Math.max(1, Math.round((w * 0.75) / 2.5) * 2.5);
  return [
    { reps: String(Math.min(10, top + 2)), targetWeight: `${r1} lb`, warmup: true },
    { reps: String(Math.max(1, top - 2)), targetWeight: `${r2} lb`, warmup: true },
  ];
}

/* ---------- abs finisher (coach-programmed core work) ---------- */

/* The abs finisher pool: the library's four core movements, each
 * with the harder variation the athlete graduates to. When the
 * Abs finisher setting is on, every training day ends with 3 of
 * these (rotated by day, filtered by the athlete's equipment,
 * limitations, and blocklist) — programmed by the generator,
 * guaranteed by enforceSettingsOnDays when a model forgets, and
 * progressed over the weeks by the rule in each entry's notes:
 * climb the rep range, top it twice running, switch to the harder
 * variation. Jordan, Dec 4, 2026: "I want abs — get the coach to
 * help." This is the coach's answer: a standing finisher, not a
 * one-off ab day. */
const ABS_POOL = [
  { name: 'Dead Bug', reps: '8-10', targetWeight: 'Bodyweight', harder: 'Dead Bug with a slow 5-second lower on every rep' },
  { name: 'Plank', reps: '30-60s', targetWeight: 'Bodyweight', harder: 'Plank with alternating leg lifts' },
  { name: 'Cable Woodchopper', reps: '10-12', targetWeight: 'RPE 6 — light and controlled', harder: 'Cable Woodchopper with a 2-second pause at full rotation' },
  { name: 'Hanging Knee Raise', reps: '10-15', targetWeight: 'Bodyweight', harder: 'Hanging Leg Raise — straight legs, toes to the bar' },
];

function absFinisherEntries(profile, dayIndex = 0) {
  if (!profile || !profile.absFinisher) return [];
  if ((profile.excludedMuscles || []).includes('Core')) return [];
  const blocked = blockedNames(profile);
  const equip = effectiveEquipment(profile);
  const pool = ABS_POOL.filter(m => {
    const lib = LIBRARY.find(e => e.name === m.name);
    return lib && equipmentOk(lib, equip) && !isBlocked(m.name, blocked) && !avoidByLimitation(lib, profile.limitations);
  });
  if (!pool.length) return [];
  const n = Math.min(3, pool.length);
  const start = ((dayIndex % pool.length) + pool.length) % pool.length;
  const out = [];
  for (let i = 0; i < n; i++) {
    const m = pool[(start + i) % pool.length];
    const lib = LIBRARY.find(e => e.name === m.name);
    out.push({
      name: m.name, muscle: 'Core', sets: 2, reps: m.reps,
      targetWeight: m.targetWeight, restSeconds: 45,
      notes: `Abs finisher — ${lib.cue} Progression: climb the rep range over the coming weeks; when you top it two sessions in a row, switch to the harder version: ${m.harder}.`,
    });
  }
  return out;
}

/* ---------- fallback: template program ---------- */

const SPLITS = {
  2: [
    { label: 'Day 1', title: 'Full Body A', focus: 'Squat · Press · Row', muscles: ['Quads', 'Chest', 'Back', 'Core'] },
    { label: 'Day 2', title: 'Full Body B', focus: 'Hinge · Press · Pull', muscles: ['Hamstrings', 'Shoulders', 'Back', 'Biceps'] },
  ],
  3: [
    { label: 'Day 1', title: 'Push', focus: 'Chest · Shoulders · Triceps', muscles: ['Chest', 'Shoulders', 'Triceps', 'Chest'] },
    { label: 'Day 2', title: 'Pull', focus: 'Back · Biceps', muscles: ['Back', 'Back', 'Biceps', 'Core'] },
    { label: 'Day 3', title: 'Legs', focus: 'Quads · Hamstrings · Glutes', muscles: ['Quads', 'Hamstrings', 'Glutes', 'Calves'] },
  ],
  4: [
    { label: 'Day 1', title: 'Upper A', focus: 'Chest · Back · Arms', muscles: ['Chest', 'Back', 'Shoulders', 'Biceps'] },
    { label: 'Day 2', title: 'Lower A', focus: 'Quads · Calves', muscles: ['Quads', 'Hamstrings', 'Calves', 'Core'] },
    { label: 'Day 3', title: 'Upper B', focus: 'Shoulders · Back · Arms', muscles: ['Shoulders', 'Back', 'Chest', 'Triceps'] },
    { label: 'Day 4', title: 'Lower B', focus: 'Glutes · Hamstrings', muscles: ['Glutes', 'Quads', 'Hamstrings', 'Core'] },
  ],
  5: [
    { label: 'Day 1', title: 'Push', focus: 'Chest · Shoulders · Triceps', muscles: ['Chest', 'Shoulders', 'Triceps'] },
    { label: 'Day 2', title: 'Pull', focus: 'Back · Biceps', muscles: ['Back', 'Back', 'Biceps'] },
    { label: 'Day 3', title: 'Legs', focus: 'Quads · Hamstrings · Glutes', muscles: ['Quads', 'Hamstrings', 'Glutes', 'Calves'] },
    { label: 'Day 4', title: 'Upper', focus: 'Chest · Back · Arms', muscles: ['Chest', 'Back', 'Triceps', 'Biceps'] },
    { label: 'Day 5', title: 'Lower + Core', focus: 'Hinge · Quads · Core', muscles: ['Hamstrings', 'Quads', 'Core', 'Calves'] },
  ],
  6: [
    { label: 'Day 1', title: 'Push A', focus: 'Chest · Shoulders · Triceps', muscles: ['Chest', 'Shoulders', 'Triceps'] },
    { label: 'Day 2', title: 'Pull A', focus: 'Back · Biceps', muscles: ['Back', 'Back', 'Biceps'] },
    { label: 'Day 3', title: 'Legs A', focus: 'Quads · Calves', muscles: ['Quads', 'Hamstrings', 'Calves'] },
    { label: 'Day 4', title: 'Push B', focus: 'Shoulders · Chest · Triceps', muscles: ['Shoulders', 'Chest', 'Triceps'] },
    { label: 'Day 5', title: 'Pull B', focus: 'Back · Core', muscles: ['Back', 'Biceps', 'Core'] },
    { label: 'Day 6', title: 'Legs B', focus: 'Glutes · Hamstrings', muscles: ['Glutes', 'Quads', 'Hamstrings'] },
  ],
};

/* Day templates for the athlete-chosen splits (Settings). 'Auto' keeps
 * the classic SPLITS table above; every other choice shapes the actual
 * rotation the fallback generator builds. */
const DAY_POOLS = {
  push: { title: 'Push', focus: 'Chest · Shoulders · Triceps', muscles: ['Chest', 'Shoulders', 'Triceps', 'Chest'] },
  pull: { title: 'Pull', focus: 'Back · Biceps', muscles: ['Back', 'Back', 'Biceps', 'Core'] },
  legs: { title: 'Legs', focus: 'Quads · Hamstrings · Glutes', muscles: ['Quads', 'Hamstrings', 'Glutes', 'Calves'] },
  upperA: { title: 'Upper A', focus: 'Chest · Back · Arms', muscles: ['Chest', 'Back', 'Shoulders', 'Biceps'] },
  upperB: { title: 'Upper B', focus: 'Shoulders · Back · Arms', muscles: ['Shoulders', 'Back', 'Chest', 'Triceps'] },
  lowerA: { title: 'Lower A', focus: 'Quads · Calves', muscles: ['Quads', 'Hamstrings', 'Calves', 'Core'] },
  lowerB: { title: 'Lower B', focus: 'Glutes · Hamstrings', muscles: ['Glutes', 'Quads', 'Hamstrings', 'Core'] },
  fullA: { title: 'Full Body A', focus: 'Squat · Press · Row', muscles: ['Quads', 'Chest', 'Back', 'Core'] },
  fullB: { title: 'Full Body B', focus: 'Hinge · Press · Pull', muscles: ['Hamstrings', 'Shoulders', 'Back', 'Biceps'] },
  fullC: { title: 'Full Body C', focus: 'Hinge · Press · Arms', muscles: ['Glutes', 'Chest', 'Triceps', 'Core'] },
  chest: { title: 'Chest & Triceps', focus: 'Chest · Triceps', muscles: ['Chest', 'Chest', 'Triceps', 'Triceps'] },
  back: { title: 'Back & Biceps', focus: 'Back · Biceps', muscles: ['Back', 'Back', 'Biceps', 'Biceps'] },
  shoulders: { title: 'Shoulders & Core', focus: 'Shoulders · Core', muscles: ['Shoulders', 'Shoulders', 'Core', 'Triceps'] },
  arms: { title: 'Arms', focus: 'Biceps · Triceps', muscles: ['Biceps', 'Triceps', 'Biceps', 'Triceps'] },
};

/* Map one athlete-named custom day to a template pool by keyword.
 * Alternates (upper/lower/full) rotate so a repeated day type doesn't
 * clone the same session twice in a week. */
function customPoolKey(title, counts) {
  const t = String(title || '').toLowerCase();
  const alt = (a, b) => { counts[a] = (counts[a] || 0) + 1; return counts[a] % 2 ? a : b; };
  if (/push/.test(t)) return 'push';
  if (/pull/.test(t)) return 'pull';
  if (/chest/.test(t)) return 'chest';
  if (/back/.test(t)) return 'back';
  if (/arm/.test(t)) return 'arms';
  if (/shoulder|delt/.test(t)) return 'shoulders';
  if (/upper/.test(t)) return alt('upperA', 'upperB');
  if (/lower/.test(t)) return alt('lowerA', 'lowerB');
  if (/leg/.test(t)) return 'legs';
  if (/full/.test(t)) return alt('fullA', 'fullB');
  return alt('fullA', 'fullB');
}

function splitDays(split, n, profile) {
  const seq = (keys) => keys.slice(0, n).map((k, i) => ({ ...DAY_POOLS[k], label: `Day ${i + 1}` }));
  switch (split) {
    case 'Push, Pull, Legs': {
      if (n <= 2) {
        return [
          { label: 'Day 1', title: 'Push & Legs', focus: 'Chest · Shoulders · Quads', muscles: ['Chest', 'Shoulders', 'Triceps', 'Quads'] },
          { label: 'Day 2', title: 'Pull & Legs', focus: 'Back · Biceps · Posterior', muscles: ['Back', 'Biceps', 'Hamstrings', 'Glutes'] },
        ];
      }
      if (n === 3) return seq(['push', 'pull', 'legs']);
      if (n === 4) return seq(['push', 'pull', 'legs', 'upperA']);
      if (n === 5) return seq(['push', 'pull', 'legs', 'upperA', 'lowerA']);
      return seq(['push', 'pull', 'legs', 'push', 'pull', 'legs'])
        .map((d, i) => ({ ...d, title: `${d.title} ${i < 3 ? 'A' : 'B'}` }));
    }
    case 'Push, Pull, Legs, Upper, Lower': {
      const base = ['push', 'pull', 'legs', 'upperA', 'lowerA'];
      return Array.from({ length: n }, (_, i) => base[i % base.length])
        .map((k, i) => ({ ...DAY_POOLS[k], label: `Day ${i + 1}`, ...(i >= base.length ? { title: `${DAY_POOLS[k].title} B` } : {}) }));
    }
    case 'Custom': {
      const titles = String((profile && profile.splitCustom) || '')
        .split(',').map(s => s.trim()).filter(Boolean).slice(0, 7);
      if (!titles.length) return (SPLITS[n] || SPLITS[3]).map(d => ({ ...d }));
      const counts = {};
      return titles.slice(0, n).map((title, i) => {
        const pool = DAY_POOLS[customPoolKey(title, counts)];
        return { label: `Day ${i + 1}`, title, focus: pool.focus, muscles: pool.muscles };
      });
    }
    case 'Upper, Lower':
      return seq(['upperA', 'lowerA', 'upperB', 'lowerB', 'upperA', 'lowerB']);
    case 'Full Body':
      return seq(['fullA', 'fullB', 'fullC', 'fullA', 'fullB', 'fullC']);
    case 'Body Part Split':
      return seq(['chest', 'back', 'legs', 'shoulders', 'arms', 'fullA']);
    default:
      return (SPLITS[n] || SPLITS[3]).map(d => ({ ...d }));
  }
}

/* The exact day structure a chosen split demands, or null for 'Auto'
 * (coach's choice). Single source of truth: the fallback generator
 * builds from it, the model prompt orders it, and the normalizer
 * enforces it on whatever the model returns. */
function splitDayPlan(profile) {
  if (!profile || !profile.split || profile.split === 'Auto') return null;
  const n = Math.min(6, Math.max(2, profile.daysPerWeek || 3));
  return splitDays(profile.split, n, profile).map(d => ({ label: d.label, title: d.title, focus: d.focus }));
}

function normTitle(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function structureMatches(program, plan) {
  if (!program || !Array.isArray(program.days) || program.days.length !== plan.length) return false;
  const used = new Set();
  return plan.every(want => {
    const idx = program.days.findIndex((d, i) => !used.has(i) && normTitle(d.title) === normTitle(want.title));
    if (idx < 0) return false;
    used.add(idx);
    return true;
  });
}

/* Force a model-built program onto the athlete's chosen split: days
 * are matched to the plan by title (reordered as needed), renamed to
 * the plan's exact label/title/focus, missing days filled from the
 * built-in template, extras dropped. Exercises survive untouched —
 * only the structure is non-negotiable. */
function normalizeProgram(program, profile, history) {
  if (!program || !Array.isArray(program.days)) return program;
  const plan = splitDayPlan(profile);
  let result = program;
  if (plan) {
    const remaining = program.days.slice();
    let template = null;
    const days = plan.map(want => {
      let idx = remaining.findIndex(d => normTitle(d.title) === normTitle(want.title));
      if (idx < 0) idx = remaining.findIndex(d => normTitle(d.title).includes(normTitle(want.title)) || normTitle(want.title).includes(normTitle(d.title)));
      if (idx < 0) idx = remaining.length ? 0 : -1;
      if (idx < 0) {
        if (!template) template = templateProgram(profile, history || null);
        const fill = template.days.find(d => normTitle(d.title) === normTitle(want.title)) || template.days[0];
        return { label: want.label, title: want.title, focus: want.focus, exercises: fill ? fill.exercises : [] };
      }
      const day = remaining.splice(idx, 1)[0];
      return { ...day, label: want.label, title: want.title, focus: want.focus };
    });
    result = { ...program, days, weeklySplit: plan.map(d => d.title).join(' · ') };
  }
  return enforceSettingsOnDays(result, profile, history);
}

/* Settings the MODEL can quietly ignore get enforced here, on any
 * program that comes back — the athlete's blocklist and cardio
 * finisher are not requests. A blocked exercise is swapped for the
 * fallback generator's pick for that day (same slot, same muscle
 * when the library has one that fits and isn't already in the day);
 * when nothing fits, the slot is dropped rather than filled with
 * the blocked lift. The finisher is appended when the setting is on
 * and the day doesn't already carry it. */
function enforceSettingsOnDays(program, profile, history) {
  const blocked = blockedNames(profile);
  const finisher = profile && profile.cardioFinisher
    ? EXTRA_LIBRARY.find(e => e.name === profile.cardioFinisher) : null;
  const absOn = !!(profile && profile.absFinisher);
  if (!blocked.size && !finisher && !absOn) return program;
  let template = null;
  const days = program.days.map((day, di) => {
    let exercises = Array.isArray(day.exercises) ? day.exercises.slice() : [];
    if (blocked.size) {
      exercises = exercises.map(ex => {
        if (!isBlocked(ex.name, blocked)) return ex;
        if (!template) template = templateProgram(profile, history || null);
        const tDay = template.days.find(d => normTitle(d.title) === normTitle(day.title)) || template.days[0];
        const alt = tDay && tDay.exercises.find(c => c.muscle === ex.muscle && !isBlocked(c.name, blocked) && !exercises.some(o => o.name === c.name));
        return alt ? { ...alt } : null;
      }).filter(Boolean);
    }
    if (finisher && !exercises.some(e => e.name === finisher.name)) {
      exercises.push({
        name: finisher.name, muscle: 'Cardio', sets: 1, reps: `${profile.cardioMinutes || 20} min`,
        targetWeight: 'Steady effort', restSeconds: 0,
        notes: `Finisher — ${profile.cardioMinutes || 20} minutes, steady effort.`,
      });
    }
    if (absOn) {
      const have = new Set(exercises.map(e => e.name));
      for (const e of absFinisherEntries(profile, di)) if (!have.has(e.name)) exercises.push(e);
    }
    return { ...day, exercises };
  });
  return { ...program, days };
}

const WARMUP_ENTRY = {
  name: 'Warm-Up — Bike & Mobility Flow', muscle: 'Warm-up', sets: 1, reps: '5 min',
  targetWeight: 'Easy effort', restSeconds: 0,
  notes: 'Five easy minutes on a bike or rower, then leg swings, arm circles, and bodyweight squats. Get warm, not tired.',
};
const STRETCH_ENTRY = {
  name: 'Cool-Down — Full-Body Stretch', muscle: 'Cool-down', sets: 1, reps: '5 min',
  targetWeight: 'Easy effort', restSeconds: 0,
  notes: 'Hold each stretch 30 seconds: chest doorway, lat hang, hip flexors, hamstrings, calves. Breathe slow.',
};

function templateProgram(profile, history = null) {
  // Starting weights from the athlete's own logged history: any
  // exercise they have performed before gets its last top-set weight
  // as the target instead of a generic effort cue. This is what makes
  // even the built-in generator build off the full history.
  const histByName = {};
  if (history && history.exerciseHistory) {
    for (const [name, e] of Object.entries(history.exerciseHistory)) {
      if (e && e.lastTopWeight > 0) histByName[String(name).toLowerCase()] = e;
    }
  }
  let seededFromHistory = 0;
  const daysWanted = Math.min(6, Math.max(2, profile.daysPerWeek || 3));
  const focused = profile.focusedMuscles || [];
  const excluded = profile.excludedMuscles || [];
  const equip = effectiveEquipment(profile);
  const blocked = blockedNames(profile);
  const rotate = profile.variety === 'Varied' ? null : profile.variety === 'Balanced' ? 1 : 0;
  const days = splitDays(profile.split, daysWanted, profile).map((d, di) => {
    // Focused muscles pick first (their slots are guaranteed before the
    // cap) and lead the session order; excluded muscles never appear.
    const ordered = [...d.muscles.filter(m => focused.includes(m)), ...d.muscles.filter(m => !focused.includes(m))];
    const dayRotate = rotate === null ? di * 2 + 1 : rotate * di;
    const picked = pickExercises(ordered, equip, profile.limitations, 5, { excluded, rotate: dayRotate, blocked });
    // A focused muscle in this day earns one extra exercise when the
    // library + equipment can supply one that isn't already in.
    for (const m of focused) {
      if (!d.muscles.includes(m) || excluded.includes(m)) continue;
      const extra = pickExercises([m], equip, profile.limitations, 99, { excluded, rotate: dayRotate, blocked })
        .find(e => !picked.some(p => p.name === e.name));
      if (extra) picked.push(extra);
    }
    const main = picked.map((e, i) => {
      const planned = toPlanned(e, profile.goal, {
        sets: (profile.setsOptions && profile.setsOptions.length) ? profile.setsOptions[i % profile.setsOptions.length] : null,
        reps: (profile.repRanges && profile.repRanges.length) ? profile.repRanges[i % profile.repRanges.length] : null,
        repStyle: profile.repStyle,
      });
      const hx = histByName[e.name.toLowerCase()];
      if (hx) {
        seededFromHistory++;
        planned.targetWeight = `${hx.lastTopWeight} lb`;
        planned.notes = `${planned.notes} From your logged history: last performed ${hx.lastDate}, top set ${hx.lastTopWeight} lb (best ever ${hx.maxWeight} lb).`;
      }
      return planned;
    });
    if (profile.warmupSets) {
      // Real ramp sets ride on the first lift as data (round 3) — the
      // server expands them into logged warm-up sets when it builds
      // the week. A note alone was the old behavior; sets are what
      // the athlete actually logs against.
      const wi = main.findIndex(e => !isBlocked(e.name, blocked));
      if (wi >= 0) main[wi] = { ...main[wi], warmupSets: warmupSetsFor(main[wi]) };
    }
    if (profile.supersets) {
      for (let i = 0; i + 1 < main.length; i += 2) {
        main[i] = { ...main[i], restSeconds: 0, notes: `${main[i].notes} Superset with ${main[i + 1].name} — go straight into it, rest after the pair.` };
        main[i + 1] = { ...main[i + 1], notes: `${main[i + 1].notes} Superset with ${main[i].name} — rest after this one.` };
      }
    }
    if (profile.dropsets && main.length) {
      const last = main[main.length - 1];
      main[main.length - 1] = { ...last, notes: `${last.notes} Final set is a dropset: drop the weight about 30% and keep repping to failure.` };
    }
    const exercises = [...main];
    if (profile.warmup) exercises.unshift({ ...WARMUP_ENTRY });
    /* Cardio finisher default (Workout Settings): every training day
     * ends with the athlete's chosen finisher when it's switched on. */
    if (profile.cardioFinisher) {
      const c = EXTRA_LIBRARY.find(e => e.name === profile.cardioFinisher);
      if (c) {
        exercises.push({
          name: c.name, muscle: 'Cardio', sets: 1, reps: `${profile.cardioMinutes || 20} min`,
          targetWeight: 'Steady effort', restSeconds: 0,
          notes: `Finisher — ${profile.cardioMinutes || 20} minutes, steady effort.`,
        });
      }
    }
    if (profile.absFinisher) exercises.push(...absFinisherEntries(profile, di));
    if (profile.stretching) exercises.push({ ...STRETCH_ENTRY });
    return { label: d.label, title: d.title, focus: d.focus, exercises };
  });
  const splitNames = days.map(d => d.title).join(' · ');
  const splitLabel = profile.split === 'Body Part Split' ? 'Bro split'
    : profile.split === 'Push, Pull, Legs, Upper, Lower' ? 'Push/Pull/Legs + Upper/Lower'
    : profile.split === 'Custom' ? 'your custom days'
    : String(profile.split || '').replace(/, /g, '/');
  const splitNote = profile.split && profile.split !== 'Auto' ? ` Built on your chosen split: ${splitLabel}.` : '';
  const accessNote = profile.equipmentAccess && profile.equipmentAccess !== 'Full gym'
    ? ` Built for your access setting — ${profile.equipmentAccess.toLowerCase()} only.` : '';
  const deloadRule = profile.deload && profile.deload !== 'None'
    ? ` Deload ${profile.deload.toLowerCase()}: in a deload week, halve your sets and drop loads about 40% — recover on purpose.`
    : '';
  const absRule = profile.absFinisher
    ? ' Abs finisher: every day ends with core work — climb each movement\'s rep range week to week, and when you top a range two sessions in a row, switch to the harder variation named in its notes.'
    : '';
  return {
    name: `${profile.goal} — ${daysWanted}-Day Starter`,
    summary: `A ${daysWanted}-day weekly split built from a built-in template, matched to your equipment.`,
    rationale: `This program came from the app's built-in starter template (the AI engine is not connected yet — it needs a model key on the server). The split, exercise picks, and starting efforts are matched to your goal, experience, equipment, and limitations, and the per-workout progression rules still adapt your next session from what you log.${splitNote}${accessNote}${seededFromHistory ? ` Starting target weights for ${seededFromHistory} exercise${seededFromHistory === 1 ? '' : 's'} come straight from your logged history — your last top set on each of those lifts.` : ''}`,
    weeklySplit: splitNames,
    progressionRule: `When you complete every set of an exercise at the top of its rep range, the next session bumps the target slightly. When you miss most sets, it holds or eases off. One good session at a time.${deloadRule}${absRule}`,
    days,
  };
}

/* ---------- fallback: rule-based adaptation ---------- */

function parseWeightNum(s) {
  const m = String(s || '').match(/([\d.]+)/);
  return m ? parseFloat(m[1]) : null;
}
function repTop(reps) {
  const parts = String(reps || '').split('-').map(x => parseInt(x, 10)).filter(Number.isFinite);
  return parts.length ? parts[parts.length - 1] : null;
}

function ruleAdaptation({ completedWorkout, perfText, nextPlanned, profile }) {
  // Index the completed session's per-exercise performance from the
  // logged structure the server passes in `perfByExercise`.
  const perf = completedWorkout.perfByExercise || {};
  const changes = [];
  const nextExercises = nextPlanned.map(ex => {
    const p = perf[ex.name];
    if (!p || !p.totalSets) return ex;
    const w = parseWeightNum(ex.targetWeight);
    if (w === null) return ex;
    const top = repTop(ex.reps);
    const beatAll = p.doneSets === p.totalSets && top !== null && p.minReps !== null && p.minReps >= top;
    const missedMost = p.doneSets < Math.ceil(p.totalSets / 2);
    if (beatAll) {
      const bumped = Math.round((w + paceStepFor(ex, profile && profile.progressionPace, w)) * 10) / 10;
      changes.push({ exercise: ex.name, change: `Target up to ${bumped} lb`, reason: 'You hit every set at the top of the rep range last time.' });
      return { ...ex, targetWeight: `${bumped} lb` };
    }
    if (missedMost) {
      const eased = Math.round(w * 0.9 * 10) / 10;
      changes.push({ exercise: ex.name, change: `Target eased to ${eased} lb`, reason: 'Most sets were missed last time — a small step back builds momentum.' });
      return { ...ex, targetWeight: `${eased} lb` };
    }
    return ex;
  });
  const explanation = changes.length
    ? `Built-in progression rules adjusted your next session (the AI coach isn't connected yet, so no AI was involved): ${changes.map(c => `${c.exercise} — ${c.change.toLowerCase()}`).join('; ')}.`
    : 'Built-in progression rules checked your last session (the AI coach isn\'t connected yet, so no AI was involved): nothing earned a bump or an ease-off, so your next session stands as planned.';
  return { explanation, changes, nextExercises };
}

/* The progression rule as a pure function of one exercise's last
 * logged performance — the same bump/ease/hold math ruleAdaptation
 * applies. The server uses it to seed every newly built week's
 * target weights from actuals, so a completed workout changes the
 * NEXT time that day comes around (not just the next day in line).
 * Returns a "NNN lb" string, or null when there is no usable
 * history for the exercise. */
/* Progression pace (Workout Settings) — the step added to a target
 * after a session where every set was done at the top of the range.
 * Lower-body lifts step bigger than upper-body ones. "Standard" is
 * the app's original rule exactly (so a 95 lb bench still goes to
 * 97.5); Conservative flattens it; Aggressive raises it. The full
 * mapping is documented in BUILD-NOTES.md (round 3). */
const LOWER_BODY_MUSCLES = ['Quads', 'Hamstrings', 'Glutes', 'Calves'];
function paceStepFor(ex, pace, w) {
  const lower = LOWER_BODY_MUSCLES.includes(ex && ex.muscle);
  if (pace === 'Conservative') return lower ? 5 : 2.5;
  if (pace === 'Aggressive') return lower ? (w >= 200 ? 15 : 10) : (w >= 100 ? 7.5 : 5);
  return lower ? (w >= 200 ? 10 : 5) : (w >= 100 ? 5 : 2.5); // Standard
}

function progressedTargetFor(ex, hist, pace) {
  if (!hist || !(hist.lastTopWeight > 0)) return null;
  const w = hist.lastTopWeight;
  const lastSets = Array.isArray(hist.lastSets) ? hist.lastSets : [];
  const total = Number.isInteger(hist.lastTotalSets) ? hist.lastTotalSets : lastSets.length;
  const done = Number.isInteger(hist.lastDoneSets) ? hist.lastDoneSets : lastSets.length;
  const minReps = typeof hist.lastMinReps === 'number'
    ? hist.lastMinReps
    : (lastSets.length ? Math.min(...lastSets.map(s => (typeof s.reps === 'number' ? s.reps : 0))) : null);
  const top = repTop(ex && ex.reps);
  if (total > 0 && done === total && top !== null && minReps !== null && minReps >= top) {
    return `${Math.round((w + paceStepFor(ex, pace, w)) * 10) / 10} lb`;
  }
  if (total > 0 && done < Math.ceil(total / 2)) {
    return `${Math.round(w * 0.9 * 10) / 10} lb`;
  }
  return `${w} lb`;
}

/* ---------- fallback: library substitutions ---------- */

function librarySubstitutions({ exerciseName, muscle, equipment, limitations, excludedMuscles, blockedExercises }) {
  const excluded = excludedMuscles || [];
  const blocked = new Set((blockedExercises || []).map(n => String(n).toLowerCase()));
  const alts = LIBRARY
    .filter(e => e.muscle === muscle && e.name !== exerciseName && !excluded.includes(e.muscle) && equipmentOk(e, equipment) && !avoidByLimitation(e, limitations) && !blocked.has(e.name.toLowerCase()))
    .slice(0, 3)
    .map(e => ({
      name: e.name,
      muscle: e.muscle,
      why: `Works the same muscle (${e.muscle}) and fits the equipment you have.`,
      sets: e.sets,
      reps: e.reps,
      cue: e.cue,
    }));
  return alts;
}

/* ---------- public interface ---------- */

const PROGRAM_SHAPE = `{ "name": string, "summary": string, "rationale": string, "weeklySplit": string, "progressionRule": string, "days": [{ "label": string, "title": string, "focus": string, "exercises": [{ "name": string, "muscle": string, "sets": number, "reps": string, "targetWeight": string, "restSeconds": number, "notes": string }] }] }`;
const ADAPT_SHAPE = `{ "explanation": string, "changes": [{ "exercise": string, "change": string, "reason": string }], "nextExercises": [{ "name": string, "muscle": string, "sets": number, "reps": string, "targetWeight": string, "restSeconds": number, "notes": string }] }`;
const COACH_SHAPE = `{ "reply": string, "actionType": "none" | "adjust_today" | "substitute", "updatedExercises": [{ "name": string, "muscle": string, "sets": number, "reps": string, "targetWeight": string, "restSeconds": number, "notes": string }], "edit": null | { "kind": "replace_all", "matchName": string, "stem": string } | { "kind": "add_exercise", "exercise": { "name": string, "muscle": string, "sets": number, "reps": string, "targetWeight": string, "restSeconds": number, "notes": string }, "where": "finisher" } | { "kind": "remove_exercise", "matchName": string } }`;

/* A coach-proposed program edit, checked before the server trusts
 * it. Anything malformed becomes null — a bad edit must degrade to
 * conversation, never to a corrupt program. The server runs its own
 * identical validation; this one keeps coachReply's contract clean. */
function sanitizeCoachEdit(edit) {
  if (!edit || typeof edit !== 'object') return null;
  const str = (v, max) => (typeof v === 'string' && v.trim().length >= 1 && v.length <= max ? v.trim() : null);
  if (edit.kind === 'replace_all') {
    const matchName = str(edit.matchName, 30);
    const stem = str(edit.stem, 40);
    return matchName && stem ? { kind: 'replace_all', matchName, stem } : null;
  }
  if (edit.kind === 'remove_exercise') {
    const matchName = str(edit.matchName, 30);
    return matchName ? { kind: 'remove_exercise', matchName } : null;
  }
  if (edit.kind === 'add_exercise') {
    const e = edit.exercise || {};
    const name = str(e.name, 60);
    const muscle = str(e.muscle, 30);
    if (!name || !muscle) return null;
    return {
      kind: 'add_exercise', where: 'finisher',
      exercise: {
        name, muscle,
        sets: Number.isInteger(e.sets) ? Math.min(10, Math.max(1, e.sets)) : 1,
        reps: str(e.reps, 30) || '20 min',
        targetWeight: str(e.targetWeight, 40) || 'Steady effort',
        restSeconds: Number.isFinite(e.restSeconds) ? Math.min(600, Math.max(0, e.restSeconds)) : 0,
        notes: str(e.notes, 300) || '',
      },
    };
  }
  return null;
}
const SUB_SHAPE = `{ "alternatives": [{ "name": string, "muscle": string, "why": string, "sets": number, "reps": string, "cue": string }] }`;

/* The athlete's saved training settings (Settings screen), spelled out
 * for the model. Every line is a real instruction the program must
 * honor — these are the same fields the fallback generator applies. */
function settingsBlock(profile) {
  const sets = (profile.setsOptions && profile.setsOptions.length) ? profile.setsOptions.join(', ') : null;
  const reps = (profile.repRanges && profile.repRanges.length) ? profile.repRanges.join(', ') : null;
  const structure = [
    profile.warmup ? 'start every day with a 5-minute warm-up entry' : '',
    profile.stretching ? 'end every day with a 5-minute stretching entry' : '',
    profile.supersets ? 'pair exercises into supersets where sensible and say so in the notes' : '',
    profile.dropsets ? 'make the final set of the last exercise each day a dropset and say so in the notes' : '',
    profile.warmupSets ? 'note 2 ramp-up warm-up sets before the first work set of the first lift each day' : '',
  ].filter(Boolean).join('; ');
  const splitLine = profile.split === 'Custom'
    ? `Custom — the athlete's own split, days in this order: ${profile.splitCustom || 'not specified'}`
    : profile.split && profile.split !== 'Auto' ? profile.split : "coach's choice — pick the split that fits the days per week";
  return [
    `- Split: ${splitLine}`,
    `- Variety: ${profile.variety || 'Consistent'} (Consistent = repeat the same proven exercises week to week; Varied = rotate exercises more)`,
    `- Sets per exercise: ${sets ? `use only these set counts: ${sets}` : "coach's choice"}`,
    `- Rep ranges: ${reps ? `use only these ranges: ${reps}` : "coach's choice"}`,
    `- Rep style: ${profile.repStyle || 'Standard'}${profile.repStyle === 'To failure' ? ' (final set of each exercise to technical failure — note it)' : profile.repStyle === 'Tempo' ? ' (slow 3-second lowering — note it)' : ''}`,
    `- Deload: ${profile.deload || 'None'}${profile.deload && profile.deload !== 'None' ? ' — state the deload cadence in the progression rule' : ''}`,
    `- Focused muscles (bias extra volume toward these, program them first in their sessions): ${(profile.focusedMuscles || []).join(', ') || 'none'}`,
    `- Excluded muscles (program NOTHING for these): ${(profile.excludedMuscles || []).join(', ') || 'none'}`,
    profile.equipmentAccess && profile.equipmentAccess !== 'Full gym' ? `- Equipment access: ${profile.equipmentAccess} — program ONLY exercises that fit that access` : '',
    (profile.blockedExercises && profile.blockedExercises.length) ? `- NEVER program these exercises (the athlete's blocklist): ${profile.blockedExercises.join(', ')}` : '',
    profile.cardioFinisher ? `- End every training day with a cardio finisher: ${profile.cardioFinisher} for ${profile.cardioMinutes || 20} minutes` : '',
    profile.absFinisher ? '- End every training day with an abs finisher: 3 core movements (rotate Dead Bug, Plank, Cable Woodchopper, Hanging Knee Raise as equipment allows), 2 sets each, and in each one\'s notes name the harder variation the athlete progresses to over the coming weeks' : '',
    profile.units === 'kg' ? '- The athlete logs in kilograms: express every target weight in kg' : '',
    structure ? `- Structure: ${structure}` : '',
  ].filter(Boolean).join('\n');
}

/* A model JSON of the wrong shape (days with no exercises, or
 * exercises with no numeric set count) used to pass normalizeProgram
 * and throw inside installProgram, which killed the Node process.
 * That is a fallback case, never a program we install. */
function programUsable(program) {
  if (!program || !Array.isArray(program.days) || !program.days.length) return false;
  return program.days.every(d => {
    if (!d || !Array.isArray(d.exercises) || !d.exercises.length) return false;
    return d.exercises.every(e => e
      && typeof e.name === 'string' && e.name.trim()
      && typeof e.muscle === 'string'
      && Number.isFinite(Number(e.sets)) && Number(e.sets) >= 1
      && typeof e.reps === 'string' && e.reps
      && typeof e.targetWeight === 'string');
  });
}

async function generateProgram(profile, opts = {}) {
  if (!provider()) return { source: 'fallback', program: templateProgram(profile, opts.history || null) };
  const steer = opts.steer ? `\n- Athlete's request for this rebuild: ${opts.steer}` : '';
  const history = opts.historyText ? `\n\nLOGGED PERFORMANCE — the most recent sessions in brief, then the athlete's per-exercise history (last performance + best ever) and PR list. Set starting target weights from the athlete's actual last performance on each exercise, not generic numbers.\n${opts.historyText}` : '';
  /* When the athlete picked a split, the day structure is not the
   * model's to invent: exact titles, exact order, stated up front. */
  const plan = splitDayPlan(profile);
  const structure = plan
    ? `\n\nDAY STRUCTURE — NON-NEGOTIABLE. The athlete chose this split. Build exactly ${plan.length} days with exactly these titles, in this order:\n${plan.map((d, i) => `${i + 1}. "${d.title}" — ${d.focus}`).join('\n')}\nProgram each day ONLY for its named focus. weeklySplit must read exactly: "${plan.map(d => d.title).join(' · ')}".`
    : '';
  const prompt = opts.regenerate
    ? `You are an expert strength coach rebuilding a training program.

ATHLETE
- Goal: ${profile.goal}
- Experience: ${profile.experience}
- Days per week: ${profile.daysPerWeek}
- Equipment: ${equipmentLine(profile)}
- Limitations: ${profile.limitations || 'None'}
- Session length: about ${profile.sessionMinutes} minutes${steer}${history}

TRAINING SETTINGS — honor all of these:
${settingsBlock(profile)}${structure}

Build exactly ${profile.daysPerWeek} days, 4-7 exercises each, using only the available equipment and respecting limitations. Use the logged performance to set realistic starting target weights/efforts. Explain in the rationale what changed versus a generic program and why.`
    : `You are an expert strength coach building a training program for one person.

ONBOARDING
- Primary goal: ${profile.goal}
- Experience level: ${profile.experience}
- Training days per week: ${profile.daysPerWeek}
- Available equipment: ${equipmentLine(profile)}
- Injuries / limitations / things to avoid: ${profile.limitations || 'None reported'}
- Session length available: about ${profile.sessionMinutes} minutes

TRAINING SETTINGS — honor all of these:
${settingsBlock(profile)}${history}${structure}

Build a complete weekly program with exactly ${profile.daysPerWeek} training days. For each day give 4-7 exercises that only use the available equipment and respect every limitation. Sets should be 2-5 per exercise. Reps as a range like "8-10" or a single scheme like "5". Target weights: give a concrete starting suggestion the lifter can act on (a weight if the equipment implies one, otherwise an effort cue like "RPE 7 — leaves 3 reps in reserve"). Rest seconds 45-180 based on the lift. Notes: one short form cue per exercise. The rationale must briefly explain why this split and exercise selection fits THIS goal, experience, equipment, and limitations.`;
  try {
    let program = await completeJson(prompt, PROGRAM_SHAPE, AI_GEN_TIMEOUT_MS);
    if (plan && !structureMatches(program, plan)) {
      /* One corrective retry with the structure spelled out again —
       * then the normalizer enforces it regardless. */
      try {
        program = await completeJson(
          `${prompt}\n\nIMPORTANT CORRECTION: a previous draft ignored the required day structure. The days MUST be exactly these, in this order: ${plan.map(d => `"${d.title}"`).join(', ')}. Rebuild the full program with exactly those day titles.`,
          PROGRAM_SHAPE, AI_GEN_TIMEOUT_MS);
      } catch { /* keep the first draft; the normalizer still enforces the split */ }
    }
    const normalized = normalizeProgram(program, profile, opts.history || null);
    if (!programUsable(normalized)) {
      return { source: 'fallback', program: templateProgram(profile, opts.history || null) };
    }
    return { source: 'ai', program: normalized };
  } catch {
    /* A slow or failing model must never dead-end the athlete's tap:
     * the built-in generator (seeded from their logged history) is
     * instant and honestly labeled, in its rationale and its source. */
    return { source: 'fallback', program: templateProgram(profile, opts.history || null) };
  }
}

async function adaptNextSession(input) {
  if (!provider()) return { source: 'fallback', adaptation: ruleAdaptation(input) };
  const { profile, completedWorkout, perfText, nextWorkout, nextPlanned } = input;
  const prompt = `You are an expert strength coach adapting the NEXT session based on what the athlete actually did.

ATHLETE: goal ${profile?.goal ?? 'general fitness'}, experience ${profile?.experience ?? 'intermediate'}, limitations: ${profile?.limitations || 'none'}, focused muscles: ${(profile?.focusedMuscles || []).join(', ') || 'none'}, excluded muscles (never program these): ${(profile?.excludedMuscles || []).join(', ') || 'none'}, blocked exercises (never program these): ${(profile?.blockedExercises || []).join(', ') || 'none'}.

JUST COMPLETED — "${completedWorkout.title}" (${completedWorkout.focus})
${perfText}

NEXT SESSION AS CURRENTLY PLANNED — "${nextWorkout.title}" (${nextWorkout.focus})
${nextPlanned.map(e => `${e.name}: ${e.sets} sets × ${e.reps} @ ${e.targetWeight}, rest ${e.restSeconds}s — ${e.notes}`).join('\n')}

Adapt the next session: if the athlete beat targets (all sets done at/above target reps), progress the related lifts sensibly (small weight jump or extra reps). If they missed targets or skipped sets, hold or slightly reduce and say so plainly — no guilt-tripping. Keep the same session structure and exercise count unless a miss clearly calls for a swap; respect the limitations. Return the FULL updated exercise list for the next session, plus a short honest explanation and the per-exercise changes with reasons.`;
  try {
    const adaptation = await completeJson(prompt, ADAPT_SHAPE, AI_CALL_TIMEOUT_MS);
    /* A model answer that drops or replaces most of the planned
     * session is worse than the rules — validate before trusting it:
     * the full list must come back, covering at least half of the
     * planned exercises by name. Blocked exercises are stripped
     * first: the athlete's never-program list outranks the model. */
    const plannedNames = new Set((nextPlanned || []).map(e => e.name));
    const rawList = adaptation && Array.isArray(adaptation.nextExercises) ? adaptation.nextExercises : [];
    const blockedAdapt = blockedNames(profile);
    const list = blockedAdapt.size ? rawList.filter(e => !isBlocked(e.name, blockedAdapt)) : rawList;
    const covered = list.filter(e => plannedNames.has(e.name)).length;
    if (!list.length || covered < Math.ceil(plannedNames.size / 2)) {
      return { source: 'fallback', adaptation: ruleAdaptation(input) };
    }
    return { source: 'ai', adaptation: { ...adaptation, nextExercises: list } };
  } catch {
    /* Timeout or provider error: the progression rules still adapt
     * the session, so finishing a workout never hangs or loses the
     * update because the model was slow. */
    return { source: 'fallback', adaptation: ruleAdaptation(input) };
  }
}

async function coachReply(input) {
  if (!provider()) {
    return {
      source: 'fallback',
      reply: 'The AI coach isn\'t connected in this copy of the app yet — it needs a model key on the server, and until then I can\'t actually coach, swap exercises, or adjust your day. Your message is saved here. Everything else — your program, logging, and the rest timer — works without it.',
      actionType: 'none',
      updatedExercises: [],
      edit: null,
    };
  }
  const { profile, program, target, targetDesc, recentDoneText, convoText, historyDigestText, nutritionText } = input;
  const prompt = `You are the athlete's personal AI coach inside their workout and meal-prep app. Be direct, knowledgeable, and brief — a few short paragraphs max, plain everyday language, no hype. Coach training AND food together.

ATHLETE: training goal ${profile?.goal ?? '—'}, nutrition goal body recomposition (lose fat and build muscle, high protein), experience ${profile?.experience ?? '—'}, equipment ${((profile && profile.equipment) || []).join(', ') || 'full gym'}, limitations: ${profile?.limitations || 'none reported'}.
SETTINGS: ${profile ? `split ${profile.split || 'Auto'}, trains ${profile.daysPerWeek ?? '—'}x/week for about ${profile.sessionMinutes ?? '—'} min, variety ${profile.variety || 'Consistent'}, sets per exercise ${(profile.setsOptions && profile.setsOptions.length) ? profile.setsOptions.join('/') : "coach's choice"}, rep ranges ${(profile.repRanges && profile.repRanges.length) ? profile.repRanges.join(', ') : "coach's choice"}, rep style ${profile.repStyle || 'Standard'}, deload ${profile.deload || 'None'}, focused muscles: ${(profile.focusedMuscles || []).join(', ') || 'none'}, excluded muscles: ${(profile.excludedMuscles || []).join(', ') || 'none'}, warmup ${profile.warmup ? 'on' : 'off'}, stretching ${profile.stretching ? 'on' : 'off'}, supersets ${profile.supersets ? 'on' : 'off'}, dropsets ${profile.dropsets ? 'on' : 'off'}, warmup sets ${profile.warmupSets ? 'on' : 'off'}, units ${profile.units || 'lb'}, progression pace ${profile.progressionPace || 'Standard'}, cardio finisher ${profile.cardioFinisher ? `${profile.cardioFinisher} ${profile.cardioMinutes || 20} min` : 'off'}, abs finisher ${profile.absFinisher ? 'on — 3 core movements end every workout' : 'off'}, blocked exercises: ${(profile.blockedExercises || []).join(', ') || 'none'}` : 'none saved yet'}.
PROGRAM: ${program ? `${program.name} — ${program.weeklySplit}. Why it's built this way: ${program.rationale}` : 'none yet'}
NEXT WORKOUT: ${targetDesc}
RECENT COMPLETED WORKOUTS: ${recentDoneText || 'none yet'}
${historyDigestText ? `FULL PER-EXERCISE HISTORY — every exercise the athlete has ever logged (sessions · last performance · best ever). Use it when they ask what they did on a lift, what their best is, or what weight to use:\n${historyDigestText}` : ''}
${nutritionText ? `NUTRITION — today's calories and protein, the meal prep plan, and what they already ate. Use this whenever they ask about food, protein, hunger, meal prep, or how training and eating fit together:\n${nutritionText}` : 'NUTRITION: no food log yet today.'}
CONVERSATION SO FAR
${convoText}

RULES
- BLOCKLIST — the athlete has blocked these exercises: ${(profile?.blockedExercises || []).join(', ') || 'none'}. Never program, suggest, or add any of them. If the athlete asks for one by name, decline in plain words and offer the closest allowed alternative instead.
- ABS — the app has an Abs finisher training setting. If the athlete asks for abs or core work and the setting is OFF, tell them plainly: turn on "Abs finisher" in Settings and the app rebuilds their week with 3 core movements at the end of every workout, progressing over the weeks — do not bolt a one-off ab day onto the program with adjust_today instead. If it is ON, it is already at the end of every workout — point them at today's finisher movements and how the progression works.
- If the athlete only asks a question (why an exercise, how progression works, form, etc.), answer it and set actionType "none" with an empty updatedExercises list and edit null.
- PROGRAM EDITS — if they ask to change the program itself, everywhere and from now on, the app applies it immediately (no Apply tap). Return the structured edit and set actionType "none" with an empty updatedExercises list:
  - Remove/replace a whole class of exercises across the whole program (e.g. "remove all barbell exercises and replace them with smith machine exercises", "no more dumbbell work — use cables"): edit { "kind": "replace_all", "matchName": the equipment word in the current exercise names, lower case (e.g. "barbell"), "stem": the replacement name stem (e.g. "Smith Machine") }. "Barbell Bench Press" becomes "Smith Machine Bench Press" — sets, reps, and target weights carry over.
  - Remove a class of exercises without a replacement: edit { "kind": "remove_exercise", "matchName": "barbell" }.
  - Add the same thing to every workout (e.g. "add 20 minutes on the treadmill at 10 incline"): edit { "kind": "add_exercise", "where": "finisher", "exercise": { "name": "Treadmill", "muscle": "Cardio", "sets": 1, "reps": "20 min", "targetWeight": "Incline 10", "restSeconds": 0, "notes": "Finisher — 20 minutes at incline 10." } }.
  In reply for a program edit: confirm briefly what you asked the app to do, in their words — the app itself appends the exact factual result (how many exercises/days/workouts changed) under your message, so never invent counts or claim a change the edit does not cover.
- If they report soreness, pain, or an injury, OR missing equipment, OR ask to swap/replace something in the next workout only: set actionType "adjust_today" (or "substitute" for a straight exercise swap), edit null, and return the FULL updated exercise list for the next workout in updatedExercises — same session length, sensible replacements that respect their equipment and limitations, loads adjusted down where soreness/injury calls for it. In reply, say plainly what you changed and why, and note the change only takes effect when they tap Apply.
- Never diagnose an injury. If pain sounds serious (sharp, joint, radiating, numbness), tell them to stop and see a professional, and still offer the gentler adjusted session.
- FOOD — if they ask what to eat, whether they hit protein, or how meals fit around training, answer from TODAY's log, remaining protein, and the meal plan. Suggest a meal or grab-and-go option from the plan when it fits. Do not invent foods that are not in the plan unless they asked for a swap idea. Keep it practical for a phone user who meal-preps.
- For updatedExercises entries use fields: name, muscle, sets (number), reps (string), targetWeight (string), restSeconds (number), notes (short cue).`;
  const result = await completeJson(prompt, COACH_SHAPE);
  /* The blocklist outranks the model here too: a suggestion carrying
   * a blocked exercise loses it (an emptied suggestion degrades to
   * conversation), and a structured add of a blocked exercise is
   * dropped before the server ever sees it. */
  const blockedCoach = blockedNames(profile);
  let updated = Array.isArray(result.updatedExercises) ? result.updatedExercises : [];
  if (blockedCoach.size) updated = updated.filter(e => !isBlocked(e.name, blockedCoach));
  let actionType = ['none', 'adjust_today', 'substitute'].includes(result.actionType) ? result.actionType : 'none';
  if (blockedCoach.size && actionType !== 'none' && !updated.length) actionType = 'none';
  let edit = sanitizeCoachEdit(result.edit);
  if (edit && edit.kind === 'add_exercise' && isBlocked(edit.exercise.name, blockedCoach)) edit = null;
  return {
    source: 'ai',
    reply: typeof result.reply === 'string' ? result.reply : '',
    actionType,
    updatedExercises: updated,
    edit,
  };
}

/* ---------- next-set weight: the coach fills the next box ---------- */

/* The fallback rule for the next set's weight, as a pure function
 * (pounds in, pounds out — storage is always lb): target reps met
 * or beaten -> a step up (+5 upper-body, +10 lower-body); reps fell
 * short -> the same weight again. No usable weight or no readable
 * target -> null (the caller leaves the box as it was). */
function nextSetFallbackWeight({ weight, reps, targetReps, muscle }) {
  const w = Number(weight);
  if (!Number.isFinite(w) || !(w > 0)) return null;
  const top = repTop(targetReps);
  const r = Number(reps);
  if (top === null || !Number.isFinite(r)) return Math.round(w * 10) / 10;
  if (r >= top) return Math.round((w + (LOWER_BODY_MUSCLES.includes(muscle) ? 10 : 5)) * 10) / 10;
  return Math.round(w * 10) / 10;
}

const NEXT_SET_SHAPE = `{ "weight": number }`;
const AI_NEXT_SET_TIMEOUT_MS = Number(process.env.AI_NEXT_SET_TIMEOUT_MS) || 12000;

/* Pick the weight for the NEXT set of the exercise the athlete just
 * logged. The model sees the set just done (weight x reps vs the
 * target), the earlier sets today, and the exercise's recent history
 * (last session's sets, best ever). Its answer is sanity-banded
 * against the set just logged and rounded to the nearest 2.5 lb;
 * anything off — no key, slow, error, implausible — lands on the
 * built-in rule above, tagged source "fallback". The client never
 * blocks on this: it pre-fills the rule's answer instantly and swaps
 * in the coach's pick only if it arrives while the box is untouched. */
async function suggestNextSetWeight(input) {
  const {
    exerciseName, muscle, justWeight, justReps, targetReps,
    todaySets = [], history = null,
  } = input;
  const fb = () => ({
    source: 'fallback',
    weight: nextSetFallbackWeight({ weight: justWeight, reps: justReps, targetReps, muscle }),
  });
  if (!provider()) return fb();
  const todayText = todaySets.length
    ? todaySets.map((s, i) => `set ${i + 1}: ${s.weight} lb x ${s.reps}`).join('; ')
    : 'the set just logged is the first set today';
  const histText = history && history.sessions
    ? `Last session (${history.lastDate || 'unknown date'}): ${(history.lastSets || []).map(s => `${s.weight} lb x ${s.reps}`).join('; ') || 'no sets recorded'}; top weight ${history.lastTopWeight} lb; best ever ${history.maxWeight} lb over ${history.sessions} session(s).`
    : 'No logged history for this exercise yet.';
  const prompt = `You are the athlete's strength coach inside their workout app. They just logged a set — pick the weight (in pounds) for their NEXT set of the same exercise.

Exercise: ${exerciseName} (${muscle || 'general'})
Set just logged: ${justWeight} lb x ${justReps} reps (the set's target was ${targetReps} reps)
Earlier sets today: ${todayText}
Recent history: ${histText}

Rules: small steps only (2.5-10 lb). Beating the target reps can earn a small increase; falling short means hold the weight or drop it slightly; fatigue is real — a later set usually holds or drops a touch rather than climbing. Answer with the weight for the next set only.`;
  try {
    const out = await completeJson(prompt, NEXT_SET_SHAPE, AI_NEXT_SET_TIMEOUT_MS);
    const w = Number(out && out.weight);
    if (!Number.isFinite(w) || !(w > 0)) return fb();
    /* Sanity band around the set just logged: a pick outside it is
     * the model misreading the situation, and the rule knows better. */
    if (w < justWeight * 0.5 || w > justWeight * 1.5 + 25) return fb();
    return { source: 'ai', weight: Math.round(w / 2.5) * 2.5 };
  } catch {
    return fb();
  }
}

const MEAL_PLAN_SHAPE = `{ "mains": [{ "id": string, "name": string, "servings": number, "calories": number, "protein": number, "carbs": number, "fat": number, "notes": string, "ingredients": [{ "name": string, "qty": string, "section": "Protein"|"Produce"|"Pantry"|"Dairy & Grab-and-Go" }] }], "grabAndGo": [{ "id": string, "name": string, "servings": number, "calories": number, "protein": number, "carbs": number, "fat": number, "notes": string, "ingredients": [{ "name": string, "qty": string, "section": string }] }] }`;

async function generateMealPlan(input) {
  const nutrition = require('./nutrition');
  const weekStart = input && input.weekStart;
  const fallback = { source: 'fallback', plan: nutrition.defaultMealPlan(weekStart) };
  if (!provider()) return fallback;
  const t = (input && input.targets) || nutrition.DEFAULT_TARGETS;
  const prompt = `You are a practical meal-prep coach. Build one easy week of food for body recomposition: lose fat and build muscle, high protein.

Daily targets: about ${t.calories} calories, ${t.protein}g protein, ${t.carbs}g carbs, ${t.fat}g fat.
Style: 2 or 3 simple batch-prep mains the person can cook once, plus 4 or 5 grab-and-go high-protein options. Everyday grocery-store food. Short names. No fancy techniques.

Each main is one serving's calories and macros, plus how many servings to cook. Each grab-and-go item is one serving. Ingredients must use store sections exactly: Protein, Produce, Pantry, Dairy & Grab-and-Go.
Give each meal a short id in kebab-case.`;
  try {
    const raw = await completeJson(prompt, MEAL_PLAN_SHAPE, AI_CALL_TIMEOUT_MS);
    const plan = nutrition.sanitizeMealPlan(raw, weekStart, 'ai');
    if (!plan || plan.source !== 'ai' || plan.mains.length < 2) return fallback;
    return { source: 'ai', plan };
  } catch {
    return fallback;
  }
}

async function substitutions(input) {
  if (!provider()) return { source: 'fallback', alternatives: librarySubstitutions(input) };
  const prompt = `An athlete needs substitutes for "${input.exerciseName}"${input.muscle ? ` (targets: ${input.muscle})` : ''}. Reason: ${input.reason}.
Their available equipment: ${(input.equipment || []).join(', ') || 'full gym'}. Limitations: ${input.limitations || 'none'}. Excluded muscles (never suggest these): ${(input.excludedMuscles || []).join(', ') || 'none'}. Blocked exercises (never suggest these): ${(input.blockedExercises || []).join(', ') || 'none'}. Experience: ${input.experience ?? 'intermediate'}.
Give exactly 3 alternatives that hit the same muscles, only use their equipment, and respect their limitations. For each: why it works as a replacement, sets, a reps range, and one short form cue.`;
  const result = await completeJson(prompt, SUB_SHAPE);
  const blockedSub = new Set(((input && input.blockedExercises) || []).map(n => String(n).toLowerCase()));
  const alternatives = (result.alternatives || []).filter(a => !blockedSub.has(String((a && a.name) || '').toLowerCase()));
  return { source: 'ai', alternatives };
}

module.exports = { aiStatus, generateProgram, adaptNextSession, coachReply, substitutions, suggestNextSetWeight, nextSetFallbackWeight, generateMealPlan, LIBRARY, EXTRA_LIBRARY, progressedTargetFor, splitDayPlan, sanitizeCoachEdit, warmupSetsFor, paceStepFor, effectiveEquipment, equipmentLine, blockedNames, isBlocked, enforceSettingsOnDays, absFinisherEntries, ABS_POOL };
