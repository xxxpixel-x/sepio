// 共享文件夹：所有成员（AI 和你）读写同一个文件夹。
// 每次 AI 发言前后各扫描一次，比对出它改了哪些文件，记入改动记录。
import { t as tr } from './i18n.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { containsPath, physicalPath } from './paths.mjs';

export const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'out', '.next',
  '.nuxt', 'target', '.idea', '.vs', '.vscode', '.cache', '.gradle', 'bin', 'obj', '.dsh', '.codex', '.claude']);
const MAX_FILES = 3000;
const MAX_FILE_BYTES = 1024 * 1024;   // 超过 1MB 的文件不跟踪
const MAX_HISTORY = 500;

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

const sha256 = (content) => createHash('sha256').update(content).digest('hex');

function cacheEntry(abs, stat) {
  return isSensitiveFile(abs) ? { ...stat, hash: sha256(fs.readFileSync(abs)) } : { ...stat, content: readText(abs) };
}

const cacheValue = (entry) => entry?.hash ?? entry?.content ?? null;

function sensitiveMetadata(entry) {
  const { before, after, added, removed, ...metadata } = entry;
  return { ...metadata, sensitive: true,
    created: 'before' in entry ? before == null : metadata.created ?? true,
    deleted: 'after' in entry ? after == null : metadata.deleted ?? true };
}

/** 统计一次改动增删了多少行（足够用于列表展示，不追求精确 diff）。 */
function lineStats(before, after) {
  const a = (before ?? '').split('\n');
  const b = (after ?? '').split('\n');
  const count = new Map();
  for (const l of a) count.set(l, (count.get(l) || 0) + 1);
  let common = 0;
  for (const l of b) {
    const c = count.get(l);
    if (c) { common++; count.set(l, c - 1); }
  }
  return { added: before == null ? b.length : b.length - common, removed: after == null ? a.length : a.length - common };
}

export class Workspace {
  /**
   * @param root        共享文件夹的绝对路径
   * @param historyFile 改动记录的保存位置
   */
  constructor(root, historyFile) {
    this.root = path.resolve(root);
    this.historyFile = historyFile;
    fs.mkdirSync(this.root, { recursive: true });
    this.cache = new Map(); // rel -> { size, mtimeMs, content 或 hash }
    this.truncated = false;
    try { this.history = JSON.parse(fs.readFileSync(historyFile, 'utf8')); } catch { this.history = []; }
    let migrated = false;
    for (const [i, e] of this.history.entries()) {
      if (isSensitiveFile(e.path) && (!e.sensitive || 'before' in e || 'after' in e || 'added' in e || 'removed' in e)) {
        this.history[i] = sensitiveMetadata(e);
        migrated = true;
      }
    }
    if (migrated) this.saveHistory();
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
          try { st = fs.statSync(abs); } catch { continue; }
          if (st.size <= MAX_FILE_BYTES) found.set(toPosix(path.relative(this.root, abs)), { size: st.size, mtimeMs: st.mtimeMs });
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
  refresh() {
    const now = this.scan();
    const changes = [];
    for (const [rel, st] of now) {
      const old = this.cache.get(rel);
      if (old && !old.hash && old.size === st.size && old.mtimeMs === st.mtimeMs) continue;
      let entry;
      try { entry = cacheEntry(path.join(this.root, rel), st); } catch { continue; }
      this.cache.set(rel, entry);
      const before = cacheValue(old), after = cacheValue(entry);
      if (before !== after) changes.push({ path: rel, before, after });
    }
    for (const [rel, old] of this.cache) {
      if (!now.has(rel)) {
        this.cache.delete(rel);
        const before = cacheValue(old);
        if (before !== null) changes.push({ path: rel, before, after: null });
      }
    }
    return changes;
  }

  /** 把一批变化记入改动记录（by = 谁改的）。返回记录摘要。 */
  record(changes, by, extra = {}) {
    const out = [];
    for (const c of changes) {
      if (c.before === c.after) continue;
      const change = { ...extra, id: randomUUID().slice(0, 12), ts: Date.now(), by, path: c.path, before: c.before, after: c.after };
      const entry = isSensitiveFile(c.path) ? sensitiveMetadata(change) : { ...change, ...lineStats(c.before, c.after) };
      this.history.push(entry);
      out.push(this.summary(entry));
    }
    if (out.length) {
      if (this.history.length > MAX_HISTORY) this.history = this.history.slice(-MAX_HISTORY);
      this.saveHistory();
    }
    return out;
  }

  summary(e) {
    const detail = e.sensitive ? { sensitive: true, created: e.created, deleted: e.deleted }
      : { added: e.added, removed: e.removed, created: e.before == null, deleted: e.after == null };
    return { id: e.id, ts: e.ts, by: e.by, path: e.path, ...detail, undoOf: e.undoOf, msgId: e.msgId };
  }

  saveHistory() {
    try {
      fs.mkdirSync(path.dirname(this.historyFile), { recursive: true });
      fs.writeFileSync(`${this.historyFile}.tmp`, JSON.stringify(this.history), 'utf8');
      fs.renameSync(`${this.historyFile}.tmp`, this.historyFile);
    } catch (e) {
      console.error(tr('保存改动记录失败：'), e.message);
    }
  }

  /** AI 发言前：吸收在此之前别人（例如你在外部编辑器里）做的改动，记为“外部”。 */
  begin() {
    const outside = this.refresh();
    return outside.length ? this.record(outside, '外部修改') : [];
  }

  /** AI 发言后：找出它改了什么并记下来。 */
  commit(by, msgId) {
    return this.record(this.refresh(), by, { msgId });
  }

  /** 用户刚复制的文件单独纳入基线，不能顺便吸收正在进行的 AI 修改。 */
  acceptCopy(rel) {
    const abs = this.resolve(rel);
    const key = toPosix(path.relative(this.root, abs));
    if (!fs.existsSync(abs)) { this.cache.delete(key); return; }
    if (key.split('/').slice(0, -1).some((dir) => SKIP_DIRS.has(dir) || dir.startsWith('.'))) return;
    const { size, mtimeMs } = fs.statSync(abs);
    if (size <= MAX_FILE_BYTES) this.cache.set(key, cacheEntry(abs, { size, mtimeMs }));
  }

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
    if (!createOnly) this.begin();
    const key = toPosix(path.relative(this.root, abs));
    const before = createOnly ? null : cacheValue(this.cache.get(key) ?? (fs.existsSync(abs) ? cacheEntry(abs) : null));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    try {
      fs.writeFileSync(abs, content, { encoding: 'utf8', flag: createOnly ? 'wx' : 'w' });
    } catch (e) {
      if (createOnly && e.code === 'EEXIST') throw Object.assign(new Error(tr('文件已存在')), { status: 409, conflict: true });
      throw e;
    }
    if (createOnly) this.acceptCopy(key);
    else this.refresh();
    const after = isSensitiveFile(key) ? sha256(content) : content;
    return this.record([{ path: key, before, after }], by, extra);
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
    try { current = this.read(e.path); } catch { current = null; }
    return { ...this.summary(e), before: e.before, after: e.after, current };
  }

  /** 撤销一条改动：文件当前内容必须仍等于那次改动后的内容，否则拒绝（避免覆盖之后的修改）。 */
  undo(id, { force = false } = {}) {
    const e = this.history.find((h) => h.id === id);
    if (!e) throw Object.assign(new Error(tr('找不到这条改动记录')), { missingChange: true });
    if (e.sensitive) throw Object.assign(new Error(tr('密钥文件不保存内容，不能撤销')), { sensitive: true });
    this.begin();
    const abs = this.resolve(e.path);
    const exists = fs.existsSync(abs);
    const current = exists ? readText(abs) : null;
    if (!force && (current !== e.after || (e.after === null && exists))) {
      const err = new Error(tr('这个文件在这次改动之后又被改过了，直接撤销会丢掉后面的修改。'));
      err.conflict = true;
      throw err;
    }
    if (e.before == null) fs.rmSync(abs, { force: true });
    else { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, e.before, 'utf8'); }
    this.refresh();
    return this.record([{ path: e.path, before: current, after: e.before }], '我', { undoOf: e.id });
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
    return snapshotPaths(this.root, this.cache.keys()).map(p => isSensitiveFile(p)
      ? { path: p, content: null, sensitive: true } : { path: p, content: this.cache.get(p).content })
      .filter((f) => f.sensitive || f.content != null)
      .sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'));
  }
}
