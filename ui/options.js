(function () {
  'use strict';

  const FS = globalThis.MediaSaverFS;
  const dirNameDisplay = document.getElementById('dirNameDisplay');
  const permBadge = document.getElementById('permBadge');
  const btnPickDir = document.getElementById('btnPickDir');
  const btnOpenDir = document.getElementById('btnOpenDir');
  const btnActivatePerm = document.getElementById('btnActivatePerm');
  const btnOpenLogs = document.getElementById('btnOpenLogs');
  const nativeInputRow = document.getElementById('nativeInputRow');
  const nativePathInput = document.getElementById('nativePathInput');
  const btnSavePathText = document.getElementById('btnSavePathText');
  const modeHint = document.getElementById('modeHint');
  const welcomeBanner = document.getElementById('welcomeBanner');
  const pendingBanner = document.getElementById('pendingBanner');
  const pendingCountEl = document.getElementById('pendingCount');
  const saveStatusEl = document.getElementById('saveStatus');

  const proxyStatusBadge = document.getElementById('proxyStatusBadge');
  const proxyOtherExtWarn = document.getElementById('proxyOtherExtWarn');
  const proxyEnabled = document.getElementById('proxyEnabled');
  const proxyServerInput = document.getElementById('proxyServerInput');
  const btnSaveProxyServer = document.getElementById('btnSaveProxyServer');
  const bypassDomainInput = document.getElementById('bypassDomainInput');
  const btnAddBypass = document.getElementById('btnAddBypass');
  const collapseToRootCheck = document.getElementById('collapseToRootCheck');
  const bypassListWrap = document.getElementById('bypassListWrap');
  const incognitoDirect = document.getElementById('incognitoDirect');
  const incognitoDesc = document.getElementById('incognitoDesc');
  const presetPortBtns = Array.from(document.querySelectorAll('[data-port]'));

  const inputs = {
    groupBySite: document.getElementById('groupBySite'),
    enableHoverBtn: document.getElementById('enableHoverBtn'),
    btnPosition: document.getElementById('btnPosition'),
    enableAltS: document.getElementById('enableAltS'),
    enableAltClick: document.getElementById('enableAltClick'),
    minWidth: document.getElementById('minWidth'),
    minHeight: document.getElementById('minHeight'),
    biliPreferredQn: document.getElementById('biliPreferredQn'),
  };

  let saveFlashTimer = null;
  let nativeModeAvailable = false;
  let currentNativeDir = '';

  function flashSaved(text = '✓ 已自动保存') {
    clearTimeout(saveFlashTimer);
    saveStatusEl.textContent = text;
    saveFlashTimer = setTimeout(() => {
      saveStatusEl.textContent = '';
    }, 2000);
  }

  async function refreshDirStatus() {
    let statusRes = null;
    try {
      statusRes = await chrome.runtime.sendMessage({ type: 'GET_NATIVE_STATUS' });
    } catch {
      statusRes = null;
    }

    if (statusRes && statusRes.nativeAvailable) {
      nativeModeAvailable = true;
      currentNativeDir = statusRes.nativeSaveDir || '';
      nativeInputRow.classList.remove('hidden');
      nativePathInput.value = currentNativeDir;
      btnActivatePerm.classList.add('hidden');

      if (currentNativeDir) {
        dirNameDisplay.textContent = currentNativeDir;
        permBadge.textContent = `已永久就绪 (Native v${statusRes.nativeVersion || '1.1'})`;
        permBadge.className = 'badge ok';
        btnOpenDir.classList.remove('hidden');
        welcomeBanner.classList.add('hidden');
      } else {
        const stored = await chrome.storage.local.get('savedDirName');
        const oldName = stored && stored.savedDirName ? stored.savedDirName : '';
        dirNameDisplay.textContent = oldName
          ? `检测到旧版目录名「${oldName}」，请重选或粘贴完整路径以永久激活`
          : '尚未设置（请点击右侧按钮选择或下方粘贴完整路径）';
        permBadge.textContent = '待配置路径';
        permBadge.className = 'badge warn';
        btnOpenDir.classList.add('hidden');
      }
      return;
    }

    // Fallback: pure Web File System Access API
    nativeModeAvailable = false;
    nativeInputRow.classList.add('hidden');
    btnOpenDir.classList.add('hidden');
    modeHint.textContent =
      '⚠️ 当前未检测到本地原生宿主（请双击插件根目录「一键开启永久免激活.bat」完成注册，然后重新加载扩展），暂使用浏览器临时句柄模式。';

    const handle = await FS.getDirHandle();
    if (!handle) {
      dirNameDisplay.textContent = '尚未设置（请点击右侧按钮选择本地文件夹）';
      permBadge.textContent = '未配置';
      permBadge.className = 'badge neutral';
      btnActivatePerm.classList.add('hidden');
      return;
    }

    dirNameDisplay.textContent = handle.name || '已选择文件夹';
    const perm = await FS.queryDirPermission(handle);
    if (perm === 'granted') {
      permBadge.textContent = '本次会话已就绪';
      permBadge.className = 'badge ok';
      btnActivatePerm.classList.add('hidden');
    } else {
      permBadge.textContent = '待激活本次写入权限';
      permBadge.className = 'badge warn';
      btnActivatePerm.classList.remove('hidden');
    }
  }

  async function refreshPendingCount() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'PING_PENDING_COUNT' });
      const count = res && typeof res.count === 'number' ? res.count : 0;
      if (count > 0) {
        pendingCountEl.textContent = String(count);
        pendingBanner.classList.remove('hidden');
      } else {
        pendingBanner.classList.add('hidden');
      }
    } catch {
      // Ignore
    }
  }

  async function loadSettingsUI() {
    const s = await FS.getSettings();
    inputs.groupBySite.checked = Boolean(s.groupBySite);
    inputs.enableHoverBtn.checked = Boolean(s.enableHoverBtn);
    inputs.btnPosition.value = s.btnPosition || 'top-right';
    inputs.enableAltS.checked = Boolean(s.enableAltS);
    inputs.enableAltClick.checked = Boolean(s.enableAltClick);
    inputs.minWidth.value = String(s.minWidth || 100);
    inputs.minHeight.value = String(s.minHeight || 100);
    inputs.biliPreferredQn.value = String(s.biliPreferredQn || 120);
  }

  async function saveFromInputs() {
    await FS.saveSettings({
      groupBySite: inputs.groupBySite.checked,
      enableHoverBtn: inputs.enableHoverBtn.checked,
      btnPosition: inputs.btnPosition.value,
      enableAltS: inputs.enableAltS.checked,
      enableAltClick: inputs.enableAltClick.checked,
      minWidth: Math.max(20, Number(inputs.minWidth.value) || 100),
      minHeight: Math.max(20, Number(inputs.minHeight.value) || 100),
      biliPreferredQn: Number(inputs.biliPreferredQn.value) || 120,
    });
    flashSaved();
  }

  btnPickDir.addEventListener('click', async () => {
    if (nativeModeAvailable) {
      btnPickDir.disabled = true;
      btnPickDir.textContent = '正在等待系统窗口...';
      try {
        const res = await chrome.runtime.sendMessage({
          type: 'PICK_NATIVE_FOLDER',
          initialDir: currentNativeDir,
        });
        if (res && !res.ok) {
          alert(`选择文件夹失败：${res.error || '未知错误'}`);
        } else if (res && !res.cancelled) {
          await refreshDirStatus();
          setTimeout(refreshPendingCount, 250);
          flashSaved('✓ 已绑定永久保存目录');
        }
      } catch (err) {
        alert(`选择文件夹失败：${(err && err.message) || err}`);
      } finally {
        btnPickDir.disabled = false;
        btnPickDir.textContent = '📂 浏览选择文件夹';
      }
      return;
    }

    try {
      const handle = await window.showDirectoryPicker({
        id: 'edge-media-saver-dir',
        mode: 'readwrite',
      });
      if (!handle) return;

      const perm = await FS.queryDirPermission(handle);
      if (perm !== 'granted') {
        const req = await FS.requestDirPermission(handle);
        if (req !== 'granted') {
          alert('未获得该文件夹的写入权限，请重新选择并点击允许。');
          return;
        }
      }

      await FS.saveDirHandle(handle);
      await refreshDirStatus();
      welcomeBanner.classList.add('hidden');
      await chrome.runtime.sendMessage({ type: 'FS_PERMISSION_READY' });
      setTimeout(refreshPendingCount, 250);
      flashSaved();
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      alert(`选择文件夹失败：${(err && err.message) || err}`);
    }
  });

  btnSavePathText.addEventListener('click', async () => {
    const val = nativePathInput.value.trim();
    if (!val) {
      alert('请先输入或粘贴本地文件夹完整路径');
      return;
    }
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'SET_NATIVE_FOLDER',
        dirPath: val,
      });
      if (!res || !res.ok) {
        alert(`路径设置失败：${(res && res.error) || '未知错误'}`);
        return;
      }
      await refreshDirStatus();
      setTimeout(refreshPendingCount, 250);
      flashSaved('✓ 路径已验证并永久保存');
    } catch (err) {
      alert(`路径设置失败：${(err && err.message) || err}`);
    }
  });

  btnOpenDir.addEventListener('click', async () => {
    if (!currentNativeDir) return;
    await chrome.runtime.sendMessage({
      type: 'OPEN_SAVED_LOCATION',
      dirPath: currentNativeDir,
    });
  });

  btnActivatePerm.addEventListener('click', async () => {
    const handle = await FS.getDirHandle();
    if (!handle) return;
    const perm = await FS.requestDirPermission(handle);
    await refreshDirStatus();
    if (perm === 'granted') {
      await chrome.runtime.sendMessage({ type: 'FS_PERMISSION_READY' });
      setTimeout(refreshPendingCount, 250);
      flashSaved();
    }
  });

  btnOpenLogs.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'OPEN_ERROR_REPORT' });
  });

  Object.values(inputs).forEach((el) => {
    el.addEventListener('change', saveFromInputs);
  });

  const params = new URLSearchParams(location.search);
  if (params.get('welcome') === '1' || params.get('pick') === '1') {
    welcomeBanner.classList.remove('hidden');
  }

  loadSettingsUI();
  refreshDirStatus();
  refreshPendingCount();

  function renderProxyUI(state) {
    if (!state || !state.config) return;
    const cfg = state.config;
    proxyEnabled.checked = Boolean(cfg.enabled);
    proxyServerInput.value = cfg.proxyServer || '127.0.0.1:7897';
    incognitoDirect.checked = Boolean(cfg.incognitoDirect);

    const isConflict = state.levelOfControl === 'controlled_by_other_extensions';
    proxyOtherExtWarn.classList.toggle('hidden', !isConflict);

    if (isConflict) {
      proxyStatusBadge.textContent = '被其他扩展接管';
      proxyStatusBadge.className = 'badge warn';
    } else if (state.applied) {
      proxyStatusBadge.textContent = `已生效 · ${cfg.bypassDomains.length} 条直连`;
      proxyStatusBadge.className = 'badge ok';
    } else if (cfg.enabled) {
      proxyStatusBadge.textContent = '已开启（尚无域名，暂用系统代理）';
      proxyStatusBadge.className = 'badge neutral';
    } else {
      proxyStatusBadge.textContent = '未启用（使用系统代理）';
      proxyStatusBadge.className = 'badge neutral';
    }

    if (state.incognitoAllowed) {
      incognitoDesc.textContent =
        '已获得 InPrivate 权限：开启后所有无痕窗口将直接直连，不走 Clash Verge 代理。';
    } else {
      incognitoDesc.textContent =
        '当前未开启无痕权限：请先去 edge://extensions/ 点本插件「详细信息」→ 勾选「在 InPrivate 中允许」。';
    }

    bypassListWrap.innerHTML = '';
    if (!cfg.bypassDomains || cfg.bypassDomains.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'empty-chips';
      empty.textContent = '暂无直连域名（可在上方添加，或在对应网页点右上角插件图标一键添加）';
      bypassListWrap.appendChild(empty);
      return;
    }

    for (const dom of cfg.bypassDomains) {
      const chip = document.createElement('span');
      chip.className = 'domain-chip';
      const txt = document.createElement('span');
      txt.textContent = dom;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'domain-chip-del';
      del.title = '移除';
      del.textContent = '✕';
      del.addEventListener('click', async () => {
        const res = await chrome.runtime.sendMessage({
          type: 'REMOVE_BYPASS_DOMAIN',
          domain: dom,
        });
        if (res && res.ok) renderProxyUI(res);
      });
      chip.appendChild(txt);
      chip.appendChild(del);
      bypassListWrap.appendChild(chip);
    }
  }

  async function refreshProxyUI() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'GET_PROXY_STATE' });
      if (res && res.ok) renderProxyUI(res);
    } catch {
      // Ignore
    }
  }

  async function updateProxyPartial(partial) {
    const res = await chrome.runtime.sendMessage({ type: 'UPDATE_PROXY_CONFIG', partial });
    if (!res || !res.ok) {
      alert(`代理设置更新失败：${(res && res.error) || '未知错误'}`);
      await refreshProxyUI();
      return;
    }
    renderProxyUI(res);
    flashSaved('✓ 代理分流已更新');
  }

  proxyEnabled.addEventListener('change', () => {
    updateProxyPartial({ enabled: proxyEnabled.checked });
  });

  incognitoDirect.addEventListener('change', () => {
    updateProxyPartial({ incognitoDirect: incognitoDirect.checked });
  });

  btnSaveProxyServer.addEventListener('click', () => {
    updateProxyPartial({ proxyServer: proxyServerInput.value.trim() || '127.0.0.1:7897' });
  });

  presetPortBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const port = btn.getAttribute('data-port');
      proxyServerInput.value = `127.0.0.1:${port}`;
      updateProxyPartial({ proxyServer: proxyServerInput.value });
    });
  });

  async function addBypassFromInput() {
    const raw = bypassDomainInput.value.trim();
    if (!raw) return;
    const res = await chrome.runtime.sendMessage({
      type: 'ADD_BYPASS_DOMAIN',
      domain: raw,
      collapseToRoot: collapseToRootCheck.checked,
      autoEnable: true,
    });
    if (!res || !res.ok) {
      alert((res && res.error) || '添加失败');
      return;
    }
    bypassDomainInput.value = '';
    renderProxyUI(res);
    flashSaved(`✓ 已添加直连: ${res.rule}`);
  }

  btnAddBypass.addEventListener('click', addBypassFromInput);
  bypassDomainInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addBypassFromInput();
    }
  });

  refreshProxyUI();
})();
