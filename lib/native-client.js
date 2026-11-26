/**
 * Service Worker client wrapper for Native Messaging host (com.ems.mediadownloader).
 * Provides permanent disk access without File System Access permission prompts,
 * plus opening saved folder/file in Windows Explorer.
 */
(function (root) {
  'use strict';

  const HOST_NAME = 'com.ems.mediadownloader';
  const CHUNK_SIZE = 512 * 1024; // 512 KB per Native Messaging chunk

  let port = null;
  let reqSeq = 0;
  const pending = new Map();

  function uint8ToBase64(bytes) {
    const sliceLimit = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i += sliceLimit) {
      const sub = bytes.subarray(i, Math.min(i + sliceLimit, bytes.byteLength));
      binary += String.fromCharCode.apply(null, sub);
    }
    return btoa(binary);
  }

  function ensurePort() {
    if (port) return port;
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.connectNative) {
      throw new Error('当前环境不支持 nativeMessaging');
    }

    const nextPort = chrome.runtime.connectNative(HOST_NAME);
    nextPort.onMessage.addListener((msg) => {
      if (!msg || !msg.reqId) return;
      const entry = pending.get(msg.reqId);
      if (!entry) return;
      pending.delete(msg.reqId);
      clearTimeout(entry.timer);
      if (msg.ok) {
        entry.resolve(msg);
      } else {
        entry.reject(new Error(msg.error || 'Native Host 返回错误'));
      }
    });

    nextPort.onDisconnect.addListener(() => {
      const lastErr =
        (chrome.runtime && chrome.runtime.lastError && chrome.runtime.lastError.message) ||
        'Native Host 连接已断开';
      if (port === nextPort) {
        port = null;
      }
      for (const [id, entry] of pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(lastErr));
        pending.delete(id);
      }
    });

    port = nextPort;
    return port;
  }

  function sendCommand(cmd, payload = {}, timeoutMs = 45000) {
    return new Promise((resolve, reject) => {
      let activePort;
      try {
        activePort = ensurePort();
      } catch (err) {
        reject(err);
        return;
      }

      const reqId = `nm_${Date.now()}_${++reqSeq}`;
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new Error(`Native Host 命令超时 (${cmd})`));
      }, timeoutMs);

      pending.set(reqId, { resolve, reject, timer });
      try {
        activePort.postMessage({ cmd, reqId, ...payload });
      } catch (err) {
        pending.delete(reqId);
        clearTimeout(timer);
        port = null;
        reject(err);
      }
    });
  }

  async function ping(dirPath = '') {
    try {
      return await sendCommand('PING', { dirPath }, 5000);
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  }

  async function pickFolder(initialDir = '') {
    return sendCommand('PICK_FOLDER', { initialDir }, 125000);
  }

  async function ensureDir(dirPath) {
    return sendCommand('ENSURE_DIR', { dirPath }, 10000);
  }

  async function openPath({ filePath = '', dirPath = '' }) {
    return sendCommand('OPEN_PATH', { filePath, dirPath }, 10000);
  }

  async function writeBufferSliced(writeId, bytes) {
    for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_SIZE) {
      const slice = bytes.subarray(offset, Math.min(offset + CHUNK_SIZE, bytes.byteLength));
      await sendCommand('WRITE_CHUNK', {
        writeId,
        dataBase64: uint8ToBase64(slice),
      });
    }
  }

  async function streamResponseToNative(baseDir, subDir, filename, response, onProgress) {
    const begin = await sendCommand('WRITE_BEGIN', { baseDir, subDir, filename });
    const { writeId } = begin;
    const totalBytes = Number((response.headers && response.headers.get('content-length')) || '0');
    let receivedBytes = 0;

    try {
      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        let stash = new Uint8Array(0);

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;

          receivedBytes += value.byteLength;

          const combined = new Uint8Array(stash.byteLength + value.byteLength);
          combined.set(stash, 0);
          combined.set(value, stash.byteLength);

          let pos = 0;
          while (combined.byteLength - pos >= CHUNK_SIZE) {
            const slice = combined.subarray(pos, pos + CHUNK_SIZE);
            await sendCommand('WRITE_CHUNK', {
              writeId,
              dataBase64: uint8ToBase64(slice),
            });
            pos += CHUNK_SIZE;
          }
          stash = combined.subarray(pos);

          if (typeof onProgress === 'function') {
            const pct = totalBytes > 0
              ? Math.min(99, Math.round((receivedBytes / totalBytes) * 100))
              : -1;
            onProgress(pct, receivedBytes, totalBytes);
          }
        }

        if (stash.byteLength > 0) {
          await sendCommand('WRITE_CHUNK', {
            writeId,
            dataBase64: uint8ToBase64(stash),
          });
        }
      } else {
        const bytes = new Uint8Array(await response.arrayBuffer());
        receivedBytes = bytes.byteLength;
        await writeBufferSliced(writeId, bytes);
        if (typeof onProgress === 'function') {
          onProgress(100, receivedBytes, receivedBytes);
        }
      }

      const endRes = await sendCommand('WRITE_END', { writeId });
      return {
        finalName: endRes.finalName,
        fullPath: endRes.fullPath,
        dirPath: endRes.dirPath,
        bytesWritten: endRes.bytesWritten,
      };
    } catch (err) {
      await sendCommand('WRITE_ABORT', { writeId }).catch(() => {});
      throw err;
    }
  }

  async function writeChunksToNative(baseDir, subDir, filename, chunks, onProgress) {
    const begin = await sendCommand('WRITE_BEGIN', { baseDir, subDir, filename });
    const { writeId } = begin;
    const totalBytes = chunks.reduce((sum, c) => sum + (c ? c.byteLength : 0), 0);
    let written = 0;

    try {
      for (const chunk of chunks) {
        if (!chunk || chunk.byteLength === 0) continue;
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        await writeBufferSliced(writeId, bytes);
        written += bytes.byteLength;
        if (typeof onProgress === 'function' && totalBytes > 0) {
          onProgress(Math.min(99, Math.round((written / totalBytes) * 100)), written, totalBytes);
        }
      }
      const endRes = await sendCommand('WRITE_END', { writeId });
      if (typeof onProgress === 'function') {
        onProgress(100, endRes.bytesWritten, totalBytes);
      }
      return {
        finalName: endRes.finalName,
        fullPath: endRes.fullPath,
        dirPath: endRes.dirPath,
        bytesWritten: endRes.bytesWritten,
      };
    } catch (err) {
      await sendCommand('WRITE_ABORT', { writeId }).catch(() => {});
      throw err;
    }
  }

  const api = {
    HOST_NAME,
    ping,
    pickFolder,
    ensureDir,
    openPath,
    streamResponseToNative,
    writeChunksToNative,
  };

  root.MediaSaverNative = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
