/**
 * Content UI controller: Shadow DOM floating download pill, auto-hide in players,
 * Alt+S / Alt+Click shortcuts, context menu query, and toast progress feedback.
 */
(function () {
  'use strict';

  if (window.__EMS_CONTENT_LOADED__ && typeof window.__EMS_CONTENT_CLEANUP__ === 'function') {
    window.__EMS_CONTENT_CLEANUP__();
  }
  try {
    document.dispatchEvent(new CustomEvent('__ems_supersede__'));
  } catch {
    // Ignore
  }
  window.__EMS_CONTENT_LOADED__ = true;

  const Detector = globalThis.MediaSaverDetector;
  if (!Detector) return;

  document.querySelectorAll('#edge-media-saver-host').forEach((el) => el.remove());

  const ac = new AbortController();
  const { signal } = ac;

  const DEFAULT_SETTINGS = {
    enableHoverBtn: true,
    btnPosition: 'top-right',
    enableAltS: true,
    enableAltClick: false,
    groupBySite: false,
    minWidth: 100,
    minHeight: 100,
    biliPreferredQn: 120,
  };

  let settings = { ...DEFAULT_SETTINGS };
  let currentTarget = null;
  let lastPointer = { x: -1, y: -1 };
  let lastContextCoords = { x: -1, y: -1 };
  let isPointerInsidePill = false;
  let lastPillRect = null;
  let detectTimer = null;
  let hideGraceTimer = null;
  let idleFadeTimer = null;
  let toastHideTimer = null;

  // Load initial settings and watch updates
  try {
    chrome.storage.local.get('settings', (res) => {
      if (res && res.settings) {
        settings = { ...DEFAULT_SETTINGS, ...res.settings };
      }
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.settings && changes.settings.newValue) {
        settings = { ...DEFAULT_SETTINGS, ...changes.settings.newValue };
        if (!settings.enableHoverBtn) {
          hidePill();
        }
      }
    });
  } catch {
    // Ignore storage read errors in restricted frames
  }

  // Create Shadow DOM UI container using custom tag + !important inline layout rules
  const host = document.createElement('ems-overlay-root');
  host.id = 'edge-media-saver-host';
  host.style.cssText =
    'all: initial !important; display: block !important; position: fixed !important; top: 0 !important; left: 0 !important; width: 0 !important; height: 0 !important; overflow: visible !important; z-index: 2147483647 !important; pointer-events: none !important;';
  const shadow = host.attachShadow({ mode: 'open' });

  const styleEl = document.createElement('style');
  styleEl.textContent = `
    .ems-pill {
      position: fixed;
      display: none;
      align-items: center;
      gap: 6px;
      padding: 4px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.78);
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
      border: 1px solid rgba(255, 255, 255, 0.18);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
      pointer-events: auto;
      opacity: 0;
      transition: opacity 0.16s ease, transform 0.16s ease;
      font-family: "Microsoft YaHei UI", "Segoe UI", system-ui, sans-serif;
      user-select: none;
    }
    .ems-pill.visible {
      display: flex;
      opacity: 1;
    }
    .ems-pill.faded {
      opacity: 0;
      pointer-events: none;
    }
    .ems-btn {
      appearance: none;
      border: none;
      margin: 0;
      padding: 5px 11px;
      border-radius: 999px;
      background: linear-gradient(135deg, #2563eb, #7c3aed);
      color: #ffffff;
      font-size: 12px;
      font-weight: 600;
      line-height: 1.3;
      cursor: pointer;
      white-space: nowrap;
      transition: filter 0.14s ease, transform 0.12s ease;
    }
    .ems-btn:hover {
      filter: brightness(1.12);
    }
    .ems-btn:active {
      transform: scale(0.96);
    }
    .ems-btn.secondary {
      background: rgba(255, 255, 255, 0.14);
      color: #e2e8f0;
    }
    .ems-btn.secondary:hover {
      background: rgba(255, 255, 255, 0.24);
    }

    .ems-toast {
      position: fixed;
      right: 20px;
      bottom: 20px;
      width: 310px;
      max-width: calc(100vw - 32px);
      padding: 12px 14px;
      border-radius: 12px;
      background: rgba(15, 23, 42, 0.92);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.42);
      color: #f8fafc;
      font-family: "Microsoft YaHei UI", "Segoe UI", system-ui, sans-serif;
      font-size: 13px;
      pointer-events: auto;
      opacity: 0;
      transform: translateY(10px);
      transition: opacity 0.2s ease, transform 0.2s ease;
      display: none;
    }
    .ems-toast.visible {
      display: block;
      opacity: 1;
      transform: translateY(0);
    }
    .ems-toast-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 4px;
      font-weight: 600;
      font-size: 13px;
    }
    .ems-toast-title {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ems-toast-pct {
      color: #93c5fd;
      font-variant-numeric: tabular-nums;
      flex-shrink: 0;
    }
    .ems-toast-msg {
      font-size: 12px;
      color: #cbd5e1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ems-toast-bar-wrap {
      margin-top: 8px;
      height: 4px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.14);
      overflow: hidden;
    }
    .ems-toast-bar {
      height: 100%;
      width: 0%;
      border-radius: 999px;
      background: linear-gradient(90deg, #3b82f6, #8b5cf6);
      transition: width 0.15s ease;
    }
    .ems-toast.success .ems-toast-bar {
      background: #22c55e;
    }
    .ems-toast.error .ems-toast-bar {
      background: #ef4444;
    }
    .ems-toast-head-right {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .ems-toast-close {
      appearance: none;
      border: none;
      background: transparent;
      color: #94a3b8;
      font-size: 14px;
      line-height: 1;
      padding: 0 2px;
      cursor: pointer;
    }
    .ems-toast-close:hover {
      color: #ffffff;
    }
    .ems-toast-actions {
      display: none;
      align-items: center;
      gap: 8px;
      margin-top: 9px;
    }
    .ems-toast-actions.visible {
      display: flex;
    }
    .ems-toast-action-btn {
      appearance: none;
      border: 1px solid rgba(255, 255, 255, 0.2);
      border-radius: 7px;
      padding: 5px 10px;
      font-size: 12px;
      font-weight: 600;
      color: #f8fafc;
      background: rgba(255, 255, 255, 0.12);
      cursor: pointer;
      transition: background 0.14s ease;
    }
    .ems-toast-action-btn:hover {
      background: rgba(255, 255, 255, 0.22);
    }
    .ems-toast-action-btn.primary {
      border-color: rgba(34, 197, 94, 0.45);
      background: rgba(34, 197, 94, 0.22);
      color: #dcfce7;
    }
    .ems-toast-action-btn.primary:hover {
      background: rgba(34, 197, 94, 0.35);
    }
    .ems-toast-action-btn.danger {
      border-color: rgba(239, 68, 68, 0.45);
      background: rgba(239, 68, 68, 0.24);
      color: #fee2e2;
    }
    .ems-toast-action-btn.danger:hover {
      background: rgba(239, 68, 68, 0.36);
    }
  `;

  const pillEl = document.createElement('div');
  pillEl.className = 'ems-pill';

  const primaryBtn = document.createElement('button');
  primaryBtn.type = 'button';
  primaryBtn.className = 'ems-btn';

  const secondaryBtn = document.createElement('button');
  secondaryBtn.type = 'button';
  secondaryBtn.className = 'ems-btn secondary';
  secondaryBtn.style.display = 'none';

  pillEl.appendChild(primaryBtn);
  pillEl.appendChild(secondaryBtn);

  const toastEl = document.createElement('div');
  toastEl.className = 'ems-toast';
  toastEl.innerHTML = `
    <div class="ems-toast-header">
      <span class="ems-toast-title">准备下载...</span>
      <div class="ems-toast-head-right">
        <span class="ems-toast-pct"></span>
        <button type="button" class="ems-toast-close" title="关闭">✕</button>
      </div>
    </div>
    <div class="ems-toast-msg"></div>
    <div class="ems-toast-bar-wrap"><div class="ems-toast-bar"></div></div>
    <div class="ems-toast-actions">
      <button type="button" class="ems-toast-action-btn primary" data-action="open-folder">📂 打开文件夹</button>
      <button type="button" class="ems-toast-action-btn danger" data-action="open-error">📄 打开错误报告</button>
    </div>
  `;
  const toastTitleEl = toastEl.querySelector('.ems-toast-title');
  const toastPctEl = toastEl.querySelector('.ems-toast-pct');
  const toastMsgEl = toastEl.querySelector('.ems-toast-msg');
  const toastBarEl = toastEl.querySelector('.ems-toast-bar');
  const toastCloseBtn = toastEl.querySelector('.ems-toast-close');
  const toastActionsEl = toastEl.querySelector('.ems-toast-actions');
  const toastOpenFolderBtn = toastEl.querySelector('[data-action="open-folder"]');
  const toastOpenErrorBtn = toastEl.querySelector('[data-action="open-error"]');

  let toastState = {
    savedFilePath: '',
    savedDirPath: '',
    errorLogId: '',
    isTerminal: false,
    isHovered: false,
  };

  toastCloseBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    clearTimeout(toastHideTimer);
    toastEl.classList.remove('visible');
  });

  toastEl.addEventListener('mouseenter', () => {
    toastState.isHovered = true;
    clearTimeout(toastHideTimer);
  });

  toastEl.addEventListener('mouseleave', () => {
    toastState.isHovered = false;
    if (toastState.isTerminal && toastEl.classList.contains('visible')) {
      clearTimeout(toastHideTimer);
      toastHideTimer = setTimeout(() => {
        toastEl.classList.remove('visible');
      }, 2500);
    }
  });

  toastOpenFolderBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isExtensionAlive()) return;
    chrome.runtime
      .sendMessage({
        type: 'OPEN_SAVED_LOCATION',
        filePath: toastState.savedFilePath,
        dirPath: toastState.savedDirPath,
      })
      .catch(() => {});
  });

  toastOpenErrorBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isExtensionAlive()) return;
    chrome.runtime
      .sendMessage({
        type: 'OPEN_ERROR_REPORT',
        logId: toastState.errorLogId,
      })
      .catch(() => {});
  });

  shadow.appendChild(styleEl);
  shadow.appendChild(pillEl);
  shadow.appendChild(toastEl);

  function mountHost() {
    const parent = document.fullscreenElement || document.documentElement || document.body;
    if (parent && host.parentElement !== parent) {
      parent.appendChild(host);
    }
  }
  mountHost();
  document.addEventListener('fullscreenchange', mountHost, { passive: true, signal });

  function showToast({
    title,
    msg,
    percent = -1,
    status = 'progress',
    autoCloseMs = 0,
    savedFilePath = '',
    savedDirPath = '',
    errorLogId = '',
  }) {
    mountHost();
    clearTimeout(toastHideTimer);
    toastEl.classList.remove('success', 'error');
    if (status === 'success') toastEl.classList.add('success');
    if (status === 'error') toastEl.classList.add('error');

    toastTitleEl.textContent = title || '正在下载';
    toastMsgEl.textContent = msg || '';
    if (percent >= 0) {
      toastPctEl.textContent = `${Math.min(100, Math.max(0, Math.round(percent)))}%`;
      toastBarEl.style.width = `${Math.min(100, Math.max(0, percent))}%`;
    } else {
      toastPctEl.textContent = status === 'success' ? '完成' : status === 'error' ? '失败' : '处理中';
      toastBarEl.style.width = status === 'success' ? '100%' : '35%';
    }

    toastState.savedFilePath = savedFilePath || '';
    toastState.savedDirPath = savedDirPath || '';
    toastState.errorLogId = errorLogId || '';
    toastState.isTerminal = status === 'success' || status === 'error';

    const showFolder = status === 'success' && Boolean(savedFilePath || savedDirPath);
    const showError = status === 'error';
    toastOpenFolderBtn.style.display = showFolder ? 'inline-flex' : 'none';
    toastOpenErrorBtn.style.display = showError ? 'inline-flex' : 'none';
    toastActionsEl.classList.toggle('visible', showFolder || showError);

    toastEl.classList.add('visible');

    if (autoCloseMs > 0 && !toastState.isHovered) {
      toastHideTimer = setTimeout(() => {
        toastEl.classList.remove('visible');
      }, autoCloseMs);
    }
  }

  function elementFromPointDeep(x, y) {
    try {
      let el = document.elementFromPoint(x, y);
      let guard = 0;
      while (el && el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function' && guard++ < 8) {
        const inner = el.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === el) break;
        el = inner;
      }
      return el;
    } catch {
      return null;
    }
  }

  function hasSmallControlAt(x, y) {
    if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return false;
    const el = elementFromPointDeep(x, y);
    if (!el || el === host || host.contains(el) || el === document.body || el === document.documentElement) {
      return false;
    }
    if (typeof el.closest !== 'function') return false;
    const ctrl = el.closest(
      'button, [role="button"], [class*="close" i], [id*="close" i], [aria-label*="关闭"], [aria-label*="close" i], [title*="关闭"], [title*="close" i]'
    );
    if (!ctrl) return false;
    const r = ctrl.getBoundingClientRect();
    return r.width > 0 && r.width <= 96 && r.height > 0 && r.height <= 96;
  }

  function pillHitsCloseControl(left, top, pillW, pillH) {
    const midY = top + pillH / 2;
    return (
      hasSmallControlAt(left + 12, midY) ||
      hasSmallControlAt(left + pillW / 2, midY) ||
      hasSmallControlAt(left + pillW - 12, midY)
    );
  }

  function isPointerInPillBridge(x, y) {
    if (!currentTarget || !lastPillRect) return false;
    if (!pillEl.classList.contains('visible') || pillEl.classList.contains('faded')) {
      return false;
    }
    const pad = 14;
    return (
      x >= lastPillRect.left - pad &&
      x <= lastPillRect.right + pad &&
      y >= lastPillRect.top - pad &&
      y <= lastPillRect.bottom + pad
    );
  }

  function positionPill(rect) {
    // Temporarily render invisible to measure width/height without intercepting elementFromPoint
    pillEl.style.visibility = 'hidden';
    pillEl.classList.add('visible');
    const pillRect = pillEl.getBoundingClientRect();

    const pillW = pillRect.width || 96;
    const pillH = pillRect.height || 32;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const isCompactTarget = rect.width < pillW + 20 || rect.height < pillH + 16;

    const OUTSIDE_GAP = 6;
    const VIEWPORT_PAD = 6;
    const INSIDE_PAD = isCompactTarget ? 4 : 10;
    const CLOSE_AVOID_OFFSET = 52;

    const clampX = (x) => Math.max(VIEWPORT_PAD, Math.min(vw - pillW - VIEWPORT_PAD, x));
    const clampY = (y) => Math.max(VIEWPORT_PAD, Math.min(vh - pillH - VIEWPORT_PAD, y));

    const pos = settings.btnPosition || 'top-right';
    const preferLeft = pos === 'top-left' || pos === 'inside-top-left';
    const preferInside = pos === 'inside-top-right' || pos === 'inside-top-left';
    const alignX =
      preferLeft || pillW > rect.width ? clampX(rect.left) : clampX(rect.right - pillW);

    const candidates = [];

    const pushRightOutside = () => {
      const rightX = rect.right + OUTSIDE_GAP;
      if (rightX + pillW <= vw - VIEWPORT_PAD && rect.right >= VIEWPORT_PAD) {
        candidates.push({ left: rightX, top: clampY(rect.top) });
        if (rect.height >= 80) {
          candidates.push({ left: rightX, top: clampY(rect.top + 44) });
        }
      }
    };

    const pushLeftOutside = () => {
      const leftX = rect.left - OUTSIDE_GAP - pillW;
      if (leftX >= VIEWPORT_PAD && rect.left <= vw - VIEWPORT_PAD) {
        candidates.push({ left: leftX, top: clampY(rect.top) });
        if (rect.height >= 80) {
          candidates.push({ left: leftX, top: clampY(rect.top + 44) });
        }
      }
    };

    const topInsideY = clampY(Math.max(VIEWPORT_PAD, rect.top) + INSIDE_PAD);
    const topOutsideY = rect.top - pillH - OUTSIDE_GAP;
    const hasTopOutside = topOutsideY >= VIEWPORT_PAD && rect.top <= vh - VIEWPORT_PAD;

    if (!preferInside) {
      if (hasTopOutside) {
        candidates.push({ left: alignX, top: topOutsideY });
        if (rect.width >= pillW + CLOSE_AVOID_OFFSET) {
          const shiftedTopX = preferLeft
            ? clampX(rect.left + CLOSE_AVOID_OFFSET)
            : clampX(rect.right - pillW - CLOSE_AVOID_OFFSET);
          candidates.push({ left: shiftedTopX, top: topOutsideY });
        }
      }

      if (preferLeft) {
        pushLeftOutside();
      } else {
        pushRightOutside();
      }

      const bottomOutsideY = rect.bottom + OUTSIDE_GAP;
      if (bottomOutsideY + pillH <= vh - VIEWPORT_PAD && rect.bottom >= VIEWPORT_PAD) {
        candidates.push({ left: alignX, top: bottomOutsideY });
      }

      if (preferLeft) {
        pushRightOutside();
      } else {
        pushLeftOutside();
      }

      // Fullscreen or edge-flush fallback: place inside away from corner close buttons
      candidates.push(
        { left: clampX(rect.right - pillW - CLOSE_AVOID_OFFSET), top: topInsideY },
        { left: clampX(Math.max(VIEWPORT_PAD, rect.left) + CLOSE_AVOID_OFFSET), top: topInsideY },
        {
          left: clampX(rect.right - pillW - INSIDE_PAD),
          top: clampY(Math.min(vh - VIEWPORT_PAD, rect.bottom) - pillH - INSIDE_PAD),
        }
      );
    } else {
      const primaryInsideX =
        preferLeft || isCompactTarget
          ? clampX(rect.left + INSIDE_PAD)
          : clampX(rect.right - pillW - INSIDE_PAD);
      const avoidedInsideX = preferLeft
        ? clampX(rect.left + CLOSE_AVOID_OFFSET)
        : clampX(rect.right - pillW - CLOSE_AVOID_OFFSET);

      candidates.push(
        { left: primaryInsideX, top: topInsideY },
        { left: avoidedInsideX, top: topInsideY }
      );
      if (hasTopOutside) {
        candidates.push({ left: alignX, top: topOutsideY });
      }
    }

    let chosen = candidates.find((c) => !pillHitsCloseControl(c.left, c.top, pillW, pillH));
    if (!chosen) {
      chosen = candidates[0] || {
        left: clampX(rect.right - pillW - INSIDE_PAD),
        top: topInsideY,
      };
    }

    const finalLeft = Math.round(chosen.left);
    const finalTop = Math.round(chosen.top);
    pillEl.style.top = `${finalTop}px`;
    pillEl.style.left = `${finalLeft}px`;
    pillEl.style.visibility = '';

    lastPillRect = {
      left: finalLeft,
      top: finalTop,
      right: finalLeft + pillW,
      bottom: finalTop + pillH,
    };
  }

  function resetIdleFade(isPlayer) {
    clearTimeout(idleFadeTimer);
    pillEl.classList.remove('faded');
    if (isPlayer && !isPointerInsidePill) {
      idleFadeTimer = setTimeout(() => {
        if (!isPointerInsidePill) {
          pillEl.classList.add('faded');
        }
      }, 1600);
    }
  }

  function showPillForTarget(target) {
    mountHost();
    currentTarget = target;
    primaryBtn.textContent = target.label || '⬇ 下载';
    if (target.secondary) {
      secondaryBtn.textContent = target.secondary.label || '🖼 封面';
      secondaryBtn.style.display = 'inline-block';
    } else {
      secondaryBtn.style.display = 'none';
    }
    positionPill(target.rect);
    resetIdleFade(Boolean(target.isPlayer));
  }

  function hidePill() {
    clearTimeout(idleFadeTimer);
    clearTimeout(hideGraceTimer);
    hideGraceTimer = null;
    currentTarget = null;
    lastPillRect = null;
    pillEl.classList.remove('visible', 'faded');
  }

  async function triggerDownload(target) {
    if (!target) return;
    if (!isExtensionAlive()) {
      cleanup();
      return;
    }
    try {
      if (target.kind === 'bilibili-video') {
        showToast({
          title: '正在解析 B站视频流',
          msg: target.title || target.bvid,
          percent: 5,
        });
        const resolved = await Detector.requestBiliPlayinfo(
          target.bvid,
          target.cid,
          settings.biliPreferredQn
        );
        const task = {
          kind: 'bilibili-video',
          site: 'bilibili',
          bvid: resolved.bvid || target.bvid,
          cid: resolved.cid || target.cid,
          title: resolved.title || target.title || target.bvid,
          filenameHint: `${resolved.title || target.title || target.bvid}_${resolved.bvid || target.bvid}.mp4`,
          playinfo: resolved.playinfo,
        };
        chrome.runtime.sendMessage({ type: 'START_DOWNLOAD', task });
      } else {
        showToast({
          title: '正在加入下载队列',
          msg: target.filenameHint || target.url || '媒体文件',
          percent: 5,
        });
        const cleanTask = { ...target };
        delete cleanTask.rect;
        delete cleanTask.secondary;
        chrome.runtime.sendMessage({ type: 'START_DOWNLOAD', task: cleanTask });
      }
    } catch (err) {
      const msg = (err && err.message) || '发生未知错误';
      if (!isExtensionAlive() || msg.includes('Extension context invalidated')) {
        cleanup();
        return;
      }
      let errorLogId = '';
      try {
        const logged = await chrome.runtime.sendMessage({
          type: 'RECORD_CLIENT_ERROR',
          entry: {
            title: '网页媒体解析失败',
            message: msg,
            kind: target.kind || '',
            site: target.site || '',
            mediaUrl: target.url || (target.bvid ? `https://www.bilibili.com/video/${target.bvid}` : ''),
            stack: (err && err.stack) || '',
          },
        });
        if (logged && logged.logId) errorLogId = logged.logId;
      } catch {
        // Ignore logging failure
      }
      showToast({
        title: '下载失败',
        msg,
        status: 'error',
        errorLogId,
        autoCloseMs: 8000,
      });
    }
  }

  pillEl.addEventListener('mouseenter', () => {
    isPointerInsidePill = true;
    clearTimeout(idleFadeTimer);
    clearTimeout(hideGraceTimer);
    hideGraceTimer = null;
    pillEl.classList.remove('faded');
  });

  pillEl.addEventListener('mouseleave', () => {
    isPointerInsidePill = false;
    if (currentTarget && currentTarget.isPlayer) {
      resetIdleFade(true);
    }
  });

  primaryBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (currentTarget) {
      triggerDownload(currentTarget);
    }
  });

  secondaryBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (currentTarget && currentTarget.secondary) {
      triggerDownload(currentTarget.secondary);
    }
  });

  function cleanup() {
    clearTimeout(detectTimer);
    clearTimeout(hideGraceTimer);
    hideGraceTimer = null;
    clearTimeout(idleFadeTimer);
    clearTimeout(toastHideTimer);
    lastPillRect = null;
    ac.abort();
    if (host && host.parentNode) {
      host.remove();
    }
    window.__EMS_CONTENT_LOADED__ = false;
  }

  window.__EMS_CONTENT_CLEANUP__ = cleanup;
  document.addEventListener('__ems_supersede__', cleanup, { signal });

  function isExtensionAlive() {
    try {
      return Boolean(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  function runDetectionAt(x, y) {
    if (!isExtensionAlive()) {
      cleanup();
      return;
    }
    if (!settings.enableHoverBtn || isPointerInsidePill) return;
    if (isPointerInPillBridge(x, y)) {
      clearTimeout(hideGraceTimer);
      hideGraceTimer = null;
      return;
    }
    if (x < 0 || y < 0) return;

    const hit = Detector.detectMediaAt(x, y, settings, host);
    if (!hit) {
      if (currentTarget && pillEl.classList.contains('visible')) {
        if (!hideGraceTimer) {
          hideGraceTimer = setTimeout(() => {
            hideGraceTimer = null;
            if (!isPointerInsidePill && !isPointerInPillBridge(lastPointer.x, lastPointer.y)) {
              hidePill();
            }
          }, 130);
        }
      } else {
        hidePill();
      }
      return;
    }

    clearTimeout(hideGraceTimer);
    hideGraceTimer = null;
    showPillForTarget(hit);
  }

  document.addEventListener(
    'mousemove',
    (e) => {
      if (!isExtensionAlive()) {
        cleanup();
        return;
      }
      lastPointer.x = e.clientX;
      lastPointer.y = e.clientY;
      if (!settings.enableHoverBtn || isPointerInsidePill) return;

      if (currentTarget && currentTarget.isPlayer) {
        resetIdleFade(true);
      }

      clearTimeout(detectTimer);
      detectTimer = setTimeout(() => {
        runDetectionAt(lastPointer.x, lastPointer.y);
      }, 45);
    },
    { passive: true, signal }
  );

  document.addEventListener(
    'mouseleave',
    () => {
      if (!isPointerInsidePill) hidePill();
    },
    { passive: true, signal }
  );

  window.addEventListener(
    'scroll',
    () => {
      if (currentTarget) hidePill();
    },
    { passive: true, capture: true, signal }
  );

  // Alt + S shortcut
  document.addEventListener(
    'keydown',
    (e) => {
      if (!isExtensionAlive()) {
        cleanup();
        return;
      }
      if (!settings.enableAltS) return;
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.code !== 'KeyS') return;

      const active = document.activeElement;
      if (
        active &&
        (active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          active.isContentEditable)
      ) {
        return;
      }

      const target =
        currentTarget ||
        (lastPointer.x >= 0 ? Detector.detectMediaAt(lastPointer.x, lastPointer.y, settings, host) : null);
      if (target) {
        e.preventDefault();
        e.stopPropagation();
        triggerDownload(target);
      }
    },
    { capture: true, signal }
  );

  // Alt + Click shortcut
  document.addEventListener(
    'click',
    (e) => {
      if (!isExtensionAlive()) {
        cleanup();
        return;
      }
      if (!settings.enableAltClick) return;
      if (!e.altKey || e.button !== 0) return;
      if (host.contains(e.target)) return;

      const hit = Detector.detectMediaAt(e.clientX, e.clientY, settings, host);
      if (hit) {
        e.preventDefault();
        e.stopPropagation();
        triggerDownload(hit);
      }
    },
    { capture: true, signal }
  );

  // Track right-click coordinates for context menu
  document.addEventListener(
    'contextmenu',
    (e) => {
      if (!isExtensionAlive()) {
        cleanup();
        return;
      }
      lastContextCoords = { x: e.clientX, y: e.clientY };
    },
    { capture: true, signal }
  );

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'EMS_PING') {
      sendResponse({ alive: true });
      return;
    }

    if (msg.type === 'GET_PAGE_DOMAINS') {
      const counts = new Map();
      try {
        const entries = performance.getEntriesByType('resource') || [];
        for (const item of entries) {
          if (!item || !item.name || !item.name.startsWith('http')) continue;
          try {
            const hostName = new URL(item.name).hostname.toLowerCase();
            if (!hostName || hostName === 'localhost') continue;
            counts.set(hostName, (counts.get(hostName) || 0) + 1);
          } catch {
            // Ignore malformed URL
          }
        }
      } catch {
        // Ignore performance API issues
      }
      const domains = Array.from(counts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 20)
        .map(([d]) => d);
      sendResponse({ ok: true, pageHost: location.hostname.toLowerCase(), domains });
      return;
    }

    if (msg.type === 'GET_CONTEXT_MEDIA') {
      const coords = lastContextCoords.x >= 0 ? lastContextCoords : lastPointer;
      const hit = coords.x >= 0 ? Detector.detectMediaAt(coords.x, coords.y, settings, host) : null;
      if (!hit) {
        sendResponse({ ok: false, error: '当前鼠标位置未检测到可下载的图片或视频' });
        return;
      }
      if (hit.kind === 'bilibili-video') {
        Detector.requestBiliPlayinfo(hit.bvid, hit.cid, settings.biliPreferredQn)
          .then((resolved) => {
            sendResponse({
              ok: true,
              task: {
                kind: 'bilibili-video',
                site: 'bilibili',
                bvid: resolved.bvid || hit.bvid,
                cid: resolved.cid || hit.cid,
                title: resolved.title || hit.title || hit.bvid,
                filenameHint: `${resolved.title || hit.title || hit.bvid}_${resolved.bvid || hit.bvid}.mp4`,
                playinfo: resolved.playinfo,
              },
            });
          })
          .catch((err) => {
            sendResponse({ ok: false, error: (err && err.message) || 'B站视频解析失败' });
          });
        return true; // Async sendResponse
      }

      const cleanTask = { ...hit };
      delete cleanTask.rect;
      delete cleanTask.secondary;
      sendResponse({ ok: true, task: cleanTask });
      return;
    }

    if (msg.type === 'DOWNLOAD_PROGRESS') {
      showToast(msg.payload || {});
    }
  });
})();
