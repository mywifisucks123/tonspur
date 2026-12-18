// Tests für das Schreiben von Playlists (src/playlistwrite.js). Start: npm test
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BACKOFF_MS, createGuard, createScanGate, planWrites, sameShare } from '../src/playlistwrite.js';

const MIN = 60 * 1000;

test('Punkt 4: nichts schreiben, wenn Name, Freigabe und Inhalt schon stimmen', () => {
  const p = planWrites({
    wantedName: 'Top: Cro',
    currentName: 'Top: Cro',
    wantedShare: { public: false, users: ['u2', 'u3'] },
    currentShare: { public: false, users: ['u3', 'u2'], hideSelf: false }, // andere Reihenfolge = gleich
    wantedIds: ['a', 'b'],
    currentIds: ['a', 'b'],
  });
  assert.deepEqual(p, { name: false, share: false, items: false });
});

test('Punkt 4: nur das schreiben, was sich wirklich geändert hat', () => {
  assert.deepEqual(planWrites({ wantedName: 'Neu', currentName: 'Alt' }), { name: true, share: false, items: false });
  assert.equal(planWrites({ wantedShare: { public: true }, currentShare: { public: false, users: [] } }).share, true);
  assert.equal(planWrites({ wantedIds: ['a', 'b'], currentIds: ['b', 'a'] }).items, true, 'Reihenfolge zählt bei Songs');
  assert.equal(sameShare({ public: true }, { public: true, users: ['x'] }), true, 'öffentlich ist öffentlich');
});

test('Punkt 4: unbekannter Stand (nicht verbunden) → nicht blind schreiben', () => {
  assert.equal(planWrites({ wantedShare: { public: true }, currentShare: null }).share, false);
  assert.equal(planWrites({ wantedName: 'X', currentName: null }).name, false);
});

test('Punkt 5: höchstens 3 Versuche mit wachsendem Abstand, danach Pause', () => {
  let t = 0;
  const g = createGuard({ now: () => t });
  const err = new Error('Jellyfin 500');
  let f = null;
  assert.equal(g.allowed(f, 'sig'), true);
  f = g.failure(f, 'sig', err); // 1. Fehler
  assert.equal(f.attempts, 1);
  assert.equal(g.allowed(f, 'sig'), false, 'sofort danach nicht erneut');
  t += BACKOFF_MS[0];
  assert.equal(g.allowed(f, 'sig'), true, 'nach 2 Minuten zweiter Versuch');
  f = g.failure(f, 'sig', err); // 2. Fehler
  t += BACKOFF_MS[0];
  assert.equal(g.allowed(f, 'sig'), false, 'Abstand wächst');
  t += BACKOFF_MS[1];
  assert.equal(g.allowed(f, 'sig'), true);
  assert.ok(BACKOFF_MS[1] > BACKOFF_MS[0]);
  f = g.failure(f, 'sig', err); // 3. Fehler
  assert.equal(f.paused, true);
  assert.equal(f.reason, 'attempts');
  t += 24 * 60 * MIN;
  assert.equal(g.allowed(f, 'sig'), false, 'pausiert, auch einen Tag später');
  assert.equal(g.allowed(f, 'andere-sig'), true, 'ändert sich die Playlist, neuer Anlauf');
  assert.equal(g.allowed(null, 'sig'), true, 'manueller Abgleich setzt zurück (Fehler gelöscht)');
});

test('Punkt 5: ungültiger Zugang → keine Wiederholung, sofort Pause zum Neu-Verbinden', () => {
  const g = createGuard({ now: () => 0 });
  const f = g.failure(null, 'sig', Object.assign(new Error('Jellyfin-Zugang ungültig'), { needsConnect: true }));
  assert.equal(f.attempts, 1);
  assert.equal(f.paused, true);
  assert.equal(f.reason, 'reconnect');
  assert.equal(g.allowed(f, 'sig'), false);
});

test('Punkt 6: während eines Jellyfin-Scans keine Abgleiche – danach genau einmal je Playlist', async () => {
  let scanning = true;
  let timer = null;
  const gate = createScanGate({ isBusy: async () => scanning, setTimer: (fn) => (timer = fn), retryMs: 1 });
  const runs = [];
  assert.equal(await gate.run('pl1', async () => runs.push('pl1')), false);
  assert.equal(await gate.run('pl1', async () => runs.push('pl1')), false); // zweimal angestoßen
  assert.equal(await gate.run('pl2', async () => runs.push('pl2')), false);
  assert.deepEqual(runs, [], 'während des Scans nichts');
  assert.deepEqual(gate.waiting().sort(), ['pl1', 'pl2']);

  const t1 = timer;
  timer = null;
  await t1(); // Scan läuft noch
  assert.deepEqual(runs, []);
  scanning = false;
  await timer(); // Scan fertig
  assert.deepEqual(runs.sort(), ['pl1', 'pl2'], 'danach genau einmal je Playlist');
  assert.equal(await gate.run('pl3', async () => runs.push('pl3')), true, 'ohne Scan sofort');
});
