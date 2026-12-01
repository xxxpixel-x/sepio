import { isMemoryCall, MEMORY_IDLE } from './helpers.mjs';
import { testInChinese as test } from './helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { recompressImport } from '../src/imports.mjs';
import { startServer } from '../src/app-server.mjs';
import { Workspace } from '../src/workspace.mjs';
import { apiRequest, makeSpace, tempDir, until, beginTask } from './helpers.mjs';

for (const shared of [true, false]) {
  test('full managed-space lifecycle cleans all internal files with ' + (shared ? 'a shared' : 'an exclusive') + ' workspace', async t => {
    const root = tempDir(), owner = makeSpace(root, { maxTurns: 1, access: 'run' });
    owner.data.memoryAuto = false;
    owner.registry.runTurn = async (_engine, opts) => {
      if (isMemoryCall(opts)) return MEMORY_IDLE;
      if (opts.system.includes('这次任务协作的协调者')) return { text: JSON.stringify({ tasks: [{ id: 'T1', title: '整理', assignee: 'Alice', spec: '整理文件' }] }) };
      if (opts.system.includes('请你审阅计划')) return { text: '[同意]' };
      return { text: '已整理。\n结果：完成' };
    };
    const photo = owner.attachments.stage({ name: 'sample.png', data: 'iVBORw0KGgo=' });
    const msg = await owner.userMessage('整理文件', [photo.id]);
    await until(() => owner.running, busy => !busy);
    assert.ok(owner.data.messages.some(m => m.kind === 'ai' && !m.streaming));
    assert.ok(fs.existsSync(owner.attachments.pathOf(photo)));
    owner.writeFile('共享文档.md', 'shared project');
    assert.ok(owner.ws.historyList().length);
    assert.ok(fs.readdirSync(owner.ws.blobsDir).length);
    await owner.organizeMemory({ manual: true });
    assert.ok(owner.memory.lastSeq >= msg.seq);
    assert.ok(owner.memory.logs().length);
    assert.match(owner.memory.readMessage(msg.seq), /整理文件/);
    await beginTask(owner, { objective: '整理项目', discuss: false, autoApprove: true });
    await until(() => owner.run.data.status, s => s === 'plan_review');
    await owner.runAction('approve-plan');
    await until(() => owner.run.data.status, s => s === 'done');
    assert.ok(owner.memory.entries().some(e => e.type === 'result'));
    // 托管空间直接执行；在真实轮次目录中也放入曾经中断的工作副本留下的历史文件。
    new Workspace(owner.workspacePath, path.join(owner.run.dir, 'T1-scratch-history.json'));
    owner.shutdown();
    if (shared) {
      const other = makeSpace(root, { workspace: { type: 'folder', path: owner.workspacePath } });
      other.data.kind = 'task';
      other.data.workspace.managedSpaceId = owner.id;
      other.shutdown();
    }
    for (const name of ['messages.jsonl.bak', 'history.json.bak', 'history.jsonl.corrupt.17', 'history.jsonl.tmp-old',
      'messages.jsonl.bak.123.1.tmp', 'orphan.tmp']) fs.writeFileSync(path.join(owner.dir, name), 'fixture');
    for (const suffix of ['.corrupt.17', '.bak.123.1.tmp']) fs.writeFileSync(owner.store.file(owner.id) + suffix, 'fixture');
    const server = await startServer({ port: 0, mock: true, dataDir: path.dirname(owner.store.dir) });
    t.after(() => server.close());
    const res = await apiRequest(server, '/api/spaces/' + owner.id, 'DELETE');
    assert.equal(res.status, 200, await res.text());
    assert.deepEqual(fs.readdirSync(owner.store.dir).filter(n => n.startsWith(owner.id + '.json')), []);
    if (shared) {
      assert.deepEqual(fs.readdirSync(owner.dir), ['files']);
      assert.equal(fs.readFileSync(path.join(owner.workspacePath, '共享文档.md'), 'utf8'), 'shared project');
    } else assert.equal(fs.existsSync(owner.dir), false);
  });
}

for (const relation of ['subdirectory', 'ancestor', 'directory link']) {
  test(`deleting a managed space preserves another space using its ${relation}`, async (t) => {
    const root = tempDir(t);
    const owner = makeSpace(root);
    const sub = path.join(owner.workspacePath, 'sub');
    owner.writeFile('sub/keep.txt', 'keep');
    let folder = sub;
    if (relation === 'ancestor') folder = path.dirname(owner.workspacePath);
    if (relation === 'directory link') {
      folder = path.join(tempDir(t), 'alias');
      fs.symlinkSync(sub, folder, process.platform === 'win32' ? 'junction' : 'dir');
    }
    // Older versions granted these folders. Even a space now skipped on load owns its files.
    const other = makeSpace(root, { workspace: { type: 'folder', path: folder } });
    other.writeFile('reader.txt', 'reader file');
    const server = await startServer({ port: 0, dataDir: path.join(root, 'data'), mock: true });
    t.after(() => server.close());
    assert.throws(() => server.allowFolder(folder), { status: 403 });
    const response = await apiRequest(server, '/api/spaces/' + owner.id, 'DELETE');
    assert.equal(response.status, 200);
    assert.equal(fs.readFileSync(path.join(sub, 'keep.txt'), 'utf8'), 'keep');
    assert.equal(fs.readFileSync(path.join(folder, 'reader.txt'), 'utf8'), 'reader file');
    assert.equal(fs.existsSync(path.join(owner.dir, 'history.json')), relation === 'ancestor');
    assert.ok(fs.existsSync(other.store.file(other.id)));
  });
}

test('legacy cleanup rejects malformed IDs, mismatched records and redirected directories before removal', async t => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'data');
  const spaces = path.join(dataDir, 'spaces');
  fs.mkdirSync(spaces, { recursive: true });
  const ids = ['', '.', '..', '../other', null, 12345678, ['valid-id']];
  const record = (name, data) => fs.writeFileSync(path.join(spaces, name + '.json'), JSON.stringify(data));
  for (const [i, id] of ids.entries()) {
    record('bad-space-' + i, { id });
    const valid = 'bad-runs-' + i;
    record(valid, { id: valid, runs: [{ id: 'valid-run' }, { id }] });
  }
  record('mismatch', { id: 'another-space' });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  for (const name of ['linked-space', 'linked-runs', 'linked-run', 'linked-worktree']) {
    const run = path.join(spaces, name, 'runs', 'valid-run');
    const linked = { 'linked-space': path.join(spaces, name), 'linked-runs': path.dirname(run),
      'linked-run': run, 'linked-worktree': path.join(run, 'integration') }[name];
    fs.mkdirSync(path.dirname(linked), { recursive: true });
    fs.symlinkSync(outside, linked, linkType);
    record(name, { id: name, runs: [{ id: 'valid-run', mode: 'git', git: { intPath: path.join(run, 'integration') }, tasks: [] }] });
  }
  const remove = t.mock.method(fs.promises, 'rm', async () => {});
  const warn = t.mock.method(console, 'warn', () => {});
  const server = await startServer({ port: 0, dataDir, mock: true });
  t.after(() => server.close());
  assert.equal(remove.mock.callCount(), 0);
  assert.equal(warn.mock.callCount(), ids.length * 2 + 5);
  assert.equal(fs.readdirSync(spaces).filter(name => name.endsWith('.json')).length, warn.mock.callCount());
});

test('startup backs up unreferenced siblings at each level of a shared managed folder', async (t) => {
  const root = tempDir(t);
  const owner = makeSpace(root);
  const sub = path.join(owner.workspacePath, 'sub');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'keep.txt'), 'keep');
  owner.writeFile('sibling.txt', 'move me');
  makeSpace(root, { workspace: { type: 'folder', path: sub } });
  delete owner.data.kind;
  owner.save();
  const server = await startServer({ port: 0, dataDir: path.join(root, 'data'), mock: true });
  t.after(() => server.close());
  assert.equal(fs.existsSync(owner.store.file(owner.id)), false);
  assert.equal(fs.readFileSync(path.join(sub, 'keep.txt'), 'utf8'), 'keep');
  const { legacyBackupDir } = await (await apiRequest(server, '/api/app')).json();
  assert.equal(fs.readFileSync(path.join(legacyBackupDir, owner.id, 'files', 'sibling.txt'), 'utf8'), 'move me');
  assert.ok(fs.existsSync(path.join(legacyBackupDir, owner.id, 'history.json')));
  assert.ok(!fs.existsSync(path.join(owner.workspacePath, 'sibling.txt')));
  assert.ok(!fs.existsSync(path.join(legacyBackupDir, owner.id, 'files', 'sub')));
});

test('a current task opens the same managed project after its legacy owner is backed up', async t => {
  const root = tempDir(), owner = makeSpace(root);
  owner.writeFile('shared.txt', 'shared project');
  const task = makeSpace(root, { workspace: { type: 'folder', path: owner.workspacePath } });
  task.data.kind = 'task';
  task.data.workspace.managedSpaceId = owner.id;
  task.save();
  delete owner.data.kind;
  owner.save();
  const server = await startServer({ port: 0, dataDir: path.join(root, 'data'), mock: true });
  t.after(() => server.close());
  const info = await (await apiRequest(server, '/api/app')).json();
  assert.equal(info.backedUpLegacy, 1);
  assert.ok(fs.existsSync(path.join(info.legacyBackupDir, owner.id + '.json')));
  assert.ok(!fs.existsSync(path.join(info.legacyBackupDir, owner.id, 'files')));
  const current = await (await apiRequest(server, '/api/spaces/' + task.id)).json();
  assert.equal(current.kind, 'task');
  assert.equal(current.workspacePath, owner.workspacePath);
  const file = await apiRequest(server, '/api/spaces/' + task.id + '/file?path=shared.txt');
  assert.equal((await file.json()).content, 'shared project');
});

test('a stored workspace reached through a link in a legacy space keeps the link in place', async t => {
  const root = tempDir(), owner = makeSpace(root);
  const external = path.join(root, 'external'), link = path.join(owner.dir, 'linked-project');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, 'keep.txt'), 'external fixture');
  fs.symlinkSync(external, link, process.platform === 'win32' ? 'junction' : 'dir');
  makeSpace(root, { workspace: { type: 'folder', path: link } });
  delete owner.data.kind;
  owner.save();
  const server = await startServer({ port: 0, dataDir: path.join(root, 'data'), mock: true });
  t.after(() => server.close());
  const info = await (await apiRequest(server, '/api/app')).json();
  assert.equal(info.backedUpLegacy, 1);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(link, 'keep.txt'), 'utf8'), 'external fixture');
  assert.ok(fs.existsSync(path.join(info.legacyBackupDir, owner.id, 'files')));
});

test('each startup reserves a fresh backup even with the same timestamp and record names', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 2, 3, 4, 5) });
  const dataDir = tempDir(), spaces = path.join(dataDir, 'spaces');
  fs.mkdirSync(spaces);
  const backups = [];
  for (const title of ['first', 'second']) {
    for (const id of ['old-space-one', 'old-space-two']) {
      fs.writeFileSync(path.join(spaces, id + '.json'), JSON.stringify({ id, title }));
    }
    const server = await startServer({ port: 0, dataDir, mock: true });
    try {
      const info = await (await apiRequest(server, '/api/app')).json();
      assert.equal(info.backedUpLegacy, 2);
      backups.push(info.legacyBackupDir);
    } finally { server.close(); }
  }
  assert.equal(backups[1], backups[0] + '-1');
  for (const [i, dir] of backups.entries()) {
    assert.deepEqual(fs.readdirSync(dir).sort(), ['old-space-one.json', 'old-space-two.json']);
    for (const file of fs.readdirSync(dir)) assert.equal(JSON.parse(fs.readFileSync(path.join(dir, file))).title, ['first', 'second'][i]);
  }
});

test('a failed record rename restores the data and the next startup retries', async t => {
  const root = tempDir(), owner = makeSpace(root), dataDir = path.join(root, 'data');
  owner.writeFile('draft.txt', 'original draft');
  delete owner.data.kind;
  owner.save();
  const record = owner.store.file(owner.id), saved = fs.readFileSync(record);
  const rename = fs.renameSync;
  const failure = t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === record) throw Object.assign(new Error('fixture EXDEV'), { code: 'EXDEV' });
    return rename(from, to);
  });
  const warn = t.mock.method(console, 'warn', () => {});
  const first = await startServer({ port: 0, dataDir, mock: true });
  try {
    const info = await (await apiRequest(first, '/api/app')).json();
    assert.equal(info.backedUpLegacy, 0);
    assert.equal(info.legacyBackupDir, null);
    assert.equal(warn.mock.callCount(), 1);
    assert.match(warn.mock.calls[0].arguments[0], /fixture EXDEV/);
    assert.deepEqual(fs.readFileSync(record), saved);
    assert.equal(fs.readFileSync(path.join(owner.workspacePath, 'draft.txt'), 'utf8'), 'original draft');
  } finally { first.close(); failure.mock.restore(); }
  const retry = await startServer({ port: 0, dataDir, mock: true });
  t.after(() => retry.close());
  const info = await (await apiRequest(retry, '/api/app')).json();
  assert.equal(info.backedUpLegacy, 1);
  assert.deepEqual(fs.readFileSync(path.join(info.legacyBackupDir, owner.id + '.json')), saved);
  assert.equal(fs.readFileSync(path.join(info.legacyBackupDir, owner.id, 'files', 'draft.txt'), 'utf8'), 'original draft');
  assert.ok(!fs.existsSync(record) && !fs.existsSync(owner.dir));
});

test('startup leaves a legacy space in place when its backup root points outside the data directory', async t => {
  const root = tempDir(), owner = makeSpace(root), dataDir = path.join(root, 'data');
  owner.writeFile('draft.txt', 'original draft');
  delete owner.data.kind;
  owner.save();
  const external = path.join(root, 'external');
  fs.mkdirSync(external);
  fs.symlinkSync(external, path.join(dataDir, 'legacy-backup'), process.platform === 'win32' ? 'junction' : 'dir');
  const warn = t.mock.method(console, 'warn', () => {});
  const server = await startServer({ port: 0, dataDir, mock: true });
  t.after(() => server.close());
  const info = await (await apiRequest(server, '/api/app')).json();
  assert.equal(info.backedUpLegacy, 0);
  assert.equal(warn.mock.callCount(), 1);
  assert.ok(fs.existsSync(owner.store.file(owner.id)));
  assert.equal(fs.readFileSync(path.join(owner.workspacePath, 'draft.txt'), 'utf8'), 'original draft');
  assert.deepEqual(fs.readdirSync(external), []);
});

for (const activity of ['chat', 'planning', 'worker', 'topic import']) {
  test(`deleting a space waits for ${activity} to stop and prevents resurrection`, async (t) => {
    const root = tempDir(t);
    const external = path.join(root, 'external');
    fs.mkdirSync(external);
    fs.writeFileSync(path.join(external, 'keep.txt'), 'keep me');
    const space = makeSpace(root, activity === 'worker' ? { workspace: { type: 'folder', path: external } } : {});
    let started = false;
    let stopped = false;
    space.registry.runTurn = async (_engine, opts) => {
    if (isMemoryCall(opts)) return MEMORY_IDLE;
      if (activity === 'worker' && opts.system.includes('这次任务协作的协调者')) {
        return { text: JSON.stringify({ tasks: [{ id: 'T1', title: '测试', assignee: 'Alice', deps: [], spec: '等待中止' }] }) };
      }
      started = true;
      return new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          // 模拟进程收到中止后还需要一点时间退出。
          setTimeout(() => { stopped = true; reject(Object.assign(new Error('已中止'), { aborted: true })); }, 15);
        }, { once: true });
      });
    };
    if (activity === 'chat') space.userMessage('@Alice 等待中止');
    else if (activity === 'topic import') {
      space.data.messages.push({ id: 'topic-a', kind: 'import', mode: 'topic', status: 'error', topic: '接口', name: 'Bob', sourceLabel: 'Codex', writerId: 'member-b', entries: [{ role: 'user', text: '整理接口', acts: [] }] });
      recompressImport(space.importHost, 'topic-a');
    } else {
      await beginTask(space, { objective: '等待中止', discuss: false });
      if (activity === 'worker') {
        await until(() => space.run.data.status, (s) => s === 'plan_review');
        await space.runAction('approve-plan');
      }
    }
    await until(() => started, Boolean);
    const firstDelete = space.remove();
    assert.equal(space.remove(), firstDelete, 'Repeated deletion shares the same operation');
    await firstDelete;
    assert.ok(stopped, 'Deletion must wait for the active engine to exit');
    assert.equal(space.pendingOperations.size, 0);
    assert.equal(fs.existsSync(space.store.file(space.id)), false);
    assert.equal(fs.existsSync(space.dir), false);
    space.save();
    assert.equal(fs.existsSync(space.store.file(space.id)), false, 'A late save cannot restore the space');
    assert.equal(fs.readFileSync(path.join(external, 'keep.txt'), 'utf8'), 'keep me');
  });
}
