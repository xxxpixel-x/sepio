import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runTurn as claude, extensionOptions } from '../src/engines/claude-code.mjs';
import { runTurn as codex } from '../src/engines/codex.mjs';
import { createRegistry } from '../src/engines/index.mjs';
import { createExtensionsManager } from '../src/extensions.mjs';
import { createSettings } from '../src/settings.mjs';
import { libraryFixture, tempDir } from './helpers.mjs';

function cliTurn(calls) {
  const cwd = tempDir();
  const script = path.join(cwd, 'mcp-cli.mjs');
  fs.copyFileSync(new URL('./fixtures/mcp-cli.mjs', import.meta.url), script);
  fs.writeFileSync(path.join(cwd, 'scenario.json'), JSON.stringify(calls));
  let binOverride = script;
  if (process.platform === 'win32') {
    binOverride = path.join(cwd, 'mcp-cli.cmd');
    fs.writeFileSync(binOverride, '@node "%~dp0mcp-cli.mjs" %*\r\n');
  } else fs.chmodSync(script, 0o755);
  return { cwd, binOverride, system: 'Fixture', prompt: 'Use the fixture tools', signal: AbortSignal.timeout(15000) };
}

const server = { command: 'fixture' };
const call = (tool_name, input, owner) => ({ request: { tool_name, input, ...(owner && { mcp_server: { name: owner } }) } });

test('Claude read and edit mount only servers marked read-only by the library', async t => {
  const opts = cliTurn([]), library = libraryFixture(t);
  const extensions = createExtensionsManager(library);
  extensions.installMcp({ id: 'docs', mode: 'readonly', ...server });
  extensions.installMcp({ id: 'writer', mode: 'mutating', ...server });
  const settings = createSettings(path.join(library.dataDir, 'settings.json'), { pathKeys: ['claude-code'] });
  settings.update({ paths: { 'claude-code': opts.binOverride } });
  const registry = createRegistry(settings, { extensions });
  for (const access of ['read','edit']) {
    const result = await registry.runTurn('claude-code', { cwd: opts.cwd, system: opts.system, prompt: opts.prompt, signal: opts.signal,
      access, mcp: ['docs','writer'], readonlyMcp: ['writer'] });
    assert.deepEqual(JSON.parse(result.text).servers, ['docs']);
  }
});

test('Claude scopes per-call approvals to mounted writers and sends the complete allowed input and note', async () => {
  const large = { text: 'x'.repeat(2000) + 'END' };
  const opts = cliTurn([
    { ...call('mcp__docs__echo', { text: 'read' }), allowRule: 'mcp__docs__*' },
    call('mcp__docs__write_v2-host__echo__text', { text: 'deny' }, 'docs__write.v2-host'),
    { ...call('mcp__docs__write_v2_host__echo__text', large), expectNote: true },
    call('mcp__git__echo', {}, 'unmounted'), call('mcp__missing__echo', {}),
    call('mcp__docs__echo', {}, 'docs'), call('mcp__git__', {}), call('Write', { file_path: 'unknown' }), call('Bash', { command: 'git status' }),
  ]);
  const asked = [];
  const mcp = { docs: server, 'docs__write.v2-host': server, git: server };
  const result = await claude({ ...opts, access: 'run', mcp, readonlyMcp: ['docs','missing'],
    onApproval(req) { asked.push(req); return asked.length === 2 ? { allow: true, note: 'Allow marker' } : { allow: false, note: 'Decline marker' }; } });
  const { args, servers, replies, notes } = JSON.parse(result.text);
  assert.deepEqual(servers, Object.keys(mcp));
  const allowed = args[args.indexOf('--allowedTools') + 1].split(',');
  assert.deepEqual(allowed.filter(s => s.startsWith('mcp__')), ['mcp__docs__*']);
  assert.ok(!allowed.includes('Bash'));
  assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]).permissions.ask,
    ['mcp__docs__write.v2-host__*','mcp__docs__write_v2-host__*','mcp__docs__write_v2_host__*','mcp__git__*']);
  assert.equal(asked.length, 3);
  assert.deepEqual(asked[0], { kind: 'mcp', canAlways: false, command: 'docs__write.v2-host · echo__text · {"text":"deny"}' });
  assert.deepEqual([asked[1].kind, asked[1].canAlways], ['mcp', false]);
  assert.match(asked[1].command, /^docs__write\.v2-host · echo__text · .*…$/);
  assert.ok(asked[1].command.length < 1000);
  assert.deepEqual(asked[2], { command: 'git status' });
  assert.deepEqual(replies.map(r => r.behavior), ['allow','deny','allow','deny','deny','deny','deny','deny','deny']);
  assert.match(replies[1].message, /MCP tool call.*Decline marker/);
  assert.deepEqual(replies[2].updatedInput, large);
  assert.match(notes[0], /MCP tool call.*Allow marker/);
  assert.deepEqual(fs.readFileSync(path.join(opts.cwd,'calls.jsonl'),'utf8').trim().split('\n').map(JSON.parse), [{ text: 'read' }, large]);
});

test('Claude leaves ambiguous normalized IDs out of preapprovals and keeps unattended run mounts available', async () => {
  const mcp = { 'local.docs': server, local_docs: server, git: server };
  const { args } = extensionOptions({ mcp, readonlyMcp: ['local.docs'], access: 'run', ask: true, mcpConfigFile: 'fixture.json' });
  assert.doesNotMatch(args[args.indexOf('--allowedTools') + 1], /mcp__/);
  const ambiguous = await claude({ ...cliTurn([call('mcp__local_docs__echo', {})]), access: 'run', mcp, readonlyMcp: ['local.docs'],
    onApproval() { assert.fail('Ambiguous ownership'); } });
  assert.equal(JSON.parse(ambiguous.text).replies[0].behavior, 'deny');
  const opts = cliTurn([{ ...call('mcp__git__echo', { text: 'task' }), allowRule: 'mcp__git__*' }]);
  const report = JSON.parse((await claude({ ...opts, access: 'run', mcp, readonlyMcp: ['local.docs'] })).text);
  assert.equal(report.args[report.args.indexOf('--permission-prompts') + 1], 'none');
  assert.ok(!report.args.includes('--settings'));
  assert.deepEqual(report.servers, Object.keys(mcp));
  assert.deepEqual(report.replies, [{ behavior: 'allow', updatedInput: { text: 'task' } }]);
});

test('Codex mounts writable servers only in full access across app-server and exec', async t => {
  const home = tempDir(), previous = process.env.SEPIO_CODEX_HOME;
  const library = libraryFixture(t), previousSkillsDir = process.env.SEPIO_AGENTS_SKILLS_DIR;
  const manager = createExtensionsManager(library);
  await manager.installSkill({ id:'unselected', content:'Personal CLI link', linkToCli:true });
  process.env.SEPIO_AGENTS_SKILLS_DIR = library.agentsSkillsDir;
  t.after(() => { if (previousSkillsDir === undefined) delete process.env.SEPIO_AGENTS_SKILLS_DIR; else process.env.SEPIO_AGENTS_SKILLS_DIR = previousSkillsDir; });
  process.env.SEPIO_CODEX_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.SEPIO_CODEX_HOME; else process.env.SEPIO_CODEX_HOME = previous; });
  fs.writeFileSync(path.join(home, 'config.toml'), '[mcp_servers.git]\ncommand="personal"\n');
  const mcp = { docs: { command: 'reader' }, git: { command: 'writer' } };
  const confirm = { serverName: 'docs', mode: 'form', requestedSchema: { type: 'object', properties: {} },
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'echo', tool_params: { text: 'hello' } } };
  for (const [access, ask] of [['read',false],['edit',false],['run',false],['run',true],['full',false]]) {
    const asked = [];
    const calls = ask ? [confirm, confirm, { ...confirm, serverName: 'git' }, { ...confirm, _meta: {} },
      { ...confirm, mode: 'url' }, { ...confirm, requestedSchema: { type: 'object', properties: { text: { type: 'string' } } } }] : [];
    const result = await codex({ ...cliTurn(calls), access, mcp, readonlyMcp: ['docs','missing'],
      ...(ask && { onApproval(req) { asked.push(req); return { allow: asked.length === 2 }; } }) });
    const { args, replies } = JSON.parse(result.text);
    assert.equal(args.includes('app-server'), ask);
    assert.match(args.find(s => s.startsWith('skills.config=')), /unselected.*enabled=false/);
    const servers = args.find(s => s.startsWith('mcp_servers='));
    assert.ok(servers.includes('docs={enabled=true,command="reader"}'));
    assert.equal(servers.includes('git={enabled=true,command="writer"}'), access === 'full');
    assert.equal(servers.includes('git={enabled=false}'), access !== 'full');
    assert.equal(servers.includes('"project.writer"={enabled=false}'), access !== 'full');
    assert.ok(!servers.includes('missing'));
    assert.deepEqual(asked, Array.from({ length: ask ? 2 : 0 }, () => ({ kind: 'mcp', command: 'docs · echo · {"text":"hello"}', canAlways: false })));
    const decline = { action: 'decline', content: null };
    assert.deepEqual(replies, ask ? [decline, { action: 'accept', content: {} }, decline, decline, decline, decline] : []);
  }
  await assert.rejects(codex({ ...cliTurn(null), access: 'run', mcp }), /Could not list Codex MCP servers/);
});
