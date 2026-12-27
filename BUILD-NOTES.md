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

## 2026-12-01 (night) — Round 3: one account, working better, more settings

Jordan's orders, in his order: "Fix the login and I should only
have one" (21:54), the wrong-account trap made unmissable (21:53),
then "I need the workout app working better with more settings"
(21:51). One release, built on verified master 6c244d15.

### 1) Owner account consolidation (the top item) + login fix

- **One-time server-side migration on boot** (`consolidateOwnerAccounts`
  in server.js), completion-flagged at `DATA_DIR/consolidation-v1.json`;
  a second boot changes nothing (the flag is the report: survivor,
  merged fields, deleted usernames, aborts). Runs where /data lives —
  no passwords, no IMPORT_SECRET needed.
- **Survivor = the Gravl claim owner** (users.meta.gravlClaimedBy).
  Username, password hash, history, program, settings untouched
  except merged-in fields.
- **Merge before delete, field-level:** for every other account, any
  profile field the survivor LACKS and the other HAS is copied over
  (survivor wins conflicts; the program only when the survivor has
  none, with its planned/active sessions). Every merged field is
  logged server-side. History is never copied or overwritten.
- **Delete after merge:** user record + account store + sessions,
  enumerated and logged by username BEFORE removal.
- **Safety abort:** a non-survivor holding history (completed
  workouts, PRs, or exercise-history entries) is left completely
  untouched — no merge, no delete — and logged loudly
  (`[consolidation] ABORT …`) and recorded in the flag.
- **Proof surface:** `GET /api/admin/accounts-summary` (IMPORT_SECRET
  header, or the claim owner's own session) returns usernames with
  counts only — workouts total/completed, sets logged in completed
  workouts, exercise-history size, PRs, hasProfile/hasProgram — plus
  the consolidation report. No hashes, no workout content.
- **Login fix:** sign-in with an unknown username returns, in plain
  words, "No account with that username — if you already have an
  account, it is under your original username." (The server already
  refused to auto-create on login; the message now says what
  happened and what to do.) Account creation stays the explicit
  "Create account" action on the login page; multi-user sign-up is
  unchanged for genuinely new people.
- **Wrong-account warning is now the safety net:** when an account
  has no completed workouts while the claim lives elsewhere, BOTH
  Today (top of the screen, with a Sign out button) and History say
  "Your history is on your other account — sign out and sign in with
  your original username to see it." The bootstrap condition is
  unchanged (round-2 tests pin it).

### 2) Part A — working better

- **Tap feedback:** a `withBusy` helper (disable + working label +
  "Didn't go through — tap to retry" on failure) now drives Start /
  Skip / coach Apply; the substitution swapper reports failures in
  words instead of swallowing them; settings save, onboarding build,
  regenerate, and finish already had busy states and keep them.
- **Generation + coach failures:** round-1 deadlines/fallbacks kept;
  a failed coach send now shows a plain-words notice WITH a Retry
  button and keeps the draft in the box. Never a spinner forever,
  never a blank.
- **Logging resilience:** every session change is written to a local
  draft (`localStorage wo_draft_<workoutId>`) BEFORE the server save
  is attempted; the save state is visible ("Saving…" / "Saved ✓" /
  "Couldn't reach the server — your sets are saved on this phone and
  will sync when you're back"); failed flushes retry on the next
  change and on the browser's `online` event; on open, a draft
  holding MORE logged work than the server copy is adopted and
  re-synced; the draft clears when the workout finishes.
- **Speed:** first paint is a skeleton of the Today screen instead
  of a blank/"Loading…" void while the bootstrap lands.

### 3) Part B — settings → effect map (all under Program → Workout Settings)

Every setting is per-account, server-persisted via POST /api/profile,
and wired to a behavior. Settings that change generation are in the
generation signature (saving them rebuilds the planned week);
display/session-only ones (units, rest duration/auto-start,
appearance) are NOT, so saving them never rebuilds the week.

| Setting | Effect |
|---|---|
| Units lb/kg | Display + input conversion at the glass. Weights stay stored in lb; kg mode converts every shown weight (set inputs, targets, History, PRs, share text) and converts typed input back to lb before saving. |
| Training days (which weekdays) | New weeks schedule their sessions onto the chosen weekdays, in order. Empty = the classic even spread. |
| Equipment access (Full gym / Dumbbells + bodyweight / Home minimal) | Generation (fallback picker AND the model prompt) only picks lifts whose equipment fits the preset tags; quick-swap substitutions respect it too. Overrides the free-form equipment list when a limited preset is chosen. |
| Rest timer duration (60/90/120/180s) + auto-start | The rest timer opens at the chosen duration; auto-start off = it opens paused (Resume starts it). |
| Warm-up sets on/off | When on, the day's first big lift gets two real ramp sets (~50% / ~75% of the working weight, flagged setType "Warm-up") in front of its work sets. Computed from the (history-seeded) working weight; an effort-cue target with no known weight gets none — no invented weights. |
| Progression pace | Scales the week-rollover step (below). |
| Cardio finisher (type + minutes) | When on, every generated training day ends with the chosen finisher pre-added; model programs get it appended by the settings enforcer too. |
| Exercise blocklist ("Never program these") | Fallback generation never picks them; model programs have them swapped out (or the slot dropped) by the enforcer; substitution lists (fallback AND model) exclude them; structured coach adds naming one are refused, and renames landing on one are skipped; the coach prompt carries the list as a hard rule. |
| Focused / excluded muscles | Moved to the TOP of Settings with one-line explanations ("Muscles you want MORE of…" / "Muscles to leave alone…"). Behavior unchanged (they already drove generation). |
| Appearance Light/Dark/Auto (default Auto) | Pins or follows the theme via `<html data-theme>`, applied pre-paint from a per-device mirror and re-applied from the account setting at bootstrap. Auto = the original follow-the-phone behavior. |

**Progression pace mapping** (the step added after a session where
every set was completed at the top of the rep range; a mostly-missed
session still backs off ×0.9 regardless of pace):

| Pace | Upper body (<100 lb / ≥100 lb) | Lower body (<200 lb / ≥200 lb) |
|---|---|---|
| Conservative | +2.5 / +2.5 | +5 / +5 |
| Standard | +2.5 / +5 | +5 / +10 |
| Aggressive | +5 / +7.5 | +10 / +15 |

Standard reproduces the pre-round-3 rule exactly on upper-body lifts
(95 lb bench → 97.5), so nothing changes for anyone who never
touches the setting. Lower body = Quads, Hamstrings, Glutes, Calves.
The same step drives the post-workout adaptation bump.

**Migration safety:** the profile write path carries every round-3
field through onboarding regeneration, and Jordan's saved values
(Push/Pull/Legs, General Fitness, Advanced, Consistent, 45 min,
sets [3,4,5], reps [8-12, 12-15], deload None, supersets ON, rest
timer ON) round-trip unchanged — proven in the suite on the
consolidated survivor, including an unrelated save afterwards.

### Proof (tests/round3-verify.mjs, 70 checks, ALL GREEN; smoke 191/191; fix-verify 33/33; round2-verify 48/48)

- Consolidation on a seeded 3-account volume (real Gravl CSV):
  before = claim owner (75 completed) + onboarded duplicate holding
  one stray setting (focused: Chest) + merlin-proof. After one boot:
  exactly ONE account (the claim owner), 75 sessions / 1,373 sets /
  128 exercises intact, focusedMuscles merged in and read back,
  both other usernames in the report's deleted list, survivor signs
  in with its own password, deleted duplicate gets 401, unknown
  username gets the plain-words message, a fresh account signs up /
  signs in / deletes itself, and a second boot leaves the flag file
  byte-identical.
- Safety abort on a second volume: a non-survivor with one completed
  workout is NOT deleted, is recorded under `aborted`, and still
  signs in with its history untouched.
- Settings effects, each flipped and regenerated on test accounts:
  training days land Mon/Wed/Fri only; Home minimal output contains
  only Dumbbell/band/bodyweight lifts; warm-up sets appear (2 ramp
  sets on the first big lift) and disappear with the toggle; the
  rower finisher pre-adds at 15 min to every session and removes
  cleanly; a generated lift vanishes from program + week when
  blocked; substitutions exclude blocked lifts; three accounts at
  three paces roll a beaten 200 lb bench to 205 / 202.5 / 207.5 lb;
  units/rest/appearance save with `regenerated: false` and read back.
- Model path (stub): a program containing a blocked lift is rebuilt
  without it; a structured coach add of it never lands; model
  substitutions lose it; both prompts carry the blocklist rule.
- Client: the served bundle carries the draft/busy/skeleton/banner/
  theme wiring; the units converters and draft helpers are extracted
  from the served file and executed (225 lb ⇄ 102.1 kg round-trip,
  draft write/read/clear, logged-data ranking).
- All testing on throwaway DATA_DIRs/accounts. Jordan's live data
  was not touched; the consolidation runs on the live volume at
  deploy time and is verified there via the accounts-summary surface.

## 2026-12-02 — Claim-owner credential reset (one-time)

Jordan forgot both the username and the password of the Gravl
claim-owner account, and there is no recovery email on file. Fix:
a one-time reset code, generated out of band by Merlin; only its
SHA-256 hash ships in server.js (CLAIM_RESET_CODE_HASH, with a
test-only env override of the same name so the suite can use a
throwaway code — the real plaintext exists nowhere in this repo).

- Login page: "Forgot your login?" (sign-in mode) → a reset screen
  explaining in plain words what it does, with code + new username
  + new password fields.
- POST /api/auth/claim-reset applies ONLY to the claim owner
  (users.meta.gravlClaimedBy — the consolidation's survivor): it
  renames the account, rehashes the new password (scrypt), carries
  the Gravl claim and the account's store to the new key, kills
  every session the account had, and signs the athlete in.
- The code burns permanently on use: DATA_DIR/claim-reset-used.json
  on the volume — restarts and redeploys can never re-arm it. The
  flag check runs before everything, forever.
- Form mistakes never spend the code: the new username/password
  are validated (format, length, not-taken) only AFTER the code
  verifies but BEFORE anything is applied or burned.
- Wrong codes: plain-words 401, per-IP rate limit (5 fails / 15
  min → 429, even for the right code inside the window). The code
  itself is never logged — only success/failure + timestamp.
- No claim owner on the volume → 409 refusal, nothing burned.

Proof: tests/claim-reset-verify.mjs 23/23 (full cycle on the real
Gravl CSV: history + program ride to the new username, old
username/password/session dead, second account untouched, second
use refused, burn survives a restart; rate-limit and no-owner
volumes). Regressions: smoke 191/191, fix-verify 33/33,
round2-verify 48/48, round3-verify 70/70.

## 2026-12-02 — Account merge v2 + claim-reset v2

Round 3's consolidation trusted the Gravl claim flag to name the
survivor and refused to touch a history-holding non-survivor. On
the live volume Jordan still landed on an account whose History
reads "Nothing logged yet" — the claim flag alone does not prove
where the data lives. His ruling: "Merge the 2 accounts."

- Boot-time merge (mergeAccountsV2, after the v1 consolidation),
  completion-flagged at DATA_DIR/merge-v2.json — the flag file IS
  the report (before-counts by username, what merged, conflicts,
  after-counts, deleted usernames), echoed by
  GET /api/admin/accounts-summary.
- Every store on the volume is enumerated: user accounts,
  orphaned account stores (no user record), and the unclaimed
  pool — the last two can donate history but never survive.
- Survivor = the account with the most completed workouts
  (tie-break: claim owner, then most logged sets). The union:
  workouts by session identity (id + date + title); conflicts
  keep the version with more logged sets, under the survivor's
  existing id; id collisions renumbered, never dropped. PRs
  strongest per exercise; exercise history larger per exercise
  with best-ever weight the max of both; program the survivor's
  (or the first donor's when it has none); profile/settings
  fill-missing only. The Gravl claim flag lands on the survivor.
- Claim-reset v2: a fresh one-time code (SHA-256 hash only;
  CLAIM_RESET_CODE_HASH_V2 is the test-only override) at
  POST /api/auth/claim-reset-v2, burn flag
  DATA_DIR/claim-reset-used-v2.json, targeting the account
  holding the claim flag — post-merge, that is the survivor.
  Works whether or not the v1 code was ever used. The login
  form tries v2 first and falls back to the v1 door on a 401
  only, so an unburned v1 code still works. Both doors share
  one handler factory; v1 semantics are unchanged.

Proof: tests/merge-v2-verify.mjs 37/37 — three seeded shapes
(history on the claim owner; history on the NON-claim account,
claim flag moving to it; split history 50+25 with a degraded
overlapping session) all land on exactly one account with exact
union counts (75 / 1,373 / 128 on the real Gravl CSV), the
survivor's own credentials signing in, the v2 reset targeting
the survivor, and second boots byte-identical. Round-3's K2
expectations were updated to the combined behavior: the
consolidation still aborts on a history holder, and merge v2
then folds it in. Regressions: smoke 191/191, fix-verify 33/33,
round2-verify 48/48, round3-verify 71/71, claim-reset 23/23.

## 2026-12-02 — Owner data readout + Admin console

Merge v2 shipped and ran, but Jordan — signed in — still saw
"Nothing logged yet," and the merge report sits behind the
IMPORT_SECRET door, which is closed from the agent's seat. The
truth now comes from inside his own session instead.

Read-path audit first (why this build is a readout, not a
rewrite): the History tab lists GET /api/bootstrap's workouts
filtered on status === 'completed', straight from the signed-in
account's store in stores.json. Merge v2 unioned into that same
array, in that same file, keyed by that same user key, counting
on that same status string; the Gravl import writes that same
status. No pagination, no date window, no client-side caching
of bootstrap (localStorage holds only appearance + in-progress
set drafts), boot order migrate → consolidate → merge, and the
load-time seeds never touch completed workouts. There is no
field, collection, or filter mismatch to fix — so what remains
is WHICH account/store his session reads and what the merge
actually found live, and that is exactly what these surfaces
show.

- GET /api/me/data-summary (session auth, no secret): the
  caller's OWN counts — completed workouts, set rows, exercise
  count, PRs, program name, claim flag — plus the merge report
  summary. One helper (accountDataSummary) feeds it, the
  console, and matches accounts-summary's math, so every
  surface agrees by construction.
- History tab: "On the server for this account: N workouts ·
  M sets · K exercises" at the top (and inside the empty-state
  card when the list is empty), plus "Accounts merged into
  this one: …" when the merge deleted accounts.
- GET /api/admin/console (session auth + claim holder only,
  else 403): every account on the volume with the same counts
  (current account marked), stray stores and the pool when
  they hold anything, the merge report (before per account,
  deleted, claim move, conflicts resolved, after), and the
  consolidation report's survivor/deleted/aborted. Bootstrap
  now carries isOwner; the Admin nav item renders ONLY for
  the owner. Read-only throughout — nothing here writes.

Proof: tests/data-summary-verify.mjs 23/23 — a post-merge
volume (survivor 75/1,373/128 + a second account + reports on
file): signed-out 401s, non-owner gets its own zeros, a 403
from the console, and no isOwner flag; owner counts match
accounts-summary to the digit; and an end-to-end run of the
real merge (history on the non-claim account) where the
survivor's bootstrap — the History list payload — carries all
75 sessions and readout + console agree. Regressions: smoke
191/191, fix-verify 33/33, round2 48/48, round3 71/71,
claim-reset 23/23, merge-v2 37/37.

## 2026-12-02 — Gravl history restore (reload the backup into the claim owner)

The merge chase ended with Jordan claim-resetting into the
claim-owner account and finding it EMPTY — the history the
earlier rounds chased across accounts was not in that store,
wherever else it may sit. Jordan's ruling (07:38 CT): "Reload
all of the information from gravel." So the restore stops
chasing and puts the backup there directly.

- Boot-time, once, flag-guarded at
  DATA_DIR/restore-gravl-v1.json (the flag file IS the report:
  source counts, before counts, what was added, after counts).
  Runs after mergeAccountsV2 in the boot sequence.
- Source: the shipped official Gravl CSV export,
  gravl-injection/gravl-workouts-2026-12-01.csv (already
  tracked in the repo; blob identical to the local backup),
  parsed by the same gravl-csv.js the import door uses.
  Verified real counts: 75 sessions / 1,373 set rows / 128
  exercises / 106 PRs, program "My Gravl Rotation", derived
  profile — nothing invented, all from the export.
- Target: the CLAIM OWNER's store (users.meta.gravlClaimedBy —
  the account the claim-reset lands on). No claim owner yet →
  left unflagged so a later boot can still run it.
- Union + dedupe, never a blind overwrite: sessions match by
  date + title identity (the backup carries no store ids); an
  existing session is never duplicated; on conflict the
  version with more logged sets wins under the existing id.
  PRs and exercise history merge per exercise via merge-v2's
  unionIntoStore (strongest PR, larger history entry,
  best-ever weight preserved). The program and derived
  profile land only when the account lacks them, through
  applyImport, so the stored shape (and first planned week)
  matches the original injection. End state for the claim
  owner: the backup's totals exactly.
- Safety gate: if the claim owner's store holds completed
  sessions that are NOT in the backup (a foreign data set —
  the smoke suite's legacy fixture is exactly that shape),
  the restore leaves it completely untouched and unflagged.
  This reload only ever tops up an empty or Gravl-only store.
  (Found the hard way: the first cut reloaded into the smoke
  fixture's legacy account and broke its "data carries over
  intact" checks; the gate is the fix, and smoke is green
  again unmodified.)

Proof: tests/restore-gravl-verify.mjs 23/23 — (A) empty
claim owner → the real bootstrap payload carries exactly
75 completed / 1,373 sets / 128 exercises / 106 PRs, report
before 0 → after exact, History readout agrees; (B) claim
owner already holding 25 of the sessions, one degraded →
50 added, the fuller backup version wins the overlap, zero
duplicates, totals exact; (C) second boot no-op, report
byte-identical; (D) a non-owner account byte-identical,
still signs in to only its own data (the scenario pre-writes
the consolidation + merge flags to mirror the live volume,
where both already ran); (E) foreign-holding claim owner
skipped, untouched, unflagged. Regressions: smoke 191/191,
fix-verify 33/33, round2 48/48, round3 71/71, claim-reset
23/23, merge-v2 37/37, data-summary 23/23.

## 2026-12-27 — Meal prep and fitness coach

The workout app now also tracks food for body recomposition: a daily
macro log (protein first), a weekly plan of 2–3 batch mains plus
grab-and-go high-protein options, and a grocery list built from that
plan. Data stays per account in `DATA_DIR/stores.json`. "Today" uses
the same phone timezone as workouts. The coach, when a model key is
set, sees today's calories/protein, the meal plan, and workouts.
Without a key, the built-in meal plan still works. No new env vars.

Phone nav is Today / Eat / Prep / Coach / More. Program, History,
and Sign out live under More so the bar fits a 390-wide screen.
