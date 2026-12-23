// Gratis-Modus (src/deemix.js): ohne Premium merkt sich Tonspur MP3 128, Downloads mit
// Mindestqualität brechen sauber ab, und neues Premium wird wieder erkannt. Start: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// Kleiner Deemix-Ersatz: ohne Premium nur MP3 128, mit Premium bis MP3 320 (kein FLAC)
let premium = false;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/api/loginArl')) return res.end(JSON.stringify({ status: 1, user: { name: 'test' } }));
    if (req.url.startsWith('/api/addToQueue')) {
      const { url, bitrate } = JSON.parse(body);
      const id = url.split('/').pop();
      if (bitrate > (premium ? 3 : 1)) return res.end(JSON.stringify({ result: false, errid: 'CantStream' }));
      return res.end(JSON.stringify({ result: true, data: { obj: [{ uuid: `track_${id}_${bitrate}` }] } }));
    }
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, r));
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tonspur-free-'));
Object.assign(process.env, {
  DATA_DIR: path.join(tmp, 'data'),
  MUSIC_DIR: path.join(tmp, 'music'),
  JELLYFIN_URL: 'http://jellyfin.test',
  JELLYFIN_API_KEY: 'k',
  DEEMIX_URL: `http://127.0.0.1:${server.address().port}`,
  DEEMIX_ARL: 'arl',
  DEEMIX_BITRATE: '9',
});
const deemix = await import('../src/deemix.js');
test.after(() => server.close());

test('ohne Premium: lädt in 128 und merkt sich den Gratis-Modus', async () => {
  assert.equal(deemix.quality().free, false);
  assert.deepEqual(await deemix.addToQueue('track', '1'), ['track_1_1']);
  assert.equal(deemix.quality().free, true);
  assert.equal(deemix.quality().name, 'MP3 128');
});

test('Mindestqualität 320 im Gratis-Modus: sauberer Abbruch, kein Download', async () => {
  await assert.rejects(deemix.addToQueue('track', '2', { minBitrate: 3 }), /lädt gerade nur MP3 128/);
});

test('Prüfen ohne Premium: Download mit Mindestqualität fällt zurück in den Gratis-Modus', async () => {
  deemix.reprobe();
  assert.equal(deemix.quality().free, false);
  await assert.rejects(deemix.addToQueue('track', '3', { minBitrate: 3 }), /lädt gerade nur MP3 128/);
  assert.equal(deemix.quality().free, true);
});

test('neues Premium wird beim Prüfen erkannt', async () => {
  premium = true;
  deemix.reprobe();
  assert.deepEqual(await deemix.addToQueue('track', '4', { minBitrate: 3 }), ['track_4_3']);
  assert.equal(deemix.quality().free, false);
  assert.equal(deemix.quality().name, 'MP3 320');
});

test('„Premium bis“: abgelaufen → Gratis-Modus, neues Datum → wieder prüfen', () => {
  const now = new Date('2026-12-25T10:00:00');
  assert.equal(deemix.premiumHint('2026-12-24', now).free, true);
  assert.equal(deemix.premiumHint('2027-06-30', now).free, false);
  assert.equal(deemix.premiumHint('', now).free, false);
  // Abgelaufen, dann „Premium prüfen“: die stündliche Prüfung des Datums wirft das nicht wieder um
  deemix.premiumHint('2026-12-24', now);
  deemix.reprobe();
  assert.equal(deemix.premiumHint('2026-12-24', now).free, false);
});
