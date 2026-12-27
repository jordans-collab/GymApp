#!/usr/bin/env node
/*
 * Meal prep, macros, grocery list, and coach nutrition context.
 * Throwaway DATA_DIRs only. No model key unless a local mock is set.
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

function ymdIn(tz) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

async function boot(port, dataDir, extraEnv = {}) {
  const proc = spawn('node', ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), DATA_DIR: dataDir, TZ: 'UTC',
      MODEL_API_KEY: '', META_MODEL_API_BASE: '', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', d => process.stderr.write(`[server] ${d}`));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`${base}/api/auth/status`); if (r.ok) return { proc, base }; } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 200));
  }
  proc.kill();
  throw new Error(`server on ${port} never came up`);
}

function client(base) {
  let cookie = '';
  return async (method, p, body, headers = {}) => {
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
    return { status: r.status, json, text };
  };
}

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `wo-nutri-${name}-`));

console.log('— macros, meal plan, grocery, timezone, persistence —');
{
  const dir = tmp('core');
  const { proc, base } = await boot(18861, dir);
  const api = client(base);
  const chicago = { 'X-Timezone': 'America/Chicago' };
  try {
    let r = await api('POST', '/api/auth/signup', { username: 'eater', password: 'eat-pass-1' });
    check('sign-up works', r.status === 200);

    r = await api('GET', '/api/bootstrap', undefined, chicago);
    const n = r.json.nutrition;
    check('bootstrap carries nutrition for the signed-in account', !!n && n.goal === 'Body recomposition', JSON.stringify(n && n.goal));
    check('today follows the phone timezone', n.today === ymdIn('America/Chicago'), `${n.today} vs ${ymdIn('America/Chicago')}`);
    check('starter targets are high-protein recomp defaults',
      n.targets.calories === 2200 && n.targets.protein === 180 && n.targets.source === 'default',
      JSON.stringify(n.targets));
    check('weekly plan has 3 batch mains and grab-and-go food',
      n.mealPlan && n.mealPlan.mains.length === 3 && n.mealPlan.grabAndGo.length >= 4,
      JSON.stringify(n.mealPlan && { mains: n.mealPlan.mains.length, grab: n.mealPlan.grabAndGo.length }));
    check('today lists planned meals', Array.isArray(n.todayMeals) && n.todayMeals.length >= 3, JSON.stringify(n.todayMeals));
    const sections = new Set((n.grocery.items || []).map(i => i.section));
    check('grocery list is grouped into the four store sections',
      ['Protein', 'Produce', 'Pantry', 'Dairy & Grab-and-Go'].every(s => sections.has(s)),
      [...sections].join(', '));
    check('grocery list includes chicken from the batch plan',
      (n.grocery.items || []).some(i => /chicken breast/i.test(i.name)));

    r = await api('POST', '/api/onboarding', {
      goal: 'Build muscle', experience: 'Intermediate — 1–3 years', daysPerWeek: 3,
      equipment: ['Barbell & rack', 'Dumbbells'], limitations: '', sessionMinutes: 45,
    }, chicago);
    check('onboarding still builds a workout program', r.status === 200 && !!r.json.programName);

    r = await api('GET', '/api/bootstrap', undefined, chicago);
    const first = r.json.workouts.find(w => w.status === 'planned');
    r = await api('POST', `/api/workouts/${first.id}/bodyweight`, { weight: 180 }, chicago);
    check('body weight saves', r.status === 200 && r.json.bodyWeight === 180);
    r = await api('GET', '/api/nutrition', undefined, chicago);
    check('targets rescale from logged body weight',
      r.json.targets.source === 'weight' && r.json.targets.bodyWeightLb === 180
      && r.json.targets.protein === 180 && r.json.targets.calories === 2340,
      JSON.stringify(r.json.targets));

    r = await api('POST', '/api/nutrition/targets', { calories: 2100, protein: 190, carbs: 180, fat: 65 }, chicago);
    check('manual targets save', r.status === 200 && r.json.nutrition.targets.source === 'manual'
      && r.json.nutrition.targets.protein === 190, JSON.stringify(r.json.nutrition && r.json.nutrition.targets));

    const meal = r.json.nutrition.mealPlan.mains[0];
    r = await api('POST', '/api/nutrition/log', { mealId: meal.id }, chicago);
    check('one-tap meal log adds plan macros',
      r.status === 200 && r.json.nutrition.totals.protein === meal.protein
      && r.json.nutrition.logs.some(x => x.mealId === meal.id),
      JSON.stringify(r.json.nutrition && r.json.nutrition.totals));

    r = await api('POST', '/api/nutrition/log', {
      name: 'Protein shake', calories: 180, protein: 30,
    }, chicago);
    check('quick-add logs a custom snack without carbs/fat',
      r.status === 200 && r.json.nutrition.totals.protein === meal.protein + 30
      && r.json.nutrition.logs.some(x => x.name === 'Protein shake' && x.carbs === 0),
      JSON.stringify(r.json.nutrition && r.json.nutrition.logs));

    r = await api('POST', '/api/nutrition/unlog', { mealId: meal.id }, chicago);
    check('a logged plan meal can be removed',
      r.json.nutrition.logs.every(x => x.mealId !== meal.id) && r.json.nutrition.totals.protein === 30);

    r = await api('POST', '/api/nutrition/plan/meal', {
      mealId: meal.id, name: 'Chicken burrito bowls', calories: 540, protein: 46, carbs: 50, fat: 14,
    }, chicago);
    check('a plan meal can be edited',
      r.status === 200 && r.json.nutrition.mealPlan.mains.some(m => m.id === meal.id && m.name === 'Chicken burrito bowls' && m.protein === 46),
      JSON.stringify(r.json.nutrition.mealPlan.mains[0]));

    r = await api('POST', '/api/nutrition/plan/meal', { mealId: meal.id, swapId: 'beef-burrito-bowls' }, chicago);
    check('a plan meal can be swapped',
      r.status === 200 && r.json.nutrition.mealPlan.mains.some(m => m.name === 'Beef burrito bowls'),
      JSON.stringify(r.json.nutrition.mealPlan.mains.map(m => m.name)));
    check('grocery list updates after a swap',
      r.json.nutrition.grocery.items.some(i => /lean ground beef/i.test(i.name)));

    const item = r.json.nutrition.grocery.items[0];
    r = await api('POST', '/api/nutrition/grocery/check', { id: item.id, checked: true }, chicago);
    check('grocery item can be checked off',
      r.json.nutrition.grocery.items.find(i => i.id === item.id).checked === true);

    r = await api('POST', '/api/nutrition/grocery/add', { name: 'Paper towels', section: 'Pantry' }, chicago);
    check('custom grocery item is added',
      r.json.nutrition.grocery.items.some(i => i.name === 'Paper towels' && i.custom === true));

    r = await api('POST', '/api/nutrition/grocery/reset', {}, chicago);
    check('grocery reset clears checks and custom items',
      r.json.nutrition.grocery.items.every(i => !i.checked) && !r.json.nutrition.grocery.items.some(i => i.custom));

    r = await api('POST', '/api/nutrition/plan/refresh', {}, chicago);
    check('plan refresh without a model key falls back to the built-in week',
      r.status === 200 && r.json.source === 'fallback' && r.json.nutrition.mealPlan.mains.length === 3,
      JSON.stringify(r.json).slice(0, 200));

    const aucklandToday = ymdIn('Pacific/Auckland');
    r = await api('GET', '/api/nutrition', undefined, { 'X-Timezone': 'Pacific/Auckland' });
    check('today follows a second timezone', r.json.today === aucklandToday, `${r.json.today} vs ${aucklandToday}`);

    const other = client(base);
    await other('POST', '/api/auth/signup', { username: 'othereater', password: 'eat-pass-2' });
    r = await other('GET', '/api/nutrition', undefined, chicago);
    check('a second account starts with its own empty food log',
      r.json.logs.length === 0 && r.json.targets.source === 'default');
    r = await api('GET', '/api/nutrition', undefined, chicago);
    check('the first account still has its logged snack',
      r.json.logs.some(x => x.name === 'Protein shake'));
  } finally { proc.kill(); }

  const reboot = await boot(18862, dir);
  const api2 = client(reboot.base);
  try {
    let r = await api2('POST', '/api/auth/login', { username: 'eater', password: 'eat-pass-1' });
    check('restart: sign-in works', r.status === 200);
    r = await api2('GET', '/api/nutrition', undefined, chicago);
    check('restart: logged food, manual targets, and meal plan survive',
      r.json.logs.some(x => x.name === 'Protein shake')
      && r.json.targets.protein === 190 && r.json.targets.source === 'manual'
      && r.json.mealPlan.mains.length >= 2,
      JSON.stringify({ logs: r.json.logs, targets: r.json.targets }));
    const stores = JSON.parse(fs.readFileSync(path.join(dir, 'stores.json'), 'utf8'));
    check('restart: nutrition lives in the per-user DATA_DIR store',
      stores.accounts.eater && stores.accounts.eater.nutrition && stores.accounts.eater.nutrition.logs);
  } finally { reboot.proc.kill(); }
}

console.log('— coach nutrition context (Meta mock) —');
{
  const prompts = [];
  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const content = (body.messages && body.messages[0] && body.messages[0].content) || '';
      prompts.push(content);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ reply: 'Mock coach sees your protein.', actionType: 'none', updatedExercises: [] }) } }],
      }));
    });
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const mockBase = `http://127.0.0.1:${mock.address().port}/v1`;
  const { proc, base } = await boot(18863, tmp('coach'), {
    MODEL_API_KEY: 'dummy-meta-key', META_MODEL_API_BASE: mockBase,
  });
  const api = client(base);
  try {
    await api('POST', '/api/auth/signup', { username: 'coachfood', password: 'coach-pass-1' });
    await api('POST', '/api/onboarding', {
      goal: 'Build muscle', experience: 'Intermediate — 1–3 years', daysPerWeek: 3,
      equipment: ['Dumbbells'], limitations: '', sessionMinutes: 45,
    });
    let r = await api('GET', '/api/nutrition');
    const meal = r.json.mealPlan.grabAndGo[0];
    await api('POST', '/api/nutrition/log', { mealId: meal.id });
    prompts.length = 0;
    r = await api('POST', '/api/coach/send', { content: 'How am I doing on protein today?' });
    check('coach send accepted', r.status === 200, JSON.stringify(r.json).slice(0, 200));
    const prompt = prompts[prompts.length - 1] || '';
    check('coach prompt carries the recomp goal', /body recomposition/i.test(prompt) && /high protein/i.test(prompt), prompt.slice(0, 240));
    check('coach prompt carries today\'s logged protein',
      prompt.includes(`${meal.protein}`) && /TODAY'S FOOD LOG/.test(prompt) && prompt.includes(meal.name),
      prompt.slice(prompt.indexOf('NUTRITION'), prompt.indexOf('NUTRITION') + 400));
    check('coach prompt carries the meal prep plan',
      /WEEKLY BATCH MAINS/.test(prompt) && /Chicken rice bowls/.test(prompt) && /GRAB-AND-GO/.test(prompt),
      prompt.slice(0, 200));
    check('coach prompt still carries workouts', /NEXT WORKOUT/.test(prompt) && /RECENT COMPLETED WORKOUTS/.test(prompt));
  } finally { proc.kill(); mock.close(); }
}

console.log('— client ships Eat / Prep screens —');
{
  const js = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
  check('client has Eat and Prep tabs', js.includes('function eatTab(') && js.includes('function prepTab(') && js.includes("'Log this meal'"));
  check('client can quick-add food and edit targets', js.includes('Quick add food') && js.includes('Edit targets'));
  check('client grocery list can check, add, and reset',
    js.includes('Reset for a new week') && js.includes('/api/nutrition/grocery/check') && js.includes('Add to list'));
  check('macro and grocery styles exist', css.includes('.macro-protein') && css.includes('.groc-item') && css.includes('.meal-log-btn'));
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL GREEN');
process.exit(failures ? 1 : 0);
