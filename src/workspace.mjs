// 共享文件夹：所有成员（AI 和你）读写同一个文件夹。
// 每次 AI 发言前后各扫描一次，比对出它改了哪些文件，记入改动记录。
import { t as tr } from './i18n.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { WorkspaceHistory, sha256 } from './workspace-history.mjs';
import { merge3Strict } from './text-merge.mjs';
import { containsPath, physicalPath } from './paths.mjs';

export const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'out', '.next',
  '.nuxt', 'target', '.idea', '.vs', '.vscode', '.cache', '.gradle', 'bin', 'obj', '.dsh', '.codex', '.claude']);
const MAX_FILES = 3000;
const MAX_FILE_BYTES = 1024 * 1024;   // 超过 1MB 的文件不跟踪
const VERIFY_BYTES = 16 * 1024 * 1024;
const pathKey = p => ['win32', 'darwin'].includes(process.platform) ? p.toLowerCase() : p;

const toPosix = (p) => p.split(path.sep).join('/');

const SENSITIVE_NAMES = new Set(['.env', '.envrc', '.npmrc', '.pypirc', '.netrc', '.git-credentials', '.htpasswd', 'token.json']);
const ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template']);
// .env.* 和 SSH 密钥可带自定义后缀，但同名前缀的源码和文档仍可共享。
const SOURCE_OR_DOC_EXTENSIONS = new Set([
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'vue', 'svelte', 'css', 'scss', 'less', 'htm', 'html', 'xml',
  'py', 'pyi', 'pyw', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'swift', 'dart', 'cs', 'c', 'cc', 'cpp', 'cxx',
  'h', 'hh', 'hpp', 'hxx', 'm', 'mm', 'php', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'bat', 'cmd', 'lua', 'pl', 'r', 'sql',
  'md', 'mdx', 'markdown', 'rst', 'adoc', 'tex', 'pdf', 'doc', 'docx', 'odt', 'rtf',
]);

export function isSensitiveFile(relPath) {
  const name = path.win32.basename(relPath).toLowerCase();
  if (SOURCE_OR_DOC_EXTENSIONS.has(path.extname(name).slice(1))) return false;
  return SENSITIVE_NAMES.has(name) || (name.startsWith('.env.') && !ENV_TEMPLATES.has(name))
    || /\.(pem|key|p12|pfx|jks|keystore|secret|secrets)$/.test(name) || /^id_(rsa|ecdsa|ed25519|dsa)/.test(name)
    || (name.endsWith('.json') && (name.includes('credentials') || name.startsWith('service-account') || name.startsWith('client_secret')))
    || /^secrets\.(json|yaml|yml|toml|ini|txt)$/.test(name);
}

function snapshotPaths(root, candidates) {
  const paths = [...candidates];
  if (!paths.length) return paths;
  // ./ 让开头的冒号按文件名处理。Git 按输入原样返回相对于共享目录的路径。
  // 同时查共享文件夹本身：它整个躺在别的仓库的忽略目录里（比如开发时的 data/）时，忽略规则不是给它定的
  const input = Buffer.from(['.', ...paths.map(p => './' + p)].join('\0') + '\0');
  try {
    const output = execFileSync('git', ['check-ignore', '--stdin', '-z'], {
      cwd: root, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
      maxBuffer: Math.max(1024 * 1024, input.length * 2),
    });
    const ignored = new Set(output.split('\0'));
    if (ignored.has('.')) return paths;
    return paths.filter(p => !ignored.has('./' + p));
  } catch {
    return paths; // 1 表示没有命中；没有仓库、没有 Git 或其他错误也只应用文件名规则。
  }
}

function readText(abs) {
  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 8000).includes(0)) return null; // 二进制
  return buf.toString('utf8');
}

function fileStat(abs) {
  const st = fs.statSync(abs, { bigint: true, throwIfNoEntry: false });
  if (!st?.isFile() || st.size > MAX_FILE_BYTES) return null;
  return { size: Number(st.size), sizeBig: st.size, mtimeMs: Number(st.mtimeNs / 1000000n),
    mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, ino: st.ino };
}

function cacheEntry(abs, stat, sensitive = isSensitiveFile(abs)) {
  const entry = sensitive ? { hash: sha256(fs.readFileSync(abs)) } : { content: readText(abs) };
  // Nanosecond/BigInt fingerprints are process-local, outside serialized cache views.
  return Object.defineProperty(entry, 'stat', { value: stat });
}

const cacheValue = entry => entry?.hash ?? entry?.content ?? null;

export class Workspace extends WorkspaceHistory {
  /**
   * @param root        共享文件夹的绝对路径
   * @param historyFile 改动记录的保存位置
   */
  constructor(root, historyFile) {
    super(historyFile, isSensitiveFile);
    this.root = path.resolve(root);
    fs.mkdirSync(this.root, { recursive: true });
    this.cache = new Map();
    this.truncated = false;
    this.lastScan = 0;
    this.refresh();
  }

  /** 把相对路径解析成文件夹内的绝对路径；越界则报错。 */
  resolve(rel, { createOnly = false } = {}) {
    const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!clean || clean.split('/').some((s) => s === '..')) throw new Error(tr('文件路径不合法'));
    const abs = path.resolve(this.root, clean);
    // Exclusive creation never follows an existing final link. Still validate every parent.
    const target = createOnly ? path.dirname(abs) : abs;
    if (!containsPath(this.root, abs) || !containsPath(physicalPath(this.root), physicalPath(target))) {
      throw new Error(tr('只能访问共享文件夹里的文件'));
    }
    return abs;
  }

  scan() {
    const found = new Map();
    let truncated = false;
    const walk = (dir) => {
      if (found.size >= MAX_FILES) { truncated = true; return; }
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (found.size >= MAX_FILES) { truncated = true; return; }
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(abs);
        } else if (e.isFile()) {
          let st;
          try { st = fileStat(abs); } catch { continue; }
          if (st) found.set(toPosix(path.relative(this.root, abs)), st);
        }
      }
    };
    walk(this.root);
    this.truncated = truncated;
    return found;
  }

  /**
   * 重新扫描并更新缓存，返回与缓存相比的变化 [{ path, before, after }]。
   * 密钥文件按原始字节的摘要比较，其他二进制文件不跟踪内容。
   */
  refresh({ verifyContent = false, paths = [] } = {}) {
    const now = this.scan(), changes = [];
    const verified = new Set(Array.from(paths ?? [], pathKey));
    const verifyAll = verifyContent && [...now.values()].reduce((n, st) => n + st.size, 0) <= VERIFY_BYTES;
    const previousScan = this.lastScan;
    this.lastScan = Date.now();
    for (const [rel, st] of now) {
      const old = this.cache.get(rel), previous = old?.stat;
      if (!verifyAll && !old?.hash && !verified.has(pathKey(rel)) && Math.abs(st.mtimeMs - previousScan) > 2000
          && previous?.sizeBig === st.sizeBig && previous.mtimeNs === st.mtimeNs && previous.ctimeNs === st.ctimeNs && previous.ino === st.ino) continue;
      let entry;
      try { entry = cacheEntry(path.join(this.root, rel), st); } catch { continue; }
      this.updateCache(rel, entry, changes);
    }
    for (const rel of this.cache.keys()) if (!now.has(rel)) this.updateCache(rel, null, changes);
    return changes;
  }

  updateCache(rel, entry, changes) {
    const old = this.cache.get(rel);
    if (entry) this.cache.set(rel, entry);
    else this.cache.delete(rel);
    const before = cacheValue(old), after = cacheValue(entry);
    if (before !== after) changes.push({ path: rel, before, after, ...(old?.hash || entry?.hash ? { sensitive: true } : {}) });
  }

  refreshFile(rel) {
    const abs = this.resolve(rel), key = this.cacheKey(abs);
    if (key.split('/').slice(0, -1).some(dir => SKIP_DIRS.has(dir) || dir.startsWith('.'))) return [];
    const st = fileStat(abs), changes = [];
    this.updateCache(key, st && cacheEntry(abs, st, isSensitiveFile(key) || isSensitiveFile(physicalPath(abs))), changes);
    return changes;
  }

  cacheKey(abs) {
    const rel = toPosix(path.relative(this.root, abs));
    if (process.platform === 'linux' || this.cache.has(rel)) return rel;
    const key = pathKey(rel);
    for (const cached of this.cache.keys()) if (pathKey(cached) === key) return cached;
    return rel;
  }

  begin() {
    return this.record(this.refresh({ verifyContent: true }), '外部修改', { attribution: 'external' });
  }

  commit(by, msgId, { access, writeTrace, onExternal, onRecovered } = {}) {
    const changes = this.refresh({ verifyContent: true, paths: writeTrace?.paths });
    const paths = new Set((writeTrace?.paths ?? []).map(pathKey));
    const traced = !writeTrace?.ranCommand && (writeTrace?.tracked || paths.size > 0);
    const member = [], external = [];
    for (const c of changes) {
      if (access === 'read' || (traced && !paths.has(pathKey(c.path)))) external.push(c);
      else member.push(c);
    }
    this.queueRecord(external, '外部修改', { attribution: 'external' }, onExternal);
    const batch = this.queueRecord(member, by, { msgId, attribution: traced ? 'engine' : 'snapshot' });
    try { this.flushHistory(); }
    catch (err) {
      if (batch?.result) onRecovered?.(batch.result); // 已追加，但压缩失败。
      else if (batch) batch.onRecorded = onRecovered;
      throw err;
    }
    return batch?.result || [];
  }

  acceptCopy(rel) { this.refreshFile(rel); }

  list() {
    return [...this.scan()].map(([p, st]) => ({ path: p, size: st.size, mtimeMs: st.mtimeMs }))
      .sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'));
  }

  read(rel) {
    const abs = this.resolve(rel);
    const st = fs.statSync(abs);
    if (st.size > MAX_FILE_BYTES * 5) throw new Error(tr('文件太大，无法在软件里打开'));
    const text = readText(abs);
    if (text === null) throw new Error(tr('这是二进制文件，无法在软件里打开'));
    return text;
  }

  /** 由软件写入文件（你在编辑器里保存，或 API 型 AI 的文件块）。返回改动摘要。 */
  write(rel, content, by, { createOnly = false, ...extra } = {}) {
    const abs = this.resolve(rel, { createOnly });
    const key = this.cacheKey(abs);
    if (!createOnly) this.record(this.refreshFile(key), '外部修改', { attribution: 'external' });
    const sensitive = isSensitiveFile(key) || (!createOnly && isSensitiveFile(physicalPath(abs)));
    const before = createOnly ? null : cacheValue(this.cache.get(key) ?? (fs.existsSync(abs) ? cacheEntry(abs, null, sensitive) : null));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    try {
      fs.writeFileSync(abs, content, { encoding: 'utf8', flag: createOnly ? 'wx' : 'w' });
    } catch (e) {
      if (createOnly && e.code === 'EEXIST') throw Object.assign(new Error(tr('文件已存在')), { status: 409, conflict: true });
      throw e;
    }
    this.refreshFile(key);
    const after = sensitive ? sha256(content) : content;
    return this.record([{ path: key, before, after, sensitive }], by, extra);
  }

  /** 批量写入（不经过 begin，用于 AI 发言过程中，最后统一 commit）。 */
  writeRaw(rel, content) {
    const abs = this.resolve(rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }

  historyList() {
    return this.history.map((e) => this.summary(e)).reverse();
  }

  change(id) {
    const e = this.history.find((h) => h.id === id);
    if (!e) throw new Error(tr('找不到这条改动记录'));
    if (e.sensitive) return { ...this.summary(e), before: null, after: null, current: null };
    let current = null;
    try {
      if (!isSensitiveFile(physicalPath(this.resolve(e.path)))) current = this.read(e.path);
    } catch { current = null; }
    return { ...this.summary(e), ...this.readChangeContent(e), current };
  }

  /** 非重叠的后续修改可合并；覆盖冲突需要用户确认。 */
  undo(id, { force = false } = {}) {
    const e = this.history.find((h) => h.id === id);
    if (!e) throw Object.assign(new Error(tr('找不到这条改动记录')), { missingChange: true });
    if (e.sensitive) throw Object.assign(new Error(tr('密钥文件不保存内容，不能撤销')), { sensitive: true });
    const { before, after } = this.readChangeContent(e);
    const abs = this.resolve(e.path);
    if (isSensitiveFile(physicalPath(abs))) throw Object.assign(new Error(tr('密钥文件不保存内容，不能撤销')), { sensitive: true });
    this.record(this.refreshFile(e.path), '外部修改', { attribution: 'external' });
    const exists = fs.existsSync(abs);
    const current = exists && fs.statSync(abs).isFile() ? readText(abs) : null;
    let target = before, merged = false;
    if (!force && (current !== after || (after === null && exists))) {
      const result = before !== null && after !== null && current !== null && merge3Strict(after, current, before);
      if (!result?.ok) throw Object.assign(new Error(tr('这个文件在这次改动之后又被改过了，直接撤销会丢掉后面的修改。')), { conflict: true });
      target = result.text;
      merged = true;
    }
    if (target == null) fs.rmSync(abs, { force: true });
    else this.writeRaw(e.path, target);
    this.refreshFile(e.path);
    return this.record([{ path: e.path, before: current, after: target }], '我', { undoOf: e.id, merged });
  }

  /** 讨论串用：讨论可能和直接改文件的子任务并行，只读当前内容，不移动执行者的改动基线。 */
  readOnlySnapshot() {
    return snapshotPaths(this.root, this.list().map(f => f.path)).flatMap(rel => {
      if (isSensitiveFile(rel)) return [{ path: rel, content: null, sensitive: true }];
      try { return [{ path: rel, content: this.read(rel) }]; }
      catch { return []; } // 二进制或刚被执行者移走的文件
    });
  }

  /** 给 API 型 AI 用：密钥文件只列文件名。 */
  snapshot() {
    this.begin();
    return snapshotPaths(this.root, this.cache.keys()).map(p => this.cache.get(p).hash
      ? { path: p, content: null, sensitive: true } : { path: p, content: this.cache.get(p).content })
      .filter((f) => f.sensitive || f.content != null)
      .sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'));
  }
}
