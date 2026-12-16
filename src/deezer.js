// Öffentliche Deezer-API (ohne Login) für Suche, Metadaten, Charts und 30-s-Vorschauen.
import { HttpError, TtlCache } from './util.js';

// DEEZER_API_URL nur zum Testen gegen einen Mock
const API = (process.env.DEEZER_API_URL || 'https://api.deezer.com').replace(/\/+$/, '');
const cache = new TtlCache(10 * 60 * 1000, 1000);

// Deezer erlaubt etwa 50 Anfragen pro 5 Sekunden → Abstand von mindestens 110 ms
let nextSlot = 0;
function throttle() {
  const now = Date.now();
  const wait = Math.max(0, nextSlot - now);
  nextSlot = Math.max(now, nextSlot) + 110;
  return wait ? new Promise((r) => setTimeout(r, wait)) : Promise.resolve();
}

async function dz(path) {
  for (let attempt = 0; ; attempt++) {
    await throttle();
    const res = await fetch(API + path, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new HttpError(502, `Deezer ${res.status}`);
    const json = await res.json();
    // Code 4 = Anfragelimit erreicht → kurz warten statt "nicht gefunden" zu melden
    if (json.error?.code === 4 && attempt < 3) {
      await new Promise((r) => setTimeout(r, 5500));
      continue;
    }
    if (json.error) {
      const status = json.error.code === 800 ? 404 : 502;
      throw new HttpError(status, `Deezer: ${json.error.message}`);
    }
    return json;
  }
}

const cached = (path, ttl) => cache.wrap(path, () => dz(path), ttl);

export function mapTrack(t, album) {
  const a = t.album ?? album ?? {};
  return {
    id: String(t.id),
    source: 'dz',
    title: t.title,
    artist: t.artist?.name ?? '',
    artistId: t.artist?.id ? String(t.artist.id) : null,
    album: a.title ?? '',
    albumId: a.id ? String(a.id) : null,
    cover: a.cover_xl ?? a.cover_big ?? null,
    coverSmall: a.cover_medium ?? a.cover_small ?? null,
    duration: t.duration ?? 0,
    preview: t.preview || null,
    explicit: Boolean(t.explicit_lyrics),
    isrc: t.isrc ?? null,
    rank: t.rank ?? 0,
  };
}

export function mapAlbum(a) {
  return {
    id: String(a.id),
    source: 'dz',
    title: a.title,
    artist: a.artist?.name ?? '',
    artistId: a.artist?.id ? String(a.artist.id) : null,
    cover: a.cover_xl ?? a.cover_big ?? null,
    coverSmall: a.cover_medium ?? null,
    year: a.release_date ? a.release_date.slice(0, 4) : null,
    recordType: a.record_type ?? null,
    trackCount: a.nb_tracks ?? null,
  };
}

export function mapArtist(a) {
  return {
    id: String(a.id),
    source: 'dz',
    name: a.name,
    picture: a.picture_xl ?? a.picture_big ?? null,
    pictureSmall: a.picture_medium ?? null,
    fans: a.nb_fan ?? null,
  };
}

export function mapPlaylist(p) {
  return {
    id: String(p.id),
    source: 'dz',
    title: p.title,
    owner: p.creator?.name ?? p.user?.name ?? '',
    cover: p.picture_xl ?? p.picture_big ?? null,
    coverSmall: p.picture_medium ?? null,
    trackCount: p.nb_tracks ?? null,
  };
}

export async function search(q) {
  const term = encodeURIComponent(q);
  const [tracks, albums, artists, playlists] = await Promise.all([
    cached(`/search?q=${term}&limit=30`, 5 * 60 * 1000),
    cached(`/search/album?q=${term}&limit=15`, 5 * 60 * 1000),
    cached(`/search/artist?q=${term}&limit=10`, 5 * 60 * 1000),
    cached(`/search/playlist?q=${term}&limit=15`, 5 * 60 * 1000).catch(() => ({ data: [] })),
  ]);
  return {
    tracks: tracks.data.map((t) => mapTrack(t)),
    albums: albums.data.map(mapAlbum),
    artists: artists.data.map(mapArtist),
    playlists: playlists.data.map(mapPlaylist),
  };
}

export async function playlist(id) {
  const key = encodeURIComponent(id);
  const p = await cached(`/playlist/${key}`, 30 * 60 * 1000);
  let tracks = p.tracks?.data ?? [];
  if (p.nb_tracks > tracks.length) {
    const all = await cached(`/playlist/${key}/tracks?limit=1000`, 30 * 60 * 1000);
    tracks = all.data;
  }
  return {
    ...mapPlaylist(p),
    description: p.description ?? '',
    duration: p.duration ?? null,
    // Gesperrte/entfernte Titel ohne Vorschau und ohne Dauer überspringen
    tracks: tracks.filter((t) => t.readable !== false).map((t) => mapTrack(t)),
  };
}

export async function chart() {
  const c = await cached('/chart/0?limit=30', 60 * 60 * 1000);
  return {
    tracks: c.tracks.data.map((t) => mapTrack(t)),
    albums: c.albums.data.map(mapAlbum),
    artists: c.artists.data.map(mapArtist),
    playlists: (c.playlists?.data ?? []).map(mapPlaylist),
  };
}

// --- Künstler: Suche, Top-Songs, Radio, ähnliche Künstler --------------------------

export async function searchArtists(q, limit = 10) {
  const r = await cached(`/search/artist?q=${encodeURIComponent(q)}&limit=${limit}`, 24 * 60 * 60 * 1000);
  return (r.data ?? []).map(mapArtist);
}
export async function artistTop(id, limit = 50) {
  const r = await cached(`/artist/${encodeURIComponent(id)}/top?limit=${limit}`, 6 * 60 * 60 * 1000);
  return (r.data ?? []).filter((t) => t.readable !== false).map((t) => mapTrack(t));
}
/** Deezers Künstler-Radio: bei jedem Abruf eine andere Auswahl (Künstler + ähnliche). */
export async function artistRadio(id) {
  const r = await dz(`/artist/${encodeURIComponent(id)}/radio?limit=50`);
  return (r.data ?? []).filter((t) => t.readable !== false).map((t) => mapTrack(t));
}
export async function relatedArtists(id, limit = 10) {
  const r = await cached(`/artist/${encodeURIComponent(id)}/related?limit=${limit}`, 24 * 60 * 60 * 1000);
  return (r.data ?? []).map(mapArtist);
}

/** Playlist-Suche mit Angaben zur Auswahl (Ersteller, Titelanzahl, Bild). */
export async function searchPlaylists(q, limit = 25) {
  const r = await cached(`/search/playlist?q=${encodeURIComponent(q)}&limit=${limit}`, 24 * 60 * 60 * 1000);
  return (r.data ?? []).map((p) => ({
    id: String(p.id),
    title: p.title ?? '',
    owner: p.user?.name ?? p.creator?.name ?? '',
    nbTracks: p.nb_tracks ?? 0,
    cover: p.picture_xl ?? p.picture_big ?? null,
  }));
}

export async function searchAlbums(q, limit = 10) {
  const r = await cached(`/search/album?q=${encodeURIComponent(q)}&limit=${limit}`, 24 * 60 * 60 * 1000);
  return (r.data ?? []).map(mapAlbum);
}

export async function searchTracks(q, limit = 10) {
  const r = await cached(`/search?q=${encodeURIComponent(q)}&limit=${limit}`, 30 * 60 * 1000);
  return r.data.map((t) => mapTrack(t));
}

export async function byIsrc(isrc) {
  const t = await cached(`/track/isrc:${encodeURIComponent(isrc)}`, 24 * 60 * 60 * 1000);
  return t?.id ? mapTrack(t) : null;
}

export async function track(id) {
  return mapTrack(await cached(`/track/${encodeURIComponent(id)}`, 60 * 60 * 1000));
}

export async function album(id) {
  const a = await cached(`/album/${encodeURIComponent(id)}`, 60 * 60 * 1000);
  let tracks = a.tracks?.data ?? [];
  if (a.nb_tracks > tracks.length) {
    const all = await cached(`/album/${encodeURIComponent(id)}/tracks?limit=500`, 60 * 60 * 1000);
    tracks = all.data;
  }
  return {
    ...mapAlbum(a),
    label: a.label ?? null,
    duration: a.duration ?? null,
    tracks: tracks.map((t) => mapTrack(t, a)),
  };
}

export async function artist(id) {
  const key = encodeURIComponent(id);
  const [a, top, albums] = await Promise.all([
    cached(`/artist/${key}`, 60 * 60 * 1000),
    cached(`/artist/${key}/top?limit=10`, 60 * 60 * 1000),
    cached(`/artist/${key}/albums?limit=100`, 60 * 60 * 1000),
  ]);
  return {
    ...mapArtist(a),
    top: top.data.map((t) => mapTrack(t)),
    albums: albums.data
      .map((al) => mapAlbum({ ...al, artist: al.artist ?? a }))
      .sort((x, y) => (y.year ?? '').localeCompare(x.year ?? '')),
  };
}
