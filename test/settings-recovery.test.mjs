import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from '../src/app-server.mjs';
import { createExtensionsManager } from '../src/extensions.mjs';
import { createSettings } from '../src/settings.mjs';
import { apiRequest, libraryFixture, tempDir, testInChinese as test } from './helpers.mjs';

const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const sealed = { enc: 'fixture-ciphertext', version: 2 };
const locked = { unprotect() { throw new Error('unavailable keyring'); }, protect: value => ({ plain: value }) };

test('first run uses defaults quietly; syntax and structure damage are isolated and reported by both endpoints', async t => {
  const dir = tempDir(), file = path.join(dir, 'settings.json');
  const fresh = createSettings(file);
  assert.equal(fresh.publicView().settingsCorrupt, null);
  assert.equal(fresh.settingsReadError, null);
  assert.deepEqual(fs.readdirSync(dir), []);
  for (const raw of ['null', '[]', '{"providers":[null]}', '{"gemini":{"baseUrl":[]}}', '{"customAcp":[{"args":{}}]}']) {
    fs.writeFileSync(file, raw);
    const restored = createSettings(file);
    assert.equal(restored.get().language, 'system');
    assert.equal(restored.settingsCorrupt.source, 'reset');
    assert.equal(read(restored.settingsCorrupt.quarantine), raw);
    assert.equal(fs.existsSync(file), false);
  }
  const damage = '{"partial":';
  fs.writeFileSync(file, damage);
  fs.writeFileSync(file + '.bak', '[]');
  const server = await startServer({ port: 0, mock: true, dataDir: dir });
  t.after(() => server.close());
  const app = await (await apiRequest(server, '/api/app')).json();
  const view = await (await apiRequest(server, '/api/settings')).json();
  assert.deepEqual(app.settingsCorrupt, view.settingsCorrupt);
  assert.equal(view.settingsCorrupt.source, 'reset');
  assert.match(path.basename(view.settingsCorrupt.quarantine), /^settings\.json\.corrupt\.\d+$/);
  assert.equal(read(app.settingsCorrupt.quarantine), damage);
  assert.equal(view.language, 'system');
});

test('only a valid previous settings snapshot becomes the backup and it restores the primary', () => {
  const file = path.join(tempDir(), 'settings.json'), settings = createSettings(file);
  settings.update({ language: 'zh' });
  const previous = read(file);
  settings.update({ language: 'en' });
  assert.equal(read(file + '.bak'), previous);
  fs.writeFileSync(file, '{bad');
  assert.throws(() => settings.update({ notify: false }));
  assert.equal(read(file + '.bak'), previous);
  const restored = createSettings(file);
  assert.equal(restored.get().language, 'zh');
  assert.equal(restored.settingsCorrupt.source, 'backup');
  assert.equal(read(restored.settingsCorrupt.quarantine), '{bad');
  assert.equal(read(file), previous);
  assert.equal(createSettings(file).settingsCorrupt, null);
  fs.unlinkSync(file);
  assert.equal(createSettings(file).get().language, 'zh');
  assert.equal(read(file), previous);
  fs.unlinkSync(file);
  fs.writeFileSync(file + '.bak', '{invalid');
  assert.equal(createSettings(file).settingsCorrupt.source, 'invalid-backup');
  assert.equal(read(file + '.bak'), '{invalid');
});

test('a connection list based on unreadable defaults cannot overwrite newly readable settings', t => {
  const file = path.join(tempDir(), 'settings.json');
  createSettings(file).update({ providers: [{ name: 'original', apiKey: 'fixture' }] });
  const readFile = fs.readFileSync;
  const lock = t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === file) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    return readFile(target, ...args);
  });
  const settings = createSettings(file);
  const stale = settings.publicView();
  lock.mock.restore();
  assert.throws(() => settings.update({ providers: stale.providers }), { status: 409 });
  assert.equal(settings.publicView().providers[0].hasKey, true);
  assert.equal(json(file).providers[0].apiKey.plain, 'fixture');
});

for (const code of ['EACCES', 'EBUSY']) {
  test(code + ' while reading settings preserves both generations and later edits keep the original settings', t => {
    const dir = tempDir(), file = path.join(dir, 'settings.json');
    const original = '{"language":"zh","gemini":{"apiKey":{"plain":"original"}}}';
    fs.writeFileSync(file, original);
    fs.writeFileSync(file + '.bak', '{"language":"en"}');
    const readFile = fs.readFileSync;
    const lock = t.mock.method(fs, 'readFileSync', function (p, ...args) {
      if (p === file) throw Object.assign(new Error('temporarily locked'), { code });
      return readFile(p, ...args);
    });
    const settings = createSettings(file);
    assert.equal(settings.settingsCorrupt, null);
    assert.equal(settings.publicView().settingsReadError.code, code);
    assert.throws(() => settings.update({ notify: false }), /temporarily locked/);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['settings.json', 'settings.json.bak']);
    lock.mock.restore();
    assert.equal(read(file), original);
    assert.equal(json(file + '.bak').language, 'en');
    settings.update({ notify: false });
    assert.equal(settings.settingsReadError, null);
    assert.equal(json(file).language, 'zh');
    assert.deepEqual(json(file).gemini.apiKey, { plain: 'original' });
  });
}

test('unrelated edits and learned limits preserve unreadable Gemini and provider ciphertext until a deliberate key or origin change', () => {
  const file = path.join(tempDir(), 'settings.json');
  const provider = id => ({ id, name: id, model: 'model', baseUrl: 'https://example.test/v1', apiKey: sealed });
  fs.writeFileSync(file, JSON.stringify({ gemini: { apiKey: sealed }, providers: [provider('first'), provider('second')] }));
  const settings = createSettings(file, locked);
  const view = settings.publicView();
  for (const key of [view.gemini, ...view.providers]) {
    assert.equal(key.hasKey, false);
    assert.equal(key.keyCorrupt, true);
    assert.equal(key.keyHint, '');
  }
  assert.equal(settings.get().gemini.apiKey, '');
  assert.equal(settings.get().providers[0].apiKey, '');
  assert.ok(!JSON.stringify(view).includes(sealed.enc));
  const checkKeys = () => {
    const saved = json(file);
    for (const conn of [saved.gemini, ...saved.providers]) {
      assert.deepEqual(conn.apiKey, sealed);
      assert.ok(!('rawKey' in conn || 'keyCorrupt' in conn));
    }
  };
  settings.update({ language: 'en' });
  checkKeys();
  settings.rememberContextLimit('model', 8192);
  checkKeys();
  settings.disableProviderImages(settings.get().providers[0], 'model');
  checkKeys();
  settings.update({ providers: view.providers.map(({ id, name, model, baseUrl }) => ({ id, name: name + '2', model, baseUrl })) });
  checkKeys();
  settings.update({ providers: [{ ...view.providers[0], apiKey: 'new-key' }, { ...view.providers[1], baseUrl: 'https://new.example.test' }] });
  assert.deepEqual(json(file).providers.map(p => p.apiKey), [{ plain: 'new-key' }, '']);
  assert.equal(settings.publicView().providers[0].hasKey, true);
  assert.ok(!settings.publicView().providers[1].keyCorrupt);
  settings.update({ gemini: { apiKey: '' } });
  assert.equal(json(file).gemini.apiKey, '');
  assert.ok(!settings.publicView().gemini.keyCorrupt);
});

test('MCP exposes a decryption warning per secret, preserves untouched ciphertext and accepts a replacement', t => {
  const opts = libraryFixture(t, { protect: () => sealed });
  createExtensionsManager(opts).installMcp({ id: 'fixture', transport: 'http', url: 'https://example.test/mcp',
    headers: { Authorization: 'original', 'X-Secret': 'other' } });
  const manager = createExtensionsManager({ ...opts, ...locked, unprotect: obj => obj.plain || locked.unprotect(obj) });
  const file = path.join(opts.dataDir, 'mcp-servers.json');
  const [server] = manager.listMcp();
  assert.deepEqual(server.headers.Authorization, { hasSecret: false, keyCorrupt: true, keyHint: '' });
  assert.ok(!JSON.stringify(server).includes(sealed.enc));
  assert.equal(manager.resolveForMember({ mcp: ['fixture'] }, { access: 'run' }).mcp.fixture.headers.Authorization, '');
  manager.updateMcp('fixture', { name: 'edited', headers: {} });
  assert.deepEqual(json(file).servers.fixture.headers.Authorization, sealed);
  const result = manager.updateMcp('fixture', { headers: { Authorization: 'new' } });
  assert.deepEqual(result.headers.Authorization, { hasSecret: true, keyHint: '••••' });
  assert.deepEqual(json(file).servers.fixture.headers['X-Secret'], sealed);
});
