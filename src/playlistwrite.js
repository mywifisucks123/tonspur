// Regeln fürs Schreiben von Playlists in Jellyfin – ohne Abhängigkeiten, damit testbar.
//
//  - nur schreiben, wenn sich Name, Freigabe oder Inhalt wirklich geändert haben
//  - bei Fehlern höchstens 3 Versuche mit wachsendem Abstand, danach Pause, bis sich die
//    Playlist ändert oder du manuell abgleichst; ungültiger Zugang → sofort Pause ("Neu verbinden")
//  - nicht schreiben, solange Jellyfin die Bibliothek scannt – danach genau einmal nachholen

export const MAX_ATTEMPTS = 3;
export const BACKOFF_MS = [2 * 60 * 1000, 10 * 60 * 1000]; // nach dem 1. und 2. Fehler

/** Freigabe vergleichbar machen: Reihenfolge der Nutzer egal. */
export function shareKey(share) {
  if (!share || share.public !== false) return 'alle';
  return JSON.stringify({ users: [...(share.users ?? [])].sort(), hideSelf: Boolean(share.hideSelf) });
}
export const sameShare = (a, b) => shareKey(a) === shareKey(b);
export const sameItems = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Was muss geschrieben werden? Nur, was sich vom tatsächlichen Stand in Jellyfin unterscheidet. */
export function planWrites({ wantedName, currentName, wantedShare, currentShare, wantedIds, currentIds }) {
  return {
    name: wantedName != null && currentName != null && wantedName !== currentName,
    // currentShare null = unbekannt (z. B. nicht verbunden) → nicht blind schreiben
    share: wantedShare != null && currentShare != null && !sameShare(wantedShare, currentShare),
    items: wantedIds != null && currentIds != null && !sameItems(wantedIds, currentIds),
  };
}

/**
 * Fehler-Buchhaltung pro Playlist und Vorgang ("name", "share", "items").
 * Ein Eintrag: { sig, attempts, nextAt, paused, reason, message, at }.
 * sig beschreibt, WAS geschrieben werden sollte – ändert sich die Playlist, zählt alles neu.
 */
export function createGuard({ now = Date.now } = {}) {
  return {
    allowed(fail, sig) {
      if (!fail) return true;
      if (fail.sig !== sig) return true; // Playlist hat sich geändert → neuer Anlauf
      if (fail.paused) return false;
      return now() >= (fail.nextAt ?? 0);
    },
    failure(fail, sig, err) {
      const attempts = fail && fail.sig === sig ? fail.attempts + 1 : 1;
      const base = { sig, attempts, message: err?.message ?? String(err), at: now() };
      if (err?.needsConnect) return { ...base, paused: true, reason: 'reconnect' };
      if (attempts >= MAX_ATTEMPTS) return { ...base, paused: true, reason: 'attempts' };
      return { ...base, paused: false, nextAt: now() + BACKOFF_MS[attempts - 1] };
    },
  };
}

/**
 * Sperre während eines Jellyfin-Scans. run(key, fn): läuft ein Scan, wird fn gemerkt (pro key
 * nur einmal) und nach dem Scan genau einmal ausgeführt; sonst sofort.
 */
export function createScanGate({ isBusy, setTimer = setTimeout, retryMs = 2 * 60 * 1000, log = () => {} }) {
  const waiting = new Map();
  let timer = null;

  async function busy() {
    try {
      return await isBusy();
    } catch {
      return false; // Status unbekannt → nicht blockieren
    }
  }

  function arm() {
    if (timer) return;
    timer = setTimer(async () => {
      timer = null;
      if (await busy()) return arm();
      const jobs = [...waiting.values()];
      waiting.clear();
      for (const fn of jobs) await fn();
    }, retryMs);
  }

  return {
    /** later: was nach dem Scan laufen soll (Standard: fn) */
    async run(key, fn, later = fn) {
      if (await busy()) {
        if (!waiting.has(key)) log(`${key}: Jellyfin scannt – Abgleich folgt danach`);
        waiting.set(key, later);
        arm();
        return false;
      }
      await fn();
      return true;
    },
    waiting: () => [...waiting.keys()],
  };
}
