import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { t as tr } from './i18n.mjs';
import { insideDir } from './paths.mjs';
import { isSensitiveFile, SKIP_DIRS } from './workspace.mjs';

const DEFINITIONS = {
  root: ['package.json', 'Makefile', 'makefile', 'GNUmakefile', 'pyproject.toml', 'setup.py', 'setup.cfg',
    'tox.ini', 'noxfile.py', 'justfile', 'Taskfile.yml', 'Taskfile.yaml', 'Cargo.toml', 'build.rs',
    'composer.json', 'Rakefile', 'Gemfile', 'build.gradle', 'build.gradle.kts', 'settings.gradle',
    'settings.gradle.kts', 'pom.xml', 'CMakeLists.txt', '.npmrc', 'deno.json', 'bunfig.toml'],
  rootPattern: /^settings\.gradle[^/]*$/,
  script: /\.(?:sh|bash|bat|cmd|ps1)$/i,
  maxDiscovered: 1000,
};

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const pathKey = file => process.platform === 'win32' ? file.toLowerCase() : file;
const skipDir = name => name.startsWith('.') || SKIP_DIRS.has(name);
const discovered = file => DEFINITIONS.rootPattern.test(pathKey(file)) ||
  (DEFINITIONS.script.test(file) && !file.split('/').slice(0, -1).some(skipDir));

// 只识别字面路径，包括带引号的路径和 --config=file。变量和 shell 展开由 shell 自己解释。
function commandPaths(commands) {
  const files = new Set();
  for (const cmd of commands) {
    for (const m of cmd.matchAll(/"([^"]+)"|'([^']+)'|([^\s"';&|<>]+)/g)) {
      const word = (m[1] ?? m[2] ?? m[3]).replace(/^--?[\w-]+=/, '').replaceAll('\\', '/');
      if (!/^[\p{L}\p{N}_.@+ /-]+$/u.test(word) || /^[-/]/.test(word) || !/[/.]/.test(word)) continue;
      const file = path.posix.normalize(word);
      if (file !== '.' && file !== '..' && !file.startsWith('../') && !file.endsWith('/')) files.add(file);
    }
  }
  return files;
}

function fingerprint(cwd, file) {
  if (!insideDir(file, cwd)) throw new Error(tr('只能访问共享文件夹里的文件'));
  const abs = path.join(cwd, file);
  try {
    const st = fs.statSync(abs, { throwIfNoEntry: false });
    if (!st || st.isDirectory()) return null;
    if (st.isFile()) return digest(fs.readFileSync(abs));
  } catch { /* 无法读取时阻止执行。 */ }
  throw new Error(tr('无法读取检查命令定义文件 {0}', [file]));
}

export function readCheckDefinitions(cwd, commands, approved = {}) {
  const paths = new Set(DEFINITIONS.root);
  for (const file of commandPaths(commands)) paths.add(file);
  // 上次发现的脚本可能刚被删除，仍须取它的“不存在”指纹。
  for (const file of Object.keys(approved)) if (discovered(file)) paths.add(file);
  let count = 0;
  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(path.join(cwd, dir), { withFileTypes: true }); }
    catch {
      // 子目录读不了就跳过（同一个用户的 AI 也写不进去）；运行目录本身读不了才挡住检查
      if (dir) return;
      throw new Error(tr('无法扫描检查命令定义文件目录 {0}', ['.']));
    }
    for (const entry of entries) {
      const file = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skipDir(entry.name)) walk(file);
      } else if (discovered(file)) {
        if (++count > DEFINITIONS.maxDiscovered) {
          throw new Error(tr('检查命令定义文件超过 {0} 个，无法核对', [DEFINITIONS.maxDiscovered]));
        }
        paths.add(file);
      }
    }
  }
  walk('');
  const previousNames = new Map(Object.keys(approved).map(file => [pathKey(file), file]));
  const names = new Map();
  for (const file of paths) {
    const key = pathKey(file);
    if (!names.has(key)) names.set(key, previousNames.get(key) ?? file);
  }
  return Object.fromEntries([...names.values()].map(file => [file, fingerprint(cwd, file)]));
}

// 确认额外命令只补它新引用的路径。既有定义，以及基线里尚不存在的脚本，仍受原确认约束。
export function confirmCommandPaths(cwd, commands, approved) {
  if (!approved) return readCheckDefinitions(cwd, commands);
  const known = new Set(Object.keys(approved).map(pathKey));
  const extra = [...commandPaths(commands)].filter(file => !known.has(pathKey(file)) && !discovered(file));
  return { ...approved, ...Object.fromEntries(extra.map(file => [file, fingerprint(cwd, file)])) };
}

// 预览仅读取卡片上那一版的普通文本。直接改模式可在历史中按摘要找回上次确认的内容。
export function definitionPreview(cwd, file, expected) {
  if (isSensitiveFile(file) || !insideDir(file, cwd)) return undefined;
  const abs = path.join(cwd, file);
  try {
    const st = fs.statSync(abs, { throwIfNoEntry: false });
    if (!st) return expected === null ? null : undefined;
    if (!st.isFile() || st.size > 1024 * 1024 || isSensitiveFile(fs.realpathSync.native(abs))) return undefined;
    const bytes = fs.readFileSync(abs);
    return !bytes.includes(0) && digest(bytes) === expected ? bytes.toString('utf8') : undefined;
  } catch { return undefined; } // 读取预览时文件可能已被移动。
}

export function confirmedText(history, file, expected, resolveContent = e => e) {
  if (expected == null) return null;
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if (entry.path !== file || entry.sensitive) continue;
    if ('beforeHash' in entry && entry.beforeHash !== expected && entry.afterHash !== expected) continue;
    const { before, after } = resolveContent(entry);
    for (const text of [before, after]) {
      if (typeof text === 'string' && digest(text) === expected) return text;
    }
  }
}
