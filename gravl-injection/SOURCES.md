# Gravl → Workout App injection: sources (pulled 2026-12-01)

## What we have

**Apple Health** (`apple-health.json`)
- 9 workouts, all `traditionalStrengthTraining`, **2026-10-27 → 2026-11-30** — the only window synced from Jordan's iPhone. The requested 12-month pull came back incomplete: ~330 earlier days are not synced. A Health backfill from the phone could extend this; nothing here proves he didn't train before Oct 27.
- Per session: date, start/end, duration (27–98 min), calories (239–430 kcal), avg/max heart rate on the 5 later sessions, indoor flag.
- **No exercise detail.** Apple Health holds no exercises, sets, reps, or weights for these sessions — duration and effort only.
- **No body measurements.** Weight, BMI, and body fat are entirely absent from the synced Health data.
- Pattern worth seeding: trains midday/early afternoon, ~2 sessions in some weeks (Oct 27–30 had 4 sessions incl. two on Oct 30), none logged Nov 20–29 in the synced window.

**Workout space data** (`space-data.json`)
- Empty. `~/workspace/space_data/workout-app` contains only build preview images. The app's data store has 0 rows in profile, programs, workouts, coach_messages, and adjustments — Jordan never onboarded and never logged anything in his own app. There is nothing to inject from this source.

## What only the Gravl app itself holds

Apple Health cannot supply any of this — it lives only inside Gravl:

1. **Current program structure** — split/routine layout, training days, which exercises on which day, target sets × reps for each.
2. **Working weights** — the weight Gravl currently prescribes per exercise (his real starting loads).
3. **Logged workout history inside Gravl** — per-exercise sets/reps/weights over time, incl. any sessions Apple Health missed (e.g. workouts not recorded on the watch).
4. **PRs / personal records** — best lifts per exercise, if Gravl tracks them.
5. **Onboarding profile** — goal, experience level, equipment available, injuries/limitations, days per week, session length as entered in Gravl.
6. **Exercise library/custom exercises** — any custom movements or substitutions he relies on.

## Screenshots Jordan needs from Gravl (exact list)

1. **Program / My Plan overview** — the full weekly split screen (all training days visible; scroll shots if needed).
2. **Each workout day, opened** — one screenshot set per day showing every exercise with its sets × reps and prescribed weight (scroll through each day).
3. **History / past workouts list** — the calendar or history list showing completed sessions (dates are enough; detail shots optional for the last 2–3 sessions per exercise).
4. **Recent session detail** — open the most recent completed workout and screenshot the logged sets/reps/weights per exercise.
5. **PRs / Records / Progress screen** — if Gravl has one, screenshot it whole.
6. **Profile / Settings screen** — goal, experience, equipment, limitations, days per week, anything about his back/hips.
7. **Body weight screen** — if he ever logged weight in Gravl, screenshot the latest entry/graph (Apple Health has none).

That's the whole list — with 1, 2, and 6 alone we can rebuild his current program faithfully; 3–5 and 7 add history, records, and starting numbers.
