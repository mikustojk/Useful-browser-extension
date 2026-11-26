(function () {
  'use strict';

  const FS = globalThis.MediaSaverFS;
  const dirLabel = document.getElementById('dirLabel');
  const pendingTip = document.getElementById('pendingTip');
  const btnGrant = document.getElementById('btnGrant');
  const btnChange = document.getElementById('btnChange');
  const errText = document.getElementById('errText');

  async function init() {
    const handle = await FS.getDirHandle();
    if (!handle) {
      chrome.tabs.create({ url: chrome.runtime.getURL('ui/options.html?pick=1') });
      window.close();
      return;
    }
    dirLabel.textContent = `📁 ${handle.name || '已选保存文件夹'}`;

    try {
      const res = await chrome.runtime.sendMessage({ type: 'PING_PENDING_COUNT' });
      const count = res && typeof res.count === 'number' ? res.count : 0;
      pendingTip.textContent = count > 0 ? `当前队列中有 ${count} 个任务等待保存。` : '';
    } catch {
      // Ignore
    }

    btnGrant.focus();
  }

  btnGrant.addEventListener('click', async () => {
    errText.textContent = '';
    const handle = await FS.getDirHandle();
    if (!handle) return;

    const perm = await FS.requestDirPermission(handle);
    if (perm === 'granted') {
      await chrome.runtime.sendMessage({ type: 'FS_PERMISSION_READY' });
      window.close();
    } else {
      errText.textContent = '未授予写入权限，无法保存文件到该文件夹。';
    }
  });

  btnChange.addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('ui/options.html?pick=1') });
    window.close();
  });

  init();
})();
