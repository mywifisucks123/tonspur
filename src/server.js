import express from 'express';
import path from 'node:path';
import { VERSION, config } from './config.js';
import * as artists from './artists.js';
import * as cleanup from './cleanup.js';
import * as collection from './collection.js';
import * as deemix from './deemix.js';
import * as deezer from './deezer.js';
import * as discover from './discover.js';
import * as downloads from './downloads.js';
import * as favorites from './favorites.js';
import * as folders from './folders.js';
import * as history from './history.js';
import * as imports from './imports.js';
import * as jellyfin from './jellyfin.js';
import * as lyrics from './lyrics.js';
import * as notify from './notify.js';
import * as settings from './settings.js';
import { proxy, proxyChunked } from './proxy.js';
import * as resolver from './resolver.js';
import * as scan from './scan.js';
import * as soundcloud from './soundcloud.js';
import * as spotify from './spotify.js';
import * as sync from './sync.js';
import * as upgrade from './upgrade.js';
import { HttpError, backgroundValue, log } from './util.js';
import * as yt from './ytdlp.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(express.json({ limit: '256kb' }));

const api = express.Router();

// --- Suche & Metadaten -------------------------------------------------------

api.get('/search', async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  if (!q) return res.json({ tracks: [], albums: [], artists: [], playlists: [], local: [], soundcloud: null });

  const [remote, local, sc] = await Promise.all([
    deezer.search(q),
    jellyfin.isConfigured() ? jellyfin.searchTracks(q, 25).catch(() => []) : [],
    soundcloud.search(q).catch((err) => {
      log('soundcloud', `Suche: ${err.message}`);
      return { tracks: [], playlists: [], error: err.message };
    }),
  ]);
  // Deezer-Treffer markieren, die schon auf dem Mac Mini liegen
  for (const t of remote.tracks) {
    t.local = local.some((l) => jellyfin.matches(t, l));
  }
  res.json({ ...remote, local: local.slice(0, 8), soundcloud: sc });
});

api.get('/charts', async (_req, res) => res.json(await deezer.chart()));
api.get('/album/:id', async (req, res) => res.json(await deezer.album(req.params.id)));
api.get('/artist/:id', async (req, res) => res.json(await deezer.artist(req.params.id)));
api.get('/playlist/:id', async (req, res) => res.json(await deezer.playlist(req.params.id)));
api.get('/sc/playlist/:id', async (req, res) => res.json(await soundcloud.playlist(req.params.id)));

// --- Links importieren (Spotify-Playlist/-Album, SoundCloud-Song/-Playlist) ----

api.post('/import', async (req, res) => {
  const url = String(req.body?.url ?? '').trim();
  if (spotify.parseLink(url)) {
    const p = await imports.save(await spotify.importLink(url));
    return res.json({ kind: 'import', id: p.id, title: p.title, found: p.tracks.length, missing: p.missing.length });
  }
  if (/soundcloud\.com\//.test(url)) return res.json(await soundcloud.resolveUrl(url));
  throw new HttpError(400, 'Bitte einen Spotify- oder SoundCloud-Link einfügen');
});

api.get('/imports', (_req, res) => res.json(imports.list()));

// --- Spotify → Jellyfin-Playlists ---------------------------------------------

api.get('/sync', (_req, res) => res.json(sync.status()));
api.get('/sync/:id', (req, res) => res.json(sync.get(req.params.id)));
api.post('/sync/:id', async (req, res) => {
  const { enabled, mode } = req.body ?? {};
  if (mode !== undefined) await sync.setMode(req.params.id, mode);
  if (enabled !== undefined) await sync.setEnabled(req.params.id, Boolean(enabled));
  res.json(sync.get(req.params.id));
});
api.post('/sync/:id/run', async (req, res) => {
  sync.resetFailures(req.params.id); // manuell = neuer Anlauf, auch nach 3 Fehlversuchen
  if (!sync.get(req.params.id).enabled) throw new HttpError(400, 'Sync ist für diese Playlist aus');
  await sync.refresh(req.params.id);
  res.json(sync.get(req.params.id));
});
// Freigaben: welche Jellyfin-Nutzer eine Playlist sehen
api.get('/users', async (_req, res) => res.json(await jellyfin.users()));
// --- Alle Jellyfin-Playlists verwalten (auch selbst angelegte, z. B. in Manet) ------

const SOURCES = [
  [/^col-/, 'Sammlung'],
  [/^(top|radio)-/, 'Künstler'],
  [/^hist-/, 'Historie'],
  [/^sp-/, 'Spotify'],
  [/^dz-/, 'Deezer'],
  [/^sc-/, 'SoundCloud'],
];
api.get('/playlists', async (_req, res) => {
  const list = await jellyfin.allPlaylists();
  const out = await Promise.all(
    list.map(async (p) => {
      const synced = sync.byJellyfinId(p.id);
      return {
        jellyfinId: p.id,
        name: p.name,
        count: p.count,
        image: p.imageTag ? `/api/jf/image/${p.id}` : null,
        source: synced ? (SOURCES.find(([re]) => re.test(synced.id))?.[1] ?? 'Tonspur') : 'Eigene',
        hidden: Boolean(p.hidden),
        syncId: synced?.id ?? null,
        customName: synced?.customName ?? null,
        coverLocked: Boolean(synced?.coverLocked),
        share: await jellyfin.playlistShare(p.id).catch(() => null),
        writeError: synced?.writeError ?? null,
      };
    }),
  );
  res.json({ playlists: out, session: jellyfin.sessionStatus() });
});
const synced = (jfId) => sync.byJellyfinId(jfId);
api.get('/playlists/duplicates', async (_req, res) => res.json(await sync.duplicates()));
api.delete('/playlists/duplicates', async (_req, res) => res.json(await sync.removeDuplicates()));
api.post('/playlists/:jf/share', async (req, res) => {
  const s = synced(req.params.jf);
  if (s) return res.json(await sync.setShare(s.id, req.body ?? {}));
  const share = await sync.cleanShare(req.body ?? {});
  const jellyfinId = await jellyfin.applyShare(req.params.jf, share);
  res.json({ share, jellyfinId });
});
api.post('/playlists/:jf/rename', async (req, res) => {
  const name = req.body?.name ?? null;
  const s = synced(req.params.jf);
  if (s) return res.json(await sync.rename(s.id, name));
  if (!name?.trim()) throw new HttpError(400, 'Name fehlt');
  await jellyfin.updatePlaylist(req.params.jf, { name: name.trim().slice(0, 200) });
  res.json({ ok: true });
});
api.delete('/playlists/:jf', async (req, res) => {
  const s = synced(req.params.jf);
  if (s?.collection && s.id.startsWith('col-')) {
    throw new HttpError(409, 'Sammlungs-Playlist: unter Sammlung die Kategorie auf „–“ stellen, sonst wird sie neu angelegt');
  }
  if (s?.collection && /^(top|radio)-/.test(s.id)) {
    throw new HttpError(409, 'Künstler-Playlist: unter Künstler entfernen oder das Radio ausschalten');
  }
  if (s) await sync.forget(s.id);
  await jellyfin.deletePlaylist(req.params.jf);
  res.json({ ok: true });
});

api.post('/sync/:id/cover/reset', async (req, res) => res.json(await sync.resetCover(req.params.id)));
api.post('/sync/:id/share', async (req, res) => res.json(await sync.setShare(req.params.id, req.body ?? {})));

// Deezer-/SoundCloud-Playlist synchronisieren
api.post('/sync-source', async (req, res) => {
  const { source, id, mode } = req.body ?? {};
  if (!id) throw new HttpError(400, 'id fehlt');
  if (mode !== undefined && !['mirror', 'keep'].includes(mode)) throw new HttpError(400, 'mode muss mirror oder keep sein');
  res.json(await sync.addSource(source, String(id), mode));
});
// Früher nur als Songs geladene Playlists, die man jetzt als Playlist anlegen kann
api.get('/sync-suggestions', async (req, res) => res.json(await sync.suggestions({ fresh: req.query.fresh === '1' })));

// Spotify-Link direkt synchronisieren (Lieblingssongs, eigene Playlists) – läuft im Hintergrund
api.post('/sync-link', async (req, res) => {
  const { url, mode } = req.body ?? {};
  if (mode !== undefined && !['mirror', 'keep'].includes(mode)) throw new HttpError(400, 'mode muss mirror oder keep sein');
  res.json(await sync.addLink(String(url ?? ''), mode));
});

// --- Spotify verbinden -----------------------------------------------------------

api.get('/spotify/account', (_req, res) => res.json(spotify.account()));
api.get('/spotify/login', (req, res) => {
  // Die App schickt ihre eigene Adresse mit – so passt die Rückleitung auch hinter Tailscale
  const redirect = String(req.query.redirect ?? '');
  if (!/^https?:\/\/[^/]+\/api\/spotify\/callback$/.test(redirect)) throw new HttpError(400, 'Ungültige Rückleitungs-Adresse');
  res.redirect(spotify.authorizeUrl(redirect));
});
api.get('/spotify/callback', async (req, res) => {
  const back = (msg) => res.redirect(`/#/library/spotify${msg ? `?msg=${encodeURIComponent(msg)}` : ''}`);
  if (req.query.error) return back(`Spotify: ${req.query.error === 'access_denied' ? 'abgebrochen' : req.query.error}`);
  try {
    const user = await spotify.finishLogin(String(req.query.code ?? ''), String(req.query.state ?? ''));
    back(`Verbunden als ${user?.name ?? 'Spotify-Nutzer'}`);
  } catch (err) {
    back(err.message);
  }
});
api.post('/spotify/logout', async (_req, res) => {
  await spotify.disconnect();
  res.json(spotify.account());
});
api.get('/spotify/playlists', async (_req, res) => {
  const list = await spotify.myPlaylists();
  const synced = new Map(sync.status().map((s) => [s.id, s]));
  const imported = new Set(imports.list().map((i) => i.id));
  res.json(list.map((p) => ({ ...p, sync: synced.get(p.id)?.enabled ?? false, imported: imported.has(p.id) })));
});

// --- Einstellungen, Aufräumen, Qualität, Push -----------------------------------

api.get('/version', (_req, res) => res.json({ version: VERSION }));
api.get('/settings', (_req, res) => res.json(settings.get()));
api.post('/settings', async (req, res) => {
  const r = await settings.update(req.body ?? {});
  if (req.body?.cleanup) cleanupView.invalidate(); // andere Frist → neu auswerten
  if (req.body?.scanNight !== undefined) scan.replan();
  if (req.body?.premiumUntil !== undefined) deemix.premiumHint(r.premiumUntil);
  res.json(r);
});
api.post('/notify/test', async (_req, res) => {
  if (!settings.get().ntfy.url) throw new HttpError(400, 'Erst eine ntfy-Adresse eintragen');
  await notify.send('Tonspur', 'Test – Push-Nachrichten kommen an.', { tags: ['white_check_mark'] }).catch((err) => {
    throw new HttpError(502, `ntfy: ${err.message}`);
  });
  res.json({ ok: true });
});
// Aufräumen/Qualität gehen durch die ganze Bibliothek – im Hintergrund rechnen, letzten Stand sofort liefern
const cleanupView = backgroundValue(() => cleanup.status(), { maxAge: 5 * 60 * 1000 });
const upgradeView = backgroundValue(() => upgrade.status(), { maxAge: 15 * 60 * 1000 });
api.get('/cleanup', async (_req, res) => res.json({ ...(await cleanupView.get()), ...cleanup.liveStatus() }));
api.post('/cleanup/run', async (_req, res) => {
  const r = await cleanup.run({ manual: true });
  cleanupView.invalidate();
  res.json(r);
});
api.get('/upgrade', async (_req, res) => res.json({ ...(await upgradeView.get()), ...upgrade.liveStatus() }));
api.post('/upgrade', async (_req, res) => {
  const r = await upgrade.start();
  upgradeView.invalidate();
  res.json(r);
});
// Spotify-Hörhistorie (Datenexport): ZIP oder JSON als Rohdaten hochladen
api.post('/history/upload', express.raw({ type: () => true, limit: '500mb' }), async (req, res) => {
  if (!req.body?.length) throw new HttpError(400, 'Leere Datei');
  res.json(await history.upload(req.body, { name: String(req.query.name ?? ''), reset: req.query.append !== '1' }));
});
api.get('/history', (_req, res) => res.json(history.status()));
api.post('/history/apply', (req, res) => res.json(history.apply(req.body?.minPlays)));

// Künstler: Top-Songs und Radio-Playlists
api.get('/artists', (_req, res) => res.json(artists.status()));
api.get('/artists/suggestions', async (_req, res) => res.json(await artists.suggestions()));
api.post('/artists/radio-off', async (req, res) => res.json(await artists.radioOffAll({ deletePlaylists: Boolean(req.body?.deletePlaylists) })));
api.post('/artists/by-id', async (req, res) => res.json(await artists.addById(req.body?.items, req.body ?? {})));
api.post('/artists', async (req, res) => res.json(await artists.add(req.body?.names, req.body ?? {})));
api.post('/artists/refresh', async (req, res) => res.json(await artists.refresh(req.body?.id ?? 'all')));
api.post('/artists/:id', async (req, res) => res.json(await artists.update(req.params.id, req.body ?? {})));
api.delete('/artists/:id', async (req, res) => res.json(await artists.remove(req.params.id)));

// Ordner für Playlists: Jellyfin-Sammlungen je Gruppe (Manet → Bibliothek → Sammlungen)
api.get('/folders', (_req, res) => res.json(folders.status()));
// Einsortieren kann bei langsamem Jellyfin Minuten dauern: höchstens 8 s warten, dann läuft es im Hintergrund weiter
const foldersQuick = (p) => Promise.race([p, new Promise((r) => setTimeout(r, 8000))]).then(() => folders.status());
api.post('/folders', async (req, res) => res.json(await foldersQuick(folders.setEnabled(Boolean(req.body?.enabled)))));
api.post('/folders/run', async (_req, res) => res.json(await foldersQuick(folders.runNow())));
api.post('/folders/mode', async (req, res) => res.json(await foldersQuick(folders.setMode(req.body?.mode))));
api.post('/folders/reclassify', async (_req, res) => res.json(await foldersQuick(folders.reclassify())));
api.post('/folders/tags', async (req, res) => res.json(await folders.setTags(req.body?.id, req.body?.tags ?? null)));

// Geschmacks-Finder (KI über OpenRouter) und Diskografie-Lücken
api.get('/discover', (_req, res) => res.json(discover.status()));
api.post('/discover/round', async (req, res) => res.json(await discover.newRound({ note: req.body?.note })));
api.post('/discover/rate', async (req, res) => res.json(await discover.rate(String(req.body?.id ?? ''), req.body?.rating ?? null)));
api.post('/discover/picks', async (_req, res) => res.json(await discover.makePicks()));
api.post('/discover/accept', async (req, res) => res.json(await discover.acceptPicks(req.body ?? {})));
api.post('/discover/wish', async (req, res) => res.json(await discover.wish(req.body?.text)));
api.post('/discover/wish/:id/accept', async (req, res) => res.json(await discover.acceptWish(req.params.id)));
api.get('/discover/gaps', async (_req, res) => res.json(await discover.gaps()));
api.post('/discover/auto', async (req, res) => res.json(await discover.setAuto(req.body ?? {})));
// Eine Runde sofort – im Hintergrund, die Seite fragt den Stand danach ab
api.post('/discover/auto/run', (_req, res) => {
  discover.autoStep({ force: true }).catch(() => {});
  res.json({ started: true });
});

// Download-Übersicht
// Jellyfin-Verbindung (Quick Connect) für Name und Freigabe deiner Playlists – der Token verlässt den Server nie
api.get('/jellyfin/session', (_req, res) => res.json(jellyfin.sessionStatus()));
api.post('/jellyfin/connect', async (_req, res) => res.json(await jellyfin.quickConnectStart()));
api.post('/jellyfin/disconnect', async (_req, res) => {
  await jellyfin.disconnect();
  res.json(jellyfin.sessionStatus());
});

// Jellyfin-Aktualisierung: Stand und manueller Komplett-Scan
api.get('/library/scan-status', (_req, res) => res.json(scan.status()));
api.post('/library/full-scan', async (_req, res) => res.json(await scan.fullScan()));

api.get('/download-overview', async (_req, res) => {
  const a = artists.status().artists;
  res.json({
    ...(await collection.overview()),
    premiumUntil: settings.get().premiumUntil,
    artistsPending: a.filter((x) => x.status === 'waiting' || x.status === 'collecting').length,
    artistsTotal: a.length,
  });
});
api.post('/collection/priority', async (req, res) => res.json(await collection.prioritize(String(req.body?.id ?? ''))));
api.post('/collection/retry', async (_req, res) => res.json(await collection.retryFailed()));

api.get('/collection', async (_req, res) => res.json(await collection.status()));
api.post('/collection', async (req, res) => res.json(await collection.update(req.body ?? {})));
api.get('/lyrics', (_req, res) => res.json(lyrics.status()));
api.post('/lyrics/run', (req, res) => res.json(lyrics.start({ retryNone: Boolean(req.body?.retryNone) })));
// „Premium prüfen“: beim nächsten Download wieder in bester Qualität versuchen
api.post('/deemix/reprobe', (_req, res) => res.json(deemix.reprobe()));
api.post('/upgrade/reset', async (_req, res) => {
  await upgrade.reset();
  upgradeView.invalidate();
  res.json({ ok: true });
});

api.get('/imports/:id', (req, res) => res.json(imports.get(req.params.id)));
api.delete('/imports/:id', async (req, res) => {
  if (sync.get(req.params.id).enabled) await sync.setEnabled(req.params.id, false);
  await imports.remove(req.params.id);
  res.json(imports.list());
});

// --- Streaming ---------------------------------------------------------------

api.get('/stream/dz/:id', async (req, res) => {
  const id = req.params.id;
  for (let attempt = 0; attempt < 2; attempt++) {
    const src = await resolver.resolve(id);
    if (src.type === 'jellyfin') {
      return void (await proxy(req, res, jellyfin.streamUrl(src.jellyfinId), {
        headers: jellyfin.authHeaders(),
      }));
    }
    if (src.type === 'youtube') {
      // Bevorzugt als fertige Datei (spielt auf iOS auch im Hintergrund); ohne ffmpeg direkt durchreichen
      const file = await resolver.youtubeFile(id, src).catch((err) => {
        log('stream', `Datei für ${id} nicht möglich: ${err.message}`);
        return null;
      });
      if (file) return res.sendFile(file, { dotfiles: 'allow', headers: { 'Cache-Control': 'no-store' } });
      const status = await proxyChunked(req, res, src.url, {
        headers: src.headers,
        contentType: src.mime,
        retryOn: attempt === 0 ? [403, 410] : [],
      });
      if (status === 403 || status === 410) {
        resolver.invalidateYoutube(id);
        continue;
      }
      return;
    }
    if (src.type === 'preview') return res.redirect(302, src.url);
    throw new HttpError(404, 'Keine Audioquelle gefunden');
  }
  throw new HttpError(502, 'Stream nicht verfügbar');
});

api.get('/stream/sc/:id', async (req, res) => {
  const file = await soundcloud.audioFile(req.params.id, { urgent: true });
  res.sendFile(file, { dotfiles: 'allow', headers: { 'Cache-Control': 'no-store' } });
});

api.get('/stream/jf/:id', async (req, res) => {
  await proxy(req, res, jellyfin.streamUrl(req.params.id), { headers: jellyfin.authHeaders() });
});

api.get('/source/dz/:id', async (req, res) => {
  const src = await resolver.resolve(req.params.id, { wait: req.query.wait !== '0' });
  res.json({ type: src.type });
});

// Vorladen: Deezer-Titel bekommen ihre YouTube-Adresse (billig), SoundCloud-Titel werden
// komplett geladen (teurer, deshalb weniger). Alles im Hintergrund mit niedriger Priorität.
api.post('/prefetch', (req, res) => {
  const keys = [...new Set((req.body?.keys ?? (req.body?.ids ?? []).map((id) => `dz:${id}`)).map(String))];
  const dz = keys.filter((k) => k.startsWith('dz:')).slice(0, 40);
  const sc = keys.filter((k) => k.startsWith('sc:')).slice(0, 4);
  // Der Player schickt mit `files`, wie viele davon als Nächstes laufen → die gleich als Datei laden
  const files = Math.min(Number(req.body?.files) || 0, 3);
  dz.forEach((k, i) => resolver.prefetch(k.slice(3), { file: i < files }).catch(() => {}));
  for (const k of sc) soundcloud.prefetch(k.slice(3));
  res.status(202).json({ ok: true, count: dz.length + sc.length });
});

// --- Jellyfin-Bibliothek -----------------------------------------------------

api.get('/library/albums', async (_req, res) => res.json(await jellyfin.recentAlbums(60)));
api.get('/jf/album/:id', async (req, res) => res.json(await jellyfin.album(req.params.id)));

api.get('/jf/image/:id', async (req, res) => {
  const size = Math.min(Math.max(Number(req.query.size) || 600, 64), 1200);
  await proxy(req, res, jellyfin.imageUrl(req.params.id, size), {
    headers: jellyfin.authHeaders(),
    cache: 'public, max-age=86400',
  });
});

// --- Downloads & Favoriten ---------------------------------------------------

api.post('/download', async (req, res) => {
  const { type = 'track', id, reason = 'manual', force = false } = req.body ?? {};
  if (!id) throw new HttpError(400, 'id fehlt');
  if (reason === 'play' && !config.autoDownloadOnPlay) return res.status(204).end();
  if (type === 'playlist') {
    // Playlist = jeder Titel einzeln, damit Künstler-/Album-Ordner sauber bleiben
    const source = req.body?.source ?? 'dz';
    // Playlist laden = als Jellyfin-Playlist synchronisieren (lädt die Songs dabei mit)
    if (source === 'sp') {
      const p = imports.get(String(id));
      await sync.setEnabled(p.id, true);
      return res.status(202).json({ ok: true, count: p.tracks.length, sync: p.id });
    }
    const p = source === 'sc' ? await soundcloud.playlist(String(id)) : await deezer.playlist(String(id));
    const s = await sync.addSource(source === 'sc' ? 'sc' : 'dz', String(id));
    return res.status(202).json({ ok: true, count: p.tracks.length, sync: s.id });
  }
  const job = await downloads.enqueue({ type, id: String(id), reason, force: Boolean(force) });
  res.status(202).json(job);
});

api.get('/downloads', (_req, res) => res.json(downloads.list()));
api.delete('/downloads', (_req, res) => {
  downloads.clearFinished();
  res.json(downloads.list());
});

api.get('/favorites', (_req, res) => res.json(favorites.all()));

api.post('/favorites', async (req, res) => {
  const { type, item } = req.body ?? {};
  if (!item?.id || !item?.source) throw new HttpError(400, 'item fehlt');
  const data = await favorites.add(type, item);
  if (item.source === 'dz' && (type === 'track' || type === 'album')) {
    downloads.enqueue({ type, id: item.id, reason: 'favorite' }).catch((err) => log('favorites', err.message));
  }
  if (item.source === 'sc' && type === 'track') {
    downloads.enqueue({ type: 'sc', id: item.id, reason: 'favorite' }).catch((err) => log('favorites', err.message));
  }
  res.json(data);
});

api.delete('/favorites/:type/:source/:id', async (req, res) => {
  const { type, source, id } = req.params;
  res.json(await favorites.remove(type, source, id));
});

// --- Status ------------------------------------------------------------------

api.get('/health', async (_req, res) => {
  const settle = (p) =>
    p.then(
      (v) => v,
      (err) => ({ ok: false, error: err.message }),
    );
  const [jf, dm, ytv, ff, sc] = await Promise.all([
    jellyfin.isConfigured() ? settle(jellyfin.ping()) : { ok: false, error: 'JELLYFIN_API_KEY fehlt' },
    settle(deemix.ping()),
    yt.version(),
    soundcloud.ffmpegVersion(),
    settle(soundcloud.ping()),
  ]);
  res.json({
    version: VERSION,
    jellyfin: jf,
    deemix: dm,
    ytdlp: ytv
      ? { ok: true, version: ytv, lastError: resolver.lastYoutubeError() }
      : { ok: false, error: config.yt.enabled ? 'nicht installiert' : 'deaktiviert' },
    ffmpeg: ff ? { ok: true, version: ff } : { ok: false, error: 'nicht installiert (brew install ffmpeg)' },
    soundcloud: sc,
    spotify: (() => {
      const a = spotify.account();
      if (a.connected && a.error) return { ok: false, error: a.error };
      if (a.connected) return { ok: true, mode: `verbunden (${a.user?.name ?? '?'})` };
      return { ok: true, mode: a.credentials ? 'App eingetragen, nicht verbunden' : 'Einbettung (max. ~100 Titel)' };
    })(),
    ntfy: { ok: Boolean(settings.get().ntfy.url), error: 'aus' },
    sync: { playlists: sync.status().filter((s) => s.enabled).length, intervalHours: config.sync.intervalHours },
    autoDownloadOnPlay: config.autoDownloadOnPlay,
  });
});

api.use((_req, _res) => {
  throw new HttpError(404, 'Unbekannter Endpunkt');
});

api.use((err, req, res, _next) => {
  const status = err.status ?? 500;
  if (status >= 500) log('api', `${req.method} ${req.originalUrl}: ${err.message}`);
  if (res.headersSent) return res.destroy();
  res.status(status).json({ error: err.message });
});

app.use('/api', api);

// --- Frontend ----------------------------------------------------------------

app.use(
  express.static(config.publicDir, {
    setHeaders(res, file) {
      const name = path.basename(file);
      if (name === 'sw.js' || name.endsWith('.html') || name.endsWith('.webmanifest')) {
        res.setHeader('Cache-Control', 'no-cache');
      }
      if (name.endsWith('.webmanifest')) res.setHeader('Content-Type', 'application/manifest+json');
    },
  }),
);

// SPA-Fallback (Hash-Routing braucht ihn kaum, schadet aber nicht)
app.use((req, res, next) => {
  if (req.method !== 'GET' || !req.accepts('html')) return next();
  res.sendFile(path.join(config.publicDir, 'index.html'));
});

await settings.init();
// Abgelaufenes Premium sofort berücksichtigen (Gratis-Modus) – und jede Stunde, falls das Datum überschritten wird
deemix.premiumHint(settings.get().premiumUntil);
setInterval(() => deemix.premiumHint(settings.get().premiumUntil), 60 * 60 * 1000).unref();
await jellyfin.initOwner();
await jellyfin.initSession();
await Promise.all([favorites.init(), downloads.init(), scan.init(), resolver.init(), soundcloud.init(), imports.init(), spotify.init()]);
await Promise.all([sync.init(), cleanup.init(), upgrade.init(), lyrics.init(), collection.init(), history.init(), artists.init(), discover.init(), folders.init()]);

app.listen(config.port, config.host, async () => {
  log('server', `Tonspur Version ${VERSION} läuft auf http://${config.host}:${config.port}`);
  const ytv = await yt.version();
  log('server', `Jellyfin ${config.jellyfin.url} ${jellyfin.isConfigured() ? '' : '(kein API-Key!)'}`);
  log('server', `Deemix ${config.deemix.url} ${config.deemix.arl ? '' : '(kein ARL in .env)'}`);
  log('server', `yt-dlp ${ytv ?? 'nicht verfügbar'}`);
  // Deemix-Login vorwärmen, damit der erste Download nicht wartet
  if (config.deemix.arl) deemix.login().catch((err) => log('deemix', err.message));
});

