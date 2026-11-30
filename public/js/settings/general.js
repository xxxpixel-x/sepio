import { applyTheme, theme } from '../sidebar.js';
import { AUTO_HANDOFF_PRESETS, normalizeAutoHandoffPct } from '../context-memory-format.js';
import { register } from '../slots.js';
import { $, $$, ICON, api, applyDensity, esc, getDensity, state, toast, tr } from '../util.js';

async function render(el) {
  let settings;
  try { settings = await api('/api/settings'); }
  catch (e) { toast(e.message, 'error'); return; }

  const languages = [['system', tr('跟随系统')], ['zh', '中文'], ['en', 'English']];
  const themes = [['system', tr('跟随系统')], ['light', tr('浅色')], ['dark', tr('深色')]];
  const densities = [['comfortable', tr('舒适')], ['compact', tr('紧凑')]];
  const toggles = [['notify', tr('AI 做完或等你处理时提醒我')], ['keepAwake', tr('AI 工作时不让电脑睡眠')]];
  let currentAutoHandoff = normalizeAutoHandoffPct(settings.autoHandoffPct);
  const thresholds = [...new Set([...AUTO_HANDOFF_PRESETS, currentAutoHandoff])].sort((a, b) => a - b);
  let currentOrganizer = settings.memoryOrganizer?.engine || '';
  const organizerChoices = [
    ['', tr('默认（使用空间整理成员）')],
    ['gemini', 'Gemini API'],
    ...(settings.providers || []).map((p) => [`openai:${p.id}`, `${p.name}${p.model ? ` (${p.model})` : ''}`]),
  ];
  if (currentOrganizer && !organizerChoices.some(([v]) => v === currentOrganizer)) {
    organizerChoices.push([currentOrganizer, tr('{0}（已失效）', [currentOrganizer])]);
  }
  el.innerHTML = `<section class="set-group">
    <h3 class="set-group-title"><span>${esc(tr('界面'))}</span></h3>
    <div class="set-list">
      <div class="set-row">
        <label class="set-label" for="appLanguage">${esc(tr('语言'))}</label>
        <div class="set-control"><select id="appLanguage">
          ${languages.map(([value, label]) => `<option value="${esc(value)}" ${value === settings.language ? 'selected' : ''}>${esc(label)}</option>`).join('')}
        </select></div>
      </div>
      <div class="set-row">
        <span class="set-label">${esc(tr('外观'))}</span>
        <div class="set-control"><div class="seg" role="radiogroup" aria-label="${esc(tr('外观'))}">
          ${themes.map(([value, label]) => `<button type="button" class="seg-btn" role="radio" data-theme-opt="${esc(value)}">${esc(label)}</button>`).join('')}
        </div></div>
      </div>
      <div class="set-row">
        <span class="set-label">${esc(tr('界面密度'))}</span>
        <div class="set-control"><div class="seg" role="radiogroup" aria-label="${esc(tr('界面密度'))}">
          ${densities.map(([value, label]) => `<button type="button" class="seg-btn" role="radio" data-density-opt="${esc(value)}">${esc(label)}</button>`).join('')}
        </div></div>
      </div>
    </div>
  </section>
  <section class="set-group">
    <h3 class="set-group-title"><span>${esc(tr('上下文与记忆'))}</span></h3>
    <div class="set-list">
      <div class="set-row">
        <label class="set-label" for="autoHandoffPct">${tr('上下文达到此比例时自动交接')}</label>
        <div class="set-control"><select id="autoHandoffPct">${thresholds.map((v) =>
          `<option value="${v}" ${v === currentAutoHandoff ? 'selected' : ''}>${v === 0 ? tr('不自动交接') : v === 50 ? tr('{0}%（默认）', [v]) : v + '%'}</option>`).join('')}</select></div>
      </div>
      <div class="set-row">
        <label class="set-label" for="memoryOrganizer">${tr('全局记忆整理模型（推荐便宜 API）')}</label>
        <div class="set-control"><select id="memoryOrganizer">${organizerChoices.map(([value, label]) =>
          `<option value="${esc(value)}" ${value === currentOrganizer ? 'selected' : ''}>${esc(label)}</option>`).join('')}</select></div>
      </div>
    </div>
  </section>
  ${state.app.desktop ? `<section class="set-group">
    <h3 class="set-group-title"><span>${esc(tr('桌面行为'))}</span></h3>
    <div class="set-list">
      ${toggles.map(([key, label]) => `<div class="set-row">
        <span class="set-label" id="${esc(key)}-label">${esc(label)}</span>
        <div class="set-control"><label class="switch">
          <input type="checkbox" role="switch" aria-labelledby="${esc(key)}-label" data-toggle="${esc(key)}" ${settings[key] ? 'checked' : ''}><i aria-hidden="true"></i>
        </label></div>
      </div>`).join('')}
    </div>
  </section>` : ''}`;

  const bindRadioGroup = (buttons, getCurrent, onPick) => {
    const sync = () => {
      const cur = getCurrent();
      for (const button of buttons) {
        const selected = button.dataset.themeOpt === cur || button.dataset.densityOpt === cur;
        button.classList.toggle('on', selected);
        button.setAttribute('aria-checked', String(selected));
        button.tabIndex = selected ? 0 : -1;
      }
    };
    sync();
    for (const [index, button] of buttons.entries()) {
      button.onclick = () => { onPick(button.dataset.themeOpt || button.dataset.densityOpt); sync(); };
      button.onkeydown = (event) => {
        const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
        if (!step) return;
        event.preventDefault();
        const next = buttons[(index + step + buttons.length) % buttons.length];
        next.click();
        next.focus();
      };
    }
  };
  bindRadioGroup($$('[data-theme-opt]', el), () => theme, applyTheme);
  bindRadioGroup($$('[data-density-opt]', el), getDensity, applyDensity);

  $('#appLanguage', el).onchange = async ({ target }) => {
    target.disabled = true;
    try {
      await api('/api/settings', { method: 'PUT', body: { language: target.value } });
      location.reload();
    } catch (e) {
      target.value = settings.language || 'system';
      target.disabled = false;
      toast(e.message, 'error');
    }
  };
  $('#autoHandoffPct', el).onchange = async ({ target }) => {
    target.disabled = true;
    try {
      const saved = await api('/api/settings', { method: 'PUT', body: { autoHandoffPct: Number(target.value) } });
      if (saved?.autoHandoffPct == null) throw new Error(tr('当前服务器不支持自动交接设置'));
      currentAutoHandoff = normalizeAutoHandoffPct(saved.autoHandoffPct);
      target.value = String(currentAutoHandoff);
      toast(tr('已保存'));
    } catch (e) {
      target.value = String(currentAutoHandoff);
      toast(e.message, 'error');
    } finally { target.disabled = false; }
  };
  const orgSelect = $('#memoryOrganizer', el);
  if (orgSelect) orgSelect.onchange = async ({ target }) => {
    target.disabled = true;
    try {
      const value = target.value ? { engine: target.value, model: '' } : null;
      const saved = await api('/api/settings', { method: 'PUT', body: { memoryOrganizer: value } });
      currentOrganizer = saved?.memoryOrganizer?.engine || '';
      target.value = currentOrganizer;
      toast(tr('已保存'));
    } catch (e) {
      target.value = currentOrganizer;
      toast(e.message, 'error');
    } finally { target.disabled = false; }
  };
  for (const box of $$('[data-toggle]', el)) {
    box.closest('.set-row').onclick = (event) => {
      if (!event.target.closest('.switch')) box.click();
    };
    box.onchange = async () => {
      box.disabled = true;
      try { await api('/api/settings', { method: 'PUT', body: { [box.dataset.toggle]: box.checked } }); }
      catch (e) { box.checked = !box.checked; toast(e.message, 'error'); }
      finally { box.disabled = false; }
    };
  }
}

register('settings', { id: 'general', label: tr('通用'), icon: ICON.settings, order: 10, render });
