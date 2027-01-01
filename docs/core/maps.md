# Maps

## Current Pool

- Six authored map families (60 stage-specific battlefields): Basin Bash, Blackwater Lock, Cauldron, Cinder Switchyard, Mereopolis, and Signal Ridge.
- Each family has ten variants, eligible for the corresponding run stage (1–10).
- Compact, standard, and large boards with mixed east-west, north-south, corner, and center-ring deployments.
- Themes currently include ash, storm, dusk, and frost variants.

## Common Features

- Terrain mixes: road, forest, mountain, ridge, water, plain
- Economy and service buildings vary with mission type; Blackwater Lock and Signal Ridge each include neutral sectors, a hospital, and a repair station.
- Board sizes range from quick skirmish maps to wide, multi-front encounters
- Wider central route/bridge bands to avoid single-tile stall points
- Variable player production building assignments
- Every map exports a single goal definition through `map.goal`

## Goal Schema

- `map.goal.type`: `rout`, `hq-capture`, `rescue`, `defend`, or `survive`
- `map.goal.target`: `{ x, y }` for `rescue` and `defend`
- `map.goal.turnLimit`: positive integer for `defend` and `survive`

## Run Usage

- Each of the ten run stages draws from its eligible map variants. The authored bundle format is `ash-run-map-bundle-v1`. A family may reappear at a later stage with a stronger enemy roster.
- The active run consumes maps by index until clear or defeat.

## Blackwater Lock and Signal Ridge

- **Blackwater Lock (HQ Capture, 16 × 12):** two wide river crossings, neutral services, and escalating defenders (3 initial enemies at stage 1; 10 plus two reserves at stage 10). A one-shot timed reserve wave begins in stage 5.
- **Signal Ridge (Rescue, 18 × 12):** alternate north and south routes to the hostage building; 4 initial enemies at stage 1, increasing to 10 plus three pursuit reinforcements in stage 10. The one-shot extraction pursuit begins in stage 3 and triggers only when the hostage is picked up.
- Both retain their geographic layout across stages, use six authored player deployment tiles, and avoid preplacing player units. Their roster-cost/level pressure increases at every stage; this is a tuning proxy, not a guarantee of balanced difficulty. All twenty variants were validated in the map editor and captured for owner review. Full battle balance playtesting remains outstanding.
