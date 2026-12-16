// Jellyfin-Aktualisierung nach Downloads – zentral, gebündelt, schonend.
//
// Früher löste jeder fertige Download nach 15 s Ruhe einen Scan der ganzen Musikbibliothek aus.
// Bei Massen-Downloads brach Jellyfin laufende Scans ständig ab und begann neu (CPU stundenlang
// unter Volllast). Jetzt gilt:
//   1. erst aktualisieren, wenn keine Downloads mehr laufen und 5 Minuten nichts Neues kam
//   2. bevorzugt nur geänderte Ordner melden (POST /Library/Media/Updated), sonst nur die
//      Musikbibliothek aktualisieren (/Items/{libraryId}/Refresh)
//   3. /Library/Refresh nie automatisch – nur per Klick (fullScan)
//   4. läuft in Jellyfin schon ein Bibliotheksscan: nichts starten, genau einmal nachholen
//   5. zwischen zwei automatischen Aktualisierungen mindestens 30 Minuten
//   7. jede Aktualisierung mit Uhrzeit und Grund ins Log
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import * as downloads from './downloads.js';
import * as jellyfin from './jellyfin.js';
import { log, readJson, writeJson } from './util.js';

// SCAN_*_MS nur zum Testen gegen einen Mock
export const QUIET_MS = Number(process.env.SCAN_QUIET_MS) || 5 * 60 * 1000;
export const GAP_MS = Number(process.env.SCAN_GAP_MS) || 30 * 60 * 1000;
export const RECHECK_MS = Number(process.env.SCAN_RECHECK_MS) || 60 * 1000;

const stamp = (t) => new Date(t).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'medium' });

/**
 * Planer ohne feste Abhängigkeiten (für Tests mit eigener Uhr).
 * deps: now(), setTimer(fn, ms) → handle, clearTimer(handle), activeDownloads() → Zahl,
 *       scanRunning() → Promise<boolean>, refresh({reasons, deleted}) → Promise, log(text)
 */
export function createScheduler(deps) {
  const { now, setTimer, clearTimer, activeDownloads, scanRunning, refresh } = deps;
  const say = deps.log ?? (() => {});
  let lastActivity = -Infinity;
  let lastAuto = deps.lastAuto ?? -Infinity;
  let pending = null; // { reasons: Set, deleted: Set }
  let waitingForScan = false;
  let timer = null;
  let running = false;
  let nextAt = null;

  function arm(ms) {
    if (timer) clearTimer(timer);
    nextAt = now() + ms;
    timer = setTimer(() => {
      timer = null;
      tick().catch((err) => say(`Planer: ${err.message}`));
    }, ms);
  }

  /** Etwas hat sich geändert (Download fertig, Datei gelöscht …). Startet die Ruhe-Uhr neu. */
  function request(reason, { deleted = [], activity = true } = {}) {
    pending ??= { reasons: new Set(), deleted: new Set() };
    pending.reasons.add(reason);
    for (const p of deleted) pending.deleted.add(p);
    if (activity) lastActivity = now();
    arm(Math.max(0, lastActivity + QUIET_MS - now()));
  }

  async function tick() {
    if (!pending || running) return;
    const t = now();
    // 1. Warteschlange noch nicht leer → später wieder schauen
    if (activeDownloads() > 0) return arm(RECHECK_MS);
    // 1. noch keine 5 Minuten Ruhe
    if (t - lastActivity < QUIET_MS) return arm(lastActivity + QUIET_MS - t);
    // 5. Mindestabstand zur letzten automatischen Aktualisierung
    if (t - lastAuto < GAP_MS) return arm(lastAuto + GAP_MS - t);
    // 4. Jellyfin scannt gerade selbst → nichts starten, genau einmal nachholen
    let busy = false;
    try {
      busy = await scanRunning();
    } catch (err) {
      say(`Scan-Status nicht abrufbar (${err.message}) – fahre fort`);
    }
    if (busy) {
      if (!waitingForScan) say('Jellyfin scannt gerade – Aktualisierung wird danach einmal nachgeholt');
      waitingForScan = true;
      return arm(RECHECK_MS);
    }
    const job = { reasons: [...pending.reasons], deleted: [...pending.deleted] };
    pending = null;
    waitingForScan = false;
    lastAuto = t;
    nextAt = null;
    running = true;
    try {
      await refresh(job);
    } finally {
      running = false;
      deps.onDone?.(t);
    }
  }

  return {
    request,
    tick,
    status: () => ({
      pending: pending ? { reasons: [...pending.reasons], deleted: pending.deleted.size } : null,
      waitingForScan,
      nextAt,
      lastAuto: Number.isFinite(lastAuto) ? lastAuto : null,
    }),
  };
}

// --- Echte Anbindung ---------------------------------------------------------------

const FILE = path.join(config.dataDir, 'scan.json');
const SCANNED_MS = Number(process.env.JELLYFIN_SCANNED_MS) || 3 * 60 * 1000; // *_MS nur zum Testen
const MAX_UPDATES = 300; // mehr geänderte Ordner → lieber die Musikbibliothek aktualisieren

let saved = { lastAuto: null, lastScanSince: null, history: [] };
let scheduler = null;

const persist = () => writeJson(FILE, saved).catch((err) => log('scan', err.message));

/** Ordner (bis zwei Ebenen: Künstler/Album), die sich seit `since` geändert haben. */
async function changedDirs(root, since) {
  const out = [];
  const visit = async (dir, depth) => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = path.join(dir, e.name);
      const st = await fs.stat(p).catch(() => null);
      if (!st) continue;
      if (st.mtimeMs > since) out.push(p);
      if (depth < 2) await visit(p, depth + 1);
    }
  };
  await visit(root, 1);
  // Nur die tiefsten geänderten Ordner melden (Album statt Künstler + Album)
  return out.filter((p) => !out.some((q) => q !== p && q.startsWith(p + path.sep)));
}

async function doRefresh({ reasons, deleted }, reasonsLabel = reasons.join('; ')) {
  const started = Date.now();
  const since = (saved.lastScanSince ?? started - 24 * 60 * 60 * 1000) - 60 * 1000;
  let method = 'nichts zu tun';
  try {
    const map = await jellyfin.mediaPathMapping();
    if (map) {
      const dirs = await changedDirs(config.musicDir, since);
      const updates = [
        ...dirs.map((d) => ({ Path: map.toJellyfin(d), UpdateType: 'Modified' })),
        ...deleted.map((p) => ({ Path: p, UpdateType: 'Deleted' })),
      ];
      if (updates.length && updates.length <= MAX_UPDATES) {
        await jellyfin.reportMediaUpdated(updates);
        method = `${updates.length} Ordner gemeldet (Library/Media/Updated)`;
      } else if (updates.length) {
        await jellyfin.refreshMusicLibrary();
        method = `Musikbibliothek aktualisiert (${updates.length} Ordner – zu viele für Einzelmeldung)`;
      }
    } else if (await jellyfin.musicLibrary()) {
      await jellyfin.refreshMusicLibrary();
      method = 'Musikbibliothek aktualisiert (Pfade nicht zuordenbar)';
    } else {
      method = 'übersprungen – keine Musikbibliothek gefunden (bitte manuell unter Status scannen)';
    }
  } catch (err) {
    method = `Fehler: ${err.message}`;
  }
  log('scan', `${stamp(started)} · ${method} · Grund: ${reasonsLabel}`);
  saved.lastScanSince = started;
  saved.lastAuto = started;
  saved.history = [{ at: started, method, reasons: reasons.slice(0, 5), more: Math.max(0, reasons.length - 5) }, ...saved.history].slice(0, 20);
  await persist();
  // Danach die Abnehmer informieren (Playlists aufbauen, Songtexte, Upgrade prüfen)
  setTimeout(() => {
    jellyfin.forgetMatches();
    downloads.events.emit('scanned');
  }, SCANNED_MS);
}

export async function init() {
  saved = { ...saved, ...(await readJson(FILE, {})) };
  scheduler = createScheduler({
    now: Date.now,
    setTimer: setTimeout,
    clearTimer: clearTimeout,
    activeDownloads: () => downloads.list().filter((j) => j.status === 'queued' || j.status === 'downloading').length,
    scanRunning: () => jellyfin.libraryScanRunning(),
    refresh: (job) => doRefresh(job, summarize(job.reasons)),
    log: (t) => log('scan', t),
    lastAuto: saved.lastAuto ?? -Infinity,
  });
  downloads.events.on('finished', (job) => {
    if (job.status === 'done') scheduler.request(`Download: ${job.artist} – ${job.title}`);
  });
}

function summarize(reasons) {
  const dl = reasons.filter((r) => r.startsWith('Download: '));
  const other = reasons.filter((r) => !r.startsWith('Download: '));
  return [dl.length ? `${dl.length} Downloads fertig` : null, ...other].filter(Boolean).join('; ') || 'unbekannt';
}

/** Für andere Module: Änderung melden (z. B. Aufräumen mit gelöschten Jellyfin-Pfaden). */
export function request(reason, opts) {
  scheduler?.request(reason, opts);
}

export function status() {
  return { ...(scheduler?.status() ?? {}), history: saved.history };
}

/** Nur per Klick: komplette Bibliothek (alle Bibliotheken) scannen – /Library/Refresh. */
export async function fullScan() {
  if (await jellyfin.libraryScanRunning().catch(() => false)) return { started: false, reason: 'Jellyfin scannt bereits' };
  await jellyfin.fullLibraryScan();
  const at = Date.now();
  log('scan', `${stamp(at)} · komplette Bibliothek gescannt (/Library/Refresh) · Grund: manuell`);
  saved.history = [{ at, method: 'kompletter Scan (manuell)', reasons: ['manuell'] }, ...saved.history].slice(0, 20);
  await persist();
  return { started: true };
}

// Nur für Tests
export const _test = { doRefresh, changedDirs };
