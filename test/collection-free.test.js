// Sammlung im Gratis-Modus (src/collection.js): nur eigene Listen (Extras), MP3 128, Gratis-Limit;
// Sammlungs-Kategorien bleiben in der Warteschlange. Start: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const added = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    const u = req.url;
    if (u.startsWith('/dm/api/loginArl')) return res.end(JSON.stringify({ status: 1 }));
    if (u.startsWith('/dm/api/addToQueue')) {
      const { url, bitrate } = JSON.parse(body);
      const id = url.split('/').pop();
      if (bitrate > 1) return res.end(JSON.stringify({ result: false, errid: 'CantStream' })); // kein Premium
      added.push({ id, bitrate });
      return res.end(JSON.stringify({ result: true, data: { obj: [{ uuid: `track_${id}_${bitrate}` }] } }));
    }
    if (u.startsWith('/dm/api/getQueue')) return res.end(JSON.stringify({ queue: {} }));
    const t = u.match(/^\/dz\/track\/(\d+)/);
    if (t) return res.end(JSON.stringify({ id: Number(t[1]), title: `Song ${t[1]}`, duration: 200, artist: { name: 'Band' }, album: { title: 'A' } }));
    if (u.startsWith('/jf/')) return res.end(JSON.stringify({ Items: [], TotalRecordCount: 0 }));
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tonspur-colfree-'));
const dataDir = path.join(tmp, 'data');
await fs.mkdir(dataDir, { recursive: true });
await fs.mkdir(path.join(tmp, 'music'), { recursive: true });
const day = new Date().toISOString().slice(0, 10);
// 2 Kategorie-Songs vorn, dann 3 Songs aus einer eigenen Liste; Gratis-Limit 100, schon 98 fertig → Platz für 2
await fs.writeFile(
  path.join(dataDir, 'collection.json'),
  JSON.stringify({
    targets: {},
    cats: {},
    queue: [
      { id: '80', cat: '80s' },
      { id: '81', cat: '80s' },
      { id: '1', cat: 'hist-x' },
      { id: '2', cat: 'hist-x' },
      { id: '3', cat: 'hist-x' },
    ],
    extra: { 'hist-x': 'Verlauf' },
    dailyLimit: 2000,
    freeLimit: 100,
    day,
    today: 0,
    doneToday: 98,
    paused: false,
  }),
);
Object.assign(process.env, {
  DATA_DIR: dataDir,
  MUSIC_DIR: path.join(tmp, 'music'),
  JELLYFIN_URL: `${base}/jf`,
  JELLYFIN_API_KEY: 'k',
  DEEMIX_URL: `${base}/dm`,
  DEEMIX_ARL: 'arl',
  DEEMIX_BITRATE: '9',
  DEEZER_API_URL: `${base}/dz`,
  COLLECTION_PUMP_MS: '150',
  YTDLP_ENABLED: 'false',
});
const deemix = await import('../src/deemix.js');
const collection = await import('../src/collection.js');
const downloads = await import('../src/downloads.js');
test.after(() => {
  server.close();
  setTimeout(() => process.exit(0), 50); // Intervalle der Module beenden
});

test('Gratis-Modus: nur eigene Listen, in 128, bis zum Gratis-Limit', async () => {
  deemix.premiumHint('2026-01-01'); // Premium abgelaufen
  assert.equal(deemix.quality().free, true);
  await downloads.init();
  await collection.init();
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(
    added.map((a) => a.id),
    ['1', '2'],
    'nur 2 Songs aus der eigenen Liste (98 + 2 = Gratis-Limit 100)',
  );
  assert.ok(added.every((a) => a.bitrate === 1));
  const o = await collection.overview();
  assert.equal(o.queue, 3, 'Kategorie-Songs und der Rest der Liste warten');
  assert.match(o.notice ?? '', /Gratis-Modus/);
  assert.equal(o.freeLimit, 100);
});

test('Gratis-Limit 0: nichts aus der Warteschlange', async () => {
  added.length = 0;
  await collection.update({ freeLimit: 0 });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(added.length, 0);
  assert.match((await collection.overview()).notice ?? '', /nichts geladen|0 pro Tag/);
  await assert.rejects(collection.update({ freeLimit: 42 }), /Gratis-Limit/);
});
