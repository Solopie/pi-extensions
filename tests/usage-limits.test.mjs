import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';

const dir = mkdtempSync(join(tmpdir(), 'pi-usage-test-'));
const source = readFileSync(new URL('../usage-limits.ts', import.meta.url), 'utf8')
  .replace(/import \{ getAgentDir, type ExtensionAPI, type ExtensionContext \} from "@earendil-works\/pi-coding-agent";/,
    `const getAgentDir = () => ${JSON.stringify(dir)};`);
const mod = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(source)).toString('base64')}`);
const tick = () => new Promise(resolve => setImmediate(resolve));
const anthropic = { five_hour: { utilization: 25, resets_at: new Date(Date.now() + 3600000).toISOString() }, seven_day: { utilization: 40 }, seven_day_opus: { utilization: 60 }, seven_day_sonnet: { utilization: 70 } };
const codex = { rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 604800, reset_after_seconds: 3600 }, secondary_window: null } };
function credentials() {
  writeFileSync(join(dir, 'auth.json'), JSON.stringify(Object.fromEntries(['anthropic', 'openai-codex'].map(p => [p, { type: 'oauth', access: 'test-only', accountId: 'test-account', expires: Date.now() + 3600000 }]))));
}
function harness() {
  const events = {}, commands = {}, statuses = [];
  mod.default({ on: (name, fn) => { events[name] = fn; }, registerCommand: (name, command) => { commands[name] = command; } });
  const ctx = { hasUI: true, model: { provider: 'anthropic', id: 'claude-opus-5-5' }, ui: { setStatus: (key, value) => statuses.push({ key, value }), notify: () => {} } };
  return { events, commands, ctx, statuses, status: () => statuses.at(-1)?.value };
}

test('normalizes both providers and filters model-specific quotas', () => {
  const a = mod.normalizeAnthropic(anthropic);
  assert.equal(a.windows.length, 4);
  const status = mod.formatStatus(a, 'claude-opus-5-5');
  assert.match(status, /^Anthropic 25% 5h 40% 7d/);
  assert.doesNotMatch(status, /opus/);
  assert.doesNotMatch(status, /sonnet/);
  assert.equal(mod.formatStatus(a, 'claude-sonnet-5'), status);
  assert.match(mod.formatStatus(mod.normalizeAnthropic({seven_day_opus:{utilization:60}}), 'claude-opus'), /60% 7d/);
  assert.match(mod.formatStatus(a, 'claude-opus', true), /~$/);
  const c = mod.normalizeCodex(codex);
  assert.equal(c.windows[0].label, '7d'); // Do not assume primary means 5h.
  assert.equal(c.windows[0].used, 12);
  assert.equal(c.windows.length, 1);
  assert.equal(mod.normalizeCodex({ rate_limit: { primary_window: { used_percent: NaN } } }).windows.length, 0);
  assert.equal(mod.normalizeAnthropic({five_hour:{utilization: Infinity}}).windows.length, 0);
  assert.equal(mod.normalizeAnthropic({five_hour:{utilization: 120}}).windows[0].used, 100);
  assert.equal(mod.formatDelta(Date.now() - 1000), 'now');
  assert.equal(mod.formatStatus({windows:[]}, 'unknown'), undefined);
});

test('active model drives requests; late replies cannot leak across switches', async t => {
  credentials();
  let release;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({url, options});
    if (url.includes('anthropic')) return new Promise(resolve => { release = () => resolve({ok:true, json: async () => anthropic}); });
    return {ok:true, json: async () => codex};
  });
  const h = harness();
  try {
    h.events.session_start({}, h.ctx);
    await tick();
    h.ctx.model = { provider:'openai-codex', id:'gpt-5.4' };
    h.events.model_select({model:h.ctx.model}, h.ctx);
    assert.equal(h.status(), 'usage unavailable');
    await tick();
    assert.equal(h.status(), 'Codex 12% 7d ↻1h');
    assert.equal(requests[1].options.headers['ChatGPT-Account-Id'], 'test-account');
    release(); await tick();
    assert.match(h.status(), /12% 7d/);
    h.ctx.model = {provider:'ollama', id:'local'};
    h.events.model_select({model:h.ctx.model}, h.ctx);
    assert.equal(h.status(), undefined);
    h.events.agent_settled({}, h.ctx); await tick();
    assert.equal(requests.length, 2);
    h.ctx.model = {provider:'anthropic', id:'claude-sonnet-5'};
    h.events.model_select({model:h.ctx.model}, h.ctx);
    assert.match(h.status(), /40% 7d/);
    assert.doesNotMatch(h.status(), /opus/);
    assert.equal(requests.length, 2); // Cached and throttled on switch back.
  } finally { h.events.session_shutdown(); }
  assert.equal(h.status(), undefined);
});

test('missing credentials can recover; failures mark cache stale and expiry hides it', async t => {
  writeFileSync(join(dir, 'auth.json'), '{}');
  let fail = false;
  t.mock.method(globalThis, 'fetch', async () => {
    if (fail) throw new Error('offline');
    return {ok:true, json:async () => anthropic};
  });
  const h = harness();
  try {
    h.events.session_start({}, h.ctx); await tick();
    assert.equal(h.status(), 'usage unavailable');
    credentials();
    await h.commands.limits.handler('', h.ctx);
    assert.match(h.status(), /25% 5h/);
    fail = true;
    await h.commands.limits.handler('', h.ctx);
    assert.match(h.status(), /~$/);
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 1801000);
    await h.commands.limits.handler('', h.ctx);
    assert.equal(h.status(), 'usage unavailable');
  } finally { h.events.session_shutdown(); }
});

test('429 backs off even forced refreshes and identifies throttling', async t => {
  credentials();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return {ok:false, status:429, headers:new Headers({'retry-after':'0'})};
  });
  const h = harness();
  try {
    await h.commands.limits.handler('', h.ctx);
    assert.equal(h.status(), 'usage rate-limited');
    await h.commands.limits.handler('', h.ctx);
    h.events.agent_settled({}, h.ctx); await tick();
    assert.equal(calls, 1);
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 300001);
    await h.commands.limits.handler('', h.ctx);
    assert.equal(calls, 2);
  } finally { h.events.session_shutdown(); }
});

test('headless sessions do not poll', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('unexpected'); });
  const h = harness(); h.ctx.hasUI = false;
  try {
    h.events.session_start({}, h.ctx);
    h.events.model_select({model:h.ctx.model}, h.ctx);
    h.events.agent_settled({}, h.ctx);
    await tick();
    assert.equal(calls, 0);
    assert.equal(h.statuses.length, 0);
  } finally { h.events.session_shutdown(); rmSync(dir, {recursive:true, force:true}); }
});
