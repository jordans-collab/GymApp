# Build notes — workout app, standalone web version (2026-12-01)

## What was built

`~/workspace/business/workout-app-web/` — a faithful port of the
workout-app Space (`~/workspace/ts-spaces/workout-app`: React client +
`server/src/actions.ts`) to a standalone Express app on the
investing-game pattern (JSON store in `DATA_DIR`, scrypt first-run
password, httpOnly sessions, generated PWA icons, pass-through
no-cache service worker). Client rewritten in vanilla JS
(`public/app.js`) with the Space's exact screens, words, and flows;
styling carries the Space's theme variables (Barlow/Barlow Condensed,
light/dark by phone setting).

Not deployed; no GitHub repo created — both are Jordan's steps
(README has the deploy checklist).

## Ported cleanly (1:1 with the Space)

- Onboarding (goal / experience / days / equipment / session length /
  limitations) → program + first week, with the Space's exact prompts.
- Workout lifecycle: start (demotes any other active), debounced
  set-log saves, finish → next-session adaptation (incl. cloning a
  fresh week when the current one runs out), skip, delete.
- Rest timer (opens on set check-off, +30s / pause / done).
- Substitutions sheet (reason chips → alternatives → one-tap replace
  keeping set structure) and coach chat (quick-ask chips, suggestion
  cards with Apply, applied state).
- Program tab (rationale, progression rule, profile grid, day cards,
  regenerate-with-steer, edit answers, two-tap start over).
- Today stats (streak, this-week count, weekly volume), Coming up
  list, adaptation flash + log — same math as the Space.
- All 12 server actions map 1:1 to REST routes; the data model is the
  Space's five tables as arrays in `store.json`.

Small deliberate deviations:
- `workouts` bootstrap output also carries `durationSec` (the Space
  stored it but never exposed it; Gravl history has real durations).
- The onboarding form pre-fills from an existing profile when editing
  answers (the Space started from defaults).

## The old Space's data — verified, nothing to migrate

- `~/workspace/space_data/workout-app` holds only build preview
  images (see `gravl-injection/space-data.json`).
- The Space's `app.db` (read-only check): **0 rows** in profile,
  programs, workouts, adjustments, coach_messages. Jordan never
  completed onboarding and never logged a workout in the Space.
  Confirmed — the Gravl CSV is the only real history that exists.

## Gravl injection — wired to the real export

Canonical source: `gravl-injection/gravl-workouts-2026-12-01.csv`
(Jordan's own export, copied from `~/workspace/user/files/`).
`gravl-csv.js` parses the set-level export into:

- **History**: 75 sessions, 2026-05-23 → 2026-11-30, full set detail
  (incl. set type — warmups are flagged in the stored log).
- **PRs** (derived max weight per exercise): Leg Press 850 ×8
  (2026-10-13), Hack Squat 585, Deadlift 495 ×7 (2026-06-24), …
- **Per-exercise history + current working weights** for all 128
  exercises (last session, its sets, its top weight, all-time max),
  exposed as `exerciseHistory` in `/api/bootstrap`.
- **Reconstructed current program** ("My Gravl Rotation") from the
  most recent ~3 weeks (window 2026-11-10 → 2026-11-30): days in
  rotation order with each exercise's sets/reps/top weight from that
  day's most recent session. Clearly labeled as reconstructed from
  actuals wherever it appears.
- **Derived profile**: only days/week (~from frequency) and session
  minutes (median) — goal/experience/equipment/limitations are not
  in the export and were left blank, never guessed.

Doors: `POST /api/import/gravl-csv` (session or `IMPORT_SECRET`
header), `DATA_DIR/gravl.csv` boot seed, plus the generic JSON
import (`POST /api/import`, `DATA_DIR/import.json`) documented in
the README. The CSV import stands entirely on its own — no Gravl
connection needed.

**MCP-only remainder:** the Gravl MCP connect (OAuth) is still
pending Jordan's approval. If it lands later, the only things it can
still add are Gravl's own **program templates and account settings**
(the names/structure Gravl itself stores, plus any profile fields
he entered there). Everything the CSV carries — history, PRs,
working weights, the rotation — is already in without it.

## AI engine — live vs pending (honest list)

`ai.js` keeps the Space's prompts/shapes verbatim and calls a real
model when `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` is set on the
server. **No key exists in this environment, so the live path is
implemented but unverified against a real provider** — it needs a
key at deploy time (README lists the env vars).

Without a key, the fallbacks are programmatic and self-labeling
(program template, rule-based adaptation, library substitutions,
and a coach that plainly says it isn't connected). No AI output is
faked anywhere in the UI; program/adjustment records carry a
`source` field (`ai` / `fallback` / `import`) and the Program tab
says which one built what it shows.

## Tests

`npm test` (`tests/smoke.mjs`) — **62 checks, all green.** Boots the
real server five times on throwaway ports/data dirs: full core flow
on the fallback engine, the JSON import shape, the **real** Gravl
CSV (75 sessions; 2026-11-30 "Lower Body + Core" verified set by
set — Barbell Lunge 95/135/135, Leg Extension to 250, 61-minute
duration; PRs Leg Press 850 / Deadlift 495; reconstructed rotation
carrying the same working weights), the boot seed loader, and the
PWA shell (manifest name "Workout"/standalone, pass-through SW,
real PNG icons, login bounce).

Not verified (no browser here): visual layout at phone width and
the iOS Add-to-Home-Screen flow itself — the markup/CSS mirror the
Space (which was phone-audited) and the investing app (which Jordan
installed the same way), but a human tap-through after deploy is
still owed.
