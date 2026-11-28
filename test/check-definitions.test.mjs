import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readCheckDefinitions, confirmCommandPaths } from '../src/check-definitions.mjs';
import { tempDir, testInChinese as test } from './helpers.mjs';

test('指纹覆盖根配置、递归脚本、简单相对路径及缺失文件，跳过隐藏和构建目录', () => {
  const cwd = tempDir();
  const write = (file, bytes) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), bytes);
  };
  const scripts = ['a.sh', 'x/b.BASH', 'x/y/c.bat', 'x/y/z/d.CMD', 'x/e.ps1'];
  const named = ['settings.gradle.fixture', 'scripts/with spaces.cjs', 'tools/check', 'cfg/options.ini'];
  const skipped = ['sub/package.json', 'node_modules/lint.sh', 'build/build.cmd', '.cache/private.ps1', 'src/tests.cjs'];
  const bytes = Buffer.from([0xff, 0x00, 0x80]);
  for (const file of [...scripts, ...named, ...skipped]) write(file, bytes);
  const commands = ['node "scripts/with spaces.cjs" && ./tools/check --config=cfg/options.ini', 'node .\\later.cjs'];
  const base = readCheckDefinitions(cwd, commands);
  const hash = createHash('sha256').update(bytes).digest('hex');
  for (const file of [...scripts, ...named]) assert.equal(base[file], hash, file);
  for (const file of skipped) assert.ok(!Object.hasOwn(base, file), file);
  for (const file of ['package.json', 'Makefile', 'GNUmakefile', 'pyproject.toml', 'setup.py', 'setup.cfg', 'tox.ini',
    'noxfile.py', 'justfile', 'Taskfile.yml', 'Taskfile.yaml', 'Cargo.toml', 'build.rs', 'composer.json', 'Rakefile',
    'Gemfile', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'pom.xml', 'CMakeLists.txt',
    '.npmrc', 'deno.json', 'bunfig.toml', 'later.cjs']) assert.equal(base[file], null, file);
  if (process.platform !== 'win32') assert.equal(base.makefile, null);

  fs.unlinkSync(path.join(cwd, 'x/b.BASH'));
  write('new.sh', bytes);
  write('package.json', '{}');
  const extended = confirmCommandPaths(cwd, ['node src/tests.cjs', './new.sh'], base);
  assert.equal(extended['src/tests.cjs'], hash);
  assert.equal(extended['package.json'], null);
  assert.ok(!Object.hasOwn(extended, 'new.sh'));
  const current = readCheckDefinitions(cwd, commands, extended);
  assert.equal(current['x/b.BASH'], null);
  assert.equal(current['new.sh'], hash);
  assert.notEqual(current['package.json'], base['package.json']);
});

test('自动发现的脚本超过上限时拒绝使用不完整的指纹', () => {
  const cwd = tempDir();
  for (let i = 0; i <= 1000; i++) fs.writeFileSync(path.join(cwd, String(i) + '.sh'), '');
  assert.throws(() => readCheckDefinitions(cwd, ['echo fixture']), /超过 1000/);
});

test('递归扫描跳过外部目录链接，命令直接点名越界文件时拒绝读取', () => {
  const cwd = tempDir(), outside = tempDir();
  fs.writeFileSync(path.join(outside, 'sample.sh'), 'fictional');
  fs.symlinkSync(outside, path.join(cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.ok(!Object.hasOwn(readCheckDefinitions(cwd, ['echo fixture']), 'linked/sample.sh'));
  assert.throws(() => readCheckDefinitions(cwd, ['sh linked/sample.sh']), /只能访问共享文件夹/);
});

if (process.platform === 'win32') {
  test('Windows 上同一路径改变大小写后仍使用原确认的指纹', () => {
    const cwd = tempDir(), original = 'Rule.cjs', alias = 'RULE.CJS';
    fs.writeFileSync(path.join(cwd, original), 'first');
    const baseline = readCheckDefinitions(cwd, ['node ' + original]);
    fs.writeFileSync(path.join(cwd, alias), 'second');
    const approved = confirmCommandPaths(cwd, ['node ' + alias], baseline);
    const current = readCheckDefinitions(cwd, ['node ' + alias], approved);
    assert.ok(!Object.hasOwn(approved, alias) && !Object.hasOwn(current, alias));
    assert.notEqual(current[original], approved[original]);
  });
}
