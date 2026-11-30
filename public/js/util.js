// 工具：DOM、转义、请求、提示、弹窗、图标、全局状态
import { t as tr, getLanguage, initLanguage, translatePage, localizeActivity } from '../i18n.js';

export { tr, getLanguage, localizeActivity };

export const appInfo = await initLanguage();
translatePage();

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const authorName = (name) => ['我', '外部修改'].includes(name) ? tr(name) : name;
const initial = (name) => [...(name || '?')][0];

export const ACCESS = {
  read: { label: tr('只读'), desc: tr('只能阅读，不能修改') },
  edit: { label: tr('可改文件'), desc: tr('可以阅读和修改文件') },
  run: { label: tr('可运行命令'), desc: tr('还能运行命令，每条命令先问你') },
  full: { label: tr('全部权限'), desc: tr('不受限制，可以动电脑上任何地方') },
};
const TASK_ACCESS = {
  edit: ACCESS.edit,
  run: { ...ACCESS.run, desc: tr('支持无人值守命令的引擎可在子任务中直接运行命令。Pi 子任务可用文件工具和只读 MCP。') },
  full: ACCESS.full,
};
export function spaceAccessOptions(selected, kind, { existing = false } = {}) {
  const choices = kind !== 'task' ? ACCESS : existing && selected === 'read' ? { read: ACCESS.read, ...TASK_ACCESS } : TASK_ACCESS;
  const access = typeof selected === 'string' && Object.hasOwn(choices, selected) ? selected : 'edit';
  return { choices, access };
}
const svg = (d, z = 16) => `<svg viewBox="0 0 24 24" width="${z}" height="${z}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const ICON = {
  context: svg('<path d="M12 3.5 3.5 8 12 12.5 20.5 8 12 3.5z"/><path d="M3.5 12.5 12 17l8.5-4.5"/><path d="M3.5 17 12 21l8.5-4"/>'),
  memory: svg('<path d="M5.5 5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v16l-6.5-3.6L5.5 21V5z"/><path d="M9 8h6M9 11.5h4"/>'),
  files: svg('<path d="M3.5 7a2 2 0 0 1 2-2h4.2l1.8 2h7a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7z"/>'),
  changes: svg('<path d="M14 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5z"/><path d="M14 3.5v5h5"/><path d="M9.5 12.5h5M12 10v5M9.5 17h5"/>'),
  settings: svg('<path d="M4 6.5h9M17 6.5h3M4 12h4M12 12h8M4 17.5h11M19 17.5h1"/><circle cx="15" cy="6.5" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="17" cy="17.5" r="2"/>'),
  export: svg('<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19.5h14"/>', 14),
  import: svg('<path d="M5 5.5h10a2.5 2.5 0 0 1 2.5 2.5v3M5 5.5v13h8.5M8.5 9.5h5M8.5 13h3"/><path d="M14.5 17h6M18 14.2 20.8 17 18 19.8"/>'),
  close: svg('<path d="M6.5 6.5 17.5 17.5M17.5 6.5 6.5 17.5"/>', 14),
  back: svg('<path d="M14.5 5.5 8 12l6.5 6.5"/>'),
  file: svg('<path d="M14 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5z"/><path d="M14 3.5v5h5"/>', 14),
  folder: svg('<path d="M3.5 7a2 2 0 0 1 2-2h4.2l1.8 2h7a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7z"/>', 14),
  chevron: svg('<path d="M9.5 6.5 15 12l-5.5 5.5"/>', 14),
  system: svg('<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor"/>'),
  light: svg('<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4"/>'),
  dark: svg('<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>'),
  plus: svg('<path d="M12 5.5v13M5.5 12h13"/>'),
  chat: svg('<path d="M19.5 11.5a7.5 7.5 0 0 1-11.2 6.5L4 19.5l1.5-4.3a7.5 7.5 0 1 1 14-3.7z"/>'),
  threads: svg('<path d="M14 9.5a2 2 0 0 1-2 2H7.5L4 14.5V6a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2z"/><path d="M17 9.5h1a2 2 0 0 1 2 2V20l-3.2-2.8H12a2 2 0 0 1-2-2v-.7"/>'),
  task: svg('<path d="M11 7h8.5M11 12h8.5M11 17h8.5"/><path d="M4.5 7l1.5 1.5L8.5 6"/><path d="M4.5 12l1.5 1.5L8.5 11"/><path d="M4.5 17l1.5 1.5L8.5 16"/>'),
  backlog: svg('<path d="M4 13.5V6.5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v7"/><path d="M4 13.5h4.5l1.4 2.3h4.2l1.4-2.3H20V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/>'),
  lock: svg('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>', 14),
  alert: svg('<path d="M12 4 20.5 19h-17z"/><path d="M12 10v4M12 16.8v.1"/>', 14),
  transfer: svg('<path d="M4.5 7.5h11.5M12.5 4l3.5 3.5-3.5 3.5"/><path d="M19.5 16.5H8M11.5 13 8 16.5 11.5 20"/>'),
  check: svg('<path d="M5 12.5 9.5 17 19 7.5"/>', 14),
  stop: svg('<rect x="6.5" y="6.5" width="11" height="11" rx="2"/>', 14),
  collapse: svg('<path d="M6.5 14.5 12 9l5.5 5.5"/>', 14),
  expand: svg('<path d="M6.5 9.5 12 15l5.5-5.5"/>', 14),
  gear: svg('<circle cx="12" cy="12" r="3"/><path d="M12 3.5v2M12 18.5v2M4.6 7.8l1.7 1M17.7 15.2l1.7 1M4.6 16.2l1.7-1M17.7 8.8l1.7-1"/><circle cx="12" cy="12" r="6.5" stroke-dasharray="3.2 3.6"/>'),
  library: svg('<rect x="4.5" y="4.5" width="4.5" height="15" rx="1"/><rect x="10.5" y="4.5" width="4.5" height="15" rx="1"/><path d="M16.5 5.2 20 6l-2.6 13.5-3.5-.8z"/>'),
  roles: svg('<rect x="4" y="4" width="16" height="16" rx="3"/><circle cx="12" cy="9.8" r="2.4"/><path d="M7.5 17.5a4.6 4.6 0 0 1 9 0"/>'),
  teams: svg('<circle cx="9.2" cy="8.5" r="2.7"/><path d="M3.8 18.5a5.4 5.4 0 0 1 10.8 0"/><circle cx="16.5" cy="9.5" r="2.1"/><path d="M16.5 14a4.2 4.2 0 0 1 3.7 4.5"/>'),
  extensions: svg('<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><path d="M16.8 13.8v6M13.8 16.8h6"/>'),
  marketplace: svg('<path d="M4 9.5 5.4 4.5h13.2L20 9.5"/><path d="M4 9.5a2.6 2.6 0 0 0 5.3 0 2.7 2.7 0 0 0 5.4 0 2.6 2.6 0 0 0 5.3 0"/><path d="M5.5 12v6.5a1.5 1.5 0 0 0 1.5 1.5h10a1.5 1.5 0 0 0 1.5-1.5V12"/><path d="M10 20v-4.5h4V20"/>'),
  schedule: svg('<circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2"/>'),
  panel: svg('<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><path d="M14.5 5v14"/>'),
  external: svg('<path d="M14.5 4.5h5v5M19.5 4.5l-8.5 8.5M18 13.5V18a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 18V7.5A1.5 1.5 0 0 1 6 6h4.5"/>', 14),
  refresh: svg('<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4.5V9H15"/>'),
  plug: svg('<path d="M9 7V3.5M15 7V3.5M7 7h10v4a5 5 0 0 1-10 0zM12 16v4.5"/>'),
  more: svg('<circle cx="5.5" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="18.5" cy="12" r="1.4" fill="currentColor" stroke="none"/>'),
  attach: svg('<path d="M18.2 11.2 10.6 18.8a4.2 4.2 0 0 1-6-6l8.3-8.3a2.8 2.8 0 0 1 4 4l-8.1 8.1a1.4 1.4 0 0 1-2-2l7.2-7.2"/>'),
  at: svg('<circle cx="12" cy="12" r="3.4"/><path d="M15.4 8.6v3.9a2.4 2.4 0 0 0 4.8 0V12a8.2 8.2 0 1 0-3.1 6.4"/>'),
  copy: svg('<rect x="9" y="9" width="10.5" height="10.5" rx="2"/><path d="M5.5 15H5a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 5 3.5h8.5A1.5 1.5 0 0 1 15 5v.5"/>', 14),
  search: svg('<circle cx="11" cy="11" r="6.2"/><path d="M19.2 19.2 15.6 15.6"/>', 14),
  calendar: svg('<rect x="4" y="5.5" width="16" height="14.5" rx="2"/><path d="M8 3.5v4M16 3.5v4M4 10h16"/>', 14),
};
/** Sepio 的小脸（public/brand）：'thinking' 是它自己在忙（协调者规划、整理导入），'empty' 是空状态。AI 成员思考时用粒子，不用它。 */
export const mascot = (kind, size = 20) => `<img class="mascot" src="/brand/sepio-${kind}.svg" width="${size}" height="${size}" alt="">`;
/** 空状态：小脸加一句话。 */
export const emptyHtml = (text, cls = 'empty-files') => `<div class="${cls} empty">${mascot('empty', 40)}<span>${esc(text)}</span></div>`;
/** 出错 / 需要注意的提示：小三角图标加文字（不用 ⚠ 字符）。 */
export const errHtml = (text) => `<div class="err">${ICON.alert}<span>${esc(text)}</span></div>`;
export const ACT_ICON = {
  read: svg('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>', 14),
  edit: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/>', 14),
  search: svg('<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>', 14),
  command: svg('<path d="M5 7l5 5-5 5M12 17h7"/>', 14),
  tool: svg('<circle cx="12" cy="12" r="2.5"/>', 14),
};

export const state = {
  app: appInfo,
  engines: [],        // [{ id, label, color, models, efforts, freeModel, status }]
  enginesLoaded: false,
  spaces: [],
  space: null,        // 当前空间（完整数据）
  es: null,
  // 右侧栏里文件 / 改动 / 计划三个面板各有一个「正在看的详情」（打开的文件、某次改动、子任务……），
  // 切面板不丢；state.files.view 读写的是当前面板（panel）的那一个，写入时按类型放回所属面板
  files: { panel: 'files', views: {}, list: [], root: '', history: [], expanded: new Set(), flash: new Set() },
};
export const VIEW_PANEL = { file: 'files', change: 'changes', briefdiff: 'changes', task: 'plan', taskdiff: 'plan' };
Object.defineProperty(state.files, 'view', {
  get() { return this.views[this.panel] ?? null; },
  set(v) { this.views[(v && VIEW_PANEL[v.type]) || this.panel] = v || null; },
});

// ---------------- 工具 ----------------
export async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json' };
  const token = globalThis.window?.desktop?.apiToken;
  if (token) headers['X-Sepio-Token'] = token;
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data?.error || tr('请求失败（{0}）', [res.status])), { status: res.status, conflict: data?.conflict, data });
  return data;
}
export function toast(text, level = 'info', action) {
  const el = document.createElement('div');
  el.className = `toast ${level}`;
  el.textContent = text;
  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn sm';
    button.textContent = action.label;
    button.onclick = action.click;
    el.append(' ', button);
  }
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), action || level === 'error' ? 10000 : 3500);
}
export function confirmDialog(message, { title = tr('请确认'), confirm: confirmLabel = tr('确定'), cancel = tr('取消'), danger = false } = {}) {
  if (typeof document === 'undefined' || !document.body) return Promise.resolve(false);
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'modal confirm-modal';
    dlg.innerHTML = `<div class="modal-inner narrow">
      <div class="modal-head"><h3>${esc(title)}</h3><button class="icon-btn" type="button" data-act="cancel" aria-label="${esc(tr('关闭'))}">${ICON.close}</button></div>
      <div class="modal-body confirm-body">${esc(message)}</div>
      <div class="modal-foot"><button class="btn" type="button" data-act="cancel">${esc(cancel)}</button><button class="btn ${danger ? 'primary danger' : 'primary'}" type="button" data-act="ok">${esc(confirmLabel)}</button></div>
    </div>`;
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      dlg.close?.();
      dlg.remove?.();
      resolve(ok);
    };
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); done(false); });
    dlg.addEventListener('click', (e) => {
      if (e.target === dlg) { done(false); return; }
      const act = e.target.closest?.('[data-act]')?.dataset.act;
      if (act === 'ok') done(true);
      else if (act === 'cancel') done(false);
    });
    document.body.appendChild(dlg);
    dlg.showModal?.();
    dlg.querySelector?.('[data-act="ok"]')?.focus?.();
  });
}
export function store(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); return true; } catch { return false; } }
export function load(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } }
export const getDensity = () => (load('rt:density') === 'compact' ? 'compact' : 'comfortable');
export function applyDensity(mode) {
  const next = mode === 'compact' ? 'compact' : 'comfortable';
  if (typeof document !== 'undefined' && document.documentElement?.dataset) {
    if (next === 'compact') document.documentElement.dataset.density = 'compact';
    else delete document.documentElement.dataset.density;
  }
  store('rt:density', next);
  return next;
}
export function relTime(ts) {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return tr('刚刚');
  if (s < 3600) return tr('{0} 分钟前', [Math.floor(s / 60)]);
  if (s < 86400) return tr('{0} 小时前', [Math.floor(s / 3600)]);
  return new Date(ts).toLocaleDateString(getLanguage());
}
export const clock = (ts) => new Date(ts).toLocaleTimeString(getLanguage(), { hour: '2-digit', minute: '2-digit', hour12: false });
export const sizeText = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
export const changeCountsHtml = (c) => c.sensitive ? '' : `<span class="plus">+${esc(c.added)}</span> <span class="minus">−${esc(c.removed)}</span>`;
export const engineOf = (id) => state.engines.find((e) => e.id === id);
// 没装就不出现的 AI（Gemini CLI）。已经在用它的成员照常显示。
export const shownEngines = () => state.engines.filter((e) => !e.hideWhenMissing || e.status?.available);

// 各 AI 的图标（public/icons）。单色的跟随文字颜色，用遮罩画；彩色的直接用图片。
const MONO_LOGO = new Set(['codex', 'openai', 'ollama', 'kimi']);
const LOGO_HINT = [[/deepseek/i, 'deepseek'], [/qwen|dashscope|通义|千问/i, 'qwen'], [/kimi|moonshot/i, 'kimi'], [/zhipu|bigmodel|智谱|glm/i, 'zhipu'],
  [/ollama|:11434/i, 'ollama'], [/claude|anthropic/i, 'claude'], [/gemini/i, 'gemini'], [/openai|gpt/i, 'openai']];
function logoKey(engineId, hint = '', model = '') {
  const e = engineOf(engineId);
  if (e?.logo) return e.logo;
  const match = (text) => LOGO_HINT.find(([re]) => re.test(text))?.[1];
  // 中转站一个接口里有各家模型，先看模型名，再看接口名
  return (model && match(model)) || match(`${hint} ${e?.label || ''}`) || null;
}
const logoHtml = (k) => (MONO_LOGO.has(k) ? `<i class="logo mono" style="--logo:url(/icons/${k}.svg)"></i>` : `<img class="logo" src="/icons/${k}.svg" alt="">`);
/** 成员头像：有图标用图标（没选模型就按接口默认模型认），没有就用名字的第一个字。 */
export function avatarHtml(engineId, name, model) {
  const k = logoKey(engineId, '', model || engineOf(engineId)?.status?.defaultModel);
  return k ? `<span class="avatar has-logo">${logoHtml(k)}</span>` : `<span class="avatar">${esc(initial(name))}</span>`;
}
/** 连接列表里的小标记：有图标用图标，没有就用颜色圆点。 */
export function markHtml(engineId, color, hint) {
  const k = logoKey(engineId, hint);
  return k ? logoHtml(k) : `<span class="swatch" style="--c:${color}"></span>`;
}

// 去掉 Markdown 符号，只留文字（用于一行预览）
export const plainPreview = (s) => String(s)
  .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/(\*\*|__)(.+?)\1/g, '$2')
  .replace(/\*([^*\n]+)\*/g, '$1')
  .replace(/`/g, '')
  .replace(/(^|[：:\s])#{1,6}\s+/g, '$1')
  .replace(/^\s*(#{1,6}|>|[-*•]|\d+[.)、])\s*/gm, '')
  .replace(/\s+/g, ' ')
  .trim();

// 简洁、安全的 Markdown 渲染（先转义再加格式）
export function md(src) {
  const inline = (s) => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
    .replace(/@([^\s@，。,.!?！？:：、；;）)]+)/g, '<span class="at">@$1</span>');
  const lines = String(src || '').replace(/\r/g, '').split('\n');
  let html = '';
  let para = [];
  const flush = () => { if (para.length) html += `<p>${para.map(inline).join('<br>')}</p>`; para = []; };
  const UL = /^\s*[-*•]\s+/;
  const OL = /^\s*\d+(?:[.)]\s+|、\s*)/;
  const TR = /^\s*\|.*\|\s*$/;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if ((m = line.match(/^\s*(`{3,})\s*([^\s`]*)/))) {
      flush();
      const lang = m[2] || '';
      const buf = [];
      const close = new RegExp('^\\s*`{' + m[1].length + ',}\\s*$');
      i++;
      while (i < lines.length && !close.test(lines[i])) buf.push(lines[i++]);
      i++;
      html += `<div class="code-block"><div class="code-head"><span class="code-lang">${esc(lang)}</span><button type="button" class="code-copy" data-copy-code aria-label="${esc(tr('复制代码'))}">${ICON.copy}<span>${esc(tr('复制'))}</span></button></div><pre><code>${esc(buf.join('\n'))}</code></pre></div>`;
    } else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flush(); html += '<hr>'; i++;
    } else if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
      flush();
      const lv = Math.min(6, Math.max(3, m[1].length + 2));
      html += `<h${lv}>${inline(m[2])}</h${lv}>`; i++;
    } else if (TR.test(line) && TR.test(lines[i + 1] || '') && /^[\s|:-]+$/.test(lines[i + 1])) {
      flush();
      const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && TR.test(lines[i])) rows.push(cells(lines[i++]));
      html += `<table><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</table>`;
    } else if (UL.test(line)) {
      flush();
      const items = [];
      while (i < lines.length && UL.test(lines[i])) items.push(lines[i++].replace(UL, ''));
      html += `<ul>${items.map((t) => `<li>${inline(t)}</li>`).join('')}</ul>`;
    } else if (OL.test(line)) {
      flush();
      const items = [];
      while (i < lines.length && OL.test(lines[i])) items.push(lines[i++].replace(OL, ''));
      html += `<ol>${items.map((t) => `<li>${inline(t)}</li>`).join('')}</ol>`;
    } else if (/^>\s?/.test(line)) {
      flush();
      const buf = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ''));
      html += `<blockquote>${buf.map(inline).join('<br>')}</blockquote>`;
    } else if (!line.trim()) {
      flush(); i++;
    } else {
      para.push(line); i++;
    }
  }
  flush();
  return html;
}

// 行级 diff（LCS）。文件很大时退化为“整段替换”。
function diffLines(a, b) {
  const A = (a ?? '').split('\n');
  const B = (b ?? '').split('\n');
  if (a == null) return B.map((t, j) => ({ t, type: 'add', nb: j + 1 }));
  if (b == null) return A.map((t, i) => ({ t, type: 'del', na: i + 1 }));
  let start = 0;
  while (start < A.length && start < B.length && A[start] === B[start]) start++;
  let endA = A.length - 1;
  let endB = B.length - 1;
  while (endA >= start && endB >= start && A[endA] === B[endB]) { endA--; endB--; }
  const midA = A.slice(start, endA + 1);
  const midB = B.slice(start, endB + 1);
  const out = [];
  for (let i = 0; i < start; i++) out.push({ t: A[i], type: 'same', na: i + 1, nb: i + 1 });
  if (midA.length * midB.length > 4_000_000) {
    midA.forEach((t, k) => out.push({ t, type: 'del', na: start + k + 1 }));
    midB.forEach((t, k) => out.push({ t, type: 'add', nb: start + k + 1 }));
  } else {
    const n = midA.length;
    const m = midB.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) { out.push({ t: midA[i], type: 'same', na: start + i + 1, nb: start + j + 1 }); i++; j++; } else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) { out.push({ t: midB[j], type: 'add', nb: start + j + 1 }); j++; } else { out.push({ t: midA[i], type: 'del', na: start + i + 1 }); i++; }
    }
  }
  for (let k = endA + 1; k < A.length; k++) out.push({ t: A[k], type: 'same', na: k + 1, nb: endB + 1 + (k - endA) });
  return out;
}
export function diffHtml(before, after, options) {
  const lines = diffLines(before, after);
  const annotations = options?.annotations?.(lines);
  const keep = new Array(lines.length).fill(false);
  lines.forEach((l, i) => { if (l.type !== 'same') for (let k = Math.max(0, i - 3); k <= Math.min(lines.length - 1, i + 3); k++) keep[k] = true; });
  let html = '';
  let gap = 0;
  lines.forEach((l, i) => {
    if (!keep[i]) { gap++; return; }
    if (gap) { html += `<div class="dl gap">${tr('… 省略 {0} 行未改动 …', [gap])}</div>`; gap = 0; }
    const no = l.type === 'add' ? `+${l.nb}` : l.type === 'del' ? `-${l.na}` : l.nb;
    const data = options ? ` data-index="${i}" data-type="${l.type}" data-old="${l.na ?? ''}" data-new="${l.nb ?? ''}"` : '';
    const marked = annotations?.marked.has(i) ? ' noted' : '';
    html += `<div class="dl ${l.type}${marked}"${data}><span class="no">${no}</span><span>${esc(l.t) || ' '}</span></div>`;
    for (const note of annotations?.ending.get(i) || []) html += options.renderNote(note);
  });
  if (gap) html += `<div class="dl gap">${tr('… 省略 {0} 行未改动 …', [gap])}</div>`;
  return html || `<div class="empty-files">${tr('没有差异')}</div>`;
}

