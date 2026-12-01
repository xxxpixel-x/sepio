import path from 'node:path';
import { t as tr } from '../../i18n.mjs';
import { containsPath, insideDir, physicalPath } from '../../paths.mjs';
import { editActivity, AbortedError, brief, isFile, relPath } from '../proc.mjs';
import { approvalNote, mcpApproval, refusal } from '../tool-approval.mjs';

export { insideDir };

const readTools = ['read', 'grep', 'find', 'ls'];
const fileTools = [...readTools, 'write', 'edit'];

export function canRunUnconfined(access, { onApproval } = {}) {
  return access === 'full' || (access === 'run' && typeof onApproval === 'function');
}

export function toolsFor(access, shell = 'bash', policy = {}) {
  if (canRunUnconfined(access, policy)) return [...fileTools, shell.tool || shell];
  return [...(['edit', 'run', 'full'].includes(access) ? fileTools : readTools)];
}

let cachedShell;
export function findShell(options) {
  if (!options) return cachedShell ??= findShell({ platform: process.platform, env: process.env, isFile });
  const { platform, env, isFile: exists } = options;
  if (platform !== 'win32') return { tool: 'bash' };
  const win = path.win32;
  const dirs = (env.PATH || env.Path || '').split(';').map((dir) => dir.replace(/^"|"$/g, '')).filter((dir) => win.isAbsolute(dir));
  const standard = [env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)
    .map((dir) => win.join(dir, 'Git', 'bin', 'bash.exe')).find(exists);
  if (standard) return { tool: 'bash', shellPath: standard };
  for (const dir of dirs) {
    if (!exists(win.join(dir, 'git.exe'))) continue;
    const parent = win.dirname(dir);
    const root = /^mingw64$/i.test(win.basename(parent)) ? win.dirname(parent) : parent;
    const shellPath = win.join(root, 'bin', 'bash.exe');
    if (exists(shellPath)) return { tool: 'bash', shellPath };
  }
  const system32 = win.join(env.SystemRoot || 'C:\\Windows', 'System32').toLowerCase();
  const shellPath = dirs.filter((dir) => {
    const name = win.normalize(dir).toLowerCase();
    return name !== system32 && !name.startsWith(system32 + '\\') && !name.split('\\').includes('windowsapps');
  }).map((dir) => win.join(dir, 'bash.exe')).find(exists);
  return shellPath ? { tool: 'bash', shellPath } : { tool: 'powershell' };
}

function inReadOnly(target, readOnlyDirs) {
  if (!readOnlyDirs.length) return false;
  try {
    const real = physicalPath(target);
    return readOnlyDirs.some((dir) => containsPath(dir, target) || containsPath(physicalPath(dir), real));
  } catch { return true; }
}

function canWrite(target, cwd, readOnlyDirs) {
  return insideDir(target, cwd) && !inReadOnly(target, readOnlyDirs);
}

export function activityOf({ toolName, args }, cwd) {
  const file = relPath(args?.path, cwd);
  switch (toolName) {
    case 'read': return { kind: 'read', label: tr('读取 {0}', [file]) };
    case 'grep': case 'find': case 'ls': return { kind: 'read', label: tr('查找 {0}', [brief(args?.pattern || file || '.', 40)]) };
    case 'write': return editActivity(args?.path, tr('写入 {0}', [file]));
    case 'edit': return editActivity(args?.path, tr('修改 {0}', [file]));
    case 'bash': case 'powershell': return { kind: 'command', label: tr('运行 {0}', [brief(args?.command, 70)]) };
    default: return { kind: 'tool', label: toolName };
  }
}

async function approvalFor(request, onApproval, signal) {
  if (signal?.aborted) throw new AbortedError();
  if (!signal) return onApproval(request);
  let stop;
  const stopped = new Promise((_, reject) => { stop = () => reject(new AbortedError()); });
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([stopped, onApproval(request)]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

export function permissionExtension({ access, cwd, tools, onApproval, signal, paths, readOnlyDirs = [], mcp = {}, readonlyMcp = [] }) {
  const notes = new Map();
  return (api) => {
    api.on('tool_call', async ({ toolName, toolCallId, input }) => {
      const isMcp = toolName.startsWith('mcp__');
      // SDK 会转义、截短工具名，namespace 的别名才是挂载时的原始服务名。
      const namespace = isMcp && api.getAllTools().find(tool => tool.name === toolName)?.namespace;
      const server = namespace?.aliases?.[0];
      if (isMcp ? !server || !Object.hasOwn(mcp, server) : !tools.includes(toolName)) {
        return { block: true, reason: tr('超出了当前权限。') };
      }
      const unconfined = isMcp ? !readonlyMcp.includes(server) : !fileTools.includes(toolName);
      if (unconfined && !canRunUnconfined(access, { onApproval })) {
        return { block: true, reason: tr('超出了当前权限。') };
      }
      if (access === 'full' && !readOnlyDirs.length) return;
      if (fileTools.includes(toolName)) {
        // 先按 pi 的规则展开 @、~、file URL、Windows 的 /c/ 等，再检查实际访问的路径。
        const target = paths.resolveToCwd(input.path || '.', cwd);
        const reading = readTools.includes(toolName);
        const allowed = (p) => {
          if (reading) return access === 'full' || [cwd, ...readOnlyDirs].some((dir) => insideDir(p, dir));
          if (access === 'full') return !inReadOnly(p, readOnlyDirs);
          return ['edit', 'run'].includes(access) && canWrite(p, cwd, readOnlyDirs);
        };
        if (!allowed(target) || (toolName === 'read' && !allowed(paths.resolveReadPath(input.path || '.', cwd)))) {
          return { block: true, reason: tr('只能访问共享文件夹里的文件') };
        }
      } else if (access === 'run' && unconfined) {
        const prefix = namespace?.name + '__';
        const request = isMcp ? mcpApproval(server, toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName, input)
          : { command: input.command, canAlways: false };
        const { allow, note } = await approvalFor(request, onApproval, signal) || {};
        if (allow !== true || signal?.aborted) {
          return { block: true, reason: refusal(request.kind, note) };
        }
        if (note) notes.set(toolCallId, approvalNote(request.kind, note));
      }
    });
    api.on('tool_result', ({ toolCallId, content }) => {
      const note = notes.get(toolCallId);
      if (!note) return;
      notes.delete(toolCallId);
      return { content: [...content, { type: 'text', text: note }] };
    });
  };
}
