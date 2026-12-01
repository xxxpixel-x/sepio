import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { testInChinese as test, tempDir } from './helpers.mjs';
import { Workspace, isSensitiveFile } from '../src/workspace.mjs';
import { containsPath, insideDir, pathsOverlap, physicalPath } from '../src/paths.mjs';
import { filesForPrompt } from '../src/engines/file-blocks.mjs';
import { runAgentTurn } from '../src/turn-runner.mjs';
import { withLanguage } from '../src/i18n.mjs';

const dirLink = process.platform === 'win32' ? 'junction' : 'dir';

test('workspace and Pi use the physical root, including for missing descendants', (t) => {
  const root = tempDir(t);
  const files = path.join(root, 'files');
  const alias = path.join(root, 'alias');
  const outside = path.join(root, 'files-other');
  fs.mkdirSync(files);
  fs.mkdirSync(outside);
  fs.symlinkSync(files, alias, dirLink);
  const ws = new Workspace(alias, path.join(root, 'history.json'));

  assert.ok(containsPath(files, files));
  assert.ok(insideDir('.', alias));
  assert.ok(insideDir('nested/new/file', alias));
  assert.equal(physicalPath(path.join(alias, 'not/yet')), path.join(fs.realpathSync.native(files), 'not/yet'));
  assert.ok(pathsOverlap(path.join(alias, 'not/yet'), path.join(files, 'not/yet/deeper')));
  assert.equal(pathsOverlap(alias, outside), false);
  assert.equal(insideDir(files, alias), false, 'a physical match alone does not grant access');

  const [created] = ws.write('nested/keep.txt', 'inside', 'Alice');
  assert.equal(ws.read('nested/keep.txt'), 'inside');
  fs.renameSync(path.join(files, 'nested'), path.join(files, 'saved'));
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'outside');
  fs.symlinkSync(outside, path.join(files, 'nested'), dirLink);
  const targets = ['nested/keep.txt', 'nested/new/deep.txt'];
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(outside, 'keep.txt'), path.join(files, 'linked.txt'));
    targets.push('linked.txt');
  }
  for (const rel of targets) {
    assert.equal(insideDir(rel, alias), false);
    for (const operation of [() => ws.resolve(rel), () => ws.read(rel), () => ws.write(rel, 'changed', 'Alice'),
      () => ws.writeRaw(rel, 'changed'), () => ws.acceptCopy(rel)]) {
      assert.throws(operation, { message: '只能访问共享文件夹里的文件' }, rel);
    }
  }
  assert.throws(() => ws.undo(created.id, { force: true }), { message: '只能访问共享文件夹里的文件' });
  assert.deepEqual(ws.list().map((f) => f.path), ['saved/keep.txt']);
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'outside');
  assert.equal(fs.existsSync(path.join(outside, 'new')), false);
});

test('create-only protects files beyond the 3000-entry scan limit', t => {
  const root = tempDir(t);
  const ws = new Workspace(path.join(root, 'files'), path.join(root, 'history.json'));
  for (let i = 0; i < 3001; i++) fs.writeFileSync(path.join(ws.root, `note-${i}.txt`), 'keep');
  const listed = new Set(ws.list().map(f => f.path));
  assert.equal(ws.truncated, true);
  const missing = fs.readdirSync(ws.root).find(name => !listed.has(name));
  assert.ok(missing);
  assert.throws(() => ws.write(missing, '', '我', { createOnly: true }), { status: 409, conflict: true });
  assert.equal(ws.read(missing), 'keep');
});

test('snapshots and change history redact credentials while the file editor can still read them', (t) => {
  const root = tempDir(t);
  const ws = new Workspace(path.join(root, 'files'), path.join(root, 'history.json'));
  const sensitive = ['.env', '.env.local', '.envrc', '.npmrc', '.pypirc', '.netrc', '.git-credentials', 'id_rsa', 'id_ecdsa.pub',
    'config/ID_ED25519_backup', 'config/.ENV.PROD', 'cert.pem', 'app.KEY', 'cert.p12', 'cert.PFX', 'app.jks', 'app.keystore'];
  const visible = ['.env.example', '.env.sample', '.env.template', 'config/.ENV.EXAMPLE', 'notes.env', 'my_id_rsa', 'cert.key.md'];
  for (const name of sensitive) ws.writeRaw(name, 'private fixture');
  ws.writeRaw('cert.p12', Buffer.from([0, 1]));
  for (const name of visible) ws.writeRaw(name, 'public fixture');
  assert.equal(isSensitiveFile('config\\.ENV.LoCaL'), true);
  assert.equal(isSensitiveFile('config\\.EnV.TeMpLaTe'), false);

  const snapshot = ws.snapshot();
  assert.deepEqual(snapshot, [
    ...sensitive.map((path) => ({ path, sensitive: true, content: null })),
    ...visible.map((path) => ({ path, content: 'public fixture' })),
  ].sort((a, b) => a.path.localeCompare(b.path, 'zh-CN')));
  const hiddenPaths = snapshot.filter((f) => f.sensitive).map((f) => f.path);
  const notice = '（以下文件可能含密钥，没有附上内容：' + hiddenPaths.join('、') + '）';
  const prompt = filesForPrompt(snapshot, { maxTotal: 0 });
  assert.equal(prompt.split('\n\n').at(-1), notice);
  assert.ok(prompt.includes('（以下文件太大或太多，没有附上内容：' + snapshot.filter((f) => !f.sensitive).map((f) => f.path).join('、') + '）'));
  assert.doesNotMatch(filesForPrompt(snapshot), /private fixture/);
  assert.ok(ws.list().some((f) => f.path === '.env'));
  assert.equal(ws.read('.env'), 'private fixture');
  const [edit] = ws.write('.env', 'edited fixture', '我');
  assert.deepEqual(ws.change(edit.id), { ...edit, sensitive: true, before: null, after: null, current: null });
});

test('credential names match data files and leave source, documentation and templates shareable', () => {
  for (const file of ['credentials.json', 'nested\\MY-Credentials-prod.JSON', 'service-account.json', 'service-account-123.json',
    'client_secret_demo.json', 'secrets.json', 'secrets.yaml', 'secrets.YML', 'secrets.toml', 'secrets.ini', 'secrets.txt',
    'a/b.secret', 'local.SECRETS', 'token.json', 'id_dsa', 'id_dsa_work.pub', 'auth/.HTPASSWD']) {
    assert.equal(isSensitiveFile(file), true, file);
  }
  for (const file of ['secret-manager.mjs', 'secrets.test.ts', 'credentials.js', 'service-account.ts', 'client_secret.py',
    'secrets.json.md', 'token.json.example', 'tokenizer.json', 'secret-manager.json', 'mysecrets.yaml', 'credentials.csv',
    '.env.example', '.env.sample', '.env.template', '.env.config.cjs', 'id_rsa_util.tsx', 'id_dsa_notes.md',
    'id_ecdsa.py', 'secrets.json/notes.txt']) {
    assert.equal(isSensitiveFile(file), false, file);
  }
});

for (const subdir of ['', '共享 工作区']) {
  test('both snapshots omit Git-ignored paths from a ' + (subdir ? 'repository subdirectory' : 'repository root'), t => {
    const root = tempDir(t), repo = path.join(root, 'repo');
    const ws = new Workspace(path.join(repo, subdir), path.join(root, 'history.json'));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const prefix = subdir ? '/' + subdir : '';
    fs.writeFileSync(path.join(repo, '.gitignore'), prefix + '/本地 资料/\n*.local\n');
    const local = '本地 资料/个人 笔记.txt', ignoredKey = '本地 资料/credentials.json', tracked = '已跟踪.local';
    for (const file of [local, ignoredKey, '其他.local']) ws.writeRaw(file, 'private ignored fixture');
    ws.writeRaw(tracked, 'tracked fixture');
    execFileSync('git', ['add', '-f', '--', tracked], { cwd: ws.root });
    ws.writeRaw('可见 文档.md', 'visible fixture');
    ws.writeRaw('token.json', 'private named fixture');

    const read = t.mock.method(ws, 'read');
    const readOnly = ws.readOnlySnapshot();
    for (const file of [local, ignoredKey, '其他.local', 'token.json']) {
      assert.ok(!read.mock.calls.some(c => c.arguments[0] === file), file);
    }
    assert.deepEqual(ws.snapshot(), readOnly);
    for (const file of [local, ignoredKey, '其他.local']) {
      assert.ok(ws.list().some(f => f.path === file), file);
      assert.ok(!readOnly.some(f => f.path === file), file);
    }
    assert.deepEqual(readOnly.find(f => f.path === 'token.json'), { path: 'token.json', content: null, sensitive: true });
    assert.equal(readOnly.find(f => f.path === tracked).content, 'tracked fixture');
    assert.equal(readOnly.find(f => f.path === '可见 文档.md').content, 'visible fixture');
    assert.doesNotMatch(filesForPrompt(readOnly), /private (ignored|named) fixture|个人 笔记\.txt|credentials\.json/);

    // No matches (exit 1), even though the same cached file was ignored on the previous call.
    fs.writeFileSync(path.join(repo, '.gitignore'), '');
    assert.ok(ws.snapshot().some(f => f.path === local));
    assert.deepEqual(ws.readOnlySnapshot(), ws.snapshot());
  });
}

test('git check-ignore 的输出缓冲区对短清单和大批量多字节路径都留有余量', t => {
  const root = tempDir(), ws = new Workspace(path.join(root, 'files'), path.join(root, 'history.json'));
  const check = t.mock.method(childProcess, 'execFileSync', (_cmd, _args, { input }) => input.subarray(2).toString('utf8'));
  syncBuiltinESMExports();
  try {
    let files = [{ path: '短.txt' }];
    t.mock.method(ws, 'list', () => files);
    for (const count of [1, 3000]) {
      if (count > 1) files = Array.from({ length: count }, (_, i) => ({ path: '目录'.repeat(40) + i + '.txt' }));
      assert.deepEqual(ws.readOnlySnapshot(), []);
      const [cmd, args, options] = check.mock.calls.at(-1).arguments;
      assert.equal(cmd, 'git');
      assert.deepEqual(args, ['check-ignore', '--stdin', '-z']);
      assert.ok(options.maxBuffer >= Math.max(1024 * 1024, options.input.length * 2));
    }
  } finally {
    check.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a shared folder that sits inside an ignored directory of another repository keeps its files in snapshots', t => {
  const root = tempDir(t), repo = path.join(root, 'repo');
  const ws = new Workspace(path.join(repo, 'data', 'spaces', 'a1', 'files'), path.join(root, 'history.json'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  fs.writeFileSync(path.join(repo, '.gitignore'), '/data/\n');
  ws.writeRaw('笔记.md', 'visible fixture');
  ws.writeRaw('credentials.json', 'fictional key');
  const snapshot = ws.snapshot();
  assert.deepEqual(ws.readOnlySnapshot(), snapshot);
  assert.equal(snapshot.find(f => f.path === '笔记.md').content, 'visible fixture');
  assert.deepEqual(snapshot.find(f => f.path === 'credentials.json'), { path: 'credentials.json', content: null, sensitive: true });
});

test('snapshots outside Git still protect credential names and include ordinary local files', t => {
  const root = tempDir(t);
  const ws = new Workspace(path.join(root, 'files'), path.join(root, 'history.json'));
  ws.writeRaw('.gitignore', '*.local\n');
  ws.writeRaw('外部 配置.local', 'ordinary fixture');
  ws.writeRaw('secrets.yaml', 'fictional key');
  const snapshot = ws.snapshot();
  assert.deepEqual(ws.readOnlySnapshot(), snapshot);
  assert.equal(snapshot.find(f => f.path === '外部 配置.local').content, 'ordinary fixture');
  assert.deepEqual(snapshot.find(f => f.path === 'secrets.yaml'), { path: 'secrets.yaml', sensitive: true, content: null });
});

test('snapshots fall back to name-based redaction when the Git executable is unavailable', t => {
  const root = tempDir(t);
  const ws = new Workspace(path.join(root, 'repo'), path.join(root, 'history.json'));
  execFileSync('git', ['init', '-q'], { cwd: ws.root });
  ws.writeRaw('.gitignore', '*.local\n');
  ws.writeRaw('draft.local', 'local fixture');
  ws.writeRaw('credentials.json', 'fictional key');
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = root;
    const snapshot = ws.readOnlySnapshot();
    assert.deepEqual(ws.snapshot(), snapshot);
    assert.equal(snapshot.find(f => f.path === 'draft.local').content, 'local fixture');
    assert.deepEqual(snapshot.find(f => f.path === 'credentials.json'), { path: 'credentials.json', content: null, sensitive: true });
  } finally { process.env.PATH = originalPath; }
});

function persistedHistory(ws, secret) {
  const raw = fs.readFileSync(ws.historyLogFile, 'utf8');
  assert.doesNotMatch(fs.readFileSync(ws.historyFile, 'utf8'), secret);
  assert.doesNotMatch(raw, secret);
  for (const name of fs.existsSync(ws.blobsDir) ? fs.readdirSync(ws.blobsDir) : []) {
    assert.doesNotMatch(fs.readFileSync(path.join(ws.blobsDir, name), 'utf8'), secret);
  }
  return raw.trimEnd().split('\n').map(line => JSON.parse(line));
}

test('secret creations, edits and deletions only persist metadata, including for empty files', t => {
  const root = tempDir(t);
  const ws = new Workspace(path.join(root, 'files'), path.join(root, 'history.json'));
  const first = 'FAKE_TEST_VALUE=A\n', second = 'FAKE_TEST_VALUE=B\n';
  const file = path.join(ws.root, '.env');
  const hash = (value) => createHash('sha256').update(value).digest('hex');
  const [created] = ws.write('.env', first, 'User', { createOnly: true });
  assert.equal(ws.cache.get('.env').hash, hash(first));
  assert.deepEqual(ws.write('.env', first, 'User'), []);

  const time = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(file, time, time);
  assert.deepEqual(ws.begin(), []);
  ws.writeRaw('.env', second);
  fs.utimesSync(file, time, time); // Same size and mtime, different bytes.
  const [edited] = ws.commit('Agent', 'test-msg');
  assert.equal(edited.msgId, 'test-msg');
  assert.deepEqual(ws.snapshot(), [{ path: '.env', sensitive: true, content: null }]);
  assert.equal(ws.cache.get('.env').hash, hash(second));
  assert.ok(!JSON.stringify([...ws.cache]).includes('FAKE_TEST_VALUE'));

  const read = t.mock.method(ws, 'read');
  const begin = t.mock.method(ws, 'begin');
  assert.deepEqual(ws.change(edited.id), { ...edited, before: null, after: null, current: null });
  for (const opts of [{}, { force: true }]) {
    for (const change of [created, edited]) {
      assert.throws(() => ws.undo(change.id, opts), { sensitive: true, message: '密钥文件不保存内容，不能撤销' });
    }
    assert.equal(fs.readFileSync(file, 'utf8'), second);
  }
  withLanguage('en', () => assert.throws(() => ws.undo(edited.id), { sensitive: true, message: /cannot be undone/ }));
  assert.equal(read.mock.callCount(), 0);
  assert.equal(begin.mock.callCount(), 0);
  begin.mock.restore();

  const [emptied] = ws.write('.env', '', 'User');
  assert.equal(ws.cache.get('.env').hash, hash(''));
  fs.unlinkSync(file);
  const [deleted] = ws.begin();
  assert.equal(ws.cache.has('.env'), false);
  assert.throws(() => ws.undo(deleted.id, { force: true }), { sensitive: true });
  assert.equal(fs.existsSync(file), false);

  const history = persistedHistory(ws, /FAKE_TEST_VALUE/);
  assert.ok(!fs.existsSync(ws.blobsDir) || fs.readdirSync(ws.blobsDir).length === 0);
  assert.deepEqual(history.map(e => e.id), [created, edited, emptied, deleted].map(e => e.id));
  for (const entries of [history, ws.historyList().reverse(), [created, edited, emptied, deleted]]) {
    assert.deepEqual(entries.map(e => [e.created, e.deleted]), [[true, false], [false, false], [false, false], [false, true]]);
    for (const e of entries) {
      assert.equal(e.sensitive, true);
      for (const field of ['before', 'after', 'added', 'removed', 'hash', 'patch', 'beforeHash', 'afterHash', 'beforeBlob', 'afterBlob']) assert.ok(!(field in e), field);
    }
  }
  assert.ok(!JSON.stringify(history).includes('FAKE_TEST_VALUE'));
});

test('acceptCopy baselines binary keys by digest without recording identical bytes', t => {
  const root = tempDir(t);
  const ws = new Workspace(path.join(root, 'files'), path.join(root, 'history.json'));
  const file = 'keys/copy.p12';
  const bytes = Buffer.from([0, 1, 2, 3]);
  ws.writeRaw(file, bytes);
  ws.acceptCopy('keys\\copy.p12');
  const entry = ws.cache.get(file);
  assert.equal(entry.hash, createHash('sha256').update(bytes).digest('hex'));
  assert.ok(!('content' in entry));
  assert.deepEqual(ws.commit('Agent'), []);
  ws.writeRaw(file, Buffer.from([0, 1, 2, 4]));
  const [edited] = ws.commit('Agent');
  assert.deepEqual([edited.sensitive, edited.created, edited.deleted], [true, false, false]);
});

test('opening legacy history removes secret contents in place and preserves unrelated history', t => {
  const root = tempDir(t), historyFile = path.join(root, 'history.json');
  const ordinary = { id: 'doc', path: 'secret-manager.mjs', by: 'User', ts: 3, before: 'old', after: 'new', added: 1, removed: 1 };
  const base = { path: '.env', by: 'Agent', ts: 1, msgId: 'm', added: 4, removed: 3 };
  fs.writeFileSync(historyFile, JSON.stringify([
    { ...base, id: 'create', before: null, after: 'FAKE_LEGACY' },
    { ...base, id: 'edit', before: 'FAKE_LEGACY', after: '' },
    { ...base, path: 'Service-Account-old.json', id: 'remove', before: '', after: null, undoOf: 'prior' }, ordinary,
  ]));
  const ws = new Workspace(path.join(root, 'files'), historyFile);
  const saved = fs.readFileSync(historyFile, 'utf8');
  assert.doesNotMatch(saved, /FAKE_LEGACY/);
  assert.deepEqual(JSON.parse(saved), { schemaVersion: 2, format: 'jsonl', log: 'history.jsonl' });
  const clean = persistedHistory(ws, /FAKE_LEGACY/);
  assert.deepEqual(clean, ws.history);
  assert.deepEqual(clean.slice(0, 3), [
    { v: 2, path: '.env', id: 'create', by: 'Agent', ts: 1, msgId: 'm', sensitive: true, created: true, deleted: false },
    { v: 2, path: '.env', id: 'edit', by: 'Agent', ts: 1, msgId: 'm', sensitive: true, created: false, deleted: false },
    { v: 2, path: 'Service-Account-old.json', id: 'remove', by: 'Agent', ts: 1, msgId: 'm', undoOf: 'prior', sensitive: true, created: false, deleted: true },
  ]);
  const { current, ...detail } = ws.change(ordinary.id);
  for (const [key, value] of Object.entries(ordinary)) assert.equal(detail[key], value);
  const stamp = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(historyFile, stamp, stamp);
  const reopened = new Workspace(ws.root, historyFile);
  assert.equal(fs.statSync(historyFile).mtimeMs, stamp.getTime());
  assert.deepEqual(ws.historyList(), reopened.historyList());
  assert.throws(() => reopened.undo('create', { force: true }), { sensitive: true });
  reopened.writeRaw(ordinary.path, 'new');
  reopened.undo(ordinary.id);
  assert.equal(reopened.read(ordinary.path), 'old');
});

test('a secrets-only prompt keeps the header and a bounded, localized list even at zero budget', () => {
  const files = Array.from({ length: 51 }, (_, i) => ({ path: '.env.' + i, sensitive: true, content: 'private fixture' }));
  const prompt = filesForPrompt(files, { maxTotal: 0 });
  assert.ok(prompt.startsWith('## 共享文件夹里的文件（最新内容）'));
  assert.ok(prompt.endsWith('.env.49 等）'));
  assert.doesNotMatch(prompt, /private fixture|\.env\.50|目前是空的|太大或太多/);
  withLanguage('en', () => {
    assert.match(filesForPrompt(files.slice(0, 2)), /may contain secrets: \.env\.0, \.env\.1\)/);
  });
});

test('API file blocks distinguish credential JSON from similarly named source files', async t => {
  const root = tempDir(t);
  const ws = new Workspace(path.join(root, 'files'), path.join(root, 'history.json'));
  const text = ['<<<File: config/service-account-dev.json', 'fictional key', '>>>',
    '<<<File: secret-manager.mjs', 'export const test = 1;', '>>>', '<<<File: secrets.test.ts', '// fixture', '>>>'].join('\n');
  const registry = { isApi: () => true, runTurn: async () => ({ text }) };
  const sink = {};
  await runAgentTurn(registry, { name: 'Agent' }, { access: 'edit', ws, sink });
  assert.match(sink.note, /不允许直接覆盖密钥文件 config\/service-account-dev\.json/);
  assert.deepEqual(ws.list().map(f => f.path).sort(), ['secret-manager.mjs', 'secrets.test.ts']);
  assert.equal(ws.read('secret-manager.mjs'), 'export const test = 1;\n');
});

test('API file blocks protect existing and new secret files and still apply allowed blocks', async (t) => {
  const root = tempDir(t);
  const ws = new Workspace(path.join(root, 'files'), path.join(root, 'history.json'));
  ws.writeRaw('.env', 'original');
  const targets = ['.env', 'config\\app.KEY', '.env/.'];
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(ws.root, '.env'), path.join(ws.root, 'alias.txt'));
    targets.push('alias.txt');
  }
  for (const target of targets) {
    const sink = {};
    const text = ['Done', '<<<File: ' + target, 'replacement', '>>>', '<<<File: .env.example', 'template', '>>>'].join('\n');
    const registry = { isApi: () => true, runTurn: async () => ({ text }) };
    const reply = await runAgentTurn(registry, { name: 'Alice' }, { access: 'edit', ws, sink });
    assert.equal(reply.text, 'Done');
    assert.equal(sink.note, '出于安全考虑，不允许直接覆盖密钥文件 ' + target + '。');
    assert.deepEqual(sink.activities, [{ kind: 'edit', label: '修改 .env.example' }]);
    assert.equal(ws.read('.env'), 'original');
    assert.equal(ws.read('.env.example'), 'template\n');
    assert.equal(fs.existsSync(path.join(ws.root, 'config', 'app.KEY')), false);
  }
});
