// ==UserScript==
// @name         mpv browser button
// @name:ru      Кнопка «mpv» на видео
// @namespace    https://github.com/VasiliskBRO/mpv-browser-button
// @version      1.17
// @description  Button on any video: opens it in mpv from the same moment and pauses it in the browser.
// @description:ru При наведении на видео появляется кнопка: открывает ролик в mpv с того же места, а в браузере ставит на паузу.
// @homepageURL  https://github.com/VasiliskBRO/mpv-browser-button
// @downloadURL  https://raw.githubusercontent.com/VasiliskBRO/mpv-browser-button/master/mpv-button.user.js
// @updateURL    https://raw.githubusercontent.com/VasiliskBRO/mpv-browser-button/master/mpv-button.user.js
// @match        *://*/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @inject-into  content
// @run-at       document-idle
// ==/UserScript==

(() => {
  "use strict";

  // Ссылки mpvpip:// ловит mpvpip.ps1 (его ставит install.ps1).
  const SCHEME = "mpvpip://play";
  const MIN_W = 200;
  const MIN_H = 110;
  const HIDE_AFTER_MS = 2200;

  // Где стоит кнопка — меняется в меню Violentmonkey и переживает обновления скрипта.
  const POSITIONS = { center: "сверху по центру", right: "сверху справа", left: "сверху слева" };
  let position = GM_getValue("position", "center");
  if (!(position in POSITIONS)) position = "center";
  if (window === top) {
    GM_registerMenuCommand(`Кнопка mpv: ${POSITIONS[position]} (сменить)`, () => {
      const keys = Object.keys(POSITIONS);
      GM_setValue("position", keys[(keys.indexOf(position) + 1) % keys.length]);
      location.reload();
    });
  }

  let target = null;
  let hideTimer = 0;
  let framePending = false;
  let lastX = -1;
  let lastY = -1;

  // Кнопка живёт в shadow DOM, чтобы стили сайта её не ломали.
  const host = document.createElement("div");
  host.style.cssText = "all:initial;position:fixed;top:0;left:0;z-index:2147483647;pointer-events:none;";
  const root = host.attachShadow({ mode: "closed" });

  const style = document.createElement("style");
  style.textContent = `
    button {
      position: fixed;
      display: flex; align-items: center; gap: 6px;
      height: 32px; padding: 0 12px 0 8px;
      border: 1px solid rgba(255,255,255,.18); border-radius: 16px;
      background: rgba(18,18,24,.72);
      backdrop-filter: blur(8px);
      color: #fff; font: 600 13px/1 "Segoe UI", system-ui, sans-serif; letter-spacing: .02em;
      cursor: pointer; pointer-events: auto;
      opacity: 0; transform: translateY(-4px);
      transition: opacity .15s, transform .15s, background .15s;
      box-shadow: 0 2px 10px rgba(0,0,0,.35);
    }
    button.show { opacity: 1; transform: none; }
    button:hover { background: rgba(126,58,180,.92); }
    button:active { transform: scale(.96); }
    svg { width: 18px; height: 18px; flex: none; }
  `;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.title = "Открыть в mpv (с этого места)";
  btn.hidden = true;

  // Значок: кольцо с треугольником «play», как у mpv. Без innerHTML — YouTube его запрещает.
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  const ring = document.createElementNS(NS, "circle");
  ring.setAttribute("cx", "12");
  ring.setAttribute("cy", "12");
  ring.setAttribute("r", "10");
  ring.setAttribute("fill", "none");
  ring.setAttribute("stroke", "currentColor");
  ring.setAttribute("stroke-width", "2");
  const play = document.createElementNS(NS, "path");
  play.setAttribute("d", "M10 7.5v9l7-4.5z");
  play.setAttribute("fill", "currentColor");
  svg.append(ring, play);
  btn.append(svg, document.createTextNode("mpv"));
  root.append(style, btn);

  function mount() {
    const parent = document.fullscreenElement || document.documentElement;
    if (host.parentNode !== parent) parent.append(host);
  }

  function videoAt(x, y) {
    let best = null;
    let bestArea = 0;
    for (const v of document.querySelectorAll("video")) {
      const r = v.getBoundingClientRect();
      if (r.width < MIN_W || r.height < MIN_H) continue;
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
      const area = r.width * r.height;
      if (area > bestArea) {
        best = v;
        bestArea = area;
      }
    }
    return best;
  }

  function place() {
    if (!target || !target.isConnected) return hide();
    const r = target.getBoundingClientRect();
    const w = btn.offsetWidth || 74;
    // Считаем от видимой части видео, если страница прокручена.
    const left = Math.max(r.left, 0);
    const right = Math.min(r.right, innerWidth);
    const x = { center: (left + right - w) / 2, right: right - w - 12, left: left + 12 }[position];
    btn.style.top = `${Math.max(r.top, 0) + 12}px`;
    btn.style.left = `${Math.round(x)}px`;
  }

  // Плеер в чужом окошке (Kodik и т.п.) не знает названия серии — спрашиваем у страницы-хозяйки.
  // Строки, а не объекты: так сообщения без проблем проходят между скриптом и страницей.
  let parentTitle = "";
  addEventListener("message", (e) => {
    if (typeof e.data !== "string") return;
    if (e.data === "mpvpip-ask") {
      const isChild = [...Array(frames.length).keys()].some((i) => frames[i] === e.source);
      if (isChild) e.source.postMessage(`mpvpip-title:${document.title}`, "*");
    } else if (e.data.startsWith("mpvpip-title:") && e.source === parent) {
      parentTitle = e.data.slice("mpvpip-title:".length);
    }
  });

  function show(v) {
    if (window !== top && !target) parent.postMessage("mpvpip-ask", "*");
    target = v;
    mount();
    btn.hidden = false;
    place();
    requestAnimationFrame(() => btn.classList.add("show"));
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hide, HIDE_AFTER_MS);
  }

  function hide() {
    clearTimeout(hideTimer);
    btn.classList.remove("show");
    target = null;
    setTimeout(() => {
      if (!target) btn.hidden = true;
    }, 160);
  }

  function onMove(e) {
    lastX = e.clientX;
    lastY = e.clientY;
    if (framePending) return;
    framePending = true;
    requestAnimationFrame(() => {
      framePending = false;
      const v = videoAt(lastX, lastY);
      if (v) show(v);
      else if (target) hide();
    });
  }

  // Сайты, которые mpv понимает по адресу страницы (yt-dlp или streamlink — там выйдет лучше качество).
  const YTDL_HOSTS = /(^|\.)(youtube\.com|youtu\.be|twitch\.tv|kick\.com|goodgame\.ru|vk\.com|vkvideo\.ru|rutube\.ru|vimeo\.com|dailymotion\.com|ok\.ru|bilibili\.com|tiktok\.com|x\.com|twitter\.com|reddit\.com)$/;
  // Сайты только с прямыми эфирами, где плеер всё равно показывает конечную длину.
  const LIVE_HOSTS = /(^|\.)goodgame\.ru$/;

  // Прямая ссылка на то, что плеер реально играет: файл или список кусков HLS/DASH.
  function streamUrl(v) {
    const src = v.currentSrc || v.src || "";
    if (/^https?:/.test(src)) return src;
    const manifests = performance
      .getEntriesByType("resource")
      .map((e) => e.name)
      .filter((n) => /\.(m3u8|mpd)(\?|$)|manifest\.m3u8/i.test(n));
    return manifests.length ? manifests[manifests.length - 1] : "";
  }

  // Очередь или плейлист YouTube из боковой панели: номера роликов от текущего до конца.
  // Очередь живёт только в браузере, yt-dlp её не видит — поэтому передаём номера сами.
  function youtubeQueue() {
    if (!/(^|\.)youtube\.com$/.test(location.hostname)) return [];
    const current = new URLSearchParams(location.search).get("v");
    const ids = [];
    for (const a of document.querySelectorAll("ytd-watch-flexy ytd-playlist-panel-video-renderer a#wc-endpoint")) {
      const id = new URL(a.href, location.href).searchParams.get("v");
      if (/^[\w-]{11}$/.test(id || "") && !ids.includes(id)) ids.push(id);
    }
    const from = ids.indexOf(current);
    return from < 0 ? [] : ids.slice(from, from + 500);
  }

  // Свой плеер AnimeLIB (не Kodik): прямые mp4, но играет с 360p.
  // Через API сайта берём все серии той же озвучки в лучшем качестве и список остальных качеств —
  // переключает их меню «Качество» в Prism (Alt+Q).
  // Плеер виден только с входом — токен берём там же, где сайт.
  const ANIMELIB_VIDEO = /\/uploads\/converted_videos\/anime\/[^?#]*\/players\/(\d+)\/[^/?#]+\.mp4/;

  // В Firefox обычный fetch из скрипта идёт не от имени страницы, и сайт может отказать.
  // Тогда повторяем через content.fetch — запрос «как у самой страницы».
  async function pageFetch(url, headers) {
    let error;
    try {
      const r = await fetch(url, { headers });
      if (r.ok) return await r.text();
      error = `fetch ${r.status}`;
    } catch (e) {
      error = `fetch ${e}`;
    }
    if (typeof content !== "undefined" && content.fetch) {
      const init = typeof cloneInto === "function" ? cloneInto({ headers }, content) : { headers };
      const r = await content.fetch(url, init);
      if (r.ok) return await r.text();
      error += `, content.fetch ${r.status}`;
    }
    throw new Error(error);
  }

  async function animelibApi(api, path) {
    const headers = { "Site-Id": "5" };
    try {
      const token = JSON.parse(localStorage.getItem("auth") || "{}").token?.access_token;
      if (token) headers.Authorization = `Bearer ${token}`;
    } catch {}
    return JSON.parse(await pageFetch(api + path, headers)).data;
  }

  // Почему не вышло — в консоль (F12), чтобы было что прислать.
  const giveUp = (why) => (console.warn("mpv button: AnimeLIB —", why), null);

  async function animelibQueue(src) {
    const m = src.match(ANIMELIB_VIDEO);
    const slug = location.pathname.match(/\/anime\/([^/]+)\/watch/)?.[1];
    if (!m || !slug) return giveUp(`не узнал видео или адрес: ${src} ${location.pathname}`);
    // Адрес API подсматриваем у самой страницы (у зеркал он может отличаться).
    const seen = performance.getEntriesByType("resource").map((e) => e.name).find((n) => /\/api\/episodes\b/.test(n));
    const api = seen ? seen.slice(0, seen.indexOf("/api/")) : "https://hapi.hentaicdn.org";
    const server = src.slice(0, src.indexOf("/uploads/converted_videos/"));
    const pick = (p) => {
      const all = [...(p?.video?.quality || [])].sort((a, b) => b.quality - a.quality);
      return all.length ? { url: server + all[0].href, variants: all.map((x) => x.quality).join("/") } : null;
    };

    const episodes = await animelibApi(api, `/api/episodes?anime_id=${encodeURIComponent(slug)}`);
    const id = Number(new URLSearchParams(location.search).get("episode"));
    const at = episodes.findIndex((e) => e.id === id);
    if (at < 0) return giveUp(`серии ${id} нет в списке из ${episodes.length}`);
    // Окно вокруг текущей серии: не больше 24 назад и 48 вперёд — иначе слишком длинная команда для mpv.
    const first = Math.max(0, at - 24);
    const list = episodes.slice(first, at + 49);
    // Запросы пачками по 12, чтобы не завалить сайт.
    const details = [];
    for (let i = 0; i < list.length; i += 12) {
      const part = list.slice(i, i + 12).map((e) => animelibApi(api, `/api/episodes/${e.id}`).catch(() => null));
      details.push(...(await Promise.all(part)));
    }

    const own = (d) => (d?.players || []).filter((p) => p.player === "Animelib" && p.video);
    const cur = at - first;
    const current = own(details[cur]).find((p) => String(p.video.id) === m[1]);
    if (!current) return giveUp(`видео ${m[1]} не найдено у серии (ответ: ${details[cur] ? "есть" : "нет"})`);
    const team = current.team?.id;
    const name = document.title.match(/^Аниме (.+?) смотреть онлайн/)?.[1] || document.title;
    const item = (i) => {
      const players = own(details[i]);
      const selected = i === cur ? current : players.find((x) => x.team?.id === team &&
        x.translation_type?.id === current.translation_type?.id) || players[0];
      const best = pick(selected);
      if (!best) return null;
      const versions = players.flatMap((p) => {
        const media = pick(p);
        if (!media) return [];
        const subs = (p.subtitles || []).filter((s) => /^https?:\/\//i.test(s?.src));
        const sub = (subs.find((s) => s.format === "ass") || subs.find((s) => s.format === "vtt"))?.src;
        return [{...media, key: `${p.team?.id ?? p.id}:${p.translation_type?.id}`,
          title: p.team?.name || p.translation_type?.label || "AnimeLib",
          kind: p.translation_type?.label || "", sub}];
      });
      const {number, season} = list[i];
      return { ...best, versions, number, season:season?.number ?? (typeof season === "object" ? undefined : season),
        title: `${name} — серия ${number}` };
    };
    // Серии подряд в обе стороны, пока у них есть эта озвучка.
    const items = [item(cur)];
    if (!items[0]) return giveUp("у серии нет ни одного качества");
    let pos = 0;
    for (let i = cur - 1; i >= 0; i--) {
      const it = item(i);
      if (!it) break;
      items.unshift(it);
      pos++;
    }
    for (let i = cur + 1; i < list.length; i++) {
      const it = item(i);
      if (!it) break;
      items.push(it);
    }
    // Keep the selected episode inside both the handler's 100-item limit
    // and Windows' URI budget, including the repeated queue parameters.
    const cost = it => new URLSearchParams({q:it.url,qt:it.title,qv:it.variants}).toString().length+1;
    let length = items.reduce((sum,it)=>sum+cost(it),0);
    while (items.length>1 && (items.length>100 || length>22000)) {
      if (pos>items.length-1-pos) { length-=cost(items.shift()); pos--; }
      else length-=cost(items.pop());
    }
    const subs = (current.subtitles || []).filter((s) => /^https?:\/\//i.test(s?.src));
    const sub = (subs.find((s) => s.format === "ass") || subs.find((s) => s.format === "vtt"))?.src;
    return { items, pos, sub };
  }

  // Keep mpvpip:// below Windows' command-line limit. Long seasons travel as
  // a browser download; the handler only accepts our random basename.
  async function attachCatalog(params, items) {
    const json = JSON.stringify(items.map(({url, versions, season, number, series, at}) =>
      ({url, versions, season, number, series, at})));
    const gz = new Blob([json]).stream().pipeThrough(new CompressionStream("gzip"));
    const bytes = new Uint8Array(await new Response(gz).arrayBuffer());
    const packed = btoa(Array.from(bytes, (n) => String.fromCharCode(n)).join(""))
      .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    if (params.toString().length + packed.length < 28500) {
      params.set("catalog", packed);
    } else {
      const id = crypto.randomUUID();
      const a = document.createElement("a");
      a.download = `prism-animelib-${id}.json`;
      a.href = URL.createObjectURL(new Blob([json], {type: "application/json"}));
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      params.set("catalogId", id);
    }
  }

  // Берём дорожку именно этого видео, а не последнюю загрузку вкладки:
  // после смены серии там могут оставаться субтитры предыдущей.
  function subtitleUrl(video) {
    const tracks = [...video.querySelectorAll("track[src]")].filter(
      (t) => ["subtitles", "captions"].includes(t.kind) && /^https?:\/\//i.test(t.src)
    );
    const chosen = tracks.find((t) => t.track?.mode === "showing") ||
      (tracks.length === 1 ? tracks[0] : null);
    return chosen?.src || "";
  }

  const kodikHost = /(^|\.)kodik(?:player|film|play|cdn)?\.(?:com|info|cc|biz|net|tv)$/i;
  const kodikManifest = /\/\d{3,4}\.mp4:hls:manifest\.m3u8(?:\?|$)/i;
  const episodePath = /^\/(?:seria|video)\/\d+\/[\w-]+\/\d+p\/?$/;
  const seasonPath = /^\/season\/\d+\/[\w-]+\/\d+p\/?$/;
  function releasePath(u) {
    if (episodePath.test(u.pathname)) return u.pathname;
    const ep = u.searchParams.get("episode");
    if (seasonPath.test(u.pathname) && /^\d+(?:\.\d+)?$/.test(ep || "")) {
      return `${u.pathname}?translations=false&only_episode=true&only_season=true&episode=${ep}`;
    }
    return null;
  }

  async function yummyRows(frame, origin) {
    const current = releasePath(new URL(frame.src));
    if (!current) return [];
    const endpoint = performance.getEntriesByType("resource").reverse().find(r => {
      const u = new URL(r.name);
      return u.origin === location.origin && /^\/api\/anime\/\d+\/videos$/.test(u.pathname);
    });
    if (!endpoint) return [];
    const data = JSON.parse(await pageFetch(endpoint.name, {})).response;
    const candidates = [];
    for (const video of data || []) {
      if (!/kodik/i.test(video.data?.player) || !video.iframe_url) continue;
      const u = new URL(video.iframe_url, location.href);
      const path = releasePath(u);
      if (u.origin !== origin || !path) continue;
      const name = video.data.dubbing || "Kodik";
      candidates.push({path, number:String(video.number), title:name.replace(/^Озвучка\s+/i,""),
        kind:/субтитр|subtitles/i.test(name) ? "Субтитры" : "Озвучка"});
    }
    const selected = candidates.find(row => row.path === current);
    return selected ? candidates : [];
  }
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

  // Only accept links to individual releases hosted by the requesting frame.
  function kodikLinks(doc, origin) {
    const links = [];
    for (const el of doc.querySelectorAll("option[value], [data-kodik], [data-player-url], [data-link], a[href*='kodik']")) {
      const raw = el.dataset.kodik || el.dataset.playerUrl || el.dataset.link || el.value || el.href;
      if (!raw) continue;
      try {
        const u = new URL(raw, origin);
        const title = (el.dataset.title || el.textContent || "").trim();
        if (u.origin === origin && episodePath.test(u.pathname) && title && title.length < 100 &&
            el.closest('[class*="translat"],[class*="voice"],[class*="dub"],[data-kodik]')) {
          links.push({path:u.pathname, title, kind:"Kodik"});
        }
      } catch {}
    }
    return links;
  }

  const episodeFetchers = new WeakMap();
  function goRows(doc, origin, number) {
    const rows = [];
    for (const el of doc.querySelectorAll('[data-provider-slug="kodik"][data-player]')) {
      const u = new URL(el.dataset.player, location.href);
      if (u.origin !== origin || !releasePath(u)) continue;
      const title = el.dataset.translationTitle;
      rows.push({path:releasePath(u), title, number, kind:/субтитр/i.test(title) ? "Субтитры" : "Озвучка"});
    }
    return rows;
  }

  addEventListener("message", async e => {
    if (typeof e.data !== "string" || !e.source) return;
    const fetchOne = /^prism-kodik-episode:(\d+)$/.exec(e.data);
    if (!fetchOne && e.data !== "prism-kodik-list") return;
    const origin = new URL(e.origin === "null" ? "https://invalid.local" : e.origin);
    const frame = [...document.querySelectorAll("iframe")].find(f => f.contentWindow === e.source);
    if (!kodikHost.test(origin.hostname) || origin.protocol !== "https:" || !frame) return;
    if (fetchOne) {
      const load = episodeFetchers.get(frame);
      const result = load ? await load(Number(fetchOne[1])).catch(() => []) : [];
      e.source.postMessage(`prism-kodik-result:${fetchOne[1]}:` + JSON.stringify(result), e.origin);
      return;
    }
    let rows = kodikLinks(document, e.origin);
    if (/(^|\.)animego\.me$/.test(location.hostname)) {
      const eps = [...document.querySelectorAll(".player [data-episode][data-episode-number]")];
      const ids = [...new Map(eps.map(el=>[el.dataset.episode,el.dataset])).values()];
      const lastId = performance.getEntriesByType("resource").reverse()
        .find(r=>r.name.includes("/player/videos/"))?.name.split("/").pop()?.split("?")[0];
      const current = ids.findIndex(d => d.episode === lastId);
      const input = document.querySelector('.player [data-episode].active, .player [data-episode]:has(.active)');
      const at = input ? ids.findIndex(d=>d.episode === input.dataset.episode) : current;
      const active = at >= 0 ? at : ids.findIndex(d=>d.episodeNumber === new URL(location.href).searchParams.get("episode"));
      if (active >= 0) {
        rows = goRows(document,e.origin,ids[active].episodeNumber);
        ids.forEach((d,i)=>{ if (i !== active) rows.push({number:d.episodeNumber, lazy:i}); });
        episodeFetchers.set(frame, async i => {
          if (!/^\d+$/.test(ids[i]?.episode || "")) return [];
          const data = JSON.parse(await pageFetch(`/player/videos/${ids[i].episode}`,{"X-Requested-With":"XMLHttpRequest"})).data;
          return goRows(new DOMParser().parseFromString(data.content,"text/html"),e.origin,ids[i].episodeNumber);
        });
      } else rows = goRows(document,e.origin);
    }
    if (location.hostname === "old.yummyani.me") {
      try { rows = await yummyRows(frame, e.origin); }
      catch (error) { console.warn("mpv: YummyAnime", error); }
    }
    if (/(^|\.)animelib\.org$/.test(location.hostname)) {
      const id = new URLSearchParams(location.search).get("episode");
      const api = performance.getEntriesByType("resource").reverse().find(r =>
        new URL(r.name).pathname === `/api/episodes/${id}`);
      if (api && /^\d+$/.test(id)) {
        try {
          const load = async ep => {
            const d = JSON.parse(await pageFetch(new URL(`/api/episodes/${ep.id}`,api.name).href, {"Site-Id":"5"})).data;
            return d.players.filter(p => p.player === "Kodik" && p.src).flatMap(p => {
            const u = new URL(p.src, location.href);
            return u.origin === e.origin ? [{path:releasePath(u), title:p.team?.name,
              number:String(d.number ?? ep.number), season:ep.season, kind:p.translation_type?.label}] : [];
            });
          };
          rows = await load({id});
          const slug = location.pathname.match(/\/anime\/([^/]+)\/watch/)?.[1];
          if (slug) {
            const eps = JSON.parse(await pageFetch(new URL(`/api/episodes?anime_id=${encodeURIComponent(slug)}`,api.name).href,{"Site-Id":"5"})).data;
            const active = eps.find(ep=>String(ep.id)===id);
            if (active) {
              const season = ep => ep.season?.number ?? (typeof ep.season === "object" ? undefined : ep.season);
              for (const r of rows) r.season = season(active);
              eps.forEach((ep,i)=>{ if (ep !== active) rows.push({number:String(ep.number), season:season(ep), lazy:i}); });
              episodeFetchers.set(frame,async i=>eps[i] ? load(eps[i]) : []);
            }
          }
        } catch (error) { console.warn("mpv: Kodik", error); }
      }
    }
    e.source.postMessage("prism-kodik-rows:" + JSON.stringify(rows), e.origin);
  });

  function parentVersions(index) {
    if (window === top) return Promise.resolve([]);
    const prefix = index == null ? "prism-kodik-rows:" : `prism-kodik-result:${index}:`;
    return new Promise(resolve => {
      const finish = rows => {
        clearTimeout(timer);
        removeEventListener("message", receive);
        resolve(rows);
      };
      function receive(e) {
        if (e.source !== parent || typeof e.data !== "string" || !e.data.startsWith(prefix)) return;
        try {
          const data = JSON.parse(e.data.slice(prefix.length));
          if (Array.isArray(data)) finish(data);
        } catch {}
      }
      const timer = setTimeout(() => finish([]), 8500);
      addEventListener("message", receive);
      parent.postMessage(index == null ? "prism-kodik-list" : `prism-kodik-episode:${index}`, "*");
    });
  }

  // Each release has its own player. Read its ordinary HLS request, then
  // discard the frame immediately; never reuse another release's manifest.
  async function kodikSource(path) {
    const frame = document.createElement("iframe");
    frame.hidden = true;
    frame.src = location.origin + path;
    try {
      const ready = new Promise(resolve => frame.onload = resolve);
      document.body.appendChild(frame);
      await Promise.race([ready, delay(4200)]);
      const doc = frame.contentDocument;
      if (!doc || releasePath(new URL(frame.contentWindow.location.href)) !== path) return;
      doc.addEventListener("play", e => {
        if (e.target.tagName === "VIDEO") { e.target.muted = true; e.target.pause(); }
      }, true);
      // Kodik attaches the play handler asynchronously after iframe.onload.
      await delay(450);
      doc.querySelector(".play_button")?.click();
      for (let i=0; i<45; i++) {
        if (i === 12 && !doc.querySelector("video")) doc.querySelector(".play_button")?.click();
        const url = frame.contentWindow.performance.getEntriesByType("resource")
          .find(r => kodikManifest.test(r.name))?.name;
        if (url) return url;
        await delay(100);
      }
    } finally { frame.remove(); }
  }

  async function kodikQuality(url) {
    const playing = url.match(/\/(\d+)\.mp4:hls:/)[1];
    const levels = [...new Set([Number(playing), 720, 480, 360])].sort((a,b) => b-a);
    const available = await Promise.all(levels.map(async q => {
      if (String(q) === playing) return q;
      try {
        const r = await fetch(url.replace(/\/\d+\.mp4:hls:/, `/${q}.mp4:hls:`),
          {method:"HEAD", signal:AbortSignal.timeout(2200)});
        if (r.ok) return q;
      } catch {}
    }));
    const variants = available.filter(Boolean);
    return {url:url.replace(/\/\d+\.mp4:hls:/, `/${variants[0]}.mp4:hls:`), variants:variants.join("/")};
  }

  // A /serial/ embed has its own season, episode and translation selectors.
  // Look up the exact same season/episode in each release, never its default episode.
  function episodeLink(doc, season, number) {
    if (doc.querySelector(".serial-seasons-box select")?.value !== season) return;
    const ep = [...doc.querySelectorAll(".serial-series-box option")].find(o => o.value === number);
    if (!ep || ep.dataset.otherTranslation === "true") return;
    const path = `/seria/${ep.dataset.id}/${ep.dataset.hash}/720p`;
    return episodePath.test(path) ? path : null;
  }

  async function serialRows() {
    const season = document.querySelector(".serial-seasons-box select")?.value;
    const number = document.querySelector(".serial-series-box select")?.value;
    const currentPath = episodeLink(document, season, number);
    if (!currentPath) return;
    const choices = [...document.querySelectorAll(".serial-translations-box option")].slice(0,40);
    const rows = [];
    function collect(doc, row, selectedSeason) {
      for (const ep of doc.querySelectorAll(".serial-series-box option")) {
        const path = episodeLink(doc, selectedSeason, ep.value);
        if (path) rows.push({...row, path, number:ep.value, season:selectedSeason});
      }
    }
    async function collectSeasons(doc,row) {
      collect(doc,row,season);
      for (const option of doc.querySelectorAll(".serial-seasons-box option")) {
        const d=option.dataset;
        if (option.value===season || d.otherTranslation==="true" ||
            !/^\d+$/.test(d.serialId || "") || !/^[\w-]+$/.test(d.serialHash || "")) continue;
        try {
          const html=await pageFetch(`/serial/${d.serialId}/${d.serialHash}/720p?season=${encodeURIComponent(option.value)}`,{});
          collect(new DOMParser().parseFromString(html,"text/html"),row,option.value);
        } catch {}
      }
    }
    if (!choices.length) await collectSeasons(document, {title:"Kodik", kind:"Kodik"});
    for (let i=0; i<choices.length; i+=3) {
      await Promise.all(choices.slice(i,i+3).map(async option => {
        const d = option.dataset;
        const row = {title:d.title, kind:d.translationType === "subtitles" ? "Субтитры" : "Озвучка"};
        if (option.selected) return collectSeasons(document, row);
        if (!/^\d+$/.test(d.mediaId) || !/^[\w-]+$/.test(d.mediaHash || "")) return;
        try {
          const html = await pageFetch(`/serial/${d.mediaId}/${d.mediaHash}/720p?season=${encodeURIComponent(season)}`, {});
          const doc = new DOMParser().parseFromString(html, "text/html");
          await collectSeasons(doc, row);
        } catch {}
      }));
    }
    return {rows, currentPath, season, number};
  }

  function safeRelease(row) {
    if (typeof row?.path !== "string" || !row.path.startsWith("/") || row.path.startsWith("//") ||
        typeof row.title !== "string" || !row.title.trim()) return false;
    try { return releasePath(new URL(row.path, location.origin)) === row.path; }
    catch { return false; }
  }

  function kodikGroups(rows, currentPath) {
    const groups = new Map();
    const current = rows.find(row=>row?.path === currentPath && safeRelease(row));
    if (!current) return [];
    for (const row of rows) {
      if (!safeRelease(row) && !Number.isInteger(row?.lazy)) continue;
      const number = String(row.number ?? current.number ?? "1");
      const season = row.season == null ? undefined : String(row.season);
      if (number.length > 30 || (season && season.length > 20)) continue;
      const id = JSON.stringify([season,number]);
      if (!groups.has(id)) groups.set(id,{number,season,rows:[],lazy:row.lazy});
      const ep = groups.get(id);
      if (safeRelease(row)) ep.rows.push(row);
    }
    return [...groups.values()].sort((a,b)=>String(a.season).localeCompare(String(b.season),"en",{numeric:true}) ||
      a.number.localeCompare(b.number,"en",{numeric:true}));
  }

  async function choicesFor(ep) {
    if (ep.lazy != null && !ep.rows.length) {
      ep.rows = (await parentVersions(ep.lazy)).filter(safeRelease);
    }
    const unique = new Map();
    for (const row of ep.rows) {
      const title = row.title.trim().slice(0,100), kind = String(row.kind || "Kodik").slice(0,40);
      const key = `${kind}:${title}`;
      if (!unique.has(key)) unique.set(key,{title,kind,key,path:row.path});
    }
    return [...unique.values()].slice(0,40);
  }

  async function prepareEpisode(ep, key) {
    const versions = await choicesFor(ep);
    const v = versions.find(x=>x.key===key);
    if (v) {
      const url = await kodikSource(v.path).catch(()=>null);
      if (url) Object.assign(v, await kodikQuality(url));
    }
    return versions.map(({path,...v})=>v);
  }

  // Only indexes and studio names cross the loopback bridge. The browser
  // resolves them against its own episode list, never a URL supplied by mpv.
  function followPlayer(params, groups) {
    if (typeof GM_xmlhttpRequest !== "function") return;
    const port = 49152 + crypto.getRandomValues(new Uint16Array(1))[0] % 16384;
    const token = [...crypto.getRandomValues(new Uint8Array(32))].map(x=>x.toString(16).padStart(2,"0")).join("");
    params.set("bridge",String(port));
    params.set("session",token);
    const send = body => new Promise(resolve=>{
      GM_xmlhttpRequest({method:"POST",url:`http://127.0.0.1:${port}/prism`,anonymous:true,
        headers:{"X-Prism":token,"Content-Type":"application/json"},data:JSON.stringify(body),timeout:4000,
        onload:r=>{try {resolve(r.status===200 ? JSON.parse(r.responseText) : null);} catch {resolve(null);}},
        ontimeout:()=>resolve(null),onerror:()=>resolve(null),onabort:()=>resolve(null)});
    });
    (async()=>{
      let payload = {}, misses = 0, connected = false;
      while (misses < (connected ? 6 : 35)) {
        await delay(1100);
        const job = await send(payload);
        if (!job) { misses++; continue; }
        connected = true; misses = 0; payload = {};
        if (!Number.isInteger(job.id) || !Number.isInteger(job.index) || !groups[job.index]) continue;
        const rows = await prepareEpisode(groups[job.index], job.key).catch(()=>[]);
        payload = {id:job.id,rows};
      }
    })().catch(error=>console.warn("mpv: Kodik bridge",error));
  }

  async function kodikCatalog(params, stream) {
    const serial = await serialRows();
    const currentPath = serial?.currentPath || releasePath(new URL(location.href));
    const rows = serial?.rows || [...kodikLinks(document, location.origin), ...await parentVersions()];
    const groups = kodikGroups(rows,currentPath);
    const at = groups.findIndex(ep=>ep.rows.some(r=>r.path===currentPath));
    if (at < 0) return;
    const choices = await choicesFor(groups[at]);
    const current = choices.find(v=>v.path === currentPath);
    if (!current) return;
    const versions = [{key:current.key, title:current.title, kind:current.kind, url:stream}];
    const pending = choices.filter(v=>v!==current);
    const status = document.createElement("div");
    status.style.cssText = "position:fixed;top:8%;left:50%;transform:translateX(-50%);z-index:2147483647;background:#181820;color:white;padding:8px 14px;border-radius:12px;font:14px Segoe UI";
    document.body.appendChild(status);
    let done = 0;
    const update = () => status.textContent = `Prism · версии Kodik: ${done + 1}/${pending.length + 1}`;
    update();
    try {
      for (let i=0; i<pending.length; i+=3) {
        const group = await Promise.all(pending.slice(i,i+3).map(async v => {
          const url = await kodikSource(v.path).catch(() => null);
          done++; update();
          return url && {title:v.title,kind:v.kind,key:v.key,...await kodikQuality(url)};
        }));
        for (const v of group) if (v && !versions.some(x => x.url === v.url)) versions.push(v);
      }
      const series = groups.map(({number,season})=>({number,season}));
      if (groups.length>1) {
        status.textContent = "Prism · готовлю следующие серии…";
        await Promise.all(groups.slice(at+1,at+4).map(async(ep,i)=>{
          series[at+1+i].versions = await prepareEpisode(ep,current.key).catch(()=>[]);
        }));
      }
      await attachCatalog(params,[{url:stream,versions,season:groups[at].season,number:groups[at].number,
        series:groups.length>1 ? series : undefined,at}]);
      if (groups.length>1) followPlayer(params,groups);
      let last = at;
      while (series[last+1]?.versions?.some(v=>v.url)) last++;
      status.textContent = last>at ? `Prism · готово по серию ${series[last].number} · вкладку можно закрыть` :
        "Prism · готова текущая серия";
    } finally { setTimeout(()=>status.remove(),5000); }
  }

  async function openInMpv() {
    const v = target;
    if (!v) return;
    v.pause();
    hide();
    // У прямых эфиров длина бесконечная — там время не передаём.
    const start = Number.isFinite(v.duration) && !LIVE_HOSTS.test(location.hostname) ? Math.floor(v.currentTime) : 0;
    const stream = YTDL_HOSTS.test(location.hostname) ? "" : streamUrl(v);
    const params = new URLSearchParams({
      url: stream || location.href,
      start: String(start),
      ref: location.href,
      title: parentTitle || document.title || "",
    });
    const queue = youtubeQueue();
    if (kodikHost.test(location.hostname) && kodikManifest.test(stream)) {
      try { await kodikCatalog(params, stream); }
      catch (error) { console.warn("mpv: Kodik", error); }
    }
    if (queue.length > 1) params.set("list", queue.join(","));

    // AnimeLIB: все серии тройками q/qt/qv (адрес, название, качества), pos — какая из них открыта сейчас.
    // url/title — та же текущая серия: её одну откроет старый обработчик.
    if (ANIMELIB_VIDEO.test(stream)) {
      const sub = subtitleUrl(v);
      if (sub) params.set("sub", sub);
      try {
        const found = await animelibQueue(stream);
        if (found) {
          const { items, pos, sub } = found;
          if (sub) params.set("sub", sub);
          params.set("url", items[pos].url);
          params.set("title", items[pos].title);
          for (const it of items) {
            params.append("q", it.url);
            params.append("qt", it.title);
            params.append("qv", it.variants);
          }
          params.set("pos", String(pos));
          await attachCatalog(params, items);
        }
      } catch (e) {
        console.warn("mpv button: AnimeLIB", e);
      }
    }

    const a = document.createElement("a");
    a.href = `${SCHEME}?${params}`;
    a.click();
  }

  // Клик не должен доходить до плеера сайта (иначе он сам снимет паузу).
  for (const type of ["pointerdown", "mousedown", "mouseup", "dblclick"]) {
    btn.addEventListener(type, (e) => e.stopPropagation());
  }
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (btn.disabled) return;
    btn.disabled = true;
    openInMpv().finally(() => { btn.disabled = false; });
  });

  document.addEventListener("mousemove", onMove, { passive: true, capture: true });
  addEventListener("scroll", () => target && place(), { passive: true, capture: true });
  addEventListener("resize", () => target && place(), { passive: true });
  document.addEventListener("fullscreenchange", () => {
    mount();
    if (target) place();
  });
})();
