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
import * as ai from './openrouter.js';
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

// --- Ordner nach Stimmung, Richtung, Sprache, Jahrzehnt (wie die Kategorien bei Spotify/Deezer) ---
// Eine Playlist kann in mehreren Ordnern stecken (z. B. Party + Deutschrap + Deutsch).
export const TAXONOMY = [
  ...['Party', 'Gute Laune', 'Chill', 'Romantik & Sensual', 'Traurig & Melancholisch', 'Workout & Motivation', 'Fokus', 'Unterwegs', 'Feierabend & Dinner', 'Sommer', 'Feiertage'].map((name) => ({ name, axis: 'Stimmung & Anlass' })),
  ...['Pop', 'Hip-Hop & Rap', 'Deutschrap', 'R&B, Soul & Funk', 'Dance & Electro', 'Latin', 'Reggae & Dancehall', 'Rock & Indie', 'Schlager', 'Jazz, Klassik & Film', 'Country & Akustik'].map((name) => ({ name, axis: 'Richtung' })),
  ...['Deutsch', 'Arabisch', 'Türkisch'].map((name) => ({ name, axis: 'Sprache' })),
  ...['Oldies', '80er', '90er', '2000er', '2010er', '2020er'].map((name) => ({ name, axis: 'Jahrzehnt' })),
  ...['Künstler', 'Künstler-Radio', 'Weitere'].map((name) => ({ name, axis: 'Sonstiges' })),
];
const TAG_NAMES = new Set(TAXONOMY.map((t) => t.name));
const AI_TAGS = TAXONOMY.filter((t) => t.axis !== 'Sonstiges');
const ORDER = new Map(TAXONOMY.map((t, i) => [t.name, i]));

// Tonspurs eigene Sammlungs-Kategorien: feste Zuordnung, keine KI nötig
const CAT_TAGS = {
  '60s': ['Oldies'], '70s': ['Oldies'], '80s': ['80er'], '90s': ['90er'], '00s': ['2000er'], '10s': ['2010er'], '20s': ['2020er'],
  pop: ['Pop'], rock: ['Rock & Indie'], indie: ['Rock & Indie'], metal: ['Rock & Indie'], hiphop: ['Hip-Hop & Rap'],
  deutschrap: ['Deutschrap', 'Deutsch'], dance: ['Dance & Electro'], electronic: ['Dance & Electro'], rnb: ['R&B, Soul & Funk'],
  funk: ['R&B, Soul & Funk'], deutschpop: ['Pop', 'Deutsch'], schlager: ['Schlager', 'Party', 'Deutsch'], reggae: ['Reggae & Dancehall'],
  latin: ['Latin'], chill: ['Chill'], jazz: ['Jazz, Klassik & Film'], classical: ['Jazz, Klassik & Film'], film: ['Jazz, Klassik & Film'],
  country: ['Country & Akustik'], acoustic: ['Country & Akustik'], happy: ['Gute Laune'], sad: ['Traurig & Melancholisch'],
  lonely: ['Traurig & Melancholisch'], romantic: ['Romantik & Sensual'], sensual: ['Romantik & Sensual'], party: ['Party'],
  motivation: ['Workout & Motivation'], gym: ['Workout & Motivation'], running: ['Workout & Motivation', 'Unterwegs'],
  relax: ['Chill'], sleep: ['Chill'], morning: ['Chill'], roadtrip: ['Unterwegs'], hiking: ['Unterwegs'], focus: ['Fokus'],
  cooking: ['Feierabend & Dinner'], afterwork: ['Feierabend & Dinner'], summer: ['Sommer'],
  christmas: ['Feiertage'], newyear: ['Feiertage', 'Party'], carnival: ['Feiertage', 'Party'],
  arabic_classic: ['Arabisch', 'Oldies'], arabic_2000s: ['Arabisch'], arabic_new: ['Arabisch'], turkish_classic: ['Türkisch', 'Oldies'], turkish_new: ['Türkisch'],
};
const catTagsByName = new Map(CATEGORIES.map((c) => [`${c.name} (Sammlung)`.toLowerCase(), CAT_TAGS[c.id]]));

/** Feste Zuordnung ohne KI, sonst null (dann entscheidet die KI oder du). */
export function fixedTags(syncId, name = '') {
  const n = name.toLowerCase();
  if (syncId?.startsWith('top-') || n.startsWith('top: ')) return ['Künstler'];
  if (syncId?.startsWith('radio-') || n.startsWith('radio: ')) return ['Künstler-Radio'];
  if (syncId?.startsWith('col-')) return CAT_TAGS[syncId.slice(4)] ?? null;
  return catTagsByName.get(n) ?? null;
}

/**
 * @type {{enabled: boolean, mode: 'mood'|'source', groups: Record<string, {id: string, items: string[], cover?: boolean}>,
 *   tags: Record<string, {o: string[], n: string}>, manual: Record<string, string[]>, assign: Record<string, string[]>,
 *   lastRun: number|null, lastError: string|null, aiError: string|null, summary: object[]}}
 */
let state = { enabled: false, mode: 'mood', groups: {}, tags: {}, manual: {}, assign: {}, lastRun: null, lastError: null, aiError: null, summary: [] };
let running = null;
const save = () => writeJson(FILE, state).catch((err) => log('ordner', err.message));
let soon = () => {};
const soonEdit = debounce(() => apply().catch(() => {}), 15 * 1000); // nach eigener Zuordnung zügig übernehmen

export async function init() {
  state = { ...state, ...(await readJson(FILE, {})) };
  soon = debounce(() => apply().catch(() => {}), 2 * 60 * 1000);
  downloads.events.on('scanned', soon); // neue Playlists nach Downloads einsortieren
  jellyfin.whenConnected(soon);
  setInterval(() => apply().catch(() => {}), EVERY_MS).unref();
  if (state.enabled) setTimeout(() => apply().catch(() => {}), 60 * 1000).unref();
}

/** Bis zu 10 Beispielsongs „Künstler – Titel“ – aus Tonspurs Import, sonst aus Jellyfin. */
async function sample(p, s) {
  if (s) {
    try {
      const t = imports.get(s.id).tracks ?? [];
      if (t.length) return t.slice(0, 10).map((x) => `${x.artist} – ${x.title}`);
    } catch {}
  }
  const tracks = await jellyfin.playlistSample(p.id, 10).catch(() => []);
  return tracks.map((x) => `${x.artist} – ${x.title}`);
}

const SYSTEM = 'Du bist Musikredakteur bei einem Streamingdienst und sortierst Playlists in Ordner wie die Kategorien bei Spotify oder Deezer (Stimmungen, Genres, Sprachen, Jahrzehnte). Du antwortest ausschließlich mit JSON.';

/** Playlists ohne feste oder eigene Zuordnung per KI einordnen (nur neue oder umbenannte). */
async function classify(open) {
  const todo = open.filter(({ p }) => state.tags[p.id]?.n !== p.name);
  if (!todo.length || !ai.isConfigured()) return;
  const axes = [...new Set(AI_TAGS.map((t) => t.axis))].map((axis) => `${axis}: ${AI_TAGS.filter((t) => t.axis === axis).map((t) => t.name).join(' | ')}`).join('\n');
  for (let i = 0; i < todo.length; i += 30) {
    const batch = todo.slice(i, i + 30);
    const lines = [];
    for (const [k, { p, s }] of batch.entries()) {
      const songs = await sample(p, s);
      lines.push(`${k}. "${p.name}"${songs.length ? ` – ${songs.join('; ')}` : ''}`);
    }
    try {
      const res = await ai.askJson({
        system: SYSTEM,
        temperature: 0.2,
        maxTokens: 3000,
        user: `Ordner (nur diese Namen, exakt so geschrieben):
${axes}

Regeln: Pro Playlist 1 bis 3 Ordner. Höchstens 1 aus „Stimmung & Anlass“, höchstens 1 aus „Richtung“ (Deutschrap statt Hip-Hop & Rap, wenn überwiegend deutsch). „Sprache“ nur, wenn die Songs überwiegend auf Deutsch, Arabisch oder Türkisch sind. „Jahrzehnt“ nur, wenn eine Ära klar dominiert. Entscheide nach den Songs, nicht nur nach dem Namen.

Playlists:
${lines.join('\n')}

Format: {"r":[{"i":0,"o":["Party","Hip-Hop & Rap"]}]}`,
      });
      for (const r of res?.r ?? []) {
        const item = batch[Number(r.i)];
        if (!item) continue;
        const o = [...new Set((r.o ?? []).filter((t) => TAG_NAMES.has(t) && AI_TAGS.some((x) => x.name === t)))].slice(0, 3);
        if (o.length) state.tags[item.p.id] = { o, n: item.p.name };
      }
      state.aiError = null;
      await save();
    } catch (err) {
      // KI-Fehler (Guthaben, Schlüssel) stoppen nicht das Einsortieren – die Playlists landen vorerst in „Weitere“
      state.aiError = err.message;
      log('ordner', `KI-Einordnung: ${err.message}`);
      return;
    }
  }
}

/** Wunsch-Zustand: Ordner → Playlists (Jellyfin-IDs) und ein Cover-Vorschlag. */
async function plan() {
  const playlists = (await jellyfin.allPlaylists()).filter((p) => !p.hidden);
  const rows = playlists.map((p) => ({ p, s: sync.byJellyfinId(p.id) }));
  if (state.mode === 'mood') {
    await classify(rows.filter(({ p, s }) => !state.manual[p.id] && !fixedTags(s?.id, p.name)));
  }
  const groups = new Map();
  const assign = {};
  for (const { p, s } of rows) {
    const names = state.mode === 'mood'
      ? state.manual[p.id] ?? fixedTags(s?.id, p.name) ?? state.tags[p.id]?.o ?? ['Weitere']
      : [groupOf(s?.id, p.name)];
    assign[p.id] = names;
    for (const name of names) {
      if (!groups.has(name)) groups.set(name, { ids: [], cover: null });
      const g = groups.get(name);
      g.ids.push(p.id);
      if (!g.cover && s) {
        try {
          g.cover = imports.get(s.id).cover ?? null;
        } catch {}
      }
    }
  }
  state.assign = assign;
  return groups;
}

const sortGroups = (list) => list.sort((a, b) => (ORDER.get(a.name) ?? 999) - (ORDER.get(b.name) ?? 999) || a.name.localeCompare(b.name, 'de'));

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
      Object.assign(state, { lastRun: Date.now(), lastError: null, summary: sortGroups(summary) });
    } catch (err) {
      failures += 1;
      const retry = failures < MAX_RETRIES;
      const done = total ? ` (${summary.length} von ${total} Gruppen fertig)` : '';
      if (err.needsConnect) state.lastError = 'Jellyfin-Zugang ungültig – unter Status neu verbinden';
      else if (isTimeout(err)) {
        state.lastError = `Jellyfin antwortet gerade zu langsam (läuft ein Scan?)${done}. ${retry ? 'Tonspur macht in 10 Minuten automatisch weiter.' : 'Später „Jetzt einsortieren“ tippen.'}`;
      } else state.lastError = `${err.message}${done}`;
      // Bisher Geschafftes als Chips zeigen
      if (summary.length) state.summary = sortGroups(summary);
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

/** Einteilung wechseln: 'mood' (Stimmung, Richtung, Sprache, Jahrzehnt – mit KI) oder 'source' (nach Herkunft). */
export function setMode(mode) {
  if (!['mood', 'source'].includes(mode)) throw new HttpError(400, 'Unbekannte Einteilung');
  state.mode = mode;
  failures = 0;
  return save().then(() => apply());
}

/** Alle KI-Zuordnungen verwerfen und neu einordnen lassen (deine eigenen bleiben). */
export function reclassify() {
  state.tags = {};
  failures = 0;
  return save().then(() => apply());
}

/** Eigene Zuordnung einer Playlist; null = wieder automatisch. */
export async function setTags(id, tags) {
  if (!id) throw new HttpError(400, 'Playlist fehlt');
  if (tags == null) delete state.manual[id];
  else {
    const clean = [...new Set(tags.filter((t) => TAG_NAMES.has(t)))];
    if (!clean.length) throw new HttpError(400, 'Mindestens einen Ordner wählen');
    state.manual[id] = clean;
    state.assign[id] = clean;
  }
  await save();
  if (state.enabled) soonEdit();
  return status();
}

export const status = () => ({
  enabled: state.enabled,
  mode: state.mode,
  ai: ai.isConfigured(),
  aiError: state.aiError,
  lastRun: state.lastRun,
  lastError: state.lastError,
  groups: state.summary,
  running: Boolean(running),
  taxonomy: TAXONOMY,
  assign: state.assign,
  manual: Object.keys(state.manual),
});
