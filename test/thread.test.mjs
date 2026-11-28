import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Space } from '../src/space.mjs';
import { AbortedError } from '../src/engines/proc.mjs';
import { mockRecap } from '../src/memory/organize.mjs';
import { parseIdleDecision, parseTriage } from '../src/task-prompts.mjs';
import { t as tr, withLanguage } from '../src/i18n.mjs';
import { isMemoryCall, makeSpace, tempDir, testInChinese as test, until } from './helpers.mjs';

const members = [
  { id: 'atlas', name: 'Atlas', engine: 'claude-code' },
  { id: 'birch', name: 'Birch', engine: 'codex' },
  { id: 'coral', name: 'Coral', engine: 'gemini' },
];
const plan = [{ id: 'T1', title: '画星图', spec: '给虚构星图标注北方', assignee: 'Birch', deps: [] }];
const proposed = ['绘制春季星图', '标注虚构星座'];
const wire = (obj, reply = '') => reply + '\n```json\n' + JSON.stringify(obj) + '\n```';
const waitFor = async read => until(read, Boolean, { timeout: 5000 });

function gate() {
  const started = Promise.withResolvers(), done = Promise.withResolvers();
  return { started: started.promise, release: done.resolve, async hold(opts) {
    const abort = () => done.reject(new AbortedError());
    opts.signal.addEventListener('abort', abort, { once: true });
    started.resolve(opts);
    try { return await done.promise; }
    finally { opts.signal.removeEventListener('abort', abort); }
  } };
}

async function fixture(t, { input, chat, worker, decide, conclude } = {}) {
  const space = makeSpace(tempDir(), { kind: 'task', objective: '制作虚构观星手册', members,
    roles: { review: [] }, autonomy: 'key', access: 'full', maxTurns: 3, ...input });
  space.update({ memoryAuto: false });
  const calls = { chat: [], worker: [], decide: [], conclude: [], memory: [] };
  space.registry.runTurn = async (engine, opts) => {
    if (isMemoryCall(opts)) {
      calls.memory.push(opts);
      return { text: JSON.stringify({ ops: [], recap: mockRecap(opts.prompt) }) };
    }
    if (opts.system.includes('把用户的总目标拆成子任务')) return { text: JSON.stringify({ tasks: plan }) };
    if (opts.system.includes('请你审阅计划')) return { text: '[同意]' };
    if (opts.system.includes('被分派给你的子任务')) {
      calls.worker.push(opts);
      return { text: worker ? await worker(opts) : '星图已绘制。\n结果：完成' };
    }
    if (opts.system.includes('写一份简洁的总结')) return { text: '本轮绘制了虚构星图。' };
    if (opts.system.includes('又发来一条消息') || opts.system.includes('空闲任务空间的协调者')) {
      calls.decide.push(opts);
      return { text: decide ? await decide(opts) : wire({ type: 'answer' }, '主线进度正常。') };
    }
    if (opts.system.includes('请整理本讨论串的结论')) {
      calls.conclude.push(opts);
      return { text: conclude ? await conclude(opts) : JSON.stringify({ ideas: proposed }) };
    }
    assert.match(opts.prompt, /这是讨论，文件只读/);
    calls.chat.push(opts);
    return chat ? chat(opts, engine) : { text: '只在串内出现的回话。', sessionId: opts.sessionId || '模拟会话-' + calls.chat.length };
  };
  t.after(async () => {
    if (!space.deleted) space.shutdown();
    await Promise.allSettled([...space.pendingOperations]);
  });
  await space.startTask();
  await waitFor(() => space.run.data.status === 'plan_review');
  const act = (action, body = {}) => space.runAction(action, { roundId: space.run.id, ...body });
  const send = async text => {
    const m = space.userMessage(text);
    return waitFor(() => space.data.messages.find(c => c.replyTo === m.id && !c.streaming));
  };
  const say = async (id, text, only) => {
    await act('thread-message', { id, text, only });
    await waitFor(() => !space.toJSON().threads.find(t => t.id === id).running);
    return space.data.threads.find(t => t.id === id);
  };
  return { space, calls, act, send, say, open: (opts = {}) => act('thread-open', { title: '星图取舍', ...opts }) };
}

test('执行中判断 discuss，同一个成员同时只读讨论和执行，完成子任务时文件归属、会话和计划均正确', async t => {
  const work = gate(), speech = gate();
  const { space, act, send, calls } = await fixture(t, {
    worker(opts) {
      fs.writeFileSync(path.join(opts.cwd, 'star.txt'), '执行者的内容');
      return work.hold(opts);
    },
    decide: () => wire({ type: 'discuss', title: '星图配色' }, '这件事可以在星图配色串里聊。'),
    chat: async opts => ({ text: await speech.hold(opts), sessionId: '本串专属会话' }),
    input: { roles: { review: ['birch'] } },
  });
  t.mock.method(space.registry, 'isApi', () => true);
  t.mock.method(space.registry, 'supportsResume', () => true);
  space.data.memberState.birch = { sessionId: '主线原会话', seen: 101 };
  await act('approve-plan');
  const workerCall = await work.started, version = space.run.data.planVersion;
  const reply = await send('聊聊星图配色？');
  assert.equal(reply.decision.type, 'discuss');
  assert.match(reply.text, /可以在星图配色串里聊/);
  const id = reply.decision.threadId, [thread] = space.data.threads;
  assert.equal(thread.title, '星图配色');
  assert.deepEqual(thread.memberIds, ['birch']);
  assert.equal(space.data.messages.filter(m => m.kind === 'thread' && m.threadId === id).length, 1);
  await act('thread-message', { id, text: '讨论标记的形状' });
  const turn = await speech.started;
  assert.equal(turn.access, 'read');
  assert.match(turn.prompt, /这是讨论，文件只读/);
  assert.match(turn.prompt, /聊聊星图配色/);
  assert.match(turn.prompt, /执行者的内容/);
  assert.equal(turn.onApproval, undefined);
  assert.equal(turn.sessionId, undefined);
  assert.equal(workerCall.access, 'full');
  assert.equal(workerCall.sessionId, undefined);
  assert.equal(workerCall.signal.aborted, false);
  assert.ok(!space.run.data.paused && !space.run.data.hold);
  assert.equal(space.run.data.planVersion, version);
  work.release('星图已就绪。\n结果：完成');
  await waitFor(() => space.run.data.status === 'done');
  assert.equal(space.run.data.tasks[0].status, 'approved');
  assert.equal(space.running, true);
  assert.equal(space.memberBusy('birch'), true);
  speech.release('只在串内出现的回话。\n<<< 文件：star.txt\n不应生效\n>>>');
  await waitFor(() => !space.running);
  assert.equal(fs.readFileSync(path.join(space.workspacePath, 'star.txt'), 'utf8'), '执行者的内容');
  assert.deepEqual(space.ws.historyList().map(c => [c.by, c.msgId]), [['Birch', space.run.data.tasks[0].attempts[0].id]]);
  assert.match(thread.messages.at(-1).note, /只读权限/);
  assert.equal(thread.memberState.birch.sessionId, '本串专属会话');
  assert.deepEqual(space.data.memberState.birch, { sessionId: '主线原会话', seen: 101 });
  assert.equal(calls.worker.length, 1);
});

test('两个串分别续接自己的会话，轮流、成员间的 @、用户点名及只问 TA 复用 Chat 的规则', async t => {
  const speakers = [];
  let sessions = 0;
  const { space, open, say, act } = await fixture(t, { chat: (opts, engine) => {
    speakers.push({ engine, opts });
    const text = opts.prompt.includes('传给下一位') && engine === 'claude-code' ? '请 @Coral 接着说。' : '已记录 [结束]';
    return { text, sessionId: opts.sessionId || '会话-' + (++sessions) };
  } });
  t.mock.method(space.registry, 'supportsResume', () => true);
  const a = await open({ memberIds: members.map(m => m.id) }), b = await open({ memberIds: ['atlas'] });
  const names = () => speakers.splice(0).map(c => c.engine);
  await say(a.id, '依次谈看法');
  assert.deepEqual(names(), members.map(m => m.engine));
  await say(a.id, '@Atlas 传给下一位');
  assert.equal(speakers[0].opts.sessionId, '会话-1');
  assert.match(speakers[0].opts.prompt, /有人 @ 了你/);
  assert.deepEqual(names(), ['claude-code', 'gemini']);
  await say(a.id, '传给下一位 @Birch', 'atlas');
  assert.match(speakers[0].opts.prompt, /这条只问你/);
  assert.deepEqual(names(), ['claude-code']);
  const second = await say(b.id, '第二串独有的内容');
  assert.equal(speakers[0].opts.sessionId, undefined);
  assert.doesNotMatch(speakers[0].opts.prompt, /依次谈看法|传给下一位/);
  assert.match(speakers[0].opts.prompt, /第二串独有/);
  assert.notStrictEqual(second.memberState, space.data.threads[0].memberState);
  assert.notEqual(second.memberState.atlas.sessionId, space.data.threads[0].memberState.atlas.sessionId);
  assert.deepEqual(Object.keys(space.data.memberState), []);
  await assert.rejects(act('thread-message', { id: b.id, text: '只问', only: 'birch' }), /没有这个成员/);
});

test('主线判断、自动整理、前情提要和导出主线都只看到主线。讨论可读记忆条目，没有主线散话或原文回查', async t => {
  const { space, open, say, send, calls } = await fixture(t);
  await send('主线专有的紫色便签');
  const seq = space.data.messages[0].seq;
  assert.match(space.memory.readMessage(seq), /紫色便签/);
  space.memory.append([{ type: 'constraint', text: '共用规范是虚构星号', origin: 'user', source: { messages: [seq] } }]);
  space.updateRecap('主线专有的旧提要', 0);
  const { id } = await open({ memberIds: ['coral'] });
  const events = [];
  space.on('event', ev => events.push(ev));
  const before = space.data.nextSeq;
  const thread = await say(id, '串内独有的蓝鲸，看看消息 ' + seq);
  assert.equal(space.data.nextSeq, before);
  assert.ok(thread.messages.every(m => m.seq === undefined && !space.data.messages.some(main => main.id === m.id)));
  assert.ok(events.filter(ev => ev.event?.message || ev.message).every(ev => ev.type === 'thread' && ev.threadId === id));
  assert.match(calls.chat[0].prompt, /共用规范是虚构星号/);
  assert.doesNotMatch(calls.chat[0].prompt, /紫色便签|主线专有的旧提要/);
  assert.deepEqual(calls.chat[0].readOnlyDirs, []);
  await send('汇报星图进展');
  assert.match(calls.decide.at(-1).prompt, /紫色便签/);
  const sideText = /串内独有的蓝鲸|只在串内出现的回话/;
  assert.doesNotMatch(calls.decide.at(-1).prompt, sideText);
  assert.doesNotMatch(JSON.stringify(space.memoryHost.messages(0)), sideText);
  space.update({ memoryAuto: true });
  space.rollover(space.data.messages.at(-1).seq);
  await waitFor(() => calls.memory.length && !space.memoryRun);
  assert.match(calls.memory[0].prompt, /紫色便签/);
  assert.doesNotMatch(calls.memory[0].prompt, sideText);
  assert.ok(space.data.recap.uptoSeq >= seq);
  assert.doesNotMatch(space.data.recap.text, sideText);
  const [main, appendix] = space.toMarkdown().split('## 附录 · 讨论串');
  assert.match(main, /紫色便签/);
  assert.doesNotMatch(main, sideText);
  assert.match(appendix, /串内独有的蓝鲸/);
  assert.match(appendix, /只在串内出现的回话/);
});

test('待议、子任务、总结引用在开串时取原文，后续轮同名子任务不会串号', async t => {
  const { space, open, say, act, calls } = await fixture(t);
  const item = await act('idea-add', { text: '待议里的虚构地图符号' });
  const roundId = space.run.id;
  await act('approve-plan');
  await waitFor(() => space.run.data.status === 'done');
  const summary = space.data.messages.find(m => m.kind === 'summary');
  const refs = [[{ ideaId: item.id }, /待议里的虚构地图符号/], [{ roundId, taskId: 'T1' }, /给虚构星图标注北方/],
    [{ summaryId: summary.id }, /本轮绘制了虚构星图/]];
  for (const [ref, content] of refs) {
    const opened = await open({ ref, memberIds: ['atlas'] });
    await say(opened.id, '看看引用');
    const { prompt } = calls.chat.at(-1);
    assert.match(prompt, content);
    assert.match(prompt, /制作虚构观星手册/);
    assert.match(prompt, /T1 画星图/);
  }
  await act('round-settle');
  await act('round-start', { objective: '绘制第二轮河网' });
  await waitFor(() => space.run.data.status === 'plan_review');
  space.run.data.tasks[0].spec = '河网专有说明';
  const fromHistory = await open({ ref: { roundId, taskId: 'T1' }, memberIds: ['atlas'] });
  assert.equal(fromHistory.roundId, space.run.id);
  await say(fromHistory.id, '回看旧子任务');
  assert.match(calls.chat.at(-1).prompt, /绘制第二轮河网/);
  assert.match(calls.chat.at(-1).prompt, /给虚构星图标注北方/);
  await assert.rejects(open({ ref: { summaryId: item.id } }), /找不到讨论引用/);
  await assert.rejects(open({ ref: { roundId: 'unknown', taskId: 'T1' } }), /找不到讨论引用/);
});

test('结算和开下一轮不用等待正在讨论的成员，后续发言仍看到开串轮次', async t => {
  const speech = gate();
  const { space, open, act, say, calls } = await fixture(t, { chat: async opts => ({
    text: opts.prompt.includes('等待结算') && !opts.prompt.includes('回看目标') ? await speech.hold(opts) : '已回看目标',
  }) });
  const { id, roundId } = await open({ memberIds: ['coral'] });
  await act('thread-message', { id, text: '等待结算' });
  const first = await speech.started;
  await act('round-settle');
  await act('round-start', { objective: '下一轮拟定潮汐表' });
  assert.notEqual(space.run.id, roundId);
  assert.equal(first.signal.aborted, false);
  assert.equal(space.memberBusy('coral'), true);
  speech.release('仍在讨论星图');
  await waitFor(() => !space.running);
  await say(id, '回看目标');
  assert.match(calls.chat.at(-1).prompt, /制作虚构观星手册/);
  assert.doesNotMatch(calls.chat.at(-1).prompt, /下一轮拟定潮汐表/);
});

test('开串默认成员遵循互审设置及顺序，允许显式点选，单成员空间默认自己', async t => {
  const { space, open, act } = await fixture(t);
  for (const [review, expected] of [[['coral', 'atlas'], ['coral', 'atlas']], [null, ['atlas', 'coral']], [[], ['birch', 'coral']]]) {
    space.update({ task: { roles: { plan: 'birch', review } } });
    assert.deepEqual((await open()).memberIds, expected);
    assert.deepEqual(space.toJSON().defaultThreadMemberIds, expected);
  }
  assert.deepEqual((await open({ memberIds: ['coral', 'coral'] })).memberIds, ['coral']);
  await assert.rejects(open({ memberIds: [] }), /请选择参与/);
  await assert.rejects(open({ memberIds: ['nobody'] }), /请选择参与/);
  await act('round-settle');
  space.update({ members: [members[0]], task: { roles: { review: [] } } });
  assert.deepEqual((await open()).memberIds, ['atlas']);
});

test('结论可编辑、删条、确认，复用待议去重和否决，关闭后的内容可重读', async t => {
  const { space, open, say, act, calls } = await fixture(t);
  space.data.memberState.atlas = { sessionId: '空间协调会话' };
  const edited = '为虚构星图绘制月份索引';
  for (let i = 0; i < 2; i++) {
    const { id } = await open({ memberIds: ['birch'] });
    const thread = await say(id, '串内商量月份索引');
    const ideas = await space.concludeThread(id, i ? 'coral' : undefined);
    assert.deepEqual(ideas, proposed);
    assert.deepEqual(thread.draft.ideas, proposed);
    assert.match(calls.conclude.at(-1).system, new RegExp(i ? 'Coral' : 'Atlas'));
    assert.match(calls.conclude.at(-1).prompt, /串内商量月份索引/);
    assert.equal(calls.conclude.at(-1).access, 'read');
    assert.equal(calls.conclude.at(-1).sessionId, undefined);
    assert.equal(space.backlog.list().length, i);
    const draftId = thread.draft.id;
    await assert.rejects(act('thread-confirm', { id, draftId: 'stale', ideas }), /结论已变更/);
    await act('thread-confirm', { id, draftId, ideas: [i ? edited + '！' : edited] });
    const [item] = space.backlog.list();
    assert.equal(space.backlog.list().length, 1);
    assert.equal(item.source, 'discussion');
    assert.equal(item.text, edited);
    assert.deepEqual(item.ref, { threadId: space.data.threads[0].id });
    assert.equal(thread.status, 'closed');
    assert.ok(thread.closedAt && !thread.draft);
    assert.equal(thread.messages.length, 2);
    await assert.rejects(act('thread-message', { id, text: '再问' }), /讨论串已关闭/);
    await assert.rejects(act('thread-confirm', { id, draftId, ideas }), /讨论串已关闭/);
  }
  const [item] = space.backlog.list();
  await act('idea-drop', { id: item.id });
  const { id } = await open();
  await say(id, '再看看虚构星图', 'birch');
  await act('thread-conclude', { id });
  await act('thread-confirm', { id, ideas: [edited], when: 'now' });
  assert.equal(space.backlog.list().length, 1);
  assert.equal(item.status, 'dropped');
  assert.equal(space.data.memberState.atlas.sessionId, '空间协调会话');
});

test('结论加进这一轮走待议 change 流程；继续说话作废旧草稿，空闲时不会误改轮次', async t => {
  const revised = [...plan, { id: 'T2', title: '写月份索引', spec: '确认后补充', assignee: 'Atlas', deps: [] }];
  const { space, open, say, act, calls } = await fixture(t, { decide: () => wire({ type: 'change', tasks: revised }) });
  const { id } = await open();
  await say(id, '整理星图', 'birch');
  await act('thread-conclude', { id });
  const oldDraft = space.data.threads[0].draft.id;
  await say(id, '再聊一条', 'coral');
  await assert.rejects(act('thread-confirm', { id, draftId: oldDraft, ideas: proposed }), /结论已变更/);
  await act('thread-conclude', { id });
  await act('thread-confirm', { id, ideas: proposed, when: 'now' });
  const request = space.data.messages.find(m => m.ideaIds);
  assert.deepEqual(request.ideaIds, space.backlog.list().map(i => i.id));
  await waitFor(() => space.data.messages.find(m => m.replyTo === request.id && m.decision?.type === 'change'));
  assert.ok(space.backlog.list().every(i => i.status === 'now' && i.source === 'discussion' && i.roundId === space.run.id));
  assert.match(calls.decide.at(-1).system, /明确选择把待议项加进当前轮/);
  assert.equal(space.run.data.tasks[1].title, '写月份索引');
  const second = await open();
  await say(second.id, '讨论第二轮', 'coral');
  await act('thread-conclude', { id: second.id });
  await act('round-settle');
  await assert.rejects(act('thread-confirm', { id: second.id, ideas: ['仅空闲时出现'], when: 'now' }), /空闲时不能/);
  assert.equal(space.data.threads[1].status, 'open');
  assert.equal(space.backlog.list().length, 2);
});

test('空闲 discuss 不开轮；改出 discuss 停掉正在说话的串，改回在同一张判断卡上开新串', async t => {
  const speech = gate();
  const { space, act, send } = await fixture(t, { chat: opts => speech.hold(opts),
    decide: opts => opts.system.includes('按 idea 重新处理') ? wire({ type: 'idea', text: '以后讨论星图' }) : wire({ type: 'discuss', title: '比较星图' }) });
  await act('round-settle');
  const card = await send('想聊一聊星图');
  assert.equal(card.decision.type, 'discuss');
  assert.match(card.text, /比较星图/);
  const first = space.data.threads[0];
  await act('thread-message', { id: first.id, text: '只留在旧串', only: 'coral' });
  const speaking = await speech.started;
  const redo = (type, revision) => act('decision-redo', { messageId: card.id, type, revision });
  await redo('idea', 0);
  assert.equal(speaking.signal.aborted, true);
  assert.equal(first.status, 'closed');
  assert.equal(first.messages[0].text, '只留在旧串');
  assert.equal(card.decision.type, 'idea');
  await redo('discuss', 1);
  assert.equal(card.decision.type, 'discuss');
  assert.equal(card.decisionRevision, 2);
  assert.equal(space.backlog.list().length, 0);
  assert.notEqual(card.decision.threadId, first.id);
  await assert.rejects(redo('idea', 0), /判断卡片已变更/);
  assert.equal(space.data.runs.length, 1);
  assert.equal(space.data.messages.filter(m => m.replyTo === card.replyTo).length, 1);
  assert.equal(space.data.messages.filter(m => m.kind === 'thread').length, 2);
});

test('当前轮次可以把补充说明改判为讨论、保留讨论直至改要求成功', async t => {
  let validChange = false;
  const { space, act, send, say } = await fixture(t, { decide: opts => {
    if (opts.system.includes('按 discuss 重新处理')) return wire({ type: 'discuss', title: '先商量比例尺' });
    if (opts.system.includes('按 change 重新处理')) return wire(validChange
      ? { type: 'change', tasks: [{ ...plan[0], spec: '增加虚构比例尺' }] } : { type: 'answer' });
    return wire({ type: 'note', notes: [{ task: 'T1', text: '加比例尺' }] });
  } });
  const card = await send('给星图加比例尺');
  const redo = (type, revision) => act('decision-redo', { messageId: card.id, type, revision });
  assert.equal(space.run.data.tasks[0].notes[0].text, '加比例尺');
  await redo('discuss', 0);
  const thread = await say(card.decision.threadId, '商量比例尺的单位', 'birch');
  assert.equal(space.run.data.tasks[0].notes.length, 0);
  await assert.rejects(redo('change', 1), /指定处理方式/);
  assert.equal(card.decision.type, 'discuss');
  assert.equal(thread.status, 'open');
  validChange = true;
  await redo('change', 1);
  assert.equal(card.decision.type, 'change');
  assert.equal(thread.status, 'closed');
  assert.equal(thread.messages[0].text, '商量比例尺的单位');
  assert.equal(space.run.data.tasks[0].spec, '增加虚构比例尺');
});

test('停止只停本串；归档同时取消另一串的发言及结论生成，全部 thread 动作只读，恢复后可继续', async t => {
  const speech = gate(), summary = gate();
  const { space, act, say, open } = await fixture(t, { chat: async opts =>
    opts.prompt.includes('等我中止') ? { text: await speech.hold(opts) } : { text: '资料已齐' },
    conclude: opts => summary.hold(opts) });
  const a = await open({ memberIds: ['atlas'] }), b = await open({ memberIds: ['birch'] });
  await say(b.id, '请准备结论');
  const pending = act('thread-conclude', { id: b.id, memberId: 'coral' });
  const rejected = assert.rejects(pending);
  const writing = await summary.started;
  await act('thread-message', { id: a.id, text: '等我中止' });
  const speaking = await speech.started;
  assert.equal(space.memberBusy('atlas'), true);
  assert.equal(space.memberBusy('coral'), true);
  assert.ok(space.running && space.listItem().running && space.toJSON().running);
  await act('thread-stop', { id: a.id });
  await waitFor(() => !space.memberBusy('atlas'));
  assert.ok(speaking.signal.aborted && !writing.signal.aborted);
  const next = gate();
  space.registry.runTurn = async (_engine, opts) => ({ text: await next.hold(opts) });
  await act('thread-message', { id: a.id, text: '归档中止' });
  const second = await next.started;
  await act('round-archive');
  await rejected;
  assert.ok(writing.signal.aborted && second.signal.aborted);
  assert.equal(space.running, false);
  assert.equal(space.memberBusy('coral'), false);
  assert.equal(space.data.threads[0].messages.at(-1).interrupted, true);
  assert.equal(space.data.threads[1].draft, undefined);
  for (const action of ['open', 'message', 'close', 'stop', 'conclude', 'confirm']) {
    await assert.rejects(act('thread-' + action, { id: a.id, text: '不可发言' }), /已归档/);
  }
  assert.throws(() => space.openThread({ title: '不可开串' }), /已归档/);
  assert.match(space.toMarkdown(), /归档中止/);
  await act('round-restore');
  await act('thread-close', { id: a.id });
  assert.equal(space.data.threads[0].status, 'closed');
});

test('软件关闭后重新打开，串内流式发言标为中断，已存草稿保留且不自动重发', async t => {
  const speech = gate();
  const { space, open, act, say } = await fixture(t, { chat: async opts => opts.prompt.includes('等待关机')
    ? { text: await speech.hold(opts) } : { text: '供整理的发言' } });
  const a = await open({ memberIds: ['atlas'] });
  await say(a.id, '先整理这里');
  await act('thread-conclude', { id: a.id });
  const b = await open({ memberIds: ['birch'] });
  await act('thread-message', { id: b.id, text: '等待关机' });
  const call = await speech.started;
  call.onDelta('尚未写完');
  space.shutdown();
  assert.equal(call.signal.aborted, true);
  await Promise.allSettled([...space.pendingOperations]);
  const [data] = space.store.loadAll();
  assert.equal(data.threads[1].messages.at(-1).streaming, true);
  const loaded = new Space(data, { registry: space.registry, store: space.store, dataDir: path.dirname(space.store.dir) });
  t.after(() => loaded.shutdown());
  assert.equal(loaded.running, false);
  assert.deepEqual(loaded.data.threads[0].draft.ideas, proposed);
  const last = loaded.data.threads[1].messages.at(-1);
  assert.equal(last.text, '尚未写完');
  assert.ok(last.interrupted && !last.streaming);
  assert.ok(!loaded.data.messages.some(m => m.id === last.id));
});

test('删除空间会等待讨论发言退出；无 threads 字段的旧空间可打开并开串', async t => {
  const speech = gate();
  const { space } = await fixture(t, { chat: opts => speech.hold(opts) });
  const [data] = space.store.loadAll();
  delete data.threads;
  const loaded = new Space(data, { store: space.store, registry: space.registry, dataDir: path.dirname(space.store.dir) });
  space.shutdown(); // 后续操作由重新载入的实例持有。
  t.after(() => { if (!loaded.deleted) loaded.shutdown(); });
  assert.deepEqual(loaded.toJSON().threads, []);
  const { id } = loaded.openThread({ title: '历史空间的讨论', memberIds: ['atlas'] });
  await loaded.runAction('thread-message', { id, text: '等待删除' });
  const call = await speech.started;
  await loaded.remove();
  assert.ok(call.signal.aborted);
  assert.equal(loaded.pendingOperations.size, 0);
  assert.equal(fs.existsSync(loaded.dir), false);
  assert.deepEqual(loaded.store.loadAll(), []);
});

test('双语协议都识别 discuss，缺少标题时采用原话首行', () => {
  for (const language of ['en', 'zh']) withLanguage(language, () => {
    for (const parse of [parseTriage, parseIdleDecision]) {
      assert.deepEqual(parse(wire({ type: 'discuss', title: 'Atlas' }), 'original'), {
        type: 'discuss', title: 'Atlas', reply: tr('我们在「{0}」里聊。', ['Atlas']),
      });
      assert.equal(parse('{"type":"discuss"}', 'first line\nsecond').title, 'first line');
    }
  });
});
