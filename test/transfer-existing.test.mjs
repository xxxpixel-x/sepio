import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as git from '../src/git.mjs';
import { testInChinese as test, tempDir } from './helpers.mjs';
import { mockTurn, roundServer } from './fixtures/round-server.mjs';

async function discussion(f, title) {
  const chat = await f.chat(title);
  const { id } = await f.api('/spaces/' + chat.id + '/messages', 'POST', { text: '目录里可以加入主题。' });
  const closed = await f.wait(chat.id, s => !s.running && s.messages.some(m => m.kind === 'ai'));
  return { chat, ids: [id], messages: closed.messages };
}
const transfer = (f, from, to, text, when, expected) => f.api('/spaces/' + from.chat.id + '/transfer', 'POST', {
  spaceId: to.id, messageIds: from.ids, text, when,
}, expected);
const cards = sp => sp.messages.filter(m => m.roundId === sp.run.id && m.decision?.type === 'propose' && !m.decision.withdrawn);
const summaries = sp => sp.messages.filter(m => m.kind === 'task');

test('手选消息和 AI 整理都能转入已有清单，保留原消息顺序并复用否决和去重', async t => {
  const f = await roundServer(t, { turn(engine, opts) {
    if (opts.system.includes('多人讨论') && opts.access === 'read') return { text: '建议按主题整理。' };
    return mockTurn(engine, opts);
  } });
  const from = await discussion(f, '项目讨论'), target = await f.task();
  const second = await f.api('/spaces/' + from.chat.id + '/messages', 'POST', { text: '还要有一个空目录示例。' });
  const ids = [second.id, ...from.ids];
  const text = '把主题索引和空目录示例写进手册。';
  const item = await transfer(f, { ...from, ids }, target, text, 'backlog');
  assert.deepEqual(item.ref, { spaceId: from.chat.id, messageIds: ids.toReversed() });
  assert.deepEqual([item.source, item.text, item.status], ['chat', text, 'open']);
  const duplicate = await transfer(f, from, target, text + '！', 'backlog');
  assert.equal(duplicate.id, item.id);
  const draft = await f.api('/spaces/' + from.chat.id + '/distill', 'POST', { ids, memberId: 'reader' });
  assert.equal(draft.by, 'Birch');
  const edited = await transfer(f, { ...from, ids }, target, draft.text + '增加页码。', 'backlog');
  assert.notEqual(edited.id, item.id);
  await f.action(target.id, 'idea-drop', { id: edited.id });
  assert.equal((await transfer(f, from, target, edited.text, 'next')).status, 'dropped');
  await transfer(f, { ...from, ids: [second.id, 'missing'] }, target, text, 'backlog', 400);
  assert.equal((await f.read(target.id)).backlog.length, 2);
  const archived = await f.task({ title: '归档样例' });
  await f.action(archived.id, 'round-archive');
  assert.deepEqual((await f.api('/spaces?kind=task&archived=false')).map(s => s.id), [target.id]);
  for (const when of ['backlog', 'next']) await transfer(f, from, archived, text, when, 409);
  await transfer(f, from, from.chat, text, 'next', 400);
  await f.api('/spaces/' + target.id + '/transfer', 'POST', { spaceId: target.id, messageIds: ids, text }, 400);
  assert.deepEqual((await f.read(archived.id)).backlog, []);
});

test('空闲目标只出确认卡，来自另一聊天空间的轮次只向该空间发回总结，手写轮次不问', async t => {
  const f = await roundServer(t);
  const original = await discussion(f, '最初的聊天'), from = await discussion(f, '本轮的聊天');
  const target = await f.task({ autonomy: 'auto', source: { spaceId: original.chat.id, messages: 1 } });
  await f.wait(target.id, s => s.run.status === 'done');
  assert.equal(target.run.source.spaceId, original.chat.id);
  await f.action(target.id, 'round-settle', { postBack: false });
  const goal = '生成可以按主题筛选的目录';
  const item = await transfer(f, from, target, goal, 'next');
  assert.equal(item.status, 'next');
  const idle = await f.read(target.id);
  assert.equal(idle.runs.length, 1);
  assert.equal(idle.run.closed, true);
  const [card] = cards(idle);
  assert.deepEqual(cards(idle).map(m => m.decision.objective), [goal]);
  assert.deepEqual(card.decision.ideaIds, [item.id]);
  await transfer(f, from, target, goal, 'next');
  assert.equal(cards(await f.read(target.id)).length, 1);
  const started = await f.action(target.id, 'round-start', { proposalId: card.id, objective: goal + '并排序' });
  assert.deepEqual(started.source, { spaceId: from.chat.id, title: from.chat.title });
  assert.equal(started.clarifyFirst, false);
  await f.wait(target.id, s => s.run.status === 'done');
  assert.deepEqual(await f.action(target.id, 'round-settle', { postBack: true }), { ok: true, posted: true });
  const [back] = summaries(await f.read(from.chat.id));
  assert.equal(back.text, '本轮交付了一份示例目录。');
  assert.equal(back.taskRoundId, started.id);
  assert.equal(back.taskSpaceId, target.id);
  assert.deepEqual(summaries(await f.read(original.chat.id)), []);
  const local = await f.action(target.id, 'round-start', { objective: '本地提出的下一轮', source: started.source });
  assert.equal(local.source, undefined);
  await f.wait(target.id, s => s.run.status === 'done');
  assert.equal((await f.action(target.id, 'round-settle', { postBack: true })).posted, false);
  assert.equal((await f.read(target.id)).run.postBackPending, undefined);
  assert.equal(summaries(await f.read(from.chat.id)).length, 1);
});

test('执行中按聊天来源排队，结算后出提议；重启保留清单，原有同文事项也能关联来源', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const f = await roundServer(t, { async turn(engine, opts) {
    if (opts.access !== 'read') {
      entered.resolve(opts.signal);
      await release.promise;
    }
    return mockTurn(engine, opts);
  } });
  const from = await discussion(f, '示例一组'), other = await discussion(f, '示例二组');
  const target = await f.task();
  await f.wait(target.id, s => s.run.status === 'plan_review');
  await f.action(target.id, 'approve-plan');
  const signal = await entered.promise;
  const text = '记录本季度的样例术语';
  const existing = await f.action(target.id, 'idea-add', { text });
  const reused = await transfer(f, from, target, text, 'backlog');
  assert.equal(reused.source, 'user');
  assert.deepEqual(reused.alsoFrom, { source: 'chat', ref: { spaceId: from.chat.id, messageIds: from.ids } });
  const item = await transfer(f, from, target, text, 'next');
  const queued = await transfer(f, other, target, '给图表加图例', 'backlog');
  await f.action(target.id, 'idea-next', { id: queued.id });
  assert.equal(item.id, existing.id);
  const busy = await f.read(target.id);
  assert.equal(busy.run.id, target.run.id);
  assert.equal(busy.run.tasks[0].status, 'running');
  assert.equal(signal.aborted, false);
  assert.deepEqual(cards(busy), []);
  assert.deepEqual(busy.backlog.map(i => i.status), ['next', 'next']);
  release.resolve();
  await f.wait(target.id, s => s.run.status === 'done');
  f.server.close();
  const later = await roundServer(t, { dataDir: f.dataDir });
  await later.action(target.id, 'round-settle');
  const idle = await later.read(target.id);
  assert.deepEqual(cards(idle).map(m => [m.decision.objective, m.decision.source.spaceId]), [
    [text, from.chat.id], [queued.text, other.chat.id],
  ]);
  assert.equal(idle.runs.length, 1);
  await later.action(target.id, 'round-start', { proposalId: cards(idle)[1].id });
  const next = await later.read(target.id);
  assert.equal(next.run.source.spaceId, other.chat.id);
  assert.deepEqual(next.backlog.map(i => i.status), ['next', 'done']);
});

test('旧数据只有空间级来源时第一轮仍可发回，后续本地目标不继承来源', async t => {
  const f = await roundServer(t), from = await discussion(f, '旧聊天');
  const target = await f.task({ autonomy: 'auto', source: { spaceId: from.chat.id, messages: 1 } });
  await f.wait(target.id, s => s.run.status === 'done');
  f.server.close();
  const file = path.join(f.dataDir, 'spaces', target.id + '.json');
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete old.runs[0].source;
  fs.writeFileSync(file, JSON.stringify(old));
  const later = await roundServer(t, { dataDir: f.dataDir });
  assert.deepEqual((await later.read(target.id)).run.source, old.source);
  assert.equal((await later.action(target.id, 'round-settle', { postBack: true })).posted, true);
  assert.equal(summaries(await later.read(from.chat.id)).length, 1);
  assert.equal((await later.action(target.id, 'round-start', { objective: '独立目标' })).source, undefined);
});

test('Git 自动合并后保留本轮发回选择，进入下一轮仍能处理，只发送一次', { timeout: 30000 }, async t => {
  const f = await roundServer(t), from = await discussion(f, '合并讨论');
  const repo = path.join(tempDir(), 'example project');
  fs.mkdirSync(repo);
  await git.git(['init', '-b', 'main'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'base.txt'), 'fictional base');
  await git.commitAll(repo, 'fixture');
  f.server.allowFolder(repo);
  const target = await f.task({ autonomy: 'auto', workspace: { type: 'folder', path: repo }, source: { spaceId: from.chat.id, messages: 1 } });
  const idle = await f.wait(target.id, s => s.run.autoMerged);
  assert.equal(idle.run.postBackPending, true);
  assert.deepEqual(summaries(await f.read(from.chat.id)), []);
  await f.api('/spaces/' + target.id, 'PATCH', { task: { autonomy: 'key' } });
  await f.action(target.id, 'round-start', { objective: '另一轮目标' });
  const body = { roundId: idle.run.id, send: true };
  assert.deepEqual(await f.action(target.id, 'round-post-back', body), { posted: true });
  await f.action(target.id, 'round-post-back', body, 400);
  assert.deepEqual(summaries(await f.read(from.chat.id)).map(m => m.taskRoundId), [idle.run.id]);
  assert.equal((await f.read(target.id)).runs[0].postBackPending, undefined);
});
