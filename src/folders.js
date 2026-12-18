// Ordner für Playlists: Tonspur legt in Jellyfin pro Gruppe eine Sammlung an (Stimmungen,
// Genres, Künstler …) und legt die Playlists hinein. Manet zeigt sie unter Bibliothek →
// Sammlungen – statt 100 Playlists auf einmal etwa 10 Kacheln.
//
// Regeln:
// - Nur Sammlungen, die Tonspur selbst angelegt hat, werden geändert oder gelöscht.
// - Aus einer Sammlung entfernt Tonspur nur Playlists, die es selbst hineingelegt hat.
// - Geschrieben wird nur bei Abweichung. Playlists selbst werden nie angefasst.
// - Für dich ausgeblendete Playlists kommen nicht hinein.
import path from 'node:path';
import { CATEGORIES } from './collection.js';
import { config } from './config.js';
import * as downloads from './downloads.js';
import * as imports from './imports.js';
import * as jellyfin from './jellyfin.js';
import * as sync from './sync.js';
import { HttpError, debounce, log, readJson, writeJson } from './util.js';

const FILE = path.join(config.dataDir, 'folders.json');
const EVERY_MS = 6 * 60 * 60 * 1000;

const CAT_GROUP = { Jahrzehnte: 'Jahrzehnte', Genres: 'Genres', Stimmungen: 'Stimmungen', Aktivitäten: 'Aktivitäten', International: 'Welt', Saison: 'Saison' };
const catGroup = new Map(CATEGORIES.map((c) => [`col-${c.id}`, CAT_GROUP[c.group] ?? 'Sammlung']));
const catByName = new Map(CATEGORIES.map((c) => [`${c.name} (Sammlung)`.toLowerCase(), CAT_GROUP[c.group] ?? 'Sammlung']));

/** Ohne Sync (z. B. Radio ausgeschaltet, Playlist blieb stehen): am Namensmuster erkennen. */
function groupByName(name = '') {
  const n = name.toLowerCase();
  if (catByName.has(n)) return catByName.get(n);
  if (n.startsWith('top: ')) return 'Künstler';
  if (n.startsWith('radio: ')) return 'Künstler-Radio';
  if (n.startsWith('ki: ') || n === 'gefällt mir (finder)' || n === 'entdeckt (ki)' || n.endsWith('(spotify)')) return 'Für dich';
  return 'Eigene Playlists';
}

/** Gruppe einer Playlist anhand ihrer Tonspur-Kennung, sonst am Namen. */
export function groupOf(syncId, name) {
  if (!syncId) return groupByName(name);
  if (catGroup.has(syncId)) return catGroup.get(syncId);
  if (syncId.startsWith('top-')) return 'Künstler';
  if (syncId.startsWith('radio-')) return 'Künstler-Radio';
  if (syncId.startsWith('disc-') || syncId.startsWith('hist-')) return 'Für dich';
  return 'Importiert'; // Spotify, Deezer, SoundCloud
}

/** @type {{enabled: boolean, groups: Record<string, {id: string, items: string[], cover?: boolean}>, lastRun: number|null, lastError: string|null, summary: object[]}} */
let state = { enabled: false, groups: {}, lastRun: null, lastError: null, summary: [] };
let running = null;
const save = () => writeJson(FILE, state).catch((err) => log('ordner', err.message));

export async function init() {
  state = { ...state, ...(await readJson(FILE, {})) };
  const soon = debounce(() => apply().catch(() => {}), 2 * 60 * 1000);
  downloads.events.on('scanned', soon); // neue Playlists nach Downloads einsortieren
  jellyfin.whenConnected(soon);
  setInterval(() => apply().catch(() => {}), EVERY_MS).unref();
  if (state.enabled) setTimeout(() => apply().catch(() => {}), 60 * 1000).unref();
}

/** Wunsch-Zustand: Gruppe → Playlists (Jellyfin-IDs) und ein Cover-Vorschlag. */
async function plan() {
  const playlists = (await jellyfin.allPlaylists()).filter((p) => !p.hidden);
  const groups = new Map();
  for (const p of playlists) {
    const s = sync.byJellyfinId(p.id);
    const name = groupOf(s?.id, p.name);
    if (!groups.has(name)) groups.set(name, { ids: [], cover: null });
    const g = groups.get(name);
    g.ids.push(p.id);
    if (!g.cover && s) {
      try {
        g.cover = imports.get(s.id).cover ?? null;
      } catch {}
    }
  }
  return groups;
}

const RETRY_MS = 10 * 60 * 1000;
const MAX_RETRIES = 3;
let failures = 0;
let retryTimer = null;

const isTimeout = (err) => err?.name === 'TimeoutError' || /timeout|timed out/i.test(err?.message ?? '');

/**
 * Nicht erfasste Sammlung gleichen Namens übernehmen: entsteht, wenn Jellyfin eine Sammlung
 * angelegt hat, die Antwort aber zu spät kam. Nur wenn sie ausschließlich Playlists enthält –
 * eine eigene Sammlung „Genres“ mit Alben bleibt unberührt.
 */
async function adoptable(name, cols, playlistIds) {
  const tracked = new Set(Object.values(state.groups).map((g) => g.id));
  for (const c of cols) {
    if (c.name !== name || tracked.has(c.id)) continue;
    const items = await jellyfin.collectionItems(c.id);
    if (items.every((id) => playlistIds.has(id))) return { id: c.id, items };
  }
  return null;
}

/** Sammlungen an den Wunsch-Zustand angleichen. Fortschritt wird nach jedem Schritt gespeichert. */
export function apply() {
  if (running) return running;
  running = (async () => {
    if (!state.enabled) return status();
    if (!jellyfin.sessionStatus().connected) {
      state.lastError = 'Erst unter Status „Mit Jellyfin verbinden“ – Sammlungen brauchen deinen Benutzer';
      await save();
      return status();
    }
    const summary = [];
    let total = 0;
    try {
      const wanted = await plan();
      total = wanted.size;
      const playlistIds = new Set([...wanted.values()].flatMap((g) => g.ids));
      const cols = await jellyfin.collections();
      const existing = new Set(cols.map((c) => c.id));
      for (const [name, { ids, cover }] of wanted) {
        let g = state.groups[name];
        if (!g?.id || !existing.has(g.id)) {
          const found = await adoptable(name, cols, playlistIds);
          if (found) {
            // Was schon drin ist, gilt als von Tonspur hineingelegt (es sind nur Playlists)
            g = state.groups[name] = { id: found.id, items: found.items, cover: false };
            existing.add(found.id);
            log('ordner', `Sammlung „${name}“ übernommen (${found.items.length} Playlists schon drin)`);
          } else {
            const id = await jellyfin.createCollection(name);
            g = state.groups[name] = { id, items: [], cover: false };
            existing.add(id);
            log('ordner', `Sammlung „${name}“ angelegt`);
          }
          await save();
        }
        const current = new Set(await jellyfin.collectionItems(g.id));
        const add = ids.filter((id) => !current.has(id));
        const want = new Set(ids);
        // Nur entfernen, was Tonspur selbst hineingelegt hat (deine eigenen Ergänzungen bleiben)
        const remove = g.items.filter((id) => !want.has(id) && current.has(id));
        await jellyfin.addToCollection(g.id, add, async (chunk) => {
          g.items = [...new Set([...g.items, ...chunk])];
          await save();
        });
        await jellyfin.removeFromCollection(g.id, remove, async (chunk) => {
          g.items = g.items.filter((id) => !chunk.includes(id));
          await save();
        });
        if (add.length || remove.length) log('ordner', `„${name}“: +${add.length} −${remove.length}`);
        g.items = [...ids];
        if (!g.cover && cover) {
          await jellyfin.setItemImage(g.id, cover).then(() => (g.cover = true), () => {});
        }
        summary.push({ name, count: ids.length });
        await save();
      }
      // Gruppen ohne Playlists: eigene Sammlung löschen, wenn nichts Fremdes drin ist
      for (const [name, g] of Object.entries(state.groups)) {
        if (wanted.has(name)) continue;
        if (existing.has(g.id)) {
          const left = (await jellyfin.collectionItems(g.id)).filter((id) => !g.items.includes(id));
          if (left.length) continue;
          await jellyfin.deleteCollection(g.id);
          log('ordner', `Sammlung „${name}“ gelöscht (keine Playlists mehr)`);
        }
        delete state.groups[name];
      }
      failures = 0;
      Object.assign(state, { lastRun: Date.now(), lastError: null, summary: summary.sort((a, b) => a.name.localeCompare(b.name, 'de')) });
    } catch (err) {
      failures += 1;
      const retry = failures < MAX_RETRIES;
      const done = total ? ` (${summary.length} von ${total} Gruppen fertig)` : '';
      if (err.needsConnect) state.lastError = 'Jellyfin-Zugang ungültig – unter Status neu verbinden';
      else if (isTimeout(err)) {
        state.lastError = `Jellyfin antwortet gerade zu langsam (läuft ein Scan?)${done}. ${retry ? 'Tonspur macht in 10 Minuten automatisch weiter.' : 'Später „Jetzt einsortieren“ tippen.'}`;
      } else state.lastError = `${err.message}${done}`;
      // Bisher Geschafftes als Chips zeigen
      if (summary.length) state.summary = summary.sort((a, b) => a.name.localeCompare(b.name, 'de'));
      log('ordner', `Fehler: ${err.message}${done}`);
      if (retry && !err.needsConnect && !retryTimer) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          apply().catch(() => {});
        }, RETRY_MS);
        retryTimer.unref?.();
      }
    }
    await save();
    return status();
  })().finally(() => {
    running = null;
  });
  return running;
}

/** Per Klick: Wiederholungszähler zurücksetzen und sofort einsortieren. */
export function runNow() {
  failures = 0;
  return apply();
}

/** Ein- oder ausschalten. Aus = Tonspurs Sammlungen löschen (die Playlists bleiben). */
export async function setEnabled(on) {
  if (on) {
    state.enabled = true;
    await save();
    return apply();
  }
  if (!jellyfin.sessionStatus().connected && Object.keys(state.groups).length) {
    throw new HttpError(428, 'Erst unter Status mit Jellyfin verbinden – sonst kann Tonspur die Sammlungen nicht entfernen');
  }
  for (const [name, g] of Object.entries(state.groups)) {
    await jellyfin.deleteCollection(g.id).catch((err) => log('ordner', `„${name}“: ${err.message}`));
  }
  Object.assign(state, { enabled: false, groups: {}, summary: [], lastError: null });
  await save();
  log('ordner', 'Sammlungen entfernt');
  return status();
}

export const status = () => ({ enabled: state.enabled, lastRun: state.lastRun, lastError: state.lastError, groups: state.summary, running: Boolean(running) });
