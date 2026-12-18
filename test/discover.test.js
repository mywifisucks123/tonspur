// Geschmacks-Finder: nur echte, passende Deezer-Treffer; Modellwahl; JSON aus KI-Antworten. Start: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tonspur-disc-'));
Object.assign(process.env, {
  DATA_DIR: tmp,
  DEEZER_API_URL: 'http://deezer.test',
  OPENROUTER_URL: 'http://or.test/api/v1',
  OPENROUTER_API_KEY: 'sk-geheim',
  OPENROUTER_MODEL: '',
});
const dzTrack = (id, title, artist) => ({ id, title, artist: { id: id + 1000, name: artist }, album: { id: 1, title: 'A' }, duration: 200, preview: 'p' });
globalThis.fetch = async (url) => {
  const u = new URL(url);
  const ok = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  if (u.host === 'or.test' && u.pathname.endsWith('/models')) {
    return ok({ data: [{ id: 'anthropic/claude-sonnet-4.5', created: 1 }, { id: 'anthropic/claude-sonnet-5.5', created: 5 }, { id: 'anthropic/claude-sonnet-5.5:thinking', created: 6 }, { id: 'openai/gpt-x', created: 9 }] });
  }
  if (u.host === 'or.test') return ok({ error: { message: 'No auth credentials found' } }, 401);
  if (u.host === 'deezer.test' && u.pathname === '/search') {
    const q = u.searchParams.get('q');
    // Ähnlich klingender Titel, aber anderer Künstler → darf nicht genommen werden
    if (q.includes('Gibt Es Nicht')) return ok({ data: [dzTrack(1, 'Gibt Es Nicht (Remix)', 'Ganz Anderer')] });
    if (q.includes('Tamally Maak')) return ok({ data: [dzTrack(2, 'Tamally Maak', 'Amr Diab')] });
    return ok({ data: [] });
  }
  throw new Error(`unerwartet: ${url}`);
};
const ai = await import('../src/openrouter.js');
const discover = await import('../src/discover.js');

test('Modell: neuestes Claude Sonnet laut OpenRouter (ohne Varianten wie :thinking)', async () => {
  assert.equal(await ai.model(), 'anthropic/claude-sonnet-5.5');
});

test('JSON aus KI-Antwort lesen, auch mit ```json drumherum', () => {
  assert.deepEqual(ai.parseJson('Hier:\n```json\n{"tracks":[{"artist":"A"}]}\n```'), { tracks: [{ artist: 'A' }] });
  assert.throws(() => ai.parseJson('keine Ahnung'), /ohne JSON/);
});

test('Fehler von OpenRouter verraten den Schlüssel nicht', async () => {
  await assert.rejects(ai.askJson({ system: 's', user: 'u' }), (err) => {
    assert.match(err.message, /Schlüssel ungültig/);
    assert.ok(!err.message.includes('sk-geheim'));
    return true;
  });
});

test('Deezer-Prüfung: nur Treffer mit passendem Künstler und Titel', async () => {
  assert.equal(await discover.findTrack({ artist: 'Erfundene Band', title: 'Gibt Es Nicht' }), null, 'anderer Künstler → verworfen');
  const hit = await discover.findTrack({ artist: 'Amr Diab', title: 'Tamally Maak' });
  assert.equal(hit?.id, '2');
  assert.equal(await discover.findTrack({ artist: '', title: 'x' }), null);
});

test('Ohne Bewertungen: Profil fasst nur echte Signale zusammen', () => {
  const text = discover._test.tasteText({ mine: ['Cro'], played: [{ name: 'Pashanim', plays: 12 }], spotify: [] });
  assert.match(text, /Cro/);
  assert.match(text, /Pashanim \(12\)/);
  assert.doesNotMatch(text, /Spotify/);
});

test('Autopilot: Vorlagen sind eindeutig erkennbar', async () => {
  const { PRESETS } = await import('../src/discover.js');
  const { norm } = await import('../src/util.js');
  const keys = PRESETS.map((p) => norm(p.text).slice(0, 45));
  assert.equal(new Set(keys).size, PRESETS.length);
  assert.ok(PRESETS.every((p) => p.text.length <= 500), 'Wunschtext höchstens 500 Zeichen');
});

test('parseJson rettet abgeschnittene Antworten', async () => {
  const { parseJson } = await import('../src/openrouter.js');
  const cut = '{"title":"X","tracks":[{"artist":"A","title":"1"},{"artist":"B","title":"2"},{"artist":"C","ti';
  const r = parseJson(cut);
  assert.equal(r.tracks.length, 2);
  assert.throws(() => parseJson('Tut mir leid, dazu kann ich nichts sagen.'), /ohne JSON/);
});
