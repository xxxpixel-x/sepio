import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runChecks, sameFailure } from '../src/verify.mjs';
import { tempDir, testInChinese as test, until } from './helpers.mjs';

test('检查子进程只移除凭据类变量，保留 PATH 和自定义工具链环境', async t => {
  const cwd = tempDir();
  const hidden = ['FAKE_API_KEY', 'fixture_aPiKeY', 'Fixture_ToKen', 'FIXTURE_SECRET_FILE', 'fixture_password',
    'fixture_ACCESS_KEY_ID', 'AWS_SEPIO_FIXTURE', 'AZURE_SEPIO_FIXTURE_SECRET', 'SEPIO_FIXTURE_TOKEN'];
  const normal = 'SEPIO_FIXTURE_TOOLCHAIN';
  for (const name of [...hidden, normal]) process.env[name] = 'fictional-test-value';
  t.after(() => { for (const name of [...hidden, normal]) delete process.env[name]; });
  fs.writeFileSync(path.join(cwd, 'environment.cjs'), [
    "const assert = require('node:assert/strict');",
    'for (const key of ' + JSON.stringify(hidden) + ') assert.equal(process.env[key], undefined);',
    'assert.equal(process.env.' + normal + ', "fictional-test-value");',
    'assert.ok(process.env.PATH);',
    'if (process.platform === "win32") assert.equal(Object.keys(process.env).filter(k => k.toUpperCase() === "PATH").length, 1);',
  ].join('\n'));
  const [check] = await runChecks({ cwd, commands: ['node environment.cjs'] });
  assert.equal(check.code, 0, check.out);
  assert.equal(process.env.FAKE_API_KEY, 'fictional-test-value');
});

test('shell 命令在指定目录按顺序运行，失败后继续，npm 脚本也能运行', async () => {
  const cwd = path.join(tempDir(), 'example with spaces');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'node end.cjs' } }));
  fs.writeFileSync(path.join(cwd, 'first.cjs'), "require('node:fs').writeFileSync('one', 'fixture'); console.error('example failure'); process.exitCode = 2;");
  fs.writeFileSync(path.join(cwd, 'end.cjs'), "console.log(require('node:fs').readFileSync('one', 'utf8')); console.error('end');");
  const commands = ['node first.cjs', 'npm test'];
  const [a, b] = await runChecks({ cwd, commands });
  assert.deepEqual([a.cmd, b.cmd], commands);
  assert.deepEqual([a.code, b.code], [2, 0]);
  assert.match(a.out, /example failure/);
  assert.match(b.out, /fixture[\s\S]*end/);
  assert.ok(a.sig);
  assert.equal(b.sig, null);
  assert.deepEqual(await runChecks({ cwd, commands: [] }), []);
});

test('错误首行独立于 20 KiB 输出末尾，归一化数字和两种路径，区分命令和错误', async () => {
  const cwd = tempDir(), cmd = 'node fixture.cjs';
  async function check(message, command = cmd) {
    fs.writeFileSync(path.join(cwd, 'fixture.cjs'), [
      // 错误行也写到 stdout：两条管道的到达顺序不固定，混在一起时错误行可能落进末尾 20 KiB。
      "console.log('starting');", 'console.log(' + JSON.stringify(message) + ');',
      "console.log('中'.repeat(20000));", "console.log('tail');", 'process.exitCode = 7;',
    ].join('\n'));
    return (await runChecks({ cwd, commands: [command] }))[0];
  }
  const a = await check('Error: missing "C:\\fictional project\\run-823.txt" on line 41');
  const b = await check('Error: missing "/tmp/demo file/run-100.txt" on line 2');
  assert.ok(Buffer.byteLength(a.out) <= 20 * 1024);
  assert.ok(a.out.endsWith('tail\n') && !a.out.includes('starting') && !a.out.includes('Error:'));
  assert.ok(sameFailure(a, b));
  assert.ok(!sameFailure(a, await check('Error: wrong encoding')));
  assert.ok(!sameFailure(b, await check('Error: missing "/tmp/sample" on line 3', 'node ./fixture.cjs')));
  assert.ok(!sameFailure(a, { ...a, code: 0 }));
});

test('20 KiB 输出从中文和 emoji 中间截断时丢掉残缺前缀，中间的无效字节不挤掉正常文本', async () => {
  const cwd = tempDir(), limit = 20 * 1024;
  fs.writeFileSync(path.join(cwd, 'print.cjs'), "process.stdout.write(require('node:fs').readFileSync('output.bin'));");
  async function tail(bytes) {
    fs.writeFileSync(path.join(cwd, 'output.bin'), bytes);
    const [result] = await runChecks({ cwd, commands: ['node print.cjs'] });
    assert.equal(result.code, 0);
    return result.out;
  }
  for (const char of ['😀', '中']) {
    const suffix = 'A'.repeat(limit - Buffer.byteLength(char) + 1);
    const out = await tail(Buffer.from('prefix' + char + suffix));
    assert.equal(out, suffix);
    assert.ok(Buffer.byteLength(out) <= limit);
  }
  const bytes = Buffer.alloc(limit, 0x41);
  bytes[20] = 0xff;
  assert.equal(await tail(bytes), bytes.toString('utf8'));
});

test('超时是失败；取消结束活动进程，也不会启动清单的下一条', async () => {
  const cwd = tempDir();
  fs.writeFileSync(path.join(cwd, 'slow.cjs'), "const fs = require('node:fs'); fs.writeFileSync('started', 'yes'); setTimeout(() => fs.writeFileSync('late', 'yes'), 950);");
  const cmd = 'node slow.cjs';
  const [timedOut] = await runChecks({ cwd, commands: [cmd], timeout: 160 });
  assert.notEqual(timedOut.code, 0);
  assert.match(timedOut.out, /超时/);
  fs.rmSync(path.join(cwd, 'started'), { force: true });
  const ctl = new AbortController();
  const work = runChecks({ cwd, commands: [cmd, 'echo unexpected > next'], signal: ctl.signal });
  await until(() => fs.existsSync(path.join(cwd, 'started')), Boolean);
  ctl.abort();
  await assert.rejects(work, e => e.aborted);
  await sleep(1000);
  assert.ok(!fs.existsSync(path.join(cwd, 'late')) && !fs.existsSync(path.join(cwd, 'next')));
});
