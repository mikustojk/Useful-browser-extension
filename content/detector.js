/**
 * Media detector, coordinate-penetrating element resolver, and Twitter/Bilibili URL upgrader.
 * Exports pure helper utilities for both content.js and unit tests.
 */
(function (root) {
  'use strict';

  const twByPosterStem = new Map();
  const twByMediaId = new Map();
  const twByTweetId = new Map();
  const biliPlayCache = new Map();
  const biliMetaCache = new Map();
  const pendingBiliRequests = new Map();

  let latestBiliBvid = '';
  let reqCounter = 0;

  function getInitialPageBvid() {
    try {
      const nav =
        typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function'
          ? performance.getEntriesByType('navigation')[0]
          : null;
      if (nav && nav.name) {
        return extractBvidFromUrl(nav.name);
      }
      if (typeof location !== 'undefined' && location.pathname) {
        return extractBvidFromUrl(location.pathname);
      }
    } catch {
      // Ignore
    }
    return '';
  }

  function normalizeHttpUrl(rawUrl, baseHref) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
      return '';
    }
    if (trimmed.startsWith('//')) {
      return 'https:' + trimmed;
    }
    try {
      const parsed = new URL(trimmed, baseHref || 'https://example.com');
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.href;
      }
      return '';
    } catch {
      return '';
    }
  }

  function extractTwPosterStem(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return '';
    try {
      const u = new URL(normalizeHttpUrl(urlStr));
      if (!u.hostname.endsWith('twimg.com')) return '';
      const seg = u.pathname.split('/').pop() || '';
      return seg.replace(/\.[a-zA-Z0-9]+$/, '');
    } catch {
      return '';
    }
  }

  function upgradeTwitterImageUrl(rawUrl) {
    const normalized = normalizeHttpUrl(rawUrl);
    if (!normalized) return '';
    try {
      const u = new URL(normalized);
      if (u.hostname !== 'pbs.twimg.com') {
        return normalized;
      }
      const p = u.pathname;
      // Do not treat video thumbnails or profile avatars as tweet photos
      if (
        p.includes('ext_tw_video_thumb') ||
        p.includes('tweet_video_thumb') ||
        p.includes('amplify_video_thumb') ||
        p.includes('profile_images')
      ) {
        return normalized;
      }
      if (!p.startsWith('/media/')) {
        return normalized;
      }

      // Extract format from ?format=xxx or filename extension (.jpg/.png/.webp)
      let fmt = (u.searchParams.get('format') || '').toLowerCase();
      let cleanPath = p;
      const colonIdx = cleanPath.indexOf(':');
      if (colonIdx !== -1) {
        cleanPath = cleanPath.slice(0, colonIdx);
      }
      const extMatch = cleanPath.match(/\.([a-zA-Z0-9]+)$/);
      if (extMatch) {
        if (!fmt) fmt = extMatch[1].toLowerCase();
        cleanPath = cleanPath.slice(0, -extMatch[0].length);
      }
      if (!fmt || !['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(fmt)) {
        fmt = 'jpg';
      }
      if (fmt === 'jpeg') fmt = 'jpg';

      return `${u.origin}${cleanPath}?format=${fmt}&name=orig`;
    } catch {
      return normalized;
    }
  }

  function upgradeBiliImageUrl(rawUrl) {
    const normalized = normalizeHttpUrl(rawUrl);
    if (!normalized) return '';
    try {
      const u = new URL(normalized);
      if (!u.hostname.endsWith('hdslb.com') && !u.hostname.endsWith('biliimg.com')) {
        return normalized;
      }
      if (u.pathname.includes('/bfs/')) {
        // Strip @672w_378h_1c.webp or @1052w_!web-dynamic.avif suffixes
        const strippedPath = u.pathname.replace(/@[^/]*$/, '');
        return `${u.origin}${strippedPath}${u.search}`;
      }
      return normalized;
    } catch {
      return normalized;
    }
  }

  function extractBvidFromUrl(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return '';
    const m = urlStr.match(/BV[0-9A-Za-z]{10}/i);
    return m ? `BV${m[0].slice(2)}` : '';
  }

  function pickBestSrcsetUrl(srcsetStr, baseHref) {
    if (!srcsetStr || typeof srcsetStr !== 'string') return '';
    const parts = srcsetStr
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    let bestUrl = '';
    let bestScore = -1;

    for (const part of parts) {
      const tokens = part.split(/\s+/);
      const urlCandidate = normalizeHttpUrl(tokens[0], baseHref);
      if (!urlCandidate) continue;
      let score = 1;
      if (tokens[1]) {
        const wMatch = tokens[1].match(/^(\d+)w$/i);
        const xMatch = tokens[1].match(/^(\d+(?:\.\d+)?)x$/i);
        if (wMatch) score = Number(wMatch[1]);
        else if (xMatch) score = Number(xMatch[1]) * 1000;
      }
      if (score > bestScore) {
        bestScore = score;
        bestUrl = urlCandidate;
      }
    }
    return bestUrl;
  }

  const SITE_DOMAIN_MAP = [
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

  const SECOND_LEVEL_TLDS = new Set([
    'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn',
    'co.jp', 'co.uk', 'org.uk', 'com.hk', 'com.tw', 'com.au', 'co.kr',
  ]);

  function getSiteKey(hostname) {
    const h = String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
    if (!h || h === 'localhost' || /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':')) {
      return 'other';
    }

    for (const rule of SITE_DOMAIN_MAP) {
      if (rule.domains.some((d) => h === d || h.endsWith('.' + d))) {
        return rule.key;
      }
    }

    const parts = h.split('.').filter(Boolean);
    let label = '';
    if (parts.length >= 3 && SECOND_LEVEL_TLDS.has(`${parts[parts.length - 2]}.${parts[parts.length - 1]}`)) {
      label = parts[parts.length - 3];
    } else if (parts.length >= 2) {
      label = parts[parts.length - 2];
    } else if (parts.length === 1) {
      label = parts[0];
    }

    const clean = label.replace(/[^a-z0-9_-]/g, '');
    return clean || 'other';
  }

  function upgradeMediaImageUrl(rawUrl, hostname) {
    const site = getSiteKey(hostname);
    if (site === 'twitter' || String(rawUrl).includes('pbs.twimg.com')) {
      return upgradeTwitterImageUrl(rawUrl);
    }
    if (
      site === 'bilibili' ||
      String(rawUrl).includes('hdslb.com') ||
      String(rawUrl).includes('biliimg.com')
    ) {
      return upgradeBiliImageUrl(rawUrl);
    }
    return normalizeHttpUrl(rawUrl);
  }

  // Listen for MAIN-world page-hook messages when running in browser
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('message', (event) => {
      if (event.source !== window || !event.data || event.data.__EMS__ !== true) return;
      const { type, payload } = event.data;

      if (type === 'TW_MEDIA_ITEMS' && Array.isArray(payload)) {
        for (const item of payload) {
          if (!item || !item.mp4Url) continue;
          if (item.posterStem) twByPosterStem.set(item.posterStem, item);
          if (item.mediaId) twByMediaId.set(String(item.mediaId), item);
          if (item.tweetId) {
            const list = twByTweetId.get(String(item.tweetId)) || [];
            if (!list.some((x) => x.mp4Url === item.mp4Url)) {
              list.push(item);
              twByTweetId.set(String(item.tweetId), list);
            }
          }
        }
      } else if (type === 'BILI_META' && payload && payload.bvid) {
        biliMetaCache.set(payload.bvid, payload);
      } else if (type === 'BILI_PLAYINFO' && payload && payload.bvid) {
        latestBiliBvid = payload.bvid;
        biliPlayCache.set(payload.bvid, payload);
      } else if (type === 'RES_BILI_PLAYURL' && payload && payload.reqId) {
        const resolver = pendingBiliRequests.get(payload.reqId);
        if (resolver) {
          pendingBiliRequests.delete(payload.reqId);
          clearTimeout(resolver.timer);
          if (payload.ok) {
            if (payload.payload && payload.payload.bvid) {
              latestBiliBvid = payload.payload.bvid;
              biliPlayCache.set(payload.payload.bvid, payload.payload);
            }
            resolver.resolve(payload.payload);
          } else {
            resolver.reject(new Error(payload.error || 'B站视频解析失败'));
          }
        }
      }
    });

    try {
      window.postMessage({ __EMS_REQ__: true, type: 'REQ_EMS_REPLAY' }, '*');
    } catch {
      // Ignore
    }
  }

  function requestBiliPlayinfo(bvid, cid, qn) {
    return new Promise((resolve, reject) => {
      const reqId = `bili_${Date.now()}_${++reqCounter}`;
      const timer = setTimeout(() => {
        pendingBiliRequests.delete(reqId);
        const cached = biliPlayCache.get(bvid);
        if (cached && cached.playinfo) {
          resolve(cached);
        } else {
          reject(new Error('解析 B站视频流超时，请刷新页面后重试'));
        }
      }, 12000);

      pendingBiliRequests.set(reqId, { resolve, reject, timer });
      window.postMessage(
        {
          __EMS_REQ__: true,
          type: 'REQ_BILI_PLAYURL',
          reqId,
          payload: { bvid, cid: cid || '', qn: qn || 120 },
        },
        '*'
      );
    });
  }

  function closestDeep(el, selector) {
    let cur = el;
    let steps = 0;
    while (cur && steps < 40) {
      if (cur.nodeType === 1 && typeof cur.matches === 'function') {
        try {
          if (cur.matches(selector)) return cur;
        } catch {
          return null;
        }
      }
      if (cur.parentElement) {
        cur = cur.parentElement;
      } else if (cur.parentNode && cur.parentNode.host) {
        cur = cur.parentNode.host;
      } else {
        cur = null;
      }
      steps++;
    }
    return null;
  }

  function querySelectorDeep(rootEl, selector, maxDepth = 4) {
    if (!rootEl || typeof rootEl.querySelector !== 'function') return null;
    try {
      const direct = rootEl.querySelector(selector);
      if (direct) return direct;
    } catch {
      return null;
    }
    if (maxDepth <= 0) return null;

    const queue = [];
    if (rootEl.shadowRoot) {
      queue.push({ node: rootEl.shadowRoot, depth: maxDepth - 1 });
    }
    const allDescendants = rootEl.querySelectorAll('*');
    for (let i = 0; i < allDescendants.length && i < 120; i++) {
      if (allDescendants[i].shadowRoot) {
        queue.push({ node: allDescendants[i].shadowRoot, depth: maxDepth - 1 });
      }
    }

    while (queue.length > 0) {
      const { node, depth } = queue.shift();
      try {
        const hit = node.querySelector(selector);
        if (hit) return hit;
      } catch {
        // Ignore invalid selectors
      }
      if (depth > 0) {
        const inner = node.querySelectorAll('*');
        for (let i = 0; i < inner.length && i < 60; i++) {
          if (inner[i].shadowRoot) {
            queue.push({ node: inner[i].shadowRoot, depth: depth - 1 });
          }
        }
      }
    }
    return null;
  }

  function isModalBackdropBoundary(el) {
    if (!el || el.nodeType !== 1 || typeof el.matches !== 'function') return false;
    if (el.matches('.bpx-player-container, #bilibili-player')) return false;
    if (
      el.matches(
        'dialog, [role="dialog"], [aria-modal="true"], .bili-mini-mask, .bili-dialog-m, .bili-dialog-bomb, .login-panel-popover'
      )
    ) {
      return true;
    }
    if (
      typeof window !== 'undefined' &&
      typeof getComputedStyle === 'function' &&
      el !== document.body &&
      el !== document.documentElement &&
      typeof el.getBoundingClientRect === 'function'
    ) {
      const rect = el.getBoundingClientRect();
      if (rect.width >= window.innerWidth * 0.9 && rect.height >= window.innerHeight * 0.9) {
        const style = getComputedStyle(el);
        if (style && style.position === 'fixed') {
          const hasBlur = Boolean(style.backdropFilter && style.backdropFilter !== 'none');
          const bg = style.backgroundColor || '';
          const hasOpaqueOrDimBg =
            Boolean(bg) &&
            bg !== 'transparent' &&
            !/^rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0(?:\.0+)?\s*\)$/.test(bg);
          if (hasBlur || hasOpaqueOrDimBg) return true;
        }
      }
    }
    return false;
  }

  function deepElementsFromPoint(clientX, clientY, ignoreHostEl) {
    if (typeof document === 'undefined' || typeof document.elementsFromPoint !== 'function') {
      return [];
    }
    const result = [];
    const seenEls = new Set();
    const seenRoots = new Set();

    function collectFromRoot(rootDocOrShadow) {
      if (!rootDocOrShadow || seenRoots.has(rootDocOrShadow)) return;
      seenRoots.add(rootDocOrShadow);
      if (typeof rootDocOrShadow.elementsFromPoint !== 'function') return;

      const list = rootDocOrShadow.elementsFromPoint(clientX, clientY);
      for (const el of list) {
        if (!el) continue;
        if (ignoreHostEl && (el === ignoreHostEl || ignoreHostEl.contains(el))) {
          continue;
        }
        if (el.shadowRoot && !seenRoots.has(el.shadowRoot)) {
          collectFromRoot(el.shadowRoot);
        }
        if (!seenEls.has(el)) {
          seenEls.add(el);
          result.push(el);
        }
        if (rootDocOrShadow === document && isModalBackdropBoundary(el)) {
          break;
        }
      }
    }

    collectFromRoot(document);
    return result;
  }

  function isExcludedAvatarElement(el) {
    if (!el) return false;
    return Boolean(
      closestDeep(
        el,
        '.bili-avatar, .bili-avatar-img, [data-testid="Tweet-User-Avatar"], [data-testid^="UserAvatar-Container"], .user-avatar, .avatar-wrap'
      )
    );
  }

  function findEnclosingTweetInfo(startEl) {
    let tweetId = '';
    let screenName = '';

    // Check quoted tweet card first if cursor is inside a quote block
    const quoteCard = closestDeep(startEl, '[role="link"][tabindex="0"], [data-testid="quoteTweet"]');
    const tweetArticle = closestDeep(startEl, 'article[data-testid="tweet"]');
    const scopes = [quoteCard, tweetArticle].filter(Boolean);

    for (const scope of scopes) {
      const statusLinks = scope.querySelectorAll('a[href*="/status/"]');
      for (const a of statusLinks) {
        const m = (a.getAttribute('href') || '').match(/\/([^/]+)\/status\/(\d+)/);
        if (m) {
          screenName = m[1];
          tweetId = m[2];
          return { tweetId, screenName };
        }
      }
    }

    const pageMatch = location.pathname.match(/\/([^/]+)\/status\/(\d+)/);
    if (pageMatch) {
      return { screenName: pageMatch[1], tweetId: pageMatch[2] };
    }
    return { tweetId, screenName };
  }

  function resolveTwitterVideo(elements, hostSite) {
    if (hostSite !== 'twitter') return null;

    let playerEl = null;
    let videoEl = null;

    for (const el of elements) {
      if (!videoEl && el.tagName === 'VIDEO') {
        videoEl = el;
      }
      if (!playerEl) {
        playerEl = closestDeep(el, '[data-testid="videoPlayer"], [data-testid="videoComponent"]');
      }
      if (playerEl || videoEl) break;
    }

    if (!playerEl && !videoEl) return null;
    const container = playerEl || videoEl;
    if (!videoEl) {
      videoEl = querySelectorDeep(container, 'video');
    }

    const rect = container.getBoundingClientRect();
    if (rect.width < 60 || rect.height < 60) return null;

    let directUrl = '';
    let posterUrl = '';
    if (videoEl) {
      const srcCandidate = videoEl.currentSrc || videoEl.src || '';
      if (srcCandidate.startsWith('https://video.twimg.com/')) {
        directUrl = srcCandidate;
      }
      posterUrl = videoEl.poster || '';
    }
    if (!posterUrl) {
      const posterImg = querySelectorDeep(container, 'img[src*="twimg.com"]');
      if (posterImg) posterUrl = posterImg.currentSrc || posterImg.src || '';
    }

    const posterStem = extractTwPosterStem(posterUrl);
    const { tweetId, screenName } = findEnclosingTweetInfo(container);

    let cached = null;
    if (posterStem && twByPosterStem.has(posterStem)) {
      cached = twByPosterStem.get(posterStem);
    } else if (tweetId && twByTweetId.has(tweetId)) {
      const list = twByTweetId.get(tweetId);
      cached = list && list.length > 0 ? list[0] : null;
    }

    const finalDirectUrl = (cached && cached.mp4Url) || directUrl;
    const finalAuthor = (cached && cached.screenName) || screenName || 'twitter';
    const finalId = (cached && cached.tweetId) || tweetId || posterStem || String(Date.now());

    return {
      id: `twvid:${finalId}:${posterStem}`,
      kind: 'twitter-video',
      site: 'twitter',
      rect,
      isPlayer: true,
      label: '⬇ 下载视频',
      tweetId: (cached && cached.tweetId) || tweetId || '',
      posterStem,
      directUrl: finalDirectUrl,
      filenameHint: `${finalAuthor}_${finalId}.mp4`,
    };
  }

  function resolveBiliVideo(elements, hostSite) {
    if (hostSite !== 'bilibili') return null;

    // Case A: Bilibili active player container (watch page or embedded dynamic player)
    for (const el of elements) {
      const player = closestDeep(
        el,
        '.bpx-player-container, #bilibili-player, .bpx-player-video-area'
      );
      if (player) {
        const rect = player.getBoundingClientRect();
        if (rect.width < 120 || rect.height < 80) continue;

        const dynCard = closestDeep(
          player,
          '.bili-dyn-item, .bili-dyn-content, .bili-dyn-card-video, .bili-video-card, article'
        );

        const urlBvid = extractBvidFromUrl(location.pathname);
        let bvid = dynCard
          ? player.getAttribute('data-bvid') || ''
          : urlBvid || player.getAttribute('data-bvid') || '';

        if (!bvid && dynCard) {
          const link = querySelectorDeep(dynCard, 'a[href*="/video/BV" i]');
          if (link) {
            bvid = extractBvidFromUrl(link.getAttribute('href') || link.href);
          }
          if (!bvid) {
            const bvidAttrEl = querySelectorDeep(dynCard, '[data-bvid]');
            if (bvidAttrEl) bvid = bvidAttrEl.getAttribute('data-bvid') || '';
          }
        }
        if (!bvid) {
          bvid = latestBiliBvid || (biliPlayCache.size === 1 ? Array.from(biliPlayCache.keys())[0] : '');
        }
        if (!bvid) continue;

        const meta = biliMetaCache.get(bvid);
        const cached = biliPlayCache.get(bvid);
        const cardTitleEl = dynCard
          ? querySelectorDeep(dynCard, '.bili-dyn-card-video__title, .bili-video-card__info--tit, .title')
          : null;
        const rawTitle =
          (meta && meta.title) ||
          (cached && cached.title) ||
          (cardTitleEl && cardTitleEl.textContent && cardTitleEl.textContent.trim()) ||
          document.querySelector('h1.video-title, .video-title')?.textContent?.trim() ||
          document.title.replace(/_哔哩哔哩.*$/, '').trim() ||
          bvid;

        let coverUrl = (meta && meta.pic) || (cached && cached.pic) || '';
        if (!coverUrl && dynCard) {
          const cardImg = querySelectorDeep(dynCard, '.bili-dyn-card-video__cover img, img');
          if (cardImg) coverUrl = cardImg.currentSrc || cardImg.src || '';
        }
        const initialPageBvid = getInitialPageBvid();
        if (!coverUrl && (!initialPageBvid || bvid === initialPageBvid)) {
          const metaImg = document.querySelector('meta[itemprop="image"], meta[property="og:image"]');
          if (metaImg) coverUrl = metaImg.getAttribute('content') || '';
        }
        const rawCover = normalizeHttpUrl(coverUrl);
        coverUrl = upgradeBiliImageUrl(rawCover);

        return {
          id: `bilivid:${bvid}`,
          kind: 'bilibili-video',
          site: 'bilibili',
          rect,
          isPlayer: true,
          label: '⬇ 下载视频',
          bvid,
          cid: dynCard ? ((cached && cached.cid) || '') : '',
          title: rawTitle,
          filenameHint: `${rawTitle}_${bvid}.mp4`,
          secondary: coverUrl
            ? {
                id: `bilicover:${bvid}`,
                kind: 'image',
                site: 'bilibili',
                label: '🖼 封面',
                url: coverUrl,
                fallbackUrl: rawCover && rawCover !== coverUrl ? rawCover : '',
                filenameHint: `${rawTitle}_${bvid}_cover`,
              }
            : null,
        };
      }
    }

    // Case B: Bilibili video card cover (watch-page recommendations / homepage / search / space / dynamic)
    for (const el of elements) {
      const coverBox = closestDeep(
        el,
        '.bili-video-card__image, .bili-video-card__cover, .bili-cover-card, .cover-picture, .bili-dyn-card-video__cover, .pic-box, .framepreview-box, .b-img'
      );
      if (!coverBox) continue;

      const cardRoot =
        closestDeep(
          coverBox,
          '.video-page-card-small, .video-page-operator-card-small, .bili-video-card, .bili-dyn-card-video, .video-card, .card-box, .feed-card, .small-item'
        ) || coverBox.parentElement;
      const link =
        closestDeep(coverBox, 'a[href*="/video/BV" i]') ||
        (cardRoot && querySelectorDeep(cardRoot, 'a[href*="/video/BV" i]'));
      const bvid = link ? extractBvidFromUrl(link.getAttribute('href') || link.href) : '';
      if (!bvid) continue;

      const img = querySelectorDeep(coverBox, 'img');
      const coverRect = coverBox.getBoundingClientRect();
      const rect =
        coverRect.width >= 80 && coverRect.height >= 48
          ? coverRect
          : (img ? img.getBoundingClientRect() : coverRect);
      if (rect.width < 80 || rect.height < 48) continue;

      const rawCover = img ? normalizeHttpUrl(img.currentSrc || img.src || '') : '';
      const coverUrl = rawCover ? upgradeBiliImageUrl(rawCover) : '';
      const titleEl =
        cardRoot &&
        querySelectorDeep(cardRoot, '.bili-video-card__info--tit, .title, .bili-dyn-card-video__title');
      const rawTitle =
        (titleEl && ((titleEl.getAttribute('title') || titleEl.textContent || '').trim())) ||
        (img && img.alt && img.alt.trim()) ||
        bvid;

      return {
        id: `bilicard:${bvid}`,
        kind: 'bilibili-video',
        site: 'bilibili',
        rect,
        isPlayer: false,
        label: '⬇ 下载视频',
        bvid,
        cid: '',
        title: rawTitle,
        filenameHint: `${rawTitle}_${bvid}.mp4`,
        secondary: coverUrl
          ? {
              id: `bilicover:${bvid}`,
              kind: 'image',
              site: 'bilibili',
              label: '🖼 封面',
              url: coverUrl,
              fallbackUrl: rawCover && rawCover !== coverUrl ? rawCover : '',
              filenameHint: `${rawTitle}_${bvid}_cover`,
            }
          : null,
      };
    }

    return null;
  }

  function resolveBiliAlbumViewer(elements, hostSite) {
    if (hostSite !== 'bilibili') return null;

    let contentBox = null;
    for (const el of elements) {
      contentBox = closestDeep(el, '.bili-album__watch__content, [class*="album__watch__content"]');
      if (contentBox) break;
    }
    if (!contentBox) return null;

    const watchWrap = closestDeep(contentBox, '.bili-album__watch, [class*="bili-album__watch"]') || contentBox.parentElement;
    const imgEl = querySelectorDeep(contentBox, 'img');
    const canvasEl = querySelectorDeep(contentBox, 'canvas');

    let rawUrl = '';
    if (imgEl) {
      rawUrl = imgEl.currentSrc || imgEl.src || imgEl.getAttribute('data-src') || '';
    }

    // If rotated into <canvas> or overlay has no <img>, recover original URL from active thumbnail in track
    if (!normalizeHttpUrl(rawUrl) && watchWrap) {
      const thumbImg =
        querySelectorDeep(
          watchWrap,
          '.bili-album__watch__track__item--active img, .bili-album__watch__track [class*="active"] img, [class*="thumb"][class*="active"] img'
        ) || querySelectorDeep(watchWrap, '.bili-album__watch__track img');
      if (thumbImg) {
        rawUrl = thumbImg.currentSrc || thumbImg.src || '';
      }
    }

    let finalUrl = upgradeBiliImageUrl(rawUrl);
    let fallbackUrl = normalizeHttpUrl(rawUrl);

    if (!finalUrl && canvasEl) {
      try {
        const dataUrl = canvasEl.toDataURL('image/png');
        if (dataUrl && dataUrl.startsWith('data:image/')) {
          finalUrl = dataUrl;
          fallbackUrl = '';
        }
      } catch {
        // Canvas may be tainted if cross-origin without CORS
      }
    }

    if (!finalUrl) return null;

    const visualEl = imgEl || canvasEl || contentBox;
    const vRect = visualEl.getBoundingClientRect();
    const rect = vRect.width >= 100 && vRect.height >= 100 ? vRect : contentBox.getBoundingClientRect();
    if (rect.width < 60 || rect.height < 60) return null;

    return {
      id: `bilialbum:${finalUrl}`,
      kind: 'image',
      site: 'bilibili',
      rect,
      isPlayer: false,
      url: finalUrl,
      fallbackUrl: fallbackUrl && fallbackUrl !== finalUrl ? fallbackUrl : '',
      label: '⬇ 下载原图',
      filenameHint: buildImageOrVideoFilename(finalUrl, 'bili_album'),
    };
  }

  function isUiContainerBackground(el) {
    if (!el || el.nodeType !== 1) return false;
    if (
      typeof el.matches === 'function' &&
      el.matches('dialog, [role="dialog"], [aria-modal="true"], nav, header, footer, form, button')
    ) {
      return true;
    }
    if (
      typeof el.querySelector === 'function' &&
      el.querySelector('input, textarea, select, form, iframe')
    ) {
      return true;
    }
    if (typeof el.querySelectorAll === 'function') {
      const buttons = el.querySelectorAll('button, [role="button"]');
      if (buttons && buttons.length >= 2) return true;
      const descendants = el.querySelectorAll('*');
      if (descendants && descendants.length > 12) return true;
    }
    const textLen = (el.textContent || '').trim().length;
    if (textLen > 60) return true;
    return false;
  }

  function resolveGenericMedia(elements, settings, hostSite) {
    const minW = Number(settings.minWidth) || 100;
    const minH = Number(settings.minHeight) || 100;

    // First look for direct <video> or <img> in hit stack
    for (const el of elements) {
      if (isExcludedAvatarElement(el)) continue;

      let candidate = el;
      // On Twitter, transparent div inside [data-testid="tweetPhoto"] sits above <img>
      if (
        el.tagName !== 'IMG' &&
        el.tagName !== 'VIDEO' &&
        el.matches &&
        el.matches('[data-testid="tweetPhoto"], [data-testid="tweetPhoto"] *')
      ) {
        const photoBox = closestDeep(el, '[data-testid="tweetPhoto"]');
        const innerImg = photoBox && querySelectorDeep(photoBox, 'img');
        if (innerImg) candidate = innerImg;
      }

      if (candidate.tagName === 'VIDEO') {
        const rect = candidate.getBoundingClientRect();
        if (rect.width < minW || rect.height < minH) continue;
        const src = normalizeHttpUrl(candidate.currentSrc || candidate.src, location.href);
        if (!src) continue;
        return {
          id: `vid:${src}`,
          kind: 'video',
          site: hostSite,
          rect,
          isPlayer: true,
          url: src,
          label: '⬇ 下载视频',
          filenameHint: buildImageOrVideoFilename(src, 'video'),
        };
      }

      if (candidate.tagName === 'IMG') {
        const rect = candidate.getBoundingClientRect();
        if (rect.width < minW || rect.height < minH) continue;
        if (
          candidate.naturalWidth > 0 &&
          candidate.naturalWidth < minW &&
          candidate.naturalHeight > 0 &&
          candidate.naturalHeight < minH
        ) {
          continue;
        }

        let rawUrl =
          candidate.currentSrc ||
          candidate.src ||
          candidate.getAttribute('data-src') ||
          candidate.getAttribute('data-original') ||
          '';

        if (hostSite === 'other' && candidate.srcset) {
          const bestFromSet = pickBestSrcsetUrl(candidate.srcset, location.href);
          if (bestFromSet) rawUrl = bestFromSet;
        }

        const normalizedRaw = normalizeHttpUrl(rawUrl, location.href);
        const finalUrl = upgradeMediaImageUrl(rawUrl, location.hostname);
        if (!finalUrl) continue;

        let filenameHint = buildImageOrVideoFilename(finalUrl, 'image');
        if (hostSite === 'twitter') {
          const { tweetId, screenName } = findEnclosingTweetInfo(candidate);
          if (tweetId) {
            const mediaSeg = extractTwPosterStem(finalUrl) || 'img';
            filenameHint = `${screenName || 'twitter'}_${tweetId}_${mediaSeg}`;
          }
        }

        return {
          id: `img:${finalUrl}`,
          kind: 'image',
          site: hostSite,
          rect,
          isPlayer: false,
          url: finalUrl,
          fallbackUrl: normalizedRaw && normalizedRaw !== finalUrl ? normalizedRaw : '',
          label: '⬇ 下载原图',
          filenameHint,
        };
      }
    }

    // Fallback: CSS background-image on large non-page-root containers
    for (const el of elements) {
      if (el === document.documentElement || el === document.body) continue;
      if (isExcludedAvatarElement(el)) continue;
      if (isUiContainerBackground(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < minW || rect.height < minH) continue;
      if (rect.width > window.innerWidth * 0.98 && rect.height > window.innerHeight * 0.98) {
        continue;
      }

      const bg = getComputedStyle(el).backgroundImage;
      if (!bg || bg === 'none' || !bg.includes('url(')) continue;
      const m = bg.match(/url\(["']?(.*?)["']?\)/);
      if (!m || !m[1]) continue;

      const normalizedRaw = normalizeHttpUrl(m[1], location.href);
      const finalUrl = upgradeMediaImageUrl(m[1], location.hostname);
      if (!finalUrl) continue;

      return {
        id: `bg:${finalUrl}`,
        kind: 'image',
        site: hostSite,
        rect,
        isPlayer: false,
        url: finalUrl,
        fallbackUrl: normalizedRaw && normalizedRaw !== finalUrl ? normalizedRaw : '',
        label: '⬇ 下载图片',
        filenameHint: buildImageOrVideoFilename(finalUrl, 'image'),
      };
    }

    return null;
  }

  function buildImageOrVideoFilename(urlStr, kind) {
    try {
      if (String(urlStr).startsWith('data:image/')) {
        return `${kind}_${Date.now()}.png`;
      }
      const u = new URL(urlStr);
      const seg = (u.pathname.split('/').pop() || '').split(':')[0];
      const fmt = u.searchParams.get('format');
      if (seg) {
        if (fmt && !seg.includes('.')) {
          return `${seg}.${fmt}`;
        }
        return seg;
      }
    } catch {
      // Ignore
    }
    return `${kind}_${Date.now()}`;
  }

  function detectMediaAt(clientX, clientY, settings = {}, ignoreHostEl = null) {
    const elements = deepElementsFromPoint(clientX, clientY, ignoreHostEl);
    if (elements.length === 0) return null;

    const hostSite = getSiteKey(location.hostname);

    const twVideo = resolveTwitterVideo(elements, hostSite);
    if (twVideo) return twVideo;

    const biliVideo = resolveBiliVideo(elements, hostSite);
    if (biliVideo) return biliVideo;

    const biliAlbum = resolveBiliAlbumViewer(elements, hostSite);
    if (biliAlbum) return biliAlbum;

    return resolveGenericMedia(elements, settings, hostSite);
  }

  const api = {
    normalizeHttpUrl,
    extractTwPosterStem,
    upgradeTwitterImageUrl,
    upgradeBiliImageUrl,
    upgradeMediaImageUrl,
    extractBvidFromUrl,
    pickBestSrcsetUrl,
    getSiteKey,
    requestBiliPlayinfo,
    detectMediaAt,
  };

  root.MediaSaverDetector = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
