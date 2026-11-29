// A fake Xtreme Codes panel used to test the local IPTV merge without real credentials.
//   node local/mock-xtreme.mjs [port]     → http://127.0.0.1:8099
// Then put in .xtreme.env:
//   XTREME_HOST=http://127.0.0.1:8099   XTREME_USER=test   XTREME_PASS=test
import { createServer } from 'node:http';

const PORT = Number(process.argv[2]) || 8099;
const CLIP = 'https://archive.org/download/ElephantsDream/ed_1024_512kb.mp4'; // a real, small mp4

const SERIES = [
  { series_id: '1', name: 'DuckTales', year: '1987', n: 2 },                 // should match magic-hour
  { series_id: '2', name: 'Powerpuff Girls', year: '1998', n: 2 },            // should match toon-orbit-gold
  { series_id: '3', name: 'The Fairly OddParents', year: '2001', n: 2 },      // should match orange-couch
  { series_id: '4', name: 'Kuwaiti Cartoon Hour', year: '2004', n: 2 }        // no match → MY IPTV
];

function info(s) {
  const eps = {};
  for (let i = 1; i <= s.n; i++) {
    eps['1'] = eps['1'] || [];
    eps['1'].push({ id: '9000' + s.series_id + i, episode_num: i, season: 1, title: s.name + ' E' + i, container_extension: 'mp4' });
  }
  return { seasons: [{ season_number: 1 }], info: { name: s.name }, episodes: eps };
}

createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/player_api.php') {
    const action = u.searchParams.get('action');
    const send = (o) => { res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify(o)); };
    if (action === 'get_series') {
      return send(SERIES.map(({ series_id, name, year }) => ({ series_id, name, year, cover: '' })));
    }
    if (action === 'get_series_info') {
      const s = SERIES.find((x) => x.series_id === u.searchParams.get('series_id'));
      return send(s ? info(s) : {});
    }
    if (action === 'get_episode_url') {
      return send({ url: CLIP });
    }
    return send({ user_info: { auth: 1 } });
  }
  if (u.pathname.startsWith('/series/')) { // the real file redirect a panel would serve
    res.writeHead(302, { Location: CLIP });
    return res.end();
  }
  res.writeHead(404); res.end('nope');
}).listen(PORT, '127.0.0.1', () => console.log('mock Xtreme panel on http://127.0.0.1:' + PORT));
