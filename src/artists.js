// Künstler: Lieblingskünstler per Name eintragen → Top-Songs laden ("Top: Name") und optional
// eine Radio-Playlist ("Radio: Name") aus Deezers Künstler-Radio und den Top-Songs ähnlicher
// Künstler. Geladen wird über die Sammlungs-Warteschlange – vorrangig, in MP3 320, mit Tageslimit.
import path from 'node:path';
import * as collection from './collection.js';
import { config } from './config.js';
import * as deezer from './deezer.js';
import * as imports from './imports.js';
import * as jellyfin from './jellyfin.js';
import { cleanTitle } from './spotify.js';
import * as sync from './sync.js';
import { HttpError, log, norm, readJson, writeJson } from './util.js';

const FILE = path.join(config.dataDir, 'artists.json');
const RADIO_SIZE = 100;
const SIZES = [10, 25, 50, 100];
const topId = (id) => `top-${id}`;
const radioId = (id) => `radio-${id}`;

/** @type {Record<string, {name: string, picture: string|null, top: number, radio: boolean, status: string, count?: number, radioCount?: number, error?: string|null, at?: number, asked?: string}>} */
let list = {};
let busy = false;

const save = () => writeJson(FILE, list).catch((err) => log('künstler', err.message));

export async function init() {
  list = await readJson(FILE, {});
  // Unterbrochenes Zusammenstellen nach Neustart fortsetzen
  if (Object.values(list).some((a) => a.status !== 'ready' && a.status !== 'error')) setTimeout(() => work().catch(() => {}), 20 * 1000);
}

// --- Namen → Deezer-Künstler --------------------------------------------------------

async function resolve(name) {
  const found = await deezer.searchArtists(name, 10);
  if (!found.length) return null;
  const n = norm(name);
  // Exakter Name gewinnt (der mit den meisten Fans), sonst Deezers bester Treffer
  const exact = found.filter((a) => norm(a.name) === n).sort((a, b) => (b.fans ?? 0) - (a.fans ?? 0))[0];
  return { artist: exact ?? found[0], exact: Boolean(exact) };
}

/** Namen (Zeilen oder Komma) hinzufügen. Liefert gefundene und nicht gefundene. */
export async function add(text, { top = 50, radio = true } = {}) {
  if (!SIZES.includes(Number(top))) throw new HttpError(400, `Anzahl: ${SIZES.join(', ')}`);
  const names = [...new Set(String(text ?? '').split(/[\n,;]+/).map((s) => s.replace(/^\s*[-•*\d.)]+\s*/, '').trim()).filter(Boolean))];
  if (!names.length) throw new HttpError(400, 'Keine Namen erkannt');
  if (names.length > 300) throw new HttpError(400, 'Höchstens 300 Künstler auf einmal');
  const added = [];
  const missing = [];
  for (const name of names) {
    const hit = await resolve(name).catch(() => null);
    if (!hit) {
      missing.push(name);
      continue;
    }
    const a = hit.artist;
    const prev = list[a.id];
    list[a.id] = { ...prev, name: a.name, picture: a.pictureSmall ?? a.picture, top: Number(top), radio: Boolean(radio), status: 'waiting', asked: name };
    added.push({ id: a.id, name: a.name, asked: name, exact: hit.exact, fans: a.fans });
  }
  await save();
  work().catch((err) => log('künstler', err.message));
  return { added, missing };
}

export async function update(id, { top, radio } = {}) {
  const a = list[id];
  if (!a) throw new HttpError(404, 'Künstler nicht in der Liste');
  if (top !== undefined) {
    if (!SIZES.includes(Number(top))) throw new HttpError(400, `Anzahl: ${SIZES.join(', ')}`);
    a.top = Number(top);
  }
  if (radio !== undefined) a.radio = Boolean(radio);
  a.status = 'waiting';
  await save();
  work().catch((err) => log('künstler', err.message));
  return status();
}

/**
 * Radio bei allen Künstlern aus: Radio-Songs raus aus der Warteschlange, Sync beenden und auf
 * Wunsch die Radio-Playlists in Jellyfin löschen. Top-Songs und schon geladene Songs bleiben.
 */
export async function radioOffAll({ deletePlaylists = false } = {}) {
  const changes = {};
  let deleted = 0;
  for (const [id, a] of Object.entries(list)) {
    if (!a.radio && !a.radioCount) continue;
    a.radio = false;
    a.radioCount = 0;
    const s = sync.get(radioId(id));
    if (deletePlaylists && s?.jellyfinId) {
      await jellyfin
        .deletePlaylist(s.jellyfinId)
        .then(() => deleted++)
        .catch((err) => log('künstler', `Radio-Playlist ${a.name}: ${err.message}`));
    }
    await sync.setCollection(radioId(id), false);
    changes[radioId(id)] = null;
  }
  await save();
  await collection.setExtras(changes);
  log('künstler', `Radio überall aus (${Object.keys(changes).length} Künstler, ${deleted} Playlists gelöscht)`);
  return { ...status(), radioOff: Object.keys(changes).length, deleted };
}

/** Entfernen: Warteschlange leeren, Sync beenden. Playlists in Jellyfin und geladene Songs bleiben. */
export async function remove(id) {
  if (!list[id]) return status();
  delete list[id];
  await save();
  await sync.setCollection(topId(id), false);
  await sync.setCollection(radioId(id), false);
  await collection.setExtras({ [topId(id)]: null, [radioId(id)]: null });
  return status();
}

/** Neu zusammenstellen (z. B. im jährlichen Premium-Monat): neue Hits, neues Radio. */
export async function refresh(id) {
  for (const [k, a] of Object.entries(list)) if (!id || id === 'all' || k === id) a.status = 'waiting';
  await save();
  work().catch((err) => log('künstler', err.message));
  return status();
}

// --- Zusammenstellen ---------------------------------------------------------------

const songKey = (t) => `${norm(t.artist)}|${norm(cleanTitle(t.title))}`;

function uniq(tracks) {
  const seen = new Set();
  return tracks.filter((t) => {
    const k = songKey(t);
    if (seen.has(k) || t.duration < 60 || t.duration > 15 * 60) return false;
    seen.add(k);
    return true;
  });
}

/** Radio: Deezers Künstler-Radio (dreimal abgerufen, jedes Mal andere Auswahl) und die
 *  Top-5 von bis zu 10 ähnlichen Künstlern – abwechselnd gemischt. */
async function radioMix(id) {
  const radio = [];
  for (let i = 0; i < 3; i++) radio.push(...(await deezer.artistRadio(id).catch(() => [])));
  const similar = [];
  for (const r of await deezer.relatedArtists(id, 10).catch(() => [])) {
    similar.push(...(await deezer.artistTop(r.id, 5).catch(() => [])));
  }
  const a = uniq(radio);
  const b = uniq(similar);
  const mixed = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) mixed.push(...[a[i], b[i]].filter(Boolean));
  return uniq(mixed).slice(0, RADIO_SIZE);
}

function asImport(id, title, tracks, cover) {
  return {
    id,
    source: 'dz',
    kind: 'collection',
    link: null,
    title,
    owner: 'Tonspur',
    cover,
    coverSmall: cover,
    trackCount: tracks.length,
    tracks: tracks.map((t, i) => ({ ...t, preview: null, position: i })),
    missing: [],
    missingTracks: [],
    complete: true,
    importedAt: Date.now(),
  };
}

async function work() {
  if (busy) return;
  busy = true;
  let extras = {};
  // Alle paar Künstler einreihen, damit die Downloads nicht erst nach der ganzen Liste starten
  const flush = async () => {
    if (!Object.keys(extras).length) return;
    const batch = extras;
    extras = {};
    await collection.setExtras(batch).catch((err) => log('künstler', err.message));
  };
  let since = 0;
  try {
    for (const [id, a] of Object.entries(list)) {
      if (a.status === 'ready' || a.status === 'error') continue;
      a.status = 'collecting';
      await save();
      try {
        const full = await deezer.artist(id).catch(() => null);
        const cover = full?.picture ?? a.picture;
        const top = uniq(await deezer.artistTop(id, a.top));
        if (!top.length) throw new Error('keine Songs bei Deezer');
        await imports.save(asImport(topId(id), `Top: ${a.name}`, top, cover));
        await sync.setCollection(topId(id), true);
        extras[topId(id)] = a.name;
        a.count = top.length;
        if (a.radio) {
          const mix = await radioMix(id);
          // Während des Zusammenstellens ausgeschaltet? Dann nichts anlegen.
          if (!list[id]?.radio) throw Object.assign(new Error('Radio ausgeschaltet'), { radioOff: true });
          await imports.save(asImport(radioId(id), `Radio: ${a.name}`, mix, cover));
          await sync.setCollection(radioId(id), mix.length > 0);
          extras[radioId(id)] = `Radio ${a.name}`;
          a.radioCount = mix.length;
        } else {
          await sync.setCollection(radioId(id), false);
          extras[radioId(id)] = null;
          a.radioCount = 0;
        }
        Object.assign(a, { status: 'ready', error: null, at: Date.now() });
        log('künstler', `${a.name}: ${top.length} Top-Songs${a.radio ? `, Radio ${a.radioCount}` : ''}`);
        if (++since >= 5) {
          since = 0;
          await flush();
        }
      } catch (err) {
        if (err.radioOff) {
          Object.assign(a, { status: 'ready', error: null, radioCount: 0, at: Date.now() });
          await save();
          continue;
        }
        Object.assign(a, { status: 'error', error: err.message, at: Date.now() });
        log('künstler', `${a.name}: ${err.message}`);
      }
      await save();
    }
  } finally {
    busy = false;
    await flush();
  }
  // Während des Laufs neu hinzugefügte gleich mit erledigen
  if (Object.values(list).some((a) => a.status === 'waiting')) work().catch(() => {});
}

/**
 * Vorschläge: ähnliche Künstler deiner Favoriten bei Deezer. Wer bei mehreren deiner Künstler
 * als ähnlich gilt, steht oben; bei Gleichstand der mit mehr Fans.
 */
export async function suggestions(limit = 40) {
  const mine = new Set(Object.keys(list));
  const score = new Map();
  for (const [id, a] of Object.entries(list)) {
    for (const r of await deezer.relatedArtists(id, 20).catch(() => [])) {
      if (mine.has(r.id)) continue;
      const s = score.get(r.id) ?? { id: r.id, name: r.name, picture: r.pictureSmall ?? r.picture, fans: r.fans ?? 0, because: [] };
      s.because.push(a.name);
      score.set(r.id, s);
    }
  }
  return [...score.values()].sort((x, y) => y.because.length - x.because.length || y.fans - x.fans).slice(0, limit);
}

/** Vorgeschlagene Künstler direkt per Deezer-ID übernehmen (ohne Namenssuche). */
export async function addById(items, { top = 25, radio = false } = {}) {
  if (!SIZES.includes(Number(top))) throw new HttpError(400, `Anzahl: ${SIZES.join(', ')}`);
  for (const it of items ?? []) {
    if (!it?.id || !it?.name) continue;
    list[it.id] = { ...list[it.id], name: it.name, picture: it.picture ?? null, top: Number(top), radio: Boolean(radio), status: 'waiting', asked: it.name };
  }
  await save();
  work().catch((err) => log('künstler', err.message));
  return status();
}

export function status() {
  const syncs = new Map(sync.status().map((s) => [s.id, s.result]));
  const artists = Object.entries(list)
    .map(([id, a]) => ({
      id,
      ...a,
      inLibrary: syncs.get(topId(id))?.inLibrary ?? 0,
      radioInLibrary: syncs.get(radioId(id))?.inLibrary ?? 0,
    }))
    .sort((x, y) => x.name.localeCompare(y.name, 'de'));
  const ids = Object.keys(list).flatMap((id) => [topId(id), radioId(id)]);
  return { artists, queued: collection.queuedFor(ids), busy, sizes: SIZES };
}
