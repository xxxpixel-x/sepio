import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { estimateTokens } from '../src/context.mjs';
import { buildTurnContext } from '../src/prompts.mjs';
import { effectiveCompactAt, handoffAt, reachedHandoff } from '../src/session-fill.mjs';
import { createSettings } from '../src/settings.mjs';
import { startServer } from '../src/app-server.mjs';
import { runTurn as demo } from '../src/engines/mock.mjs';
import { apiRequest, isHandoffCall, HANDOFF_IDLE, isMemoryCall, MEMORY_IDLE, makeSpace, tempDir, until, settleSpace, testInChinese as test } from './helpers.mjs';

const alice = { id: 'member_a', engine: 'claude-code', name: 'Alice' };
const bob = { id: 'member-b', engine: 'codex', name: 'Bob' };
const idle = (s) => until(() => s.pendingOperations.size, (n) => n === 0);
const gate = () => Promise.withResolvers();

test('context settings validate bounds, preserve provider windows and persist learned limits separately', (t) => {
  const file = path.join(tempDir(t), 'settings.json');
  const settings = createSettings(file);
  assert.equal(settings.publicView().autoHandoffPct, 50);
  for (const n of [0, 10, 95, 51]) assert.equal(settings.update({ autoHandoffPct: n }).autoHandoffPct, n);
  for (const n of [5, 99, -1, '50', 10.5]) assert.throws(() => settings.update({ autoHandoffPct: n }));
  const [provider] = settings.update({ providers: [{ name: 'Example', model: 'm', contextWindow: 12345 }] }).providers;
  settings.rememberContextLimit('provider:' + provider.id + ':m', 6000);
  settings.update({ providers: [{ name: 'Example', id: provider.id }] });
  assert.equal(settings.publicView().providers[0].contextWindow, 12345);
  for (const n of [-1, 1023, 4000001, '20000']) assert.throws(() => settings.update({ providers: [{ name: 'Example', contextWindow: n }] }));
  assert.equal(createSettings(file).publicView().autoHandoffPct, 51);
  assert.deepEqual(createSettings(file).get().contextLimits, { ['provider:' + provider.id + ':m']: 6000 });
});

test('compact limits validate stored values and roll back a failed save', () => {
  const file = path.join(tempDir(), 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ compactLimits: { valid: 70000, zero: 0, float: 2.5, text: '2', unsafe: 2 ** 53 } }));
  const settings = createSettings(file);
  for (const [key, value] of [['', 3], ['other', -1], ['other', 3.5], ['other', 2 ** 53]]) settings.rememberCompactLimit(key, value);
  assert.deepEqual(settings.publicView().compactLimits, { valid: 70000 });
  fs.writeFileSync(file, '{"compactLimits":[]}');
  assert.throws(() => settings.rememberCompactLimit('valid', 90000));
  assert.deepEqual(settings.get().compactLimits, { valid: 70000 });
  assert.equal(createSettings(file).settingsCorrupt.source, 'reset');
});

test('handoff rounds fractional targets up and applies only compact points valid for the window', () => {
  assert.equal(effectiveCompactAt(401, { learnedCompactAt: 401, presetCompactAt: 400 }), 401);
  assert.equal(effectiveCompactAt(401, { learnedCompactAt: 402, presetCompactAt: 400 }), 400);
  assert.equal(effectiveCompactAt(400, { presetCompactAt: 400 }), 0);
  assert.equal(effectiveCompactAt(401, { learnedCompactAt: -2, presetCompactAt: 1.5 }), 0);
  assert.deepEqual(handoffAt(101, 50), { tokens: 51, capped: false, compactAt: 0 });
  assert.equal(reachedHandoff({ used: 50, window: 101 }, 50), false);
  assert.equal(reachedHandoff({ used: 51, window: 101 }, 50), true);
  assert.deepEqual(handoffAt(101, 50, 55), { tokens: 49, capped: true, compactAt: 55 });
  assert.equal(handoffAt(100, 45, 50).capped, false);
  assert.deepEqual(handoffAt(0, 50), { tokens: 0, capped: false, compactAt: 0 });
});

test('automatic handoff caps a 1M Claude session at 360k and respects smaller windows and disabled handoff', async (t) => {
  const space = makeSpace(tempDir(), { members: [alice] });
  t.after(() => settleSpace(space));
  let usage;
  space.registry.runTurn = async (_, opts) => isMemoryCall(opts) ? MEMORY_IDLE : isHandoffCall(opts) ? HANDOFF_IDLE
    : { text: 'answer', sessionId: 'session', usage };
  const speak = async (contextUsed, contextWindow) => {
    usage = { contextUsed, contextWindow };
    space.userMessage('continue');
    await idle(space);
  };
  const view = () => space.contextView().members[alice.id];
  await speak(350000, 1000000);
  assert.deepEqual([view().handoffAt, view().capped, view().compactAt, view().handoffs], [360000, true, 400000, []]);
  await speak(370000, 1000000);
  assert.deepEqual(view().handoffs.map(h => h.reason), ['auto']);
  assert.equal(space.data.memberState[alice.id], undefined);
  await speak(95000, 200000);
  assert.deepEqual([view().handoffAt, view().capped, 'compactAt' in view()], [100000, false, false]);
  space.updateMember(alice.id, { handoffPct: 0 });
  await speak(900000, 1000000);
  assert.deepEqual([view().handoffAt, view().capped, view().compactAt, view().handoffs.length], [0, false, 400000, 1]);
  assert.equal(space.data.memberState[alice.id].sessionId, 'session');
});

test('latest automatic compaction overrides the preset for its provider and model, including after reload', (t) => {
  const space = makeSpace(tempDir(), { members: [alice] });
  t.after(() => settleSpace(space));
  const settings = space.registry.settings;
  const [provider] = settings.update({ providers: [{ name: 'Fixture', model: 'custom', contextWindow: 1000000 }] }).providers;
  const member = { ...alice, source: provider.id };
  for (const preTokens of [300000, 480000]) {
    space.recordCompactions(member, [{ trigger: 'auto', preTokens }]);
    const reloaded = createSettings(path.join(settings.dir, 'settings.json'));
    assert.deepEqual(reloaded.publicView().compactLimits, { ['provider:' + provider.id + ':custom']: preTokens });
    assert.deepEqual(space.memberHandoffTarget(member), { tokens: preTokens * 0.9, capped: true, compactAt: preTokens });
  }
  assert.equal(space.memberCompactAt({ ...member, model: 'other' }, 1000000), 400000);
});

for (const trigger of ['auto', 'manual']) {
  test(trigger + ' compaction preserves the session and replays full memory and recap for just one turn', async (t) => {
    const space = makeSpace(tempDir(), { members: [alice] });
    t.after(() => settleSpace(space));
    const calls = [], events = [];
    space.on('event', ev => { if (ev.type === 'handoff') events.push(ev); });
    space.memory.append([{ type: 'constraint', text: '沿用旧编号', source: {} },
      { type: 'fact', text: '红杉档案位于北楼', topics: ['档案'], source: {} }]);
    space.updateRecap('旧项目已完成验收', 0);
    // 导入的会话会沿用旧状态中的额外字段，也必须清除上一轮的记忆游标和 reanchor。
    if (trigger === 'manual') space.data.memberState[alice.id] = { importId: 'source', sessionId: 'original', seen: 0, fork: false };
    const sessionId = space.data.memberState[alice.id]?.sessionId || 'private';
    const compact = { trigger, preTokens: 410000, postTokens: 60000 };
    let compacting = false;
    space.registry.runTurn = async (_, opts) => {
      if (isMemoryCall(opts)) return MEMORY_IDLE;
      calls.push(opts);
      return { text: 'answer', ...(compacting ? { compactions: [compact], usage: { contextUsed: 410000, contextWindow: 1000000 } } : { sessionId }) };
    };
    const speak = async (text) => { space.userMessage(text); await idle(space); };
    const state = () => space.data.memberState[alice.id];
    await speak('开始');
    assert.equal(state().lastMemoryId, 2);
    compacting = true;
    await speak('再聊一轮');
    compacting = false;
    assert.equal(calls.length, 2);
    assert.equal(calls[1].sessionId, sessionId);
    assert.deepEqual([state().sessionId, state().est, state().reanchor, 'lastMemoryId' in state()], [sessionId, 60000, true, false]);
    const [handoff] = space.data.handoffs[alice.id];
    assert.ok(handoff.at > 0);
    assert.deepEqual(handoff, { at: handoff.at, reason: 'engine_compacted', summary: '', preTokens: 410000, postTokens: 60000 });
    assert.deepEqual(events, [{ type: 'handoff', memberId: alice.id, handoff }]);
    assert.deepEqual(space.store.load(space.id).handoffs[alice.id], [handoff]);
    assert.deepEqual(space.registry.settings.publicView().compactLimits, trigger === 'auto' ? { 'claude-code:default': 410000 } : {});

    await speak('查红杉');
    assert.equal(calls[2].sessionId, sessionId);
    assert.equal(space.contextView().members[alice.id].breakdown.omitted.count, 0);
    assert.match(calls[2].prompt, /# 空间记忆库[\s\S]*沿用旧编号/);
    assert.match(calls[2].prompt, /## 记忆库目录[\s\S]*档案/);
    assert.match(calls[2].prompt, /红杉档案位于北楼/);
    assert.match(calls[2].prompt, /# 前情提要\n旧项目已完成验收/);
    assert.doesNotMatch(calls[2].prompt, /再聊一轮/);
    assert.deepEqual([state().lastMemoryId, 'reanchor' in state()], [2, false]);
    space.memory.append([{ type: 'constraint', text: '另留一份副本', source: {} }]);
    await speak('继续');
    assert.equal(calls.length, 4);
    assert.equal(calls[3].sessionId, sessionId);
    assert.match(calls[3].prompt, /另留一份副本/);
    assert.doesNotMatch(calls[3].prompt, /沿用旧编号|记忆库目录|旧项目已完成验收/);
    assert.equal(state().lastMemoryId, 3);
  });
}

test('a forced recap is excerpted within budget even when the resumed history fits intact', () => {
  const space = { members: [alice], messages: [{ kind: 'user', seq: 1, text: '保留这条消息' }] };
  const ctx = buildTurnContext(space, alice, { since: 0, reanchor: true, system: 'rules', tokenBudget: 500,
    recap: '开头' + '长'.repeat(5000) + '结尾' });
  assert.ok(estimateTokens(ctx.system) + estimateTokens(ctx.prompt) <= 500);
  assert.equal(ctx.breakdown.omitted.count, 0);
  assert.match(ctx.prompt, /开头长+…长+结尾/);
  assert.match(ctx.prompt, /保留这条消息/);
});

test('compaction history keeps the last 30 records and the turn completes when learning fails', async (t) => {
  const space = makeSpace(tempDir(), { members: [alice] });
  t.after(() => settleSpace(space));
  space.data.handoffs[alice.id] = Array.from({ length: 30 }, (_, at) => ({ at, reason: 'manual', summary: '' }));
  const err = new Error('settings locked');
  t.mock.method(space.registry.settings, 'rememberCompactLimit', () => { throw err; });
  const report = t.mock.method(space, 'reportStorageError', () => {});
  space.registry.runTurn = async (_, opts) => isMemoryCall(opts) ? MEMORY_IDLE : { text: 'answer', sessionId: 'session',
    compactions: [{ trigger: 'auto', preTokens: 400000 }, { trigger: 'manual', postTokens: 1200 }] };
  space.userMessage('continue');
  await idle(space);
  const history = space.data.handoffs[alice.id];
  assert.equal(history.length, 30);
  assert.equal(history[0].at, 2);
  assert.deepEqual(history.slice(-2).map(({ at, ...rest }) => rest), [
    { reason: 'engine_compacted', summary: '', preTokens: 400000 },
    { reason: 'engine_compacted', summary: '', postTokens: 1200 },
  ]);
  assert.deepEqual(report.mock.calls.map(c => c.arguments), [['settings', err]]);
  assert.equal(space.data.memberState[alice.id].est, 1200);
  assert.deepEqual([space.data.messages.at(-1).text, space.data.messages.at(-1).error], ['answer', undefined]);
});

test('fresh group sessions budget 60% of the capped handoff target with an 8000-token minimum', (t) => {
  const space = makeSpace(tempDir(), { members: [alice, bob] });
  t.after(() => settleSpace(space));
  space.data.messages.push({ kind: 'user', seq: 1, text: '文'.repeat(18000) });
  const size = () => {
    const ctx = space.chat.buildContext(alice, { tokenBudget: 80000 });
    return estimateTokens(ctx.system) + estimateTokens(ctx.prompt);
  };
  assert.ok(size() > 18000);
  for (const [compactAt, cap] of [[20000, 10800], [10000, 8000]]) {
    space.registry.settings.rememberCompactLimit('claude-code:default', compactAt);
    const tokens = size();
    assert.ok(tokens > cap - 5 && tokens <= cap, String(tokens));
  }
});

test('rollover compacts once and combines memory with a numbered recap; a concurrent edit wins', async (t) => {
  const space = makeSpace(tempDir(t), { members: [bob] });
  t.after(() => settleSpace(space));
  space.registry.settings.rememberContextLimit('codex:default', 110000);
  const compact = t.mock.method(space.memory, 'compact');
  const started = gate(), release = gate();
  const organizer = [];
  let pause = true;
  space.registry.runTurn = async (_engine, opts) => {
    if (!isMemoryCall(opts)) return { text: 'answer' };
    organizer.push(opts);
    if (pause) { started.resolve(); await release.promise; }
    return demo(opts);
  };
  space.data.messages.push(...Array.from({ length: 25 }, (_, i) => ({ kind: 'user', text: '第' + i + '条' + '字'.repeat(2500), ts: i })));
  space.save();
  space.userMessage('continue');
  await started.promise;
  // 解耦 recapTargetSeq 与 compact：无足够可清理 L1 失效/撤回条目时不触发 compact
  assert.equal(compact.mock.callCount(), 0);
  assert.equal(space.data.recapTargetSeq, 10);
  assert.equal(space.data.lastCompactedSeq, 0);
  assert.match(organizer[0].prompt, /## 移出聊天记录的消息[\s\S]*消息 10/);
  assert.match(organizer[0].prompt, /<消息 1 /);
  const edit = space.updateRecap('Keep this edit', 0);
  pause = false;
  release.resolve();
  // 若同批消息有积压，下一批可基于新版本追加；并发的旧版本必须跳过。
  await idle(space);
  assert.ok(space.data.organizeLogs[0].note);
  assert.ok(space.data.recap.text.startsWith(edit.text));
  // 写入 ≥3 条已失效 L1 条目后再触发挪档，此时应执行 compact
  const [d1, d2, d3] = space.memory.append([
    { type: 'decision', origin: 'user', text: '旧规则 1', reason: '旧', source: { messages: [1] } },
    { type: 'decision', origin: 'user', text: '旧规则 2', reason: '旧', source: { messages: [1] } },
    { type: 'decision', origin: 'user', text: '旧规则 3', reason: '旧', source: { messages: [1] } },
  ]);
  space.memory.retract(d1.id, { seqAt: 1 });
  space.memory.retract(d2.id, { seqAt: 1 });
  space.memory.retract(d3.id, { seqAt: 1 });
  space.data.messages.push(...Array.from({ length: 10 }, () => ({ kind: 'user', text: '新'.repeat(3000) })));
  space.save();
  space.userMessage('continue again');
  await idle(space);
  const recap = space.recapView();
  assert.ok(recap.text.startsWith(edit.text + '\n\n'));
  assert.match(recap.text, /消息 20/);
  assert.equal(recap.uptoSeq, space.data.recapTargetSeq);
  assert.ok(recap.editedByUser && recap.version > edit.version && recap.updatedAt);
  assert.equal(compact.mock.callCount(), 1);
  const [saved] = space.store.loadAll();
  assert.deepEqual(saved.recap, recap);
  assert.ok(saved.organizeLogs.some((r) => r.memberId === bob.id && r.usage.input > 0 && r.recapUptoSeq === recap.uptoSeq));
});

test('auto-handoff uses old session, files failed approaches, then hands three recent rounds to a fresh session', async (t) => {
  const space = makeSpace(tempDir(t), { members: [alice] });
  t.after(() => settleSpace(space));
  const calls = [], handoffs = [];
  let usage = {};
  space.registry.runTurn = async (_engine, opts) => {
    if (isMemoryCall(opts)) return demo(opts);
    if (isHandoffCall(opts)) {
      handoffs.push(opts);
      assert.equal(space.running, false);
      return { text: '索引方案失败，因为目录只读。未完成：检查消息 6。' };
    }
    calls.push(opts);
    return { text: '答复-' + calls.length, sessionId: opts.sessionId || 'session-' + calls.length, usage };
  };
  space.registry.settings.update({ autoHandoffPct: 0 });
  usage = { contextUsed: 99, contextWindow: 100 };
  space.userMessage('第1题');
  await idle(space);
  space.registry.settings.update({ autoHandoffPct: 50 });
  // 缺的「已用」用 Sepio 的估算补，缺的窗口用型号预设（Claude 20 万）补：这几轮都远没到 50%
  for (const [i, incomplete] of [[2, {}], [3, { contextWindow: 1000000 }], [4, { contextUsed: 98 }]]) {
    usage = incomplete;
    space.userMessage('第' + i + '题');
    await idle(space);
  }
  assert.equal(handoffs.length, 0);
  usage = { contextUsed: 50, contextWindow: 100 };
  space.userMessage('第5题');
  await idle(space);
  assert.equal(handoffs.length, 1);
  assert.deepEqual([handoffs[0].sessionId, handoffs[0].access, handoffs[0].keepSession], ['session-1', 'read', true]);
  const [handoff] = space.data.handoffs[alice.id];
  assert.equal(handoff.reason, 'auto');
  assert.equal(space.data.memberState[alice.id].pendingHandoff, handoff.summary);
  assert.equal(space.data.messages.length, 10);
  const rejected = space.memory.active().find((e) => e.type === 'rejected');
  assert.match(rejected.text, /索引方案失败/);
  assert.equal(rejected.origin, 'attempt');
  assert.deepEqual(rejected.attempt, { memberId: alice.id, engine: alice.engine });
  assert.deepEqual(rejected.source.messages, [10]);
  usage = {};
  space.userMessage('第6题');
  await idle(space);
  const next = calls.at(-1);
  assert.equal(next.sessionId, undefined);
  assert.ok(next.prompt.includes(handoff.summary));
  assert.deepEqual(next.prompt.match(/第\d题/g), ['第4题', '第5题', '第6题']);
  assert.match(next.prompt, /# 空间记忆库[\s\S]*索引方案失败/);
  assert.equal(space.data.memberState[alice.id].pendingHandoff, undefined);
  assert.equal(space.data.memberState[alice.id].sessionId, 'session-6');
});

test('handoff failures and aborts preserve the old session; configuration changes use the old member', async (t) => {
  const space = makeSpace(tempDir(t), { members: [alice] });
  t.after(() => settleSpace(space));
  const state = { sessionId: 'old', seen: 2, sig: 'old-sig' };
  space.data.memberState[alice.id] = { ...state };
  let fail = true;
  const old = [];
  space.registry.runTurn = async (_engine, opts) => {
    if (isMemoryCall(opts)) return MEMORY_IDLE;
    assert.ok(isHandoffCall(opts));
    old.push(opts);
    if (fail) throw Object.assign(new Error('interrupted'), { aborted: true });
    return { text: '待办：核对任务 T2' };
  };
  await assert.rejects(space.handoffMember(alice.id), /interrupted/);
  assert.deepEqual(space.data.memberState[alice.id], state);
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal(await space.handoffMember(alice.id, 'auto'), null);
  assert.ok(warn.mock.callCount() > 0);
  assert.deepEqual(space.data.memberState[alice.id], state);
  fail = false;
  space.update({ members: [{ ...alice, model: 'new' }] });
  assert.equal(space.data.memberState[alice.id], undefined);
  await idle(space);
  assert.equal(old.at(-1).model, '');
  assert.equal(old.at(-1).sessionId, 'old');
  assert.match(space.data.memberState[alice.id].pendingHandoff, /T2/);
  space.data.memberState[alice.id] = state;
  space.update({ members: [alice, bob] });
  assert.equal(space.data.memberState[alice.id], undefined);
  await idle(space);
  // 多人空间里也是长会话：新会话照样带上交接说明
  assert.match(space.data.memberState[alice.id].pendingHandoff, /T2/);
  assert.deepEqual(space.data.handoffs[alice.id].map((h) => h.reason), ['config_changed', 'config_changed']);
});

test('members hand off at their own threshold, using Sepio estimates when the engine reports no usage', async (t) => {
  const space = makeSpace(tempDir(t), { members: [alice, bob] });
  t.after(() => settleSpace(space));
  const handoffs = [];
  space.registry.supportsResume = (engine) => engine === bob.engine;
  space.registry.runTurn = async (engine, opts) => {
    if (isMemoryCall(opts)) return MEMORY_IDLE;
    if (isHandoffCall(opts)) { handoffs.push(engine); return HANDOFF_IDLE; }
    opts.onDelta('好');
    // Alice 报告用量（窗口 1000，已用 400）；Bob 什么都不报
    return { text: '好', sessionId: opts.sessionId || engine + '-session', ...(engine === alice.engine ? { usage: { contextUsed: 400, contextWindow: 1000 } } : {}) };
  };
  space.registry.settings.update({ autoHandoffPct: 50 });
  assert.throws(() => space.updateMember(alice.id, { handoffPct: 5 }), /10 到 95/);
  space.updateMember(alice.id, { handoffPct: 40 });
  space.updateMember(bob.id, { handoffPct: 0 });
  space.userMessage('@Alice @Bob 各说一句');
  await idle(space);
  assert.deepEqual(handoffs, [alice.engine]);
  assert.ok(space.data.memberState[bob.id].est > 0);

  const view = space.contextView();
  assert.equal(view.autoHandoffPct, 50);
  assert.deepEqual([view.members[alice.id].handoffPct, view.members[bob.id].handoffPct], [40, 0]);
  assert.deepEqual(view.members[bob.id].fill.estimated, true);

  // 估算也能触发：把 Bob 的窗口学成很小，并改回跟随全局
  space.registry.settings.rememberContextLimit('codex:default', 100);
  space.updateMember(bob.id, { handoffPct: null });
  assert.equal(space.data.members.find((m) => m.id === bob.id).handoffPct, undefined);
  space.autoHandoff();
  await idle(space);
  assert.deepEqual(handoffs, [alice.engine, bob.engine]);
});

test('context, recap, settings and manual handoff HTTP responses have the exact contract', async (t) => {
  const server = await startServer({ port: 0, mock: true, dataDir: tempDir(t) });
  t.after(() => server.close());
  const call = async (url, method = 'GET', body) => {
    const r = await apiRequest(server, url, method, body);
    return { status: r.status, data: await r.json() };
  };
  const empty = { text: '', uptoSeq: 0, version: 0, editedByUser: false, updatedAt: null };
  const created = await call('/api/spaces', 'POST', { members: [alice], access: 'read' });
  assert.equal(created.status, 201);
  const url = '/api/spaces/' + created.data.id;
  const preview = (await call(url + '/context')).data;
  assert.deepEqual(Object.keys(preview).sort(), ['autoHandoffPct', 'members', 'recap']);
  assert.equal(preview.autoHandoffPct, 50);
  assert.deepEqual(preview.recap, empty);
  const p = preview.members[alice.id];
  assert.deepEqual(Object.keys(p).sort(), ['breakdown', 'canHandoff', 'capped', 'fill', 'handoffAt', 'handoffPct', 'handoffs', 'lastTurnAt', 'mode', 'running']);
  assert.deepEqual([p.lastTurnAt, p.mode, p.canHandoff, p.running, p.handoffs, p.fill, p.handoffPct, p.handoffAt, p.capped], [0, 'session', true, false, [], null, 50, 100000, false]);
  const other = await call('/api/spaces', 'POST', { members: [{ ...bob, engine: 'gemini' }] });
  const stateless = (await call('/api/spaces/' + other.data.id + '/context')).data.members[bob.id];
  assert.equal(stateless.mode, 'stateless');
  assert.deepEqual(Object.keys(stateless).sort(), ['breakdown', 'canHandoff', 'handoffs', 'lastTurnAt', 'mode', 'running']);
  for (const [section, fields] of Object.entries({ system: [], recap: [], imports: [], files: [], recent: ['count'], omitted: ['count'], memory: ['entryIds'] })) {
    assert.deepEqual(Object.keys(p.breakdown[section]).sort(), ['chars', 'tokens', ...fields].sort());
  }
  assert.deepEqual(p.breakdown.memory.entryIds, []);
  assert.equal((await call('/api/spaces/00000000-0000-0000-0000-000000000000/context')).status, 404);
  for (const body of [{}, { text: 3 }]) assert.equal((await call(url + '/recap', 'PUT', body)).status, 400);
  const saved = await call(url + '/recap', 'PUT', { text: '  edited  ', version: 0 });
  assert.deepEqual(Object.keys(saved.data), ['recap']);
  assert.equal(saved.status, 200);
  const conflict = await call(url + '/recap', 'PUT', { text: 'stale', version: 0 });
  assert.equal(conflict.status, 409);
  assert.deepEqual(Object.keys(conflict.data).sort(), ['error', 'recap']);
  assert.deepEqual(conflict.data.recap, saved.data.recap);
  assert.equal(conflict.data.recap.text, 'edited');
  assert.equal((await call('/api/settings')).data.autoHandoffPct, 50);
  assert.equal((await call('/api/settings', 'PUT', { autoHandoffPct: 5 })).status, 400);
  assert.equal((await call('/api/settings', 'PUT', { autoHandoffPct: 0 })).data.autoHandoffPct, 0);

  const started = gate(), release = gate(), handoffStarted = gate(), finishHandoff = gate();
  server.registry.runTurn = async (_engine, opts) => {
    if (isMemoryCall(opts)) return MEMORY_IDLE;
    if (isHandoffCall(opts)) { handoffStarted.resolve(); await finishHandoff.promise; return HANDOFF_IDLE; }
    started.resolve();
    await release.promise;
    opts.onActivity({ kind: 'command', label: 'Run npm test' });
    return { text: 'answer', sessionId: 'first' };
  };
  await call(url + '/messages', 'POST', { text: 'hello' });
  await started.promise;
  const route = url + '/members/' + alice.id + '/handoff';
  const busy = await call(route, 'POST');
  assert.equal(busy.status, 409);
  assert.deepEqual(Object.keys(busy.data), ['error']);
  release.resolve();
  await until(async () => (await call(url)).data.running, (v) => !v);
  const handoff = call(route, 'POST');
  await handoffStarted.promise;
  assert.equal((await call(route, 'POST')).status, 409);
  finishHandoff.resolve();
  const done = await handoff;
  assert.equal(done.status, 200);
  assert.equal(done.data.ok, true);
  assert.deepEqual(done.data.handoff, { at: done.data.handoff.at, summary: '', reason: 'manual' });
  const unknown = await call(url + '/members/no_such_id/handoff', 'POST');
  assert.equal(unknown.status, 404);
  assert.deepEqual(Object.keys(unknown.data), ['error']);
  const view = (await call(url + '/context')).data.members[alice.id];
  assert.deepEqual(view.handoffs, [done.data.handoff]);
  assert.ok(view.lastTurnAt > 0);
  assert.equal(view.breakdown.recent.count, 1);
  assert.deepEqual((await call(url)).data.messages.at(-1).actions, ['npm test']);
});

