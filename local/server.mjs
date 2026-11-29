// Nostalgia Orbit — local living-room server (no dependencies, Node 18+).
//
//   node local/server.mjs [port]
//
// Serves the same client as GitHub Pages on http://127.0.0.1:PORT, but:
//   * injects window.NO_CATALOG_URL=/api/catalog so the app reads the local (merged) catalogue
//   * /api/catalog merges public/catalog.json with your Xtreme Codes "series" VOD (see .xtreme.env)
//   * /api/xtreme/play proxies the real episode file, so an http:// panel works behind the
//     browser's mixed-content rules and your username/password never reach the page
//
// .xtreme.env (gitignored, never published):
//   XTREME_HOST=http://host:port   XTREME_USER=...   XTREME_PASS=...
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request as httpsReq } from 'node:https';
import { request as httpReq } from 'node:http';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const PUBLIC = join(ROOT, 'public');
const PORT = Number(process.argv[2]) || 8123;

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.webm': 'video/webm', '.woff2': 'font/woff2' };

function readEnv() {
  const p = join(ROOT, '.xtreme.env');
  if (!existsSync(p)) return null;
  const out = {};
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)\s*=\s*(.+?)\s*$/);
    if (m) out[m[1]] = m[2];
  }
  return out.host && out.user && out.pass ? out : null;
}

// ---- Xtreme Codes client (proxy) ----
let xtreme = readEnv();
let xtCache = null; let xtCacheAt = 0;
function xreq(path, cb) {
  const u = new URL(path, xtreme.host + '/');
  const req = (u.protocol === 'https:' ? httpsReq : httpReq);
  const r = req({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', timeout: 20000 }, (res) => {
    const buf = []; res.on('data', (d) => buf.push(d)); res.on('end', () => cb(null, res.statusCode, Buffer.concat(buf).toString('utf8')));
  });
  r.on('timeout', () => r.destroy(new Error('timeout'))); r.on('error', (e) => cb(e));
}
function seriesList(cb) {
  if (!xtreme) return cb(new Error('no-xtreme'));
  if (xtCache && Date.now() - xtCacheAt < 10 * 60000) return cb(null, xtCache);
  xreq(`/player_api.php?username=${encodeURIComponent(xtreme.user)}&password=${encodeURIComponent(xtreme.pass)}&action=get_series`, (err, code, body) => {
    if (err) return cb(err);
    if (code !== 200) return cb(new Error('xtreme-http-' + code));
    try { xtCache = JSON.parse(body); xtCacheAt = Date.now(); cb(null, xtCache); } catch (e) { cb(new Error('xtreme-bad-json')); }
  });
}
function seriesInfo(id, cb) {
  xreq(`/player_api.php?username=${encodeURIComponent(xtreme.user)}&password=${encodeURIComponent(xtreme.pass)}&action=get_series_info&series_id=${encodeURIComponent(id)}`, (err, code, body) => {
    if (err || code !== 200) return cb(err || new Error('xtreme-http-' + code));
    try { cb(null, JSON.parse(body)); } catch (e) { cb(new Error('xtreme-bad-json')); }
  });
}

// channel keyword → channel id (Spacetoon/MBC3/etc. per the owner's brief)
const ROUTES = [
  { id: 'planet-toon', test: /سبيستون|سبيس تون|spacetoon|space toon/i },
  { id: 'power-orbit', test: /سبيس باور|سبيس باور|space power/i },
  { id: 'najma-3', test: /ام بي سي|mbc\s?3|mbc3/i },
  { id: 'toon-orbit-gold', test: /كرتون نتورك|cartoon network/i },
  { id: 'orange-couch', test: /نيكلودين|nickelodeon|nick/i },
  { id: 'magic-hour', test: /ديزني|disney/i },
];
const CATCHALL = { id: 'my-iptv', n: '130', name: 'MY IPTV', ar: 'تلفزيوني', work: 'Everything else in my Xtreme account', theme: 'vhs', blocks: [] };

function mapChannel(name) {
  for (const r of ROUTES) if (r.test.test(name || '')) return r.id;
  return CATCHALL.id;
}

async function buildXtremeCatalog() {
  if (!xtreme) return null;
  const list = await new Promise((res, rej) => seriesList((e, v) => e ? rej(e) : res(v)));
  const channels = {}; const series = {}; const episodes = [];
  let sNum = 1000000, eNum = 2000000;
  for (const s of list.slice(0, 600)) {
    const ch = mapChannel(s.name);
    if (!channels[ch]) channels[ch] = { id: ch, name: s.name, n: ch === 'my-iptv' ? '130' : undefined, shows: 0 };
    let info = null;
    try { info = await new Promise((res, rej) => seriesInfo(s.series_id, (e, v) => e ? rej(e) : res(v))); } catch (e) { continue; }
    const sid = 'x' + (sNum++);
    series[sid] = { id: sid, t: { en: s.name, ar: '' }, ch: { [ch]: ['series'] }, y: [Number(s.year) || 0, null] };
    for (const ep of info.episodes || {}) {
      const seasons = Object.keys(ep);
      for (const sn of seasons) {
        for (const e of ep[sn]) {
          episodes.push({ id: 'xe' + (eNum++), s: sid, sn: +sn || 1, ep: +e.episode_num || 1, t: e.title, src: [{ p: 'x', r: e.id, q: 0, rel: 0.9 }] });
        }
      }
    }
  }
  return { channels: Object.values(channels), series, episodes };
}

async function mergedCatalog() {
  const base = JSON.parse(readFileSync(join(PUBLIC, 'catalog.json'), 'utf8'));
  const x = await buildXtremeCatalog().catch(() => null);
  if (!x) return base;
  base.channels = base.channels.concat(x.channels);
  Object.assign(base.series, x.series);
  base.episodes = base.episodes.concat(x.episodes);
  return base;
}

function send(res, code, body, type) {
  res.writeHead(code, { 'Content-Type': type || 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
  res.end(body);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/api/catalog') return send(res, 200, JSON.stringify(await mergedCatalog()));
    if (url.pathname === '/api/xtreme/status') return send(res, 200, JSON.stringify({ configured: !!xtreme }));
    if (url.pathname === '/api/xtreme/play') {
      if (!xtreme) return send(res, 404, JSON.stringify({ error: 'xtreme not configured' }));
      const id = url.searchParams.get('id');
      xreq(`/player_api.php?username=${encodeURIComponent(xtreme.user)}&password=${encodeURIComponent(xtreme.pass)}&action=get_episode_url&id=${encodeURIComponent(id)}`, (err, code, body) => {
        if (err || code !== 200) return send(res, 502, JSON.stringify({ error: 'stream failed' }));
        try {
          const j = JSON.parse(body);
          if (!j.url) return send(res, 404, JSON.stringify({ error: 'no url' }));
          res.writeHead(302, { Location: j.url }); res.end();
        } catch (e) { send(res, 502, JSON.stringify({ error: 'bad response' })); }
      });
      return;
    }

    // static file, with the bootstrap injected into index.html
    let p = (url.pathname === '/' ? '/index.html' : url.pathname).split('/').filter(function (s) { return s && s !== '.' && s !== '..'; }).join('/');
    let fp = join(PUBLIC, p);
    if (!fp.startsWith(PUBLIC)) return send(res, 403, 'forbidden', 'text/plain');
    if (!existsSync(fp) || statSync(fp).isDirectory()) { fp = join(PUBLIC, 'index.html'); p = 'index.html'; }
    let body = readFileSync(fp);
    if (p === 'index.html') {
      body = Buffer.from(body.toString('utf8').replace('<head>', '<head>\n<script>window.NO_CATALOG_URL = "/api/catalog";</script>'));
    } else if (p === 'catalog.js') {
      // the generated catalog.js points at "catalog.json"; the local build must read the merged /api/catalog instead
      body = Buffer.from(body.toString('utf8').replace('"catalog.json"', '"/api/catalog"'));
    }
    send(res, 200, body, MIME[extname(fp).toLowerCase()] || 'application/octet-stream');
  } catch (e) {
    send(res, 500, String(e && e.stack || e), 'text/plain');
  }
});

server.listen(PORT, '127.0.0.1', () => console.log('Nostalgia Orbit local → http://127.0.0.1:' + PORT + (xtreme ? '  (Xtreme ON)' : '  (Xtreme: not configured — fill .xtreme.env)')));
