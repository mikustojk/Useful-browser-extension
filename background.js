importScripts('lib/fs-storage.js', 'lib/native-client.js', 'lib/mp4-merger.js', 'lib/proxy-manager.js');

const CTX_MENU_ID = 'edge-media-saver-ctx';
const SESSION_QUEUE_KEY = 'ems_pending_tasks';
const memoryQueue = [];
const tabInjectionLocks = new Map();
let authWindowId = null;
let isDrainingQueue = false;
let activePickPromise = null;

function isHttpUrl(urlStr) {
  return typeof urlStr === 'string' && /^https?:\/\//i.test(urlStr);
}

function isHookTargetUrl(urlStr) {
  if (!isHttpUrl(urlStr)) return false;
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return (
      host.endsWith('bilibili.com') ||
      host === 'x.com' ||
      host.endsWith('.x.com') ||
      host === 'twitter.com' ||
      host.endsWith('.twitter.com')
    );
  } catch {
    return false;
  }
}

async function ensureTabInjected(tabId, tabUrl) {
  if (!tabId || !isHttpUrl(tabUrl)) return false;
  if (tabInjectionLocks.has(tabId)) {
    return tabInjectionLocks.get(tabId);
  }

  const job = (async () => {
    try {
      const pong = await chrome.tabs.sendMessage(tabId, { type: 'EMS_PING' }, { frameId: 0 });
      if (pong && pong.alive) return true;
    } catch {
      // Not injected yet
    }

    try {
      if (isHookTargetUrl(tabUrl)) {
        await chrome.scripting
          .executeScript({
            target: { tabId, allFrames: true },
            world: 'MAIN',
            files: ['content/page-hook.js'],
          })
          .catch(() => {});
      }

      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: 'ISOLATED',
        files: ['content/detector.js', 'content/content.js'],
      });
      return true;
    } catch {
      return false;
    } finally {
      tabInjectionLocks.delete(tabId);
    }
  })();

  tabInjectionLocks.set(tabId, job);
  return job;
}

async function injectIntoAllOpenTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
    await Promise.allSettled(tabs.map((t) => ensureTabInjected(t.id, t.url)));
  } catch {
    // Ignore tab query errors
  }
}

const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
};

chrome.runtime.onInstalled.addListener((details) => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: CTX_MENU_ID,
      title: '⬇ 下载当前图片或视频',
      contexts: ['all'],
    });
  });

  if (details && details.reason === 'install') {
    chrome.tabs.create({
      url: chrome.runtime.getURL('ui/options.html?welcome=1'),
    });
  }

  injectIntoAllOpenTabs().catch(() => {});
  MediaSaverProxy.applySavedProxyConfig().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  injectIntoAllOpenTabs().catch(() => {});
  MediaSaverProxy.applySavedProxyConfig().catch(() => {});
});

// Ensure already-open tabs work right away after extension load/reload
injectIntoAllOpenTabs().catch(() => {});
MediaSaverProxy.applySavedProxyConfig().catch(() => {});

chrome.windows.onRemoved.addListener((winId) => {
  if (winId === authWindowId) {
    authWindowId = null;
  }
});

async function getPendingQueue() {
  if (memoryQueue.length > 0) return memoryQueue;
  try {
    if (chrome.storage && chrome.storage.session) {
      const res = await chrome.storage.session.get(SESSION_QUEUE_KEY);
      if (Array.isArray(res[SESSION_QUEUE_KEY]) && res[SESSION_QUEUE_KEY].length > 0) {
        memoryQueue.push(...res[SESSION_QUEUE_KEY]);
      }
    }
  } catch {
    // Ignore storage.session errors
  }
  return memoryQueue;
}

async function syncPendingQueue() {
  try {
    if (chrome.storage && chrome.storage.session) {
      await chrome.storage.session.set({ [SESSION_QUEUE_KEY]: memoryQueue });
    }
  } catch {
    // Ignore storage.session quota/availability errors
  }
}

async function pushPendingTask(entry) {
  await getPendingQueue();
  memoryQueue.push(entry);
  await syncPendingQueue();
}

function sendToast(tabId, payload) {
  if (!tabId) return;
  try {
    chrome.tabs.sendMessage(tabId, { type: 'DOWNLOAD_PROGRESS', payload }).catch(() => {});
  } catch {
    // Tab might be closed or restricted
  }
}

async function openOrFocusOptions(query = '') {
  const targetPrefix = chrome.runtime.getURL('ui/options.html');
  const tabs = await chrome.tabs.query({});
  const existing = tabs.find((t) => t.url && t.url.startsWith(targetPrefix));
  if (existing) {
    await chrome.tabs.update(existing.id, { active: true });
    if (existing.windowId) {
      await chrome.windows.update(existing.windowId, { focused: true });
    }
    return;
  }
  await chrome.tabs.create({ url: `${targetPrefix}${query}` });
}

async function openOrFocusAuthWindow() {
  if (authWindowId !== null) {
    try {
      const win = await chrome.windows.get(authWindowId);
      if (win) {
        await chrome.windows.update(authWindowId, { focused: true });
        return;
      }
    } catch {
      authWindowId = null;
    }
  }

  const win = await chrome.windows.create({
    url: chrome.runtime.getURL('ui/auth.html'),
    type: 'popup',
    width: 460,
    height: 310,
    focused: true,
  });
  if (win && win.id) {
    authWindowId = win.id;
  }
}

function inferExtension(urlStr, contentType, fallbackExt) {
  if (contentType) {
    const mime = contentType.split(';')[0].trim().toLowerCase();
    if (MIME_TO_EXT[mime]) {
      return MIME_TO_EXT[mime];
    }
  }
  try {
    const u = new URL(urlStr);
    const fmt = (u.searchParams.get('format') || '').toLowerCase();
    if (fmt && /^[a-z0-9]{2,5}$/.test(fmt)) return fmt === 'jpeg' ? 'jpg' : fmt;
    const seg = (u.pathname.split('/').pop() || '').split(':')[0];
    const m = seg.match(/\.([a-zA-Z0-9]{2,5})$/);
    if (m) {
      const ext = m[1].toLowerCase();
      return ext === 'jpeg' ? 'jpg' : ext;
    }
  } catch {
    // Ignore URL parse error
  }
  return fallbackExt;
}

function stripExt(name) {
  return String(name || '').replace(/\.[a-zA-Z0-9]{1,6}$/, '');
}

function buildTwitterSyndicationToken(tweetId) {
  return ((Number(tweetId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

async function resolveTwitterVideoFallback(tweetId, posterStem) {
  if (!tweetId) {
    throw new Error('未能识别推文 ID，请播放该视频后重试');
  }
  const token = buildTwitterSyndicationToken(tweetId);
  const apiUrl = `https://cdn.syndication.twimg.com/tweet-result?id=${encodeURIComponent(tweetId)}&token=${encodeURIComponent(token)}`;
  const res = await fetch(apiUrl);
  if (!res.ok) {
    throw new Error(`Twitter 视频解析请求失败 (${res.status})，请先播放视频后再试`);
  }
  const data = await res.json();

  const mediaCandidates = [];
  if (Array.isArray(data.mediaDetails)) {
    mediaCandidates.push(...data.mediaDetails);
  }
  if (data.video && Array.isArray(data.video.variants)) {
    mediaCandidates.push({
      media_url_https: data.video.poster || '',
      video_info: { variants: data.video.variants },
    });
  }

  let matched = null;
  if (posterStem) {
    matched = mediaCandidates.find(
      (m) => m && m.media_url_https && String(m.media_url_https).includes(posterStem)
    );
  }
  if (!matched) {
    matched = mediaCandidates.find((m) => m && m.video_info && Array.isArray(m.video_info.variants));
  }

  if (!matched || !matched.video_info || !Array.isArray(matched.video_info.variants)) {
    throw new Error('未在推文接口中找到 MP4 视频流，请先点击播放视频再下载');
  }

  const mp4s = matched.video_info.variants
    .filter((v) => v && v.content_type === 'video/mp4' && v.url)
    .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));

  if (mp4s.length === 0) {
    throw new Error('该推文视频未提供 MP4 格式流');
  }
  return mp4s[0].url;
}

function getStreamUrls(streamObj) {
  const urls = [];
  if (!streamObj) return urls;
  const primary = streamObj.baseUrl || streamObj.base_url || streamObj.url;
  if (primary) urls.push(primary);
  const backups = streamObj.backupUrl || streamObj.backup_url;
  if (Array.isArray(backups)) {
    for (const b of backups) {
      if (b && !urls.includes(b)) urls.push(b);
    }
  }
  return urls;
}

function selectBiliDashStreams(dash, preferredQn) {
  const videos = Array.isArray(dash.video)
    ? dash.video.filter((v) => getStreamUrls(v).length > 0)
    : [];
  if (videos.length === 0) {
    throw new Error('B站视频流列表为空');
  }

  const targetQn = Number(preferredQn) || 120;
  const qnValues = Array.from(new Set(videos.map((v) => Number(v.id) || 0))).sort((a, b) => b - a);
  let chosenQn = qnValues.find((q) => q <= targetQn);
  if (chosenQn === undefined) {
    chosenQn = qnValues[qnValues.length - 1];
  }

  const sameQnVideos = videos.filter((v) => (Number(v.id) || 0) === chosenQn);
  const codecPriority = (v) => {
    const codecs = String(v.codecs || '').toLowerCase();
    if (codecs.startsWith('avc') || v.codecid === 7) return 3; // Best compatibility
    if (codecs.startsWith('hev') || codecs.startsWith('hvc') || v.codecid === 12) return 2;
    return 1;
  };

  sameQnVideos.sort((a, b) => {
    const cp = codecPriority(b) - codecPriority(a);
    if (cp !== 0) return cp;
    return (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0);
  });

  const audios = Array.isArray(dash.audio)
    ? dash.audio.filter((a) => getStreamUrls(a).length > 0)
    : [];
  audios.sort((a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0));

  return {
    videoStream: sameQnVideos[0],
    audioStream: audios.length > 0 ? audios[0] : null,
  };
}

const STATIC_BILI_DOMAINS = [
  'bilivideo.com',
  'bilivideo.cn',
  'hdslb.com',
  'biliimg.com',
  'akamaized.net',
  'szbdyd.com',
  'smtcdns.net',
];
const dynamicBiliDomains = new Set();

async function ensureBiliRefererForUrl(urlStr) {
  if (!isHttpUrl(urlStr)) return;
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    if (!host) return;
    if (STATIC_BILI_DOMAINS.some((d) => host === d || host.endsWith('.' + d))) {
      return;
    }
    if (dynamicBiliDomains.has(host)) return;
    dynamicBiliDomains.add(host);
    if (chrome.declarativeNetRequest && chrome.declarativeNetRequest.updateSessionRules) {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [100],
        addRules: [
          {
            id: 100,
            priority: 1,
            action: {
              type: 'modifyHeaders',
              requestHeaders: [
                { header: 'Referer', operation: 'set', value: 'https://www.bilibili.com/' },
                { header: 'Origin', operation: 'set', value: 'https://www.bilibili.com' },
              ],
            },
            condition: {
              requestDomains: Array.from(dynamicBiliDomains),
              resourceTypes: ['xmlhttprequest', 'media', 'image', 'other'],
            },
          },
        ],
      });
    }
  } catch {
    // Ignore session rule failures
  }
}

async function fetchStreamBytes(urls, onChunkProgress) {
  let lastError = null;
  for (const url of urls) {
    try {
      await ensureBiliRefererForUrl(url);
      const res = await fetch(url);
      if (!res.ok) {
        lastError = new Error(`HTTP ${res.status}`);
        continue;
      }
      const contentLen = Number(res.headers.get('content-length') || '0');
      if (!res.body || typeof res.body.getReader !== 'function') {
        const buf = new Uint8Array(await res.arrayBuffer());
        if (onChunkProgress) onChunkProgress(buf.byteLength, buf.byteLength);
        return buf;
      }

      const reader = res.body.getReader();
      const chunks = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          chunks.push(value);
          received += value.byteLength;
          if (onChunkProgress) onChunkProgress(received, contentLen);
        }
      }

      const out = new Uint8Array(received);
      let offset = 0;
      for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
      }
      return out;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('媒体分流拉取失败');
}

async function downloadDirectStream(
  url,
  destination,
  baseHint,
  fallbackExt,
  tabId,
  labelTitle,
  fallbackUrl = '',
  logMeta = {}
) {
  sendToast(tabId, { title: labelTitle, msg: '正在连接服务器...', percent: 12 });
  let finalUsedUrl = url;
  let res = await fetch(url);
  if (!res.ok && fallbackUrl && fallbackUrl !== url) {
    finalUsedUrl = fallbackUrl;
    res = await fetch(fallbackUrl);
  }
  if (!res.ok) {
    throw new Error(`下载请求失败 (HTTP ${res.status}) - ${finalUsedUrl}`);
  }

  const ext = inferExtension(finalUsedUrl, res.headers.get('content-type'), fallbackExt);
  const cleanName = MediaSaverFS.sanitizeFilename(stripExt(baseHint), ext);

  let result;
  if (destination.mode === 'native') {
    result = await MediaSaverNative.streamResponseToNative(
      destination.baseDir,
      destination.subDir,
      cleanName,
      res,
      (pct) => {
        sendToast(tabId, {
          title: labelTitle,
          msg: cleanName,
          percent: pct >= 0 ? pct : 50,
        });
      }
    );
  } else {
    result = await MediaSaverFS.streamResponseToFile(destination.targetDir, cleanName, res, (pct) => {
      sendToast(tabId, {
        title: labelTitle,
        msg: cleanName,
        percent: pct >= 0 ? pct : 50,
      });
    });
  }

  const displayDir = result.dirPath || destination.baseDir || (destination.targetDir && destination.targetDir.name) || '';
  await MediaSaverFS.appendLog({
    level: 'info',
    title: '保存成功',
    message: `${result.finalName} (${result.bytesWritten || 0} 字节)`,
    pageUrl: logMeta.pageUrl || '',
    mediaUrl: finalUsedUrl,
    fallbackUrl,
    kind: logMeta.kind || '',
    site: logMeta.site || '',
    targetDir: displayDir,
    savedFilePath: result.fullPath || '',
    savedDirPath: result.dirPath || '',
  });

  sendToast(tabId, {
    title: '保存成功',
    msg: result.dirPath ? `${result.dirPath} / ${result.finalName}` : `${displayDir} / ${result.finalName}`,
    percent: 100,
    status: 'success',
    savedFilePath: result.fullPath || '',
    savedDirPath: result.dirPath || '',
    autoCloseMs: 6500,
  });
}

async function executeDownloadTask(task, tabId, destination, pageUrl = '') {
  const settings = await MediaSaverFS.getSettings();
  let finalDestination = destination;
  if (destination.mode === 'fs') {
    const resolvedDir = await MediaSaverFS.resolveTargetSubdir(
      destination.rootHandle,
      task.site || 'other',
      settings.groupBySite
    );
    finalDestination = { mode: 'fs', targetDir: resolvedDir };
  } else if (destination.mode === 'native') {
    finalDestination = {
      mode: 'native',
      baseDir: destination.baseDir,
      subDir: settings.groupBySite ? (task.site || 'other') : '',
    };
  }

  const logMeta = {
    pageUrl: pageUrl || task.pageUrl || '',
    kind: task.kind || '',
    site: task.site || 'other',
  };

  try {
    if (task.site === 'bilibili') {
      await ensureBiliRefererForUrl(task.url);
      if (task.fallbackUrl) await ensureBiliRefererForUrl(task.fallbackUrl);
    }

    if (task.kind === 'image') {
      await downloadDirectStream(
        task.url,
        finalDestination,
        task.filenameHint || `image_${Date.now()}`,
        'jpg',
        tabId,
        '正在保存图片',
        task.fallbackUrl || '',
        logMeta
      );
      return;
    }

    if (task.kind === 'video') {
      await downloadDirectStream(
        task.url,
        finalDestination,
        task.filenameHint || `video_${Date.now()}`,
        'mp4',
        tabId,
        '正在保存视频',
        '',
        logMeta
      );
      return;
    }

    if (task.kind === 'twitter-video') {
      sendToast(tabId, {
        title: '正在获取 Twitter 视频',
        msg: task.filenameHint || '解析高清 MP4 流...',
        percent: 8,
      });
      let mp4Url = task.directUrl;
      if (!mp4Url) {
        mp4Url = await resolveTwitterVideoFallback(task.tweetId, task.posterStem);
      }
      await downloadDirectStream(
        mp4Url,
        finalDestination,
        task.filenameHint || `twitter_${task.tweetId || Date.now()}`,
        'mp4',
        tabId,
        '正在保存 Twitter 视频',
        '',
        logMeta
      );
      return;
    }

    if (task.kind === 'bilibili-video') {
      const playinfo = task.playinfo;
      if (!playinfo) {
        throw new Error('缺少 B站播放流数据');
      }

      const rawTitle = task.filenameHint || `${task.title || task.bvid}.mp4`;
      const finalCleanName = MediaSaverFS.sanitizeFilename(stripExt(rawTitle), 'mp4');

      if (playinfo.dash && Array.isArray(playinfo.dash.video) && playinfo.dash.video.length > 0) {
        const { videoStream, audioStream } = selectBiliDashStreams(
          playinfo.dash,
          settings.biliPreferredQn
        );

        let vReceived = 0;
        let vTotal = 0;
        let aReceived = 0;
        let aTotal = 0;

        const updateCombinedProgress = () => {
          const total = vTotal + aTotal;
          const pct = total > 0
            ? Math.min(84, 10 + Math.round(((vReceived + aReceived) / total) * 74))
            : 45;
          sendToast(tabId, {
            title: '正在拉取 B站音视频流',
            msg: finalCleanName,
            percent: pct,
          });
        };

        sendToast(tabId, {
          title: '正在拉取 B站音视频流',
          msg: finalCleanName,
          percent: 10,
        });

        const videoPromise = fetchStreamBytes(getStreamUrls(videoStream), (rec, tot) => {
          vReceived = rec;
          if (tot > 0) vTotal = tot;
          updateCombinedProgress();
        });

        const audioPromise = audioStream
          ? fetchStreamBytes(getStreamUrls(audioStream), (rec, tot) => {
              aReceived = rec;
              if (tot > 0) aTotal = tot;
              updateCombinedProgress();
            })
          : Promise.resolve(null);

        const [videoBytes, audioBytes] = await Promise.all([videoPromise, audioPromise]);

        let outputChunks;
        if (audioBytes && audioBytes.byteLength > 0) {
          sendToast(tabId, {
            title: '正在无损混流 MP4',
            msg: finalCleanName,
            percent: 88,
          });
          outputChunks = Mp4Merger.mergeDashStreams(videoBytes, audioBytes);
        } else {
          outputChunks = [videoBytes];
        }

        let writeRes;
        if (finalDestination.mode === 'native') {
          writeRes = await MediaSaverNative.writeChunksToNative(
            finalDestination.baseDir,
            finalDestination.subDir,
            finalCleanName,
            outputChunks,
            (pct) => {
              sendToast(tabId, {
                title: '正在写入本地磁盘',
                msg: finalCleanName,
                percent: 90 + Math.round(pct * 0.1),
              });
            }
          );
        } else {
          writeRes = await MediaSaverFS.writeChunksToFile(
            finalDestination.targetDir,
            finalCleanName,
            outputChunks,
            (pct) => {
              sendToast(tabId, {
                title: '正在写入本地磁盘',
                msg: finalCleanName,
                percent: 90 + Math.round(pct * 0.1),
              });
            }
          );
        }

        const displayDir =
          writeRes.dirPath ||
          finalDestination.baseDir ||
          (finalDestination.targetDir && finalDestination.targetDir.name) ||
          '';

        await MediaSaverFS.appendLog({
          level: 'info',
          title: '保存成功',
          message: `${writeRes.finalName} (${writeRes.bytesWritten || 0} 字节)`,
          pageUrl: logMeta.pageUrl,
          mediaUrl: `https://www.bilibili.com/video/${task.bvid || ''}`,
          kind: task.kind,
          site: 'bilibili',
          targetDir: displayDir,
          savedFilePath: writeRes.fullPath || '',
          savedDirPath: writeRes.dirPath || '',
        });

        sendToast(tabId, {
          title: '保存成功',
          msg: writeRes.dirPath
            ? `${writeRes.dirPath} / ${writeRes.finalName}`
            : `${displayDir} / ${writeRes.finalName}`,
          percent: 100,
          status: 'success',
          savedFilePath: writeRes.fullPath || '',
          savedDirPath: writeRes.dirPath || '',
          autoCloseMs: 6500,
        });
        return;
      }

      if (Array.isArray(playinfo.durl) && playinfo.durl.length > 0) {
        const durlUrls = getStreamUrls(playinfo.durl[0]);
        if (durlUrls.length === 0) {
          throw new Error('B站 durl 流地址无效');
        }
        await ensureBiliRefererForUrl(durlUrls[0]);
        await downloadDirectStream(
          durlUrls[0],
          finalDestination,
          finalCleanName,
          'mp4',
          tabId,
          '正在保存 B站视频',
          durlUrls[1] || '',
          logMeta
        );
        return;
      }

      throw new Error('未找到可用的 B站 DASH 或 DURL 视频流');
    }

    throw new Error(`不支持的下载类型: ${task.kind}`);
  } catch (err) {
    const errMsg = (err && err.message) || '写入文件时发生错误';
    const mediaUrl =
      task.url ||
      task.directUrl ||
      (task.bvid ? `https://www.bilibili.com/video/${task.bvid}` : '');
    const dirLabel =
      finalDestination.mode === 'native'
        ? (finalDestination.subDir
            ? `${finalDestination.baseDir}\\${finalDestination.subDir}`
            : finalDestination.baseDir)
        : (finalDestination.targetDir && finalDestination.targetDir.name) || '';

    const logItem = await MediaSaverFS.appendLog({
      level: 'error',
      title: '下载失败',
      message: errMsg,
      pageUrl: logMeta.pageUrl,
      mediaUrl,
      fallbackUrl: task.fallbackUrl || '',
      kind: logMeta.kind,
      site: logMeta.site,
      targetDir: dirLabel,
      stack: (err && err.stack) || '',
      extra: task.bvid ? `bvid=${task.bvid}` : task.tweetId ? `tweetId=${task.tweetId}` : '',
    });

    sendToast(tabId, {
      title: '下载失败',
      msg: errMsg,
      status: 'error',
      errorLogId: logItem.id,
      autoCloseMs: 8000,
    });
  }
}

async function pickNativeFolderOnce(initialDir = '') {
  if (!activePickPromise) {
    activePickPromise = MediaSaverNative.pickFolder(initialDir).finally(() => {
      activePickPromise = null;
    });
  }
  return activePickPromise;
}

async function enqueueAndProcess(task, tabId, pageUrl = '') {
  const enrichedTask = { ...task, pageUrl: pageUrl || task.pageUrl || '' };
  const nativeSaveDir = await MediaSaverFS.getNativeSaveDir();
  if (nativeSaveDir) {
    await executeDownloadTask(
      enrichedTask,
      tabId,
      { mode: 'native', baseDir: nativeSaveDir },
      enrichedTask.pageUrl
    );
    return;
  }

  const pingRes = await MediaSaverNative.ping();
  if (pingRes.ok) {
    sendToast(tabId, {
      title: '请选择默认保存文件夹',
      msg: '选定一次后将永久免激活直存，无需重复授权',
      percent: 0,
    });
    try {
      const picked = await pickNativeFolderOnce();
      if (!picked.cancelled && picked.path) {
        await MediaSaverNative.ensureDir(picked.path);
        await MediaSaverFS.setNativeSaveDir(picked.path);
        await executeDownloadTask(
          enrichedTask,
          tabId,
          { mode: 'native', baseDir: picked.path },
          enrichedTask.pageUrl
        );
      } else {
        sendToast(tabId, {
          title: '已取消下载',
          msg: '未选择默认保存文件夹',
          status: 'error',
          autoCloseMs: 3500,
        });
      }
    } catch (err) {
      const logItem = await MediaSaverFS.appendLog({
        level: 'error',
        title: '选择目录失败',
        message: (err && err.message) || String(err),
        pageUrl: enrichedTask.pageUrl,
        kind: enrichedTask.kind,
        site: enrichedTask.site,
        stack: (err && err.stack) || '',
      });
      sendToast(tabId, {
        title: '选择目录失败',
        msg: logItem.message,
        status: 'error',
        errorLogId: logItem.id,
        autoCloseMs: 7000,
      });
    }
    return;
  }

  // Fallback to File System Access API when Native Host isn't registered
  const handle = await MediaSaverFS.getDirHandle();
  if (!handle) {
    await pushPendingTask({ task: enrichedTask, tabId });
    sendToast(tabId, {
      title: '尚未设置保存路径',
      msg: '请在打开的设置页选择本地保存文件夹，选好后将自动保存',
      percent: 0,
    });
    await openOrFocusOptions('?pick=1');
    return;
  }

  const perm = await MediaSaverFS.queryDirPermission(handle);
  if (perm !== 'granted') {
    await pushPendingTask({ task: enrichedTask, tabId });
    sendToast(tabId, {
      title: '需要激活写入权限',
      msg: '请在弹出的小窗点一下授权按钮，之后本次会话将全程静默保存',
      percent: 0,
    });
    await openOrFocusAuthWindow();
    return;
  }

  await executeDownloadTask(enrichedTask, tabId, { mode: 'fs', rootHandle: handle }, enrichedTask.pageUrl);
}

async function drainPendingTasks() {
  if (isDrainingQueue) return;
  isDrainingQueue = true;
  try {
    const nativeSaveDir = await MediaSaverFS.getNativeSaveDir();
    let destination = null;
    if (nativeSaveDir) {
      destination = { mode: 'native', baseDir: nativeSaveDir };
    } else {
      const handle = await MediaSaverFS.getDirHandle();
      if (!handle) return;
      const perm = await MediaSaverFS.queryDirPermission(handle);
      if (perm !== 'granted') return;
      destination = { mode: 'fs', rootHandle: handle };
    }

    const queue = await getPendingQueue();
    const batch = queue.splice(0, queue.length);
    await syncPendingQueue();
    for (const next of batch) {
      if (next && next.task) {
        await executeDownloadTask(next.task, next.tabId, destination, next.task.pageUrl || '');
      }
    }
  } finally {
    isDrainingQueue = false;
  }
}

function extractSiteKeyFromUrl(urlStr) {
  if (!isHttpUrl(urlStr)) return 'other';
  try {
    const h = new URL(urlStr).hostname.toLowerCase();
    if (!h || h === 'localhost' || /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':')) {
      return 'other';
    }
    const rules = [
      { key: 'twitter', domains: ['x.com', 'twitter.com', 'twimg.com'] },
      { key: 'bilibili', domains: ['bilibili.com', 'hdslb.com', 'biliimg.com', 'bilivideo.com', 'bilivideo.cn'] },
      { key: 'pixiv', domains: ['pixiv.net', 'pximg.net'] },
      { key: 'weibo', domains: ['weibo.com', 'weibo.cn', 'sinaimg.cn', 'weibocdn.com'] },
      { key: 'xiaohongshu', domains: ['xiaohongshu.com', 'xhscdn.com'] },
      { key: 'zhihu', domains: ['zhihu.com', 'zhimg.com'] },
      { key: 'youtube', domains: ['youtube.com', 'youtu.be', 'ytimg.com', 'googlevideo.com'] },
      { key: 'douyin', domains: ['douyin.com', 'douyinpic.com', 'douyinvod.com'] },
      { key: 'instagram', domains: ['instagram.com', 'cdninstagram.com'] },
      { key: 'reddit', domains: ['reddit.com', 'redd.it', 'redditmedia.com'] },
    ];
    for (const r of rules) {
      if (r.domains.some((d) => h === d || h.endsWith('.' + d))) return r.key;
    }
    const parts = h.split('.').filter(Boolean);
    const secondLevel = new Set(['com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'co.jp', 'co.uk', 'com.hk', 'com.tw']);
    let label = parts.length >= 3 && secondLevel.has(`${parts[parts.length - 2]}.${parts[parts.length - 1]}`)
      ? parts[parts.length - 3]
      : parts.length >= 2
        ? parts[parts.length - 2]
        : parts[0];
    return (label || '').replace(/[^a-z0-9_-]/g, '') || 'other';
  } catch {
    return 'other';
  }
}

function upgradeFallbackImageUrl(srcUrl, pageUrl = '') {
  try {
    const u = new URL(srcUrl);
    if (
      u.hostname === 'pbs.twimg.com' &&
      u.pathname.startsWith('/media/') &&
      !u.pathname.includes('thumb')
    ) {
      let fmt = (u.searchParams.get('format') || '').toLowerCase();
      let p = u.pathname.split(':')[0];
      const m = p.match(/\.([a-zA-Z0-9]+)$/);
      if (m) {
        if (!fmt) fmt = m[1].toLowerCase();
        p = p.slice(0, -m[0].length);
      }
      if (!fmt) fmt = 'jpg';
      if (fmt === 'jpeg') fmt = 'jpg';
      return { url: `${u.origin}${p}?format=${fmt}&name=orig`, site: 'twitter' };
    }
    if (
      (u.hostname.endsWith('hdslb.com') || u.hostname.endsWith('biliimg.com')) &&
      u.pathname.includes('/bfs/')
    ) {
      return {
        url: `${u.origin}${u.pathname.replace(/@[^/]*$/, '')}${u.search}`,
        site: 'bilibili',
      };
    }
  } catch {
    // Ignore
  }
  const site = extractSiteKeyFromUrl(pageUrl || srcUrl);
  return { url: srcUrl, site };
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!info || info.menuItemId !== CTX_MENU_ID || !tab || !tab.id) return;

  await ensureTabInjected(tab.id, tab.url);

  const targetFrameId = typeof info.frameId === 'number' ? info.frameId : 0;
  const frameCandidates = targetFrameId !== 0 ? [targetFrameId, 0] : [0];

  for (const fid of frameCandidates) {
    try {
      const res = await chrome.tabs.sendMessage(
        tab.id,
        { type: 'GET_CONTEXT_MEDIA' },
        { frameId: fid }
      );
      if (res && res.ok && res.task) {
        await enqueueAndProcess(res.task, tab.id, tab.url);
        return;
      }
    } catch {
      // Try next frame or fallback to info.srcUrl
    }
  }

  if (info.srcUrl && info.srcUrl.startsWith('http')) {
    const isVideo = info.mediaType === 'video';
    if (isVideo) {
      await enqueueAndProcess(
        {
          kind: 'video',
          site: extractSiteKeyFromUrl(tab.url || info.srcUrl),
          url: info.srcUrl,
          filenameHint: `video_${Date.now()}`,
        },
        tab.id,
        tab.url
      );
    } else {
      const upgraded = upgradeFallbackImageUrl(info.srcUrl, tab.url);
      await enqueueAndProcess(
        {
          kind: 'image',
          site: upgraded.site,
          url: upgraded.url,
          fallbackUrl: upgraded.url !== info.srcUrl ? info.srcUrl : '',
          filenameHint: `image_${Date.now()}`,
        },
        tab.id,
        tab.url
      );
    }
  } else {
    sendToast(tab.id, {
      title: '未找到媒体文件',
      msg: '请将鼠标停在图片或视频上方再使用右键或快捷键下载',
      status: 'error',
      autoCloseMs: 3500,
    });
  }
});

async function openLogsPage(logId = '') {
  const baseUrl = chrome.runtime.getURL('ui/logs.html');
  const fullUrl = logId ? `${baseUrl}?id=${encodeURIComponent(logId)}` : baseUrl;
  const tabs = await chrome.tabs.query({});
  const existing = tabs.find((t) => t.url && t.url.startsWith(baseUrl));
  if (existing) {
    await chrome.tabs.update(existing.id, { active: true, url: fullUrl });
    if (existing.windowId) {
      await chrome.windows.update(existing.windowId, { focused: true });
    }
    return;
  }
  await chrome.tabs.create({ url: fullUrl });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'ENSURE_ACTIVE_TAB' && msg.tabId) {
    ensureTabInjected(msg.tabId, msg.tabUrl).then((ok) => {
      sendResponse({ ok });
    });
    return true;
  }

  if (msg.type === 'START_DOWNLOAD' && msg.task) {
    const tabId = sender && sender.tab ? sender.tab.id : null;
    const pageUrl = (sender && sender.tab && sender.tab.url) || '';
    enqueueAndProcess(msg.task, tabId, pageUrl);
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'OPEN_SAVED_LOCATION') {
    (async () => {
      const filePath = msg.filePath || '';
      let dirPath = msg.dirPath || '';
      if (!filePath && !dirPath) {
        dirPath = await MediaSaverFS.getNativeSaveDir();
      }
      if (!filePath && !dirPath) {
        return { ok: false, error: '尚未配置保存文件夹路径' };
      }
      const res = await MediaSaverNative.openPath({ filePath, dirPath });
      return { ok: true, ...res };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
    return true;
  }

  if (msg.type === 'OPEN_ERROR_REPORT') {
    openLogsPage(msg.logId || '')
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
    return true;
  }

  if (msg.type === 'RECORD_CLIENT_ERROR') {
    const entry = msg.entry || {};
    if (!entry.pageUrl && sender && sender.tab && sender.tab.url) {
      entry.pageUrl = sender.tab.url;
    }
    MediaSaverFS.appendLog({ ...entry, level: 'error' })
      .then((item) => sendResponse({ ok: true, logId: item.id }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === 'GET_NATIVE_STATUS') {
    (async () => {
      const nativeSaveDir = await MediaSaverFS.getNativeSaveDir();
      const pingRes = await MediaSaverNative.ping(nativeSaveDir);
      return {
        ok: true,
        nativeAvailable: Boolean(pingRes.ok),
        nativeVersion: pingRes.version || '',
        dirExists: Boolean(pingRes.dirExists),
        nativeSaveDir,
        hostError: pingRes.error || '',
      };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, nativeAvailable: false, error: (err && err.message) || String(err) }));
    return true;
  }

  if (msg.type === 'PICK_NATIVE_FOLDER') {
    (async () => {
      const curDir = msg.initialDir || (await MediaSaverFS.getNativeSaveDir());
      const picked = await pickNativeFolderOnce(curDir);
      if (!picked.cancelled && picked.path) {
        const ensured = await MediaSaverNative.ensureDir(picked.path);
        await MediaSaverFS.setNativeSaveDir(ensured.path);
        drainPendingTasks().catch(() => {});
        return { ok: true, cancelled: false, path: ensured.path };
      }
      return { ok: true, cancelled: true, path: '' };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
    return true;
  }

  if (msg.type === 'SET_NATIVE_FOLDER') {
    (async () => {
      const ensured = await MediaSaverNative.ensureDir(msg.dirPath);
      await MediaSaverFS.setNativeSaveDir(ensured.path);
      drainPendingTasks().catch(() => {});
      return { ok: true, path: ensured.path };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
    return true;
  }

  if (msg.type === 'FS_PERMISSION_READY') {
    drainPendingTasks().catch(() => {});
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'PING_PENDING_COUNT') {
    getPendingQueue().then((q) => {
      sendResponse({ count: q.length });
    });
    return true;
  }

  if (msg.type === 'GET_PROXY_STATE') {
    (async () => {
      const config = await MediaSaverProxy.getProxyConfig();
      const state = await MediaSaverProxy.applyProxyConfig(config);
      return { ok: true, config, ...state };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
    return true;
  }

  if (msg.type === 'UPDATE_PROXY_CONFIG') {
    (async () => {
      const next = await MediaSaverProxy.saveProxyConfig(msg.partial || {});
      const state = await MediaSaverProxy.applyProxyConfig(next);
      return { ok: true, config: next, ...state };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
    return true;
  }

  if (msg.type === 'TOGGLE_BYPASS_DOMAIN') {
    (async () => {
      const rule = MediaSaverProxy.normalizeDomainRule(msg.domain, Boolean(msg.collapseToRoot));
      if (!rule) throw new Error('无效的域名规则');

      const cur = await MediaSaverProxy.getProxyConfig();
      const exists = cur.bypassDomains.includes(rule);
      let nextList;
      let nextEnabled = cur.enabled;
      if (exists) {
        nextList = cur.bypassDomains.filter((d) => d !== rule);
        if (nextList.length === 0) nextEnabled = false;
      } else {
        nextList = [...cur.bypassDomains, rule];
        nextEnabled = true;
      }

      const next = await MediaSaverProxy.saveProxyConfig({
        enabled: nextEnabled,
        bypassDomains: nextList,
      });
      const state = await MediaSaverProxy.applyProxyConfig(next);
      return { ok: true, added: !exists, rule, config: next, ...state };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
    return true;
  }

  if (msg.type === 'ADD_BYPASS_DOMAIN') {
    (async () => {
      const rule = MediaSaverProxy.normalizeDomainRule(msg.domain, Boolean(msg.collapseToRoot));
      if (!rule) throw new Error('无效的域名或网址，请输入例如 bupt.edu.cn');

      const cur = await MediaSaverProxy.getProxyConfig();
      const nextList = cur.bypassDomains.includes(rule)
        ? cur.bypassDomains
        : [...cur.bypassDomains, rule];
      const next = await MediaSaverProxy.saveProxyConfig({
        enabled: msg.autoEnable !== false ? true : cur.enabled,
        bypassDomains: nextList,
      });
      const state = await MediaSaverProxy.applyProxyConfig(next);
      return { ok: true, rule, config: next, ...state };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
    return true;
  }

  if (msg.type === 'REMOVE_BYPASS_DOMAIN') {
    (async () => {
      const rule = MediaSaverProxy.normalizeDomainRule(msg.domain, false);
      const cur = await MediaSaverProxy.getProxyConfig();
      const nextList = cur.bypassDomains.filter((d) => d !== rule);
      const next = await MediaSaverProxy.saveProxyConfig({
        enabled: nextList.length === 0 ? false : cur.enabled,
        bypassDomains: nextList,
      });
      const state = await MediaSaverProxy.applyProxyConfig(next);
      return { ok: true, config: next, ...state };
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
    return true;
  }
});
