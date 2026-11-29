// Self-test for the local IPTV merge, all in one process (no cross-process loopback needed).
//   node local/selftest.mjs   → prints result, exits 0 on success.
import { createServer } from 'node:http';

// 1. mock Xtreme panel on 8099
const CLIP = 'https://archive.org/download/ElephantsDream/ed_1024_512kb.mp4';
const SERIES = [
  { series_id: '1', name: 'DuckTales', year: '1987', n: 2 },
  { series_id: '2', name: 'Powerpuff Girls', year: '1998', n: 2 },
  { series_id: '3', name: 'Kuwaiti Cartoon Hour', year: '2004', n: 2 },
];
function info(s) {
  const eps = { '1': [] };
  for (let i = 1; i <= s.n; i++) eps['1'].push({ id: '9000' + s.series_id + i, episode_num: i, season: 1, title: s.name + ' E' + i, container_extension: 'mp4' });
  return { info: { name: s.name }, episodes: eps };
}
createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const send = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (u.pathname === '/player_api.php') {
    const a = u.searchParams.get('action');
    if (a === 'get_series') return send(SERIES.map(({ series_id, name, year }) => ({ series_id, name, year })));
    if (a === 'get_series_info') return send(info(SERIES.find((x) => x.series_id === u.searchParams.get('series_id'))));
    return send({});
  }
  if (u.pathname.startsWith('/series/')) { res.writeHead(302, { Location: CLIP }); return res.end(); }
  res.writeHead(404); res.end();
}).listen(8099, '127.0.0.1');

// 2. the real server (reads .xtreme.env → 8099) on 8125
process.argv[2] = '8125';
await import('./server.mjs');

// 3. fetch /api/catalog through the running server and check the merge happened
import { get as httpGet } from 'node:http';
const get = (u) => new Promise((res, rej) => {
  httpGet(u, (x) => { let b = ''; x.on('data', (d) => b += d); x.on('end', () => res(b)); }).on('error', rej);
});
const body = await get('http://127.0.0.1:8125/api/catalog');
const cat = JSON.parse(body);
const xLinks = cat.episodes.filter((e) => e.src.some((s) => s.p === 'x'));
const bySeries = {};
for (const e of xLinks) bySeries[cat.series[e.s] && cat.series[e.s].t.en] = (bySeries[cat.series[e.s] && cat.series[e.s].t.en] || 0) + 1;

console.log('catalog episodes:', cat.episodes.length);
console.log('episodes with an IPTV source:', xLinks.length);
console.log('per show:', JSON.stringify(bySeries));

const ok = bySeries['Powerpuff Girls'] === 2 && bySeries['Kuwaiti Cartoon Hour'] === 2 && bySeries['DuckTales'] >= 1;
console.log(ok ? 'PASS: matched shows now prefer the IPTV, unmatched added separately' : 'FAIL');
process.exit(ok ? 0 : 1);
