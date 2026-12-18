// Tests für den Jellyfin-Scan-Planer (src/scan.js). Start: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// Umgebung vor dem Import setzen (config.js liest sie beim Laden)
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tonspur-scan-'));
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.MUSIC_DIR = path.join(tmp, 'music');
process.env.JELLYFIN_URL = 'http://jellyfin.test';
process.env.JELLYFIN_API_KEY = 'k';
process.env.JELLYFIN_SCANNED_MS = '1';
await fs.mkdir(process.env.MUSIC_DIR, { recursive: true });

const scan = await import('../src/scan.js');
const jellyfin = await import('../src/jellyfin.js');
const { createScheduler, QUIET_MS, GAP_MS, RECHECK_MS } = scan;

/** Künstliche Uhr: Zeit vorspulen, fällige Timer der Reihe nach ausführen. */
function clock() {
  let t = 1_000_000;
  let timers = [];
  let seq = 0;
  return {
    now: () => t,
    setTimer: (fn, ms) => {
      const h = { at: t + ms, fn, id: seq++ };
      timers.push(h);
      return h;
    },
    clearTimer: (h) => (timers = timers.filter((x) => x !== h)),
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at || a.id - b.id);
        const next = timers[0];
        if (!next || next.at > end) break;
        timers.shift();
        t = next.at;
        next.fn();
        await new Promise((r) => setImmediate(r)); // async tick() zu Ende laufen lassen
        await new Promise((r) => setImmediate(r));
      }
      t = end;
    },
  };
}

function setup({ active = 0, scanning = false } = {}) {
  const c = clock();
  const state = { active, scanning, refreshes: [] };
  const s = createScheduler({
    now: c.now,
    setTimer: c.setTimer,
    clearTimer: c.clearTimer,
    activeDownloads: () => state.active,
    scanRunning: async () => state.scanning,
    refresh: async (job) => state.refreshes.push({ at: c.now(), ...job }),
  });
  return { c, s, state };
}

const MIN = 60 * 1000;

test('Punkt 1: erst nach leerer Warteschlange und 5 Minuten Ruhe – und nur einmal', async () => {
  const { c, s, state } = setup({ active: 3 });
  s.request('Download A');
  await c.advance(2 * MIN);
  s.request('Download B'); // Ruhe-Uhr beginnt neu
  await c.advance(10 * MIN);
  assert.equal(state.refreshes.length, 0, 'solange Downloads laufen, keine Aktualisierung');

  state.active = 0;
  s.request('Download C'); // letzter Download fertig
  await c.advance(QUIET_MS - 1000);
  assert.equal(state.refreshes.length, 0, 'vor Ablauf der 5 Minuten nichts');
  await c.advance(2000 + RECHECK_MS);
  assert.equal(state.refreshes.length, 1, 'danach genau eine Aktualisierung');
  assert.deepEqual(state.refreshes[0].reasons, ['Download A', 'Download B', 'Download C'], 'alle Gründe gebündelt');

  await c.advance(3 * 60 * MIN);
  assert.equal(state.refreshes.length, 1, 'ohne neue Downloads keine weitere');
});

test('Punkt 4: läuft ein Jellyfin-Scan, nichts starten – genau einmal nachholen', async () => {
  const { c, s, state } = setup({ scanning: true });
  s.request('Download A');
  await c.advance(QUIET_MS + 10 * MIN);
  assert.equal(state.refreshes.length, 0, 'während des Scans keine Aktualisierung');
  s.request('Download B');
  await c.advance(QUIET_MS + 10 * MIN);
  assert.equal(state.refreshes.length, 0);
  assert.equal(s.status().waitingForScan, true);

  state.scanning = false;
  await c.advance(RECHECK_MS + 1000);
  assert.equal(state.refreshes.length, 1, 'nach dem Scan genau einmal nachgeholt');
  assert.deepEqual(state.refreshes[0].reasons, ['Download A', 'Download B']);
  await c.advance(2 * 60 * MIN);
  assert.equal(state.refreshes.length, 1, 'kein zweites Nachholen');
});

test('Punkt 5: mindestens 30 Minuten zwischen zwei automatischen Aktualisierungen', async () => {
  const { c, s, state } = setup();
  s.request('Download A');
  await c.advance(QUIET_MS + 1000);
  assert.equal(state.refreshes.length, 1);
  const first = state.refreshes[0].at;

  s.request('Download B'); // kurz danach wieder etwas Neues
  await c.advance(QUIET_MS + 1000);
  assert.equal(state.refreshes.length, 1, 'innerhalb von 30 Minuten keine zweite');
  await c.advance(GAP_MS);
  assert.equal(state.refreshes.length, 2, 'danach die zweite');
  assert.ok(state.refreshes[1].at - first >= GAP_MS, `Abstand ${(state.refreshes[1].at - first) / MIN} min`);
});

// --- Punkt 3: der echte Aktualisierungs-Code ruft /Library/Refresh nie automatisch auf ---

function fakeJellyfin(handler) {
  jellyfin._resetCaches();
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    calls.push(`${opts.method ?? 'GET'} ${u.pathname}`);
    const body = handler(u, opts) ?? null;
    return new Response(body === null ? null : JSON.stringify(body), { status: body === null ? 204 : 200, headers: { 'content-type': 'application/json' } });
  };
  return calls;
}

test('Punkt 3: automatisch nie /Library/Refresh – auch ohne gefundene Musikbibliothek', async () => {
  const calls = fakeJellyfin((u) => {
    if (u.pathname === '/Users') return [{ Id: 'u1', Name: 'tim', Policy: { IsAdministrator: true } }];
    if (u.pathname === '/Library/VirtualFolders') return []; // keine Musikbibliothek
    return {};
  });
  await scan._test.doRefresh({ reasons: ['Test ohne Bibliothek'], deleted: [] });
  assert.ok(!calls.some((c) => c.includes('/Library/Refresh')), `Aufrufe: ${calls.join(', ')}`);
});

test('Punkt 3: mit Musikbibliothek nur diese – oder Einzelmeldung, nie /Library/Refresh', async () => {
  // Ein Song, den Jellyfin unter /media/music und Tonspur unter MUSIC_DIR sieht → Einzelmeldung
  const dir = path.join(process.env.MUSIC_DIR, 'Daft Punk', 'Discovery');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'One More Time.mp3'), 'x');
  let reported = null;
  const calls = fakeJellyfin((u, opts) => {
    if (u.pathname === '/Users') return [{ Id: 'u1', Name: 'tim', Policy: { IsAdministrator: true } }];
    if (u.pathname === '/Library/VirtualFolders') return [{ Name: 'Musik', CollectionType: 'music', ItemId: 'lib1', Locations: ['/media/music'] }];
    if (u.pathname === '/Items') return { Items: [{ Id: 'i1', Path: '/media/music/Daft Punk/Discovery/One More Time.mp3' }] };
    if (u.pathname === '/Library/Media/Updated') reported = JSON.parse(opts.body);
    return null;
  });
  await scan._test.doRefresh({ reasons: ['Test mit Bibliothek'], deleted: ['/media/music/Alt/Weg.mp3'] });
  assert.ok(!calls.some((c) => c.includes('/Library/Refresh')), `Aufrufe: ${calls.join(', ')}`);
  assert.ok(reported, 'geänderte Ordner wurden gemeldet');
  assert.ok(reported.Updates.some((x) => x.Path === '/media/music/Daft Punk/Discovery'), JSON.stringify(reported));
  assert.ok(reported.Updates.some((x) => x.Path === '/media/music/Alt/Weg.mp3' && x.UpdateType === 'Deleted'));
});

test('Nachtmodus: tagsüber nichts, nachts auch während laufender Downloads', async () => {
  const c = clock();
  const state = { refreshes: [] };
  // Uhr: Start um 10:00 Berlin, jede Minute der künstlichen Uhr = 1 Minute
  const base = c.now();
  const clockAt = (t) => {
    const mins = (10 * 60 + Math.floor((t - base) / MIN)) % (24 * 60);
    return { h: Math.floor(mins / 60), m: mins % 60 };
  };
  const s = createScheduler({
    now: c.now,
    setTimer: c.setTimer,
    clearTimer: c.clearTimer,
    activeDownloads: () => 20, // Dauer-Downloads
    scanRunning: async () => false,
    refresh: async (job) => state.refreshes.push({ at: clockAt(c.now()), ...job }),
    nightOnly: () => true,
    clock: clockAt,
  });
  s.request('Download A');
  await c.advance(15 * 60 * MIN); // bis 01:00
  assert.equal(state.refreshes.length, 0, 'tagsüber und abends keine Aktualisierung');
  await c.advance(90 * MIN); // bis 02:30
  assert.equal(state.refreshes.length, 1, 'im Nachtfenster trotz laufender Downloads');
  assert.equal(state.refreshes[0].at.h, 2);
  s.request('Download B');
  await c.advance(60 * MIN); // 03:30 – 30 Minuten Abstand eingehalten
  assert.equal(state.refreshes.length, 2);
  s.request('Download C');
  await c.advance(4 * 60 * MIN); // bis 07:30
  const late = state.refreshes.filter((r) => r.at.h >= 6);
  assert.equal(late.length, 0, 'nach 06 Uhr wieder Pause');
});

test('Nachtfenster: Wartezeit bis 02 Uhr', () => {
  assert.equal(scan.msUntilNight({ h: 3, m: 10 }), 0);
  assert.equal(scan.msUntilNight({ h: 1, m: 30 }), 30 * MIN);
  assert.equal(scan.msUntilNight({ h: 6, m: 0 }), 20 * 60 * MIN);
  assert.equal(scan.msUntilNight({ h: 23, m: 0 }), 3 * 60 * MIN);
});
