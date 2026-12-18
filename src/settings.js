// Einstellungen, die man in der App ändert (statt in der .env). Die .env liefert nur Startwerte.
import path from 'node:path';
import { config } from './config.js';
import { HttpError, readJson, writeJson } from './util.js';

const FILE = path.join(config.dataDir, 'settings.json');

const defaults = () => ({
  // Songs löschen, die seit `days` Tagen in keiner Playlist mehr stehen (nur von Tonspur-Syncs geladene)
  cleanup: { enabled: false, days: Math.max(7, config.cleanup.days) },
  // Push aufs Handy über ntfy, z. B. https://ntfy.sh/tonspur-x7k2…
  ntfy: { url: config.ntfyUrl },
  // Wer neue Playlists sieht: 'all' = alle Jellyfin-Nutzer, 'me' = nur du (freigeben dann einzeln)
  sharing: { default: 'all' },
  // Bis wann Deezer Premium läuft (für die Restdauer-Anzeige), 'JJJJ-MM-TT' oder leer
  premiumUntil: '',
  // Jellyfin-Aktualisierung nach Downloads nur nachts (02–06 Uhr) – tagsüber bleibt Jellyfin für die Apps frei
  scanNight: true,
});

let data = defaults();

export async function init() {
  const saved = await readJson(FILE, {});
  const d = defaults();
  data = {
    cleanup: { ...d.cleanup, ...saved.cleanup },
    ntfy: { ...d.ntfy, ...saved.ntfy },
    sharing: { ...d.sharing, ...saved.sharing },
    premiumUntil: saved.premiumUntil ?? '',
    scanNight: saved.scanNight ?? d.scanNight,
  };
}

export const get = () => data;

export async function update(patch = {}) {
  if (patch.cleanup) {
    const { enabled, days } = patch.cleanup;
    if (enabled !== undefined) data.cleanup.enabled = Boolean(enabled);
    if (days !== undefined) {
      const n = Number(days);
      if (!Number.isInteger(n) || n < 7 || n > 365) throw new HttpError(400, 'Tage: 7 bis 365');
      data.cleanup.days = n;
    }
  }
  if (patch.premiumUntil !== undefined) {
    const v = String(patch.premiumUntil ?? '').trim();
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new HttpError(400, 'Datum im Format JJJJ-MM-TT');
    data.premiumUntil = v;
  }
  if (patch.scanNight !== undefined) data.scanNight = Boolean(patch.scanNight);
  if (patch.sharing) {
    if (!['all', 'me'].includes(patch.sharing.default)) throw new HttpError(400, "sharing.default: 'all' oder 'me'");
    data.sharing.default = patch.sharing.default;
  }
  if (patch.ntfy) {
    const url = String(patch.ntfy.url ?? '').trim();
    if (url && !/^https?:\/\/[^/\s]+\/[\w-]{1,64}$/.test(url)) {
      throw new HttpError(400, 'ntfy-Adresse im Format https://ntfy.sh/mein-thema');
    }
    data.ntfy.url = url;
  }
  await writeJson(FILE, data);
  return data;
}
