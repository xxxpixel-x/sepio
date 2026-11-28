import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Space } from '../src/space.mjs';
import { withLanguage } from '../src/i18n.mjs';
import { improvementSystem } from '../src/task-prompts.mjs';
import { apiRequest, testInChinese as test, until } from './helpers.mjs';
import { desktopNotifications } from './fixtures/desktop-notifications.mjs';
import { members, mockTurn, roundServer } from './fixtures/round-server.mjs';

const interval = 300_000;
const scheduled = (f, target, action = {}, owner = target) => f.api('/schedules', 'POST', {
  spaceId: owner, rule: { type: 'interval', minutes: 5 }, action: { type: 'propose', spaceId: target, ...action },
});
const runs = (f, id, count) => until(() => f.api('/schedules/' + id + '/runs'), list => list.length === count);
const isReview = opts => members.some(m => opts.system === improvementSystem(m));

test('到点由验证成员只读检查项目和记忆，最多五条；去重后计数，执行和两处会话均不受影响', async t => {
  const worker = Promise.withResolvers(), reviews = [], notes = [];
  t.after(() => worker.resolve());
  let taskSpace, working, candidates = ['索引里已有的主题', '不做分组导出', '补一个空目录示例', '拆开附录', '校对术语', '超过上限的建议'];
  const create = Space.create;
  t.mock.method(Space, 'create', (...args) => {
    const sp = create(...args);
    if (sp.isTask) taskSpace = sp;
    return sp;
  });
  const f = await roundServer(t, { hooks: { notify: n => notes.push(n) }, async turn(engine, opts) {
    if (isReview(opts)) {
      reviews.push({ engine, opts });
      return { text: JSON.stringify({ ideas: candidates }) + '\n<<<File: unexpected.txt\nnever write this\n>>>', sessionId: 'review-only' };
    }
    if (opts.access !== 'read') {
      working = opts;
      fs.writeFileSync(path.join(opts.cwd, 'draft.txt'), 'fictional work in progress');
      await worker.promise;
    }
    return mockTurn(engine, opts);
  } });
  t.mock.method(f.server.registry, 'isApi', engine => engine === 'gemini');
  const task = await f.task({ autonomy: 'auto', access: 'full', roles: { verify: 'reader' } });
  await until(() => working, Boolean);
  const thread = await f.action(task.id, 'thread-open', { title: '独立讨论' });
  taskSpace.data.memberState.reader = { sessionId: 'main-only', seen: 21 };
  taskSpace.threads.find(thread.id).memberState.reader = { sessionId: 'thread-only', seen: 3 };
  await f.action(task.id, 'idea-add', { text: candidates[0] });
  const rejected = await f.action(task.id, 'idea-add', { text: candidates[1] });
  await f.action(task.id, 'idea-drop', { id: rejected.id });
  const schedule = await scheduled(f, task.id);
  assert.deepEqual(schedule.action, { type: 'propose', spaceId: task.id, max: 5 });
  await f.advance(interval - 1);
  assert.equal(reviews.length, 0);
  await f.advance(1);
  const [first] = await runs(f, schedule.id, 1);
  assert.deepEqual([first.status, first.spaceId, first.added], ['ok', task.id, 3]);
  const snapshot = await f.read(task.id);
  assert.deepEqual(snapshot.backlog.filter(i => i.source === 'schedule').map(i => [i.text, i.status]),
    candidates.slice(2, 5).map(text => [text, 'open']));
  const { engine, opts } = reviews[0];
  assert.equal(engine, 'gemini');
  assert.equal(opts.access, 'read');
  assert.equal(opts.cwd, task.workspacePath);
  assert.match(opts.prompt, /fictional work in progress/);
  assert.match(opts.prompt, /空间记忆库[\s\S]*不做分组导出/);
  assert.match(opts.prompt, /索引里已有的主题/);
  assert.equal(opts.sessionId, undefined);
  assert.equal(opts.onApproval, undefined);
  assert.equal(fs.existsSync(path.join(opts.cwd, 'unexpected.txt')), false);
  assert.deepEqual(snapshot.memberState.reader, { sessionId: 'main-only', seen: 21 });
  assert.deepEqual(taskSpace.threads.find(thread.id).memberState.reader, { sessionId: 'thread-only', seen: 3 });
  assert.equal(snapshot.run.tasks[0].status, 'running');
  assert.equal(working.signal.aborted, false);
  assert.equal(snapshot.run.paused, undefined);
  assert.equal(notes.length, 0);
  const memoryOnly = '不在样例中嵌入视频';
  taskSpace.memory.append([{ type: 'rejected', text: memoryOnly, source: { messages: [1] } }]);
  candidates = [memoryOnly, ...candidates];
  await f.advance(interval);
  assert.equal((await runs(f, schedule.id, 2))[0].added, 0);
  assert.ok(!(await f.read(task.id)).backlog.some(i => i.text === memoryOnly));
  assert.equal(reviews[1].opts.sessionId, undefined);
  worker.resolve();
  const done = await f.wait(task.id, s => s.run.status === 'done');
  assert.ok(done.run.tasks[0].changes.some(c => c.path === 'draft.txt'));
  await f.action(task.id, 'round-settle');
  candidates = ['补齐示例截图', '记录删除规则', '添加搜索索引', '检查时区选项', '完善空状态', '额外一条'];
  await f.advance(interval);
  assert.equal((await runs(f, schedule.id, 3))[0].added, 5);
  const idle = await f.read(task.id);
  assert.equal(idle.runs.length, 1);
  assert.equal(idle.run.closed, true);
  assert.ok(!idle.messages.some(m => m.decision?.type === 'propose'));
});

test('默认回退到协调者，显式成员和条数可修改，空建议成功，坏回复单独记失败', async t => {
  const calls = [];
  let reply = JSON.stringify({ ideas: [] });
  const f = await roundServer(t, { turn(engine, opts) {
    if (!isReview(opts)) return mockTurn(engine, opts);
    calls.push(engine);
    return { text: reply };
  } });
  const task = await f.task({ coordinatorId: 'reader' });
  const owner = await f.chat('定时设置所属空间');
  const s = await scheduled(f, task.id, {}, owner.id);
  await f.advance(interval);
  assert.equal((await runs(f, s.id, 1))[0].added, 0);
  const route = '/schedules/' + s.id;
  for (const invalid of [{ max: 6 }, { max: 0 }, { memberId: 'missing' }, { spaceId: owner.id }]) {
    await f.api(route, 'PATCH', { action: { ...s.action, ...invalid } }, 400);
  }
  await f.api(route, 'PATCH', { action: { ...s.action, memberId: 'author', max: 1 } });
  reply = '{"ideas":["建议甲","建议乙"]}';
  await f.advance(interval);
  assert.equal((await runs(f, s.id, 2))[0].added, 1);
  reply = 'invalid';
  await f.advance(interval);
  assert.equal((await runs(f, s.id, 3))[0].status, 'failed');
  assert.deepEqual(calls, ['gemini', 'codex', 'codex']);
});

test('归档目标跳过、恢复后能跑；删除目标记明原因，同一空间和跨空间设置都适用', async t => {
  const f = await roundServer(t, { turn: (engine, opts) => isReview(opts) ? { text: '{"ideas":["样例索引"]}' } : mockTurn(engine, opts) });
  const target = await f.task(), owner = await f.chat('样例设置');
  const schedules = [await scheduled(f, target.id), await scheduled(f, target.id, {}, owner.id)];
  await f.action(target.id, 'round-archive');
  for (const s of await f.api('/schedules')) assert.equal(s.unavailableReason, 'space_archived');
  await f.advance(interval);
  for (const s of schedules) assert.deepEqual((await runs(f, s.id, 1)).map(r => [r.status, r.reason]), [['skipped', 'space_archived']]);
  assert.deepEqual((await f.read(target.id)).backlog, []);
  await f.action(target.id, 'round-restore');
  await f.advance(interval);
  const additions = await Promise.all(schedules.map(async s => (await runs(f, s.id, 2))[0].added));
  assert.deepEqual(additions.sort(), [0, 1]);
  await f.api('/spaces/' + target.id, 'DELETE');
  await f.advance(interval);
  for (const s of schedules) {
    const [skipped] = await runs(f, s.id, 3);
    assert.deepEqual([skipped.status, skipped.reason], ['skipped', 'space_deleted']);
    assert.equal((await f.api('/schedules/' + s.id)).enabled, false);
  }
});

test('优化重叠只跳过本定时任务；归档期间即使引擎返回结果也不写清单', async t => {
  let signal;
  const f = await roundServer(t, { async turn(engine, opts) {
    if (!isReview(opts)) return mockTurn(engine, opts);
    signal = opts.signal;
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return { text: '{"ideas":["迟到的结果"]}' };
  } });
  const target = await f.task(), s = await scheduled(f, target.id);
  await f.advance(interval);
  await until(() => signal, Boolean);
  await f.advance(interval);
  assert.equal((await runs(f, s.id, 1))[0].reason, 'busy');
  await f.action(target.id, 'round-archive');
  assert.equal(signal.aborted, true);
  assert.deepEqual((await f.read(target.id)).backlog, []);
  assert.equal((await runs(f, s.id, 2))[0].reason, 'space_archived');
});

test('五类桌面通知和各个停止原因，中英文各发一次，前台查看时全部抑制', async t => {
  const { server, shown, win } = await desktopNotifications(t);
  let space;
  const create = Space.create;
  t.mock.method(Space, 'create', (...args) => {
    space = create(...args);
    space.registry.runTurn = mockTurn;
    return space;
  });
  const response = await apiRequest(server, '/api/spaces', 'POST', { kind: 'task', objective: '归类样例', members, discuss: false });
  assert.equal(response.status, 201);
  await until(() => space.run?.data.status, s => s === 'plan_review');
  clearTimeout(space.run.timer);
  const round = space.run.data, task = round.tasks[0];
  win.url = server.url + '/#/space/' + space.id;
  const scenarios = [
    [{ status: 'dispute' }, {}, '互审仍有分歧，等你裁决', 'The plan reviewers still disagree. Your decision is needed.'],
    [{ stops: [{ type: 'fix-limit', taskId: 'T1', limit: 3 }] }, {}, /T1.*3 次/, /T1.*3/],
    [{ stops: [{ type: 'same-failure', taskId: 'T1', detail: 'case-17' }] }, {}, /连续两次.*case-17/, /two consecutive checks: case-17/],
    [{ stops: [{ type: 'blocked', taskId: 'T1', detail: 'Which index?' }] }, { status: 'blocked' }, /T1 需要你帮助.*Which index/, /T1.*help.*Which index/i],
    [{ stops: [{ type: 'quota', name: 'Birch', usedPct: 82 }] }, {}, /Birch.*82%/, /Birch.*82%/],
    [{ status: 'done', mode: 'git' }, { status: 'approved' }, '本轮已完成，等你合并', 'This round is ready to merge'],
    [{ status: 'done', mode: 'git', closed: true, autoMerged: true, merged: { branch: 'sample' } }, {}, /自动合并到 sample/, /automatically merged into sample/i],
    [{}, { status: 'review', manualReview: true, verify: [{ checks: [], verdicts: [{ result: 'unsure', item: 'Sample color' }] }] },
      /没法判断.*Sample color/, /judgment.*Sample color/],
    [{ autonomy: 'auto', pendingChecks: ['node check.cjs'] }, {}, '有新检查命令等你确认', /new check commands/i],
  ];
  const emit = () => space.runHost.emit({ type: 'run', run: space.run.publicView() });
  for (const language of ['zh', 'en']) await withLanguage(language, () => {
    for (const focused of [false, true]) {
      win.focused = focused;
      for (const [patch, taskPatch, chinese, english] of scenarios) {
        Object.assign(round, { status: 'executing', mode: 'direct', autonomy: 'key', autoMerged: false,
          closed: false, merged: null, stops: [], pendingChecks: [] });
        Object.assign(task, { status: 'running', manualReview: false, verify: [] });
        emit();
        shown.length = 0;
        Object.assign(round, patch);
        Object.assign(task, taskPatch);
        emit();
        emit();
        assert.equal(shown.length, focused ? 0 : 1, JSON.stringify([patch, shown]));
        if (!focused) {
          const expected = language === 'zh' ? chinese : english;
          if (typeof expected === 'string') assert.equal(shown[0], expected);
          else assert.match(shown[0], expected);
        }
      }
    }
    // Git 写完合并结果、清理副本期间不能先发一条普通“做完了”。
    win.focused = false;
    Object.assign(round, { status: 'done', mode: 'git', autonomy: 'auto', merged: { branch: 'sample' }, pendingChecks: [] });
    task.status = 'approved';
    shown.length = 0;
    emit();
    assert.deepEqual(shown, []);
  });
});
