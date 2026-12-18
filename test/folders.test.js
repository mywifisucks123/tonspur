// Ordner in Manet: jede Playlist landet in der richtigen Sammlung. Start: npm test
import assert from 'node:assert/strict';
import os from 'node:os';
import { test } from 'node:test';

process.env.DATA_DIR = os.tmpdir();
const { groupOf } = await import('../src/folders.js');

test('Tonspur-Playlists nach Herkunft gruppiert', () => {
  assert.equal(groupOf('col-80s'), 'Jahrzehnte');
  assert.equal(groupOf('col-happy'), 'Stimmungen');
  assert.equal(groupOf('col-deutschrap'), 'Genres');
  assert.equal(groupOf('top-27'), 'Künstler');
  assert.equal(groupOf('radio-27'), 'Künstler-Radio');
  assert.equal(groupOf('disc-liked'), 'Für dich');
  assert.equal(groupOf('hist-top'), 'Für dich');
  assert.equal(groupOf('sp-playlist-37i9dQZF1DXcBWIGoYBM5M'), 'Importiert');
});

test('Ohne Sync am Namen erkannt, sonst „Eigene Playlists“', () => {
  assert.equal(groupOf(null, 'Radio: Cro'), 'Künstler-Radio');
  assert.equal(groupOf(null, '80er (Sammlung)'), 'Jahrzehnte');
  assert.equal(groupOf(null, 'KI: Nachtfahrt'), 'Für dich');
  assert.equal(groupOf(null, 'Meine Autofahrt'), 'Eigene Playlists');
});

test('Stimmungs-Ordner: jede Tonspur-Kategorie hat eine feste Zuordnung aus der Liste', async () => {
  const { fixedTags, TAXONOMY } = await import('../src/folders.js');
  const { CATEGORIES } = await import('../src/collection.js');
  const names = new Set(TAXONOMY.map((t) => t.name));
  for (const c of CATEGORIES) {
    const tags = fixedTags(`col-${c.id}`);
    assert.ok(tags?.length, `${c.id} ohne Ordner`);
    for (const t of tags) assert.ok(names.has(t), `${c.id}: unbekannter Ordner ${t}`);
    assert.deepEqual(fixedTags(null, `${c.name} (Sammlung)`), tags);
  }
  assert.deepEqual(fixedTags('col-deutschrap'), ['Deutschrap', 'Deutsch']);
  assert.deepEqual(fixedTags('top-3'), ['Künstler']);
  assert.deepEqual(fixedTags(null, 'Radio: Cro'), ['Künstler-Radio']);
  assert.equal(fixedTags('sp-xyz', 'Sommer 2019'), null); // entscheidet die KI
  assert.equal(fixedTags(null, 'KI: Party'), null);
});

test('Sammlung: nur vorübergehende Fehler werden wiederholt', async () => {
  const { isTransient } = await import('../src/collection.js');
  for (const e of ['Zeitüberschreitung', 'durch Neustart unterbrochen', 'aus Deemix verschwunden, nicht in der Bibliothek', 'fetch failed', 'The operation was aborted due to timeout', 'Deemix 502']) {
    assert.ok(isTransient(e), e);
  }
  for (const e of ['Deemix meldet Fehler (Song nicht verfügbar?)', 'nur MP3 128 verfügbar', '', undefined]) {
    assert.ok(!isTransient(e), String(e));
  }
});
