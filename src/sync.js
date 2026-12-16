// Spotify-Playlists dauerhaft als Jellyfin-Playlists spiegeln.
//
// Ablauf pro Playlist:
//   1. aktuelle Titelliste von Spotify holen und mit Deezer abgleichen (spotify.js)
//   2. fehlende Titel laden: Deezer-Treffer über Deemix (Rückfall YouTube),
//      Titel ohne Deezer-Treffer direkt von YouTube
//   3. Jellyfin-Playlist auf genau die Titel setzen, die schon in der Bibliothek liegen
//
// Schritt 1–2 laufen im festen Takt (SYNC_INTERVAL_HOURS), Schritt 3 zusätzlich nach jedem
// Jellyfin-Scan – so wächst die Playlist mit, während Downloads fertig werden.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { config } from './config.js';
import * as cleanup from './cleanup.js';
import * as deezer from './deezer.js';
import * as downloads from './downloads.js';
import * as imports from './imports.js';
import * as jellyfin from './jellyfin.js';
import * as notify from './notify.js';
import { createGuard, createScanGate, planWrites, shareKey as shareSig } from './playlistwrite.js';
import * as settings from './settings.js';
import * as soundcloud from './soundcloud.js';
import * as spotify from './spotify.js';
import { HttpError, debounce, log, norm, readJson, writeJson } from './util.js';

const FILE = path.join(config.dataDir, 'sync.json');
/** @type {Record<string, {enabled: boolean, mode?: 'mirror'|'keep', history?: object[], jellyfinId?: string, lastRefresh?: number, lastBuild?: number, result?: object, error?: string|null}>} */
let state = {};
const running = new Set();

const save = () => writeJson(FILE, state).catch((err) => log('sync', `Speichern: ${err.message}`));

export async function init() {
  state = await readJson(FILE, {});

  // Playlists aus der .env übernehmen (praktisch ohne Oberfläche, z. B. im Docker-Betrieb).
  // Ein angehängtes "|behalten" schaltet den Modus "Songs behalten" ein.
  for (const entry of config.sync.playlists) {
    const [link, flag] = entry.split('|');
    const ref = spotify.parseLink(link);
    if (!ref) {
      log('sync', `Kein Spotify-Link: ${link}`);
      continue;
    }
    const id = spotify.importId(ref);
    if (!state[id]) state[id] = { enabled: true, mode: /^(behalten|keep)$/i.test(flag ?? '') ? 'keep' : 'mirror' };
    state[id].link = spotify.canonicalLink(ref);
  }
  await save();

  downloads.events.on('scanned', debounce(() => buildAll(), 30000));
  setTimeout(() => refreshAll(), 60 * 1000);
  setInterval(() => refreshAll(), Math.max(1, config.sync.intervalHours) * 60 * 60 * 1000);
}

export function status() {
  return Object.entries(state).map(([id, s]) => {
    let title = null;
    let cover = null;
    try {
      const imp = imports.get(id);
      title = imp.title;
      cover = imp.coverSmall ?? imp.cover ?? null;
    } catch {}
    const { history, lastIds, lastNames, settled, shareApplied, coverTag, coverUrl, jfName, writeFail, ...rest } = s;
    return { id, title, cover, mode: 'mirror', ...rest, share: shareOf(s), kept: history?.length ?? 0, writeError: publicFail(writeFail), waitingForScan: scanGate.waiting().includes(id) };
  });
}

export function get(id) {
  const s = state[id] ?? { enabled: false };
  // Den Verlauf braucht die Oberfläche nicht, nur seine Größe
  const { history, lastIds, lastNames, settled, shareApplied, coverTag, coverUrl, jfName, writeFail, ...rest } = s;
  return { mode: 'mirror', ...rest, writeError: publicFail(writeFail), waitingForScan: scanGate.waiting().includes(id), share: state[id] ? shareOf(s) : undefined, kept: history?.length ?? 0 };
}

/**
 * Modus pro Playlist:
 *   mirror – exakt wie bei Spotify, entfernte Songs fliegen raus (z. B. Charts)
 *   keep   – neue Songs kommen dazu, alte bleiben in der Playlist (z. B. "meine Musik")
 */
export async function setMode(id, mode) {
  if (!['mirror', 'keep'].includes(mode)) throw new HttpError(400, 'mode muss mirror oder keep sein');
  imports.get(id);
  state[id] = { ...(state[id] ?? { enabled: false }), mode };
  // Beim Wechsel auf "behalten" zählt der aktuelle Spotify-Stand als Ausgangspunkt;
  // ein alter Verlauf von früher würde längst entfernte Songs zurückholen
  if (mode === 'mirror') delete state[id].history;
  await save();
  if (state[id].enabled) await build(id).catch((err) => log('sync', `${id}: ${err.message}`));
  return get(id);
}

// --- Deezer- und SoundCloud-Playlists ------------------------------------------

export const sourceImportId = (source, srcId) => `${source}-playlist-${srcId}`;

/** Aktuellen Stand einer Deezer-/SoundCloud-Playlist als Import (gleiche Form wie bei Spotify). */
async function fetchSource(source, srcId) {
  const p = source === 'sc' ? await soundcloud.playlist(srcId) : await deezer.playlist(srcId);
  return {
    id: sourceImportId(source, srcId),
    source,
    kind: 'playlist',
    link: source === 'sc' ? null : `https://www.deezer.com/playlist/${srcId}`,
    title: p.title,
    owner: p.owner ?? '',
    cover: p.cover,
    coverSmall: p.coverSmall ?? p.cover,
    trackCount: p.tracks.length,
    tracks: p.tracks.map((t, i) => ({ ...t, preview: null, position: i })),
    missing: [],
    missingTracks: [],
    complete: true,
    importedAt: Date.now(),
  };
}

/** Deezer- oder SoundCloud-Playlist als Jellyfin-Playlist synchronisieren. Läuft im Hintergrund. */
export async function addSource(source, srcId, mode) {
  if (!['dz', 'sc'].includes(source)) throw new HttpError(400, 'source muss dz oder sc sein');
  const id = sourceImportId(source, String(srcId));
  const s = state[id] ?? {};
  state[id] = { ...s, mode: mode ?? s.mode ?? 'mirror', enabled: true, source, srcId: String(srcId) };
  suggestCache = null;
  if (state[id].mode === 'mirror') delete state[id].history;
  await save();
  refresh(id).catch(() => {});
  return { id, ...get(id) };
}

/**
 * Früher nur als Songs geladene Playlists wiederfinden: Downloads mit Grund "Playlist <Titel>"
 * gruppieren, bei Deezer/SoundCloud nach dem Titel suchen und nur Treffer nehmen, deren
 * Songs zu mind. 80 % mit den geladenen übereinstimmen.
 */
let suggestCache = null;
export async function suggestions({ fresh = false } = {}) {
  // Schon angelegte nie vorschlagen, auch nicht aus dem Zwischenspeicher
  const active = (x) => state[x.source === 'sp' ? x.id : sourceImportId(x.source, x.id)]?.enabled;
  if (!fresh && suggestCache && Date.now() - suggestCache.at < 5 * 60 * 1000) return suggestCache.list.filter((x) => !active(x));
  const groups = new Map();
  for (const j of downloads.list()) {
    const m = /^Playlist (.+)$/.exec(j.reason ?? '');
    if (!m) continue;
    const type = j.type === 'sc' ? 'sc' : 'dz';
    const key = `${type}|${m[1]}`;
    if (!groups.has(key)) groups.set(key, { type, title: m[1], ids: new Set() });
    groups.get(key).ids.add(String(j.id));
  }
  const synced = new Set();
  for (const [id, s] of Object.entries(state)) {
    if (!s.enabled) continue;
    try {
      synced.add(norm(imports.get(id).title));
    } catch {}
  }
  const spImports = imports.list();
  const out = [];
  for (const g of [...groups.values()].slice(0, 30)) {
    if (g.ids.size < 3 || synced.has(norm(g.title))) continue;
    // Kam der Download von einer übernommenen Spotify-Playlist?
    const sp = spImports.find((i) => norm(i.title) === norm(g.title));
    if (sp) {
      out.push({ source: 'sp', id: sp.id, title: sp.title, owner: sp.owner, count: sp.trackCount, cover: sp.coverSmall ?? sp.cover });
      continue;
    }
    try {
      const candidates = (g.type === 'sc' ? (await soundcloud.search(g.title)).playlists : await deezer.searchPlaylists(g.title, 10))
        .filter((c) => norm(c.title) === norm(g.title))
        .slice(0, 3);
      for (const c of candidates) {
        const p = g.type === 'sc' ? await soundcloud.playlist(c.id) : await deezer.playlist(c.id);
        const ids = new Set(p.tracks.map((t) => String(t.id)));
        let hit = 0;
        for (const id of g.ids) if (ids.has(id)) hit++;
        if (hit / g.ids.size >= 0.8) {
          out.push({ source: g.type, id: String(c.id), title: p.title, owner: p.owner, count: p.tracks.length, cover: p.coverSmall ?? p.cover });
          break;
        }
      }
    } catch (err) {
      log('sync', `Vorschlag "${g.title}": ${err.message}`);
    }
  }
  suggestCache = { at: Date.now(), list: out };
  return out.filter((x) => !active(x));
}

/** Sammlung (collection.js) als Jellyfin-Playlist führen. Inhalt liegt als Import vor. */
export async function setCollection(id, enabled) {
  if (!enabled) {
    delete state[id]; // Jellyfin-Playlist bleibt bestehen
  } else {
    state[id] = { mode: 'mirror', ...(state[id] ?? {}), enabled: true, collection: true };
  }
  await save();
  if (enabled) await build(id).catch((err) => log('sync', `${id}: ${err.message}`));
}

/** Spotify-Link direkt synchronisieren (ohne vorherigen Import, z. B. Lieblingssongs). Läuft im Hintergrund. */
export async function addLink(link, mode) {
  const ref = spotify.parseLink(link);
  if (!ref) throw new HttpError(400, 'Kein Spotify-Link');
  const id = spotify.importId(ref);
  const s = state[id] ?? {};
  state[id] = { ...s, mode: mode ?? s.mode ?? 'mirror', enabled: true, link: spotify.canonicalLink(ref) };
  if (state[id].mode === 'mirror') delete state[id].history;
  await save();
  refresh(id).catch(() => {});
  return { id, ...get(id) };
}

export async function setEnabled(id, enabled) {
  const imp = imports.get(id); // wirft 404, wenn es den Import nicht gibt
  state[id] = { mode: 'mirror', ...(state[id] ?? {}), enabled };
  suggestCache = null;
  if (imp.source === 'sp') state[id].link = imp.link;
  await save();
  if (enabled) refresh(id).catch(() => {});
  return get(id);
}

// --- Freigabe: wer sieht die Playlist in Jellyfin? -------------------------------

/** Freigabe der Playlist. Ohne eigene Einstellung: für alle (so wurden ältere Playlists angelegt). */
const shareOf = (s) => s.share ?? { public: true };
/** Voreinstellung – gilt nur für Playlists, die neu angelegt werden. */
const defaultShare = () => (settings.get().sharing.default === 'me' ? { public: false, users: [] } : { public: true });

/** Freigabe bereinigen: { public: true } oder { public: false, users: [andere Nutzer], hideSelf } */
export async function cleanShare(share) {
  if (share?.public !== false) return { public: true };
  const all = await jellyfin.users();
  const valid = new Set(all.filter((u) => !u.self).map((u) => u.id));
  return { public: false, users: [...new Set(share.users ?? [])].filter((u) => valid.has(u)), hideSelf: Boolean(share.hideSelf) };
}

export async function setShare(id, share) {
  const s = state[id];
  if (!s) throw new HttpError(404, 'Playlist wird nicht synchronisiert');
  const clean = await cleanShare(share);
  s.share = clean;
  if (s.jellyfinId) {
    const newId = await jellyfin.applyShare(s.jellyfinId, clean);
    if (newId !== s.jellyfinId) movedTo(s, newId);
    s.shareApplied = JSON.stringify(clean);
  }
  await save();
  return get(id);
}

/** Playlist wurde (fürs Ausblenden) unter dem Hilfskonto neu angelegt: neue ID übernehmen. */
function movedTo(s, newId) {
  s.jellyfinId = newId;
  s.coverTag = null; // Bild wurde mitkopiert; beim nächsten Abgleich wird die neue Kennung übernommen
  if (s.coverUrl && !s.coverLocked) s.coverMigrated = true;
}

/** Spotify neu lesen, Downloads anstoßen, Jellyfin-Playlist aktualisieren. */
export async function refresh(id) {
  if (running.has(id)) return state[id];
  // Sammlungs-Playlists kommen nicht von Spotify – nur neu aufbauen
  if (state[id]?.collection) return build(id).then(() => state[id]);
  running.add(id);
  const s = state[id];
  try {
    let prev = null;
    try {
      prev = imports.get(id);
    } catch {}
    let fresh;
    if (s.source === 'dz' || s.source === 'sc') {
      fresh = await fetchSource(s.source, s.srcId);
    } else {
      fresh = await spotify.importLink(s.link ?? prev?.link);
    }
    // Ohne API (Premium abgelaufen) liefert Spotify nur die ersten ~100 Titel – eine größere
    // Playlist soll dadurch nicht schrumpfen
    const size = (p) => p.tracks.length + (p.missingTracks?.length ?? 0);
    if (prev?.complete && !fresh.complete && size(fresh) < size(prev)) {
      throw new Error(`Spotify liefert gerade nur ${size(fresh)} von ${size(prev)} Titeln (Zugriff gesperrt?)`);
    }
    const playlist = await imports.save(fresh);
    s.lastRefresh = Date.now();

    // Deezer-Titel über Deemix (mit YouTube-Rückfall), SoundCloud über yt-dlp, der Rest direkt über YouTube
    downloads.enqueueMany(playlist.tracks.map((t) => t.id), `Sync ${playlist.title}`, s.source === 'sc' ? 'sc' : 'track').catch(() => {});
    (async () => {
      for (const t of playlist.missingTracks ?? []) {
        await downloads
          .enqueue({ type: 'yt', id: t.id, reason: `Sync ${playlist.title}`, meta: t })
          .catch((err) => log('sync', `${t.artist} – ${t.title}: ${err.message}`));
      }
    })();

    await build(id);
    s.error = null;
  } catch (err) {
    s.error = err.message;
    log('sync', `${id}: ${err.message}`);
    let title = id;
    try {
      title = imports.get(id).title;
    } catch {}
    notify.quiet(`Sync-Fehler: ${title}`, `${err.message}\nDie Playlist bleibt auf dem letzten Stand.`, { tags: ['warning'], dedupe: `sync:${id}:${err.message}` });
  } finally {
    running.delete(id);
    await save();
  }
  return s;
}

/** Jellyfin-Playlist auf den aktuellen Stand der Bibliothek bringen (ohne Spotify zu fragen). */
/** Fehler für die Oberfläche: schlimmster Vorgang, ohne interne Signatur. */
function publicFail(wf) {
  const list = Object.entries(wf ?? {}).map(([op, f]) => ({ op, attempts: f.attempts, paused: f.paused, reason: f.reason ?? null, message: f.message, nextAt: f.nextAt ?? null, at: f.at }));
  if (!list.length) return null;
  return list.sort((a, b) => Number(b.paused) - Number(a.paused))[0];
}

// Schreiben nur bei echter Änderung, höchstens 3 Versuche, nie während eines Jellyfin-Scans
const guard = createGuard();
const scanGate = createScanGate({ isBusy: () => jellyfin.libraryScanRunning(), log: (t) => log('sync', t) });

/** Vorgang (name/share/items) ausführen, Fehler pro Playlist zählen und ggf. pausieren. */
async function guarded(s, label, op, sig, fn) {
  if (!guard.allowed(s.writeFail?.[op], sig)) return false;
  try {
    await fn();
    clearFail(s, op);
    return true;
  } catch (err) {
    recordFail(s, label, op, sig, err);
    return false;
  }
}
function recordFail(s, label, op, sig, err) {
  const f = guard.failure(s.writeFail?.[op], sig, err);
  s.writeFail = { ...(s.writeFail ?? {}), [op]: f };
  if (f.reason !== 'reconnect') log('sync', `${label}: ${op} schreiben fehlgeschlagen (${f.attempts}/3${f.paused ? ', pausiert' : ''}): ${err.message}`);
}
function clearFail(s, op) {
  if (!s.writeFail) return;
  delete s.writeFail[op];
  if (!Object.keys(s.writeFail).length) delete s.writeFail;
}
/** Manueller Abgleich: Fehlerzähler zurücksetzen. */
export function resetFailures(id) {
  if (state[id]) delete state[id].writeFail;
}
// Nach "Mit Jellyfin verbinden": wegen fehlender Verbindung pausierte Vorgänge wieder erlauben
jellyfin.whenConnected(() => {
  for (const s of Object.values(state)) {
    for (const [op, f] of Object.entries(s.writeFail ?? {})) if (f.reason === 'reconnect') clearFail(s, op);
  }
  save();
  buildAll().catch(() => {});
});
const itemsSig = (ids) => createHash('sha1').update(ids.join(',')).digest('hex');

// Nie zwei Aufbauten derselben Playlist gleichzeitig (sonst legen beide eine an)
const building = new Map();
export function build(id) {
  const prev = building.get(id) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => scanGate.run(id, () => buildOnce(id), () => build(id)));
  building.set(id, next);
  next.finally(() => building.get(id) === next && building.delete(id)).catch(() => {});
  return next;
}

/** Playlist mit genau diesem Namen, die keinem anderen Sync gehört (z. B. nach einem Zeitüberschreitungs-Fehler beim Anlegen). */
async function orphanByName(id, name) {
  const owned = new Set(Object.entries(state).filter(([k]) => k !== id).map(([, x]) => x.jellyfinId).filter(Boolean));
  return (await jellyfin.allPlaylists()).find((p) => p.name === name && !owned.has(p.id)) ?? null;
}

async function buildOnce(id) {
  const s = state[id];
  if (!s?.enabled) return;
  const playlist = imports.get(id);
  const current = [...playlist.tracks, ...(playlist.missingTracks ?? [])];
  // Reihenfolge wie bei Spotify; Deezer-Titel und Nur-YouTube-Titel stehen getrennt im Import,
  // deshalb über die Original-Position sortieren, falls vorhanden
  current.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));

  let wanted = current;
  if (s.mode === 'keep') {
    // Alles merken, was je in der Playlist war. Aktuelle Spotify-Titel stehen vorn in
    // Spotify-Reihenfolge, bei Spotify entfernte Titel bleiben dahinter erhalten.
    const key = (t) => `${t.source}:${t.id}`;
    s.history ??= [];
    const known = new Set(s.history.map(key));
    for (const t of current) {
      if (known.has(key(t))) continue;
      s.history.push({ id: t.id, source: t.source, title: t.title, artist: t.artist, artists: t.artists, album: t.album, duration: t.duration });
      known.add(key(t));
    }
    const now = new Set(current.map(key));
    wanted = [...current, ...s.history.filter((t) => !now.has(key(t)))];
  }

  // Bibliothek einmal komplett laden und im Speicher abgleichen. Neue Songs kommen erst nach
  // einem Jellyfin-Scan dazu – danach wird der Index ohnehin verworfen (forgetMatches). Früher
  // galt er nur 30 s: Ein Durchlauf über alle Playlists lud so die ganze Bibliothek dutzendfach.
  const index = await jellyfin.trackIndex({ maxAge: 10 * 60 * 1000 });
  const ids = [];
  const names = new Map();
  let pending = 0;
  for (const t of wanted) {
    const hit = index.find(t);
    if (hit && !ids.includes(hit.id)) {
      ids.push(hit.id);
      names.set(hit.id, `${hit.artist} – ${hit.title}`);
    } else if (!hit) pending++;
  }
  // Fürs Aufräumen: diese Songs stehen gerade in einer Tonspur-Playlist
  cleanup.remember(ids.map((i) => ({ id: i, name: names.get(i) })));
  // Neue Songs melden – erst, wenn die Playlist einmal komplett geladen war (sonst kommt
  // beim Einrichten jede Ankunft einzeln als "neu")
  // Über Künstler – Titel vergleichen: ein Qualitäts-Upgrade bekommt in Jellyfin eine neue ID
  const now = ids.map((i) => names.get(i));
  if (s.lastNames && s.settled) {
    const before = new Set(s.lastNames);
    notify.newSongs(playlist.title, now.filter((n) => !before.has(n)));
  }
  s.lastNames = now;
  delete s.lastIds;
  s.firstBuild ??= Date.now();
  // Einzelne Titel lassen sich evtl. nie laden – nach 3 Stunden gilt die Playlist trotzdem als eingerichtet
  if (!pending || Date.now() - s.firstBuild > 3 * 60 * 60 * 1000) s.settled = true;

  if (!ids.length && !s.jellyfinId) {
    s.result = { total: wanted.length, current: current.length, inLibrary: 0, pending };
    return;
  }
  let currentName = s.jellyfinId ? await jellyfin.playlistName(s.jellyfinId) : null;
  if (currentName === null) {
    // Bevor eine neue angelegt wird: gibt es sie schon (z. B. weil das Anlegen zuletzt zu lange
    // dauerte und Tonspur die Antwort verpasst hat)? Dann diese übernehmen statt zu verdoppeln.
    const found = await orphanByName(id, s.customName ?? s.jfName ?? playlist.title);
    if (found) {
      s.jellyfinId = found.id;
      currentName = found.name;
      s.jfName = found.name;
      log('sync', `${playlist.title}: vorhandene Jellyfin-Playlist übernommen`);
    }
  }
  if (currentName === null && !s.share) s.share = defaultShare();
  const share = shareOf(s);
  const shareKey = JSON.stringify(share);
  if (currentName === null) {
    const name = s.customName ?? playlist.title;
    try {
      s.jellyfinId = await jellyfin.createPlaylist(name, ids, share);
    } catch (err) {
      // Antwort verpasst, aber Jellyfin hat sie evtl. trotzdem angelegt → suchen statt neu anlegen
      await new Promise((r) => setTimeout(r, 5000));
      const found = await orphanByName(id, name);
      if (!found) throw err;
      s.jellyfinId = found.id;
    }
    s.jfName = name;
    s.shareApplied = shareKey;
    await save();
  } else {
    // Inhalt: setPlaylistItems vergleicht mit dem echten Stand und schreibt nur bei Änderung
    await guarded(s, playlist.title, 'items', itemsSig(ids), async () => {
      if (await jellyfin.setPlaylistItems(s.jellyfinId, ids)) log('sync', `${playlist.title}: ${ids.length}/${wanted.length} Titel in Jellyfin`);
    });
    // Name: Tonspur merkt sich, welchen Namen es selbst gesetzt hat (jfName). Weicht der Name in
    // Jellyfin davon ab, hast du umbenannt (z. B. in Manet) – dann bleibt dein Name (customName).
    // Sonst folgt die Playlist dem Titel der Quelle (Spotify/Deezer umbenannt, Kategorie umbenannt).
    s.jfName ??= currentName;
    if (currentName !== s.jfName) {
      s.customName = currentName;
      s.jfName = currentName;
      log('sync', `${playlist.title}: eigener Name „${currentName}“ erkannt – bleibt so`);
    }
    const wantedName = s.customName ?? playlist.title;
    if (planWrites({ wantedName, currentName }).name) {
      await guarded(s, playlist.title, 'name', wantedName, async () => {
        await jellyfin.updatePlaylist(s.jellyfinId, { name: wantedName });
        s.jfName = wantedName;
      });
    }
    // Freigabe: mit dem echten Stand in Jellyfin vergleichen, nur bei Abweichung schreiben
    const sig = shareSig(share);
    if (guard.allowed(s.writeFail?.share, sig)) {
      let actual = null;
      try {
        actual = await jellyfin.playlistShare(s.jellyfinId);
      } catch (err) {
        recordFail(s, playlist.title, 'share', sig, err);
      }
      if (actual) {
        if (planWrites({ wantedShare: share, currentShare: actual }).share) {
          await guarded(s, playlist.title, 'share', sig, async () => {
            // automatisch nie neu anlegen/löschen – die ID bleibt
            await jellyfin.applyShare(s.jellyfinId, share, { allowMove: false });
          });
        } else clearFail(s, 'share');
        if (!s.writeFail?.share) s.shareApplied = shareKey;
      }
    }
  }
  await applyCover(s, playlist);
  s.lastBuild = Date.now();
  s.result = { total: wanted.length, current: current.length, inLibrary: ids.length, pending };
  await save();
}

/**
 * Cover der Quelle (Spotify/Deezer/Sammlung) als Playlist-Bild setzen – aber nie ein Bild
 * überschreiben, das du selbst in Jellyfin gesetzt hast. Tonspur merkt sich die Kennung des
 * Bilds, das es selbst hochgeladen hat; steht dort ein anderes, ist es deins (coverLocked).
 */
async function applyCover(s, playlist) {
  if (s.coverLocked) return;
  try {
    const info = await jellyfin.playlistInfo(s.jellyfinId);
    if (!info) return;
    // Playlists von vor dieser Version (oder gerade umgezogen): Bild stammt von Tonspur, Kennung übernehmen
    if (s.coverUrl && !s.coverTag && info.imageTag) {
      s.coverTag = info.imageTag;
      delete s.coverMigrated;
    }
    if (s.coverTag && info.imageTag && info.imageTag !== s.coverTag) {
      s.coverLocked = true;
      log('sync', `${playlist.title}: eigenes Cover erkannt – wird nicht mehr überschrieben`);
      return;
    }
    if (playlist.cover && (s.coverUrl !== playlist.cover || !info.imageTag)) {
      await jellyfin.setItemImage(s.jellyfinId, playlist.cover);
      s.coverUrl = playlist.cover;
      s.coverTag = (await jellyfin.playlistInfo(s.jellyfinId))?.imageTag ?? null;
    }
  } catch (err) {
    log('sync', `${playlist.title}: Cover nicht gesetzt (${err.message})`);
  }
}

/** Name setzen (eigener Name bleibt dauerhaft) oder mit name=null auf den Titel der Quelle zurück. */
export async function rename(id, name) {
  const s = state[id];
  if (!s?.jellyfinId) throw new HttpError(404, 'Playlist wird nicht synchronisiert');
  const clean = name == null ? null : String(name).trim().slice(0, 200);
  if (clean === '') throw new HttpError(400, 'Name fehlt');
  s.customName = clean;
  let title = clean;
  if (!title) {
    try {
      title = imports.get(id).title;
    } catch {
      title = s.jfName;
    }
  }
  await jellyfin.updatePlaylist(s.jellyfinId, { name: title });
  s.jfName = title;
  await save();
  return get(id);
}

/** Sync-Eintrag zu einer Jellyfin-Playlist (oder null, wenn sie nicht von Tonspur kommt). */
export function byJellyfinId(jfId) {
  const hit = Object.entries(state).find(([, s]) => s.jellyfinId === jfId);
  return hit ? { id: hit[0], ...get(hit[0]) } : null;
}

/**
 * Doppelte Playlists: gleicher Name wie eine von Tonspur geführte Playlist, aber keinem Sync
 * zugeordnet. Entstehen, wenn früher ein Abgleich die bestehende Playlist nicht gefunden hat.
 * Sie werden nicht mehr aktualisiert und können weg.
 */
export async function duplicates() {
  const owned = new Set(Object.values(state).map((x) => x.jellyfinId).filter(Boolean));
  const names = new Set();
  for (const [id, x] of Object.entries(state)) {
    if (!x.jellyfinId) continue;
    let title = null;
    try {
      title = imports.get(id).title;
    } catch {}
    for (const n of [x.customName, x.jfName, title]) if (n) names.add(n);
  }
  return (await jellyfin.allPlaylists()).filter((p) => !owned.has(p.id) && names.has(p.name));
}

export async function removeDuplicates() {
  const list = await duplicates();
  let removed = 0;
  for (const p of list) {
    try {
      await jellyfin.deletePlaylist(p.id);
      removed++;
    } catch (err) {
      log('sync', `Duplikat ${p.name}: ${err.message}`);
    }
  }
  log('sync', `${removed} doppelte Playlists gelöscht`);
  return { removed };
}

/** Sync ganz beenden und vergessen (z. B. weil die Playlist gelöscht wird). */
export async function forget(id) {
  delete state[id];
  await save();
}

/** Eigenes Cover verwerfen: wieder das der Quelle, oder Jellyfins Collage, wenn es keins gibt. */
export async function resetCover(id) {
  const s = state[id];
  if (!s?.jellyfinId) throw new HttpError(404, 'Playlist wird nicht synchronisiert');
  Object.assign(s, { coverLocked: false, coverUrl: null, coverTag: null });
  let playlist = null;
  try {
    playlist = imports.get(id);
  } catch {}
  if (playlist?.cover) await applyCover(s, playlist);
  else await jellyfin.deleteItemImage(s.jellyfinId).catch(() => {});
  await save();
  return get(id);
}

async function refreshAll() {
  for (const [id, s] of Object.entries(state)) {
    if (s.enabled) await refresh(id);
  }
}

async function buildAll() {
  jellyfin.forgetMatches(); // frischer Index nach dem Scan
  for (const [id, s] of Object.entries(state)) {
    if (!s.enabled || running.has(id)) continue;
    await build(id).catch((err) => log('sync', `${id}: ${err.message}`));
  }
}
