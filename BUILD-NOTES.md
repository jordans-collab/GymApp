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

---

## 2026-12-01 (evening) — Gym fix: slow builds, splits, update loop, "nullnull"

Built + verified LOCALLY by a subagent; NOT pushed (parent pushes from
the main session). Files changed: ai.js, server.js, public/app.js,
plus new tests/fix-verify.mjs. Jordan's live data untouched — every
test ran on throwaway accounts in temp DATA_DIRs.

### Root causes found
1. "Load failed" + slow builds: generation had NO timeout anywhere
   (client fetch or server model call). A ~2-minute model call in the
   iOS webview dies as a fetch TypeError "Load failed", and the UI
   repeated that raw error. Prompts were also fat: a Gravl-history
   regenerate prompt measured 25,592 chars (~6,400 tokens) — per-set
   prose in every digest line plus per-set prose for recent sessions.
2. "Doesn't know splits": the onboarding questionnaire had NO split
   question, and POST /api/onboarding replaced the saved profile with
   only the 6 basic answers — wiping the saved split/schemes/toggles —
   then generated from the blank form. (Also explains Jordan's
   screenshot: 60 min shown instead of his saved 45, goal prefill
   missed on a case difference.)
3. "Doesn't update the workouts": completing a workout only adapted
   the NEXT day in line (a Push performance vs Pull exercises = no
   overlap = no change), and when the week rolled over the new week
   was cloned from the program's ORIGINAL targets — progression
   evaporated. The AI adapt path could also hang the Finish button.
4. "nullnull": Element.replaceChildren()/append() stringify null
   arguments into literal "null" text. The onboarding screen passes
   two ternary-nulls (pending note, equipment warning) → "nullnull"
   exactly under the Build button. Same pattern in Workout Settings,
   the Program tab header, and the substitution sheet.

### Fixes
- ai.js: fetchWithTimeout on every model call (generation 110s,
  other calls 60s, env-tunable AI_GEN_TIMEOUT_MS / AI_CALL_TIMEOUT_MS);
  max_tokens 4096 on generation-shaped calls. Split plans are now
  computed deterministically (splitDayPlan): Push/Pull/Legs,
  Upper/Lower, Full Body, Body Part, the new PPL+Upper/Lower, and
  Custom (athlete's own day names). When a split is set, the prompt
  carries a NON-NEGOTIABLE day-structure block, a wrong structure
  gets one corrective retry, and the result is normalized onto the
  plan regardless (rename/reorder/fill/drop). Any model error or
  timeout returns the history-seeded template program — generation
  never throws for a model failure. adaptNextSession validates model
  output (must cover >= half the planned lifts) else uses the rules.
  New progressedTargetFor(): the shared progression rule (+2.5/+5 lb
  when every set is done at the top of the range; x0.9 when most
  sets were missed; else last top weight).
- server.js: split options += 'Push, Pull, Legs, Upper, Lower' and
  'Custom' (+ splitCustom on the profile). Onboarding MERGES: the
  form's basics layer over the saved settings; split/schemes/
  supersets/focus/exclusions survive and drive generation.
  History digest lines are compact (all 128 exercises kept; per-set
  prose dropped) and recent sessions render one line per exercise
  (3 sessions) — regenerate prompt 25,592 -> 16,610 chars (-35%).
  Week rollover + program install now seed every exercise's target
  weights from actual logged history via progressedTargetFor
  (imports stay verbatim).
- public/app.js: api.call has a 150s deadline (coach 100s) and
  human errors ("could not reach the app — check your connection…"
  / "that took too long — the coach may be busy…") instead of the
  raw "Load failed". els() null-filter guards every multi-child
  append/replaceChildren (kills "nullnull" app-wide). Onboarding
  asks Training split (chips incl. PPL+Upper/Lower and Custom with
  a day-names field), prefills from saved settings (goal matched
  case-insensitively — Jordan's 45 min now shows), and its pending
  copy honestly says a build can take up to a minute. Settings uses
  the same split list/labels and saves splitCustom.

### Proof (tests/fix-verify.mjs, 33 checks, ALL GREEN; npm test 191/191 green)
- Splits (fallback + stub AI): PPL/3d -> [Push, Pull, Legs];
  Upper/Lower/4d -> [Upper A, Lower A, Upper B, Lower B];
  PPL+UL/5d -> [Push, Pull, Legs, Upper A, Lower A]; Custom ->
  the athlete's own day names verbatim. A stub model returning
  wrong titles gets corrected by retry, and normalized onto the
  split even when it never complies.
- Settings loop: save Settings (Upper/Lower, sets [4], supersets,
  focus Back) -> program rebuilds on Upper/Lower; re-run the
  questionnaire with basics only -> split/schemes/focus all survive
  and the new program still follows them.
- Update loop: week-1 Push bench starts at the generic "RPE 7" cue;
  log 4x8 @ 95 lb (top of range, all sets done), finish the week ->
  week-2 Push bench target = 97.5 lb. Log only 1 of 4 sets @ 95 ->
  week-2 target = 85.5 lb.
- Timing: stub model at 1.2s -> onboarding round trip 2,412ms.
  Hanging model (30s) with a 3s server deadline -> onboarding
  returns 200 in 3,013ms with an honestly-sourced fallback program
  that still honors the split. Build can no longer dead-end.
- Caveat: no AI keys exist in the build VM (and its proxy blocks
  api.meta.ai), so live Meta timing was not measurable here — the
  timing proofs run against a local stub Meta endpoint. The
  user-facing guarantee (deadline + instant fallback) holds
  regardless of provider speed; re-time once after deploy.

## 2026-12-01 (late evening) — Round 2: coach edits that apply, history scope, quick edits

Jordan, using the app live at the gym, reported: (1) "remove all
barbell exercise and replace them with smith machine exercise" —
nothing changed; (2) "add 20 minutes on the treadmill at 10
incline" — nothing changed; (3) "the workout history is gone";
(4) "it also needs quick edits for the workout of the day".

### Root causes found
- Coach edits (1+2): /api/coach/send never mutated anything. It
  stored a *suggestion* behind a separate Apply tap, for exactly ONE
  workout; the program template (structureJson) was never edited, so
  future weeks cloned the old lifts back. The AI library contained
  zero Smith-machine and zero cardio entries, so the model had
  nothing to swap to. Coach output was used raw, unvalidated.
- Apply data loss: /api/coach/apply rebuilt the active workout via
  toLogged(...), wiping sets already logged in that session.
- History (3): data is strictly per account. Bootstrap/History read
  the signed-in account's own store; the Gravl import belongs to the
  first account that claimed it. Live probe of /api/auth/status:
  { hasAccounts: true, gravlClaimed: true } — the pool WAS claimed.
  Round 1 had already caught Jordan's in-app-browser context
  returning program: null (a different/fresh account context). So:
  history intact server-side under the claim account; a second
  account context shows an empty History with no explanation.
  Proven with the real CSV on a throwaway volume (below).
- Adjacent crash found by the new stub tests: a well-formed model
  JSON of the wrong shape passed through normalizeProgram and
  crashed installProgram (gen.days undefined), killing the server
  during onboarding.

### Fixes
- Coach edit engine (server.js): detectCoachEdit() deterministically
  parses the common phrasings (equipment swap A→B, add <device> for
  N minutes [at incline/speed], remove equipment/exercise) and
  applyProgramEdit() executes against the active program's
  structureJson AND every planned/active workout of that program.
  Completed/skipped workouts are never touched. Renames are
  mechanical (equipment word swapped in the name) so sets, reps,
  targets and logged actuals ride along; adds are idempotent. The
  coach's reply gains a factual server-written summary ("Swapped N
  barbell exercises for Smith Machine versions across D program days
  and W upcoming workouts. Completed history is untouched.").
  A model-supplied structured `edit` (new COACH_SHAPE field,
  sanitizeCoachEdit in ai.js) is honored as a second source; an
  executed edit supersedes the legacy one-workout suggestion from
  the same reply.
- ai.js: EXTRA_LIBRARY — 8 Smith Machine lifts + Treadmill /
  Stationary Bike / Rowing Machine / Stair Climber — served to the
  quick-edit picker via GET /api/exercises, deliberately kept out of
  the generation library so program building is unchanged.
- /api/coach/apply now preserves logged sets for exercises that
  survive an adjustment.
- POST /api/admin/coach-edit — Merlin's door: IMPORT_SECRET-gated
  (or the claim owner's session), same routing as the data imports,
  body { edit } or { message }. Applies Jordan's standing edits to
  his real program server-side once he says go; NOT run against his
  data in this round.
- History scope: bootstrap now returns historyHint when this account
  has zero completed workouts but the Gravl claim owner's store
  holds them (count only, no content); the History tab explains the
  data lives on the first account and to sign in with that username.
  Signup (when accounts exist) warns a new account starts empty.
- generateProgram: a normalized program with no usable days array
  now falls back to the template instead of crashing onboarding.
- Quick edits (public/app.js sessionView): "Edit workout" mode on
  the Today/live screen — per-exercise Swap (searchable library
  picker sheet), Remove, per-set target reps/weight inputs, +/−
  sets, "+ Add exercise" (picker), "+ Cardio finisher" form
  (minutes / incline / speed → Treadmill entry; re-adding updates
  the existing one). All changes ride the existing debounced
  persist (POST /api/workouts/:id/update) — server-saved, survive
  reload, no AI round-trip.

### Proof (tests/round2-verify.mjs, 48 checks, ALL GREEN; npm test 191/191; fix-verify 33/33)
- History: real CSV boot-seeded → claim owner sees 75 completed
  sessions across 7 month groups (May–Nov 2026); a second account
  sees 0 + historyHint { claimedByOther, claimedWorkouts: 75 };
  owner unaffected. The IMPORT_SECRET re-import path also proven on
  a fresh volume (401 without the secret; 75 sessions / 106 PRs
  with it; next signup claims them).
- Coach acceptance (fallback engine, Jordan's exact words):
  barbell→Smith rewrites template + scheduled workouts, sets/reps
  carried over, a completed barbell workout stays verbatim; the
  treadmill message appends Treadmill 20 min / Incline 10 to every
  program day and scheduled workout, and re-asking is a no-op.
  Admin door: 401 without the secret; with it, the same edits apply
  (round-trip smith→barbell + structured remove both verified).
- Stub model: a model-supplied structured edit executes; apply
  preserves a logged set (done, 8 @ 185) through an adjustment;
  /api/exercises serves Smith + cardio; a hand quick-edit persists
  across a re-read.
- All testing on throwaway DATA_DIRs/accounts. Jordan's live data
  was not touched; the only live call was a read-only
  GET /api/auth/status.
