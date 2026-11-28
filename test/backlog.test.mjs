import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { commitAll, git } from '../src/git.mjs';
import { Space } from '../src/space.mjs';
import { parseReport, parseTriage, parseIdleDecision } from '../src/task-prompts.mjs';
import { withLanguage } from '../src/i18n.mjs';
import { isMemoryCall, makeSpace, MEMORY_IDLE, tempDir, testInChinese as test, until } from './helpers.mjs';

const original = [{ id: 'T1', title: '整理目录', spec: '校对目录', assignee: 'Bob', deps: [] }];
const revised = [{ ...original[0], spec: '按日期整理目录' },
  { id: 'T2', title: '补充索引', spec: '补充日期索引', assignee: 'Bob', deps: ['T1'] }];
const change = { type: 'change', tasks: revised, acceptance: ['每项都有日期'] };
const wire = (obj, reply = '') => reply + '\n```json\n' + JSON.stringify(obj) + '\n```';

async function fixture(t, { worker, decide = () => ({ type: 'idea' }), goal, autonomy = 'step', workspace, plan = original } = {}) {
  const space = makeSpace(tempDir(), { kind: 'task', objective: '整理虚构馆藏目录', discuss: false, autonomy, workspace });
  space.update({ memoryAuto: false });
  const calls = [];
  space.registry.runTurn = async (_id, opts) => {
    if (isMemoryCall(opts)) return MEMORY_IDLE;
    calls.push(opts);
    if (opts.system.includes('把用户的总目标拆成子任务')) return { text: JSON.stringify({ tasks: plan }) };
    if (opts.system.includes('选中的待议项')) return { text: goal ? await goal(opts) : '{"type":"propose","objective":"整理目录与标签"}' };
    if (opts.system.includes('又发来一条消息') || opts.system.includes('空闲任务空间的协调者')) {
      const value = await decide(opts);
      return { text: typeof value === 'string' ? value : wire(value) };
    }
    if (opts.system.includes('被分派给你的子任务')) return { text: worker ? await worker(opts) : '已整理。\n结果：完成' };
    if (opts.system.includes('写一份简洁的总结')) return { text: '馆藏目录已整理。' };
    throw new Error('Unexpected fixture call');
  };
  t.after(async () => { space.shutdown(); await Promise.allSettled([...space.pendingOperations]); });
  await space.startTask();
  await until(() => space.run.data.status !== 'planning', Boolean);
  const act = (name, body = {}) => space.runAction(name, { roundId: space.run.id, ...body });
  const add = text => act('idea-add', { text });
  const send = async text => {
    const msg = space.userMessage(text);
    return until(() => space.data.messages.find(m => m.replyTo === msg.id && m.decision && !m.streaming), Boolean);
  };
  return { space, act, add, send, calls, items: () => space.toJSON().backlog,
    proposals: () => space.data.messages.filter(m => m.roundId === space.run.id && m.decision?.type === 'propose') };
}

function waitWorker() {
  const gate = Promise.withResolvers();
  return { release: gate.resolve, work: async opts => {
    opts.signal.addEventListener('abort', () => gate.resolve('结果：完成'), { once: true });
    return gate.promise;
  } };
}

test('执行中先记点子，拿不准时询问，用原话补全条目，执行者继续原计划', async t => {
  const gate = waitWorker();
  const { space, act, send, items, calls } = await fixture(t, { worker: gate.work, decide: () => wire({ type: 'idea', uncertain: true }, '先记下来。') });
  await act('approve-plan');
  await until(() => space.run.controllers.has('T1'), Boolean);
  const controller = space.run.controllers.get('T1');
  const before = structuredClone(space.run.data.tasks), version = space.run.data.planVersion;
  const card = await send('顺便加个书脊颜色选择器');
  assert.match(calls.at(-1).system, /拿不准.*按 idea/);
  assert.equal(card.decision.type, 'idea');
  assert.match(card.text, /要现在就加进这一轮吗？/);
  assert.equal(parseTriage(JSON.stringify({ ...change, uncertain: true }), '考虑做书架').type, 'idea');
  const [idea] = items();
  assert.equal(idea.id, card.decision.ideaId);
  assert.equal(idea.text, '顺便加个书脊颜色选择器');
  assert.equal(idea.source, 'user');
  assert.equal(idea.status, 'open');
  assert.equal(idea.ref.messageId, card.replyTo);
  assert.deepEqual(space.run.data.tasks, before);
  assert.equal(space.run.data.planVersion, version);
  assert.equal(controller.signal.aborted, false);
  assert.ok(!space.run.data.paused && !space.run.data.hold);
  gate.release('校对完毕。\n结果：完成');
});

test('空闲输入只记点子并可改为回答，同一条卡片保留在原轮', async t => {
  const { space, act, send, items, proposals } = await fixture(t, { decide: o => o.system.includes('按 answer 重新处理')
    ? wire({ type: 'answer' }, '这是一条回答。') : '{"type":"idea"}' });
  await act('round-settle');
  const card = await send('记个点子，下次做书库地图');
  assert.equal(items()[0].text, '记个点子，下次做书库地图');
  assert.equal(proposals().length, 0);
  assert.equal(space.data.runs.length, 1);
  assert.ok(space.run.data.closed);
  await act('decision-redo', { messageId: card.id, type: 'answer' });
  assert.deepEqual(items(), []);
  assert.equal(card.decision.type, 'answer');
  assert.equal(card.text, '这是一条回答。');
  assert.equal(space.data.messages.filter(m => m.replyTo === card.replyTo).length, 1);
});

test('清单和记忆均去重，写入不做的出处，重试不重复写入', async t => {
  const { space, act, add, send, items } = await fixture(t);
  const card = await send('增加馆藏目录的每周导出功能');
  const first = items()[0];
  assert.equal((await add('增加 馆藏目录的每周导出功能！')).id, first.id);
  assert.equal((await add('增加馆藏目录的每周导出功能吧')).id, first.id);
  const en = await add('Export ISBN labels');
  assert.equal((await add('ＥＸＰＯＲＴ isbn LABELS.')).id, en.id);
  await act('idea-drop', { id: first.id });
  assert.equal(first.status, 'dropped');
  assert.equal((await add(first.text)).id, first.id);
  space.memoryService.recordDropped(first);
  const matches = space.memory.active().filter(e => e.source.ideaId === first.id);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].type, 'rejected');
  assert.equal(matches[0].confirmedBy, 'user');
  assert.deepEqual(matches[0].source.messages, [space.data.messages.find(m => m.id === card.replyTo).seq]);
  const [rejected] = space.memory.append([{ type: 'rejected', text: '打印馆藏目录时使用红色水印', source: { messages: [1] } }]);
  assert.equal((await add('打印馆藏目录时使用红色水印！')).id, rejected.id);
  const duplicate = await send(rejected.text);
  assert.equal(duplicate.decision.memoryId, rejected.id);
  assert.equal(items().length, 2);
  const short = await add('绘制平面图');
  assert.notEqual((await add('绘制平面图'.repeat(4))).id, short.id);
});

test('空闲多选生成协调者整理的目标，用户确认后只把这些项记进新轮', async t => {
  const { space, act, add, items, proposals, calls } = await fixture(t);
  await act('round-settle');
  const a = await add('整理目录'), b = await add('补齐标签'), c = await add('绘制馆区地图');
  await act('idea-next', { ids: [a.id, b.id, a.id] });
  assert.equal(calls.at(-1).access, 'read');
  assert.match(calls.at(-1).prompt, /整理目录[\s\S]*补齐标签/);
  const [card] = proposals();
  assert.deepEqual(card.decision.ideaIds, [a.id, b.id]);
  assert.equal(card.decision.objective, '整理目录与标签');
  assert.equal(space.data.runs.length, 1);
  assert.ok(space.listItem().needsYou);
  assert.equal(c.status, 'open');
  await act('round-start', { proposalId: card.id, objective: '整理馆藏目录与缺失的标签' });
  assert.equal(space.run.data.objective, '整理馆藏目录与缺失的标签');
  assert.ok(items().slice(0, 2).every(i => i.status === 'done' && i.roundId === space.run.id));
  assert.equal(c.status, 'open');
});

test('执行中排到下一轮，结算回空闲才出提议，整理失败逐行使用原文', async t => {
  const gate = waitWorker();
  const { space, act, add, proposals } = await fixture(t, { worker: gate.work, autonomy: 'auto', goal: () => { throw new Error('fixture offline'); } });
  await until(() => space.run.controllers.has('T1'), Boolean);
  const a = await add('制作书签'), b = await add('打印标签');
  await act('idea-next', { ids: [a.id, b.id] });
  assert.equal(a.status, 'next');
  assert.equal(proposals().length, 0);
  gate.release('目录已核对。\n结果：完成');
  await until(() => space.run.data.status === 'done', Boolean);
  assert.equal(proposals().length, 0);
  await act('round-settle');
  assert.equal(proposals().length, 1);
  assert.equal(proposals()[0].decision.objective, [a.text, b.text].join('\n'));
  assert.equal(space.data.runs.length, 1);
  await act('round-archive');
  await act('round-restore');
  assert.equal(proposals().length, 1);
  await act('round-start', { proposalId: proposals()[0].id });
  assert.equal(a.status, 'done');
  assert.equal(b.roundId, space.run.id);
});

test('超过消息或目标长度时保留条目与完整提议，编辑目标后可以确认', async t => {
  const { space, act, add, proposals } = await fixture(t, { goal: () => '无目标' });
  const text = '综合馆藏标签'.repeat(3500);
  const idea = await add(text);
  await assert.rejects(act('idea-now', { id: idea.id }), /消息的长度限制/);
  assert.equal(idea.status, 'open');
  await act('round-settle');
  await act('idea-next', { id: idea.id });
  const [card] = proposals();
  assert.equal(card.decision.objective, text);
  await assert.rejects(act('round-start', { proposalId: card.id }), /8000/);
  assert.equal(idea.status, 'next');
  await act('round-start', { proposalId: card.id, objective: '校对馆藏标签' });
  assert.equal(idea.roundId, space.run.id);
  assert.equal(idea.status, 'done');
});

test('加进这一轮明确走 change，空闲拒绝，失败的判断可重试', async t => {
  let valid = false;
  const { space, act, add, calls } = await fixture(t, { decide: () => valid ? change : { type: 'answer' } });
  const idea = await add('补充日期索引');
  await act('idea-now', { id: idea.id });
  await until(() => space.data.messages.some(m => m.error), Boolean);
  assert.equal(idea.status, 'open');
  assert.equal(space.run.data.tasks.length, 1);
  valid = true;
  await act('idea-now', { id: idea.id });
  await until(() => space.data.messages.some(m => m.decision?.type === 'change'), Boolean);
  assert.match(calls.at(-1).system, /按 change 重新处理/);
  assert.match(calls.at(-1).prompt, /补充日期索引/);
  assert.equal(idea.status, 'now');
  assert.equal(idea.roundId, space.run.id);
  assert.equal(space.run.task('T2').spec, '补充日期索引');
  await act('round-settle');
  const later = await add('设计脚注');
  await assert.rejects(act('idea-now', { id: later.id }), /空闲/);
  assert.equal(later.status, 'open');
});

test('改判在撤回前失败保留原卡，撤回后失败保存回答卡、恢复待议项且可再次改判', async t => {
  let valid = false;
  const { space, act, add } = await fixture(t, { decide: opts => opts.system.includes('按 idea 重新处理')
    ? { type: valid ? 'idea' : 'answer' } : wire(change, '已经按日期调整目录。') });
  const open = await add('补充日期索引'), next = await add('标出藏书编号');
  await act('idea-next', { id: next.id });
  await act('idea-now', { ids: [open.id, next.id] });
  const card = await until(() => space.data.messages.find(m => m.decision?.type === 'change'), Boolean);
  const redo = revision => act('decision-redo', { messageId: card.id, type: 'idea', revision });
  const before = structuredClone(card);
  await assert.rejects(redo(0), /所需的内容/);
  assert.deepEqual(card, before);
  assert.equal(space.run.task('T1').spec, revised[0].spec);
  assert.deepEqual([open.status, next.status], ['now', 'now']);

  valid = true;
  const addIdea = t.mock.method(space.runHost, 'addIdea', () => { throw new Error('待议写入失败'); });
  const pushed = [];
  space.on('event', e => { if (e.type === 'message_done' && e.message.id === card.id) pushed.push(structuredClone(e.message)); });
  await assert.rejects(redo(0), /待议写入失败/);
  assert.deepEqual(card.decision, { type: 'answer' });
  assert.equal(card.error, '待议写入失败');
  assert.equal(card.text, before.text);
  assert.equal(card.decisionRevision, 1);
  assert.ok(!Object.hasOwn(card, 'decisionUndo'));
  assert.deepEqual(pushed, [card]);
  const [saved] = space.store.loadAll();
  assert.deepEqual(saved.messages.find(m => m.id === card.id), card);
  assert.deepEqual(saved.backlog.map(i => i.status), ['open', 'next']);
  assert.ok(saved.backlog.every(i => !i.nowMessageId && !i.roundId));
  assert.deepEqual(saved.runs.at(-1).tasks.map(t => [t.id, t.spec]), [['T1', original[0].spec]]);
  assert.deepEqual(saved.runs.at(-1).acceptance, []);
  await assert.rejects(redo(0), /已变更/);
  addIdea.mock.restore();
  await redo(1);
  assert.equal(card.decision.type, 'idea');
  assert.equal(card.decisionRevision, 2);
  assert.ok(!Object.hasOwn(card, 'error'));
});

test('已加进本轮、已完成、已否决和命中否决记忆的待议卡在入队时拒绝改判', async t => {
  const { space, act, send, items } = await fixture(t, { decide: opts => opts.system.includes('按 change 重新处理')
    ? { type: 'change', tasks: original } : { type: 'idea' } });
  const reject = card => assert.throws(() => space.run.redoDecision(card.id, 'answer', 0), /这条待议项已经处理过，不能改判/);
  const dropped = await send('打印馆区示意图');
  await act('idea-drop', { id: dropped.decision.ideaId });
  reject(dropped);
  const [entry] = space.memory.append([{ type: 'rejected', text: '书架侧面印红色编号', source: { messages: [1] } }]);
  const memoryCard = await send(entry.text);
  assert.equal(memoryCard.decision.memoryId, entry.id);
  reject(memoryCard);

  const card = await send('每个书架标注楼层');
  await act('idea-now', { id: card.decision.ideaId });
  await until(() => space.data.messages.some(m => m.decision?.type === 'change'), Boolean);
  const item = items().find(i => i.id === card.decision.ideaId);
  assert.equal(item.status, 'now');
  reject(card);
  await act('approve-plan');
  await until(() => space.run.task('T1').status === 'review', Boolean);
  await act('approve-task', { taskId: 'T1' });
  await until(() => space.run.data.status === 'done', Boolean);
  await act('round-settle');
  assert.equal(item.status, 'done');
  reject(card);
});

test('改判排队时面板处理了待议项，出队时拒绝且不再调用协调者', async t => {
  const gate = Promise.withResolvers();
  let wait = false;
  const { space, act, send, calls } = await fixture(t, { decide: async () => {
    if (wait) { await gate.promise; return { type: 'answer' }; }
    return { type: 'idea' };
  } });
  const card = await send('馆藏目录加拼音');
  wait = true;
  space.userMessage('确认书架编号');
  const redo = act('decision-redo', { messageId: card.id, type: 'answer' });
  try {
    assert.equal(space.run.inbox.at(-1).previous.id, card.id);
    await act('idea-drop', { id: card.decision.ideaId });
  } finally { gate.resolve(); }
  await assert.rejects(redo, /已经处理过/);
  assert.equal(card.decision.type, 'idea');
  assert.ok(!calls.some(o => o.system.includes('按 answer 重新处理')));
});

test('协调者正在改判时用户否决了待议项，返回的新判断不会生效', async t => {
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  const { space, act, send } = await fixture(t, { decide: async opts => {
    if (!opts.system.includes('按 note 重新处理')) return { type: 'idea' };
    started.resolve();
    await gate.promise;
    return { type: 'note', notes: [{ task: 'T1', text: '给书架编号' }] };
  } });
  const card = await send('给书架编号');
  const redo = act('decision-redo', { messageId: card.id, type: 'note' });
  await started.promise;
  try { await act('idea-drop', { id: card.decision.ideaId }); }
  finally { gate.resolve(); }
  await assert.rejects(redo, /已经处理过/);
  assert.equal(card.decision.type, 'idea');
  assert.deepEqual(space.run.task('T1').notes, []);
});

test('同一张卡 idea → change → idea 撤回条目、变更和等待确认，保留执行记录', async t => {
  const { space, act, items, send } = await fixture(t, { decide: o => o.system.includes('按 change 重新处理') ? change : { type: 'idea' } });
  await act('approve-plan');
  await until(() => space.run.task('T1').status === 'review', Boolean);
  const attempt = structuredClone(space.run.task('T1').attempts);
  const card = await send('考虑按日期整理目录');
  await act('decision-redo', { messageId: card.id, type: 'change' });
  assert.equal(items().length, 0);
  assert.equal(card.decision.type, 'change');
  assert.equal(space.run.task('T1').spec, revised[0].spec);
  assert.ok(space.run.data.hold);
  await act('decision-redo', { messageId: card.id, type: 'idea' });
  assert.equal(card.decision.type, 'idea');
  assert.equal(space.data.messages.filter(m => m.replyTo === card.replyTo).length, 1);
  assert.deepEqual(items().map(i => i.text), ['考虑按日期整理目录']);
  assert.equal(space.run.task('T1').spec, original[0].spec);
  assert.equal(space.run.task('T1').status, 'review');
  assert.deepEqual(space.run.task('T1').attempts, attempt);
  assert.deepEqual(space.run.data.tasks.map(t => t.id), ['T1']);
  assert.deepEqual(space.run.data.acceptance, []);
  assert.ok(!space.run.data.hold);
  await assert.rejects(act('decision-redo', { messageId: card.id, type: 'change', revision: 0 }), /已变更/);
});

test('改判只撤回自己加的条目和补充说明，错误的重判保留原判断', async t => {
  let invalid = false;
  const { space, act, add, send, items } = await fixture(t, { decide: o => {
    if (invalid) return { type: 'change' };
    if (o.system.includes('按 note 重新处理')) return { type: 'note', notes: [{ task: 'T1', text: '标明语言' }] };
    if (o.system.includes('按 answer 重新处理')) return wire({ type: 'answer' }, '目录里有语言字段。');
    return { type: 'idea' };
  } });
  const manual = await add('索引中标明语言'), card = await send(manual.text);
  invalid = true;
  await assert.rejects(act('decision-redo', { messageId: card.id, type: 'change' }), /所需的内容/);
  assert.equal(card.decision.type, 'idea');
  invalid = false;
  const task = space.run.task('T1');
  task.notes.push({ ts: 1, text: '标明语言' });
  task.fixes = 2;
  await act('decision-redo', { messageId: card.id, type: 'note' });
  assert.deepEqual(items(), [manual]);
  assert.equal(task.notes.length, 2);
  assert.equal(task.fixes, 0);
  await act('decision-redo', { messageId: card.id, type: 'answer' });
  assert.deepEqual(task.notes, [{ ts: 1, text: '标明语言' }]);
  assert.equal(task.fixes, 2);
});

test('改判后保留另一个成员独立发现的同一事项', async t => {
  const text = '馆藏标签的印刷方向反了';
  const { space, act, send, items } = await fixture(t, { worker: () => '已校对。\n顺手发现：\n- ' + text + '\n结果：完成',
    decide: o => o.system.includes('按 answer 重新处理') ? wire({ type: 'answer' }, '收到。') : { type: 'idea' } });
  const card = await send(text);
  await act('approve-plan');
  await until(() => space.run.task('T1').status === 'review', Boolean);
  assert.equal(items().length, 1);
  await act('decision-redo', { messageId: card.id, type: 'answer' });
  const [kept] = items();
  assert.equal(kept.text, text);
  assert.equal(kept.source, 'member');
  assert.deepEqual(kept.ref, { roundId: space.run.id, taskId: 'T1', memberId: 'member-b', memberName: 'Bob', attempt: 1 });
});

test('有后续编辑时保留后来的要求，按逆序撤回可还原子任务的顺序和原说明', async t => {
  const plan = [original[0], revised[1]];
  let next = [plan[1], revised[0]];
  const { space, act, send, items } = await fixture(t, { plan, decide: opts => {
    if (opts.system.includes('按 answer 重新处理')) return wire({ type: 'answer' }, '收到。');
    if (opts.system.includes('按 idea 重新处理')) return { type: 'idea' };
    return { type: 'change', tasks: next };
  } });
  const first = await send('请按日期整理，索引排在首位');
  assert.deepEqual(space.run.data.tasks.map(t => t.id), ['T2', 'T1']);
  next = [plan[1], { ...revised[0], spec: '按月份与作者整理目录' }];
  const second = await send('还要按作者整理');
  await assert.rejects(act('decision-redo', { messageId: first.id, type: 'idea' }), /无法撤回/);
  assert.equal(space.run.task('T1').spec, next[1].spec);
  assert.deepEqual(items(), []);
  await act('decision-redo', { messageId: second.id, type: 'answer' });
  await act('decision-redo', { messageId: first.id, type: 'idea' });
  assert.deepEqual(space.run.data.tasks.map(t => [t.id, t.spec]), plan.map(t => [t.id, t.spec]));
});

test('成员报告的顺手发现逐条入清单并关联子任务、成员和执行出处', async t => {
  const report = '已校对目录。\n\n## 顺手发现\n- 书库地图图例已过时\n- 打印标签缺少序号\n\n结果：完成';
  const { space, act, items, calls } = await fixture(t, { worker: () => report });
  await act('approve-plan');
  await until(() => items().length === 2, Boolean);
  const [item, another] = items();
  assert.equal(item.source, 'member');
  assert.deepEqual(item.ref, { memberId: 'member-b', memberName: 'Bob', roundId: space.run.id, taskId: 'T1', attempt: 1 });
  assert.equal(another.text, '打印标签缺少序号');
  assert.match(calls.at(-1).system, /不要借此扩大这个子任务的范围/);
  assert.equal(space.run.task('T1').attempts[0].report, '已校对目录。');
  await act('idea-drop', { id: item.id });
  assert.deepEqual(space.memory.active().find(e => e.source.ideaId === item.id).source.tasks, ['T1/1']);
  assert.deepEqual(parseReport('Example\nResult: Needs input: Which?\nIncidental findings:\n- Missing index'), {
    report: 'Example', outcome: 'question', detail: 'Which?', findings: ['Missing index'],
  });
  assert.deepEqual(parseReport('目录齐全。\n顺手发现：封面排版有误\n结果：完成').findings, ['封面排版有误']);
  withLanguage('en', () => {
    assert.match(parseTriage('{"type":"idea","uncertain":true}', 'Later').reply, /Add it to this round now\?/);
    assert.equal(parseIdleDecision('{"type":"idea"}', 'Original').text, 'Original');
  });
});

test('旧空间从空清单开始，归档与过期轮次拒绝所有待议动作', async t => {
  const { space, act, add, send, items } = await fixture(t);
  const data = structuredClone(space.data);
  delete data.backlog;
  const old = new Space(data, { store: space.store, registry: space.registry, dataDir: path.dirname(space.store.dir) });
  t.after(() => old.shutdown());
  assert.deepEqual(old.toJSON().backlog, []);
  const item = await add('补一个虚构馆区'), card = await send('补一个虚构馆区');
  const actions = [['idea-add', { text: '另一项' }], ['idea-next', { ids: [item.id] }], ['idea-now', { id: item.id }],
    ['idea-drop', { id: item.id }], ['decision-redo', { messageId: card.id, type: 'answer' }]];
  for (const [name, body] of actions) await assert.rejects(act(name, { ...body, roundId: 'past' }), /轮次已改变/);
  await act('round-archive');
  const snapshot = structuredClone(items());
  for (const [name, body] of actions) await assert.rejects(act(name, body), /已归档/);
  assert.deepEqual(items(), snapshot);
});

test('并发点下一轮只生成一份提议，撤掉其中一项后旧卡失效，其余重新提议', async t => {
  const gate = Promise.withResolvers();
  let drafts = 0;
  const { space, act, send, add, proposals, items } = await fixture(t, { goal: async () => { drafts++; await gate.promise; return '坏格式'; },
    decide: o => o.system.includes('按 answer 重新处理') ? wire({ type: 'answer' }, '收到。') : { type: 'idea' } });
  await act('round-settle');
  const card = await send('绘制馆区平面图'), [a] = items(), b = await add('修订目录标签');
  const batch = [a.id, b.id];
  const one = act('idea-next', { ids: batch }), retry = act('idea-next', { ids: batch });
  gate.resolve();
  await Promise.all([one, retry]);
  assert.equal(drafts, 1);
  const [first] = proposals();
  await act('decision-redo', { messageId: card.id, type: 'answer' });
  const second = await until(() => proposals().find(p => p !== first), Boolean);
  assert.deepEqual(items(), [b]);
  assert.ok(first.decision.withdrawn);
  assert.equal(second.decision.objective, b.text);
  assert.deepEqual(second.decision.ideaIds, [b.id]);
  await assert.rejects(act('round-start', { proposalId: first.id }), /找不到/);
  await act('idea-drop', { id: b.id });
  assert.ok(second.decision.withdrawn);
  assert.equal(space.listItem().needsYou, false);
});

test('恢复中断的加进本轮、写否决与空闲提议，不重复已有卡片', async t => {
  const { space, act, add, items } = await fixture(t);
  const a = await add('修订页码'), b = await add('附上目录树'), c = await add('设计书柜铭牌');
  await act('round-settle');
  await act('idea-next', { ids: [a.id] });
  const saved = structuredClone(space.data);
  // 模拟在写完用户消息、写完否决记忆、以及排队落盘后分别退出。
  saved.backlog[1] = { ...b, status: 'now', roundId: space.run.id, nowMessageId: 'interrupted' };
  saved.messages.push({ id: 'interrupted', kind: 'user', name: '我', text: b.text, ts: 10, roundId: space.run.id,
    ideaIds: [b.id], nextIdeaIds: [b.id], queued: true });
  space.memoryService.recordDropped(c);
  const deps = { store: space.store, registry: space.registry, dataDir: path.dirname(space.store.dir) };
  space.shutdown();
  const restored = new Space(saved, deps);
  t.after(() => restored.shutdown());
  const suggestions = () => restored.data.messages.filter(m => m.decision?.type === 'propose' && !m.decision.withdrawn);
  await until(() => suggestions().length === 2, Boolean);
  assert.deepEqual(suggestions().map(m => m.decision.ideaIds), [[a.id], [b.id]]);
  assert.deepEqual(restored.data.backlog.map(i => i.status), ['next', 'next', 'dropped']);
  assert.equal(restored.data.backlog[1].roundId, undefined);
  assert.equal(items().length, 3);
});

test('全自动 Git 轮合并回空闲也只提议，不自动开轮', async t => {
  const repo = tempDir(), gate = waitWorker();
  await git(['init', '-b', 'main'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'catalog.txt'), 'fixture');
  await commitAll(repo, 'sample catalog');
  const { space, act, add, proposals } = await fixture(t, { workspace: { type: 'folder', path: repo }, autonomy: 'auto',
    worker: async opts => { fs.writeFileSync(path.join(opts.cwd, 'catalog.txt'), 'fixture updated'); return gate.work(opts); } });
  await until(() => space.run.controllers.has('T1'), Boolean);
  const item = await add('制作插图索引');
  await act('idea-next', { id: item.id });
  gate.release('目录已更新。\n结果：完成');
  const card = await until(() => proposals()[0], Boolean);
  assert.equal(space.run.data.settle, 'merged');
  assert.ok(space.run.data.autoMerged && space.run.data.closed);
  assert.deepEqual(card.decision.ideaIds, [item.id]);
  assert.equal(space.data.runs.length, 1);
});
