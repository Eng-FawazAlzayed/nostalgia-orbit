// Nostalgia Orbit — local living-room server (no dependencies, Node 18+).
//
//   node local/server.mjs [port]
//
// Serves the same client as GitHub Pages on http://127.0.0.1:PORT, but:
//   * injects window.NO_CATALOG_URL=/api/catalog so the app reads the local (merged) catalogue
//   * /api/catalog merges public/catalog.json with your Xtreme Codes "series" VOD:
//       - an IPTV series whose title matches one of ours is preferred on its channel (rel 0.95;
//         archive.org / YouTube stay behind it, so a bad link falls back instead of going dark)
//       - anything else is added to the channel its name points at, or to MY IPTV (130)
//   * /api/xtreme/play redirects to the real episode file, so an http:// panel works behind the
//     browser's mixed-content rules and your username/password never reach the page
//
// .xtreme.env (gitignored, never published):
//   XTREME_HOST=http://host:port   XTREME_USER=...   XTREME_PASS=...
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request as httpsReq } from 'node:https';
import { request as httpReq } from 'node:http';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const PUBLIC = join(ROOT, 'public');
const CACHE_FILE = join(ROOT, 'local', '.xtreme-cache.json');
const PORT = Number(process.argv[2]) || 8123;

// Channels fed from the IPTV before the free sources.
const IPTV_FIRST = new Set(['toon-orbit-gold', 'orange-couch', 'magic-hour', 'planet-toon', 'power-orbit', 'najma-3']);
const IPTV_REL = 0.95;   // beats archive.org (~0.7–0.9); if it fails the player falls back
const MATCH_MIN = 0.6;   // title similarity needed to call an IPTV series one of ours
const MAX_SERIES = 400;
const PARALLEL = 8;

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.webm': 'video/webm', '.woff2': 'font/woff2' };

function readEnv() {
  const p = join(ROOT, '.xtreme.env');
  if (!existsSync(p)) return null;
  const out = {};
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)\s*=\s*(.+?)\s*$/);
    if (m) out[m[1]] = m[2];
  }
  return out.XTREME_HOST && out.XTREME_USER && out.XTREME_PASS
    ? { host: out.XTREME_HOST, user: out.XTREME_USER, pass: out.XTREME_PASS }
    : null;
}

let xtreme = readEnv();

// ---- Xtreme Codes client ----
function xget(path, cb) {
  const u = new URL(path, xtreme.host + '/');
  const req = u.protocol === 'https:' ? httpsReq : httpReq;
  let done = false, r;
  const finish = (err, code, body) => { if (done) return; done = true; clearTimeout(timer); cb(err, code, body); };
  // note: the `timeout` socket option hangs loopback connections on this Node build, so we time out manually
  const timer = setTimeout(() => { if (r) r.destroy(); finish(new Error('timeout')); }, 20000);
  r = req({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', agent: false }, (res) => {
    const buf = []; res.on('data', (d) => buf.push(d));
    res.on('end', () => finish(null, res.statusCode, Buffer.concat(buf).toString('utf8')));
  });
  r.on('error', (e) => finish(e));
  r.end(); // http.request does not send until end() is called (http.get does it for you)
}
function api(action, extra, cb) {
  xget('/player_api.php?username=' + encodeURIComponent(xtreme.user) + '&password=' + encodeURIComponent(xtreme.pass) +
    '&action=' + action + (extra || ''), (err, code, body) => {
      if (err) return cb(err);
      if (code !== 200) return cb(new Error('xtreme-http-' + code));
      try { cb(null, JSON.parse(body)); } catch (e) { cb(new Error('xtreme-bad-json')); }
    });
}
const call = (action, extra) => new Promise((res, rej) => api(action, extra, (e, v) => e ? rej(e) : res(v)));

// ---- titles ----
function norm(s) {
  return String(s || '').toLowerCase()
    .replace(/[\u064B-\u0652\u0640]/g, '')
    .replace(/[إأآا]/g, 'ا').replace(/[ىي]/g, 'ي').replace(/ة/g, 'ه')
    .replace(/[^\u0600-\u06FFa-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}
function similarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const ta = new Set(a.split(' ').filter((t) => t.length > 1));
  const tb = new Set(b.split(' ').filter((t) => t.length > 1));
  if (!ta.size || !tb.size) return 0;
  let hit = 0;
  for (const t of ta) if (tb.has(t)) hit++;
  if (a.length > 3 && b.length > 3 && (a.includes(b) || b.includes(a))) hit = Math.max(hit, Math.min(ta.size, tb.size));
  return hit / Math.max(ta.size, tb.size);
}

// ---- IPTV series → channel ----
const ROUTES = [
  { id: 'planet-toon', test: /سبيستون|سبيس تون|spacetoon|space toon/i },
  { id: 'power-orbit', test: /سبيس باور|space power/i },
  { id: 'najma-3', test: /ام بي سي|mbc\s?3|mbc3/i },
  { id: 'toon-orbit-gold', test: /كرتون نتورك|cartoon network/i },
  { id: 'orange-couch', test: /نيكلودين|nickelodeon|nick/i },
  { id: 'magic-hour', test: /ديزني|disney/i },
];
const CATCHALL = 'my-iptv';
function keywordChannel(name) {
  for (const r of ROUTES) if (r.test.test(name || '')) return r.id;
  return null;
}

function episodesOf(info) {
  const eps = (info && info.episodes) || {};
  const raw = Array.isArray(eps) ? eps : Object.keys(eps).reduce((a, k) => a.concat(eps[k] || []), []);
  return raw
    .map((e) => ({ id: String(e.id || ''), sn: +e.season || 0, ep: +e.episode_num || 0, title: e.title || '', ext: e.container_extension || 'mp4' }))
    .filter((e) => e.id)
    .sort((a, b) => (a.sn - b.sn) || (a.ep - b.ep));
}

// disk cache of series → episodes, so a restart doesn't re-fetch hundreds of shows
function loadCache() { try { return JSON.parse(readFileSync(CACHE_FILE, 'utf8')); } catch (e) { return { at: 0, info: {} }; } }
function saveCache(c) { try { writeFileSync(CACHE_FILE, JSON.stringify(c)); } catch (e) { /* fine */ } }

let built = null, builtAt = 0;
let lastStats = { matched: 0, added: 0, links: 0, series: 0, error: null };

async function buildIptv(base) {
  const list = await call('get_series');
  if (!Array.isArray(list)) throw new Error('xtreme-bad-series');
  const cache = loadCache();
  const info = cache.info || {};

  // our shows that already live on an IPTV channel, for title matching
  const ours = [];
  for (const sid of Object.keys(base.series)) {
    const s = base.series[sid];
    const ch = Object.keys(s.ch || {}).find((c) => IPTV_FIRST.has(c));
    if (!ch) continue;
    const t = s.t || {};
    const keys = [norm(t.ar || ''), norm(t.en || '')].filter(Boolean);
    if (keys.length) ours.push({ sid, ch, keys });
  }
  const epsBySeries = {};
  for (const e of base.episodes) (epsBySeries[e.s] = epsBySeries[e.s] || []).push(e);
  for (const k of Object.keys(epsBySeries)) epsBySeries[k].sort((a, b) => ((a.sn || 0) - (b.sn || 0)) || ((a.ep || 0) - (b.ep || 0)));

  const newSeries = {}, newEpisodes = [];
  let matched = 0, added = 0, links = 0, seq = 0;

  const todo = list.slice(0, MAX_SERIES);
  for (let i = 0; i < todo.length; i += PARALLEL) {
    await Promise.all(todo.slice(i, i + PARALLEL).map(async (s) => {
      let eps = info[s.series_id];
      if (!eps) {
        try { eps = episodesOf(await call('get_series_info', '&series_id=' + encodeURIComponent(s.series_id))); }
        catch (e) { return; }
        info[s.series_id] = eps;
      }
      if (!eps.length) return;

      const name = s.name || '';
      const key = norm(name);
      let best = null, bestScore = 0;
      for (const o of ours) {
        for (const k of o.keys) {
          const sc = similarity(key, k);
          if (sc > bestScore) { bestScore = sc; best = o; }
        }
      }

      if (best && bestScore >= MATCH_MIN) {
        const target = epsBySeries[best.sid] || [];
        if (!target.length) return;
        // pair by position — numbering rarely agrees between an IPTV panel and the archive
        const n = Math.min(eps.length, target.length);
        for (let j = 0; j < n; j++) {
          const r = eps[j].id + '|' + eps[j].ext;
          if (!target[j].src.some((z) => z.p === 'x' && z.r === r)) { target[j].src.push({ p: 'x', r, rel: IPTV_REL }); links++; }
        }
        matched++;
        return;
      }

      const ch = keywordChannel(name) || CATCHALL;
      const sid = 'xi' + (seq++);
      newSeries[sid] = { id: sid, t: { en: name, ar: '' }, ch: { [ch]: ['iptv'] }, y: [Number(s.year) || 0, null] };
      eps.forEach((e, j) => {
        newEpisodes.push({ id: 'xe' + sid + '_' + j, s: sid, sn: e.sn || 1, ep: e.ep || (j + 1), t: { en: e.title || '' }, src: [{ p: 'x', r: e.id + '|' + e.ext, rel: IPTV_REL }] });
      });
      added++;
    }));
  }

  cache.info = info; cache.at = Date.now(); saveCache(cache);
  lastStats = { matched, added, links, series: list.length, error: null };

  base.series = Object.assign(base.series, newSeries);
  base.episodes = base.episodes.concat(newEpisodes);
  if (Object.values(newSeries).some((s) => s.ch[CATCHALL]) && !base.channels.some((c) => c.id === CATCHALL)) {
    base.channels.push({ id: CATCHALL, n: '130', name: 'MY IPTV', ar: 'تلفزيوني', work: 'Everything else in my Xtreme account', theme: 'vhs', blocks: [], from: 2000 });
  }
  return base;
}

async function mergedCatalog() {
  const base = JSON.parse(readFileSync(join(PUBLIC, 'catalog.json'), 'utf8'));
  if (!xtreme) return base;
  if (built && Date.now() - builtAt < 6 * 3600000) return built;
  try {
    built = await buildIptv(base);
    builtAt = Date.now();
    console.log('IPTV merged — ' + lastStats.matched + ' of our shows now play from IPTV, ' +
      lastStats.added + ' IPTV-only shows added (' + lastStats.links + ' episode links)');
  } catch (e) {
    lastStats.error = e.message;
    console.error('xtreme merge failed:', e.message);
    return base;
  }
  return built;
}

function send(res, code, body, type) {
  res.writeHead(code, { 'Content-Type': type || 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
  res.end(body);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/api/catalog') return send(res, 200, JSON.stringify(await mergedCatalog()));
    if (url.pathname === '/api/xtreme/status') {
      return send(res, 200, JSON.stringify({ configured: !!xtreme, stats: builtAt ? lastStats : null, iptvFirst: [...IPTV_FIRST] }));
    }
    if (url.pathname === '/api/xtreme/play') {
      if (!xtreme) return send(res, 404, JSON.stringify({ error: 'xtreme not configured' }));
      const raw = String(url.searchParams.get('id') || '');
      const parts = raw.split('|');
      const id = parts[0], ext = parts[1] || 'mp4';
      if (!id) return send(res, 400, JSON.stringify({ error: 'no id' }));
      // standard Xtream layout for series episodes
      const direct = xtreme.host.replace(/\/+$/, '') + '/series/' + encodeURIComponent(xtreme.user) + '/' +
        encodeURIComponent(xtreme.pass) + '/' + encodeURIComponent(id) + '.' + ext;
      res.writeHead(302, { Location: direct, 'Cache-Control': 'no-store' });
      return res.end();
    }

    let p = (url.pathname === '/' ? '/index.html' : url.pathname).split('/').filter((s) => s && s !== '.' && s !== '..').join('/');
    let fp = join(PUBLIC, p);
    if (!fp.startsWith(PUBLIC)) return send(res, 403, 'forbidden', 'text/plain');
    if (!existsSync(fp) || statSync(fp).isDirectory()) { fp = join(PUBLIC, 'index.html'); p = 'index.html'; }
    let body = readFileSync(fp);
    if (p === 'index.html') {
      body = Buffer.from(body.toString('utf8').replace('<head>', '<head>\n<script>window.NO_CATALOG_URL = "/api/catalog";</script>'));
    } else if (p === 'catalog.js') {
      body = Buffer.from(body.toString('utf8').replace('"catalog.json"', '"/api/catalog"'));
    }
    send(res, 200, body, MIME[extname(fp).toLowerCase()] || 'application/octet-stream');
  } catch (e) {
    send(res, 500, String((e && e.stack) || e), 'text/plain');
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('Nostalgia Orbit local → http://127.0.0.1:' + PORT + (xtreme ? '  (Xtreme ON)' : '  (Xtreme: not configured — fill .xtreme.env)'));
});
