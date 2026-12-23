// Dünner Wrapper um das Backend. Lesende Antworten werden kurz im Speicher gehalten,
// damit Zurück-Navigation ohne Ladezeit funktioniert.
const memo = new Map();

async function request(path, { method = 'GET', body, signal } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    signal,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

function cached(path, ttl = 5 * 60 * 1000, opts) {
  const hit = memo.get(path);
  if (hit && hit.until > Date.now()) return hit.promise;
  const promise = request(path, opts).catch((err) => {
    memo.delete(path);
    throw err;
  });
  memo.set(path, { promise, until: Date.now() + ttl });
  return promise;
}

export const api = {
  search: (q, signal) => request(`/search?q=${encodeURIComponent(q)}`, { signal }),
  charts: () => cached('/charts', 30 * 60 * 1000),
  album: (id) => cached(`/album/${id}`),
  artist: (id) => cached(`/artist/${id}`),
  playlist: (id) => cached(`/playlist/${id}`, 10 * 60 * 1000),
  jfAlbum: (id) => cached(`/jf/album/${id}`, 60 * 1000),
  libraryAlbums: () => request('/library/albums'),
  favorites: () => request('/favorites'),
  addFavorite: (type, item) => request('/favorites', { method: 'POST', body: { type, item } }),
  removeFavorite: (type, item) => request(`/favorites/${type}/${item.source}/${item.id}`, { method: 'DELETE' }),
  download: (type, id, reason = 'manual', force = false, source) =>
    request('/download', { method: 'POST', body: { type, id, reason, force, source } }),
  downloads: () => request('/downloads'),
  clearDownloads: () => request('/downloads', { method: 'DELETE' }),
  source: (id, { wait = true } = {}) => request(`/source/dz/${id}${wait ? '' : '?wait=0'}`),
  // Nimmt Track-Objekte oder Deezer-IDs; Jellyfin-Titel brauchen kein Vorladen
  prefetch: (tracks, { files = 0 } = {}) => {
    const keys = tracks
      .filter(Boolean)
      .map((t) => (typeof t === 'object' ? (t.source === 'jf' || t.local ? null : `${t.source}:${t.id}`) : `dz:${t}`))
      .filter(Boolean);
    if (!keys.length) return Promise.resolve();
    return request('/prefetch', { method: 'POST', body: { keys, files } }).catch(() => {});
  },
  scPlaylist: (id) => cached(`/sc/playlist/${id}`, 10 * 60 * 1000),
  importLink: (url) => request('/import', { method: 'POST', body: { url } }),
  imports: () => request('/imports'),
  imported: (id) => request(`/imports/${encodeURIComponent(id)}`),
  removeImport: (id) => request(`/imports/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  syncStatus: (id) => request(id ? `/sync/${encodeURIComponent(id)}` : '/sync'),
  setSync: (id, enabled) => request(`/sync/${encodeURIComponent(id)}`, { method: 'POST', body: { enabled } }),
  setSyncMode: (id, mode) => request(`/sync/${encodeURIComponent(id)}`, { method: 'POST', body: { mode } }),
  syncLink: (url, mode) => request('/sync-link', { method: 'POST', body: { url, mode } }),
  spotifyAccount: () => request('/spotify/account'),
  spotifyPlaylists: () => request('/spotify/playlists'),
  spotifyLogout: () => request('/spotify/logout', { method: 'POST' }),
  settings: () => request('/settings'),
  saveSettings: (patch) => request('/settings', { method: 'POST', body: patch }),
  testNotify: () => request('/notify/test', { method: 'POST' }),
  version: () => request('/version'),
  discoverAuto: (patch) => request('/discover/auto', { method: 'POST', body: patch }),
  discoverAutoRun: () => request('/discover/auto/run', { method: 'POST' }),
  folders: () => request('/folders'),
  setFolders: (enabled) => request('/folders', { method: 'POST', body: { enabled } }),
  runFolders: () => request('/folders/run', { method: 'POST' }),
  setFolderMode: (mode) => request('/folders/mode', { method: 'POST', body: { mode } }),
  reclassifyFolders: () => request('/folders/reclassify', { method: 'POST' }),
  setFolderTags: (id, tags) => request('/folders/tags', { method: 'POST', body: { id, tags } }),
  discover: () => request('/discover'),
  discoverRound: (note) => request('/discover/round', { method: 'POST', body: { note } }),
  discoverRate: (id, rating) => request('/discover/rate', { method: 'POST', body: { id, rating } }),
  discoverPicks: () => request('/discover/picks', { method: 'POST' }),
  discoverAccept: (body) => request('/discover/accept', { method: 'POST', body }),
  discoverWish: (text) => request('/discover/wish', { method: 'POST', body: { text } }),
  discoverWishAccept: (id) => request(`/discover/wish/${encodeURIComponent(id)}/accept`, { method: 'POST' }),
  discoverGaps: () => request('/discover/gaps'),
  cleanup: () => request('/cleanup'),
  runCleanup: () => request('/cleanup/run', { method: 'POST' }),
  upgrade: () => request('/upgrade'),
  startUpgrade: () => request('/upgrade', { method: 'POST' }),
  reprobe: () => request('/deemix/reprobe', { method: 'POST' }),
  resetUpgrade: () => request('/upgrade/reset', { method: 'POST' }),
  lyrics: () => request('/lyrics'),
  runLyrics: (retryNone) => request('/lyrics/run', { method: 'POST', body: { retryNone } }),
  collection: () => request('/collection'),
  setCollection: (body) => request('/collection', { method: 'POST', body }),
  syncSource: (source, id, mode) => request('/sync-source', { method: 'POST', body: { source, id, mode } }),
  syncSuggestions: () => request('/sync-suggestions'),
  users: () => request('/users'),
  setShare: (id, share) => request(`/sync/${encodeURIComponent(id)}/share`, { method: 'POST', body: share }),
  history: () => request('/history'),
  applyHistory: (minPlays) => request('/history/apply', { method: 'POST', body: { minPlays } }),
  async uploadHistory(file, append) {
    const res = await fetch(`/api/history/upload?name=${encodeURIComponent(file.name)}${append ? '&append=1' : ''}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data;
  },
  resetCover: (id) => request(`/sync/${encodeURIComponent(id)}/cover/reset`, { method: 'POST' }),
  playlists: () => request('/playlists'),
  duplicates: () => request('/playlists/duplicates'),
  removeDuplicates: () => request('/playlists/duplicates', { method: 'DELETE' }),
  playlistShare: (jfId, share) => request(`/playlists/${encodeURIComponent(jfId)}/share`, { method: 'POST', body: share }),
  renamePlaylist: (jfId, name) => request(`/playlists/${encodeURIComponent(jfId)}/rename`, { method: 'POST', body: { name } }),
  deletePlaylist: (jfId) => request(`/playlists/${encodeURIComponent(jfId)}`, { method: 'DELETE' }),
  artists: () => request('/artists'),
  addArtists: (names, top, radio) => request('/artists', { method: 'POST', body: { names, top, radio } }),
  updateArtist: (id, patch) => request(`/artists/${encodeURIComponent(id)}`, { method: 'POST', body: patch }),
  removeArtist: (id) => request(`/artists/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  refreshArtists: (id) => request('/artists/refresh', { method: 'POST', body: { id } }),
  downloadOverview: () => request('/download-overview'),
  prioritize: (id) => request('/collection/priority', { method: 'POST', body: { id } }),
  retryFailed: () => request('/collection/retry', { method: 'POST' }),
  radioOffAll: (deletePlaylists) => request('/artists/radio-off', { method: 'POST', body: { deletePlaylists } }),
  artistSuggestions: () => request('/artists/suggestions'),
  addArtistsById: (items, top, radio) => request('/artists/by-id', { method: 'POST', body: { items, top, radio } }),
  scanStatus: () => request('/library/scan-status'),
  fullScan: () => request('/library/full-scan', { method: 'POST' }),
  jellyfinSession: () => request('/jellyfin/session'),
  jellyfinConnect: () => request('/jellyfin/connect', { method: 'POST' }),
  jellyfinDisconnect: () => request('/jellyfin/disconnect', { method: 'POST' }),
  runSync: (id) => request(`/sync/${encodeURIComponent(id)}/run`, { method: 'POST' }),
  health: () => request('/health'),
};

export const streamUrl = (track) => `/api/stream/${track.source}/${encodeURIComponent(track.id)}`;
