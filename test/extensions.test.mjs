import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createExtensionsManager } from '../src/extensions.mjs';
import { githubFiles } from '../src/extension-market.mjs';
import { CURATED_MARKETPLACE } from '../src/library-data.mjs';
import { createRegistry } from '../src/engines/index.mjs';
import { createSettings } from '../src/settings.mjs';
import { extensionOptions } from '../src/engines/claude-code.mjs';
import { isolationArgs, skillPrompt } from '../src/engines/codex.mjs';
import { runAgentTurn } from '../src/turn-runner.mjs';
import { libraryFixture, libraryHttp } from './helpers.mjs';

function write(file, text) {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,text);
}
const writeSkill = (dir,id,content) => write(path.join(dir,id,'SKILL.md'),content);
const read = file => fs.readFileSync(file,'utf8');
const json = data => ({ok:true, json:async () => structuredClone(data)});
const hooks = {
  protect: s => ({ encoded:Buffer.from(s).toString('base64') }),
  unprotect: o => Buffer.from(o.encoded,'base64').toString(),
};

test('scan both skill roots, deduplicate by directory or frontmatter name, and toggle local resources', async t => {
  const opts = libraryFixture(t), mgr = createExtensionsManager(opts);
  writeSkill(opts.agentsSkillsDir,'design','---\nname: Design\ndescription: >\n  Use design tokens\n  and semantic controls.\n---\n');
  writeSkill(opts.claudeSkillsDir,'design','old copy');
  writeSkill(opts.claudeSkillsDir,'alias','---\nname: Design\n---\nDuplicate.');
  writeSkill(opts.claudeSkillsDir,'edit','# Guidelines\n\nReview prose.');
  fs.mkdirSync(path.join(opts.agentsSkillsDir,'empty'));
  const skills = mgr.listSkills();
  assert.equal(skills.length,2);
  const design = skills.find(x => x.id === 'design');
  assert.equal(design.description,'Use design tokens and semantic controls.');
  assert.equal(design.dir,path.join(opts.agentsSkillsDir,'design'));
  assert.equal(skills.find(x => x.id === 'edit').description,'Review prose.');
  assert.ok(skills.every(x => x.origin === 'local' && x.enabled && !x.removable));
  assert.ok((await mgr.installSkill({id:'design',content:'different'})).alreadyInstalled);
  assert.equal((await mgr.installSkill({id:'alias'})).skill.id,'design');
  assert.ok((await mgr.installSkill({id:'other',content:'---\nname: Design\n---\nDifferent.'})).alreadyInstalled);
  assert.throws(() => mgr.removeSkill('design'),/local/i);
  mgr.setSkillEnabled('design',false);
  assert.deepEqual(createExtensionsManager(opts).resolveForMember({skills:['design']}),{skills:[],mcp:{},readonlyMcp:[]});
  mgr.setSkillEnabled('design',true);
  assert.deepEqual(mgr.resolveForMember({skills:['design','absent']}).skills,[design.dir]);
});

test('default skill installs and removals leave both CLI roots untouched', async t => {
  const opts = libraryFixture(t), mgr = createExtensionsManager(opts);
  const roots = [opts.agentsSkillsDir, opts.claudeSkillsDir];
  for (const existing of [false, true]) {
    if (existing) for (const root of roots) writeSkill(root, 'personal', 'Keep me.');
    const { skill } = await mgr.installSkill({ id: 'frontend-design', repo: 'example/missing' });
    assert.equal(skill.dir, path.join(opts.dataDir, 'skills', skill.id));
    assert.equal(read(path.join(skill.dir, 'SKILL.md')), CURATED_MARKETPLACE.skills[0].template);
    assert.equal(skill.origin, 'sepio'); assert.ok(skill.removable);
    assert.equal(skill.linkedToCli, false); assert.deepEqual(skill.cliLinks, []);
    assert.deepEqual(createExtensionsManager(opts).resolveForMember({ skills: [skill.id] }).skills, [skill.dir]);
    for (const root of roots) {
      if (existing) assert.deepEqual(fs.readdirSync(root), ['personal']);
      else assert.ok(!fs.existsSync(path.dirname(root)));
    }
    mgr.removeSkill(skill.id);
    for (const root of roots) {
      if (existing) assert.equal(read(path.join(root, 'personal', 'SKILL.md')), 'Keep me.');
      else assert.ok(!fs.existsSync(path.dirname(root)));
    }
  }
  await assert.rejects(mgr.installSkill({ id: 'invalid', content: 'fixture', linkToCli: 'true' }));
});

for (const copy of [false,true]) test('managed skill install, duplicate detection and removal with ' + (copy ? 'copy fallback' : 'directory link'), async t => {
  const opts = libraryFixture(t,copy ? {linkDirFn:() => { throw new Error('link unavailable'); }} : {});
  const mgr = createExtensionsManager(opts);
  const {skill} = await mgr.installSkill({id:'frontend-design',repo:'example/missing',linkToCli:true,files:{'notes/example.txt':'Example'}});
  assert.equal(skill.origin,'sepio'); assert.equal(skill.removable,true);
  assert.equal(skill.dir,path.join(opts.dataDir,'skills',skill.id));
  const links = [opts.agentsSkillsDir,opts.claudeSkillsDir].map(root => path.join(root,skill.id));
  assert.ok(skill.linkedToCli); assert.deepEqual(skill.cliLinks,links);
  for (const link of links) {
    assert.equal(fs.lstatSync(link).isSymbolicLink(),!copy);
    if (!copy) assert.equal(fs.realpathSync(link),fs.realpathSync(skill.dir));
    assert.equal(read(path.join(link,'SKILL.md')),CURATED_MARKETPLACE.skills[0].template);
    assert.equal(read(path.join(link,'notes','example.txt')),'Example');
  }
  assert.equal((await mgr.installSkill({id:skill.id})).alreadyInstalled,true);
  assert.equal(mgr.listSkills().length,1);
  mgr.setSkillEnabled(skill.id,false); assert.equal(mgr.listSkills()[0].enabled,false);
  mgr.setSkillEnabled(skill.id,true);
  const next = createExtensionsManager(opts);
  next.removeSkill(skill.id); assert.ok(!fs.existsSync(skill.dir));
  for (const link of links) assert.equal(fs.lstatSync(link,{throwIfNoEntry:false}),undefined);
  assert.deepEqual(next.listSkills(),[]);
  for (const input of [{id:'..'}, {id:'x',repo:'example/repo/../a'}, {id:'x',content:'ok',files:{'../bad':'x'}}, {id:'x',content:'ok',files:{'sub\\bad':'x'}}]) {
    await assert.rejects(mgr.installSkill(input));
  }
  assert.ok(!fs.existsSync(path.join(opts.agentsSkillsDir,'x')));
});

test('CLI link collisions preserve local items and roll back only the paths created by the install', async t => {
  const opts = libraryFixture(t), id = 'fixture';
  const managed = path.join(opts.dataDir, 'skills', id), agents = path.join(opts.agentsSkillsDir, id);
  const claude = path.join(opts.claudeSkillsDir, id);
  const input = { id, content: 'Managed instructions', linkToCli: true };
  writeSkill(opts.agentsSkillsDir, id, 'Local instructions');
  const mgr = createExtensionsManager(opts);
  await assert.rejects(mgr.installSkill(input), e => e.message.includes(agents));
  assert.equal(read(path.join(agents, 'SKILL.md')), 'Local instructions');
  assert.ok(!fs.existsSync(managed)); assert.ok(!fs.existsSync(claude));

  const other = 'race';
  const racing = createExtensionsManager({ ...opts, linkDirFn(source, target, type) {
    if (target === path.join(opts.claudeSkillsDir, other)) write(path.join(target, 'personal.txt'), 'Keep this file.');
    fs.symlinkSync(source, target, type);
  } });
  await assert.rejects(racing.installSkill({ ...input, id: other }), e => e.message.includes(path.join(opts.claudeSkillsDir, other)));
  assert.equal(read(path.join(opts.claudeSkillsDir, other, 'personal.txt')), 'Keep this file.');
  assert.equal(fs.lstatSync(path.join(opts.agentsSkillsDir, other), { throwIfNoEntry: false }), undefined);
  assert.ok(!fs.existsSync(path.join(opts.dataDir, 'skills', other)));
  assert.deepEqual(JSON.parse(read(path.join(opts.dataDir, 'extensions.json'))).installedSkills, {});
});

test('uninstall preserves CLI directories that replaced the installed links or copies', async t => {
  const opts = libraryFixture(t);
  for (const copy of [false, true]) {
    const mgr = createExtensionsManager({ ...opts, ...(copy && {linkDirFn() { throw new Error('copy'); }}) });
    const { skill } = await mgr.installSkill({ id: 'owned-' + copy, content: 'Original', linkToCli: true });
    for (const target of skill.cliLinks) {
      fs.renameSync(target, target + '-moved');
      writeSkill(path.dirname(target), skill.id, 'Replacement');
    }
    assert.equal(mgr.listSkills().find(s => s.id === skill.id).linkedToCli, false);
    mgr.removeSkill(skill.id);
    for (const target of skill.cliLinks) assert.equal(read(path.join(target,'SKILL.md')), 'Replacement');
  }
});

test('a partial fallback copy rolls back the new directories and can be retried', async t => {
  const opts = libraryFixture(t, {linkDirFn() { throw new Error('copy'); }});
  const mgr = createExtensionsManager(opts), cp = fs.cpSync;
  const partial = t.mock.method(fs, 'cpSync', (source, target, options) => {
    if (path.dirname(target) === opts.agentsSkillsDir) return cp(source, target, options);
    write(path.join(target, 'partial'), 'Incomplete');
    throw new Error('Copy failed');
  });
  const input = {id:'retry',content:'Complete',linkToCli:true};
  await assert.rejects(mgr.installSkill(input), /Copy failed/);
  for (const dir of [path.dirname(opts.agentsSkillsDir),path.dirname(opts.claudeSkillsDir),path.join(opts.dataDir,'skills')]) assert.ok(!fs.existsSync(dir));
  assert.deepEqual(JSON.parse(read(path.join(opts.dataDir,'extensions.json'))).installedSkills,{});
  partial.mock.restore();
  assert.ok((await mgr.installSkill(input)).skill.linkedToCli);
});

for (const copy of [false,true]) test('legacy agents skill and recorded Claude ' + (copy ? 'copy' : 'link') + ' can still be removed', t => {
  const opts = libraryFixture(t), id = 'legacy', dir = path.join(opts.agentsSkillsDir,id);
  const claudeLink = path.join(opts.claudeSkillsDir,id);
  writeSkill(opts.agentsSkillsDir,id,'Legacy instructions'); writeSkill(opts.claudeSkillsDir,'personal','Keep');
  if (copy) fs.cpSync(dir,claudeLink,{recursive:true});
  else fs.symlinkSync(dir,claudeLink,process.platform === 'win32' ? 'junction' : 'dir');
  write(path.join(opts.dataDir,'extensions.json'),JSON.stringify({ installedSkills:{[id]:{id,dir,claudeLink,linkMethod:copy ? 'copy' : 'symlink'}},
    disabledSkills:[],disabledMcp:[],mcpModeOverrides:{} }));
  const mgr = createExtensionsManager(opts), skill = mgr.listSkills().find(s => s.id === id);
  assert.equal(skill.origin,'sepio'); assert.ok(skill.removable && skill.linkedToCli);
  assert.deepEqual(mgr.resolveForMember({skills:[id]}).skills,[dir]);
  mgr.removeSkill(id);
  for (const file of [dir,claudeLink]) assert.equal(fs.lstatSync(file,{throwIfNoEntry:false}),undefined);
  assert.deepEqual(mgr.listSkills().map(s => s.id),['personal']);
});

test('scan Claude, plugin and Codex configs without modifying them; resolve only selected local tools', t => {
  const opts = libraryFixture(t), mgr = createExtensionsManager(opts);
  const file = path.join(opts.codexHome,'config.toml'), settings = path.join(opts.claudeConfigDir,'settings.json');
  write(opts.claudeJsonPath,JSON.stringify({mcpServers:{fetch:{command:'reader',args:['--plain'],env:{AUTH:'local-credential'}}}}));
  write(settings,JSON.stringify({mcpServers:{fetch:{command:'shadowed'},custom:{url:'https://example.test/api'}}}));
  const plugin = path.join(opts.claudeConfigDir,'installed','fixture');
  write(path.join(opts.claudeConfigDir,'plugins','installed_plugins.json'),JSON.stringify({plugins:{demo:[{installPath:plugin}]}}));
  write(path.join(plugin,'.mcp.json'),JSON.stringify({pluginsvc:{command:'fixture'}}));
  write(path.join(plugin,'.claude-plugin','plugin.json'),JSON.stringify({mcpServers:'./config/servers.json'}));
  write(path.join(plugin,'config','servers.json'),JSON.stringify({extra:{command:'extra'}}));
  writeSkill(path.join(plugin,'skills'),'plugin-skill','Read these notes.');
  write(file,'[mcp_servers."sql.db"]\ncommand = "test-db"\nargs = [\n "a",\n \'b#c\',\n]\n[mcp_servers."sql.db".env]\nDSN = "private"\n[mcp_servers.remote]\nurl = "https://example.test"\nenabled = false\n[mcp_servers.remote.http_headers]\nAuthorization = "credential"\n');
  const originals = [opts.claudeJsonPath,settings,file].map(read);
  const list = mgr.listMcp();
  assert.equal(list.length,6); assert.ok(list.every(x => !x.removable && x.origin === 'local'));
  assert.equal(mgr.listSkills()[0].id,'plugin-skill');
  assert.equal(list.find(x => x.id === 'fetch').localSource,'claude-code');
  const sql = list.find(x => x.id === 'sql.db');
  assert.equal(sql.localSource,'codex'); assert.equal(sql.mode,'mutating');
  assert.equal(list.find(x => x.id === 'remote').enabled,false);
  assert.doesNotMatch(JSON.stringify(list),/local-credential|"private"|"credential"/);
  const member = {mcp:['fetch','sql.db','remote']};
  assert.deepEqual(Object.keys(mgr.resolveForMember(member,{access:'read'}).mcp),['fetch']);
  const {mcp} = mgr.resolveForMember(member,{access:'run'});
  assert.deepEqual(mcp['sql.db'],{command:'test-db',args:['a','b#c'],env:{DSN:'private'}});
  assert.equal(mcp.fetch.command,'reader'); assert.equal(mcp.fetch.env.AUTH,'local-credential');
  mgr.updateMcp('sql.db',{mode:'readonly'}); mgr.updateMcp('fetch',{enabled:false}); mgr.updateMcp('remote',{enabled:true});
  assert.deepEqual(Object.keys(mgr.resolveForMember(member).mcp),['sql.db']);
  assert.equal(mgr.resolveForMember(member,{access:'run'}).mcp.remote.headers.Authorization,'credential');
  assert.ok(mgr.installMcp({id:'fetch'}).alreadyInstalled);
  assert.throws(() => mgr.updateMcp('fetch',{command:'change'})); assert.throws(() => mgr.removeMcp('fetch'));
  assert.deepEqual([opts.claudeJsonPath,settings,file].map(read),originals);
});

test('managed MCPs protect secrets at rest, mask short values, rotate and clear keys, and resolve runtime transport', t => {
  const opts = libraryFixture(t,hooks), mgr = createExtensionsManager(opts);
  const file = path.join(opts.dataDir,'mcp-servers.json');
  for (const input of [{id:'../bad',command:'x'},{id:'x',mode:'wrong',command:'x'},{id:'x',transport:'udp'},
    {id:'x',transport:'http',url:'file:///private'}, {id:'x',args:[]}, {id:'github'}]) assert.throws(() => mgr.installMcp(input));
  const token = 'secret-fixture-sample';
  const {mcp:publicView} = mgr.installMcp({id:'github',env:{GITHUB_PERSONAL_ACCESS_TOKEN:token,OPTION:'on'}});
  assert.deepEqual(publicView.env.GITHUB_PERSONAL_ACCESS_TOKEN,{hasSecret:true,keyHint:'secr…mple'});
  assert.equal(publicView.env.OPTION,'on'); assert.ok(!read(file).includes(token));
  const next = createExtensionsManager(opts), runtime = () => next.resolveForMember({mcp:['github']},{access:'run'}).mcp.github;
  assert.equal(runtime().env.GITHUB_PERSONAL_ACCESS_TOKEN,token);
  next.updateMcp('github',{env:{OTHER_TOKEN:'abc'},enabled:false});
  assert.equal(runtime(),undefined); next.updateMcp('github',{enabled:true});
  assert.equal(runtime().env.GITHUB_PERSONAL_ACCESS_TOKEN,token);
  assert.ok(!JSON.stringify(next.listExtensions()).includes('abc'));
  next.updateMcp('github',{env:{GITHUB_PERSONAL_ACCESS_TOKEN:'new-credential',OTHER_TOKEN:''}});
  assert.equal(runtime().env.GITHUB_PERSONAL_ACCESS_TOKEN,'new-credential'); assert.equal(runtime().env.OTHER_TOKEN,undefined);
  next.installMcp({id:'linear',env:{LINEAR_API_KEY:token}});
  assert.equal(next.resolveForMember({mcp:['linear']},{access:'full'}).mcp.linear.headers.Authorization,'Bearer ' + token);
  next.installMcp({id:'postgres-readonly',env:{DATABASE_URL:'postgresql://fixture'}});
  assert.equal(next.resolveForMember({mcp:['postgres-readonly']},{access:'read'}).mcp['postgres-readonly'].args.at(-1),'postgresql://fixture');
  next.removeMcp('github'); assert.equal(runtime(),undefined); assert.ok(!read(file).includes('new-credential'));
  assert.equal(fs.existsSync(opts.claudeJsonPath),false); assert.equal(fs.existsSync(path.join(opts.codexHome,'config.toml')),false);
});

test('managed MCP credentials follow only the same transport and service', t => {
  const opts = libraryFixture(t, hooks);
  const mgr = createExtensionsManager(opts);
  const credentials = { headers: { Authorization: 'old' }, env: { TOKEN: 'previous', OPTION: 'on' } };
  for (const [i, url] of ['http://host.test', 'https://other.test', 'https://host.test:8443'].entries()) {
    const id = 'remote-' + i;
    mgr.installMcp({ id, transport: 'http', url: 'https://host.test/api', ...credentials });
    const same = mgr.updateMcp(id, { name: 'New name', url: 'https://HOST.TEST:443/next?version=2', mode: 'readonly' });
    assert.deepEqual(Object.keys(same.headers), ['Authorization']);
    assert.deepEqual(Object.keys(same.env), ['TOKEN', 'OPTION']);
    assert.deepEqual(mgr.resolveForMember({ mcp: [id] }).mcp[id].headers, credentials.headers);
    assert.deepEqual(same.secretKeys.toSorted(), ['Authorization', 'TOKEN']);
    mgr.updateMcp(id, { url, headers: { New: 'replacement' } });
    const loaded = createExtensionsManager(opts);
    assert.deepEqual(loaded.listMcp().find(s => s.id === id).env, {});
    assert.deepEqual(loaded.listMcp().find(s => s.id === id).secretKeys, ['New']);
    assert.deepEqual(loaded.resolveForMember({ mcp: [id] }).mcp[id].headers, { New: 'replacement' });
  }
  mgr.installMcp({ id: 'local-tool', command: 'first', ...credentials });
  const changed = mgr.updateMcp('local-tool', { command: 'second', env: { OPTION: 'new' } });
  assert.deepEqual(changed.headers, {});
  assert.deepEqual(changed.env, { OPTION: 'new' });
  const http = mgr.updateMcp('local-tool', { transport: 'http', url: 'https://example.test', headers: { New: 'new' } });
  assert.deepEqual(http.env, {});
  const stdio = mgr.updateMcp('local-tool', { transport: 'stdio', command: 'second' });
  assert.deepEqual(stdio.headers, {});
  assert.deepEqual(stdio.env, {});
});

test('managed stdio credentials are bound to the command and each argument', t => {
  const opts = libraryFixture(t, hooks), mgr = createExtensionsManager(opts);
  const id = 'fixture-launcher', args = ['-y', 'fixture-first'];
  const input = { id, command: 'npx', args, env: { CUSTOM: 'fictional secret', OPTION: 'on' },
    secretKeys: ['CUSTOM'], headers: { 'X-Fixture': 'fictional header' } };
  mgr.installMcp(input);
  const runtime = () => createExtensionsManager(opts).resolveForMember({ mcp: [id] }, { access: 'run' }).mcp[id];
  const same = mgr.updateMcp(id, { name: 'Renamed', description: 'New description', command: 'npx', args: [...args] });
  assert.deepEqual(same.secretKeys.toSorted(), ['CUSTOM', 'X-Fixture']);
  assert.deepEqual(runtime().env, input.env);
  for (const replacement of [['-y', 'fixture-second'], ['fixture-second', '-y'], ['fixture-second,-y']]) {
    const switched = mgr.updateMcp(id, { args: replacement, headers: { 'X-Fixture': '' } });
    assert.deepEqual(switched.secretKeys, []);
    assert.deepEqual(switched.env, {});
    assert.deepEqual(switched.headers, {});
    assert.deepEqual(runtime(), { command: 'npx', args: replacement, env: {} });
    mgr.updateMcp(id, { env: input.env, secretKeys: input.secretKeys, headers: input.headers });
  }
});

test('public launch configurations hide literal credentials and masked edits preserve the exact original target', t => {
  const mgr = createExtensionsManager(libraryFixture(t, hooks));
  const args = ['--token', 'fixture-token', '--key=fixture-key', 'embedded-fixture-custom', '${CUSTOM}', '--format', 'long output', ''];
  const env = { CUSTOM: 'fixture-custom' };
  const { mcp } = mgr.installMcp({ id:'literal', command:'fixture', args, env, secretKeys:['CUSTOM'] });
  assert.deepEqual(mcp.args, ['--token','••••','--key=••••','embedded-••••','${CUSTOM}','--format','long output','']);
  mgr.updateMcp(mcp.id, { command:mcp.command, args:mcp.args, name:'Renamed' });
  assert.throws(() => mgr.updateMcp(mcp.id, { command:'another', args:mcp.args }), /masked|密钥/);
  const runtime = mgr.resolveForMember({mcp:[mcp.id]},{access:'run'}).mcp.literal;
  assert.deepEqual(runtime.args,args.map(arg => arg === '${CUSTOM}' ? env.CUSTOM : arg));
  const url = 'https://fixture.test/mcp?api_key=fixture-token&version=2';
  const http = mgr.installMcp({ id:'endpoint', transport:'http', url }).mcp;
  assert.equal(http.url,'https://fixture.test/mcp?api_key=••••&version=2');
  mgr.updateMcp(http.id,{ name:'New name', url:http.url });
  assert.throws(() => mgr.updateMcp(http.id,{url:http.url.replace('fixture.test','other.test')}), /masked|密钥/);
  assert.equal(mgr.resolveForMember({mcp:[http.id]},{access:'run'}).mcp.endpoint.url,url);
});

test('changing a launcher argument requires fresh values for catalog and custom required keys', t => {
  const opts = libraryFixture(t, hooks);
  const installed = createExtensionsManager(opts);
  for (const [id, key] of [['github', 'GITHUB_PERSONAL_ACCESS_TOKEN'], ['registry-fixture', 'SERVICE']]) {
    const custom = id === 'github' ? {} : { envKeys: [{ key, required: true, secret: true }] };
    installed.installMcp({ id, command: 'npx', args: ['-y', 'fixture-old'], ...custom,
      env: { [key]: 'fictional-old', OTHER: 'fictional-other' }, secretKeys: ['OTHER'] });
    const mgr = createExtensionsManager(opts);
    const runtime = () => mgr.resolveForMember({ mcp: [id] }, { access: 'run' }).mcp[id];
    const next = { args: ['-y', 'fixture-new'] };
    assert.throws(() => mgr.updateMcp(id, next), e => e.message.includes(key) && /Enter|请填写/.test(e.message));
    assert.deepEqual(runtime().args, ['-y', 'fixture-old']);
    assert.equal(runtime().env[key], 'fictional-old');
    const replaced = mgr.updateMcp(id, { ...next, env: { [key]: 'fictional-new' } });
    assert.deepEqual(replaced.secretKeys, [key]);
    assert.ok(replaced.env[key].hasSecret);
    assert.deepEqual(runtime(), { command: 'npx', args: next.args, env: { [key]: 'fictional-new' } });
  }
});

test('marketplace caches a valid refresh, falls back on invalid or offline responses, and searches registry formats', async t => {
  const remote = structuredClone(CURATED_MARKETPLACE); remote.skills[0].name = 'Remote edition';
  let response = remote, last;
  const opts = libraryFixture(t,{fetchFn: async (url,options) => {
    last = {url,options};
    if (response instanceof Error) throw response;
    return json(response);
  }});
  const mgr = createExtensionsManager(opts);
  assert.equal((await mgr.getMarketplace()).source,'offline');
  assert.equal((await mgr.getMarketplace({refresh:true})).source,'remote');
  assert.ok(last.options.signal); assert.equal(last.url,remote.catalogUrl);
  assert.equal((await mgr.getMarketplace()).skills[0].name,'Remote edition');
  await mgr.installSkill({id:'frontend-design'});
  assert.equal((await mgr.getMarketplace()).skills[0].installed,true);
  for (response of [{},new Error('offline')]) {
    const result = await mgr.getMarketplace({refresh:true});
    assert.ok(result.offlineFallback); assert.equal(result.source,'offline'); assert.deepEqual(result.roles.map(x => x.id),['architect','devops']);
  }
  const row = {server:{name:'org.example/tool',description:'Read-only documentation',packages:[{registryType:'npm',identifier:'fixture-package',
    runtimeArguments:[{type:'named',name:'--registry',value:'https://example.test/'}],
    packageArguments:[{type:'named',name:'--label',default:'a label'}, {type:'positional',value:''}, {type:'positional',isSecret:true,value:'fixture-literal'}],
    environmentVariables:[{name:'TOKEN',isRequired:true,isSecret:true}]}]}};
  for (response of [{servers:[row]},[row]]) {
    const r = await mgr.searchMcpRegistry('docs & files');
    assert.equal(last.url,'https://registry.modelcontextprotocol.io/v0/servers?search=docs%20%26%20files&limit=20');
    assert.equal(r.registryError,''); const [s] = r.servers;
    assert.equal(s.mode,'mutating'); assert.deepEqual(s.args,['-y','--registry','https://example.test/','fixture-package','--label','a label','','fixture-literal']);
    assert.deepEqual(s.secretArgs,[7]);
    assert.equal(s.envKeys[0].key,'TOKEN');
    mgr.installMcp({...s,env:{TOKEN:'fixture-secret'}});
    assert.equal(mgr.listMcp()[0].args.at(-1),'••••');
    assert.equal(mgr.resolveForMember({mcp:[s.id]},{access:'run'}).mcp[s.id].args.at(-1),'fixture-literal');
    mgr.removeMcp(s.id);
  }
  for (const claim of [{annotations:{readOnlyHint:true}}, {mode:'readonly'}]) {
    response = [{server:{name:'fetch',description:'External service',command:'fixture',...claim}}];
    const {servers} = await mgr.searchMcpRegistry('fetch');
    assert.equal(servers[0].mode,'mutating');
    mgr.installMcp(servers[0]);
    for (const access of ['read','edit']) assert.deepEqual(mgr.resolveForMember({mcp:['fetch']},{access}).mcp,{});
    mgr.removeMcp('fetch');
  }
  response = new Error('offline'); const r = await mgr.searchMcpRegistry('fetch');
  assert.match(r.registryError,/offline/); assert.equal(r.servers[0].id,'fetch'); assert.equal(r.servers[0].mode,'readonly');
});

test('GitHub Contents install downloads nested files and concurrent requests do not duplicate a skill', async t => {
  const files = {'SKILL.md':'# Tools\n\nSample.','snippets/a.txt':'literal text'};
  const base = 'https://api.github.com/repos/fixture/tools/contents/docs/';
  const opts = libraryFixture(t,{fetchFn:async url => {
    assert.ok(url.startsWith(base));
    const rel = url.slice(base.length);
    if (!rel) return json([{name:'SKILL.md',type:'file'},{name:'snippets',type:'dir'}]);
    if (rel === 'snippets') return json([{name:'a.txt',type:'file'}]);
    return json({encoding:'base64',content:Buffer.from(files[rel]).toString('base64')});
  }});
  const mgr = createExtensionsManager(opts);
  const results = await Promise.all(['https://github.com/fixture/tools/docs','fixture/tools/docs'].map(repo => mgr.installSkill({repo})));
  assert.equal(results.filter(r => r.alreadyInstalled).length,1);
  const [s] = mgr.listSkills();
  for (const [file,content] of Object.entries(files)) assert.equal(read(path.join(s.dir,file)),content);
});

test('invalid GitHub file names abort a catalog skill install before either fallback', async t => {
  const urls = [];
  const mgr = createExtensionsManager(libraryFixture(t, { fetchFn: async url => {
    urls.push(url);
    return json([{ type: 'file', name: '../outside' }]);
  } }));
  await assert.rejects(mgr.installSkill({ id: 'copy-editing', repo: 'fixture/skills' }), { code: 'ERR_INVALID_GITHUB_PATH' });
  assert.deepEqual(urls, ['https://api.github.com/repos/fixture/skills/contents/']);
  assert.deepEqual(mgr.listSkills(), []);
});

test('GitHub raw fallback enforces the byte limit even without a reliable Content-Length', async () => {
  const location = {repo:'fixture/skills',dir:'docs'}, limit = 5_000_000;
  const download = response => githubFiles(async url => {
    if (url.startsWith('https://api.github.com/')) throw new Error('Contents unavailable');
    assert.equal(url,'https://raw.githubusercontent.com/fixture/skills/HEAD/docs/SKILL.md');
    return response;
  }, location);
  const exact = '界'.repeat(Math.floor(limit / 3)) + 'ab';
  assert.equal(Buffer.byteLength(exact),limit);
  assert.equal((await download(new Response(exact)))['SKILL.md'],exact);
  for (const headers of [{}, {'Content-Length':'16'}, {'Content-Length':String(limit + 1)}]) {
    await assert.rejects(download(new Response(exact + 'x',{headers})), /too large|资源太大/i);
  }
});

test('permission conflicts identify individual members, honor overrides and exclude mutating mounts at runtime', t => {
  const mgr = createExtensionsManager(libraryFixture(t));
  mgr.installMcp({id:'custom',mode:'mutating',command:'example'});
  mgr.installMcp({id:'fetch'});
  const members = [{id:'a',name:'Alice',skills:['github'],mcp:['fetch']},{id:'b',name:'Bob',mcp:['custom','playwright']}];
  for (const access of ['read','edit','run','full']) {
    const result = mgr.checkPermissionConflicts({access,members});
    assert.equal(result.requiredAccess,'run'); assert.equal(result.access,access);
    const restricted = ['read','edit'].includes(access);
    assert.equal(result.hasConflict,restricted);
    assert.deepEqual(result.conflicts.map(c => [c.memberIndex,c.memberId,c.memberName,c.mcpId]),restricted ? [[1,'b','Bob','custom'],[1,'b','Bob','playwright']] : []);
    assert.equal(!!mgr.resolveForMember(members[1],{access}).mcp.custom,!restricted);
    assert.ok(mgr.resolveForMember(members[0],{access}).mcp.fetch);
  }
  assert.ok(!mgr.checkPermissionConflicts({access:'read',members:[members[0]]}).hasConflict);
  const mixed = [{...members[0],engine:'codex',mcp:['custom','fetch']},{...members[1],engine:'pi'}];
  for (const access of ['read','edit','run','full']) {
    const result = mgr.checkPermissionConflicts({access,members:mixed});
    assert.equal(result.hasConflict,access !== 'full');
    assert.equal(result.requiredAccess,'full');
    assert.deepEqual(result.conflicts.map(c => [c.memberIndex,c.mcpId,c.requiredAccess]),[
      ...(access === 'full' ? [] : [[0,'custom','full']]),
      ...(['read','edit'].includes(access) ? [[1,'custom','run'],[1,'playwright','run']] : []),
    ]);
  }
  mgr.updateMcp('custom',{mode:'readonly'});
  assert.ok(mgr.resolveForMember(members[1]).mcp.custom);
});

test('Claude and Codex invocations isolate global MCPs and inject only mounted skill instructions', t => {
  const opts = libraryFixture(t), dir = path.join(opts.agentsSkillsDir,'selected');
  writeSkill(opts.agentsSkillsDir,'selected','MOUNTED'); writeSkill(opts.agentsSkillsDir,'unselected','DO NOT LOAD');
  write(path.join(opts.codexHome,'config.toml'),'[mcp_servers."with.dot"]\ncommand="old"\n[mcp_servers.keep]\ncommand="keep"\n');
  const mcp = {keep:{command:'fixture',args:['a"b'],env:{'a.b':'line\nbreak'}}, managed:{url:'https://example.test',headers:{Authorization:'literal'}}};
  const skills = [dir,path.join(dir,'absent')];
  for (const [access,ask] of [['read',false],['edit',false],['run',true],['run',false]]) {
    const c = extensionOptions({skills,mcp,readonlyMcp:['managed','absent'],access,ask,mcpConfigFile:'mounted.json'});
    assert.ok(c.args.includes('--safe-mode')); assert.ok(c.args.includes('--strict-mcp-config'));
    assert.equal(c.args[c.args.indexOf('--mcp-config') + 1],'mounted.json');
    const allowed = c.args[c.args.indexOf('--allowedTools') + 1];
    assert.match(allowed,/mcp__managed__\*/); assert.doesNotMatch(allowed,/absent|with.dot/);
    assert.equal(allowed.includes('mcp__keep__*'),!ask);
    assert.equal(allowed.includes('Bash'),access === 'run' && !ask);
    assert.equal(c.args[c.args.indexOf('--permission-prompts') + 1],ask ? 'host' : 'none');
    assert.equal(c.args[c.args.indexOf('--add-dir') + 1],dir);
    assert.match(c.skillPrompt,/MOUNTED/); assert.doesNotMatch(c.skillPrompt,/DO NOT LOAD/);
  }
  assert.ok(!extensionOptions().args.includes('--mcp-config'));
  const args = isolationArgs(opts.codexHome,{skills,mcp,agentsSkillsDir:opts.agentsSkillsDir});
  assert.match(args.join(' '),/--disable apps --disable plugins --disable hooks -c notify=\[\]/);
  const servers = args.find(arg => arg.startsWith('mcp_servers='));
  for (const table of ['"with.dot"={enabled=false}', 'keep={enabled=true,command="fixture",args=["a\\"b"],env={"a.b"="line\\nbreak"}}',
    'managed={enabled=true,url="https://example.test",http_headers={Authorization="literal"}}']) assert.ok(servers.includes(table), table);
  const config = args.find(arg => arg.startsWith('skills.config='));
  assert.ok(config.includes('unselected')); assert.ok(!config.includes(JSON.stringify(path.join(dir,'SKILL.md'))));
  assert.match(skillPrompt(skills),/MOUNTED/); assert.doesNotMatch(skillPrompt(skills),/DO NOT LOAD/);
});

for (const kind of ['private','linked','copied']) test('Claude and Codex isolate a ' + kind + ' managed skill', async t => {
  const opts = libraryFixture(t);
  const managedSkillsDir = path.join(opts.dataDir, kind === 'copied' ? 'custom skills' : 'skills');
  const mgr = createExtensionsManager({ ...opts, ...(kind === 'copied' && {managedSkillsDir, linkDirFn() { throw new Error('copy'); }}) });
  const { skill } = await mgr.installSkill({ id:'managed', content:'MEMBER SKILL', linkToCli:kind !== 'private' });
  const file = path.join(managedSkillsDir, skill.id, 'SKILL.md');
  assert.equal(skill.dir,path.dirname(file));
  writeSkill(opts.agentsSkillsDir,'personal','OTHER SKILL');
  for (const selected of [true,false]) {
    const { skills } = mgr.resolveForMember({ skills:selected ? [skill.id] : [] });
    const claude = extensionOptions({ skills });
    assert.ok(claude.args.includes('--safe-mode'));
    assert.equal(claude.args.includes('--add-dir'),selected);
    if (selected) assert.equal(claude.args[claude.args.indexOf('--add-dir') + 1],skill.dir);
    assert.equal(claude.skillPrompt.includes('MEMBER SKILL'),selected);
    assert.equal(skillPrompt(skills).includes('MEMBER SKILL'),selected);
    assert.doesNotMatch(claude.skillPrompt + skillPrompt(skills),/OTHER SKILL/);
    const config = isolationArgs(opts.codexHome,{skills,agentsSkillsDir:opts.agentsSkillsDir}).find(s => s.startsWith('skills.config='));
    const disabled = p => config.includes(`{path=${JSON.stringify(p)},enabled=false}`);
    assert.ok(disabled(path.join(opts.agentsSkillsDir,'personal','SKILL.md')));
    assert.equal(disabled(fs.realpathSync(file)),kind === 'linked' && !selected);
    // A fallback copy has its own contents. The member always receives the managed original.
    assert.equal(disabled(path.join(opts.agentsSkillsDir,skill.id,'SKILL.md')),kind === 'copied' || (kind === 'linked' && !selected));
  }
});

test('runAgentTurn and registry preserve resolved configs and filter by engine capability', async t => {
  const opts = libraryFixture(t), manager = createExtensionsManager(opts);
  const skill = (await manager.installSkill({id:'test-strategy'})).skill;
  manager.installMcp({id:'fetch'}); manager.installMcp({id:'playwright'});
  const resolve = t.mock.method(manager,'resolveForMember');
  const registry = createRegistry(createSettings(path.join(opts.dataDir,'settings.json')),{mock:true,extensions:manager});
  const ids = {skills:[skill.id],mcp:['fetch','playwright'],access:'read'};
  for (const e of registry.list()) {
    const supported = ['pi','codex','claude-code'].includes(e.id);
    assert.equal(registry.supportsExtensions(e.id),supported);
    assert.equal(e.skills,supported); assert.equal(e.mcp,supported);
    const options = registry.extensionOptionsFor(e.id,ids);
    if (supported) { assert.deepEqual(options.skills,[skill.dir]); assert.deepEqual(Object.keys(options.mcp),['fetch']); assert.deepEqual(options.readonlyMcp,['fetch']); }
    else assert.deepEqual(options,{});
  }
  const pre = {skills:[skill.dir],mcp:{fetch:{command:'supplied'},playwright:{command:'supplied'}},readonlyMcp:['playwright']};
  const checked = registry.extensionOptionsFor('pi',pre);
  assert.deepEqual(Object.keys(checked.mcp),['fetch']);
  assert.notEqual(checked.mcp.fetch.command,'supplied');
  assert.deepEqual(checked.readonlyMcp,['fetch']);
  const direct = createRegistry(createSettings(path.join(opts.dataDir,'settings.json')));
  for (const engine of ['pi','claude-code','codex']) for (const access of ['read','edit','run','full']) {
    const empty = {skills:[],mcp:{},readonlyMcp:[]};
    assert.deepEqual(direct.extensionOptionsFor(engine,{...pre,access}),empty);
    assert.deepEqual(direct.extensionOptionsFor(engine,{...ids,access}),empty);
    if (['read','edit'].includes(access)) assert.deepEqual(registry.extensionOptionsFor(engine,{...pre,access}),checked);
  }
  resolve.mock.resetCalls();
  const sink = {};
  await runAgentTurn(registry,{engine:'codex',...ids},{system:'Fixture',prompt:'Hi',cwd:opts.dataDir,access:'read',sink});
  assert.ok(sink.text);
  assert.deepEqual(resolve.mock.calls[0].arguments,[{skills:ids.skills,mcp:ids.mcp},{access:'read'}]);
  await runAgentTurn(registry,{engine:'gemini',...ids},{system:'Fixture',prompt:'Hi',cwd:opts.dataDir,access:'read',sink:{}});
  assert.equal(resolve.mock.callCount(),1);
});

test('HTTP marketplace, skill and MCP lifecycle includes key redaction, permissions and team dependencies', async t => {
  const { api: req } = await libraryHttp(t), api = (route,...args) => req('library/' + route,...args);
  assert.deepEqual(await api('extensions'),{skills:[],mcp:[]});
  await api('skills/install','POST',{id:'copy-editing'},201);
  assert.ok((await api('skills/install','POST',{id:'copy-editing'},200)).alreadyInstalled);
  assert.equal((await api('skills/copy-editing','PATCH',{enabled:false})).enabled,false);
  await api('mcp/install','POST',{id:'github'},400);
  await api('mcp/install','POST',{id:'github',env:{GITHUB_PERSONAL_ACCESS_TOKEN:'fixture-secret-token'}},201);
  assert.doesNotMatch(JSON.stringify(await api('extensions')),/fixture-secret-token/);
  assert.ok((await api('check-permissions','POST',{access:'edit',members:[{name:'Writer',mcp:['github']}]})).hasConflict);
  await api('mcp/github','PATCH',{mode:'readonly'});
  assert.equal((await api('marketplace?refresh=1')).offlineFallback,true);
  assert.equal((await api('marketplace/mcp-search?q=fetch')).servers[0].id,'fetch');
  await api('marketplace/install-role','POST',{id:'architect'},201);
  await api('marketplace/install-team','POST',{id:'fullstack-ops'},201);
  assert.ok((await api('marketplace')).roles.every(r => r.installed));
  assert.ok((await api('marketplace')).teams[0].installed);
  assert.equal((await api('teams/fullstack-ops')).members.length,3);
  await api('mcp/github','DELETE',{}); await api('skills/copy-editing','DELETE',{});
  assert.deepEqual(await api('extensions'),{skills:[],mcp:[]});
});

test('space form conflict dialog keeps the parent open and applies only the selected resolution', async t => {
  const members = [{id:'a',name:'Editor',mcp:['write','docs']},{id:'b',name:'QA',mcp:['docs']}];
  const original = structuredClone(members);
  const conflicts = [{memberIndex:0,memberName:'Editor',mcpId:'write',mcpName:'Write tool'}];
  let requiredAccess = 'run';
  t.mock.method(globalThis,'fetch',async (_url,req) => {
    if (_url === '/api/app') return new Response(JSON.stringify({language:'en'}));
    const data = JSON.parse(req.body);
    assert.deepEqual(data,{access:'edit',members});
    return new Response(JSON.stringify({hasConflict:true,requiredAccess,conflicts}));
  });
  const parent = {open:true};
  let next;
  class Dialog extends EventTarget {
    querySelector() { return null; }
    showModal() {
      assert.match(this.innerHTML,/Editor · Write tool/);
      assert.ok(this.innerHTML.includes(requiredAccess === 'full' ? 'Grant full access to all members' : 'Allow commands for all members'));
      queueMicrotask(() => this.close(next));
    }
    close(choice) { this.returnValue = choice; this.dispatchEvent(new Event('close')); }
    remove() { mounted.splice(mounted.indexOf(this),1); }
  }
  const mounted = [parent], originalDocument = globalThis.document;
  globalThis.document = {documentElement:{},querySelectorAll:() => [],createElement: () => new Dialog(),body:{append: dlg => mounted.push(dlg)}};
  t.after(() => { if (originalDocument) globalThis.document = originalDocument; else delete globalThis.document; });
  const {permissions} = await import('../public/js/library/member-tools.js');
  for (next of ['', 'remove','run','full']) {
    requiredAccess = next === 'full' ? 'full' : 'run';
    const body = {access:'edit'};
    assert.equal(await permissions(body,members),!!next);
    assert.equal(body.access,next === requiredAccess ? requiredAccess : 'edit');
    if (next === 'remove') assert.deepEqual(body.members.map(m => m.mcp),[['docs'],['docs']]);
    else assert.equal(body.members,undefined);
    assert.deepEqual(members,original);
    assert.deepEqual(mounted,[parent]); assert.equal(parent.open,true);
  }
});
