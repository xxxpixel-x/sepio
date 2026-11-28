import assert from 'node:assert/strict';
import path from 'node:path';
import { Space, runNeedsUser } from '../src/space.mjs';
import { parseReview } from '../src/task-prompts.mjs';
import { startServer } from '../src/app-server.mjs';
import { apiRequest, isMemoryCall, makeSpace, MEMORY_IDLE, tempDir, testInChinese as test, until } from './helpers.mjs';

const a = 'member-a', b = 'member-b', c = 'member-c';
const members = [{ id: a, name: 'Alice', engine: 'claude-code' }, { id: b, name: 'Bob', engine: 'codex' },
  { id: c, name: 'Cleo', engine: 'gemini' }];
const task = { id: 'T1', title: '制作样例索引', spec: '列出样例的标题', assigneeId: a };
const plan = { tasks: [task], acceptance: ['有标题'] };
const approve = { ok: true }, concern = { ok: false, issues: ['应按日期排序，便于查找新样例'] };
const done = '索引写好了。\n结果：完成';
const defaults = { plan: null, review: null, execute: null, verify: null };
const status = (space, value) => until(() => space.run.data.status, v => v === value);
const stopped = space => until(() => space.run.data.stops.find(s => s.type === 'member-unavailable'), Boolean);
const assigned = { plan: b, review: [c], execute: [a], verify: c };
const sides = (topic, byPlan, byReview) => ({ topic, sides: [
  { memberId: b, view: byPlan, why: '方便读者查找' }, { memberId: c, view: byReview, why: '方便维护索引' },
] });
const disputes = { items: [sides('排序', '按标题排序', '按日期排序'), sides('日期格式', '只写年月', '写完整日期')] };
const choices = { D1: { side: c }, D2: { custom: '使用 ISO 日期' } };

function simulate(registry, behavior = {}) {
  const calls = [];
  registry.runTurn = async (engine, opts) => {
    if (isMemoryCall(opts)) return MEMORY_IDLE;
    const stage = /计划用下面的 JSON|Return the plan|"assumptions":/.test(opts.system) ? 'plan'
      : /请你审阅计划|asks you to review/.test(opts.system) ? 'review'
      : /请整理互审|Prepare the unresolved/.test(opts.system) ? 'dispute'
      : /负责独立验证|independent verifier/.test(opts.system) ? 'verify'
      : /又发来一条消息/.test(opts.system) ? 'change'
      : /简洁的总结/.test(opts.system) ? 'summary' : 'execute';
    const call = { stage, member: members.find(m => m.engine === engine)?.id, ...opts };
    calls.push(call);
    const response = behavior[stage] ? await behavior[stage](call, calls.filter(o => o.stage === stage).length) : {
      plan, review: approve, execute: done, verify: { verdicts: [{ item: '有标题', result: 'pass' }] },
      dispute: disputes, summary: '索引整理完成', change: '答复。\n```json\n{"type":"answer"}\n```',
    }[stage];
    return { text: typeof response === 'string' ? response : JSON.stringify(response) };
  };
  return calls;
}

function cleanup(t, space) {
  t.after(async () => { space.shutdown(); await Promise.allSettled([...space.pendingOperations]); });
}

function fixture(t, options = {}, behavior = {}) {
  const root = tempDir();
  const space = makeSpace(root, { kind: 'task', objective: '整理虚构的样例索引', members, clarify: false, ...options });
  space.update({ memoryAuto: false });
  const calls = simulate(space.registry, behavior);
  cleanup(t, space);
  const reopen = async () => {
    space.shutdown();
    await Promise.allSettled([...space.pendingOperations]);
    const restored = new Space(space.store.loadAll()[0], { registry: space.registry, store: space.store, dataDir: path.join(root, 'data') });
    cleanup(t, restored);
    return restored;
  };
  return { space, calls, reopen };
}

test('指定成员先澄清，再写计划、标准与建议命令；协调者接收排队的消息并直接改计划', async t => {
  const { space, calls } = fixture(t, { clarify: true, autonomy: 'step', roles: { ...assigned, execute: [c, b] } }, {
    plan: (_o, n) => n === 1 ? { questions: [{ id: 'Q1', text: '索引给谁看？', default: '读者' }] } : { ...plan, checks: ['echo sample'] },
    change: () => '按日期分组。\n```json\n' + JSON.stringify({ type: 'change', tasks: [{ ...task, spec: '索引按日期分组' }] }) + '\n```',
  });
  await space.startTask();
  await status(space, 'clarifying');
  const msg = space.userMessage('索引按日期分组');
  assert.ok(msg.queued);
  await space.runAction('clarify-answer', { answers: { Q1: '编者' } });
  await until(() => space.data.messages.find(m => m.replyTo === msg.id && m.decision), Boolean);
  assert.deepEqual(calls.map(o => [o.stage, o.member]), [['plan', b], ['plan', b], ['review', c], ['change', a]]);
  assert.match(calls[0].system, /方案起草人.*Alice 是协调者/);
  assert.match(calls[1].prompt, /编者/);
  assert.match(calls[1].system, /只把子任务分给这些成员：Cleo、Bob/);
  assert.match(calls.at(-1).system, /只把子任务分给这些成员：Cleo、Bob/);
  assert.deepEqual(space.run.data.proposedChecks, ['echo sample']);
  assert.equal(space.run.task('T1').assigneeId, c);
  assert.equal(space.run.task('T1').spec, '索引按日期分组');
  await space.runAction('approve-plan', { checks: [], tasks: [task] });
  await until(() => space.run.task('T1').status, s => s === 'review');
  assert.equal(space.run.task('T1').attempts[0].memberId, c);
  await assert.rejects(space.runAction('reassign', { taskId: 'T1', memberId: a }), /执行名单/);
  await space.runAction('approve-task', { taskId: 'T1' });
  await status(space, 'done');
  assert.equal(calls.at(-1).member, a);
});

test('指定验证者与执行者相同时按实际执行人回避，每个子任务仍运行确认清单', async t => {
  const { space, calls } = fixture(t, { autonomy: 'step', checks: ['echo fixture'], roles: { review: [], verify: b } }, {
    plan: () => ({ ...plan, tasks: [{ ...task, assigneeId: b }, { ...task, id: 'T2', deps: ['T1'] }] }),
  });
  await space.startTask();
  await status(space, 'plan_review');
  await space.runAction('approve-plan');
  await until(() => space.run.task('T1').status, s => s === 'review');
  assert.equal(space.run.task('T1').verify[0].memberId, a);
  space.update({ task: { roles: { verify: a } } });
  await space.runAction('approve-task', { taskId: 'T1' });
  await until(() => space.run.task('T2').status, s => s === 'review');
  const record = space.run.task('T2').verify[0];
  assert.ok(!record.memberId && !record.passed);
  assert.equal(space.run.task('T2').manualReview, true);
  assert.match(record.checks[0].out, /fixture/);
  assert.deepEqual(record.verdicts, [{ item: '有标题', result: 'unsure', why: '没有可以验证的成员' }]);
  assert.equal(calls.filter(o => o.stage === 'verify').length, 1);
});

for (const stage of ['plan', 'review', 'execute', 'verify']) {
  test('单人分工不可用，暂停后从同一步恢复：' + stage, async t => {
    let unavailable = true;
    const roles = { plan: b, review: [c], execute: [c], verify: b };
    const { space, calls, reopen } = fixture(t, { roles, autonomy: 'auto' }, {
      [stage]: () => {
        if (unavailable) throw new Error('fictional engine unavailable');
        return { plan, review: approve, execute: done, verify: { verdicts: [{ item: '有标题', result: 'pass' }] } }[stage];
      },
    });
    await space.startTask();
    const reason = await stopped(space);
    assert.equal(reason.stage, stage);
    assert.equal(reason.memberId, [roles[stage]].flat()[0]);
    assert.ok(space.run.data.paused && runNeedsUser(space.run.data));
    assert.deepEqual(calls.filter(o => o.stage === stage).map(o => o.member), [reason.memberId]);
    const restored = await reopen();
    unavailable = false;
    await restored.runAction('resume', { type: reason.type, memberId: reason.memberId, taskId: reason.taskId });
    await status(restored, 'done');
    assert.deepEqual(calls.filter(o => o.stage === stage).map(o => o.member), [reason.memberId, reason.memberId]);
    assert.equal(calls.filter(o => o.stage === 'plan').length, stage === 'plan' ? 2 : 1);
    assert.equal(calls.filter(o => o.stage === 'execute').length, stage === 'execute' ? 2 : 1);
  });
}

test('规划成员未登录或额度已用完时，在调用前停下；替换分工后按新名单继续', async t => {
  const { space, calls } = fixture(t, { roles: { plan: b, review: [] } });
  const usage = { quota: { usedPct: 100, resetsAt: Date.now() + 60_000 } };
  t.mock.method(space.runHost, 'latestUsage', id => id === b ? usage : null);
  t.mock.method(space.registry, 'detect', async engine => ({ available: true, ready: engine !== members[1].engine, note: 'fixture signed out' }));
  await space.startTask();
  assert.equal((await stopped(space)).detail, '额度已用完');
  usage.quota.usedPct = 20;
  await space.runAction('resume');
  assert.equal((await stopped(space)).detail, 'fixture signed out');
  assert.equal(calls.length, 0);
  space.update({ task: { roles: { plan: c } } });
  await space.runAction('resume');
  await status(space, 'plan_review');
  assert.deepEqual(calls.map(o => o.member), [c]);
});

for (const pass of [1, 2]) {
  test('所有审阅者在第 ' + pass + ' 来回同意后按档位前进', async t => {
    const { space, calls } = fixture(t, { roles: { plan: b } }, {
      review: (o, n) => pass === 2 && o.member === c && n <= 2 ? concern : '[Agree]',
      plan: (_o, n) => n === 1 ? plan : { ...plan, tasks: [{ ...task, spec: '索引现在按日期排列' }] },
    });
    await space.startTask();
    await status(space, 'plan_review');
    const d = space.run.data;
    assert.equal(d.review.status, 'agreed');
    assert.equal(d.review.rounds.length, pass);
    assert.ok(!d.dispute);
    for (const row of d.review.rounds) assert.deepEqual(row.opinions.map(o => o.memberId), [a, c]);
    assert.ok(d.review.rounds.at(-1).opinions.every(o => o.ok));
    assert.deepEqual(calls.filter(o => o.stage === 'plan').map(o => o.member), Array(pass).fill(b));
    if (pass === 2) {
      assert.match(calls.filter(o => o.stage === 'plan')[1].prompt, /应按日期排序/);
      assert.match(calls.at(-1).prompt, /索引现在按日期排列/);
      const revision = d.planning.messages.find(m => m.id === d.review.rounds[0].revisionMessageId && m.memberId === b);
      assert.deepEqual(revision.planEdits, [{ taskId: 'T1', field: 'spec', value: '索引现在按日期排列' }]);
    }
  });
}

for (const autonomy of ['auto', 'key', 'step']) {
  test('两轮仍有分歧，全项裁决后按 ' + autonomy + ' 定稿，带来源的决定跨重开去重', async t => {
    const { space, calls, reopen } = fixture(t, { roles: assigned, autonomy }, {
      review: () => concern,
      plan: o => o.prompt.includes('按下列用户裁决定稿') ? { ...plan, tasks: [{ ...task, spec: '按日期排序，使用 ISO 日期' }] } : plan,
    });
    await space.startTask();
    await status(space, 'dispute');
    assert.ok(space.listItem().needsYou && !space.listItem().running);
    assert.equal(calls.filter(o => o.stage === 'execute').length, 0);
    assert.deepEqual(calls.map(o => o.member), [b, c, b, c, a]);
    assert.deepEqual(space.run.data.dispute.items.map(i => i.sides), disputes.items.map(i => i.sides));
    const restored = await reopen();
    const roundId = restored.run.id;
    for (const invalid of [{}, { D1: choices.D1 }, { ...choices, D1: { side: a } }, { ...choices, D2: { custom: ' ' } }]) {
      await assert.rejects(restored.runAction('dispute-resolve', { roundId, choices: invalid }), /每处/);
    }
    assert.ok(restored.run.data.dispute.items.every(i => !i.choice && !i.custom));
    await assert.rejects(restored.runAction('dispute-resolve', { roundId: 'previous', choices }), /轮次已改变/);
    await assert.rejects(restored.runAction('approve-plan'), /确认计划/);
    await restored.runAction('dispute-resolve', { roundId, choices });
    await assert.rejects(restored.runAction('dispute-resolve', { roundId, choices }), /没有待裁决/);
    await status(restored, autonomy === 'auto' ? 'done' : 'plan_review');
    assert.equal(calls.filter(o => o.stage === 'review').length, 2);
    const final = calls.filter(o => o.stage === 'plan').at(-1);
    assert.equal(final.member, b);
    for (const s of ['按日期排序', '使用 ISO 日期']) assert.ok(final.prompt.includes(s));
    assert.equal(restored.run.task('T1').spec, '按日期排序，使用 ISO 日期');
    assert.equal(restored.run.data.review.status, 'resolved');
    const decisions = () => restored.memory.entries().filter(e => e.type === 'decision' && e.confirmedBy === 'user');
    assert.deepEqual(decisions().map(e => e.text), ['排序：按日期排序', '日期格式：使用 ISO 日期']);
    assert.ok(decisions().every((e, i) => e.origin === 'user' && e.source.tasks.includes(roundId + '/dispute/D' + (i + 1))));
    restored.memoryService.restore(restored.data.runs);
    assert.equal(decisions().length, 2);
  });
}

test('坏意见、混杂同意标记、坏分歧整理都保留为需裁决的原文', async t => {
  const raw = '示例格式损坏 [同意]，仍缺索引。';
  for (const text of [raw, '', '{"ok":"true"}', '{"ok":true,"issues":["遗漏"]}']) assert.equal(parseReview(text).ok, false);
  const { space } = fixture(t, { roles: assigned, autonomy: 'auto' }, { review: () => raw, dispute: () => '{"items":[]}' });
  await space.startTask();
  await status(space, 'dispute');
  assert.equal(space.run.data.dispute.items.length, 1);
  const item = space.run.data.dispute.items[0];
  assert.deepEqual(item.sides.map(s => s.memberId), [b, c]);
  assert.equal(item.sides[1].view, raw);
  assert.ok(space.run.data.review.rounds.every(row => !row.opinions[0].ok && row.opinions[0].text === raw));
});

async function failSecondReview(t) {
  const versions = [task.spec, '旧草案按日期排列', '新草案按馆区分组'];
  const result = fixture(t, { roles: { plan: b } }, {
    plan: (_o, n) => ({ ...plan, tasks: [{ ...task, spec: versions[n - 1] }] }),
    review: (_o, n) => {
      if (n === 1) return concern;
      if (n === 4) throw new Error('审阅连接中断');
      return approve;
    },
  });
  await result.space.startTask();
  await status(result.space, 'failed');
  const d = result.space.run.data;
  assert.equal(d.error, '审阅连接中断');
  assert.equal(d.review.draft.tasks[0].spec, versions[1]);
  assert.deepEqual(d.review.rounds.map(r => r.opinions.map(o => o.memberId)), [[a, c], [a]]);
  return result;
}

test('第二轮互审失败后带意见重新规划，起草人修改当前草案，全员重新审第一轮', async t => {
  const { space, calls } = await failSecondReview(t);
  const d = space.run.data, before = calls.length;
  const feedback = '请分开列出不同馆区';
  space.userMessage(feedback);
  await status(space, 'plan_review');
  const retry = calls.slice(before);
  assert.deepEqual(retry.map(o => [o.stage, o.member]), [['plan', b], ['review', a], ['review', c]]);
  assert.match(retry[0].prompt, /你之前给出的计划[\s\S]*旧草案按日期排列/);
  assert.equal(retry[0].prompt.split(feedback).length, 2);
  assert.ok(!d.notes?.includes(feedback));
  assert.ok(retry.slice(1).every(o => o.prompt.includes('新草案按馆区分组')));
  assert.equal(d.review.rounds.length, 1);
  assert.ok(d.planning.messages.slice(-2).every(m => m.phase === 'opinion' && m.reviewRound === 1));
  assert.equal(space.run.task('T1').spec, '新草案按馆区分组');
});

test('第二轮互审失败后留空重试，只补缺少的审阅意见', async t => {
  const { space, calls } = await failSecondReview(t);
  const d = space.run.data, before = calls.length, draftId = d.review.draftMessageId;
  await space.runAction('replan', { feedback: '  ' });
  await status(space, 'plan_review');
  assert.deepEqual(calls.slice(before).map(o => [o.stage, o.member]), [['review', c]]);
  assert.equal(d.review.draftMessageId, draftId);
  assert.equal(d.review.rounds.length, 2);
  assert.equal(d.planning.messages.at(-1).reviewRound, 2);
  assert.doesNotMatch(calls.at(-1).prompt, /请重新考虑分工/);
  assert.equal(space.run.task('T1').spec, '旧草案按日期排列');
});

test('带意见重写遇到暂停，重开后继续写；新草案的审阅再失败时只重试审阅', async t => {
  const feedback = '增加馆区名称', { space, calls, reopen } = fixture(t, { roles: { plan: b } }, {
    plan: (_o, n) => {
      if (n === 2) throw new Error('起草连接中断');
      return plan;
    },
    review: (_o, n) => {
      if (n === 1 || n === 3) throw new Error('审阅连接中断');
      return approve;
    },
  });
  await space.startTask();
  await status(space, 'failed');
  await space.runAction('replan', { feedback });
  assert.equal((await stopped(space)).stage, 'plan');
  const restored = await reopen();
  await restored.runAction('resume');
  await status(restored, 'failed');
  await restored.runAction('replan');
  await status(restored, 'plan_review');
  const drafts = calls.filter(o => o.stage === 'plan');
  assert.equal(drafts.length, 3);
  assert.ok(drafts.slice(1).every(o => o.prompt.includes(task.spec) && o.prompt.split(feedback).length === 2));
  assert.deepEqual(calls.filter(o => o.stage === 'review').map(o => o.member), [a, a, c, c]);
});

test('定稿失败后带意见重新规划，将意见和已有裁决交给起草人', async t => {
  const { space, calls } = fixture(t, { roles: { review: [c] } }, {
    review: () => concern,
    plan: (_o, n) => {
      if (n === 3) throw new Error('定稿连接中断');
      return plan;
    },
  });
  await space.startTask();
  await status(space, 'dispute');
  const decisions = Object.fromEntries(space.run.data.dispute.items.map(i => [i.id, { custom: '按馆区排序' }]));
  await space.runAction('dispute-resolve', { choices: decisions });
  await status(space, 'failed');
  assert.equal(space.run.data.review.status, 'finalizing');
  const before = calls.length;
  await space.runAction('replan', { feedback: '请写清排序字段' });
  await status(space, 'plan_review');
  assert.deepEqual(calls.slice(before).map(o => o.stage), ['plan']);
  assert.match(calls.at(-1).prompt, /请写清排序字段[\s\S]*按下列用户裁决定稿[\s\S]*按馆区排序/);
  assert.equal(space.run.data.review.status, 'resolved');
});

test('裁决后的定稿调用失败，重试沿用决定且不会开启第三次互审', async t => {
  let fail = true;
  const { space, calls, reopen } = fixture(t, { roles: assigned }, {
    review: () => concern,
    plan(o) {
      if (o.prompt.includes('按下列用户裁决定稿') && fail) throw new Error('fixture quota exhausted');
      return plan;
    },
  });
  await space.startTask();
  await status(space, 'dispute');
  await space.runAction('dispute-resolve', { roundId: space.run.id, choices });
  assert.equal((await stopped(space)).memberId, b);
  assert.equal(space.run.data.review.status, 'finalizing');
  const restored = await reopen();
  fail = false;
  await restored.runAction('resume');
  await status(restored, 'plan_review');
  assert.equal(calls.filter(o => o.stage === 'review').length, 2);
  assert.match(calls.at(-1).prompt, /使用 ISO 日期/);
  assert.equal(restored.memory.entries().filter(e => e.confirmedBy === 'user').length, 2);
});

test('不审直接按全自动档执行，执行名单对首稿和协调者的中途变更均有效', async t => {
  const gate = Promise.withResolvers();
  t.after(gate.resolve);
  const { space, calls } = fixture(t, { roles: { plan: b, review: [], execute: [c, b] }, autonomy: 'auto' }, {
    execute: async (_o, n) => { if (n === 1) await gate.promise; return done; },
    change: () => '加上日期。\n```json\n' + JSON.stringify({ type: 'change', tasks: [task, { ...task, id: 'T2', deps: ['T1'] }] }) + '\n```',
  });
  await space.startTask();
  await until(() => calls.some(o => o.stage === 'execute'), Boolean);
  assert.equal(space.run.task('T1').assigneeId, c);
  space.userMessage('再加一个日期索引');
  await until(() => space.run.data.tasks.length, n => n === 2);
  assert.equal(space.run.task('T2').assigneeId, c);
  assert.equal(space.run.data.review.status, 'skipped');
  gate.resolve();
  await status(space, 'done');
  assert.equal(calls.filter(o => o.stage === 'review').length, 0);
  assert.equal(calls.find(o => o.stage === 'change').member, a);
  assert.deepEqual(calls.filter(o => o.stage === 'execute').map(o => o.member), [c, c]);
});

test('旧 discuss 数据恢复，删除成员让引用它的整个阶段回到默认，并继承到下一轮', async t => {
  const { space, calls } = fixture(t, { roles: { plan: b, review: [], execute: [c, b], verify: c } });
  await space.startTask();
  await status(space, 'plan_review');
  assert.equal(calls.length, 1);
  await space.runAction('round-settle');
  const first = space.run.data;
  space.update({ task: { roles: { review: [a, c] } } });
  space.update({ members: members.slice(0, 2) });
  assert.deepEqual(space.data.nextRoundSettings.roles, { ...defaults, plan: b });
  await space.runAction('round-start', { objective: '第二份样例索引' });
  await status(space, 'plan_review');
  assert.deepEqual(space.run.data.roles, { ...defaults, plan: b });
  assert.deepEqual(first.roles, { plan: b, review: [], execute: [c, b], verify: c });
  for (const flag of [true, false]) {
    const data = structuredClone(space.data);
    for (const r of data.runs) { delete r.roles; r.discuss = flag; }
    const restored = new Space(data, { registry: space.registry, store: space.store, dataDir: path.dirname(space.store.dir) });
    cleanup(t, restored);
    assert.deepEqual(restored.toJSON().taskSettings.roles, { ...defaults, review: flag ? null : [] });
    assert.deepEqual(data.runs[0].roles.review, flag ? null : []);
  }
});

for (const lang of ['zh-CN', 'en-US']) {
  test('分歧经 HTTP 通知和裁决，' + lang, async t => {
    const notes = [];
    const server = await startServer({ port: 0, dataDir: tempDir(), mock: true, hooks: { locales: () => [lang], notify: n => notes.push(n.body) } });
    t.after(() => server.close());
    simulate(server.registry, { review: () => concern });
    const response = await apiRequest(server, '/api/spaces', 'POST', { kind: 'task', members, roles: assigned, autonomy: 'auto', objective: 'Sample index' });
    assert.ok(response.ok);
    const { id, run } = await response.json();
    const pattern = lang === 'zh-CN' ? /互审仍有分歧/ : /reviewers still disagree/;
    await until(() => notes, list => list.some(n => pattern.test(n)));
    assert.equal(notes.filter(n => pattern.test(n)).length, 1);
    const resolved = await apiRequest(server, '/api/spaces/' + id + '/run/dispute-resolve', 'POST', { roundId: run.id, choices });
    assert.ok(resolved.ok, await resolved.text());
  });
}
