(function () {
  'use strict';

  const FS = globalThis.MediaSaverFS;
  const logListEl = document.getElementById('logList');
  const emptyStateEl = document.getElementById('emptyState');
  const countAllEl = document.getElementById('countAll');
  const countErrEl = document.getElementById('countErr');
  const btnRefresh = document.getElementById('btnRefresh');
  const btnClear = document.getElementById('btnClear');
  const tabBtns = Array.from(document.querySelectorAll('.tab'));

  const targetHighlightId = new URLSearchParams(location.search).get('id') || '';
  let currentFilter = 'all';

  function formatReportText(item) {
    return [
      `[${item.level === 'error' ? 'ERROR' : 'INFO'}] ${item.title}`,
      `时间: ${item.createdAt || ''}`,
      `详情: ${item.message || ''}`,
      item.site ? `站点: ${item.site}` : '',
      item.kind ? `类型: ${item.kind}` : '',
      item.pageUrl ? `所在网页: ${item.pageUrl}` : '',
      item.mediaUrl ? `媒体链接: ${item.mediaUrl}` : '',
      item.fallbackUrl ? `备用链接: ${item.fallbackUrl}` : '',
      item.targetDir ? `目标目录: ${item.targetDir}` : '',
      item.savedFilePath ? `保存文件: ${item.savedFilePath}` : '',
      item.extra ? `附加参数: ${item.extra}` : '',
      item.stack ? `堆栈:\n${item.stack}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  function appendKvRow(grid, label, value, isLink = false) {
    if (!value) return;
    const k = document.createElement('div');
    k.className = 'kv-label';
    k.textContent = label;
    const v = document.createElement('div');
    v.className = 'kv-val';
    if (isLink && /^https?:\/\//i.test(value)) {
      const a = document.createElement('a');
      a.href = value;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = value;
      v.appendChild(a);
    } else {
      v.textContent = value;
    }
    grid.appendChild(k);
    grid.appendChild(v);
  }

  async function render() {
    const allLogs = await FS.getLogs();
    const errLogs = allLogs.filter((x) => x.level === 'error');
    countAllEl.textContent = String(allLogs.length);
    countErrEl.textContent = String(errLogs.length);

    const visible = currentFilter === 'error' ? errLogs : allLogs;
    logListEl.innerHTML = '';

    if (visible.length === 0) {
      emptyStateEl.classList.remove('hidden');
      return;
    }
    emptyStateEl.classList.add('hidden');

    let highlightEl = null;

    for (const item of visible) {
      const card = document.createElement('div');
      card.className = `log-card ${item.level === 'error' ? 'error' : 'info'}`;
      if (targetHighlightId && item.id === targetHighlightId) {
        card.classList.add('highlight');
        highlightEl = card;
      }

      const top = document.createElement('div');
      top.className = 'card-top';

      const titleWrap = document.createElement('div');
      titleWrap.className = 'card-title-wrap';
      const badge = document.createElement('span');
      badge.className = `level-badge ${item.level === 'error' ? 'error' : 'info'}`;
      badge.textContent = item.level === 'error' ? '失败' : '成功';
      const title = document.createElement('span');
      title.className = 'card-title';
      title.textContent = item.title || (item.level === 'error' ? '下载失败' : '保存成功');
      titleWrap.appendChild(badge);
      titleWrap.appendChild(title);

      const timeEl = document.createElement('span');
      timeEl.className = 'card-time';
      timeEl.textContent = item.createdAt || '';

      top.appendChild(titleWrap);
      top.appendChild(timeEl);
      card.appendChild(top);

      const msgEl = document.createElement('div');
      msgEl.className = 'card-msg';
      msgEl.textContent = item.message || '';
      card.appendChild(msgEl);

      const kv = document.createElement('div');
      kv.className = 'kv-grid';
      appendKvRow(kv, '所在网页', item.pageUrl, true);
      appendKvRow(kv, '媒体链接', item.mediaUrl, true);
      appendKvRow(kv, '备用链接', item.fallbackUrl, true);
      appendKvRow(kv, '目标目录', item.targetDir, false);
      appendKvRow(kv, '保存路径', item.savedFilePath, false);
      appendKvRow(kv, '站点 / 类型', [item.site, item.kind].filter(Boolean).join(' · '), false);
      appendKvRow(kv, '附加信息', item.extra, false);
      if (kv.children.length > 0) {
        card.appendChild(kv);
      }

      if (item.stack) {
        const pre = document.createElement('pre');
        pre.className = 'stack-box';
        pre.textContent = item.stack;
        card.appendChild(pre);
      }

      const actions = document.createElement('div');
      actions.className = 'card-actions';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn secondary';
      copyBtn.textContent = '📋 复制诊断报告';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(formatReportText(item));
          copyBtn.textContent = '✓ 已复制';
          setTimeout(() => {
            copyBtn.textContent = '📋 复制诊断报告';
          }, 1600);
        } catch {
          alert(formatReportText(item));
        }
      });
      actions.appendChild(copyBtn);

      if (item.savedFilePath || item.savedDirPath) {
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'btn secondary';
        openBtn.textContent = '📂 打开所在文件夹';
        openBtn.addEventListener('click', () => {
          chrome.runtime.sendMessage({
            type: 'OPEN_SAVED_LOCATION',
            filePath: item.savedFilePath || '',
            dirPath: item.savedDirPath || '',
          });
        });
        actions.appendChild(openBtn);
      }

      card.appendChild(actions);
      logListEl.appendChild(card);
    }

    if (highlightEl) {
      setTimeout(() => {
        highlightEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 60);
    }
  }

  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      currentFilter = btn.getAttribute('data-filter') || 'all';
      tabBtns.forEach((b) => b.classList.toggle('active', b === btn));
      render();
    });
  });

  btnRefresh.addEventListener('click', render);

  btnClear.addEventListener('click', async () => {
    await FS.clearLogs();
    await render();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.emsLogs) {
      render();
    }
  });

  render();
})();
