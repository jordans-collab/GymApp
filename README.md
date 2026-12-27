# Workout — standalone web app

Jordan's meal prep and fitness coach: the Gravl workout replacement
plus a daily macro tracker, weekly batch-prep plan, and grocery list,
in a small standalone Express app that can live at its own URL and
be added to an iPhone home screen. Modeled on the investing-game app
(`~/workspace/business/investing-game-app/`): JSON files in a
`DATA_DIR`, scrypt password auth, httpOnly cookie sessions, generated
PWA icons, pass-through service worker.

## Run it

```bash
npm install
PORT=3000 DATA_DIR=/data node server.js     # or: npm start
```

Open it, set a password on first run (single user — Jordan; only a
scrypt hash + salt is ever stored, in `DATA_DIR/users.json`), and the
app is ready. Sessions last 30 days.

## What's in it

- **Onboarding** — goal, experience, days/week, equipment, limitations,
  session length → a training program + first week of workouts.
- **Today** — the next session with set-by-set logging (weight, reps,
  done), a rest timer that opens when you check a set off, per-exercise
  swaps, streak / this-week / volume stats, and the adaptation banner
  after each finished workout.
- **Eat** — daily calorie, protein, carb, and fat targets for body
  recomposition (high protein). Protein is shown first. One tap logs
  a meal from today's plan; Quick add logs a custom meal or snack.
  Targets start from a simple default and rescale when a body weight
  is logged, unless you typed your own. "Today" follows the phone's
  timezone, same as workouts.
- **Prep** — a weekly plan with 2–3 batch-prep mains plus grab-and-go
  high-protein options. Log, swap, or edit a meal. Refresh uses the
  existing model key when one is set, and the built-in week when it
  is not. The grocery list is built from the plan, grouped by Protein,
  Produce, Pantry, and Dairy & Grab-and-Go. Tap to check items, add
  your own, or reset for a new week.
- **Coach** — chat with quick-ask chips; coach suggestions that change
  the next workout arrive with an **Apply** button. When a model key
  is set, the coach sees today's calories and protein, the meal plan,
  and workouts, and talks about training and food together.
- **More** — Program (split, rationale, progression, settings, start
  over), History (completed sessions, PRs, adaptation log), and Sign
  out.
- **History** — completed sessions with volume and top sets, personal
  records (when imported), and the adaptation log.
- **Settings** — the account's username and live AI brain (read-only),
  plus every training answer in editable form: split, goal, experience,
  variety, workouts/week, duration, equipment, set counts, rep ranges,
  rep style, deload cadence, focused/excluded muscles, injuries, and
  the warmup / stretching / supersets / dropsets / warmup-sets /
  rest-timer toggles. `POST /api/profile` saves them (signed-in account
  only); when a generation-shaping answer changed, the planned week is
  rebuilt through the same generate + install path as onboarding —
  completed history, PRs, and exercise history are never touched.
  Every setting is real: all of them are fed to program generation
  (model prompt and fallback generator alike) and to the coach's
  context on every message. The Gravl-imported profile is seeded once
  with Jordan's actual Gravl workout settings (split Push/Pull/Legs,
  45 min, sets 3/4/5, reps 8-12 + 12-15, supersets on) since the CSV
  could only estimate them.

## The AI engine — what's live, what's pending

All AI lives behind `ai.js`, with the same prompts and output shapes
the Space used. It turns on when a model key is on the server:

| Env var | Effect |
|---|---|
| `ANTHROPIC_API_KEY` | Live AI via Anthropic (`AI_MODEL` optional, default `claude-sonnet-4-5`) |
| `OPENAI_API_KEY` | Live AI via OpenAI (`AI_MODEL` optional, default `gpt-4o`) |

**With a key:** program generation, regeneration, per-workout
adaptation, coach chat (incl. apply-able adjustments), and
substitutions are all live model calls.

**Without a key (current state):** nothing is faked. The engine
answers from built-in rules and says so in the output itself:

- Program generation → a starter template matched to the answers
  (labeled in the UI: "Built from the app's built-in starter
  template…").
- Adaptation → progression rules (beat every set at the top of the
  range → small bump; missed most sets → small ease-off), with the
  explanation prefixed "Built-in progression rules…".
- Substitutions → same-muscle picks from a built-in exercise library
  that fit the athlete's equipment.
- Coach → replies honestly that the coach isn't connected yet; the
  message is saved, no coaching is invented.

`GET /api/bootstrap` exposes `ai: { live, provider, model }`.

## Data

Per-account data lives in `DATA_DIR/stores.json`: profile, programs,
workouts, adjustments, coach messages, PRs, per-exercise history, and
nutrition (macro targets, daily food logs, the weekly meal plan, and
the grocery list). `DATA_DIR/users.json` / `sessions.json` hold the
password hash and sessions. Back up the `DATA_DIR` folder and you have
everything. No extra env vars are required for meal prep.

## Gravl import

Two doors, both behind sign-in **or** the `x-import-secret` header
matching the `IMPORT_SECRET` env var.

### A. Gravl's CSV export (the real injection — primary)

`POST /api/import/gravl-csv` with the export file as a `text/csv`
body (or JSON `{ "csv": "<contents>" }`). The canonical source file
is `gravl-injection/gravl-workouts-2026-12-01.csv` (Jordan's export:
1,373 set rows, 75 sessions, 2026-05-23 → 2026-11-30, 128 exercises).

The parser (`gravl-csv.js`) derives, from actuals only:

- **History** — every session with its full set-level log.
- **PRs** — max weight per exercise (Leg Press 850, Deadlift 495, …).
- **Per-exercise history + working weights** — sessions count, last
  session date, last session's sets, last top weight, all-time max —
  exposed in `/api/bootstrap` as `exerciseHistory`.
- **Current program** — his rotation reconstructed from the most
  recent ~3 weeks: one day per workout name (Push, Pull, Lower Body
  + Core, …), exercises and working weights from each name's most
  recent session. Labeled "My Gravl Rotation", source `import`.
- **Profile (derived only)** — days/week (last-3-weeks frequency) and
  session minutes (median duration). Goal, experience, equipment, and
  limitations are **not** in the export and are left blank — never
  guessed. Fill the real ones in later via **Program → Edit my
  answers**.

Seed-file alternative: drop the export at `DATA_DIR/gravl.csv`
before first boot and it applies once (renamed to
`gravl.applied.csv` afterwards).

Re-running the CSV import replaces the program, PRs, and exercise
history, and appends the history sessions again — run it once, or
reset first (Program → Start over) for a clean reload.

### B. JSON import (programmatic shape)

`POST /api/import` with any subset of:

```jsonc
{
  "profile": {            // full onboarding answers — skips onboarding
    "goal": "Get stronger", "experience": "Intermediate — 1–3 years",
    "daysPerWeek": 3, "equipment": ["Barbell & rack"],
    "limitations": "", "sessionMinutes": 60
  },
  "program": {
    "name": "…", "summary": "…", "rationale": "…",
    "weeklySplit": "…", "progressionRule": "…",
    "days": [{ "label": "Day 1", "title": "Push", "focus": "…",
      "exercises": [{ "name": "Bench Press", "muscle": "Chest",
        "sets": 4, "reps": "6-8", "targetWeight": "185 lb",
        "restSeconds": 150, "notes": "…" }] }]
  },
  "history": [{           // past workouts, stored as completed
    "title": "Push", "focus": "…", "dayLabel": "Day 1",
    "completedAt": "2026-11-24T17:30:00.000Z", "durationSec": 3300,
    "exercises": [{ "name": "Bench Press", "muscle": "Chest",
      "notes": "", "restSeconds": 150,
      "sets": [{ "reps": "6-8", "targetWeight": "185 lb",
        "actualReps": 8, "actualWeight": 185, "done": true }] }]
  }],
  "prs": [{ "exercise": "Bench Press", "weight": 225, "reps": 3, "date": "2026-11-10" }],
  "exerciseHistory": { "Bench Press": { "sessions": 12, "lastDate": "2026-11-24",
    "lastTopWeight": 185, "lastSets": [{ "reps": 8, "weight": 185 }], "maxWeight": 225 } }
}
```

The same shape at `DATA_DIR/import.json` applies once at boot (only
while no profile exists; renamed to `import.applied.json`).
A worked example lives in `tests/fixtures/sample-import.json`.

## Tests

```bash
npm test        # smoke + deploy + bodyweight + mobile + nutrition
```

Boots the real server on throwaway ports/data dirs and drives the
whole flow over HTTP, including loading the **real** Gravl CSV and
verifying the 75 sessions, the 2026-11-30 "Lower Body + Core"
session (Barbell Lunge 95/135/135, Leg Extension to 250), the
Leg Press 850 / Deadlift 495 PRs, and the reconstructed rotation.

## Deploy (Railway)

`railway.json` starts the app with `node server.js` (not `npm start`)
and health-checks `GET /healthz`. The process listens on
`0.0.0.0` and `PORT`, and exits 0 on SIGTERM so a redeploy is a
clean stop rather than a "Deployment crashed" email.

1. Railway project → service from this repo. If the dashboard
   overrides the start command, set it to `node server.js`. If a
   healthcheck path is set, use `/healthz` (the site root redirects
   to login when nobody is signed in, so it is the wrong check).
2. Add a **volume** and set `DATA_DIR` to that mount path
   (for example the volume is mounted at `/data` and
   `DATA_DIR=/data`). Without this, every deploy starts from an
   empty disk and the workouts are gone.
3. Do **not** set `PORT`. Railway injects it. A non-numeric PORT
   makes the process refuse to start.
4. Optional: `IMPORT_SECRET` (a long random string, only if you
   still feed imports from outside the app) and, to turn the AI
   on, `MODEL_API_KEY` or `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`
   (optional `AI_MODEL`).
5. The Gravl CSV ships in the repo and is restored once into the
   claim-owner account on boot. To load a newer export instead,
   `POST /api/import/gravl-csv` while signed in.
6. Open the URL on the iPhone → Share → **Add to Home Screen**.
   Sign in, and use Program → Workout Settings → Account to change
   the password or delete the account.
