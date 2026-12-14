// Hintergrund-Downloads: Deemix-Queue füttern, Fortschritt pollen, danach Jellyfin scannen.
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { config } from './config.js';
import * as deemix from './deemix.js';
import * as deezer from './deezer.js';
import * as jellyfin from './jellyfin.js';
import * as resolver from './resolver.js';
import * as soundcloud from './soundcloud.js';
import { log, readJson, writeJson } from './util.js';

const FILE = path.join(config.dataDir, 'downloads.json');
const POLL_MS = 3000;
const STUCK_MS = 30 * 60 * 1000;
const KEEP = 300;
// Wie lange Jellyfin nach dem Scan-Start Zeit bekommt (*_MS-Variable nur zum Testen)
const SCANNED_MS = Number(process.env.JELLYFIN_SCANNED_MS) || 60000;

/** Meldet 'scanned', sobald Jellyfin nach neuen Downloads gescannt hat, und 'finished' pro Job. */
export const events = new EventEmitter();

/** @type {Map<string, any>} key `${type}:${id}` */
const jobs = new Map();
let pollTimer = null;
let scanTimer = null;
let saveTimer = null;

export async function init() {
  const saved = await readJson(FILE, []);
  for (const job of saved) {
    // Nach einem Neustart weiter beobachten, was noch offen war
    if ((job.engine === 'sc' || job.engine === 'yt') && ['queued', 'downloading'].includes(job.status)) {
      Object.assign(job, { status: 'failed', error: 'durch Neustart unterbrochen' });
    }
    jobs.set(job.key, job);
  }
  if (active().length) startPolling();
}

const active = () =>
  [...jobs.values()].filter((j) => !j.engine && (j.status === 'queued' || j.status === 'downloading'));

function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const list = [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, KEEP);
    writeJson(FILE, list).catch((err) => log('downloads', `Speichern fehlgeschlagen: ${err.message}`));
  }, 500);
}

function update(job, patch) {
  Object.assign(job, patch, { updatedAt: Date.now() });
  persist();
}

export const get = (key) => jobs.get(key);

export function list() {
  return [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * Track oder Album herunterladen. Idempotent: bereits laufende oder fertige Jobs
 * werden nicht doppelt angelegt (außer mit force).
 */
const inflight = new Map();

export function enqueue({ type, id, reason = 'manual', force = false, meta }) {
  if (!['track', 'album', 'sc', 'yt'].includes(type)) throw new Error('type muss track, album, sc oder yt sein');
  const key = `${type}:${id}`;
  const existing = jobs.get(key);
  if (existing && !force && existing.status !== 'failed') return Promise.resolve(existing);
  if (inflight.has(key)) return inflight.get(key);
  const create = type === 'sc' ? createScJob : type === 'yt' ? createYtJob : createJob;
  const p = create(key, type, id, reason, force, meta).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

async function createJob(key, type, id, reason, force, opts) {
  // opts.upgrade: Qualitäts-Upgrade – nur Deezer in mind. MP3 320, kein YouTube-Rückfall
  // opts.noFallback / opts.minBitrate: dasselbe einzeln (z. B. für die Sammlung)
  const upgrade = Boolean(opts?.upgrade);
  const noFallback = upgrade || Boolean(opts?.noFallback);
  const minBitrate = opts?.minBitrate ?? (upgrade ? 3 : 0);
  const meta = type === 'track' ? await deezer.track(id) : await deezer.album(id);
  const job = {
    key,
    type,
    id: String(id),
    title: meta.title,
    artist: meta.artist,
    cover: meta.coverSmall ?? meta.cover,
    reason,
    status: 'queued',
    progress: 0,
    uuids: [],
    error: null,
    upgrade,
    noFallback,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  jobs.set(key, job);
  persist();

  if (type === 'track' && !force) {
    const hit = await jellyfin.findLocal(meta).catch(() => null);
    if (hit) {
      update(job, { status: 'skipped', progress: 100, error: 'schon in der Bibliothek' });
      return job;
    }
  }

  try {
    const uuids = await deemix.addToQueue(type, id, { minBitrate });
    update(job, { uuids });
    log('downloads', `${type} ${meta.artist} – ${meta.title} (${reason}) → Deemix`);
    startPolling();
  } catch (err) {
    log('downloads', `Fehler bei ${key}: ${err.message}`);
    if (type === 'track' && !noFallback) youtubeFallback(job, meta, err.message);
    else finish(job, 'failed', err.message);
  }
  return job;
}

/**
 * Deemix kann den Titel nicht liefern (Lizenz, Region, Konto) → dieselbe Aufnahme von
 * YouTube holen und als M4A mit Tags in den Musikordner legen.
 */
function youtubeFallback(job, meta, why) {
  update(job, { status: 'downloading', engine: 'yt', progress: 30, error: `${why} → YouTube` });
  resolver
    .saveYoutubeToLibrary(meta)
    .then(() => finish(job, 'done', 'über YouTube'))
    .catch((err) => finish(job, 'failed', `${why}; YouTube: ${err.message}`));
}

/** Titel ohne Deezer-Gegenstück (z. B. aus Spotify-Playlists): direkt von YouTube. */
async function createYtJob(key, type, id, reason, force, meta) {
  if (!meta?.title) throw new Error('Titelangaben fehlen');
  const job = {
    key,
    type,
    engine: 'yt',
    id: String(id),
    title: meta.title,
    artist: meta.artist,
    cover: meta.cover ?? null,
    reason,
    status: 'downloading',
    progress: 30,
    uuids: [],
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  jobs.set(key, job);
  persist();
  // Auch prüfen, ob der Song inzwischen anders in der Bibliothek liegt (z. B. per Upgrade von Deezer)
  const local = force ? null : await jellyfin.findLocal({ ...meta, id: String(id) }).catch(() => null);
  if (!force && (local || (await resolver.isInYoutubeLibrary(id)))) {
    update(job, { status: 'skipped', progress: 100, error: 'schon in der Bibliothek' });
    return job;
  }
  resolver
    .saveYoutubeToLibrary({ ...meta, id: String(id) })
    .then(() => finish(job, 'done'))
    .catch((err) => finish(job, 'failed', err.message));
  return job;
}

/** SoundCloud: läuft ohne Deemix – yt-dlp lädt, ffmpeg taggt, Datei landet im Musikordner. */
async function createScJob(key, type, id, reason, force) {
  const meta = await soundcloud.track(id);
  const job = {
    key,
    type,
    engine: 'sc',
    id: String(id),
    title: meta.title,
    artist: meta.artist,
    cover: meta.coverSmall ?? meta.cover,
    reason,
    status: 'queued',
    progress: 0,
    uuids: [],
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  jobs.set(key, job);
  persist();
  if (!force && soundcloud.isInLibrary(id)) {
    update(job, { status: 'skipped', progress: 100, error: 'schon in der Bibliothek' });
    return job;
  }
  update(job, { status: 'downloading', progress: 30 });
  soundcloud
    .saveToLibrary(id)
    .then(() => finish(job, 'done'))
    .catch((err) => finish(job, 'failed', err.message));
  return job;
}

/** Viele Titel nacheinander einreihen, ohne Deemix mit parallelen Anfragen zu fluten. */
export async function enqueueMany(ids, reason, type = 'track') {
  log('downloads', `${reason}: ${ids.length} Titel`);
  for (const id of ids.slice(0, 500)) {
    await enqueue({ type, id: String(id), reason }).catch((err) => log('downloads', `${id}: ${err.message}`));
  }
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(poll, POLL_MS);
  poll();
}

async function poll() {
  const open = active();
  if (!open.length) {
    clearInterval(pollTimer);
    pollTimer = null;
    return;
  }

  let queue;
  try {
    queue = await deemix.queueStatus();
  } catch (err) {
    log('downloads', `Deemix nicht erreichbar: ${err.message}`);
    return;
  }

  for (const job of open) {
    const states = job.uuids.map((u) => queue.get(u)).filter(Boolean);
    if (!states.length) {
      job.missing = (job.missing ?? 0) + 1;
      // Eintrag ist aus der Deemix-Queue verschwunden (Queue geleert oder Deemix neu gestartet).
      // Nur als fertig werten, wenn der Song wirklich in der Bibliothek liegt – sonst neu versuchen.
      if (job.missing > 5 && job.uuids.length && !job.checking) {
        job.checking = true;
        vanished(job).finally(() => delete job.checking);
      } else if (Date.now() - job.createdAt > STUCK_MS) finish(job, 'failed', 'Zeitüberschreitung');
      continue;
    }
    job.missing = 0;

    const failed = states.every((s) => s.status === 'failed');
    const done = states.every((s) => ['completed', 'withErrors', 'failed'].includes(s.status));
    if (failed) {
      if (job.type === 'track' && !job.noFallback && !job.upgrade) {
        update(job, { engine: 'yt' }); // sofort, damit die nächste Abfrage ihn nicht noch mal erwischt
        deezer
          .track(job.id)
          .then((meta) => youtubeFallback(job, meta, 'Deemix meldet Fehler'))
          .catch((err) => finish(job, 'failed', err.message));
      } else {
        finish(job, 'failed', 'Deemix meldet Fehler (Song nicht verfügbar?)');
      }
    } else if (done) {
      const errors = states.some((s) => s.status === 'withErrors');
      finish(job, 'done', errors ? 'teilweise fehlgeschlagen' : null);
    } else {
      const progress = Math.round(states.reduce((sum, s) => sum + s.progress, 0) / states.length);
      const downloading = states.some((s) => s.status === 'downloading' || s.progress > 0);
      if (downloading || progress !== job.progress) {
        update(job, { status: downloading ? 'downloading' : 'queued', progress });
      }
    }
  }
}

async function vanished(job) {
  if (job.type !== 'track') return finish(job, 'done');
  jellyfin.forgetMatches();
  const hit = await jellyfin.findLocal({ id: `chk-${job.id}`, title: job.title, artist: job.artist }).catch(() => null);
  if (hit) finish(job, 'done');
  else if (Date.now() - job.createdAt > 20 * 60 * 1000) finish(job, 'failed', 'aus Deemix verschwunden, nicht in der Bibliothek');
  else job.missing = 0; // Scan evtl. noch nicht durch – später erneut prüfen
}

function finish(job, status, error = null) {
  update(job, { status, progress: status === 'done' ? 100 : job.progress, error });
  log('downloads', `${job.artist} – ${job.title}: ${status}${error ? ` (${error})` : ''}`);
  if (status === 'done') scheduleScan();
  events.emit('finished', job);
}

/** Mehrere Downloads kurz hintereinander → nur ein Scan. */
function scheduleScan() {
  clearTimeout(scanTimer);
  scanTimer = setTimeout(async () => {
    try {
      await jellyfin.refreshLibrary();
      // Jellyfin braucht etwas für den Scan; danach Abgleich-Cache verwerfen
      setTimeout(jellyfin.forgetMatches, 20000);
      setTimeout(() => {
        jellyfin.forgetMatches();
        events.emit('scanned');
      }, SCANNED_MS);
    } catch (err) {
      log('jellyfin', `Scan fehlgeschlagen: ${err.message}`);
    }
  }, config.jellyfin.scanDelayMs);
}

export function clearFinished() {
  for (const [key, job] of jobs) {
    if (!['queued', 'downloading'].includes(job.status)) jobs.delete(key);
  }
  persist();
}
