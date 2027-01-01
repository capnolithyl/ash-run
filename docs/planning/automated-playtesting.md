# Automated run-mode playtesting

## Purpose

Player-side AI can play the real ten-stage run loop in Node without a display,
Electron, LLM, account, or player save. This is a balance and exploit probe,
not a replacement for human testing. It does not change enemy AI, map data,
combat balance, upgrade eligibility, or victory rules. The existing
`test:playthrough` forced-outcome smoke test is separate and is **not** balance evidence.

### Quick commands

Run from the repository root with Node 22+ (no rendering dependencies needed):

```bash
npm run test:simulate -- --help
npm run test:simulate -- --profiles balanced,aggressive,defensive --loadouts balanced,assault,motorized --seeds 3 --jobs 3
npm run test:simulate -- --profiles afk,passive,cheese,turtle,avoiding --loadouts balanced,assault --first-goal survive --seeds 3 --jobs 3
npm run test:simulate -- --profiles aggressive --loadouts balanced --seed-start 1 --seeds 1 --jobs 1
```

The full default matrix is ten profiles, three loadouts, one seed, one
commander, two parallel workers. Specify `--seeds 10` for ten matched seeds
per profile/loadout/commander, not ten total runs. Try a small batch first;
the real enemy tactical planner can take several seconds per turn.
Use distinct `--out` directories for before/after runs. The default creates
a timestamped directory in ignored `playtest-results/`.

Options:
- `--profiles`: balanced, aggressive, defensive, passive, cheese, turtle,
  avoiding, weird, nonsense, afk; optional pacifist and speedrunner.
- `--loadouts`: balanced, assault, motorized, infantry, swarm (25 low-cost
  Grunts, a deliberately extreme legal opening), ranged, support, heavy, air.
  Tier 0 uses the actual starter roster and 2,500 budget. Set `--tier 1|2|3`
  to represent a legitimately unlocked unit tier; unavailable drafts are
  setup errors, never silently substituted. Heavy/air require tier 3;
  ranged/support need their corresponding unlocks.
- `--commanders atlas,viper,rook` compares unlocked starting commanders.
- `--seed-start`, `--seeds`, `--agent-seed` support repeatable paired comparisons;
  `--first-goal survive` or `--first-family cauldron` filters genuine generated
  **starting seeds**, not injected map sequences. For maps not yet bundled,
  test the candidate content branch. A seed's schedule can change when the map
  pool changes, so consult the recorded mapSequence before comparing.
- `--jobs 1..32`, `--max-turns` (35 completed player turns/map by default),
  `--max-actions` (500/map), `--max-enemy-steps` (100/turn, the normal controller
  step cap), `--timeout-ms` (180,000/run). Limits are diagnostic stalls, not losses.
- `--fail-on-afk-win` makes a batch fail if an AFK survival win is observed.
  This is intentionally opt-in until the owner fixes/reviews the baseline.

### How policies differ

| Profile | Intent |
|---|---|
| Balanced | Compare legal moves, combat forecasts, supply, capture and goals |
| Aggressive | Pursue contact and kills, accept greater retaliation risk |
| Defensive | Preserve health and resources, favor cover while advancing |
| Passive | Stationary legal attacks/service; no voluntary movement |
| Cheese | Rush capture/rescue objectives; exploit distance and corners in survive |
| Turtle | High cover and resupply priority, defensive survival behavior |
| Avoiding | No initiated attacks, prioritize avoiding threats |
| Weird | Favor capture, support, transport, and seeded score perturbation |
| Nonsense | Random legal moves/actions; may end turn early |
| AFK | Exactly End Turn in battle; legal reward decisions between maps |
| Pacifist / speedrunner | Noncombat objectives / prioritize objective completion |

Actions use the production movement search and combat forecast, not game RNG
or unrevealed wave schedules. Movement, wait, attacking/counterattack,
capture, supply, support/medpack/extinguish, transport boarding/unloading,
rescue/drop-off, power activation and optional slipstream resolve through the
production BattleSystem. Capture uses GameController so Intel/XP is not
omitted. The normal controller buys/names the squad, persists losses, awards
Intel, advances maps, selects reward cards, equips/discards gear and names
reinforcement recruits. Level-ups are acknowledged through the game's
normal presentation-queue operation. The headless adapter omits only UI,
animation waits, real disk saves and forced-pass recovery on enemy timeout;
enemy power, action planning, recruitment, reinforcement waves, income,
statuses, turn countdowns and victory resolution run the original methods.
A timeout/error is reported rather than causing an artificial win.

For deterministic execution, each isolated Node worker seeds the clock used
for run creation and the UUID source used for identities; restores both
afterward. The policy uses its own seeded generator, independent of the game.
No rules or RNG are modified in production. Repeat the same configuration
and source revision to compare trace digests; timing-limited runs may diverge.
Default fresh meta unlocks are independent for every run; no accumulating
meta currency or accidental real saves.

### Reports

Each case is written immediately as `case-NNNNN.json`; a completed batch also
contains `report.json`, `summary.md` and `runs.csv`.

- Runs/clears/defeats/stalls/errors, maps cleared, Intel earned, turn counters,
  headless duration, actual starting roster, costs and full map sequence.
- Per stage/variant/mission counts and conditional win rate, mean turns,
  losses, survivors and Intel. No extrapolation when later stages have zero
  sample size. Actual playtime must be calibrated with human sessions;
  simulation milliseconds are not human minutes.
- Legal player actions with coordinates, target, turn, movement and attack
  counts; strike damage (not all status damage), first contact/damage, damage-
  free turns, opening and ending unit types, level carryover, loss counts,
  offered/selected rewards and gear decisions. Reward IDs for recruits are
  grouped by unit type in aggregate. JSON includes exact IDs for debugging.
- AFK survival wins, damage-free avoidance wins, repeated visible states,
  no-contact stalls and harness errors. Treat them as investigation leads
  rather than automatic balance changes. Resolved-only clear rates exclude
  errors and stalls; Intel from stalled attempts is separately reported.
- Reproduce a case using the exact config/seed, commander, tier and loadout.
  Compare map schedule and trace digest; report mismatches explicitly.
  Replay UI, visual autoplay, full late-stage survival fixture coverage,
  richer human-like lookahead, fixed reward lists, human calibration and
  CI statistical gates are future work.

### Initial evidence (January 1, 2027)

Original main at c97c3d1, before the two additional map families were merged.
Small exploratory matched runs (not statistically meaningful):

- Aggressive, Balanced draft, Atlas, seed 1: legitimate seven map clears,
  35 Intel, 52 summed in-game turn counters; lost Basin Bash stage 8.
  Runner went through seven real upgrade/replacement/reward decisions. No
  forced outcomes. The same run initially exposed a harness terminal
  slipstream bug; it now permits a normal victory with the optional
  slipstream choice still pending, as the game does.
- Cauldron stage 1 (seed 3), AFK, Atlas: both Balanced and Assault drafts
  cleared after seven End Turn actions and zero other discretionary battle
  actions. Balanced lost six of seven units; Assault lost four of six.
  This fails the desired no-AFK-win survival criterion even though it is
  far from damage-free. Both runs subsequently stalled at Cinder Switchyard
  stage 2 with no player damage observed: investigate the remaining air units
  and enemy engagement/reachability. Do not alter objective rules yet.
- Deliberately weak/random profiles and legitimate defeats are useful samples.
  Credit and balance claims require substantially more seeds, commanders,
  loadouts and later-stage access. Do not claim the final three maps were
  reached in the above baseline.

- Candidate map pool including PR #51 (head 7e1ab8f), tested separately:
  Blackwater Lock stage 1, aggressive/Atlas/Balanced, seed 5, was captured
  legally; that run cleared seven maps and earned 73 Intel (38 capture,
  35 map-clear). Signal Ridge stage 1, same policy/draft, seed 1, was
  won by actually rescuing and delivering the hostage; that run earned
  15 Intel and lost its second map. The capture, rescue, drop-off and
  transport paths therefore executed on real authored objectives. Gear
  equipment was exercised on main with aggressive/Assault and
  aggressive/Motorized; reinforcement naming and passive cards were
  exercised in the seven-clear run.

Acceptance regression: node --test tests/automatedPlaytesting.test.js checks
normal purchase affordability, profiles, genuine AFK behavior, deterministic
trace digest, active play and legal reward offers, and correct AFK flagging.
The tool lives under scripts/; it has no production UI or bundle dependency.

CI follow-up: the enemy transport boarding scorer now compares the passenger’s original position against the transport destination, preserving the existing cargo/drop-off behavior. Earlier pilot results predate that AI fix; rerun matched scenarios before comparing balance.
