/**
 * Shared File System Access & Settings storage helper.
 * Works in both Extension Pages (window) and MV3 Service Worker (self).
 */
(function (root) {
  'use strict';

  const DB_NAME = 'MediaSaverDB';
  const DB_VERSION = 1;
  const STORE_NAME = 'handles';
  const DIR_HANDLE_KEY = 'saveDir';

  const DEFAULT_SETTINGS = Object.freeze({
    enableHoverBtn: true,
    btnPosition: 'top-right', // 'top-right' | 'top-left'
    enableAltS: true,
    enableAltClick: false,
    groupBySite: false,
    minWidth: 100,
    minHeight: 100,
    biliPreferredQn: 120,
  });

  const WINDOWS_RESERVED_NAMES = new Set([
    'CON', 'PRN', 'AUX', 'NUL',
    'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
    'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
  ]);

  function openDatabase() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    });
  }

  async function getDirHandle() {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(DIR_HANDLE_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error || new Error('Failed to read directory handle'));
      tx.oncomplete = () => db.close();
    });
  }

  async function saveDirHandle(handle) {
    if (!handle) {
      throw new Error('Invalid directory handle');
    }
    const db = await openDatabase();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.put(handle, DIR_HANDLE_KEY);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error || new Error('Failed to save directory handle'));
      tx.oncomplete = () => db.close();
    });

    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      await chrome.storage.local.set({
        savedDirName: handle.name || '已选目录',
        savedDirUpdatedAt: Date.now(),
      });
    }
  }

  async function clearDirHandle() {
    const db = await openDatabase();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.delete(DIR_HANDLE_KEY);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error || new Error('Failed to clear directory handle'));
      tx.oncomplete = () => db.close();
    });

    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      await chrome.storage.local.remove(['savedDirName', 'savedDirUpdatedAt']);
    }
  }

  async function queryDirPermission(handle) {
    if (!handle || typeof handle.queryPermission !== 'function') {
      return 'denied';
    }
    try {
      return await handle.queryPermission({ mode: 'readwrite' });
    } catch {
      return 'denied';
    }
  }

  async function requestDirPermission(handle) {
    if (!handle || typeof handle.requestPermission !== 'function') {
      return 'denied';
    }
    try {
      return await handle.requestPermission({ mode: 'readwrite' });
    } catch {
      return 'denied';
    }
  }

  async function getSettings() {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
      return { ...DEFAULT_SETTINGS };
    }
    const stored = await chrome.storage.local.get('settings');
    return {
      ...DEFAULT_SETTINGS,
      ...(stored && stored.settings ? stored.settings : {}),
    };
  }

  async function saveSettings(partial) {
    const current = await getSettings();
    const next = {
      ...current,
      ...partial,
    };
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      await chrome.storage.local.set({ settings: next });
    }
    return next;
  }

  async function getNativeSaveDir() {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
      return '';
    }
    const stored = await chrome.storage.local.get('nativeSaveDir');
    return typeof stored.nativeSaveDir === 'string' ? stored.nativeSaveDir.trim() : '';
  }

  async function setNativeSaveDir(dirPath) {
    const clean = typeof dirPath === 'string' ? dirPath.trim() : '';
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      if (clean) {
        await chrome.storage.local.set({ nativeSaveDir: clean });
      } else {
        await chrome.storage.local.remove('nativeSaveDir');
      }
    }
    return clean;
  }

  const MAX_LOG_ITEMS = 100;

  function formatLocalTime(ts) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return (
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
      `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    );
  }

  async function getLogs() {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
      return [];
    }
    const stored = await chrome.storage.local.get('emsLogs');
    return Array.isArray(stored.emsLogs) ? stored.emsLogs : [];
  }

  async function appendLog(entry) {
    const now = Date.now();
    const logItem = {
      id: `log_${now}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: now,
      createdAt: formatLocalTime(now),
      level: entry && entry.level === 'error' ? 'error' : 'info',
      title: (entry && entry.title) || '',
      message: (entry && entry.message) || '',
      pageUrl: (entry && entry.pageUrl) || '',
      mediaUrl: (entry && entry.mediaUrl) || '',
      fallbackUrl: (entry && entry.fallbackUrl) || '',
      kind: (entry && entry.kind) || '',
      site: (entry && entry.site) || '',
      targetDir: (entry && entry.targetDir) || '',
      savedFilePath: (entry && entry.savedFilePath) || '',
      savedDirPath: (entry && entry.savedDirPath) || '',
      stack: (entry && entry.stack) || '',
      extra: (entry && entry.extra) || '',
    };

    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      const existing = await getLogs();
      const updated = [logItem, ...existing].slice(0, MAX_LOG_ITEMS);
      await chrome.storage.local.set({ emsLogs: updated });
    }
    return logItem;
  }

  async function clearLogs() {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      await chrome.storage.local.set({ emsLogs: [] });
    }
  }

  function sanitizeFilename(rawName, fallbackExt = '') {
    let input = String(rawName || '').trim();
    // Strip control chars and Windows forbidden chars
    input = input
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/[<>:"/\\|?*]/g, '_')
      .replace(/\s+/g, ' ')
      .trim();

    let ext = '';
    const cleanFallback = String(fallbackExt || '')
      .replace(/^\.+/, '')
      .replace(/[^a-zA-Z0-9]/g, '')
      .toLowerCase();

    const lastDot = input.lastIndexOf('.');
    if (lastDot > 0 && lastDot < input.length - 1) {
      const candidateExt = input.slice(lastDot + 1).toLowerCase();
      if (/^[a-z0-9]{1,8}$/.test(candidateExt)) {
        ext = candidateExt;
        input = input.slice(0, lastDot);
      }
    }

    if (!ext && cleanFallback) {
      ext = cleanFallback;
    }

    // Strip trailing dots/spaces (invalid on Windows)
    let base = input.replace(/[. ]+$/g, '').trim();
    if (!base) {
      base = `media_${Date.now()}`;
    }

    if (base.length > 140) {
      base = base.slice(0, 140).replace(/[. ]+$/g, '');
    }

    if (WINDOWS_RESERVED_NAMES.has(base.toUpperCase())) {
      base = `_${base}`;
    }

    return ext ? `${base}.${ext}` : base;
  }

  function splitBaseAndExt(filename) {
    const lastDot = filename.lastIndexOf('.');
    if (lastDot > 0 && lastDot < filename.length - 1) {
      return {
        base: filename.slice(0, lastDot),
        ext: filename.slice(lastDot),
      };
    }
    return { base: filename, ext: '' };
  }

  async function resolveTargetSubdir(rootHandle, siteKey, groupBySite) {
    if (!groupBySite || !siteKey) {
      return rootHandle;
    }
    const safeDir = sanitizeFilename(siteKey, '').replace(/\./g, '_') || 'other';
    return await rootHandle.getDirectoryHandle(safeDir, { create: true });
  }

  async function getUniqueFileHandle(dirHandle, filename) {
    const safeName = sanitizeFilename(filename);
    const { base, ext } = splitBaseAndExt(safeName);

    for (let index = 0; index < 1000; index++) {
      const candidate = index === 0 ? `${base}${ext}` : `${base} (${index})${ext}`;
      try {
        await dirHandle.getFileHandle(candidate, { create: false });
        // File already exists, try next index
      } catch (err) {
        if (err && err.name === 'NotFoundError') {
          const handle = await dirHandle.getFileHandle(candidate, { create: true });
          return { fileHandle: handle, finalName: candidate };
        }
        throw err;
      }
    }

    const fallbackName = `${base}_${Date.now()}${ext}`;
    const handle = await dirHandle.getFileHandle(fallbackName, { create: true });
    return { fileHandle: handle, finalName: fallbackName };
  }

  async function streamResponseToFile(dirHandle, filename, response, onProgress) {
    const { fileHandle, finalName } = await getUniqueFileHandle(dirHandle, filename);
    const writable = await fileHandle.createWritable();

    const contentLengthHeader = response.headers ? response.headers.get('content-length') : null;
    const totalBytes = contentLengthHeader ? Number(contentLengthHeader) : 0;
    let receivedBytes = 0;

    try {
      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            await writable.write(value);
            receivedBytes += value.byteLength;
            if (typeof onProgress === 'function') {
              const pct = totalBytes > 0
                ? Math.min(99, Math.round((receivedBytes / totalBytes) * 100))
                : -1;
              onProgress(pct, receivedBytes, totalBytes);
            }
          }
        }
      } else {
        const buf = await response.arrayBuffer();
        await writable.write(buf);
        receivedBytes = buf.byteLength;
        if (typeof onProgress === 'function') {
          onProgress(100, receivedBytes, receivedBytes);
        }
      }
      await writable.close();
      return { finalName, bytesWritten: receivedBytes };
    } catch (err) {
      try {
        await writable.abort();
      } catch {
        // Ignore abort errors
      }
      throw err;
    }
  }

  async function writeChunksToFile(dirHandle, filename, chunks, onProgress) {
    const { fileHandle, finalName } = await getUniqueFileHandle(dirHandle, filename);
    const writable = await fileHandle.createWritable();
    const totalBytes = chunks.reduce((acc, c) => acc + c.byteLength, 0);
    let written = 0;

    try {
      for (const chunk of chunks) {
        if (!chunk || chunk.byteLength === 0) continue;
        await writable.write(chunk);
        written += chunk.byteLength;
        if (typeof onProgress === 'function' && totalBytes > 0) {
          onProgress(Math.min(99, Math.round((written / totalBytes) * 100)), written, totalBytes);
        }
      }
      await writable.close();
      if (typeof onProgress === 'function') {
        onProgress(100, written, totalBytes);
      }
      return { finalName, bytesWritten: written };
    } catch (err) {
      try {
        await writable.abort();
      } catch {
        // Ignore abort errors
      }
      throw err;
    }
  }

  const api = {
    DEFAULT_SETTINGS,
    getDirHandle,
    saveDirHandle,
    clearDirHandle,
    queryDirPermission,
    requestDirPermission,
    getSettings,
    saveSettings,
    getNativeSaveDir,
    setNativeSaveDir,
    getLogs,
    appendLog,
    clearLogs,
    sanitizeFilename,
    resolveTargetSubdir,
    getUniqueFileHandle,
    streamResponseToFile,
    writeChunksToFile,
  };

  root.MediaSaverFS = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
