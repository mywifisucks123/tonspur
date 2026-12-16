// Spotify-Hörhistorie importieren (Datenexport "Erweiterter Streamingverlauf").
//
// Spotify liefert eine ZIP mit JSON-Dateien, ein Eintrag pro Wiedergabe. Tonspur zählt, wie oft
// jeder Song mindestens 30 Sekunden lief, und legt daraus zwei Jellyfin-Playlists an:
//   "Meistgehört (Spotify)"     – alles ab X Wiedergaben, meistgehört zuerst
//   "Wiederentdecken (Spotify)" – davon alles, was seit 2 Jahren nicht mehr lief
// Geladen wird über die Sammlungs-Warteschlange (MP3 320, Tageslimit, vor allen Kategorien);
// Songs, die es bei Deezer nicht gibt, kommen von YouTube.
import { createHash } from 'node:crypto';
import path from 'node:path';
import zlib from 'node:zlib';
import * as collection from './collection.js';
import { config } from './config.js';
import * as downloads from './downloads.js';
import * as imports from './imports.js';
import * as spotify from './spotify.js';
import * as sync from './sync.js';
import { HttpError, log, norm, readJson, writeJson } from './util.js';

const FILE = path.join(config.dataDir, 'history.json');
const MIN_MS = 30 * 1000; // ab 30 s zählt Spotify eine Wiedergabe
const MAX_SONGS = 5000;
const REDISCOVER_MS = 2 * 365 * 24 * 60 * 60 * 1000;
export const TOP_ID = 'hist-top';
export const REDISCOVER_ID = 'hist-rediscover';

/** @type {{importedAt: number, files: string[], streams: number, from: string, to: string, tracks: object[]}|null} */
let data = null;
let job = null; // Fortschritt beim Übernehmen

export async function init() {
  data = await readJson(FILE, null);
}

// --- ZIP lesen (ohne Zusatzpaket: Zentralverzeichnis + Deflate über zlib) -------

function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new HttpError(400, 'Keine gültige ZIP-Datei');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = [];
  for (let n = 0; n < count && buf.readUInt32LE(p) === 0x02014b50; n++) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    files.push({ name, read: () => (method === 8 ? zlib.inflateRawSync(raw) : method === 0 ? raw : null) });
  }
  return files;
}

// --- Auswerten -------------------------------------------------------------------

/** Einträge aus beiden Spotify-Formaten (erweitert und einfach) vereinheitlichen. */
function entries(json) {
  if (!Array.isArray(json)) return [];
  return json
    .map((e) => ({
      title: e.master_metadata_track_name ?? e.trackName ?? null,
      artist: e.master_metadata_album_artist_name ?? e.artistName ?? null,
      album: e.master_metadata_album_album_name ?? '',
      uri: e.spotify_track_uri ?? null,
      ms: e.ms_played ?? e.msPlayed ?? 0,
      ts: e.ts ?? (e.endTime ? `${e.endTime.replace(' ', 'T')}:00Z` : null),
    }))
    .filter((e) => e.title && e.artist); // Podcasts und Hörbücher haben keinen Songtitel
}

/** Hochgeladene Datei (ZIP oder JSON) einlesen. reset = neue Historie, sonst ergänzen. */
export async function upload(buf, { name = '', reset = true } = {}) {
  const jsons = [];
  if (buf.readUInt32LE(0) === 0x04034b50) {
    for (const f of unzip(buf)) {
      if (!/\.json$/i.test(f.name) || !/streaming.?history/i.test(f.name) || /video|podcast/i.test(f.name)) continue;
      jsons.push({ name: f.name, text: f.read()?.toString('utf8') });
    }
  } else {
    jsons.push({ name, text: buf.toString('utf8') });
  }
  if (!jsons.length) throw new HttpError(400, 'In der Datei steckt kein Streamingverlauf (Streaming_History_Audio_….json)');

  const map = new Map(reset || !data ? [] : data.tracks.map((t) => [t.key, { ...t }]));
  let streams = reset || !data ? 0 : data.streams;
  let from = reset ? null : data?.from;
  let to = reset ? null : data?.to;
  const files = reset || !data ? [] : [...data.files];
  for (const j of jsons) {
    let parsed;
    try {
      parsed = JSON.parse(j.text);
    } catch {
      throw new HttpError(400, `${path.basename(j.name)} ist kein gültiges JSON`);
    }
    files.push(path.basename(j.name));
    for (const e of entries(parsed)) {
      streams++;
      if (e.ts && (!from || e.ts < from)) from = e.ts;
      if (e.ts && (!to || e.ts > to)) to = e.ts;
      const key = e.uri ?? `${norm(e.artist)}|${norm(e.title)}`;
      let t = map.get(key);
      if (!t) map.set(key, (t = { key, title: e.title, artist: e.artist, album: e.album, plays: 0, ms: 0, last: null }));
      t.ms += e.ms;
      if (e.ms >= MIN_MS) {
        t.plays++;
        if (e.ts && (!t.last || e.ts > t.last)) t.last = e.ts;
      }
    }
  }
  const tracks = [...map.values()].filter((t) => t.plays > 0).sort((a, b) => b.plays - a.plays || b.ms - a.ms);
  data = { importedAt: Date.now(), files, streams, from, to, tracks, applied: reset ? null : data?.applied ?? null };
  await writeJson(FILE, data);
  log('historie', `${files.length} Dateien, ${streams} Wiedergaben, ${tracks.length} Songs`);
  return status();
}

const THRESHOLDS = [2, 3, 5, 10, 20, 50];

/** Meistgehörte Künstler laut Spotify-Datenexport (Summe der Wiedergaben). */
export function topArtists(limit = 40) {
  if (!data) return [];
  const by = new Map();
  for (const t of data.tracks) {
    const name = String(t.artist ?? '').split(/,\s*/)[0];
    if (!name) continue;
    const a = by.get(norm(name)) ?? { name, plays: 0 };
    a.plays += t.plays ?? 0;
    by.set(norm(name), a);
  }
  return [...by.values()].sort((a, b) => b.plays - a.plays).slice(0, limit);
}

export function status() {
  if (!data) return { loaded: false, job };
  return {
    loaded: true,
    files: data.files.length,
    streams: data.streams,
    from: data.from,
    to: data.to,
    songs: data.tracks.length,
    thresholds: THRESHOLDS.map((n) => ({ min: n, count: Math.min(MAX_SONGS, data.tracks.filter((t) => t.plays >= n).length) })),
    top: data.tracks.slice(0, 15).map(({ title, artist, plays }) => ({ title, artist, plays })),
    applied: data.applied ?? null,
    job,
  };
}

// --- Übernehmen --------------------------------------------------------------------

const stableId = (t) => `sp-${createHash('sha1').update(norm(`${t.artist}|${t.title}`)).digest('hex').slice(0, 16)}`;

export function apply(minPlays) {
  if (!data) throw new HttpError(400, 'Erst den Spotify-Datenexport hochladen');
  if (job?.running) throw new HttpError(409, 'Läuft schon');
  const n = Number(minPlays);
  if (!Number.isInteger(n) || n < 1 || n > 1000) throw new HttpError(400, 'Mindestanzahl: 1 bis 1000');
  const selected = data.tracks.filter((t) => t.plays >= n).slice(0, MAX_SONGS);
  job = { running: true, total: selected.length, done: 0, found: 0, minPlays: n };
  run(selected, n).catch((err) => {
    log('historie', err.message);
    job = { ...job, running: false, error: err.message };
  });
  return status();
}

async function run(selected, minPlays) {
  const matched = [];
  const missing = [];
  // Abgleich mit Deezer (Treffer werden gemerkt, ein zweiter Lauf geht schnell)
  let next = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (next < selected.length) {
        const i = next++;
        const t = selected[i];
        const hit = await spotify.findOnDeezer({ title: t.title, artist: t.artist, artists: [t.artist] }).catch(() => null);
        if (hit) {
          matched[i] = { ...hit, preview: null, position: i };
          job.found++;
        } else {
          missing[i] = { id: stableId(t), source: 'sp', title: t.title, artist: t.artist, album: t.album ?? '', duration: 0, cover: null, position: i };
        }
        job.done++;
      }
    }),
  );
  spotify.saveMatches();
  const tracks = matched.filter(Boolean);
  const missingTracks = missing.filter(Boolean);
  const cutoff = new Date(Date.now() - REDISCOVER_MS).toISOString();
  const lastOf = new Map(selected.map((t, i) => [i, t.last]));
  const old = (t) => (lastOf.get(t.position) ?? '') < cutoff;

  const base = { source: 'sp', kind: 'history', link: null, owner: 'Spotify-Historie', cover: null, coverSmall: null, missing: missingTracks.map((t) => `${t.artist} – ${t.title}`), complete: true, importedAt: Date.now() };
  await imports.save({ ...base, id: TOP_ID, title: 'Meistgehört (Spotify)', trackCount: tracks.length, tracks, missingTracks });
  const reTracks = tracks.filter(old);
  const reMissing = missingTracks.filter(old);
  await imports.save({ ...base, id: REDISCOVER_ID, title: 'Wiederentdecken (Spotify)', trackCount: reTracks.length, tracks: reTracks, missingTracks: reMissing, missing: reMissing.map((t) => `${t.artist} – ${t.title}`) });

  // Als Jellyfin-Playlists führen (wie Sammlungen: kein Spotify-Abruf, nur neu aufbauen)
  await sync.setCollection(TOP_ID, true);
  await sync.setCollection(REDISCOVER_ID, reTracks.length + reMissing.length > 0);

  // Deezer-Treffer über die Sammlungs-Warteschlange (vorrangig), der Rest direkt von YouTube
  await collection.setExtra(TOP_ID, 'Spotify-Historie');
  (async () => {
    for (const t of missingTracks) {
      await downloads.enqueue({ type: 'yt', id: t.id, reason: 'Spotify-Historie', meta: t }).catch(() => {});
    }
  })();

  data.applied = { at: Date.now(), minPlays, found: tracks.length, youtube: missingTracks.length, rediscover: reTracks.length + reMissing.length };
  await writeJson(FILE, data);
  job = { ...job, running: false };
  log('historie', `${tracks.length} bei Deezer, ${missingTracks.length} über YouTube, ${data.applied.rediscover} zum Wiederentdecken`);
}
