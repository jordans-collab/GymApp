'use strict';
/*
 * gravl-csv.js — parses Gravl's official CSV export into the workout
 * app's import shapes.
 *
 * The export is set-level: one row per set, columns
 *   Date, Start Date, Workout, Source, Workout Duration (min), Energy,
 *   Exercise, Superset, Set, Set Type, Reps, Weight (lb),
 *   Distance (mi), Set Duration (sec), Incline, Steps, Effort,
 *   Workout Notes
 * Dates look like "2026/11/30"; Start Date carries the time ("2:34 PM").
 *
 * Output (all derived from actuals — nothing invented):
 *   history         — one entry per (Date, Workout) session, in the
 *                     import.history shape server.js already accepts.
 *   prs             — max weight per exercise: { exercise, weight,
 *                     reps, date } in the import.prs shape.
 *   program         — his current rotation reconstructed from the most
 *                     recent ~3 weeks: one day per workout name, each
 *                     exercise's sets/reps/top weight taken from that
 *                     name's most recent session. Import.program shape.
 *   exerciseHistory — per exercise: { sessions, lastDate, lastTopWeight,
 *                     lastSets: [{ reps, weight }], maxWeight } — the
 *                     per-exercise history + current working weights.
 *   derivedProfile  — only what the file proves: daysPerWeek (sessions
 *                     in the last 3 weeks ÷ 3, rounded) and
 *                     sessionMinutes (median session duration). Goal,
 *                     experience, equipment, limitations are NOT in the
 *                     export and are left blank — never guessed.
 *   stats           — { setRows, sessions, exercises, firstDate, lastDate }
 */

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const s = String(text).replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];
  const header = rows[0].map(h => h.trim());
  return rows.slice(1)
    .filter(r => r.length >= 2 && r.some(v => String(v).trim() !== ''))
    .map(r => {
      const o = {};
      header.forEach((h, i) => { o[h] = r[i] !== undefined ? r[i] : ''; });
      return o;
    });
}

function num(v) {
  const n = parseFloat(String(v ?? '').replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}
function isoDate(d) { // "2026/11/30" -> "2026-11-30"
  const p = String(d || '').split('/');
  if (p.length !== 3) return '';
  return `${p[0]}-${p[1].padStart(2, '0')}-${p[2].padStart(2, '0')}`;
}
function completedAtIso(dateStr, startStr) {
  const d = isoDate(dateStr);
  if (!d) return new Date().toISOString();
  const m = String(startStr || '').trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!m) return `${d}T12:00:00.000Z`;
  let h = parseInt(m[1], 10) % 12;
  if (/pm/i.test(m[3])) h += 12;
  return `${d}T${String(h).padStart(2, '0')}:${m[2]}:00.000Z`;
}

/* Best-effort muscle tag from the exercise name — used only for the
 * reconstructed program's display grouping; the name itself is kept
 * verbatim from Gravl. */
function guessMuscle(name) {
  const n = String(name).toLowerCase();
  if (/calf|calves/.test(n)) return 'Calves';
  if (/leg extension|quad/.test(n)) return 'Quads';
  if (/leg curl|hamstring/.test(n)) return 'Hamstrings';
  if (/hip|glute|abduction|adduction|kickback/.test(n)) return 'Glutes';
  if (/squat|lunge|leg press|hack/.test(n)) return 'Quads';
  if (/deadlift|good morning|back extension|hyperextension/.test(n)) return 'Hamstrings';
  if (/bench|chest|fly|pec /.test(n)) return 'Chest';
  if (/row|pulldown|pull-up|pullup|lat |dead hang/.test(n)) return 'Back';
  if (/overhead|shoulder|lateral raise|front raise|rear delt|face pull|upright/.test(n)) return 'Shoulders';
  if (/curl/.test(n)) return 'Biceps';
  if (/tricep|pushdown|dip|skull|kickback/.test(n)) return 'Triceps';
  if (/ab |abs|crunch|plank|torso|oblique|core|sit-up|leg raise/.test(n)) return 'Core';
  if (/run|bike|cycle|elliptical|stair|rower|cardio|walk/.test(n)) return 'Cardio';
  if (/press/.test(n)) return 'Chest';
  return 'Full body';
}

function groupSessions(records) {
  const byKey = new Map();
  for (const r of records) {
    const key = `${r.Date}||${r.Workout}`;
    if (!byKey.has(key)) byKey.set(key, { date: r.Date, start: r['Start Date'], name: r.Workout, durationMin: num(r['Workout Duration (min)']), notes: r['Workout Notes'] || '', rows: [] });
    byKey.get(key).rows.push(r);
  }
  const sessions = [...byKey.values()].sort((a, b) => (isoDate(a.date) < isoDate(b.date) ? -1 : 1));
  for (const s of sessions) {
    const byEx = new Map();
    for (const r of s.rows) {
      if (!byEx.has(r.Exercise)) byEx.set(r.Exercise, []);
      byEx.get(r.Exercise).push(r);
    }
    s.exercises = [...byEx.entries()].map(([name, rows]) => ({
      name,
      rows: rows.slice().sort((a, b) => (num(a.Set) ?? 0) - (num(b.Set) ?? 0)),
    }));
  }
  return sessions;
}

function setOut(r) {
  const reps = num(r.Reps);
  const weight = num(r['Weight (lb)']);
  return {
    reps: r.Reps !== '' && r.Reps !== undefined ? String(r.Reps) : '',
    targetWeight: weight ? `${weight} lb` : '',
    actualReps: reps,
    actualWeight: weight,
    done: true, // it is in the log — it happened
    setType: r['Set Type'] || 'Normal',
  };
}

function toHistory(sessions) {
  return sessions.map(s => ({
    title: s.name,
    focus: '',
    dayLabel: '',
    completedAt: completedAtIso(s.date, s.start),
    durationSec: s.durationMin ? Math.round(s.durationMin * 60) : null,
    exercises: s.exercises.map(ex => ({
      name: ex.name,
      muscle: guessMuscle(ex.name),
      notes: '',
      restSeconds: 90,
      sets: ex.rows.map(setOut),
    })),
  }));
}

function toPrs(records) {
  const best = new Map();
  for (const r of records) {
    const w = num(r['Weight (lb)']);
    if (!w) continue;
    const cur = best.get(r.Exercise);
    if (!cur || w > cur.weight) {
      best.set(r.Exercise, { exercise: r.Exercise, weight: w, reps: num(r.Reps), date: isoDate(r.Date) });
    }
  }
  return [...best.values()].sort((a, b) => b.weight - a.weight);
}

function toExerciseHistory(sessions) {
  const out = {};
  for (const s of sessions) {
    const d = isoDate(s.date);
    for (const ex of s.exercises) {
      const sets = ex.rows.map(setOut);
      const top = sets.reduce((m, x) => Math.max(m, x.actualWeight || 0), 0);
      const e = out[ex.name] || (out[ex.name] = { sessions: 0, lastDate: '', lastTopWeight: 0, lastSets: [], maxWeight: 0 });
      e.sessions++;
      if (top > e.maxWeight) e.maxWeight = top;
      if (d >= e.lastDate) {
        e.lastDate = d;
        e.lastTopWeight = top;
        e.lastSets = sets.map(x => ({ reps: x.actualReps, weight: x.actualWeight, setType: x.setType }));
      }
    }
  }
  return out;
}

function modeReps(sets) {
  const counts = new Map();
  for (const s of sets) if (s.reps) counts.set(s.reps, (counts.get(s.reps) || 0) + 1);
  let best = '', n = 0;
  for (const [k, v] of counts) if (v > n) { best = k; n = v; }
  return best || '10';
}

function reconstructProgram(sessions, windowDays = 21) {
  if (!sessions.length) return null;
  const lastDate = isoDate(sessions[sessions.length - 1].date);
  const cutoff = new Date(`${lastDate}T12:00:00Z`);
  cutoff.setDate(cutoff.getDate() - (windowDays - 1));
  const cutoffIso = cutoff.toISOString().slice(0, 10);
  const recent = sessions.filter(s => isoDate(s.date) >= cutoffIso);
  if (!recent.length) return null;

  // One day per workout name, ordered by first appearance in the window
  // (the rotation sequence), content from that name's most recent session.
  const firstSeen = new Map();
  const latestByName = new Map();
  for (const s of recent) {
    if (!firstSeen.has(s.name)) firstSeen.set(s.name, isoDate(s.date));
    latestByName.set(s.name, s);
  }
  const names = [...latestByName.keys()].sort((a, b) => (firstSeen.get(a) < firstSeen.get(b) ? -1 : 1));

  const days = names.map((name, i) => {
    const s = latestByName.get(name);
    const d = isoDate(s.date);
    return {
      label: `Day ${i + 1}`,
      title: name,
      focus: `Your Gravl rotation — from your ${d} session`,
      exercises: s.exercises.map(ex => {
        const sets = ex.rows.map(setOut);
        const working = sets.filter(x => x.setType !== 'Warmup');
        const use = working.length ? working : sets;
        const top = use.reduce((m, x) => Math.max(m, x.actualWeight || 0), 0);
        return {
          name: ex.name,
          muscle: guessMuscle(ex.name),
          sets: Math.max(1, use.length),
          reps: modeReps(use),
          targetWeight: top ? `${top} lb` : 'Bodyweight',
          restSeconds: 90,
          notes: `Working weight from your last Gravl session (${d}).`,
        };
      }),
    };
  });

  return {
    name: 'My Gravl Rotation',
    summary: `Reconstructed from your actual Gravl sessions, ${cutoffIso} → ${lastDate}.`,
    rationale: 'This is not a generated program — it is your own current rotation, rebuilt from the last 3 weeks of workouts you logged in Gravl, with the working weights from each workout\'s most recent session.',
    weeklySplit: names.join(' · '),
    progressionRule: 'Straight from your Gravl log: when a session beats the target, the next one moves up — the app\'s adaptation keeps that going from what you log here.',
    days,
    windowFrom: cutoffIso,
    windowTo: lastDate,
  };
}

function derivedProfile(sessions) {
  if (!sessions.length) return null;
  const program = reconstructProgram(sessions);
  const lastDate = isoDate(sessions[sessions.length - 1].date);
  const cutoff = new Date(`${lastDate}T12:00:00Z`);
  cutoff.setDate(cutoff.getDate() - 20);
  const cutoffIso = cutoff.toISOString().slice(0, 10);
  const recentCount = sessions.filter(s => isoDate(s.date) >= cutoffIso).length;
  const durations = sessions.map(s => s.durationMin).filter(Boolean).sort((a, b) => a - b);
  const median = durations.length ? durations[Math.floor(durations.length / 2)] : 60;
  return {
    goal: '',
    experience: '',
    daysPerWeek: Math.min(7, Math.max(1, Math.round(recentCount / 3))),
    equipment: [],
    limitations: '',
    sessionMinutes: Math.round(median) || 60,
    _programDays: program ? program.days.length : 0,
  };
}

function parseGravlCsv(text) {
  const records = parseCsv(text);
  if (!records.length || !('Exercise' in records[0]) || !('Workout' in records[0])) {
    throw new Error('this does not look like a Gravl CSV export (missing Exercise/Workout columns)');
  }
  const sessions = groupSessions(records);
  const history = toHistory(sessions);
  const prs = toPrs(records);
  const exerciseHistory = toExerciseHistory(sessions);
  const program = reconstructProgram(sessions);
  const profile = derivedProfile(sessions);
  const dates = sessions.map(s => isoDate(s.date)).filter(Boolean).sort();
  return {
    history,
    prs,
    exerciseHistory,
    program,
    profile,
    stats: {
      setRows: records.length,
      sessions: sessions.length,
      exercises: Object.keys(exerciseHistory).length,
      firstDate: dates[0] || '',
      lastDate: dates[dates.length - 1] || '',
    },
  };
}

module.exports = { parseGravlCsv, parseCsv, guessMuscle };
