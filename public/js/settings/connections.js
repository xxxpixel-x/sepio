import { onEnginesChange, refreshEngines } from '../engines.js';
import { register } from '../slots.js';
import { $, $$, ICON, api, engineOf, esc, markHtml, shownEngines, state, toast, tr } from '../util.js';
import { connectionOrigin, GEMINI_BASE_URL } from './connection-origin.js';

// [名字, OpenAI 兼容地址, 默认模型, Anthropic 兼容地址（给 Claude Code 用）]，地址和型号按各家官方文档（2026-11-20）
const PRESETS = [
  ['DeepSeek', 'https://api.deepseek.com', 'deepseek-flash', 'https://api.deepseek.com/anthropic'],
  [tr('通义千问'), 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen-plus'],
  ['Kimi', 'https://api.moonshot.cn/v1', 'kimi-k3.1-pro', 'https://api.moonshot.cn/anthropic'],
  [tr('智谱'), 'https://open.bigmodel.cn/api/paas/v4', 'glm-5.3', 'https://open.bigmodel.cn/api/anthropic'],
  ['OpenAI', 'https://api.openai.com/v1', ''],
  [tr('Ollama本地'), 'http://localhost:11434/v1', ''],
];

// [名字, 启动命令, 启动参数, 图标颜色]：要先装好各家的命令行版并登录。按各家文档（2026-11-28），未实测；
// Trae 的命令来自第三方 ACP 客户端，ZCode 没有官方 ACP，用社区桥接（npm install -g zcode-acp-server）
const ACP_PRESETS = [
  ['Cursor', 'agent', ['acp'], '#6b7280'],
  ['Antigravity', 'agy', ['acp'], '#4285f4'],
  ['CodeBuddy', 'codebuddy', ['--acp'], '#3d6dfa'],
  ['Trae', 'traecli', ['acp', 'serve'], '#f55036'],
  [tr('ZCode（社区桥接）'), 'zcode-acp-server', [], '#5b4bff'],
];

function button(action, label, style = '') {
  return `<button type="button" class="btn sm ${style}" data-act="${esc(action)}">${esc(label)}</button>`;
}

function field(name, label, value, placeholder, wide = false) {
  return `<label class="conn-field${wide ? ' wide' : ''}"><span>${esc(label)}</span>
    <input name="${esc(name)}" type="${name === 'apiKey' ? 'password' : 'text'}" value="${esc(value)}"
      placeholder="${esc(placeholder)}"${name === 'name' ? ' maxlength="30"' : ''}></label>`;
}

// 也给 Claude Code 用：勾上才露出 Anthropic 兼容地址
function claudeCodeFields(p) {
  return `<div class="conn-field wide"><label class="check-row"><input name="claudeCode" type="checkbox"${p.claudeCode ? ' checked' : ''}>${esc(tr('也给 Claude Code 用'))}</label></div>`
    + field('anthropicUrl', tr('Anthropic 兼容地址'), p.anthropicUrl || '', 'https://…/anthropic', true).replace('<label class="conn-field wide"', `<label class="conn-field wide"${p.claudeCode ? '' : ' hidden'}`);
}

const valueOf = (input) => (input.type === 'checkbox' ? input.checked : input.value);
const edited = (input) => (input.type === 'checkbox' ? input.checked !== input.defaultChecked : input.value !== input.defaultValue);

function keyField(connection, placeholder) {
  const hint = connection.hasKey ? tr('已保存（{0}），留空表示不变', [connection.keyHint]) : placeholder;
  const label = connection.keyCorrupt ? tr('API 密钥') + ' · ' + tr('密钥无法解密，需要重新填写') : tr('API 密钥');
  return field('apiKey', label, '', hint, true);
}

const providerKey = (id) => `openai:${id}`;
const isDraft = (key) => key.startsWith('draft:');
const acpKey = (id) => `acp:${id}`;
const isAcpDraft = (key) => key.startsWith('acp-draft:');
const formatArgs = (args = []) => args.map((s) => s && !/[\s'"]/.test(s) ? s : '"' + s.replace(/"/g, '\\"').replace(/(\\*)$/, '"$1')).join(' ');

function statusBadge(key, status) {
  const badge = (label, style = '') => `<span class="conn-state${style && ' ' + style}">${esc(label)}</span>`;
  if (isDraft(key) || isAcpDraft(key)) return badge(tr('未保存'), 'off');
  if (!state.enginesLoaded) return badge(tr('正在检测 AI 连接…'));
  if (status.ready) return badge(tr('可用'), 'ok');
  if (key.startsWith('acp:')) return badge(tr('不可用'), status.available ? 'warn' : 'off');
  return status.available ? badge(tr('待设置'), 'warn') : badge(tr('未安装'), 'off');
}

let unsubscribe;
function dispose() { unsubscribe?.(); unsubscribe = null; }
async function render(el) {
  let settings;
  const expanded = new Set();
  const drafts = new Map();
  const acpDrafts = new Map();
  let draftNumber = 0;
  let busy = false;
  let needsDraw = false;
  unsubscribe = onEnginesChange(() => {
    if (settings && !busy) draw();
    else needsDraw = true;
  });
  el.textContent = tr('加载中…');
  try { settings = await api('/api/settings'); }
  catch (e) { toast(e.message, 'error'); el.textContent = e.message; return; }

  function item(key, mark, name, badge, detail) {
    const open = expanded.has(key);
    return `<div class="conn-item${open ? ' open' : ''}" data-conn="${esc(key)}">
      <button class="conn-row" type="button" aria-expanded="${open}">${mark}<span class="conn-name">${esc(name)}</span>
        ${badge}<span class="conn-chev">${ICON.chevron}</span></button>
      <div class="conn-detail"${open ? '' : ' hidden'}>${detail}</div>
    </div>`;
  }

  function connection(key, name, fields, action = '', hint = '') {
    const engine = engineOf(key);
    const status = engine?.status || {};
    const note = [status.note, status.version].filter(Boolean).join(' · ');
    return item(key, markHtml(key, esc(engine?.color || '#7c3aed'), hint), name, statusBadge(key, status), `
      ${note ? `<div class="conn-note">${esc(note)}</div>` : ''}
      ${status.command ? `<code class="cmd">${esc(status.command)}</code>` : ''}
      <div class="conn-fields">${fields}</div>
      <div class="conn-actions">${action}<span class="grow"></span>${button('save', tr('保存'), 'primary')}</div>`);
  }

  function provider(key, p) {
    const fields = field('name', tr('名字'), p.name, '')
      + field('model', tr('默认模型'), p.model, tr('例如 deepseek-chat'))
      + field('baseUrl', tr('接口地址'), p.baseUrl, 'https://…/v1', true)
      + keyField(p, tr('填写 API key（本地模型可留空）'))
      + claudeCodeFields(p);
    const clear = p.keyCorrupt || p.hasKey ? button('clear-key', tr('清除 key'), 'danger') : '';
    return connection(key, p.name || tr('新接口'), fields, clear + button('delete', tr('删除接口'), 'danger'), `${p.name} ${p.baseUrl}`);
  }

const ACP_COLORS = ['#1b885b', '#2a6ab0', '#6366f1', '#9333ea', '#d97706', '#c63b3b', '#db4f89', '#0d9488'];

  function acpItem(key, c) {
    const status = engineOf(key)?.status || settings.acpStatuses?.[key] || {};
    const color = esc(c.color || '#6366f1');
    const note = [status.note, status.version].filter(Boolean).join(' · ');
    return item(key, markHtml(key, color, c.name), c.name || tr('自定义 AI'), statusBadge(key, status), `
      ${note ? `<div class="conn-note">${esc(note)}</div>` : ''}
      <div class="conn-fields">${field('name', tr('名字'), c.name, '')}
        <div class="conn-field"><span>${tr('图标颜色')}</span><div class="color-picker">
          ${ACP_COLORS.map((hex) => `<button type="button" class="color-dot${color.toLowerCase() === hex ? ' on' : ''}" data-color-pick="${hex}" style="--sw:${hex}" aria-label="${hex}" aria-pressed="${color.toLowerCase() === hex}"></button>`).join('')}
          <label class="color-custom" title="${esc(tr('自定义颜色'))}"><input name="color" type="color" value="${color}" aria-label="${esc(tr('自定义颜色'))}"></label>
        </div></div>
        ${field('command', tr('启动命令'), c.command, 'npx / node / agent-cli', true)}
        ${field('args', tr('启动参数'), formatArgs(c.args), '--acp', true)}</div>
      <div class="conn-actions">${button('delete', tr('删除'), 'danger')}<span class="grow"></span>
        ${button('test-acp', tr('测试握手'))}${button('save', tr('保存'), 'primary')}</div>`);
  }

  function draw(savedKey, savedField) {
    needsDraw = false;
    // 只恢复仍在编辑的字段；其余字段显示服务端刚返回的值。
    const active = document.activeElement;
    const activeRow = active?.name && el.contains(active) && active.closest('.conn-item')?.dataset.conn;
    const edits = new Map();
    for (const row of $$('.conn-item', el)) {
      const values = new Map();
      for (const input of $$('input', row)) {
        if (row.dataset.conn === savedKey && (!savedField || input.name === savedField)) continue;
        if (edited(input)) values.set(input.name, valueOf(input));
      }
      edits.set(row.dataset.conn, values);
    }
    const cli = shownEngines().filter((e) => e.kind === 'cli').map((e) => connection(e.id, e.label,
      field('path', tr('程序位置'), settings.paths[e.id], e.status?.bin || tr('自动查找'), true)));
    const gem = settings.gemini;
    const gemFields = keyField(gem, tr('在 aistudio.google.com 创建'))
      + field('baseUrl', tr('接口地址'), gem.baseUrl, GEMINI_BASE_URL, true);
    const gemini = connection('gemini', 'Gemini API', gemFields,
      gem.hasKey || gem.keyCorrupt ? button('clear-key', tr('清除 key'), 'danger') : '');
    const presets = PRESETS.map(([name], i) =>
      `<button type="button" class="btn sm" data-act="preset" data-preset="${i}">${esc(name)}</button>`).join('');
    const add = item('add', ICON.plus, tr('添加接口'), '', `<div class="preset-row">${presets}${button('preset', tr('自定义'))}</div>`);
    const acpPresets = ACP_PRESETS.map(([name], i) =>
      `<button type="button" class="btn sm" data-act="add-acp" data-preset="${i}">${esc(name)}</button>`).join('');
    const addAcp = item('add-acp', ICON.plus, tr('自定义 AI'), '', `<div class="preset-row">${acpPresets}${button('add-acp', tr('自定义'))}</div>`);
    el.innerHTML = `<section class="set-group">
      <h3 class="set-group-title"><span>${esc(tr('本机程序'))}</span>${button('recheck', tr('重新检测'))}</h3>
      <div class="set-list">${state.enginesLoaded ? cli.join('') : `<div class="set-empty hint" role="status">${tr('正在检测 AI 连接…')}</div>`}</div></section>
      <section class="set-group"><h3 class="set-group-title"><span>API</span></h3>
      <div class="set-list">${gemini}${settings.providers.map((p) => provider(providerKey(p.id), p)).join('')}
        ${[...drafts].map(([key, p]) => provider(key, p)).join('')}${add}</div></section>
      <section class="set-group"><h3 class="set-group-title">${esc(tr('自定义 AI（ACP）'))}</h3><div class="set-list">
        ${settings.customAcp.map((c) => acpItem(acpKey(c.id), c)).join('')}
        ${[...acpDrafts].map(([key, c]) => acpItem(key, c)).join('')}${addAcp}
      </div></section>`;
    for (const row of $$('.conn-item', el)) {
      const values = edits.get(row.dataset.conn);
      for (const input of $$('input', row)) {
        if (!values?.has(input.name)) continue;
        if (input.type === 'checkbox') input.checked = values.get(input.name);
        else input.value = values.get(input.name);
      }
      syncClaudeCode(row);
      syncKeyHint(row);
      if (activeRow && row.dataset.conn === activeRow) {
        const input = $$('input', row).find((i) => i.name === active.name);
        input?.focus({ preventScroll: true });
        if (input && active.selectionStart != null) input.setSelectionRange(active.selectionStart, active.selectionEnd, active.selectionDirection);
      }
    }
  }

  function syncClaudeCode(row) {
    const box = $('input[name="claudeCode"]', row);
    const url = $('input[name="anthropicUrl"]', row);
    if (box && url) url.closest('label').hidden = !box.checked;
  }

  function syncKeyHint(row) {
    const id = row.dataset.conn;
    const saved = id === 'gemini' ? settings.gemini : settings.providers.find((p) => providerKey(p.id) === id);
    if (!saved?.hasKey) return;
    const key = $('input[name="apiKey"]', row);
    const defaultUrl = id === 'gemini' ? GEMINI_BASE_URL : '';
    // 重画时只恢复 value，defaultValue 始终是这行最近一次保存的地址。
    const changed = $$('input[name="baseUrl"], input[name="anthropicUrl"]', row).some((input) =>
      connectionOrigin(input.value, defaultUrl) !== connectionOrigin(input.defaultValue, defaultUrl));
    key.placeholder = changed && !key.value.trim() ? tr('地址换了，请重新填写密钥') : tr('已保存（{0}），留空表示不变', [saved.keyHint]);
  }

  function addDraft(preset) {
    const [baseName, baseUrl, model, anthropicUrl = ''] = preset || [tr('自定义接口'), '', ''];
    const names = new Set($$('input[name="name"]', el).map((input) => input.value));
    let name = baseName;
    for (let i = 2; names.has(name); i++) name = `${baseName}${i}`;
    const key = `draft:${++draftNumber}`;
    drafts.set(key, { name, baseUrl, model, anthropicUrl });
    expanded.delete('add');
    focusDraft(key);
  }

  function focusDraft(key) {
    expanded.add(key);
    draw();
    const row = $(`[data-conn="${key}"]`, el);
    row.scrollIntoView({ block: 'nearest' });
    $$('input', row).find((input) => !input.value)?.focus({ preventScroll: true });
  }

  async function saveRow(key, action, values) {
    let body;
    let savedAcpKey;
    if (key === 'gemini') {
      body = { gemini: action === 'clear-key' ? { apiKey: '' } : values };
    } else if (isDraft(key) || key.startsWith('openai:')) {
      // providers 是整表替换。以最新的已保存列表为底，只叠加本行的操作。
      const latest = await api('/api/settings');
      const providers = latest.providers.map(({ id, name, model, baseUrl, anthropicUrl, claudeCode, contextWindow }) =>
        ({ id, name, model, baseUrl, anthropicUrl, claudeCode, contextWindow }));
      if (isDraft(key)) {
        if (providers.length >= 20) throw new Error(tr('最多可添加 20 个接口'));
        providers.push(values);
      } else {
        const i = providers.findIndex((p) => providerKey(p.id) === key);
        if (i < 0) throw new Error(tr('接口已删除'));
        if (action === 'delete') providers.splice(i, 1);
        else if (action === 'clear-key') providers[i].apiKey = '';
        else Object.assign(providers[i], values);
      }
      body = { providers };
    } else if (isAcpDraft(key) || key.startsWith('acp:')) {
      const { customAcp } = await api('/api/settings');
      if (isAcpDraft(key)) {
        if (customAcp.length >= 20) throw new Error(tr('最多可添加 20 个自定义 AI'));
        customAcp.push(values);
      } else {
        const i = customAcp.findIndex((c) => acpKey(c.id) === key);
        if (i < 0) throw new Error(tr('找不到这个自定义 AI'));
        if (action === 'delete') customAcp.splice(i, 1);
        else Object.assign(customAcp[i], values);
      }
      body = { customAcp };
    } else {
      body = { paths: { [key]: values.path } };
    }
    settings = await api('/api/settings', { method: 'PUT', body });
    if (isDraft(key)) {
      drafts.delete(key);
      expanded.delete(key);
      expanded.add(providerKey(settings.providers.at(-1).id));
    } else if (isAcpDraft(key)) {
      acpDrafts.delete(key);
      expanded.delete(key);
      savedAcpKey = acpKey(settings.customAcp.at(-1).id);
      expanded.add(savedAcpKey);
    } else if (action === 'delete') expanded.delete(key);
    const status = settings.acpStatuses?.[savedAcpKey || key];
    toast(status?.note || tr('已保存'), status && !status.ready ? 'error' : undefined);
    // PUT 的响应也是最新配置，即便随后的重新读取失败，也不会重复创建接口。
    try {
      await refreshEngines(true);
      settings = { acpStatuses: settings.acpStatuses, ...await api('/api/settings') };
    } finally {
      draw(key, action === 'clear-key' ? 'apiKey' : undefined);
    }
  }

  draw();
  const syncColorUI = (row, hex) => {
    const norm = String(hex || '').toLowerCase();
    for (const dot of $$('[data-color-pick]', row)) {
      const on = dot.dataset.colorPick === norm;
      dot.classList.toggle('on', on);
      dot.setAttribute('aria-pressed', String(on));
    }
    const sw = $('.conn-row > .swatch', row);
    if (sw) sw.style.setProperty('--c', hex);
  };
  el.oninput = ({ target }) => {
    if (['baseUrl', 'anthropicUrl', 'apiKey'].includes(target.name)) syncKeyHint(target.closest('.conn-item'));
    if (target.name === 'color') syncColorUI(target.closest('.conn-item'), target.value);
  };
  el.onchange = (event) => {
    if (event.target.name === 'claudeCode') syncClaudeCode(event.target.closest('.conn-item'));
  };
  el.onclick = async (event) => {
    const target = event.target.closest('button');
    if (!target) return;
    const row = target.closest('.conn-item');
    const key = row?.dataset.conn;
    if (target.dataset.colorPick && row) {
      const input = $('input[name="color"]', row);
      if (input) input.value = target.dataset.colorPick;
      syncColorUI(row, target.dataset.colorPick);
      return;
    }
    if (target.classList.contains('conn-row') && key) {
      const open = row.classList.toggle('open');
      if (open) expanded.add(key); else expanded.delete(key);
      target.setAttribute('aria-expanded', String(open));
      $('.conn-detail', row).hidden = !open;
      return;
    }
    const action = target.dataset.act;
    if (busy || !action) return;
    if (action === 'add-acp') {
      const [name = '', command = '', args = [], color] = ACP_PRESETS[target.dataset.preset] || [];
      const draft = `acp-draft:${++draftNumber}`;
      acpDrafts.set(draft, { name, command, args, ...(color ? { color } : {}) });
      expanded.delete('add-acp');
      focusDraft(draft);
      return;
    }
    if (action === 'preset') { addDraft(PRESETS[target.dataset.preset]); return; }
    if (action === 'delete' && (isDraft(key) || isAcpDraft(key))) {
      drafts.delete(key);
      acpDrafts.delete(key);
      expanded.delete(key);
      draw(key);
      return;
    }

    busy = true;
    const controls = [...$$('button[data-act]', el), ...(row ? $$('input', row) : [])];
    controls.forEach((control) => { control.disabled = true; });
    try {
      if (action === 'recheck') {
        await refreshEngines(true);
        draw();
      } else {
        const values = Object.fromEntries($$('input', row).map((input) => [input.name, valueOf(input)]));
        if (values.apiKey !== undefined) {
          values.apiKey = values.apiKey.trim();
          if (!values.apiKey) delete values.apiKey;
        }
        if (action === 'test-acp') {
          const id = isAcpDraft(key) ? undefined : key.slice(4);
          const status = await api('/api/acp/test', { method: 'POST', body: { id, ...values } });
          toast(status.note, status.ready ? undefined : 'error');
        } else await saveRow(key, action, values);
      }
    } catch (e) { toast(e.message, 'error'); }
    finally {
      busy = false;
      controls.forEach((control) => { control.disabled = false; });
      if (needsDraw) draw();
    }
  };
}

register('settings', { id: 'connections', label: tr('AI 连接'), icon: ICON.plug, order: 20, render, dispose });
