// Jellyfin: Bibliothek durchsuchen, Songs streamen, Scan anstoßen.
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { config } from './config.js';
import { exists } from './media.js';
import { HttpError, TtlCache, log, norm, readJson, writeJson } from './util.js';

const { url: BASE, apiKey } = config.jellyfin;
const cache = new TtlCache(60 * 1000, 500);

export const isConfigured = () => Boolean(apiKey);

export function authHeaders() {
  return {
    Authorization: `MediaBrowser Client="Tonspur", Device="Mac Mini", DeviceId="tonspur-backend", Version="1.0.0", Token="${apiKey}"`,
  };
}

async function jf(path, { method = 'GET', timeout = 8000, body, token } = {}) {
  if (!apiKey) throw new HttpError(503, 'JELLYFIN_API_KEY fehlt');
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(token ? tokenHeaders(token) : authHeaders()),
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new HttpError(res.status === 401 ? 502 : res.status, `Jellyfin ${res.status} ${path}`);
  if (res.status === 204) return null;
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

let userIdPromise;
export function userId() {
  if (config.jellyfin.userId) return Promise.resolve(config.jellyfin.userId);
  userIdPromise ??= jf('/Users')
    .then((users) => {
      const user = users.find((u) => u.Policy?.IsAdministrator) ?? users[0];
      if (!user) throw new HttpError(502, 'Kein Jellyfin-User gefunden');
      log('jellyfin', `nutze User "${user.Name}"`);
      return user.Id;
    })
    .catch((err) => {
      userIdPromise = undefined;
      throw err;
    });
  return userIdPromise;
}

const FIELDS = 'Fields=PrimaryImageAspectRatio,DateCreated,ProductionYear';

// Tonspur arbeitet nur mit der Musikbibliothek (Ordner /media/music). Weitere Bibliotheken vom
// Typ Musik – z. B. YouTube-Audio von Pinchflat – bleiben außen vor: keine Songtexte, kein
// Qualitäts-Upgrade, nicht in der Suche. JELLYFIN_MUSIC_LIBRARY_ID legt sie fest.
let library = null;
export function musicLibrary() {
  if (config.jellyfin.libraryId) return Promise.resolve(config.jellyfin.libraryId);
  if (library && Date.now() - library.at < 10 * 60 * 1000) return library.promise;
  const promise = jf('/Library/VirtualFolders')
    .then((list) => {
      const music = (list ?? []).filter((f) => f.CollectionType === 'music');
      if (music.length <= 1) return music[0]?.ItemId ?? null;
      const hit = music.find((f) => (f.Locations ?? []).some((l) => /[\\/]media[\\/]music[\\/]?$/.test(l)));
      return hit?.ItemId ?? null;
    })
    .catch(() => null);
  library = { at: Date.now(), promise };
  return promise;
}
const scope = async () => {
  const id = await musicLibrary();
  return id ? `&ParentId=${encodeURIComponent(id)}` : '';
};

async function items(query) {
  const uid = await userId();
  const parent = /ParentId=/.test(query) ? '' : await scope();
  const res = await jf(`/Items?userId=${uid}&Recursive=true&${FIELDS}&${query}${parent}`);
  return res?.Items ?? [];
}

const image = (id) => (id ? `/api/jf/image/${id}` : null);

export function mapTrack(i) {
  const coverId = i.AlbumPrimaryImageTag ? i.AlbumId : i.ImageTags?.Primary ? i.Id : null;
  return {
    id: i.Id,
    source: 'jf',
    title: i.Name,
    artist: i.Artists?.length ? i.Artists.join(', ') : i.AlbumArtist ?? '',
    artistId: null,
    album: i.Album ?? '',
    albumId: i.AlbumId ?? null,
    cover: image(coverId),
    coverSmall: image(coverId),
    duration: i.RunTimeTicks ? Math.round(i.RunTimeTicks / 1e7) : 0,
    preview: null,
    local: true,
  };
}

export function mapAlbum(i) {
  return {
    id: i.Id,
    source: 'jf',
    title: i.Name,
    artist: i.AlbumArtist ?? i.Artists?.join(', ') ?? '',
    artistId: null,
    cover: i.ImageTags?.Primary ? image(i.Id) : null,
    coverSmall: i.ImageTags?.Primary ? image(i.Id) : null,
    year: i.ProductionYear ? String(i.ProductionYear) : null,
  };
}

export async function searchTracks(term, limit = 25) {
  if (!term) return [];
  const list = await items(
    `IncludeItemTypes=Audio&Limit=${limit}&searchTerm=${encodeURIComponent(term)}`,
  );
  return list.map(mapTrack);
}

export async function recentAlbums(limit = 40) {
  const list = await items(
    `IncludeItemTypes=MusicAlbum&SortBy=DateCreated&SortOrder=Descending&Limit=${limit}`,
  );
  return list.map(mapAlbum);
}

export async function album(id) {
  const uid = await userId();
  const [meta, tracks] = await Promise.all([
    jf(`/Items?userId=${uid}&Ids=${encodeURIComponent(id)}&${FIELDS}`),
    items(
      `ParentId=${encodeURIComponent(id)}&IncludeItemTypes=Audio&SortBy=ParentIndexNumber,IndexNumber,SortName`,
    ),
  ]);
  const a = meta?.Items?.[0];
  if (!a) throw new HttpError(404, 'Album nicht gefunden');
  return { ...mapAlbum(a), tracks: tracks.map(mapTrack) };
}

/** Prüft, ob ein Deezer-Track schon in Jellyfin liegt. */
export function matches(dzTrack, jfTrack) {
  const t1 = norm(dzTrack.title);
  const t2 = norm(jfTrack.title);
  if (!t1 || t1 !== t2) return false;
  const artist = norm(dzTrack.artist);
  const artistOk = artist && norm(jfTrack.artist).includes(artist);
  const durOk =
    dzTrack.duration && jfTrack.duration && Math.abs(dzTrack.duration - jfTrack.duration) <= 4;
  return Boolean(artistOk || durOk);
}

export async function findLocal(dzTrack) {
  if (!isConfigured()) return null;
  return cache.wrap(`match:${dzTrack.id}`, async () => {
    const cleaned = dzTrack.title.replace(/\s*[([].*?[)\]]\s*/g, ' ').trim();
    let found = await searchTracks(cleaned, 30);
    if (!found.length) {
      const short = cleaned.split(/\s+/).slice(0, 3).join(' ');
      if (short !== cleaned) found = await searchTracks(short, 50);
    }
    return found.find((t) => matches(dzTrack, t)) ?? null;
  });
}

export function forgetMatches() {
  cache.map.clear();
  indexCache = null;
}

/** Größe der Bibliothek, ohne darauf zu warten: letzter bekannter Wert, frischt im Hintergrund auf. */
let sizeRefresh = null;
export function librarySizeCached() {
  if ((!indexCache || Date.now() - indexCache.at > 5 * 60 * 1000) && !sizeRefresh) {
    sizeRefresh = trackIndex({ maxAge: 5 * 60 * 1000 })
      .catch(() => null)
      .finally(() => (sizeRefresh = null));
  }
  return indexCache?.size ?? null;
}

// Alle Songs auf einmal laden und im Speicher abgleichen – bei großen Playlists (Sammlung,
// Lieblingssongs) viel schneller als jeden Song einzeln in Jellyfin zu suchen.
let indexCache = null;
export async function trackIndex({ maxAge = 30000 } = {}) {
  if (indexCache && Date.now() - indexCache.at < maxAge) return indexCache;
  const uid = await userId();
  const byTitle = new Map();
  const parent = await scope();
  for (let start = 0; ; start += 1000) {
    const res = await jf(
      `/Items?userId=${uid}&Recursive=true&IncludeItemTypes=Audio&StartIndex=${start}&Limit=1000&EnableUserData=false&EnableImages=false${parent}`,
      { timeout: 60000 },
    );
    const list = res?.Items ?? [];
    for (const i of list) {
      const t = mapTrack(i);
      const k = norm(t.title);
      if (!byTitle.has(k)) byTitle.set(k, []);
      byTitle.get(k).push(t);
    }
    if (!list.length || start + list.length >= (res.TotalRecordCount ?? 0)) break;
  }
  indexCache = {
    at: Date.now(),
    size: [...byTitle.values()].reduce((n, l) => n + l.length, 0),
    find: (track) => (byTitle.get(norm(track.title)) ?? []).find((c) => matches(track, c)) ?? null,
  };
  return indexCache;
}

export function streamUrl(id) {
  const safe = encodeURIComponent(id);
  if (config.jellyfin.streamMode === 'mp3') {
    return `${BASE}/Audio/${safe}/stream.mp3?audioCodec=mp3&audioBitRate=320000`;
  }
  return `${BASE}/Audio/${safe}/stream?static=true`;
}

export function imageUrl(id, size) {
  return `${BASE}/Items/${encodeURIComponent(id)}/Images/Primary?fillWidth=${size}&fillHeight=${size}&quality=90`;
}

// --- Aktualisieren (gesteuert von scan.js) -------------------------------------------

/** Nur die Musikbibliothek aktualisieren. Ohne bekannte Musikbibliothek: Fehler – nie /Library/Refresh. */
export async function refreshMusicLibrary() {
  const libraryId = await musicLibrary();
  if (!libraryId) throw new HttpError(503, 'Musikbibliothek in Jellyfin nicht gefunden');
  await jf(
    `/Items/${libraryId}/Refresh?Recursive=true&MetadataRefreshMode=Default&ImageRefreshMode=Default&ReplaceAllMetadata=false&ReplaceAllImages=false`,
    { method: 'POST' },
  );
}

/** Geänderte Ordner/Dateien melden – Jellyfin schaut sich nur diese an. Pfade wie im Jellyfin-Container. */
export async function reportMediaUpdated(updates) {
  await jf('/Library/Media/Updated', { method: 'POST', body: { Updates: updates }, timeout: 30000 });
}

/** Läuft gerade der Bibliotheksscan von Jellyfin (geplante Aufgabe "Medienbibliothek scannen")? */
export async function libraryScanRunning() {
  const tasks = (await jf('/ScheduledTasks', { timeout: 10000 })) ?? [];
  return tasks.some((t) => (t.Key === 'RefreshLibrary' || /scan media library|medienbibliothek/i.test(t.Name ?? '')) && t.State && t.State !== 'Idle');
}

/** Kompletter Scan aller Bibliotheken – NUR für den manuellen Knopf, nie automatisch. */
export async function fullLibraryScan() {
  await jf('/Library/Refresh', { method: 'POST' });
}

/**
 * Wie sieht Jellyfin unseren Musikordner? Tonspur sieht ihn z. B. unter /music, Jellyfin unter
 * /media/music. Geprüft wird an einem echten Song: liegt er unter dem Bibliothekspfad, und gibt
 * es dieselbe Datei bei uns? Nur dann wird mit Einzelmeldungen gearbeitet.
 */
let mapping = null;
export async function mediaPathMapping() {
  if (mapping && Date.now() - mapping.at < 60 * 60 * 1000) return mapping.value;
  let value = null;
  try {
    const libId = await musicLibrary();
    if (libId) {
      const folders = (await jf('/Library/VirtualFolders')) ?? [];
      const root = (folders.find((f) => f.ItemId === libId)?.Locations ?? [])[0]?.replace(/[\\/]+$/, '');
      const uid = await userId();
      const res = await jf(`/Items?userId=${uid}&ParentId=${encodeURIComponent(libId)}&Recursive=true&IncludeItemTypes=Audio&Limit=5&Fields=Path`);
      const sample = (res?.Items ?? []).find((i) => root && i.Path?.startsWith(`${root}/`));
      if (sample) {
        const rel = sample.Path.slice(root.length + 1);
        const local = path.resolve(config.musicDir);
        if (await exists(path.join(local, ...rel.split('/')))) {
          value = { root, local, toJellyfin: (p) => `${root}/${path.relative(local, p).split(path.sep).join('/')}` };
          log('scan', `Pfade geprüft: ${local} (Tonspur) = ${root} (Jellyfin)`);
        } else {
          log('scan', `Pfade passen nicht: ${sample.Path} gibt es unter ${local} nicht – nutze Aktualisierung der Musikbibliothek`);
        }
      }
    }
  } catch (err) {
    log('scan', `Pfadprüfung fehlgeschlagen: ${err.message}`);
  }
  mapping = { at: Date.now(), value };
  return value;
}

/** Einzelnen Song neu einlesen, z. B. damit Jellyfin eine neue .lrc-Datei daneben findet. */
export async function refreshItem(id) {
  await jf(
    `/Items/${encodeURIComponent(id)}/Refresh?MetadataRefreshMode=FullRefresh&ImageRefreshMode=None&ReplaceAllMetadata=false&ReplaceAllImages=false`,
    { method: 'POST', timeout: 15000 },
  );
}

// --- Hilfskonto für ausgeblendete Playlists -------------------------------------
// Jellyfin zeigt dem Besitzer einer Playlist sie immer an. Soll eine Playlist für dich (den
// Tonspur-Nutzer) unsichtbar sein, gehört sie einem versteckten Hilfskonto und wird nur für die
// gewählten Nutzer freigegeben. Tonspur meldet sich dafür als dieses Konto an.

const OWNER_FILE = path.join(config.dataDir, 'jellyfin-owner.json');
/** @type {null | {id: string, name: string, password: string, token: string|null, hidden: string[]}} */
let owner = null;
let hiddenIds = new Set();

const tokenHeaders = (token) => ({
  Authorization: `MediaBrowser Client="Tonspur", Device="Tonspur", DeviceId="tonspur-playlist-owner", Version="1.0.0", Token="${token}"`,
});

export async function initOwner() {
  owner = await readJson(OWNER_FILE, null);
  hiddenIds = new Set(owner?.hidden ?? []);
}
const saveOwner = () => owner && writeJson(OWNER_FILE, { ...owner, hidden: [...hiddenIds] }).catch((err) => log('jellyfin', err.message));
export const isHidden = (id) => hiddenIds.has(id);

async function ownerLogin() {
  const res = await fetch(`${BASE}/Users/AuthenticateByName`, {
    method: 'POST',
    headers: {
      Authorization: 'MediaBrowser Client="Tonspur", Device="Tonspur", DeviceId="tonspur-playlist-owner", Version="1.0.0"',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ Username: owner.name, Pw: owner.password }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new HttpError(502, `Hilfskonto-Anmeldung fehlgeschlagen (${res.status})`);
  owner.token = (await res.json()).AccessToken;
  await saveOwner();
}

let ownerSetup = null;
/** Hilfskonto anlegen bzw. übernehmen: versteckt, kein Admin, Zugriff auf die Musik. */
export function ensureOwner() {
  if (owner?.id && owner.token) return Promise.resolve(owner);
  ownerSetup ??= (async () => {
    const name = config.jellyfin.hiddenOwner;
    const password = owner?.password ?? randomBytes(18).toString('base64url');
    const list = (await jf('/Users')) ?? [];
    let u = list.find((x) => x.Name.toLowerCase() === name.toLowerCase());
    if (!u) {
      u = await jf('/Users/New', { method: 'POST', body: { Name: name, Password: password } });
      log('jellyfin', `Hilfskonto "${name}" angelegt`);
    } else if (owner?.id !== u.Id || !owner?.password) {
      // Konto gibt es schon, Passwort kennen wir nicht → neu setzen (als Admin erlaubt)
      await jf(`/Users/${u.Id}/Password`, { method: 'POST', body: { CurrentPw: '', NewPw: password, ResetPassword: false } });
    }
    const full = await jf(`/Users/${u.Id}`);
    await jf(`/Users/${u.Id}/Policy`, {
      method: 'POST',
      body: { ...full.Policy, IsHidden: true, IsAdministrator: false, EnableAllFolders: true, IsDisabled: false },
    });
    owner = { id: u.Id, name: u.Name ?? name, password, token: null, hidden: [...hiddenIds] };
    await ownerLogin();
    return owner;
  })().finally(() => (ownerSetup = null));
  return ownerSetup;
}

/** Anfrage im Namen des Besitzers der Playlist (Hilfskonto oder normaler API-Schlüssel). */
async function pjf(id, path, opts = {}) {
  if (!hiddenIds.has(id)) return jf(path, opts);
  await ensureOwner();
  try {
    return await jf(path, { ...opts, token: owner.token });
  } catch (err) {
    if (err.status !== 502 || !/401/.test(err.message)) throw err;
    await ownerLogin(); // Sitzung abgelaufen
    return jf(path, { ...opts, token: owner.token });
  }
}
const uidFor = async (id) => (hiddenIds.has(id) ? (await ensureOwner()).id : userId());

// --- Playlists (erscheinen in jeder Jellyfin-App, z. B. Finamp) --------------

/** Name der Playlist, oder null, wenn es sie nicht (mehr) gibt. */
export async function playlistName(id) {
  return (await playlistInfo(id))?.name ?? null;
}

/** Name und Kennung des aktuellen Hauptbilds (ändert sich, sobald jemand ein anderes Bild setzt). */
export async function playlistInfo(id) {
  const uid = await uidFor(id);
  // Wichtig: Fehler (Zeitüberschreitung, Jellyfin beschäftigt) NICHT als "gibt es nicht" werten –
  // sonst legt der Sync eine zweite Playlist an. Nur eine leere Antwort oder 404 heißt "weg".
  let res;
  try {
    res = await pjf(id, `/Items?userId=${uid}&Ids=${encodeURIComponent(id)}`, { timeout: 30000 });
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
  const item = res?.Items?.[0];
  return item ? { name: item.Name, imageTag: item.ImageTags?.Primary ?? null } : null;
}

/** Alle Playlists, die du siehst, plus die für dich ausgeblendeten des Hilfskontos. */
export async function allPlaylists() {
  const uid = await userId();
  const q = `Recursive=true&IncludeItemTypes=Playlist&Fields=ChildCount,DateCreated&SortBy=SortName`;
  const mine = await jf(`/Items?userId=${uid}&${q}`, { timeout: 15000 });
  const items = new Map((mine?.Items ?? []).map((i) => [i.Id, i]));
  if (owner?.id && hiddenIds.size) {
    await ensureOwner();
    const theirs = await jf(`/Items?userId=${owner.id}&${q}`, { timeout: 15000, token: owner.token }).catch(() => null);
    for (const i of theirs?.Items ?? []) if (hiddenIds.has(i.Id) && !items.has(i.Id)) items.set(i.Id, i);
  }
  return [...items.values()]
    .map((i) => ({ id: i.Id, name: i.Name, count: i.ChildCount ?? null, imageTag: i.ImageTags?.Primary ?? null, hidden: hiddenIds.has(i.Id) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'de'));
}

/** Aktuelle Freigabe laut Jellyfin (10.9+), oder null, wenn die Version das nicht kann. */
export async function playlistShare(id) {
  const p = await pjf(id, `/Playlists/${encodeURIComponent(id)}`).catch(() => null);
  if (!p) return null;
  const self = await userId();
  const shared = (p.Shares ?? []).map((s) => s.UserId);
  // Bei eigenen Playlists bist du Besitzer und siehst sie immer; beim Hilfskonto nur, wenn freigegeben
  const hideSelf = hiddenIds.has(id) && !p.OpenAccess && !shared.includes(self);
  return p.OpenAccess ? { public: true } : { public: false, users: shared.filter((u) => u !== self), hideSelf };
}

export async function deletePlaylist(id) {
  await pjf(id, `/Items/${encodeURIComponent(id)}`, { method: 'DELETE', timeout: 15000 });
  if (hiddenIds.delete(id)) await saveOwner();
}

/** Hauptbild entfernen – Jellyfin erzeugt dann wieder sein eigenes (Collage aus den Songs). */
export async function deleteItemImage(id) {
  await jf(`/Items/${encodeURIComponent(id)}/Images/Primary`, { method: 'DELETE' });
}
export const playlistExists = async (id) => (await playlistName(id)) !== null;

/** Alle Jellyfin-Nutzer außer dem Hilfskonto; self = du (der Tonspur-Nutzer). */
export async function users() {
  const [list, own] = await Promise.all([jf('/Users'), userId()]);
  return (list ?? [])
    .filter((u) => u.Id !== owner?.id && u.Name.toLowerCase() !== config.jellyfin.hiddenOwner.toLowerCase())
    .map((u) => ({ id: u.Id, name: u.Name, self: u.Id === own, disabled: Boolean(u.Policy?.IsDisabled) }))
    .sort((a, b) => Number(b.self) - Number(a.self));
}

/**
 * Freigabe als Jellyfin-Felder: share = { public: true } (alle Nutzer) oder
 * { public: false, users: [ids] } (nur diese Nutzer, nur lesen).
 */
async function shareFields(share, hiddenOwned) {
  const self = await userId();
  const users = share?.public === false ? (share.users ?? []).filter((u) => u !== self).map((u) => ({ UserId: u, CanEdit: false })) : [];
  // Gehört die Playlist dem Hilfskonto, bekommst du sie (zum Bearbeiten) freigegeben – außer ausgeblendet
  if (hiddenOwned && !(share?.public === false && share.hideSelf)) users.push({ UserId: self, CanEdit: true });
  return { IsPublic: share?.public !== false, Users: users };
}

/** Playlist umbenennen und/oder Freigabe setzen (Jellyfin 10.9+). */
export async function updatePlaylist(id, { name, share } = {}) {
  const body = {};
  if (name) body.Name = name;
  if (share) Object.assign(body, await shareFields(share, hiddenIds.has(id)));
  await pjf(id, `/Playlists/${encodeURIComponent(id)}`, { method: 'POST', body, timeout: 15000 });
}

/**
 * Freigabe anwenden. Soll die Playlist für dich ausgeblendet sein, gehört sie aber noch dir,
 * wird sie unter dem Hilfskonto neu angelegt (gleicher Name, Songs, Bild) und die alte gelöscht.
 * Liefert die (ggf. neue) Playlist-ID.
 */
export async function applyShare(id, share) {
  let target = id;
  if (share?.public === false && share.hideSelf && !hiddenIds.has(id)) target = await moveToOwner(id);
  await updatePlaylist(target, { share });
  return target;
}

async function moveToOwner(id) {
  await ensureOwner();
  const info = await playlistInfo(id);
  if (!info) throw new HttpError(404, 'Playlist nicht gefunden');
  const entries = await playlistEntries(id);
  let image = null;
  if (info.imageTag) {
    const res = await fetch(`${BASE}/Items/${encodeURIComponent(id)}/Images/Primary`, { headers: authHeaders(), signal: AbortSignal.timeout(20000) }).catch(() => null);
    if (res?.ok) image = { type: (res.headers.get('content-type') || 'image/jpeg').split(';')[0], data: Buffer.from(await res.arrayBuffer()).toString('base64') };
  }
  const created = await jf('/Playlists', {
    method: 'POST',
    token: owner.token,
    body: { Name: info.name, Ids: entries.map((e) => e.itemId), UserId: owner.id, MediaType: 'Audio', IsPublic: false, Users: [] },
    timeout: 60000,
  });
  hiddenIds.add(created.Id);
  await saveOwner();
  if (image) {
    await fetch(`${BASE}/Items/${encodeURIComponent(created.Id)}/Images/Primary`, {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': image.type },
      body: image.data,
      signal: AbortSignal.timeout(20000),
    }).catch((err) => log('jellyfin', `Bild übertragen: ${err.message}`));
  }
  await jf(`/Items/${encodeURIComponent(id)}`, { method: 'DELETE', timeout: 15000 });
  log('jellyfin', `Playlist "${info.name}" ans Hilfskonto übergeben (für dich ausgeblendet)`);
  return created.Id;
}

async function playlistEntries(id) {
  const uid = await uidFor(id);
  const res = await pjf(id, `/Playlists/${encodeURIComponent(id)}/Items?userId=${uid}`);
  return (res?.Items ?? []).map((i) => ({ itemId: i.Id, entryId: i.PlaylistItemId }));
}

export async function createPlaylist(name, ids, share) {
  // Für dich ausgeblendet → gleich unter dem Hilfskonto anlegen
  const hide = share?.public === false && share.hideSelf;
  const uid = hide ? (await ensureOwner()).id : await userId();
  const res = await jf('/Playlists', {
    method: 'POST',
    body: { Name: name, Ids: ids, UserId: uid, MediaType: 'Audio', ...(await shareFields(share, hide)) },
    timeout: 30000,
    token: hide ? owner.token : undefined,
  });
  if (hide) {
    hiddenIds.add(res.Id);
    await saveOwner();
  }
  log('jellyfin', `Playlist "${name}" angelegt (${ids.length} Titel)`);
  return res.Id;
}

/**
 * Bild (z. B. Spotify-Cover) als Hauptbild eines Eintrags setzen. Jellyfin erwartet den
 * Bildinhalt Base64-kodiert im Body. Klappt das nicht, darf Jellyfin das Bild selbst laden.
 */
export async function setItemImage(id, imageUrl) {
  const item = encodeURIComponent(id);
  try {
    const img = await fetch(imageUrl, { signal: AbortSignal.timeout(10000) });
    if (!img.ok) throw new Error(`Bild ${img.status}`);
    const type = (img.headers.get('content-type') || 'image/jpeg').split(';')[0];
    if (!type.startsWith('image/')) throw new Error(`kein Bild (${type})`);
    const data = Buffer.from(await img.arrayBuffer()).toString('base64');
    const res = await fetch(`${BASE}/Items/${item}/Images/Primary`, {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': type },
      body: data,
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`Jellyfin ${res.status}`);
  } catch (err) {
    log('jellyfin', `Cover-Upload: ${err.message} – Jellyfin lädt es selbst`);
    await jf(`/Items/${item}/RemoteImages/Download?type=Primary&imageUrl=${encodeURIComponent(imageUrl)}`, {
      method: 'POST',
      timeout: 20000,
    });
  }
}

/** Inhalt einer Playlist exakt auf `ids` (in dieser Reihenfolge) setzen. Liefert true bei Änderung. */
export async function setPlaylistItems(id, ids) {
  const uid = await uidFor(id);
  const current = await playlistEntries(id);
  if (current.length === ids.length && current.every((e, i) => e.itemId === ids[i])) return false;
  const pid = encodeURIComponent(id);
  // Leeren und in richtiger Reihenfolge neu befüllen – die Playlist-ID bleibt gleich,
  // Apps behalten sie also als dieselbe Playlist (inkl. Offline-Download).
  for (let i = 0; i < current.length; i += 100) {
    const entries = current.slice(i, i + 100).map((e) => e.entryId).join(',');
    await pjf(id, `/Playlists/${pid}/Items?entryIds=${entries}`, { method: 'DELETE', timeout: 30000 });
  }
  for (let i = 0; i < ids.length; i += 100) {
    await pjf(id, `/Playlists/${pid}/Items?ids=${ids.slice(i, i + 100).join(',')}&userId=${uid}`, {
      method: 'POST',
      timeout: 30000,
    });
  }
  return true;
}

// --- Bibliothek als Ganzes (Aufräumen, Qualitäts-Upgrade) --------------------

/** Einträge mit Dateipfad, Bitrate und Nutzerdaten (Favorit, zuletzt gehört). */
export async function itemsByIds(ids) {
  const uid = await userId();
  const out = [];
  for (let i = 0; i < ids.length; i += 100) {
    const res = await jf(`/Items?userId=${uid}&Ids=${ids.slice(i, i + 100).join(',')}&Fields=Path,MediaSources`, { timeout: 30000 });
    out.push(...(res?.Items ?? []));
  }
  return out;
}

export async function audioItems() {
  const uid = await userId();
  const parent = await scope();
  const out = [];
  for (let start = 0; ; start += 500) {
    const res = await jf(
      `/Items?userId=${uid}&Recursive=true&IncludeItemTypes=Audio&Fields=Path,MediaSources&SortBy=SortName&StartIndex=${start}&Limit=500${parent}`,
      { timeout: 60000 },
    );
    out.push(...(res?.Items ?? []));
    if (!res?.Items?.length || out.length >= (res.TotalRecordCount ?? 0)) break;
  }
  return out;
}

/** IDs aller Songs, die in irgendeiner Jellyfin-Playlist stehen (auch selbst angelegte in Finamp). */
export async function allPlaylistItemIds() {
  // Auch ausgeblendete Playlists zählen – ihre Songs darf das Aufräumen nicht löschen
  const out = new Set();
  for (const p of await allPlaylists()) {
    for (const e of await playlistEntries(p.id)) out.add(e.itemId);
  }
  return out;
}

/** In Jellyfin/Finamp als Favorit markierte Songs und Alben. */
export async function favorites() {
  const uid = await userId();
  const [tracks, albums] = await Promise.all([
    jf(`/Items?userId=${uid}&Recursive=true&IncludeItemTypes=Audio&Filters=IsFavorite`),
    jf(`/Items?userId=${uid}&Recursive=true&IncludeItemTypes=MusicAlbum&Filters=IsFavorite`),
  ]);
  return {
    tracks: new Set((tracks?.Items ?? []).map((i) => i.Id)),
    albums: new Set((albums?.Items ?? []).map((i) => i.Id)),
  };
}

/** Bitrate in bit/s und Codec eines Eintrags (aus MediaSources). */
export function audioInfo(item) {
  const src = item.MediaSources?.[0];
  const stream = src?.MediaStreams?.find((m) => m.Type === 'Audio');
  return {
    bitrate: stream?.BitRate ?? src?.Bitrate ?? null,
    codec: String(stream?.Codec ?? src?.Container ?? '').toLowerCase(),
  };
}

// Jellyfin sieht die Musik unter einem anderen Pfad als Tonspur (/media/music vs. /music).
// Den gemeinsamen Teil finden: hinten anfangen, bis die Datei bei uns existiert.
let prefix = null;
export async function localPath(jfPath) {
  if (!jfPath) return null;
  const inside = (p) => {
    const rel = path.relative(config.musicDir, p);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  if (prefix && jfPath.startsWith(prefix)) {
    const p = path.join(config.musicDir, jfPath.slice(prefix.length));
    if (inside(p) && (await exists(p))) return p;
  }
  const parts = jfPath.split(/[\\/]+/).filter(Boolean);
  // mindestens Ordner + Datei, damit nicht zufällig eine gleichnamige Datei passt
  for (let i = 0; i <= parts.length - 2; i++) {
    const p = path.join(config.musicDir, ...parts.slice(i));
    if (inside(p) && (await exists(p))) {
      prefix = `/${parts.slice(0, i).join('/')}${i ? '/' : ''}`;
      return p;
    }
  }
  return null;
}

export async function ping() {
  const info = await jf('/System/Info', { timeout: 4000 });
  return { ok: true, version: info?.Version ?? null, name: info?.ServerName ?? null };
}

// Nur für Tests: Zwischenspeicher leeren
export function _resetCaches() {
  mapping = null;
  library = null;
  userIdPromise = undefined;
  indexCache = null;
}
