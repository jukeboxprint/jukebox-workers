// scripts/door/worker.mjs wantBindings: what a version for each env must carry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wantBindings, redact, envSecrets, wranglerError } from '../../scripts/door/worker.mjs';

const toml = {
  name: 'jbx-x', vars: { A: '1' }, hyperdrive: [{ binding: 'MYSQL', id: 'h'.repeat(32) }],
  kv_namespaces: [{ binding: 'KV', id: 'k1' }],
  env: { staging: { name: 'jbx-x-staging', vars: { A: '1' }, kv_namespaces: [{ binding: 'KV', id: 'k2' }] } },
};
test('hyperdrive: live carries it', () => {
  assert.ok(wantBindings(toml, 'live').includes('hyperdrive MYSQL ' + 'h'.repeat(32)));
});
test('hyperdrive: never inherited by an env (staging without its own has none)', () => {
  assert.ok(!wantBindings(toml, 'staging').some(b => b.startsWith('hyperdrive ')));
});
test('hyperdrive: an env with its own gets its own', () => {
  const t = structuredClone(toml); t.env.staging.hyperdrive = [{ binding: 'MYSQL', id: 's'.repeat(32) }];
  assert.deepEqual(wantBindings(t, 'staging').filter(b => b.startsWith('hyperdrive ')), ['hyperdrive MYSQL ' + 's'.repeat(32)]);
});
test('a TBD hyperdrive id shows as TBD (drift and proof refuse it, as for KV and D1)', () => {
  const t = structuredClone(toml); t.hyperdrive[0].id = 'TBD';
  assert.ok(wantBindings(t, 'live').some(b => b === 'hyperdrive MYSQL TBD'));
});

// pollHealth: health after a deploy is polled until it answers ok, within health_wait_s.
import { pollHealth } from '../../scripts/door/worker.mjs';
const seq = answers => { let i = 0; return async () => answers[Math.min(i++, answers.length - 1)]; };
const noSleep = async () => {};
test('pollHealth: ok at once is one read', async () => {
  assert.deepEqual(await pollHealth(seq(['ok']), { wait_s: 90, poll_s: 5, sleep: noSleep }), { ok: true, why: 'ok', tries: 1 });
});
test('pollHealth: the old version first, then the new one: ok on the third read', async () => {
  const r = await pollHealth(seq(['/health version is "v3", want "v4"', '/health answered 0', 'ok']), { wait_s: 90, poll_s: 5, sleep: noSleep });
  assert.deepEqual(r, { ok: true, why: 'ok', tries: 3 });
});
test('pollHealth: never ok within the limit: fails with the last reason and the number of reads', async () => {
  const slept = [];
  const r = await pollHealth(seq(['/health answered 503']), { wait_s: 20, poll_s: 5, sleep: async ms => { slept.push(ms); } });
  assert.equal(r.ok, false); assert.equal(r.tries, 5);
  assert.equal(r.why, '/health answered 503 (5 reads over 20 s)');
  assert.deepEqual(slept, [5000, 5000, 5000, 5000]);
});
test('pollHealth: wait_s 0 is one read, as before', async () => {
  const r = await pollHealth(seq(['/health answered 500', 'ok']), { wait_s: 0, poll_s: 5, sleep: noSleep });
  assert.deepEqual([r.ok, r.tries], [false, 1]);
});
test('pollHealth: missing settings default to 90 s every 5 s (19 reads)', async () => {
  const r = await pollHealth(seq(['no']), { sleep: noSleep });
  assert.equal(r.tries, 19);
});

// retryRead: an analytics read that fails is retried before the rollout counts it as unreadable.
import { retryRead } from '../../scripts/door/worker.mjs';
const flaky = outcomes => { let i = 0; return async () => { const o = outcomes[Math.min(i++, outcomes.length - 1)]; if (o instanceof Error) throw o; return o; }; };
test('retryRead: a good first read is one read, no retry', async () => {
  const seen = [];
  assert.deepEqual(await retryRead(flaky([['n', 'o']]), { tries: 3, wait_s: 10, sleep: noSleep, onRetry: a => seen.push(a) }), ['n', 'o']);
  assert.deepEqual(seen, []);
});
test('retryRead: one timeout, then a good read: the good read, one retry told, one wait', async () => {
  const seen = [], slept = [];
  const r = await retryRead(flaky([new Error('The operation was aborted due to timeout'), ['n', 'o']]), { tries: 3, wait_s: 10, sleep: async ms => { slept.push(ms); }, onRetry: (a, e) => seen.push([a, e.message]) });
  assert.deepEqual(r, ['n', 'o']); assert.deepEqual(seen, [[2, 'The operation was aborted due to timeout']]); assert.deepEqual(slept, [10000]);
});
test('retryRead: unreadable every time: throws the last error after tries reads', async () => {
  let reads = 0;
  await assert.rejects(retryRead(async () => { reads++; throw new Error('timeout ' + reads); }, { tries: 3, wait_s: 10, sleep: noSleep }), /timeout 3/);
  assert.equal(reads, 3);
});
test('retryRead: missing settings default to 3 tries; tries 1 is one read, as before', async () => {
  let reads = 0;
  await assert.rejects(retryRead(async () => { reads++; throw new Error('x'); }, { sleep: noSleep }));
  assert.equal(reads, 3);
  reads = 0;
  await assert.rejects(retryRead(async () => { reads++; throw new Error('x'); }, { tries: 1, sleep: noSleep }));
  assert.equal(reads, 1);
});

// Cron triggers: the toml's [triggers] crons per env, checked and compared.
import { cronsFor, validCron, cronPlan } from '../../scripts/door/worker.mjs';
test('cronsFor: top-level crons, inherited by an env that sets none; an env\'s own replace them', () => {
  const t = { name: 'jbx-x', triggers: { crons: ['*/15 10-13 * * *'] }, env: { staging: { name: 'jbx-x-staging' } } };
  assert.deepEqual(cronsFor(t, 'live'), ['*/15 10-13 * * *']);
  assert.deepEqual(cronsFor(t, 'staging'), ['*/15 10-13 * * *']);
  t.env.staging.triggers = { crons: [] };
  assert.deepEqual(cronsFor(t, 'staging'), []);
  assert.deepEqual(cronsFor({ name: 'jbx-y' }, 'live'), []);
});
test('validCron: five fields; ranges, lists, steps and names; typos refused', () => {
  for (const ok of ['*/15 10-13 * * *', '0 3 * * 1-5', '30 2 1,15 * MON', '0 */6 * * *']) assert.ok(validCron(ok), ok);
  for (const bad of ['*/15 10-13 * *', '0 3 * * * *', '0 3 * * ?', '', '0 3 ** * *']) assert.ok(!validCron(bad), bad);
});
test('cronPlan: same set in any order is same; added, removed or changed is set', () => {
  assert.equal(cronPlan(['0 3 * * *', '0 4 * * *'], ['0 4 * * *', '0 3 * * *']), 'same');
  assert.equal(cronPlan([], []), 'same');
  assert.equal(cronPlan(['0 3 * * *'], []), 'set');
  assert.equal(cronPlan([], ['0 3 * * *']), 'set');
  assert.equal(cronPlan(['0 3 * * *'], ['0 4 * * *']), 'set');
});

// Refusals (302/403) during a rollout: the new version's share against the old one's.
import { refusalSettings, refusalCount, judgeRefusals } from '../../scripts/door/worker.mjs';
const S = refusalSettings({ min_requests: 50 });
const share = (requests, refused) => ({ requests, refused, share: requests ? refused / requests : 0 });
test('refusalSettings: missing = on, 2x, 0.05; refusals false turns it off; a bad value = the default', () => {
  assert.deepEqual(refusalSettings(undefined), { on: true, vs_old: 2, min_excess: 0.05, min_requests: 0 });
  assert.equal(refusalSettings({ refusals: false }).on, false);
  assert.deepEqual(refusalSettings({ max_refusal_share_vs_old: 'x', min_refusal_excess: -1 }), { on: true, vs_old: 2, min_excess: 0.05, min_requests: 0 });
});
test('refusalCount: counts 302 and 403 only, over all statuses', () => {
  assert.deepEqual(refusalCount([{ dimensions: { httpResponseStatus: 200 }, sum: { requests: 80 } }, { dimensions: { httpResponseStatus: 302 }, sum: { requests: 10 } },
    { dimensions: { httpResponseStatus: 403 }, sum: { requests: 5 } }, { dimensions: { httpResponseStatus: 401 }, sum: { requests: 5 } }]), share(100, 15));
  assert.deepEqual(refusalCount([]), share(0, 0));
});
test('judgeRefusals: no change passes', () => {
  assert.equal(judgeRefusals(share(1000, 40), share(9000, 360), S), null);
});
test('judgeRefusals: a jump breaches (from none, and from some)', () => {
  assert.match(judgeRefusals(share(1000, 100), share(9000, 0), S), /^refusals \(302\/403\) 0\.1000/);
  assert.match(judgeRefusals(share(1000, 250), share(9000, 90), S), /old 0\.0100/);
});
test('judgeRefusals: small samples do not trip (below min_requests, or below the absolute excess)', () => {
  assert.equal(judgeRefusals(share(20, 20), share(9000, 0), S), null);
  assert.equal(judgeRefusals(share(100, 4), share(9000, 0), S), null);
});
test('judgeRefusals: a big absolute rise under 2x the old share passes; off passes anything', () => {
  assert.equal(judgeRefusals(share(1000, 300), share(9000, 1800), S), null);
  assert.equal(judgeRefusals(share(1000, 900), share(9000, 0), refusalSettings({ refusals: false })), null);
});

// Queues (v1.0.7): producers are bindings, never inherited by an env; consumers in the API's terms.
import { queuesFor, consumersFor, queueNamesFor, queueConfigProblems, consumerState, consumerDiff } from '../../scripts/door/worker.mjs';
const qt = {
  name: 'jbx-q', vars: { A: '1' },
  queues: { producers: [{ binding: 'BQ_DLQ', queue: 'rows-dlq' }],
    consumers: [{ queue: 'rows', max_batch_size: 100, max_batch_timeout: 5, max_retries: 8, dead_letter_queue: 'rows-dlq' }] },
  env: { staging: { name: 'jbx-q-staging', vars: { A: '1' } } },
};
test('wantBindings: a toml without queues gives exactly what v1.0.6 gave', () => {
  assert.deepEqual(wantBindings(toml, 'live'), ['hyperdrive MYSQL ' + 'h'.repeat(32), 'kv_namespace KV k1', 'plain_text A 1']);
  assert.deepEqual(wantBindings(toml, 'staging'), ['kv_namespace KV k2', 'plain_text A 1']);
});
test('queues: producers are bindings on live; an env without its own has none (not inherited)', () => {
  assert.deepEqual(wantBindings(qt, 'live'), ['plain_text A 1', 'queue BQ_DLQ rows-dlq']);
  assert.deepEqual(wantBindings(qt, 'staging'), ['plain_text A 1']);
  assert.deepEqual(queuesFor(qt, 'staging'), {}); assert.deepEqual(consumersFor(qt, 'staging'), []); assert.deepEqual(queueNamesFor(qt, 'staging'), []);
});
test('queues: consumers in the API\'s terms (timeout in ms); names include dead-letter queues', () => {
  assert.deepEqual(consumersFor(qt, 'live'), [{ queue: 'rows', dead_letter_queue: 'rows-dlq', batch_size: 100, max_retries: 8, max_wait_time_ms: 5000 }]);
  assert.deepEqual(queueNamesFor(qt, 'live'), ['rows', 'rows-dlq']);
  assert.deepEqual(queueConfigProblems(qt, 'live'), []);
});
test('queueConfigProblems: unhandled keys, missing settings, own dead-letter queue, a queue twice', () => {
  const t = structuredClone(qt);
  t.queues.consumers.push({ queue: 'rows', max_batch_size: 1, max_retries: 1, dead_letter_queue: 'rows', retry_delay: 3 });
  t.queues.producers[0].delivery_delay = 5;
  const p = queueConfigProblems(t, 'live').join('; ');
  for (const re of [/delivery_delay is not handled/, /retry_delay is not handled/, /consumed twice/, /max_batch_timeout must be set/, /dead_letter_queue "rows"/]) assert.match(p, re);
});
test('consumerState / consumerDiff: mine, none, another Worker refused', () => {
  const q = c => ({ queue_id: 'q1', queue_name: 'rows', consumers: c });
  const want = consumersFor(qt, 'live')[0];
  assert.deepEqual(consumerState(q([]), 'jbx-q'), { mine: null });
  assert.deepEqual(consumerDiff(want, null), ['not set']);
  const s = consumerState(q([{ consumer_id: 'c1', type: 'worker', script: 'jbx-q', dead_letter_queue: 'rows-dlq', settings: { batch_size: 100, max_retries: 8, max_wait_time_ms: 5000 } }]), 'jbx-q');
  assert.equal(s.consumer_id, 'c1'); assert.deepEqual(consumerDiff(want, s.mine), []);
  assert.throws(() => consumerState(q([{ consumer_id: 'c2', type: 'worker', script: 'jbx-other', settings: {} }]), 'jbx-q'), /consumed by jbx-other/);
  assert.throws(() => consumerState(q([{ consumer_id: 'c3', type: 'http_pull', settings: {} }]), 'jbx-q'), /consumed by http_pull/);
});

// Go live rules (v1.0.9): rollout.max_wait_minutes and rollout.dark, as proof.mjs (CI) and rollout.mjs check them.
import { maxWait, waitProblems, darkProblems, HELD_EXIT } from '../../scripts/door/worker.mjs';
const DTOML = { d1_databases: [{ binding: 'DB', database_id: 'db1' }], kv_namespaces: [{ binding: 'SNAP', id: 'TBD' }] };
const DPIPE = { smoke: [{ name: 's', path: '/' }] };
const DOK = { release: 'v7', switches: [{ kind: 'd1', binding: 'DB', key: 'price_actions', off: ['off', 'dry'] }] };
test('maxWait: missing = 120; waitProblems: at least max_watch_minutes, at most 300, a number', () => {
  assert.equal(maxWait({}), 120); assert.equal(HELD_EXIT, 4);
  assert.deepEqual(waitProblems({ max_watch_minutes: 30 }), []);
  assert.deepEqual(waitProblems({ max_watch_minutes: 30, max_wait_minutes: 30 }), []);
  for (const v of [29, 301, '60', null]) assert.equal(waitProblems({ max_watch_minutes: 30, max_wait_minutes: v }).length, 1, String(v));
});
test('darkProblems: a good declaration passes', () => assert.deepEqual(darkProblems(DOK, 'v7', DPIPE, DTOML), []));
test('darkProblems: another release, no switches, no smoke list: each refused', () => {
  assert.match(darkProblems(DOK, 'v8', DPIPE, DTOML).join(), /rollout\.dark\.release "v7" is not this release "v8"/);
  assert.match(darkProblems({ release: 'v7', switches: [] }, 'v7', DPIPE, DTOML).join(), /lists no switches/);
  assert.match(darkProblems({ release: 'v7' }, 'v7', DPIPE, DTOML).join(), /lists no switches/);
  assert.match(darkProblems(DOK, 'v7', {}, DTOML).join(), /needs pipeline\.json smoke/);
});
test('darkProblems: bad switches refused (kind, key, off, table, unknown keys, binding not live or TBD)', () => {
  const one = s => darkProblems({ release: 'v7', switches: [s] }, 'v7', DPIPE, DTOML).join('; ');
  assert.match(one({ kind: 'env', binding: 'DB', key: 'k', off: [] }), /kind "env"/);
  assert.match(one({ kind: 'd1', binding: 'DB', key: '', off: [] }), /key must be a string/);
  assert.match(one({ kind: 'd1', binding: 'DB', key: 'k', off: [false] }), /off must be a list of strings/);
  assert.match(one({ kind: 'd1', binding: 'DB', key: 'k', table: 'config; drop', off: [] }), /table/);
  assert.match(one({ kind: 'd1', binding: 'DB', key: 'k', off: [], on: ['x'] }), /\.on is not handled/);
  assert.match(one({ kind: 'd1', binding: 'NOPE', key: 'k', off: [] }), /binding "NOPE": not a live d1 binding/);
  assert.match(one({ kind: 'kv', binding: 'SNAP', key: 'k', off: [] }), /binding "SNAP": not a live kv binding/);
  assert.match(one({ kind: 'kv', binding: 'DB', key: 'k', table: 'config', off: [] }), /\.table is not handled/);
});
// r2_buckets (v1.0.12): carried like Hyperdrive, never inherited by an env.
test('r2_buckets: live carries them; an env without its own has none; an env with its own gets its own', () => {
  const t = structuredClone(toml); t.r2_buckets = [{ binding: 'ASSETS', bucket_name: 'x-assets' }];
  assert.ok(wantBindings(t, 'live').includes('r2_bucket ASSETS x-assets'));
  assert.ok(!wantBindings(t, 'staging').some(b => b.startsWith('r2_bucket ')));
  t.env.staging.r2_buckets = [{ binding: 'ASSETS', bucket_name: 'x-assets-staging' }];
  assert.deepEqual(wantBindings(t, 'staging').filter(b => b.startsWith('r2_bucket ')), ['r2_bucket ASSETS x-assets-staging']);
  assert.ok(!wantBindings(toml, 'live').some(b => b.startsWith('r2_bucket ')));
});
// Unreleased: what rollout.mjs prints from a failed wrangler call.
test('wranglerError: the [ERROR] line, else the last line that is not "Logs were written to"', () => {
  assert.equal(wranglerError('x\n✘ [ERROR] A request failed [code: 10021]\n\n🪵  Logs were written to "/a/b.log"\n'), '[ERROR] A request failed [code: 10021]');
  assert.equal(wranglerError('Uploading...\nsomething broke\nLogs were written to "/a/b.log"'), 'something broke');
  assert.equal(wranglerError('\n✘ [ERROR] A request to the Cloudflare API (/x) failed.\n\n  Authentication error [code: 10000]\n\nIf you think this is a bug, please open an issue\n'),
    '[ERROR] A request to the Cloudflare API (/x) failed. Authentication error [code: 10000]');
  assert.equal(wranglerError(''), '');
});
test('redact: env secret values and their encoded forms, key=value / Bearer / Cookie, token-shaped runs', () => {
  const env = { CLOUDFLARE_API_TOKEN: 'cf-fake-token-0001', PUSH_SECRET: 'sh0rt', HOME: '/root-long-path-value', DB_KEY: 'ab', AUTH_MODE: 'live' };
  const sec = envSecrets(env);
  assert.deepEqual(sec, ['cf-fake-token-0001']);
  const b64 = Buffer.from('cf-fake-token-0001').toString('base64');
  const out = redact(['a cf-fake-token-0001 b', 'x ' + b64 + ' y', 'u=' + encodeURIComponent('cf-fake-token-0001'),
    'Authorization: Bearer xyz123abc', 'password=hunter22', 'access_token=at-111', 'client_secret: cs-222', 'private_key="pk-333"',
    'access_key_id=AKID444', 'Cookie: sid=s555; theme=dark', 'Z'.repeat(45)].join('\n'), sec);
  for (const x of ['cf-fake-token-0001', b64, 'xyz123abc', 'hunter22', 'at-111', 'cs-222', 'pk-333', 'AKID444', 's555', 'Z'.repeat(45)])
    assert.ok(!out.includes(x), 'leaked ' + x + '\n' + out);
});
test('redact: prose, git shas and sha256s survive; a 32-hex id is masked', () => {
  const sha = '0123456789abcdef0123456789abcdef01234567', h = 'a'.repeat(64);
  const t = ['The API token does not have permission', 'Secret PUSH_SECRET is missing', 'Authorization header is invalid',
    `--tag ${sha}`, `sha256 ${h}`, 'version ' + ['4f1c2d3e', 'aaaa', 'bbbb', 'cccc', '0123456789ab'].join('-')].join('\n');
  assert.equal(redact(t, []), t);
  assert.equal(redact(`/accounts/${'0123456789abcdef'.repeat(2)}/workers`, []), '/accounts/[id]/workers');
  const etag = 'etag "' + 'ab'.repeat(16) + '"';
  assert.equal(redact(etag, []), etag, 'a 32-hex value outside /accounts/ or /zones/ stays');
  assert.equal(redact('live mode is live; auth true', envSecrets({ AUTH_MODE: 'live', SOME_KEY: 'true' })), 'live mode is live; auth true', 'short env values never eat words');
});
test('envSecrets: a PAT name is a secret name, PATH is not', () => {
  const v = 'ghp_' + 'x'.repeat(20);
  assert.deepEqual(envSecrets({ GH_PAT: v, PAT_DEPLOY: v + 'y', PATH: '/usr/local/bin:/usr/bin', XPATHS: '/a/b/c/d/e' }), [v, v + 'y']);
});
// ratelimits (v1.0.13): carried like R2, never inherited by an env; the binding name is `name`.
test('ratelimits: live carries them; an env without its own has none; an env with its own gets its own', () => {
  const t = structuredClone(toml); t.ratelimits = [{ name: 'BOX_LIMIT', namespace_id: '1001', simple: { limit: 30, period: 60 } }];
  assert.ok(wantBindings(t, 'live').includes('ratelimit BOX_LIMIT 1001 30/60'));
  assert.ok(!wantBindings(t, 'staging').some(b => b.startsWith('ratelimit ')));
  t.env.staging.ratelimits = [{ name: 'BOX_LIMIT', namespace_id: '1002', simple: { limit: 30, period: 10 } }];
  assert.deepEqual(wantBindings(t, 'staging').filter(b => b.startsWith('ratelimit ')), ['ratelimit BOX_LIMIT 1002 30/10']);
  assert.ok(!wantBindings(toml, 'live').some(b => b.startsWith('ratelimit ')));
  const bad = structuredClone(toml); bad.ratelimits = [{ name: 'BOX_LIMIT', namespace_id: '1001' }];
  assert.throws(() => wantBindings(bad, 'live'), /\[\[ratelimits\]\] BOX_LIMIT needs .*limit and period/);
  bad.ratelimits = [{ name: 'BOX_LIMIT', namespace_id: '1001', simple: { limit: 30 } }];
  assert.throws(() => wantBindings(bad, 'live'), /limit and period/);
});
