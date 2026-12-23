import fs from 'node:fs/promises';
import path from 'node:path';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Kleiner TTL-Cache mit Dedupe laufender Anfragen. */
export class TtlCache {
  constructor(ttlMs, max = 500) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.map = new Map();
    this.pending = new Map();
  }

  get(key) {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (hit.expires < Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set(key, value, ttlMs = this.ttlMs) {
    if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value);
    this.map.set(key, { value, expires: Date.now() + ttlMs });
    return value;
  }

  delete(key) {
    this.map.delete(key);
  }

  async wrap(key, fn, ttlMs) {
    const hit = this.get(key);
    if (hit !== undefined) return hit;
    if (this.pending.has(key)) return this.pending.get(key);
    const p = (async () => {
      try {
        return this.set(key, await fn(), ttlMs);
      } finally {
        this.pending.delete(key);
      }
    })();
    this.pending.set(key, p);
    return p;
  }
}

/** Begrenzt parallele Hintergrund-Aufgaben; dringende laufen sofort. */
export class Limiter {
  constructor(concurrency) {
    this.concurrency = concurrency;
    this.active = 0;
    this.queue = [];
  }

  run(fn, { urgent = false, key } = {}) {
    return new Promise((resolve, reject) => {
      const task = () => {
        this.active++;
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => {
            this.active--;
            if (this.active < this.concurrency) this.queue.shift()?.();
          });
      };
      task.key = key;
      // Dringendes (angetippter Song) wartet nie auf Vorab-Aufträge
      if (urgent || this.active < this.concurrency) task();
      else this.queue.push(task);
    });
  }

  /** Einen wartenden Auftrag sofort starten (Song wurde inzwischen angetippt). */
  promote(key) {
    const idx = this.queue.findIndex((t) => t.key === key);
    if (idx >= 0) this.queue.splice(idx, 1)[0]();
  }
}

export function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout after ${ms} ms`)), ms);
    }),
  ]);
}

/** Normalisiert Titel/Künstler für den Abgleich Deezer ↔ Jellyfin. */
export function norm(value = '') {
  return String(value)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[([](feat|ft|with|featuring)\.?\s[^)\]]*[)\]]/g, '')
    .replace(/\s(feat|ft|featuring)\.?\s.*$/, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export async function writeJson(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2));
  await fs.rename(tmp, file);
}

export const log = (scope, ...args) =>
  console.log(new Date().toISOString().slice(11, 19), `[${scope}]`, ...args);

export function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

/**
 * Teure Auswertung im Hintergrund: liefert sofort den letzten Stand (und frischt ihn auf, wenn
 * älter als maxAge). Gibt es noch keinen, wird höchstens `wait` ms gewartet, sonst { computing: true }.
 */
export function backgroundValue(fn, { maxAge = 10 * 60 * 1000, wait = 3000 } = {}) {
  let value = null;
  let at = 0;
  let running = null;
  const refresh = () =>
    (running ??= Promise.resolve()
      .then(fn)
      .then((v) => {
        value = v;
        at = Date.now();
        return v;
      })
      .finally(() => {
        running = null;
      }));
  return {
    async get() {
      if (value && Date.now() - at < maxAge) return value;
      const p = refresh();
      p.catch(() => {});
      if (value) return value;
      const r = await Promise.race([p, new Promise((res) => setTimeout(() => res(null), wait))]);
      return r ?? { computing: true };
    },
    invalidate() {
      at = 0;
    },
    /** Letzter Stand ohne Neuberechnung (oder null). */
    peek: () => value,
  };
}
