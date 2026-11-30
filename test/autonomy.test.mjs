import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { Space, runNeedsUser } from '../src/space.mjs';
import { clock } from '../src/taskrun.mjs';
import { parsePlan, parseVerdicts } from '../src/task-prompts.mjs';
import { QUOTA_WARN, quotaNearLimit } from '../src/usage.mjs';
import * as git from '../src/git.mjs';
import { apiRequest, isMemoryCall, makeSpace, MEMORY_IDLE, tempDir, testInChinese as test, until } from './helpers.mjs';
import { startServer } from '../src/app-server.mjs';
import { mockTurn, roundServer } from './fixtures/round-server.mjs';

const spec = { id: 'T1', title: '整理示例', spec: '把示例写到 sample.txt', assignee: 'Bob' };
const done = { text: '示例已整理。\n结果：完成' };
const status = (s, value) => until(() => s.run.data.status, v => v === value);
const waitTask = (s, value, id = 'T1') => until(() => s.run.data.tasks.find(t => t.id === id)?.status, v => v === value);
const waitStop = (s, type) => until(() => s.run.data.stops.find(r => r.type === type), Boolean);
const verdict = (item, result, why = '') => ({ item, result, why });
const response = value => value?.text !== undefined ? value : { text: JSON.stringify(value) };

async function fixture(t, { options = {}, tasks = [spec], acceptance = [], checks = [], worker, verify, planner, summary, decision, repo, subdir = '', prepare } = {}) {
  const root = tempDir();
  const folder = path.join(root, 'fictional project');
  fs.mkdirSync(folder);
  if (prepare) prepare(folder);
  if (repo) {
    await git.git(['init', '-b', 'main'], { cwd: folder });
    await git.git(['config', 'commit.gpgsign', 'false'], { cwd: folder });
    await git.git(['config', 'core.autocrlf', 'false'], { cwd: folder });
    fs.writeFileSync(path.join(folder, 'base.txt'), 'fixture\n');
    await git.commitAll(folder, 'fictional base');
  }
  let now = Date.now();
  t.mock.method(clock, 'now', () => ++now);
  const space = makeSpace(root, { kind: 'task', objective: '整理示例', discuss: false, clarify: false, access: 'edit',
    workspace: { type: 'folder', path: path.join(folder, subdir) }, ...options });
  t.after(async () => { space.shutdown(); await Promise.allSettled([...space.pendingOperations]); });
  space.update({ memoryAuto: false });
  const calls = { planner: [], worker: [], verify: [], summary: [], decision: [] };
  space.registry.runTurn = async (engine, opts) => {
    if (isMemoryCall(opts)) return MEMORY_IDLE;
    let stage, fn;
    if (opts.system.includes('这次任务协作的协调者')) { stage = 'planner'; fn = planner || (() => ({ tasks, acceptance, checks })); }
    else if (opts.system.includes('负责独立验证')) { stage = 'verify'; fn = verify || (() => ({ verdicts: acceptance.map(item => verdict(item, 'pass')) })); }
    else if (opts.system.includes('写一份简洁的总结')) { stage = 'summary'; fn = summary || (() => ({ text: '示例已交付。' })); }
    else if (opts.system.includes('又发来一条消息')) { stage = 'decision'; fn = decision; }
    else { stage = 'worker'; fn = worker || (o => { fs.writeFileSync(path.join(o.cwd, 'sample.txt'), 'fixture\n'); return done; }); }
    calls[stage].push({ ...opts, engine });
    return response(await fn(opts, calls[stage].length, folder));
  };
  await space.startTask();
  return { space, calls, folder, root };
}

test('edit 档直接执行确认清单，带着命令错误退回，在共享文件夹再次检查后通过', async t => {
  const cmd = 'node check.cjs', extra = 'node extra.cjs';
  const { space, calls, folder } = await fixture(t, {
    options: { checks: [cmd] }, checks: [cmd, extra, 'node ignore.cjs'],
    prepare(p) {
      fs.writeFileSync(path.join(p, 'check.cjs'), "const s = require('node:fs').readFileSync('sample.txt','utf8'); if (s !== 'fixed') { console.error('Error: missing header'); process.exitCode = 2; }");
      fs.writeFileSync(path.join(p, 'extra.cjs'), "console.log('extra fixture');");
    },
    worker(o, n) { fs.writeFileSync(path.join(o.cwd, 'sample.txt'), n === 1 ? 'draft' : 'fixed'); return done; },
  });
  await status(space, 'plan_review');
  assert.equal(space.run.data.autonomy, 'key');
  assert.deepEqual(space.run.data.proposedChecks, [extra, 'node ignore.cjs']);
  await space.runAction('approve-plan', { checks: [extra] });
  await status(space, 'done');
  const task = space.run.task('T1'), [a, b] = task.verify;
  assert.equal(task.status, 'approved');
  assert.equal(task.fixes, 1);
  assert.deepEqual(task.verify.map(v => v.passed), [false, true]);
  assert.deepEqual(a.checks.map(c => c.code), [2, 0]);
  assert.deepEqual(b.checks.map(c => c.cmd), [cmd, extra]);
  assert.deepEqual(space.toJSON().taskSettings.checks, [cmd, extra]);
  assert.deepEqual(space.data.checks, [cmd, extra]);
  assert.match(calls.worker[1].prompt, /node check.cjs[\s\S]*Error: missing header/);
  assert.ok(calls.worker.every(o => o.access === 'edit' && o.cwd === folder && !o.onApproval));
  assert.equal(calls.verify.length, 0);
  assert.equal(space.approvals.size, 0);
});

test('验证者只读、与执行者不同，看到整轮和子任务标准、改动内容、命令输出；没过携原因退回', async t => {
  const item = '标题为红色', local = '写入示例文本';
  const { space, calls } = await fixture(t, {
    acceptance: ['草案'], tasks: [{ ...spec, assignee: 'Alice', acceptance: ['草案子项'] }],
    options: { checks: ['echo fixture output'] },
    verify: (_o, n) => ({ verdicts: [verdict(item, 'pass'), verdict(local, n === 1 ? 'fail' : 'pass', n === 1 ? '示例缺少第二行' : '')] }),
  });
  await status(space, 'plan_review');
  await space.runAction('approve-plan', { acceptance: [item], tasks: [{ ...spec, assignee: 'Alice', acceptance: [local] }] });
  await status(space, 'done');
  const task = space.run.task('T1');
  assert.deepEqual(task.verify.map(v => v.passed), [false, true]);
  assert.equal(task.verify[0].memberId, 'member-b');
  assert.equal(calls.verify[0].engine, 'codex');
  assert.equal(calls.verify[0].access, 'read');
  for (const text of [spec.spec, item, local, 'sample.txt', 'fixture', 'fixture output']) assert.ok(calls.verify[0].prompt.includes(text), text);
  assert.match(calls.worker[1].prompt, /写入示例文本 — 示例缺少第二行/);
});

test('缺项、重复项、未知结果和坏 JSON 都需要人工判断；可以退回或通过', async t => {
  const items = ['文字清楚', '颜色合适'];
  assert.deepEqual(parsePlan(JSON.stringify({ tasks: [spec], acceptance: 4, checks: {} })).checks, []);
  assert.deepEqual(parsePlan(JSON.stringify({ tasks: [spec], acceptance: 4 })).acceptance, []);
  assert.equal(parseVerdicts('bad')[0].result, 'unsure');
  const rows = [verdict(items[0], '过'), verdict(items[0], 'pass'), verdict(items[1], 'maybe')];
  assert.deepEqual(parseVerdicts(JSON.stringify(rows), items).map(v => v.result), ['unsure', 'unsure']);
  const { space, calls } = await fixture(t, { acceptance: items, options: { autonomy: 'auto' },
    verify: (_o, n) => n === 1 ? { text: '格式坏了' } : { verdicts: [verdict(items[0], 'pass'), verdict('清单以外', 'pass')] } });
  await waitTask(space, 'review');
  const task = space.run.task('T1');
  assert.equal(task.verify[0].memberId, 'member-a');
  assert.ok(runNeedsUser(space.run.data));
  assert.deepEqual(task.verify[0].verdicts.map(v => v.result), ['unsure', 'unsure']);
  await space.runAction('reject-task', { taskId: task.id, feedback: '改成深色' });
  await waitTask(space, 'review');
  assert.deepEqual(task.verify[1].verdicts.map(v => v.result), ['pass', 'unsure']);
  assert.equal(task.fixes, 0);
  await space.runAction('approve-task', { taskId: task.id });
  await status(space, 'done');
  assert.equal(calls.worker.length, 2);
});

test('单成员的命令通过仍需人工判断验收标准；没有命令和标准时不建立验证记录', async t => {
  const { space, calls } = await fixture(t, { options: { autonomy: 'step', checks: ['echo single'], members: [{ id: 'member-b', engine: 'codex', name: 'Bob' }] },
    acceptance: ['显示正确'] });
  await status(space, 'plan_review');
  await space.runAction('approve-plan');
  await waitTask(space, 'review');
  assert.equal(calls.verify.length, 0);
  assert.deepEqual(space.run.task('T1').verify[0].verdicts, [verdict('显示正确', 'unsure', '没有可以验证的成员')]);
  assert.equal(space.run.task('T1').verify[0].passed, false);
  assert.equal(space.run.task('T1').manualReview, true);
  assert.match(space.run.task('T1').verify[0].checks[0].out, /single/);
  await space.runAction('round-settle');
  space.update({ task: { checks: [], autonomy: 'key' } });
  await space.runAction('round-start', { objective: '没有验收条目的示例' });
  await status(space, 'plan_review');
  await space.runAction('approve-plan', { acceptance: [] });
  await status(space, 'done');
  assert.deepEqual(space.run.task('T1').verify, []);
});

for (const autonomy of ['step', 'key', 'auto']) {
  test('单成员有一条标准、零条命令时等待人工验收 — ' + autonomy, async t => {
    const { space, calls } = await fixture(t, { options: { autonomy, members: [{ id: 'member-b', engine: 'codex', name: 'Bob' }] },
      acceptance: ['有表头'] });
    if (autonomy !== 'auto') {
      await status(space, 'plan_review');
      await space.runAction('approve-plan');
    }
    await waitTask(space, 'review');
    const task = space.run.task('T1');
    assert.deepEqual(task.verify[0].verdicts, [verdict('有表头', 'unsure', '没有可以验证的成员')]);
    assert.deepEqual(task.verify[0].checks, []);
    assert.equal(task.verify[0].passed, false);
    assert.equal(task.manualReview, true);
    assert.ok(space.listItem().needsYou);
    assert.equal(calls.summary.length + calls.verify.length, 0);
    await space.runAction('approve-task', { taskId: task.id });
    await status(space, 'done');
  });
}

const packageScript = label => JSON.stringify({ scripts: { test: 'node mark.cjs ' + label } });
const hashText = text => createHash('sha256').update(text).digest('hex');
function prepareScripts(folder) {
  fs.writeFileSync(path.join(folder, 'package.json'), packageScript('original'));
  fs.writeFileSync(path.join(folder, 'mark.cjs'), "require('node:fs').appendFileSync('checks.log', process.argv[2] + '\\n');");
}

for (const autonomy of ['step', 'key', 'auto']) {
  test('执行成员改了 package.json 时先确认，再运行已批准的脚本 — ' + autonomy, async t => {
    const cmd = 'npm test';
    const { space, folder, calls } = await fixture(t, {
      options: { autonomy, checks: autonomy === 'auto' ? [cmd] : [] }, checks: [cmd], prepare: prepareScripts,
      worker(o) { fs.writeFileSync(path.join(o.cwd, 'package.json'), packageScript('changed')); return done; },
    });
    if (autonomy !== 'auto') {
      await status(space, 'plan_review');
      await space.runAction('approve-plan', { checks: [cmd] });
    }
    const stop = await waitStop(space, 'check-defs'), task = space.run.task('T1');
    const log = path.join(folder, 'checks.log'), d = space.run.data;
    assert.equal(d.checkDefinitions['package.json'], hashText(packageScript('original')));
    assert.deepEqual(stop.files, ['package.json']);
    assert.ok(d.paused && space.listItem().needsYou);
    assert.match(space.toJSON().run.stops[0].message, /定义文件有改动/);
    assert.equal(task.status, 'verifying');
    assert.equal(task.verify.length, 0);
    assert.ok(!fs.existsSync(log));
    await assert.rejects(space.runAction('resume'), /卡片上确认/);
    assert.deepEqual(await space.runAction('check-def-diff', { taskId: task.id, file: 'package.json' }),
      { path: 'package.json', before: packageScript('original'), after: packageScript('changed') });
    await assert.rejects(space.runAction('check-def-diff', { taskId: task.id, file: '../other.txt' }), /找不到/);
    await space.runAction('resume', { type: stop.type, taskId: task.id, at: stop.at });
    if (autonomy === 'step') {
      await waitTask(space, 'review');
      await space.runAction('approve-task', { taskId: task.id });
    }
    await status(space, 'done');
    assert.equal(fs.readFileSync(log, 'utf8'), 'changed\n');
    assert.equal(d.checkDefinitions['package.json'], hashText(packageScript('changed')));
    assert.equal(task.verify[0].passed, true);
    assert.equal(calls.worker.length, 1);
    assert.deepEqual(d.stops, []);
  });
}

test('确认期间再次改动会重新暂停，后续子任务相同的内容只需确认一次', async t => {
  const { space, folder } = await fixture(t, { options: { autonomy: 'auto', checks: ['npm test'] },
    tasks: [spec, { ...spec, id: 'T2', deps: ['T1'] }, { ...spec, id: 'T3', deps: ['T2'] }], prepare: prepareScripts,
    worker(o, n) {
      fs.writeFileSync(path.join(o.cwd, 'package.json'), packageScript(['first', 'second', 'third'][n - 1]));
      return done;
    } });
  const first = await waitStop(space, 'check-defs');
  fs.writeFileSync(path.join(folder, 'package.json'), packageScript('second'));
  const approve = s => space.runAction('resume', { taskId: s.taskId, type: s.type, at: s.at });
  await approve(first);
  const second = await waitStop(space, 'check-defs');
  assert.notEqual(second.at, first.at);
  await assert.rejects(approve(first), /当前.*卡片/);
  assert.ok(!fs.existsSync(path.join(folder, 'checks.log')));
  await approve(second);
  const third = await waitStop(space, 'check-defs');
  assert.equal(third.taskId, 'T3');
  assert.equal(fs.readFileSync(path.join(folder, 'checks.log'), 'utf8'), 'second\nsecond\n');
  assert.equal(space.run.task('T2').verify[0].passed, true);
  await approve(third);
  await status(space, 'done');
  assert.equal(fs.readFileSync(path.join(folder, 'checks.log'), 'utf8'), 'second\nsecond\nthird\n');
});

test('Git 子目录中的后续副本继承了前置任务的改动，按轮次基线拦截并预览', async t => {
  const gate = Promise.withResolvers();
  t.after(gate.resolve);
  const { space, folder } = await fixture(t, { repo: true, subdir: 'app', options: { autonomy: 'step', checks: ['npm test'] },
    tasks: [spec, { ...spec, id: 'T2', deps: ['T1'] }, { ...spec, id: 'T3', deps: ['T2'] }],
    prepare(p) { fs.mkdirSync(path.join(p, 'app')); prepareScripts(path.join(p, 'app')); },
    worker: async (o, n) => {
      if (n === 1) {
        await gate.promise;
        fs.writeFileSync(path.join(o.cwd, 'package.json'), packageScript('integrated'));
      }
      fs.writeFileSync(path.join(o.cwd, String(n) + '.txt'), 'fixture');
      return done;
    } });
  await status(space, 'plan_review');
  await space.runAction('approve-plan');
  await waitTask(space, 'running');
  // 用户暂时关掉检查，在合入第一个子任务前要求后续任务恢复检查。
  space.update({ task: { checks: [] } });
  gate.resolve();
  await waitTask(space, 'review');
  space.update({ task: { checks: ['npm test'] } });
  await space.runAction('approve-task', { taskId: 'T1' });
  const stop = await waitStop(space, 'check-defs'), second = space.run.task('T2');
  assert.equal(stop.taskId, second.id);
  assert.deepEqual(stop.files, ['package.json']);
  assert.ok(second.changes.every(c => !c.path.endsWith('package.json')));
  assert.ok(!fs.existsSync(path.join(second.git.path, 'app', 'checks.log')));
  assert.deepEqual(await space.runAction('check-def-diff', { taskId: second.id, file: 'package.json' }),
    { path: 'package.json', before: packageScript('original'), after: packageScript('integrated') });
  await space.runAction('resume', { taskId: second.id, type: stop.type });
  await waitTask(space, 'review', second.id);
  await space.runAction('approve-task', { taskId: second.id });
  await waitTask(space, 'review', 'T3');
  const third = space.run.task('T3');
  assert.equal(third.verify[0].passed, true);
  assert.equal(fs.readFileSync(path.join(third.git.path, 'app', 'checks.log'), 'utf8'), 'integrated\n');
  assert.equal(fs.readFileSync(path.join(folder, 'app', 'package.json'), 'utf8'), packageScript('original'));
});

test('待确认命令到下一轮生效，沿用确认时的内容指纹', async t => {
  const gate = Promise.withResolvers();
  t.after(gate.resolve);
  const cmd = 'node next.cjs', original = "console.log('first');";
  const { space } = await fixture(t, { options: { autonomy: 'auto' }, checks: [cmd],
    prepare(p) { fs.writeFileSync(path.join(p, 'next.cjs'), original); },
    worker: async o => { await gate.promise; fs.writeFileSync(path.join(o.cwd, 'next.cjs'), "console.log('second');"); return done; } });
  await waitTask(space, 'running');
  await space.runAction('checks-confirm', { checks: [cmd] });
  assert.equal(space.run.data.checkDefinitions['next.cjs'], hashText(original));
  assert.deepEqual(space.run.data.checks, []);
  gate.resolve();
  await status(space, 'done');
  await space.runAction('round-settle');
  await space.runAction('round-start', { objective: '运行已确认的检查' });
  const stop = await waitStop(space, 'check-defs');
  assert.deepEqual(stop.files, ['next.cjs']);
  assert.equal(space.run.task('T1').verify.length, 0);
  await space.runAction('resume', { taskId: stop.taskId, type: stop.type });
  await status(space, 'done');
  assert.match(space.run.task('T1').verify[0].checks[0].out, /second/);
});

test('旧 verifying 轮次首次检查保存实际目录的指纹并继续', async t => {
  const { space, root, folder } = await fixture(t, { options: { autonomy: 'step', checks: ['npm test'] }, prepare: prepareScripts });
  await status(space, 'plan_review');
  space.shutdown();
  const old = space.store.loadAll()[0];
  old.runs[0].status = 'executing';
  old.runs[0].tasks[0].status = 'verifying';
  delete old.runs[0].checkDefinitions;
  fs.writeFileSync(path.join(folder, 'package.json'), packageScript('legacy'));
  const restored = new Space(old, { registry: space.registry, store: space.store, dataDir: path.join(root, 'data') });
  t.after(async () => { restored.shutdown(); await Promise.allSettled([...restored.pendingOperations]); });
  await restored.runAction('resume');
  await waitTask(restored, 'review');
  assert.deepEqual(restored.run.data.stops, []);
  assert.equal(restored.store.loadAll()[0].runs[0].checkDefinitions['package.json'], hashText(packageScript('legacy')));
  assert.equal(fs.readFileSync(path.join(folder, 'checks.log'), 'utf8'), 'legacy\n');
});

test('改计划时随计划确认的新命令在下一次派活前记录指纹', async t => {
  const command = 'node ./rule.cjs', before = "console.log('initial');";
  const { space } = await fixture(t, { options: { autonomy: 'step' },
    prepare(p) { fs.writeFileSync(path.join(p, 'rule.cjs'), before); },
    decision: () => ({ text: JSON.stringify({ type: 'change', tasks: [{ ...spec, spec: '更新样例目录' }], checks: [command] }) }),
    worker(o, n) { if (n === 2) fs.writeFileSync(path.join(o.cwd, 'rule.cjs'), "console.log('updated');"); return done; } });
  await status(space, 'plan_review');
  await space.runAction('approve-plan');
  await waitTask(space, 'review');
  space.userMessage('更新目录后运行规则检查');
  await until(() => space.run.data.hold, Boolean);
  await space.runAction('confirm-plan', { checks: [command] });
  const stop = await waitStop(space, 'check-defs');
  assert.deepEqual(stop.files, ['rule.cjs']);
  assert.equal(space.run.data.checkDefinitions['rule.cjs'], hashText(before));
  await space.runAction('resume', { taskId: stop.taskId, type: stop.type });
  await waitTask(space, 'review');
  assert.match(space.run.task('T1').verify[0].checks[0].out, /updated/);
});

for (const lang of ['zh-CN', 'en-US']) {
  test('命令定义暂停通过 HTTP 生成一次系统通知，凭据配置只列文件名 — ' + lang, async t => {
    const folder = tempDir(), notes = [];
    fs.writeFileSync(path.join(folder, '.npmrc'), '# fictional fixture\n');
    const server = await roundServer(t, {
      hooks: { locales: () => [lang], notify: note => notes.push(note.body) },
      turn(engine, opts) {
        if (opts.access !== 'read') fs.writeFileSync(path.join(opts.cwd, '.npmrc'), '# changed fixture\n');
        return mockTurn(engine, opts);
      },
    });
    server.server.allowFolder(folder);
    const { id } = await server.task({ autonomy: 'auto', clarify: false, checks: ['echo fixture'], workspace: { type: 'folder', path: folder } });
    const message = lang === 'en-US' ? /Check definitions changed for T1/ : /T1 的检查命令定义文件有改动/;
    await until(() => notes, list => list.some(s => message.test(s)));
    const { run } = await server.read(id), stop = run.stops[0];
    assert.deepEqual(stop.files, ['.npmrc']);
    assert.deepEqual(stop.diffFiles, []);
    assert.equal(stop.type, 'check-defs');
    assert.equal(stop.hashes, undefined);
    assert.deepEqual(await server.action(id, 'check-def-diff', { roundId: run.id, taskId: stop.taskId, file: '.npmrc' }), { path: '.npmrc' });
    await server.action(id, 'resume', { roundId: run.id, taskId: stop.taskId, type: stop.type, at: stop.at });
    await server.wait(id, s => s.run.status === 'done');
    assert.equal(notes.filter(s => message.test(s)).length, 1);
  });
}

test('三次自动修复仍没过就暂停，未开始下一子任务；补充说明后清零并继续', async t => {
  const items = ['甲项', '乙项', '丙项', '丁项'];
  const { space, calls } = await fixture(t, { acceptance: items, tasks: [spec, { ...spec, id: 'T2', deps: ['T1'] }],
    verify: (_o, n) => ({ verdicts: items.map((s, i) => verdict(s, i === n - 1 ? 'fail' : 'pass', '示例原因')) }) });
  await status(space, 'plan_review');
  await space.runAction('approve-plan');
  const stop = await waitStop(space, 'fix-limit');
  const task = space.run.task('T1');
  assert.equal(stop.limit, 3);
  assert.equal(task.fixes, 3);
  assert.equal(task.verify.length, 4);
  assert.equal(space.run.task('T2').attempts.length, 0);
  assert.ok(space.listItem().needsYou);
  assert.match(space.toJSON().run.stops[0].message, /3 次/);
  await space.runAction('resume', { taskId: 'T1', feedback: '参考新的示例' });
  await status(space, 'done');
  assert.equal(task.fixes, 0);
  assert.match(calls.worker[4].prompt, /参考新的示例/);
});

test('同一验收项连续两次失败暂停；改派、改说明与手动退回分别重新计数', async t => {
  const item = '包含署名';
  let fail = true;
  const { space, calls } = await fixture(t, { acceptance: [item], options: { autonomy: 'step' },
    verify: () => ({ verdicts: [verdict(item, fail ? 'fail' : 'pass', '缺名字')] }),
    decision: () => ({ text: '```json\n' + JSON.stringify({ type: 'change', tasks: [{ ...spec, spec: '把署名写到第二行', assignee: 'Alice' }] }) + '\n```' }),
  });
  await status(space, 'plan_review');
  await space.runAction('approve-plan');
  const task = space.run.task('T1');
  assert.equal((await waitStop(space, 'same-failure')).detail, item);
  assert.equal(task.fixes, 1);
  await space.runAction('reassign', { taskId: 'T1', memberId: 'member-a' });
  await waitStop(space, 'same-failure');
  assert.equal(task.verify.length, 4);
  assert.equal(task.verify[2].memberId, 'member-b');
  space.userMessage('署名放在第二行');
  await until(() => space.run.data.hold, Boolean);
  assert.equal(task.fixes, 0);
  await space.runAction('confirm-plan');
  await waitStop(space, 'same-failure');
  assert.equal(task.verify.length, 6);
  fail = false;
  await space.runAction('resume', { taskId: 'T1' });
  await waitTask(space, 'review');
  await space.runAction('reject-task', { taskId: 'T1', feedback: '再检查一次' });
  await waitTask(space, 'review');
  assert.equal(task.verifySince, 7);
  assert.equal(task.fixes, 0);
  assert.equal(calls.worker.length, 8);
});

test('同一命令的错误连续两次暂停，跳过后继续，检查次数上限可设为零', async t => {
  const { space } = await fixture(t, { options: { checks: ['node fail.cjs'] }, tasks: [spec, { ...spec, id: 'T2', deps: ['T1'] }],
    prepare: p => fs.writeFileSync(path.join(p, 'fail.cjs'), "console.error('Error: row ' + process.pid); process.exitCode = 1;") });
  await status(space, 'plan_review');
  await space.runAction('approve-plan');
  assert.equal((await waitStop(space, 'same-failure')).detail, 'node fail.cjs');
  assert.equal(space.run.task('T1').verify.length, 2);
  space.update({ task: { maxFixes: 0 } });
  await space.runAction('skip-task', { taskId: 'T1' });
  assert.equal((await waitStop(space, 'fix-limit')).taskId, 'T2');
  assert.equal(space.run.task('T2').fixes, 0);
});

test('执行者提问或明确报告做不了时停止派活，可以回答、改派或跳过', async t => {
  const { space } = await fixture(t, { options: { autonomy: 'auto' }, tasks: [spec, { ...spec, id: 'T2' }],
    worker: (_o, n) => n === 1 ? { text: '结果：需要确认：示例给谁看？' } : n === 2 ? { text: '结果：失败：缺少样例' } : done });
  const first = await waitStop(space, 'blocked');
  assert.match(first.detail, /给谁看/);
  assert.equal(space.run.task('T2').attempts.length, 0);
  await space.runAction('answer', { taskId: 'T1', answer: '给团队看' });
  assert.match((await waitStop(space, 'blocked')).detail, /缺少样例/);
  await space.runAction('skip-task', { taskId: 'T1' });
  await status(space, 'done');
  assert.equal(space.run.task('T2').status, 'approved');
});

test('额度提醒用同一阈值，过期不拦，每轮每人只停一次并跨重开保留', async t => {
  const usage = { quota: { usedPct: QUOTA_WARN, resetsAt: Date.now() + 600_000 } };
  assert.ok(quotaNearLimit(usage));
  assert.ok(!quotaNearLimit(usage, usage.quota.resetsAt));
  assert.ok(!quotaNearLimit({ quota: { usedPct: QUOTA_WARN - 1 } }));
  const { space, root, calls } = await fixture(t, { options: { autonomy: 'auto' }, planner: () => ({ text: JSON.stringify({ tasks: [spec, { ...spec, id: 'T2' }] }), usage }),
    worker: () => ({ ...done, usage }) });
  assert.equal((await waitStop(space, 'quota')).memberId, 'member-a');
  await space.runAction('resume');
  assert.equal((await waitStop(space, 'quota')).memberId, 'member-b');
  space.shutdown();
  const reopened = new Space(space.store.loadAll()[0], { registry: space.registry, store: space.store, dataDir: path.join(root, 'data') });
  t.after(async () => { reopened.shutdown(); await Promise.allSettled([...reopened.pendingOperations]); });
  await reopened.runAction('resume');
  await status(reopened, 'done');
  assert.deepEqual(reopened.run.data.quotaWarned, ['member-a', 'member-b']);
  await reopened.runAction('round-settle');
  await reopened.runAction('round-start', { objective: '第二轮额度示例' });
  assert.equal((await waitStop(reopened, 'quota')).memberId, 'member-a');
  await reopened.runAction('resume', { feedback: '第二轮先做导出的示例' });
  assert.equal((await waitStop(reopened, 'quota')).memberId, 'member-b');
  assert.match(calls.planner.at(-1).prompt, /第二轮先做导出的示例/);
  await reopened.runAction('resume');
  await status(reopened, 'done');
});

for (const autonomy of ['auto', 'key', 'step']) {
  test(`Git 三档 ${autonomy}：确认方案、审查、总结与合并`, async t => {
    const { space, folder, calls } = await fixture(t, { repo: true, options: { autonomy, checks: ['node check.cjs'] },
      prepare: p => fs.writeFileSync(path.join(p, 'check.cjs'), "console.log(process.cwd()); if (!require('node:fs').existsSync('sample.txt')) process.exitCode = 1;"),
      acceptance: ['有样例文件'] });
    if (autonomy !== 'auto') {
      await status(space, 'plan_review');
      assert.equal(calls.worker.length, 0);
      await space.runAction('approve-plan');
    }
    if (autonomy === 'step') {
      await waitTask(space, 'review');
      assert.equal(calls.summary.length, 0);
      await space.runAction('approve-task', { taskId: 'T1' });
    }
    await status(space, 'done');
    const d = space.run.data, task = space.run.task('T1');
    // 检查命令打印的 process.cwd() 和 task.git.path 可能是同一目录的不同写法：
    // macOS 的 /var/folders 是 /private/var/folders 的链接，Windows 可能给 8.3 短名（RUNNER~1），
    // 所以两边都取真实路径再比。
    const real = p => fs.realpathSync.native(p);
    assert.equal(real(task.verify[0].checks[0].out.trim()), real(task.git.path));
    assert.equal(calls.verify[0].cwd, task.git.path);
    assert.equal(calls.summary.length, 1);
    if (autonomy !== 'auto') {
      assert.ok(runNeedsUser(d));
      assert.equal(d.merged, null);
      assert.ok(!fs.existsSync(path.join(folder, 'sample.txt')));
      await space.runAction('round-settle', { settle: 'merged' });
    } else await until(() => d.closed, Boolean);
    assert.equal(d.settle, 'merged');
    assert.equal(d.merged.branch, 'main');
    assert.equal(fs.readFileSync(path.join(folder, 'sample.txt'), 'utf8'), 'fixture\n');
    assert.ok(!space.listItem().needsYou && !space.listItem().running);
    assert.equal(space.data.runs.length, 1);
  });
}

test('全自动挂起新命令，确认后留给下轮；未处理时保留总结和集成分支', async t => {
  const old = 'echo known', fresh = 'node pending.cjs';
  const { space, folder } = await fixture(t, { repo: true, options: { autonomy: 'auto', checks: [old] }, checks: [old, fresh, 'node declined.cjs'],
    prepare: p => fs.writeFileSync(path.join(p, 'pending.cjs'), "console.log('confirmed later');") });
  await status(space, 'done');
  const first = space.run.data;
  assert.ok(runNeedsUser(first) && !first.closed && !first.merged);
  assert.deepEqual(first.pendingChecks, [fresh, 'node declined.cjs']);
  assert.deepEqual(first.tasks[0].verify[0].checks.map(c => c.cmd), [old]);
  assert.deepEqual(space.data.checks, [old]);
  await assert.rejects(space.runAction('round-settle'), /检查命令/);
  await space.runAction('checks-confirm', { checks: [fresh] });
  await until(() => first.closed, Boolean);
  assert.equal(first.settle, 'merged');
  assert.deepEqual(first.checks, [old]);
  assert.deepEqual(space.data.checks, [old, fresh]);
  space.update({ task: { autonomy: 'step', maxFixes: 1 } });
  await space.runAction('round-start', { objective: '第二个示例' });
  await status(space, 'plan_review');
  await space.runAction('approve-plan', { checks: [] });
  await waitTask(space, 'review');
  const next = space.run.task('T1').verify[0];
  assert.deepEqual(next.checks.map(c => c.cmd), [old, fresh]);
  assert.match(next.checks[1].out, /confirmed later/);
  assert.equal(first.maxFixes, 3);
  assert.equal(space.run.data.maxFixes, 1);
  assert.equal(first.autonomy, 'auto');
  assert.equal(space.run.data.autonomy, 'step');
  assert.ok(fs.existsSync(path.join(folder, 'sample.txt')));
});

test('全自动执行中提前确认新命令，也不会加入本轮的检查清单', async t => {
  const gate = Promise.withResolvers();
  t.after(gate.resolve);
  const { space } = await fixture(t, { options: { autonomy: 'auto', checks: ['echo known'] }, checks: ['echo proposed'],
    worker: async () => { await gate.promise; return done; } });
  await waitTask(space, 'running');
  assert.ok(space.listItem().needsYou);
  await space.runAction('checks-confirm');
  space.update({ task: { checks: space.toJSON().taskSettings.checks, maxParallel: 2 } });
  space.update({ task: { checks: [...space.toJSON().taskSettings.checks, 'echo manual'] } });
  gate.resolve();
  await status(space, 'done');
  assert.deepEqual(space.run.task('T1').verify[0].checks.map(c => c.cmd), ['echo known', 'echo manual']);
  assert.deepEqual(space.toJSON().taskSettings.checks, ['echo known', 'echo proposed', 'echo manual']);
});

for (const conflict of [false, true]) {
  test(`自动合并遇到${conflict ? '内容冲突' : '未提交的改动'}会停，保留项目与分支`, async t => {
    const { space, folder } = await fixture(t, { repo: true, options: { autonomy: 'auto' },
      worker(o) { fs.writeFileSync(path.join(o.cwd, 'base.txt'), 'task version\n'); return done; },
      summary: async (_o, _n, repo) => {
        fs.writeFileSync(path.join(repo, 'base.txt'), 'user version\n');
        if (conflict) await git.commitAll(repo, 'fictional competing edit');
        return { text: '已写总结' };
      } });
    const stop = await waitStop(space, 'merge');
    assert.match(stop.detail, conflict ? /合并冲突/ : /没提交/);
    const d = space.run.data;
    assert.ok(!d.closed && !d.merged && runNeedsUser(d));
    assert.equal(fs.readFileSync(path.join(folder, 'base.txt'), 'utf8'), 'user version\n');
    assert.equal(fs.readFileSync(path.join(d.git.intPath, 'base.txt'), 'utf8'), 'task version\n');
    if (conflict) {
      await space.runAction('round-settle', { settle: 'kept' });
      assert.equal(d.settle, 'kept');
    } else {
      await git.git(['restore', '--', 'base.txt'], { cwd: folder });
      await space.runAction('resume');
      assert.equal(d.settle, 'merged');
    }
    assert.ok(d.closed);
  });
}

test('合并到集成分支发生冲突时重新验证，冲突重做不增加修复次数', async t => {
  const b = { ...spec, id: 'T2', assignee: 'Alice' };
  let t2Checks = 0;
  const { space } = await fixture(t, { repo: true, tasks: [spec, b], acceptance: ['包含示例'], options: { autonomy: 'step', maxParallel: 1 },
    worker(o) { fs.writeFileSync(path.join(o.cwd, 'base.txt'), (o.prompt.includes('# 合并冲突') ? 'both' : o.system.includes('子任务 T1') ? 'first' : 'second') + '\n'); return done; },
    verify(o) { return { verdicts: [verdict('包含示例', o.prompt.includes('子任务 T2') && !t2Checks++ ? 'fail' : 'pass', '示例缺失')] }; } });
  await status(space, 'plan_review');
  await space.runAction('approve-plan');
  await waitTask(space, 'review', 'T2');
  const second = space.run.task('T2');
  assert.equal(second.fixes, 1);
  await space.runAction('approve-task', { taskId: 'T1' });
  const merge = await space.runAction('approve-task', { taskId: 'T2' });
  assert.ok(merge.conflict);
  await waitTask(space, 'review', 'T2');
  assert.deepEqual(second.attempts.at(-1).conflict, ['base.txt']);
  assert.equal(second.fixes, 1);
  assert.deepEqual(second.verify.map(v => v.passed), [false, true, true]);
  assert.ok(!space.run.data.stops.length);
  await space.runAction('approve-task', { taskId: 'T2' });
  await status(space, 'done');
});

test('旧数据按 autoApprove 换算，旧的自动确认不会变成自动合并', async t => {
  const { space, root } = await fixture(t);
  await status(space, 'plan_review');
  for (const on of [true, false]) {
    const data = structuredClone(space.data), r = data.runs[0];
    for (const key of ['autonomy', 'checks', 'maxFixes', 'acceptance', 'stops', 'quotaWarned']) delete r[key];
    r.autoApprove = on; r.planConfirm = 'auto';
    r.status = 'clarifying';
    r.clarify = { questions: [], askedAt: 1, deadline: 2 };
    const restored = new Space(data, { registry: space.registry, store: space.store, dataDir: path.join(root, 'data') });
    t.after(() => restored.shutdown());
    assert.equal(restored.run.data.autonomy, on ? 'key' : 'step');
    assert.equal(restored.run.data.clarify.deadline, undefined);
    assert.equal(restored.run.clarifyTimer, null);
    assert.deepEqual(restored.toJSON().taskSettings.checks, []);
    assert.equal(restored.run.data.maxFixes, 3);
  }
});

test('验证中的轮次重开后只重新验证，不重复执行已完成的工作', async t => {
  let awaitVerifier = true;
  const { space, calls, root } = await fixture(t, { options: { autonomy: 'auto' }, acceptance: ['样例存在'],
    verify: o => awaitVerifier ? new Promise((_resolve, reject) => o.signal.addEventListener('abort', () => reject(new Error('fixture abort')))) : { verdicts: [verdict('样例存在', 'pass')] } });
  await until(() => calls.verify.length, Boolean);
  space.shutdown();
  await Promise.allSettled([...space.pendingOperations]);
  awaitVerifier = false;
  const restored = new Space(space.store.loadAll()[0], { registry: space.registry, store: space.store, dataDir: path.join(root, 'data') });
  t.after(() => restored.shutdown());
  assert.ok(restored.run.data.paused);
  await restored.runAction('resume');
  await status(restored, 'done');
  assert.equal(calls.worker.length, 1);
  assert.equal(calls.verify.length, 2);
  assert.equal(restored.run.task('T1').verify.length, 1);
});

test('验证进行中改了检查清单，必须按新清单验证才能通过', async t => {
  const gate = Promise.withResolvers(), item = '示例存在';
  t.after(gate.resolve);
  const { space, calls } = await fixture(t, { acceptance: [item], options: { autonomy: 'auto' },
    verify: async (_o, n) => {
      if (n === 1) await gate.promise;
      return { verdicts: [verdict(item, 'pass')] };
    } });
  await until(() => calls.verify.length, Boolean);
  space.update({ task: { checks: ['echo updated'] } });
  gate.resolve();
  await status(space, 'done');
  const task = space.run.task('T1');
  assert.equal(calls.worker.length, 1);
  assert.equal(calls.verify.length, 2);
  assert.deepEqual(task.verify.map(v => v.checks.map(c => c.cmd)), [['echo updated']]);
  assert.equal(task.fixes, 0);
});

test('确认改过的计划时可单独编辑子任务标准，审查中的任务会重验', async t => {
  const before = '有表头', after = '表头写明日期';
  const { space, calls } = await fixture(t, { options: { autonomy: 'step' }, tasks: [{ ...spec, acceptance: [before] }],
    verify: o => ({ verdicts: [verdict(o.prompt.includes(after) ? after : before, 'pass')] }),
    decision: () => ({ text: '```json\n' + JSON.stringify({ type: 'change', tasks: [{ ...spec, title: '整理日期示例' }] }) + '\n```' }) });
  await status(space, 'plan_review');
  await space.runAction('approve-plan');
  await waitTask(space, 'review');
  space.userMessage('把子任务的标题改为整理日期示例');
  await until(() => space.run.data.hold, Boolean);
  await space.runAction('confirm-plan', { taskAcceptance: { T1: [after] } });
  await waitTask(space, 'review');
  assert.equal(calls.worker.length, 1);
  assert.deepEqual(space.run.task('T1').verify.map(v => v.verdicts[0].item), [before, after]);
  await space.runAction('approve-task', { taskId: 'T1' });
  await status(space, 'done');
});

test('全自动 Git 轮的子任务都被跳过时给出无法合并的原因', async t => {
  const { space } = await fixture(t, { repo: true, options: { autonomy: 'auto' }, worker: () => ({ text: '结果：需要确认：选择一个示例？' }) });
  await waitStop(space, 'blocked');
  await space.runAction('skip-task', { taskId: 'T1' });
  assert.match((await waitStop(space, 'merge')).detail, /没有通过审查的子任务/);
  assert.ok(runNeedsUser(space.run.data));
  await space.runAction('round-settle', { settle: 'kept' });
  assert.equal(space.run.data.settle, 'kept');
});

test('重开已写好总结的全自动 Git 轮会完成原来的合并', async t => {
  const { space, root, folder, calls } = await fixture(t, { repo: true });
  await status(space, 'plan_review');
  await space.runAction('approve-plan');
  await status(space, 'done');
  space.shutdown();
  const data = space.store.loadAll()[0];
  // 模拟全自动轮已保存总结、尚未执行合并时的磁盘记录。
  data.runs[0].autonomy = 'auto';
  const reopened = new Space(data, { registry: space.registry, store: space.store, dataDir: path.join(root, 'data') });
  t.after(async () => { reopened.shutdown(); await Promise.allSettled([...reopened.pendingOperations]); });
  await until(() => reopened.run.data.closed, Boolean);
  assert.ok(reopened.run.data.autoMerged);
  assert.equal(reopened.run.data.settle, 'merged');
  assert.equal(calls.worker.length, 1);
  assert.equal(calls.summary.length, 1);
  assert.ok(fs.existsSync(path.join(folder, 'sample.txt')));
});

for (const lang of ['zh-CN', 'en-US']) {
  test(`通过 HTTP 同时收到待确认命令、不能判断、暂停与合并通知（${lang}）`, async t => {
    const zh = lang === 'zh-CN', notes = [];
    const folder = tempDir();
    await git.git(['init', '-b', 'main'], { cwd: folder });
    fs.writeFileSync(path.join(folder, 'fixture.txt'), 'example');
    await git.commitAll(folder, 'fixture');
    const server = await startServer({ port: 0, dataDir: tempDir(), mock: true, hooks: { locales: () => [lang], notify: n => notes.push(n.body) } });
    t.after(() => server.close());
    server.allowFolder(folder);
    const item = 'fixture criterion';
    let result = 'fail';
    server.registry.runTurn = async (_engine, o) => {
      if (isMemoryCall(o)) return MEMORY_IDLE;
      if (/这次任务协作的协调者|coordinator for this task run/.test(o.system)) return response({ tasks: [spec], acceptance: [item], checks: ['echo later'] });
      if (/负责独立验证|independent verifier/.test(o.system)) return response({ verdicts: [verdict(item, result, 'fixture reason')] });
      return done;
    };
    const call = async (url, body) => {
      const res = await apiRequest(server, url, body ? 'POST' : 'GET', body);
      assert.ok(res.ok, await res.clone().text());
      return res.json();
    };
    const input = { kind: 'task', objective: 'sample objective', discuss: false, clarify: false, autonomy: 'auto',
      members: [{ name: 'Alice', engine: 'codex' }, { name: 'Bob', engine: 'gemini' }], workspace: { type: 'folder', path: folder } };
    const sp = await call('/api/spaces', input), url = '/api/spaces/' + sp.id;
    const note = pattern => until(() => notes, list => list.some(s => pattern.test(s)));
    assert.equal((await call('/api/app')).quotaWarn, QUOTA_WARN);
    await note(zh ? /有新检查命令/ : /New check commands/);
    await note(zh ? /连续两次.*fixture criterion/ : /consecutive.*fixture criterion/);
    const taskId = 'T1';
    result = 'unsure';
    await call(url + '/run/resume', { taskId });
    await note(zh ? /没法判断.*fixture criterion/ : /needs your judgment.*fixture criterion/);
    await call(url + '/run/approve-task', { taskId });
    await until(() => call(url), s => s.run.status === 'done');
    await call(url + '/run/checks-confirm', { checks: [] });
    await note(zh ? /自动合并到 main/ : /automatically merged into main/);
    result = 'pass';
    const key = await call('/api/spaces', { ...input, autonomy: 'key' });
    const second = '/api/spaces/' + key.id;
    await until(() => call(second), s => s.run.status === 'plan_review');
    await call(second + '/run/approve-plan', { checks: [] });
    await note(zh ? /等你合并/ : /ready to merge/);
  });
}
