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
    throw new HttpError(502, 'KI-Antwort war kein gültiges JSON – bitte erneut versuchen');
  }
}

/** Eine Anfrage, Antwort als JSON-Objekt. */
export async function askJson({ system, user, maxTokens = 4000, temperature = 0.8 }) {
  if (!isConfigured()) throw new HttpError(503, 'OPENROUTER_API_KEY fehlt in der .env');
  const m = await model();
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
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
    signal: AbortSignal.timeout(180 * 1000),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = body?.error?.message ?? `HTTP ${res.status}`;
    if (res.status === 401) throw new HttpError(502, 'OpenRouter: Schlüssel ungültig (OPENROUTER_API_KEY prüfen)');
    if (res.status === 402) throw new HttpError(502, 'OpenRouter: Guthaben aufgebraucht – unter openrouter.ai/credits aufladen');
    if (res.status === 404 || /model/i.test(msg)) throw new HttpError(502, `OpenRouter: Modell „${m}“ nicht verfügbar (${msg}) – OPENROUTER_MODEL in der .env setzen`);
    throw new HttpError(502, `OpenRouter: ${msg}`);
  }
  usage.calls++;
  usage.tokens += body?.usage?.total_tokens ?? 0;
  usage.cost += Number(body?.usage?.cost ?? 0);
  const text = body?.choices?.[0]?.message?.content ?? '';
  log('ki', `${m}: ${body?.usage?.total_tokens ?? '?'} Tokens${body?.usage?.cost ? `, $${Number(body.usage.cost).toFixed(4)}` : ''}`);
  return parseJson(text);
}

export const status = () => ({ configured: isConfigured(), model: config.openrouter.model || resolved?.id || null, usage });
