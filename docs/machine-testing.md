# Test batteries

Truco uses [[../../../libraries/mecha/docs/machine-testing|Mecha's machine-test contract]] for generated, authored, SQL, and browser cases. An authored case has a stable identity, host, isolation declaration, and required oracle. Generated arrow coverage never replaces that oracle.

## Profiles and evidence

Checks are organized across standard `lint`, `test`, and `integrate` verbs rather than custom verbs:

- `./saytw lint` runs read-only static checks with no runtime I/O, including `test-lint` (`deno lint` on the test and battery helpers).
- `./saytw test` runs offline checks including `mechaLocalCoverage` on PGlite and `screenGuardBoundaries` in Linkedom, alongside `arena`, `fuel_mutations`, `online_machine`, and `mechaCoverage`.
- `./saytw integrate` adds loopback-network, shared report output (`BATTERY_REPORT_DIR=.pronto/development/batteries`), Docker, native SQL, and cluster/Chromium suites (`check-mecha-native`, `online_integration`, `replay`, `acceptance`, and `visual`).

When `BATTERY_REPORT_DIR` is set (under `./saytw integrate`), battery reports live in `.pronto/development/batteries/`. They retain case histories, obligations, evidence, failures, and advisory timing.

## Machine roots and SQL coverage

`tests/mecha-roots.json` supplies valid initial witnesses for all five Mecha reducers (`truco_match`, `truco_presence`, `truco_challenge`, `truco_voice`, `truco_call`):

- `mechaCoverage` (`tests/mecha-coverage.test.ts`) exercises all five reducers in-memory against their pure charts and replays every generated `TestCase` from its initializer.
- `mechaLocalCoverage` runs `tests/mecha-coverage.integration.test.ts` on PGlite (seeded from the in-process JS reducers under PostgREST-style role switching and timer triggers), and records generated histories in `.pronto/development/mecha-local-coverage.json`. The native check explores independently on the cluster’s PostgreSQL. Cross-machine SQL guards such as `truco_voice.maySit` and `truco_challenge.mayAccept` require multi-machine rows provisioned in `online_integration`, so they remain documented SQL gaps under isolated single-machine coverage rather than execution failures.
