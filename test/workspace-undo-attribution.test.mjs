import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Workspace } from '../src/workspace.mjs';
import { startServer } from '../src/app-server.mjs';
import { confirmedText } from '../src/check-definitions.mjs';
import { sha256 } from '../src/workspace-history.mjs';
import { apiRequest, beginTask, isMemoryCall, makeSpace, MEMORY_IDLE, settleSpace, tempDir, testInChinese as test, until } from './helpers.mjs';

const read = file => fs.readFileSync(file, 'utf8');
function workspace(name = 'history.json') {
  const dir = tempDir();
  return new Workspace(path.join(dir, 'files'), path.join(dir, name));
}
const reopen = ws => new Workspace(ws.root, ws.historyFile);
const writeTrace = paths => ({ tracked: true, ranCommand: false, paths });

test('incremental patches reconstruct large CRLF files across checkpoints with a stable manifest', () => {
  const ws = workspace(), file = 'notes.md';
  const lines = Array.from({ length: 4000 }, (_, i) => 'Line ' + i + ' of the checkpoint fixture');
  const versions = [lines.join('\r\n')], ids = [];
  ws.writeRaw(file, versions[0]);
  ws.acceptCopy(file);
  const manifestTime = fs.statSync(ws.historyFile, { bigint: true }).mtimeNs;
  let prefix = '';
  for (let i = 1; i <= 26; i++) {
    lines[i * 10] += ' edited';
    versions.push(lines.join('\r\n'));
    ids.push(ws.write(file, versions[i], 'Alice')[0].id);
    const bytes = read(ws.historyLogFile);
    assert.ok(bytes.startsWith(prefix));
    prefix = bytes;
  }
  assert.ok(prefix.length < versions[0].length / 3);
  const opened = reopen(ws);
  assert.equal(fs.statSync(ws.historyFile, { bigint: true }).mtimeNs, manifestTime);
  assert.ok(opened.history.every(e => !('before' in e) && !('after' in e) && e.patch.length === 1 && e.added === 1 && e.removed === 1));
  assert.ok(opened.history[19].beforeBlob && opened.history[19].afterBlob);
  for (const [i, id] of ids.entries()) {
    const { before, after } = opened.change(id);
    assert.equal(before, versions[i]);
    assert.equal(after, versions[i + 1]);
  }
  assert.equal(confirmedText(opened.history, file, sha256(versions[23]), e => opened.readChangeContent(e)), versions[23]);
  const blob = path.join(ws.blobsDir, sha256(versions[0]) + '.txt');
  const oldTime = fs.statSync(blob, { bigint: true }).mtimeNs;
  ws.writeRaw('copy.md', versions[0]); ws.acceptCopy('copy.md');
  ws.write('copy.md', 'different', 'Bob');
  assert.equal(fs.statSync(blob, { bigint: true }).mtimeNs, oldTime);
});

test('journals salvage valid rows around corruption and recover missing or fully corrupt logs from backups', t => {
  let ws = workspace('history.jsonl');
  const [one] = ws.write('a', 'one', 'A'), [two] = ws.write('b', 'two', 'B');
  const [a, b] = read(ws.historyLogFile).trimEnd().split('\n');
  const damage = [a, '{"v":2}', b, '{"broken"'].join('\n');
  fs.writeFileSync(ws.historyLogFile, damage);
  t.mock.method(console, 'warn', () => {});
  ws = reopen(ws);
  assert.equal(ws.recoveryIssues.length, 1);
  assert.equal(read(ws.recoveryIssues[0].quarantine), damage);
  assert.deepEqual(ws.history.map(e => e.id), [one.id, two.id]);
  ws.undo(two.id);
  assert.ok(!fs.existsSync(ws.resolve('b')));
  const clean = read(ws.historyLogFile);
  fs.copyFileSync(ws.historyLogFile, ws.historyLogFile + '.bak');
  for (const missing of [false, true]) {
    if (missing) fs.unlinkSync(ws.historyLogFile);
    else fs.writeFileSync(ws.historyLogFile, 'broken');
    ws = reopen(ws);
    assert.equal(ws.recoveryIssues[0].source, 'backup');
    assert.equal(read(ws.historyLogFile), clean);
    assert.equal(ws.change(one.id).after, 'one');
  }
  ws.undo(one.id);
  assert.ok(!fs.existsSync(ws.resolve('a')));
});

test('large one-line patches are indexed on disk and survive recovery that shifts byte offsets', t => {
  const ws = workspace(), text = '文档📝'.repeat(18_000);
  const [created] = ws.write('large', text, 'A');
  const [edit] = ws.write('large', '替' + text, 'B');
  assert.equal(typeof Object.getOwnPropertyDescriptor(ws.history[1], 'patch').get, 'function');
  assert.deepEqual(ws.readChangeContent(edit), { before: text, after: '替' + text });
  fs.writeFileSync(ws.historyLogFile, 'broken\n' + read(ws.historyLogFile));
  fs.writeFileSync(ws.historyFile, 'damaged manifest');
  t.mock.method(console, 'warn', () => {});
  const restored = reopen(ws);
  assert.equal(restored.recoveryIssues.length, 2);
  assert.equal(typeof Object.getOwnPropertyDescriptor(restored.history[0], 'patch').get, 'function');
  restored.undo(edit.id);
  assert.equal(restored.read('large'), text);
  restored.undo(created.id);
  assert.ok(!fs.existsSync(restored.resolve('large')));
});

test('a missing or corrupt required checkpoint fails undo before touching the working file', () => {
  const ws = workspace();
  ws.writeRaw('note', 'preexisting'); ws.acceptCopy('note');
  const [edit] = ws.write('note', 'edited', 'Alice');
  const blob = path.join(ws.blobsDir, sha256('preexisting') + '.txt');
  fs.writeFileSync(blob, 'wrong bytes');
  assert.throws(() => ws.undo(edit.id), /Damaged history blob/);
  fs.unlinkSync(blob);
  assert.throws(() => ws.undo(edit.id), /Missing history checkpoint/);
  assert.equal(ws.read('note'), 'edited');
});

test('a corrupt legacy manifest recovers from backup and migration scrubs private data before writing checkpoints', t => {
  const dir = tempDir(), file = path.join(dir, 'history.json');
  fs.writeFileSync(file, 'broken');
  const legacy = [{ id: 'secret', ts: 1, by: 'A', path: '.env', before: 'old private fixture', after: 'new private fixture' },
    { id: 'ordinary', ts: 2, by: 'B', path: 'notes.md', before: 'old', after: 'new' }];
  fs.writeFileSync(file + '.bak', JSON.stringify(legacy));
  t.mock.method(console, 'warn', () => {});
  const ws = new Workspace(path.join(dir, 'files'), file);
  assert.equal(read(ws.recoveryIssues[0].quarantine), 'broken');
  assert.equal(ws.change('ordinary').before, 'old');
  assert.deepEqual(Object.keys(ws.history[0]).sort(), ['by', 'created', 'deleted', 'id', 'path', 'sensitive', 'ts', 'v']);
  for (const f of [file, file + '.bak', ws.historyLogFile, ...fs.readdirSync(ws.blobsDir).map(n => path.join(ws.blobsDir, n))]) {
    assert.doesNotMatch(read(f), /private fixture/);
  }
  assert.deepEqual(fs.readdirSync(ws.blobsDir), [sha256('old') + '.txt']);
});

test('history survives 500 edits; trimming at 5000 checkpoints each retained chain and rotates the complete journal', () => {
  const ws = workspace();
  const batch = Array.from({ length: 5002 }, (_, i) => ({
    path: i % 2 ? 'odd' : 'even', before: i < 2 ? null : String(i - 2), after: String(i),
  }));
  const written = ws.record(batch, 'A');
  assert.equal(ws.history.length, 5000);
  assert.equal(ws.history[0].id, written[2].id);
  assert.equal(read(ws.historyLogFile + '.bak').trimEnd().split('\n').length, 5002);
  const restored = reopen(ws);
  for (const i of [2, 3, 501, 5001]) assert.equal(restored.change(written[i].id).before, String(i - 2));
  assert.throws(() => restored.undo(written[0].id), { missingChange: true });
  const rotated = fs.statSync(restored.historyLogFile + '.bak', { bigint: true }).mtimeNs;
  const logSize = fs.statSync(restored.historyLogFile).size;
  restored.record([{ path: 'odd', before: '5001', after: '5003' }], 'A');
  assert.ok(fs.statSync(restored.historyLogFile).size > logSize);
  assert.equal(fs.statSync(restored.historyLogFile + '.bak', { bigint: true }).mtimeNs, rotated);
  assert.equal(reopen(restored).history.length, 5000);
});

test('undo preserves unrelated later edits and rejects overlaps, manual reverts and changed file existence', () => {
  const ws = workspace();
  ws.write('a', 'a\r\nb\r\nc', 'User');
  const [first] = ws.write('a', 'A\r\nb\r\nc', 'Alice');
  ws.write('a', 'A\r\nb\r\nC', 'Bob');
  const [merged] = ws.undo(first.id);
  assert.equal(merged.merged, true);
  assert.equal(merged.undoOf, first.id);
  assert.equal(ws.read('a'), 'a\r\nb\r\nC');
  assert.equal(reopen(ws).change(merged.id).before, 'A\r\nb\r\nC');
  const [target] = ws.write('a', 'a\r\nB\r\nC', 'Alice');
  for (const next of ['a\r\nthird\r\nC', 'a\r\nb\r\nC']) {
    ws.writeRaw('a', next);
    assert.throws(() => ws.undo(target.id), { conflict: true });
    assert.equal(ws.read('a'), next);
  }
  assert.equal(ws.undo(target.id, { force: true })[0].undoOf, target.id);
  ws.writeRaw('a', 'other'); ws.undo(target.id, { force: true });
  assert.equal(ws.read('a'), 'a\r\nb\r\nC');
  const [created] = ws.write('new', 'created', 'Alice');
  ws.writeRaw('new', 'changed');
  assert.throws(() => ws.undo(created.id), { conflict: true });
  fs.unlinkSync(ws.resolve('a'));
  assert.throws(() => ws.undo(target.id), { conflict: true });
  const deletion = ws.historyList()[0];
  ws.writeRaw('a', Buffer.from([0]));
  assert.throws(() => ws.undo(deletion.id), { conflict: true });
});

test('HTTP undo returns the merged flag and the file retains the later edit', async t => {
  const space = makeSpace(tempDir());
  space.ws.write('a', 'one\ntwo\nthree', 'User');
  const [first] = space.ws.write('a', 'ONE\ntwo\nthree', 'Alice');
  space.ws.write('a', 'ONE\ntwo\nTHREE', 'Bob');
  const server = await startServer({ port: 0, dataDir: path.dirname(space.store.dir), mock: true });
  t.after(() => server.close());
  const uri = '/api/spaces/' + space.id;
  const res = await apiRequest(server, uri + '/history/' + first.id + '/undo', 'POST', {});
  assert.equal(res.status, 200);
  assert.equal((await res.json()).changes[0].merged, true);
  const file = await (await apiRequest(server, uri + '/file?path=a')).json();
  assert.equal(file.content, 'one\ntwo\nTHREE');
});

test('content verification detects equal-sized edits with pinned mtime and targeted editor saves preserve the turn baseline', () => {
  const ws = workspace(), stamp = new Date('2020-01-01Z');
  ws.write('a', 'old', 'User');
  fs.utimesSync(ws.resolve('a'), stamp, stamp);
  ws.begin();
  ws.writeRaw('a', 'new');
  fs.utimesSync(ws.resolve('a'), stamp, stamp);
  const stat = ws.scan().get('a');
  for (const k of ['mtimeNs', 'ctimeNs', 'sizeBig', 'ino']) assert.equal(typeof stat[k], 'bigint');
  assert.ok(ws.list().every(f => typeof f.size === 'number' && typeof f.mtimeMs === 'number'));
  ws.writeRaw('b', 'external');
  const [saved] = ws.write('b', 'user save', 'User');
  assert.deepEqual(ws.historyList().slice(0, 2).map(c => [c.path, c.by]), [['b', 'User'], ['b', '外部修改']]);
  const changes = ws.commit('AI', 'msg', { access: 'edit', writeTrace: writeTrace(['a', 'b']) });
  assert.deepEqual(changes.map(c => [c.path, c.attribution]), [['a', 'engine']]);
  assert.equal(ws.change(saved.id).before, 'external');
});

test('large workspaces verify engine paths even when the cached high-resolution fingerprint matches', t => {
  const ws = workspace(), file = 'target.txt';
  for (let i = 0; i < 17; i++) ws.writeRaw('large-' + i, Buffer.alloc(1024 * 1024));
  ws.writeRaw(file, 'old');
  const past = new Date('2020-01-01Z');
  fs.utimesSync(ws.resolve(file), past, past);
  ws.begin();
  const unchanged = ws.scan();
  ws.writeRaw(file, 'new');
  t.mock.method(ws, 'scan', () => unchanged);
  const key = process.platform === 'linux' ? file : file.toUpperCase();
  const changes = ws.commit('Agent', 'm', { writeTrace: writeTrace([key]) });
  assert.deepEqual(changes.map(c => [c.path, c.attribution]), [[file, 'engine']]);
});

for (const scenario of ['events', 'API blocks', 'read only', 'command', 'aborted']) {
  test('chat attributes concurrent writes during ' + scenario, async t => {
    const api = scenario === 'API blocks';
    const space = makeSpace(tempDir(), { members: [{ id: 'alice', name: 'Alice', engine: api ? 'gemini' : 'codex' }],
      access: scenario === 'read only' ? 'read' : 'edit', maxTurns: 1 });
    space.update({ memoryAuto: false });
    t.after(() => settleSpace(space));
    space.registry.isApi = () => api;
    const events = [];
    space.on('event', ev => { if (ev.type === 'files_changed') events.push(...ev.changes); });
    space.registry.runTurn = async (_, opts) => {
      if (isMemoryCall(opts)) return MEMORY_IDLE;
      space.ws.writeRaw('b.txt', 'external');
      if (api) return { text: 'Done\n<<<File: a.txt\nagent\n>>>' };
      if (scenario !== 'read only') {
        space.ws.writeRaw('a.txt', 'agent');
        opts.onActivity(scenario === 'command' ? { kind: 'command', label: 'build' }
          : { kind: 'edit', label: 'edit a.txt', path: path.join(opts.cwd, 'a.txt') });
        space.writeFile('editor.txt', 'typed while the agent was editing');
      }
      if (scenario === 'aborted') throw Object.assign(new Error('stopped'), { aborted: true });
      return { text: 'Done', trackedWrites: true };
    };
    space.userMessage('@Alice execute');
    await until(() => space.running, running => !running);
    const msg = space.data.messages.find(m => m.kind === 'ai');
    const expected = scenario === 'read only' ? [] : scenario === 'command' ? ['a.txt', 'b.txt'] : ['a.txt'];
    assert.deepEqual((msg.changes ?? []).map(c => c.path).sort(), expected);
    for (const c of msg.changes ?? []) {
      assert.equal(c.msgId, msg.id);
      assert.equal(c.attribution, scenario === 'command' ? 'snapshot' : 'engine');
    }
    const external = events.filter(c => c.path === 'b.txt');
    assert.equal(external.length, 1);
    assert.equal(external[0].by, scenario === 'command' ? 'Alice' : '外部修改');
    if (msg.activities?.some(a => a.kind === 'edit')) assert.ok(!('path' in msg.activities.find(a => a.kind === 'edit')));
  });
}

test('direct tasks attribute only reported writes and undo-task preserves later edits on the same file', async t => {
  const space = makeSpace(tempDir());
  space.update({ memoryAuto: false });
  t.after(() => settleSpace(space));
  space.ws.write('a.txt', 'top\nmiddle\nbottom', 'User');
  space.registry.runTurn = async (_, opts) => {
    if (isMemoryCall(opts)) return MEMORY_IDLE;
    if (opts.system.includes('这次任务协作的协调者')) return { text: JSON.stringify({ tasks: [{ id: 'T1', title: '测试', spec: 'edit', assignee: 'Alice', deps: [] }] }) };
    if (opts.system.includes('被分派给你的子任务')) {
      space.ws.writeRaw('a.txt', 'TOP\nmiddle\nbottom');
      opts.onActivity({ kind: 'edit', path: 'a.txt', label: 'edit a.txt' });
      space.ws.writeRaw('b.txt', 'outside the app');
    }
    return { text: '已编辑。\n结果：完成', trackedWrites: true };
  };
  await beginTask(space, { objective: '编辑文件', discuss: false, autonomy: 'step' });
  await until(() => space.run.data.status, s => s === 'plan_review');
  await space.runAction('approve-plan');
  const task = space.run.task('T1');
  await until(() => task.status, s => s === 'review');
  assert.equal(space.run.data.mode, 'direct');
  assert.deepEqual(task.changes.map(c => c.path), ['a.txt']);
  assert.equal(space.ws.historyList().find(c => c.path === 'b.txt').by, '外部修改');
  space.ws.writeRaw('a.txt', 'TOP\nmiddle\nBOTTOM');
  assert.deepEqual(await space.runAction('undo-task', { taskId: 'T1' }), { ok: true, keptFiles: [] });
  assert.equal(space.ws.read('a.txt'), 'top\nmiddle\nBOTTOM');
  assert.equal(space.ws.historyList()[0].merged, true);
});
