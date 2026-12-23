// Geschmacks-Finder: Musik für dich finden, auch ohne Hörhistorie.
//
// Die KI (OpenRouter) stellt Runden mit je ~10 bewusst unterschiedlichen Songs zusammen. Du
// hörst rein und bewertest (gefällt / nein / egal). Jede Runde lernt aus allen Bewertungen. Auf
// Knopfdruck schreibt die KI dein Profil und schlägt Alben und Künstler vor. Jeder Vorschlag wird
// bei Deezer geprüft – erfundene Titel kommen nie in die Warteschlange. Geladen wird über die
// Sammlungs-Warteschlange (vorrangig, Tageslimit, MP3 320).
//
// Ohne KI: Diskografie-Lücken – Alben deiner Künstler, die in der Bibliothek fehlen.
import { createHash } from 'node:crypto';
import path from 'node:path';
import * as artists from './artists.js';
import * as collection from './collection.js';
import * as deemix from './deemix.js';
import { VERSION, config } from './config.js';
import * as deezer from './deezer.js';
import * as history from './history.js';
import * as imports from './imports.js';
import * as jellyfin from './jellyfin.js';
import * as ai from './openrouter.js';
import { cleanTitle } from './spotify.js';
import * as sync from './sync.js';
import { HttpError, backgroundValue, debounce, log, norm, readJson, writeJson } from './util.js';

const FILE = path.join(config.dataDir, 'discover.json');
const ROUND_SIZE = 10;
export const LIKED_ID = 'disc-liked';
export const ALBUMS_ID = 'disc-albums';
const wishId = (id) => `disc-wish-${id}`;
export const AUTO_ID = 'disc-auto';

// --- Autopilot: Vorlagen-Playlists und Nachschub, bis das Ziel erreicht ist -------------------
export const PRESETS = [
  { title: 'Club-Pop 2008–2013', text: 'Club-Pop-Hits 2008–2013 zum Vorglühen: Pitbull, Flo Rida, Black Eyed Peas, Kesha, LMFAO, Taio Cruz, David Guetta mit Gastsängern. Nur Uptempo mit großem Refrain zum Mitgrölen. Keine Balladen, keine totgespielten Dauerbrenner wie „Titanium“ – lieber die zweite Reihe der Hits, die man vergessen hat und sofort wieder mitsingt.' },
  { title: 'R&B für den Club', text: 'R&B- und Pop-R&B-Clubtracks 2003–2012: Usher, Rihanna, Chris Brown, Ne-Yo, Ciara, Jason Derulo, Akon, Timbaland-Produktionen. Tanzbar und sexy, kein Kuschelrock, keine langsamen Liebesballaden.' },
  { title: 'Latin-Party', text: 'Latin-Party zum Durchtanzen: Reggaeton und Latin-Club aus den 2000ern und 2010ern – Daddy Yankee, Shakira, Enrique Iglesias (die Tanz-Nummern), Don Omar, Pitbull auf Spanisch, J Balvin, Nicky Jam. Treibend und clubtauglich, kein schmalziger Latin-Pop, kein Flamenco, keine Gipsy-Kings-Gitarren.' },
  { title: 'Dancehall und Sommer', text: 'Dancehall- und Reggae-Pop-Sommer: Sean Paul, Shaggy, Rihanna in ihrer Dancehall-Phase, Wayne Wonder, Kevin Lyttle, Beenie Man, Elephant Man, dazu moderne Afrobeats-Crossover. Sonne, Grill, gute Laune, durchgehend tanzbar.' },
  { title: 'Crunk und Club-Hip-Hop', text: 'Club-Hip-Hop und Crunk zum Abfeiern: Lil Jon, Ying Yang Twins, Petey Pablo, 50 Cent, Nelly, T-Pain, Fetty Wap, Flo Rida in seiner Rap-Phase, Ludacris. Laute Hooks, Shout-Alongs, Bass. Kein Conscious-Rap, nichts Ruhiges.' },
  { title: 'Rock\'n\'Roll', text: 'Rock\'n\'Roll der 50er und frühen 60er: Elvis, Chuck Berry, Little Richard, Jerry Lee Lewis, Buddy Holly, Bill Haley, Eddie Cochran, Fats Domino. Schnelle Nummern zum Tanzen, kaum langsame Songs. Neben den großen Hits auch weniger bekannte Kracher dieser Künstler.' },
  { title: 'Crooner und Soul am Abend', text: 'Zeitlose Abendklassiker zum Kochen und Wein trinken: Sinatra, Dean Martin, Louis Armstrong, Ben E. King, Sam Cooke, Nat King Cole, Bobby Darin, Otis Redding, Etta James. Swing, Soul und Crooner mit Charme, eher entspannt als verschlafen. Keine Weihnachtslieder.' },
  { title: 'Deutschrap Straße', text: 'Deutscher Straßenrap mit Hits und Hooks: Capital Bra, Bushido, Apache 207, Ufo361, Samra, Gzuz, Haftbefehl, Luciano, Bonez MC & RAF Camora. Harte, aber eingängige Tracks, die auch beim Autofahren laufen. Keine Disstracks ohne Hook.' },
  { title: 'Deutschrap Party', text: 'Deutscher Party-Rap und Feel-Good-Rap: Ski Aggu, Cro, Nina Chuba, SDP, Trettmann, Juju, Shirin David, Apache 207 (die Sommerhits). Mitsingbar, sommerlich, gute Laune, nichts Hartes.' },
  { title: 'Gym', text: 'Gym-Playlist mit Energie: Club-Hip-Hop, Crunk, harter Deutschrap und Pop-Rap mit Druck – Lil Jon, 50 Cent, Eminem-Workout-Klassiker, Apache 207, Capital Bra, Pitbull. 120–145 BPM, durchgehend Bass und Antrieb, kein langsamer Song.' },
  { title: 'Autofahrt-Mix', text: 'Langer Roadtrip-Mix über alle meine Lieblingsrichtungen: 2000er-Club-Pop, R&B, Dancehall, Deutschrap und ein paar Rock\'n\'Roll-Klassiker. Songs zum lauten Mitsingen, gut durchgemischt, damit nie zwei ähnliche Songs hintereinander kommen.' },
  { title: 'Vergessene Hits', text: 'Vergessene Party-Hits 2005–2014, die damals überall liefen und heute kaum noch gespielt werden: Pop, R&B, Dancehall, Club-Rap. Keine der 50 meistgestreamten Songs dieser Zeit, sondern die zweite und dritte Reihe, die man sofort wiedererkennt.' },
];
const presetKey = (text) => norm(text).slice(0, 45);
const AUTO_TICK_MS = Number(process.env.DISCOVER_AUTO_MS) || 5 * 60 * 1000; // *_MS nur zum Testen
const AUTO_LOW = 1500; // Nachschub, sobald weniger Songs in der Warteschlange stehen
const AUTO_ARTISTS = 40; // Künstler pro Nachschub-Runde
const AUTO_SONGS = 20; // Top-Songs je Künstler

/**
 * @type {{note: string, rounds: {at: number, tracks: object[]}[], profile: null|{text: string, at: number},
 *   picks: null|{at: number, albums: object[], artists: object[]}, wishes: object[],
 *   albums: Record<string, {title: string, artist: string, at: number}>}}
 */
let state = { note: '', rounds: [], profile: null, picks: null, wishes: [], albums: {}, auto: null };
const autoDefaults = () => ({ enabled: false, target: 4000, added: 0, used: [], log: [], lastError: null, lastAt: null });
let busy = null; // 'round' | 'picks' | 'wish' – läuft gerade eine KI-Anfrage?

const save = () => writeJson(FILE, state).catch((err) => log('entdecken', err.message));

export async function init() {
  state = { ...state, ...(await readJson(FILE, {})) };
  state.auto = { ...autoDefaults(), ...state.auto };
  // Neue Version: übersprungene Vorlagen bekommen eine neue Chance (Fehler kamen oft vom alten Code)
  if (state.auto.failedV !== VERSION) state.auto = { ...state.auto, failed: {}, failedV: VERSION };
  setInterval(() => autoStep().catch(() => {}), AUTO_TICK_MS).unref();
  if (state.auto.enabled) setTimeout(() => autoStep().catch(() => {}), 90 * 1000).unref();
}

// --- Signale: was wirklich von dir kommt ----------------------------------------------

async function signals() {
  const mine = artists.status().artists.map((a) => a.name);
  const played = await jellyfin.mostPlayedArtists(25).catch(() => []);
  const spotify = history.topArtists(20);
  return { mine, played, spotify };
}

const allRated = () => state.rounds.flatMap((r) => r.tracks).filter((t) => t.rating !== null && t.rating !== undefined);
const line = (t) => `${t.artist} – ${t.title}`;

function tasteText(sig) {
  const rated = allRated();
  const like = rated.filter((t) => t.rating === 1).map(line);
  const nope = rated.filter((t) => t.rating === -1).map(line);
  const meh = rated.filter((t) => t.rating === 0).map(line);
  const parts = [];
  if (state.note.trim()) parts.push(`Eigene Worte des Hörers: "${state.note.trim()}"`);
  if (sig.mine.length) parts.push(`Künstler, die er selbst in seine Liste eingetragen hat: ${sig.mine.slice(0, 60).join(', ')}`);
  if (sig.played.length) parts.push(`Meistgehört in letzter Zeit (Wiedergaben): ${sig.played.map((a) => `${a.name} (${a.plays})`).join(', ')}`);
  if (sig.spotify.length) parts.push(`Alte Spotify-Historie (lückenhaft): ${sig.spotify.map((a) => a.name).join(', ')}`);
  if (like.length) parts.push(`GEFÄLLT ihm:\n${like.slice(-120).join('\n')}`);
  if (nope.length) parts.push(`GEFÄLLT ihm NICHT:\n${nope.slice(-120).join('\n')}`);
  if (meh.length) parts.push(`Egal / neutral:\n${meh.slice(-60).join('\n')}`);
  return parts.join('\n\n') || 'Noch keine Angaben – völlig offen.';
}

const SYSTEM = `Du bist ein erfahrener Musikkurator mit enzyklopädischem Wissen über Musik aller Länder, Genres und Jahrzehnte (inkl. Deutschrap, arabischer und türkischer Musik). Der Hörer weiß selbst noch nicht genau, was ihm gefällt, und hat keine verlässliche Hörhistorie. Du hilfst ihm, seinen Geschmack zu entdecken.
Regeln:
- Nenne nur real existierende, veröffentlichte Aufnahmen mit korrekter Schreibweise von Künstler und Titel, wie sie bei Deezer stehen. Nichts erfinden.
- Keine Live-, Karaoke-, Cover- oder Remix-Versionen, außer der Remix ist das bekannte Original.
- Antworte ausschließlich mit einem JSON-Objekt im verlangten Format, ohne Text davor oder danach.`;

// --- Deezer-Prüfung --------------------------------------------------------------

const similar = (a, b) => {
  const x = norm(a);
  const y = norm(b);
  return x === y || x.includes(y) || y.includes(x);
};

/** Song bei Deezer finden: erst gezielte Suche, dann freie. Nur mit passendem Künstler und Titel. */
export async function findTrack({ artist, title }) {
  if (!artist || !title) return null;
  const queries = [`artist:"${artist}" track:"${title}"`, `${artist} ${title}`];
  for (const q of queries) {
    const list = await deezer.searchTracks(q, 8).catch(() => []);
    const hit = list.find((t) => similar(t.artist, artist) && similar(cleanTitle(t.title), cleanTitle(title)));
    if (hit) return hit;
  }
  return null;
}

/** Album bei Deezer finden (Künstler und Titel müssen passen; Album vor Single). */
export async function findAlbum({ artist, title }) {
  if (!artist || !title) return null;
  for (const q of [`artist:"${artist}" album:"${title}"`, `${artist} ${title}`]) {
    const list = await deezer.searchAlbums(q, 10).catch(() => []);
    const hits = list.filter((a) => similar(a.artist, artist) && jellyfin.albumKey(a.title) === jellyfin.albumKey(title));
    const hit = hits.find((a) => a.recordType === 'album') ?? hits[0] ?? list.find((a) => similar(a.artist, artist) && similar(a.title, title));
    if (hit) return hit;
  }
  return null;
}

/** Künstler bei Deezer finden: exakter Name, bei mehreren der mit den meisten Fans. */
export async function findArtist(name) {
  const list = await deezer.searchArtists(name, 10).catch(() => []);
  const n = norm(name);
  return list.filter((a) => norm(a.name) === n).sort((a, b) => (b.fans ?? 0) - (a.fans ?? 0))[0] ?? null;
}

// --- Runden ------------------------------------------------------------------------

async function guarded(kind, fn) {
  if (busy) throw new HttpError(409, 'Die KI arbeitet gerade noch – kurz warten');
  busy = kind;
  try {
    return await fn();
  } finally {
    busy = null;
  }
}

/** Neue Runde: ~10 Songs zum Reinhören, aus allen bisherigen Bewertungen gelernt. */
export function newRound({ note } = {}) {
  return guarded('round', async () => {
    if (typeof note === 'string') state.note = note.slice(0, 1000);
    const sig = await signals();
    const roundNo = state.rounds.length + 1;
    const seen = new Set(state.rounds.flatMap((r) => r.tracks).map((t) => norm(`${t.artist}|${cleanTitle(t.title)}`)));
    const res = await ai.askJson({
      system: SYSTEM,
      user: `${tasteText(sig)}

Das ist Runde ${roundNo}. Schlage 14 Songs zum Reinhören vor (es werden die ersten ${ROUND_SIZE} genommen, die bei Deezer verfügbar sind).
${allRated().length < 8
  ? 'Es gibt noch kaum Bewertungen: Streue bewusst breit über Genres, Länder und Jahrzehnte, jeweils mit einem sehr typischen, zugänglichen Song. Orientiere dich grob an den Signalen oben, falls vorhanden.'
  : 'Etwa 9 Songs nah an dem, was gefällt (aber andere Künstler, gern auch weniger bekannte), etwa 5 bewusst in neue, angrenzende Richtungen. Meide, was nicht gefällt.'}
Keine Songs, die schon bewertet wurden. Höchstens ein Song pro Künstler.
Format: {"tracks":[{"artist":"…","title":"…","why":"ein kurzer Satz auf Deutsch, warum dieser Song"}]}`,
    });
    const tracks = [];
    const artistsInRound = new Set();
    for (const s of res.tracks ?? []) {
      if (tracks.length >= ROUND_SIZE) break;
      const key = norm(`${s.artist}|${cleanTitle(s.title ?? '')}`);
      if (seen.has(key) || artistsInRound.has(norm(s.artist))) continue;
      const t = await findTrack(s);
      if (!t) continue;
      seen.add(key);
      artistsInRound.add(norm(s.artist));
      tracks.push({ ...t, why: String(s.why ?? '').slice(0, 200), rating: null });
    }
    if (!tracks.length) throw new HttpError(502, 'Keiner der KI-Vorschläge war bei Deezer zu finden – bitte erneut versuchen');
    state.rounds.push({ at: Date.now(), tracks });
    await save();
    log('entdecken', `Runde ${roundNo}: ${tracks.length} Songs`);
    return status();
  });
}

/** Bewertung: 1 = gefällt, -1 = nein, 0 = egal, null = zurücknehmen. */
export async function rate(trackId, rating) {
  if (![1, -1, 0, null].includes(rating)) throw new HttpError(400, 'Bewertung: 1, -1, 0 oder null');
  let found = null;
  for (const r of state.rounds) for (const t of r.tracks) if (String(t.id) === String(trackId)) found = t;
  if (!found) throw new HttpError(404, 'Song nicht in den Runden');
  found.rating = rating;
  await save();
  syncLikedSoon();
  return { id: found.id, rating };
}

// Gemochte Songs: eigene Playlist „Gefällt mir (Finder)“, Songs werden vorrangig geladen
const syncLikedSoon = debounce(() => syncLiked().catch((err) => log('entdecken', err.message)), 5000);
async function syncLiked() {
  const liked = allRated().filter((t) => t.rating === 1);
  if (!liked.length) return;
  await imports.save(asImport(LIKED_ID, 'Gefällt mir (Finder)', liked, liked[0].cover));
  await sync.setCollection(LIKED_ID, true);
  await collection.setExtras({ [LIKED_ID]: 'Gefällt mir (Finder)' });
}

function asImport(id, title, tracks, cover) {
  return {
    id,
    source: 'dz',
    kind: 'collection',
    link: null,
    title,
    owner: 'Tonspur',
    cover: cover ?? null,
    coverSmall: cover ?? null,
    trackCount: tracks.length,
    tracks: tracks.map(({ why, rating, ...t }, i) => ({ ...t, preview: null, position: i })),
    missing: [],
    missingTracks: [],
    complete: true,
    importedAt: Date.now(),
  };
}

// --- Profil und Vorschläge ---------------------------------------------------------

/** Anteil der Album-Songs, die schon in der Bibliothek sind (0..1). */
async function haveShare(albumId, index) {
  const al = await deezer.album(albumId).catch(() => null);
  if (!al?.tracks?.length) return { share: 0, album: al };
  const have = al.tracks.filter((t) => index?.find(t)).length;
  return { share: have / al.tracks.length, album: al };
}

/** Profil in Klartext + Alben- und Künstler-Vorschläge, alles bei Deezer geprüft. */
export function makePicks() {
  return guarded('picks', async () => {
    const sig = await signals();
    if (allRated().length < 5 && !state.note.trim() && !sig.mine.length) {
      throw new HttpError(400, 'Erst ein paar Songs bewerten (mindestens 5) – sonst rät die KI nur');
    }
    const res = await ai.askJson({
      system: SYSTEM,
      maxTokens: 6000,
      temperature: 0.6,
      user: `${tasteText(sig)}

Aufgabe:
1. "profile": Beschreibe seinen Geschmack in 4–6 Sätzen auf Deutsch, direkt und konkret (Genres, Stimmungen, Epochen, Länder, was er meidet). Sprich ihn mit "du" an.
2. "albums": 30 komplette Alben, die er laut Profil lieben dürfte – Klassiker und Schlüsselwerke seiner Richtungen, dazu einige Entdeckungen. Keine Best-of-Kompilationen.
3. "artists": 20 Künstler, deren Gesamtwerk sich lohnt (nicht schon in seiner Liste).
Format: {"profile":"…","albums":[{"artist":"…","title":"…","why":"kurz, Deutsch"}],"artists":[{"name":"…","why":"kurz, Deutsch"}]}`,
    });
    const index = await jellyfin.trackIndex({ maxAge: 10 * 60 * 1000 }).catch(() => null);
    const albums = [];
    const seenAlbums = new Set();
    for (const s of res.albums ?? []) {
      const a = await findAlbum(s);
      if (!a || seenAlbums.has(a.id)) continue;
      seenAlbums.add(a.id);
      const { share, album } = await haveShare(a.id, index);
      albums.push({ ...a, trackCount: album?.tracks?.length ?? a.trackCount, why: String(s.why ?? '').slice(0, 200), have: share >= 0.8, haveShare: share });
    }
    const mine = new Set(artists.status().artists.map((x) => x.id));
    const artistPicks = [];
    for (const s of res.artists ?? []) {
      const a = await findArtist(s.name);
      if (!a || artistPicks.some((x) => x.id === a.id)) continue;
      artistPicks.push({ ...a, why: String(s.why ?? '').slice(0, 200), known: mine.has(a.id), libSongs: index?.artistSongs(a.name) ?? 0 });
    }
    state.profile = { text: String(res.profile ?? '').slice(0, 2000), at: Date.now() };
    state.picks = { at: Date.now(), albums, artists: artistPicks };
    await save();
    log('entdecken', `Vorschläge: ${albums.length} Alben, ${artistPicks.length} Künstler`);
    return status();
  });
}

/** Ausgewählte Alben in die Warteschlange (Playlist „Entdeckt (KI)“), Künstler in die Künstlerliste. */
export async function acceptPicks({ albums = [], artists: artistIds = [], top = 25 } = {}) {
  const albumInfo = new Map([...(state.picks?.albums ?? []), ...(gapsView.peek()?.albums ?? [])].map((a) => [String(a.id), a]));
  let added = 0;
  for (const id of albums.map(String)) {
    const a = albumInfo.get(id);
    if (!a || state.albums[id]) continue;
    state.albums[id] = { title: a.title, artist: a.artist, cover: a.coverSmall ?? a.cover ?? null, at: Date.now() };
    added++;
  }
  if (added) {
    await save();
    await rebuildAlbums();
  }
  const picks = (state.picks?.artists ?? []).filter((a) => artistIds.map(String).includes(String(a.id)));
  if (picks.length) await artists.addById(picks.map((a) => ({ id: a.id, name: a.name, picture: a.pictureSmall ?? a.picture })), { top, radio: false });
  return { albums: added, artists: picks.length, ...status() };
}

/** Alle übernommenen Alben als eine Liste: Playlist „Entdeckt (KI)“, vorrangig geladen. */
async function rebuildAlbums() {
  const tracks = [];
  let cover = null;
  for (const id of Object.keys(state.albums)) {
    const al = await deezer.album(id).catch(() => null);
    if (!al) continue;
    cover ??= al.cover;
    tracks.push(...al.tracks.filter((t) => t.readable !== false));
  }
  if (!tracks.length) return;
  await imports.save(asImport(ALBUMS_ID, 'Entdeckt (KI)', tracks, cover));
  await sync.setCollection(ALBUMS_ID, true);
  await collection.setExtras({ [ALBUMS_ID]: 'Entdeckt (KI)' });
  log('entdecken', `${Object.keys(state.albums).length} Alben, ${tracks.length} Songs in der Warteschlange`);
}

// --- Wunsch-Playlists (Freitext) -----------------------------------------------------

/** "ruhige Instrumentals zum Arbeiten, Oud und Piano" → geprüfte Playlist zum Übernehmen. */
export function wish(text) {
  const t = String(text ?? '').trim().slice(0, 500);
  if (!t) throw new HttpError(400, 'Was soll es sein? Ein, zwei Sätze reichen');
  return guarded('wish', async () => {
    const sig = await signals();
    const res = await ai.askJson({
      system: SYSTEM,
      maxTokens: 5000,
      user: `${tasteText(sig)}

Wunsch des Hörers für eine Playlist: "${t}"
Stelle 40 passende Songs zusammen (Geschmack oben berücksichtigen, aber der Wunsch hat Vorrang), sinnvoll gereiht. Dazu ein kurzer Playlist-Name (max. 40 Zeichen, Deutsch).
Format: {"title":"…","tracks":[{"artist":"…","title":"…"}]}`,
    });
    const tracks = [];
    const seen = new Set();
    for (const s of res.tracks ?? []) {
      const tr = await findTrack(s);
      if (!tr || seen.has(tr.id)) continue;
      seen.add(tr.id);
      tracks.push(tr);
    }
    if (!tracks.length) throw new HttpError(502, 'Keiner der Vorschläge war bei Deezer zu finden – bitte anders formulieren');
    const id = createHash('sha1').update(`${t}|${Date.now()}`).digest('hex').slice(0, 10);
    const entry = { id, at: Date.now(), text: t, title: String(res.title ?? t).slice(0, 60), tracks, accepted: false };
    state.wishes = [entry, ...state.wishes].slice(0, 20);
    await save();
    return status();
  });
}

export async function acceptWish(id) {
  const w = state.wishes.find((x) => x.id === id);
  if (!w) throw new HttpError(404, 'Wunsch nicht gefunden');
  const title = `KI: ${w.title}`;
  await imports.save(asImport(wishId(id), title, w.tracks, w.tracks[0]?.cover));
  await sync.setCollection(wishId(id), true);
  await collection.setExtras({ [wishId(id)]: title });
  w.accepted = true;
  await save();
  return status();
}

// --- Diskografie-Lücken (ohne KI) ----------------------------------------------------

const SKIP_ALBUM = /\b(live|karaoke|instrumentals?|remix(es)?|acoustic|unplugged|commentary|interview|8d|sped up|slowed)\b/i;

/** Deine Künstler: eigene Liste, im Finder gemocht, meistgehört. Je Künstler fehlende Studioalben. */
async function computeGaps() {
  const index = await jellyfin.trackIndex({ maxAge: 10 * 60 * 1000 });
  const core = new Map(); // deezerId → name
  for (const a of artists.status().artists) core.set(String(a.id), a.name);
  for (const t of allRated().filter((x) => x.rating === 1)) if (t.artistId) core.set(String(t.artistId), t.artist.split(', ')[0]);
  for (const a of await jellyfin.mostPlayedArtists(15).catch(() => [])) {
    if ([...core.values()].some((n) => norm(n) === norm(a.name))) continue;
    const hit = await findArtist(a.name);
    if (hit) core.set(String(hit.id), hit.name);
  }
  const out = [];
  for (const [id, name] of [...core.entries()].slice(0, 80)) {
    const full = await deezer.artist(id).catch(() => null);
    if (!full) continue;
    const seen = new Set();
    const missing = [];
    for (const al of full.albums) {
      if (!['album', 'ep'].includes(al.recordType) || SKIP_ALBUM.test(al.title)) continue;
      if (String(al.artistId) !== String(id)) continue; // Features/Kompilationen anderer
      const key = jellyfin.albumKey(al.title);
      if (seen.has(key)) continue;
      seen.add(key);
      if (index.hasAlbum(name, al.title) || state.albums[al.id]) continue;
      missing.push({ ...al, artist: name });
    }
    if (missing.length) out.push({ id, name, picture: full.pictureSmall ?? full.picture, libSongs: index.artistSongs(name), albums: missing });
  }
  out.sort((a, b) => b.libSongs - a.libSongs);
  return { at: Date.now(), artists: out, albums: out.flatMap((a) => a.albums) };
}
const gapsView = backgroundValue(computeGaps, { maxAge: 30 * 60 * 1000, wait: 2000 });
export const gaps = () => gapsView.get();

// --- Autopilot ----------------------------------------------------------------------

let autoRunning = false;
const autoLog = (text) => {
  state.auto.log = [{ at: Date.now(), text }, ...state.auto.log].slice(0, 30);
  log('entdecken', `Autopilot: ${text}`);
};
const presetDone = (p) => state.wishes.some((w) => presetKey(w.text) === presetKey(p.text) && w.accepted);
const PRESET_TRIES = 2; // danach wird eine Vorlage übersprungen statt den Autopiloten zu blockieren
const presetSkipped = (p) => (state.auto.failed?.[presetKey(p.text)] ?? 0) >= PRESET_TRIES;

/**
 * Ein Schritt. Ist die Warteschlange knapp, kommt Künstler-Nachschub (große Mengen) im Wechsel
 * mit den Vorlagen; sonst je Schritt eine offene Vorlage. Scheitert eine Vorlage zweimal, wird
 * sie übersprungen.
 */
export async function autoStep({ force = false } = {}) {
  const a = state.auto;
  if (autoRunning || (!a.enabled && !force) || !ai.isConfigured() || busy) return status();
  // Ohne Premium kein Nachschub: im Gratis-Modus wird nur gezielt geladen (und später ersetzt)
  if (deemix.quality().free) return status();
  autoRunning = true;
  a.failed ??= {};
  let open = null;
  try {
    open = PRESETS.find((p) => !presetDone(p) && !presetSkipped(p));
    const low = collection.queueSize() < AUTO_LOW;
    const wantMore = a.added < a.target && (force || low) && (!open || a.lastKind !== 'more');
    if (wantMore) {
      // Nachschub: Künstler, die zu deiner Bibliothek passen, je ihre Top-Songs
      a.lastKind = 'more';
      open = null;
      const n = await guarded('auto', () => moreArtists());
      a.added += n;
    } else if (open) {
      a.lastKind = 'preset';
      const existing = state.wishes.find((w) => presetKey(w.text) === presetKey(open.text));
      let entry = existing;
      if (!entry) {
        await wish(open.text);
        entry = state.wishes[0];
      }
      await acceptWish(entry.id);
      delete a.failed[presetKey(open.text)];
      a.added += entry.tracks.length;
      autoLog(`Vorlage „${open.title}“ → Playlist „KI: ${entry.title}“ (${entry.tracks.length} Songs)`);
    } else if (a.added >= a.target) {
      if (a.enabled) autoLog(`Ziel erreicht (${a.added} Songs) – Autopilot pausiert`);
      a.enabled = false;
    }
    a.lastError = null;
  } catch (err) {
    a.lastError = err.message;
    if (open) {
      const key = presetKey(open.text);
      a.failed[key] = (a.failed[key] ?? 0) + 1;
      if (a.failed[key] >= PRESET_TRIES) autoLog(`Vorlage „${open.title}“ übersprungen (${err.message})`);
    }
    log('entdecken', `Autopilot: ${err.message}`);
  } finally {
    a.lastAt = Date.now();
    autoRunning = false;
    await save();
  }
  return status();
}

/** KI schlägt passende Künstler vor (nie dieselben zweimal), Top-Songs kommen in „KI-Nachschub“. */
async function moreArtists() {
  const sig = await signals();
  const index = await jellyfin.trackIndex({ maxAge: 10 * 60 * 1000 }).catch(() => null);
  const library = index?.artists().slice(0, 80).map((x) => `${x.name} (${x.count})`) ?? [];
  const used = state.auto.used;
  const res = await ai.askJson({
    system: SYSTEM,
    maxTokens: 3000,
    temperature: 0.7,
    user: `${tasteText(sig)}
${state.profile?.text ? `\nSein Profil: ${state.profile.text}` : ''}
${library.length ? `\nSeine Bibliothek (Künstler mit den meisten Songs): ${library.join(', ')}` : ''}
${used.length ? `\nSchon vorgeschlagen, NICHT wiederholen: ${used.slice(-400).join(', ')}` : ''}

Aufgabe: ${AUTO_ARTISTS} Künstler, deren bekannteste Songs seine Bibliothek sinnvoll ergänzen – zu 75 % nah an dem, was er hört (alle seine Richtungen abdecken, nicht nur eine), zu 25 % angrenzende Entdeckungen. Bevorzugt Künstler mit vielen bekannten Songs. Nicht die Künstler, die oben in der Bibliothek schon mit vielen Songs stehen.
Format: {"artists":[{"name":"…","why":"kurz, Deutsch"}]}`,
  });
  const have = new Set(artists.status().artists.map((x) => norm(x.name)));
  let current = [];
  try {
    current = imports.get(AUTO_ID).tracks ?? [];
  } catch {}
  const ids = new Set(current.map((t) => String(t.id)));
  const fresh = [];
  const names = [];
  for (const s of res.artists ?? []) {
    if (!s?.name || used.some((u) => norm(u) === norm(s.name)) || have.has(norm(s.name))) continue;
    const art = await findArtist(s.name);
    if (!art) continue;
    names.push(art.name);
    const top = await deezer.artistTop(art.id, AUTO_SONGS).catch(() => []);
    for (const t of top) {
      if (ids.has(String(t.id)) || index?.find(t)) continue;
      ids.add(String(t.id));
      fresh.push(t);
    }
  }
  state.auto.used = [...used, ...(res.artists ?? []).map((x) => x?.name).filter(Boolean)].slice(-1000);
  if (!fresh.length) {
    autoLog('Nachschub: keine neuen Songs gefunden');
    return 0;
  }
  // Eine Liste ohne Jellyfin-Playlist – die Songs landen einfach in der Bibliothek
  await imports.save(asImport(AUTO_ID, 'KI-Nachschub', [...current, ...fresh], fresh[0]?.cover));
  await collection.setExtras({ [AUTO_ID]: 'KI-Nachschub' });
  autoLog(`Nachschub: ${names.length} Künstler, ${fresh.length} neue Songs (${names.slice(0, 6).join(', ')}${names.length > 6 ? ' …' : ''})`);
  return fresh.length;
}

/** Autopilot an/aus, Ziel in Songs. */
export async function setAuto({ enabled, target } = {}) {
  if (target !== undefined) {
    const n = Number(target);
    if (!Number.isInteger(n) || n < 500 || n > 20000) throw new HttpError(400, 'Ziel: 500 bis 20.000 Songs');
    state.auto.target = n;
  }
  if (enabled !== undefined) state.auto.enabled = Boolean(enabled);
  await save();
  if (state.auto.enabled) setTimeout(() => autoStep().catch(() => {}), 1000);
  return status();
}

// --- Status -------------------------------------------------------------------------

export function status() {
  const rated = allRated();
  const listIds = [LIKED_ID, ALBUMS_ID, AUTO_ID, ...state.wishes.filter((w) => w.accepted).map((w) => wishId(w.id))];
  return {
    ai: ai.status(),
    busy,
    note: state.note,
    rounds: state.rounds.map((r, i) => ({ no: i + 1, at: r.at, tracks: r.tracks })).reverse(),
    counts: { rated: rated.length, liked: rated.filter((t) => t.rating === 1).length, disliked: rated.filter((t) => t.rating === -1).length },
    profile: state.profile,
    picks: state.picks,
    acceptedAlbums: Object.keys(state.albums),
    wishes: state.wishes.map(({ tracks, ...w }) => ({ ...w, count: tracks.length, sample: tracks.slice(0, 8).map(line) })),
    queued: collection.queuedFor(listIds),
    auto: {
      ...state.auto,
      used: state.auto.used.length,
      running: autoRunning,
      free: deemix.quality().free,
      queue: collection.queueSize(),
      low: AUTO_LOW,
      failed: undefined,
      presets: PRESETS.map((p) => ({ title: p.title, done: presetDone(p), skipped: !presetDone(p) && presetSkipped(p) })),
    },
  };
}

export const _test = { tasteText, asImport };
