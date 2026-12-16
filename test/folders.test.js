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
