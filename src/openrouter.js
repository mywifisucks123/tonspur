// KI-Modelle über OpenRouter (https://openrouter.ai). Der Schlüssel steht nur in der .env auf dem
// Server und wird nie geloggt oder an den Browser gegeben.
import { config } from './config.js';
import { HttpError, log } from './util.js';

const FALLBACK_MODEL = 'anthropic/claude-sonnet-4.5';
let resolved = null; // { id, at }
export const usage = { calls: 0, cost: 0, tokens: 0 };

export const isConfigured = () => Boolean(config.openrouter.apiKey);

/**
 * Modell: OPENROUTER_MODEL, sonst das neueste Claude Sonnet laut OpenRouter-Modellliste
 * (Liste ist öffentlich). So bleibt Tonspur aktuell, ohne dass ein Name veraltet.
 */
export async function model() {
  if (config.openrouter.model) return config.openrouter.model;
  if (resolved && Date.now() - resolved.at < 24 * 60 * 60 * 1000) return resolved.id;
  try {
    const res = await fetch(`${config.openrouter.url}/models`, { signal: AbortSignal.timeout(15000) });
    const list = (await res.json())?.data ?? [];
    const sonnet = list
      .filter((m) => /^anthropic\/claude-sonnet-[\d.-]+$/.test(m.id))
      .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))[0];
    resolved = { id: sonnet?.id ?? FALLBACK_MODEL, at: Date.now() };
  } catch {
    resolved = { id: FALLBACK_MODEL, at: Date.now() };
  }
  return resolved.id;
}

/** Erstes JSON-Objekt aus einer Antwort lesen (Modelle setzen gern ```json drumherum). */
export function parseJson(text) {
  const s = String(text ?? '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) throw new HttpError(502, 'KI-Antwort ohne JSON');
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    // Abgeschnittene Antwort retten: hinter dem letzten vollständigen Eintrag schließen
    let cut = end;
    for (let i = 0; i < 60 && cut > start; i++) {
      for (const tail of [']}', ']}]}', '}]}', '}']) {
        try {
          return JSON.parse(s.slice(start, cut + 1) + tail);
        } catch {}
      }
      cut = s.lastIndexOf('}', cut - 1);
    }
    throw new HttpError(502, 'KI-Antwort war kein gültiges JSON – bitte erneut versuchen');
  }
}

/**
 * Eine Anfrage, Antwort als JSON-Objekt. Kommt kein brauchbares JSON (leer, Text statt JSON,
 * abgeschnitten), wird bis zu zweimal neu gefragt – nüchterner und mit mehr Platz.
 */
export async function askJson({ system, user, maxTokens = 4000, temperature = 0.8 }) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await askOnce({
        system,
        user: attempt ? `${user}\n\nWICHTIG: Antworte ausschließlich mit dem JSON-Objekt, beginnend mit { – ohne Text davor oder danach.` : user,
        maxTokens: Math.round(Math.max(maxTokens, MIN_TOKENS) * (1 + attempt * 0.5)),
        temperature: Math.max(0.2, temperature - attempt * 0.3),
      });
    } catch (err) {
      if (!err.badJson) throw err; // Schlüssel, Guthaben, Modell: Wiederholen hilft nicht
      lastErr = err;
    }
  }
  throw lastErr;
}

// Neuere Claude-Modelle denken vor der Antwort, und das Nachdenken zählt gegen max_tokens. Mit zu
// knappem Limit bleibt die eigentliche Antwort leer (finish_reason "length"). Darum: großzügiges
// Limit (bezahlt wird nur, was wirklich erzeugt wird) und wenig Nachdenken – für Musiklisten reicht das.
const MIN_TOKENS = 16000;
let sendEffort = process.env.OPENROUTER_EFFORT !== 'aus'; // fällt automatisch weg, falls ein Modell es ablehnt

async function askOnce({ system, user, maxTokens, temperature }) {
  if (!isConfigured()) throw new HttpError(503, 'OPENROUTER_API_KEY fehlt in der .env');
  const m = await model();
  const withEffort = sendEffort;
  const res = await fetch(`${config.openrouter.url}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.openrouter.apiKey}`,
      'Content-Type': 'application/json',
      'X-Title': 'Tonspur',
    },
    body: JSON.stringify({
      model: m,
      max_tokens: maxTokens,
      temperature,
      usage: { include: true },
      ...(withEffort ? { reasoning: { effort: process.env.OPENROUTER_EFFORT || 'low' } } : {}),
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
    signal: AbortSignal.timeout(300 * 1000),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = body?.error?.message ?? `HTTP ${res.status}`;
    if (res.status === 400 && withEffort && /reason|effort|thinking/i.test(msg)) {
      sendEffort = false; // Modell kennt die Einstellung nicht → ohne sie weiter
      log('ki', `${m}: Denk-Einstellung abgelehnt (${msg.slice(0, 120)}) – frage ohne`);
      return askOnce({ system, user, maxTokens, temperature });
    }
    if (res.status === 401) throw new HttpError(502, 'OpenRouter: Schlüssel ungültig (OPENROUTER_API_KEY prüfen)');
    if (res.status === 402) throw new HttpError(502, 'OpenRouter: Guthaben aufgebraucht – unter openrouter.ai/credits aufladen');
    if (res.status === 404 || /model/i.test(msg)) throw new HttpError(502, `OpenRouter: Modell „${m}“ nicht verfügbar (${msg}) – OPENROUTER_MODEL in der .env setzen`);
    throw new HttpError(502, `OpenRouter: ${msg}`);
  }
  usage.calls++;
  usage.tokens += body?.usage?.total_tokens ?? 0;
  usage.cost += Number(body?.usage?.cost ?? 0);
  const choice = body?.choices?.[0];
  const text = choice?.message?.content ?? '';
  const thought = body?.usage?.completion_tokens_details?.reasoning_tokens;
  log('ki', `${m}: ${body?.usage?.total_tokens ?? '?'} Tokens${thought ? ` (davon ${thought} Nachdenken)` : ''}${body?.usage?.cost ? `, $${Number(body.usage.cost).toFixed(4)}` : ''}`);
  try {
    return parseJson(text);
  } catch (err) {
    // Für die Fehlersuche: Ende-Grund und Anfang der Antwort (nie der Schlüssel)
    const why = choice?.error?.message ?? choice?.finish_reason ?? body?.error?.message ?? '?';
    log('ki', `Antwort ohne brauchbares JSON (Grund: ${why}, ${text.length} Zeichen): ${text.slice(0, 160).replace(/\s+/g, ' ')}`);
    err.badJson = true;
    throw err;
  }
}

export const status = () => ({ configured: isConfigured(), model: config.openrouter.model || resolved?.id || null, usage });
