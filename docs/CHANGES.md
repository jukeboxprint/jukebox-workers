# Changes

## Unreleased

- Follow-ups from review: `envSecrets` also treats a name with `PAT` as a whole word (`GH_PAT`, `PAT_DEPLOY`, never
  `PATH`) as a secret name; the version poll stops at once on HTTP 401/403 (a token problem does not heal in 25 s) and
  logs `version_not_found` with tries 1; new tests for both and for `bootstrap_failed` (a failed `wrangler deploy` under
  `--bootstrap` carries why and the log tail, redacted).
- `scripts/door/rollout.mjs`: after `versions upload`, wait until the API serves the new version before any
  `versions deploy`. On 10 Dec 2026 Cloudflare answered "The requested Worker version could not be found
  [code: 100146]" 1.6-3.9 s after a good upload, intermittently and on every Worker (jukebox-copilot knowledge deploys
  #21/#22, jukebox-accounting run 156 and v54); the same code deployed on a re-run. Read-only: GET
  `/workers/scripts/<name>/versions/<id>` up to `version_visible_tries` times (default 6), `version_visible_s` apart
  (default 5), then `version_visible` (with tries) and the steps as before; never seen: `version_not_found` with the
  last error (redacted), exit 1, nothing deployed (the uploaded version stays at 0%). Both keys optional in
  pipeline.json `rollout`. Tests: two 404s then seen; never seen.
- `scripts/door/rollout.mjs`: a failed wrangler call now says why. jukebox-inflow Deploy #245 and jukebox-accounting
  v54's staging deploys (run 48580375971) showed only "Logs were written to ..." and the log went with the runner.
  wrangler logs to a temp dir (`WRANGLER_LOG_PATH`), removed on exit, SIGINT and SIGTERM. `deploy_failed`,
  `rollback_try` and the new `upload_failed` / `bootstrap_failed` lines carry wrangler's `[ERROR]` line and the reason
  under it as `why` / `error`, and the last 40 lines of the log as `wrangler_log`. Staging and live alike; the live
  job already copies rollout.ndjson into the step summary. A failed call's error is rebuilt from redacted text, so even
  an uncaught throw prints nothing raw.
  - Redacted: every value of 8+ chars of an env var named like a token, secret, key, password, credential, auth or
    cookie, with its base64, base64url and URL-encoded forms (shorter values are left alone so 'true' or 'live' do not
    eat words; a short secret is caught only by the next rules); `Bearer` / `Basic` values; `Cookie:` lines;
    `<name>: value` / `<name>=value` where the name ends in token, secret, password, key, key_id, credential or
    authorization (prose such as "The API token does not have permission" is kept); and token-shaped runs of 40+ chars.
  - Kept: a run of exactly 40 or 64 hex chars from any source (git sha, sha256), so a pure-hex secret of that length
    not in the env is not caught. A 32-hex Cloudflare id is masked as `[id]` only in an `/accounts/<id>` or
    `/zones/<id>` path; other 32-hex values (etags) are kept.
  - New helpers in `worker.mjs`: `redact`, `envSecrets`, `wranglerError`, `wranglerLogTail`. Tests: deploy, rollback
    and upload failures with real-shaped wrangler 4 output and leak checks; redact and wranglerError unit tests.

## v1.0.13 (2026-12-10)

- Rate limiting bindings (`[[ratelimits]]`, for jbx-analytics-jobs' box ingress limit; jukebox-workers#24). Before this, a
  toml with `[[ratelimits]]` failed `upload_live` / `upload_staging`: the upload form carried a binding wantBindings never
  expected. `scripts/door/worker.mjs` wantBindings now carries `ratelimit <name> <namespace_id> <limit>/<period>`
  (new export `rlBinding`), never inherited by an env (wrangler: not inheritable), like R2. `drift.mjs` and `proof.mjs`
  compare it like the others. New optional pipeline.json key `release_managed.ratelimits`: rate-limit binding names a
  release adds to a live Worker, noted ("release sets ratelimit ...") instead of refused, as `r2` in v1.0.12, but
  only while live has no binding of that name: one on live with a different limit, period or namespace is refused,
  listed or not. A `[[ratelimits]]` without `name`, `namespace_id` or `[ratelimits.simple]` `limit` and `period` is a
  toml error and refused. The drift field names for a live rate-limit binding (`namespace_id`, `simple`) come from
  wrangler's upload form; confirm them against one real settings read before the first Worker uses one. A Worker whose toml names no rate limit reads and
  answers as v1.0.12. The namespace id is the integer chosen in the toml; the pipeline creates nothing.
  - Tests: worker (live / env without / env with its own), drift (compared, listed noted, unlisted and a changed limit
    refused, staging), proof (the pinned wrangler's dry-run form, live and staging; staging without its own has none).

## v1.0.12 (2026-11-24)

- R2 bucket bindings (`[[r2_buckets]]`, for jbx-layout's asset store). `scripts/door/worker.mjs` wantBindings carries
  `r2_bucket <binding> <bucket>`, never inherited by an env (wrangler: not inheritable), like Hyperdrive; `drift.mjs` and
  `proof.mjs` compare it like the others. New optional pipeline.json key `release_managed.r2`: R2 binding names a release
  adds to a live Worker, noted ("release sets r2_bucket ...") instead of refused, as `queue_producers` in v1.0.11. Any
  other difference is refused on live as before. A Worker whose toml names no R2 bucket reads and answers as v1.0.11.
  The pipeline never creates buckets: create them on Tyler's word.

## v1.0.11 (2026-11-10)

- `scripts/door/drift.mjs`: optional pipeline.json key `release_managed.queue_producers`, a list of Queue producer
  binding names a release adds to a live Worker. Until now, adding the first `[[queues.producers]]` binding to a Worker
  already live was refused by the live drift check ("missing on live or different: queue <binding> <queue>"), because
  `release_managed` covered only vars, services, kv, queue consumers and crons. With the binding listed, drift notes
  "release sets queue <binding> <queue>" instead; the upload sets the binding as in v1.0.7. Any other binding difference
  is refused on live as before. Every queue the toml names must still exist (the pipeline never creates one). Remove the
  key in the first PR after that release is live.
  - Without the key (or with `[]`): unchanged output (`tests/scripts/drift_parity.test.mjs` passes unchanged).
  - Tests: `tests/scripts/drift.test.mjs` (listed: noted; another name or `[]`: refused; already on live: no note).
    Packages unchanged.

## v1.0.10 (2026-11-05)

- `worker-deploy.yml`: the live job's restore step exits 0 with "rollout never started (no rollout.ndjson)" when the run stopped before the rollout (for example at the live drift check). Before, `jq` on the missing file failed the step with exit 2 under `pipefail`, a second red step on top of the real failure (jukebox-door Deploy run 41990522663, 5 Nov 2026). No other change.

## v1.0.9 (2026-11-05)

Tyler's Go live rules (5 Nov 2026, relayed by the overseer).
- `scripts/door/rollout.mjs`: **too little traffic no longer rolls back** (before: a rollback, "not enough traffic to
  judge", at `max_watch_minutes`). This changes every caller, with or without the new settings. The step holds and
  keeps polling up to `rollout.max_wait_minutes` (new, default 120; proof and rollout refuse a value below
  `max_watch_minutes` or above 300). While held, the error rate is judged on any traffic. Still too little:
  `held_low_traffic` with the counts, exit 4, the split left as it is. Errors, latency, refusals and unreadable
  analytics roll back as before.
- `rollout.dark` (new, optional): a release behind switches that are off. CI (`proof.mjs`, check `rollout`) refuses it
  unless it names this release, lists switches (`kind` d1 or kv, a live binding, `key`, `off`) and the Worker has a
  smoke list. At Go live every switch is read on live (D1 query or KV value, deploy token); all off = no traffic count,
  only an error-rate breach on any traffic rolls back, smoke list at 100%. Any doubt = `dark_refused`, the normal watch.
- `worker-deploy.yml`: the live job's timeout covers `max_wait_minutes`; exit 4 fails the rollout step with "Held at N%,
  no rollback" and skips the restore step.
- `docs/PATTERN.md` section 10: writes that create POs or touch money keep 3 weekdays of shadow; other writes drop to
  one business day. Read-only one business day and the clean week are unchanged.
- Helpers in `scripts/door/worker.mjs`. Tests: `tests/scripts/rollout.test.mjs` (hold then promote, held at the limit,
  error breach while held, dark off / on / unreadable / wrong release), `worker.test.mjs`, `proof.test.mjs`. Packages
  unchanged.

## v1.0.8 (2026-11-05)

- `scripts/door/drift.mjs`: optional pipeline.json key `release_managed.crons`, a list of cron expressions a release adds
  to (or takes out of) the toml's `[triggers]`. Ported from jukebox-copilot #240 (copilot-jobs v7 adds six ops crons
  beside v6's drain cron; drift refused any cron change on a Worker that already had crons). When live's schedules
  differ from the toml only in those crons, drift notes it ("the release adds … / removes …"); the deploy's cron step
  sets them as before. Any other difference is refused on live and noted on staging, as in v1.0.7. Remove the key in the
  first PR after that release is live.
  - Differs from copilot's: copilot notes only live = exactly the toml minus the listed crons. Here live may also have
    some of them already (a set, then a script rollback), and a listed cron the toml drops is noted too.
  - Without the key (or with `[]`): byte-identical output. `tests/scripts/drift_parity.test.mjs` runs the v1.0.7
    drift.mjs (`tests/scripts/fixtures/drift.v1.0.7.mjs`, pinned by sha256) and this one against the same fake
    Cloudflare API: four Workers, live and staging, 11 scenarios (crons equal, added, removed, changed, none on live;
    binding, secret, settings and script differences). Key tests in `tests/scripts/drift.test.mjs`. Packages unchanged.

## v1.0.7 (2026-11-04)

- Queues, asked for by jukebox-door PR #9 (jbx-bq v2: the BigQuery write path as a Queue consumer; the producer is
  copilot-jobs). A Worker whose toml has no queues behaves as in v1.0.6: same proof checks, same drift requests and
  answer, the new deploy steps do nothing (tests prove each against v1.0.6).
  - Producers (`[[queues.producers]]`, `binding` and `queue` only): a version binding, `queue <binding> <queue>` in
    `wantBindings`, the upload-form check in `proof.mjs` and live drift. Not inherited by an env (as wrangler).
  - Consumers (`[[queues.consumers]]`: `queue`, `max_batch_size`, `max_batch_timeout`, `max_retries`, optional
    `dead_letter_queue`; the first four required, any other key refused). `proof.mjs` checks them and that the release
    has a `queue()` handler. `scripts/door/queues.mjs` (new) and two steps in `worker-deploy.yml` (after the staging
    deploy, after the live rollout, next to the crons): read the consumer from the Cloudflare API; equal = nothing;
    else POST or PUT it with the body wrangler 4.156 sends, read it back, fail unless equal. Skipped when the toml has
    none. `drift.mjs` compares them before a deploy (not set yet: noted; different: as bindings; pipeline.json
    `release_managed.queues` lists queues whose settings a release changes).
  - The pipeline never creates a queue. Every queue the toml names (producers, consumers, dead-letter queues) must exist:
    drift and `queues.mjs` fail naming it ("create it in the dashboard or with `wrangler queues create <name>`, on
    Tyler's word"). A queue held by another Worker is refused; staging may not name any of live's queues.
  - An API answer not in the expected shape fails before anything changes. A consumer the toml drops is not removed
    (`wrangler queues consumer remove`, by hand). Consumers are not versioned: a rollback of the script keeps them.
  - Helpers in `scripts/door/worker.mjs`. Tests: `tests/scripts/queues.test.mjs`, `drift.test.mjs`, `proof.test.mjs`
    (real wrangler dry-run), `worker.test.mjs`. Packages unchanged.

## v1.0.6 (2026-11-04)

- `scripts/door/rollout.mjs`: the gradual rollout's watch also compares refusals (HTTP 302 and 403) between the new and
  old versions. A second Workers analytics query per version groups by `httpResponseStatus`. Refusal share = refused /
  requests. Once the new version has `min_requests`, it is a breach (rolls back like any other) when the new share is
  more than `rollout.max_refusal_share_vs_old` × the old one (default 2) and at least `rollout.min_refusal_excess`
  above it (default 0.05). `rollout.refusals: false` turns it off. Each watch line logs both versions' `refusals`.
  Fail-safe: the status field is not yet confirmed on the live API, so a refusal read that fails or comes back in an
  unexpected shape logs `step: refusals_unreadable` and skips the check for that watch. It never counts as "analytics
  unreadable" and never rolls back; only a jump that was read rolls back.
  Why: the jbx-inflow cut-over (4 Nov 2026) refused saves with 302/403 ("Not allowed for your role") while status
  codes and error rate looked healthy. This is the rollout-time guard; per-route counting lives in each Worker and the
  door (PATTERN 10a rule 1). Helpers `refusalSettings`, `refusalCount`, `judgeRefusals` in `scripts/door/worker.mjs`.
  Tests: `tests/scripts/worker.test.mjs`, `tests/scripts/rollout.test.mjs` (a fake Cloudflare API and wrangler).
  Packages unchanged.

## v1.0.5 (2026-11-04)

- `worker-ci.yml`: new optional input `npm_script` (default `test`, so nothing changes for today's callers). Worker CI's
  last step runs that npm script if package.json has it; `''` runs none. A script name must be 1-64 of
  `A-Za-z0-9:_.-`, passed through `env`, never interpolated into the shell. For a repo whose root `npm test` is not the
  Workers' (for example an older repo that gains a `workers/` folder): `with: { npm_script: test:workers }`. Asked
  for while placing jbx-prepress-watch (the analytics session, 4 Nov 2026). Scripts and packages unchanged.

## v1.0.4 (2026-11-04)

- Cron triggers (`[triggers] crons` in a Worker's wrangler.toml), asked for by the accounting session so jbx-accounting's
  nightly reconcile can run on its own. Until now the pipeline refused any cron.
  - `scripts/door/proof.mjs`: each cron must be five valid fields, and the release must have a `scheduled()` handler.
  - `scripts/door/drift.mjs`: the Worker's schedules are compared with the toml's crons for that env (an env inherits
    the top level unless it sets its own). None set yet while the toml has some: noted (the deploy sets them). Any other
    difference: refused on live, noted on staging, as for other bindings.
  - `scripts/door/triggers.mjs` (new) and two steps in `worker-deploy.yml`: after the staging deploy and after the live
    rollout, `wrangler triggers deploy` when the schedules differ from the toml (a version deploy does not set them),
    then the schedules are read back and must match.
  - Crons are not versioned: a rollback of the script keeps them. A release that adds a cron ships its handler in the
    same release; a rollback past it should also take the cron out by PR.
  - Helpers `cronsFor`, `validCron`, `cronPlan` in `scripts/door/worker.mjs`. Tests: `tests/scripts/worker.test.mjs`,
    `tests/scripts/triggers.test.mjs` (a fake Cloudflare API and wrangler). Packages unchanged.

## v1.0.3 (2026-11-04)

- `scripts/door/rollout.mjs`: during a gradual rollout's watch, an analytics read that fails (an API timeout) is retried
  before it counts as "analytics unreadable" and rolls back. One such timeout rolled back a healthy front door v51 on
  4 Nov 2026 (0 errors on the new version). New optional `rollout.analytics_tries` (default 3; 1 = as before) and
  `rollout.analytics_retry_s` (default 10). Each retry is logged (`step: analytics_retry`). A breach still rolls back at
  once; only a failed read is retried. The loop is `retryRead` in `scripts/door/worker.mjs` (tests in
  `tests/scripts/worker.test.mjs`). Packages unchanged.

## v1.0.2 (2026-11-03)

- `scripts/door/rollout.mjs`: health after a deploy (100%, and `--bootstrap`) is polled until the health paths answer
  as `pipeline.json` says, instead of read once `health_delay_s` after the deploy. A new version can take a while to
  reach every edge, so the single read could see the old version and roll back a healthy release (jbx-accounting
  staging, 3 Nov 2026). New optional `rollout.health_wait_s` (default 90; 0 = one read, as before) and
  `rollout.health_poll_s` (default 5). A real failure is still rolled back, at most `health_wait_s` later. The loop is
  `pollHealth` in `scripts/door/worker.mjs` (tests in `tests/scripts/worker.test.mjs`). Packages unchanged.

## v1.0.1 (2026-11-03)

- `worker-d1.yml`: a push run with no `CLOUDFLARE_API_TOKEN` in the staging environment (a template, or a new repo
  before its environments are set up) logs "not set up yet" and passes instead of failing (jukebox-template's first
  merge emailed Tyler a failure). A hand-started run still fails. Packages unchanged: `@jukebox/workers#v1.0.0` stays.

## v1.0.0 (2026-11-03)

First release.

- `scripts/door/*.mjs` moved from jukebox-copilot `main` (last change `c29072e`). Two changes: the repo root comes from
  `JBX_REPO_ROOT` (unset = two folders up, as before), and `proof.mjs` runs `dist.mjs` from its own folder. The front
  door's own `smoke.mjs` stays with the front door. Checked: `proof.mjs` run from here passes for jbx-inflow,
  jbx-analytics, jbx-accounting, jbx-front-door v42, jbx-claude-cache v3 and copilot-jobs v4.
- Also in `scripts/door` (asked for by the analytics session for `jbx-analytics-jobs`): Hyperdrive bindings
  (`hyperdrive <binding> <id>` in proof, drift and `wantBindings`; never inherited by an env; `TBD` blocks), and
  `compatibility_flags` handled like `compatibility_date` (staging noted; live refused except a placeholder while
  `placeholder_live` is true). Checked: proof passes for `jbx-analytics-jobs` (Hyperdrive, `nodejs_compat`, 1.2 MB).
- `scripts/worker/d1.mjs` from jukebox-inflow, same `JBX_REPO_ROOT` change.
- `scripts/worker/repo.mjs` (new): the pattern check, Worker list, changed Workers, switch names and pins. Replaces
  `scripts/ci/repo-vars.mjs` (analytics), `scripts/worker/vars.mjs` (inflow) and the inline check (accounting).
- Reusable workflows `worker-ci`, `worker-deploy`, `worker-rollback`, `worker-d1`: several Workers per repo,
  per-Worker switches, names from the toml.
- Packages `door-pass`, `push-sign`, `health`, `crypto`.
- `public_guard.mjs` and Pipeline CI.
