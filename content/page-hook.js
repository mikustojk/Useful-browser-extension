/**
 * Runs in page MAIN world at document_start on Bilibili & Twitter/X.
 * 1. Captures Twitter GraphQL / REST video MP4 variants & media metadata.
 * 2. Captures Bilibili __playinfo__ & resolves playurl with user cookies on demand.
 */
(function () {
  'use strict';

  if (window.__EMS_PAGE_HOOK_INSTALLED__) {
    if (typeof window.__emsRepublish === 'function') {
      window.__emsRepublish();
    }
    return;
  }
  window.__EMS_PAGE_HOOK_INSTALLED__ = true;

  const CHANNEL_TAG = '__EMS__';
  const biliCache = new Map(); // bvid -> { playinfo, title, pic, owner, cid, source, updatedAt }
  const biliMetaCache = new Map(); // bvid -> { bvid, aid, cid, title, pic, owner, pages }
  const bvidByAid = new Map(); // String(aid) -> bvid
  const twHistory = []; // Recent Twitter media items (capped at 300)

  function extractBvid(str) {
    if (!str || typeof str !== 'string') return '';
    const m = str.match(/BV[0-9A-Za-z]{10}/i);
    return m ? `BV${m[0].slice(2)}` : '';
  }

  function getInitialSsrUrl() {
    try {
      const nav =
        typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function'
          ? performance.getEntriesByType('navigation')[0]
          : null;
      if (nav && nav.name) return nav.name;
    } catch {
      // Ignore
    }
    return location.href;
  }

  const initialSsrUrl = getInitialSsrUrl();
  const initialSsrBvid = extractBvid(initialSsrUrl);
  const initialSsrPage = (() => {
    try {
      return new URL(initialSsrUrl).searchParams.get('p') || '1';
    } catch {
      return '1';
    }
  })();

  function postToContent(type, payload) {
    try {
      window.postMessage({ [CHANNEL_TAG]: true, type, payload }, '*');
    } catch {
      // Ignore cross-origin / serialization issues
    }
  }

  function extractStemFromTwitterThumb(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return '';
    try {
      const u = new URL(urlStr);
      const seg = u.pathname.split('/').pop() || '';
      return seg.replace(/\.[a-zA-Z0-9]+$/, '');
    } catch {
      return '';
    }
  }

  function extractTweetIdFromUrl(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return '';
    const m = urlStr.match(/\/status\/(\d+)/);
    return m ? m[1] : '';
  }

  function pickHighestMp4(variants) {
    if (!Array.isArray(variants)) return '';
    const mp4s = variants
      .filter((v) => v && v.content_type === 'video/mp4' && v.url)
      .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
    return mp4s.length > 0 ? mp4s[0].url : '';
  }

  function collectTwitterVideos(rootObj) {
    const items = [];
    const seenObjects = new Set();

    function walk(node, ctxTweetId, ctxScreenName, depth) {
      if (!node || typeof node !== 'object' || depth > 35) return;
      if (seenObjects.has(node)) return;
      seenObjects.add(node);

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          walk(node[i], ctxTweetId, ctxScreenName, depth + 1);
        }
        return;
      }

      let nextTweetId = ctxTweetId;
      let nextScreenName = ctxScreenName;

      // Typical Twitter GraphQL Tweet node
      if (typeof node.rest_id === 'string' && /^\d{6,}$/.test(node.rest_id) && node.legacy) {
        nextTweetId = node.rest_id;
      } else if (typeof node.id_str === 'string' && /^\d{6,}$/.test(node.id_str) && (node.full_text !== undefined || node.text !== undefined)) {
        nextTweetId = node.id_str;
      }

      // Author screen_name extraction
      if (node.core && node.core.user_results && node.core.user_results.result) {
        const uRes = node.core.user_results.result;
        const sn = (uRes.legacy && uRes.legacy.screen_name) || (uRes.core && uRes.core.screen_name);
        if (sn) nextScreenName = sn;
      } else if (typeof node.screen_name === 'string' && node.screen_name && node.name !== undefined) {
        nextScreenName = node.screen_name;
      }

      // Check video_info directly on media entity
      if (node.video_info && Array.isArray(node.video_info.variants)) {
        const mp4Url = pickHighestMp4(node.video_info.variants);
        if (mp4Url) {
          const thumbUrl = node.media_url_https || node.media_url || '';
          const tweetFromExpanded = extractTweetIdFromUrl(node.expanded_url);
          const tweetId =
            node.source_status_id_str ||
            tweetFromExpanded ||
            nextTweetId ||
            '';
          items.push({
            mp4Url,
            tweetId,
            screenName: nextScreenName || '',
            mediaId: node.id_str || node.media_key || '',
            posterStem: extractStemFromTwitterThumb(thumbUrl),
            thumbUrl,
            type: node.type || 'video',
          });
        }
      }

      // Check unified_card JSON string (used by some promoted/card videos)
      if (node.key === 'unified_card' && node.value && typeof node.value.string_value === 'string') {
        try {
          const parsedCard = JSON.parse(node.value.string_value);
          walk(parsedCard, nextTweetId, nextScreenName, depth + 1);
        } catch {
          // Ignore malformed card JSON
        }
      }

      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const val = node[k];
        if (val && typeof val === 'object') {
          walk(val, nextTweetId, nextScreenName, depth + 1);
        }
      }
    }

    walk(rootObj, '', '', 0);
    if (items.length > 0) {
      for (const item of items) {
        if (!twHistory.some((x) => x.mp4Url === item.mp4Url && x.tweetId === item.tweetId)) {
          twHistory.push(item);
        }
      }
      if (twHistory.length > 300) {
        twHistory.splice(0, twHistory.length - 300);
      }
      postToContent('TW_MEDIA_ITEMS', items);
    }
  }

  function inspectBiliViewJson(data) {
    if (!data || typeof data !== 'object' || data.code !== 0 || !data.data) return;
    const v = data.data.View || data.data;
    if (!v || !v.bvid) return;

    const bvid = extractBvid(v.bvid);
    if (!bvid) return;

    if (v.aid) {
      bvidByAid.set(String(v.aid), bvid);
    }

    const meta = {
      bvid,
      aid: v.aid ? String(v.aid) : '',
      cid: v.cid ? String(v.cid) : '',
      title: v.title || '',
      pic: v.pic || '',
      owner: (v.owner && v.owner.name) || '',
      pages: Array.isArray(v.pages) ? v.pages : [],
    };
    biliMetaCache.set(bvid, meta);
    postToContent('BILI_META', meta);

    const existing = biliCache.get(bvid);
    if (existing) {
      existing.title = meta.title || existing.title;
      existing.pic = meta.pic || existing.pic;
      existing.owner = meta.owner || existing.owner;
      if (!existing.cid && meta.cid) existing.cid = meta.cid;
      postToContent('BILI_PLAYINFO', existing);
    }
  }

  function inspectBiliPlayurlJson(url, data) {
    if (!data || typeof data !== 'object') return;
    const playData = data.data || data.result;
    if (!playData || (!playData.dash && !playData.durl)) return;

    let bvid = extractBvid(url);
    let cid = '';
    let aid = '';
    try {
      const u = new URL(url, location.href);
      cid = u.searchParams.get('cid') || '';
      aid = u.searchParams.get('avid') || u.searchParams.get('aid') || '';
      if (!bvid) bvid = extractBvid(u.searchParams.get('bvid') || '');
    } catch {
      // Ignore
    }
    if (!bvid && aid && bvidByAid.has(String(aid))) {
      bvid = bvidByAid.get(String(aid));
    }
    if (!bvid) {
      bvid = extractBvid(location.pathname);
    }
    if (!bvid && window.__INITIAL_STATE__ && window.__INITIAL_STATE__.bvid) {
      bvid = extractBvid(window.__INITIAL_STATE__.bvid);
    }
    if (!bvid) return;

    const meta = biliMetaCache.get(bvid) || getBiliInitialMeta(bvid);
    const entry = {
      bvid,
      cid: cid || meta.cid || '',
      title: meta.title || '',
      pic: meta.pic || '',
      owner: meta.owner || '',
      playinfo: playData,
      source: 'api',
      updatedAt: Date.now(),
    };
    biliCache.set(bvid, entry);
    postToContent('BILI_PLAYINFO', entry);
  }

  function getBiliInitialMeta(targetBvid) {
    const state = window.__INITIAL_STATE__;
    if (!state || typeof state !== 'object') return {};
    const vd = state.videoData || {};
    const bvid = extractBvid(vd.bvid || state.bvid || '');
    if (targetBvid && bvid !== targetBvid) return {};
    return {
      bvid,
      cid: vd.cid || state.cid || '',
      title: vd.title || (state.mediaInfo && state.mediaInfo.title) || '',
      pic: vd.pic || (state.mediaInfo && state.mediaInfo.cover) || '',
      owner: (vd.owner && vd.owner.name) || '',
    };
  }

  function publishWindowPlayinfo() {
    const host = location.hostname;
    if (!host.endsWith('bilibili.com')) return;
    if (!initialSsrBvid) return;

    const currentUrlBvid = extractBvid(location.pathname);
    if (currentUrlBvid && currentUrlBvid !== initialSsrBvid) return;

    const currentPageParam = new URLSearchParams(location.search).get('p') || '1';
    if (currentPageParam !== initialSsrPage) return;

    const existing = biliCache.get(initialSsrBvid);
    if (existing && existing.source === 'api') return;

    const pi = window.__playinfo__;
    if (pi && (pi.data || pi.result)) {
      const playData = pi.data || pi.result;
      if (playData.dash || playData.durl) {
        const meta = biliMetaCache.get(initialSsrBvid) || getBiliInitialMeta(initialSsrBvid);
        const entry = {
          bvid: initialSsrBvid,
          cid: meta.cid || '',
          title: meta.title || document.title.replace(/_哔哩哔哩.*$/, '').trim(),
          pic: meta.pic || '',
          owner: meta.owner || '',
          playinfo: playData,
          source: 'ssr',
          updatedAt: Date.now(),
        };
        biliCache.set(initialSsrBvid, entry);
        postToContent('BILI_PLAYINFO', entry);
      }
    }
  }

  function isTargetApiUrl(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') {
      return { isTw: false, isBiliPlay: false, isBiliView: false };
    }
    const lower = urlStr.toLowerCase();
    const isTw =
      (lower.includes('x.com') || lower.includes('twitter.com') || lower.includes('twimg.com')) &&
      (lower.includes('graphql') ||
        lower.includes('/i/api/') ||
        lower.includes('tweet') ||
        lower.includes('timeline') ||
        lower.includes('syndication'));
    const isBiliPlay =
      lower.includes('api.bilibili.com') &&
      (lower.includes('/playurl') || lower.includes('player/wbi/playurl'));
    const isBiliView =
      lower.includes('api.bilibili.com') &&
      (lower.includes('/x/web-interface/view') || lower.includes('/x/web-interface/wbi/view/detail'));
    return { isTw, isBiliPlay, isBiliView };
  }

  function handleInterceptedJson(urlStr, jsonObj) {
    if (!jsonObj || typeof jsonObj !== 'object') return;
    const { isTw, isBiliPlay, isBiliView } = isTargetApiUrl(urlStr);
    if (isTw) {
      collectTwitterVideos(jsonObj);
    }
    if (isBiliView) {
      inspectBiliViewJson(jsonObj);
    }
    if (isBiliPlay) {
      inspectBiliPlayurlJson(urlStr, jsonObj);
    }
  }

  // Hook window.fetch
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = async function (...args) {
      const response = await origFetch.apply(this, args);
      try {
        const reqUrl =
          typeof args[0] === 'string'
            ? args[0]
            : args[0] && typeof args[0].url === 'string'
              ? args[0].url
              : response.url || '';
        const flags = isTargetApiUrl(reqUrl);
        if (flags.isTw || flags.isBiliPlay || flags.isBiliView) {
          const cloned = response.clone();
          cloned
            .json()
            .then((data) => handleInterceptedJson(reqUrl, data))
            .catch(() => {});
        }
      } catch {
        // Never interfere with page fetch
      }
      return response;
    };
  }

  // Hook XMLHttpRequest
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    try {
      this.__emsUrl = typeof url === 'string' ? url : String(url || '');
    } catch {
      this.__emsUrl = '';
    }
    return origXhrOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    try {
      const reqUrl = this.__emsUrl || '';
      const flags = isTargetApiUrl(reqUrl);
      if (flags.isTw || flags.isBiliPlay || flags.isBiliView) {
        this.addEventListener(
          'load',
          function () {
            try {
              if (this.responseType === 'json' && this.response) {
                handleInterceptedJson(reqUrl, this.response);
              } else if (
                (!this.responseType || this.responseType === 'text') &&
                typeof this.responseText === 'string'
              ) {
                const txt = this.responseText.trim();
                if (txt.startsWith('{') || txt.startsWith('[')) {
                  handleInterceptedJson(reqUrl, JSON.parse(txt));
                }
              }
            } catch {
              // Ignore parse errors
            }
          },
          { passive: true }
        );
      }
    } catch {
      // Never interfere with page XHR
    }
    return origXhrSend.apply(this, args);
  };

  // On-demand Bilibili playinfo resolver (runs with page cookies)
  async function resolveBiliPlayurl(bvid, preferredCid, qn) {
    bvid = extractBvid(bvid);
    if (!bvid) {
      throw new Error('缺少有效的 B站视频 BV 号');
    }

    if (bvid === initialSsrBvid) {
      publishWindowPlayinfo();
    }

    const currentBvid = extractBvid(location.pathname);
    let targetCid = preferredCid ? String(preferredCid) : '';
    const cachedMeta = biliMetaCache.get(bvid);
    if (!targetCid && cachedMeta) {
      if (currentBvid === bvid && Array.isArray(cachedMeta.pages) && cachedMeta.pages.length > 0) {
        const pParam = Math.max(1, Number(new URLSearchParams(location.search).get('p') || '1'));
        targetCid = String((cachedMeta.pages[pParam - 1] && cachedMeta.pages[pParam - 1].cid) || cachedMeta.cid || '');
      } else if (cachedMeta.cid) {
        targetCid = String(cachedMeta.cid);
      }
    }

    const cached = biliCache.get(bvid);
    // If cached playinfo is fresh (< 20 min) and matches targetCid (or no specific cid mismatch), reuse it!
    if (
      cached &&
      cached.playinfo &&
      Date.now() - cached.updatedAt < 20 * 60 * 1000 &&
      (!targetCid || String(cached.cid) === String(targetCid))
    ) {
      if (!cached.title || !cached.pic) {
        try {
          const viewRes = await origFetch(
            `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
            { credentials: 'include' }
          );
          const viewJson = await viewRes.json();
          if (viewJson && viewJson.code === 0 && viewJson.data) {
            cached.title = cached.title || viewJson.data.title || '';
            cached.pic = cached.pic || viewJson.data.pic || '';
            cached.owner = cached.owner || (viewJson.data.owner && viewJson.data.owner.name) || '';
          }
        } catch {
          // Non-fatal
        }
      }
      return cached;
    }

    // Fetch metadata from view API
    const viewRes = await origFetch(
      `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
      { credentials: 'include' }
    );
    const viewJson = await viewRes.json();
    if (!viewJson || viewJson.code !== 0 || !viewJson.data) {
      throw new Error((viewJson && viewJson.message) || '获取 B站视频信息失败');
    }

    const vData = viewJson.data;
    let cid = targetCid;
    if (!cid) {
      // Check ?p=N parameter when on current video page
      let pageNum = 1;
      if (currentBvid === bvid) {
        const pParam = Number(new URLSearchParams(location.search).get('p') || '1');
        if (pParam >= 1) pageNum = pParam;
      }
      if (Array.isArray(vData.pages) && vData.pages[pageNum - 1]) {
        cid = vData.pages[pageNum - 1].cid;
      } else {
        cid = vData.cid;
      }
    }

    const playUrl =
      `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}` +
      `&cid=${encodeURIComponent(cid)}&qn=${encodeURIComponent(qn || 120)}&fnval=16&fourk=1`;

    const playRes = await origFetch(playUrl, { credentials: 'include' });
    const playJson = await playRes.json();
    if (!playJson || playJson.code !== 0 || !playJson.data) {
      throw new Error((playJson && playJson.message) || '获取 B站视频流地址失败');
    }

    const result = {
      bvid,
      cid,
      title: vData.title || '',
      pic: vData.pic || '',
      owner: (vData.owner && vData.owner.name) || '',
      playinfo: playJson.data,
      source: 'api',
      updatedAt: Date.now(),
    };
    biliCache.set(bvid, result);
    return result;
  }

  window.__emsRepublish = function () {
    publishWindowPlayinfo();
    for (const meta of biliMetaCache.values()) {
      postToContent('BILI_META', meta);
    }
    for (const entry of biliCache.values()) {
      postToContent('BILI_PLAYINFO', entry);
    }
    if (twHistory.length > 0) {
      postToContent('TW_MEDIA_ITEMS', twHistory);
    }
  };

  window.addEventListener('message', async (event) => {
    if (event.source !== window || !event.data || event.data.__EMS_REQ__ !== true) return;
    const { type, reqId, payload } = event.data;
    if (type === 'REQ_EMS_REPLAY') {
      window.__emsRepublish();
      return;
    }
    if (type === 'REQ_BILI_PLAYURL') {
      try {
        const data = await resolveBiliPlayurl(
          payload && payload.bvid,
          payload && payload.cid,
          payload && payload.qn
        );
        postToContent('RES_BILI_PLAYURL', { reqId, ok: true, payload: data });
      } catch (err) {
        postToContent('RES_BILI_PLAYURL', {
          reqId,
          ok: false,
          error: (err && err.message) || 'B站视频解析失败',
        });
      }
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', publishWindowPlayinfo, { once: true });
  } else {
    publishWindowPlayinfo();
  }
  window.addEventListener('load', publishWindowPlayinfo, { once: true });
})();
