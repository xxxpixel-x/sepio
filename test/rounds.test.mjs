import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Space } from '../src/space.mjs';
import { startServer } from '../src/app-server.mjs';
import * as git from '../src/git.mjs';
import { idleSystem, parseIdleDecision } from '../src/task-prompts.mjs';
import { apiRequest, isMemoryCall, makeSpace, MEMORY_IDLE, tempDir, testInChinese as test, until } from './helpers.mjs';

const plan = { tasks: [{ id: 'T1', title: '写示例', spec: '写一份示例', assignee: 'Bob' }] };
const sample = { objective: '整理样例目录', kind: 'task', coordinatorId: 'member-b', discuss: false, maxParallel: 2 };
const waitStatus = (s, status) => until(() => s.run.data.status, v => v === status);

function fixture(t, { root = tempDir(), options, idle, worker } = {}) {
  const space = makeSpace(root, { ...sample, ...options });
  space.update({ memoryAuto: false });
  const calls = [];
  space.registry.runTurn = async (_engine, opts) => {
    if (isMemoryCall(opts)) return MEMORY_IDLE;
    calls.push(opts);
    if (opts.system === idleSystem({ name: 'Bob' })) return { text: await idle?.(opts) || '目录已整理。' };
    if (opts.system.includes('这次任务协作的协调者')) {
      const vague = opts.system.includes('## 先问还是直接规划') && opts.prompt.includes('含糊');
      return { text: JSON.stringify(vague ? { questions: [{ id: 'Q1', text: '展示几项？', default: '三项' }] } : plan) };
    }
    if (opts.system.includes('写一份简洁的总结')) return { text: '样例文件已整理。' };
    if (worker) return worker(opts);
    fs.writeFileSync(path.join(opts.cwd, 'example.txt'), 'fixture\n');
    return { text: '已写示例。\n结果：完成' };
  };
  t.after(async () => {
    space.shutdown();
    await Promise.allSettled([...space.pendingOperations]);
  });
  return { space, root, calls };
}

test('只有结束的轮次才能开下一轮，继承设置并重新允许首次澄清', async t => {
  const { space } = fixture(t, { options: { clarify: false, autoApprove: true } });
  await space.startTask();
  await waitStatus(space, 'plan_review');
  const first = space.run.data;
  await assert.rejects(space.runAction('round-start', { objective: '过早的目标' }), /先结束/);
  await space.runAction('approve-plan');
  await waitStatus(space, 'done');
  await assert.rejects(space.runAction('round-start', { objective: '还没结算' }), /先结束/);
  await space.runAction('round-settle');
  assert.equal(first.settle, 'done');
  assert.equal(space.toJSON().status, 'idle');
  assert.equal(space.listItem().needsYou, false);
  assert.doesNotThrow(() => space.writeFile('idle.txt', '空闲也能修改'));
  const starts = await Promise.allSettled([1, 2].map(() => space.runAction('round-start', { objective: '含糊的展示目标' })));
  assert.equal(starts.filter(x => x.status === 'fulfilled').length, 1);
  await waitStatus(space, 'clarifying');
  assert.equal(space.data.runs.length, 2);
  const second = space.run.data;
  assert.equal(space.data.runs.at(-1), second);
  for (const k of ['coordinatorId', 'discuss', 'autonomy', 'maxParallel', 'maxFixes']) assert.equal(second[k], first[k]);
  assert.deepEqual(second.checks, first.checks);
  assert.notEqual(first.id, second.id);
  assert.equal(first.clarifyFirst, false);
  assert.equal(second.clarifyFirst, true);
  await assert.rejects(space.runAction('round-settle', { roundId: first.id }), /轮次已改变/);
});

test('Git 结算保留、丢弃、合并，下一轮固定在开轮时当前分支的 HEAD', async t => {
  const root = tempDir(), repo = path.join(root, 'project');
  fs.mkdirSync(repo);
  await git.git(['init', '-b', 'main'], { cwd: repo });
  await git.git(['config', 'commit.gpgsign', 'false'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base');
  const base = await git.commitAll(repo, 'fixture base');
  const { space } = fixture(t, { root, options: { workspace: { type: 'folder', path: repo }, autoApprove: true } });
  const exists = async ref => (await git.git(['show-ref', '--verify', '--quiet', 'refs/heads/' + ref], { cwd: repo, allowFail: true })).ok;
  await space.startTask();
  await waitStatus(space, 'plan_review');
  const first = space.run.data;
  await space.runAction('approve-plan');
  await waitStatus(space, 'done');
  await space.runAction('round-settle', { settle: 'kept' });
  assert.equal(first.settle, 'kept');
  assert.ok(await exists(first.git.intBranch));
  assert.notEqual(await git.headOf(repo, first.git.intBranch), base);
  assert.equal(await git.headOf(repo), base);
  assert.ok(!fs.existsSync(first.git.intPath));
  assert.ok(!await exists(first.tasks[0].git.branch));

  await git.git(['checkout', '-b', 'fixture-next'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'next.txt'), 'next');
  const head = await git.commitAll(repo, 'fixture next');
  await space.runAction('round-start', { objective: '整理第二批' });
  await waitStatus(space, 'plan_review');
  const second = space.run.data;
  assert.equal(second.git.baseBranch, 'fixture-next');
  assert.notEqual(second.git.intBranch, first.git.intBranch);
  assert.equal(await git.headOf(repo, second.git.intBranch), head);
  assert.ok(!fs.existsSync(path.join(second.git.intPath, 'example.txt')));
  await git.git(['checkout', 'main'], { cwd: repo });
  await space.runAction('approve-plan');
  await waitStatus(space, 'done');
  assert.equal(second.git.baseCommit, head);
  await space.runAction('round-settle', { settle: 'discarded' });
  assert.equal(second.settle, 'discarded');
  for (const g of [second.git, second.tasks[0].git]) {
    assert.ok(!fs.existsSync(g.intPath || g.path));
    assert.ok(!await exists(g.intBranch || g.branch));
  }
  assert.equal(await git.headOf(repo), base);
  assert.ok(await exists(first.git.intBranch));
  await space.runAction('round-start', { objective: '合并第三批' });
  await waitStatus(space, 'plan_review');
  await space.runAction('approve-plan');
  await waitStatus(space, 'done');
  await space.runAction('round-settle', { settle: 'merged', message: 'fixture merge' });
  assert.equal(space.run.data.settle, 'merged');
  assert.equal(space.run.data.merged.branch, 'main');
  assert.equal(fs.readFileSync(path.join(repo, 'example.txt'), 'utf8').trim(), 'fixture');
  // 已丢弃的名字现在可供用户复用，已保留的分支也可以成为用户的工作分支。
  await git.git(['branch', second.git.intBranch, 'main'], { cwd: repo });
  await git.git(['checkout', first.git.intBranch], { cwd: repo });
  await space.remove();
  assert.ok(await exists(second.git.intBranch));
  assert.equal((await git.repoInfo(repo)).branch, first.git.intBranch);
});

test('项目分支切换或分离时拒绝起草、合并和结算，预检期间后台起草照常工作', async t => {
  const root = tempDir(), repo = path.join(root, 'project');
  fs.mkdirSync(repo);
  await git.git(['init', '-b', 'main'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base');
  const base = await git.commitAll(repo, 'fictional base');
  const started = Promise.withResolvers(), finishDraft = Promise.withResolvers();
  t.after(finishDraft.resolve);
  let drafts = 0;
  const { space } = fixture(t, { root, options: { workspace: { type: 'folder', path: repo }, autonomy: 'key' },
    worker: async o => {
      if (o.access === 'read') {
        if (++drafts === 1) {
          started.resolve(o.signal);
          o.signal.addEventListener('abort', finishDraft.resolve, { once: true });
          await finishDraft.promise;
        }
        return { text: 'fixture draft' };
      }
      fs.writeFileSync(path.join(o.cwd, 'example.txt'), 'fixture');
      return { text: '结果：完成' };
    } });
  await space.startTask();
  await waitStatus(space, 'plan_review');
  await space.runAction('approve-plan');
  await waitStatus(space, 'done');
  const d = space.run.data;
  assert.equal(d.git.baseBranch, 'main');
  const background = space.runAction('draft-commit');
  const signal = await started.promise;
  const stop = t.mock.method(space.run, 'stopForRemoval');
  await git.git(['switch', '-c', 'other'], { cwd: repo });
  for (const current of ['other', 'HEAD']) {
    if (current === 'HEAD') await git.git(['switch', '--detach', 'main'], { cwd: repo });
    const error = new RegExp((current === 'HEAD' ? '分离 HEAD' : '当前是 other 分支') + '.*目标是 main.*切回 main.*手动合并分支 ' + d.git.intBranch);
    await assert.rejects(space.runAction('draft-commit'), error);
    await assert.rejects(space.runAction('merge'), error);
    const settling = space.runAction('round-settle', { settle: 'merged' });
    assert.equal(space.runHost.deleting, false);
    await assert.rejects(settling, error);
    assert.equal((await git.repoInfo(repo)).branch, current);
    assert.equal(await git.headOf(repo), base);
    assert.equal(await git.headOf(repo, 'main'), base);
    assert.ok(!fs.existsSync(path.join(repo, 'example.txt')));
    assert.ok(fs.existsSync(d.git.intPath));
    assert.ok(!d.closed && !d.merged);
    assert.equal(drafts, 1);
    assert.equal(signal.aborted, false);
    assert.equal(stop.mock.callCount(), 0);
  }
  await git.git(['switch', 'main'], { cwd: repo });
  for (const target of [undefined, 'HEAD']) {
    d.git.baseBranch = target;
    await assert.rejects(space.runAction('merge'), new RegExp('当前是 main 分支.*没有有效的目标分支.*' + (target || '未记录') + '.*' + d.git.intBranch));
  }
  d.git.baseBranch = 'main';
  finishDraft.resolve();
  assert.deepEqual(await background, { message: 'fixture draft', drafted: true });
});

test('全自动合并在错误分支暂停，切回目标点继续后只合进 main', async t => {
  const root = tempDir(), repo = path.join(root, 'project');
  fs.mkdirSync(repo);
  await git.git(['init', '-b', 'main'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base');
  const base = await git.commitAll(repo, 'fictional base');
  const { space } = fixture(t, { root, options: { workspace: { type: 'folder', path: repo }, autonomy: 'auto' },
    worker: async o => {
      await git.git(['switch', '-c', 'other'], { cwd: repo });
      fs.writeFileSync(path.join(o.cwd, 'example.txt'), 'fixture');
      return { text: '结果：完成' };
    } });
  await space.startTask();
  const d = space.run.data;
  const stop = await until(() => space.toJSON().run.stops.find(s => s.type === 'merge'), Boolean);
  assert.match(stop.message, /自动合并暂停.*other.*main.*agenda-/);
  assert.ok(d.paused && !d.closed && !d.merged);
  assert.equal(await git.headOf(repo), base);
  await git.git(['switch', 'main'], { cwd: repo });
  await space.runAction('resume', { type: 'merge' });
  assert.ok(d.closed && d.autoMerged);
  assert.equal(d.merged.branch, 'main');
  assert.equal(d.merged.head, await git.headOf(repo, 'main'));
  assert.equal(await git.headOf(repo, 'other'), base);
  assert.equal(fs.readFileSync(path.join(repo, 'example.txt'), 'utf8'), 'fixture');
});

test('空闲输入只回答或提议，坏格式退回原文，确认提议可改目标', async t => {
  let response;
  const { space, calls } = fixture(t, { idle: () => response });
  await space.startTask();
  await waitStatus(space, 'plan_review');
  await space.runAction('round-settle');
  const firstId = space.run.id;
  const send = async (text, answer) => {
    response = answer;
    const msg = space.userMessage(text);
    const reply = await until(() => space.data.messages.find(m => m.replyTo === msg.id && m.decision), Boolean);
    assert.equal(msg.roundId, firstId);
    assert.equal(reply.roundId, firstId);
    assert.equal(calls.at(-1).access, 'read');
    assert.equal(space.data.runs.length, 1);
    return reply;
  };
  const answer = await send('上一轮做了什么？', '已整理目录。\n```json\n{"type":"answer"}\n```');
  assert.deepEqual(answer.decision, { type: 'answer' });
  assert.equal(answer.text, '已整理目录。');
  const broken = await send('再说一次', '有两项。\n```json\n{broken}\n```');
  assert.equal(broken.text, response);
  assert.equal(broken.decision.type, 'answer');
  assert.equal(parseIdleDecision('{"type":"propose","objective":" "}').type, 'answer');
  const suggestion = await send('下一轮加一个索引', '{"type":"propose","objective":"加入索引"}');
  assert.deepEqual(suggestion.decision, { type: 'propose', objective: '加入索引' });
  assert.deepEqual(parseIdleDecision('样例\n```json\n{"n":2}\n```\n```JSON\n{"type":"propose","objective":"加入索引"}\n```'),
    { type: 'propose', objective: '加入索引', reply: '样例\n```json\n{"n":2}\n```' });
  await assert.rejects(space.runAction('round-start', { proposalId: answer.id }), /找不到/);
  await space.runAction('round-start', { proposalId: suggestion.id, objective: '加入按日期排列的索引' });
  assert.equal(space.run.data.objective, '加入按日期排列的索引');
  assert.equal(space.run.data.proposalId, suggestion.id);
  assert.ok(space.data.messages.every(m => m.roundId === firstId));
});

test('归档中止在做的工作，重开仍只读，恢复后可在原轮继续', async t => {
  let started = false, stopped = false;
  const { space, root } = fixture(t, { options: { autoApprove: true }, worker: opts => new Promise((resolve, reject) => {
    if (stopped) return resolve({ text: '已接着整理。\n结果：完成' });
    started = true;
    opts.signal.addEventListener('abort', () => { stopped = true; reject(Object.assign(new Error('fixture abort'), { aborted: true })); });
  }) });
  await space.startTask();
  await waitStatus(space, 'plan_review');
  await space.runAction('approve-plan');
  await until(() => started, Boolean);
  await space.runAction('round-archive');
  assert.ok(stopped);
  assert.ok(space.archived && !space.listItem().running && !space.listItem().needsYou);
  const restored = new Space(space.store.loadAll()[0], { registry: space.registry, store: space.store, dataDir: path.join(root, 'data') });
  t.after(() => restored.shutdown());
  for (const s of [space, restored]) {
    assert.throws(() => s.userMessage('写入'), /已归档/);
    assert.throws(() => s.update({ title: '改名' }), /已归档/);
    assert.throws(() => s.writeFile('blocked.txt', 'fixture'), /已归档/);
    for (const action of ['resume', 'approve-task', 'round-settle', 'round-start']) await assert.rejects(s.runAction(action), /已归档/);
  }
  await restored.runAction('round-restore');
  assert.equal(restored.run.id, space.run.id);
  assert.equal(restored.run.data.closed, undefined);
  assert.equal(restored.run.task('T1').status, 'ready');
  await restored.runAction('resume');
  await waitStatus(restored, 'done');
  assert.equal(restored.run.task('T1').attempts.length, 2);
  await restored.runAction('round-settle');
  const m = restored.userMessage('可以继续吗？');
  await until(() => restored.data.messages.some(reply => reply.replyTo === m.id && reply.decision), Boolean);
});

test('加载旧 runs[0]、无轮次消息和 closed 空间，原样保留并能开第二轮', async t => {
  const { space, root } = fixture(t);
  await space.startTask();
  await waitStatus(space, 'plan_review');
  await space.runAction('round-settle');
  const data = structuredClone(space.data);
  delete data.kind;
  delete data.runs[0].settle;
  data.messages = [{ id: 'old-msg', kind: 'user', text: '旧版样例问题', name: '我', ts: 100 }];
  space.shutdown();
  space.store.save(data);
  const server = await startServer({ dataDir: path.join(root, 'data'), mock: true, port: 0, hooks: { locales: () => ['zh-CN'] } });
  t.after(() => server.close());
  server.registry.runTurn = space.registry.runTurn;
  const url = '/api/spaces/' + data.id;
  const snapshot = async () => (await apiRequest(server, url)).json();
  const loaded = await snapshot();
  assert.equal(loaded.run.id, data.runs[0].id);
  assert.equal(loaded.messages[0].roundId, loaded.run.id);
  assert.equal(loaded.run.settle, 'done');
  assert.equal(loaded.archived, false);
  assert.equal((await apiRequest(server, url + '/run/round-start', 'POST', { objective: '第二轮示例' })).status, 200);
  const next = await until(snapshot, s => s.run.status === 'plan_review');
  assert.equal(next.runs.length, 2);
  assert.equal(next.run.id, next.runs[1].id);
  assert.equal(next.messages[0].text, '旧版样例问题');
  assert.equal(next.messages[0].roundId, data.runs[0].id);
});

test('空闲时改设置只影响下一轮，按原提议确认，历史计划、文件对比和导出按轮取', async t => {
  let contents = 'first';
  const { space } = fixture(t, { options: { autoApprove: true },
    idle: () => '{"type":"propose","objective":"按主题分组"}',
    worker: opts => { fs.writeFileSync(path.join(opts.cwd, 'sample.txt'), contents); return { text: '样例已更新。\n结果：完成' }; },
  });
  await space.startTask();
  await waitStatus(space, 'plan_review');
  await space.runAction('approve-plan');
  await waitStatus(space, 'done');
  await space.runAction('round-settle');
  const first = space.run.data;
  space.update({ task: { maxParallel: 5, autonomy: 'auto' } });
  assert.equal(first.maxParallel, 2);
  const msg = space.userMessage('按主题分组');
  const proposal = await until(() => space.data.messages.find(m => m.replyTo === msg.id && m.decision), Boolean);
  contents = 'second';
  await space.runAction('round-start', { proposalId: proposal.id });
  await waitStatus(space, 'done');
  const second = space.run.data;
  assert.equal(second.objective, proposal.decision.objective);
  assert.equal(second.maxParallel, 5);
  assert.equal(first.autonomy, 'key');
  assert.equal(second.autonomy, 'auto');
  assert.notEqual(space.rounds.detail(first.id, 'T1').attempts[0].id, space.rounds.detail(second.id, 'T1').attempts[0].id);
  const old = await space.rounds.fileDiff(first.id, 'T1', 'sample.txt');
  const current = await space.rounds.fileDiff(null, 'T1', 'sample.txt');
  assert.equal(old.after, 'first');
  assert.deepEqual(current, { path: 'sample.txt', before: 'first', after: 'second' });
  assert.match(space.toMarkdown(), /第 1 轮 · 整理样例目录[\s\S]*按主题分组[\s\S]*第 2 轮 · 按主题分组/);
  await space.runAction('round-settle');
  await assert.rejects(space.runAction('round-start', { proposalId: proposal.id }), /找不到/);
});

test('每轮总结和同名子任务结果分别入库，restore 从全部轮次重建并去重', async t => {
  const { space } = fixture(t, { options: { autoApprove: true } });
  await space.startTask();
  for (let i = 0; i < 2; i++) {
    if (i) await space.runAction('round-start', { objective: '补充索引' });
    await waitStatus(space, 'plan_review');
    await space.runAction('approve-plan');
    await waitStatus(space, 'done');
    const result = space.memory.entries().find(e => e.type === 'result' && e.task === space.run.id);
    const summary = space.data.messages.at(-1);
    assert.equal(result.text, summary.text);
    assert.deepEqual(result.source.messages, [summary.seq]);
    await space.runAction('round-settle');
  }
  // 在另一个全新的临时存储中回放同一份快照。
  const fresh = makeSpace(tempDir());
  const runs = structuredClone(space.data.runs);
  runs.forEach((r, i) => { r.assumptions = ['本轮假设 ' + i]; });
  const restored = new Space({ ...structuredClone(space.data), runs }, { registry: fresh.registry, store: fresh.store, dataDir: path.dirname(fresh.store.dir) });
  t.after(() => restored.shutdown());
  const entries = restored.memory.entries();
  for (const r of runs) {
    assert.ok(entries.some(e => e.type === 'decision' && e.text === r.assumptions[0]));
    assert.ok(entries.some(e => e.type === 'result' && e.task === r.id));
  }
  for (const id of ['T1', 'R2-T1']) assert.ok(entries.some(e => e.task === id && e.source.tasks.includes(id + '/1')));
  restored.memoryService.restore(runs);
  assert.deepEqual(restored.memory.entries(), entries);
});

test('HTTP 归档禁止修改、允许导出和恢复，定时到点跳过并记录原因', async t => {
  let now = Date.now(), tick;
  const clock = { now: () => now, setTimer: fn => { tick = fn; return 1; }, clearTimer() {} };
  const server = await startServer({ dataDir: tempDir(), mock: true, port: 0, clock, hooks: { locales: () => ['zh-CN'] } });
  t.after(() => server.close());
  server.registry.runTurn = async (_id, opts) => isMemoryCall(opts) ? MEMORY_IDLE : { text: JSON.stringify(plan) };
  const call = (route, method, body) => apiRequest(server, route, method, body);
  const members = [{ name: 'Bob', engine: 'codex' }];
  const sp = await (await call('/api/spaces', 'POST', { ...sample, members })).json();
  const url = '/api/spaces/' + sp.id;
  const schedule = await (await call('/api/schedules', 'POST', { spaceId: sp.id, rule: { type: 'once', at: now + 1000 },
    action: { type: 'task', template: { goal: '定时样例', members } } })).json();
  assert.ok(schedule.id);
  assert.equal((await call(url + '/run/round-archive', 'POST', {})).status, 200);
  for (const [route, method, body] of [['/messages', 'POST', { text: '样例' }], ['/run/approve-plan', 'POST', {}],
    ['', 'PATCH', { title: '改名' }], ['/recap', 'PUT', {}], ['/attachments', 'POST', {}], ['/memory/organize', 'POST', {}],
    ['/file', 'PUT', { path: 'file.txt', content: 'text' }]]) {
    assert.equal((await call(url + route, method, body)).status, 409, route);
  }
  assert.equal((await call(url + '/export', 'GET')).status, 200);
  now += 1000;
  await tick();
  const [record] = await (await call('/api/schedules/' + schedule.id + '/runs', 'GET')).json();
  assert.equal(record.status, 'skipped');
  assert.equal(record.reason, 'space_archived');
  assert.equal((await (await call('/api/spaces', 'GET')).json()).length, 1);
  assert.equal((await call(url + '/run/round-restore', 'POST', {})).status, 200);
  assert.equal((await call(url, 'PATCH', { title: '可修改' })).status, 200);
});
