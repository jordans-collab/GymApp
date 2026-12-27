'use strict';
/*
 * nutrition.js — meal prep, macros, and the grocery list.
 *
 * Built-in defaults always work with no model key. Targets are
 * body-recomp (lose fat, build muscle, high protein). When a logged
 * body weight exists and the athlete has not typed their own targets,
 * calories and macros are scaled from that weight.
 */

const SECTIONS = ['Protein', 'Produce', 'Pantry', 'Dairy & Grab-and-Go'];

const DEFAULT_TARGETS = {
  calories: 2200,
  protein: 180,
  carbs: 200,
  fat: 70,
  source: 'default',
  bodyWeightLb: null,
};

function round1(n) {
  return Math.round(Number(n) * 10) / 10;
}
function clampInt(n, min, max, fallback) {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}
function cleanName(s, max = 80) {
  if (typeof s !== 'string') return '';
  return s.trim().replace(/\s+/g, ' ').slice(0, max);
}
function cleanSection(s) {
  return SECTIONS.includes(s) ? s : 'Pantry';
}

/* High-protein recomp defaults from body weight (lb).
 * Calories sit a little under a rough maintenance guess so fat can
 * come off while protein stays high enough to hold muscle. */
function targetsFromWeight(lb) {
  const w = Number(lb);
  if (!Number.isFinite(w) || w < 80 || w > 500) {
    return { ...DEFAULT_TARGETS };
  }
  const protein = clampInt(w * 1.0, 120, 280, 180);
  const fat = clampInt(w * 0.3, 40, 120, 70);
  const calories = clampInt(w * 13, 1600, 3600, 2200);
  const carbs = clampInt((calories - protein * 4 - fat * 9) / 4, 80, 450, 200);
  return {
    calories, protein, carbs, fat,
    source: 'weight',
    bodyWeightLb: round1(w),
  };
}

function sanitizeTargets(raw, fallback) {
  const base = fallback || DEFAULT_TARGETS;
  if (!raw || typeof raw !== 'object') return { ...base };
  return {
    calories: clampInt(raw.calories, 1200, 5000, base.calories),
    protein: clampInt(raw.protein, 60, 400, base.protein),
    carbs: clampInt(raw.carbs, 20, 700, base.carbs),
    fat: clampInt(raw.fat, 20, 250, base.fat),
    source: raw.source === 'manual' || raw.source === 'weight' || raw.source === 'default' ? raw.source : base.source,
    bodyWeightLb: Number.isFinite(Number(raw.bodyWeightLb)) ? round1(raw.bodyWeightLb) : (base.bodyWeightLb ?? null),
  };
}

function latestBodyWeightLb(store) {
  const rows = Array.isArray(store && store.workouts) ? store.workouts : [];
  let best = null;
  let bestKey = '';
  for (const w of rows) {
    const n = Number(w && w.bodyWeight);
    if (!Number.isFinite(n) || n < 30) continue;
    const key = String(w.completedAt || w.scheduledFor || w.createdAt || '') + String(w.id || 0).padStart(8, '0');
    if (!best || key > bestKey) { best = n; bestKey = key; }
  }
  return best;
}

function mondayOf(ymd) {
  const [y, m, d] = String(ymd || '').split('-').map(Number);
  if (!y || !m || !d) return ymd;
  const dt = new Date(Date.UTC(y, m - 1, d, 12));
  const day = dt.getUTCDay(); // 0 Sun
  const diff = day === 0 ? -6 : 1 - day;
  dt.setUTCDate(dt.getUTCDate() + diff);
  return dt.toISOString().slice(0, 10);
}

function addDays(ymd, n) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n, 12));
  return dt.toISOString().slice(0, 10);
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function ing(name, qty, section) {
  return { name, qty, section };
}

/* Built-in week: 3 simple batch mains + grab-and-go high-protein
 * options. Macros are per serving / per item, rounded for easy logging. */
function defaultMeals() {
  const mains = [
    {
      id: 'chicken-rice-bowls',
      kind: 'main',
      name: 'Chicken rice bowls',
      servings: 6,
      calories: 520, protein: 48, carbs: 52, fat: 12,
      notes: 'Cook once, eat for lunch or dinner. Reheat a bowl and add salsa if you want.',
      ingredients: [
        ing('Chicken breast', '2.5 lb', 'Protein'),
        ing('Rice', '2 cups dry', 'Pantry'),
        ing('Broccoli', '2 heads', 'Produce'),
        ing('Olive oil', '2 tbsp', 'Pantry'),
        ing('Salsa', '1 jar', 'Pantry'),
      ],
    },
    {
      id: 'turkey-chili',
      kind: 'main',
      name: 'Turkey chili',
      servings: 6,
      calories: 440, protein: 42, carbs: 38, fat: 12,
      notes: 'One pot. Portion into containers. Freezes well.',
      ingredients: [
        ing('Ground turkey', '2 lb', 'Protein'),
        ing('Black beans', '2 cans', 'Pantry'),
        ing('Diced tomatoes', '2 cans', 'Pantry'),
        ing('Onion', '1 large', 'Produce'),
        ing('Bell pepper', '2', 'Produce'),
        ing('Chili seasoning', '1 packet', 'Pantry'),
      ],
    },
    {
      id: 'salmon-potato-tray',
      kind: 'main',
      name: 'Salmon potato tray',
      servings: 4,
      calories: 510, protein: 40, carbs: 36, fat: 20,
      notes: 'Sheet pan, about 25 minutes. Good for dinner.',
      ingredients: [
        ing('Salmon fillets', '1.5 lb', 'Protein'),
        ing('Potatoes', '2 lb', 'Produce'),
        ing('Green beans', '1 lb', 'Produce'),
        ing('Olive oil', '2 tbsp', 'Pantry'),
        ing('Lemon', '2', 'Produce'),
      ],
    },
  ];
  const grabAndGo = [
    {
      id: 'greek-yogurt-berries',
      kind: 'grab',
      name: 'Greek yogurt + berries',
      servings: 1,
      calories: 220, protein: 24, carbs: 22, fat: 4,
      notes: 'Keep cups in the fridge. Grab one on the way out.',
      ingredients: [
        ing('Greek yogurt', '32 oz', 'Dairy & Grab-and-Go'),
        ing('Berries', '2 pints', 'Produce'),
      ],
    },
    {
      id: 'protein-shake',
      kind: 'grab',
      name: 'Protein shake',
      servings: 1,
      calories: 180, protein: 30, carbs: 8, fat: 3,
      notes: 'Milk or water. Fast after training.',
      ingredients: [
        ing('Protein powder', '1 tub', 'Dairy & Grab-and-Go'),
        ing('Milk', '1/2 gallon', 'Dairy & Grab-and-Go'),
      ],
    },
    {
      id: 'turkey-rollups',
      kind: 'grab',
      name: 'Turkey roll-ups',
      servings: 1,
      calories: 250, protein: 28, carbs: 6, fat: 12,
      notes: 'Deli turkey wrapped around cheese. No cooking.',
      ingredients: [
        ing('Deli turkey', '1 lb', 'Protein'),
        ing('Cheese slices', '1 pack', 'Dairy & Grab-and-Go'),
      ],
    },
    {
      id: 'cottage-cheese-fruit',
      kind: 'grab',
      name: 'Cottage cheese + fruit',
      servings: 1,
      calories: 240, protein: 26, carbs: 20, fat: 5,
      notes: 'A bowl or a packed cup. Easy snack.',
      ingredients: [
        ing('Cottage cheese', '24 oz', 'Dairy & Grab-and-Go'),
        ing('Apples or pineapple', '4 pieces', 'Produce'),
      ],
    },
    {
      id: 'hard-boiled-eggs',
      kind: 'grab',
      name: 'Hard-boiled eggs (3)',
      servings: 1,
      calories: 210, protein: 18, carbs: 2, fat: 15,
      notes: 'Boil a dozen on prep day. Three eggs is one snack.',
      ingredients: [
        ing('Eggs', '18', 'Dairy & Grab-and-Go'),
      ],
    },
  ];
  return { mains, grabAndGo };
}

const SWAP_LIBRARY = [
  ...defaultMeals().mains,
  ...defaultMeals().grabAndGo,
  {
    id: 'beef-burrito-bowls',
    kind: 'main',
    name: 'Beef burrito bowls',
    servings: 6,
    calories: 540, protein: 44, carbs: 50, fat: 16,
    notes: 'Lean beef, rice, beans, salsa. Same idea as the chicken bowls.',
    ingredients: [
      ing('Lean ground beef', '2 lb', 'Protein'),
      ing('Rice', '2 cups dry', 'Pantry'),
      ing('Black beans', '2 cans', 'Pantry'),
      ing('Salsa', '1 jar', 'Pantry'),
      ing('Lettuce', '1 head', 'Produce'),
    ],
  },
  {
    id: 'chicken-pasta',
    kind: 'main',
    name: 'Chicken pasta',
    servings: 6,
    calories: 530, protein: 46, carbs: 55, fat: 12,
    notes: 'Chicken, pasta, jar sauce, spinach. One pot plus a pan.',
    ingredients: [
      ing('Chicken breast', '2.5 lb', 'Protein'),
      ing('Pasta', '1 lb', 'Pantry'),
      ing('Pasta sauce', '2 jars', 'Pantry'),
      ing('Spinach', '1 bag', 'Produce'),
    ],
  },
  {
    id: 'tuna-crackers',
    kind: 'grab',
    name: 'Tuna + crackers',
    servings: 1,
    calories: 260, protein: 28, carbs: 18, fat: 8,
    notes: 'Canned tuna, a little mayo, crackers. Desk lunch.',
    ingredients: [
      ing('Canned tuna', '6 cans', 'Protein'),
      ing('Crackers', '1 box', 'Pantry'),
      ing('Mayo', '1 jar', 'Pantry'),
    ],
  },
  {
    id: 'protein-oats',
    kind: 'grab',
    name: 'Protein oats',
    servings: 1,
    calories: 340, protein: 32, carbs: 40, fat: 6,
    notes: 'Overnight oats with a scoop of protein. Breakfast grab.',
    ingredients: [
      ing('Oats', '1 canister', 'Pantry'),
      ing('Protein powder', '1 tub', 'Dairy & Grab-and-Go'),
      ing('Milk', '1/2 gallon', 'Dairy & Grab-and-Go'),
    ],
  },
];

function cloneMeal(m, i) {
  return {
    id: cleanName(m.id, 40) || `meal-${i + 1}`,
    kind: m.kind === 'grab' ? 'grab' : 'main',
    name: cleanName(m.name, 60) || 'Meal',
    servings: clampInt(m.servings, 1, 14, m.kind === 'grab' ? 1 : 4),
    calories: clampInt(m.calories, 0, 2500, 0),
    protein: clampInt(m.protein, 0, 250, 0),
    carbs: clampInt(m.carbs, 0, 400, 0),
    fat: clampInt(m.fat, 0, 200, 0),
    notes: cleanName(m.notes, 200),
    ingredients: Array.isArray(m.ingredients)
      ? m.ingredients.slice(0, 16).map(x => ({
        name: cleanName(x && x.name, 60),
        qty: cleanName(x && x.qty, 40) || '1',
        section: cleanSection(x && x.section),
      })).filter(x => x.name)
      : [],
  };
}

function sanitizeMealPlan(raw, weekStart, source) {
  const fallback = defaultMealPlan(weekStart);
  if (!raw || typeof raw !== 'object') return fallback;
  const mains = (Array.isArray(raw.mains) ? raw.mains : []).map(cloneMeal).filter(m => m.name).slice(0, 3);
  const grabAndGo = (Array.isArray(raw.grabAndGo) ? raw.grabAndGo : []).map(m => cloneMeal({ ...m, kind: 'grab' })).filter(m => m.name).slice(0, 8);
  if (mains.length < 2 || grabAndGo.length < 3) return fallback;
  const meals = [...mains, ...grabAndGo];
  const byId = new Map(meals.map(m => [m.id, m]));
  const days = [];
  for (let i = 0; i < 7; i++) {
    const date = addDays(weekStart, i);
    const srcDay = Array.isArray(raw.days) ? raw.days.find(d => d && d.date === date) : null;
    const slots = srcDay && Array.isArray(srcDay.meals) ? srcDay.meals : defaultDaySlots(i, mains, grabAndGo);
    days.push({
      date,
      weekday: WEEKDAYS[i],
      meals: slots.slice(0, 5).map(s => {
        const mealId = cleanName(s && (s.mealId || s.id), 40);
        const meal = byId.get(mealId) || meals[0];
        return { slot: cleanName(s && s.slot, 20) || 'Meal', mealId: meal.id };
      }),
    });
  }
  return {
    weekStart,
    source: source === 'ai' ? 'ai' : 'fallback',
    mains,
    grabAndGo,
    days,
  };
}

function defaultDaySlots(dayIndex, mains, grabAndGo) {
  const mainA = mains[dayIndex % mains.length];
  const mainB = mains[(dayIndex + 1) % mains.length];
  const grabA = grabAndGo[dayIndex % grabAndGo.length];
  const grabB = grabAndGo[(dayIndex + 2) % grabAndGo.length];
  return [
    { slot: 'Breakfast', mealId: grabA.id },
    { slot: 'Lunch', mealId: mainA.id },
    { slot: 'Snack', mealId: grabB.id },
    { slot: 'Dinner', mealId: mainB.id },
  ];
}

function defaultMealPlan(weekStart) {
  const { mains, grabAndGo } = defaultMeals();
  const days = [];
  for (let i = 0; i < 7; i++) {
    days.push({
      date: addDays(weekStart, i),
      weekday: WEEKDAYS[i],
      meals: defaultDaySlots(i, mains, grabAndGo),
    });
  }
  return { weekStart, source: 'fallback', mains, grabAndGo, days };
}

function groceryFromPlan(plan, prev) {
  const items = [];
  const seen = new Map();
  const add = (name, qty, section, custom) => {
    const key = `${section}|${name.toLowerCase()}`;
    if (seen.has(key)) {
      const cur = seen.get(key);
      if (qty && cur.qty && cur.qty !== qty && !cur.qty.includes(qty)) cur.qty = `${cur.qty} + ${qty}`;
      return;
    }
    const row = {
      id: `g-${items.length + 1}`,
      name,
      qty: qty || '',
      section,
      checked: false,
      custom: !!custom,
    };
    seen.set(key, row);
    items.push(row);
  };
  const meals = [...((plan && plan.mains) || []), ...((plan && plan.grabAndGo) || [])];
  for (const meal of meals) {
    for (const x of meal.ingredients || []) add(x.name, x.qty, cleanSection(x.section), false);
  }
  const prevItems = prev && Array.isArray(prev.items) ? prev.items : [];
  const sameWeek = prev && plan && prev.weekStart === plan.weekStart;
  if (sameWeek) {
    for (const row of items) {
      const old = prevItems.find(p => p && !p.custom && String(p.name).toLowerCase() === row.name.toLowerCase() && p.section === row.section);
      if (old && old.checked) row.checked = true;
    }
    for (const p of prevItems) {
      if (p && p.custom && p.name) {
        items.push({
          id: p.id || `g-c-${items.length + 1}`,
          name: cleanName(p.name, 60),
          qty: cleanName(p.qty, 40),
          section: cleanSection(p.section),
          checked: !!p.checked,
          custom: true,
        });
      }
    }
  }
  items.forEach((row, i) => { if (!row.custom) row.id = `g-${i + 1}`; });
  return { weekStart: plan.weekStart, items, updatedAt: new Date().toISOString() };
}

function emptyNutrition() {
  return {
    goal: 'Body recomposition',
    targets: { ...DEFAULT_TARGETS },
    logs: {},
    mealPlan: null,
    grocery: null,
    nextId: { log: 1 },
  };
}

function ensureNutrition(store, todayYmd) {
  let changed = false;
  if (!store.nutrition || typeof store.nutrition !== 'object') {
    store.nutrition = emptyNutrition();
    changed = true;
  }
  const n = store.nutrition;
  if (n.goal !== 'Body recomposition') { n.goal = 'Body recomposition'; changed = true; }
  if (!n.logs || typeof n.logs !== 'object') { n.logs = {}; changed = true; }
  if (!n.nextId || typeof n.nextId !== 'object') { n.nextId = { log: 1 }; changed = true; }
  if (!Number.isInteger(n.nextId.log) || n.nextId.log < 1) { n.nextId.log = 1; changed = true; }

  const bw = latestBodyWeightLb(store);
  const current = sanitizeTargets(n.targets, DEFAULT_TARGETS);
  if (current.source !== 'manual') {
    const next = bw ? targetsFromWeight(bw) : { ...DEFAULT_TARGETS };
    if (!n.targets
      || current.calories !== next.calories
      || current.protein !== next.protein
      || current.carbs !== next.carbs
      || current.fat !== next.fat
      || current.source !== next.source
      || current.bodyWeightLb !== next.bodyWeightLb) {
      n.targets = next;
      changed = true;
    } else {
      n.targets = current;
    }
  } else {
    n.targets = current;
  }

  const weekStart = mondayOf(todayYmd);
  if (!n.mealPlan || n.mealPlan.weekStart !== weekStart) {
    n.mealPlan = defaultMealPlan(weekStart);
    n.grocery = groceryFromPlan(n.mealPlan, null);
    changed = true;
  } else {
    n.mealPlan = sanitizeMealPlan(n.mealPlan, weekStart, n.mealPlan.source);
  }
  if (!n.grocery || n.grocery.weekStart !== weekStart || !Array.isArray(n.grocery.items)) {
    n.grocery = groceryFromPlan(n.mealPlan, n.grocery);
    changed = true;
  }
  return changed;
}

function dayLogs(nutrition, todayYmd) {
  const list = nutrition && nutrition.logs && Array.isArray(nutrition.logs[todayYmd])
    ? nutrition.logs[todayYmd]
    : [];
  return list.filter(x => x && typeof x.name === 'string');
}

function totalsOf(logs) {
  return logs.reduce((a, x) => ({
    calories: a.calories + (Number(x.calories) || 0),
    protein: a.protein + (Number(x.protein) || 0),
    carbs: a.carbs + (Number(x.carbs) || 0),
    fat: a.fat + (Number(x.fat) || 0),
  }), { calories: 0, protein: 0, carbs: 0, fat: 0 });
}

function mealById(plan, id) {
  if (!plan || !id) return null;
  return [...(plan.mains || []), ...(plan.grabAndGo || [])].find(m => m.id === id) || null;
}

function sanitizeLogEntry(raw, id) {
  const name = cleanName(raw && raw.name, 80);
  if (!name) return null;
  const calories = clampInt(raw.calories, 0, 4000, NaN);
  const protein = clampInt(raw.protein, 0, 400, NaN);
  if (!Number.isFinite(calories) || !Number.isFinite(protein)) return null;
  return {
    id,
    name,
    calories,
    protein,
    carbs: raw.carbs === undefined || raw.carbs === null || raw.carbs === '' ? 0 : clampInt(raw.carbs, 0, 500, 0),
    fat: raw.fat === undefined || raw.fat === null || raw.fat === '' ? 0 : clampInt(raw.fat, 0, 300, 0),
    source: raw.source === 'plan' ? 'plan' : 'quick',
    mealId: raw.mealId ? cleanName(raw.mealId, 40) : '',
    loggedAt: typeof raw.loggedAt === 'string' ? raw.loggedAt : new Date().toISOString(),
  };
}

function applyMealEdit(plan, mealId, patch) {
  const next = sanitizeMealPlan(plan, plan.weekStart, plan.source);
  const lists = [next.mains, next.grabAndGo];
  for (const list of lists) {
    const i = list.findIndex(m => m.id === mealId);
    if (i < 0) continue;
    const cur = list[i];
    if (patch.swapId) {
      const swap = SWAP_LIBRARY.find(m => m.id === patch.swapId);
      if (swap) {
        list[i] = cloneMeal({ ...swap, kind: cur.kind }, i);
        return next;
      }
    }
    list[i] = cloneMeal({
      ...cur,
      name: patch.name != null ? patch.name : cur.name,
      calories: patch.calories != null ? patch.calories : cur.calories,
      protein: patch.protein != null ? patch.protein : cur.protein,
      carbs: patch.carbs != null ? patch.carbs : cur.carbs,
      fat: patch.fat != null ? patch.fat : cur.fat,
      notes: patch.notes != null ? patch.notes : cur.notes,
      servings: patch.servings != null ? patch.servings : cur.servings,
    }, i);
    return next;
  }
  return null;
}

function nutritionOut(store, todayYmd) {
  const n = store.nutrition || emptyNutrition();
  const logs = dayLogs(n, todayYmd);
  const totals = totalsOf(logs);
  const plan = n.mealPlan;
  const todayPlan = plan && Array.isArray(plan.days) ? plan.days.find(d => d.date === todayYmd) : null;
  const loggedMealIds = new Set(logs.filter(x => x.mealId).map(x => x.mealId));
  return {
    today: todayYmd,
    goal: n.goal || 'Body recomposition',
    targets: sanitizeTargets(n.targets, DEFAULT_TARGETS),
    totals,
    logs,
    mealPlan: plan,
    todayMeals: todayPlan
      ? todayPlan.meals.map(s => {
        const meal = mealById(plan, s.mealId);
        return meal ? { slot: s.slot, meal, logged: loggedMealIds.has(meal.id) } : null;
      }).filter(Boolean)
      : [],
    grocery: n.grocery,
    swapLibrary: SWAP_LIBRARY.map(m => ({ id: m.id, name: m.name, kind: m.kind, calories: m.calories, protein: m.protein })),
  };
}

function coachNutritionText(store, todayYmd) {
  const snap = nutritionOut(store, todayYmd);
  const t = snap.targets;
  const tot = snap.totals;
  const logLines = snap.logs.length
    ? snap.logs.map(x => `- ${x.name}: ${x.calories} cal, ${x.protein}g protein, ${x.carbs}g carbs, ${x.fat}g fat`).join('\n')
    : '- nothing logged yet today';
  const plan = snap.mealPlan;
  const mains = plan ? plan.mains.map(m => `${m.name} (${m.calories} cal, ${m.protein}g protein, ${m.servings} servings)`).join('; ') : 'none';
  const grabs = plan ? plan.grabAndGo.map(m => `${m.name} (${m.calories} cal, ${m.protein}g protein)`).join('; ') : 'none';
  const todayMeals = snap.todayMeals.map(x => `${x.slot}: ${x.meal.name}${x.logged ? ' (logged)' : ''}`).join('; ') || 'none';
  return [
    `NUTRITION GOAL: ${snap.goal} — lose fat and build muscle, high-protein focus.`,
    `TODAY (${todayYmd}): calories ${tot.calories}/${t.calories}, protein ${tot.protein}/${t.protein}g, carbs ${tot.carbs}/${t.carbs}g, fat ${tot.fat}/${t.fat}g. Target source: ${t.source}${t.bodyWeightLb ? ` (from body weight ${t.bodyWeightLb} lb)` : ''}.`,
    `TODAY'S FOOD LOG:\n${logLines}`,
    `TODAY'S MEAL PLAN: ${todayMeals}`,
    `WEEKLY BATCH MAINS: ${mains}`,
    `GRAB-AND-GO: ${grabs}`,
    'Coach training and food together. Use plain everyday words. Protein comes first for this goal.',
  ].join('\n');
}

function mergeNutrition(survivor, other) {
  if (!other || !other.nutrition || typeof other.nutrition !== 'object') return false;
  if (!survivor.nutrition || typeof survivor.nutrition !== 'object') {
    survivor.nutrition = other.nutrition;
    return true;
  }
  const a = survivor.nutrition;
  const b = other.nutrition;
  let changed = false;
  const aLogs = a.logs && typeof a.logs === 'object' ? Object.keys(a.logs).length : 0;
  const bLogs = b.logs && typeof b.logs === 'object' ? Object.keys(b.logs).length : 0;
  if (bLogs > aLogs) {
    a.logs = { ...(b.logs || {}), ...(a.logs || {}) };
    changed = true;
  }
  if ((!a.mealPlan || !a.mealPlan.mains) && b.mealPlan) { a.mealPlan = b.mealPlan; changed = true; }
  if ((!a.grocery || !a.grocery.items || !a.grocery.items.length) && b.grocery) { a.grocery = b.grocery; changed = true; }
  if ((!a.targets || a.targets.source === 'default') && b.targets && b.targets.source === 'manual') {
    a.targets = b.targets;
    changed = true;
  }
  return changed;
}

module.exports = {
  SECTIONS,
  DEFAULT_TARGETS,
  SWAP_LIBRARY,
  emptyNutrition,
  ensureNutrition,
  targetsFromWeight,
  sanitizeTargets,
  latestBodyWeightLb,
  mondayOf,
  defaultMealPlan,
  sanitizeMealPlan,
  groceryFromPlan,
  nutritionOut,
  coachNutritionText,
  sanitizeLogEntry,
  applyMealEdit,
  mealById,
  dayLogs,
  totalsOf,
  mergeNutrition,
  cleanName,
  cleanSection,
};
