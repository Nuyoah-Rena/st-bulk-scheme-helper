(() => {
  const EXT_KEY = 'st_bulk_scheme_helper';
  let openaiMod = null, wiMod = null;
  const state = {
    preset: { bulk: false, selected: new Set(), rangeMode: false, rangeAnchor: null },
    world: { bulk: false, selected: new Set(), rangeMode: false, rangeAnchor: null },
    activeDockMode: null,
    presetSwitching: false,
    dockFolded: false,
    inserting: false,
  };

  // SillyTavern 出厂内置条目（PromptManager.js chatCompletionDefaultPrompts），按 ID 保护，不依赖预设里的标记是否完整
  const PROTECTED_PROMPT_IDS = new Set([
    'main', 'nsfw', 'jailbreak', 'enhanceDefinitions',
    'dialogueExamples', 'chatHistory', 'worldInfoBefore', 'worldInfoAfter',
    'charDescription', 'charPersonality', 'scenario', 'personaDescription',
  ]);

  /* ===== BaiBai 分组供电：记在方案里的保留键（不会和条目 ID 冲突） ===== */
  const GROUP_POWER_KEY = '__baibaiGroupPower__';
  const META_KEY = '__entryMeta__';
  const isReservedSnapKey = (k) => k === GROUP_POWER_KEY || k === META_KEY;
  const countEntries = (snap) => Object.keys(snap || {}).filter((k) => !isReservedSnapKey(k)).length;

  function hashContent(str) {
    let h = 2166136261;
    const s = String(str ?? '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function readPresetEntriesSync() {
    const pm = openaiMod?.promptManager;
    const order = pm?.getPromptOrderForCharacter?.(pm.activeCharacter);
    const prompts = pm?.serviceSettings?.prompts || openaiMod?.oai_settings?.prompts || [];
    const byId = new Map(prompts.map((p) => [p.identifier, p]));
    if (Array.isArray(order) && order.length) {
      return order.filter((e) => e?.identifier).map((e) => {
        const p = byId.get(e.identifier);
        return {
          id: e.identifier,
          name: String(p?.name ?? '').trim() || e.identifier,
          content: p?.content || '',
        };
      });
    }
    return Array.from(document.querySelectorAll('#completion_prompt_manager_list li[data-pm-identifier]')).map((li) => {
      const id = li.getAttribute('data-pm-identifier');
      const p = byId.get(id);
      const nameEl = li.querySelector('.completion_prompt_manager_prompt_name');
      return {
        id,
        name: String(p?.name ?? nameEl?.textContent ?? '').trim() || id,
        content: p?.content || '',
      };
    }).filter((x) => x.id);
  }

  // 读写世界书的接口：优先用模块里的，拿不到就用酒馆 context 里的
  const wiApi = () => ({
    load: wiMod?.loadWorldInfo || getCtx().loadWorldInfo,
    save: wiMod?.saveWorldInfo || getCtx().saveWorldInfo,
  });

  async function readCurrentEntries(mode, targetName) {
    if (mode === 'preset') return readPresetEntriesSync();
    const { load: loadWI } = wiApi();
    if (loadWI && targetName) {
      const data = await loadWI(targetName);
      if (data?.entries) {
        return Object.entries(data.entries).map(([uid, e]) => ({
          id: String(uid),
          name: String(e.comment || '').trim() || (Array.isArray(e.key) ? e.key.join(', ') : '') || `#${uid}`,
          content: e.content || '',
        }));
      }
    }
    return [];
  }

  function buildEntryMeta(entries) {
    const meta = {};
    (entries || []).forEach((e) => {
      if (e?.id) meta[e.id] = { n: e.name, h: hashContent(e.content) };
    });
    return meta;
  }

  function inspectScheme(snap, currentEntries) {
    const meta = (snap && typeof snap[META_KEY] === 'object') ? snap[META_KEY] : null;
    const curMap = new Map(currentEntries.map((e) => [e.id, e]));
    const onList = [];
    const offList = [];
    let hasChanges = false;

    currentEntries.forEach((e) => {
      if (!Object.prototype.hasOwnProperty.call(snap || {}, e.id)) {
        hasChanges = true;
        offList.push({ id: e.id, name: e.name, change: 'added' });
        return;
      }
      const isOn = Boolean(snap[e.id]);
      const oldMeta = meta && meta[e.id];
      const modified = Boolean(oldMeta && oldMeta.h !== hashContent(e.content));
      if (modified) hasChanges = true;
      (isOn ? onList : offList).push({ id: e.id, name: e.name, change: modified ? 'modified' : null });
    });

    Object.keys(snap || {}).forEach((k) => {
      if (isReservedSnapKey(k) || curMap.has(k)) return;
      hasChanges = true;
      const oldName = (meta && meta[k] && meta[k].n) ? meta[k].n : k;
      (Boolean(snap[k]) ? onList : offList).push({ id: k, name: oldName, change: 'deleted' });
    });

    const validOn = onList.filter((x) => x.change !== 'deleted').length;
    return { onList, offList, validOn, totalCurrent: currentEntries.length, hasChanges };
  }

  function getBaiBaiGroupEls() {
    return Array.from(document.querySelectorAll('#completion_prompt_manager_list li.bai-bai-preset-group[data-preset-group-id]'));
  }

  // 返回 { 分组ID: 是否供电 }；页面上没有分组时返回 null（表示不知道，不去动记录）
  function readGroupPower() {
    const els = getBaiBaiGroupEls();
    if (!els.length) return null;
    const m = {};
    els.forEach((g) => { m[g.getAttribute('data-preset-group-id')] = !g.classList.contains('bai-bai-preset-group-powered-off'); });
    return m;
  }

  // 状态不一致的分组替用户点一下 BaiBai 自己的供电开关，返回切换了几个
  function applyGroupPower(rec) {
    if (!rec || typeof rec !== 'object') return 0;
    let c = 0;
    getBaiBaiGroupEls().forEach((g) => {
      const id = g.getAttribute('data-preset-group-id');
      if (!Object.prototype.hasOwnProperty.call(rec, id)) return;
      const on = !g.classList.contains('bai-bai-preset-group-powered-off');
      if (on === Boolean(rec[id])) return;
      const tg = g.querySelector(':scope > .bai-bai-preset-group-header .bai-bai-preset-group-enable-toggle');
      if (tg) { tg.click(); c++; }
    });
    return c;
  }

  const getCtx = () => (window.SillyTavern?.getContext ? window.SillyTavern.getContext() : {});
  const notify = (t, m) => (window.toastr?.[t] ? window.toastr[t](m) : console.log(`[批量方案助手:${t}]`, m));

  function stopDrawerClose(el) {
    ['pointerdown', 'mousedown', 'touchstart', 'click'].forEach((evt) => {
      el.addEventListener(evt, (e) => e.stopPropagation(), false);
    });
  }

  function isDrawerListOpen(mode) {
    const panelId = mode === 'preset' ? 'left-nav-panel' : 'WorldInfo';
    const listId = mode === 'preset' ? 'completion_prompt_manager_list' : 'world_popup_entries_list';
    const panel = document.getElementById(panelId);
    const list = document.getElementById(listId);
    if (!list) return false;
    if (panel) {
      if (panel.classList.contains('closedDrawer')) return false;
      if (panel.classList.contains('openDrawer')) {
        const r = list.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      }
    }
    const r = list.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(list).visibility !== 'hidden';
  }

  function getRawStore() {
    const ctx = getCtx();
    const ext = ctx.extensionSettings || (window.extension_settings = window.extension_settings || {});
    if (!ext[EXT_KEY]) ext[EXT_KEY] = { presetSchemes: {}, worldSchemes: {}, activePresetScheme: {}, activeWorldScheme: {} };
    const s = ext[EXT_KEY];
    s.presetSchemes ||= {}; s.worldSchemes ||= {}; s.activePresetScheme ||= {}; s.activeWorldScheme ||= {};
    return s;
  }

  /* ===== 预设方案存进预设文件本身（随预设导出/导入/改名） ===== */
  const PRESET_EXT_PATH = 'stBulkSchemeHelper.schemes';
  const migratingPresets = new Set();
  const unsavedMergedPresets = new Set();

  function getPresetExtApi() {
    const pm = getCtx().getPresetManager?.('openai');
    return (typeof pm?.readPresetExtensionField === 'function' && typeof pm?.writePresetExtensionField === 'function') ? pm : null;
  }

  // 切换预设途中：下拉框已是新名字，但 oai_settings.extensions 还是旧预设的，此时不读写预设字段
  function isPresetDataReady() {
    if (state.presetSwitching) return false;
    const cur = openaiMod?.oai_settings?.preset_settings_openai;
    return !cur || cur === getPresetName();
  }

  function getStore() {
    const s = getRawStore();
    const pm = getPresetExtApi(), pname = getPresetName();
    if (!pm || !pname || !isPresetDataReady()) return s;
    const fromPreset = pm.readPresetExtensionField({ path: PRESET_EXT_PATH });
    if (fromPreset && typeof fromPreset === 'object') {
      s.presetSchemes[pname] = structuredClone(fromPreset);
    } else if (unsavedMergedPresets.has(pname)) {
      delete s.presetSchemes[pname];
      unsavedMergedPresets.delete(pname);
    } else if (Object.keys(s.presetSchemes[pname] || {}).length && !migratingPresets.has(pname)) {
      migratingPresets.add(pname);
      pm.writePresetExtensionField({ path: PRESET_EXT_PATH, value: structuredClone(s.presetSchemes[pname]) })
        .finally(() => migratingPresets.delete(pname));
    }
    return s;
  }

  function persistStore() {
    const fn = getCtx().saveSettingsDebounced || window.saveSettingsDebounced;
    if (typeof fn === 'function') fn();
    const pm = getPresetExtApi(), pname = getPresetName();
    if (!pm || !pname || !isPresetDataReady()) return;
    const local = getRawStore().presetSchemes[pname] || {};
    const fromPreset = pm.readPresetExtensionField({ path: PRESET_EXT_PATH }) || {};
    if (JSON.stringify(local) !== JSON.stringify(fromPreset)) {
      pm.writePresetExtensionField({ path: PRESET_EXT_PATH, value: structuredClone(local) });
    }
  }

  async function tryImport(paths) {
    for (const p of paths) { try { return await import(p); } catch (_) {} }
    return null;
  }

  function reloadWorldUI() {
    if (window.$) window.$('#world_editor_select').trigger('change');
    else document.querySelector('#world_editor_select')?.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function downloadJson(name, obj) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 1200);
  }

  function getPresetName() {
    const sel = document.querySelector('#settings_preset_openai');
    const txt = sel?.selectedOptions?.[0]?.textContent?.trim();
    if (txt) return txt;
    return getCtx().getPresetManager?.('openai')?.getSelectedPresetName?.() || '默认预设';
  }

  function getWorldName() {
    const sel = document.querySelector('#world_editor_select');
    if (!sel || sel.value === '' || sel.value == null) return null;
    const idx = Number(sel.value);
    if (wiMod?.world_names && !Number.isNaN(idx) && wiMod.world_names[idx]) return wiMod.world_names[idx];
    const txt = sel.selectedOptions?.[0]?.textContent?.trim() || '';
    return (!txt || txt.startsWith('---')) ? null : txt;
  }

  function getItems(mode) {
    const list = document.querySelector(mode === 'preset' ? '#completion_prompt_manager_list' : '#world_popup_entries_list');
    if (!list) return [];
    const sel = mode === 'preset' ? 'li[data-pm-identifier]' : '.world_entry[uid]';
    const items = Array.from(list.querySelectorAll(sel)).filter((el) => el.style.display !== 'none' && getComputedStyle(el).display !== 'none');
    return items;
  }

  const getItemId = (mode, el) => el.getAttribute(mode === 'preset' ? 'data-pm-identifier' : 'uid');

  /* ================== 弹窗（挂到 html 根节点，永不被 body 偏移） ================== */
  function ensureModal() {
    hideRecDock();
    let bd = document.getElementById('st-bs-modal-backdrop');
    if (!bd) {
      bd = document.createElement('div');
      bd.id = 'st-bs-modal-backdrop';
      bd.innerHTML = '<div class="st-bs-modal-card"></div>';
      stopDrawerClose(bd);
      document.documentElement.appendChild(bd);
    }
    bd.style.height = `${window.innerHeight}px`;
    bd.querySelector('.st-bs-subpop')?.remove();
    return bd;
  }

  const closeModal = () => { hideRecDock(); document.getElementById('st-bs-modal-backdrop')?.classList.remove('open'); };

  function showConfirm({ title, desc, okText = '确认', cancelText = '取消', danger = false }) {
    return new Promise((resolve) => {
      const bd = ensureModal(), card = bd.querySelector('.st-bs-modal-card');
      card.innerHTML = `<div class="st-bs-modal-title"></div><div class="st-bs-modal-desc"></div>
        <div class="st-bs-modal-actions">
          <button type="button" class="st-bs-btn" data-act="cancel"></button>
          <button type="button" class="st-bs-btn ${danger ? 'st-bs-btn-danger' : 'st-bs-btn-primary'}" data-act="ok"></button>
        </div>`;
      card.querySelector('.st-bs-modal-title').textContent = title;
      card.querySelector('.st-bs-modal-desc').textContent = desc;
      card.querySelector('[data-act="cancel"]').textContent = cancelText;
      card.querySelector('[data-act="ok"]').textContent = okText;
      const done = (v) => { bd.onclick = null; closeModal(); resolve(v); };
      card.querySelector('[data-act="cancel"]').onclick = () => done(false);
      card.querySelector('[data-act="ok"]').onclick = () => done(true);
      bd.onclick = (e) => { if (e.target === bd) done(false); };
      bd.classList.add('open');
    });
  }

  function showSaveSchemeModal(mode, fromSaveHook = false, presetInputName = null) {
    const targetName = mode === 'preset' ? getPresetName() : getWorldName();
    if (!targetName) return notify('warning', '请先打开一个世界书再保存方案');
    const store = getStore();
    const bucket = mode === 'preset' ? store.presetSchemes : store.worldSchemes;
    const activeMap = mode === 'preset' ? store.activePresetScheme : store.activeWorldScheme;
    const names = Object.keys(bucket[targetName] || {});

    const bd = ensureModal(), card = bd.querySelector('.st-bs-modal-card');
    card.innerHTML = `
      <div class="st-bs-modal-title">${fromSaveHook ? '是否存为开关方案？' : '存为开关方案'}</div>
      <div class="st-bs-modal-desc"></div>
      <input type="text" class="st-bs-modal-input" placeholder="输入方案名称（如：港风、双语）" />
      <div class="st-bs-modal-chips"></div>
      <div class="st-bs-modal-actions">
        <button type="button" class="st-bs-btn" data-act="cancel">${fromSaveHook ? '取消（仅保存预设）' : '取消'}</button>
        <button type="button" class="st-bs-btn st-bs-btn-primary" data-act="ok">确认存入</button>
      </div>`;
    card.querySelector('.st-bs-modal-desc').textContent =
      `当前${mode === 'preset' ? '预设' : '世界书'}：「${targetName}」。将记录当前所有条目的开/关状态，方便随时一键切换。`;
    const input = card.querySelector('.st-bs-modal-input');
    input.value = presetInputName !== null ? presetInputName : (activeMap[targetName] || '');

    const chips = card.querySelector('.st-bs-modal-chips');
    if (names.length) {
      names.forEach((n) => {
        const c = document.createElement('span');
        c.className = 'st-bs-chip'; c.textContent = n;
        c.onclick = () => { input.value = n; };
        chips.appendChild(c);
      });
    } else chips.style.display = 'none';

    const save = async () => {
      const name = input.value.trim();
      if (!name) { notify('warning', '请输入方案名称'); return; }
      await saveScheme(mode, targetName, name);
      closeModal();
    };
    card.querySelector('[data-act="cancel"]').onclick = closeModal;
    card.querySelector('[data-act="ok"]').onclick = save;
    input.onkeydown = (e) => { if (e.key === 'Enter') save(); };
    bd.onclick = (e) => { if (e.target === bd) closeModal(); };
    bd.classList.add('open');
  }

  function reorderObjectKeys(obj, orderedKeys) {
    if (!obj || typeof obj !== 'object') return;
    const rebuilt = {};
    orderedKeys.forEach((k) => { if (Object.prototype.hasOwnProperty.call(obj, k)) rebuilt[k] = obj[k]; });
    Object.keys(obj).forEach((k) => { if (!Object.prototype.hasOwnProperty.call(rebuilt, k)) rebuilt[k] = obj[k]; });
    Object.keys(obj).forEach((k) => delete obj[k]);
    Object.assign(obj, rebuilt);
  }

  // 仅按住最左侧「三横」把手可拖动排序；其他区域长按/滑动完全不触发，防误触
  function bindHandleDrag(container, itemSelector, onReorder, scroller = container) {
    if (!container || container.dataset.stDragBound) return;
    container.dataset.stDragBound = '1';

    let dragging = null;
    const preventTouchScroll = (e) => { if (dragging) e.preventDefault(); };

    container.addEventListener('click', (e) => {
      if (e.target?.closest?.('.st-bs-drag-handle')) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);

    container.addEventListener('pointerdown', (e) => {
      const handle = e.target?.closest?.('.st-bs-drag-handle');
      if (!handle || !container.contains(handle)) return;
      if (e.button && e.button !== 0) return;
      const row = handle.closest(itemSelector);
      if (!row || row.parentElement !== container) return;

      e.preventDefault();
      e.stopPropagation();

      const rect = row.getBoundingClientRect();
      const ghost = row.cloneNode(true);
      ghost.classList.add('st-bs-drag-ghost');
      ghost.style.left = `${rect.left}px`;
      ghost.style.top = `${rect.top}px`;
      ghost.style.width = `${rect.width}px`;
      ghost.style.height = `${rect.height}px`;
      document.documentElement.appendChild(ghost);

      row.classList.add('st-bs-drag-placeholder');
      try { handle.setPointerCapture(e.pointerId); } catch (_) {}

      const initialKeys = Array.from(container.querySelectorAll(`:scope > ${itemSelector}`)).map((el) => el.dataset.dragKey);
      let rafId = 0;
      let lastY = e.clientY;

      const updateSwap = (clientY) => {
        const siblings = Array.from(container.querySelectorAll(`:scope > ${itemSelector}`)).filter((el) => el !== row);
        let placed = false;
        for (const sib of siblings) {
          const r = sib.getBoundingClientRect();
          if (clientY < r.top + r.height / 2) {
            container.insertBefore(row, sib);
            placed = true;
            break;
          }
        }
        if (!placed) container.appendChild(row);
      };

      const autoScroll = () => {
        if (!dragging) return;
        const cr = scroller.getBoundingClientRect();
        const edge = 36;
        let delta = 0;
        if (lastY < cr.top + edge) delta = -Math.ceil((cr.top + edge - lastY) / 5);
        else if (lastY > cr.bottom - edge) delta = Math.ceil((lastY - (cr.bottom - edge)) / 5);
        if (delta !== 0) {
          const prev = scroller.scrollTop;
          scroller.scrollTop += delta;
          if (scroller.scrollTop !== prev) updateSwap(lastY);
        }
        rafId = requestAnimationFrame(autoScroll);
      };

      dragging = { handle, row, ghost, pointerId: e.pointerId, offsetY: e.clientY - rect.top, initialKeys };

      const onMove = (ev) => {
        if (!dragging || ev.pointerId !== dragging.pointerId) return;
        ev.preventDefault();
        lastY = ev.clientY;
        ghost.style.top = `${ev.clientY - dragging.offsetY}px`;
        updateSwap(ev.clientY);
      };

      const finish = (ev) => {
        if (!dragging || (ev && ev.pointerId !== dragging.pointerId)) return;
        cancelAnimationFrame(rafId);
        document.removeEventListener('touchmove', preventTouchScroll, { passive: false });
        window.removeEventListener('pointermove', onMove, { passive: false });
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        try { dragging.handle.releasePointerCapture(dragging.pointerId); } catch (_) {}
        dragging.ghost.remove();
        dragging.row.classList.remove('st-bs-drag-placeholder');
        const newKeys = Array.from(container.querySelectorAll(`:scope > ${itemSelector}`)).map((el) => el.dataset.dragKey);
        const changed = newKeys.length === dragging.initialKeys.length && newKeys.some((k, i) => k !== dragging.initialKeys[i]);
        dragging = null;
        if (changed) onReorder(newKeys);
      };

      document.addEventListener('touchmove', preventTouchScroll, { passive: false });
      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
      rafId = requestAnimationFrame(autoScroll);
    });
  }

  function showSchemePickerModal(mode) {
    const targetName = mode === 'preset' ? getPresetName() : getWorldName();
    if (!targetName) return notify('warning', '请先在上方选择一本世界书');

    const store = getStore();
    const bucket = mode === 'preset' ? store.presetSchemes : store.worldSchemes;
    const activeMap = mode === 'preset' ? store.activePresetScheme : store.activeWorldScheme;
    const names = Object.keys(bucket[targetName] || {});
    const cur = activeMap[targetName] || '';

    const curChat = getCurrentActiveChatInfo();
    const curBind = curChat ? getChatBindings(mode)[curChat.chatKey] : null;
    const curBindLabel = curBind
      ? (curBind.targetName === targetName ? curBind.schemeName : `${curBind.targetName} · ${curBind.schemeName}`)
      : '';

    const bd = ensureModal(), card = bd.querySelector('.st-bs-modal-card');
    card.innerHTML = `
      <div class="st-bs-modal-title">切换开关方案</div>
      <div class="st-bs-modal-desc">当前${mode === 'preset' ? '预设' : '世界书'}：「${escapeHtml(targetName)}」</div>
      ${mode === 'preset' && names.length ? '<button type="button" class="st-bs-btn" data-act="refresh" style="width:100%;margin:0 0 10px;"><i class="fa-solid fa-rotate"></i> 刷新全部方案</button>' : ''}
      ${curBind ? `<button type="button" class="st-bs-btn" data-act="unbind-cur" style="width:100%;margin:0 0 10px;color:#c94a5a;border-color:rgba(201,74,90,0.38);"><i class="fa-solid fa-link-slash"></i> 解绑当前聊天窗口（已绑：${escapeHtml(curBindLabel)}）</button>` : ''}
      <div class="st-bs-scheme-list"></div>
      <div class="st-bs-modal-actions">
        <button type="button" class="st-bs-btn" data-act="close">关闭</button>
        <button type="button" class="st-bs-btn st-bs-btn-primary" data-act="add">+ 存为新方案</button>
      </div>`;

    const curPresetEntries = mode === 'preset' ? readPresetEntriesSync() : null;
    const listEl = card.querySelector('.st-bs-scheme-list');
    if (!names.length) {
      listEl.innerHTML = '<div style="text-align:center;opacity:0.65;padding:14px 0;font-size:13px;">还没有保存过方案，点右下角「+ 存为新方案」即可保存当前开关状态。</div>';
    } else {
      names.forEach((name) => {
        const snap = bucket[targetName]?.[name];
        const drifted = curPresetEntries && snap ? inspectScheme(snap, curPresetEntries).hasChanges : false;
        const row = document.createElement('div');
        row.className = 'st-bs-scheme-row' + (name === cur ? ' active' : '');
        row.dataset.dragKey = name;
        row.innerHTML = `
          <span class="st-bs-drag-handle" title="按住拖动排序"><i class="fa-solid fa-bars"></i></span>
          <div class="st-bs-scheme-row-main">
            <i class="fa-solid ${name === cur ? 'fa-circle-check' : 'fa-circle'}" style="font-size:12px;opacity:${name === cur ? 1 : 0.35};color:${name === cur ? '#9b6b78' : 'inherit'};"></i>
            <span class="st-bs-scheme-row-name"></span>
            ${drifted ? '<span class="st-bs-drift-dot" title="预设有变动，点开查看详情"></span>' : ''}
          </div>
          <div class="st-bs-scheme-row-actions">
            <button type="button" class="st-bs-scheme-row-btn st-bs-bind-btn${countSchemeBindings(mode, targetName, name) ? ' has-bind' : ''}" data-row-act="bind" title="绑定聊天窗口">${LINK_SVG}${countSchemeBindings(mode, targetName, name) ? `<span class="st-bs-bind-badge">${countSchemeBindings(mode, targetName, name)}</span>` : ''}</button>
            <button type="button" class="st-bs-scheme-row-btn" data-row-act="rename" title="重命名此方案">${PENCIL_SVG}</button>
            <button type="button" class="st-bs-scheme-row-btn" data-row-act="overwrite" title="用当前开关覆盖此方案"><i class="fa-solid fa-floppy-disk"></i></button>
            <button type="button" class="st-bs-scheme-row-btn danger" data-row-act="del" title="删除此方案"><i class="fa-solid fa-trash-can"></i></button>
          </div>`;
        row.querySelector('.st-bs-scheme-row-name').textContent = name;

        row.querySelector('.st-bs-scheme-row-main').onclick = () => {
          showSchemeDetailPopup(bd, mode, targetName, name);
        };
        row.querySelector('[data-row-act="bind"]').onclick = () => {
          showChatBindPopup(bd, mode, targetName, name);
        };
        row.querySelector('[data-row-act="rename"]').onclick = () => {
          openSubPopup(bd, (box, closeSub) => {
            box.innerHTML = `
              <div class="st-bs-modal-title">重命名开关方案</div>
              <div class="st-bs-search-capsule st-bs-subpop-input"><input type="text" class="st-bs-search-input" /></div>
              <div class="st-bs-modal-actions">
                <button type="button" class="st-bs-btn" data-sub="no">取消</button>
                <button type="button" class="st-bs-btn st-bs-btn-primary" data-sub="yes">确定</button>
              </div>`;
            const input = box.querySelector('input');
            input.value = name;
            const confirmRename = () => {
              const nextName = input.value.trim();
              if (!nextName) return notify('warning', '请输入方案名称');
              if (nextName === name) return closeSub();
              const schemes = bucket[targetName];
              if (!schemes) return closeSub();
              if (Object.prototype.hasOwnProperty.call(schemes, nextName)) {
                return notify('warning', `已经有叫「${nextName}」的方案了`);
              }
              const rebuilt = {};
              Object.keys(schemes).forEach((k) => { rebuilt[k === name ? nextName : k] = schemes[k]; });
              Object.keys(schemes).forEach((k) => delete schemes[k]);
              Object.assign(schemes, rebuilt);
              if (activeMap[targetName] === name) activeMap[targetName] = nextName;
              Object.values(getChatBindings(mode)).forEach((b) => {
                if (b && b.targetName === targetName && b.schemeName === name) b.schemeName = nextName;
              });
              persistStore();
              refreshSchemeButton(mode);
              notify('success', `已重命名为「${nextName}」`);
              showSchemePickerModal(mode);
            };
            box.querySelector('[data-sub="no"]').onclick = closeSub;
            box.querySelector('[data-sub="yes"]').onclick = confirmRename;
            input.onkeydown = (e) => { if (e.key === 'Enter') confirmRename(); };
            setTimeout(() => input.focus(), 30);
          });
        };
        row.querySelector('[data-row-act="overwrite"]').onclick = async () => {
          await saveScheme(mode, targetName, name);
          showSchemePickerModal(mode);
        };
        row.querySelector('[data-row-act="del"]').onclick = async () => {
          const ok = await showConfirm({
            title: '删除方案',
            desc: `确定删除方案「${name}」吗？（不会影响原条目）`,
            okText: '删除',
            danger: true,
          });
          if (ok) {
            if (bucket[targetName]) delete bucket[targetName][name];
            if (activeMap[targetName] === name) delete activeMap[targetName];
            const bMap = getChatBindings(mode);
            Object.keys(bMap).forEach((k) => {
              if (bMap[k] && bMap[k].targetName === targetName && bMap[k].schemeName === name) delete bMap[k];
            });
            persistStore();
            refreshSchemeButton(mode);
            notify('info', `已删除方案「${name}」`);
          }
          showSchemePickerModal(mode);
        };
        listEl.appendChild(row);
      });
      bindHandleDrag(listEl, '.st-bs-scheme-row', (newKeys) => {
        if (!bucket[targetName]) return;
        reorderObjectKeys(bucket[targetName], newKeys);
        persistStore();
      });
    }

    card.querySelector('[data-act="close"]').onclick = closeModal;
    card.querySelector('[data-act="add"]').onclick = () => showSaveSchemeModal(mode, false, '');
    const refreshBtn = card.querySelector('[data-act="refresh"]');
    if (refreshBtn) refreshBtn.onclick = () => { refreshAllPresetSchemes(); showSchemePickerModal(mode); };
    const unbindCurBtn = card.querySelector('[data-act="unbind-cur"]');
    if (unbindCurBtn) {
      unbindCurBtn.onclick = () => {
        if (!curChat) return;
        const bMap = getChatBindings(mode);
        const old = bMap[curChat.chatKey];
        if (!old) return;
        delete bMap[curChat.chatKey];
        persistStore();
        notify('info', `已解绑当前聊天窗口（原绑定：${old.schemeName}）`);
        showSchemePickerModal(mode);
      };
    }
    bd.onclick = (e) => { if (e.target === bd) closeModal(); };
    bd.classList.add('open');
  }

  /* ================== 开关方案详情预览（可拖分割条 + 超小展开键 + 绿色变动提醒） ================== */
  async function showSchemeDetailPopup(bd, mode, targetName, schemeName) {
    const store = getStore();
    const bucket = mode === 'preset' ? store.presetSchemes : store.worldSchemes;
    const snap = bucket[targetName]?.[schemeName];
    if (!snap) return;

    const currentEntries = await readCurrentEntries(mode, targetName);
    const info = inspectScheme(snap, currentEntries);
    const tagText = { added: '新增', modified: '已改', deleted: '已删' };
    // 右上角：两个数都只算方案自己存的条目；旁边 +N（预设新加、方案里没有）/ −N（方案里有、预设已删）
    const nAdded = info.offList.filter((x) => x.change === 'added').length;
    const nDeleted = [...info.onList, ...info.offList].filter((x) => x.change === 'deleted').length;
    const schemeTotal = info.onList.length + info.offList.length - nAdded;

    openSubPopup(bd, (box, closeSub) => {
      box.classList.add('st-bs-sd-card');
      box.innerHTML = `
        <div class="st-bs-sd-header">
          <div class="st-bs-sd-title"></div>
          <span class="st-bs-sd-counter">${info.onList.length} / ${schemeTotal}${nAdded ? ` <span class="st-bs-sd-diff-add">+${nAdded}</span>` : ''}${nDeleted ? ` <span class="st-bs-sd-diff-del">−${nDeleted}</span>` : ''}</span>
        </div>
        <div class="st-bs-sd-split" data-split>
          <div class="st-bs-sd-pane" data-pane="on">
            <div class="st-bs-sd-label" data-toggle-pane="on">
              <span>已开启（${info.onList.length}）</span>
              <button type="button" class="st-bs-sd-exp-btn" data-exp="on" title="展开 / 还原"><i class="fa-solid fa-maximize"></i></button>
            </div>
            <div class="st-bs-sd-box" data-box="on"></div>
          </div>
          <div class="st-bs-sd-divider" data-divider title="上下拖动调整比例">
            <span class="st-bs-sd-divider-grip"><i class="fa-solid fa-arrows-up-down"></i></span>
          </div>
          <div class="st-bs-sd-pane" data-pane="off">
            <div class="st-bs-sd-label" data-toggle-pane="off">
              <span>已关闭（${info.offList.length}）</span>
              <button type="button" class="st-bs-sd-exp-btn" data-exp="off" title="展开 / 还原"><i class="fa-solid fa-maximize"></i></button>
            </div>
            <div class="st-bs-sd-box" data-box="off"></div>
          </div>
        </div>
        ${info.hasChanges ? '<div class="st-bs-sd-hint">绿色条目表示当前预设已有变动（新增 / 已改 / 已删），方案尚未更新。</div>' : ''}
        <div class="st-bs-modal-actions st-bs-modal-actions-wrap">
          <button type="button" class="st-bs-btn" data-sub="back">返回</button>
          ${info.hasChanges ? '<button type="button" class="st-bs-btn" data-sub="sync">同步变动</button>' : ''}
          <button type="button" class="st-bs-btn st-bs-btn-primary" data-sub="apply">应用此方案</button>
        </div>`;

      box.querySelector('.st-bs-sd-title').textContent = schemeName;

      /* ===== 点条目名看内容：在同一个弹窗里切过去，返回时列表、比例、滚动位置原样不动 ===== */
      const mainWrap = document.createElement('div');
      mainWrap.className = 'st-bs-sd-wrap';
      while (box.firstChild) mainWrap.appendChild(box.firstChild);
      box.appendChild(mainWrap);
      const curById = new Map(currentEntries.map((e) => [e.id, e]));
      const showItemPreview = (it, isOn) => {
        const boxes = Array.from(mainWrap.querySelectorAll('.st-bs-sd-box'));
        const keep = { card: box.scrollTop, boxes: boxes.map((b) => b.scrollTop) };
        mainWrap.classList.add('is-hidden');
        const cur = curById.get(it.id);
        const pv = document.createElement('div');
        pv.className = 'st-bs-sd-wrap';
        pv.innerHTML = `
          <div class="st-bs-sd-header">
            <div class="st-bs-sd-title"></div>
            <div class="st-bs-pv-head-r">
              ${it.change ? `<span class="st-bs-sd-badge">${tagText[it.change] || '变动'}</span>` : ''}
              <button type="button" class="st-bs-sd-exp-btn st-bs-pv-tr" title="英译中"><i class="fa-solid fa-language"></i></button>
              <button type="button" class="st-bs-sd-exp-btn st-bs-pv-gear" title="字号 / 行间距">${TEXT_SIZE_SVG}</button>
            </div>
          </div>
          <div class="st-bs-sd-prev-meta">
            <div class="st-bs-sd-prev-where">
              <div data-where="book"></div>
              ${mode === 'preset' ? '<div data-where="group"></div>' : ''}
            </div>
          </div>
          <div class="st-bs-preview-box st-bs-preview-content st-bs-sd-prev-content"></div>
          <div class="st-bs-modal-actions"><button type="button" class="st-bs-btn" data-prev-back>返回</button></div>`;
        // 标题：没开的条目加删除线
        const titleEl = pv.querySelector('.st-bs-sd-title');
        titleEl.textContent = it.name;
        titleEl.classList.toggle('is-off', !isOn);
        // 第二行：在哪个预设 / 世界书（不带「」）；预设再标出所在的 BaiBai 分组
        const bookEl = pv.querySelector('[data-where="book"]');
        bookEl.textContent = targetName;
        const groupEl = pv.querySelector('[data-where="group"]');
        if (groupEl) {
          const gName = it.change === 'deleted' ? '' : getGroupNameOf(it.id);
          groupEl.textContent = it.change === 'deleted' ? '（已删除，不知道原来的分组）' : (gName ? `「${gName}」` : '未分组');
        }
        const content = pv.querySelector('.st-bs-preview-content');
        if (it.change === 'deleted' || !cur) content.innerHTML = '<span style="opacity:.6">（这个条目已经删掉了，看不到内容）</span>';
        else if (!cur.content) content.innerHTML = '<span style="opacity:.6">（空）</span>';
        else content.textContent = cur.content;
        // 齿轮：点开在分组下面出现 字号 / 行间距，再点收回
        mountPvSettings(pv.querySelector('.st-bs-pv-gear'), pv.querySelector('.st-bs-sd-prev-meta'), content);
        mountPvTranslate(pv.querySelector('.st-bs-pv-tr'), content, it.change === 'deleted' || !cur ? '' : cur.content);
        pv.querySelector('[data-prev-back]').onclick = () => {
          pv.remove();
          mainWrap.classList.remove('is-hidden');
          box.scrollTop = keep.card;
          boxes.forEach((b, i) => { b.scrollTop = keep.boxes[i]; });
        };
        box.appendChild(pv);
        box.scrollTop = 0;
        // 开头是「（【这类符号时，往左挪掉符号自带的空白，让它和条目名首字对齐
        hangOpenPunct(bookEl);
        if (groupEl) hangOpenPunct(groupEl);
      };

      const fillBox = (el, items, cls) => {
        if (!items.length) {
          el.innerHTML = '<div class="st-bs-sd-empty">（无）</div>';
          return;
        }
        items.forEach((it) => {
          const row = document.createElement('div');
          row.className = `st-bs-sd-item ${cls}${it.change ? ' is-changed' : ''}`;
          const nameSpan = document.createElement('span');
          nameSpan.className = 'st-bs-sd-item-name';
          nameSpan.textContent = it.name;
          row.appendChild(nameSpan);
          if (it.change) {
            const badge = document.createElement('span');
            badge.className = 'st-bs-sd-badge';
            badge.textContent = tagText[it.change] || '变动';
            row.appendChild(badge);
          }
          row.title = '点一下看内容';
          row.addEventListener('click', () => showItemPreview(it, cls === 'is-on'));
          el.appendChild(row);
        });
      };

      fillBox(box.querySelector('[data-box="on"]'), info.onList, 'is-on');
      fillBox(box.querySelector('[data-box="off"]'), info.offList, 'is-off');

      /* ===== A + B：中线拖动调整比例 + 超小展开键一键独享全高 ===== */
      const splitEl = box.querySelector('[data-split]');
      const paneOn = box.querySelector('[data-pane="on"]');
      const paneOff = box.querySelector('[data-pane="off"]');
      const divider = box.querySelector('[data-divider]');
      const expOn = box.querySelector('[data-exp="on"]');
      const expOff = box.querySelector('[data-exp="off"]');

      let ratio = 0.5;
      let expanded = null; // 'on' | 'off' | null

      const applySplit = () => {
        if (expanded === 'on') {
          paneOn.classList.remove('collapsed');
          paneOff.classList.add('collapsed');
          paneOn.style.flex = '1 1 0';
          paneOff.style.flex = '0 0 auto';
          divider.style.display = 'none';
        } else if (expanded === 'off') {
          paneOn.classList.add('collapsed');
          paneOff.classList.remove('collapsed');
          paneOn.style.flex = '0 0 auto';
          paneOff.style.flex = '1 1 0';
          divider.style.display = 'none';
        } else {
          paneOn.classList.remove('collapsed');
          paneOff.classList.remove('collapsed');
          paneOn.style.flex = `${ratio} 1 0`;
          paneOff.style.flex = `${1 - ratio} 1 0`;
          divider.style.display = '';
        }
        expOn.classList.toggle('active', expanded === 'on');
        expOn.innerHTML = expanded === 'on' ? '<i class="fa-solid fa-minimize"></i>' : '<i class="fa-solid fa-maximize"></i>';
        expOff.classList.toggle('active', expanded === 'off');
        expOff.innerHTML = expanded === 'off' ? '<i class="fa-solid fa-minimize"></i>' : '<i class="fa-solid fa-maximize"></i>';
      };

      const toggleExpand = (which) => {
        expanded = expanded === which ? null : which;
        applySplit();
      };

      box.querySelector('[data-toggle-pane="on"]').onclick = () => toggleExpand('on');
      box.querySelector('[data-toggle-pane="off"]').onclick = () => toggleExpand('off');

      let draggingDiv = false;
      const preventScroll = (ev) => { if (draggingDiv) ev.preventDefault(); };

      divider.addEventListener('pointerdown', (e) => {
        if (e.button && e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        draggingDiv = true;
        divider.classList.add('dragging');
        try { divider.setPointerCapture(e.pointerId); } catch (_) {}

        const sr = splitEl.getBoundingClientRect();
        const dh = divider.getBoundingClientRect().height;
        const pid = e.pointerId;

        const onMove = (ev) => {
          if (!draggingDiv || ev.pointerId !== pid) return;
          ev.preventDefault();
          const rel = (ev.clientY - sr.top - dh / 2) / Math.max(1, sr.height - dh);
          ratio = Math.min(0.85, Math.max(0.15, rel));
          expanded = null;
          applySplit();
        };

        const finish = (ev) => {
          if (!draggingDiv || (ev && ev.pointerId !== pid)) return;
          draggingDiv = false;
          divider.classList.remove('dragging');
          document.removeEventListener('touchmove', preventScroll, { passive: false });
          window.removeEventListener('pointermove', onMove, { passive: false });
          window.removeEventListener('pointerup', finish);
          window.removeEventListener('pointercancel', finish);
          try { divider.releasePointerCapture(pid); } catch (_) {}
        };

        document.addEventListener('touchmove', preventScroll, { passive: false });
        window.addEventListener('pointermove', onMove, { passive: false });
        window.addEventListener('pointerup', finish);
        window.addEventListener('pointercancel', finish);
      });

      applySplit();

      box.querySelector('[data-sub="back"]').onclick = closeSub;
      box.querySelector('[data-sub="apply"]').onclick = async () => {
        closeModal();
        await applyScheme(mode, schemeName);
      };
      box.querySelector('[data-sub="sync"]')?.addEventListener('click', () => {
        const curIds = new Set(currentEntries.map((e) => e.id));
        currentEntries.forEach((e) => {
          if (!Object.prototype.hasOwnProperty.call(snap, e.id)) snap[e.id] = false;
        });
        Object.keys(snap).forEach((k) => {
          if (!isReservedSnapKey(k) && !curIds.has(k)) delete snap[k];
        });
        snap[META_KEY] = buildEntryMeta(currentEntries);
        if (mode === 'preset') {
          const groups = readGroupPower();
          const rec = snap[GROUP_POWER_KEY];
          if (groups && rec && typeof rec === 'object') {
            Object.keys(groups).forEach((gid) => { if (!Object.prototype.hasOwnProperty.call(rec, gid)) rec[gid] = true; });
            Object.keys(rec).forEach((gid) => { if (!Object.prototype.hasOwnProperty.call(groups, gid)) delete rec[gid]; });
          }
        }
        persistStore();
        notify('success', `已同步方案「${schemeName}」的条目变动`);
        showSchemePickerModal(mode);
        showSchemeDetailPopup(document.getElementById('st-bs-modal-backdrop'), mode, targetName, schemeName);
      });
    });
  }

  /* ================== 方案存取与应用 ================== */
  // 刷新全部预设方案：新条目记为关闭、已删除条目清掉，原有记录不动
  function refreshAllPresetSchemes() {
    const targetName = getPresetName();
    if (!targetName || !isPresetDataReady()) return notify('warning', '预设还在加载，请稍后再试');
    const pm = openaiMod?.promptManager;
    const order = pm?.getPromptOrderForCharacter?.(pm.activeCharacter);
    if (!Array.isArray(order) || !order.length) return notify('error', '无法读取当前预设条目');
    const ids = new Set(order.map((e) => e?.identifier).filter(Boolean));
    const groups = readGroupPower();
    const schemes = getStore().presetSchemes[targetName] || {};
    const names = Object.keys(schemes);
    if (!names.length) return notify('info', '当前预设还没有方案');

    const addedIds = new Set(), removedIds = new Set();
    names.forEach((n) => {
      const snap = schemes[n];
      ids.forEach((id) => {
        if (!Object.prototype.hasOwnProperty.call(snap, id)) { snap[id] = false; addedIds.add(id); }
      });
      Object.keys(snap).forEach((k) => {
        if (!isReservedSnapKey(k) && !ids.has(k)) { delete snap[k]; removedIds.add(k); }
      });
      snap[META_KEY] = buildEntryMeta(readPresetEntriesSync());
      // 只维护已经记录过分组供电的方案；新分组记为供电开（不影响组内条目自己的开关）
      const rec = snap[GROUP_POWER_KEY];
      if (groups && rec && typeof rec === 'object') {
        Object.keys(groups).forEach((gid) => { if (!Object.prototype.hasOwnProperty.call(rec, gid)) rec[gid] = true; });
        Object.keys(rec).forEach((gid) => { if (!Object.prototype.hasOwnProperty.call(groups, gid)) delete rec[gid]; });
      }
    });
    persistStore();
    notify('success', `已刷新 ${names.length} 个方案：新增 ${addedIds.size} 条（记为关闭），清理 ${removedIds.size} 条`);
  }

  async function saveScheme(mode, targetName, schemeName) {
    const store = getStore(), snap = {};
    if (mode === 'preset') {
      const pm = openaiMod?.promptManager;
      const order = pm?.getPromptOrderForCharacter?.(pm.activeCharacter);
      if (Array.isArray(order) && order.length) {
        order.forEach((e) => { if (e?.identifier) snap[e.identifier] = Boolean(e.enabled); });
      } else {
        document.querySelectorAll('#completion_prompt_manager_list li[data-pm-identifier]').forEach((li) => {
          const id = li.getAttribute('data-pm-identifier');
          const tg = li.querySelector('.prompt-manager-toggle-action, .fa-toggle-on, .fa-toggle-off');
          if (id) snap[id] = tg ? tg.classList.contains('fa-toggle-on') : !li.classList.contains('completion_prompt_manager_prompt_disabled');
        });
      }
      const gp = readGroupPower();
      if (gp) snap[GROUP_POWER_KEY] = gp;
      snap[META_KEY] = buildEntryMeta(readPresetEntriesSync());
      (store.presetSchemes[targetName] ||= {})[schemeName] = snap;
      store.activePresetScheme[targetName] = schemeName;
    } else {
      const { load: loadWI } = wiApi();
      const data = loadWI ? await loadWI(targetName) : null;
      if (data?.entries) {
        Object.entries(data.entries).forEach(([u, e]) => { snap[String(u)] = !Boolean(e.disable); });
        snap[META_KEY] = buildEntryMeta(Object.entries(data.entries).map(([u, e]) => ({
          id: String(u),
          name: String(e.comment || '').trim() || (Array.isArray(e.key) ? e.key.join(', ') : '') || `#${u}`,
          content: e.content || '',
        })));
      } else {
        document.querySelectorAll('#world_popup_entries_list .world_entry[uid]').forEach((el) => {
          const u = el.getAttribute('uid'), ks = el.querySelector('.killSwitch');
          if (u) snap[u] = ks ? ks.classList.contains('fa-toggle-on') : true;
        });
      }
      (store.worldSchemes[targetName] ||= {})[schemeName] = snap;
      store.activeWorldScheme[targetName] = schemeName;
    }
    persistStore();
    refreshSchemeButton(mode);
    notify('success', `已存入方案「${schemeName}」（共 ${countEntries(snap)} 条）`);
  }

  /* ================== 方案绑定聊天窗口（🔗 父级角色卡 -> 聊天窗口 -> 自动切换） ================== */
  const LINK_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>';
  const normChatId = (id) => String(id ?? '').trim().replace(/\.jsonl$/i, '');
  const makeChatKey = (avatar, chatName) => `${avatar}::${normChatId(chatName)}`;

  function getChatBindings(mode) {
    const s = getRawStore();
    if (!s.chatBindings || typeof s.chatBindings !== 'object') s.chatBindings = { preset: {}, world: {} };
    if (!s.chatBindings[mode] || typeof s.chatBindings[mode] !== 'object') s.chatBindings[mode] = {};
    return s.chatBindings[mode];
  }

  // 现在还存在的角色卡头像；角色列表还没加载时返回 null（这时不判失效，免得误清）
  function liveAvatars() {
    const chars = getCtx().characters;
    if (!Array.isArray(chars) || !chars.length) return null;
    return new Set(chars.map((c) => c?.avatar).filter(Boolean));
  }

  // 只数角色卡还在的绑定（改名前留下的、角色卡已删除的不算）
  function countSchemeBindings(mode, targetName, schemeName) {
    const all = getChatBindings(mode), live = liveAvatars();
    return Object.values(all).filter((b) => b && b.targetName === targetName && b.schemeName === schemeName && (!live || live.has(b.charAvatar))).length;
  }

  // 角色卡改名：酒馆会把头像文件换成新名字，聊天文件名不变 → 绑定跟着搬到新头像下
  function migrateChatBindings(oldAvatar, newAvatar) {
    if (!oldAvatar || !newAvatar || oldAvatar === newAvatar) return;
    let n = 0;
    ['preset', 'world'].forEach((mode) => {
      const map = getChatBindings(mode);
      Object.keys(map).forEach((k) => {
        const b = map[k];
        if (!b || b.charAvatar !== oldAvatar) return;
        const chatName = b.chatName || k.slice(k.indexOf('::') + 2);
        const nk = makeChatKey(newAvatar, chatName);
        delete map[k];
        if (!map[nk]) map[nk] = { ...b, charAvatar: newAvatar, chatName };
        n++;
      });
    });
    if (n) saveRecords();
  }

  function getCurrentActiveChatInfo() {
    const ctx = getCtx();
    if (ctx.groupId) return null;
    const chid = ctx.characterId;
    const char = (chid !== undefined && chid !== null && Array.isArray(ctx.characters)) ? ctx.characters[Number(chid)] : null;
    if (!char || !char.avatar) return null;
    const chatName = normChatId(ctx.chatId || char.chat);
    if (!chatName) return null;
    return {
      charAvatar: char.avatar,
      charName: String(char.name || char.avatar).trim(),
      chatName,
      chatKey: makeChatKey(char.avatar, chatName),
    };
  }

  function createMiniAvatarEl(char) {
    const img = document.createElement('img');
    img.className = 'st-bs-bind-avatar';
    img.alt = char.name || '';
    img.loading = 'lazy';
    const file = encodeURIComponent(char.avatar || '');
    img.src = `/thumbnail?type=avatar&file=${file}`;
    img.onerror = () => {
      if (!img.dataset.fb) {
        img.dataset.fb = '1';
        img.src = `/characters/${file}`;
      } else {
        const fb = document.createElement('span');
        fb.className = 'st-bs-bind-avatar-fallback';
        fb.textContent = String(char.name || '?').trim().slice(0, 1);
        img.replaceWith(fb);
      }
    };
    return img;
  }

  async function fetchCharacterChats(avatarUrl) {
    const ctx = getCtx();
    const headers = typeof ctx.getRequestHeaders === 'function'
      ? ctx.getRequestHeaders()
      : { 'Content-Type': 'application/json' };
    const res = await fetch('/api/characters/chats', {
      method: 'POST',
      headers,
      body: JSON.stringify({ avatar_url: avatarUrl }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const raw = await res.json();
    const arr = Array.isArray(raw) ? raw : Object.values(raw || {});
    return arr
      .filter((x) => x && typeof x === 'object' && x.file_name)
      .sort((a, b) => {
        const ta = Date.parse(a.last_mes || '') || 0;
        const tb = Date.parse(b.last_mes || '') || 0;
        return tb - ta;
      });
  }

  function toggleChatBinding(mode, targetName, schemeName, info) {
    const map = getChatBindings(mode);
    const existing = map[info.chatKey];
    if (existing && existing.targetName === targetName && existing.schemeName === schemeName) {
      delete map[info.chatKey];
      persistStore();
      notify('info', `已取消绑定「${info.chatName}」`);
      return false;
    }
    const prevScheme = existing ? existing.schemeName : '';
    map[info.chatKey] = {
      targetName,
      schemeName,
      charAvatar: info.charAvatar,
      charName: info.charName,
      chatName: info.chatName,
    };
    persistStore();
    notify('success', prevScheme && prevScheme !== schemeName
      ? `已从「${prevScheme}」改绑到方案「${schemeName}」`
      : `已绑定到方案「${schemeName}」`);
    return true;
  }

  function showChatBindPopup(bd, mode, targetName, schemeName) {
    openSubPopup(bd, (box, closeSub) => {
      box.classList.add('st-bs-bind-card');
      const finish = () => {
        closeSub();
        showSchemePickerModal(mode);
      };

      /* ===== 第 1 级：父级角色卡列表（带圆形小头像） ===== */
      let charQuery = '';
      const drawChars = () => {
        const ctx = getCtx();
        const chars = Array.isArray(ctx.characters) ? ctx.characters.filter((c) => c && c.avatar) : [];
        const bindings = getChatBindings(mode);
        const curChat = getCurrentActiveChatInfo();

        const countForChar = (avatar, onlyThisScheme) => Object.values(bindings).filter((b) => {
          if (!b || b.charAvatar !== avatar) return false;
          return onlyThisScheme ? (b.targetName === targetName && b.schemeName === schemeName) : true;
        }).length;

        const live = liveAvatars();
        const stale = live ? Object.entries(bindings).filter(([, b]) => b && b.targetName === targetName && b.schemeName === schemeName && !live.has(b.charAvatar)) : [];

        const isCurBound = Boolean(curChat && bindings[curChat.chatKey]
          && bindings[curChat.chatKey].targetName === targetName
          && bindings[curChat.chatKey].schemeName === schemeName);

        box.innerHTML = `
          <div class="st-bs-modal-title">绑定聊天窗口 · ${escapeHtml(schemeName)}</div>
          <div class="st-bs-modal-desc">点角色卡进入它的聊天窗口，选择后打开该窗口即自动切到此方案。</div>
          ${stale.length ? `<div class="st-bs-bind-cur">
            <span class="st-bs-bind-cur-text">失效的绑定 ${stale.length} 个（角色卡已改名或删除）</span>
            <button type="button" class="st-bs-bind-cur-btn" data-bind-stale>清除</button>
          </div>` : ''}
          ${curChat ? `<div class="st-bs-bind-cur">
            <span class="st-bs-bind-cur-text">当前：${escapeHtml(curChat.charName)} · ${escapeHtml(curChat.chatName)}</span>
            <button type="button" class="st-bs-bind-cur-btn${isCurBound ? ' bound' : ''}" data-bind-cur>${isCurBound ? '已绑定' : '绑定当前'}</button>
          </div>` : ''}
          <div class="st-bs-search-capsule st-bs-bind-search">
            <input type="text" class="st-bs-search-input" placeholder="搜索角色卡名称…" />
          </div>
          <div class="st-bs-subpop-list" data-role="char-list"></div>
          <div class="st-bs-modal-actions">
            <button type="button" class="st-bs-btn st-bs-btn-primary" data-sub="done">完成</button>
          </div>`;

        const ul = box.querySelector('[data-role="char-list"]');
        const searchInput = box.querySelector('.st-bs-search-input');
        searchInput.value = charQuery;

        const renderCharRows = () => {
          const q = charQuery.trim().toLowerCase();
          const list = chars
            .filter((c) => !q || String(c.name || '').toLowerCase().includes(q))
            .slice()
            .sort((a, b) => {
              const ba = countForChar(a.avatar, true);
              const bb = countForChar(b.avatar, true);
              if (bb !== ba) return bb - ba;
              const ca = curChat && a.avatar === curChat.charAvatar ? 1 : 0;
              const cb = curChat && b.avatar === curChat.charAvatar ? 1 : 0;
              if (cb !== ca) return cb - ca;
              return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
            });

          ul.innerHTML = '';
          if (!list.length) {
            ul.innerHTML = '<div class="st-bs-sel-empty">没有找到角色卡。</div>';
            return;
          }
          list.forEach((c) => {
            const thisCnt = countForChar(c.avatar, true);
            const otherCnt = countForChar(c.avatar, false) - thisCnt;
            const row = document.createElement('div');
            row.className = 'st-bs-bind-char-row';
            row.appendChild(createMiniAvatarEl(c));

            const nameEl = document.createElement('span');
            nameEl.className = 'st-bs-bind-char-name';
            nameEl.textContent = c.name || c.avatar;
            row.appendChild(nameEl);

            if (thisCnt > 0) {
              const pill = document.createElement('span');
              pill.className = 'st-bs-bind-pill';
              pill.textContent = `已绑 ${thisCnt}`;
              row.appendChild(pill);
            } else if (otherCnt > 0) {
              const pill = document.createElement('span');
              pill.className = 'st-bs-bind-pill other';
              pill.textContent = `他案 ${otherCnt}`;
              row.appendChild(pill);
            }

            const arrow = document.createElement('i');
            arrow.className = 'fa-solid fa-chevron-right';
            arrow.style.cssText = 'opacity:.4;font-size:11px;flex-shrink:0;';
            row.appendChild(arrow);

            row.onclick = () => drawChats(c);
            ul.appendChild(row);
          });
        };

        searchInput.addEventListener('input', () => {
          charQuery = searchInput.value;
          renderCharRows();
        });
        box.querySelector('[data-bind-cur]')?.addEventListener('click', () => {
          if (!curChat) return;
          toggleChatBinding(mode, targetName, schemeName, curChat);
          drawChars();
        });
        box.querySelector('[data-bind-stale]')?.addEventListener('click', () => {
          stale.forEach(([k]) => { delete bindings[k]; });
          saveRecords();
          notify('info', `已清除 ${stale.length} 个失效的绑定：${stale.map(([, b]) => b.chatName).join('、')}`);
          drawChars();
        });
        box.querySelector('[data-sub="done"]').onclick = finish;
        renderCharRows();
      };

      /* ===== 第 2 级：该角色卡的聊天窗口列表 ===== */
      const drawChats = async (char) => {
        const curChat = getCurrentActiveChatInfo();
        box.innerHTML = `
          <div class="st-bs-bind-chat-header" data-role="ch-head">
            <div style="flex:1;min-width:0;">
              <div class="st-bs-modal-title" style="margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"></div>
              <div class="st-bs-modal-desc" style="margin:2px 0 0;">绑定到方案「${escapeHtml(schemeName)}」</div>
            </div>
          </div>
          <div class="st-bs-subpop-list st-bs-subpop-cards" data-role="chat-list">
            <div class="st-bs-sel-empty">正在加载聊天窗口…</div>
          </div>
          <div class="st-bs-modal-actions">
            <button type="button" class="st-bs-btn" data-sub="back">返回角色卡</button>
            <button type="button" class="st-bs-btn st-bs-btn-primary" data-sub="done">完成</button>
          </div>`;

        const head = box.querySelector('[data-role="ch-head"]');
        head.insertBefore(createMiniAvatarEl(char), head.firstChild);
        head.querySelector('.st-bs-modal-title').textContent = char.name || char.avatar;
        box.querySelector('[data-sub="back"]').onclick = drawChars;
        box.querySelector('[data-sub="done"]').onclick = finish;

        const ul = box.querySelector('[data-role="chat-list"]');
        let chats = [];
        try {
          chats = await fetchCharacterChats(char.avatar);
        } catch (err) {
          console.error('[批量方案助手] 读取角色聊天列表失败:', err);
          ul.innerHTML = '<div class="st-bs-sel-empty">读取聊天窗口失败，请稍后重试。</div>';
          return;
        }

        const renderChatRows = () => {
          const bindings = getChatBindings(mode);
          ul.innerHTML = '';
          if (!chats.length) {
            ul.innerHTML = '<div class="st-bs-sel-empty">这张角色卡还没有聊天记录。</div>';
            return;
          }
          chats.forEach((ch) => {
            const chatName = normChatId(ch.file_name);
            const chatKey = makeChatKey(char.avatar, chatName);
            const b = bindings[chatKey];
            const isBoundThis = Boolean(b && b.targetName === targetName && b.schemeName === schemeName);
            const isBoundOther = Boolean(b && !isBoundThis);
            const isCurrent = Boolean(curChat && curChat.chatKey === chatKey);

            const row = document.createElement('div');
            row.className = 'st-bs-bind-chat-row' + (isBoundThis ? ' bound' : '');
            const snip = String(ch.mes || '').replace(/\s+/g, ' ').trim();
            const metaParts = [];
            if (ch.chat_items != null) metaParts.push(`${ch.chat_items} 条消息`);
            if (ch.last_mes) metaParts.push(String(ch.last_mes));

            row.innerHTML = `
              <span class="st-bs-bind-chat-check">
                <i class="fa-${isBoundThis ? 'solid fa-circle-check' : 'regular fa-circle'}" style="opacity:${isBoundThis ? 1 : 0.4};"></i>
              </span>
              <div class="st-bs-bind-chat-body">
                <div class="st-bs-bind-chat-title">
                  <span></span>
                  ${isCurrent ? '<span class="st-bs-bind-pill">当前</span>' : ''}
                  ${isBoundOther ? `<span class="st-bs-bind-pill other">已绑：${escapeHtml(b.schemeName)}</span>` : ''}
                </div>
                ${metaParts.length ? `<div class="st-bs-bind-chat-meta">${escapeHtml(metaParts.join(' · '))}</div>` : ''}
                ${snip ? `<div class="st-bs-bind-chat-snip">${escapeHtml(snip.slice(0, 80))}</div>` : ''}
              </div>`;
            row.querySelector('.st-bs-bind-chat-title span').textContent = chatName;
            row.onclick = () => {
              toggleChatBinding(mode, targetName, schemeName, {
                charAvatar: char.avatar,
                charName: String(char.name || char.avatar).trim(),
                chatName,
                chatKey,
              });
              renderChatRows();
            };
            ul.appendChild(row);
          });
        };

        renderChatRows();
      };

      drawChars();
    });
  }

  let chatBindTimer = null;
  let lastAutoChatKey = '';
  let lastAutoChatTs = 0;

  function scheduleChatBindApply(evChatId) {
    clearTimeout(chatBindTimer);
    chatBindTimer = setTimeout(async () => {
      try {
        const ctx = getCtx();
        if (ctx.groupId) return;
        const chid = ctx.characterId;
        const char = (chid !== undefined && chid !== null && Array.isArray(ctx.characters)) ? ctx.characters[Number(chid)] : null;
        if (!char || !char.avatar) return;
        const chatName = normChatId(evChatId || ctx.chatId || char.chat);
        if (!chatName) return;
        const chatKey = makeChatKey(char.avatar, chatName);
        const now = Date.now();
        if (chatKey === lastAutoChatKey && now - lastAutoChatTs < 700) return;
        lastAutoChatKey = chatKey;
        lastAutoChatTs = now;

        const pBind = getChatBindings('preset')[chatKey];
        if (pBind && pBind.schemeName) {
          if (isPresetDataReady() && getPresetName() === pBind.targetName) {
            const schemes = getStore().presetSchemes[pBind.targetName] || {};
            if (Object.prototype.hasOwnProperty.call(schemes, pBind.schemeName)) {
              await applyScheme('preset', pBind.schemeName, { targetName: pBind.targetName, prefix: '已自动切换绑定方案' });
            }
          }
        }

        const wBind = getChatBindings('world')[chatKey];
        if (wBind && wBind.schemeName && wBind.targetName) {
          const wSchemes = getStore().worldSchemes[wBind.targetName] || {};
          if (Object.prototype.hasOwnProperty.call(wSchemes, wBind.schemeName)) {
            await applyScheme('world', wBind.schemeName, { targetName: wBind.targetName, prefix: '已自动切换绑定世界书方案' });
          }
        }
      } catch (err) {
        console.error('[批量方案助手] 自动切换绑定方案异常:', err);
      }
    }, 260);
  }

  async function applyScheme(mode, schemeName, opts = {}) {
    const targetName = opts.targetName || (mode === 'preset' ? getPresetName() : getWorldName());
    if (!targetName || !schemeName) return;
    const store = getStore();
    const bucket = mode === 'preset' ? store.presetSchemes : store.worldSchemes;
    const activeMap = mode === 'preset' ? store.activePresetScheme : store.activeWorldScheme;
    const snap = bucket[targetName]?.[schemeName];
    if (!snap) return;

    let onC = 0, offC = 0, groupC = 0;
    if (mode === 'preset') {
      const sc = document.querySelector('#left-nav-panel'), prev = sc ? sc.scrollTop : 0;
      groupC = applyGroupPower(snap[GROUP_POWER_KEY]);
      const pm = openaiMod?.promptManager;
      const order = pm?.getPromptOrderForCharacter?.(pm.activeCharacter);
      if (Array.isArray(order)) {
        order.forEach((e) => {
          if (Object.prototype.hasOwnProperty.call(snap, e.identifier)) {
            e.enabled = Boolean(snap[e.identifier]);
            e.enabled ? onC++ : offC++;
          }
        });
        pm.render?.(false); pm.saveServiceSettings?.();
      } else {
        document.querySelectorAll('#completion_prompt_manager_list li[data-pm-identifier]').forEach((li) => {
          const id = li.getAttribute('data-pm-identifier');
          if (!Object.prototype.hasOwnProperty.call(snap, id)) return;
          const t = Boolean(snap[id]), tg = li.querySelector('.prompt-manager-toggle-action, .fa-toggle-on, .fa-toggle-off');
          if (tg && tg.classList.contains('fa-toggle-on') !== t) tg.click();
          t ? onC++ : offC++;
        });
      }
      if (sc) setTimeout(() => { sc.scrollTop = prev; }, 50);
      if (state.preset.bulk) setTimeout(() => injectCheckboxes('preset'), 60);
    } else {
      const { load: loadWI, save: saveWI } = wiApi();
      if (loadWI && saveWI) {
        const sc = document.querySelector('#WorldInfo') || document.querySelector('#world_popup');
        const prev = sc ? sc.scrollTop : 0;
        const data = await loadWI(targetName);
        if (data?.entries) {
          Object.entries(data.entries).forEach(([u, e]) => {
            if (Object.prototype.hasOwnProperty.call(snap, String(u))) {
              const t = Boolean(snap[String(u)]);
              e.disable = !t; t ? onC++ : offC++;
            }
          });
          await saveWI(targetName, data, true);
          if (getWorldName() === targetName) reloadWorldUI();
          if (sc) setTimeout(() => { sc.scrollTop = prev; }, 180);
          if (state.world.bulk) setTimeout(() => injectCheckboxes('world'), 200);
        }
      }
    }
    activeMap[targetName] = schemeName;
    persistStore();
    refreshSchemeButton(mode);
    const label = opts.prefix || '已切换方案';
    notify('success', `${label}「${schemeName}」（开 ${onC} / 关 ${offC}${groupC ? `，切换分组供电 ${groupC} 个` : ''}）`);
  }

  /* ================== 批量操作 ================== */
  async function bulkToggle(mode, enable) {
    pruneHiddenSelection(mode);
    const ids = Array.from(state[mode].selected);
    if (!ids.length) return notify('warning', '请先勾选至少一个条目');
    const idSet = new Set(ids);

    if (mode === 'preset') {
      const sc = document.querySelector('#left-nav-panel'), prev = sc ? sc.scrollTop : 0;
      const pm = openaiMod?.promptManager;
      const order = pm?.getPromptOrderForCharacter?.(pm.activeCharacter);
      let c = 0;
      if (Array.isArray(order)) {
        order.forEach((e) => { if (idSet.has(e.identifier)) { e.enabled = enable; c++; } });
        pm.render?.(false); pm.saveServiceSettings?.();
      } else {
        getItems('preset').forEach((li) => {
          if (!idSet.has(getItemId('preset', li))) return;
          const tg = li.querySelector('.prompt-manager-toggle-action, .fa-toggle-on, .fa-toggle-off');
          if (tg && tg.classList.contains('fa-toggle-on') !== enable) tg.click();
          c++;
        });
      }
      if (sc) setTimeout(() => { sc.scrollTop = prev; }, 50);
      setTimeout(() => injectCheckboxes('preset'), 60);
      notify('success', `已批量${enable ? '开启' : '关闭'} ${c} 条预设条目`);
    } else {
      const book = getWorldName();
      if (!book) return notify('warning', '请先选择一个世界书');
      const { load: loadWI, save: saveWI } = wiApi();
      if (!loadWI || !saveWI) return notify('error', '无法访问世界书接口');
      const sc = document.querySelector('#WorldInfo') || document.querySelector('#world_popup');
      const prev = sc ? sc.scrollTop : 0;
      const data = await loadWI(book);
      if (!data?.entries) return;
      let c = 0;
      ids.forEach((u) => { if (data.entries[u]) { data.entries[u].disable = !enable; c++; } });
      await saveWI(book, data, true);
      reloadWorldUI();
      if (sc) setTimeout(() => { sc.scrollTop = prev; }, 180);
      setTimeout(() => injectCheckboxes('world'), 200);
      notify('success', `已批量${enable ? '开启' : '关闭'} ${c} 条世界书条目`);
    }
  }

  async function bulkExport(mode) {
    pruneHiddenSelection(mode);
    const ids = Array.from(state[mode].selected);
    if (!ids.length) return notify('warning', '请先勾选要导出的条目');
    const idSet = new Set(ids), stamp = new Date().toISOString().slice(0, 10);
    if (mode === 'preset') {
      const name = getPresetName();
      const prompts = (openaiMod?.oai_settings?.prompts || []).filter((p) => idSet.has(p.identifier));
      if (!prompts.length) return notify('warning', '未找到可导出的预设条目数据');
      downloadJson(`${name}-选中${prompts.length}条-${stamp}.json`, { source_preset: name, prompts });
      notify('success', `已导出 ${prompts.length} 条预设条目`);
    } else {
      const book = getWorldName();
      if (!book) return notify('warning', '请先选择一个世界书');
      const { load: loadWI } = wiApi();
      const data = loadWI ? await loadWI(book) : null;
      const entries = {}; let c = 0;
      ids.forEach((u) => { if (data?.entries?.[u]) { entries[u] = data.entries[u]; c++; } });
      if (!c) return notify('warning', '未找到可导出的世界书条目');
      downloadJson(`${book}-选中${c}条-${stamp}.json`, { entries });
      notify('success', `已导出 ${c} 条世界书条目`);
    }
  }

  async function bulkDelete(mode) {
    pruneHiddenSelection(mode);
    const ids = Array.from(state[mode].selected);
    if (!ids.length) return notify('warning', '请先勾选要删除的条目');
    if (!(await showConfirm({ title: '确认批量删除', desc: `确定删除选中的 ${ids.length} 条${mode === 'preset' ? '预设' : '世界书'}条目吗？删除后不可恢复。`, okText: '确认删除', danger: true }))) return;

    if (mode === 'preset') {
      const settings = openaiMod?.oai_settings, pm = openaiMod?.promptManager;
      if (!Array.isArray(settings?.prompts)) return notify('error', '无法访问预设数据');
      const sc = document.querySelector('#left-nav-panel'), prev = sc ? sc.scrollTop : 0;
      const idSet = new Set(ids), del = new Set(); let skipped = 0;
      settings.prompts.forEach((p) => {
        if (!idSet.has(p.identifier)) return;
        if (p.system_prompt || p.marker || PROTECTED_PROMPT_IDS.has(p.identifier)) skipped++; else del.add(p.identifier);
      });
      if (!del.size) return notify('warning', '勾选的都是系统内置保护条目，无法删除');
      settings.prompts = settings.prompts.filter((p) => !del.has(p.identifier));
      if (Array.isArray(settings.prompt_order)) {
        settings.prompt_order.forEach((po) => { if (Array.isArray(po.order)) po.order = po.order.filter((o) => !del.has(o.identifier)); });
      }
      del.forEach((id) => state.preset.selected.delete(id));
      pm?.render?.(false); pm?.saveServiceSettings?.();
      if (sc) setTimeout(() => { sc.scrollTop = prev; }, 50);
      setTimeout(() => { injectCheckboxes('preset'); updateDockUI(); }, 60);
      notify('success', `已删除 ${del.size} 条预设条目${skipped ? `（跳过 ${skipped} 条系统条目）` : ''}`);
    } else {
      const book = getWorldName();
      if (!book) return notify('warning', '请先选择一个世界书');
      const { load: loadWI, save: saveWI } = wiApi();
      if (!loadWI || !saveWI) return notify('error', '无法访问世界书接口');
      const sc = document.querySelector('#WorldInfo') || document.querySelector('#world_popup');
      const prev = sc ? sc.scrollTop : 0;
      const data = await loadWI(book);
      if (!data?.entries) return;
      let c = 0;
      ids.forEach((u) => { if (data.entries[u]) { delete data.entries[u]; state.world.selected.delete(u); c++; } });
      await saveWI(book, data, true);
      reloadWorldUI();
      if (sc) setTimeout(() => { sc.scrollTop = prev; }, 180);
      setTimeout(() => { injectCheckboxes('world'); updateDockUI(); }, 200);
      notify('success', `已删除 ${c} 条世界书条目`);
    }
  }

  /* ================== ↕️ 区间连选 ================== */
  function fillRange(mode) {
    const items = getItems(mode), sel = state[mode].selected;
    let first = -1, last = -1;
    items.forEach((el, i) => {
      if (sel.has(getItemId(mode, el))) { if (first === -1) first = i; last = i; }
    });
    if (first === -1 || first === last) return 0;
    let total = 0;
    for (let i = first; i <= last; i++) {
      const id = getItemId(mode, items[i]);
      if (id) { sel.add(id); total++; }
    }
    syncCheckboxes(mode); updateDockUI();
    return total;
  }

  function onRangeBtn() {
    const mode = state.activeDockMode;
    if (!mode) return;
    pruneHiddenSelection(mode);
    const st = state[mode];
    if (!st.rangeMode && st.selected.size >= 2) {
      const c = fillRange(mode);
      if (c > 0) return notify('success', `已连选首尾之间共 ${c} 条`);
    }
    st.rangeMode = !st.rangeMode;
    st.rangeAnchor = st.rangeMode && st.selected.size === 1 ? Array.from(st.selected)[0] : null;
    notify('info', st.rangeMode ? (st.rangeAnchor ? '区间连选：请再勾选另一端条目' : '区间连选：请依次勾选第一条和最后一条') : '已关闭区间连选');
    updateDockUI();
  }

  /* ================== 勾选框注入 ================== */
  function syncCheckboxes(mode) {
    const sel = state[mode].selected;
    getItems(mode).forEach((el) => {
      const on = sel.has(getItemId(mode, el));
      const cb = el.querySelector('.st-bs-cb');
      if (cb) cb.checked = on;
      el.classList.toggle('st-bs-item-checked', on);
    });
  }

  function pruneHiddenSelection(mode, visibleItems = null) {
    const st = state[mode];
    if (!st.bulk || !st.selected.size) return false;
    if (mode === 'preset' && state.presetSwitching) return false;
    if (!isDrawerListOpen(mode)) return false;
    const list = document.querySelector(mode === 'preset' ? '#completion_prompt_manager_list' : '#world_popup_entries_list');
    if (!list || list.children.length === 0) return false;

    const items = visibleItems || getItems(mode);
    const visibleIds = new Set(items.map((el) => getItemId(mode, el)).filter(Boolean));
    let removed = false;
    st.selected.forEach((id) => {
      if (!visibleIds.has(id)) {
        st.selected.delete(id);
        removed = true;
      }
    });
    if (st.rangeAnchor && !visibleIds.has(st.rangeAnchor)) {
      st.rangeAnchor = null;
    }
    return removed;
  }

  // 世界书批量模式：点折叠卡片头部那一行的空白处 = 点勾选框（标题框、开关、下拉框、数字框、按钮都不算；展开的内容区不算）
  const WI_BLANK_SKIP = 'input, textarea, select, option, button, a, .killSwitch, .inline-drawer-toggle, .drag-handle, .menu_button, .st-bs-cb-wrap, [contenteditable="true"]';
  function bindWorldBlankSelect(list) {
    if (!list || list.dataset.stBsBlank) return;
    list.dataset.stBsBlank = '1';
    list.addEventListener('click', (e) => {
      if (!state.world.bulk) return;
      const t = e.target;
      if (!(t instanceof Element) || t.closest(WI_BLANK_SKIP)) return;
      const header = t.closest('.inline-drawer-header');
      const entry = header?.closest('.world_entry[uid]');
      if (!entry || !list.contains(entry) || header.closest('.inline-drawer-content')) return;
      const cb = entry.querySelector('.inline-drawer-header .st-bs-cb');
      if (!cb) return;
      cb.checked = !cb.checked;
      cb.dispatchEvent(new Event('change'));
    });
  }

  function injectCheckboxes(mode) {
    const list = document.querySelector(mode === 'preset' ? '#completion_prompt_manager_list' : '#world_popup_entries_list');
    if (!list) return;
    const active = state[mode].bulk;
    list.classList.toggle('st-bs-bulk-active', active);
    if (mode === 'world') bindWorldBlankSelect(list);
    if (!active) {
      list.querySelectorAll('.st-bs-cb-wrap').forEach((n) => n.remove());
      list.querySelectorAll('.st-bs-item-checked').forEach((n) => n.classList.remove('st-bs-item-checked'));
      return;
    }
    const visibleItems = getItems(mode);
    pruneHiddenSelection(mode, visibleItems);
    const sel = state[mode].selected;
    visibleItems.forEach((el) => {
      const id = getItemId(mode, el);
      if (!id) return;
      const target = mode === 'preset' ? (el.querySelector('.completion_prompt_manager_prompt_name') || el) : (el.querySelector('.inline-drawer-header') || el);
      let wrap = target.querySelector('.st-bs-cb-wrap');
      if (!wrap) {
        wrap = document.createElement('label');
        wrap.className = 'st-bs-cb-wrap';
        const cb = document.createElement('input');
        cb.type = 'checkbox'; cb.className = 'st-bs-cb';
        wrap.appendChild(cb);
        wrap.addEventListener('click', (e) => e.stopPropagation());
        cb.addEventListener('click', (e) => e.stopPropagation());
        cb.addEventListener('change', (e) => {
          e.stopPropagation();
          const st = state[mode];
          if (cb.checked) {
            st.selected.add(id);
            if (st.rangeMode) {
              if (!st.rangeAnchor) { st.rangeAnchor = id; notify('info', '已选起点，请再勾选最后一条'); }
              else if (st.rangeAnchor !== id) {
                const c = fillRange(mode);
                st.rangeMode = false; st.rangeAnchor = null;
                notify('success', `已自动连选中间共 ${c} 条`);
              }
            }
          } else {
            st.selected.delete(id);
            if (st.rangeAnchor === id) st.rangeAnchor = null;
          }
          el.classList.toggle('st-bs-item-checked', cb.checked);
          updateDockUI();
        });
        target.insertBefore(wrap, target.firstChild);
      }
      const cb = wrap.querySelector('.st-bs-cb'), on = sel.has(id);
      if (cb) cb.checked = on;
      el.classList.toggle('st-bs-item-checked', on);
    });
  }

  /* ================== 左侧居中悬浮条（挂载在 html 根节点） ================== */
  function ensureDock() {
    let dock = document.getElementById('st-bs-floating-dock');
    if (dock) return dock;
    dock = document.createElement('div');
    dock.id = 'st-bs-floating-dock';
    dock.innerHTML = `
      <button type="button" class="st-bs-dock-circle" data-act="all" title="全选/清空">
        <span class="st-bs-dock-count">0</span><span class="st-bs-dock-sub">全选</span>
      </button>
      <div class="st-bs-capsule" title="批量开/关">
        <button type="button" class="st-bs-capsule-half st-bs-capsule-on" data-act="on">开</button>
        <button type="button" class="st-bs-capsule-half st-bs-capsule-off" data-act="off">关</button>
      </div>
      <button type="button" class="st-bs-dock-circle st-bs-dock-range" data-act="range" title="区间连选"><i class="fa-solid fa-arrows-up-down"></i></button>
      <button type="button" class="st-bs-dock-circle" data-act="scheme" title="存为方案"><i class="fa-solid fa-bookmark"></i></button>
      <button type="button" class="st-bs-dock-circle st-bs-dock-archive" data-act="archive" title="存底到记录表"><i class="fa-solid fa-box-archive"></i></button>
      <button type="button" class="st-bs-dock-circle" data-act="export" title="导出"><i class="fa-solid fa-file-export"></i></button>
      <button type="button" class="st-bs-dock-circle st-bs-dock-danger" data-act="del" title="删除"><i class="fa-solid fa-trash-can"></i></button>
      <button type="button" class="st-bs-dock-circle" data-act="fold" title="收起成小球"><i class="fa-solid fa-chevron-left"></i></button>
      <button type="button" class="st-bs-dock-circle st-bs-dock-ball" data-act="unfold" title="展开"><span class="st-bs-dock-ball-count">0</span></button>
      <button type="button" class="st-bs-dock-circle st-bs-dock-close" data-act="exit" title="退出"><i class="fa-solid fa-xmark"></i></button>`;

    stopDrawerClose(dock);

    dock.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn || !state.activeDockMode) return;
      const mode = state.activeDockMode, act = btn.getAttribute('data-act');
      if (act === 'all') {
        const items = getItems(mode), sel = state[mode].selected;
        pruneHiddenSelection(mode, items);
        const visibleIds = items.map((el) => getItemId(mode, el)).filter(Boolean);
        const allSel = visibleIds.length > 0 && visibleIds.every((id) => sel.has(id));
        if (allSel) sel.clear();
        else visibleIds.forEach((id) => sel.add(id));
        syncCheckboxes(mode); updateDockUI();
      } else if (act === 'on') bulkToggle(mode, true);
      else if (act === 'off') bulkToggle(mode, false);
      else if (act === 'range') onRangeBtn();
      else if (act === 'scheme') showSaveSchemeModal(mode, false);
      else if (act === 'archive') { if (mode === 'preset') archiveSelected(); else archiveWorldSelected(); }
      else if (act === 'export') bulkExport(mode);
      else if (act === 'del') bulkDelete(mode);
      else if (act === 'exit') setBulkMode(mode, false);
      else if (act === 'fold') { state.dockFolded = true; updateDockUI(); }
      else if (act === 'unfold') { state.dockFolded = false; updateDockUI(); }
    });

    document.documentElement.appendChild(dock);
    return dock;
  }

  function updateDockUI() {
    const dock = ensureDock();
    const pOpen = isDrawerListOpen('preset');
    const wOpen = isDrawerListOpen('world');
    const activeMode = (state.preset.bulk && pOpen) ? 'preset' : ((state.world.bulk && wOpen) ? 'world' : null);
    state.activeDockMode = activeMode;
    dock.classList.toggle('visible', Boolean(activeMode));
    if (!activeMode) return;

    dock.style.top = `${Math.round(window.innerHeight / 2)}px`;
    const st = state[activeMode];
    const visibleItems = getItems(activeMode);
    pruneHiddenSelection(activeMode, visibleItems);
    const visibleIds = visibleItems.map((el) => getItemId(activeMode, el)).filter(Boolean);
    const allSel = visibleIds.length > 0 && visibleIds.every((id) => st.selected.has(id));
    dock.querySelector('.st-bs-dock-count').textContent = String(st.selected.size);
    dock.querySelector('.st-bs-dock-sub').textContent = allSel ? '清空' : '全选';
    dock.querySelector('.st-bs-dock-range').classList.toggle('active', st.rangeMode);
    dock.classList.toggle('folded', state.dockFolded);
    dock.querySelector('.st-bs-dock-ball-count').textContent = String(st.selected.size);
  }

  /* ================== 右侧「折叠当前分组」按钮（配合 BaiBai-Tools 预设分组） ================== */
  function findOpenPresetGroup() {
    const root = document.querySelector('#completion_prompt_manager');
    if (!root) return null;
    const vh = window.innerHeight, mid = vh / 2;
    let best = null, bestVis = 0;
    root.querySelectorAll('.bai-bai-preset-group:not(.bai-bai-preset-group-collapsed)').forEach((g) => {
      const r = g.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      const vis = Math.min(r.bottom, vh) - Math.max(r.top, 0);
      if (vis <= 0) return;
      if (r.top <= mid && r.bottom >= mid) { best = g; bestVis = Infinity; return; }
      if (vis > bestVis) { best = g; bestVis = vis; }
    });
    return best;
  }

  function ensureCollapseBtn() {
    let btn = document.getElementById('st-bs-collapse-group-btn');
    if (btn) return btn;
    btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'st-bs-collapse-group-btn';
    btn.title = '折叠当前分组';
    btn.innerHTML = '<i class="fa-solid fa-angles-up"></i>';
    stopDrawerClose(btn);
    btn.addEventListener('click', () => {
      const g = findOpenPresetGroup();
      const header = g?.querySelector(':scope > .bai-bai-preset-group-header');
      const tg = header?.querySelector('.bai-bai-preset-group-toggle');
      if (!tg) return;
      header.scrollIntoView({ block: 'nearest' });
      tg.click();
      setTimeout(updateCollapseBtn, 400);
    });
    document.documentElement.appendChild(btn);
    return btn;
  }

  function updateCollapseBtn() {
    const btn = ensureCollapseBtn();
    const show = isDrawerListOpen('preset') && Boolean(findOpenPresetGroup());
    btn.classList.toggle('visible', show);
    if (show) btn.style.top = `${Math.round(window.innerHeight / 2)}px`;
  }

  function setBulkMode(mode, on) {
    state[mode].bulk = on;
    if (!on) { state[mode].selected.clear(); state[mode].rangeMode = false; state[mode].rangeAnchor = null; state.dockFolded = false; }
    document.querySelector(`.st-bs-bulk-toggle[data-mode="${mode}"]`)?.classList.toggle('active', on);
    injectCheckboxes(mode);
    updateDockUI();
    updateCollapseBtn();
  }

  /* ================== 顶部方案栏（自定义点击按钮，100% 灵敏） ================== */
  function refreshSchemeButton(mode) {
    const btnText = document.querySelector(`.st-bs-scheme-trigger[data-mode="${mode}"] .st-bs-scheme-trigger-text`);
    if (!btnText) return;
    const target = mode === 'preset' ? getPresetName() : getWorldName();
    const store = getStore();
    const bucket = mode === 'preset' ? store.presetSchemes : store.worldSchemes;
    const activeMap = mode === 'preset' ? store.activePresetScheme : store.activeWorldScheme;
    const names = target && bucket[target] ? Object.keys(bucket[target]) : [];
    const cur = target ? activeMap[target] : '';

    const text = (cur && names.includes(cur)) ? `方案：${cur}`
      : (names.length > 0 ? `切换方案（${names.length}）` : '方案：暂无');
    if (btnText.textContent !== text) btnText.textContent = text;
  }

  /* ================== iOS 液态磨砂玻璃：编辑卡片 + 字体大小 ================== */
  const RESIZE_CORNER_SVG = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M13 7L7 13"/><path d="M13 11L11 13"/></svg>';

  function getWidgetLayout(mode) {
    const s = getRawStore();
    s.widgetLayout ||= {};
    return s.widgetLayout[mode] || null;
  }

  function saveWidgetLayout(mode, layout) {
    const s = getRawStore();
    s.widgetLayout ||= {};
    if (layout && Object.keys(layout).length) s.widgetLayout[mode] = layout;
    else delete s.widgetLayout[mode];
    persistStore();
  }

  function applyWidgetLayout(bar, mode) {
    const l = getWidgetLayout(mode);
    if (!l) {
      bar.classList.remove('st-bs-widget-custom', 'st-bs-has-fs');
      bar.style.left = '';
      bar.style.top = '';
      bar.style.width = '';
      bar.style.minHeight = '';
      bar.style.zIndex = '';
      bar.style.removeProperty('--st-bs-fs');
      return;
    }
    const hasSize = Number.isFinite(l.w) || Number.isFinite(l.h);
    bar.classList.toggle('st-bs-widget-custom', hasSize);
    bar.style.left = Number.isFinite(l.x) ? `${l.x}px` : '';
    bar.style.top = Number.isFinite(l.y) ? `${l.y}px` : '';
    bar.style.width = Number.isFinite(l.w) ? `${l.w}px` : '';
    bar.style.minHeight = Number.isFinite(l.h) ? `${l.h}px` : '';
    bar.style.zIndex = (l.x || l.y) ? '30' : '';
    if (Number.isFinite(l.fontSize)) {
      bar.classList.add('st-bs-has-fs');
      bar.style.setProperty('--st-bs-fs', `${l.fontSize}px`);
    } else {
      bar.classList.remove('st-bs-has-fs');
      bar.style.removeProperty('--st-bs-fs');
    }
  }

  function closeGlassMenu() {
    document.getElementById('st-bs-glass-backdrop')?.remove();
    document.documentElement.classList.remove('st-bs-no-select');
  }

  function bindGlassOutsideDismiss(bd, panel, onDismiss) {
    bd.style.height = `${window.innerHeight}px`;
    const openedAt = Date.now();
    let closed = false;
    const handler = (e) => {
      if (closed) return;
      if (panel.contains(e.target)) return;
      if (Date.now() - openedAt < 220) return;
      closed = true;
      e.preventDefault();
      e.stopPropagation();
      onDismiss();
    };
    ['touchstart', 'pointerdown', 'mousedown', 'click'].forEach((evt) => {
      bd.addEventListener(evt, handler, { passive: false });
    });
  }

  function placeGlassPopover(bar, el, estW, estH) {
    const br = bar.getBoundingClientRect();
    const left = Math.min(window.innerWidth - estW - 12, Math.max(12, br.left + br.width / 2 - estW / 2));
    const top = (br.bottom + estH + 14 < window.innerHeight) ? (br.bottom + 8) : Math.max(12, br.top - estH - 8);
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
  }

  function openFontSizeGlassBar(bar, mode) {
    closeGlassMenu();
    const bd = document.createElement('div');
    bd.id = 'st-bs-glass-backdrop';
    stopDrawerClose(bd);

    const saved = { ...(getWidgetLayout(mode) || {}) };
    let fs = Number.isFinite(saved.fontSize) ? saved.fontSize : 12.5;

    const panel = document.createElement('div');
    panel.className = 'st-bs-glass-menu st-bs-glass-fs';
    panel.innerHTML = `
      <button type="button" class="st-bs-glass-fs-step" data-step="-0.5">A-</button>
      <input type="range" class="st-bs-glass-fs-range" min="10" max="18" step="0.5" value="${fs}" />
      <button type="button" class="st-bs-glass-fs-step" data-step="0.5">A+</button>
      <span class="st-bs-glass-fs-val">${fs}px</span>
      <button type="button" class="st-bs-glass-fs-ok" title="确认字号"><i class="fa-solid fa-check"></i></button>`;

    placeGlassPopover(bar, panel, 272, 54);

    const range = panel.querySelector('.st-bs-glass-fs-range');
    const valEl = panel.querySelector('.st-bs-glass-fs-val');
    const setFs = (v) => {
      fs = Math.round(Math.min(18, Math.max(10, Number(v))) * 2) / 2;
      range.value = String(fs);
      valEl.textContent = `${fs}px`;
      bar.classList.add('st-bs-has-fs');
      bar.style.setProperty('--st-bs-fs', `${fs}px`);
    };

    range.addEventListener('input', () => setFs(range.value));
    panel.querySelectorAll('[data-step]').forEach((btn) => {
      btn.onclick = () => setFs(fs + Number(btn.getAttribute('data-step')));
    });

    const commit = () => {
      saved.fontSize = fs;
      saveWidgetLayout(mode, saved);
      applyWidgetLayout(bar, mode);
      closeGlassMenu();
      notify('success', `字体大小已设为 ${fs}px`);
    };

    panel.querySelector('.st-bs-glass-fs-ok').onclick = commit;
    bindGlassOutsideDismiss(bd, panel, commit);
    bd.appendChild(panel);
    document.documentElement.appendChild(bd);
  }

  function enterWidgetEditMode(bar, mode) {
    if (bar.classList.contains('st-bs-widget-editing')) return;
    bar.classList.add('st-bs-widget-editing');

    const saved = getWidgetLayout(mode) || {};
    const cur = {
      x: Number.isFinite(saved.x) ? saved.x : 0,
      y: Number.isFinite(saved.y) ? saved.y : 0,
      w: Number.isFinite(saved.w) ? saved.w : null,
      h: Number.isFinite(saved.h) ? saved.h : null,
      fontSize: Number.isFinite(saved.fontSize) ? saved.fontSize : null,
    };

    const actionsWrap = document.createElement('div');
    actionsWrap.className = 'st-bs-w-ctrl st-bs-w-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'st-bs-w-act-btn st-bs-w-cancel-btn';
    cancelBtn.title = '取消编辑';
    cancelBtn.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" aria-hidden="true"><path d="M6 6L18 18M18 6L6 18" stroke="#ef4444" stroke-width="4.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'st-bs-w-act-btn st-bs-w-confirm-btn';
    confirmBtn.title = '确认位置与大小';
    confirmBtn.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" aria-hidden="true"><path d="M4.5 12.8L9.6 18L19.5 6.8" stroke="#22c55e" stroke-width="4.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    actionsWrap.appendChild(cancelBtn);
    actionsWrap.appendChild(confirmBtn);
    bar.appendChild(actionsWrap);

    const resizeHandle = document.createElement('span');
    resizeHandle.className = 'st-bs-w-ctrl st-bs-w-resize';
    resizeHandle.title = '拖动调整大小';
    resizeHandle.innerHTML = RESIZE_CORNER_SVG;
    bar.appendChild(resizeHandle);

    let activeDrag = false;
    const preventScroll = (ev) => { if (activeDrag) ev.preventDefault(); };
    const MARGIN = 6;

    const onCardDragDown = (e) => {
      if (!bar.classList.contains('st-bs-widget-editing')) return;
      if (e.target?.closest?.('.st-bs-w-resize, .st-bs-w-actions, .st-bs-w-act-btn')) return;
      if (e.button && e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      activeDrag = true;
      try { bar.setPointerCapture(e.pointerId); } catch (_) {}

      const rect = bar.getBoundingClientRect();
      const baseLeft = rect.left - cur.x;
      const baseTop = rect.top - cur.y;
      const minX = Math.round(MARGIN - baseLeft);
      const maxX = Math.max(minX, Math.round(window.innerWidth - MARGIN - rect.width - baseLeft));
      const minY = Math.round(MARGIN - baseTop);
      const maxY = Math.max(minY, Math.round(window.innerHeight - 54 - rect.height - baseTop));
      const pid = e.pointerId, sx = e.clientX, sy = e.clientY, ox = cur.x, oy = cur.y;

      const onMove = (ev) => {
        if (!activeDrag || ev.pointerId !== pid) return;
        ev.preventDefault();
        const rawX = Math.round(ox + (ev.clientX - sx));
        const rawY = Math.round(oy + (ev.clientY - sy));
        cur.x = Math.min(maxX, Math.max(minX, rawX));
        cur.y = Math.min(maxY, Math.max(minY, rawY));
        bar.style.left = `${cur.x}px`;
        bar.style.top = `${cur.y}px`;
      };
      const finish = (ev) => {
        if (!activeDrag || (ev && ev.pointerId !== pid)) return;
        activeDrag = false;
        document.removeEventListener('touchmove', preventScroll, { passive: false });
        window.removeEventListener('pointermove', onMove, { passive: false });
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        try { bar.releasePointerCapture(pid); } catch (_) {}
      };
      document.addEventListener('touchmove', preventScroll, { passive: false });
      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    };
    bar.addEventListener('pointerdown', onCardDragDown);

    resizeHandle.addEventListener('pointerdown', (e) => {
      if (e.button && e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      activeDrag = true;
      try { resizeHandle.setPointerCapture(e.pointerId); } catch (_) {}

      const rect = bar.getBoundingClientRect();
      const pid = e.pointerId, sx = e.clientX, sy = e.clientY;
      const ow = rect.width, oh = rect.height;
      const maxW = Math.max(176, Math.floor(window.innerWidth - MARGIN - Math.max(MARGIN, rect.left)));

      const onMove = (ev) => {
        if (!activeDrag || ev.pointerId !== pid) return;
        ev.preventDefault();
        cur.w = Math.round(Math.min(maxW, Math.max(176, ow + (ev.clientX - sx))));
        cur.h = Math.round(Math.min(240, Math.max(42, oh + (ev.clientY - sy))));
        bar.classList.add('st-bs-widget-custom');
        bar.style.width = `${cur.w}px`;
        bar.style.minHeight = `${cur.h}px`;
      };
      const finish = (ev) => {
        if (!activeDrag || (ev && ev.pointerId !== pid)) return;
        activeDrag = false;
        document.removeEventListener('touchmove', preventScroll, { passive: false });
        window.removeEventListener('pointermove', onMove, { passive: false });
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        try { resizeHandle.releasePointerCapture(pid); } catch (_) {}
      };
      document.addEventListener('touchmove', preventScroll, { passive: false });
      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    });

    const exitEdit = () => {
      bar.removeEventListener('pointerdown', onCardDragDown);
      bar.classList.remove('st-bs-widget-editing');
      bar.querySelectorAll('.st-bs-w-ctrl').forEach((n) => n.remove());
    };

    cancelBtn.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      exitEdit();
      applyWidgetLayout(bar, mode);
      notify('info', '已取消编辑卡片');
    });

    confirmBtn.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      exitEdit();
      const toSave = {};
      if (cur.x) toSave.x = cur.x;
      if (cur.y) toSave.y = cur.y;
      if (Number.isFinite(cur.w)) toSave.w = cur.w;
      if (Number.isFinite(cur.h)) toSave.h = cur.h;
      if (Number.isFinite(cur.fontSize)) toSave.fontSize = cur.fontSize;
      saveWidgetLayout(mode, Object.keys(toSave).length ? toSave : null);
      applyWidgetLayout(bar, mode);
      notify('success', '已确认卡片位置与大小');
    });
  }

  function openWidgetGlassMenu(bar, mode) {
    closeGlassMenu();
    const bd = document.createElement('div');
    bd.id = 'st-bs-glass-backdrop';
    stopDrawerClose(bd);

    const l = getWidgetLayout(mode) || {};
    const hasCustomPos = Number.isFinite(l.x) || Number.isFinite(l.y) || Number.isFinite(l.w) || Number.isFinite(l.h);

    const menu = document.createElement('div');
    menu.className = 'st-bs-glass-menu';
    menu.innerHTML = `
      <button type="button" class="st-bs-glass-item" data-gact="edit"><i class="fa-solid fa-up-down-left-right"></i><span>编辑卡片</span></button>
      <button type="button" class="st-bs-glass-item" data-gact="font"><i class="fa-solid fa-text-height"></i><span>字体大小</span></button>
      ${hasCustomPos ? '<button type="button" class="st-bs-glass-item danger" data-gact="reset"><i class="fa-solid fa-circle-minus"></i><span>恢复默认位置</span></button>' : ''}`;

    placeGlassPopover(bar, menu, 184, hasCustomPos ? 148 : 102);

    menu.querySelector('[data-gact="edit"]').onclick = () => {
      closeGlassMenu();
      enterWidgetEditMode(bar, mode);
    };
    menu.querySelector('[data-gact="font"]').onclick = () => {
      openFontSizeGlassBar(bar, mode);
    };
    menu.querySelector('[data-gact="reset"]')?.addEventListener('click', () => {
      closeGlassMenu();
      const cur = getWidgetLayout(mode) || {};
      const kept = Number.isFinite(cur.fontSize) ? { fontSize: cur.fontSize } : null;
      saveWidgetLayout(mode, kept);
      applyWidgetLayout(bar, mode);
      notify('info', '已恢复默认位置与大小（字体大小已保留）');
    });

    bindGlassOutsideDismiss(bd, menu, closeGlassMenu);
    bd.appendChild(menu);
    document.documentElement.appendChild(bd);
  }

  function setupWidgetBar(bar, mode) {
    applyWidgetLayout(bar, mode);
    let lpTimer = null;
    let sx = 0, sy = 0;
    let suppressClickUntil = 0;
    let winBound = false;

    const clearSel = () => {
      try { window.getSelection?.()?.removeAllRanges?.(); } catch (_) {}
    };

    const unlockSelect = () => {
      document.documentElement.classList.remove('st-bs-no-select');
    };

    const unbindWinEnd = () => {
      if (!winBound) return;
      winBound = false;
      window.removeEventListener('pointerup', cancelLP, true);
      window.removeEventListener('pointercancel', cancelLP, true);
      window.removeEventListener('touchend', cancelLP, true);
      window.removeEventListener('touchcancel', cancelLP, true);
    };

    const cancelLP = () => {
      if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; }
      bar.classList.remove('st-bs-pressing');
      unbindWinEnd();
      setTimeout(unlockSelect, 80);
    };

    bar.addEventListener('click', (e) => {
      if (Date.now() < suppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    }, true);

    bar.addEventListener('contextmenu', (e) => { e.preventDefault(); });
    bar.addEventListener('selectstart', (e) => { e.preventDefault(); });

    bar.addEventListener('pointerdown', (e) => {
      if (bar.classList.contains('st-bs-widget-editing')) return;
      if (e.button && e.button !== 0) return;
      sx = e.clientX; sy = e.clientY;
      document.documentElement.classList.add('st-bs-no-select');
      clearSel();
      bar.classList.add('st-bs-pressing');
      clearTimeout(lpTimer);
      if (!winBound) {
        winBound = true;
        window.addEventListener('pointerup', cancelLP, true);
        window.addEventListener('pointercancel', cancelLP, true);
        window.addEventListener('touchend', cancelLP, true);
        window.addEventListener('touchcancel', cancelLP, true);
      }
      lpTimer = setTimeout(() => {
        lpTimer = null;
        bar.classList.remove('st-bs-pressing');
        suppressClickUntil = Date.now() + 450;
        clearSel();
        openWidgetGlassMenu(bar, mode);
        setTimeout(clearSel, 60);
      }, 380);
    });

    bar.addEventListener('pointermove', (e) => {
      if (!lpTimer) return;
      if (Math.hypot(e.clientX - sx, e.clientY - sy) > 9) cancelLP();
    });
  }

  function createBar(mode) {
    const bar = document.createElement('div');
    bar.className = 'st-bs-bar'; bar.setAttribute('data-bs-bar', mode);
    bar.innerHTML = `
      <div class="st-bs-bar-group">
        <button type="button" class="st-bs-scheme-trigger" data-mode="${mode}" data-bar-act="pick">
          <span class="st-bs-scheme-trigger-text">方案：暂无</span>
          <i class="fa-solid fa-chevron-down" style="font-size:11px;opacity:0.7;"></i>
        </button>
        <button type="button" class="st-bs-mini-btn" data-bar-act="save" title="存为方案"><i class="fa-solid fa-bookmark"></i></button>
        <button type="button" class="st-bs-mini-btn" data-bar-act="records" title="${mode === 'preset' ? '记录表 / 从旧预设融合' : '世界书记录表'}"><i class="fa-solid fa-box-archive"></i></button>
      </div>
      <button type="button" class="st-bs-mini-btn st-bs-bulk-toggle" data-mode="${mode}" data-bar-act="bulk">
        <i class="fa-solid fa-list-check"></i><span>批量编辑</span>
      </button>`;

    bar.querySelector('[data-bar-act="pick"]').addEventListener('click', (e) => {
      e.stopPropagation();
      showSchemePickerModal(mode);
    });
    bar.querySelector('[data-bar-act="save"]').addEventListener('click', (e) => {
      e.stopPropagation();
      showSaveSchemeModal(mode, false);
    });
    bar.querySelector('[data-bar-act="records"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      showRecordsModal(mode === 'world' ? 'world' : 'manage');
    });
    bar.querySelector('[data-bar-act="bulk"]').addEventListener('click', (e) => {
      e.stopPropagation();
      if (mode === 'world' && !getWorldName()) return notify('warning', '请先在上方选择一本世界书');
      setBulkMode(mode, !state[mode].bulk);
    });
    bar.querySelector('.st-bs-bulk-toggle').classList.toggle('active', state[mode].bulk);
    setupWidgetBar(bar, mode);
    return bar;
  }

  function mountBars() {
    const pList = document.querySelector('#completion_prompt_manager_list');
    if (pList?.parentElement && !document.querySelector('.st-bs-bar[data-bs-bar="preset"]')) {
      pList.parentElement.insertBefore(createBar('preset'), pList);
      refreshSchemeButton('preset');
    }
    const wList = document.querySelector('#world_popup_entries_list');
    if (wList?.parentElement && !document.querySelector('.st-bs-bar[data-bs-bar="world"]')) {
      wList.parentElement.insertBefore(createBar('world'), wList);
      refreshSchemeButton('world');
    }
  }

  /* ================== 记录表（存底 / 新增·自动）、➕ 插入、从旧预设融合 ================== */
  const RAINBOW = ' 🌈';
  const RECORDS_FILE_TYPE = 'st-bulk-scheme-helper-records';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o || {}, k);
  const recContent = (r) => String((r?.entry ? r.entry.content : r?.prompt?.content) ?? '');
  // 记录显示用的名字：世界书重名的记录内部键是「名字#2」，原名存在 title 里
  const recTitle = (r) => String(r?.title || r?.name || '');
  const recLabel = (key) => recTitle(getRecords()[key]) || key;
  const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* MERGE-CORE-START —— 纯数据逻辑，不碰页面，方便单独测试 */
  const normName = (n) => String(n ?? '').trim();
  const stripRainbow = (n) => normName(n).replace(/\s*🌈$/u, '').trim();
  const isRainbowName = (n) => /🌈$/u.test(normName(n));

  // 邻居：名字（去掉 🌈）+ 它是第几个同名条目 + 原来是不是 🌈 副本
  function neighborAt(order, byId, idx) {
    if (idx < 0 || idx >= order.length) return null;
    const p = byId.get(order[idx].identifier);
    if (!p) return null;
    const raw = normName(p.name);
    let occ = 0;
    for (let i = 0; i <= idx; i++) if (normName(byId.get(order[i].identifier)?.name) === raw) occ++;
    return { name: stripRainbow(raw), occ, rainbow: isRainbowName(raw) };
  }

  // 旧条目ID -> 新条目ID：① 同一个ID ② 「名字 + 第几个同名」 ③ 内容完全相同且唯一
  function matchEntries(oldOrder, oldById, newOrder, newById) {
    const map = new Map(), usedNew = new Set();
    oldOrder.forEach((o) => {
      if (oldById.has(o.identifier) && newById.has(o.identifier) && newOrder.some((x) => x.identifier === o.identifier)) {
        map.set(o.identifier, o.identifier); usedNew.add(o.identifier);
      }
    });
    const keyed = (order, byId) => {
      const cnt = new Map(), out = new Map();
      order.forEach((o) => {
        const p = byId.get(o.identifier); if (!p) return;
        const n = normName(p.name), c = (cnt.get(n) || 0) + 1;
        cnt.set(n, c); out.set(o.identifier, `${n}\u0000${c}`);
      });
      return out;
    };
    const oldKeys = keyed(oldOrder, oldById), newKeyToId = new Map();
    keyed(newOrder, newById).forEach((k, id) => newKeyToId.set(k, id));
    oldOrder.forEach((o) => {
      if (map.has(o.identifier)) return;
      const nid = newKeyToId.get(oldKeys.get(o.identifier));
      if (nid && !usedNew.has(nid)) { map.set(o.identifier, nid); usedNew.add(nid); }
    });
    const byContent = new Map();
    newOrder.forEach((o) => {
      if (usedNew.has(o.identifier)) return;
      const c = newById.get(o.identifier)?.content;
      if (!c) return;
      byContent.set(c, byContent.has(c) ? null : o.identifier); // 出现两次就作废（不唯一）
    });
    oldOrder.forEach((o) => {
      if (map.has(o.identifier)) return;
      const nid = byContent.get(oldById.get(o.identifier)?.content || '');
      if (nid && !usedNew.has(nid)) { map.set(o.identifier, nid); usedNew.add(nid); }
    });
    return map;
  }

  // 已有的 🌈 副本：原名 → 条目 id
  function rainbowMap(order, nameOf) {
    const m = new Map();
    order.forEach((o) => { const n = nameOf(o.identifier); if (n && isRainbowName(n)) m.set(stripRainbow(n), o.identifier); });
    return m;
  }
  // 作者条目：名字（规范化后）→ 第一个同名条目的 id
  function authorNameMap(order, nameOf) {
    const m = new Map();
    order.forEach((o) => { const n = normName(nameOf(o.identifier)); if (n && !m.has(n)) m.set(n, o.identifier); });
    return m;
  }

  function buildMergePlan({ oldPrompts, oldOrder, oldExt, newPrompts, newOrder, newExt, records, insertedIds, merged }) {
    const GPK = '__baibaiGroupPower__';
    const inserted = new Set(insertedIds || []);
    const oldById = new Map(oldPrompts.map((p) => [p.identifier, p]));
    const newById = new Map(newPrompts.map((p) => [p.identifier, p]));
    const authorOrder = newOrder.filter((o) => !inserted.has(o.identifier)); // 新版里作者的条目（不含我们插入过的）
    const map = matchEntries(oldOrder, oldById, authorOrder, newById);
    const newToOld = new Map(Array.from(map, ([o, n]) => [n, o]));
    const oldEnabled = new Map(oldOrder.map((o) => [o.identifier, o.enabled !== false]));
    const oldIndex = new Map(oldOrder.map((o, i) => [o.identifier, i]));
    const oldIdByName = new Map();
    oldOrder.forEach((o) => { const n = stripRainbow(oldById.get(o.identifier)?.name); if (n && !oldIdByName.has(n)) oldIdByName.set(n, o.identifier); });
    const authorIdByName = authorNameMap(authorOrder, (id) => newById.get(id)?.name);
    const newIdSet = new Set(newOrder.map((o) => o.identifier));
    const existingRainbow = rainbowMap(newOrder, (id) => newById.get(id)?.name);

    // 1. 开关：作者条目里对上的照搬旧版，作者新加的一律关；我们插入过的不动
    const toggles = new Map();
    authorOrder.forEach((o) => {
      const oid = newToOld.get(o.identifier);
      toggles.set(o.identifier, oid ? Boolean(oldEnabled.get(oid)) : false);
    });

    // 2. 记录：已融合过的跳过；新版有同名 -> 🌈 副本；没有 -> 孤儿（按邻居自动找位置）
    const rainbow = [], orphans = [], sameAsNew = [], skipped = [];
    (records || []).forEach((r) => {
      if (!r?.name || !r.prompt) return;
      const mid = merged?.[r.name];
      if ((mid && newIdSet.has(mid)) || existingRainbow.has(r.name)) { skipped.push(r.name); return; }
      const oid = (r.srcId && oldById.has(r.srcId)) ? r.srcId : oldIdByName.get(r.name) || null;
      const mine = oid ? Boolean(oldEnabled.get(oid)) : r.enabled !== false;
      const target = authorIdByName.get(r.name);
      if (target) {
        if ((newById.get(target)?.content || '') === (r.prompt.content || '')) { sameAsNew.push(r.name); toggles.set(target, mine); return; }
        toggles.set(target, false);
        rainbow.push({ targetId: target, record: r, enabled: mine, oldId: oid });
        return;
      }
      const idx = oid ? oldIndex.get(oid) : -1;
      const prev = r.prev || (idx >= 0 ? neighborAt(oldOrder, oldById, idx - 1) : (r.prevName ? { name: r.prevName, occ: 1 } : null));
      const next = r.next || (idx >= 0 ? neighborAt(oldOrder, oldById, idx + 1) : null);
      orphans.push({ record: r, enabled: mine, oldId: oid, prev, next, sortKey: idx >= 0 ? idx : Number.MAX_SAFE_INTEGER });
    });
    orphans.sort((a, b) => a.sortKey - b.sortKey);

    // 3. 你开着、但新版对不上的作者条目（记录里的、🌈 副本不算）
    const recNames = new Set((records || []).map((r) => r?.name));
    const lostOn = oldOrder
      .filter((o) => o.enabled !== false && !map.has(o.identifier))
      .map((o) => normName(oldById.get(o.identifier)?.name))
      .filter((n) => n && !recNames.has(stripRainbow(n)) && !isRainbowName(n));

    // 4. 分组：ID 不变就用 ID，否则按分组名
    const oldGroups = oldExt?.baibaiToolkit?.presetPromptGroups?.groups || [];
    const newGroups = newExt?.baibaiToolkit?.presetPromptGroups?.groups || [];
    const groupMap = new Map();
    oldGroups.forEach((g) => {
      const same = newGroups.find((x) => x.id === g.id) || newGroups.find((x) => normName(x.name) === normName(g.name));
      if (same) groupMap.set(g.id, same.id);
    });
    const groupPower = {};
    oldGroups.forEach((g) => { if (groupMap.has(g.id)) groupPower[groupMap.get(g.id)] = g.enabled !== false; });

    // 5. 方案：作者条目的 ID 换成新版的；我们插入过的保留当前值；新插入的等插入后再补
    const oldSchemes = oldExt?.stBulkSchemeHelper?.schemes || {};
    const curSchemes = newExt?.stBulkSchemeHelper?.schemes || {};
    const schemes = {};
    Object.entries(oldSchemes).forEach(([sname, snap]) => {
      const ns = {};
      newOrder.forEach((o) => {
        if (inserted.has(o.identifier)) { ns[o.identifier] = hasOwn(curSchemes[sname], o.identifier) ? Boolean(curSchemes[sname][o.identifier]) : false; return; }
        const oid = newToOld.get(o.identifier);
        ns[o.identifier] = oid && hasOwn(snap, oid) ? Boolean(snap[oid]) : false;
      });
      rainbow.forEach((it) => { ns[it.targetId] = false; });
      if (snap[GPK] && typeof snap[GPK] === 'object') {
        const gp = {};
        Object.entries(snap[GPK]).forEach(([gid, on]) => { if (groupMap.has(gid)) gp[groupMap.get(gid)] = Boolean(on); });
        ns[GPK] = gp;
      }
      schemes[sname] = ns;
    });
    const schemeStatesOf = (oldId) => {
      const st = {};
      Object.entries(oldSchemes).forEach(([sname, snap]) => { st[sname] = oldId && hasOwn(snap, oldId) ? Boolean(snap[oldId]) : false; });
      return st;
    };

    // 6. 正则：只搬启用/停用
    const regexDisabled = new Map();
    const oldRx = Array.isArray(oldExt?.regex_scripts) ? oldExt.regex_scripts : [];
    const newRx = Array.isArray(newExt?.regex_scripts) ? newExt.regex_scripts : [];
    newRx.forEach((r) => {
      const o = oldRx.find((x) => x.id && x.id === r.id) || oldRx.find((x) => x.scriptName === r.scriptName);
      if (o && Boolean(o.disabled) !== Boolean(r.disabled)) regexDisabled.set(r.id || r.scriptName, Boolean(o.disabled));
    });

    return { map, toggles, rainbow, orphans, sameAsNew, skipped, lostOn, groupPower, schemes, schemeStatesOf, regexDisabled,
      existingRainbow, stats: { matched: map.size, authorNew: authorOrder.filter((o) => !newToOld.has(o.identifier)).length } };
  }

  // 给孤儿找座位：上一条优先放它下面，否则放下一条上面；邻居若是还没放好的孤儿就先等下一轮
  // ctx: { placed: Map(记录名->新ID), rainbowOf: Map(名字->🌈副本ID), pending: Set(记录名), authorId(name, occ) }
  function resolveAnchor(nb, dir, ctx) {
    if (!nb?.name) return null;
    if (ctx.placed.has(nb.name)) return ctx.placed.get(nb.name);
    if (dir === 'prev' && ctx.rainbowOf.has(nb.name)) return ctx.rainbowOf.get(nb.name);
    if (ctx.pending.has(nb.name)) return null;
    return ctx.authorId(nb.name, nb.occ || 1);
  }

  /* MERGE-CORE-END */

  /* ---------- 记录表存取（预设 / 世界书各一份，互不相干） ---------- */
  // 当前打开的是哪一份记录表：打开记录表时设置；预设专用的功能一律显式传 'preset'
  let recKind = 'preset';
  // 预设记录表沿用原来的位置；世界书记录表单独放在 worldRec 里
  function recBucket(kind = recKind) {
    const s = getRawStore();
    if (kind !== 'world') return s;
    if (!s.worldRec || typeof s.worldRec !== 'object') s.worldRec = {};
    return s.worldRec;
  }

  function getRecords(kind = recKind) {
    const b = recBucket(kind);
    if (!b.records || typeof b.records !== 'object') b.records = {};
    return b.records;
  }

  function saveRecords() {
    const fn = getCtx().saveSettingsDebounced || window.saveSettingsDebounced;
    if (typeof fn === 'function') fn();
    markRecordedSoon();
  }

  /* ---------- 记录表里存着的条目：名字用主题色（原生预设列表 + 开关方案面板） ---------- */
  // 当前预设里在记录表里存着的条目 id：融合/插入时记下的 → 在本预设里存底的那条 → 名字（去🌈）和内容都一样的
  function recordedIdsInCurrent() {
    const out = new Set(), pm = getPM(), prompts = pm?.serviceSettings?.prompts || [];
    if (!prompts.length) return out;
    const pname = getPresetName(), merged = getHelperExt()?.merged || {};
    const ids = new Set(prompts.map((p) => p.identifier));
    const byNameContent = new Map();
    prompts.forEach((p) => { const k = `${stripRainbow(p.name)}\u0000${p.content || ''}`; if (!byNameContent.has(k)) byNameContent.set(k, p.identifier); });
    Object.values(getRecords('preset')).forEach((r) => {
      if (!r?.name) return;
      let id = merged[r.name] && ids.has(merged[r.name]) ? merged[r.name] : null;
      if (!id && r.srcId && r.sourcePreset === pname && ids.has(r.srcId)) id = r.srcId;
      if (!id) id = byNameContent.get(`${r.name}\u0000${r.prompt?.content || ''}`) || null;
      if (id) out.add(id);
    });
    return out;
  }
  // 酒馆原生的条目编辑框：打开哪条就看记录表里有没有它，名字框跟着变色（关着的浅一档）
  // 包一层 promptManager 的 loadPromptIntoEditForm / clearEditForm，不管是谁打开的编辑框（原生按钮、BaiBai 菜单）都能对上
  function hookPromptEditForm() {
    const pm = getPM();
    if (!pm || pm.__stBsRecHook || typeof pm.loadPromptIntoEditForm !== 'function') return;
    pm.__stBsRecHook = true;
    const field = () => document.getElementById(`${pm.configuration?.prefix || 'completion_'}prompt_manager_popup_entry_form_name`);
    const load = pm.loadPromptIntoEditForm, clear = pm.clearEditForm;
    pm.loadPromptIntoEditForm = function (prompt, ...rest) {
      const out = load.call(this, prompt, ...rest);
      try {
        const f = field(), id = prompt?.identifier;
        if (f) {
          f.dataset.stBsId = id || '';
          markEditFormName();
        }
      } catch (_) { /* 只是上色，出错不影响酒馆 */ }
      return out;
    };
    if (typeof clear === 'function') {
      pm.clearEditForm = function (...a) {
        const f = field();
        if (f) { delete f.dataset.stBsId; f.classList.remove('st-bs-has-rec', 'st-bs-rec-off'); }
        return clear.apply(this, a);
      };
    }
  }
  function markEditFormName() {
    const pm = getPM(), f = document.getElementById(`${pm?.configuration?.prefix || 'completion_'}prompt_manager_popup_entry_form_name`);
    const id = f?.dataset.stBsId;
    if (!f || !id) return;
    const rec = recordedIdsInCurrent().has(id);
    const on = (getPresetOrder() || []).find((o) => o.identifier === id)?.enabled !== false;
    f.classList.toggle('st-bs-has-rec', rec);
    f.classList.toggle('st-bs-rec-off', rec && !on);
  }
  // 世界书里在记录表里存着的条目 uid：在这本书里存底的那条 → 名字（去🌈）和内容都一样的
  function recordedWorldUids(book, entries) {
    const out = new Set();
    if (!book || !entries) return out;
    const byNameContent = new Map();
    Object.entries(entries).forEach(([u, e]) => {
      const k = `${stripRainbow(worldEntryName(e))}\u0000${e?.content || ''}`;
      if (!byNameContent.has(k)) byNameContent.set(k, String(u));
    });
    Object.values(getRecords('world')).forEach((r) => {
      if (!r?.entry) return;
      let u = r.sourceBook === book && r.srcUid != null && hasOwn(entries, String(r.srcUid)) ? String(r.srcUid) : null;
      if (!u) u = byNameContent.get(`${stripRainbow(recTitle(r))}\u0000${r.entry.content || ''}`) || null;
      if (u) out.add(u);
    });
    return out;
  }
  // 原生世界书编辑页：记录表里存着的条目，标题框用主题色（关着的浅一档，靠酒馆自己的 disabledWIEntry）
  async function markRecordedWorldRows() {
    const rows = document.querySelectorAll('#world_popup_entries_list .world_entry[uid]');
    if (!rows.length) return;
    const book = getWorldName(), { load: loadWI } = wiApi();
    const data = book && loadWI ? await loadWI(book).catch(() => null) : null;
    const rec = recordedWorldUids(book, data?.entries);
    document.querySelectorAll('#world_popup_entries_list .world_entry[uid]')
      .forEach((el) => el.classList.toggle('st-bs-has-rec', rec.has(String(el.getAttribute('uid')))));
  }
  function markRecordedRows() {
    hookPromptEditForm();
    markEditFormName();
    markRecordedWorldRows();
    const rows = document.querySelectorAll('#completion_prompt_manager_list li.completion_prompt_manager_prompt[data-pm-identifier]');
    if (!rows.length) return;
    const rec = recordedIdsInCurrent();
    rows.forEach((li) => li.classList.toggle('st-bs-has-rec', rec.has(li.getAttribute('data-pm-identifier'))));
  }
  let markRecTimer = null;
  let markRecSig = '';
  function markRecordedSoon() {
    clearTimeout(markRecTimer);
    markRecTimer = setTimeout(() => {
      markRecordedRows();
      // 记录表里存着的条目变了才刷新面板（saveRecords 也用来存面板位置等，别每次都重画）
      const wr = Object.values(getRecords('world')).map((r) => `${r?.name}\u0000${r?.sourceBook}\u0000${r?.srcUid}`).sort().join('|');
      const sig = `${Array.from(recordedIdsInCurrent()).sort().join('|')}\u0001${wr}`;
      if (sig !== markRecSig) { markRecSig = sig; fpRefreshSoon(); }
    }, 120);
  }

  function getOrderedRecordNames(kind = recKind) {
    const s = recBucket(kind), all = getRecords(kind);
    const saved = Array.isArray(s.recordOrder) ? s.recordOrder.filter((n) => hasOwn(all, n)) : [];
    const seen = new Set(saved);
    const extras = Object.values(all)
      .filter((r) => r?.name && !seen.has(r.name))
      .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0))
      .map((r) => r.name);
    return [...extras, ...saved];
  }

  function getOrderedRecords(kind = recKind) {
    const all = getRecords(kind);
    return getOrderedRecordNames(kind).map((n) => all[n]).filter(Boolean);
  }

  function setRecordOrder(names, kind = recKind) {
    const s = recBucket(kind), all = getRecords(kind);
    s.recordOrder = Array.from(new Set((names || []).filter((n) => hasOwn(all, n))));
    saveRecords();
  }

  const getPM = () => openaiMod?.promptManager;
  const getPresetOrder = () => { const pm = getPM(); return pm?.getPromptOrderForCharacter?.(pm.activeCharacter); };
  const getHelperExt = () => {
    const s = openaiMod?.oai_settings;
    if (!s) return null;
    s.extensions ||= {};
    s.extensions.stBulkSchemeHelper ||= {};
    return s.extensions.stBulkSchemeHelper;
  };

  function getGroupNameOf(promptId) {
    const g = openaiMod?.oai_settings?.extensions?.baibaiToolkit?.presetPromptGroups;
    const gid = g?.prompts?.[promptId]?.groupId;
    return gid ? (g.groups || []).find((x) => x.id === gid)?.name || '' : '';
  }

  function makeRecord(p, kind, order, promptsSrc = null) {
    const pm = getPM();
    const byId = new Map((promptsSrc || pm?.serviceSettings?.prompts || []).map((x) => [x.identifier, x]));
    const idx = order.findIndex((o) => o.identifier === p.identifier);
    const prompt = structuredClone(p);
    delete prompt.identifier;
    const prev = idx >= 0 ? neighborAt(order, byId, idx - 1) : null;
    const next = idx >= 0 ? neighborAt(order, byId, idx + 1) : null;
    return {
      name: stripRainbow(p.name),
      prompt,
      enabled: idx >= 0 ? order[idx].enabled !== false : true,
      kind,
      sourcePreset: getPresetName(),
      srcId: p.identifier,
      prev, next,
      prevName: prev?.name || '',
      groupName: getGroupNameOf(p.identifier),
      savedAt: Date.now(),
    };
  }

  const isRecordable = (p) => p && !p.marker && !PROTECTED_PROMPT_IDS.has(p.identifier);

  // 悬浮条「存底」：勾选的条目写进记录表，同名覆盖
  function archiveSelected() {
    pruneHiddenSelection('preset');
    const ids = Array.from(state.preset.selected);
    if (!ids.length) return notify('warning', '请先勾选要存底的条目');
    const pm = getPM(), order = getPresetOrder();
    if (!pm || !Array.isArray(order)) return notify('error', '无法读取当前预设条目');
    const records = getRecords('preset');
    let saved = 0, overwritten = 0, skipped = 0;
    ids.forEach((id) => {
      const p = pm.getPromptById?.(id);
      if (!isRecordable(p)) { skipped++; return; }
      const rec = makeRecord(p, 'manual', order);
      if (hasOwn(records, rec.name)) overwritten++;
      records[rec.name] = rec; saved++;
    });
    saveRecords();
    notify('success', `已存底 ${saved} 条${overwritten ? `（其中覆盖 ${overwritten} 条）` : ''}${skipped ? `，跳过 ${skipped} 条出厂条目` : ''}`);
  }

  // 记录对应的条目是否已经在当前预设里（名字去掉 🌈 后相同，且内容完全一样）
  function recordExistsInCurrent(rec) {
    const prompts = getPM()?.serviceSettings?.prompts || openaiMod?.oai_settings?.prompts || [];
    const content = rec.prompt?.content || '';
    return prompts.some((p) => stripRainbow(p.name) === rec.name && (p.content || '') === content);
  }

  /* ---------- 导出 / 导入记录表（含自定义排序） ---------- */
  function exportRecords(names) {
    const all = getRecords();
    const ordered = typeof getOrderedRecordNames === 'function' ? getOrderedRecordNames() : Object.keys(all);
    const pick = names?.length ? ordered.filter((n) => names.includes(n)) : ordered;
    if (!pick.length) return notify('info', '记录表是空的');
    const records = {};
    pick.forEach((n) => { records[n] = all[n]; });
    const recordSchemes = {};
    Object.entries(getRecordSchemes()).forEach(([sn, members]) => {
      const kept = pick.filter((m) => (members || []).includes(m));
      if (kept.length) recordSchemes[sn] = kept;
    });
    const isWorld = recKind === 'world';
    downloadJson(`${isWorld ? '世界书记录表' : '开关方案助手-记录表'}-${pick.length}条-${new Date().toISOString().slice(0, 10)}.json`, {
      type: isWorld ? WORLD_RECORDS_FILE_TYPE : RECORDS_FILE_TYPE,
      version: 1,
      records,
      recordSchemes,
      recordOrder: pick,
      recordGroups: getRecordGroupList()
        .map((g) => ({ name: g.name, members: pick.filter((n) => getRecordGroupStore().of[n] === g.id) }))
        .filter((g) => !names?.length || g.members.length),
    });
    notify('success', `已导出 ${pick.length} 条记录${names?.length ? '（已选）' : '（全部）'}`);
  }

  function importRecords(onDone) {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = '.json,application/json';
    input.style.display = 'none';
    input.onchange = async () => {
      const file = input.files?.[0];
      input.remove();
      if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        const isWorld = recKind === 'world';
        const wantType = isWorld ? WORLD_RECORDS_FILE_TYPE : RECORDS_FILE_TYPE;
        const otherType = isWorld ? RECORDS_FILE_TYPE : WORLD_RECORDS_FILE_TYPE;
        if (data?.type === otherType) {
          return notify('error', isWorld ? '这是预设的记录表文件，不能导入世界书记录表' : '这是世界书的记录表文件，不能导入预设记录表');
        }
        if (data?.type !== wantType || !data.records || typeof data.records !== 'object') throw new Error('not a record file');
        const okShape = (r) => Boolean(r?.name) && (isWorld
          ? (r.entry && typeof r.entry === 'object' && !r.prompt)
          : (r.prompt && typeof r.prompt === 'object' && !r.entry));
        const bad = Object.values(data.records).filter((r) => !okShape(r)).length;
        if (bad) return notify('error', `文件里有 ${bad} 条记录格式不对，已取消导入，没有做任何改动`);
        const records = getRecords();
        let added = 0, overwritten = 0;
        Object.values(data.records).forEach((r) => {
          if (!okShape(r)) return;
          if (hasOwn(records, r.name)) overwritten++; else added++;
          records[r.name] = r;
        });
        const incomingOrder = (Array.isArray(data.recordOrder) ? data.recordOrder : Object.keys(data.records))
          .filter((n) => hasOwn(records, n));
        if (incomingOrder.length) {
          const inSet = new Set(incomingOrder);
          const rest = (typeof getOrderedRecordNames === 'function' ? getOrderedRecordNames() : Object.keys(records))
            .filter((n) => !inSet.has(n));
          recBucket().recordOrder = [...incomingOrder, ...rest];
        }
        let schemeN = 0;
        if (data.recordSchemes && typeof data.recordSchemes === 'object') {
          const rs = getRecordSchemes();
          Object.entries(data.recordSchemes).forEach(([sn, members]) => { if (Array.isArray(members)) { rs[sn] = members; schemeN++; } });
        }
        let groupN = 0;
        if (Array.isArray(data.recordGroups)) {
          const rgs = getRecordGroupStore();
          data.recordGroups.forEach((g) => {
            const gname = String(g?.name || '').trim();
            if (!gname) return;
            let grp = rgs.list.find((x) => x && x.name === gname);
            if (!grp) { grp = { id: newGroupId(), name: gname }; rgs.list.push(grp); groupN++; }
            (Array.isArray(g.members) ? g.members : []).forEach((n) => { if (hasOwn(records, n)) rgs.of[n] = grp.id; });
          });
        }
        saveRecords();
        notify('success', `已导入记录表：新增 ${added} 条，覆盖 ${overwritten} 条${schemeN ? `，记录方案 ${schemeN} 个` : ''}${groupN ? `，新分组 ${groupN} 个` : ''}`);
        onDone?.();
      } catch (_) {
        notify('error', '这不是记录表文件');
      }
    };
    document.body.appendChild(input);
    input.click();
  }

  /* ---------- 插入条目（借用 BaiBai 的「复制条目」，保证分组跟着目标条目） ---------- */
  const rowSelector = (id) => `#completion_prompt_manager_list li.completion_prompt_manager_prompt[data-pm-identifier="${CSS.escape(id)}"]:not(.bai-bai-preset-favorite-prompt)`;
  const groupSelector = (gid) => `#completion_prompt_manager_list li.bai-bai-preset-group[data-preset-group-id="${CSS.escape(gid)}"]`;
  const expandedByUs = new Set();

  // 目标条目所在分组若是折叠的（BaiBai 会把折叠分组的内容从页面移除），临时展开，操作完再统一收回
  async function ensureRowInDom(id) {
    if (document.querySelector(rowSelector(id))) return;
    const gid = openaiMod?.oai_settings?.extensions?.baibaiToolkit?.presetPromptGroups?.prompts?.[id]?.groupId;
    const g = gid ? document.querySelector(groupSelector(gid)) : null;
    if (!g || !g.classList.contains('bai-bai-preset-group-collapsed')) return;
    g.querySelector(':scope > .bai-bai-preset-group-header .bai-bai-preset-group-toggle')?.click();
    expandedByUs.add(gid);
    for (let i = 0; i < 30 && !document.querySelector(rowSelector(id)); i++) await sleep(50);
  }

  function collapseExpandedByUs() {
    expandedByUs.forEach((gid) => {
      const g = document.querySelector(groupSelector(gid));
      if (g && !g.classList.contains('bai-bai-preset-group-collapsed')) g.querySelector(':scope > .bai-bai-preset-group-header .bai-bai-preset-group-toggle')?.click();
    });
    expandedByUs.clear();
  }

  const newUuid = () => (crypto?.randomUUID ? crypto.randomUUID()
    : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16); }));

  // 在 targetId 正下方按顺序插入若干条，返回新条目 ID（与 items 一一对应）
  async function insertBelow(targetId, items, { keepExpanded = false } = {}) {
    state.inserting = true;
    try { return await insertBelowInner(targetId, items); } finally {
      state.inserting = false;
      if (!keepExpanded) collapseExpandedByUs();
    }
  }

  async function insertBelowInner(targetId, items) {
    const pm = getPM(), order = getPresetOrder();
    if (!pm || !Array.isArray(order) || !items.length) return [];
    await ensureRowInDom(targetId);
    const origIds = new Set(order.map((o) => o.identifier));
    const copyBtn = () => document.querySelector(rowSelector(targetId))?.querySelector('[data-preset-prompt-action="copy"]');

    if (copyBtn()) {
      // BaiBai 的复制会把副本放在目标正下方、同一分组
      for (let i = 0; i < items.length; i++) {
        const before = new Set(order.map((o) => o.identifier));
        let btn = copyBtn();
        for (let t = 0; t < 20 && !btn; t++) { await sleep(50); btn = copyBtn(); }
        if (!btn) break;
        btn.click();
        for (let t = 0; t < 20 && order.every((o) => before.has(o.identifier)); t++) await sleep(50);
      }
    }
    // 只认真正新出现的条目，绝不改动原有条目
    const newIds = order.filter((o) => !origIds.has(o.identifier)).map((o) => o.identifier).slice(0, items.length);

    if (newIds.length < items.length) {
      // 没有 BaiBai 或复制没成功的部分：自己插入（不带分组），接在已有新条目后面
      const prompts = pm.serviceSettings.prompts;
      let anchor = newIds.length ? newIds[newIds.length - 1] : targetId;
      while (newIds.length < items.length) {
        const id = newUuid();
        const pIdx = prompts.findIndex((p) => p.identifier === anchor);
        prompts.splice(pIdx >= 0 ? pIdx + 1 : prompts.length, 0, { identifier: id, name: '', content: '', role: 'system' });
        const oIdx = order.findIndex((o) => o.identifier === anchor);
        order.splice(oIdx >= 0 ? oIdx + 1 : order.length, 0, { identifier: id, enabled: false });
        newIds.push(id); anchor = id;
      }
    }

    items.forEach((it, i) => {
      const p = pm.getPromptById(newIds[i]);
      if (!p) return;
      Object.entries(it.record.prompt || {}).forEach(([k, v]) => { if (k !== 'identifier') p[k] = structuredClone(v); });
      p.name = it.name; p.system_prompt = false; p.marker = false;
      const oe = order.find((o) => o.identifier === newIds[i]);
      if (oe) oe.enabled = Boolean(it.enabled);
    });

    const ext = getHelperExt();
    if (ext) {
      ext.insertedIds = Array.from(new Set([...(ext.insertedIds || []), ...newIds]));
      ext.merged ||= {};
      items.forEach((it, i) => { ext.merged[it.record.name] = newIds[i]; });
    }
    return newIds;
  }

  // 放在 anchorId 正上方：先复制到它下面（分组跟着它），再在顺序里挪到它前面
  async function insertAbove(anchorId, item, opts) {
    const [id] = await insertBelow(anchorId, [item], opts);
    const order = getPresetOrder();
    if (!id || !Array.isArray(order)) return id || null;
    const from = order.findIndex((o) => o.identifier === id);
    const [entry] = order.splice(from, 1);
    order.splice(order.findIndex((o) => o.identifier === anchorId), 0, entry);
    return id;
  }

  function refreshPresetUi() {
    const pm = getPM();
    pm?.render?.(false);
    pm?.saveServiceSettings?.();
    setTimeout(() => { if (state.preset.bulk) injectCheckboxes('preset'); updateDockUI(); refreshSchemeButton('preset'); }, 120);
  }

  /* ---------- ➕ 按钮（BaiBai「⋯」菜单里，收藏左边） ---------- */
  function injectInsertButtons() {
    document.querySelectorAll('#completion_prompt_manager_list li.completion_prompt_manager_prompt[data-pm-identifier]:not(.bai-bai-preset-favorite-prompt) .bai-bai-preset-prompt-actions').forEach((box) => {
      if (box.querySelector(':scope > .st-bs-record-insert')) return;
      const btn = document.createElement('span');
      btn.className = 'menu_button bai-bai-preset-prompt-action-button fa-solid fa-plus st-bs-record-insert';
      btn.title = '从记录表插入到此条目下方';
      btn.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        const row = btn.closest('li.completion_prompt_manager_prompt[data-pm-identifier]');
        box.classList.remove('bai-bai-preset-prompt-actions-visible');
        row?.classList.remove('bai-bai-preset-prompt-actions-open');
        row?.querySelector('.bai-bai-preset-prompt-actions-hint')?.classList.remove('bai-bai-preset-prompt-actions-hint-hidden');
        const id = row?.getAttribute('data-pm-identifier');
        if (id) showInsertModal(id);
      });
      const fav = box.querySelector(':scope > .bai-bai-preset-prompt-favorite-toggle');
      box.insertBefore(btn, fav || box.firstChild);
    });
  }

  function recordMetaText(r) {
    if (r.entry) return [worldLightText(r.entry), '存底·手动', r.sourceBook ? `来自「${r.sourceBook}」` : ''].filter(Boolean).join(' · ');
    const parts = [r.kind === 'auto' ? '新增·自动' : '存底·手动'];
    if (r.sourcePreset) parts.push(`来自「${r.sourcePreset}」`);
    if (r.groupName) parts.push(`分组：${r.groupName}`);
    return parts.join(' · ');
  }

  // ➕ 插入：和记录表用同一套界面（插入模式），选择互不干扰
  function showInsertModal(targetId) {
    resetUi(insUi);
    showRecordsModal('insert', targetId);
  }

  /* ---------- 记录表窗口（管理模式：方案栏 📦；插入模式：➕） ---------- */
  const newUi = () => ({ selected: new Set(), query: '', searchOpen: false, rangeMode: false, rangeAnchor: null });
  const recUi = newUi(), insUi = newUi(), worldUi = newUi();
  const resetUi = (ui) => { ui.selected.clear(); ui.query = ''; ui.searchOpen = false; ui.rangeMode = false; ui.rangeAnchor = null; };
  const resetRecUi = () => resetUi(recUi);
  // 闭眼：半弧 + 睫毛（和输入密码时的「隐藏」图标同款）
  // 字号 / 行间距按钮：一小一大两个 A（线条画的，不受字体影响，颜色跟着按钮走）
  const TEXT_SIZE_SVG = '<svg viewBox="0 0 24 24" width="1.35em" height="1.35em" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 20L5 11l3.5 9"/><path d="M2.7 17h4.6"/><path d="M10.5 20L16.5 4.5 22.5 20"/><path d="M12.6 14.6h7.8"/></svg>';
  const EYE_CLOSED_SVG = '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10c2.4 3.6 5.6 5.4 9 5.4s6.6-1.8 9-5.4"/><path d="M12 15.4v3"/><path d="M7.3 14.3l-1.4 2.5"/><path d="M16.7 14.3l1.4 2.5"/><path d="M4.2 11.8l-2 1.8"/><path d="M19.8 11.8l2 1.8"/></svg>';
  const isHighlightOn = () => getRawStore().ui?.highlight !== false;
  function setHighlight(on) { const s = getRawStore(); s.ui ||= {}; s.ui.highlight = on; saveRecords(); }

  // 在当前弹窗上面再叠一层小弹窗，不改动底下的内容；点小弹窗外面就关掉
  function openSubPopup(bd, build) {
    bd.querySelector('.st-bs-subpop')?.remove();
    const ov = document.createElement('div');
    ov.className = 'st-bs-subpop';
    ov.innerHTML = '<div class="st-bs-subpop-card"></div>';
    const close = () => ov.remove();
    ov.onclick = (e) => { if (e.target === ov) close(); };
    bd.appendChild(ov);
    build(ov.querySelector('.st-bs-subpop-card'), close);
  }

  // 不区分大小写地查找，返回高亮后的 HTML（关掉高亮时只做转义）
  function markHtml(text, q) {
    const src = String(text ?? '');
    if (!q || !isHighlightOn()) return escapeHtml(src);
    const lower = src.toLowerCase(), ql = q.toLowerCase();
    let out = '', i = 0;
    for (let at = lower.indexOf(ql); at !== -1; at = lower.indexOf(ql, i)) {
      out += escapeHtml(src.slice(i, at)) + `<mark class="st-bs-hl">${escapeHtml(src.slice(at, at + q.length))}</mark>`;
      i = at + q.length;
    }
    return out + escapeHtml(src.slice(i));
  }

  function contentSnippet(content, q) {
    const src = String(content ?? ''), at = src.toLowerCase().indexOf(q.toLowerCase());
    if (at < 0) return '';
    const start = Math.max(0, at - 18), end = Math.min(src.length, at + q.length + 30);
    return (start > 0 ? '…' : '') + markHtml(src.slice(start, end).replace(/\s+/g, ' '), q) + (end < src.length ? '…' : '');
  }

  // 两行内容预览：搜索命中内容时显示命中那一段，否则显示开头
  function previewHtml(content, q) {
    const src = String(content ?? '');
    if (q && src.toLowerCase().includes(q.toLowerCase())) return contentSnippet(src, q);
    return escapeHtml(src.replace(/\s+/g, ' ').trim().slice(0, 160)) || '<span style="opacity:.6">（空）</span>';
  }

  const sourceMetaText = (r) => (r.entry ? worldInfoText(r) : [r.sourcePreset ? `来自「${r.sourcePreset}」` : '', r.groupName ? `分组：${r.groupName}` : ''].filter(Boolean).join(' · '));

  // 一张记录卡片（管理模式：名字/类型/来源 + 🗑 ⤢；插入模式：名字/来源 + 两行预览 + ⤢，已存在的变灰不可选）
  function buildRecordCard(r, { mode, ui, q, exists, draggable = false, onToggle, onView, onDelete }) {
    const row = document.createElement('div');
    row.className = 'st-bs-record-row st-bs-record-card' + (ui.selected.has(r.name) ? ' selected' : '') + (exists ? ' exists' : '');
    row.dataset.dragKey = r.name;
    const nameHit = q && recTitle(r).toLowerCase().includes(q.toLowerCase());
    let extra = '';
    if (mode === 'insert') extra = `<div class="st-bs-record-preview">${previewHtml(recContent(r), q)}</div>`;
    else if (q && !nameHit) { const sn = contentSnippet(recContent(r), q); if (sn) extra = `<div class="st-bs-record-snippet">${sn}</div>`; }
    const meta = mode === 'insert' ? sourceMetaText(r) + (exists ? '（当前预设里已有）' : '') : recordMetaText(r);
    row.innerHTML = `
      ${draggable ? '<span class="st-bs-drag-handle" title="按住拖动排序"><i class="fa-solid fa-bars"></i></span>' : ''}
      <div class="st-bs-record-text">
        <div class="st-bs-record-name">${markHtml(recTitle(r), q)}</div>
        ${meta ? `<div class="st-bs-record-meta">${escapeHtml(meta)}</div>` : ''}
        ${extra}
      </div>
      <div class="st-bs-record-side">
        ${onDelete ? '<button type="button" class="st-bs-scheme-row-btn danger" data-row="del" title="删除这条记录"><i class="fa-solid fa-trash-can"></i></button>' : ''}
        <button type="button" class="st-bs-scheme-row-btn" data-row="view" title="查看完整内容"><i class="fa-solid fa-maximize"></i></button>
      </div>`;
    row.onclick = () => { if (!exists) onToggle(row); };
    row.querySelector('[data-row="view"]').onclick = (e) => { e.stopPropagation(); onView(); };
    if (onDelete) row.querySelector('[data-row="del"]').onclick = (e) => { e.stopPropagation(); onDelete(); };
    return row;
  }

  /* ---------- 记录卡片的长名字：最多两行；放不下时第一行占满，第二行「…」接名字结尾 ---------- */
  function fitRecordNames(root, q = '') {
    const run = () => {
      const ql = String(q || '').toLowerCase();
      root.querySelectorAll('.st-bs-record-name').forEach((el) => {
        if (!el.isConnected) return;
        if (el.dataset.stBsFull == null) el.dataset.stBsFull = el.textContent;
        const full = el.dataset.stBsFull;
        if (el.classList.contains('is-cut')) return;
        if (ql && full.toLowerCase().includes(ql)) return; // 名字里有搜索词：完整显示，方便看高亮
        const W = el.clientWidth;
        const cs = getComputedStyle(el);
        const lineH = parseFloat(cs.lineHeight);
        if (!W || !Number.isFinite(lineH) || el.offsetHeight <= lineH * 2 + 2) return;
        const ctx = (fitRecordNames.ctx ||= document.createElement('canvas').getContext('2d'));
        ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
        const fits = (s) => ctx.measureText(s).width <= W - 2;
        const chars = Array.from(full);
        let lo = 0, hi = chars.length;
        while (lo < hi) { const m = (lo + hi + 1) >> 1; if (fits(chars.slice(0, m).join(''))) lo = m; else hi = m - 1; }
        const head = lo;
        lo = 0; hi = chars.length - head;
        while (lo < hi) { const m = (lo + hi + 1) >> 1; if (fits(`…${chars.slice(chars.length - m).join('').trimStart()}`)) lo = m; else hi = m - 1; }
        if (!head || !lo) return;
        const l1 = document.createElement('span'), l2 = document.createElement('span');
        l1.textContent = chars.slice(0, head).join('');
        l2.textContent = `…${chars.slice(chars.length - lo).join('').trimStart()}`;
        el.replaceChildren(l1, l2);
        el.classList.add('is-cut');
        el.title = full;
      });
    };
    run();
    requestAnimationFrame(run); // 弹窗刚打开时还没排版，下一帧再量一次
  }

  /* ---------- 记录表分组（自建分组，手动归类） ---------- */
  function getRecordGroupStore(kind = recKind) {
    const s = recBucket(kind);
    if (!s.recordGroups || typeof s.recordGroups !== 'object') s.recordGroups = {};
    const rg = s.recordGroups;
    if (!Array.isArray(rg.list)) rg.list = [];
    if (!rg.of || typeof rg.of !== 'object') rg.of = {};
    if (!rg.collapsed || typeof rg.collapsed !== 'object') rg.collapsed = {};
    return rg;
  }

  function getRecordGroupList() {
    return getRecordGroupStore().list.filter((g) => g && g.id && g.name);
  }

  function groupIdOf(name) {
    const rg = getRecordGroupStore(), id = rg.of[name];
    return id && rg.list.some((g) => g && g.id === id) ? id : null;
  }

  const newGroupId = () => `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

  // 清掉已删除记录 / 已解除分组留下的残留
  function pruneRecordGroups() {
    const rg = getRecordGroupStore(), all = getRecords();
    const ids = new Set(rg.list.filter((g) => g && g.id).map((g) => g.id));
    let changed = false;
    Object.keys(rg.of).forEach((n) => { if (!hasOwn(all, n) || !ids.has(rg.of[n])) { delete rg.of[n]; changed = true; } });
    Object.keys(rg.collapsed).forEach((id) => { if (!ids.has(id)) { delete rg.collapsed[id]; changed = true; } });
    // 重名组：一条都不剩就删掉；只剩 1 条说明已经不撞名了，变回普通分组
    rg.list = rg.list.filter((g) => {
      if (!g?.dup) return true;
      const n = Object.values(rg.of).filter((id) => id === g.id).length;
      if (n > 1) return true;
      changed = true;
      if (!n) { delete rg.collapsed[g.id]; return false; }
      delete g.dup; delete g.dupName;
      return true;
    });
    if (changed) saveRecords();
  }

  // gid 为 null 表示移回「未分组」
  function moveRecordsToGroup(names, gid) {
    const rg = getRecordGroupStore();
    names.forEach((n) => { if (gid) rg.of[n] = gid; else delete rg.of[n]; });
    saveRecords();
  }

  /* ---------- 记录表：左侧悬浮列 + 右侧中间折叠键（挂在 html 上，最高层） ---------- */
  let recDockCtx = null;
  let recDockFolded = false;

  function ensureRecDock() {
    let dock = document.getElementById('st-bs-rec-dock');
    if (dock) return dock;
    dock = document.createElement('div');
    dock.id = 'st-bs-rec-dock';
    dock.innerHTML = `
      <button type="button" class="st-bs-dock-circle" data-ract="all" title="全选 / 清空">
        <span class="st-bs-dock-count">0</span><span class="st-bs-dock-sub">全选</span>
      </button>
      <button type="button" class="st-bs-dock-circle st-bs-dock-range" data-ract="range" title="区间选择"><i class="fa-solid fa-arrows-up-down"></i></button>
      <button type="button" class="st-bs-dock-circle" data-ract="rscheme" title="记录方案"><i class="fa-solid fa-layer-group"></i></button>
      <button type="button" class="st-bs-dock-circle" data-ract="group" data-manage title="放进分组 / 新建分组"><i class="fa-solid fa-plus"></i></button>
      <button type="button" class="st-bs-dock-circle st-bs-dock-danger" data-ract="del" data-manage title="删除 / 移出分组"><i class="fa-solid fa-trash-can"></i></button>
      <button type="button" class="st-bs-dock-circle" data-ract="fold" title="收起成小球"><i class="fa-solid fa-chevron-left"></i></button>
      <button type="button" class="st-bs-dock-circle st-bs-dock-ball" data-ract="unfold" title="展开"><span class="st-bs-dock-ball-count">0</span></button>`;
    stopDrawerClose(dock);
    dock.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ract]');
      if (!btn || !recDockCtx) return;
      const act = btn.getAttribute('data-ract');
      if (act === 'fold') { recDockFolded = true; updateRecDock(); return; }
      if (act === 'unfold') { recDockFolded = false; updateRecDock(); return; }
      recDockCtx.onAct(act);
    });
    document.documentElement.appendChild(dock);
    window.addEventListener('resize', () => { if (recDockCtx) updateRecDock(); });
    return dock;
  }

  function ensureRecFoldBtn() {
    let btn = document.getElementById('st-bs-rec-fold-btn');
    if (btn) return btn;
    btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'st-bs-rec-fold-btn';
    btn.title = '折叠中间这一组';
    btn.innerHTML = '<i class="fa-solid fa-angles-up"></i>';
    stopDrawerClose(btn);
    btn.addEventListener('click', () => recDockCtx?.foldMiddle());
    document.documentElement.appendChild(btn);
    return btn;
  }

  function updateRecDock() {
    const c = recDockCtx;
    if (!c) return;
    const dock = ensureRecDock(), fb = ensureRecFoldBtn();
    const sel = c.ui.selected, t = c.getTarget();
    const allSel = t.length > 0 && t.every((n) => sel.has(n));
    dock.querySelector('.st-bs-dock-count').textContent = String(sel.size);
    dock.querySelector('.st-bs-dock-ball-count').textContent = String(sel.size);
    dock.querySelector('.st-bs-dock-sub').textContent = allSel ? '清空' : '全选';
    dock.querySelector('[data-ract="range"]').classList.toggle('active', c.ui.rangeMode);
    dock.querySelectorAll('[data-manage]').forEach((b) => { b.style.display = c.manage ? '' : 'none'; });
    dock.classList.toggle('folded', recDockFolded);
    dock.classList.add('visible');
    const top = `${Math.round(window.innerHeight / 2)}px`;
    dock.style.top = top;
    fb.style.top = top;
    fb.classList.toggle('visible', c.canFold());
  }

  function hideRecDock() {
    recDockCtx = null;
    document.getElementById('st-bs-rec-dock')?.classList.remove('visible');
    document.getElementById('st-bs-rec-fold-btn')?.classList.remove('visible');
  }

  function showRecordsModal(mode = 'manage', targetId = null) {
    const world = mode === 'world';
    recKind = world ? 'world' : 'preset';
    const ui = mode === 'insert' ? insUi : (world ? worldUi : recUi);
    const manage = mode !== 'insert';
    ui.searchFold ||= new Set();
    if (!ui.query) ui.searchFold.clear();
    const target = mode === 'insert' ? getPM()?.getPromptById?.(targetId) : null;
    const bd = ensureModal(), card = bd.querySelector('.st-bs-modal-card');
    card.innerHTML = `
      <div class="st-bs-modal-title"></div>
      <div class="st-bs-modal-desc"></div>
      ${manage ? `<div class="st-bs-rec-actions">
        <button type="button" class="st-bs-btn st-bs-btn-primary" data-act="place"><i class="fa-solid fa-arrow-right-to-bracket"></i> ${world ? '放进当前世界书' : '放进当前预设'}</button>
        ${world ? '' : '<button type="button" class="st-bs-btn" data-act="merge"><i class="fa-solid fa-code-merge"></i> 版本升级融合</button>'}
      </div>` : ''}
      <div class="st-bs-rec-toolbar">
        <button type="button" class="st-bs-sel-btn" data-act="sel">已选 <b data-role="selcount">0</b> 条 <i class="fa-solid fa-list"></i></button>
        <div class="st-bs-rec-tools">
          <button type="button" class="st-bs-icon-btn" data-act="search" title="查找"><i class="fa-solid fa-magnifying-glass"></i></button>
        </div>
      </div>
      <div class="st-bs-search-row" data-role="searchrow">
        <div class="st-bs-search-capsule">
          <input type="text" class="st-bs-search-input" placeholder="查找名字或内容" />
          <button type="button" class="st-bs-search-clear" data-act="clear" title="清空"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <button type="button" class="st-bs-icon-btn" data-act="hl" title="高亮开关"></button>
      </div>
      <div class="st-bs-scheme-list st-bs-record-list"></div>
      <div class="st-bs-modal-actions st-bs-modal-actions-wrap">
        ${manage
          ? `<button type="button" class="st-bs-btn" data-act="export"><i class="fa-solid fa-file-export"></i> 导出</button>
             <button type="button" class="st-bs-btn" data-act="import"><i class="fa-solid fa-file-import"></i> 导入</button>
             <button type="button" class="st-bs-btn" data-act="close">关闭</button>`
          : `<button type="button" class="st-bs-btn" data-act="close">取消</button>
             <button type="button" class="st-bs-btn st-bs-btn-primary" data-act="insert">插入</button>`}
      </div>`;
    card.querySelector('.st-bs-modal-desc').textContent = mode === 'insert'
      ? `选中的条目会插到「${normName(target?.name) || '该条目'}」下方。灰色表示当前预设里已经有了。`
      : (world ? '所有世界书共用，和预设的记录表分开。重装前记得导出备份。' : '所有预设共用。重装前记得导出备份。');

    const list = card.querySelector('.st-bs-record-list');
    const input = card.querySelector('.st-bs-search-input');
    const searchRow = card.querySelector('[data-role="searchrow"]');
    const hlBtn = card.querySelector('[data-act="hl"]');
    const existsCache = new Map();
    const isExisting = (r) => {
      if (mode !== 'insert') return false;
      if (!existsCache.has(r.name)) existsCache.set(r.name, recordExistsInCurrent(r));
      return existsCache.get(r.name);
    };
    let shownNames = [];   // 看得见、可选的条目（展开的分组 + 未分组），按显示顺序
    let targetNames = [];  // 「全选 / 清空」作用的条目
    let canFold = false;   // 有没有展开着的分组
    const reopen = () => showRecordsModal(mode, targetId);

    const pruneSelection = () => { const all = getRecords(); ui.selected.forEach((n) => { if (!hasOwn(all, n) || isExisting(all[n])) ui.selected.delete(n); }); };

    const renderCount = () => {
      pruneSelection();
      card.querySelector('[data-role="selcount"]').textContent = String(ui.selected.size);
      updateRecDock();
    };

    const showSelectedPopup = () => openSubPopup(bd, (box, close) => {
      const draw = () => {
        pruneSelection();
        box.innerHTML = `<div class="st-bs-modal-title">已选 ${ui.selected.size} 条</div><div class="st-bs-subpop-list"></div><div class="st-bs-modal-actions"><button type="button" class="st-bs-btn" data-sub="close">关闭</button></div>`;
        const ul = box.querySelector('.st-bs-subpop-list');
        if (!ui.selected.size) ul.innerHTML = '<div class="st-bs-sel-empty">还没有选中的条目，点卡片即可选中。</div>';
        ui.selected.forEach((n) => {
          const row = document.createElement('div');
          row.className = 'st-bs-sel-item';
          row.innerHTML = `<span class="st-bs-sel-name">${escapeHtml(recLabel(n))}</span><button type="button" class="st-bs-sel-x" title="取消选中"><i class="fa-solid fa-xmark"></i></button>`;
          row.querySelector('button').onclick = () => { ui.selected.delete(n); draw(); renderList(); };
          ul.appendChild(row);
        });
        box.querySelector('[data-sub="close"]').onclick = close;
      };
      draw();
    });

    // 搜索时有命中的分组临时展开（点标题可临时收起），不改记住的折叠状态
    const isFolded = (gid) => (ui.query.trim() ? ui.searchFold.has(gid) : Boolean(getRecordGroupStore().collapsed[gid]));
    const toggleFold = (gid) => {
      if (ui.query.trim()) {
        if (ui.searchFold.has(gid)) ui.searchFold.delete(gid); else ui.searchFold.add(gid);
      } else {
        const rg = getRecordGroupStore();
        if (rg.collapsed[gid]) delete rg.collapsed[gid]; else rg.collapsed[gid] = true;
        saveRecords();
      }
      renderList();
    };

    // 右侧圆钮：折叠列表中间那一组，并把它的标题留在眼前
    const foldMiddle = () => {
      const lr = list.getBoundingClientRect(), mid = lr.top + lr.height / 2;
      let best = null, bestVis = 0;
      list.querySelectorAll(':scope > .st-bs-rg:not(.folded)').forEach((b) => {
        const r = b.getBoundingClientRect();
        const vis = Math.min(r.bottom, lr.bottom) - Math.max(r.top, lr.top);
        if (vis <= 0) return;
        if (r.top <= mid && r.bottom >= mid) { best = b; bestVis = Infinity; return; }
        if (vis > bestVis) { best = b; bestVis = vis; }
      });
      if (!best) return;
      const gid = best.dataset.gid;
      toggleFold(gid);
      const head = list.querySelector(`:scope > .st-bs-rg[data-gid="${CSS.escape(gid)}"] > .st-bs-rg-head`);
      if (head) {
        const hr = head.getBoundingClientRect(), lr2 = list.getBoundingClientRect();
        if (hr.top < lr2.top || hr.bottom > lr2.bottom) list.scrollTop += hr.top - lr2.top - 4;
      }
    };

    // 组内拖动：只在本组里换位置，写回记录表的整体顺序
    const onCardReorder = (newKeys) => {
      if (ui.query.trim()) return;
      const order = getOrderedRecordNames(), keySet = new Set(newKeys), slots = [];
      order.forEach((n, i) => { if (keySet.has(n)) slots.push(i); });
      if (slots.length !== newKeys.length) return renderList();
      slots.forEach((pos, k) => { order[pos] = newKeys[k]; });
      setRecordOrder(order);
      renderList();
    };

    // 分组标题的 ≡：拖动调整分组顺序（仅管理模式）
    if (manage) {
      bindHandleDrag(list, '.st-bs-rg', (newKeys) => {
        if (ui.query.trim()) return renderList();
        const rg = getRecordGroupStore(), byId = new Map(rg.list.map((g) => [g?.id, g]));
        const next = newKeys.map((id) => byId.get(id)).filter(Boolean);
        rg.list.forEach((g) => { if (!next.includes(g)) next.push(g); });
        rg.list = next;
        saveRecords();
        renderList();
      });
    }

    const makeCard = (r, q, still = false) => buildRecordCard(r, {
      mode, ui, q, exists: isExisting(r), draggable: !q && !still,
      onToggle: (row) => {
        if (ui.rangeMode) {
          ui.selected.add(r.name);
          if (!ui.rangeAnchor) { ui.rangeAnchor = r.name; notify('info', '已选开头，请再点结尾条目'); renderList(); return; }
          const i1 = shownNames.indexOf(ui.rangeAnchor), i2 = shownNames.indexOf(r.name);
          if (i1 >= 0 && i2 >= 0) shownNames.slice(Math.min(i1, i2), Math.max(i1, i2) + 1).forEach((n) => ui.selected.add(n));
          notify('success', `已区间选中 ${Math.abs(i2 - i1) + 1} 条`);
          ui.rangeMode = false; ui.rangeAnchor = null;
          renderList(); return;
        }
        if (ui.selected.has(r.name)) ui.selected.delete(r.name); else ui.selected.add(r.name);
        row.classList.toggle('selected', ui.selected.has(r.name));
        renderCount();
      },
      onView: () => showRecordPreview(r.name, ui.query.trim(), reopen),
      onDelete: null,
    });

    const renameGroupPopup = (g) => openSubPopup(bd, (box, close) => {
      box.innerHTML = `
        <div class="st-bs-modal-title">重命名分组</div>
        <div class="st-bs-search-capsule st-bs-subpop-input"><input type="text" class="st-bs-search-input" /></div>
        <div class="st-bs-modal-actions">
          <button type="button" class="st-bs-btn" data-sub="no">取消</button>
          <button type="button" class="st-bs-btn st-bs-btn-primary" data-sub="yes">确定</button>
        </div>`;
      const inp = box.querySelector('input');
      inp.value = g.name;
      const ok = () => {
        const name = inp.value.trim();
        if (!name) return notify('warning', '请输入分组名称');
        if (name === g.name) return close();
        if (getRecordGroupList().some((x) => x.name === name)) return notify('warning', `已经有叫「${name}」的分组了`);
        g.name = name;
        saveRecords(); close(); renderList();
        notify('success', `已重命名为「${name}」`);
      };
      box.querySelector('[data-sub="no"]').onclick = close;
      box.querySelector('[data-sub="yes"]').onclick = ok;
      inp.onkeydown = (e) => { if (e.key === 'Enter') ok(); };
      setTimeout(() => inp.focus(), 30);
    });

    const ungroupPopup = (g) => openSubPopup(bd, (box, close) => {
      const cnt = Object.values(getRecordGroupStore().of).filter((id) => id === g.id).length;
      box.innerHTML = `
        <div class="st-bs-modal-title"></div>
        <div class="st-bs-modal-desc"></div>
        <div class="st-bs-modal-actions">
          <button type="button" class="st-bs-btn" data-sub="no">取消</button>
          <button type="button" class="st-bs-btn st-bs-btn-danger" data-sub="yes">解除分组</button>
        </div>`;
      box.querySelector('.st-bs-modal-title').textContent = `解除分组「${g.name}」？`;
      box.querySelector('.st-bs-modal-desc').textContent = `组内 ${cnt} 条会回到「未分组」，不会删除记录。`;
      box.querySelector('[data-sub="no"]').onclick = close;
      box.querySelector('[data-sub="yes"]').onclick = () => {
        const rg = getRecordGroupStore();
        rg.list = rg.list.filter((x) => x && x.id !== g.id);
        Object.keys(rg.of).forEach((n) => { if (rg.of[n] === g.id) delete rg.of[n]; });
        delete rg.collapsed[g.id];
        saveRecords(); close(); renderList();
        notify('info', `已解除分组「${g.name}」，${cnt} 条回到未分组`);
      };
    });

    // ➕：有选中 → 选分组放进去（也可新建）；没选中 → 新建空分组
    const showGroupPicker = () => {
      pruneSelection();
      const names = getOrderedRecordNames().filter((n) => ui.selected.has(n));
      openSubPopup(bd, (box, close) => {
        const groups = getRecordGroupList(), rg = getRecordGroupStore();
        box.innerHTML = `
          <div class="st-bs-modal-title">${names.length ? `放进分组（已选 ${names.length} 条）` : '新建分组'}</div>
          <div class="st-bs-modal-desc">${names.length ? '点一个分组，已选条目就会放进去；也可以在下面新建。' : '还没有选中条目，可以先建一个空分组。'}</div>
          ${names.length ? '<div class="st-bs-subpop-list" data-role="glist"></div>' : ''}
          <div class="st-bs-search-capsule st-bs-subpop-input"><input type="text" class="st-bs-search-input" placeholder="新分组名称" /></div>
          <div class="st-bs-modal-actions">
            <button type="button" class="st-bs-btn" data-sub="close">关闭</button>
            <button type="button" class="st-bs-btn st-bs-btn-primary" data-sub="create">${names.length ? '新建并放入' : '新建分组'}</button>
          </div>`;
        const ul = box.querySelector('[data-role="glist"]');
        if (ul) {
          if (!groups.length) ul.innerHTML = '<div class="st-bs-sel-empty">还没有分组，在下面输入名称新建。</div>';
          groups.forEach((g) => {
            const cnt = Object.values(rg.of).filter((id) => id === g.id).length;
            const row = document.createElement('div');
            row.className = 'st-bs-sel-item st-bs-rg-pick';
            row.innerHTML = '<i class="fa-solid fa-folder" style="opacity:.55;"></i><span class="st-bs-sel-name"></span><small style="opacity:.6;"></small>';
            row.querySelector('.st-bs-sel-name').textContent = g.name;
            row.querySelector('small').textContent = `${cnt} 条`;
            row.onclick = () => {
              moveRecordsToGroup(names, g.id);
              names.forEach((n) => ui.selected.delete(n));
              close(); renderList();
              notify('success', `已把 ${names.length} 条放进「${g.name}」`);
            };
            ul.appendChild(row);
          });
        }
        const inp = box.querySelector('input');
        const create = () => {
          const name = inp.value.trim();
          if (!name) return notify('warning', '请输入分组名称');
          if (getRecordGroupList().some((x) => x.name === name)) {
            return notify('warning', `已经有叫「${name}」的分组了${names.length ? '，直接点上面的分组即可' : ''}`);
          }
          const g = { id: newGroupId(), name };
          getRecordGroupStore().list.push(g);
          if (names.length) { moveRecordsToGroup(names, g.id); names.forEach((n) => ui.selected.delete(n)); } else saveRecords();
          close(); renderList();
          notify('success', names.length ? `已新建「${name}」并放进 ${names.length} 条` : `已新建分组「${name}」`);
        };
        box.querySelector('[data-sub="close"]').onclick = close;
        box.querySelector('[data-sub="create"]').onclick = create;
        inp.onkeydown = (e) => { if (e.key === 'Enter') create(); };
      });
    };

    // 🗑：删除记录，或把分组里的条目移回「未分组」
    const showDeletePopup = (only = null) => {
      pruneSelection();
      const pick = Array.isArray(only)
        ? getOrderedRecordNames().filter((n) => only.includes(n))
        : getOrderedRecordNames().filter((n) => ui.selected.has(n));
      if (!pick.length) return notify('warning', '请先选中要删除的记录');
      const inGroup = pick.filter((n) => groupIdOf(n));
      const gName = new Map(getRecordGroupList().map((g) => [g.id, g.name]));
      openSubPopup(bd, (box, closeSub) => {
        box.innerHTML = `
          <div class="st-bs-modal-title">已选记录（${pick.length} 条）</div>
          <div class="st-bs-modal-desc"></div>
          <div class="st-bs-subpop-list"></div>
          <div class="st-bs-del-actions">
            ${inGroup.length ? `<button type="button" class="st-bs-btn" data-sub="out">移出分组（${inGroup.length}）</button>` : ''}
            <button type="button" class="st-bs-btn st-bs-btn-danger" data-sub="yes">移出记录表</button>
            <button type="button" class="st-bs-btn" data-sub="no">取消</button>
          </div>`;
        box.querySelector('.st-bs-modal-desc').textContent = inGroup.length
          ? `「移出记录表」会把以下条目从记录表删掉（不影响预设里的条目）；只想让分组里的 ${inGroup.length} 条回到「未分组」，点「移出分组」。`
          : '「移出记录表」会把以下条目从记录表删掉（不影响预设里的条目）。';
        const ul = box.querySelector('.st-bs-subpop-list');
        pick.forEach((n) => {
          const item = document.createElement('div');
          item.className = 'st-bs-sel-item';
          item.innerHTML = '<span class="st-bs-sel-name"></span><small style="opacity:.6;flex-shrink:0;"></small>';
          item.querySelector('span').textContent = recLabel(n);
          const gid = groupIdOf(n);
          item.querySelector('small').textContent = gid ? gName.get(gid) || '' : '';
          ul.appendChild(item);
        });
        box.querySelector('[data-sub="no"]').onclick = closeSub;
        box.querySelector('[data-sub="out"]')?.addEventListener('click', () => {
          moveRecordsToGroup(inGroup, null);
          inGroup.forEach((n) => ui.selected.delete(n));
          closeSub(); renderList();
          notify('success', `已把 ${inGroup.length} 条移出分组`);
        });
        box.querySelector('[data-sub="yes"]').onclick = () => {
          const all = getRecords(), rg = getRecordGroupStore();
          pick.forEach((n) => { delete all[n]; delete rg.of[n]; ui.selected.delete(n); });
          const s = recBucket();
          if (Array.isArray(s.recordOrder)) {
            const delSet = new Set(pick);
            s.recordOrder = s.recordOrder.filter((n) => !delSet.has(n));
          }
          saveRecords();
          closeSub(); renderList();
          notify('success', `已从记录表删除 ${pick.length} 条记录`);
        };
      });
    };

    const onAct = (act) => {
      if (act === 'all') {
        if (!targetNames.length) return notify('info', '没有可以选的条目');
        const allSel = targetNames.every((n) => ui.selected.has(n));
        targetNames.forEach((n) => (allSel ? ui.selected.delete(n) : ui.selected.add(n)));
        renderList();
      } else if (act === 'range') {
        const pickedIdx = shownNames.map((n, i) => (ui.selected.has(n) ? i : -1)).filter((i) => i >= 0);
        if (!ui.rangeMode && pickedIdx.length >= 2) {
          const slice = shownNames.slice(pickedIdx[0], pickedIdx[pickedIdx.length - 1] + 1);
          slice.forEach((n) => ui.selected.add(n));
          notify('success', `已区间选中 ${slice.length} 条`);
          renderList();
          return;
        }
        ui.rangeMode = !ui.rangeMode;
        if (ui.rangeMode) {
          ui.rangeAnchor = pickedIdx.length === 1 ? shownNames[pickedIdx[0]] : null;
          notify('info', ui.rangeAnchor ? '区间选择：请再点另一端条目' : '区间选择：请依次点开头和结尾条目');
        } else {
          ui.rangeAnchor = null;
        }
        renderCount();
      } else if (act === 'rscheme') {
        showRecordSchemePopup(bd, { mode, ui, isExisting, onDone: renderList });
        bd.querySelector(':scope > .st-bs-subpop')?.classList.add('st-bs-subpop-solo');
      } else if (act === 'group' && manage) {
        showGroupPicker();
      } else if (act === 'del' && manage) {
        showDeletePopup();
      }
    };

    const renderList = () => {
      pruneRecordGroups();
      const all = getOrderedRecords();
      card.querySelector('.st-bs-modal-title').textContent = mode === 'insert' ? `从记录表插入（${all.length}）` : `${world ? '世界书记录表' : '记录表'}（${all.length}）`;
      const q = ui.query.trim(), ql = q.toLowerCase();
      const shown = q ? all.filter((r) => recTitle(r).toLowerCase().includes(ql) || recContent(r).toLowerCase().includes(ql)) : all;
      const groups = getRecordGroupList();
      const byGroup = new Map(groups.map((g) => [g.id, []]));
      const loose = [];
      const gone = []; // 自动存底、没分组、条目已从来源预设删掉的，放到最底下
      shown.forEach((r) => {
        const gid = groupIdOf(r.name);
        if (gid && byGroup.has(gid)) byGroup.get(gid).push(r);
        else (r.kind === 'auto' && r.gone ? gone : loose).push(r);
      });

      const expandedSel = [], looseSel = [], dupSel = [];
      // 重名组（世界书存底时名字撞了、内容又不同）排在「未分组」下面
      const normalGroups = groups.filter((g) => !g.dup), dupGroups = groups.filter((g) => g.dup);
      let headers = 0;
      canFold = false;
      list.innerHTML = '';

      const drawGroup = (g) => {
        const members = byGroup.get(g.id);
        if (q && !members.length) return;
        headers++;
        const sel = g.dup ? dupSel : expandedSel;
        const folded = isFolded(g.id);
        const block = document.createElement('div');
        block.className = 'st-bs-rg' + (folded ? ' folded' : '') + (g.dup ? ' st-bs-rg-dup' : '');
        block.dataset.dragKey = g.id;
        block.dataset.gid = g.id;
        block.innerHTML = `
          <div class="st-bs-rg-head">
            ${manage && !q && !g.dup ? '<span class="st-bs-drag-handle" title="按住拖动分组排序"><i class="fa-solid fa-bars"></i></span>' : ''}
            <i class="fa-solid fa-chevron-${folded ? 'right' : 'down'} st-bs-rg-caret"></i>
            <span class="st-bs-rg-name"></span>
            <span class="st-bs-rg-count">（${members.length}）</span>
            ${manage ? `<button type="button" class="st-bs-rg-btn" data-rg="rename" title="重命名分组">${PENCIL_SVG}</button>
            <button type="button" class="st-bs-rg-btn danger" data-rg="ungroup" title="解除分组（不删除条目）"><i class="fa-solid fa-xmark"></i></button>` : ''}
          </div>`;
        block.querySelector('.st-bs-rg-name').textContent = g.name;
        block.querySelector('.st-bs-rg-head').addEventListener('click', (e) => {
          if (e.target.closest('[data-rg], .st-bs-drag-handle')) return;
          toggleFold(g.id);
        });
        block.querySelector('[data-rg="rename"]')?.addEventListener('click', (e) => { e.stopPropagation(); renameGroupPopup(g); });
        block.querySelector('[data-rg="ungroup"]')?.addEventListener('click', (e) => { e.stopPropagation(); ungroupPopup(g); });
        if (!folded) {
          canFold = true;
          const body = document.createElement('div');
          body.className = 'st-bs-rg-body';
          if (!members.length) body.innerHTML = `<div class="st-bs-rg-empty">（空）${manage ? '选中条目后点左边的 ➕ 放进来' : ''}</div>`;
          if (g.dup && members.length) body.innerHTML = '<div class="st-bs-rg-dup-tip">以下条目名字重复，建议到世界书里改个标题，再存底一次来区分。</div>';
          members.forEach((r) => {
            body.appendChild(makeCard(r, q));
            if (!isExisting(r)) sel.push(r.name);
          });
          block.appendChild(body);
          if (!q) bindHandleDrag(body, '.st-bs-record-card', onCardReorder, list);
        }
        list.appendChild(block);
      };

      normalGroups.forEach(drawGroup);
      const dupShown = dupGroups.some((g) => !q || byGroup.get(g.id).length);

      if (loose.length) {
        const block = document.createElement('div');
        block.className = 'st-bs-rg-none';
        if (headers || dupShown || gone.length) block.innerHTML = `<div class="st-bs-rg-none-head">未分组（${loose.length}）</div>`;
        const body = document.createElement('div');
        body.className = 'st-bs-rg-none-body';
        loose.forEach((r) => {
          body.appendChild(makeCard(r, q));
          if (!isExisting(r)) looseSel.push(r.name);
        });
        block.appendChild(body);
        if (!q) bindHandleDrag(body, '.st-bs-record-card', onCardReorder, list);
        list.appendChild(block);
      }

      dupGroups.forEach(drawGroup);

      if (gone.length) {
        const block = document.createElement('div');
        block.className = 'st-bs-rg-none st-bs-rg-gone';
        block.innerHTML = `<div class="st-bs-rg-none-head st-bs-rg-gone-head"><span>预设里已删除（${gone.length}）</span>${manage ? '<button type="button" class="st-bs-rg-gone-del">全部删除</button>' : ''}</div>`;
        const body = document.createElement('div');
        body.className = 'st-bs-rg-none-body';
        gone.forEach((r) => {
          body.appendChild(makeCard(r, q, true));
          if (!isExisting(r)) looseSel.push(r.name);
        });
        block.appendChild(body);
        block.querySelector('.st-bs-rg-gone-del')?.addEventListener('click', () => showDeletePopup(gone.map((r) => r.name)));
        list.appendChild(block);
      }

      if (q && !shown.length) list.innerHTML = '<div class="st-bs-record-empty">没有找到匹配的条目。</div>';
      else if (!all.length) list.insertAdjacentHTML('beforeend', '<div class="st-bs-record-empty">还没有记录。在批量编辑里勾选条目，点悬浮条上的「存底」即可记录。</div>');

      fitRecordNames(list, q);
      shownNames = [...expandedSel, ...looseSel, ...dupSel];
      targetNames = expandedSel.length || dupSel.length ? [...expandedSel, ...dupSel] : looseSel;
      renderCount();
    };

    const renderSearch = () => {
      searchRow.style.display = ui.searchOpen ? '' : 'none';
      card.querySelector('[data-act="search"]').classList.toggle('active', ui.searchOpen);
      hlBtn.innerHTML = isHighlightOn() ? '<i class="fa-solid fa-eye"></i>' : EYE_CLOSED_SVG;
      card.querySelector('[data-act="clear"]').style.visibility = ui.query ? 'visible' : 'hidden';
    };

    input.value = ui.query;
    input.addEventListener('input', () => { ui.query = input.value; ui.searchFold.clear(); renderSearch(); renderList(); });
    card.querySelector('[data-act="clear"]').onclick = () => { ui.query = ''; input.value = ''; ui.searchFold.clear(); renderSearch(); renderList(); input.focus(); };
    hlBtn.onclick = () => { setHighlight(!isHighlightOn()); renderSearch(); renderList(); };
    card.querySelector('[data-act="search"]').onclick = () => {
      ui.searchOpen = !ui.searchOpen;
      if (!ui.searchOpen) { ui.query = ''; input.value = ''; ui.searchFold.clear(); renderList(); }
      renderSearch();
      if (ui.searchOpen) setTimeout(() => input.focus(), 30);
    };
    card.querySelector('[data-act="sel"]').onclick = () => showSelectedPopup();

    if (manage) {
      card.querySelector('[data-act="merge"]')?.addEventListener('click', () => showMergePicker());
      card.querySelector('[data-act="place"]').onclick = () => (world ? placeRecordsIntoWorld() : placeSelectedIntoCurrent());
      card.querySelector('[data-act="export"]').onclick = () => exportRecords(Array.from(ui.selected));
      card.querySelector('[data-act="import"]').onclick = () => importRecords(() => reopen());
      card.querySelector('[data-act="close"]').onclick = () => { resetUi(ui); closeModal(); };
    } else {
      card.querySelector('[data-act="close"]').onclick = () => { resetUi(ui); closeModal(); };
      card.querySelector('[data-act="insert"]').onclick = async () => {
        pruneSelection();
        const names = Array.from(ui.selected);
        if (!names.length) return notify('warning', '请先选择要插入的条目');
        closeModal();
        const all = getRecords();
        const items = names.map((n) => all[n]).filter(Boolean).map((r) => ({ record: r, name: r.name, enabled: r.enabled !== false }));
        const ids = await insertBelow(targetId, items);
        resetUi(ui);
        refreshPresetUi();
        notify('success', `已插入 ${ids.length} 条，确认无误后记得点「保存预设」`);
      };
    }
    bd.onclick = (e) => { if (e.target === bd) { resetUi(ui); closeModal(); } };

    recDockCtx = { manage, ui, onAct, foldMiddle, getTarget: () => targetNames, canFold: () => canFold };
    renderSearch(); renderList();
    bd.classList.add('open');
  }

  /* ---------- 内容预览的字号 / 行间距（齿轮菜单）：几个预览共用同一份设置，在哪调都一样 ---------- */
  const PV_TEXT = {
    fs: { key: 'previewFs', label: '字号', min: 11, max: 22, step: 1, def: 13, digits: 0 },
    lh: { key: 'previewLh', label: '行间距', min: 1, max: 2.5, step: 0.1, def: 1.5, digits: 2 },
  };

  function getPvText(k) {
    const o = PV_TEXT[k], v = Number(getRawStore().ui?.[o.key]);
    return Number.isFinite(v) && v > 0 ? Math.min(o.max, Math.max(o.min, v)) : o.def;
  }

  function applyPvText(el) {
    el.style.fontSize = `${getPvText('fs')}px`;
    el.style.lineHeight = String(getPvText('lh'));
  }

  // gear：齿轮按钮；anchor：菜单出现在它下面；content：要调的内容框
  function mountPvSettings(gear, anchor, content) {
    const panel = document.createElement('div');
    panel.className = 'st-bs-pv-set';
    panel.innerHTML = Object.entries(PV_TEXT).map(([k, o]) => `
      <div class="st-bs-pv-row" data-k="${k}">
        <span class="st-bs-pv-name">${o.label}</span>
        <input type="range" class="st-bs-pv-range" min="${o.min}" max="${o.max}" step="${o.step}">
        <input type="text" class="st-bs-pv-num" inputmode="decimal" enterkeyhint="done" autocomplete="off">
      </div>`).join('');
    anchor.after(panel);
    panel.querySelectorAll('.st-bs-pv-row').forEach((row) => {
      const k = row.dataset.k, o = PV_TEXT[k];
      const range = row.querySelector('.st-bs-pv-range'), num = row.querySelector('.st-bs-pv-num');
      const fmt = (v) => String(Number(v.toFixed(o.digits)));
      const show = () => { const v = getPvText(k); range.value = String(v); num.value = fmt(v); };
      const save = (v) => {
        const s = getRawStore();
        s.ui ||= {};
        s.ui[o.key] = Number(Math.min(o.max, Math.max(o.min, v)).toFixed(o.digits));
        saveRecords();
        applyPvText(content);
      };
      const typed = () => {
        const t = num.value.trim().replace(/[,，。]/g, '.');
        return t === '' ? NaN : Number(t);
      };
      range.addEventListener('input', () => { save(Number(range.value)); num.value = fmt(getPvText(k)); });
      // 边打边生效（在范围内才生效）；打完收起键盘时超出范围的自动拉回最近的值
      num.addEventListener('input', () => {
        const v = typed();
        if (Number.isFinite(v) && v >= o.min && v <= o.max) { save(v); range.value = String(getPvText(k)); }
      });
      num.addEventListener('change', () => { const v = typed(); if (Number.isFinite(v)) save(v); show(); });
      num.addEventListener('keydown', (e) => { if (e.key === 'Enter') num.blur(); });
      show();
    });
    gear.addEventListener('click', () => {
      const open = panel.classList.toggle('is-open');
      gear.classList.toggle('active', open);
    });
    applyPvText(content);
  }

  // 开头是「（【这类全角符号时，符号左边自带一块空白；往左挪掉这块空白，让它的笔画和上面的字对齐
  function hangOpenPunct(el) {
    el.style.marginLeft = '';
    const ch = (el.textContent || '').charAt(0);
    if (!/[「『（【〔〖《〈“‘]/.test(ch)) return;
    try {
      const cs = getComputedStyle(el);
      const ctx = (hangOpenPunct.ctx ||= document.createElement('canvas').getContext('2d'));
      ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      const inkLeft = -ctx.measureText(ch).actualBoundingBoxLeft;
      if (Number.isFinite(inkLeft) && inkLeft > 0) el.style.marginLeft = `${-inkLeft}px`;
    } catch { /* 量不出来就不挪 */ }
  }

  /* ---------- 内容预览的「文A」英译中：只翻英文，中文原样；只改显示，不写回预设 / 世界书 ---------- */
  const PV_TR_CACHE = new Map();
  const PV_TR_LIMIT = { google: 4500, lingva: 4500, libre: 4500, deepl: 4500, deeplx: 1400, bing: 900 };
  const PV_HAN = /[\u3400-\u9fff\uf900-\ufaff]/;
  const PV_KEEP = /\{\{[\s\S]*?\}\}|<[^<>\n]*>|https?:\/\/\S+|`[^`\n]*`/g; // 宏、标签、网址、代码不翻
  const PV_RUN = /[A-Za-z][A-Za-z0-9'’-]*(?:[ \t,.:;!?()/&+"]+[A-Za-z0-9][A-Za-z0-9'’-]*)*/g;

  // 用 SillyTavern「翻译」扩展里选的服务；不支持的服务改用 Google
  async function pvTranslateRequest(text) {
    const set = getCtx().extensionSettings?.translate || {};
    const provider = hasOwn(PV_TR_LIMIT, set.provider) ? set.provider : 'google';
    const ctx = getCtx();
    const res = await fetch(`/api/translate/${provider}`, {
      method: 'POST',
      headers: typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : { 'Content-Type': 'application/json' },
      body: JSON.stringify(provider === 'deepl' ? { text, lang: 'zh-CN', endpoint: set.deepl_endpoint || 'free' } : { text, lang: 'zh-CN' }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.text()).replace(/\r\n/g, '\n');
  }

  async function pvTranslateSegs(segs) {
    const set = getCtx().extensionSettings?.translate || {};
    const limit = PV_TR_LIMIT[set.provider] || PV_TR_LIMIT.google;
    const one = async (s) => {
      if (s.length <= limit) return (await pvTranslateRequest(s)).trim();
      const parts = (s.match(/[^.!?;]+(?:[.!?;]+|$)\s*/g) || [s]).map((x) => x.trim()).filter(Boolean);
      let out = '', buf = '';
      for (const p of parts) {
        if (buf && buf.length + p.length + 1 > limit) { out += (await pvTranslateRequest(buf)).trim(); buf = ''; }
        buf = buf ? `${buf} ${p}` : p;
      }
      if (buf) out += (await pvTranslateRequest(buf)).trim();
      return out;
    };
    const out = new Array(segs.length);
    let batch = [], size = 0;
    const flush = async () => {
      if (!batch.length) return;
      const idx = batch;
      batch = []; size = 0;
      const lines = (await pvTranslateRequest(idx.map((i) => segs[i]).join('\n'))).split('\n');
      if (lines.length === idx.length) idx.forEach((i, n) => { out[i] = lines[n].trim(); });
      else for (const i of idx) out[i] = await one(segs[i]); // 行数对不上就逐条翻
    };
    for (let i = 0; i < segs.length; i++) {
      if (segs[i].length > limit) { await flush(); out[i] = await one(segs[i]); continue; }
      if (size + segs[i].length + 1 > limit) await flush();
      batch.push(i);
      size += segs[i].length + 1;
    }
    await flush();
    return out;
  }

  // 拆出要翻的英文片段：segs 是要翻的，plan 记着怎么拼回去
  function pvTranslatePlan(text) {
    const segs = [];
    const plan = text.split('\n').map((line) => {
      const parts = [];
      if (!/[A-Za-z]/.test(line)) return [line];
      const hanLine = PV_HAN.test(line);
      const addText = (piece) => {
        if (!/[A-Za-z]/.test(piece)) { parts.push(piece); return; }
        if (!hanLine) { // 整行英文：整句翻，保留上下文
          const m = piece.match(/^(\s*)([\s\S]*?)(\s*)$/);
          parts.push(m[1], { i: segs.push(m[2]) - 1 }, m[3]);
          return;
        }
        let p = 0; // 中英混在一行：只挑英文片段翻，太短的缩写（POV、AI）不翻
        for (const r of piece.matchAll(PV_RUN)) {
          const run = r[0], words = run.match(/[A-Za-z]{2,}/g) || [];
          if (!(words.length >= 2 || (words.length === 1 && run.length >= 4 && run !== run.toUpperCase()))) continue;
          parts.push(piece.slice(p, r.index), { i: segs.push(run) - 1, mixed: true });
          p = r.index + run.length;
        }
        parts.push(piece.slice(p));
      };
      let last = 0;
      for (const k of line.matchAll(PV_KEEP)) {
        addText(line.slice(last, k.index));
        parts.push(k[0]);
        last = k.index + k[0].length;
      }
      addText(line.slice(last));
      return parts;
    });
    return { segs, plan };
  }

  async function pvTranslateMixed(text) {
    if (PV_TR_CACHE.has(text)) return PV_TR_CACHE.get(text);
    const { segs, plan } = pvTranslatePlan(text);
    if (!segs.length) return text;
    const tr = await pvTranslateSegs(segs);
    const result = plan.map((parts) => {
      const strs = parts.map((x) => (typeof x === 'string' ? x : tr[x.i] || segs[x.i]));
      // 混合行里译成中文的片段，去掉它和两边中文之间多出来的空格
      parts.forEach((x, n) => {
        if (typeof x === 'string' || !x.mixed) return;
        const t = strs[n];
        if (n > 0 && PV_HAN.test(t.charAt(0)) && / $/.test(strs[n - 1]) && PV_HAN.test(strs[n - 1].slice(-2, -1))) strs[n - 1] = strs[n - 1].slice(0, -1);
        if (n < strs.length - 1 && PV_HAN.test(t.slice(-1)) && /^ /.test(strs[n + 1]) && PV_HAN.test(strs[n + 1].charAt(1))) strs[n + 1] = strs[n + 1].slice(1);
      });
      return strs.join('');
    }).join('\n');
    PV_TR_CACHE.set(text, result);
    return result;
  }

  // btn：「文A」按钮；content：内容框；raw：原文。没有要翻的英文就不显示按钮
  function mountPvTranslate(btn, content, raw) {
    if (!btn) return;
    const text = String(raw || '');
    if (!pvTranslatePlan(text).segs.length) { btn.remove(); return; }
    let on = false, busy = false, origHtml = '';
    btn.addEventListener('click', async () => {
      if (busy) return;
      if (on) {
        content.innerHTML = origHtml;
        on = false;
        btn.classList.remove('is-on');
        return;
      }
      busy = true;
      btn.classList.add('is-busy');
      try {
        const out = await pvTranslateMixed(text);
        if (!btn.isConnected) return;
        origHtml = content.innerHTML;
        content.textContent = out;
        on = true;
        btn.classList.add('is-on');
      } catch (err) {
        console.warn('[批量编辑与开关方案助手] 翻译失败', err);
      } finally {
        busy = false;
        btn.classList.remove('is-busy');
      }
    });
  }

  // 预览：① 上一条名字 ② 可滚动内容 ③ 下一条名字
  function showRecordPreview(name, q = '', back = () => showRecordsModal()) {
    const r = getRecords()[name];
    if (!r) return back();
    if (r.entry) return showWorldRecordPreview(r, q, back);
    const p = r.prompt || {};
    const posText = Number(p.injection_position) === 1 ? `聊天中 · 深度 ${p.injection_depth ?? 4} · 顺序 ${p.injection_order ?? 100}` : '相对位置';
    const nbText = (nb, legacy) => nb?.name ? `${nb.rainbow ? `${nb.name} 🌈` : nb.name}${nb.occ > 1 ? `（第 ${nb.occ} 个同名）` : ''}` : (legacy || '（没有记录，重新存底后会有）');
    const bd = ensureModal(), card = bd.querySelector('.st-bs-modal-card');
    card.innerHTML = `
      <div class="st-bs-modal-title"></div>
      <div class="st-bs-modal-desc"></div>
      <div class="st-bs-preview-label">上一条</div>
      <div class="st-bs-preview-box st-bs-preview-nb"></div>
      <div class="st-bs-pv-labelrow"><div class="st-bs-preview-label">内容</div><div class="st-bs-pv-tools"><button type="button" class="st-bs-sd-exp-btn st-bs-pv-tr" title="英译中"><i class="fa-solid fa-language"></i></button><button type="button" class="st-bs-sd-exp-btn st-bs-pv-gear" title="字号 / 行间距">${TEXT_SIZE_SVG}</button></div></div>
      <div class="st-bs-preview-box st-bs-preview-content"></div>
      <div class="st-bs-preview-label">下一条</div>
      <div class="st-bs-preview-box st-bs-preview-nb"></div>
      <div class="st-bs-modal-actions"><button type="button" class="st-bs-btn" data-act="back">返回</button></div>`;
    card.querySelector('.st-bs-modal-title').textContent = recTitle(r);
    card.querySelector('.st-bs-modal-desc').textContent = `${recordMetaText(r)} · 角色 ${p.role || 'system'} · ${posText} · 存底时${r.enabled !== false ? '开' : '关'}`;
    const nbs = card.querySelectorAll('.st-bs-preview-nb');
    nbs[0].textContent = nbText(r.prev, r.prevName);
    nbs[1].textContent = nbText(r.next, '');
    const box = card.querySelector('.st-bs-preview-content');
    box.innerHTML = markHtml(p.content || '', q) || '<span style="opacity:.6">（空）</span>';
    mountPvSettings(card.querySelector('.st-bs-pv-gear'), card.querySelector('.st-bs-pv-labelrow'), box);
    mountPvTranslate(card.querySelector('.st-bs-pv-tr'), box, p.content || '');
    card.querySelector('[data-act="back"]').onclick = back;
    bd.onclick = (e) => { if (e.target === bd) back(); };
    bd.classList.add('open');
    const first = box.querySelector('mark.st-bs-hl');
    if (first) setTimeout(() => { box.scrollTop = Math.max(0, first.offsetTop - box.clientHeight / 3); }, 30);
  }

  /* ---------- 放进当前预设 / 版本升级融合（共用同一套摆放逻辑） ---------- */
  // 去掉版本号、括号和符号，用来猜「同一个预设的不同版本」
  const baseName = (n) => String(n || '').toLowerCase().replace(/v?\d+(\.\d+)+/g, '').replace(/[\s\-_.·()（）【】\[\]]/g, '');

  function getStoredPreset(name) {
    const idx = openaiMod?.openai_setting_names?.[name];
    return idx !== undefined ? openaiMod?.openai_settings?.[idx] : null;
  }

  function findOldOrder(old, charId) {
    const lists = Array.isArray(old?.prompt_order) ? old.prompt_order : [];
    return (lists.find((x) => String(x.character_id) === String(charId)) || lists.find((x) => x.character_id === 100001) || lists[0])?.order || [];
  }

  // 记录在某个预设里对应的条目 ID：融合/插入时记下的 → 最初存底的那条 → 名字(去🌈)和内容都相同的
  function findRecordEntryId(r, prompts, merged) {
    const ids = new Set(prompts.map((p) => p.identifier));
    if (merged?.[r.name] && ids.has(merged[r.name])) return merged[r.name];
    if (r.srcId && ids.has(r.srcId)) return r.srcId;
    const content = r.prompt?.content || '';
    return prompts.find((p) => stripRainbow(p.name) === r.name && (p.content || '') === content)?.identifier || null;
  }

  const recordsContainedIn = (presetObj) => {
    const prompts = presetObj?.prompts || [], merged = presetObj?.extensions?.stBulkSchemeHelper?.merged || {};
    return Object.values(getRecords('preset')).filter((r) => r?.name && findRecordEntryId(r, prompts, merged));
  };

  // 融合前用旧预设里的最新版本更新记录（内容、开关、上下邻居、来自哪里）
  function refreshRecordsFrom(presetObj, presetName, recs, charId) {
    const prompts = presetObj?.prompts || [], merged = presetObj?.extensions?.stBulkSchemeHelper?.merged || {};
    const byId = new Map(prompts.map((p) => [p.identifier, p]));
    const order = findOldOrder(presetObj, charId);
    const g = presetObj?.extensions?.baibaiToolkit?.presetPromptGroups;
    let n = 0;
    recs.forEach((r) => {
      const id = findRecordEntryId(r, prompts, merged);
      if (!id) return;
      const prompt = structuredClone(byId.get(id));
      delete prompt.identifier;
      const idx = order.findIndex((o) => o.identifier === id);
      const gid = g?.prompts?.[id]?.groupId;
      Object.assign(r, {
        prompt, srcId: id, sourcePreset: presetName,
        enabled: idx >= 0 ? order[idx].enabled !== false : r.enabled,
        prev: idx >= 0 ? neighborAt(order, byId, idx - 1) : r.prev,
        next: idx >= 0 ? neighborAt(order, byId, idx + 1) : r.next,
        groupName: gid ? (g.groups || []).find((x) => x.id === gid)?.name || r.groupName : r.groupName,
        savedAt: Date.now(),
      });
      r.prevName = r.prev?.name || '';
      n++;
    });
    if (n) saveRecords();
    return n;
  }

  // 共用：插入 🌈 副本，再按上下邻居连锁放置孤儿；返回摆放结果
  async function placeIntoCurrent(rainbowItems, orphanItems, existingRainbow) {
    const pm = getPM(), order = getPresetOrder(), ext = getHelperExt();
    const rainbowOf = new Map(existingRainbow);
    const added = [], rainbowReport = [], placedReport = [], failed = [];
    for (const it of rainbowItems) {
      const [id] = await insertBelow(it.targetId, [{ record: it.record, name: `${it.record.name}${RAINBOW}`, enabled: it.enabled }], { keepExpanded: true });
      if (id) {
        rainbowOf.set(it.record.name, id); added.push({ id, oldId: it.oldId });
        rainbowReport.push(`${it.record.name}${RAINBOW} → 「${it.record.name}」下面${it.enabled ? '（开）' : '（关）'}`);
      } else failed.push(it.record.name);
    }
    const placed = new Map();
    Object.entries(ext.merged || {}).forEach(([n, id]) => { if (order.some((o) => o.identifier === id)) placed.set(n, id); });
    const inserted = new Set(ext.insertedIds || []);
    const authorId = (name, occ) => {
      const hits = order.filter((o) => !inserted.has(o.identifier) && normName(pm.getPromptById(o.identifier)?.name) === name);
      return (hits[occ - 1] || hits[0])?.identifier || null;
    };
    const pending = orphanItems.slice();
    const ctx = { placed, rainbowOf, pending: new Set(pending.map((x) => x.record.name)), authorId };
    let progress = true;
    while (pending.length && progress) {
      progress = false;
      for (const it of pending.slice()) {
        const pa = resolveAnchor(it.prev, 'prev', ctx);
        const na = pa ? null : resolveAnchor(it.next, 'next', ctx);
        if (!pa && !na) continue;
        const item = { record: it.record, name: it.record.name, enabled: it.enabled };
        const id = pa ? (await insertBelow(pa, [item], { keepExpanded: true }))[0] : await insertAbove(na, item, { keepExpanded: true });
        if (!id) continue;
        placed.set(it.record.name, id); ctx.pending.delete(it.record.name);
        pending.splice(pending.indexOf(it), 1);
        added.push({ id, oldId: it.oldId });
        placedReport.push(`${it.record.name} → 「${stripRainbow(pm.getPromptById(pa || na)?.name)}」${pa ? '下面' : '上面'}${it.enabled ? '（开）' : '（关）'}`);
        progress = true;
      }
    }
    collapseExpandedByUs();
    return { added, rainbowReport, placedReport, failed, left: pending.map((x) => x.record.name) };
  }

  /* ----- ① 放进当前预设：只用已选记录，不需要出处 ----- */
  async function placeSelectedIntoCurrent() {
    const names = Array.from(recUi.selected).filter((n) => hasOwn(getRecords('preset'), n));
    if (!names.length) return notify('warning', '请先选择要放进来的记录（点卡片，或点「全选」）');
    if (!isPresetDataReady()) return notify('warning', '预设还在加载，请稍后再试');
    const pm = getPM(), order = getPresetOrder(), ext = getHelperExt();
    if (!pm || !Array.isArray(order) || !ext) return notify('error', '无法读取当前预设');
    const cur = getPresetName();
    const ok = await showConfirm({
      title: '放进当前预设',
      desc: `把已选的 ${names.length} 条记录放进「${cur}」：有同名条目的插到它下面并加 🌈，没有的按原来的上下邻居找位置，找不到的会列出来。不会自动保存，检查无误后请点「保存预设」。`,
      okText: '开始',
    });
    if (!ok) return showRecordsModal();
    closeModal();

    const records = names.map((n) => getRecords('preset')[n]);
    const prompts = pm.serviceSettings.prompts;
    const inserted = new Set(ext.insertedIds || []);
    const idSet = new Set(order.map((o) => o.identifier));
    const existingRainbow = rainbowMap(order, (id) => pm.getPromptById(id)?.name);
    const authorIdByName = authorNameMap(order.filter((o) => !inserted.has(o.identifier)), (id) => pm.getPromptById(id)?.name);

    const rainbowItems = [], orphanItems = [], skipped = [];
    records.forEach((r) => {
      const mid = ext.merged?.[r.name];
      if ((mid && idSet.has(mid)) || existingRainbow.has(r.name) || findRecordEntryId(r, prompts, null)) { skipped.push(r.name); return; }
      const enabled = r.enabled !== false;
      const target = authorIdByName.get(r.name);
      if (target) {
        if (enabled) { const oe = order.find((o) => o.identifier === target); if (oe) oe.enabled = false; }
        rainbowItems.push({ targetId: target, record: r, enabled });
      } else {
        orphanItems.push({ record: r, enabled, prev: r.prev || (r.prevName ? { name: r.prevName, occ: 1 } : null), next: r.next || null });
      }
    });

    try {
      const res = await placeIntoCurrent(rainbowItems, orphanItems, existingRainbow);
      refreshPresetUi();
      showPlaceReport({
        title: '放进当前预设',
        intro: `把 ${names.length} 条记录放进「${cur}」：`,
        lines: [],
        res,
        notMergedExtra: skipped.map((n) => `${n} —— 当前预设里已经有了，跳过`),
      });
    } catch (err) {
      console.error('[批量编辑与开关方案助手] 放进当前预设异常:', err);
      collapseExpandedByUs(); refreshPresetUi();
      notify('error', '中途出错，已停止。请先不要保存预设，切换一次预设即可放弃这次改动。');
    }
  }

  /* ----- ② 版本升级融合：需要旧预设（开关/方案/正则/分组供电在它里面） ----- */
  function showMergePicker() {
    const cur = getPresetName();
    if (!cur || !isPresetDataReady()) return notify('warning', '预设还在加载，请稍后再试');
    const names = Object.keys(openaiMod?.openai_setting_names || {}).filter((n) => n !== cur);
    const contained = new Map(names.map((n) => [n, recordsContainedIn(getStoredPreset(n))]));
    const curBase = baseName(cur);
    names.sort((a, b) => (Number(baseName(b) === curBase) - Number(baseName(a) === curBase)) || (contained.get(b).length - contained.get(a).length) || a.localeCompare(b));
    const selNames = Array.from(recUi.selected).filter((n) => hasOwn(getRecords('preset'), n));

    const bd = ensureModal(), card = bd.querySelector('.st-bs-modal-card');
    card.innerHTML = `
      <div class="st-bs-modal-title">版本升级融合：选择旧版本</div>
      <div class="st-bs-modal-desc"></div>
      <div class="st-bs-scheme-list st-bs-record-list"></div>
      <div class="st-bs-modal-actions"><button type="button" class="st-bs-btn" data-act="back">返回</button></div>`;
    card.querySelector('.st-bs-modal-desc').textContent = selNames.length
      ? `把旧版本的开关、方案、正则和分组供电搬到当前预设「${cur}」，并融合已选的 ${selNames.length} 条记录。`
      : `把旧版本的开关、方案、正则和分组供电搬到当前预设「${cur}」。没有选记录，默认融合旧版本里包含的记录。`;
    const list = card.querySelector('.st-bs-record-list');
    names.forEach((n) => {
      const c = contained.get(n).length, recommended = baseName(n) === curBase;
      const row = document.createElement('div');
      row.className = 'st-bs-record-row st-bs-record-pick';
      row.innerHTML = `<div class="st-bs-record-text"><div class="st-bs-record-name">${escapeHtml(n)}${recommended ? ' <span class="st-bs-tag">推荐</span>' : ''}</div><div class="st-bs-record-meta">${c ? `包含记录表里的 ${c} 条` : '不包含记录表里的条目'}</div></div>`;
      row.onclick = async () => {
        const old = getStoredPreset(n);
        const inOld = contained.get(n);
        const recs = selNames.length ? selNames.map((x) => getRecords('preset')[x]) : inOld;
        const refreshCount = recs.filter((r) => inOld.includes(r)).length;
        const ok = await showConfirm({
          title: '确认融合',
          desc: `把「${n}」的条目开关、开关方案、正则启用状态和分组供电搬到「${cur}」，并融合 ${recs.length} 条记录${refreshCount ? `（其中 ${refreshCount} 条会先用「${n}」里的最新内容更新）` : ''}：新版有同名的插入 🌈 副本，没有的按上下邻居自动放好。旧版本的开关以它最后一次保存时为准。融合不会自动保存，检查无误后请点「保存预设」。`,
          okText: '开始融合',
        });
        if (!ok) return showMergePicker();
        refreshRecordsFrom(old, n, recs.filter((r) => inOld.includes(r)), getPM()?.activeCharacter?.id);
        runMerge(n, recs);
      };
      list.appendChild(row);
    });
    if (!names.length) list.innerHTML = '<div class="st-bs-record-empty">没有其他预设。</div>';
    card.querySelector('[data-act="back"]').onclick = () => showRecordsModal();
    bd.onclick = (e) => { if (e.target === bd) showRecordsModal(); };
    bd.classList.add('open');
  }

  async function runMerge(oldName, recs) {
    const old = getStoredPreset(oldName), pm = getPM(), order = getPresetOrder();
    const settings = openaiMod?.oai_settings;
    if (!old || !pm || !Array.isArray(order) || !settings) return notify('error', '无法读取预设数据，融合已取消');
    closeModal();
    notify('info', '正在融合，请稍候…');
    const ext = getHelperExt();

    const plan = buildMergePlan({
      oldPrompts: old.prompts || [],
      oldOrder: findOldOrder(old, pm.activeCharacter?.id),
      oldExt: old.extensions || {},
      newPrompts: pm.serviceSettings.prompts,
      newOrder: order,
      newExt: settings.extensions,
      records: recs,
      insertedIds: ext.insertedIds,
      merged: ext.merged,
    });

    try {
      // 1. 开关
      order.forEach((o) => { if (plan.toggles.has(o.identifier)) o.enabled = plan.toggles.get(o.identifier); });

      // 2+3. 🌈 副本 + 按邻居连锁放置
      const res = await placeIntoCurrent(plan.rainbow, plan.orphans, plan.existingRainbow);

      // 4. 方案（与当前预设已有方案合并，同名以旧预设为准）
      if (Object.keys(plan.schemes).length) {
        res.added.forEach(({ id, oldId }) => {
          Object.entries(plan.schemeStatesOf(oldId)).forEach(([sname, on]) => { if (plan.schemes[sname]) plan.schemes[sname][id] = on; });
        });
        ext.schemes = { ...(ext.schemes || {}), ...plan.schemes };
        getRawStore().presetSchemes[getPresetName()] = structuredClone(ext.schemes);
        if (getPresetExtApi()) unsavedMergedPresets.add(getPresetName());
      }

      // 5. 正则启用状态
      let rxChanged = 0;
      if (plan.regexDisabled.size && Array.isArray(settings.extensions.regex_scripts)) {
        settings.extensions.regex_scripts.forEach((r) => {
          const k = r.id || r.scriptName;
          if (plan.regexDisabled.has(k)) { r.disabled = plan.regexDisabled.get(k); rxChanged++; }
        });
      }

      // 6. 分组供电（点 BaiBai 自己的开关）
      const groupC = applyGroupPower(plan.groupPower);

      refreshPresetUi();
      resetRecUi();
      showPlaceReport({
        title: '版本升级融合完成',
        intro: `从「${oldName}」融合到「${getPresetName()}」，共 ${recs.length} 条记录：`,
        lines: [
          `对上的条目 ${plan.stats.matched} 个，开关照旧；作者新加的 ${plan.stats.authorNew} 个已关闭`,
          `开关方案 ${Object.keys(plan.schemes).length} 个；正则启用状态改了 ${rxChanged} 条；分组供电切换 ${groupC} 个`,
        ],
        res,
        notMergedExtra: [
          ...plan.sameAsNew.map((n) => `${n} —— 和新版内容完全一样，没插副本（开关已照旧）`),
          ...plan.skipped.map((n) => `${n} —— 之前已经融合过，跳过`),
        ],
        lostOn: plan.lostOn,
      });
    } catch (err) {
      console.error('[批量编辑与开关方案助手] 融合异常:', err);
      collapseExpandedByUs();
      refreshPresetUi();
      notify('error', '融合中途出错，已停止。请先不要保存预设，切换一次预设即可放弃这次改动。');
    }
  }

  function showPlaceReport({ title, intro, lines, res, notMergedExtra = [], lostOn = [] }) {
    const bd = ensureModal(), card = bd.querySelector('.st-bs-modal-card');
    const li = (arr) => arr.map((x) => `<li>${escapeHtml(x)}</li>`).join('');
    const mergedList = [...res.rainbowReport, ...res.placedReport];
    const notMerged = [
      ...res.left.map((n) => `${n} —— 上下邻居在当前预设里都没有，找不到位置`),
      ...res.failed.map((n) => `${n} —— 插入失败`),
      ...notMergedExtra,
    ];
    card.innerHTML = `
      <div class="st-bs-modal-title">${escapeHtml(title)}</div>
      <div class="st-bs-record-report">
        <p>${escapeHtml(intro)}</p>
        ${lines.length ? `<ul>${li(lines)}</ul>` : ''}
        <p><b>✅ 已放进来 ${mergedList.length} 条：</b></p>
        ${mergedList.length ? `<ul>${li(mergedList)}</ul>` : '<p style="opacity:.6">（无）</p>'}
        <p><b>⚠️ 没有放进来 ${notMerged.length} 条：</b></p>
        ${notMerged.length ? `<ul>${li(notMerged)}</ul>` : '<p style="opacity:.6">（无，全部放进来了）</p>'}
        ${res.left.length ? '<p>找不到位置的，可以在目标条目的「⋯」菜单里点 ➕ 手动插入。</p>' : ''}
        ${lostOn.length ? `<p><b>你开着、但新版里找不到的作者条目 ${lostOn.length} 个</b>（作者可能删了或改了名，请自己找替代）：</p><ul>${li(lostOn)}</ul>` : ''}
        <p><b>还没有保存。</b>检查无误后，请点 SillyTavern 的「保存预设」。</p>
      </div>
      <div class="st-bs-modal-actions"><button type="button" class="st-bs-btn st-bs-btn-primary" data-act="ok">知道了</button></div>`;
    card.querySelector('[data-act="ok"]').onclick = closeModal;
    bd.onclick = null;
    bd.classList.add('open');
  }

  /* ---------- 世界书记录表（和预设记录表分开存，只拿世界书用得上的部分） ---------- */
  const WORLD_RECORDS_FILE_TYPE = 'st-bulk-scheme-helper-world-records';
  const WI_POS_TEXT = ['角色定义之前', '角色定义之后', '作者注释顶部', '作者注释底部', '@D 深度', '示例消息之前', '示例消息之后', '出口'];
  const worldLightText = (e) => (e?.constant ? '🔵 常驻' : (e?.vectorized ? '🔗 向量化' : '🟢 触发'));

  // 条目名字：有标题用标题；没有就用触发词（超过 3 个只取前 3 个，后面标「等 N 个」）
  function worldEntryName(e) {
    const title = String(e?.comment || '').trim();
    if (title) return title;
    const keys = (Array.isArray(e?.key) ? e.key : []).map((k) => String(k).trim()).filter(Boolean);
    if (!keys.length) return `（无标题 #${e?.uid ?? '?'}）`;
    return keys.length > 3 ? `${keys.slice(0, 3).join(', ')} 等${keys.length}个` : keys.join(', ');
  }

  function worldKeysText(e) {
    const main = (Array.isArray(e?.key) ? e.key : []).join(', ');
    const sec = (Array.isArray(e?.keysecondary) ? e.keysecondary : []).join(', ');
    return `主：${main || '（无）'}${sec ? ` ｜ 副：${sec}` : ''}`;
  }

  function worldInfoText(r) {
    const e = r.entry || {};
    const pos = Number.isInteger(Number(e.position)) ? Number(e.position) : 0;
    const posText = (WI_POS_TEXT[pos] || WI_POS_TEXT[0]) + (pos === 4 ? ` ${e.depth ?? 4}` : '');
    return [
      worldLightText(e),
      r.sourceBook ? `来自「${r.sourceBook}」` : '',
      `位置：${posText}`,
      `顺序 ${e.order ?? 100}`,
      `存底时${r.enabled !== false ? '开' : '关'}`,
    ].filter(Boolean).join(' · ');
  }

  // 存底：整条条目全部字段照存，只去掉原来的 uid
  function makeWorldRecord(e, book) {
    const entry = structuredClone(e);
    delete entry.uid;
    return {
      name: stripRainbow(worldEntryName(e)),
      entry,
      enabled: !e.disable,
      kind: 'manual',
      sourceBook: book,
      srcUid: e.uid,
      savedAt: Date.now(),
    };
  }

  // 世界书记录换键（条目在世界书里改了标题）：排序位置、记录方案跟过去；所在分组也跟过去，重名组除外
  function renameWorldRecordKey(oldKey, newKey) {
    const b = recBucket('world'), rg = getRecordGroupStore('world');
    if (Array.isArray(b.recordOrder)) b.recordOrder = b.recordOrder.map((n) => (n === oldKey ? newKey : n));
    Object.values(getRecordSchemes('world')).forEach((arr) => {
      if (Array.isArray(arr)) arr.forEach((n, i) => { if (n === oldKey) arr[i] = newKey; });
    });
    const gid = rg.of[oldKey];
    delete rg.of[oldKey];
    const g = gid && rg.list.find((x) => x?.id === gid);
    if (g && !g.dup) rg.of[newKey] = gid;
  }

  // 批量编辑悬浮条「存底」（世界书）：
  // ① 同一条（同一本书、同一个 uid）→ 更新；改过标题也跟着改名
  // ② 同名、内容一样 → 跳过
  // ③ 同名、内容不同、也不是同一条 → 两条都留，放进以条目名命名的重名组（排在最下面），不自动改名
  async function archiveWorldSelected() {
    pruneHiddenSelection('world');
    const ids = Array.from(state.world.selected);
    if (!ids.length) return notify('warning', '请先勾选要存底的条目');
    const book = getWorldName();
    if (!book) return notify('warning', '请先在上方选择一本世界书');
    const { load: loadWI } = wiApi();
    const data = loadWI ? await loadWI(book) : null;
    if (!data?.entries) return notify('error', '无法读取当前世界书');
    const records = getRecords('world'), rg = getRecordGroupStore('world');
    const added = [], updated = [], skipped = [], dups = [];
    const sameContent = (a, b) => String(a?.content ?? '') === String(b?.content ?? '');
    const uniqueKey = (name) => { let i = 2; while (hasOwn(records, `${name}#${i}`)) i++; return `${name}#${i}`; };
    const dupGroupFor = (name) => {
      let g = rg.list.find((x) => x?.dup && x.dupName === name);
      if (!g) { g = { id: newGroupId(), name, dup: true, dupName: name }; rg.list.push(g); }
      return g;
    };
    ids.forEach((u) => {
      const e = data.entries[u];
      if (!e) return;
      const rec = makeWorldRecord(e, book), name = rec.name;
      const all = Object.values(records).filter((r) => r?.entry);
      const mine = all.find((r) => r.sourceBook === book && String(r.srcUid) === String(e.uid));
      if (mine && recTitle(mine) === name) { // 同一条、名字没变：原地更新
        rec.name = mine.name;
        if (mine.title) rec.title = mine.title;
        records[mine.name] = rec;
        updated.push(name);
        return;
      }
      const others = all.filter((r) => r !== mine && recTitle(r) === name);
      if (others.some((r) => sameContent(r.entry, rec.entry))) { skipped.push(name); return; }
      let key = name;
      if (others.length || hasOwn(records, name)) { key = uniqueKey(name); rec.title = name; }
      rec.name = key;
      if (mine) { // 世界书里改了标题：旧名字的记录换成新名字
        delete records[mine.name];
        renameWorldRecordKey(mine.name, key);
        updated.push(`${recTitle(mine)} → ${name}`);
      }
      records[key] = rec;
      if (others.length) {
        const g = dupGroupFor(name);
        [...others.map((r) => r.name), key].forEach((k) => { rg.of[k] = g.id; });
        dups.push(name);
      } else if (!mine) added.push(name);
    });
    saveRecords();
    const parts = [];
    if (added.length) parts.push(`新存 ${added.length} 条`);
    if (updated.length) parts.push(`更新 ${updated.length} 条`);
    if (dups.length) parts.push(`重名 ${dups.length} 条（${Array.from(new Set(dups)).join('、')}）：和已有的同名条目内容不同，两条都留着，放在记录表最下面的重名分组里`);
    if (skipped.length) parts.push(`跳过 ${skipped.length} 条（${skipped.join('、')}）：记录表里已经有一模一样的`);
    notify(dups.length ? 'warning' : 'success', `世界书记录表：${parts.join('；') || '没有可存底的条目'}`);
  }

  // 在世界书里新建一条：优先用酒馆自己的 createWorldInfoEntry（找第一个没被占用的 uid，不会覆盖原有条目）
  function newWorldEntryIn(data) {
    if (typeof wiMod?.createWorldInfoEntry === 'function') return wiMod.createWorldInfoEntry(null, data) || null;
    let uid = 0;
    while (uid in data.entries) uid++;
    data.entries[uid] = { uid };
    return data.entries[uid];
  }

  // 放进当前世界书：没有同名的直接新加；有同名的加 🌈 副本（记录开着就把原条目关掉）；一模一样的跳过
  async function placeRecordsIntoWorld() {
    const all = getRecords('world');
    const names = getOrderedRecordNames('world').filter((n) => worldUi.selected.has(n));
    if (!names.length) return notify('warning', '请先选择要放进来的记录（点卡片，或点「全选」）');
    const book = getWorldName();
    if (!book) return notify('warning', '请先在上方选择一本世界书');
    const { load: loadWI, save: saveWI } = wiApi();
    if (!loadWI || !saveWI) return notify('error', '无法访问世界书接口');
    const data = await loadWI(book);
    if (!data?.entries) return notify('error', '无法读取当前世界书');

    const existing = Object.values(data.entries);
    const nameOf = (e) => stripRainbow(worldEntryName(e));
    const fresh = [], copies = [], skipped = [];
    names.forEach((n) => {
      const r = all[n];
      if (!r?.entry) return;
      const same = existing.filter((e) => nameOf(e) === recTitle(r));
      if (same.some((e) => (e.content || '') === (r.entry.content || ''))) { skipped.push(`${recTitle(r)} —— 世界书里已经有一模一样的了`); return; }
      if (same.some((e) => isRainbowName(String(e.comment || '')))) { skipped.push(`${recTitle(r)} —— 已经有 🌈 副本了`); return; }
      const orig = same[0];
      if (orig) copies.push({ r, orig, turnOff: r.enabled !== false && !orig.disable });
      else fresh.push(r);
    });

    if (!fresh.length && !copies.length) {
      return showWorldPlaceReport({ book, total: names.length, added: [], copied: [], turnedOff: [], skipped });
    }

    const offNames = copies.filter((c) => c.turnOff).map((c) => worldEntryName(c.orig));
    const ok = await showConfirm({
      title: '放进当前世界书',
      desc: `把已选的 ${names.length} 条记录放进「${book}」：新加 ${fresh.length} 条`
        + `${copies.length ? `；同名的 ${copies.length} 条加名字带 🌈 的副本` : ''}`
        + `${offNames.length ? `，并关掉原有的同名条目：${offNames.join('、')}` : ''}`
        + `${skipped.length ? `；${skipped.length} 条已经有了，跳过` : ''}。`
        + '世界书没有「保存」按钮，确认后会直接写进世界书文件。',
      okText: '放进去',
    });
    if (!ok) return showRecordsModal('world');

    let disp = -1;
    existing.forEach((e) => {
      const d = Number.isFinite(e.displayIndex) ? e.displayIndex : Number(e.uid);
      if (Number.isFinite(d) && d > disp) disp = d;
    });
    const added = [], copied = [], turnedOff = [], failed = [];
    const addOne = (r, rainbow) => {
      const ne = newWorldEntryIn(data);
      if (!ne || !Number.isInteger(Number(ne.uid))) return null;
      const uid = ne.uid;
      Object.assign(ne, structuredClone(r.entry));
      ne.uid = uid;
      ne.displayIndex = ++disp;
      ne.disable = r.enabled === false;
      if (rainbow) ne.comment = `${recTitle(r)}${RAINBOW}`;
      return ne;
    };

    try {
      fresh.forEach((r) => {
        if (addOne(r, false)) added.push(`${recTitle(r)}${r.enabled === false ? '（关）' : '（开）'}`);
        else failed.push(`${recTitle(r)} —— 新建条目失败`);
      });
      copies.forEach(({ r, orig, turnOff }) => {
        if (!addOne(r, true)) { failed.push(`${recTitle(r)} —— 新建条目失败`); return; }
        copied.push(`${recTitle(r)}${RAINBOW}${r.enabled === false ? '（关）' : '（开）'}`);
        if (turnOff) { orig.disable = true; turnedOff.push(worldEntryName(orig)); }
      });
      await saveWI(book, data, true);
      if (getWorldName() === book) reloadWorldUI();
      if (state.world.bulk) setTimeout(() => { injectCheckboxes('world'); updateDockUI(); }, 200);
      showWorldPlaceReport({ book, total: names.length, added, copied, turnedOff, skipped: [...skipped, ...failed] });
    } catch (err) {
      console.error('[批量编辑与开关方案助手] 放进世界书异常:', err);
      notify('error', '放进世界书时出错，已停止。请打开这本世界书检查一下。');
    }
  }

  function showWorldPlaceReport({ book, total, added, copied, turnedOff, skipped }) {
    const bd = ensureModal(), card = bd.querySelector('.st-bs-modal-card');
    const li = (arr) => arr.map((x) => `<li>${escapeHtml(x)}</li>`).join('');
    const placed = [...added, ...copied];
    card.innerHTML = `
      <div class="st-bs-modal-title">放进当前世界书</div>
      <div class="st-bs-record-report">
        <p>${escapeHtml(`把 ${total} 条记录放进「${book}」：`)}</p>
        <p><b>✅ 已放进来 ${placed.length} 条：</b></p>
        ${placed.length ? `<ul>${li(placed)}</ul>` : '<p style="opacity:.6">（无）</p>'}
        ${turnedOff.length ? `<p><b>已关掉原有的同名条目 ${turnedOff.length} 条：</b></p><ul>${li(turnedOff)}</ul>` : ''}
        <p><b>⚠️ 没有放进来 ${skipped.length} 条：</b></p>
        ${skipped.length ? `<ul>${li(skipped)}</ul>` : '<p style="opacity:.6">（无，全部放进来了）</p>'}
        ${placed.length ? '<p>已经直接写进世界书文件，新条目排在列表最后。</p>' : ''}
      </div>
      <div class="st-bs-modal-actions"><button type="button" class="st-bs-btn st-bs-btn-primary" data-act="ok">知道了</button></div>`;
    card.querySelector('[data-act="ok"]').onclick = closeModal;
    bd.onclick = null;
    bd.classList.add('open');
  }

  // 世界书记录的全文预览：属性 + 触发词 + 内容（没有上下邻居）
  function showWorldRecordPreview(r, q, back) {
    const bd = ensureModal(), card = bd.querySelector('.st-bs-modal-card');
    card.innerHTML = `
      <div class="st-bs-modal-title"></div>
      <div class="st-bs-modal-desc"></div>
      <div class="st-bs-preview-label">触发词</div>
      <div class="st-bs-preview-box st-bs-preview-nb"></div>
      <div class="st-bs-pv-labelrow"><div class="st-bs-preview-label">内容</div><div class="st-bs-pv-tools"><button type="button" class="st-bs-sd-exp-btn st-bs-pv-tr" title="英译中"><i class="fa-solid fa-language"></i></button><button type="button" class="st-bs-sd-exp-btn st-bs-pv-gear" title="字号 / 行间距">${TEXT_SIZE_SVG}</button></div></div>
      <div class="st-bs-preview-box st-bs-preview-content"></div>
      <div class="st-bs-modal-actions"><button type="button" class="st-bs-btn" data-act="back">返回</button></div>`;
    card.querySelector('.st-bs-modal-title').textContent = recTitle(r);
    card.querySelector('.st-bs-modal-desc').textContent = worldInfoText(r);
    card.querySelector('.st-bs-preview-nb').textContent = worldKeysText(r.entry);
    const box = card.querySelector('.st-bs-preview-content');
    box.innerHTML = markHtml(recContent(r), q) || '<span style="opacity:.6">（空）</span>';
    mountPvSettings(card.querySelector('.st-bs-pv-gear'), card.querySelector('.st-bs-pv-labelrow'), box);
    mountPvTranslate(card.querySelector('.st-bs-pv-tr'), box, recContent(r) || '');
    card.querySelector('[data-act="back"]').onclick = back;
    bd.onclick = (e) => { if (e.target === bd) back(); };
    bd.classList.add('open');
    const first = box.querySelector('mark.st-bs-hl');
    if (first) setTimeout(() => { box.scrollTop = Math.max(0, first.offsetTop - box.clientHeight / 3); }, 30);
  }

  /* ---------- 记录方案：一组记录存个名字；点开可单选 / 区间 / 全选，还能添加、移除、改名 ---------- */
  function getRecordSchemes(kind = recKind) {
    const s = recBucket(kind);
    if (!s.recordSchemes || typeof s.recordSchemes !== 'object') s.recordSchemes = {};
    return s.recordSchemes;
  }

  const PENCIL_SVG = '<svg viewBox="0 0 24 24" width="1.15em" height="1.15em" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/><path d="M14.5 5.5l3 3"/></svg>';

  // 按记录表的顺序排序（最新存底在前），保证方案内顺序和记录表一致
  function sortByRecordOrder(names) {
    const all = getRecords();
    const orderIdx = new Map(getOrderedRecordNames().map((n, i) => [n, i]));
    return Array.from(new Set((names || []).filter((x) => hasOwn(all, x))))
      .sort((a, b) => (orderIdx.get(a) ?? 999999) - (orderIdx.get(b) ?? 999999));
  }

  function showRecordSchemePopup(bd, { mode, ui, isExisting, onDone }) {
    const editable = mode !== 'insert';
    openSubPopup(bd, (box, close) => {
      const done = () => { close(); onDone(); };

      /* 列表页 */
      const drawList = () => {
        const schemes = getRecordSchemes(), all = getRecords();
        const names = Object.keys(schemes);
        box.innerHTML = `
          <div class="st-bs-modal-title">记录方案</div>
          <div class="st-bs-subpop-list"></div>
          ${editable ? '<div class="st-bs-search-capsule st-bs-subpop-input"><input type="text" class="st-bs-search-input" placeholder="新方案名称" /></div>' : ''}
          <div class="st-bs-modal-actions st-bs-modal-actions-wrap">
            <button type="button" class="st-bs-btn" data-sub="close">关闭</button>
            ${editable ? `<button type="button" class="st-bs-btn st-bs-btn-primary" data-sub="save">把已选 ${ui.selected.size} 条存为方案</button>` : ''}
          </div>`;
        const ul = box.querySelector('.st-bs-subpop-list');
        if (!names.length) ul.innerHTML = `<div class="st-bs-sel-empty">还没有记录方案。${editable ? '先选好几条记录，在下面输入名称后保存。' : '可以在 📦 记录表里创建。'}</div>`;
        names.forEach((n) => {
          const count = (schemes[n] || []).filter((x) => hasOwn(all, x)).length;
          const row = document.createElement('div');
          row.className = 'st-bs-sel-item';
          row.dataset.dragKey = n;
          row.innerHTML = `${editable ? '<span class="st-bs-drag-handle" title="按住拖动排序"><i class="fa-solid fa-bars"></i></span>' : ''}<span class="st-bs-sel-name st-bs-rs-open" title="点开查看并选择"><b></b> <small style="opacity:.6">${count} 条</small></span>
            ${editable ? `<button type="button" class="st-bs-sel-x" data-rs="rename" title="重命名">${PENCIL_SVG}</button>
            <button type="button" class="st-bs-sel-x" data-rs="del" title="删除这个方案"><i class="fa-solid fa-trash-can"></i></button>` : '<i class="fa-solid fa-chevron-right" style="opacity:.4;font-size:12px;"></i>'}`;
          row.querySelector('b').textContent = n;
          row.querySelector('.st-bs-rs-open').onclick = () => drawDetail(n);
          row.querySelector('[data-rs="rename"]')?.addEventListener('click', () => drawRename(n));
          row.querySelector('[data-rs="del"]')?.addEventListener('click', () => drawConfirm({
            title: '删除记录方案',
            desc: `确定删除记录方案「${n}」吗？只删除这个方案，记录表里的条目不会被删除。`,
            okText: '删除',
            onYes: () => { delete getRecordSchemes()[n]; saveRecords(); notify('info', `已删除记录方案「${n}」`); drawList(); },
            onNo: drawList,
          }));
          ul.appendChild(row);
        });
        if (editable && names.length > 1) {
          bindHandleDrag(ul, '.st-bs-sel-item', (newKeys) => {
            reorderObjectKeys(getRecordSchemes(), newKeys);
            saveRecords();
          });
        }
        box.querySelector('[data-sub="close"]').onclick = done;
        box.querySelector('[data-sub="save"]')?.addEventListener('click', () => {
          const name = box.querySelector('input').value.trim();
          if (!ui.selected.size) return notify('warning', '先选好记录再保存方案');
          if (!name) return notify('warning', '请输入方案名称');
          const existed = hasOwn(schemes, name);
          schemes[name] = sortByRecordOrder(Array.from(ui.selected));
          saveRecords(); drawList();
          notify('success', `${existed ? '已覆盖' : '已保存'}记录方案「${name}」（${schemes[name].length} 条）`);
        });
      };

      /* 重命名（保持方案原来的排列顺序） */
      const drawRename = (n) => {
        box.innerHTML = `
          <div class="st-bs-modal-title">重命名记录方案</div>
          <div class="st-bs-search-capsule st-bs-subpop-input"><input type="text" class="st-bs-search-input" /></div>
          <div class="st-bs-modal-actions">
            <button type="button" class="st-bs-btn" data-sub="no">取消</button>
            <button type="button" class="st-bs-btn st-bs-btn-primary" data-sub="yes">确定</button>
          </div>`;
        const input = box.querySelector('input');
        input.value = n;
        box.querySelector('[data-sub="no"]').onclick = drawList;
        box.querySelector('[data-sub="yes"]').onclick = () => {
          const name = input.value.trim(), schemes = getRecordSchemes();
          if (!name) return notify('warning', '请输入方案名称');
          if (name === n) return drawList();
          if (hasOwn(schemes, name)) return notify('warning', `已经有叫「${name}」的方案了`);
          const rebuilt = {};
          Object.keys(schemes).forEach((k) => { rebuilt[k === n ? name : k] = schemes[k]; });
          Object.keys(schemes).forEach((k) => delete schemes[k]);
          Object.assign(schemes, rebuilt);
          saveRecords(); notify('success', `已重命名为「${name}」`); drawList();
        };
        setTimeout(() => input.focus(), 30);
      };

      /* 通用确认（叠在小弹窗里，不动底下的记录表） */
      const drawConfirm = ({ title, desc, okText, onYes, onNo }) => {
        box.innerHTML = `
          <div class="st-bs-modal-title"></div>
          <div class="st-bs-modal-desc"></div>
          <div class="st-bs-modal-actions">
            <button type="button" class="st-bs-btn" data-sub="no">取消</button>
            <button type="button" class="st-bs-btn st-bs-btn-danger" data-sub="yes"></button>
          </div>`;
        box.querySelector('.st-bs-modal-title').textContent = title;
        box.querySelector('.st-bs-modal-desc').textContent = desc;
        box.querySelector('[data-sub="yes"]').textContent = okText;
        box.querySelector('[data-sub="no"]').onclick = onNo;
        box.querySelector('[data-sub="yes"]').onclick = onYes;
      };

      /* 查看全文（在小弹窗里，带搜索高亮，返回回到方案详情） */
      const drawPreview = (name, q = '', back) => {
        const r = getRecords()[name];
        if (!r) return back();
        if (r.entry) {
          box.innerHTML = `
            <div class="st-bs-modal-title"></div>
            <div class="st-bs-modal-desc"></div>
            <div class="st-bs-preview-label">触发词</div>
            <div class="st-bs-preview-box st-bs-preview-nb"></div>
            <div class="st-bs-preview-label">内容</div>
            <div class="st-bs-preview-box st-bs-preview-content st-bs-preview-content-sub"></div>
            <div class="st-bs-modal-actions"><button type="button" class="st-bs-btn" data-sub="back">返回</button></div>`;
          box.querySelector('.st-bs-modal-title').textContent = recTitle(r);
          box.querySelector('.st-bs-modal-desc').textContent = worldInfoText(r);
          box.querySelector('.st-bs-preview-nb').textContent = worldKeysText(r.entry);
          const wc = box.querySelector('.st-bs-preview-content');
          wc.innerHTML = markHtml(recContent(r), q) || '<span style="opacity:.6">（空）</span>';
          box.querySelector('[data-sub="back"]').onclick = back;
          const wf = wc.querySelector('mark.st-bs-hl');
          if (wf) setTimeout(() => { wc.scrollTop = Math.max(0, wf.offsetTop - wc.clientHeight / 3); }, 30);
          return;
        }
        const nbText = (nb, legacy) => nb?.name ? `${nb.rainbow ? `${nb.name} 🌈` : nb.name}${nb.occ > 1 ? `（第 ${nb.occ} 个同名）` : ''}` : (legacy || '（没有记录）');
        box.innerHTML = `
          <div class="st-bs-modal-title"></div>
          <div class="st-bs-modal-desc"></div>
          <div class="st-bs-preview-label">上一条</div>
          <div class="st-bs-preview-box st-bs-preview-nb"></div>
          <div class="st-bs-preview-label">内容</div>
          <div class="st-bs-preview-box st-bs-preview-content st-bs-preview-content-sub"></div>
          <div class="st-bs-preview-label">下一条</div>
          <div class="st-bs-preview-box st-bs-preview-nb"></div>
          <div class="st-bs-modal-actions"><button type="button" class="st-bs-btn" data-sub="back">返回</button></div>`;
        box.querySelector('.st-bs-modal-title').textContent = recTitle(r);
        box.querySelector('.st-bs-modal-desc').textContent = sourceMetaText(r);
        const nbs = box.querySelectorAll('.st-bs-preview-nb');
        nbs[0].textContent = nbText(r.prev, r.prevName);
        nbs[1].textContent = nbText(r.next, '');
        const content = box.querySelector('.st-bs-preview-content');
        content.innerHTML = markHtml(recContent(r), q) || '<span style="opacity:.6">（空）</span>';
        box.querySelector('[data-sub="back"]').onclick = back;
        const first = content.querySelector('mark.st-bs-hl');
        if (first) setTimeout(() => { content.scrollTop = Math.max(0, first.offsetTop - content.clientHeight / 3); }, 30);
      };

      /* 方案详情：按记录表排序 + 单点 / 区间 / 全选 + 查找/清空/高亮/开闭眼 + 添加/移除 */
      const drawDetail = (n, initSearch = null) => {
        const all = getRecords();
        const memberNames = sortByRecordOrder(getRecordSchemes()[n] || []);
        const members = memberNames.map((x) => all[x]);
        const toAdd = () => Array.from(ui.selected).filter((x) => hasOwn(all, x) && !memberNames.includes(x));
        const range = { on: false, anchor: null };
        const subSearch = initSearch ? { ...initSearch } : { open: false, q: '' };
        let shownSelectable = [];

        box.innerHTML = `
          <div class="st-bs-modal-title"></div>
          <div class="st-bs-rec-toolbar">
            <span class="st-bs-sel-empty" style="padding:0" data-role="cnt"></span>
            <div class="st-bs-rec-tools">
              <button type="button" class="st-bs-icon-btn st-bs-all-btn" data-sub="all">全选</button>
              <button type="button" class="st-bs-icon-btn" data-sub="range" title="区间选择：点开头和结尾，中间全选"><i class="fa-solid fa-arrows-up-down"></i></button>
              ${editable ? '<button type="button" class="st-bs-icon-btn st-bs-icon-danger" data-sub="remove" title="把已选条目移出这个方案"><i class="fa-solid fa-trash-can"></i></button>' : ''}
              <button type="button" class="st-bs-icon-btn" data-sub="search" title="查找"><i class="fa-solid fa-magnifying-glass"></i></button>
            </div>
          </div>
          <div class="st-bs-search-row" data-role="sub-searchrow">
            <div class="st-bs-search-capsule">
              <input type="text" class="st-bs-search-input" placeholder="查找名字或内容" />
              <button type="button" class="st-bs-search-clear" data-sub="clear" title="清空"><i class="fa-solid fa-xmark"></i></button>
            </div>
            <button type="button" class="st-bs-icon-btn" data-sub="hl" title="高亮开关"></button>
          </div>
          <div class="st-bs-subpop-list st-bs-subpop-cards"></div>
          <div class="st-bs-modal-actions st-bs-modal-actions-wrap">
            <button type="button" class="st-bs-btn" data-sub="back">返回</button>
            ${editable ? '<button type="button" class="st-bs-btn" data-sub="add"></button>' : ''}
            <button type="button" class="st-bs-btn st-bs-btn-primary" data-sub="done">完成</button>
          </div>`;
        box.querySelector('.st-bs-modal-title').textContent = `${n}（${members.length} 条）`;

        const ul = box.querySelector('.st-bs-subpop-list');
        const searchRow = box.querySelector('[data-role="sub-searchrow"]');
        const searchInput = box.querySelector('.st-bs-search-input');
        const hlBtn = box.querySelector('[data-sub="hl"]');

        const sync = () => {
          const totalPicked = memberNames.filter((x) => !isExisting(all[x]) && ui.selected.has(x)).length;
          const shownPicked = shownSelectable.filter((x) => ui.selected.has(x)).length;
          box.querySelector('[data-role="cnt"]').textContent = `本方案已选 ${totalPicked} 条`;
          box.querySelector('[data-sub="all"]').textContent = shownSelectable.length && shownPicked === shownSelectable.length ? '清空' : '全选';
          box.querySelector('[data-sub="range"]').classList.toggle('active', range.on);
          ul.querySelectorAll('.st-bs-mini-card').forEach((el) => el.classList.toggle('selected', ui.selected.has(el.dataset.name)));
          const addBtn = box.querySelector('[data-sub="add"]');
          if (addBtn) addBtn.textContent = `添加已选 ${toAdd().length} 条`;
        };

        const renderSearch = () => {
          searchRow.style.display = subSearch.open ? '' : 'none';
          box.querySelector('[data-sub="search"]').classList.toggle('active', subSearch.open);
          hlBtn.innerHTML = isHighlightOn() ? '<i class="fa-solid fa-eye"></i>' : EYE_CLOSED_SVG;
          box.querySelector('[data-sub="clear"]').style.visibility = subSearch.q ? 'visible' : 'hidden';
        };

        const renderMembers = () => {
          const q = subSearch.q.trim(), ql = q.toLowerCase();
          const shown = q ? members.filter((r) => recTitle(r).toLowerCase().includes(ql) || recContent(r).toLowerCase().includes(ql)) : members;
          shownSelectable = shown.filter((r) => !isExisting(r)).map((r) => r.name);
          ul.innerHTML = '';
          if (!members.length) {
            ul.innerHTML = '<div class="st-bs-sel-empty">这个方案里还没有条目。在记录表里选好条目后，点下面的「添加已选」。</div>';
          } else if (!shown.length) {
            ul.innerHTML = '<div class="st-bs-sel-empty">没有找到匹配的条目。</div>';
          }
          shown.forEach((r) => {
            const exists = isExisting(r);
            const cardEl = document.createElement('div');
            cardEl.className = 'st-bs-record-row st-bs-record-card st-bs-mini-card' + (exists ? ' exists' : '');
            cardEl.dataset.name = r.name;
            cardEl.innerHTML = `<div class="st-bs-record-text"><div class="st-bs-record-name">${markHtml(recTitle(r), q)}${exists ? '（当前预设里已有）' : ''}</div><div class="st-bs-record-preview">${previewHtml(recContent(r), q)}</div></div>
              <div class="st-bs-record-side"><button type="button" class="st-bs-scheme-row-btn" title="查看完整内容"><i class="fa-solid fa-maximize"></i></button></div>`;
            cardEl.onclick = () => {
              if (exists) return;
              if (range.on) {
                ui.selected.add(r.name);
                if (!range.anchor) { range.anchor = r.name; notify('info', '已选开头，请再点结尾条目'); return sync(); }
                const i1 = shownSelectable.indexOf(range.anchor), i2 = shownSelectable.indexOf(r.name);
                if (i1 >= 0 && i2 >= 0) shownSelectable.slice(Math.min(i1, i2), Math.max(i1, i2) + 1).forEach((x) => ui.selected.add(x));
                notify('success', `已区间选中 ${Math.abs(i2 - i1) + 1} 条`);
                range.on = false; range.anchor = null;
                return sync();
              }
              if (ui.selected.has(r.name)) ui.selected.delete(r.name); else ui.selected.add(r.name);
              sync();
            };
            cardEl.querySelector('button').onclick = (e) => { e.stopPropagation(); drawPreview(r.name, subSearch.q.trim(), () => drawDetail(n, subSearch)); };
            ul.appendChild(cardEl);
          });
          sync();
          fitRecordNames(ul, subSearch.q.trim());
        };

        searchInput.value = subSearch.q;
        searchInput.addEventListener('input', () => { subSearch.q = searchInput.value; renderSearch(); renderMembers(); });
        box.querySelector('[data-sub="clear"]').onclick = () => { subSearch.q = ''; searchInput.value = ''; renderSearch(); renderMembers(); searchInput.focus(); };
        hlBtn.onclick = () => { setHighlight(!isHighlightOn()); renderSearch(); renderMembers(); };
        box.querySelector('[data-sub="search"]').onclick = () => {
          subSearch.open = !subSearch.open;
          if (!subSearch.open) { subSearch.q = ''; searchInput.value = ''; renderMembers(); }
          renderSearch();
          if (subSearch.open) setTimeout(() => searchInput.focus(), 30);
        };
        box.querySelector('[data-sub="all"]').onclick = () => {
          if (!shownSelectable.length) return;
          const allPicked = shownSelectable.every((x) => ui.selected.has(x));
          shownSelectable.forEach((x) => (allPicked ? ui.selected.delete(x) : ui.selected.add(x)));
          sync();
        };
        box.querySelector('[data-sub="range"]').onclick = () => {
          const pickedIdx = shownSelectable.map((x, i) => (ui.selected.has(x) ? i : -1)).filter((i) => i >= 0);
          if (!range.on && pickedIdx.length >= 2) {
            const slice = shownSelectable.slice(pickedIdx[0], pickedIdx[pickedIdx.length - 1] + 1);
            slice.forEach((x) => ui.selected.add(x));
            notify('success', `已区间选中 ${slice.length} 条`);
            return sync();
          }
          range.on = !range.on;
          if (range.on) {
            range.anchor = pickedIdx.length === 1 ? shownSelectable[pickedIdx[0]] : null;
            notify('info', range.anchor ? '区间选择：请再点另一端条目' : '区间选择：请依次点开头和结尾条目');
          } else {
            range.anchor = null;
          }
          sync();
        };
        box.querySelector('[data-sub="remove"]')?.addEventListener('click', () => {
          const pick = memberNames.filter((x) => ui.selected.has(x));
          if (!pick.length) return notify('warning', '先在方案里选中要移出的条目');
          box.innerHTML = `
            <div class="st-bs-modal-title">移出方案（${pick.length} 条）</div>
            <div class="st-bs-modal-desc">把以下条目移出方案「${escapeHtml(n)}」吗？只是移出方案，记录表里的条目不会被删除。</div>
            <div class="st-bs-subpop-list"></div>
            <div class="st-bs-modal-actions">
              <button type="button" class="st-bs-btn" data-sub="no">取消</button>
              <button type="button" class="st-bs-btn st-bs-btn-danger" data-sub="yes">确认移出</button>
            </div>`;
          const delUl = box.querySelector('.st-bs-subpop-list');
          pick.forEach((x) => {
            const item = document.createElement('div');
            item.className = 'st-bs-sel-item';
            item.innerHTML = '<span class="st-bs-sel-name"></span>';
            item.querySelector('span').textContent = recLabel(x);
            delUl.appendChild(item);
          });
          box.querySelector('[data-sub="no"]').onclick = () => drawDetail(n, subSearch);
          box.querySelector('[data-sub="yes"]').onclick = () => {
            const s = getRecordSchemes(); s[n] = sortByRecordOrder((s[n] || []).filter((x) => !pick.includes(x)));
            pick.forEach((x) => ui.selected.delete(x));
            saveRecords(); notify('success', `已从方案移出 ${pick.length} 条`); drawDetail(n, subSearch);
          };
        });
        box.querySelector('[data-sub="add"]')?.addEventListener('click', () => {
          const add = toAdd();
          if (!add.length) return notify('warning', '先在记录表里选中要加进来的条目（已经在方案里的不算）');
          const s = getRecordSchemes(); s[n] = sortByRecordOrder([...(s[n] || []), ...add]);
          saveRecords(); notify('success', `已添加 ${add.length} 条到方案「${n}」`); drawDetail(n, subSearch);
        });
        box.querySelector('[data-sub="back"]').onclick = drawList;
        box.querySelector('[data-sub="done"]').onclick = done;

        renderSearch();
        renderMembers();
      };

      drawList();
    });
  }

  /* ---------- 新增·自动：导入时记下作者原有条目，之后新出现的自动进记录表 ---------- */
  function onPresetImportReady(ev) {
    const data = ev?.data;
    if (!data || !Array.isArray(data.prompts)) return;
    data.extensions ||= {};
    data.extensions.stBulkSchemeHelper ||= {};
    data.extensions.stBulkSchemeHelper.baseIds = data.prompts.map((p) => p?.identifier).filter(Boolean);
    data.extensions.stBulkSchemeHelper.insertedIds = [];
    data.extensions.stBulkSchemeHelper.merged = {};
  }

  let autoTimer = null;
  let goneSuspect = { preset: '', names: new Set() };
  // 酒馆自己留着每个预设「最后一次保存时」的那一份（点了保存才更新）；拿不到就返回 null
  function getSavedPresetCopy(pname, pm) {
    const names = openaiMod?.openai_setting_names, list = openaiMod?.openai_settings;
    if (!pm || !names || !Array.isArray(list) || !hasOwn(names, pname)) return null;
    const sp = list[names[pname]];
    if (!sp || !Array.isArray(sp.prompts) || !Array.isArray(sp.prompt_order)) return null;
    const cid = pm.activeCharacter?.id ?? pm.configuration?.promptOrder?.dummyId;
    const entry = sp.prompt_order.find((x) => String(x?.character_id) === String(cid));
        return Array.isArray(entry?.order) ? { prompts: sp.prompts, order: entry.order, groups: sp.extensions?.baibaiToolkit?.presetPromptGroups || null } : null;
  }

  function scheduleAutoRecord() { clearTimeout(autoTimer); autoTimer = setTimeout(autoRecordPass, 1500); }

  function autoRecordPass() {
    if (state.inserting) return scheduleAutoRecord();
    if (!isPresetDataReady()) return;
    const ext = openaiMod?.oai_settings?.extensions?.stBulkSchemeHelper;
    if (!Array.isArray(ext?.baseIds)) return;
    const pm = getPM(), pname = getPresetName();
    // 只看「已保存的那一份」：新加了没保存的不记，删了没保存的不算删
    const saved = getSavedPresetCopy(pname, pm);
    if (!pm || !saved) return;
    const { order, prompts } = saved;
    const savedById = new Map(prompts.map((x) => [x?.identifier, x]));
    const base = new Set(ext.baseIds), inserted = new Set(ext.insertedIds || []);
    const records = getRecords('preset');
    let changed = 0;
    order.forEach((o) => {
      const id = o.identifier;
      if (base.has(id) || inserted.has(id)) return;
      const p = savedById.get(id);
      if (!isRecordable(p)) return;
      const rec = makeRecord(p, 'auto', order, prompts);
      const prev = Object.values(records).find((r) => r?.kind === 'auto' && r.srcId === id && r.sourcePreset === pname);
      if (!prev && hasOwn(records, rec.name) && records[rec.name].kind !== 'auto') return; // 不覆盖手动存底
      const same = prev && prev.name === rec.name && prev.enabled === rec.enabled
        && JSON.stringify(prev.prompt) === JSON.stringify(rec.prompt)
        && JSON.stringify(prev.prev) === JSON.stringify(rec.prev) && JSON.stringify(prev.next) === JSON.stringify(rec.next);
      if (same) return;
      if (prev && prev.name !== rec.name) {
        delete records[prev.name];
        const rg = getRecordGroupStore('preset');
        if (rg.of[prev.name] && !rg.of[rec.name]) rg.of[rec.name] = rg.of[prev.name];
        delete rg.of[prev.name];
      }
      records[rec.name] = rec; changed++;
    });
    // 自动存底的条目在「已保存的预设」里没了：连续两次检查都不在，才标成「预设里已删除」；条目回来就撤掉标记
    if (order.length) {
      const liveIds = new Set(order.map((o) => o.identifier));
      const missing = [];
      Object.values(records).forEach((r) => {
        if (!r || r.kind !== 'auto' || r.sourcePreset !== pname || !r.srcId) return;
        if (liveIds.has(r.srcId)) {
          if (r.gone) { delete r.gone; changed++; }
          return;
        }
        if (!r.gone) missing.push(r.name);
      });
      const prevSuspect = goneSuspect.preset === pname ? goneSuspect.names : new Set();
      const pending = new Set();
      missing.forEach((n) => {
        if (prevSuspect.has(n)) { records[n].gone = Date.now(); changed++; } else pending.add(n);
      });
      goneSuspect = { preset: pname, names: pending };
      if (pending.size) scheduleAutoRecord();
    }
    if (changed) saveRecords();
  }

  // 酒馆世界书编辑页的触发词框：输入 / 粘贴全角逗号「，」时换成半角，让酒馆照常分词
  function bindWorldKeyComma() {
    document.addEventListener('input', (e) => {
      const t = e.target;
      if (!(t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement) || !t.value.includes('，')) return;
      if (!t.closest('.world_entry') || !(t.matches('.select2-search__field, textarea[name="key"], textarea[name="keysecondary"]'))) return;
      const c = t.selectionStart;
      t.value = fpHalfComma(t.value);
      try { t.setSelectionRange(c, c); } catch (_) { /* 无所谓 */ }
    }, true);
  }

  function bindEvents() {
    bindWorldKeyComma();
    let pt = null, wt = null;
    const pRoot = document.querySelector('#completion_prompt_manager');
    if (pRoot) new MutationObserver(() => {
      clearTimeout(pt); pt = setTimeout(() => {
        mountBars(); refreshSchemeButton('preset');
        if (state.preset.bulk) injectCheckboxes('preset');
        injectInsertButtons();
        markRecordedRows();
        updateDockUI();
        scheduleAutoRecord();
      }, 70);
    }).observe(pRoot, { childList: true, subtree: true });

    const wList = document.querySelector('#world_popup_entries_list');
    let wrt = null;
    if (wList) new MutationObserver(() => {
      clearTimeout(wrt); wrt = setTimeout(markRecordedWorldRows, 120);
      if (!state.world.bulk) return;
      clearTimeout(wt); wt = setTimeout(() => { injectCheckboxes('world'); updateDockUI(); }, 70);
    }).observe(wList, { childList: true });

    // 点「保存预设」后过一会儿再检查一遍：自动存底和「预设里已删除」都以保存后的那一份为准
    document.addEventListener('click', (e) => {
      if (e.target?.closest?.('#update_oai_preset')) setTimeout(scheduleAutoRecord, 800);
    }, true);

    document.addEventListener('change', (e) => {
      if (e.target?.id === 'settings_preset_openai') {
        state.preset.selected.clear();
        setTimeout(() => { refreshSchemeButton('preset'); if (state.preset.bulk) injectCheckboxes('preset'); updateDockUI(); }, 150);
      } else if (e.target?.id === 'world_editor_select') {
        state.world.selected.clear();
        setTimeout(() => { refreshSchemeButton('world'); if (state.world.bulk) injectCheckboxes('world'); updateDockUI(); }, 180);
      }
    });

    // BaiBai 预设搜索：过滤结果变化后（它自己有 150ms 防抖）重新数一遍条目
    let searchTimer = null;
    const onBaiBaiSearch = (e) => {
      if (!state.preset.bulk || !e.target?.closest?.('.bai-bai-preset-search-input, .bai-bai-preset-search-clear, .bai-bai-preset-search-toggle')) return;
      clearTimeout(searchTimer); searchTimer = setTimeout(() => { injectCheckboxes('preset'); updateDockUI(); }, 300);
    };
    ['input', 'compositionend', 'keyup', 'click'].forEach((t) => document.addEventListener(t, onBaiBaiSearch, true));

    document.addEventListener('click', (e) => {
      const t = e.target;
      if (!t?.closest) return;
      if (t.closest('.drawer-toggle, .drawer-icon, #top-bar')) {
        setTimeout(() => { mountBars(); refreshSchemeButton('preset'); refreshSchemeButton('world'); updateDockUI(); }, 150);
      }
    });

    window.addEventListener('resize', () => {
      if (state.activeDockMode) updateDockUI();
      const bd = document.getElementById('st-bs-modal-backdrop');
      if (bd?.classList.contains('open')) bd.style.height = `${window.innerHeight}px`;
    });

    const ctx = getCtx();
    if (ctx.eventSource && ctx.event_types) {
      if (ctx.event_types.OAI_PRESET_CHANGED_BEFORE) ctx.eventSource.on(ctx.event_types.OAI_PRESET_CHANGED_BEFORE, () => {
        state.presetSwitching = true;
        state.preset.selected.clear(); state.preset.rangeMode = false; state.preset.rangeAnchor = null;
      });
      if (ctx.event_types.OAI_PRESET_CHANGED_AFTER) ctx.eventSource.on(ctx.event_types.OAI_PRESET_CHANGED_AFTER, () => {
        state.presetSwitching = false;
        const pname = getPresetName(), pmApi = getPresetExtApi();
        if (pname && unsavedMergedPresets.has(pname) && pmApi && !pmApi.readPresetExtensionField({ path: PRESET_EXT_PATH })) {
          delete getRawStore().presetSchemes[pname];
          unsavedMergedPresets.delete(pname);
        }
        mountBars(); refreshSchemeButton('preset');
        if (state.preset.bulk) injectCheckboxes('preset');
        updateDockUI();
      });
      if (ctx.event_types.OAI_PRESET_IMPORT_READY) ctx.eventSource.on(ctx.event_types.OAI_PRESET_IMPORT_READY, onPresetImportReady);
      const sync = () => { mountBars(); refreshSchemeButton('preset'); refreshSchemeButton('world'); updateDockUI(); };
      if (ctx.event_types.SETTINGS_LOADED) ctx.eventSource.on(ctx.event_types.SETTINGS_LOADED, sync);
      if (ctx.event_types.PRESET_CHANGED) ctx.eventSource.on(ctx.event_types.PRESET_CHANGED, sync);
      if (ctx.event_types.CHAT_CHANGED) ctx.eventSource.on(ctx.event_types.CHAT_CHANGED, (cid) => scheduleChatBindApply(cid));
      if (ctx.event_types.CHARACTER_RENAMED) ctx.eventSource.on(ctx.event_types.CHARACTER_RENAMED, (oldAvatar, newAvatar) => migrateChatBindings(oldAvatar, newAvatar));
      // 开关方案面板：别处改了就跟着刷新
      [['OAI_PRESET_CHANGED_AFTER', false], ['SETTINGS_UPDATED', false], ['WORLDINFO_SETTINGS_UPDATED', false], ['CHAT_CHANGED', true], ['WORLDINFO_UPDATED', true]].forEach(([ev, reload]) => {
        if (ctx.event_types[ev]) ctx.eventSource.on(ctx.event_types[ev], () => fpRefreshSoon(reload));
      });
    }

    setInterval(() => { if (state.preset.bulk || state.world.bulk) updateDockUI(); }, 450);
    setInterval(() => {
      const panel = document.getElementById('left-nav-panel');
      if (panel && !panel.classList.contains('openDrawer')) {
        document.getElementById('st-bs-collapse-group-btn')?.classList.remove('visible');
        return;
      }
      updateCollapseBtn();
    }, 400);
  }

  /* ================== 开关方案悬浮面板（魔杖菜单 → 开关方案面板） ================== */
  // 颜色全用酒馆主题变量；尺寸上下限写死，最大也留出屏幕边，标题栏和关闭键永远点得到
  const FP_LIM = { minW: 280, maxW: 600, minH: 320, maxH: 760 };
  const FP_ICON = {
    back: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>',
    min: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M5 12h14"/></svg>',
    close: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    chev: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>',
    search: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>',
    check: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    pill: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="5" width="18" height="6" rx="3"/><rect x="3" y="13" width="18" height="6" rx="3"/></svg>',
    // 追尾旋转刷新键（弧线 pathLength=100，方便做「尾巴追上来」的虚线动画）
    refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><g class="fp-rf-g"><path class="fp-rf-arc" d="M20 12a8 8 0 1 1-2.34-5.66" pathLength="100"/><path d="M20 4v4.5h-4.5"/></g></svg>',
    fold: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><g class="fp-fa-g"><path class="c1" d="M7 11.5L12 6.5L17 11.5"/><path class="c2" d="M7 17.5L12 12.5L17 17.5"/></g></svg>',
    mag: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>',
    eye17: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
    // 闭眼：开口朝上的弧线 + 向下的睫毛
    eyeOff: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10Q12 20 21 10"/><path d="M5.2 12.2L3.4 14.5M8.2 14.2L7 17.2M12 15.1v3.4M15.8 14.2L17 17.2M18.8 12.2L20.6 14.5"/></svg>',
    plusB: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    x: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    plus: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    up: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 15l6-6 6 6"/></svg>',
    down: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>',
    grip: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="M5 7h14M5 12h14M5 17h14"/></svg>',
    dup: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    del: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3"/></svg>',
  };
  // 筛选球图标：全部 = 半月明暗，开 = 太阳，关 = 弯月
  const FP_PHASE = {
    all: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="7.5"/><path d="M12 4.5a7.5 7.5 0 0 1 0 15z" fill="currentColor" stroke="none"/></svg>',
    on: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="3.6"/><path d="M12 3.5v2M12 18.5v2M3.5 12h2M18.5 12h2M6 6l1.4 1.4M16.6 16.6L18 18M18 6l-1.4 1.4M7.4 16.6L6 18"/></svg>',
    off: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19.5 13.8A7.5 7.5 0 0 1 10.2 4.5a7.5 7.5 0 1 0 9.3 9.3z"/></svg>',
  };
  const fp = {
    tab: 'preset', book: null, view: 'list', pv: null, scroll: 0, dd: false, ddq: '',
    q: { preset: '', world: '' }, f: { preset: 'all', world: 'all' }, fold: new Set(),
    world: null, // { book, entries: [...] } 当前这本世界书读出来的条目
    renderSeq: 0, scdd: false, scq: '', scnew: false, scUndo: null,
    draft: null, // 预览里的内容草稿：{ id, content, keys: [主, 副] }
    keepScroll: true,
    fq: '', fi: 0, // 预览里的查找词、当前第几个
    so: { preset: false, world: false }, // 搜索胶囊是否展开（每页各记各的）
    fpk: { preset: false, world: false }, // 这一页选过筛选没有（没选过筛选球显示「+」）
    anim: null, // 重画后要接着播的动画：{ sel, t, ms }
    foldSeen: new Set(), // 这次打开面板后见过的分组（预设名|分组）：没见过的先折起来
    qfold: new Set(), // 搜索时单独的一套折叠状态（默认展开，搜索词一变就重置）
    acts: false, // 胶囊条右侧按钮（双箭头、放大镜、筛选球）左滑展开了没有；记在设置里
    g: null, // 胶囊条 / 抽屉把手上的手势：{ id, sx, sy, axis: 'x' | 'y' | 'none', ... }
    actT: null,
    drawer: false, // 胶囊条下面的控制抽屉（预设/世界书、挂到、方案）开没开
    drawerDrag: null, // 正在跟手拖抽屉：{ id, sy, ly, lt, vy, startH, full, moved }
    drawerT: null, swallow: 0, // 拖完后吞掉紧跟的那次 click
    freshId: null, openSwId: null, rowSw: null, rowDrag: null,
  };
  // 当前用哪套折叠状态：有搜索词用搜索那套
  const fpFolds = () => (fp.q[fp.tab].trim() ? fp.qfold : fp.fold);
  const fpHl = { box: null };
  // 全角逗号一律当半角用（世界书触发词）
  const fpHalfComma = (s) => String(s ?? '').replace(/，/g, ',');
  const fpUi = () => { const s = getRawStore(); s.ui ||= {}; return s.ui; };

  /* ----- 读数据 ----- */
  function fpPresetEntries() {
    const pm = getPM(), order = getPresetOrder();
    if (!pm || !Array.isArray(order)) return [];
    const recIds = recordedIdsInCurrent();
    const prompts = pm.serviceSettings?.prompts || [];
    const byId = new Map(prompts.map((p) => [p.identifier, p]));
    const groups = openaiMod?.oai_settings?.extensions?.baibaiToolkit?.presetPromptGroups;
    return order.filter((o) => o?.identifier && byId.has(o.identifier)).map((o) => {
      const p = byId.get(o.identifier);
      const gid = groups?.prompts?.[o.identifier]?.groupId || '';
      return {
        id: o.identifier,
        name: String(p.name ?? '').trim() || o.identifier,
        rawName: String(p.name ?? ''),
        content: String(p.content ?? ''),
        on: o.enabled !== false,
        locked: typeof pm.isPromptToggleAllowed === 'function' ? !pm.isPromptToggleAllowed(p) : false,
        marker: Boolean(p.marker),
        rec: recIds.has(o.identifier),
        gid,
        group: gid ? ((groups.groups || []).find((g) => g.id === gid)?.name || '') : '',
      };
    });
  }

    // 和「已保存的那一份预设」比：开关、顺序、复制新增或删除，只要有任意变化就算未保存
  function fpPresetDiff() {
    const pm = getPM(), saved = getSavedPresetCopy(getPresetName(), pm), order = getPresetOrder();
    if (!saved || !Array.isArray(order)) return null;
    const changed = new Set();
    const was = new Map(saved.order.map((o) => [o.identifier, o.enabled !== false]));
    const curIds = new Set(order.map((o) => o?.identifier).filter(Boolean));
    order.forEach((o, i) => {
      if (!o?.identifier) return;
      if (!was.has(o.identifier) || was.get(o.identifier) !== (o.enabled !== false)) changed.add(o.identifier);
      if (saved.order[i]?.identifier !== o.identifier) changed.add(o.identifier);
    });
    saved.order.forEach((o) => { if (o?.identifier && !curIds.has(o.identifier)) changed.add(o.identifier); });
    return Array.from(changed);
  }

  const fpWorldType = (e) => (e.constant ? 'c' : (e.vectorized ? 'v' : 't'));
  async function fpLoadWorld(book) {
    const { load: loadWI } = wiApi();
    const data = book && loadWI ? await loadWI(book) : null;
    const recUids = recordedWorldUids(book, data?.entries);
    const entries = Object.entries(data?.entries || {}).map(([uid, e]) => ({
      id: String(uid),
      name: String(e.comment || '').trim() || (Array.isArray(e.key) ? e.key.join(', ') : '') || `#${uid}`,
      rawName: String(e.comment ?? ''),
      content: String(e.content ?? ''),
      keys: [(Array.isArray(e.key) ? e.key : []).join(', '), (Array.isArray(e.keysecondary) ? e.keysecondary : []).join(', ')],
      on: !e.disable,
      type: fpWorldType(e),
      rec: recUids.has(String(uid)),
      order: Number(e.displayIndex ?? e.order ?? uid),
    })).sort((a, b) => a.order - b.order);
    fp.world = { book, entries };
    return fp.world;
  }

  const fpWorldNames = () => (Array.isArray(wiMod?.world_names) ? wiMod.world_names.slice() : []);
  const fpCharFile = () => {
    const ctx = getCtx();
    if (ctx.groupId || ctx.characterId === undefined || ctx.characterId === null) return null;
    const av = ctx.characters?.[ctx.characterId]?.avatar;
    return av ? { avatar: av, file: av.replace(/\.[^/.]+$/, ''), name: ctx.characters[ctx.characterId].name } : null;
  };
  // 这本书挂在哪里：g 全局 / c 角色（primary 表示是角色卡自带的主世界书）/ t 当前聊天
  function fpBookUses(book) {
    const ctx = getCtx(), u = {};
    if ((wiMod?.selected_world_info || []).includes(book)) u.g = true;
    const ch = fpCharFile();
    if (ch) {
      const primary = ctx.characters[ctx.characterId]?.data?.extensions?.world;
      if (primary === book) u.c = 'primary';
      else if ((wiMod?.world_info?.charLore || []).find((x) => x.name === ch.file)?.extraBooks?.includes(book)) u.c = true;
    }
    if (ctx.chatMetadata?.world_info === book) u.t = true;
    return u;
  }

  /* ----- 改数据 ----- */
  function fpTogglePreset(id, on) {
    const pm = getPM(), order = getPresetOrder();
    const o = Array.isArray(order) && order.find((x) => x.identifier === id);
    if (!o) return;
    o.enabled = on;
    pm.render?.(false); pm.saveServiceSettings?.();
    if (state.preset.bulk) setTimeout(() => injectCheckboxes('preset'), 60);
  }

    function fpUndoPreset() {
    const pm = getPM(), saved = getSavedPresetCopy(getPresetName(), pm), order = getPresetOrder();
    const prompts = pm?.serviceSettings?.prompts;
    if (!saved || !Array.isArray(order) || !Array.isArray(prompts)) return;
    prompts.splice(0, prompts.length, ...structuredClone(saved.prompts));
    order.splice(0, order.length, ...structuredClone(saved.order));
    const ext = openaiMod?.oai_settings?.extensions;
    if (ext?.baibaiToolkit && saved.groups) ext.baibaiToolkit.presetPromptGroups = structuredClone(saved.groups);
    pm.render?.(false); pm.saveServiceSettings?.();
    if (state.preset.bulk) setTimeout(() => injectCheckboxes('preset'), 60);
    notify('info', '已撤销，恢复到上次保存预设时的样子');
  }

  function fpSwapPresetOrder(idA, idB) {
    const order = getPresetOrder();
    if (!Array.isArray(order)) return false;
    const ia = order.findIndex((x) => x?.identifier === idA);
    const ib = order.findIndex((x) => x?.identifier === idB);
    if (ia < 0 || ib < 0 || ia === ib) return false;
    [order[ia], order[ib]] = [order[ib], order[ia]];
    return true;
  }

    async function fpDupPreset(id) {
    const pm = getPM(), order = getPresetOrder(), prompts = pm?.serviceSettings?.prompts;
    if (!pm || !Array.isArray(order) || !Array.isArray(prompts)) return;
    const pi = prompts.findIndex((x) => x?.identifier === id);
    const oi = order.findIndex((x) => x?.identifier === id);
    const origP = prompts[pi];
    if (!origP || origP.marker || oi < 0) return;

    const copyName = `${String(origP.name ?? '').trim() || id} (副本)`;
    let newId = null, usedBaiBai = false;

    // 优先借用 BaiBai 自己的复制按钮，让 BaiBai 私有缓存同步记住新副本的分组归属
    state.inserting = true;
    try {
      await ensureRowInDom(id);
      const before = new Set(order.map((o) => o?.identifier));
      const copyBtn = document.querySelector(rowSelector(id))?.querySelector('[data-preset-prompt-action="copy"]');
      if (copyBtn) {
        copyBtn.click();
        for (let t = 0; t < 20; t++) {
          const found = order.find((o) => o?.identifier && !before.has(o.identifier));
          if (found) { newId = found.identifier; break; }
          await sleep(50);
        }
        if (newId) {
          usedBaiBai = true;
          const copyP = pm.getPromptById?.(newId) || prompts.find((x) => x?.identifier === newId);
          if (copyP) copyP.name = copyName;
          pm.saveServiceSettings?.();
        }
      }
    } finally {
      state.inserting = false;
      collapseExpandedByUs();
    }

    // 没装 BaiBai 或找不到复制按钮时，走原生兜底逻辑
    if (!newId) {
      const used = new Set(prompts.map((p) => p?.identifier));
      newId = crypto?.randomUUID ? crypto.randomUUID() : `dup_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      while (used.has(newId)) newId = `${newId}_${Math.random().toString(36).slice(2, 5)}`;
      const copyP = structuredClone(origP);
      copyP.identifier = newId;
      copyP.name = copyName;
      prompts.splice(pi + 1, 0, copyP);
      const copyO = { ...structuredClone(order[oi]), identifier: newId, enabled: order[oi].enabled !== false };
      order.splice(oi + 1, 0, copyO);
      const groups = openaiMod?.oai_settings?.extensions?.baibaiToolkit?.presetPromptGroups;
      const gid = groups?.prompts?.[id]?.groupId;
      if (gid && groups?.prompts) groups.prompts[newId] = { groupId: gid };
      pm.render?.(false); pm.saveServiceSettings?.();
    }

    fp.freshId = newId;
    if (state.preset.bulk) setTimeout(() => injectCheckboxes('preset'), 60);
    fpRender();
    if (!usedBaiBai) notify('success', '已复制为副本');
  }

  function fpDelPreset(id) {
    const pm = getPM(), order = getPresetOrder(), prompts = pm?.serviceSettings?.prompts;
    if (!pm || !Array.isArray(order) || !Array.isArray(prompts)) return;
    const pi = prompts.findIndex((x) => x?.identifier === id);
    const origP = prompts[pi];
    if (!origP || origP.marker) return;
    const oi = order.findIndex((x) => x?.identifier === id);
    if (oi >= 0) order.splice(oi, 1);
    if (pi >= 0) prompts.splice(pi, 1);
    const groups = openaiMod?.oai_settings?.extensions?.baibaiToolkit?.presetPromptGroups;
    if (groups?.prompts && hasOwn(groups.prompts, id)) delete groups.prompts[id];
    pm.render?.(false); pm.saveServiceSettings?.();
    if (state.preset.bulk) setTimeout(() => injectCheckboxes('preset'), 60);
    fpRender();
    notify('info', '已删除条目（保存前点「撤销改动」可找回）');
  }

  async function fpDupWorld(id) {
    const book = fp.world?.book, { load: loadWI, save: saveWI } = wiApi();
    if (!book || !loadWI || !saveWI) return notify('error', '无法访问世界书接口');
    const data = await loadWI(book);
    const orig = data?.entries?.[id];
    if (!orig) return;
    const maxUid = Object.keys(data.entries).reduce((m, k) => Math.max(m, Number(k) || 0), -1);
    const newUid = maxUid + 1;
    const copy = structuredClone(orig);
    copy.uid = newUid;
    const base = String(orig.comment || '').trim() || (Array.isArray(orig.key) ? orig.key.join(', ') : '') || `#${id}`;
    copy.comment = `${base} (副本)`;
    const sorted = Object.entries(data.entries)
      .map(([k, e]) => ({ k, e, ord: Number(e.displayIndex ?? e.order ?? k) }))
      .sort((a, b) => a.ord - b.ord);
    const idx = sorted.findIndex((x) => String(x.k) === String(id));
    sorted.splice(idx >= 0 ? idx + 1 : sorted.length, 0, { k: String(newUid), e: copy });
    sorted.forEach((x, i) => { x.e.displayIndex = i; });
    data.entries[newUid] = copy;
    await saveWI(book, data, true);
    if (getWorldName() === book) reloadWorldUI();
    fp.freshId = String(newUid);
    await fpLoadWorld(book);
    fpRender();
    notify('success', '已复制为副本');
  }

  async function fpDelWorld(id) {
    const book = fp.world?.book, { load: loadWI, save: saveWI } = wiApi();
    if (!book || !loadWI || !saveWI) return notify('error', '无法访问世界书接口');
    const data = await loadWI(book);
    if (!data?.entries?.[id]) return;
    delete data.entries[id];
    await saveWI(book, data, true);
    if (getWorldName() === book) reloadWorldUI();
    await fpLoadWorld(book);
    fpRender();
    notify('info', '已删除条目');
  }

  async function fpToggleWorld(id, on) {
    const book = fp.world?.book;
    const { load: loadWI, save: saveWI } = wiApi();
    if (!book || !loadWI || !saveWI) return notify('error', '无法访问世界书接口');
    const data = await loadWI(book);
    const e = data?.entries?.[id];
    if (!e) return;
    e.disable = !on;
    await saveWI(book, data, true);
    if (getWorldName() === book) reloadWorldUI();
  }

  // 预览里改内容：预设写回条目后点酒馆自己的「保存预设」；世界书直接写文件
  async function fpSavePreset(id, text, name) {
    const pm = getPM(), p = (pm?.serviceSettings?.prompts || []).find((x) => x.identifier === id);
    if (!p) return notify('error', '找不到这个预设条目'), false;
    p.content = text;
    if (name != null && name !== String(p.name ?? '')) p.name = name;
    pm.render?.(false); pm.saveServiceSettings?.();
    const btn = document.getElementById('update_oai_preset');
    if (btn) btn.click(); else notify('warning', '内容已改，但没找到酒馆的「保存预设」按钮，请手动保存');
    return true;
  }

  // 触发词按逗号拆开；/正则/ 里的逗号不拆
  function fpSplitKeys(str) {
    const out = [], src = fpHalfComma(str);
    const re = /\s*(\/(?:\\.|[^/\\])+\/[a-z]*)\s*(?:,|$)|([^,]+)/g;
    let m;
    while ((m = re.exec(src))) { const k = (m[1] || m[2] || '').trim(); if (k) out.push(k); if (!m[0]) re.lastIndex++; }
    return out;
  }

  async function fpSaveWorld(id, content, keys, origKeys, name) {
    const book = fp.world?.book;
    const { load: loadWI, save: saveWI } = wiApi();
    if (!book || !loadWI || !saveWI) return notify('error', '无法访问世界书接口'), false;
    const data = await loadWI(book);
    const e = data?.entries?.[id];
    if (!e) return notify('error', '找不到这个世界书条目'), false;
    e.content = content;
    if (name != null && name !== String(e.comment ?? '')) e.comment = name;
    // 没动过的触发词原样保留，免得被重新拆分
    if (keys[0] !== origKeys[0]) e.key = fpSplitKeys(keys[0]);
    if (keys[1] !== origKeys[1]) e.keysecondary = fpSplitKeys(keys[1]);
    await saveWI(book, data, true);
    if (getWorldName() === book) reloadWorldUI();
    notify('success', '世界书条目已保存');
    return true;
  }

  async function fpBind(kind, book) {
    const ctx = getCtx(), u = fpBookUses(book), on = !u[kind];
    const save = getCtx().saveSettingsDebounced || window.saveSettingsDebounced;
    if (kind === 'g') {
      const sel = wiMod?.selected_world_info;
      if (typeof wiMod?.onWorldInfoChange === 'function') wiMod.onWorldInfoChange({ state: on ? 'on' : 'off', silent: 'true' }, book);
      else if (Array.isArray(sel)) { on ? sel.push(book) : sel.splice(sel.indexOf(book), 1); save?.(); }
      notify('success', on ? `「${book}」已挂到全局` : `已从全局取下「${book}」`);
    } else if (kind === 'c') {
      const ch = fpCharFile();
      if (!ch) return notify('warning', '现在不是单个角色的聊天，没法挂到角色');
      if (u.c === 'primary') return notify('info', '这是角色卡自带的主世界书，请在角色卡里更换');
      const lore = wiMod?.world_info?.charLore || [];
      const cur = lore.find((x) => x.name === ch.file)?.extraBooks || [];
      const next = on ? [...cur.filter((x) => x !== book), book] : cur.filter((x) => x !== book);
      if (typeof wiMod?.charSetAuxWorlds === 'function') wiMod.charSetAuxWorlds(ch.file, next);
      else if (wiMod?.world_info) {
        const i = lore.findIndex((x) => x.name === ch.file);
        if (!next.length) { if (i >= 0) lore.splice(i, 1); } else if (i < 0) lore.push({ name: ch.file, extraBooks: next }); else lore[i] = { ...lore[i], extraBooks: next };
        wiMod.world_info.charLore = lore; save?.();
      } else return notify('error', '无法访问角色的世界书设置');
      notify('success', on ? `「${book}」已挂到角色「${ch.name}」（附加世界书）` : `已从角色「${ch.name}」取下「${book}」`);
    } else if (kind === 't') {
      if (!ctx.chatMetadata || !ctx.chatId) return notify('warning', '还没有打开聊天');
      const old = ctx.chatMetadata.world_info;
      if (on) ctx.chatMetadata.world_info = book; else delete ctx.chatMetadata.world_info;
      document.querySelectorAll('.chat_lorebook_button').forEach((b) => b.classList.toggle('world_set', on));
      notify('success', on ? `当前聊天的世界书${old && old !== book ? `换成了「${book}」（原来是「${old}」）` : `设为「${book}」`}` : `已从当前聊天取下「${book}」`);
      // 存聊天要等酒馆把整份聊天写完，可能很慢：先刷新面板，存盘放后台
      fpRender();
      try { await (ctx.saveMetadata || ctx.saveMetadataDebounced)?.(); } catch (err) { console.warn('[批量编辑与开关方案助手] 保存聊天失败', err); notify('error', '聊天保存失败，请稍后再试'); }
      return;
    }
    fpRender();
  }

  /* ----- 方案 ----- */
  function fpSchemes(mode, target) {
    const store = getStore();
    return (mode === 'preset' ? store.presetSchemes : store.worldSchemes)[target] || {};
  }
  // 方案里记过、现在也还在的条目，开关全都一样才算一致；返回不一致的条数
  function fpSchemeDiff(snap, entries) {
    let n = 0;
    entries.forEach((e) => { if (hasOwn(snap, e.id) && Boolean(snap[e.id]) !== e.on) n++; });
    return n;
  }

  /* ----- 画面 ----- */
  function fpEnsure() {
    let win = document.getElementById('st-bs-fp');
    if (win) return win;
    win = document.createElement('section');
    win.id = 'st-bs-fp';
    win.className = 'st-bs-fp';
    win.setAttribute('aria-label', '开关方案面板');
    win.innerHTML = `
      ${['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'].map((d) => `<div class="st-bs-fp-rz" data-d="${d}"></div>`).join('')}
      <div class="st-bs-fp-hd"><span class="st-bs-fp-grip"></span>
        <button type="button" class="st-bs-fp-sq" data-fp="back" aria-label="返回列表" hidden>${FP_ICON.back}</button>
        <div class="st-bs-fp-title">开关方案</div>
        <div class="fp-mode">
          <button type="button" class="fp-mode-pill" data-fp="mode" aria-expanded="false" title="切换预设 / 世界书"><span>预设</span></button>
          <div class="fp-mode-opts" role="radiogroup" aria-label="切换预设 / 世界书">
            <button type="button" class="fp-mode-opt" role="radio" data-fpmode="preset" aria-checked="true">预设</button>
            <span class="fp-mode-sep" aria-hidden="true"></span>
            <button type="button" class="fp-mode-opt" role="radio" data-fpmode="world" aria-checked="false">世界书</button>
          </div>
        </div>
        <button type="button" class="st-bs-fp-sq" data-fp="min" aria-label="缩小成胶囊" title="缩小">${FP_ICON.min}</button>
        <button type="button" class="st-bs-fp-sq" data-fp="close" aria-label="关闭面板" title="关闭">${FP_ICON.close}</button>
      </div>
      <div class="st-bs-fp-body"></div>
      <div class="st-bs-fp-foot"><span>预设有改动，还没保存</span>
        <button type="button" class="st-bs-fp-btn" data-fp="undo">撤销改动</button>
        <button type="button" class="st-bs-fp-btn pri" data-fp="save">保存预设</button>
      </div>
      <svg class="st-bs-fp-goo-defs" width="0" height="0" aria-hidden="true" focusable="false"><defs>
        <filter id="st-fp-goo" x="-20%" y="-20%" width="140%" height="140%">
          <feGaussianBlur in="SourceGraphic" stdDeviation="6" result="blur"/>
          <feColorMatrix in="blur" mode="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 21 -8.5" result="goo"/>
        </filter></defs></svg>`;
    stopDrawerClose(win);
    document.documentElement.appendChild(win);

    const pill = document.createElement('button');
    pill.type = 'button';
    pill.id = 'st-bs-fp-pill';
    pill.className = 'st-bs-fp-pill';
    pill.setAttribute('aria-label', '展开开关方案面板');
    pill.innerHTML = `${FP_ICON.pill}<span>开关方案</span>`;
    stopDrawerClose(pill);
    document.documentElement.appendChild(pill);

    fpBindWindow(win, pill);
    return win;
  }

  const fpMaxW = () => Math.min(FP_LIM.maxW, window.innerWidth - 8);
  const fpMaxH = () => Math.min(FP_LIM.maxH, Math.round(window.innerHeight * 0.85));
  function fpSetSize(win, w, h) {
    w = Math.round(Math.max(Math.min(FP_LIM.minW, fpMaxW()), Math.min(fpMaxW(), w)));
    h = Math.round(Math.max(Math.min(FP_LIM.minH, fpMaxH()), Math.min(fpMaxH(), h)));
    win.style.width = `${w}px`; win.style.height = `${h}px`;
    return [w, h];
  }
  const fpClamp = (el, x, y) => [
    Math.max(4, Math.min(window.innerWidth - el.offsetWidth - 4, x)),
    Math.max(4, Math.min(window.innerHeight - el.offsetHeight - 4, y)),
  ];
  function fpPlace(el, x, y) { [x, y] = fpClamp(el, x, y); el.style.left = `${x}px`; el.style.top = `${y}px`; }
  function fpRemember(win) { const ui = fpUi(); ui.fpPos = [win.offsetLeft, win.offsetTop]; ui.fpSize = [win.offsetWidth, win.offsetHeight]; saveRecords(); }

  function fpDrag(handle, el, onEnd) {
    handle.addEventListener('pointerdown', (e) => {
      if (e.button > 0 || e.target.closest('button')) { if (handle !== el) return; }
      const sx = e.clientX, sy = e.clientY, ox = el.offsetLeft, oy = el.offsetTop;
      let moved = false;
      handle.setPointerCapture?.(e.pointerId);
      const mv = (m) => {
        if (!moved && Math.abs(m.clientX - sx) + Math.abs(m.clientY - sy) < 6) return;
        moved = true;
        const [x, y] = fpClamp(el, ox + m.clientX - sx, oy + m.clientY - sy);
        el.style.left = `${x}px`; el.style.top = `${y}px`;
      };
      const up = () => {
        handle.removeEventListener('pointermove', mv); handle.removeEventListener('pointerup', up); handle.removeEventListener('pointercancel', up);
        onEnd?.(moved);
      };
      handle.addEventListener('pointermove', mv); handle.addEventListener('pointerup', up); handle.addEventListener('pointercancel', up);
    });
  }

  function fpBindWindow(win, pill) {
    fpDrag(win.querySelector('.st-bs-fp-hd'), win, (moved) => { if (moved) fpRemember(win); });
    fpDrag(pill, pill, (moved) => { if (!moved) fpOpen({ fromPill: true }); });

    win.querySelectorAll('.st-bs-fp-rz').forEach((hd) => hd.addEventListener('pointerdown', (e) => {
      e.preventDefault(); e.stopPropagation();
      const d = hd.dataset.d, sx = e.clientX, sy = e.clientY;
      const r = { x: win.offsetLeft, y: win.offsetTop, w: win.offsetWidth, h: win.offsetHeight };
      hd.setPointerCapture?.(e.pointerId);
      win.classList.add('is-sizing');
      const mv = (m) => {
        const dx = m.clientX - sx, dy = m.clientY - sy;
        let w = r.w + (d.includes('e') ? dx : d.includes('w') ? -dx : 0);
        let h = r.h + (d.includes('s') ? dy : d.includes('n') ? -dy : 0);
        if (d.includes('e')) w = Math.min(w, window.innerWidth - 4 - r.x);
        if (d.includes('s')) h = Math.min(h, window.innerHeight - 4 - r.y);
        if (d.includes('w')) w = Math.min(w, r.x + r.w - 4);
        if (d.includes('n')) h = Math.min(h, r.y + r.h - 4);
        [w, h] = fpSetSize(win, w, h);
        win.style.left = `${d.includes('w') ? r.x + r.w - w : r.x}px`;
        win.style.top = `${d.includes('n') ? r.y + r.h - h : r.y}px`;
      };
      const up = () => {
        hd.removeEventListener('pointermove', mv); hd.removeEventListener('pointerup', up); hd.removeEventListener('pointercancel', up);
        win.classList.remove('is-sizing'); fpRemember(win);
      };
      hd.addEventListener('pointermove', mv); hd.addEventListener('pointerup', up); hd.addEventListener('pointercancel', up);
    }));

    win.addEventListener('click', (e) => {
      // 点到别处：模式选项、筛选球自动收回；搜索框没字也收起（放大镜不动）
      const mode = win.querySelector('.fp-mode');
      if (mode.classList.contains('is-open') && !e.target.closest('.fp-mode')) fpModeOpen(false);
      const goo = win.querySelector('.fp-goo-wrap.is-open');
      if (goo && !e.target.closest('.fp-goo-wrap')) fpGooOpen(false);
      const sp = win.querySelector('.fp-srch-pill.is-open');
      if (sp && !e.target.closest('.fp-srch-pill') && !fp.q[fp.tab].trim()) fpSrchOpen(false);
      // 刚在胶囊条 / 抽屉把手上滑过：松手后紧跟的那次 click 不算
            if (performance.now() < fp.swallow && e.target.closest('.fp-bar, .fp-drawer-handle, .st-bs-fp-ent')) return;
      if (fp.openSwId && !e.target.closest('.fp-ent-acts')) { fpCloseSwipe(); return; }
      // 书单弹层开着：点它以外的地方只是把它关掉，这一下不做别的（免得误点到条目开关）
      if (fp.dd && win.querySelector('.fp-bar > .st-bs-fp-ddp') && !e.target.closest('.st-bs-fp-ddp, [data-fp="dd"]')) {
        fp.dd = false; fp.ddq = '';
        fpRender();
        return;
      }
      // 条目列表变暗时点它：收回上面的控制抽屉
      if (e.target.closest('.fp-list-veil')) return fpDrawerOpen(false);
      const b = e.target.closest('button');
      if (!b || !win.contains(b)) return;
      const act = b.dataset.fp;
      if (act === 'drawer') { if (performance.now() < fp.swallow) return; return fpDrawerOpen(!fp.drawer); }
      if (act === 'mode') return fpModeOpen(!mode.classList.contains('is-open'));
      if (b.dataset.fpmode) {
        fpModeOpen(false);
        if (b.dataset.fpmode === fp.tab) return;
        fp.tab = b.dataset.fpmode; fp.view = 'list'; fp.dd = false; fp.scdd = false; fp.scnew = false; fp.scUndo = null; fp.keepScroll = false;
        fpRender();
        return;
      }
      if (act === 'srch') { fpSrchOpen(!b.closest('.fp-srch-pill').classList.contains('is-open'), true); return; }
      if (act === 'goo') { fpGooOpen(!b.closest('.fp-goo-wrap').classList.contains('is-open')); return; }
      if (act === 'close') return fpClose();
      if (act === 'min') {
        pill.style.left = `${win.offsetLeft}px`; pill.style.top = `${win.offsetTop}px`;
        win.classList.remove('open'); pill.classList.add('open');
        return;
      }
      if (act === 'back') {
        if (fpDirty() && !window.confirm('改了的内容还没保存，确定不要了吗？')) return;
        fp.draft = null; fp.view = 'list';
        fpRender().then(() => { const l = fpListEl(); if (l) l.scrollTop = fp.scroll; });
        return;
      }
      if (act === 'save') { document.getElementById('update_oai_preset')?.click(); setTimeout(fpRender, 900); return; }
      if (act === 'undo') { fpUndoPreset(); return fpRender(); }
      fpBodyClick(b);
    });
    fpPullBind(win);
    fpRowGestureBind(win);
    const body = win.querySelector('.st-bs-fp-body');
    body.addEventListener('scroll', () => fpCloseSwipe(), true);
    // 中文输入法组词期间（拼音还没上屏）不过滤、不重画，免得输入框被换掉打断组词；上屏后再按最终的字过滤
    body.addEventListener('compositionstart', (e) => { if (fpIsSearch(e.target)) fp.ime = true; });
    body.addEventListener('compositionend', (e) => { if (!fpIsSearch(e.target)) return; fp.ime = false; fpSearchInput(e.target); });
    body.addEventListener('input', (e) => {
      const t = e.target;
      if (fpIsSearch(t)) { if (!e.isComposing && !fp.ime) fpSearchInput(t); }
      else if (t.dataset.fpfq != null) { fp.fq = t.value; fp.fi = 0; fpFind(true); }
      else if (t.dataset.fpedit != null && fp.draft) { fp.draft.content = fpReadBox(t); fpDirtyBar(); }
      else if (t.dataset.fpname != null && fp.draft) { fp.draft.name = t.value; fpDirtyBar(); }
      else if (t.dataset.fpkey != null && fp.draft) {
        if (t.value.includes('，')) { const c = t.selectionStart; t.value = fpHalfComma(t.value); try { t.setSelectionRange(c, c); } catch (_) { /* 无所谓 */ } }
        fp.draft.keys[Number(t.dataset.fpkey)] = t.value;
        fpDirtyBar();
      }
    });
    body.addEventListener('keydown', (e) => {
      if (e.target.dataset.fpfq != null && e.key === 'Enter') { e.preventDefault(); fpFindStep(e.shiftKey ? -1 : 1); }
      if (e.target.dataset.fpnew != null && e.key === 'Enter' && !e.isComposing) { e.preventDefault(); fpSchemeNew(); }
      if (e.target.dataset.fpname != null && e.key === 'Enter' && !e.isComposing) { e.preventDefault(); e.target.blur(); }
    });
  }

  const fpListEl = () => document.querySelector('#st-bs-fp .st-bs-fp-list');
  // 预览的草稿：名字、内容、触发词都先改在这里，点「保存」才写回去
  const fpNewDraft = (e) => ({ id: e.id, name: e.rawName ?? e.name, content: e.content, keys: (e.keys || ['', '']).slice() });

  /* ----- 只切 CSS 类的小交互（不重画面板，动画才完整） ----- */
  function fpModeOpen(open) {
    const m = document.querySelector('#st-bs-fp .fp-mode');
    if (!m) return;
    m.classList.toggle('is-open', open);
    m.querySelector('.fp-mode-pill').setAttribute('aria-expanded', String(open));
  }
  // 播一次动画；面板重画后按钮是新的，记下开始时间，新按钮从同一进度接着播
  function fpPlayAnim(el, ms, elapsed = 0) {
    if (!el) return;
    el.classList.remove('is-anim');
    el.style.setProperty('--fp-ad', `${-elapsed}ms`);
    void el.offsetWidth;
    el.classList.add('is-anim');
    clearTimeout(el._fpT);
    el._fpT = setTimeout(() => { el.classList.remove('is-anim'); el.style.removeProperty('--fp-ad'); }, Math.max(0, ms - elapsed));
  }
  function fpAnimLater(sel, ms) { fp.anim = { sel, ms, t: performance.now() }; fpPlayAnim(document.querySelector(`#st-bs-fp ${sel}`), ms); }
  function fpAnimResume() {
    const a = fp.anim;
    if (!a) return;
    const el = document.querySelector(`#st-bs-fp ${a.sel}`), gone = performance.now() - a.t;
    if (gone >= a.ms) { fp.anim = null; return; }
    if (el && !el.classList.contains('is-anim')) fpPlayAnim(el, a.ms, gone);
  }
  function fpSrchOpen(open, anim = false) {
    const pill = document.querySelector('#st-bs-fp .fp-srch-pill');
    if (!pill || pill.classList.contains('is-open') === open) return;
    fp.so[fp.tab] = open;
    pill.classList.toggle('is-open', open);
    pill.closest('.fp-bar')?.classList.toggle('srch-open', open);
    if (open && fp.drawer) fpDrawerOpen(false);
    if (open) fpPopClose();
    const trig = pill.querySelector('.fp-srch-trig'), inp = pill.querySelector('input');
    trig.setAttribute('aria-expanded', String(open));
    // 两拍：搜索胶囊先丝滑长满（放大镜不动），停稳后放大镜再原地扫一下；收起时不扫
    clearTimeout(fp.magT);
    pill.classList.remove('is-grow');
    if (pill._fpEnd) { pill.removeEventListener('transitionend', pill._fpEnd); pill._fpEnd = null; }
    if (open && anim) {
      pill.classList.add('is-grow');
      const go = () => {
        clearTimeout(fp.magT);
        if (pill._fpEnd) { pill.removeEventListener('transitionend', pill._fpEnd); pill._fpEnd = null; }
        pill.classList.remove('is-grow');
        if (trig.isConnected && pill.classList.contains('is-open')) fpPlayAnim(trig, 650);
      };
      pill._fpEnd = (ev) => { if (ev.target === pill && ev.propertyName === 'width') go(); };
      pill.addEventListener('transitionend', pill._fpEnd);
      fp.magT = setTimeout(go, 720);
    } else if (!open) {
      trig.classList.remove('is-anim'); clearTimeout(trig._fpT);
      // 刚点收起时鼠标还停在放大镜上：等移开后才恢复悬停扫描
      pill.classList.add('is-shut');
      trig.addEventListener('pointerleave', () => pill.classList.remove('is-shut'), { once: true });
    }
    if (open) {
      fpGooOpen(false);
      // 直接在点击里聚焦，iPhone 才会弹键盘；preventScroll 免得长出来时页面乱跳
      try { inp.focus({ preventScroll: true }); } catch (_) { inp.focus(); }
    } else inp.blur();
  }
  const fpGooMain = (open, val) => (open || val === 'none'
    ? `<span class="ic-wrap ic-plus">${FP_ICON.plusB}</span>`
    : `<span class="ic-wrap">${FP_PHASE[val]}</span>`);
  function fpGooOpen(open) {
    const wrap = document.querySelector('#st-bs-fp .fp-goo-wrap');
    if (!wrap || wrap.classList.contains('is-open') === open) return;
    const main = wrap.querySelector('.fp-goo-btn[data-k="main"]');
    // 先换成「+」再加类，「+」转成「×」的过渡才看得到
    main.innerHTML = fpGooMain(open, wrap.dataset.val);
    void main.offsetWidth;
    wrap.classList.toggle('is-open', open);
    main.setAttribute('aria-expanded', String(open));
    main.setAttribute('aria-label', open ? '收起筛选' : '展开筛选');
    if (open) fpPopClose();
    // 打开筛选球时，没字的搜索框顺便收起（放大镜不动）
    if (open && !fp.q[fp.tab].trim()) fpSrchOpen(false);
  }
  // 关掉胶囊条下的书单弹层（不重画，直接拿掉）
  function fpPopClose() {
    if (!fp.dd) return;
    fp.dd = false; fp.ddq = '';
    document.querySelector('#st-bs-fp .fp-bar > .st-bs-fp-ddp')?.remove();
    document.querySelector('#st-bs-fp .fp-bar')?.classList.remove('is-book');
    document.querySelectorAll('#st-bs-fp .fp-bar [data-fp="dd"]').forEach((x) => x.setAttribute('aria-expanded', 'false'));
  }
  // 书单弹层最多到面板底部（键盘弹起面板变矮时也跟着算）
  function fpPopMax() {
    const win = document.getElementById('st-bs-fp'), bar = win?.querySelector('.fp-bar');
    const body = win?.querySelector('.st-bs-fp-body');
    if (!bar || !body) return;
    const room = body.getBoundingClientRect().bottom - bar.getBoundingClientRect().bottom - 12;
    bar.style.setProperty('--fp-pop-max', `${Math.max(120, Math.floor(room))}px`);
  }

  /* ----- 控制抽屉：点胶囊名称区开合，或按住名称区 / 抽屉把手跟手拉 ----- */
  const fpDrawerParts = () => {
    const win = document.getElementById('st-bs-fp');
    const dr = win?.querySelector('.fp-drawer');
    return dr ? { win, dr, inner: dr.firstElementChild, wrap: win.querySelector('.fp-list-wrap'), bar: win.querySelector('.fp-bar'), body: dr.parentElement } : null;
  };
  // 抽屉完全展开的高度：内容多高就多高，但给下面的条目列表至少留一截
  // 实测抽屉静止时（height:auto）的高度：动画就停在这里，播完换成 auto 不会再跳
  function fpDrawerFull(p) {
    const prev = p.dr.style.height;
    p.dr.classList.remove('is-anim');
    p.wrap?.classList.remove('is-anim');
    p.dr.style.height = 'auto';
    const h = p.dr.offsetHeight;
    p.dr.style.height = prev;
    void p.dr.offsetHeight;
    return Math.max(1, h);
  }
  function fpDrawerProgress(p, prog, h) {
    const c = Math.max(0, Math.min(1, prog));
    p.dr.style.height = `${Math.max(0, h)}px`;
    p.inner.style.setProperty('--p', c.toFixed(3));
    p.wrap?.style.setProperty('--dim', c.toFixed(3));
  }
  function fpDrawerOpen(open, animate = true) {
    const p = fpDrawerParts();
    const had = !open && (fp.dd || fp.scdd || fp.scnew);
    fp.drawer = open;
    if (!open) { fp.dd = false; fp.scdd = false; fp.scnew = false; }
    if (!p) return;
    if (open) {
      fpSrchOpen(false); fpGooOpen(false);
      fpPopClose();
    }
    const full = fpDrawerFull(p);
    if (!open && p.dr.style.height === 'auto') { p.dr.style.height = `${p.dr.offsetHeight}px`; void p.dr.offsetHeight; }
    p.dr.classList.toggle('is-anim', animate);
    p.wrap?.classList.toggle('is-anim', animate);
    p.dr.classList.toggle('is-open', open);
    p.bar?.classList.toggle('drawer-open', open);
    const pill = p.bar?.querySelector('.fp-pull-pill');
    pill?.classList.toggle('is-open', open);
    pill?.setAttribute('aria-expanded', String(open));
    p.wrap?.classList.toggle('is-dimmed', open);
    fpDrawerProgress(p, open ? 1 : 0, open ? full : 0);
    clearTimeout(fp.drawerT);
    fp.drawerT = setTimeout(() => {
      if (fp.drawerDrag) return;
      const q = fpDrawerParts();
      if (open && fp.drawer && q) q.dr.style.height = 'auto';
      // 收起时把开着的下拉也一起关掉（等动画播完再重画，免得跳一下）
      if (had && !fp.drawer) fpRender();
    }, animate ? 440 : 0);
  }
  // 胶囊条右侧按钮：左滑展开 / 右滑收起（预设页、世界书页共用一个状态，记在设置里）
  function fpActsOpen(open, animate = true) {
    fp.acts = open;
    fpUi().fpActs = open;
    // 只存设置，不走 saveRecords（它会顺带重画面板，刚弹开的筛选球会被收回去）
    (getCtx().saveSettingsDebounced || window.saveSettingsDebounced)?.();
    const bar = document.querySelector('#st-bs-fp .fp-bar');
    clearTimeout(fp.actT);
    if (!bar || !bar.querySelector('.fp-bar-acts')) return;
    bar.classList.toggle('is-snap', animate);
    bar.classList.remove('act-full');
    bar.style.setProperty('--act-p', open ? '1' : '0');
    // 完全滑出后按钮槽才不裁切，筛选球上下弹出来才完整
    if (open) fp.actT = setTimeout(() => { if (fp.acts) document.querySelector('#st-bs-fp .fp-bar')?.classList.add('act-full'); }, animate ? 380 : 0);
  }
  // 按钮槽实际要多宽（主题字号不同也不裁掉按钮）
  function fpActMeasure() {
    const bar = document.querySelector('#st-bs-fp .fp-bar'), inn = bar?.querySelector('.fp-bar-acts-in');
    if (inn && inn.offsetWidth) bar.style.setProperty('--act-w', `${Math.ceil(inn.offsetWidth)}px`);
  }

  // 胶囊条和抽屉把手上的手势，先按方向锁定再动，互不打架：
  // 移动 < 8px 算轻点（交给 click）；|dx| ≥ |dy| × 1.15 是横滑（按钮滑出 / 收回）；否则是竖拉（只有名称区和把手能拉抽屉）
  function fpPullBind(win) {
    win.addEventListener('pointerdown', (e) => {
      if (e.button && e.button !== 0) return;
      const t = e.target;
      const handle = t.closest?.('.fp-drawer-handle'), bar = t.closest?.('.fp-bar');
      if (!handle && !bar) return;
      if (bar && t.closest('.st-bs-fp-ddp')) return; // 书单弹层里自己滚
      const pill = t.closest('.fp-pull-pill');
      const srch = bar?.classList.contains('srch-open');
      fp.g = {
        id: e.pointerId, sx: e.clientX, sy: e.clientY, axis: null,
        lx: e.clientX, lt: performance.now(), vx: 0, startP: fp.acts ? 1 : 0, handle: Boolean(handle),
        // 搜索框正在输入、筛选球正弹着时不认横滑
        hOk: Boolean(bar && !srch && bar.querySelector('.fp-bar-acts') && !bar.querySelector('.fp-goo-wrap.is-open')),
        vOk: Boolean(handle || (pill && !srch && !pill.classList.contains('is-nobook'))),
      };
    });
    win.addEventListener('pointermove', (e) => {
      const g = fp.g;
      if (!g || e.pointerId !== g.id) return;
      const dx = e.clientX - g.sx, dy = e.clientY - g.sy;
      if (!g.axis) {
        if (Math.hypot(dx, dy) < 8) return;
        const horiz = Math.abs(dx) >= Math.abs(dy) * 1.15;
        if (horiz && g.hOk) {
          g.axis = 'x';
          const bar = document.querySelector('#st-bs-fp .fp-bar');
          try { bar?.setPointerCapture(e.pointerId); } catch (_) { /* 无所谓 */ }
          bar?.classList.remove('is-snap', 'act-full');
          clearTimeout(fp.actT);
        } else if (!horiz && g.vOk) {
          const p = fpDrawerParts();
          if (!p) { g.axis = 'none'; return; }
          g.axis = 'y';
          try { (g.handle ? p.inner.querySelector('.fp-drawer-handle') : p.bar)?.setPointerCapture(e.pointerId); } catch (_) { /* 无所谓 */ }
          clearTimeout(fp.drawerT);
          if (!fp.drawer) { fpSrchOpen(false); fpGooOpen(false); }
          const d = { id: e.pointerId, sy: g.sy, ly: e.clientY, lt: performance.now(), vy: 0, startH: 0, full: 0, moved: true };
          d.startH = fp.drawer ? p.dr.offsetHeight : 0;
          d.full = fpDrawerFull(p);
          p.dr.style.height = `${d.startH}px`;
          p.dr.classList.remove('is-anim');
          p.wrap?.classList.remove('is-anim');
          fp.drawerDrag = d;
        } else { g.axis = 'none'; return; }
      }
      if (g.axis === 'x') {
        const bar = document.querySelector('#st-bs-fp .fp-bar');
        if (!bar) return;
        const now = performance.now();
        g.vx = (e.clientX - g.lx) / Math.max(1, now - g.lt);
        g.lx = e.clientX; g.lt = now;
        const w = parseFloat(bar.style.getPropertyValue('--act-w')) || 82;
        let raw = g.startP - dx / w;
        if (raw > 1) raw = 1 + (raw - 1) * 0.16;
        if (raw < 0) raw = 0;
        bar.style.setProperty('--act-p', raw.toFixed(3));
        return;
      }
      if (g.axis === 'y') {
        const d = fp.drawerDrag, p = fpDrawerParts();
        if (!d || !p) return;
        const now = performance.now();
        d.vy = (e.clientY - d.ly) / Math.max(1, now - d.lt);
        d.ly = e.clientY; d.lt = now;
        const raw = d.startH + dy;
        const h = raw > d.full ? d.full + (raw - d.full) * 0.22 : Math.max(0, raw);
        fpDrawerProgress(p, h / Math.max(1, d.full), h);
      }
    });
    const finish = (e) => {
      const g = fp.g;
      if (!g || e.pointerId !== g.id) return;
      fp.g = null;
      if (!g.axis) return; // 没滑动就是轻点，交给 click
      fp.swallow = performance.now() + 400;
      if (g.axis === 'x') {
        const bar = document.querySelector('#st-bs-fp .fp-bar');
        const cur = parseFloat(bar?.style.getPropertyValue('--act-p')) || 0;
        let open;
        if (g.vx < -0.3) open = true;
        else if (g.vx > 0.3) open = false;
        else open = g.startP ? cur > 0.65 : cur > 0.35;
        fpActsOpen(open, true);
        return;
      }
      if (g.axis !== 'y') return;
      const d = fp.drawerDrag;
      fp.drawerDrag = null;
      if (!d) return;
      const p = fpDrawerParts();
      const prog = p ? p.dr.offsetHeight / Math.max(1, d.full) : 0;
      let open;
      if (d.vy > 0.35) open = true;
      else if (d.vy < -0.35) open = false;
      else open = fp.drawer ? prog > 0.68 : prog > 0.32;
      fpDrawerOpen(open, true);
    };
    win.addEventListener('pointerup', finish);
    win.addEventListener('pointercancel', finish);
  }

  function fpCloseSwipe(exceptId) {
    if (!fp.openSwId || fp.openSwId === exceptId) return;
    const prev = Array.from(document.querySelectorAll('#st-bs-fp .st-bs-fp-ent')).find((x) => x.dataset.id === fp.openSwId);
    if (prev) { prev.classList.add('sw-snap'); prev.classList.remove('sw-open'); prev.style.setProperty('--sx', '0'); }
    fp.openSwId = null;
  }

  // 条目手势：1. 预设页按住左侧「≡」仅组内上下拖拽排序；2. 预设/世界书条目左滑露出复制与删除
  function fpRowGestureBind(win) {
    win.addEventListener('pointerdown', (e) => {
      if (e.button && e.button !== 0) return;
      if (fp.view !== 'list') return;

      const hd = e.target.closest?.('.fp-drag-hd');
      if (hd && fp.tab === 'preset' && !win.classList.contains('no-sort')) {
        e.preventDefault();
        fpCloseSwipe();
        const rowEl = hd.closest('.st-bs-fp-ent'), gl = rowEl?.closest('.st-bs-fp-gl');
        if (!rowEl || !gl) return;
        try { hd.setPointerCapture(e.pointerId); } catch (_) { /* 无所谓 */ }
        rowEl.classList.add('is-dragging');
        fp.rowDrag = { id: e.pointerId, hd, rowEl, gl, entryId: rowEl.dataset.id, originY: e.clientY, moved: false };
        return;
      }

      const ent = e.target.closest?.('.st-bs-fp-ent');
      if (ent && ent.dataset.canAct === '1' && !e.target.closest('.fp-ent-acts')) {
        const wasOpen = fp.openSwId === ent.dataset.id;
        if (!wasOpen) fpCloseSwipe();
        fp.rowSw = { id: e.pointerId, ent, sx: e.clientX, sy: e.clientY, lx: e.clientX, lt: performance.now(), vx: 0, axis: null, sp: wasOpen ? 1 : 0 };
      }
    });

    win.addEventListener('pointermove', (e) => {
      if (fp.rowDrag && e.pointerId === fp.rowDrag.id) {
        const d = fp.rowDrag, glRect = d.gl.getBoundingClientRect();
        let dy = e.clientY - d.originY;
        const rowRect = d.rowEl.getBoundingClientRect();
        const naturalTop = rowRect.top - (parseFloat(d.rowEl.dataset.ty) || 0);
        const minDy = glRect.top - naturalTop;
        const maxDy = glRect.bottom - (naturalTop + rowRect.height);
        dy = Math.max(minDy, Math.min(maxDy, dy));
        d.rowEl.dataset.ty = dy;
        d.rowEl.style.transform = `translateY(${dy}px)`;

        const midY = naturalTop + dy + rowRect.height / 2;
        const prev = d.rowEl.previousElementSibling;
        const next = d.rowEl.nextElementSibling;
        if (prev && midY < prev.getBoundingClientRect().top + prev.offsetHeight / 2) {
          const h = prev.offsetHeight;
          d.gl.insertBefore(d.rowEl, prev);
          fpSwapPresetOrder(d.entryId, prev.dataset.id);
          d.originY -= h; d.moved = true;
          const ndy = e.clientY - d.originY;
          d.rowEl.dataset.ty = ndy; d.rowEl.style.transform = `translateY(${ndy}px)`;
        } else if (next && midY > next.getBoundingClientRect().top + next.offsetHeight / 2) {
          const h = next.offsetHeight;
          d.gl.insertBefore(next, d.rowEl);
          fpSwapPresetOrder(d.entryId, next.dataset.id);
          d.originY += h; d.moved = true;
          const ndy = e.clientY - d.originY;
          d.rowEl.dataset.ty = ndy; d.rowEl.style.transform = `translateY(${ndy}px)`;
        }
        return;
      }

      if (fp.rowSw && e.pointerId === fp.rowSw.id) {
        const s = fp.rowSw, dx = e.clientX - s.sx, dy = e.clientY - s.sy;
        if (!s.axis) {
          if (Math.hypot(dx, dy) < 8) return;
          s.axis = Math.abs(dx) >= Math.abs(dy) * 1.15 ? 'x' : 'y';
          if (s.axis === 'x') {
            try { s.ent.setPointerCapture(e.pointerId); } catch (_) { /* 无所谓 */ }
            s.ent.classList.remove('sw-snap');
          }
        }
        if (s.axis === 'x') {
          const now = performance.now();
          s.vx = (e.clientX - s.lx) / Math.max(1, now - s.lt); s.lx = e.clientX; s.lt = now;
          let p = s.sp + (-dx / 78);
          if (p > 1) p = 1 + (p - 1) * 0.18;
          if (p < 0) p = 0;
          s.ent.style.setProperty('--sx', p.toFixed(3));
        }
      }
    });

    const endRow = (e) => {
      if (fp.rowDrag && e.pointerId === fp.rowDrag.id) {
        const d = fp.rowDrag; fp.rowDrag = null;
        d.rowEl.classList.remove('is-dragging');
        d.rowEl.style.transform = ''; delete d.rowEl.dataset.ty;
        fp.swallow = performance.now() + 260;
        if (d.moved) {
          const pm = getPM();
          pm?.render?.(false); pm?.saveServiceSettings?.();
          fpRender();
          notify('success', '已调整组内顺序');
        }
        return;
      }
      if (fp.rowSw && e.pointerId === fp.rowSw.id) {
        const s = fp.rowSw; fp.rowSw = null;
        if (s.axis !== 'x') return;
        fp.swallow = performance.now() + 300;
        const cur = parseFloat(s.ent.style.getPropertyValue('--sx')) || 0;
        const open = s.vx < -0.28 ? true : (s.vx > 0.28 ? false : (s.sp ? cur > 0.65 : cur > 0.35));
        s.ent.classList.add('sw-snap');
        s.ent.classList.toggle('sw-open', open);
        s.ent.style.setProperty('--sx', open ? '1' : '0');
        fp.openSwId = open ? s.ent.dataset.id : null;
      }
    };
    win.addEventListener('pointerup', endRow);
    win.addEventListener('pointercancel', endRow);
  }
  const fpCurEntry = () => (fp.tab === 'preset' ? fpPresetEntries() : (fp.world?.entries || [])).find((x) => x.id === fp.pv);

  async function fpSchemeNew() {
    const inp = document.querySelector('#st-bs-fp [data-fpnew]');
    const name = inp?.value.trim();
    if (!name) { notify('warning', '请输入方案名字'); inp?.focus(); return; }
    const { mode, target } = fpSchemeTarget();
    if (!target) return;
    const exists = hasOwn(fpSchemes(mode, target), name);
    if (exists && !window.confirm(`方案「${name}」已经有了，要用现在的开关覆盖它吗？`)) return;
    await saveScheme(mode, target, name);
    fp.scnew = false; fp.scdd = false; fp.scUndo = null;
    fpRender();
  }

  // 面板很矮时抽屉里放不下：刚展开的下拉列表滚进抽屉的可见范围
  function fpDdReveal() {
    const inner = document.querySelector('#st-bs-fp .fp-drawer-inner');
    const dd = inner?.querySelector('.st-bs-fp-scl');
    if (!dd) return;
    const ir = inner.getBoundingClientRect(), r = dd.getBoundingClientRect();
    if (r.bottom > ir.bottom) inner.scrollTop += Math.min(r.bottom - ir.bottom, r.top - ir.top - 4);
  }

  // 抽屉里的方案下拉至少露出 3 项；不足 3 项就按全部的高度（选书 / 选预设已挪到胶囊下的弹层，不在抽屉里）
  function fpDdMin() {
    const inner = document.querySelector('#st-bs-fp .fp-drawer-inner');
    if (!inner) return;
    inner.querySelectorAll('.st-bs-fp-scl').forEach((box) => {
      const items = Array.from(box.querySelectorAll('button[role="option"]'));
      const last = items[Math.min(2, items.length - 1)] || box.lastElementChild;
      if (!last) return;
      const pad = parseFloat(getComputedStyle(box).paddingBottom) || 0;
      const need = last.getBoundingClientRect().bottom - box.getBoundingClientRect().top + box.scrollTop + pad + 2;
      const max = parseFloat(getComputedStyle(box).maxHeight) || need;
      box.style.minHeight = `${Math.ceil(Math.min(need, max))}px`;
    });
  }

  async function fpBodyClick(b) {
    const list = fpListEl();
    if (b.dataset.dup) { fpCloseSwipe(); return fp.tab === 'preset' ? fpDupPreset(b.dataset.dup) : fpDupWorld(b.dataset.dup); }
    if (b.dataset.del) { fpCloseSwipe(); return fp.tab === 'preset' ? fpDelPreset(b.dataset.del) : fpDelWorld(b.dataset.del); }
    if (b.dataset.sw) {
      if (b.disabled) return;
      const id = b.dataset.sw, on = b.getAttribute('aria-checked') !== 'true';
      fp.scUndo = null;
      if (fp.tab === 'preset') fpTogglePreset(id, on);
      else { await fpToggleWorld(id, on); await fpLoadWorld(fp.world?.book); }
      return fpRender();
    }
    if (b.dataset.pv) {
      fp.scroll = list ? list.scrollTop : 0; fp.view = 'preview'; fp.pv = b.dataset.pv;
      const e = fpCurEntry();
      fp.draft = e ? fpNewDraft(e) : null;
      fp.fq = fp.q[fp.tab].trim(); fp.fi = 0;
      return fpRender();
    }
    if (b.dataset.g != null) {
      const k = `${fp.tab}:${b.dataset.g}`, grp = b.closest('.st-bs-fp-grp');
      // 吸在顶上的分组名被点了：折起来后把这个分组拉回视野
      const stuck = list && grp && grp.getBoundingClientRect().top < list.getBoundingClientRect().top - 1;
      const fs = fpFolds(), folding = !fs.has(k);
      folding ? fs.add(k) : fs.delete(k);
      await fpRender();
      const l2 = fpListEl();
      if (stuck && folding && l2) {
        const g = Array.from(l2.querySelectorAll('.st-bs-fp-grp[data-gk]')).find((x) => x.dataset.gk === b.dataset.g);
        if (g) l2.scrollTop = Math.max(0, g.getBoundingClientRect().top - l2.getBoundingClientRect().top + l2.scrollTop);
      }
      return;
    }
    if (b.dataset.gp) {
      const g = getBaiBaiGroupEls().find((x) => x.getAttribute('data-preset-group-id') === b.dataset.gp);
      const tg = g?.querySelector(':scope > .bai-bai-preset-group-header .bai-bai-preset-group-enable-toggle');
      if (!tg) return notify('warning', '找不到 BaiBai 的分组开关');
      tg.click();
      setTimeout(fpRender, 250);
      return;
    }
    if (b.dataset.fp === 'clr') {
      const inp = b.parentElement.querySelector('input');
      if (inp) { inp.value = ''; inp.focus(); inp.dispatchEvent(new Event('input', { bubbles: true })); }
      return;
    }
    if (b.dataset.fp === 'scdd') { fp.scdd = !fp.scdd; fp.dd = false; fp.scq = ''; fp.scnew = false; await fpRender(); return fpDdReveal(); }
    if (b.dataset.fpp != null) {
      const sel = document.querySelector('#settings_preset_openai');
      if (!sel) return;
      const diff = fpPresetDiff();
      if (diff && diff.length && !window.confirm(`当前预设有 ${diff.length} 处开关改动还没保存，换预设后这些改动会丢掉。继续吗？`)) return;
      fp.dd = false; fp.ddq = ''; fp.scUndo = null; fp.keepScroll = false;
      if (sel.value !== b.dataset.fpp) { sel.value = b.dataset.fpp; sel.dispatchEvent(new Event('change', { bubbles: true })); }
      await fpRender();
      setTimeout(() => { fp.keepScroll = false; fpRender(); }, 700);
      return;
    }
    if (b.dataset.fp === 'scnew') { fp.scnew = true; await fpRender(); document.querySelector('#st-bs-fp [data-fpnew]')?.focus(); return; }
    if (b.dataset.fp === 'scnewx') { fp.scnew = false; return fpRender(); }
    if (b.dataset.fp === 'scnewok') return fpSchemeNew();
    if (b.dataset.fp === 'scsave') {
      const { mode, target } = fpSchemeTarget(), name = fp.scCur;
      if (!target || !name) return;
      const bucket = mode === 'preset' ? getStore().presetSchemes : getStore().worldSchemes;
      const prev = bucket[target]?.[name] ? JSON.parse(JSON.stringify(bucket[target][name])) : null;
      fpAnimLater('[data-fp="scsave"]', 700);
      await saveScheme(mode, target, name);
      fp.scUndo = prev ? { key: `${mode}:${target}`, name, snap: prev } : null;
      return fpRender();
    }
    if (b.dataset.fp === 'scundo') {
      const u = fp.scUndo, { mode, target } = fpSchemeTarget();
      if (!u || u.key !== `${mode}:${target}`) return;
      const bucket = mode === 'preset' ? getStore().presetSchemes : getStore().worldSchemes;
      (bucket[target] ||= {})[u.name] = u.snap;
      persistStore(); refreshSchemeButton(mode);
      fp.scUndo = null;
      notify('info', `方案「${u.name}」已恢复成刷新前的样子`);
      return fpRender();
    }
    if (b.dataset.sc != null) {
      const name = b.dataset.sc;
      fp.scdd = false; fp.scUndo = null;
      if (fp.tab === 'preset') await applyScheme('preset', name);
      else { await applyScheme('world', name, { targetName: fp.world?.book }); await fpLoadWorld(fp.world?.book); }
      return fpRender();
    }
    if (b.dataset.fp === 'foldall') {
      const keys = fp.groupKeys || [];
      const fs = fpFolds(), all = keys.every((k) => fs.has(`preset:${k}`));
      keys.forEach((k) => (all ? fs.delete(`preset:${k}`) : fs.add(`preset:${k}`)));
      fpAnimLater('.fp-fa', 620);
      await fpRender();
      if (!all && fpListEl()) fpListEl().scrollTop = 0;
      return;
    }
    if (b.dataset.fp === 'hl') { setHighlight(!isHighlightOn()); return fpRender(); }
    if (b.dataset.fp === 'findbar') { fpUi().fpFindBar = !fpFindBarOn(); saveRecords(); return fpRender(); }
    if (b.dataset.fp === 'fprev') return fpFindStep(-1);
    if (b.dataset.fp === 'fnext') return fpFindStep(1);
    // 返回：不保存改动，直接回到列表（和左上角返回一样，只是不再问）
    if (b.dataset.fp === 'ecancel') {
      fp.draft = null; fp.view = 'list';
      await fpRender();
      const l = fpListEl(); if (l) l.scrollTop = fp.scroll;
      return;
    }
    if (b.dataset.fp === 'esave') return fpEditSave();
    if (b.dataset.f) { fp.f[fp.tab] = b.dataset.f; fp.fpk[fp.tab] = true; fp.keepScroll = false; fp.gooClosing = true; return fpRender(); }
    if (b.dataset.fp === 'dd') { fpAnimLater('.fp-bar', 1100); fp.dd = !fp.dd; fp.ddq = ''; fp.scdd = false; if (fp.dd) { fpSrchOpen(false); fpGooOpen(false); } await fpRender(); if (fp.dd && !fpTouch()) document.querySelector('#st-bs-fp [data-fpddq]')?.focus(); return; }
    if (b.dataset.book != null) {
      fp.book = b.dataset.book || null; fp.dd = false; fp.scdd = false; fp.scUndo = null; fp.q.world = ''; fp.keepScroll = false;
      await fpLoadWorld(fp.book);
      return fpRender();
    }
    if (b.dataset.bind) {
      if (fp.binding) return; // 上一次还没处理完，连点不算
      fp.binding = true;
      b.classList.add('is-busy');
      try { await fpBind(b.dataset.bind, fp.world?.book); } finally { fp.binding = false; document.querySelectorAll('#st-bs-fp [data-bind].is-busy').forEach((x) => x.classList.remove('is-busy')); }
      return;
    }
  }

    const fpEntryRow = (e) => {
    const isP = fp.tab === 'preset', canAct = !(isP && e.marker), isFresh = e.id === fp.freshId;
    const q = fp.q[fp.tab].trim(), eid = escapeHtml(e.id);
    return `<div class="st-bs-fp-ent sw-snap${e.on ? '' : ' off'}${e.rec ? ' rec' : ''}${isFresh ? ' is-fresh' : ''}" data-id="${eid}" data-can-act="${canAct ? 1 : 0}" style="--sx:0"${e.rec ? ' title="记录表里存着这条"' : ''}>
      ${canAct ? `<div class="fp-ent-acts">
        <button type="button" class="fp-ent-act is-dup" data-dup="${eid}" aria-label="复制" title="复制">${FP_ICON.dup}</button>
        <button type="button" class="fp-ent-act is-del" data-del="${eid}" aria-label="删除" title="删除">${FP_ICON.del}</button>
      </div>` : ''}
      <div class="fp-ent-face">
        ${isP ? `<span class="fp-drag-hd" data-drag="${eid}" aria-label="拖动排序" title="按住上下拖动">${FP_ICON.grip}</span>` : ''}
        <button type="button" class="st-bs-fp-eb" data-pv="${eid}">${e.type ? `<span class="st-bs-fp-dot t-${e.type}" aria-hidden="true"></span>` : ''}
          <span class="st-bs-fp-et"><span class="st-bs-fp-en-row"><span class="st-bs-fp-en">${markHtml(e.name, q)}</span>${isP && e.marker ? '<span class="st-bs-fp-tag">系统</span>' : ''}</span><span class="st-bs-fp-es">${previewHtml(e.content, q)}</span></span></button>
        <button type="button" class="st-bs-fp-sw" role="switch" aria-checked="${e.on}" aria-label="开关：${escapeHtml(e.name)}" data-sw="${eid}"${e.locked ? ' disabled title="酒馆不允许关这个条目"' : ''}><i></i></button>
      </div>
    </div>`;
  };

  // 方案状态：hit = 和现在开关一致的方案；cur =「当前方案」（一致的那个，都不一致就是上次用的那个）
  function fpSchemeState(mode, target, entries) {
    const sc = fpSchemes(mode, target), names = Object.keys(sc);
    const diffs = names.map((n) => [n, fpSchemeDiff(sc[n], entries)]);
    const dmap = new Map(diffs);
    const active = (mode === 'preset' ? getStore().activePresetScheme : getStore().activeWorldScheme)?.[target];
    // 好几个方案都一致时，优先算刚用过的那个
    const hit = (active && dmap.get(active) === 0 ? active : null) || diffs.find(([, d]) => d === 0)?.[0] || null;
    const cur = hit || (active && hasOwn(sc, active) ? active : null);
    return { names, dmap, hit, cur };
  }

  function fpSchemeBlock(mode, target, entries) {
    const { names, dmap, hit, cur } = fpSchemeState(mode, target, entries);
    fp.scCur = cur;
    let status;
    if (!names.length) status = '还没有方案。点上面的方案框，选「新建方案」把当前开关存下来。';
    else if (hit) status = `当前开关与方案「${hit}」一致`;
    else if (cur) status = `比方案「${cur}」改了 ${dmap.get(cur)} 条，点右边刷新键可存进这个方案`;
    else status = '当前开关和所有方案都不一样';
    const undo = fp.scUndo && fp.scUndo.key === `${mode}:${target}` ? ` <button type="button" class="st-bs-fp-link" data-fp="scundo">撤销</button>` : '';
    if (undo) status = `已把当前开关存进方案「${fp.scUndo.name}」`;
    const label = cur || (names.length ? '选择方案' : '还没有方案');
    const tag = cur && cur !== hit ? `<span class="st-bs-fp-tag">改了 ${dmap.get(cur)} 条</span>` : '';
    // 不用原生 <select>：「下拉框美化」之类的脚本会接管所有 select，弹出的列表被面板挡住
    let list = '';
    if (fp.scdd) {
      const q = fp.scq.trim().toLowerCase();
      const shown = names.filter((n) => !q || n.toLowerCase().includes(q));
      const newRow = fp.scnew
        ? `<div class="st-bs-fp-scnew"><input type="text" data-fpnew placeholder="新方案名字（同名会覆盖）" aria-label="新方案名字" autocomplete="off" enterkeyhint="done"><button type="button" class="st-bs-fp-btn" data-fp="scnewx">取消</button><button type="button" class="st-bs-fp-btn pri" data-fp="scnewok">存</button></div>`
        : `<button type="button" class="st-bs-fp-scadd" data-fp="scnew">${FP_ICON.plus}<span class="st-bs-fp-ddn">新建方案（用现在的开关）</span></button>`;
      list = `<div class="st-bs-fp-scl" role="listbox" aria-label="选择方案">${newRow}
        ${names.length > 1 ? fpSearch('data-fpscq', fp.scq, `搜索方案（共 ${names.length} 个）`, '搜索方案') : ''}
        ${shown.map((n) => `<button type="button" role="option" data-sc="${escapeHtml(n)}" aria-selected="${n === hit}">${n === hit ? FP_ICON.check : '<i></i>'}<span class="st-bs-fp-ddn">${escapeHtml(n)}</span><span class="st-bs-fp-gn">${dmap.get(n) === 0 ? '一致' : `差 ${dmap.get(n)} 条`}</span></button>`).join('')}
        ${names.length && !shown.length ? '<div class="st-bs-fp-empty">没有这个方案</div>' : ''}</div>`;
    }
    return `<div class="st-bs-fp-scs"><span>方案</span><div class="st-bs-fp-scf${hit ? ' match' : ''}">
        <button type="button" class="st-bs-fp-scb" data-fp="scdd" aria-haspopup="listbox" aria-expanded="${fp.scdd}"><span class="st-bs-fp-ddn">${escapeHtml(label)}</span>${tag}</button>
        <button type="button" class="st-bs-fp-ic" data-fp="scsave" title="${cur ? `把现在的开关存进方案「${escapeHtml(cur)}」` : '还没有选方案'}" aria-label="把现在的开关存进当前方案"${cur ? '' : ' disabled'}>${FP_ICON.refresh}</button></div></div>
      ${list}
      <div class="st-bs-fp-status${hit && !undo ? ' ok' : ''}">${escapeHtml(status)}${undo}</div>`;
  }

  // 预设页胶囊左 1/3 弹出的预设单（和世界书页的书单同一个样子）：读酒馆的预设下拉框
  function fpPresetPop() {
    const sel = document.querySelector('#settings_preset_openai');
    const opts = sel ? Array.from(sel.options).map((o) => ({ v: o.value, n: o.textContent.trim() })) : [];
    const name = getPresetName(), q = fp.ddq.trim().toLowerCase();
    const shown = opts.filter((o) => !q || o.n.toLowerCase().includes(q));
    return `<div class="st-bs-fp-ddp">${fpSearch('data-fpddq', fp.ddq, `搜索预设（共 ${opts.length} 个）`, '搜索预设')}
      <div class="st-bs-fp-ddl" role="listbox" aria-label="选择预设">${shown.map((o) => `<button type="button" role="option" data-fpp="${escapeHtml(o.v)}" aria-selected="${o.n === name}" class="${o.n === name ? 'cur' : ''}"><span class="st-bs-fp-ddn">${escapeHtml(o.n)}</span></button>`).join('')}${shown.length ? '' : '<div class="st-bs-fp-empty">没有这个预设</div>'}</div></div>`;
  }

  const fpSchemeTarget = () => (fp.tab === 'preset' ? { mode: 'preset', target: getPresetName() } : { mode: 'world', target: fp.world?.book });

  const fpEyeBtn = (cls = '') => {
    const hl = isHighlightOn(), t = hl ? '关闭关键词高亮' : '打开关键词高亮';
    return `<button type="button" class="${cls || 'st-bs-fp-eyeb'}${hl ? ' is-on' : ''}" data-fp="hl" title="${t}" aria-label="${t}" aria-pressed="${hl}">${hl ? FP_ICON.eye17 : FP_ICON.eyeOff}</button>`;
  };

  // 下拉里、预览里的搜索框：有字就一直显示的细线叉叉（纯 CSS 判断：placeholder 没显示 = 有字）
  const fpClr = '<button type="button" class="st-bs-fp-clr" data-fp="clr" aria-label="清空" title="清空">' + '__X__' + '</button>';
  const fpSearch = (attr, value, ph, label, extra = '') => `<label class="st-bs-fp-srch">${FP_ICON.search}<input type="search" ${attr} placeholder="${escapeHtml(ph)}" value="${escapeHtml(value)}" aria-label="${escapeHtml(label)}" autocomplete="off" enterkeyhint="search">${fpClr.replace('__X__', FP_ICON.x)}${extra}</label>`;

  // 一体化胶囊条：左边「[红绿灯] 名称 · 方案名」（点或往下拉开控制抽屉），右边双箭头、向左长的搜索条、左弧液态筛选球
  // o: { name, sc（方案名，null 不显示）, lights（世界书已挂上的 g/c/t）, dirty, nobook, tools, foldBtn }
  function fpBarHtml(o) {
    const t = fp.tab, q = fp.q[t], hasQ = Boolean(q.trim());
    const tools = o.tools !== false, acts = tools && fp.acts, open = acts && fp.so[t];
    const val = fp.fpk[t] ? fp.f[t] : 'none', gOpen = Boolean(fp.gooClosing || fp.gooKeep);
    const balls = [['all', '全部', '全部'], ['on', '开', '只看开着的'], ['off', '关', '只看关着的']];
    const tl = o.lights ? `<span class="fp-tl" aria-hidden="true">${o.lights.map((k) => `<i class="fp-tl-d is-${k}"></i>`).join('')}</span>` : '';
    const cls = `${fp.drawer ? ' is-open' : ''}${o.lights && !o.lights.length ? ' is-unbound' : ''}${o.dirty ? ' is-dirty' : ''}${o.nobook ? ' is-nobook' : ''}`;
    const tip = o.lights ? `挂到：${o.lights.length ? o.lights.map((k) => ({ g: '全局', c: '角色', t: '当前聊天' }[k])).join('、') : '没有挂'}。` : '';
    // 名称区：右 2/3 开合抽屉；左 34% 由下面的 .fp-book-hit 盖住，是看不见的选书 / 选预设入口。没选书（或读不到预设条目）时整条都是选择入口
    const inner = `${tl}<span class="fp-pull-name">${escapeHtml(o.name)}</span>${o.sc != null ? `<span class="fp-pull-sep" aria-hidden="true">·</span><span class="fp-pull-sc">${escapeHtml(o.sc)}</span>` : ''}`;
    const pill = o.nobook
      ? `<div class="fp-pull-wrap"><button type="button" class="fp-pull-pill${cls}" data-fp="dd" aria-haspopup="listbox" aria-expanded="${fp.dd}" aria-label="${fp.tab === 'preset' ? '选择预设' : '选择世界书'}">${inner}</button></div>`
      : `<div class="fp-pull-wrap"><button type="button" class="fp-pull-pill${cls}" data-fp="drawer" aria-expanded="${fp.drawer}" title="${tip}点击或往下拉展开控制面板；左右滑显示 / 隐藏右边的按钮">${inner}</button></div>`;
    // 选书热区按整条胶囊宽度的左 34% 算，右边按钮藏起或滑出都和琉璃弧光对齐
    const hit = o.bookHit ? `<button type="button" class="fp-book-hit" data-fp="dd" aria-haspopup="listbox" aria-expanded="${fp.dd}" aria-label="${fp.tab === 'preset' ? '换预设' : '换世界书'}"></button>` : '';
    const pop = o.bookHit || o.nobook ? (fp.dd ? (fp.tab === 'preset' ? fpPresetPop() : fpDropdown()) : '') : '';
    // 右侧按钮：平时收着（最右边显示竖三点），在胶囊上左滑跟手滑出、右滑收回
    // 预设页（有分组时）：竖线 + 双箭头常驻在最右端，左滑只从它右边滑出放大镜和筛选球；世界书页最右端是竖三点
    const fold = o.foldBtn || '';
    const right = !tools ? '' : `${fold ? `<span class="fp-bar-div" aria-hidden="true"></span>${fold}` : '<span class="fp-bar-dots" aria-hidden="true"><i></i><i></i><i></i></span>'}
      <div class="fp-bar-acts"><div class="fp-bar-acts-in">${fold ? '<span class="fp-acts-gap" aria-hidden="true"></span>' : '<span class="fp-bar-div" aria-hidden="true"></span>'}
      <div class="fp-srch-spacer" aria-hidden="true"></div>
      <div class="fp-goo-wrap${gOpen ? ' is-open' : ''}" data-val="${val}">
        <div class="fp-goo-blobs" aria-hidden="true">${['all', 'on', 'off', 'main'].map((k) => `<span class="fp-goo-blob" data-k="${k}"></span>`).join('')}</div>
        <div class="fp-goo-btns" role="group" aria-label="筛选">
          ${balls.map(([k, tp, l]) => `<button type="button" class="fp-goo-btn" data-k="${k}" data-f="${k}" data-tip="${tp}" aria-label="${l}" aria-pressed="${val === k}">${FP_PHASE[k]}</button>`).join('')}
          <button type="button" class="fp-goo-btn" data-k="main" data-fp="goo" aria-expanded="${gOpen}" aria-label="${gOpen ? '收起筛选' : '展开筛选'}" title="筛选：${{ none: '全部', all: '全部', on: '开', off: '关' }[val]}">${fpGooMain(gOpen, val)}</button>
        </div>
      </div></div></div>
      <div class="fp-srch-clip"><div class="fp-srch-layer"><div class="fp-srch-pill${open ? ' is-open' : ''}${hasQ ? ' has-val' : ''}">
        <button type="button" class="fp-srch-trig" data-fp="srch" aria-expanded="${open}" aria-label="搜索条目" title="搜索">${FP_ICON.mag}</button>
        <input type="search" data-fpq placeholder="搜索条目" value="${escapeHtml(q)}" aria-label="搜索条目" autocomplete="off" enterkeyhint="search">
        <button type="button" class="fp-srch-act fp-srch-clr" data-fp="clr" title="清空" aria-label="清空">${FP_ICON.x}</button>
        ${fpEyeBtn('fp-srch-act fp-srch-eye')}
      </div></div></div>`;
    // 世界书页左 1/3 选书区的琉璃弧光边（下短上长）：平时静止，点选书时沿左弧转一圈；书单开着微亮
    const beam = o.bookHit || o.nobook ? `<div class="fp-beam-clip" aria-hidden="true"><div class="fp-beam-glow"><div class="fp-beam-glow-blur"><div class="fp-beam-glow-ring"><div class="fp-beam-spin"></div></div></div></div><div class="fp-beam-rim"><div class="fp-beam-spin"></div></div></div>` : '';
    const isBook = beam && fp.dd;
    const aw = 82;
    const st = tools ? ` style="--act-p:${acts ? 1 : 0};--act-w:${aw}px"` : '';
    return `<div class="fp-bar${fp.drawer ? ' drawer-open' : ''}${open ? ' srch-open' : ''}${isBook ? ' is-book' : ''}${acts ? ' act-full' : ''}"${st}>${beam}${pill}${hit}${right}${pop}</div>`;
  }

  const fpPass = (e) => {
    const q = fp.q[fp.tab].trim().toLowerCase(), f = fp.f[fp.tab];
    return (f === 'all' || (f === 'on') === e.on) && (!q || e.name.toLowerCase().includes(q) || e.content.toLowerCase().includes(q));
  };

  // 列表页分三块：胶囊条 → 控制抽屉（统计、预设/世界书、挂到、方案；收起时高度 0）→ 条目列表（抽屉开着时变暗，点一下收回）
  // 抽屉开着重画时直接是展开的样子，不再播动画
  function fpSplit(o) {
    const on = fp.drawer;
    // 有下拉开着：只有这时下拉列表才可以被压矮让位，平时（包括展开动画中）每一行都保持原高度
    const dd = fp.scdd;
    const stats = o.stats ? `<div class="fp-stats">${o.stats}</div>` : '';
    return `${fpBarHtml(o)}
      <div class="fp-drawer${on ? ' is-open' : ''}" style="height:${on ? 'auto' : '0px'}"><div class="fp-drawer-inner${dd ? ' has-dd' : ''}" style="--p:${on ? 1 : 0}">${stats}${o.top || ''}
        <button type="button" class="fp-drawer-handle" data-fp="drawer" title="向上推或点击收回" aria-label="收回控制面板"></button></div></div>
      <div class="fp-list-wrap${on ? ' is-dimmed' : ''}${dd ? ' has-dd' : ''}" style="--dim:${on ? 1 : 0}"><div class="st-bs-fp-list">${o.list}</div><div class="fp-list-veil" title="点击收回上方控制区"></div></div>`;
  }
  const fpStat = (label, val) => `<span>${label} <strong>${val}</strong></span>`;
  const FP_STAT_SEP = '<span class="fp-stats-sep" aria-hidden="true">|</span>';

  function fpPresetHtml() {
    const pname = getPresetName(), entries = fpPresetEntries();
    if (!entries.length) fp.drawer = false;
    if (!entries.length) return fpSplit({ name: pname || '预设', sc: null, tools: false, nobook: true, list: '<div class="st-bs-fp-empty">读不到预设条目。请确认 API 是「聊天补全」，并且预设已经加载好。</div>' });
    const top = fpSchemeBlock('preset', pname, entries);
    const ss = fpSchemeState('preset', pname, entries);
    // 分组按第一次出现的顺序排；没分组的连续条目各成一段「未分组」
    const blocks = [];
    entries.forEach((e) => {
      const last = blocks[blocks.length - 1];
      if (e.gid) { const b = blocks.find((x) => x.gid === e.gid); if (b) b.items.push(e); else blocks.push({ gid: e.gid, name: e.group || '（未命名分组）', items: [e] }); }
      else if (last && !last.gid) last.items.push(e);
      else blocks.push({ gid: '', name: '未分组', items: [e], key: `loose${blocks.length}` });
    });
    const power = readGroupPower(), folds = fpFolds();
    const hasGroups = blocks.some((b) => b.gid);
    const q = fp.q.preset.trim();
    let any = false, list = '';
    const keys = [];
    blocks.forEach((b) => {
      const shown = b.items.filter(fpPass);
      if (!shown.length) return;
      any = true;
      if (!hasGroups) { list += `<div class="st-bs-fp-grp"><div class="st-bs-fp-gl">${shown.map(fpEntryRow).join('')}</div></div>`; return; }
      const key = b.gid || b.key;
      // 这次打开面板后第一次见到的分组：先折起来
      const seen = `${pname}|${key}`;
      if (!fp.foldSeen.has(seen)) { fp.foldSeen.add(seen); fp.fold.add(`preset:${key}`); }
      const fold = folds.has(`preset:${key}`);
      keys.push(key);
      // 分组供电：只有 BaiBai 的分组在页面上时才知道状态、才能切
      const pw = b.gid && power && hasOwn(power, b.gid) ? power[b.gid] : null;
      const pwBtn = pw === null ? '' : `<button type="button" class="st-bs-fp-sw sm" role="switch" aria-checked="${pw}" aria-label="分组通电：${escapeHtml(b.name)}" title="${pw ? '分组通电中，点一下断电' : '分组已断电，点一下通电'}" data-gp="${escapeHtml(b.gid)}"><i></i></button>`;
      const cnt = q ? `${shown.length} 条命中` : `${b.items.filter((x) => x.on).length} / ${b.items.length} 开`;
      list += `<div class="st-bs-fp-grp${fold ? ' fold' : ''}${pw === false ? ' pwoff' : ''}" data-gk="${escapeHtml(key)}"><div class="st-bs-fp-gh"><button type="button" class="st-bs-fp-ghb" data-g="${escapeHtml(key)}" aria-expanded="${!fold}">${FP_ICON.chev}<span class="st-bs-fp-gname">${escapeHtml(b.name)}</span>${pw === false ? '<span class="st-bs-fp-tag">已断电</span>' : ''}<span class="st-bs-fp-gn">${cnt}</span></button>${pwBtn}</div>
        <div class="st-bs-fp-gl">${shown.map(fpEntryRow).join('')}</div></div>`;
    });
    fp.groupKeys = keys;
    const allFolded = keys.length && keys.every((k) => folds.has(`preset:${k}`));
    const foldBtn = keys.length ? `<button type="button" class="fp-fa${allFolded ? ' is-folded' : ''}" data-fp="foldall" title="${allFolded ? '展开全部分组' : '折叠全部分组'}" aria-label="${allFolded ? '展开全部分组' : '折叠全部分组'}">${FP_ICON.fold}</button>` : '';
    if (!any) list += '<div class="st-bs-fp-empty">没有符合条件的条目</div>';
    const offG = power ? blocks.filter((b) => b.gid && power[b.gid] === false).length : 0;
    const stats = `${fpStat('条目', `${entries.filter((x) => x.on).length} / ${entries.length}`)} 开${power && hasGroups ? `${FP_STAT_SEP}${fpStat('断电分组', offG)} 个` : ''}`;
    return fpSplit({ name: pname, sc: ss.cur || '无方案', dirty: Boolean(ss.cur && ss.cur !== ss.hit), bookHit: true, foldBtn, stats, top, list });
  }

  const FP_USE = { g: '全局', c: '角色', t: '聊天' };
  const fpTags = (book) => Object.entries(fpBookUses(book)).map(([k, v]) => `<span class="st-bs-fp-tag use">${v === 'primary' ? '角色主书' : FP_USE[k]}</span>`).join('');

  function fpDropdown() {
    const all = fpWorldNames(), q = fp.ddq.trim().toLowerCase();
    const m = all.filter((n) => !q || n.toLowerCase().includes(q));
    const used = m.filter((n) => Object.keys(fpBookUses(n)).length), rest = m.filter((n) => !used.includes(n));
    const item = (n) => `<button type="button" data-book="${escapeHtml(n)}" class="${n === fp.book ? 'cur' : ''}"><span class="st-bs-fp-ddn">${escapeHtml(n)}</span>${fpTags(n)}</button>`;
    const none = q ? '' : `<button type="button" data-book="" class="st-bs-fp-nobook${fp.book ? '' : ' cur'}"><span class="st-bs-fp-ddn">${FP_NO_BOOK}</span></button>`;
    return `<div class="st-bs-fp-ddp">${fpSearch('data-fpddq', fp.ddq, `搜索世界书（共 ${all.length} 本）`, '搜索世界书')}
      <div class="st-bs-fp-ddl">${none}${used.length ? `<h4>这个聊天在用</h4>${used.map(item).join('')}` : ''}${rest.length ? `<h4>其他</h4>${rest.map(item).join('')}` : ''}${m.length ? '' : '<div class="st-bs-fp-empty">没有这本世界书</div>'}</div></div>`;
  }

  // 刷新网页后先停在「--- 选择以编辑 ---」，不默认打开哪本书；同一次网页里选过的书，关掉面板再开还在
  const FP_NO_BOOK = '--- 选择以编辑 ---';
  // 手机（触屏、没有鼠标悬停）：展开书本下拉不自动聚焦搜索框，免得一点就弹键盘把面板顶上去
  const fpTouch = () => window.matchMedia?.('(hover: none) and (pointer: coarse)').matches === true;
  function fpPickDefaultBook() {
    return fp.book && fpWorldNames().includes(fp.book) ? fp.book : null;
  }

  async function fpWorldHtml() {
    const names = fpWorldNames();
    if (!names.length) return fpSplit({ name: '世界书', sc: null, tools: false, list: '<div class="st-bs-fp-empty">还没有任何世界书。</div>' });
    fp.book = fpPickDefaultBook();
    if (!fp.book) {
      fp.world = null;
      // 还没选书：胶囊条整条就是选书入口，抽屉里没东西，收着
      fp.drawer = false;
      return fpSplit({ name: FP_NO_BOOK, sc: null, nobook: true, tools: false, list: '<div class="st-bs-fp-empty">点上面的胶囊条，选一本世界书开始编辑</div>' });
    }
    if (!fp.world || fp.world.book !== fp.book) await fpLoadWorld(fp.book);
    const u = fpBookUses(fp.book), ch = fpCharFile(), ctx = getCtx();
    // 换书在胶囊条左 1/3 上；抽屉里只放挂到、方案
    let top = '';
    // 按钮左边的小圆点和胶囊条上的红绿灯一一对应：全局红、角色绿、当前聊天黄
    const btn = (k, label, disabled, title) => `<button type="button" class="st-bs-fp-bt" data-bind="${k}" aria-pressed="${Boolean(u[k])}"${disabled ? ' disabled' : ''}${title ? ` title="${escapeHtml(title)}"` : ''}>${escapeHtml(label)}</button>`;
    top += `<div class="st-bs-fp-bind" role="group" aria-label="把这本世界书挂到"><span class="st-bs-fp-bl">挂到</span>
      ${btn('g', '全局')}
      ${btn('c', ch ? `角色「${ch.name}」` : '角色', !ch || u.c === 'primary', !ch ? '群聊或没选角色时不能挂到角色' : (u.c === 'primary' ? '这是角色卡自带的主世界书，请在角色卡里更换' : '挂成角色的附加世界书，不影响角色卡自带的主世界书'))}
      ${btn('t', '当前聊天', !ctx.chatId, !ctx.chatId ? '还没有打开聊天' : '一个聊天只能挂一本，挂新的会换掉旧的')}
    </div>`;
    const entries = fp.world?.entries || [];
    top += fpSchemeBlock('world', fp.book, entries);
    const shown = entries.filter(fpPass);
    const list = shown.length
      ? `<div class="st-bs-fp-grp"><div class="st-bs-fp-gl">${shown.map(fpEntryRow).join('')}</div></div><div class="st-bs-fp-legend"><span><i class="st-bs-fp-dot t-c"></i>常驻</span><span><i class="st-bs-fp-dot t-t"></i>触发</span><span><i class="st-bs-fp-dot t-v"></i>向量化</span></div>`
      : `<div class="st-bs-fp-empty">${entries.length ? '没有符合条件的条目' : '这本世界书是空的'}</div>`;
    const lights = ['g', 'c', 't'].filter((k) => u[k]);
    const ss = fpSchemeState('world', fp.book, entries);
    const stats = `${fpStat('条目', `${entries.filter((x) => x.on).length} / ${entries.length}`)} 开${FP_STAT_SEP}${fpStat('已挂载', lights.length)} 处`;
    return fpSplit({ name: fp.book, lights, bookHit: true, sc: ss.cur || '无方案', dirty: Boolean(ss.cur && ss.cur !== ss.hit), stats, top, list });
  }

  const fpFindBarOn = () => fpUi().fpFindBar !== false;

  // 预览：内容框本身就是编辑框；改了才出现「取消 / 保存」
  function fpPreviewHtml() {
    const isP = fp.tab === 'preset';
    const e = fpCurEntry();
    if (!e) return null;
    if (!fp.draft || fp.draft.id !== e.id) fp.draft = fpNewDraft(e);
    const where = isP ? `${getPresetName()}${e.group ? ` · 「${e.group}」` : ''}` : `${fp.world.book} · ${{ c: '常驻', t: '触发', v: '向量化' }[e.type]}`;
    const canEdit = !(isP && e.marker), fb = fpFindBarOn();
    const keys = isP ? '' : `<div class="st-bs-fp-kedit"><label><span>主要关键字</span><input type="text" data-fpkey="0" autocomplete="off" placeholder="用逗号隔开，全角逗号也行"></label>
        <label title="酒馆里的「可选过滤器」：主要关键字命中后，再按条目设的逻辑（与任意 / 与所有 / 非任何 / 非所有）检查这些词"><span>可选过滤器</span><input type="text" data-fpkey="1" autocomplete="off" placeholder="一般留空"></label></div>`;
    return { e, canEdit, html: `<div class="st-bs-fp-pv">
      <div class="st-bs-fp-pvtop">
      <div class="st-bs-fp-pvh"><input type="text" class="st-bs-fp-pvname${e.on ? '' : ' off'}${e.rec ? ' rec' : ''}" data-fpname aria-label="条目名字" autocomplete="off" enterkeyhint="done" placeholder="${isP ? '条目名字' : '没写名字（列表里用触发词显示）'}"${canEdit ? '' : ' readonly title="酒馆的占位条目，名字不能改"'}>
        <button type="button" class="st-bs-fp-sw" role="switch" aria-checked="${e.on}" aria-label="开关：${escapeHtml(e.name)}" data-sw="${escapeHtml(e.id)}"${e.locked ? ' disabled' : ''}><i></i></button></div>
      <div class="st-bs-fp-pvm">${escapeHtml(where)}</div>
      ${keys}
      <div class="st-bs-fp-pvbar"><span>${canEdit ? '内容（可直接修改）' : '内容（这是酒馆的占位条目，不能改）'}</span>
        <button type="button" class="st-bs-sd-exp-btn st-bs-fp-fbtn${fb ? ' is-on' : ''}" data-fp="findbar" title="${fb ? '收起查找' : '在内容里查找'}" aria-pressed="${fb}">${FP_ICON.search}</button>
        <button type="button" class="st-bs-sd-exp-btn st-bs-pv-tr" title="英译中"><i class="fa-solid fa-language"></i></button>
        <button type="button" class="st-bs-sd-exp-btn st-bs-pv-gear" title="字号 / 行间距">${TEXT_SIZE_SVG}</button></div>
      ${fb ? `<div class="st-bs-fp-find">${fpSearch('data-fpfq', '', '在内容里查找', '在内容里查找')}
        <span class="st-bs-fp-fn" aria-live="polite"></span>
        ${fpEyeBtn()}
        <button type="button" class="st-bs-fp-sq" data-fp="fprev" aria-label="上一个" title="上一个">${FP_ICON.up}</button>
        <button type="button" class="st-bs-fp-sq" data-fp="fnext" aria-label="下一个" title="下一个">${FP_ICON.down}</button></div>` : ''}
      </div>
      <div class="st-bs-fp-pvc" data-fpedit aria-label="条目内容" spellcheck="false"></div>
      <div class="st-bs-fp-edbar"><span data-clean="${canEdit ? '名字和内容都能直接改' : ''}" data-dirty="${isP ? '有改动没保存。保存会一并点酒馆的「保存预设」' : '有改动没保存。保存后直接写进世界书'}"></span><button type="button" class="st-bs-fp-btn" data-fp="ecancel" title="不保存，回到列表">返回</button><button type="button" class="st-bs-fp-btn pri" data-fp="esave" disabled>保存</button></div>
      </div>` };
  }

  /* ----- 预览里的查找：当前这个黄色，其余白色，上一个 / 下一个循环 ----- */
  function fpUnmark(box) {
    box.querySelectorAll('mark.st-bs-hl').forEach((m) => m.replaceWith(document.createTextNode(m.textContent)));
    box.normalize();
  }
  function fpFind(scroll) {
    const box = fpHl.box;
    if (!box || !box.isConnected) return;
    fpUnmark(box);
    const q = fp.fq.trim().toLowerCase(), hl = isHighlightOn();
    const marks = [];
    let total = 0;
    if (q) {
      const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
      const nodes = [];
      while (walker.nextNode()) nodes.push(walker.currentNode);
      nodes.forEach((node) => {
        const text = node.nodeValue, lower = text.toLowerCase();
        let at = lower.indexOf(q);
        if (at < 0) return;
        const frag = document.createDocumentFragment();
        let i = 0;
        for (; at !== -1; at = lower.indexOf(q, i)) {
          total++;
          if (at > i) frag.appendChild(document.createTextNode(text.slice(i, at)));
          const m = document.createElement('mark');
          m.className = 'st-bs-hl';
          m.textContent = text.slice(at, at + q.length);
          frag.appendChild(m); marks.push(m);
          i = at + q.length;
        }
        if (i < text.length) frag.appendChild(document.createTextNode(text.slice(i)));
        if (hl) node.replaceWith(frag);
      });
    }
    const n = total;
    if (fp.fi >= n) fp.fi = 0;
    if (fp.fi < 0) fp.fi = n ? n - 1 : 0;
    const cur = hl ? marks[fp.fi] : null;
    cur?.classList.add('cur');
    const pv = box.closest('.st-bs-fp-pv');
    const cnt = pv?.querySelector('.st-bs-fp-fn');
    if (cnt) cnt.textContent = q ? (n ? (hl ? `${fp.fi + 1} / ${n}` : `共 ${n}`) : '0 / 0') : '';
    pv?.querySelectorAll('[data-fp="fprev"],[data-fp="fnext"]').forEach((b) => { b.disabled = !n || !hl; });
    if (cur && scroll) box.scrollTop = Math.max(0, cur.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - box.clientHeight / 3);
  }
  function fpFindStep(d) { fp.fi += d; fpFind(true); }

  // 可编辑框里读纯文本（高亮标记不算）
  const fpReadBox = (box) => (box.innerText ?? box.textContent ?? '').replace(/\r/g, '');
  function fpDirty() {
    const d = fp.draft, e = d && fpCurEntry();
    if (!e) return false;
    return d.content !== e.content || d.name !== e.rawName || (fp.tab === 'world' && (d.keys[0] !== e.keys[0] || d.keys[1] !== e.keys[1]));
  }
  function fpDirtyBar() {
    const pv = document.querySelector('#st-bs-fp .st-bs-fp-pv');
    if (!pv) return;
    const d = fpDirty();
    pv.classList.toggle('dirty', d);
    pv.querySelectorAll('[data-fp="esave"]').forEach((x) => { x.disabled = !d; });
    const t = pv.querySelector('.st-bs-fp-edbar > span');
    if (t) t.textContent = d ? t.dataset.dirty : t.dataset.clean;
  }

  // 手机弹出键盘时，面板底部（保存键）会被键盘盖住：临时把面板挪上来、必要时压矮，键盘收起再还原
  function fpFitKeyboard() {
    const win = document.getElementById('st-bs-fp'), vv = window.visualViewport;
    if (!win || !vv || !win.classList.contains('open')) return;
    const bottom = vv.offsetTop + vv.height;
    const act = document.activeElement;
    const kb = window.innerHeight - vv.height > 120 && win.contains(act);
    win.classList.toggle('kb', kb);
    win.classList.toggle('kb-find', kb && act?.dataset?.fpfq != null);
    if (kb) {
      if (!win.dataset.kb) win.dataset.kb = JSON.stringify([win.style.top, win.style.height]);
      const h = Math.min(win.offsetHeight, Math.max(200, vv.height - 8));
      win.style.height = `${h}px`;
      win.style.top = `${Math.max(vv.offsetTop + 4, Math.min(win.offsetTop, bottom - h - 4))}px`;
      fpPopMax();
      requestAnimationFrame(() => { if (win.contains(act)) act.scrollIntoView?.({ block: 'nearest' }); });
    } else if (win.dataset.kb) {
      const [t, h] = JSON.parse(win.dataset.kb);
      delete win.dataset.kb;
      win.style.top = t; win.style.height = h;
      fpPopMax();
    }
  }

  async function fpEditSave() {
    const d = fp.draft, e = fpCurEntry();
    if (!d || !e) return;
    const isP = fp.tab === 'preset';
    let ok;
    if (isP) ok = await fpSavePreset(d.id, d.content, d.name);
    else {
      ok = await fpSaveWorld(d.id, d.content, d.keys.map(fpHalfComma), e.keys, d.name);
      if (ok) await fpLoadWorld(fp.world.book);
    }
    if (!ok) return;
    fp.draft = null;
    await fpRender();
    if (isP) setTimeout(() => { if (fp.view === 'preview' && !fpDirty()) fpRender(); }, 900);
  }

  function fpMountPreview(body, r) {
    const box = body.querySelector('.st-bs-fp-pvc');
    body.querySelector('[data-fpname]').value = fp.draft.name;
    box.textContent = fp.draft.content;
    body.querySelectorAll('[data-fpkey]').forEach((inp) => { inp.value = fp.draft.keys[Number(inp.dataset.fpkey)] || ''; });
    const setEditable = (on) => {
      if (!on) { box.removeAttribute('contenteditable'); return; }
      try { box.contentEditable = 'plaintext-only'; } catch (_) { box.contentEditable = 'true'; }
      if (box.contentEditable !== 'plaintext-only') box.contentEditable = 'true';
    };
    setEditable(r.canEdit);
    // 只能粘贴纯文本
    box.addEventListener('paste', (ev) => {
      if (box.contentEditable !== 'true') return;
      ev.preventDefault();
      document.execCommand('insertText', false, ev.clipboardData?.getData('text/plain') || '');
    });
    mountPvSettings(body.querySelector('.st-bs-pv-gear'), body.querySelector('.st-bs-fp-pvbar'), box);
    const tr = body.querySelector('.st-bs-pv-tr');
    if (tr) {
      // 有没保存的改动时先别翻译，免得译文盖住改动
      tr.addEventListener('click', (ev) => {
        if (fpDirty() && !tr.classList.contains('is-on')) { ev.stopImmediatePropagation(); notify('info', '先保存或取消修改，再翻译'); return; }
        const wait = () => {
          if (!tr.isConnected) return;
          if (tr.classList.contains('is-busy')) { setTimeout(wait, 150); return; }
          const translated = tr.classList.contains('is-on');
          setEditable(r.canEdit && !translated);
          fp.fi = 0; fpFind(false);
        };
        setTimeout(wait, 50);
      }, true);
    }
    mountPvTranslate(tr, box, fp.draft.content);
    fpHl.box = box;
    const fin = body.querySelector('[data-fpfq]');
    if (fin) fin.value = fp.fq;
    if (fin && fp.fq.trim()) fpFind(true);
    fpDirtyBar();
  }

  const fpIsSearch = (t) => Boolean(t?.dataset && (t.dataset.fpq != null || t.dataset.fpddq != null || t.dataset.fpscq != null));
  function fpSearchInput(t) {
    if (t.dataset.fpq != null) {
      if (fp.q[fp.tab] === t.value) return;
      fp.q[fp.tab] = t.value; fp.qfold.clear(); fp.keepScroll = false; fpRenderPart('list');
    } else if (t.dataset.fpddq != null) { if (fp.ddq !== t.value) { fp.ddq = t.value; fpRenderPart('dd'); } }
    else if (t.dataset.fpscq != null) { if (fp.scq !== t.value) { fp.scq = t.value; fpRenderPart('sc'); } }
  }
  // 搜索框打字时只换掉结果那一块：搜索框本身和胶囊条不重建（输入法不被打断、放大镜动画不被打断）；对不上就整页重画
  async function fpRenderPart(kind) {
    const win = document.getElementById('st-bs-fp');
    if (!win || !win.classList.contains('open')) return;
    if (fp.view === 'preview' || fp.drawerDrag?.moved || fp.g?.axis === 'x' || fp.rowDrag || fp.rowSw?.axis === 'x') return fpRender();
    const seq = ++fp.renderSeq;
    const html = fp.tab === 'preset' ? fpPresetHtml() : await fpWorldHtml();
    if (seq !== fp.renderSeq) return;
    const body = win.querySelector('.st-bs-fp-body'), tpl = document.createElement('template');
    tpl.innerHTML = html;
    const pick = (sel) => [body.querySelector(sel), tpl.content.querySelector(sel)];
    let ok = false;
    if (kind === 'list') {
      const [a, b] = pick('.st-bs-fp-list');
      if (a && b) {
        a.replaceWith(b); b.scrollTop = 0; ok = true;
        const [fa, fb] = pick('.fp-bar .fp-fa');
        if (fa && fb) fa.replaceWith(fb);
        const sp = body.querySelector('.fp-srch-pill');
        sp?.classList.toggle('has-val', Boolean(fp.q[fp.tab].trim()));
        win.classList.toggle('no-sort', !(fp.tab === 'preset' && !fp.q.preset.trim() && fp.f.preset === 'all'));
     fp.openSwId = null;
      }
    } else if (kind === 'dd') {
      const [a, b] = pick('.fp-bar > .st-bs-fp-ddp > .st-bs-fp-ddl');
      if (a && b) { a.replaceWith(b); fpPopMax(); ok = true; }
    } else if (kind === 'sc') {
      const [a, b] = pick('.st-bs-fp-scl');
      const as = a?.querySelector(':scope > .st-bs-fp-srch'), bs = b?.querySelector(':scope > .st-bs-fp-srch');
      if (as && bs) {
        while (as.nextSibling) as.nextSibling.remove();
        while (bs.nextSibling) a.appendChild(bs.nextSibling);
        fpDdMin(); ok = true;
      }
    }
    if (!ok) return fpRender();
    fpHl.box = null;
  }

  async function fpRender() {
    const win = document.getElementById('st-bs-fp');
    if (!win || !win.classList.contains('open')) return;
    // 正在跟手拉抽屉：等松手再重画，免得拉到一半抽屉被换掉
    if (fp.drawerDrag?.moved || fp.g?.axis === 'x' || fp.rowDrag || fp.rowSw?.axis === 'x') { clearTimeout(fp.renderWait); fp.renderWait = setTimeout(fpRender, 200); return; }
    const seq = ++fp.renderSeq;
    const body = win.querySelector('.st-bs-fp-body');
    const pv = fp.view === 'preview';
    win.querySelector('[data-fp="back"]').hidden = !pv;
    win.querySelector('.st-bs-fp-title').textContent = pv ? '条目预览' : '开关方案';
    win.dataset.tab = fp.tab;
    win.classList.toggle('no-sort', !(fp.tab === 'preset' && !fp.q.preset.trim() && fp.f.preset === 'all'));
    const mode = win.querySelector('.fp-mode');
    mode.hidden = pv;
    if (pv) fpModeOpen(false);
    mode.querySelector('.fp-mode-pill > span').textContent = fp.tab === 'preset' ? '预设' : '世界书';
    mode.querySelectorAll('.fp-mode-opt').forEach((o) => o.setAttribute('aria-checked', String(o.dataset.fpmode === fp.tab)));
    const diff = fp.tab === 'preset' && !pv ? fpPresetDiff() : null;
    win.querySelector('.st-bs-fp-foot').classList.toggle('on', Boolean(diff && diff.length));

    const act = document.activeElement;
    const focusKey = act && body.contains(act) ? (act.dataset.fpq != null ? '[data-fpq]' : act.dataset.fpddq != null ? '[data-fpddq]' : act.dataset.fpfq != null ? '[data-fpfq]' : act.dataset.fpscq != null ? '[data-fpscq]' : act.dataset.fpnew != null ? '[data-fpnew]' : null) : null;
    const caret = focusKey ? act.selectionStart : null;
    const refocus = () => {
      if (!focusKey) return;
      const el = body.querySelector(focusKey);
      if (el) { el.focus(); try { el.setSelectionRange(caret, caret); } catch (_) { /* 不支持就算了 */ } }
    };

    if (pv) {
      const r = fpPreviewHtml();
      if (!r) { fp.view = 'list'; return fpRender(); }
      fpHl.box = null;
      body.classList.add('pvmode');
      body.innerHTML = r.html;
      fpMountPreview(body, r);
      refocus();
      return;
    }
    const html = fp.tab === 'preset' ? fpPresetHtml() : await fpWorldHtml();
    if (seq !== fp.renderSeq) return; // 期间又触发了一次渲染，用新的
    // 同一页里刷新（点开关、折叠等）保持列表滚动位置
    const old = fpListEl(), keep = fp.keepScroll !== false && old ? old.scrollTop : 0;
    const keepIn = body.querySelector('.fp-drawer-inner')?.scrollTop || 0;
    fp.keepScroll = true;
    fpHl.box = null;
    body.classList.remove('pvmode');
    body.innerHTML = html;
    const list = fpListEl();
    if (list) list.scrollTop = keep;
    fp.openSwId = null;
 if (fp.freshId) { setTimeout(() => { fp.freshId = null; }, 920); }
    fpDdMin();
    fpPopMax();
    fpActMeasure();
    const inner = body.querySelector('.fp-drawer-inner');
    if (inner) inner.scrollTop = keepIn;
    refocus();
    // 选了筛选球：新画的球先是张开的，再收回去，收回动画才看得到
    if (fp.gooClosing) { fp.gooClosing = false; fpGooOpen(false); }
    fp.gooKeep = false;
    fpAnimResume();
  }

  function fpOpen({ fromPill = false } = {}) {
    const win = fpEnsure(), pill = document.getElementById('st-bs-fp-pill'), ui = fpUi();
    const sz = ui.fpSize;
    fpSetSize(win, sz ? sz[0] : Math.min(440, window.innerWidth - 16), sz ? sz[1] : Math.min(640, window.innerHeight * 0.6));
    win.classList.add('open'); pill.classList.remove('open');
    if (fromPill) fpPlace(win, pill.offsetLeft, pill.offsetTop);
    else if (Array.isArray(ui.fpPos)) fpPlace(win, ui.fpPos[0], ui.fpPos[1]);
    else fpPlace(win, (window.innerWidth - win.offsetWidth) / 2, window.innerHeight - win.offsetHeight - 80);
    fp.world = null;
    fp.foldSeen.clear(); // 每次打开都从全折叠开始
    fp.drawer = false; fp.dd = false; fp.drawerDrag = null; fp.g = null;
    fp.acts = fpUi().fpActs === true; // 右侧按钮：默认收着，记住上次 // 每次打开面板，控制抽屉先收着
    fpToastWatch();
    fpRender();
  }

  // 酒馆的提示条（toastr）放在 <body> 里；主题或脚本让 <body> 自成一层时，提示会被挂在 <html> 上的面板盖住。
  // 面板开着时，把直接放在 <body> 下的提示容器挪到 <html> 下，它自己的层级（999999）就能排在面板上面。
  // 放在酒馆弹窗里的提示容器不动（那是酒馆自己挪进去的）。
  let fpToastObs = null;
  function fpToastLift() {
    const tc = document.getElementById('toast-container');
    if (tc && tc.parentElement === document.body && document.getElementById('st-bs-fp')?.classList.contains('open')) document.documentElement.appendChild(tc);
  }
  function fpToastWatch() {
    fpToastLift();
    if (fpToastObs || !window.MutationObserver) return;
    fpToastObs = new MutationObserver(fpToastLift);
    fpToastObs.observe(document.body, { childList: true });
  }

  function fpClose() {
    document.getElementById('st-bs-fp')?.classList.remove('open');
    document.getElementById('st-bs-fp-pill')?.classList.remove('open');
  }

  // 酒馆里别处改了（预设切换、聊天切换、世界书设置变化、开关变化），面板开着就跟着刷新
  let fpRefreshTimer = null;
  function fpRefreshSoon(reloadWorld = false) {
    if (!document.getElementById('st-bs-fp')?.classList.contains('open') || fp.view === 'preview') return;
    clearTimeout(fpRefreshTimer);
    fpRefreshTimer = setTimeout(() => {
      if (reloadWorld) fp.world = null;
      // 别处存了设置顺带重画：弹开着的筛选球保持弹开
      fp.gooKeep = Boolean(document.querySelector('#st-bs-fp .fp-goo-wrap.is-open'));
      fpRender();
    }, 250);
  }

  function mountPanelMenuItem() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return false;
    if (document.getElementById('st-bs-fp-menu')) return true;
    const item = document.createElement('div');
    item.id = 'st-bs-fp-menu';
    item.className = 'list-group-item flex-container flexGap5';
    item.title = '开关预设和世界书的条目、切换方案';
    item.innerHTML = '<div class="fa-fw fa-solid fa-toggle-on extensionsMenuExtensionButton"></div><span>开关方案面板</span>';
    item.addEventListener('click', () => {
      fpOpen();
      const m = document.getElementById('extensionsMenu');
      if (m) setTimeout(() => { if (window.$) window.$(m).fadeOut(200); else m.style.display = 'none'; }, 0);
    });
    menu.appendChild(item);
    if (window.visualViewport) {
      let kt = null;
      const fit = () => { clearTimeout(kt); kt = setTimeout(fpFitKeyboard, 60); };
      window.visualViewport.addEventListener('resize', fit);
      window.visualViewport.addEventListener('scroll', fit);
      document.addEventListener('focusout', () => setTimeout(fpFitKeyboard, 300));
      document.addEventListener('focusin', (e) => { if (e.target.closest?.('#st-bs-fp')) setTimeout(fpFitKeyboard, 0); });
    }
    window.addEventListener('resize', () => {
      const win = document.getElementById('st-bs-fp');
      if (!win?.classList.contains('open')) return;
      fpSetSize(win, win.offsetWidth, win.offsetHeight);
      fpPlace(win, win.offsetLeft, win.offsetTop);
    });
    return true;
  }

  async function init() {
    try {
      openaiMod = await tryImport(['../../../openai.js', '/scripts/openai.js']);
      wiMod = await tryImport(['../../../world-info.js', '/scripts/world-info.js']);
      ensureDock();
      mountBars();
      bindEvents();
      let menuTries = 0;
      const tryMenu = () => { if (!mountPanelMenuItem() && ++menuTries < 20) setTimeout(tryMenu, 500); };
      tryMenu();
      console.log('[批量编辑与开关方案助手] v1.1.0 已加载');
    } catch (err) {
      console.error('[批量编辑与开关方案助手] 初始化异常:', err);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(init, 700));
  else setTimeout(init, 700);
})();
