// Sammlung: Bibliothek in großen Mengen aufbauen – die bekanntesten Songs je Jahrzehnt und Genre.
//
// Quelle sind Deezers Playlists zum Thema (Redaktions-Playlists bevorzugt). Ein Song, der in
// vielen davon steht, ist ein Klassiker → er kommt zuerst. Danach entscheidet Deezers
// Beliebtheit. Geladen wird gedrosselt (Tageslimit), nur über Deezer in mind. MP3 320 und ohne
// YouTube-Rückfall. Jede Kategorie wird eine eigene Jellyfin-Playlist ("80er (Sammlung)").
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import * as deemix from './deemix.js';
import * as deezer from './deezer.js';
import * as downloads from './downloads.js';
import * as imports from './imports.js';
import * as jellyfin from './jellyfin.js';
import * as notify from './notify.js';
import { cleanTitle } from './spotify.js';
import * as sync from './sync.js';
import { HttpError, log, norm, readJson, writeJson } from './util.js';

const FILE = path.join(config.dataDir, 'collection.json');
const MB_PER_SONG = 9; // MP3 320, ~3:45
const PARALLEL = 20; // so viele Sammlungs-Downloads gleichzeitig bei Deemix
const MAX_RETRIES = 2; // vorübergehende Fehler (Neustart, Zeitüberschreitung …) so oft neu versuchen
const ATTEMPT_FACTOR = 1.5; // Schutz fürs Deezer-Konto: höchstens 1,5 × Tageslimit Versuche pro Tag
/** Fehler, die nichts mit dem Song zu tun haben – ein späterer Versuch klappt meist. */
export const isTransient = (error = '') =>
  /Zeitüberschreitung|Neustart|verschwunden|nicht erreichbar|timeout|timed out|aborted|ECONN|EAI_AGAIN|fetch failed|socket|503|502|504/i.test(error) &&
  !/nicht verfügbar|128|schon geladen/i.test(error);
// Gratis-Modus (kein Premium): nur deine Listen (Wünsche, Künstler, Verlauf, Imports) in MP3 128,
// höchstens so viele pro Tag. Die großen Sammlungs-Kategorien warten auf Premium. 0 = gar nichts.
export const FREE_LIMITS = [0, 100, 250, 500];
const PUMP_MS = Number(process.env.COLLECTION_PUMP_MS) || 60 * 1000; // *_MS nur zum Testen

const D = 'Jahrzehnte';
const G = 'Genres';
const S = 'Stimmungen';
const A = 'Aktivitäten';
const I = 'International';
const Z = 'Saison';
export const CATEGORIES = [
  { id: '60s', group: D, name: '60er', queries: ['60er Hits', '60s Hits', 'Best of 60s', 'Sixties Classics'], match: /60|sixties|sechziger/i },
  { id: '70s', group: D, name: '70er', queries: ['70er Hits', '70s Hits', 'Best of 70s', 'Seventies Classics'], match: /70|seventies|siebziger/i },
  { id: '80s', group: D, name: '80er', queries: ['80er Hits', '80s Hits', 'Best of 80s', 'Eighties Classics'], match: /80|eighties|achtziger/i },
  { id: '90s', group: D, name: '90er', queries: ['90er Hits', '90s Hits', 'Best of 90s', 'Nineties Classics'], match: /90|nineties|neunziger/i },
  { id: '00s', group: D, name: '2000er', queries: ['2000er Hits', '2000s Hits', 'Best of 2000s', 'Hits 2000-2009'], match: /2000|00s|00er|noughties|nuller/i },
  { id: '10s', group: D, name: '2010er', queries: ['2010er Hits', '2010s Hits', 'Best of 2010s', 'Hits 2010-2019'], match: /2010|10s|10er|zehner/i },
  { id: '20s', group: D, name: '2020er', queries: ['2020er Hits', '2020s Hits', 'Hits 2025', 'Hits 2024', 'Hits 2023'], match: /202\d|20s|20er/i },
  { id: 'pop', group: G, name: 'Pop', queries: ['Pop Hits', 'Pop Classics', 'Top Pop'], match: /pop/i },
  { id: 'rock', group: G, name: 'Rock', queries: ['Rock Classics', 'Rock Hits', 'Classic Rock'], match: /rock/i },
  { id: 'hiphop', group: G, name: 'Hip-Hop', queries: ['Hip Hop Classics', 'Rap Hits', 'Hip Hop Hits'], match: /hip.?hop|rap/i },
  { id: 'deutschrap', group: G, name: 'Deutschrap', queries: ['Deutschrap Hits', 'Deutschrap Klassiker', 'Deutschrap'], match: /deutsch.?rap|german rap/i },
  { id: 'dance', group: G, name: 'Dance & House', queries: ['Dance Hits', 'House Hits', 'Dance Classics'], match: /dance|house|edm/i },
  { id: 'electronic', group: G, name: 'Techno & Electronic', queries: ['Techno', 'Melodic Techno', 'Deep House', 'Electronic Hits'], match: /techno|electro|electronic|house/i },
  { id: 'rnb', group: G, name: 'R&B & Soul', queries: ['R&B Hits', 'RnB Classics', 'Soul Classics'], match: /r&b|rnb|r'n'b|soul/i },
  { id: 'deutschpop', group: G, name: 'Deutschpop', queries: ['Deutschpop', 'Deutsche Hits', 'Neue Deutsche Welle'], match: /deutsch|german|ndw|neue deutsche/i },
  { id: 'schlager', group: G, name: 'Schlager & Party', queries: ['Schlager Hits', 'Party Schlager', 'Schlager Klassiker'], match: /schlager|party/i },
  { id: 'indie', group: G, name: 'Indie & Alternative', queries: ['Indie Hits', 'Alternative Hits', 'Indie Rock'], match: /indie|alternative/i },
  { id: 'metal', group: G, name: 'Metal & Hard Rock', queries: ['Metal Classics', 'Metal Hits', 'Hard Rock Classics'], match: /metal|hard rock/i },
  { id: 'funk', group: G, name: 'Funk & Disco', queries: ['Funk Classics', 'Disco Hits', 'Disco Classics'], match: /funk|disco/i },
  { id: 'reggae', group: G, name: 'Reggae & Dancehall', queries: ['Reggae Classics', 'Reggae Hits', 'Dancehall Hits'], match: /reggae|dancehall/i },
  { id: 'latin', group: G, name: 'Latin', queries: ['Latin Hits', 'Reggaeton Hits', 'Latin Pop'], match: /latin|reggaeton|latino/i },
  { id: 'chill', group: G, name: 'Chill & Lounge', queries: ['Chill Hits', 'Chillout Lounge', 'Relax Chill'], match: /chill|lounge|relax/i },
  { id: 'jazz', group: G, name: 'Jazz', queries: ['Jazz Classics', 'Jazz Essentials', 'Smooth Jazz'], match: /jazz/i },
  { id: 'classical', group: G, name: 'Klassik', queries: ['Klassik Hits', 'Classical Essentials', 'Best of Classical'], match: /klassik|classical/i },
  { id: 'country', group: G, name: 'Country', queries: ['Country Hits', 'Country Classics'], match: /country/i },
  { id: 'film', group: G, name: 'Filmmusik', queries: ['Filmmusik', 'Movie Soundtracks', 'Best Movie Themes'], match: /film|movie|soundtrack/i },

  // Stimmungen – Suchbegriffe auf Deutsch und Englisch, weil Deezers Redaktion beides nutzt
  { id: 'happy', group: S, name: 'Gute Laune', queries: ['Gute Laune', 'Happy Hits', 'Feel Good Hits', 'Good Vibes'], match: /gute laune|happy|feel.?good|good vibes|fröhlich/i },
  { id: 'sad', group: S, name: 'Traurig', queries: ['Traurige Lieder', 'Sad Songs', 'Sad Hits', 'Herzschmerz'], match: /traurig|sad|herzschmerz|heartbreak|broken heart/i },
  { id: 'lonely', group: S, name: 'Melancholisch & Allein', queries: ['Melancholie', 'Lonely', 'Alone Songs', 'Nachdenklich'], match: /melanchol|lonely|alone|allein|einsam|nachdenklich/i },
  // Stimmung für den Abend zu zweit (Dinner, Kuscheln, Date Night) – nicht "Lieder über Liebe"
  {
    id: 'romantic',
    group: S,
    name: 'Romantisch',
    v: 2,
    queries: ['Candlelight Dinner', 'Date Night', 'Romantischer Abend', 'Kuschelsongs', 'Romantic Dinner', 'Slow Dance', 'Romantic Jazz'],
    match: /candle|kerzen|date night|romantische?r? abend|romantic (dinner|evening|night|jazz)|kuschel|cuddl|slow dance|zu zweit|for two/i,
    exclude: /hits|charts|party|herzschmerz|heartbreak|breakup|sad|traurig|kinder|kids|schlager|workout/i,
  },
  { id: 'sensual', group: S, name: 'Sensual', v: 2, queries: ['Sensual', 'Bedroom R&B', 'Slow Jams', 'Sexy Songs'], match: /sensual|bedroom|slow jam|sexy|sinnlich/i },
  { id: 'party', group: S, name: 'Party', queries: ['Party Hits', 'Partymix', 'Party Classics', 'Pre-Party'], match: /party/i },
  { id: 'motivation', group: S, name: 'Motivation', queries: ['Motivation', 'Power Songs', 'Beast Mode', 'Pump Up'], match: /motivat|power|beast mode|pump.?up/i },
  { id: 'relax', group: S, name: 'Entspannen', queries: ['Entspannen', 'Chill Vibes', 'Relax', 'Calm'], match: /entspann|chill|relax|calm|ruhig/i },
  { id: 'sleep', group: S, name: 'Einschlafen', queries: ['Einschlafen', 'Sleep', 'Schlafmusik'], match: /einschlaf|schlaf|sleep/i },

  // Aktivitäten
  // Nur Hartes fürs Training: Phonk, Gym-Rap, Drill, Hardstyle, Hard Techno – kein Metal, kein Fitness-Pop
  {
    id: 'gym',
    group: A,
    name: 'Gym & Workout',
    v: 3,
    queries: ['Beast Mode', 'Gym Phonk', 'Gym Rap', 'Drill Workout', 'Hardstyle Workout', 'Hard Techno Workout', 'Aggressive Workout'],
    match: /beast|phonk|gym rap|rap workout|drill|hardstyle|hard techno|aggressive|hardcore|bodybuilding|lifting/i,
    exclude: /metal|rock|punk|pop|hits|charts|party|cardio|yoga|pilates|dance|feel.?good|happy|chill|zumba|aerobic/i,
  },
  { id: 'running', group: A, name: 'Laufen', queries: ['Running', 'Laufen', 'Jogging', 'Running Hits'], match: /running|laufen|jogg|run\b/i },
  { id: 'roadtrip', group: A, name: 'Roadtrip', queries: ['Roadtrip', 'Road Trip', 'Autofahren', 'Driving Songs'], match: /road.?trip|autofahr|driving|\bdrive\b|autobahn/i },
  { id: 'hiking', group: A, name: 'Wandern & Outdoor', queries: ['Wandern', 'Hiking', 'Outdoor', 'Adventure'], match: /wander|hiking|hike|outdoor|adventure|abenteuer/i },
  { id: 'focus', group: A, name: 'Fokus & Arbeiten', queries: ['Deep Focus', 'Konzentration', 'Fokus', 'Study'], match: /fokus|focus|konzentr|study|lernen|productiv/i },
  { id: 'cooking', group: A, name: 'Kochen & Dinner', queries: ['Kochen', 'Dinner', 'Dinner Jazz', 'Cooking'], match: /koch|dinner|cooking|abendessen/i },
  { id: 'morning', group: A, name: 'Morgen & Kaffee', queries: ['Sonntagmorgen', 'Morning Coffee', 'Guten Morgen', 'Kaffee'], match: /morgen|morning|kaffee|coffee|sonntag|sunday|frühstück|breakfast/i },
  { id: 'summer', group: A, name: 'Sommer & Strand', queries: ['Sommer Hits', 'Summer Hits', 'Beach Hits', 'Strand'], match: /sommer|summer|beach|strand/i },
  { id: 'acoustic', group: A, name: 'Akustik & Lagerfeuer', queries: ['Akustik', 'Acoustic Hits', 'Lagerfeuer', 'Unplugged'], match: /akusti|acoustic|lagerfeuer|campfire|unplugged/i },
  { id: 'afterwork', group: A, name: 'Feierabend & Wochenende', queries: ['Feierabend', 'Afterwork', 'Wochenende', 'Friday Feeling'], match: /feierabend|after.?work|wochenende|weekend|freitag|friday/i },

  // International – "match" als Liste: alle Bedingungen müssen im Playlist-Titel stecken
  {
    id: 'arabic_classic',
    group: I,
    name: 'Arabisch – Klassiker',
    queries: ['Arabic Classics', 'Tarab', 'Arabic Golden Oldies', 'Arabic Legends', 'طرب'],
    match: [/arab|عرب|tarab|طرب/i, /classic|oldies|golden|legend|tarab|طرب|زمن|كلاسيك/i],
  },
  {
    id: 'arabic_2000s',
    group: I,
    name: 'Arabisch – 2000er & 2010er',
    queries: ['Arabic 2000s', 'Arabic Throwback', 'Arabic Hits 2010s', 'Arabic Nostalgia'],
    match: [/arab|عرب/i, /2000|2010|00s|10s|throwback|nostalg/i],
  },
  {
    id: 'arabic_new',
    group: I,
    name: 'Arabisch – Aktuell',
    queries: ['Arabic Hits', 'Top Arabic', 'New Arabic', 'Arabic Pop', 'Arabic Rap', 'Khaleeji Hits'],
    match: [/arab|عرب|khaleeji|خليج/i],
    exclude: /classic|oldies|golden|legend|tarab|طرب|throwback|nostalg|2000|90s|80s|70s/i,
  },
  {
    id: 'turkish_classic',
    group: I,
    name: 'Türkisch – Klassiker',
    queries: ['Türkçe Klasikler', 'Turkish Classics', 'Nostalji Türkçe Pop', '90lar Türkçe Pop', 'Efsane Türkçe Şarkılar'],
    match: [/türk|turk/i, /klasik|classic|nostalji|90lar|80ler|eski|efsane|sanat|legend/i],
  },
  {
    id: 'turkish_new',
    group: I,
    name: 'Türkisch – Aktuell',
    queries: ['Türkçe Pop Hits', 'Turkish Hits', 'Türkçe Hit', 'Türkçe Rap', 'Yeni Türkçe'],
    match: [/türk|turk/i],
    exclude: /klasik|classic|nostalji|90lar|80ler|eski|efsane|sanat|legend/i,
  },

  // Saison
  { id: 'christmas', group: Z, name: 'Weihnachten', queries: ['Christmas Hits', 'Weihnachtslieder', 'Christmas Classics', 'Deutsche Weihnachtslieder', 'Weihnachtshits'], match: /christmas|weihnacht|xmas|x-mas/i },
  { id: 'newyear', group: Z, name: 'Silvester', queries: ['Silvester Party', 'Silvester Hits', 'New Year Party', 'New Years Eve'], match: /silvester|new year/i },
  { id: 'carnival', group: Z, name: 'Karneval', queries: ['Karneval Hits', 'Fasching Hits', 'Kölsche Hits', 'Karnevalsmusik'], match: /karneval|fasching|fastnacht|kölsch/i },
];
const byId = new Map(CATEGORIES.map((c) => [c.id, c]));
const titleFits = (cat, title) =>
  [cat.match].flat().every((re) => re.test(title)) && !cat.exclude?.test(title);
const importId = (catId) => `col-${catId}`;

/**
 * @type {{targets: Record<string, number>, cats: Record<string, {status: string, count?: number, sources?: string[], error?: string, at?: number}>,
 *   queue: {id: string, cat: string}[], queued: number, dailyLimit: number, day: string, today: number, paused: boolean, notice: string|null}}
 */
let state;
let collecting = false;
let pumping = false;

const save = () => writeJson(FILE, state).catch((err) => log('sammlung', err.message));
let saveTimer = null;
const saveSoon = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 2000);
};
const today = () => new Date().toISOString().slice(0, 10);

export async function init() {
  state = { targets: {}, cats: {}, queue: [], queued: 0, dailyLimit: 1000, freeLimit: 250, day: today(), today: 0, paused: false, notice: null, ...(await readJson(FILE, {})) };
  // Nach Neustart unterbrochene Zusammenstellung neu anstoßen
  // Nach Neustart unterbrochene oder geänderte Kategorien (neue Suchdefinition) neu zusammenstellen
  const outdated = Object.keys(state.targets).some((id) => {
    const c = state.cats[id];
    return c?.status === 'collecting' || (c?.status === 'ready' && (c.v ?? 1) !== (byId.get(id)?.v ?? 1));
  });
  if (outdated) setTimeout(() => collectMissing().catch(() => {}), 20 * 1000);
  setInterval(() => pump().catch((err) => log('sammlung', err.message)), PUMP_MS);
  // Fertige und fehlgeschlagene Sammlungs-Downloads zählen (die Download-Liste hält nur die letzten 300)
  downloads.events.on('finished', (job) => {
    if (!job.reason?.startsWith('Sammlung')) return;
    if (state.day !== today()) Object.assign(state, { day: today(), today: 0, doneToday: 0 });
    state.stats ??= { done: 0, failed: 0 };
    if (job.status === 'done') {
      state.stats.done++;
      state.doneToday = (state.doneToday ?? 0) + 1;
      if (state.retries) delete state.retries[job.id];
    } else if (job.status === 'failed') {
      state.stats.failed++;
      // Vorübergehender Fehler → hinten wieder anstellen (höchstens MAX_RETRIES Mal)
      state.retries ??= {};
      const n = state.retries[job.id] ?? 0;
      if (job.type === 'track' && isTransient(job.error) && n < MAX_RETRIES && !state.queue.some((q) => String(q.id) === String(job.id))) {
        state.retries[job.id] = n + 1;
        state.queue.push({ id: job.id, cat: catByLabel(job.reason) });
        state.stats.retried = (state.stats.retried ?? 0) + 1;
        log('sammlung', `${job.artist} – ${job.title}: neuer Versuch ${n + 1}/${MAX_RETRIES} (${job.error})`);
      }
    }
    saveSoon();
  });
  // Alte Warteschlange (vor dem Reihum-Mischen) einmal neu ordnen
  if (state.queue.length) setTimeout(() => rebuildQueue().catch((err) => log('sammlung', err.message)), 30 * 1000);
}

/** "Sammlung 90er" → Kategorie-ID (für neu angestellte Wiederholungen) */
function catByLabel(reason = '') {
  const label = reason.replace(/^Sammlung\s*/, '');
  const cat = CATEGORIES.find((c) => c.name === label);
  if (cat) return cat.id;
  return Object.entries(state.extra ?? {}).find(([, name]) => name === label)?.[0] ?? '';
}

// --- Zusammenstellen ----------------------------------------------------------

const songKey = (t) => `${norm(t.artist)}|${norm(cleanTitle(t.title))}`;

async function collect(cat, target) {
  // Passende Playlists finden; Redaktions-Playlists von Deezer zuerst
  const found = new Map();
  for (const q of cat.queries) {
    const list = await deezer.searchPlaylists(q, 25).catch(() => []);
    list.forEach((p, i) => {
      if (!titleFits(cat, p.title) || p.nbTracks < 20) return;
      const score = (/deezer/i.test(p.owner) ? 1000 : 0) + (25 - i) * 4 + Math.min(p.nbTracks, 300) / 10;
      const prev = found.get(p.id);
      if (!prev || prev.score < score) found.set(p.id, { ...p, score });
    });
  }
  const chosen = [...found.values()].sort((a, b) => b.score - a.score).slice(0, Math.min(15, Math.max(6, Math.ceil(target / 60))));
  if (!chosen.length) throw new Error('keine passenden Playlists bei Deezer gefunden');

  // Wie oft steht ein Song in diesen Playlists? Häufig = Klassiker
  const songs = new Map();
  for (const p of chosen) {
    const pl = await deezer.playlist(p.id).catch(() => null);
    for (const t of pl?.tracks ?? []) {
      if (t.duration < 60 || t.duration > 15 * 60) continue; // Intros, Mixe
      const k = songKey(t);
      const s = songs.get(k);
      if (s) {
        s.freq++;
        if ((t.rank ?? 0) > (s.track.rank ?? 0)) s.track = t; // bekannteste Version behalten
      } else {
        songs.set(k, { track: t, freq: 1 });
      }
    }
  }
  const ranked = [...songs.values()].sort((a, b) => b.freq - a.freq || (b.track.rank ?? 0) - (a.track.rank ?? 0));
  return {
    tracks: ranked.slice(0, target).map((s, i) => ({ ...s.track, preview: null, position: i })),
    sources: chosen.map((p) => p.title),
    cover: chosen[0]?.cover ?? null,
  };
}

async function collectMissing() {
  if (collecting) return;
  collecting = true;
  try {
    for (const [catId, target] of Object.entries(state.targets)) {
      const c = state.cats[catId];
      // Neu zusammenstellen, wenn sich Anzahl oder Suchdefinition (v) geändert hat
      if (c?.status === 'ready' && !c.stale && c.target === target && (c.v ?? 1) === (byId.get(catId)?.v ?? 1)) continue;
      const cat = byId.get(catId);
      state.cats[catId] = { ...c, status: 'collecting', target };
      await save();
      try {
        const { tracks, sources, cover } = await collect(cat, target);
        await imports.save({
          id: importId(catId),
          source: 'dz',
          kind: 'collection',
          link: null,
          title: `${cat.name} (Sammlung)`,
          owner: 'Tonspur',
          cover,
          coverSmall: cover,
          trackCount: tracks.length,
          tracks,
          missing: [],
          missingTracks: [],
          complete: true,
          importedAt: Date.now(),
        });
        state.cats[catId] = { status: 'ready', target, count: tracks.length, sources, at: Date.now(), v: cat.v ?? 1 };
        log('sammlung', `${cat.name}: ${tracks.length} Songs aus ${sources.length} Playlists`);
        await sync.setCollection(importId(catId), true);
      } catch (err) {
        state.cats[catId] = { status: 'error', target, error: err.message, at: Date.now() };
        log('sammlung', `${cat.name}: ${err.message}`);
      }
      await save();
    }
    await rebuildQueue();
  } finally {
    collecting = false;
  }
  pump().catch(() => {});
}

/**
 * Warteschlange aus allen Kategorien neu bilden: nur Songs, die noch fehlen und nicht schon
 * bei Deemix liegen. Reihum gemischt (Platz 1 jeder Kategorie, dann Platz 2 …), damit alle
 * Playlists gleichmäßig wachsen und die größten Hits zuerst kommen. Wird eine Kategorie
 * verkleinert oder entfernt, fallen ihre überzähligen Songs so automatisch heraus.
 */
async function rebuildQueue() {
  const index = await jellyfin.trackIndex({ maxAge: 5 * 60 * 1000 }).catch(() => null);
  const lists = [];
  // Zusätzliche Listen (z. B. Spotify-Historie) kommen vor allen Kategorien
  for (const [id, name] of Object.entries(state.extra ?? {})) {
    try {
      lists.push({ catId: id, tracks: imports.get(id).tracks, first: true, name });
    } catch {}
  }
  for (const catId of Object.keys(state.targets)) {
    if (state.cats[catId]?.status !== 'ready') continue;
    try {
      lists.push({ catId, tracks: imports.get(importId(catId)).tracks });
    } catch {}
  }
  const seen = new Set();
  const queue = [];
  const push = (t, catId) => {
    if (!t || seen.has(t.id)) return;
    seen.add(t.id);
    if (index?.find(t)) return; // schon in der Bibliothek
    const job = downloads.get(`track:${t.id}`);
    if (job && job.status !== 'failed') return; // läuft schon oder ist fertig
    if (downloads.isDone(`track:${t.id}`)) return; // früher schon fertig geladen (dauerhafte Liste)
    queue.push({ id: t.id, cat: catId });
  };
  // "Vorgezogene" Listen ganz nach vorn, in der gewählten Reihenfolge, jeweils komplett
  for (const pid of state.priority ?? []) {
    const l = lists.find((x) => x.catId === pid);
    if (l) for (const t of l.tracks) push(t, l.catId);
  }
  // Vorrangige Listen (Historie, Künstler) reihum: Platz 1 jeder Liste, dann Platz 2 …
  const firsts = lists.filter((l) => l.first);
  const longestFirst = Math.max(0, ...firsts.map((l) => l.tracks.length));
  for (let i = 0; i < longestFirst; i++) for (const l of firsts) push(l.tracks[i], l.catId);
  const cats = lists.filter((l) => !l.first);
  const longest = Math.max(0, ...cats.map((l) => l.tracks.length));
  for (let i = 0; i < longest; i++) {
    for (const { catId, tracks } of cats) {
      push(tracks[i], catId);
    }
  }
  const before = state.queue.length;
  state.queue = queue;
  log('sammlung', `Warteschlange neu: ${queue.length} Songs (vorher ${before})`);
  await save();
}

// --- Laden ---------------------------------------------------------------------

async function pump() {
  if (pumping || state.paused || !state.queue.length) return;
  pumping = true;
  try {
    if (state.day !== today()) Object.assign(state, { day: today(), today: 0, doneToday: 0 });
    const free = deemix.quality().free;
    const limit = free ? Math.min(state.freeLimit ?? 250, state.dailyLimit) : state.dailyLimit;
    const isExtra = (item) => Boolean(state.extra?.[item.cat]);
    if (free && !limit) {
      state.notice = 'Gratis-Modus: aus der Warteschlange wird nichts geladen (0 pro Tag). Spotify-Sync und Suche laden weiter in MP3 128.';
      return;
    }
    if (free && !state.queue.some(isExtra)) {
      state.notice = 'Gratis-Modus: die Sammlungs-Kategorien warten auf Premium. Deine eigenen Listen sind durch.';
      return;
    }
    // Das Tageslimit zählt fertige Downloads – Fehlschläge fressen es nicht mehr auf.
    // Zusätzlich höchstens 1,5 × Limit Versuche pro Tag (Schutz fürs Deezer-Konto).
    const open = downloads.list().filter((j) => j.reason?.startsWith('Sammlung') && ['queued', 'downloading'].includes(j.status)).length;
    const done = state.doneToday ?? 0;
    const attemptCap = Math.ceil(limit * ATTEMPT_FACTOR);
    if (done >= limit) {
      state.notice = free
        ? `Gratis-Modus: heute ${limit} Songs in MP3 128 geladen – morgen geht es weiter. Im nächsten Premium-Monat bringt das Qualitäts-Upgrade sie auf 320.`
        : `Tageslimit erreicht (${state.dailyLimit} fertig) – morgen geht es weiter.`;
      return;
    }
    if (state.today >= attemptCap) {
      state.notice = `Heute schon ${state.today} Versuche, aber nur ${done} fertig – zum Schutz deines Deezer-Kontos geht es morgen weiter.`;
      return;
    }
    state.notice = free
      ? `Gratis-Modus: lädt nur deine eigenen Listen in MP3 128, höchstens ${limit} am Tag. Die Sammlungs-Kategorien warten auf Premium.`
      : null;
    let room = Math.min(PARALLEL - open, limit - done - open, attemptCap - state.today);
    while (room > 0 && state.queue.length) {
      // Premium mitten im Laden weg (Deemix meldet nur noch 128) → ab hier Gratis-Regeln
      if (!free && deemix.quality().free) break;
      const at = free ? state.queue.findIndex(isExtra) : 0;
      if (at < 0) break;
      const [item] = state.queue.splice(at, 1);
      const cat = byId.get(item.cat);
      const existing = downloads.get(`track:${item.id}`);
      if (existing && existing.status !== 'failed') continue;
      try {
        const label = cat?.name ?? state.extra?.[item.cat] ?? '';
        // Kategorien: nur Deezer. Extra-Listen (deine eigene Historie) dürfen auf YouTube ausweichen.
        const extra = Boolean(state.extra?.[item.cat]);
        const job = await downloads.enqueue({ type: 'track', id: item.id, reason: `Sammlung ${label}`.trim(), meta: { noFallback: !extra || free, minBitrate: free ? 1 : 3 } });
        // Nur frisch eingereihte zählen (nicht "schon da" oder schon früher geladen)
        if (['queued', 'downloading'].includes(job.status)) {
          state.today++;
          state.queued++;
          room--;
        }
      } catch (err) {
        log('sammlung', `${item.id}: ${err.message}`);
        // Nur die Qualität passte nicht (Premium gerade weg) → Song bleibt in der Warteschlange
        if (/lädt gerade nur/.test(err.message)) state.queue.splice(at, 0, item);
      }
    }
    if (!state.queue.length) {
      notify.quiet('Sammlung komplett eingereiht', `Alle ${state.queued} Songs sind bei Deemix. Die Playlists füllen sich, sobald die Downloads fertig sind.`, { tags: ['tada'] });
    }
  } finally {
    pumping = false;
    await save();
  }
}

// --- Oberfläche ----------------------------------------------------------------

async function disk() {
  try {
    const s = await fs.statfs(config.musicDir);
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  } catch {
    return null;
  }
}

export async function status() {
  const syncs = new Map(sync.status().map((s) => [s.id, s]));
  const cats = CATEGORIES.map(({ id, group, name }) => {
    const c = state.cats[id];
    const r = syncs.get(importId(id))?.result;
    return {
      id,
      group,
      name,
      target: state.targets[id] ?? 0,
      status: c?.status ?? null,
      count: c?.count ?? null,
      inLibrary: r?.inLibrary ?? 0,
      error: c?.error ?? null,
      sources: c?.sources ?? [],
    };
  });
  const failed = downloads.list().filter((j) => j.reason?.startsWith('Sammlung') && j.status === 'failed').length;
  return {
    categories: cats,
    queue: state.queue.length,
    queuedTotal: state.queued,
    failed,
    dailyLimit: state.dailyLimit,
    today: state.today,
    paused: state.paused,
    notice: state.notice,
    collecting,
    disk: await disk(),
    mbPerSong: MB_PER_SONG,
  };
}

// --- Download-Übersicht --------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

function groupName(id) {
  if (byId.has(id)) return { name: byId.get(id).name, kind: 'Sammlung' };
  if (state.extra?.[id]) return { name: state.extra[id], kind: id.startsWith('hist-') ? 'Historie' : id.startsWith('radio-') ? 'Radio' : 'Künstler' };
  return { name: id, kind: '' };
}

/** Alles, was der Downloads-Tab braucht: Warteschlange nach Listen, laufend, fehlgeschlagen, Restdauer. */
export async function overview() {
  const jobs = downloads.list();
  const active = jobs.filter((j) => ['queued', 'downloading'].includes(j.status));
  const failed = jobs.filter((j) => j.status === 'failed');
  const groups = new Map();
  state.queue.forEach((q, i) => {
    const g = groups.get(q.cat) ?? { id: q.cat, ...groupName(q.cat), count: 0, first: i };
    g.count++;
    groups.set(q.cat, g);
  });
  const remaining = state.queue.length + active.filter((j) => j.reason?.startsWith('Sammlung')).length;
  // Restdauer: heute noch (Limit − heute schon fertig), danach volle Tage
  const leftToday = Math.max(0, state.dailyLimit - (state.day === today() ? state.doneToday ?? 0 : 0));
  const afterToday = Math.max(0, state.queue.length - leftToday);
  const days = state.queue.length ? 1 + Math.ceil(afterToday / Math.max(1, state.dailyLimit)) : 0;
  const until = state.queue.length ? new Date(Date.now() + (days - 1) * DAY_MS).toISOString().slice(0, 10) : null;
  // Hängt Deemix? Laufende Downloads, aber seit 15 Minuten keinerlei Fortschritt
  const lastMove = Math.max(0, ...active.map((j) => j.updatedAt ?? j.createdAt ?? 0));
  const stalledMin = active.length && Date.now() - lastMove > 15 * 60 * 1000 ? Math.round((Date.now() - lastMove) / 60000) : 0;
  const collectingCats = Object.values(state.cats).filter((c) => c.status === 'collecting').length;
  return {
    stalledMin,
    collectingCats,
    // Nicht auf Jellyfin warten (bei vielen Songs und Last dauert das) – letzter bekannter Wert
    library: jellyfin.librarySizeCached(),
    queue: state.queue.length,
    remaining,
    groups: [...groups.values()].sort((a, b) => a.first - b.first),
    active: active.slice(0, 40),
    activeCount: active.length,
    failed: failed.slice(0, 200),
    failedCount: failed.length,
    recent: jobs.filter((j) => j.status === 'done').slice(0, 25),
    today: state.day === today() ? state.today : 0,
    doneToday: state.day === today() ? state.doneToday ?? 0 : 0,
    retried: state.stats?.retried ?? 0,
    dailyLimit: state.dailyLimit,
    freeLimit: state.freeLimit ?? 250,
    freeLimits: FREE_LIMITS,
    paused: state.paused,
    notice: state.notice,
    quality: deemix.quality(),
    stats: state.stats ?? { done: 0, failed: 0 },
    eta: { days, until },
    priority: state.priority ?? [],
  };
}

/** Liste nach vorn holen (bleibt vorn, bis sie durch ist). */
export async function prioritize(id) {
  state.priority = [id, ...(state.priority ?? []).filter((x) => x !== id)].slice(0, 20);
  await save();
  await rebuildQueue();
  return overview();
}

/** Fehlgeschlagene erneut versuchen: Warteschlange neu bilden (fehlgeschlagene kommen wieder rein). */
export async function retryFailed() {
  await rebuildQueue();
  pump().catch(() => {});
  return overview();
}

/** Weitere Liste (Import-ID) vorrangig über die Warteschlange laden, z. B. die Spotify-Historie. */
export async function setExtra(id, name) {
  return setExtras({ [id]: name });
}

/** Mehrere Listen auf einmal: {importId: Name} hinzufügen, {importId: null} entfernen. */
export async function setExtras(changes) {
  const next = { ...(state.extra ?? {}) };
  for (const [id, name] of Object.entries(changes)) {
    if (name) next[id] = name;
    else delete next[id];
  }
  state.extra = next;
  await save();
  await rebuildQueue();
  pump().catch(() => {});
}

/** Songs in der Warteschlange (für den Autopiloten in Entdecken). */
export const queueSize = () => state.queue.length;

/** Wie viele Songs der Warteschlange gehören zu diesen Listen? */
export const queuedFor = (ids) => {
  const set = new Set(ids);
  return state.queue.filter((q) => set.has(q.cat)).length;
};

/** targets: {catId: Anzahl} (0 = Kategorie entfernen), dailyLimit, paused, refresh: [catId] oder 'all' */
export async function update({ targets, dailyLimit, freeLimit, paused, refresh } = {}) {
  if (refresh) {
    // Neu zusammenstellen (z. B. einmal im Jahr im Premium-Monat): Deezers Playlists ändern sich,
    // neue Hits kommen dazu. Songs, die rausfallen, bleiben auf der Platte (Aufräumen entscheidet).
    const ids = refresh === 'all' ? Object.keys(state.targets) : [refresh].flat().filter((id) => state.targets[id]);
    for (const id of ids) if (state.cats[id]) state.cats[id].stale = true;
    await save();
    collectMissing().catch((err) => log('sammlung', err.message));
    return status();
  }
  if (dailyLimit !== undefined) {
    const n = Number(dailyLimit);
    if (!Number.isInteger(n) || n < 50 || n > 5000) throw new HttpError(400, 'Tageslimit: 50 bis 5000');
    state.dailyLimit = n;
  }
  if (freeLimit !== undefined) {
    const n = Number(freeLimit);
    if (!FREE_LIMITS.includes(n)) throw new HttpError(400, `Gratis-Limit: ${FREE_LIMITS.join(', ')}`);
    state.freeLimit = n;
  }
  if (paused !== undefined) state.paused = Boolean(paused);
  if (targets) {
    const before = { ...state.targets };
    for (const [catId, raw] of Object.entries(targets)) {
      if (!byId.has(catId)) throw new HttpError(400, `Unbekannte Kategorie ${catId}`);
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 3000) throw new HttpError(400, 'Anzahl: 0 bis 3000');
      if (n === 0) {
        // Kategorie raus: Warteschlange leeren, geladene Songs und Jellyfin-Playlist bleiben
        delete state.targets[catId];
        delete state.cats[catId];
        await sync.setCollection(importId(catId), false);
      } else {
        state.targets[catId] = n;
      }
    }
    // Wie viel Platz wird gebraucht? Grob: Warteschlange + noch nicht zusammengestellte Kategorien
    const d = await disk();
    const fresh = Object.entries(state.targets)
      .filter(([id, n]) => state.cats[id]?.status !== 'ready' || state.cats[id]?.target !== n)
      .reduce((sum, [, n]) => sum + n, 0);
    const need = (state.queue.length + fresh) * MB_PER_SONG * 1024 * 1024;
    if (d && need > d.free * 0.9) {
      state.targets = before;
      throw new HttpError(409, `Zu wenig Speicher: gebraucht ~${Math.round(need / 1e9)} GB, frei ${Math.round(d.free / 1e9)} GB`);
    }
  }
  await save();
  if (targets) collectMissing().catch((err) => log('sammlung', err.message));
  if (paused === false || freeLimit !== undefined) pump().catch(() => {});
  return status();
}

// Nur für Tests
export const _test = { titleFits };
