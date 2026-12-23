---
"app-builder-lib": patch
"builder-util": patch
"electron-updater": patch
---

fix(deps): update semver to ~7.8.6 (GHSA-rfgr-cjwv-66j6) and tiny-async-pool to 2.1.0, which drops its semver 5 dependency. Bounded-concurrency work now goes through `mapConcurrently` in builder-util, which keeps the input order of results and the first-rejection behavior of tiny-async-pool 1.x.
