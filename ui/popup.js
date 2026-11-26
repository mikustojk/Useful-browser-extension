(function () {
  'use strict';

  const FS = globalThis.MediaSaverFS;
  const ProxyMgr = globalThis.MediaSaverProxy;
  const statusTag = document.getElementById('statusTag');
  const dirName = document.getElementById('dirName');
  const dirSubHint = document.getElementById('dirSubHint');
  const btnUnlock = document.getElementById('btnUnlock');
  const btnPickFolder = document.getElementById('btnPickFolder');
  const btnOpenFolder = document.getElementById('btnOpenFolder');
  const linkLogs = document.getElementById('linkLogs');
  const linkMoreOptions = document.getElementById('linkMoreOptions');

  const proxyStatusTag = document.getElementById('proxyStatusTag');
  const proxyMasterToggle = document.getElementById('proxyMasterToggle');
  const proxyConflictHint = document.getElementById('proxyConflictHint');
  const btnToggleSiteProxy = document.getElementById('btnToggleSiteProxy');
  const relatedDomainsWrap = document.getElementById('relatedDomainsWrap');
  const relatedDomainsList = document.getElementById('relatedDomainsList');

  const enableHoverBtn = document.getElementById('enableHoverBtn');
  const enableAltS = document.getElementById('enableAltS');
  const groupBySite = document.getElementById('groupBySite');

  let nativeModeAvailable = false;
  let currentNativeDir = '';
  let activeTabInfo = { id: null, host: '', rootDomain: '', isHttp: false };
  let pageResourceHosts = [];
  let proxyState = null;

  async function refreshDir() {
    let statusRes = null;
    try {
      statusRes = await chrome.runtime.sendMessage({ type: 'GET_NATIVE_STATUS' });
    } catch {
      statusRes = null;
    }

    if (statusRes && statusRes.nativeAvailable) {
      nativeModeAvailable = true;
      currentNativeDir = statusRes.nativeSaveDir || '';

      if (currentNativeDir) {
        dirName.textContent = currentNativeDir;
        statusTag.textContent = '已永久就绪';
        statusTag.className = 'tag ok';
        dirSubHint.classList.add('hidden');
        btnUnlock.classList.add('hidden');
        btnPickFolder.textContent = '📂 更换文件夹';
        btnOpenFolder.classList.remove('hidden');
        return;
      }

      const stored = await chrome.storage.local.get('savedDirName');
      const oldName = stored && stored.savedDirName ? stored.savedDirName : '';
      dirName.textContent = oldName ? `上次目录: ${oldName}（需绑定完整路径）` : '尚未设置默认保存目录';
      statusTag.textContent = '待选一次';
      statusTag.className = 'tag warn';
      dirSubHint.textContent = '重选一次文件夹后即可永久免激活直存，无需再点授权';
      dirSubHint.classList.remove('hidden');
      btnUnlock.classList.add('hidden');
      btnPickFolder.textContent = '📂 选择保存文件夹';
      btnOpenFolder.classList.add('hidden');
      return;
    }

    // Fallback when Native Host is unavailable
    nativeModeAvailable = false;
    btnOpenFolder.classList.add('hidden');
    const handle = await FS.getDirHandle();
    if (!handle) {
      dirName.textContent = '尚未设置（请先点击下方按钮选择）';
      statusTag.textContent = '未设置';
      statusTag.className = 'tag neutral';
      btnUnlock.classList.add('hidden');
      return;
    }

    dirName.textContent = handle.name || '已选目录';
    const perm = await FS.queryDirPermission(handle);
    if (perm === 'granted') {
      statusTag.textContent = '本次就绪';
      statusTag.className = 'tag ok';
      btnUnlock.classList.add('hidden');
    } else {
      statusTag.textContent = '待激活';
      statusTag.className = 'tag warn';
      btnUnlock.classList.remove('hidden');
    }
  }

  async function initSettings() {
    const s = await FS.getSettings();
    enableHoverBtn.checked = Boolean(s.enableHoverBtn);
    enableAltS.checked = Boolean(s.enableAltS);
    groupBySite.checked = Boolean(s.groupBySite);
  }

  async function saveToggles() {
    await FS.saveSettings({
      enableHoverBtn: enableHoverBtn.checked,
      enableAltS: enableAltS.checked,
      groupBySite: groupBySite.checked,
    });
  }

  btnUnlock.addEventListener('click', async () => {
    const handle = await FS.getDirHandle();
    if (!handle) return;
    const perm = await FS.requestDirPermission(handle);
    await refreshDir();
    if (perm === 'granted') {
      await chrome.runtime.sendMessage({ type: 'FS_PERMISSION_READY' });
    }
  });

  btnPickFolder.addEventListener('click', async () => {
    if (nativeModeAvailable) {
      btnPickFolder.disabled = true;
      btnPickFolder.textContent = '等待选择...';
      try {
        await chrome.runtime.sendMessage({
          type: 'PICK_NATIVE_FOLDER',
          initialDir: currentNativeDir,
        });
      } catch {
        // Ignore if popup closes during native picker
      } finally {
        btnPickFolder.disabled = false;
        await refreshDir();
      }
      return;
    }
    chrome.runtime.openOptionsPage();
    window.close();
  });

  btnOpenFolder.addEventListener('click', async () => {
    if (!currentNativeDir) return;
    await chrome.runtime.sendMessage({
      type: 'OPEN_SAVED_LOCATION',
      dirPath: currentNativeDir,
    });
  });

  linkLogs.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.runtime.sendMessage({ type: 'OPEN_ERROR_REPORT' });
    window.close();
  });

  linkMoreOptions.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.runtime.openOptionsPage();
    window.close();
  });

  [enableHoverBtn, enableAltS, groupBySite].forEach((el) => {
    el.addEventListener('change', saveToggles);
  });

  refreshDir();
  initSettings();

  function renderProxyCard() {
    if (!proxyState || !proxyState.config) return;
    const cfg = proxyState.config;
    proxyMasterToggle.checked = Boolean(cfg.enabled);

    const isConflict = proxyState.levelOfControl === 'controlled_by_other_extensions';
    proxyConflictHint.classList.toggle('hidden', !isConflict);

    const bypassed =
      activeTabInfo.isHttp &&
      cfg.enabled &&
      ProxyMgr.isHostBypassed(activeTabInfo.host, cfg.bypassDomains);

    if (isConflict) {
      proxyStatusTag.textContent = '被其他扩展占用';
      proxyStatusTag.className = 'tag warn';
    } else if (!cfg.enabled) {
      proxyStatusTag.textContent = '未开启';
      proxyStatusTag.className = 'tag neutral';
    } else if (bypassed) {
      proxyStatusTag.textContent = '已直连';
      proxyStatusTag.className = 'tag ok';
    } else {
      proxyStatusTag.textContent = `走代理 (${cfg.bypassDomains.length}条直连)`;
      proxyStatusTag.className = 'tag neutral';
    }

    if (!activeTabInfo.isHttp || !activeTabInfo.rootDomain) {
      btnToggleSiteProxy.disabled = true;
      btnToggleSiteProxy.className = 'btn secondary full-btn';
      btnToggleSiteProxy.textContent = '当前页不支持快捷添加（请去完整设置添加）';
      relatedDomainsWrap.classList.add('hidden');
      return;
    }

    btnToggleSiteProxy.disabled = false;
    if (bypassed) {
      btnToggleSiteProxy.className = 'btn bypassed full-btn';
      btnToggleSiteProxy.textContent = `✓ 当前整站已直连 (${activeTabInfo.rootDomain}) · 点击取消`;
    } else {
      btnToggleSiteProxy.className = 'btn secondary full-btn';
      btnToggleSiteProxy.textContent = `🚫 让当前整站不走代理 (${activeTabInfo.rootDomain})`;
    }

    // Build related root domains chips from resource entries
    const chipCandidates = [];
    const seen = new Set();
    for (const h of pageResourceHosts) {
      const root = ProxyMgr.extractRootDomain(h);
      if (!root || root === activeTabInfo.rootDomain || seen.has(root)) continue;
      if (ProxyMgr.isHostBypassed(root, cfg.bypassDomains)) continue;
      seen.add(root);
      chipCandidates.push(root);
      if (chipCandidates.length >= 6) break;
    }

    relatedDomainsList.innerHTML = '';
    if (chipCandidates.length > 0) {
      for (const dom of chipCandidates) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'chip-btn';
        chip.textContent = `+ ${dom}`;
        chip.addEventListener('click', async () => {
          const res = await chrome.runtime.sendMessage({
            type: 'ADD_BYPASS_DOMAIN',
            domain: dom,
            collapseToRoot: false,
          });
          if (res && res.ok) {
            proxyState = res;
            renderProxyCard();
          }
        });
        relatedDomainsList.appendChild(chip);
      }
      relatedDomainsWrap.classList.remove('hidden');
    } else {
      relatedDomainsWrap.classList.add('hidden');
    }
  }

  async function refreshProxyState() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'GET_PROXY_STATE' });
      if (res && res.ok) {
        proxyState = res;
        renderProxyCard();
      }
    } catch {
      // Ignore
    }
  }

  proxyMasterToggle.addEventListener('change', async () => {
    const res = await chrome.runtime.sendMessage({
      type: 'UPDATE_PROXY_CONFIG',
      partial: { enabled: proxyMasterToggle.checked },
    });
    if (res && res.ok) {
      proxyState = res;
      renderProxyCard();
    }
  });

  btnToggleSiteProxy.addEventListener('click', async () => {
    if (!activeTabInfo.isHttp || !activeTabInfo.rootDomain) return;
    const res = await chrome.runtime.sendMessage({
      type: 'TOGGLE_BYPASS_DOMAIN',
      domain: activeTabInfo.rootDomain,
      collapseToRoot: false,
    });
    if (res && res.ok) {
      proxyState = res;
      renderProxyCard();
    }
  });

  refreshProxyState();

  if (chrome.tabs && chrome.tabs.query) {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs && tabs[0];
      if (tab && tab.url && /^https?:\/\//i.test(tab.url)) {
        try {
          const u = new URL(tab.url);
          activeTabInfo = {
            id: tab.id,
            host: u.hostname.toLowerCase(),
            rootDomain: ProxyMgr.extractRootDomain(u.hostname),
            isHttp: true,
          };
          renderProxyCard();
        } catch {
          // Ignore URL parse error
        }

        if (tab.id) {
          chrome.runtime
            .sendMessage({ type: 'ENSURE_ACTIVE_TAB', tabId: tab.id, tabUrl: tab.url })
            .then(() => {
              chrome.tabs
                .sendMessage(tab.id, { type: 'GET_PAGE_DOMAINS' }, { frameId: 0 })
                .then((res) => {
                  if (res && res.ok && Array.isArray(res.domains)) {
                    pageResourceHosts = res.domains;
                    renderProxyCard();
                  }
                })
                .catch(() => {});
            })
            .catch(() => {});
        }
      } else {
        renderProxyCard();
      }
    });
  }
})();
