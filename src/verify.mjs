// 已确认的命令按原文交给系统 shell。输出按字节截尾，错误首行单独保留用于比较。
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';
import { AbortedError, isWin, killTree } from './engines/proc.mjs';
import { t as tr } from './i18n.mjs';

const TAIL = 20 * 1024;
const credentialName = /^AWS_|(?:^|_)(?:API_?KEY|TOKEN|PASSWORD|PRIVATE_KEY|CREDENTIALS)$|(?:^|_)(?:SECRET|ACCESS_KEY)/i;

function checkEnvironment() {
  const env = Object.create(null);
  const seen = new Set();
  for (const name of Object.keys(process.env)) {
    const key = isWin ? name.toUpperCase() : name;
    if (credentialName.test(name) || seen.has(key)) continue;
    env[name] = process.env[name];
    seen.add(key);
  }
  return env;
}

const errorLine = /\b(?:error\w*|fail(?:ed|ure)?|exception|fatal|not ok)\b|\w+Error:|^[✖×]|错误|失败/i;

function firstLines(onError) {
  const decoder = new StringDecoder('utf8');
  let partial = '', first = '', error = '';
  function line(s) {
    const clean = stripVTControlCharacters(s).trim();
    first ||= clean;
    if (!error && errorLine.test(clean)) { error = clean; onError(clean); }
  }
  return {
    add(chunk) {
      if (error) return;
      const lines = decoder.write(chunk).split(/\r\n|[\r\n]/);
      lines[0] = partial + lines[0];
      partial = lines.pop().slice(0, 2048);
      for (const s of lines) line(s.slice(0, 2048));
    },
    end() { line(partial + decoder.end()); return { first, error }; },
  };
}

function signature(cmd, line) {
  const normalized = line
    .replace(/(["'])(?:[a-z]:[\\/]|\/|\\\\).*?\1/gi, '<path>')
    .replace(/(?:[a-z]:[\\/]|\\\\|\.{0,2}\/)[^\s"'(),]+/gi, '<path>')
    .replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
  return JSON.stringify([cmd, normalized]);
}

function runOne(cwd, cmd, timeout, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortedError());
    // Windows 用 cmd.exe，停的时候 taskkill /T 连子进程一起结束；其他系统放进单独的进程组，整组结束
    const child = spawn(cmd, { cwd, env: checkEnvironment(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], shell: true, detached: !isWin });
    let tail = Buffer.alloc(0), problem = '', firstError = '';
    const onError = s => { firstError ||= s; };
    const stdout = firstLines(onError), stderr = firstLines(onError);
    function append(bytes) {
      tail = bytes.length >= TAIL ? Buffer.from(bytes.subarray(-TAIL))
        : Buffer.concat([tail.subarray(Math.max(0, tail.length + bytes.length - TAIL)), bytes]);
    }
    function stop() {
      if (isWin) killTree(child);
      else if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
      }
    }
    for (const [stream, lines] of [[child.stdout, stdout], [child.stderr, stderr]]) {
      stream.on('data', bytes => { append(bytes); lines.add(bytes); });
    }
    signal?.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(() => { problem = tr('检查命令超时'); stop(); }, timeout);
    child.on('error', e => { problem = e.message; });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) return reject(new AbortedError());
      if (problem) append(Buffer.from('\n' + problem));
      code = problem ? -1 : code ?? -1;
      const a = stdout.end(), b = stderr.end();
      const diagnostic = problem || firstError || b.first || a.first;
      const sig = code === 0 ? null : diagnostic ? signature(cmd, diagnostic) : JSON.stringify([cmd, 'exit', code]);
      // A truncated UTF-8 prefix may begin in the middle of a character.
      let start = 0;
      while (start < tail.length && (tail[start] & 0xc0) === 0x80) start++;
      resolve({ cmd, code, out: tail.toString('utf8', start), sig });
    });
  });
}

export async function runChecks({ cwd, commands, timeout = 600_000, signal }) {
  const results = [];
  for (const cmd of commands) results.push(await runOne(cwd, cmd, timeout, signal));
  return results;
}

export function sameFailure(a, b) {
  return !!a?.sig && a.code !== 0 && b?.code !== 0 && a.cmd === b?.cmd && a.sig === b.sig;
}
