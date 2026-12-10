// Uploads a Worker's release as a new version and rolls it out in steps, rolling back on a breach.
//   CLOUDFLARE_API_TOKEN=… node scripts/door/rollout.mjs [--worker <folder under workers/>] --env live|staging
//        --message "<text>" [--tag <git sha>] [--steps 10,100] [--dry]          (default worker: front-door)
//   CLOUDFLARE_API_TOKEN=… node scripts/door/rollout.mjs [--worker …] --env live --restore <version id>
// Every threshold comes from workers/<worker>/pipeline.json (rollout.*); --steps overrides steps_pct (staging: 100).
// After 100% the health paths are checked, and (rollout.smoke_after_100, kind passthrough) pipeline.json's smoke list,
// which sends no secret, so a Worker whose every path needs one is still checked to boot and refuse.
//   1. The current deployment must be one version at 100% (a rollout already half done is left for a person).
//   2. `wrangler versions upload` (the dist file, no bundling): the new version, not yet serving.
//   3. Each step below 100: `wrangler versions deploy old@(100-p)% new@p%`, then watch Workers analytics per version
//      for watch_minutes (longer, up to max_watch_minutes, until min_requests reach the new version). Breach:
//      `wrangler versions deploy old@100%` and exit 1.
//      Too little traffic (v1.0.9, Tyler 5 Nov 2026) never rolls back: past max_watch_minutes the step is held
//      (holding_low_traffic) and polled up to max_wait_minutes (default 120) from the step's start; while held, the
//      error rate is judged on any traffic. Still too little: step held_low_traffic, the split left as it is (no
//      rollback, no promote), exit 4 (HELD_EXIT). A person decides.
//      Dark release (v1.0.9): rollout.dark (worker.mjs darkProblems) and every declared switch read off on live (D1
//      config row or KV key, with the deploy token) = no traffic count: each step waits watch_minutes and rolls back
//      only on an error-rate breach on any traffic; at 100% the smoke list runs. Any doubt (a switch on, a read that
//      fails, an unexpected answer, a bad declaration): dark_refused, and the normal watch.
//      An analytics read that fails (an API timeout) is retried (analytics_tries, default 3, analytics_retry_s apart)
//      before it counts as unreadable and rolls back.
//      Refusals (v1.0.6): HTTP 302/403 as a share of each version's requests. The new share above the old by more than
//      max_refusal_share_vs_old× (default 2) and by at least min_refusal_excess (default 0.05) is a breach
//      (worker.mjs judgeRefusals; refusals: false turns it off). A refusal read that fails is logged
//      (refusals_unreadable) and skipped for that watch: it never rolls back.
//   4. 100%: new@100%, then the health paths must answer as pipeline.json says, polled for up to health_wait_s (default
//      90, every health_poll_s, default 5) while the new version reaches every edge (else back to old@100%).
// After the upload (Unreleased), the new version must answer GET .../versions/<id> (version_visible_tries, default 6,
// version_visible_s apart, default 5) before any deploy, else version_not_found and exit 1.
// A deploy command that fails is checked against the real deployment: anything but old@100% is put back. A rollback
// is retried rollback_retries times; if it still fails the run prints rollback_failed and exits 3 (a person must look).
// --restore <id>: the workflow's failure/cancel step; puts <id> back at 100% unless it already is.
// Prints one JSON line per step (wrangler's own output goes to stderr). --dry prints what it would run, writes nothing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parse } from 'smol-toml';
import { redact, envSecrets, wranglerError, wranglerLogTail } from './worker.mjs';   // Unreleased: wrangler's log on a failure
import { worker, smokeList, pollHealth, retryRead, refusalSettings, refusalCount, judgeRefusals,
  HELD_EXIT, maxWait, waitProblems, darkProblems } from './worker.mjs';

const { WORKER, WD, PIPE } = worker();
const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const ENV = arg('--env') || 'live';
const DRY = process.argv.includes('--dry');
const RESTORE = arg('--restore');
const BOOTSTRAP = process.argv.includes('--bootstrap');
const CFG = PIPE.rollout, HOSTS = PIPE.hosts;
const REL = JSON.parse(fs.readFileSync(path.join(WD, 'release.json'), 'utf8'));
const toml = parse(fs.readFileSync(path.join(WD, 'wrangler.toml'), 'utf8'));
const die = (m, code = 2) => { console.error('door rollout: ' + m); process.exit(code); };
if (ENV !== 'live' && !(toml.env && toml.env[ENV])) die(`unknown --env ${ENV}`);
const NAME = ENV === 'live' ? toml.name : toml.env[ENV].name;
// A non-live env must never name the live Worker: the token is account-wide, so this is what keeps a staging run
// (no reviewer) off live even if wrangler.toml is edited.
if (ENV !== 'live' && (NAME === toml.name || !NAME.endsWith('-' + ENV))) die(`env ${ENV} names Worker ${NAME}: refused`);
const ACCT = toml.account_id;
const STEPS = (arg('--steps') || CFG.steps_pct.join(',')).split(',').map(Number);
const MSG = arg('--message') || `${WORKER === 'front-door' ? 'front door' : WORKER} ${REL.version}`;
const msg = s => s.slice(0, 100);
const TAG = arg('--tag') || '';
const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const log = o => console.log(JSON.stringify(Object.assign({ env: ENV, worker: NAME }, o)));
const SCALE = Number(process.env.DOOR_TIME_SCALE || 1);  // test hook: shrinks every wait and the watch clock
const sleep = ms => new Promise(r => setTimeout(r, ms * SCALE));
const T = () => AbortSignal.timeout(CFG.http_timeout_s * 1000);
if (!TOKEN && !DRY) die('CLOUDFLARE_API_TOKEN not set');
if (STEPS[STEPS.length - 1] !== 100 || STEPS.some((p, i) => p < 10 || p > 100 || (i && p <= STEPS[i - 1]))) {
  die('steps must ascend, each 10-100, ending at 100: ' + STEPS);
}
// The job's timeout (the workflow passes it) must cover every watch, or a cancel could leave traffic split.
const JOB_MIN = Number(process.env.DOOR_JOB_TIMEOUT_MIN || 0);
if (waitProblems(CFG).length) die(waitProblems(CFG)[0]);
const WAIT_MIN = Math.max(CFG.max_watch_minutes, maxWait(CFG));
const NEED_MIN = STEPS.filter(p => p < 100).length * WAIT_MIN + CFG.job_margin_minutes;
if (JOB_MIN && !RESTORE && NEED_MIN > JOB_MIN) die(`job timeout ${JOB_MIN} min < ${NEED_MIN} min the watch can take (pipeline.json)`);

const api = async (p, init) => {
  const r = await fetch(`${process.env.CF_API_BASE || 'https://api.cloudflare.com/client/v4'}${p}`, Object.assign({ signal: T() }, init, {
    headers: Object.assign({ authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' }, (init || {}).headers) }));
  const j = await r.json().catch(() => ({}));
  if (!r.ok || (j.errors && j.errors.length && !j.data)) throw new Error(`${p}: HTTP ${r.status} ${JSON.stringify(j.errors || '').slice(0, 300)}`);
  return j;
};
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'door-roll-'));
const OUTFILE = path.join(TMP, 'out.ndjson');
const rmTmp = () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {} };
process.on('exit', rmTmp);
// A cancelled job (SIGINT, then SIGTERM) exits as it would without these, after removing the temp dir.
for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.on(sig, () => { rmTmp(); process.exit(code); });
// Unreleased: wrangler writes its log here (not ~/.config/.wrangler/logs), so a failed call's log is read before the
// runner goes. A failed call's error carries why (wrangler's [ERROR] line) and wranglerLog (the log's tail), and its
// message, stderr and stdout are replaced by redacted copies, so nothing raw is printed even by a throw no one catches.
// The ndjson lines carry them; the workflow already copies rollout.ndjson into the step summary.
const LOGDIR = path.join(TMP, 'wrangler-logs');
fs.mkdirSync(LOGDIR, { recursive: true });
const SECRETS = envSecrets(process.env);
const wrangler = (args) => {
  const full = ['--no-install', 'wrangler', ...args, ...(ENV === 'live' ? [] : ['--env', ENV])];
  if (DRY) { log({ dry: 'npx ' + full.join(' ') }); return ''; }
  const env = Object.assign({}, process.env, { WRANGLER_SEND_METRICS: 'false', WRANGLER_OUTPUT_FILE_PATH: OUTFILE, WRANGLER_LOG_PATH: LOGDIR });
  // DOOR_WRANGLER: test hook (tests/door-pipeline/rollout_test.mjs runs a fake wrangler); unset in CI.
  try {
    const out = process.env.DOOR_WRANGLER
      ? execFileSync(process.execPath, [process.env.DOOR_WRANGLER, ...full.slice(2)], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] })
      : execFileSync('npx', full, { cwd: WD, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env });
    process.stderr.write(redact(out, SECRETS));
    return out;
  } catch (e) {
    const err = new Error(`wrangler ${args.slice(0, 2).join(' ')} failed (exit ${e.status}): ${redact(String(e.stderr || e.message || e), SECRETS)}`);
    err.why = redact(wranglerError(e.stderr || e.message || e), SECRETS).slice(0, 300);
    err.wranglerLog = redact(wranglerLogTail(LOGDIR), SECRETS);
    err.status = e.status;
    throw err;
  }
};
// A wrangler step outside deploy() and back() (bootstrap deploy, versions upload): a failure is one ndjson line, exit 1.
const wranglerStep = (step, args) => {
  try { return wrangler(args); } catch (e) {
    log(Object.assign({ step, why: e.why || String(e.message || e).slice(0, 300) }, e.wranglerLog ? { wrangler_log: e.wranglerLog } : {}));
    process.exit(1);
  }
};
const current = async () => {
  const d = await api(`/accounts/${ACCT}/workers/scripts/${NAME}/deployments`);
  const cur = ((d.result || {}).deployments || [])[0];
  return cur ? cur.versions.map(v => ({ version_id: v.version_id, percentage: v.percentage })) : null;
};
const isOnly = (cur, v) => !!cur && cur.length === 1 && cur[0].version_id === v && cur[0].percentage === 100;

// Put `to` back at 100%, retried. Exits 1 when done (a rollback is a failed deploy), 3 when it could not.
async function back(to, why) {
  for (let i = 1; i <= CFG.rollback_retries; i++) {
    try {
      wrangler(['versions', 'deploy', `${to}@100%`, '--yes', '--message', msg(`rollback: ${why}`)]);
      if (DRY) break;
      const cur = await current();
      if (isOnly(cur, to)) break;
      throw new Error('deployment after rollback: ' + JSON.stringify(cur));
    } catch (e) {
      log(Object.assign({ step: 'rollback_try', n: i, error: String(e.why || e.message || e).slice(0, 200) }, e.wranglerLog ? { wrangler_log: e.wranglerLog } : {}));
      if (i === CFG.rollback_retries) {
        let cur = null; try { cur = await current(); } catch (x) {}
        log({ step: 'rollback_failed', to, why, current: cur });
        process.exit(3);
      }
      await sleep(CFG.rollback_retry_s * 1000);
    }
  }
  log({ step: 'rolled_back', to, why });
  process.exit(1);
}

// A deploy that throws may still have happened: look, and put old back unless old@100% already serves.
async function deploy(args, oldV, label) {
  try { wrangler(args); }
  catch (e) {
    const why = `${label} failed: ${e.why || String(e.stderr || e.message || e).split('\n').filter(Boolean).slice(-1)[0] || ''}`.slice(0, 300);
    let cur = null; try { cur = await current(); } catch (x) {}
    if (isOnly(cur, oldV)) { log(Object.assign({ step: 'deploy_failed', why, current: cur }, e.wranglerLog ? { wrangler_log: e.wranglerLog } : {})); process.exit(1); }
    await back(oldV, why);
  }
}

// Workers analytics for one version since t0 (GraphQL, the same query checked from the dashboard 31 Oct).
// Errors are invocation outcomes (exceptions, limits); a Worker that answers HTTP 5xx counts as success here,
// which is why health is checked after 100% (docs/...-pipeline.md 6).
async function stats(version, since) {
  const q = `query($a:String!,$s:Time!,$e:Time!,$n:String!,$v:String!){viewer{accounts(filter:{accountTag:$a}){
    workersInvocationsAdaptive(limit:50,filter:{scriptName:$n,scriptVersion:$v,datetime_geq:$s,datetime_leq:$e}){
      dimensions{status} sum{requests errors} quantiles{wallTimeP50 wallTimeP99}}}}}`;
  const j = await api('/graphql', { method: 'POST', body: JSON.stringify({ query: q,
    variables: { a: ACCT, s: new Date(since).toISOString(), e: new Date().toISOString(), n: NAME, v: version } }) });
  const rows = (((j.data || {}).viewer || {}).accounts || [{}])[0].workersInvocationsAdaptive || [];
  let req = 0, err = 0, p50 = 0, p99 = 0, okReq = 0;
  for (const r of rows) {
    req += r.sum.requests;
    if (!CFG.ignore_statuses.includes(r.dimensions.status)) err += r.sum.requests;
    if (r.dimensions.status === 'success') { okReq = r.sum.requests; p50 = r.quantiles.wallTimeP50 / 1000; p99 = r.quantiles.wallTimeP99 / 1000; }
  }
  return { requests: req, errors: err, error_rate: req ? err / req : 0, p50_ms: Math.round(p50), p99_ms: Math.round(p99), success: okReq };
}

// HTTP 302 and 403 per version since t0: the same dataset, grouped by the response status the Worker returned.
const REF = refusalSettings(CFG);
async function refusals(version, since) {
  const q = `query($a:String!,$s:Time!,$e:Time!,$n:String!,$v:String!){viewer{accounts(filter:{accountTag:$a}){
    workersInvocationsAdaptive(limit:1000,filter:{scriptName:$n,scriptVersion:$v,datetime_geq:$s,datetime_leq:$e}){
      dimensions{httpResponseStatus} sum{requests}}}}}`;
  const j = await api('/graphql', { method: 'POST', body: JSON.stringify({ query: q,
    variables: { a: ACCT, s: new Date(since).toISOString(), e: new Date().toISOString(), n: NAME, v: version } }) });
  if (j.errors && j.errors.length) throw new Error('graphql: ' + JSON.stringify(j.errors).slice(0, 160));
  const acc = ((((j || {}).data || {}).viewer || {}).accounts || [])[0];
  const rows = acc && acc.workersInvocationsAdaptive;
  if (!Array.isArray(rows) || rows.some(r => !r || !r.dimensions || !('httpResponseStatus' in r.dimensions) || !r.sum || typeof r.sum.requests !== 'number')) {
    throw new Error('unexpected shape: ' + JSON.stringify(rows === undefined ? j : rows).slice(0, 160));
  }
  return refusalCount(rows);
}
// Refusals for both versions, fail-safe: the status field is not yet confirmed against the live API, so a read that
// fails or comes back in an unexpected shape is logged (step refusals_unreadable) and the check is skipped for this
// watch. It never counts as "analytics unreadable" and never rolls back: only a jump that was read rolls back.
async function readRefusals(nw, old, newV, oldV, t0, p) {
  if (!REF.on) return;
  try { [nw.refusals, old.refusals] = await Promise.all([refusals(newV, t0), refusals(oldV, t0)]); }
  catch (e) { delete nw.refusals; delete old.refusals; log({ step: 'refusals_unreadable', pct: p, why: String(e && e.message || e).slice(0, 200) }); }
}

// Dark release: every declared switch's live value, read with the deploy token. Throws on any doubt.
let DARK = false;
async function readSwitch(s) {
  const live = s.kind === 'd1' ? (toml.d1_databases || []).find(d => d.binding === s.binding) : (toml.kv_namespaces || []).find(k => k.binding === s.binding);
  if (!live) throw new Error(`no live ${s.kind} binding ${s.binding}`);
  if (s.kind === 'd1') {
    const j = await api(`/accounts/${ACCT}/d1/database/${live.database_id}/query`, { method: 'POST',
      body: JSON.stringify({ sql: `SELECT value FROM ${s.table || 'config'} WHERE key = ?`, params: [s.key] }) });
    const r = Array.isArray(j.result) && j.result.length === 1 ? j.result[0] : null;
    if (!r || r.success !== true || !Array.isArray(r.results) || r.results.length > 1) throw new Error('unexpected shape: ' + JSON.stringify(j).slice(0, 160));
    if (!r.results.length) return null;
    if (typeof (r.results[0] || {}).value !== 'string') throw new Error('unexpected value: ' + JSON.stringify(r.results[0]).slice(0, 120));
    return r.results[0].value;
  }
  const r = await fetch(`${process.env.CF_API_BASE || 'https://api.cloudflare.com/client/v4'}/accounts/${ACCT}/storage/kv/namespaces/${live.id}/values/${encodeURIComponent(s.key)}`,
    { headers: { authorization: 'Bearer ' + TOKEN }, signal: T() });
  const t = await r.text();
  if (r.status === 200) return t;
  let j = {}; try { j = JSON.parse(t); } catch (e) {}
  if (r.status === 404 && (j.errors || []).some(e => e && e.code === 10009)) return null;  // key not found = missing
  throw new Error(`HTTP ${r.status} ${t.slice(0, 160)}`);
}
async function darkCheck() {
  if (CFG.dark === undefined) return false;
  const bad = darkProblems(CFG.dark, REL.version, PIPE, toml);
  if (bad.length) { log({ step: 'dark_refused', why: bad.join('; ').slice(0, 300) }); return false; }
  const read = [];
  for (const s of CFG.dark.switches) {
    let value;
    try { value = await readSwitch(s); }
    catch (e) { log({ step: 'dark_refused', why: `${s.kind} ${s.binding} ${s.key} unreadable: ${String(e.message || e).slice(0, 200)}` }); return false; }
    if (value !== null && !s.off.includes(value)) { log({ step: 'dark_refused', why: `${s.kind} ${s.binding} ${s.key} is on (${JSON.stringify(value).slice(0, 60)})` }); return false; }
    read.push({ kind: s.kind, binding: s.binding, key: s.key, value });
  }
  log({ step: 'dark', release: REL.version, switches: read });
  return true;
}

// mode: 'watch' (as before), 'hold' (past max_watch_minutes with too little traffic: the error rate on any traffic) or
// 'dark' (the error rate on any traffic, nothing else).
function judge(nw, old, mode = 'watch') {
  const errBad = nw.requests > 0 && nw.error_rate > CFG.max_error_rate && nw.error_rate > old.error_rate * CFG.max_error_rate_vs_old;
  const errWhy = `error rate ${nw.error_rate.toFixed(4)} (old ${old.error_rate.toFixed(4)})`;
  if (mode === 'dark') return errBad ? errWhy : 'ok';
  if (nw.requests < CFG.min_requests) return mode === 'hold' && errBad ? errWhy : 'wait';
  const bad = [];
  const ref = judgeRefusals(nw.refusals, old.refusals, REF);
  if (ref) bad.push(ref);
  if (errBad) bad.push(errWhy);
  if (old.p50_ms && nw.p50_ms > old.p50_ms * CFG.max_p50_ms_vs_old) bad.push(`p50 ${nw.p50_ms} ms (old ${old.p50_ms})`);
  if (nw.success >= CFG.p99_min_requests && old.p99_ms && nw.p99_ms > old.p99_ms * CFG.max_p99_ms_vs_old) bad.push(`p99 ${nw.p99_ms} ms (old ${old.p99_ms})`);
  return bad.length ? bad.join('; ') : 'ok';
}

async function health() {
  const host = process.env.DOOR_HOST || HOSTS[ENV];
  const expect = (CFG.health_expect || {})[ENV] || {};
  for (const p of CFG.health_paths) {
    const r = await fetch(host + p, { headers: { 'cache-control': 'no-cache' }, signal: T() }).catch(e => ({ status: 0 }));
    if (r.status !== 200) return `${p} answered ${r.status}`;
    if (expect[p]) {
      const j = await r.json().catch(() => ({}));
      for (const [k, v] of Object.entries(expect[p])) if (j[k] !== v) return `${p} ${k} is ${JSON.stringify(j[k])}, want ${JSON.stringify(v)}`;
    }
  }
  if (CFG.smoke_after_100 || DARK) {
    const bad = (await smokeList(host, PIPE.smoke, CFG.http_timeout_s, ENV)).filter(r => !r.ok);
    if (bad.length) return `smoke: ${bad.map(r => `${r.name} got ${JSON.stringify(r.got)}`).join('; ')}`.slice(0, 300);
  }
  return 'ok';
}

// health(), polled until it answers as pipeline.json says (worker.mjs pollHealth): health_wait_s, health_poll_s.
const healthUntil = () => pollHealth(health, { wait_s: CFG.health_wait_s, poll_s: CFG.health_poll_s, sleep });

// --bootstrap: one full `wrangler deploy` (applies migrations, creates the Worker's own namespaces), then health.
// Staging: any Worker. Live: only a new Worker whose pipeline.json says bootstrap_live (copilot-jobs), and only while the
// live Worker is a dashboard placeholder with no migration tag (GET /workers/services/<name>): once it has one, live is
// changed only by the gradual rollout. Every other Worker: refused on live, as before.
if (BOOTSTRAP) {
  if (ENV === 'live' && !PIPE.bootstrap_live) die('--bootstrap is for staging only: live is changed only by the gradual rollout');
  if (ENV === 'live' && !DRY) {
    let svc;
    try { svc = await api(`/accounts/${ACCT}/workers/services/${NAME}`); }
    catch (e) { die(`live ${NAME} not readable (${String(e.message || e).slice(0, 160)}): create the dashboard placeholder first`); }
    const tag = ((((svc.result || {}).default_environment || {}).script) || {}).migration_tag || '';
    if (tag) die(`live ${NAME} already has migration tag ${JSON.stringify(tag)}: not a placeholder; live is changed only by the gradual rollout`);
    log({ step: 'placeholder', migration_tag: '' });
  }
  wranglerStep('bootstrap_failed', ['deploy', '--message', msg(MSG), ...(TAG ? ['--tag', TAG.slice(0, 40)] : [])]);
  log({ step: 'bootstrapped', release: REL.version, sha256: REL.sha256 });
  if (DRY) process.exit(0);
  await sleep(CFG.health_delay_s * 1000);
  const h = await healthUntil();
  if (!h.ok) { log({ step: 'health', ok: false, why: h.why, tries: h.tries }); process.exit(1); }
  log({ step: 'health', ok: true, tries: h.tries });
  process.exit(0);
}

// --restore: the workflow's last step when the job failed or was cancelled.
if (RESTORE) {
  if (!/^[0-9a-f-]{36}$/.test(RESTORE)) die('--restore needs a version id');
  const cur = await current();
  if (isOnly(cur, RESTORE)) { log({ step: 'restore', needed: false, current: cur }); process.exit(0); }
  await back(RESTORE, 'job failed or cancelled mid-rollout');
}

// 1. current deployment
let oldV = 'OLD';
if (!DRY) {
  const cur = await current();
  if (!cur || cur.length !== 1 || cur[0].percentage !== 100) {
    log({ step: 'refused', why: 'current deployment is not one version at 100%', current: cur }); process.exit(1);
  }
  oldV = cur[0].version_id;
}
log({ step: 'current', version: oldV });
if (ENV === 'live' && !DRY) DARK = await darkCheck();

// 2. upload
wranglerStep('upload_failed', ['versions', 'upload', '--message', msg(MSG), ...(TAG ? ['--tag', TAG.slice(0, 40)] : [])]);
let newV = 'NEW';
if (!DRY) {
  const lines = fs.readFileSync(OUTFILE, 'utf8').trim().split('\n').map(l => { try { return JSON.parse(l); } catch (e) { return {}; } });
  const up = lines.reverse().find(l => l.type === 'version-upload');
  if (!up || !up.version_id) { log({ step: 'upload', ok: false }); process.exit(1); }
  newV = up.version_id;
}
log({ step: 'uploaded', version: newV, release: REL.version, sha256: REL.sha256 });

// Unreleased: wait until the API serves the new version before any versions deploy. Cloudflare answered
// "The requested Worker version could not be found [code: 100146]" to `versions deploy` 1.6-3.9 s after a good upload
// (jukebox-copilot knowledge deploys #21/#22, jukebox-accounting run 156 and v54, 10 Dec 2026). Read-only: GET the
// version, up to version_visible_tries times (default 6), version_visible_s apart (default 5). Never seen: exit 1,
// nothing deployed (the uploaded version stays at 0%).
if (!DRY) {
  const tries = CFG.version_visible_tries ?? 6, gap = CFG.version_visible_s ?? 5;
  let seen = 0, last = '', tries_used = tries;   // 401/403 (token): no retry, it will not heal in 25 s
  for (let i = 1; i <= tries; i++) {
    try { await api(`/accounts/${ACCT}/workers/scripts/${NAME}/versions/${newV}`); seen = i; break; }
    catch (e) { last = redact(String(e.message || e), SECRETS).slice(0, 200); if (/: HTTP 40[13] /.test(last)) { seen = 0; tries_used = i; break; } }
    if (i < tries) await sleep(gap * 1000);
  }
  if (!seen) { log({ step: 'version_not_found', version: newV, tries: tries_used, why: last }); process.exit(1); }
  log({ step: 'version_visible', version: newV, tries: seen });
}

// 3. steps
for (const p of STEPS) {
  if (p === 100) {
    await deploy(['versions', 'deploy', `${newV}@100%`, '--yes', '--message', msg(MSG)], oldV, 'deploy 100%');
    log({ step: 'deployed', pct: 100, version: newV });
    if (DRY) break;
    await sleep(CFG.health_delay_s * 1000);
    const h = await healthUntil();
    if (!h.ok) await back(oldV, 'health after 100%: ' + h.why);
    log({ step: 'health', ok: true, tries: h.tries });
    break;
  }
  await deploy(['versions', 'deploy', `${oldV}@${100 - p}%`, `${newV}@${p}%`, '--yes', '--message', msg(`${MSG} (${p}%)`)], oldV, `deploy ${p}%`);
  const t0 = Date.now();
  log({ step: 'deployed', pct: p, version: newV });
  if (DRY) continue;
  let held = false;
  for (;;) {
    await sleep(CFG.poll_seconds * 1000);
    const mins = (Date.now() - t0) / 60000 / SCALE;
    let nw, old;
    try {
      [nw, old] = await retryRead(() => Promise.all([stats(newV, t0), stats(oldV, t0)]), { tries: CFG.analytics_tries, wait_s: CFG.analytics_retry_s, sleep,
        onRetry: (attempt, e) => log({ step: 'analytics_retry', pct: p, attempt, why: String(e && e.message || e).slice(0, 120) }) });
    }
    catch (e) { await back(oldV, 'analytics unreadable: ' + String(e.message || e).slice(0, 120)); }
    if (!DARK) await readRefusals(nw, old, newV, oldV, t0, p);
    const holding = !DARK && mins >= CFG.max_watch_minutes;
    const v = judge(nw, old, DARK ? 'dark' : holding ? 'hold' : 'watch');
    log({ step: 'watch', pct: p, minutes: Math.round(mins * 10) / 10, new: nw, old, verdict: v, ...(DARK ? { dark: true } : {}) });
    if (v !== 'ok' && v !== 'wait') await back(oldV, v);
    if (v === 'ok' && mins >= CFG.watch_minutes) break;
    if (v === 'wait' && holding && !held) {
      held = true;
      log({ step: 'holding_low_traffic', pct: p, minutes: Math.round(mins * 10) / 10, requests: nw.requests, min_requests: CFG.min_requests, until_minutes: WAIT_MIN });
    }
    if (v === 'wait' && mins >= WAIT_MIN) {
      log({ step: 'held_low_traffic', pct: p, minutes: Math.round(mins * 10) / 10, new_requests: nw.requests, old_requests: old.requests,
        min_requests: CFG.min_requests, max_wait_minutes: WAIT_MIN, split: { [oldV]: 100 - p, [newV]: p },
        note: `held at ${p}%, no rollback, no promote: a person decides (Rollback workflow, or the dashboard)` });
      process.exit(HELD_EXIT);
    }
  }
}
log({ step: 'done', version: newV });
