// Deemix aufräumen (src/downloads.js): nur fertige Einträge mit vorhandener Datei, dauerhaft
// gespeichert – und ein aufgeräumter Song wird nicht erneut heruntergeladen. Start: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tonspur-deemix-'));
Object.assign(process.env, {
  DATA_DIR: path.join(tmp, 'data'),
  MUSIC_DIR: path.join(tmp, 'music'),
  JELLYFIN_URL: 'http://jellyfin.test',
  JELLYFIN_API_KEY: 'k',
  DEEMIX_URL: 'http://deemix.test',
  DEEMIX_ARL: 'arl',
  DEEZER_API_URL: 'http://deezer.test',
  DEEMIX_CLEAN_MS: '999999999',
});
await fs.mkdir(path.join(process.env.MUSIC_DIR, 'Band 5', 'Album'), { recursive: true });
await fs.writeFile(path.join(process.env.MUSIC_DIR, 'Band 5', 'Album', 'Song 5.mp3'), 'x');

// Deemix: fertig mit Datei (5), fertig ohne Datei (6), fehlgeschlagen (7), läuft (8)
const deemixQueue = {
  track_5_3: { status: 'completed', title: 'Song 5', artist: 'Band 5' },
  track_6_3: { status: 'completed', title: 'Song 6', artist: 'Band 6' },
  track_7_3: { status: 'failed', title: 'Song 5', artist: 'Band 5' },
  track_8_3: { status: 'downloading', title: 'Song 5', artist: 'Band 5' },
};
const calls = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  const call = `${opts.method ?? 'GET'} ${u.host}${u.pathname}`;
  calls.push(call);
  const ok = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  if (u.host === 'deemix.test') {
    if (u.pathname === '/api/getQueue') return ok({ queue: deemixQueue });
    if (u.pathname === '/api/removeFromQueue') {
      delete deemixQueue[u.searchParams.get('uuid')];
      return ok({ result: true });
    }
    if (u.pathname === '/api/loginArl') return ok({ status: 1 });
    if (u.pathname === '/api/addToQueue') return ok({ result: true, data: { obj: [{ uuid: 'track_5_3' }] } });
    return ok({});
  }
  if (u.host === 'deezer.test') return ok({ id: 5, title: 'Song 5', duration: 200, artist: { id: 1, name: 'Band 5' }, album: { id: 2, title: 'Album' } });
  if (u.host === 'jellyfin.test') {
    if (u.pathname === '/Users') return ok([{ Id: 'u1', Name: 'tim', Policy: { IsAdministrator: true } }]);
    if (u.pathname === '/Library/VirtualFolders') return ok([]);
    if (u.pathname === '/Items' && u.searchParams.get('Ids')) return ok({ Items: [{ Id: 'i5', Path: '/media/music/Band 5/Album/Song 5.mp3' }, { Id: 'i6', Path: '/media/music/Band 6/Album/Song 6.mp3' }] });
    if (u.pathname === '/Items' && u.searchParams.get('searchTerm')) return ok({ Items: [] }); // Jellyfin-Suche kennt nichts
    if (u.pathname === '/Items') return ok({ TotalRecordCount: 2, Items: [{ Id: 'i5', Name: 'Song 5', Artists: ['Band 5'], RunTimeTicks: 2e9 }, { Id: 'i6', Name: 'Song 6', Artists: ['Band 6'], RunTimeTicks: 2e9 }] });
    return ok({});
  }
  throw new Error(`unerwartet: ${url}`);
};

const downloads = await import('../src/downloads.js');
await downloads.init();

test('nur fertige Einträge mit vorhandener Datei werden entfernt – und vorher dauerhaft gespeichert', async () => {
  await downloads._test.cleanDeemix();
  assert.ok(!deemixQueue.track_5_3, 'fertig + Datei vorhanden → entfernt');
  assert.ok(deemixQueue.track_6_3, 'fertig, aber Datei fehlt → bleibt');
  assert.ok(deemixQueue.track_7_3, 'fehlgeschlagen → bleibt');
  assert.ok(deemixQueue.track_8_3, 'läuft → bleibt');
  const saved = JSON.parse(await fs.readFile(path.join(process.env.DATA_DIR, 'downloaded.json'), 'utf8'));
  assert.ok(saved['track:5'], 'als fertig dauerhaft gespeichert');
  assert.ok(!saved['track:6']);
});

test('ein aufgeräumter Song wird nicht erneut heruntergeladen', async () => {
  const before = calls.filter((c) => c.endsWith('/api/addToQueue')).length;
  const job = await downloads.enqueue({ type: 'track', id: '5', reason: 'Test' });
  assert.equal(job.status, 'skipped');
  assert.equal(calls.filter((c) => c.endsWith('/api/addToQueue')).length, before, 'Deemix wurde nicht beauftragt');
  assert.ok(!calls.some((c) => c.startsWith('GET deezer.test')), 'nicht einmal bei Deezer nachgefragt');
});

test('nicht entfernbare Einträge blockieren das Aufräumen nicht (werden erst später neu geprüft)', async () => {
  deemixQueue.track_9_3 = { status: 'completed', title: 'Song 5', artist: 'Band 5' }; // neu, Datei vorhanden
  await downloads._test.cleanDeemix();
  assert.ok(!deemixQueue.track_9_3, 'neuer Eintrag wird entfernt');
  assert.ok(deemixQueue.track_6_3, 'Eintrag ohne Datei bleibt');
  const before = calls.length;
  await downloads._test.cleanDeemix();
  assert.ok(!calls.slice(before).some((c) => c.includes('jellyfin.test')), 'track_6 wird nicht jede Minute neu geprüft');
});
