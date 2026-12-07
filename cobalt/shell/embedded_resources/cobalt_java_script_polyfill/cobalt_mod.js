/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Clean, seek-safe YouTube TV enhancement module injected at document_start
 * via Cobalt's JsCommunicationHost. Communicates with Android natively via
 * window.CobaltModBridge (CobaltJavaScriptAndroidObject).
 */
(function () {
  'use strict';

  if (window.__cobaltModLoaded) return;
  const isTopFrame = window === window.top;
  let isYouTubeOrigin = /(^|\.)youtube\.com$/i.test(location.hostname || '');
  if (!isYouTubeOrigin && !isTopFrame) {
    try {
      isYouTubeOrigin = /(^|\.)youtube\.com$/i.test(window.top.location.hostname || '');
    } catch (_) {}
  }
  if (!isYouTubeOrigin) return;
  window.__cobaltModLoaded = true;

  const bridge = () => {
    try {
      if (typeof window.CobaltModBridge !== 'undefined') return window.CobaltModBridge;
      if (!isTopFrame && typeof window.top.CobaltModBridge !== 'undefined') {
        return window.top.CobaltModBridge;
      }
    } catch (_) {}
    return null;
  };

  // ---------------------------------------------------------------------------
  // 1. Settings (persisted via ModBridge SharedPreferences, localStorage fallback)
  // ---------------------------------------------------------------------------
  const DEFAULT_SETTINGS = {
    adblock: true,
    sponsorblock: true,
    sbToasts: true,
    disableAv1: false,
    hideShorts: false,
    autoFrameRate: false,
    playbackSpeed: 1.0,
    sbCategories: {
      sponsor: true,
      selfpromo: true,
      intro: false,
      outro: false,
      interaction: false,
      preview: false,
      filler: false,
      music_offtopic: false,
    },
  };

  function loadSettings() {
    let raw = null;
    try {
      const b = bridge();
      if (b && b.getSettingsJson) raw = b.getSettingsJson();
    } catch (_) {}
    if (!raw || raw === '{}') {
      try {
        raw = localStorage.getItem('cobalt_mod_settings');
      } catch (_) {}
    }
    try {
      const parsed = raw ? JSON.parse(raw) : {};
      return {
        ...DEFAULT_SETTINGS,
        ...parsed,
        sbCategories: {
          ...DEFAULT_SETTINGS.sbCategories,
          ...(parsed.sbCategories || {}),
        },
      };
    } catch (_) {
      return { ...DEFAULT_SETTINGS, sbCategories: { ...DEFAULT_SETTINGS.sbCategories } };
    }
  }

  let settings = loadSettings();
  if (isTopFrame) {
    window.__cobaltModSettings = settings;
  }

  function currentSettings() {
    if (!isTopFrame) {
      try {
        if (window.top && window.top.__cobaltModSettings) {
          return window.top.__cobaltModSettings;
        }
      } catch (_) {}
    }
    return settings;
  }

  function saveSettings() {
    const json = JSON.stringify(settings);
    try {
      const b = bridge();
      if (b && b.saveSettingsJson) b.saveSettingsJson(json);
    } catch (_) {}
    try {
      localStorage.setItem('cobalt_mod_settings', json);
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // 2. Zero-Copy InnerTube AdBlock (in-place JSON.parse / Response.json / XHR json;
  //    NO fetch buffering, NO JSON.stringify re-serialization, NO JSON.stringify hook)
  //    Installed per realm so same-origin about:blank iframes (e.g. YouTube TV's
  //    pristine-API _yttv frame) can never hand the page unpatched natives.
  // ---------------------------------------------------------------------------
  const INNERTUBE_RE = /\/youtubei\/v1\/(player|next|browse|search|get_watch|reel\/)/i;
  const AV1_RE = /(?:^|[=;,\s"'])av01(?:\.|["';,\s]|$)/i;

  function isAv1Mime(mime) {
    return typeof mime === 'string' && AV1_RE.test(mime);
  }

  function toUrlString(input) {
    if (typeof input === 'string') return input;
    if (input && typeof input.url === 'string') return input.url;
    if (input && typeof input.href === 'string') return input.href;
    return input != null ? String(input) : '';
  }

  function sanitizeShelves(contents) {
    if (!Array.isArray(contents)) return contents;
    const cfg = currentSettings();
    const out = [];
    for (let i = 0; i < contents.length; i++) {
      const item = contents[i];
      if (!item) continue;
      if (cfg.adblock && (item.adSlotRenderer || item.tvMastheadRenderer)) continue;
      if (cfg.hideShorts && item.shelfRenderer) {
        if (item.shelfRenderer.tvhtml5ShelfRendererType === 'TVHTML5_SHELF_RENDERER_TYPE_SHORTS') {
          continue;
        }
      }
      const listItems = item.shelfRenderer?.content?.horizontalListRenderer?.items;
      if (Array.isArray(listItems)) {
        item.shelfRenderer.content.horizontalListRenderer.items = listItems.filter((tile) => {
          if (!tile) return false;
          if (cfg.adblock && tile.adSlotRenderer) return false;
          if (cfg.hideShorts) {
            if (tile.tileRenderer?.tvhtml5ShelfRendererType === 'TVHTML5_TILE_RENDERER_TYPE_SHORTS') return false;
            if (tile.lockupViewModel?.contentType === 'LOCKUP_CONTENT_TYPE_SHORT') return false;
            if (tile.tileRenderer?.onSelectCommand?.reelWatchEndpoint) return false;
          }
          return true;
        });
      }
      out.push(item);
    }
    return out;
  }

  function sanitizeInnerTubeJson(data, depth) {
    if (!data || typeof data !== 'object') return data;
    depth = depth || 0;
    if (depth > 2) return data;
    // Small wrapper arrays (e.g. batched/get_watch style payloads); bounded to stay cheap.
    if (Array.isArray(data)) {
      if (data.length <= 4) {
        for (let i = 0; i < data.length; i++) sanitizeInnerTubeJson(data[i], depth + 1);
      }
      return data;
    }
    const cfg = currentSettings();
    try {
      if (cfg.adblock) {
        if (data.adPlacements) data.adPlacements = [];
        if (data.adSlots) data.adSlots = [];
        if (data.playerAds) data.playerAds = [];
        if (data.adBreakHeartbeatParams) delete data.adBreakHeartbeatParams;
        if (Array.isArray(data.entries)) {
          let hasAd = false;
          for (let i = 0; i < data.entries.length; i++) {
            if (data.entries[i]?.command?.reelWatchEndpoint?.adClientParams?.isAd) {
              hasAd = true;
              break;
            }
          }
          if (hasAd) {
            data.entries = data.entries.filter(
              (e) => !e?.command?.reelWatchEndpoint?.adClientParams?.isAd
            );
          }
        }
      }

      if (cfg.disableAv1 && Array.isArray(data.streamingData?.adaptiveFormats)) {
        const fmts = data.streamingData.adaptiveFormats;
        let hasAv1 = false;
        let hasOtherVideo = false;
        for (let i = 0; i < fmts.length; i++) {
          const mt = fmts[i]?.mimeType;
          if (typeof mt === 'string' && mt.startsWith('video/')) {
            if (isAv1Mime(mt)) hasAv1 = true;
            else hasOtherVideo = true;
          }
        }
        if (hasAv1 && hasOtherVideo) {
          data.streamingData.adaptiveFormats = fmts.filter((f) => !isAv1Mime(f?.mimeType));
        }
      }

      // Nested player/watch-next responses (get_watch, embedded configs)
      if (data.playerResponse) sanitizeInnerTubeJson(data.playerResponse, depth + 1);
      if (data.watchNextResponse) sanitizeInnerTubeJson(data.watchNextResponse, depth + 1);

      const tvBrowse =
        data.contents?.tvBrowseRenderer?.content?.tvSurfaceContentRenderer?.content
          ?.sectionListRenderer;
      if (tvBrowse?.contents) {
        tvBrowse.contents = sanitizeShelves(tvBrowse.contents);
      }

      if (data.contents?.sectionListRenderer?.contents) {
        data.contents.sectionListRenderer.contents = sanitizeShelves(
          data.contents.sectionListRenderer.contents
        );
      }

      if (data.continuationContents?.sectionListContinuation?.contents) {
        data.continuationContents.sectionListContinuation.contents = sanitizeShelves(
          data.continuationContents.sectionListContinuation.contents
        );
      }

      const pivot = data.contents?.singleColumnWatchNextResults?.pivot?.sectionListRenderer;
      if (pivot?.contents) {
        pivot.contents = sanitizeShelves(pivot.contents);
      }
    } catch (_) {}
    return data;
  }

  // Only intercept XHR when responseType === 'json' (text XHRs are sanitized in-place
  // via patched JSON.parse with zero re-serialization overhead).
  function patchXhrJson(win) {
    const XHR = win.XMLHttpRequest;
    if (typeof XHR === 'undefined' || !XHR.prototype) return;
    const proto = XHR.prototype;
    const origOpen = proto.open;
    const respDesc = Object.getOwnPropertyDescriptor(proto, 'response');
    if (!respDesc || !respDesc.get || !respDesc.configurable) return;

    proto.open = function (method, url) {
      this.__cobaltModUrl = toUrlString(url);
      this.__cobaltModSanitizedJson = undefined;
      return origOpen.apply(this, arguments);
    };

    Object.defineProperty(proto, 'response', {
      configurable: true,
      get() {
        if (
          this.responseType === 'json' &&
          this.readyState === 4 &&
          this.__cobaltModUrl &&
          INNERTUBE_RE.test(this.__cobaltModUrl)
        ) {
          if (this.__cobaltModSanitizedJson !== undefined) {
            return this.__cobaltModSanitizedJson;
          }
          const rawObj = respDesc.get.call(this);
          this.__cobaltModSanitizedJson =
            rawObj && typeof rawObj === 'object' ? sanitizeInnerTubeJson(rawObj) : rawObj;
          return this.__cobaltModSanitizedJson;
        }
        return respDesc.get.call(this);
      },
    });
  }

  // Lightweight, seek-safe JSON.parse filter (strips ad keys only; never touches JSON.stringify)
  function patchJsonParse(win) {
    const J = win.JSON;
    if (!J || typeof J.parse !== 'function') return;
    const realmParse = J.parse;
    J.parse = function () {
      const res = realmParse.apply(this, arguments);
      if (res && typeof res === 'object') {
        sanitizeInnerTubeJson(res);
      }
      return res;
    };
  }

  function patchResponseJson(win) {
    const R = win.Response;
    if (typeof R === 'undefined' || !R.prototype || typeof R.prototype.json !== 'function') return;
    const origRespJson = R.prototype.json;
    R.prototype.json = function () {
      return origRespJson.apply(this, arguments).then((data) => {
        if (data && typeof data === 'object') {
          sanitizeInnerTubeJson(data);
        }
        return data;
      });
    };
  }

  // Patch child realms the moment the page touches them, regardless of whether our
  // document_start script has (or ever will) run inside the about:blank iframe.
  function patchIframeAccessors(win) {
    const proto = win.HTMLIFrameElement && win.HTMLIFrameElement.prototype;
    if (!proto) return;
    const cwDesc = Object.getOwnPropertyDescriptor(proto, 'contentWindow');
    if (cwDesc && cwDesc.get && cwDesc.configurable) {
      Object.defineProperty(proto, 'contentWindow', {
        configurable: true,
        enumerable: cwDesc.enumerable,
        get() {
          const w = cwDesc.get.call(this);
          if (w) installAdBlock(w);
          return w;
        },
      });
    }
    const cdDesc = Object.getOwnPropertyDescriptor(proto, 'contentDocument');
    if (cdDesc && cdDesc.get && cdDesc.configurable) {
      Object.defineProperty(proto, 'contentDocument', {
        configurable: true,
        enumerable: cdDesc.enumerable,
        get() {
          const d = cdDesc.get.call(this);
          if (d && d.defaultView) installAdBlock(d.defaultView);
          return d;
        },
      });
    }

    // Also patch iframes immediately upon DOM insertion so window.frames[i] / window[i]
    // accessors cannot bypass contentWindow/contentDocument getters.
    const nodeProto = win.Node && win.Node.prototype;
    if (nodeProto) {
      const patchInsert = (methodName) => {
        const orig = nodeProto[methodName];
        if (typeof orig !== 'function') return;
        nodeProto[methodName] = function (node) {
          const res = orig.apply(this, arguments);
          if (node && node.tagName === 'IFRAME') {
            try {
              const w = cwDesc && cwDesc.get ? cwDesc.get.call(node) : node.contentWindow;
              if (w) installAdBlock(w);
            } catch (_) {}
          }
          return res;
        };
      };
      patchInsert('appendChild');
      patchInsert('insertBefore');
    }
  }

  // Optional fallback toggle: report AV1 (av01) as unsupported when disableAv1 is ON
  // so YouTube TV selects hardware VP9 (4K60 HDR) instead of AV1.
  function patchCodecChecks(win) {
    const MS = win.MediaSource;
    if (MS && typeof MS.isTypeSupported === 'function') {
      const origSupported = MS.isTypeSupported;
      MS.isTypeSupported = function (mime) {
        if (currentSettings().disableAv1 && isAv1Mime(mime)) return false;
        return origSupported.apply(this, arguments);
      };
    }

    const HME = win.HTMLMediaElement;
    if (HME && HME.prototype && typeof HME.prototype.canPlayType === 'function') {
      let innerCanPlay = HME.prototype.canPlayType;
      const wrappedCanPlay = function (mime) {
        if (currentSettings().disableAv1 && isAv1Mime(mime)) return '';
        return innerCanPlay.apply(this, arguments);
      };
      try {
        Object.defineProperty(HME.prototype, 'canPlayType', {
          configurable: true,
          get() {
            return wrappedCanPlay;
          },
          set(fn) {
            if (typeof fn === 'function') innerCanPlay = fn;
          },
        });
      } catch (_) {
        HME.prototype.canPlayType = wrappedCanPlay;
      }
    }

    const mc = win.navigator && win.navigator.mediaCapabilities;
    if (mc && typeof mc.decodingInfo === 'function') {
      const origDecodingInfo = mc.decodingInfo;
      mc.decodingInfo = function (config) {
        if (currentSettings().disableAv1 && isAv1Mime(config?.video?.contentType)) {
          return win.Promise.resolve({
            supported: false,
            smooth: false,
            powerEfficient: false,
            keySystemAccess: null,
          });
        }
        return origDecodingInfo.apply(this, arguments);
      };
    }
  }

  function installAdBlock(win) {
    try {
      // Throws SecurityError for cross-origin frames -> skip them.
      if (!win || win.__cobaltModAdBlockInstalled) return;
      win.__cobaltModAdBlockInstalled = true;
    } catch (_) {
      return;
    }
    try { patchXhrJson(win); } catch (_) {}
    try { patchJsonParse(win); } catch (_) {}
    try { patchResponseJson(win); } catch (_) {}
    try { patchCodecChecks(win); } catch (_) {}
    try { patchIframeAccessors(win); } catch (_) {}
  }

  installAdBlock(window);

  // Initial page-embedded responses (if YouTube TV ever inlines them)
  if (isTopFrame) {
    ['ytInitialPlayerResponse', 'ytInitialData'].forEach((name) => {
      try {
        const d = Object.getOwnPropertyDescriptor(window, name);
        if (d && (!d.configurable || d.get || d.set)) return;
        let val = d ? sanitizeInnerTubeJson(d.value) : undefined;
        Object.defineProperty(window, name, {
          configurable: true,
          enumerable: true,
          get() {
            return val;
          },
          set(v) {
            val = sanitizeInnerTubeJson(v);
          },
        });
      } catch (_) {}
    });
  }

  // Only run UI, SponsorBlock, playback speed, AFR, and D-pad menu in the top frame
  if (!isTopFrame) return;

  // ---------------------------------------------------------------------------
  // 3. Lightweight Toast UI
  // ---------------------------------------------------------------------------
  let toastEl = null;
  let toastTimer = null;

  function showToast(msg) {
    if (!document.body) return;
    if (!toastEl || !toastEl.isConnected) {
      toastEl = document.createElement('div');
      toastEl.style.cssText =
        'position:fixed;bottom:24%;left:50%;transform:translateX(-50%);z-index:2147483646;' +
        'background:rgba(15,15,15,0.92);color:#f1f1f1;font-family:"YouTube Sans",Roboto,sans-serif;' +
        'font-size:28px;font-weight:500;letter-spacing:0.2px;padding:16px 32px;border-radius:999px;' +
        'border:1px solid rgba(255,255,255,0.14);box-shadow:0 8px 32px rgba(0,0,0,0.6);' +
        'max-width:72vw;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;' +
        'pointer-events:none;transition:opacity 0.2s ease;opacity:0;';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (toastEl) toastEl.style.opacity = '0';
    }, 2800);
  }

  // ---------------------------------------------------------------------------
  // 4. Seek-Safe SponsorBlock + Playback Speed + Optional Auto Frame Rate
  // ---------------------------------------------------------------------------
  const CATEGORY_LABELS = {
    sponsor: 'Sponsor',
    selfpromo: 'Self-Promotion',
    intro: 'Intro',
    outro: 'Outro',
    interaction: 'Interaction',
    preview: 'Preview',
    filler: 'Filler',
    music_offtopic: 'Non-Music',
  };

  const CATEGORY_COLORS = {
    sponsor: '#00d400',
    selfpromo: '#ffff00',
    intro: '#00ffff',
    outro: '#0202ed',
    interaction: '#cc00ff',
    preview: '#008fd6',
    filler: '#7300ff',
    music_offtopic: '#ff9900',
    poi_highlight: '#ff1684',
  };

  let currentVideoId = null;
  let currentSegments = [];
  let recentSkips = new Map(); // UUID -> timestamp ms
  let attachedVideo = null;
  let lastAfrVideoId = null;
  const SB_STYLE_ID = 'cobalt-mod-sb-style';
  let sbSheet = null;
  let lastSbCss = '';

  function getPageStyleNonce() {
    // Check style[nonce] first; a script nonce only works if it matches style-src.
    const selectors = ['style[nonce]', 'script[nonce]'];
    for (let s = 0; s < selectors.length; s++) {
      try {
        const nodes = document.querySelectorAll(selectors[s]);
        for (let i = 0; i < nodes.length; i++) {
          if (nodes[i].nonce) return nodes[i].nonce;
        }
      } catch (_) {}
    }
    return '';
  }

  function setSbCss(css) {
    // Primary: Constructable Stylesheet via CSSOM (exempt from style-src CSP, no DOM node).
    if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in document) {
      try {
        if (!sbSheet) sbSheet = new CSSStyleSheet();
        const sheets = document.adoptedStyleSheets;
        if (css && !sheets.includes(sbSheet)) {
          document.adoptedStyleSheets = [...sheets, sbSheet];
        }
        if (css !== lastSbCss) {
          sbSheet.replaceSync(css);
          lastSbCss = css;
        }
        return;
      } catch (_) {
        // Fall through to nonce-bearing <style> element.
      }
    }

    let el = document.getElementById(SB_STYLE_ID);
    if (!css) {
      if (el && el.textContent) el.textContent = '';
      lastSbCss = '';
      return;
    }
    if (!el) {
      el = document.createElement('style');
      el.id = SB_STYLE_ID;
      const nonce = getPageStyleNonce();
      if (nonce) el.nonce = nonce;
      (document.head || document.documentElement).appendChild(el);
    }
    if (el.textContent !== css) el.textContent = css;
    lastSbCss = css;
  }

  function clearSbOverlay() {
    setSbCss('');
  }

  function buildSbGradient(duration) {
    const segs = [];
    for (let i = 0; i < currentSegments.length; i++) {
      const seg = currentSegments[i];
      if (!seg || !Array.isArray(seg.segment) || seg.actionType === 'full') continue;
      const isPoi = seg.category === 'poi_highlight';
      if (!isPoi && !settings.sbCategories[seg.category]) continue;
      if (
        typeof seg.videoDuration === 'number' &&
        seg.videoDuration > 0 &&
        Math.abs(seg.videoDuration - duration) > 2
      ) {
        continue;
      }

      const start = Math.max(0, Math.min(duration, seg.segment[0]));
      const end = Math.max(start, Math.min(duration, seg.segment[1]));
      const a = (start / duration) * 100;
      const rawB = isPoi ? a + 0.5 : (end / duration) * 100;
      const b = Math.min(100, Math.max(a + 0.3, rawB));
      if (b <= a) continue;
      segs.push([a, b, CATEGORY_COLORS[seg.category] || '#00d400']);
    }
    if (!segs.length) return null;

    segs.sort((x, y) => x[0] - y[0]);
    const stops = [];
    let cur = 0;
    for (let i = 0; i < segs.length; i++) {
      const a0 = segs[i][0];
      const b = segs[i][1];
      const color = segs[i][2];
      const a = Math.max(cur, a0);
      if (b <= a) continue;
      if (a > cur) {
        stops.push('transparent ' + cur.toFixed(3) + '% ' + a.toFixed(3) + '%');
      }
      stops.push(color + ' ' + a.toFixed(3) + '% ' + b.toFixed(3) + '%');
      cur = b;
    }
    if (!stops.length) return null;
    if (cur < 100) {
      stops.push('transparent ' + cur.toFixed(3) + '% 100%');
    }
    return 'linear-gradient(to right,' + stops.join(',') + ')';
  }

  function ensureSbOverlay() {
    if (!settings.sponsorblock || !currentVideoId || !currentSegments.length || !isWatchPage()) {
      clearSbOverlay();
      return;
    }
    const video = attachedVideo;
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) {
      clearSbOverlay();
      return;
    }

    const player = document.querySelector('.html5-video-player');
    if (player?.classList.contains('ad-showing') || player?.classList.contains('ad-interrupting')) {
      clearSbOverlay();
      return;
    }

    const gradient = buildSbGradient(video.duration);
    if (!gradient) {
      clearSbOverlay();
      return;
    }
    const box =
      '{content:"";position:absolute;top:0;right:0;bottom:0;left:0;' +
      'pointer-events:none;background:' +
      gradient +
      ';opacity:0.82;border-radius:inherit;z-index:10;}';
    setSbCss(
      'ytlr-progress-bar:not([hybridnavfocusable="false"]) [idomkey="slider"]::after' +
        box +
        'ytlr-progress-bar:not([hybridnavfocusable="false"]) [idomkey="progress-bar"]' +
        ':not(:has([idomkey="progress-bar"])):not(:has([idomkey="slider"]))::after' +
        box
    );
  }

  function extractVideoId() {
    try {
      const player = document.querySelector('.html5-video-player');
      const playerVid = player?.getVideoData?.()?.video_id;
      if (typeof playerVid === 'string' && /^[a-zA-Z0-9_-]{11}$/.test(playerVid)) {
        return playerVid;
      }
    } catch (_) {}
    const hash = location.hash || '';
    const match =
      hash.match(/[?&]v=([a-zA-Z0-9_-]{11})/) ||
      hash.match(/\/shorts\/([a-zA-Z0-9_-]{11})/) ||
      location.search.match(/[?&]v=([a-zA-Z0-9_-]{11})/);
    return match ? match[1] : null;
  }

  function getEnabledCategories() {
    return Object.keys(settings.sbCategories).filter((k) => settings.sbCategories[k]);
  }

  window.__cobaltModReceiveSB = function (videoId, segments) {
    if (videoId !== currentVideoId) return;
    currentSegments = Array.isArray(segments) ? segments : [];
    ensureSbOverlay();
  };

  function requestSegmentsForCurrentVideo() {
    const vid = extractVideoId();
    if (vid === currentVideoId) return;
    currentVideoId = vid;
    currentSegments = [];
    recentSkips.clear();
    clearSbOverlay();

    if (!vid) {
      if (settings.autoFrameRate && lastAfrVideoId) {
        lastAfrVideoId = null;
        try {
          bridge()?.setFrameRate(0);
        } catch (_) {}
      }
      return;
    }

    if (!settings.sponsorblock) return;
    const cats = getEnabledCategories();
    if (!cats.length) return;

    const b = bridge();
    if (b && b.fetchSponsorBlock) {
      b.fetchSponsorBlock(vid, JSON.stringify(cats));
    }
  }

  function applyPlaybackSpeed(video) {
    if (!video) return;
    const target = Number(settings.playbackSpeed) || 1.0;
    if (Math.abs(video.playbackRate - target) > 0.01) {
      try {
        video.playbackRate = target;
      } catch (_) {}
    }
  }

  function maybeApplyAutoFrameRate() {
    if (!settings.autoFrameRate || !currentVideoId || currentVideoId === lastAfrVideoId) return;
    const player = document.querySelector('.html5-video-player');
    if (!player || typeof player.getStatsForNerds !== 'function') return;
    try {
      const stats = player.getStatsForNerds();
      const m = stats?.resolution?.match(/(\d+)x(\d+)@([\d.]+)/);
      if (m) {
        const fps = parseFloat(m[3]);
        if (fps > 0) {
          lastAfrVideoId = currentVideoId;
          bridge()?.setFrameRate(fps);
        }
      }
    } catch (_) {}
  }

  function onVideoTimeUpdate() {
    const video = attachedVideo;
    if (!video) return;
    // Never fight manual user seeks or paused playback
    if (video.paused || video.seeking) return;

    // Show a one-time "Up next" toast ~10s before the video ends if a queue exists
    if (
      videoQueue.length > 0 &&
      isWatchPage() &&
      Number.isFinite(video.duration) &&
      video.duration > 20 &&
      video.duration - video.currentTime <= 10 &&
      video.duration - video.currentTime > 1
    ) {
      const notifyKey = currentVideoId || location.hash;
      if (upNextNotifiedForId !== notifyKey) {
        const p = document.querySelector('.html5-video-player');
        if (!p?.classList.contains('ad-showing') && !p?.classList.contains('ad-interrupting')) {
          upNextNotifiedForId = notifyKey;
          showToast('Up next: ' + videoQueue[0].title);
        }
      }
    }

    if (!settings.sponsorblock || !currentSegments.length) return;

    const now = video.currentTime;
    const nowMs = Date.now();

    for (let i = 0; i < currentSegments.length; i++) {
      const seg = currentSegments[i];
      if (!seg || !Array.isArray(seg.segment)) continue;
      if (seg.actionType && seg.actionType !== 'skip') continue;
      if (!settings.sbCategories[seg.category]) continue;
      if (
        Number.isFinite(video.duration) &&
        video.duration > 0 &&
        typeof seg.videoDuration === 'number' &&
        seg.videoDuration > 0 &&
        Math.abs(seg.videoDuration - video.duration) > 2
      ) {
        continue;
      }

      const start = seg.segment[0];
      const end = seg.segment[1];
      if (end - start < 0.5) continue;

      if (now >= start && now < end - 0.35) {
        const lastSkip = recentSkips.get(seg.UUID) || 0;
        if (nowMs - lastSkip < 3000) continue; // Prevent skip loops if user seeks back
        recentSkips.set(seg.UUID, nowMs);

        const target =
          Number.isFinite(video.duration) && video.duration - end < 0.5
            ? Math.max(0, video.duration - 0.5)
            : end;
        video.currentTime = target;
        if (settings.sbToasts) {
          showToast('Skipped ' + (CATEGORY_LABELS[seg.category] || seg.category));
        }
        break;
      }
    }
  }

  function onVideoPlaying() {
    requestSegmentsForCurrentVideo();
    applyPlaybackSpeed(attachedVideo);
    maybeApplyAutoFrameRate();
    ensureSbOverlay();
  }

  function onVideoDurationChange() {
    ensureSbOverlay();
  }

  // ---------------------------------------------------------------------------
  // 4b. Lightweight Video Queue ({ videoId, title } only; zero _yttv internals)
  // ---------------------------------------------------------------------------
  const MAX_QUEUE_SIZE = 50;
  const QUEUE_STORAGE_KEY = 'cobalt_mod_queue';
  const THUMB_VID_RE = /\/vi(?:_webp)?\/([a-zA-Z0-9_-]{11})\//;
  let queueAdvancing = false;
  let upNextNotifiedForId = null;

  function loadQueue() {
    try {
      const raw = localStorage.getItem(QUEUE_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter(
          (item) =>
            item &&
            typeof item.videoId === 'string' &&
            /^[a-zA-Z0-9_-]{11}$/.test(item.videoId) &&
            typeof item.title === 'string'
        )
        .slice(0, MAX_QUEUE_SIZE);
    } catch (_) {
      return [];
    }
  }

  function saveQueue() {
    try {
      localStorage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(videoQueue));
    } catch (_) {}
  }

  const videoQueue = loadQueue();

  function isWatchPage() {
    const hash = location.hash || '';
    return /^#?\/watch\b/i.test(hash) || /^\/watch\b/i.test(location.pathname || '');
  }

  // Returns the single unique 11-char videoId in `root`, `null` if none, or `false` if ambiguous (2+).
  function uniqueVideoIdIn(root) {
    if (!root) return null;
    const ids = new Set();
    const addMatch = (str, re) => {
      if (!str) return;
      const m = str.match(re);
      if (m) ids.add(m[1]);
    };
    const imgs = root.querySelectorAll ? root.querySelectorAll('img[src]') : [];
    for (let i = 0; i < imgs.length && ids.size < 2; i++) {
      addMatch(imgs[i].src, THUMB_VID_RE);
    }
    if (ids.size < 2) {
      const styled = root.querySelectorAll ? root.querySelectorAll('[style*="ytimg.com"]') : [];
      for (let i = 0; i < styled.length && ids.size < 2; i++) {
        addMatch(styled[i].getAttribute('style'), THUMB_VID_RE);
      }
    }
    if (ids.size < 2) {
      const links = root.querySelectorAll ? root.querySelectorAll('a[href*="v="]') : [];
      for (let i = 0; i < links.length && ids.size < 2; i++) {
        addMatch(links[i].getAttribute('href'), /[?&]v=([a-zA-Z0-9_-]{11})/);
      }
    }
    if (ids.size < 2) {
      try {
        addMatch(getComputedStyle(root).backgroundImage, THUMB_VID_RE);
      } catch (_) {}
    }
    if (ids.size > 1) return false;
    return ids.size === 1 ? ids.values().next().value : null;
  }

  function extractTitleFromNode(root, fallbackId) {
    let raw = root.getAttribute?.('aria-label') || '';
    if (!raw && root.querySelector) {
      const titleNode = root.querySelector('[class*="title" i], h1, h2, h3');
      raw = titleNode?.textContent || '';
    }
    if (!raw) {
      const text = (root.innerText || root.textContent || '').trim();
      raw = text.split('\n').map((s) => s.trim()).find(Boolean) || '';
    }
    raw = raw.replace(/\s+/g, ' ').trim();
    if (!raw) return fallbackId;
    return raw.length > 48 ? raw.slice(0, 45) + '...' : raw;
  }

  function extractFocusedTile() {
    // Prefer YouTube TV's explicit focused tile before falling back to activeElement
    const focusedTile = document.querySelector(
      'ytlr-tile-renderer[focused], ytlr-lockup-view-model[focused], .ytlr-tile-renderer--focused'
    );
    let el =
      focusedTile ||
      (document.activeElement && document.activeElement !== document.body
        ? document.activeElement
        : null);
    for (let depth = 0; el && el !== document.body && depth < 6; depth++) {
      const res = uniqueVideoIdIn(el);
      if (res === false) break; // Reached a multi-tile container (shelf/grid); stop climbing
      if (res) {
        return { videoId: res, title: extractTitleFromNode(el, res) };
      }
      el = el.parentElement;
    }
    return null;
  }

  function addFocusedToQueue() {
    const item = extractFocusedTile();
    if (!item) {
      showToast('Focus a video tile to queue');
      return;
    }
    if (videoQueue.some((v) => v.videoId === item.videoId)) {
      showToast('Already in queue: ' + item.title);
      return;
    }
    if (videoQueue.length >= MAX_QUEUE_SIZE) {
      showToast('Queue full (' + MAX_QUEUE_SIZE + ')');
      return;
    }
    videoQueue.push(item);
    saveQueue();
    showToast('Queued (#' + videoQueue.length + '): ' + item.title);
  }

  function playNextInQueue() {
    if (!videoQueue.length || queueAdvancing) return false;
    while (videoQueue.length && videoQueue[0].videoId === currentVideoId) {
      videoQueue.shift();
    }
    if (!videoQueue.length) {
      saveQueue();
      return false;
    }
    queueAdvancing = true;
    setTimeout(() => {
      queueAdvancing = false;
    }, 2000);
    const next = videoQueue.shift();
    saveQueue();
    upNextNotifiedForId = null;
    showToast('Up next: ' + next.title);
    setTimeout(() => {
      location.hash = '#/watch?v=' + next.videoId;
    }, 300);
    return true;
  }

  function onVideoEnded() {
    if (!videoQueue.length || !isWatchPage()) return;
    const p = document.querySelector('.html5-video-player');
    if (p?.classList.contains('ad-showing') || p?.classList.contains('ad-interrupting')) return;
    playNextInQueue();
  }

  function detachVideo() {
    if (!attachedVideo) return;
    attachedVideo.removeEventListener('timeupdate', onVideoTimeUpdate);
    attachedVideo.removeEventListener('playing', onVideoPlaying);
    attachedVideo.removeEventListener('loadedmetadata', onVideoPlaying);
    attachedVideo.removeEventListener('durationchange', onVideoDurationChange);
    attachedVideo.removeEventListener('ended', onVideoEnded);
    attachedVideo = null;
  }

  function ensureVideoAttached() {
    if (attachedVideo && !attachedVideo.isConnected) {
      detachVideo();
    }
    const video = document.querySelector('video');
    if (video && video !== attachedVideo) {
      detachVideo();
      attachedVideo = video;
      attachedVideo.addEventListener('timeupdate', onVideoTimeUpdate);
      attachedVideo.addEventListener('playing', onVideoPlaying);
      attachedVideo.addEventListener('loadedmetadata', onVideoPlaying);
      attachedVideo.addEventListener('durationchange', onVideoDurationChange);
      attachedVideo.addEventListener('ended', onVideoEnded);
    }
  }

  window.addEventListener('hashchange', () => {
    requestSegmentsForCurrentVideo();
    ensureVideoAttached();
  });

  // ---------------------------------------------------------------------------
  // 5. Lightweight D-Pad Settings Overlay (Trusted Types safe; Menu/Green/Long Back)
  // ---------------------------------------------------------------------------
  const SPEEDS = [1.0, 1.25, 1.5, 1.75, 2.0];
  let menuOpen = false;
  let menuEl = null;
  let menuIdx = 0;
  let reloadPending = false;

  function isBackKey(code) {
    return code === 27 || code === 8 || code === 461 || code === 4;
  }

  function getMenuItems() {
    const items = [];

    if (videoQueue.length > 0) {
      items.push({
        label: 'Play Next in Queue (' + videoQueue.length + ')',
        value: () => 'PLAY',
        action: () => {
          closeMenu();
          playNextInQueue();
        },
      });
      for (let q = 0; q < videoQueue.length; q++) {
        const entry = videoQueue[q];
        const vid = entry.videoId;
        items.push({
          label: '#' + (q + 1) + ': ' + entry.title,
          value: () => (videoQueue.length > 1 ? '< > MOVE · REMOVE' : 'REMOVE'),
          onLeft: () => {
            const idx = videoQueue.findIndex((v) => v.videoId === vid);
            if (idx > 0) {
              const tmp = videoQueue[idx - 1];
              videoQueue[idx - 1] = videoQueue[idx];
              videoQueue[idx] = tmp;
              saveQueue();
              menuIdx = Math.max(1, menuIdx - 1);
            }
          },
          onRight: () => {
            const idx = videoQueue.findIndex((v) => v.videoId === vid);
            if (idx !== -1 && idx < videoQueue.length - 1) {
              const tmp = videoQueue[idx + 1];
              videoQueue[idx + 1] = videoQueue[idx];
              videoQueue[idx] = tmp;
              saveQueue();
              menuIdx = Math.min(videoQueue.length, menuIdx + 1);
            }
          },
          action: () => {
            const idx = videoQueue.findIndex((v) => v.videoId === vid);
            if (idx !== -1) {
              videoQueue.splice(idx, 1);
              saveQueue();
            }
            menuIdx = videoQueue.length ? Math.min(menuIdx, videoQueue.length) : 0;
          },
        });
      }
      items.push({
        label: 'Clear Queue (' + videoQueue.length + ')',
        value: () => 'CLEAR',
        action: () => {
          videoQueue.length = 0;
          saveQueue();
          menuIdx = 0;
          showToast('Queue cleared');
        },
      });
    }

    items.push(
      {
        label: 'AdBlock',
        value: () => (settings.adblock ? 'ON' : 'OFF'),
        action: () => {
          settings.adblock = !settings.adblock;
        },
      },
      {
        label: 'SponsorBlock',
        value: () => (settings.sponsorblock ? 'ON' : 'OFF'),
        action: () => {
          settings.sponsorblock = !settings.sponsorblock;
          if (settings.sponsorblock) {
            currentVideoId = null;
            requestSegmentsForCurrentVideo();
          } else {
            clearSbOverlay();
          }
        },
      },
      {
        label: 'SponsorBlock Toasts',
        value: () => (settings.sbToasts ? 'ON' : 'OFF'),
        action: () => {
          settings.sbToasts = !settings.sbToasts;
        },
      },
      {
        label: 'Playback Speed',
        value: () => settings.playbackSpeed + 'x',
        action: () => {
          const i = SPEEDS.indexOf(settings.playbackSpeed);
          settings.playbackSpeed = SPEEDS[(i + 1) % SPEEDS.length];
          applyPlaybackSpeed(attachedVideo);
        },
      },
      {
        label: 'Disable AV1 (Use VP9)',
        value: () => (settings.disableAv1 ? 'ON' : 'OFF'),
        action: () => {
          if (reloadPending) return;
          reloadPending = true;
          settings.disableAv1 = !settings.disableAv1;
          saveSettings();
          showToast('Reloading to apply codec setting...');
          setTimeout(() => location.reload(), 300);
        },
      },
      {
        label: 'Hide Shorts',
        value: () => (settings.hideShorts ? 'ON' : 'OFF'),
        action: () => {
          settings.hideShorts = !settings.hideShorts;
        },
      },
      {
        label: 'Auto Frame Rate',
        value: () => (settings.autoFrameRate ? 'ON' : 'OFF'),
        action: () => {
          settings.autoFrameRate = !settings.autoFrameRate;
          if (!settings.autoFrameRate) {
            try {
              bridge()?.setFrameRate(0);
            } catch (_) {}
          }
        },
      }
    );

    ['sponsor', 'selfpromo', 'intro', 'outro', 'interaction', 'filler'].forEach((cat) => {
      items.push({
        label: 'Skip ' + CATEGORY_LABELS[cat],
        value: () => (settings.sbCategories[cat] ? 'ON' : 'OFF'),
        action: () => {
          settings.sbCategories[cat] = !settings.sbCategories[cat];
          currentVideoId = null;
          requestSegmentsForCurrentVideo();
        },
      });
    });

    if (videoQueue.length === 0) {
      items.push({
        label: 'Queue (Yellow button on tile)',
        value: () => 'EMPTY',
        action: () => {},
      });
    }

    return items;
  }

  function renderMenu() {
    if (!menuEl) return;
    const items = getMenuItems();
    menuIdx = Math.max(0, Math.min(menuIdx, items.length - 1));
    let appInfo = '';
    try {
      const info = JSON.parse(bridge()?.getAppInfoJson() || '{}');
      if (info.version) appInfo = 'v' + info.version + (info.abi ? ' (' + info.abi + ')' : '');
    } catch (_) {}

    // Use pure DOM APIs (Trusted Types safe under YouTube's CSP)
    menuEl.textContent = '';

    const titleEl = document.createElement('div');
    titleEl.style.cssText = 'font-size:26px;font-weight:600;margin-bottom:6px;';
    titleEl.textContent = 'Settings';
    menuEl.appendChild(titleEl);

    const subEl = document.createElement('div');
    subEl.style.cssText = 'font-size:14px;color:#aaa;margin-bottom:18px;';
    subEl.textContent =
      'D-Pad Up/Down · OK to toggle · Back to close' + (appInfo ? ' · ' + appInfo : '');
    menuEl.appendChild(subEl);

    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      const focused = idx === menuIdx;
      const row = document.createElement('div');
      row.style.cssText =
        'display:flex;justify-content:space-between;align-items:center;' +
        'padding:10px 16px;margin:4px 0;border-radius:8px;font-size:20px;' +
        'background:' + (focused ? '#ffffff' : 'rgba(255,255,255,0.06)') + ';' +
        'color:' + (focused ? '#0f0f0f' : '#f1f1f1') + ';';

      const labelSpan = document.createElement('span');
      labelSpan.textContent = item.label;
      const valSpan = document.createElement('span');
      valSpan.style.fontWeight = '600';
      valSpan.textContent = item.value();

      row.appendChild(labelSpan);
      row.appendChild(valSpan);
      menuEl.appendChild(row);
      if (focused && typeof row.scrollIntoView === 'function') {
        row.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function openMenu() {
    if (menuOpen || !document.body) return;
    menuOpen = true;
    menuIdx = 0;
    menuEl = document.createElement('div');
    menuEl.style.cssText =
      'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:2147483647;' +
      'width:520px;max-height:82vh;overflow-y:auto;padding:24px 28px;border-radius:14px;' +
      'background:rgba(15,15,15,0.96);color:#fff;font-family:Roboto,sans-serif;' +
      'box-shadow:0 20px 60px rgba(0,0,0,0.75);border:1px solid rgba(255,255,255,0.16);';
    document.body.appendChild(menuEl);
    renderMenu();
  }

  function closeMenu() {
    menuOpen = false;
    if (menuEl) {
      menuEl.remove();
      menuEl = null;
    }
  }

  let backDownTimer = null;
  let backLongPressed = false;
  let swallowKeyUpCode = 0;

  function isQueueKey(e) {
    // Yellow button (405 / ColorF2Yellow) — does not conflict with Play/Pause or keyboard typing
    return e.keyCode === 405 || e.key === 'ColorF2Yellow';
  }

  window.addEventListener(
    'keydown',
    (e) => {
      const code = e.keyCode;

      // Ignore repeated Back keydowns while the user is still holding Back after opening the menu
      if (backLongPressed && isBackKey(code)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }

      // Swallow auto-repeats of a key whose keyup should not leak to YouTube (Back/OK/Yellow),
      // and clear a stale flag (lost keyup) on a fresh non-repeat press so it isn't eaten.
      if (swallowKeyUpCode && code === swallowKeyUpCode) {
        if (e.repeat) {
          e.preventDefault();
          e.stopImmediatePropagation();
          return;
        }
        swallowKeyUpCode = 0;
      }

      if (menuOpen) {
        e.preventDefault();
        e.stopImmediatePropagation();
        const items = getMenuItems();
        if (code === 38) {
          menuIdx = (menuIdx - 1 + items.length) % items.length;
          renderMenu();
        } else if (code === 40) {
          menuIdx = (menuIdx + 1) % items.length;
          renderMenu();
        } else if (code === 37 && items[menuIdx].onLeft) {
          items[menuIdx].onLeft();
          renderMenu();
        } else if (code === 39 && items[menuIdx].onRight) {
          items[menuIdx].onRight();
          renderMenu();
        } else if (code === 13 || code === 23) {
          items[menuIdx].action();
          saveSettings();
          if (menuOpen) {
            renderMenu();
          } else {
            // Action closed the menu (e.g., Play Next); swallow matching OK keyup
            swallowKeyUpCode = code;
          }
        } else if (isBackKey(code)) {
          closeMenu();
          // Don't let the matching keyup leak to YouTube and navigate back
          swallowKeyUpCode = code;
        }
        return;
      }

      // Open settings via Green button (404) or Menu key (82)
      if (code === 404 || code === 82) {
        e.preventDefault();
        e.stopImmediatePropagation();
        openMenu();
        return;
      }

      // Yellow button: queue focused tile while browsing, or jump to next queued video while watching
      if (isQueueKey(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) {
          swallowKeyUpCode = code;
          if (isWatchPage()) {
            if (!videoQueue.length) {
              showToast('Queue is empty');
            } else if (!playNextInQueue() && !queueAdvancing) {
              showToast('Queue is empty');
            }
          } else {
            addFocusedToQueue();
          }
        }
        return;
      }

      // Long-press Back (~700ms) opens settings
      if (isBackKey(code) && !e.repeat && !backDownTimer) {
        backLongPressed = false;
        backDownTimer = setTimeout(() => {
          backLongPressed = true;
          backDownTimer = null;
          openMenu();
        }, 700);
      }
    },
    true
  );

  window.addEventListener(
    'keyup',
    (e) => {
      const code = e.keyCode;
      if (isBackKey(code)) {
        if (backDownTimer) {
          clearTimeout(backDownTimer);
          backDownTimer = null;
        }
        if (backLongPressed) {
          backLongPressed = false;
          e.preventDefault();
          e.stopImmediatePropagation();
          return;
        }
      }
      if (swallowKeyUpCode && code === swallowKeyUpCode) {
        swallowKeyUpCode = 0;
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (menuOpen) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    },
    true
  );

  // Periodic lightweight attach check (only finds <video> element once per SPA view)
  function boot() {
    ensureVideoAttached();
    requestSegmentsForCurrentVideo();
    setInterval(ensureVideoAttached, 2000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
