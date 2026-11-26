/**
 * Proxy bypass & PAC routing manager for Clash Verge + aTrust compatibility.
 * Supports whole-site domain bypass (all subdomains & path suffixes),
 * automatic intranet/aTrust loopback bypass, and optional InPrivate direct mode.
 */
(function (root) {
  'use strict';

  const STORAGE_KEY = 'proxyConfig';

  const DEFAULT_PROXY_CONFIG = Object.freeze({
    enabled: false,
    proxyServer: '127.0.0.1:7897',
    bypassDomains: [],
    incognitoDirect: false,
  });

  const SECOND_LEVEL_TLDS = new Set([
    'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
    'co.jp', 'co.uk', 'org.uk', 'com.hk', 'com.tw', 'com.au', 'co.kr',
  ]);

  function isIpv4(str) {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(str)) return false;
    return str.split('.').every((oct) => {
      const n = Number(oct);
      return n >= 0 && n <= 255;
    });
  }

  function extractRootDomain(hostname) {
    let h = String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
    if (h.startsWith('[') && h.endsWith(']')) {
      h = h.slice(1, -1);
    }
    if (!h || h === 'localhost' || isIpv4(h) || h.includes(':')) {
      return h;
    }

    const parts = h.split('.').filter(Boolean);
    if (parts.length <= 2) {
      return parts.join('.');
    }
    const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
    if (SECOND_LEVEL_TLDS.has(lastTwo) && parts.length >= 3) {
      return parts.slice(-3).join('.');
    }
    return parts.slice(-2).join('.');
  }

  function normalizeDomainRule(rawInput, collapseToRoot = false) {
    let s = String(rawInput || '').trim().toLowerCase();
    if (!s) return '';

    if (s.includes('://') || s.includes('/')) {
      try {
        const u = new URL(s.includes('://') ? s : `http://${s}`);
        s = u.hostname.toLowerCase();
      } catch {
        s = s.replace(/^[a-z]+:\/\//, '').split('/')[0].split('?')[0].split('#')[0];
      }
    }

    if (s.startsWith('*.')) {
      s = s.slice(2);
    } else if (s.startsWith('.')) {
      s = s.slice(1);
    }

    // Strip :port when there is a single colon (domain:port or ipv4:port)
    const firstColon = s.indexOf(':');
    if (firstColon > 0 && firstColon === s.lastIndexOf(':')) {
      const maybePort = s.slice(firstColon + 1);
      if (/^\d+$/.test(maybePort)) {
        s = s.slice(0, firstColon);
      }
    }

    s = s.replace(/\.+$/, '').trim();
    if (!s || !/^[a-z0-9._*-]+$/.test(s)) {
      return '';
    }

    if (collapseToRoot && !s.includes('*')) {
      return extractRootDomain(s);
    }
    return s;
  }

  function sanitizeBypassList(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
      const norm = normalizeDomainRule(item, false);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    }
    return out;
  }

  function isHostBypassed(hostname, bypassDomains) {
    const h = normalizeDomainRule(hostname, false);
    if (!h || !Array.isArray(bypassDomains)) return false;

    for (const rawRule of bypassDomains) {
      const rule = normalizeDomainRule(rawRule, false);
      if (!rule) continue;
      if (rule.includes('*')) {
        const escaped = rule.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
        if (new RegExp(`^${escaped}$`, 'i').test(h)) {
          return true;
        }
      } else if (h === rule || h.endsWith(`.${rule}`)) {
        return true;
      }
    }
    return false;
  }

  function formatProxyDirective(proxyServer) {
    let raw = String(proxyServer || '').trim();
    if (!raw) raw = DEFAULT_PROXY_CONFIG.proxyServer;

    let scheme = 'PROXY';
    const schemeMatch = raw.match(/^([a-z0-9]+):\/\//i);
    if (schemeMatch) {
      const proto = schemeMatch[1].toLowerCase();
      if (proto === 'socks5' || proto === 'socks') {
        scheme = 'SOCKS5';
      } else if (proto === 'socks4') {
        scheme = 'SOCKS';
      } else if (proto === 'http' || proto === 'https') {
        scheme = 'PROXY';
      } else {
        throw new Error(`不支持的代理协议: ${proto}`);
      }
      raw = raw.slice(schemeMatch[0].length);
    }

    raw = raw.split('/')[0].split('?')[0].trim();
    const lastColon = raw.lastIndexOf(':');
    if (lastColon <= 0) {
      throw new Error('代理地址格式无效，请使用 IP:端口，例如 127.0.0.1:7897');
    }

    const host = raw.slice(0, lastColon).trim();
    const portStr = raw.slice(lastColon + 1).trim();
    const port = Number(portStr);
    if (!host || /\s/.test(host) || !/^\d+$/.test(portStr) || port < 1 || port > 65535) {
      throw new Error('代理端口无效，请输入 1~65535 之间的端口（Clash Verge 默认为 7897）');
    }

    return `${scheme} ${host}:${port}; DIRECT`;
  }

  function buildPacScript(config) {
    const proxyDirective = formatProxyDirective(config && config.proxyServer);
    const allRules = sanitizeBypassList(config && config.bypassDomains);
    const exactRules = [];
    const wildRules = [];

    for (const r of allRules) {
      if (r.includes('*')) wildRules.push(r);
      else exactRules.push(r);
    }

    return [
      'function FindProxyForURL(url, host) {',
      `  var PROXY_DIRECTIVE = ${JSON.stringify(proxyDirective)};`,
      `  var EXACT_RULES = ${JSON.stringify(exactRules)};`,
      `  var WILD_RULES = ${JSON.stringify(wildRules)};`,
      '  var h = String(host || "").toLowerCase();',
      '  if (!h) return "DIRECT";',
      '  var fc = h.indexOf(":");',
      '  if (fc > 0 && fc === h.lastIndexOf(":")) {',
      '    h = h.slice(0, fc);',
      '  }',
      '  if (h.charAt(0) === "[" && h.charAt(h.length - 1) === "]") {',
      '    h = h.slice(1, -1);',
      '  }',
      '  if (isPlainHostName(h)) return "DIRECT";',
      '  if (h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "0.0.0.0") return "DIRECT";',
      '  if (h.slice(-6) === ".local" || h.slice(-10) === ".localhost" || h.slice(-9) === ".internal" || h.slice(-4) === ".lan") {',
      '    return "DIRECT";',
      '  }',
      '  if (h.indexOf("fe80:") === 0 || h.indexOf("fc") === 0 || h.indexOf("fd") === 0) {',
      '    if (h.indexOf(":") !== -1) return "DIRECT";',
      '  }',
      '  var ipMatch = h.match(/^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/);',
      '  if (ipMatch) {',
      '    var a = Number(ipMatch[1]), b = Number(ipMatch[2]);',
      '    if (a === 10 || a === 127 || a === 0) return "DIRECT";',
      '    if (a === 169 && b === 254) return "DIRECT";',
      '    if (a === 172 && b >= 16 && b <= 31) return "DIRECT";',
      '    if (a === 192 && b === 168) return "DIRECT";',
      '    if (a === 100 && b >= 64 && b <= 127) return "DIRECT";',
      '  }',
      '  for (var i = 0; i < EXACT_RULES.length; i++) {',
      '    var r = EXACT_RULES[i];',
      '    if (h === r || (h.length > r.length && h.slice(-(r.length + 1)) === "." + r)) {',
      '      return "DIRECT";',
      '    }',
      '  }',
      '  for (var j = 0; j < WILD_RULES.length; j++) {',
      '    if (shExpMatch(h, WILD_RULES[j])) return "DIRECT";',
      '  }',
      '  return PROXY_DIRECTIVE;',
      '}',
    ].join('\n');
  }

  function callChromeApi(fn, ...args) {
    return new Promise((resolve, reject) => {
      try {
        fn(...args, (res) => {
          if (chrome.runtime && chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else {
            resolve(res);
          }
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  async function isIncognitoAllowed() {
    if (typeof chrome === 'undefined' || !chrome.extension || !chrome.extension.isAllowedIncognitoAccess) {
      return false;
    }
    try {
      return Boolean(await callChromeApi(chrome.extension.isAllowedIncognitoAccess.bind(chrome.extension)));
    } catch {
      return false;
    }
  }

  async function getProxyConfig() {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
      return { ...DEFAULT_PROXY_CONFIG, bypassDomains: [] };
    }
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    const raw = (stored && stored[STORAGE_KEY]) || {};
    return {
      enabled: Boolean(raw.enabled),
      proxyServer: typeof raw.proxyServer === 'string' && raw.proxyServer.trim()
        ? raw.proxyServer.trim()
        : DEFAULT_PROXY_CONFIG.proxyServer,
      bypassDomains: sanitizeBypassList(raw.bypassDomains),
      incognitoDirect: Boolean(raw.incognitoDirect),
    };
  }

  async function saveProxyConfig(partial) {
    const current = await getProxyConfig();
    const next = {
      ...current,
      ...partial,
    };
    next.bypassDomains = sanitizeBypassList(next.bypassDomains);
    if (next.proxyServer) {
      // Validate proxy server format before saving
      formatProxyDirective(next.proxyServer);
      next.proxyServer = String(next.proxyServer).trim();
    } else {
      next.proxyServer = DEFAULT_PROXY_CONFIG.proxyServer;
    }

    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      await chrome.storage.local.set({ [STORAGE_KEY]: next });
    }
    return next;
  }

  async function applyProxyConfig(config) {
    if (typeof chrome === 'undefined' || !chrome.proxy || !chrome.proxy.settings) {
      return { applied: false, levelOfControl: 'not_controllable', incognitoAllowed: false, incognitoApplied: false };
    }

    const cfg = config || (await getProxyConfig());
    const shouldApplyRegular = Boolean(cfg.enabled && cfg.bypassDomains && cfg.bypassDomains.length > 0);

    if (shouldApplyRegular) {
      const pacScript = buildPacScript(cfg);
      await callChromeApi(chrome.proxy.settings.set.bind(chrome.proxy.settings), {
        value: {
          mode: 'pac_script',
          pacScript: { data: pacScript },
        },
        scope: 'regular',
      });
    } else {
      await callChromeApi(chrome.proxy.settings.clear.bind(chrome.proxy.settings), {
        scope: 'regular',
      });
    }

    const incognitoAllowed = await isIncognitoAllowed();
    let incognitoApplied = false;
    if (incognitoAllowed) {
      if (cfg.incognitoDirect) {
        await callChromeApi(chrome.proxy.settings.set.bind(chrome.proxy.settings), {
          value: { mode: 'direct' },
          scope: 'incognito_persistent',
        });
        incognitoApplied = true;
      } else {
        await callChromeApi(chrome.proxy.settings.clear.bind(chrome.proxy.settings), {
          scope: 'incognito_persistent',
        });
      }
    }

    const regularState = await callChromeApi(chrome.proxy.settings.get.bind(chrome.proxy.settings), {
      incognito: false,
    });

    return {
      applied: shouldApplyRegular,
      levelOfControl: (regularState && regularState.levelOfControl) || 'controllable_by_this_extension',
      incognitoAllowed,
      incognitoApplied,
    };
  }

  async function applySavedProxyConfig() {
    const cfg = await getProxyConfig();
    return applyProxyConfig(cfg);
  }

  const api = {
    DEFAULT_PROXY_CONFIG,
    extractRootDomain,
    normalizeDomainRule,
    sanitizeBypassList,
    isHostBypassed,
    formatProxyDirective,
    buildPacScript,
    isIncognitoAllowed,
    getProxyConfig,
    saveProxyConfig,
    applyProxyConfig,
    applySavedProxyConfig,
  };

  root.MediaSaverProxy = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
