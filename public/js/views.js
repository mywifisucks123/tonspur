import { api } from './api.js';
import { player } from './player.js';
import { debounce, esc, fmtDuration, fmtTime, html, icons, img, toast, toFragment } from './ui.js';

// ---------------------------------------------------------------------------
// Register: Listen (für Wiedergabe per Tipp) und Items (für Favoriten-Buttons)
// ---------------------------------------------------------------------------

export const lists = new Map();
export const items = new Map();
let listSeq = 0;

export function registerList(tracks) {
  const id = `l${++listSeq}`;
  lists.set(id, tracks);
  if (lists.size > 300) lists.delete(lists.keys().next().value);
  return id;
}

export const favKey = (type, item) => `${type}:${item.source}:${item.id}`;

// ---------------------------------------------------------------------------
// Favoriten
// ---------------------------------------------------------------------------

export const favs = { tracks: [], albums: [], playlists: [], keys: new Set() };

function setFavs(data) {
  favs.tracks = data.tracks ?? [];
  favs.albums = data.albums ?? [];
  favs.playlists = data.playlists ?? [];
  favs.keys = new Set([
    ...favs.tracks.map((t) => favKey('track', t)),
    ...favs.albums.map((a) => favKey('album', a)),
    ...favs.playlists.map((p) => favKey('playlist', p)),
  ]);
}

export async function loadFavorites() {
  try {
    setFavs(await api.favorites());
  } catch {}
}

export const isFav = (type, item) => favs.keys.has(favKey(type, item));

function slim(item) {
  // Nur die Felder speichern, die wir zum Anzeigen/Abspielen brauchen
  const { tracks, top, albums, ...rest } = item;
  return rest;
}

export async function toggleFavorite(type, item) {
  const key = favKey(type, item);
  const on = !favs.keys.has(key);
  on ? favs.keys.add(key) : favs.keys.delete(key);
  paintFav(key, on);
  try {
    const data = on ? await api.addFavorite(type, slim(item)) : await api.removeFavorite(type, item);
    setFavs(data);
    if (on) {
      const what = type === 'album' ? 'Album' : type === 'playlist' ? 'Playlist' : 'Song';
      const loads = type !== 'playlist' && (item.source === 'dz' || (item.source === 'sc' && type === 'track'));
      toast(loads ? `${what} gemerkt – wird in die Bibliothek geladen` : `${what} gemerkt`);
    }
  } catch (err) {
    on ? favs.keys.delete(key) : favs.keys.add(key);
    paintFav(key, !on);
    toast(`Fehler: ${err.message}`);
  }
  document.dispatchEvent(new CustomEvent('favorites'));
}

function paintFav(key, on) {
  for (const el of document.querySelectorAll(`[data-fav-key="${CSS.escape(key)}"]`)) {
    el.classList.toggle('on', on);
    el.innerHTML = on ? icons.heartFill : icons.heart;
    if (on) {
      el.classList.remove('pop');
      void el.offsetWidth;
      el.classList.add('pop');
    }
  }
}

// ---------------------------------------------------------------------------
// Bausteine
// ---------------------------------------------------------------------------

function favButton(type, item, cls = 'row-fav') {
  const key = favKey(type, item);
  items.set(key, item);
  const on = favs.keys.has(key);
  return `<button class="${cls} ${on ? 'on' : ''}" data-fav="${type}" data-fav-key="${esc(key)}" aria-label="Favorit">${on ? icons.heartFill : icons.heart}</button>`;
}

export function trackRows(tracks, { numbered = false, sub } = {}) {
  const listId = registerList(tracks);
  return tracks
    .map((t, i) => {
      const subline = sub ? sub(t) : [t.artist, t.album].filter(Boolean).join(' · ');
      return html`<div class="row ${numbered ? 'numbered' : ''}" data-list="${listId}" data-idx="${i}" data-track="${esc(`${t.source}:${t.id}`)}">
        ${numbered ? `<div class="row-num">${i + 1}</div>` : img(t.coverSmall ?? t.cover, 'row-art')}
        <div class="row-meta">
          <div class="row-title">${esc(t.title)}</div>
          <div class="row-sub">${t.source === 'sc' ? '<span class="badge-src">SC</span>' : ''}${t.explicit ? '<span class="badge-e">E</span>' : ''}${
            t.local && t.source !== 'jf' ? `<span class="local-dot" title="In deiner Bibliothek">${icons.laptop}</span>` : ''
          }<span>${esc(subline)}</span></div>
        </div>
        ${favButton('track', t)}
      </div>`;
    })
    .join('');
}

function albumCard(a) {
  const href = a.source === 'jf' ? `#/jf-album/${a.id}` : `#/album/${a.id}`;
  const sub = [a.artist, a.year].filter(Boolean).join(' · ');
  return html`<a class="card" href="${href}">${img(a.coverSmall ?? a.cover, 'card-art')}
    <div class="card-title">${esc(a.title)}</div><div class="card-sub">${esc(sub)}</div></a>`;
}

const playlistHref = (p) => (p.source === 'sc' ? `#/sc-playlist/${p.id}` : p.source === 'sp' ? `#/imported/${p.id}` : `#/playlist/${p.id}`);
const SOURCE_NAME = { dz: 'Deezer', sc: 'SoundCloud', sp: 'Spotify' };

function playlistCard(p) {
  const sub = [p.owner, p.trackCount ? `${p.trackCount} Titel` : null].filter(Boolean).join(' · ');
  return html`<a class="card" href="${playlistHref(p)}">${img(p.coverSmall ?? p.cover, 'card-art')}
    <div class="card-title">${esc(p.title)}</div><div class="card-sub">${esc(sub)}</div></a>`;
}

function artistCard(a) {
  return html`<a class="card round" href="#/artist/${a.id}">${img(a.pictureSmall ?? a.picture, 'card-art')}
    <div class="card-title">${esc(a.name)}</div></a>`;
}

function section(title, body, more = '') {
  return html`<section class="section"><div class="section-head"><h2>${esc(title)}</h2>${more}</div>${body}</section>`;
}

function skeleton(rows = 8) {
  return Array.from({ length: rows }, () => '<div class="skel-row"><div class="skel a"></div><div class="skel b"></div></div>').join('');
}

function errorBox(err) {
  return html`<div class="empty">${icons.note}<h3>Das hat nicht geklappt</h3><p>${esc(err.message)}</p></div>`;
}

function view(markup, cls = '') {
  const el = document.createElement('div');
  el.className = `view ${cls}`;
  el.append(toFragment(markup));
  return el;
}

const backButton = () => `<button class="back-btn" data-action="back" aria-label="Zurück">${icons.back}</button>`;

/** Markiert den laufenden Titel in allen sichtbaren Listen. */
export function markPlaying() {
  const t = player.current;
  const key = t ? `${t.source}:${t.id}` : '';
  document.body.classList.toggle('paused', !player.playing);
  for (const row of document.querySelectorAll('.row.playing')) {
    if (row.dataset.track !== key) {
      row.classList.remove('playing');
      row.querySelector('.eq')?.remove();
    }
  }
  if (!key) return;
  for (const row of document.querySelectorAll(`.row[data-track="${CSS.escape(key)}"]`)) {
    if (row.classList.contains('playing')) continue;
    row.classList.add('playing');
    row.querySelector('.row-sub')?.prepend(toFragment('<span class="eq"><i></i><i></i><i></i></span>'));
  }
}

// ---------------------------------------------------------------------------
// Suche (bleibt im Speicher, damit Eingabe und Scrollposition erhalten bleiben)
// ---------------------------------------------------------------------------

let searchEl;
const searchState = { q: '', filter: 'all', results: null, controller: null };

export function searchView() {
  if (searchEl) return { el: searchEl, keep: true };

  searchEl = view(html`
    <header class="page-head">
      <h1 class="large-title">Suchen</h1>
      <label class="searchbar">
        ${icons.search}
        <input type="search" placeholder="Suchen oder Link einfügen" enterkeyhint="search" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">
        <button class="search-clear hidden" type="button" aria-label="Leeren">${icons.close}</button>
      </label>
      <div class="segmented hidden">
        <button data-filter="all" class="on">Alle</button>
        <button data-filter="tracks">Songs</button>
        <button data-filter="albums">Alben</button>
        <button data-filter="artists">Künstler</button>
        <button data-filter="playlists">Playlists</button>
        <button data-filter="soundcloud">SoundCloud</button>
      </div>
    </header>
    <div class="search-body"></div>
  `);

  const input = searchEl.querySelector('input');
  const clear = searchEl.querySelector('.search-clear');
  const seg = searchEl.querySelector('.segmented');
  const body = searchEl.querySelector('.search-body');

  const run = debounce(async (q) => {
    searchState.controller?.abort();
    if (!q) {
      searchState.results = null;
      renderHome(body);
      return;
    }
    const controller = new AbortController();
    searchState.controller = controller;
    if (!searchState.results) body.innerHTML = skeleton();
    try {
      const results = await api.search(q, controller.signal);
      if (controller.signal.aborted) return;
      searchState.results = results;
      renderResults(body);
      api.prefetch([...results.tracks.slice(0, 6), ...(results.soundcloud?.tracks ?? []).slice(0, 1)]);
    } catch (err) {
      if (err.name !== 'AbortError') body.innerHTML = errorBox(err);
    }
  }, 280);

  input.addEventListener('input', () => {
    const q = input.value.trim();
    searchState.q = q;
    clear.classList.toggle('hidden', !input.value);
    const link = linkKind(q);
    seg.classList.toggle('hidden', !q || Boolean(link));
    if (link) {
      searchState.controller?.abort();
      body.innerHTML = importCard(q, link);
      return;
    }
    run(q);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') input.blur();
  });
  clear.addEventListener('click', (e) => {
    e.preventDefault();
    input.value = '';
    input.dispatchEvent(new Event('input'));
    input.focus();
  });
  seg.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-filter]');
    if (!b) return;
    setFilter(b.dataset.filter);
  });
  body.addEventListener('click', (e) => {
    const more = e.target.closest('[data-show]');
    if (more) {
      e.preventDefault();
      setFilter(more.dataset.show);
    }
  });

  function setFilter(filter) {
    searchState.filter = filter;
    for (const b of seg.querySelectorAll('button')) b.classList.toggle('on', b.dataset.filter === filter);
    renderResults(body);
    window.scrollTo({ top: 0 });
  }

  renderHome(body);
  return { el: searchEl };
}

function installHint() {
  const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  let dismissed = false;
  try {
    dismissed = localStorage.getItem('tonspur:hint') === '1';
  } catch {}
  if (standalone || !ios || dismissed) return '';
  return html`<div class="status-grid" style="margin-top:8px"><div class="status-item" data-action="dismiss-hint">
    <span class="dot ok"></span><span>Als App installieren: <b>Teilen</b> → <b>Zum Home-Bildschirm</b></span>
    <span class="detail">${icons.close.replace('<svg', '<svg width="14" height="14"')}</span></div></div>`;
}

async function renderHome(body) {
  body.innerHTML = installHint() + skeleton(6);
  try {
    const c = await api.charts();
    if (searchState.q) return;
    body.innerHTML =
      installHint() +
      section('Top Songs', `<div class="list">${trackRows(c.tracks.slice(0, 12))}</div>`) +
      section('Top Alben', `<div class="shelf">${c.albums.map(albumCard).join('')}</div>`) +
      section('Künstler', `<div class="shelf artists">${c.artists.map(artistCard).join('')}</div>`) +
      (c.playlists?.length ? section('Beliebte Playlists', `<div class="shelf">${c.playlists.map(playlistCard).join('')}</div>`) : '');
    markPlaying();
    api.prefetch(c.tracks.slice(0, 4));
  } catch (err) {
    body.innerHTML = errorBox(err);
  }
}

// Eingefügte Links (Spotify-Playlist/-Album, SoundCloud) werden importiert statt gesucht
function linkKind(q) {
  if (/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(?:embed\/)?(playlist|album)\/|spotify:(playlist|album):/.test(q)) return 'spotify';
  if (/(^|\/\/)(www\.|m\.|on\.)?soundcloud\.com\/\S+/.test(q)) return 'soundcloud';
  return null;
}

function importCard(url, kind) {
  const what = kind === 'spotify' ? 'Spotify-Link übernehmen' : 'SoundCloud-Link öffnen';
  const text =
    kind === 'spotify'
      ? 'Tonspur sucht jeden Titel der Playlist bei Deezer und legt sie in deiner Bibliothek ab.'
      : 'Song oder Playlist direkt von SoundCloud abspielen.';
  return html`<div class="empty">${icons.download}<h3>${what}</h3><p>${text}</p>
    <div class="actions" style="justify-content:center"><a class="btn" style="flex:0 0 auto;padding:0 22px" href="#/import?u=${encodeURIComponent(url)}">${kind === 'spotify' ? 'Übernehmen' : 'Öffnen'}</a></div></div>`;
}

function renderResults(body) {
  const r = searchState.results;
  if (!r) return;
  const { filter } = searchState;
  const playlists = r.playlists ?? [];
  const sc = r.soundcloud ?? { tracks: [], playlists: [] };
  const empty =
    !r.tracks.length && !r.albums.length && !r.artists.length && !playlists.length && !r.local.length && !sc.tracks.length && !sc.playlists.length;
  if (empty) {
    body.innerHTML = html`<div class="empty">${icons.search}<h3>Keine Treffer</h3><p>„${esc(searchState.q)}“ gibt es weder bei Deezer, SoundCloud noch auf dem Mac Mini.</p></div>`;
    return;
  }

  let out = '';
  if (filter === 'all') {
    if (r.tracks.length) {
      out += section(
        'Songs',
        `<div class="list">${trackRows(r.tracks.slice(0, 6))}</div>`,
        r.tracks.length > 6 ? '<a class="more" href="#" data-show="tracks">Alle</a>' : '',
      );
    }
    if (r.artists.length) out += section('Künstler', `<div class="shelf artists">${r.artists.map(artistCard).join('')}</div>`);
    if (r.albums.length) out += section('Alben', `<div class="shelf">${r.albums.map(albumCard).join('')}</div>`);
    if (playlists.length) out += section('Playlists', `<div class="shelf">${playlists.map(playlistCard).join('')}</div>`);
    if (sc.tracks.length) {
      out += section(
        'SoundCloud',
        `<div class="list">${trackRows(sc.tracks.slice(0, 5))}</div>`,
        '<a class="more" href="#" data-show="soundcloud">Alle</a>',
      );
    }
    if (r.local.length) out += section('Auf deinem Mac Mini', `<div class="list">${trackRows(r.local)}</div>`);
  } else if (filter === 'tracks') {
    out = `<div class="list" style="margin-top:8px">${trackRows(r.tracks)}</div>`;
  } else if (filter === 'albums') {
    out = `<div class="grid" style="margin-top:12px">${r.albums.map(albumCard).join('')}</div>`;
  } else if (filter === 'artists') {
    out = `<div class="grid" style="margin-top:12px">${r.artists.map(artistCard).join('')}</div>`;
  } else if (filter === 'playlists') {
    out = playlists.length
      ? `<div class="grid" style="margin-top:12px">${playlists.map(playlistCard).join('')}</div>`
      : html`<div class="empty">${icons.search}<h3>Keine Playlists</h3><p>Zu „${esc(searchState.q)}“ gibt es keine öffentlichen Playlists.</p></div>`;
  } else if (filter === 'soundcloud') {
    out = sc.tracks.length || sc.playlists.length
      ? (sc.tracks.length ? `<div class="list" style="margin-top:8px">${trackRows(sc.tracks)}</div>` : '') +
        (sc.playlists.length ? section('SoundCloud-Playlists', `<div class="shelf">${sc.playlists.map(playlistCard).join('')}</div>`) : '')
      : html`<div class="empty">${icons.search}<h3>Nichts auf SoundCloud</h3><p>${esc(sc.error ? `SoundCloud nicht erreichbar: ${sc.error}` : `Zu „${searchState.q}“ gibt es dort nichts.`)}</p></div>`;
  }
  body.innerHTML = out;
  markPlaying();
}

// ---------------------------------------------------------------------------
// Album
// ---------------------------------------------------------------------------

function albumMarkup(a, { downloadable }) {
  const total = a.tracks.reduce((s, t) => s + (t.duration || 0), 0);
  const listId = registerList(a.tracks);
  const meta = [a.recordType === 'single' ? 'Single' : a.recordType === 'ep' ? 'EP' : 'Album', a.year, `${a.tracks.length} Titel`, total ? fmtDuration(total) : null]
    .filter(Boolean)
    .join(' · ');
  const artistLink = a.artistId
    ? `<a class="hero-sub" href="#/artist/${a.artistId}">${esc(a.artist)}</a>`
    : `<div class="hero-sub">${esc(a.artist)}</div>`;

  return html`
    ${backButton()}
    <div class="hero">
      <div class="hero-glow">${img(a.coverSmall ?? a.cover, '')}</div>
      ${img(a.cover, 'hero-art', a.title)}
      <h1>${esc(a.title)}</h1>
      ${artistLink}
      <div class="hero-meta">${esc(meta)}</div>
    </div>
    <div class="actions">
      <button class="btn" data-play-list="${listId}">${icons.play} Abspielen</button>
      <button class="btn" data-shuffle-list="${listId}">${icons.shuffle} Zufall</button>
      ${favButton('album', a, 'btn fav')}
      ${downloadable ? `<button class="btn fav" data-download-album="${a.id}" aria-label="Album laden">${icons.download}</button>` : ''}
    </div>
    <div class="list">${trackRows(a.tracks, { numbered: true, sub: (t) => [t.artist !== a.artist ? t.artist : '', fmtTime(t.duration)].filter(Boolean).join(' · ') })}</div>
    ${a.label ? `<div class="footnote">${esc(a.label)}</div>` : ''}
  `;
}

export async function albumView(id) {
  const a = await api.album(id);
  api.prefetch(a.tracks.slice(0, 30));
  return { el: view(albumMarkup(a, { downloadable: true })) };
}

export async function playlistView(id, source = 'dz') {
  const p = source === 'sc' ? await api.scPlaylist(id) : source === 'sp' ? await api.imported(id) : await api.playlist(id);
  const listId = registerList(p.tracks);
  const total = p.tracks.reduce((sum, t) => sum + (t.duration || 0), 0);
  const kind = source === 'sp' ? `Spotify-${p.kind === 'album' ? 'Album' : 'Playlist'}` : source === 'sc' ? 'SoundCloud-Playlist' : 'Playlist';
  const meta = [kind, `${p.tracks.length} Titel`, total ? fmtDuration(total) : null].filter(Boolean).join(' · ');
  // Turbo: Deezer-Titel bekommen ihre Stream-Adresse vorab (billig), SoundCloud nur die ersten
  api.prefetch(p.tracks.slice(0, source === 'sc' ? 3 : 30));

  const missing = p.missing ?? [];
  // Jede Playlist (Spotify, Deezer, SoundCloud) kann als Jellyfin-Playlist mitlaufen
  const syncId = source === 'sp' ? p.id : `${source}-playlist-${p.id}`;
  const origin = SOURCE_NAME[source] ?? 'Original';
  const syncState = await api.syncStatus(syncId).catch(() => ({ enabled: false }));
  const syncBox = syncState
    ? html`<div class="sync-box ${syncState.enabled ? 'on' : ''}">
        <div class="sync-head">
          <div>
            <div class="sync-title">Jellyfin-Playlist</div>
            <div class="sync-sub">${esc(syncText(syncState))}</div>
          </div>
          <button class="btn small" data-sync-toggle="${esc(syncId)}" data-source="${source}" data-src-id="${esc(p.id)}" data-on="${syncState.enabled ? '1' : ''}">${syncState.enabled ? 'Sync beenden' : 'Synchronisieren'}</button>
        </div>
        ${
          syncState.enabled
            ? `<div class="sync-mode segmented">
                <button class="${syncState.mode !== 'keep' ? 'on' : ''}" data-sync-mode="mirror" data-id="${esc(syncId)}">Wie bei ${origin}</button>
                <button class="${syncState.mode === 'keep' ? 'on' : ''}" data-sync-mode="keep" data-id="${esc(syncId)}">Songs behalten</button>
              </div>
              <div class="sync-hint">${
                syncState.mode === 'keep'
                  ? `Neue Songs kommen dazu, bei ${origin} entfernte bleiben in Jellyfin (hinten angehängt).`
                  : `Exakte Kopie: bei ${origin} entfernte Songs fliegen auch in Jellyfin raus. Gut für Charts.`
              }</div>
              ${syncState.writeError && syncState.writeError.reason !== 'reconnect' ? `<p class="warn">Schreiben in Jellyfin fehlgeschlagen (${esc(syncState.writeError.op)}, ${syncState.writeError.attempts}/3${syncState.writeError.paused ? ', pausiert' : ''}): ${esc(syncState.writeError.message)}. „Jetzt abgleichen“ versucht es neu.</p>` : ''}
              ${syncState.writeError?.reason === 'reconnect' ? '<p class="warn">Name/Freigabe warten auf die Jellyfin-Verbindung (Status → Mit Jellyfin verbinden).</p>' : ''}
              ${syncState.waitingForScan ? '<div class="sync-hint">Jellyfin scannt gerade – der Abgleich folgt danach.</div>' : ''}
              <button class="btn small sync-run" data-sync-run="${esc(syncId)}">Jetzt abgleichen</button>
              ${syncState.coverLocked ? `<button class="btn small sync-run" data-cover-reset="${esc(syncId)}">Eigenes Cover zurücksetzen</button>` : ''}`
            : ''
        }
      </div>`
    : '';

  const importNote =
    source === 'sp'
      ? html`<div class="footnote">
          ${missing.length ? `${missing.length} von ${p.tracks.length + missing.length} Titeln gibt es bei Deezer nicht.` : 'Alle Titel bei Deezer gefunden.'}
          ${p.complete === false ? ' Spotify zeigt ohne Zugangsdaten nur die ersten ~100 Titel.' : ''}
          <div class="actions" style="padding-left:0;padding-right:0">
            ${p.link ? `<a class="btn small" href="#/import?u=${encodeURIComponent(p.link)}">Neu abgleichen</a>` : ''}
            <button class="btn small" data-remove-import="${esc(p.id)}">Entfernen</button>
          </div>
          ${missing.length ? `<details><summary>Nicht gefunden</summary>${missing.map((m) => `<div>${esc(m)}</div>`).join('')}</details>` : ''}
        </div>`
      : '';

  return {
    el: view(html`
      ${backButton()}
      <div class="hero">
        <div class="hero-glow">${img(p.coverSmall ?? p.cover, '')}</div>
        ${img(p.cover, 'hero-art', p.title)}
        <h1>${esc(p.title)}</h1>
        ${p.owner ? `<div class="hero-sub">${esc(p.owner)}</div>` : ''}
        <div class="hero-meta">${esc(meta)}</div>
      </div>
      <div class="actions">
        <button class="btn" data-play-list="${listId}">${icons.play} Abspielen</button>
        <button class="btn" data-shuffle-list="${listId}">${icons.shuffle} Zufall</button>
        ${source === 'sp' ? '' : favButton('playlist', { ...p, tracks: undefined }, 'btn fav')}
        ${syncState.enabled ? '' : `<button class="btn fav" data-download-playlist="${esc(p.id)}" data-source="${source}" data-count="${p.tracks.length}" aria-label="Playlist laden">${icons.download}</button>`}
      </div>
      ${syncBox}
      <div class="list">${trackRows(p.tracks)}</div>
      ${importNote}
    `),
  };
}

function syncText(s) {
  if (!s.enabled) {
    return 'Aus. Eingeschaltet lädt der Server alle Titel in die Bibliothek und hält die Playlist in Jellyfin (und damit in Finamp) aktuell.';
  }
  if (s.error) return `Fehler beim letzten Abgleich: ${s.error}`;
  if (!s.result) return 'Wird eingerichtet … die ersten Titel erscheinen, sobald sie geladen sind.';
  const { total, inLibrary, pending } = s.result;
  const when = s.lastBuild || s.lastRefresh;
  const removed = s.mode === 'keep' ? Math.max(0, total - (s.result.current ?? total)) : 0;
  return [
    `${inLibrary} von ${total} Titeln in Jellyfin`,
    removed ? `${removed} davon nicht mehr bei Spotify` : null,
    pending ? `${pending} werden noch geladen` : null,
    when ? `Stand ${new Date(when).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' })}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Spotify-/SoundCloud-Link übernehmen und zur passenden Seite weiterleiten. */
export async function importView(url) {
  const kind = linkKind(url);
  const el = view(html`
    ${backButton()}
    <div class="empty" style="padding-top:30vh"><div class="spinner" style="margin:0 auto 18px"></div>
      <h3>${kind === 'spotify' ? 'Spotify-Playlist wird übernommen' : 'SoundCloud-Link wird geöffnet'}</h3>
      <p>${kind === 'spotify' ? 'Jeder Titel wird bei Deezer gesucht – bei 100 Titeln dauert das etwa 15 Sekunden.' : ''}</p></div>
  `);
  api
    .importLink(url)
    .then((r) => {
      if (!location.hash.startsWith('#/import')) return;
      if (r.kind === 'import') {
        toast(`${r.found} Titel übernommen${r.missing ? `, ${r.missing} nicht gefunden` : ''}`);
        location.replace(`#/imported/${r.id}`);
      } else if (r.kind === 'playlist') {
        location.replace(`#/sc-playlist/${r.id}`);
      } else if (r.kind === 'track') {
        player.playList([r.track], 0);
        history.back();
      }
    })
    .catch((err) => {
      el.querySelector('.empty').outerHTML = errorBox(err);
    });
  return { el };
}

export async function jfAlbumView(id) {
  const a = await api.jfAlbum(id);
  return { el: view(albumMarkup(a, { downloadable: false })) };
}

// ---------------------------------------------------------------------------
// Künstler
// ---------------------------------------------------------------------------

export async function artistView(id) {
  const a = await api.artist(id);
  const albums = a.albums.filter((x) => x.recordType === 'album');
  const singles = a.albums.filter((x) => x.recordType !== 'album');
  const listId = registerList(a.top);
  api.prefetch(a.top.slice(0, 10));

  return {
    el: view(html`
      ${backButton()}
      <div class="artist-hero">${img(a.picture, '', a.name)}<h1>${esc(a.name)}</h1></div>
      <div class="actions">
        <button class="btn" data-play-list="${listId}">${icons.play} Abspielen</button>
        <button class="btn" data-shuffle-list="${listId}">${icons.shuffle} Zufall</button>
      </div>
      ${a.top.length ? section('Beliebte Titel', `<div class="list">${trackRows(a.top, { sub: (t) => t.album })}</div>`) : ''}
      ${albums.length ? section('Alben', `<div class="shelf">${albums.map(albumCard).join('')}</div>`) : ''}
      ${singles.length ? section('Singles & EPs', `<div class="shelf">${singles.map(albumCard).join('')}</div>`) : ''}
    `),
  };
}

// ---------------------------------------------------------------------------
// Bibliothek
// ---------------------------------------------------------------------------

const LIB_TABS = [
  ['songs', 'Songs'],
  ['albums', 'Alben'],
  ['playlists', 'Playlists'],
  ['spotify', 'Spotify'],
  ['collection', 'Sammlung'],
  ['artists', 'Künstler'],
  ['discover', 'Entdecken'],
  ['manage', 'Verwalten'],
  ['local', 'Mac Mini'],
  ['downloads', 'Downloads'],
  ['status', 'Status'],
];

export function libraryView(initialTab, message) {
  let tab = 'songs';
  try {
    tab = localStorage.getItem('tonspur:libtab') ?? 'songs';
  } catch {}
  if (initialTab && LIB_TABS.some(([k]) => k === initialTab)) tab = initialTab;
  if (!LIB_TABS.some(([k]) => k === tab)) tab = tab === 'shares' ? 'manage' : 'songs'; // alter Tab-Name gespeichert
  if (message) setTimeout(() => toast(message), 300);
  let timer;

  const el = view(html`
    <header class="page-head">
      <h1 class="large-title">Bibliothek <span class="app-version" data-app-version></span></h1>
      <div class="segmented">${LIB_TABS.map(([k, label]) => `<button data-tab="${k}">${label}</button>`).join('')}</div>
    </header>
    <div class="lib-body"></div>
  `);
  const body = el.querySelector('.lib-body');
  const seg = el.querySelector('.segmented');
  api.version().then((v) => {
    const tag = el.querySelector('[data-app-version]');
    if (tag) tag.textContent = `Version ${v.version}`;
  }, () => {});

  async function render() {
    clearInterval(timer);
    for (const b of seg.querySelectorAll('button')) b.classList.toggle('on', b.dataset.tab === tab);
    try {
      localStorage.setItem('tonspur:libtab', tab);
    } catch {}
    const current = tab;
    try {
      if (tab === 'songs') renderSongs();
      else if (tab === 'albums') renderAlbums();
      else if (tab === 'playlists') {
        body.innerHTML = skeleton(3);
        const [imported, synced] = await Promise.all([api.imports().catch(() => []), api.syncStatus().catch(() => [])]);
        if (current !== tab) return;
        const on = new Set(synced.filter((x) => x.enabled).map((x) => x.id));
        // Gesyncte Deezer-/SoundCloud-Playlists stehen nicht in den Importen
        const other = synced
          .filter((x) => x.enabled && (x.source === 'dz' || x.source === 'sc'))
          .map((x) => ({ id: x.srcId, source: x.source, title: x.title ?? 'Playlist', coverSmall: x.cover, owner: 'Jellyfin-Sync', trackCount: x.result?.current }));
        renderPlaylists([...other, ...imported.map((p) => (on.has(p.id) ? { ...p, owner: [p.owner, 'Jellyfin-Sync'].filter(Boolean).join(' · ') } : p))]);
        renderSuggestions().catch(() => {});
      }
      else if (tab === 'spotify') await renderSpotify();
      else if (tab === 'manage') await renderManage();
      else if (tab === 'artists') {
        await renderArtists();
        timer = setInterval(() => refreshArtists().catch(() => {}), 5000);
      }
      else if (tab === 'discover') await renderDiscover();
      else if (tab === 'collection') {
        await renderCollection();
        timer = setInterval(() => refreshCollection().catch(() => {}), 5000);
      }
      else if (tab === 'local') {
        body.innerHTML = skeleton(4);
        const albums = await api.libraryAlbums();
        if (current !== tab) return;
        body.innerHTML = albums.length
          ? section('Zuletzt hinzugefügt', `<div class="grid">${albums.map(albumCard).join('')}</div>`)
          : emptyState('Noch nichts auf dem Mac Mini', 'Songs, die du hörst oder likest, landen automatisch hier.');
      } else if (tab === 'downloads') {
        body.innerHTML = skeleton(4);
        await renderDownloads();
        timer = setInterval(() => {
          // Nicht neu zeichnen, während du etwas einstellst
          const a = document.activeElement;
          if (body.contains(a) && /^(INPUT|SELECT)$/.test(a.tagName)) return;
          renderDownloads().catch((err) => {
            if (tab === 'downloads' && !body.querySelector('.dl-stats')) body.innerHTML = errorBox(err);
          });
        }, 5000);
      } else if (tab === 'status') {
        body.innerHTML = skeleton(3);
        const h = await api.health();
        if (current !== tab) return;
        renderStatus(h);
        renderExtras().catch(() => {});
      }
    } catch (err) {
      if (current === tab) body.innerHTML = errorBox(err);
    }
  }

  const emptyState = (title, text) => html`<div class="empty">${icons.heart}<h3>${esc(title)}</h3><p>${esc(text)}</p></div>`;

  function renderSongs() {
    const tracks = favs.tracks;
    if (!tracks.length) {
      body.innerHTML = emptyState('Noch keine Lieblingssongs', 'Tippe auf das Herz bei einem Song. Er wird dann automatisch in voller Qualität auf den Mac Mini geladen.');
      return;
    }
    const listId = registerList(tracks);
    body.innerHTML = html`<div class="actions">
        <button class="btn" data-play-list="${listId}">${icons.play} Abspielen</button>
        <button class="btn" data-shuffle-list="${listId}">${icons.shuffle} Zufall</button>
      </div><div class="list">${trackRows(tracks)}</div>`;
    markPlaying();
  }

  function renderAlbums() {
    body.innerHTML = favs.albums.length
      ? `<div class="grid" style="margin-top:12px">${favs.albums.map(albumCard).join('')}</div>`
      : emptyState('Noch keine Alben', 'Tippe auf das Herz bei einem Album, um es komplett in die Bibliothek zu laden.');
  }

  // Früher nur als Songs geladene Playlists nachträglich als Jellyfin-Playlist anlegen
  async function renderSuggestions() {
    const list = await api.syncSuggestions();
    if (tab !== 'playlists' || !list.length) return;
    const box = document.createElement('div');
    box.className = 'panel';
    box.innerHTML = html`<div class="panel-head"><div><div class="panel-title">Schon geladen – als Playlist anlegen?</div>
        <div class="panel-sub">Diese Playlists hast du früher nur als Songs geladen. Angelegt erscheinen sie in Jellyfin und Finamp und bleiben aktuell.</div></div>
        ${list.length > 1 ? '<button class="btn small" data-sugg-all>Alle anlegen</button>' : ''}</div>
      <div class="sp-list">${list
        .map(
          (p) => html`<div class="sp-row" style="padding-left:0;padding-right:0">
            ${p.cover ? `<img src="${esc(p.cover)}" alt="" loading="lazy">` : `<div class="sp-ph">${icons.heart}</div>`}
            <div class="sp-meta"><div class="sp-title">${esc(p.title)}</div><div class="sp-sub">${esc([SOURCE_NAME[p.source], p.count ? `${p.count} Titel` : null].filter(Boolean).join(' · '))}</div></div>
            <button class="btn small" data-sugg="${esc(p.source)}:${esc(p.id)}">Anlegen</button>
          </div>`,
        )
        .join('')}</div>`;
    body.prepend(box);
  }

  function renderPlaylists(imported) {
    const seen = new Set();
    const all = [...imported, ...favs.playlists].filter((p) => !seen.has(p.id) && seen.add(p.id));
    body.innerHTML = all.length
      ? `<div class="grid" style="margin-top:12px">${all
          .map((p) => playlistCard({ ...p, owner: [...new Set([SOURCE_NAME[p.source], p.owner].filter(Boolean))].join(' · ') }))
          .join('')}</div>`
      : emptyState(
          'Noch keine Playlists',
          'Füge in der Suche einen Spotify-Playlist-Link ein oder tippe bei einer Deezer- oder SoundCloud-Playlist auf das Herz.',
        );
  }

  // --- Downloads: was wartet, was läuft, wie lange noch ---------------------------
  async function renderDownloads() {
    const o = await api.downloadOverview();
    if (tab !== 'downloads') return;
    const failedOpen = body.querySelector('.dl-failed')?.open;
    const fmtDate = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' });
    const daysLeft = o.premiumUntil ? Math.ceil((new Date(`${o.premiumUntil}T23:59:59`) - Date.now()) / 86400000) : null;
    // Reicht das Premium? Was in den verbleibenden Tagen noch geht
    let premiumNote = '';
    const free = Boolean(o.quality?.free);
    if (daysLeft !== null && o.queue && !free) {
      const capacity = Math.max(0, o.dailyLimit - o.doneToday) + Math.max(0, daysLeft - 1) * o.dailyLimit;
      premiumNote =
        daysLeft < 0
          ? '<p class="warn">Premium ist abgelaufen – geladen wird erst wieder in 320, wenn es erneuert ist.</p>'
          : capacity >= o.queue
            ? `<div class="panel-sub ok-text">Passt: bis zum Premium-Ende (${esc(fmtDate(o.premiumUntil))}) gehen noch ~${num(capacity)} Songs, ${num(o.queue)} warten.</div>`
            : `<p class="warn">Bis zum Premium-Ende (${esc(fmtDate(o.premiumUntil))}) schaffst du bei ${num(o.dailyLimit)}/Tag noch ~${num(capacity)} von ${num(o.queue)} Songs. Wichtiges mit „Vorziehen“ nach vorn holen – oder das Tageslimit erhöhen (mehr Risiko für dein Deezer-Konto).</p>`;
    }
    const stat = (label, value, sub = '') => html`<div class="dl-stat"><div class="dl-num">${value}</div><div class="dl-label">${label}</div>${sub ? `<div class="dl-sub">${sub}</div>` : ''}</div>`;
    const jobRow = (j) => html`<div class="row" ${j.status === 'failed' ? `data-retry="${j.type}:${j.id}"` : ''}>
        ${img(j.cover, 'row-art')}
        <div class="row-meta">
          <div class="row-title">${esc(j.title)}</div>
          <div class="row-sub"><span>${esc([j.artist, j.reason?.replace(/^Sammlung /, ''), j.error].filter(Boolean).join(' · '))}</span></div>
          ${j.status === 'downloading' ? `<div class="job-bar"><span style="width:${j.progress}%"></span></div>` : ''}
        </div>
        <span class="job-status ${j.status}">${{ queued: 'Wartet', downloading: 'Lädt', done: 'Fertig', failed: 'Erneut' }[j.status] ?? j.status}</span>
      </div>`;
    const prio = new Set(o.priority);
    body.innerHTML = html`<div class="panel">
        <div class="dl-stats">
          ${stat('warten noch', num(o.queue), o.queue ? `fertig ca. ${o.eta.days === 1 ? 'heute' : esc(fmtDate(o.eta.until))}` : 'nichts')}
          ${stat('laufen gerade', num(o.activeCount), 'bei Deemix')}
          ${stat('heute geladen', `${num(o.doneToday)} / ${num(o.dailyLimit)}`, `${num(o.today)} Versuche${o.retried ? ` · ${num(o.retried)} wiederholt` : ''}`)}
          ${stat('in der Bibliothek', o.library != null ? num(o.library) : '–', `${num(o.stats.done)} über Sammlung/Künstler`)}
        </div>
        ${o.paused ? '<p class="warn">Pausiert – unter Sammlung fortsetzen.</p>' : ''}
        ${o.artistsPending ? `<div class="panel-sub">Künstler werden zusammengestellt: ${num(o.artistsTotal - o.artistsPending)} von ${num(o.artistsTotal)} – die Warteschlange füllt sich dabei laufend.</div>` : ''}
        ${o.collectingCats ? `<div class="panel-sub">${num(o.collectingCats)} Sammlungs-Kategorien werden zusammengestellt …</div>` : ''}
        ${o.stalledMin ? `<p class="warn">Seit ${num(o.stalledMin)} Minuten kein Fortschritt bei Deemix – hängt es? Auf dem Server neu starten: <code>cd ~/tonspur && docker compose -f homeserver.compose.yml restart deemix</code>. Tonspur prüft danach selbst, was angekommen ist, und lädt den Rest neu.</p>` : ''}
        ${o.notice ? `<p class="warn">${esc(o.notice)}</p>` : ''}
        ${premiumNote}
        <div class="row-inline"><span class="dl-key">Premium bis</span><input type="date" data-premium-until value="${esc(o.premiumUntil ?? '')}"></div>
        <div class="row-inline"><span class="dl-key">Pro Tag</span><select data-dl-limit>${[500, 1000, 1500, 2000, 3000].map((n) => `<option value="${n}" ${n === o.dailyLimit ? 'selected' : ''}>${num(n)} Songs</option>`).join('')}</select>${free ? '<span class="muted">mit Premium</span>' : ''}</div>
        <div class="panel-sub">Qualität gerade: ${esc(o.quality?.name ?? '?')}${free ? '' : ' · Premium aktiv'}</div>
      </div>
      ${
        free
          ? html`<div class="panel free-mode">
        <div class="panel-title">Gratis-Modus</div>
        <div class="panel-sub">Kein Deezer Premium: Deemix lädt nur MP3 128. Tonspur lädt deshalb nur gezielt – Spotify-Sync, Suche und deine eigenen Listen (Wünsche, Künstler, Verlauf), höchstens so viele am Tag wie unten eingestellt. Die großen Sammlungs-Kategorien und der KI-Autopilot warten auf Premium. Alles unter 320 kbps findet später das Qualitäts-Upgrade (Status → Qualität) und ersetzt es – Playlists bleiben erhalten.</div>
        <div class="row-inline"><span class="dl-key">Pro Tag ohne Premium</span><select data-free-limit>${(o.freeLimits ?? [0, 100, 250, 500]).map((n) => `<option value="${n}" ${n === o.freeLimit ? 'selected' : ''}>${n ? `${num(n)} Songs` : 'nichts aus der Warteschlange'}</option>`).join('')}</select></div>
        <div class="panel-sub">Neues Premium? Datum oben eintragen oder hier tippen – beim nächsten Download lädt Tonspur wieder in 320 (sonst prüft es alle 6 Stunden selbst).</div>
        <div class="row-buttons"><button class="btn small" data-reprobe>Premium prüfen</button></div>
      </div>`
          : ''
      }
      ${
        o.groups.length
          ? html`<div class="col-group"><h2>Als Nächstes</h2></div>
            <div class="col-list">${o.groups
              .slice(0, 30)
              .map(
                (g, i) => html`<div class="art-row">
                  <div class="col-name"><div>${esc(g.name)}</div><div class="col-status">${esc([g.kind, `${num(g.count)} Songs`, prio.has(g.id) ? 'vorgezogen' : null].filter(Boolean).join(' · '))}</div></div>
                  ${i === 0 ? '<span class="muted">läuft</span>' : `<button class="chip" data-prioritize="${esc(g.id)}">Vorziehen</button>`}
                </div>`,
              )
              .join('')}${o.groups.length > 30 ? `<div class="panel-sub" style="padding:10px 14px">… und ${o.groups.length - 30} weitere Listen</div>` : ''}</div>`
          : ''
      }
      ${o.active.length ? html`<div class="col-group"><h2>Läuft gerade</h2></div><div class="list">${o.active.map(jobRow).join('')}</div>` : ''}
      ${
        o.failedCount
          ? html`<div class="col-group"><h2>${num(o.failedCount)} fehlgeschlagen</h2><button class="chip" data-retry-failed>Alle erneut</button></div>
            <details class="dl-failed"><summary>Anzeigen</summary><div class="list">${o.failed.map(jobRow).join('')}</div></details>`
          : ''
      }
      ${o.recent.length ? html`<div class="col-group"><h2>Zuletzt fertig</h2><button class="chip" data-action="clear-downloads">Liste leeren</button></div><div class="list">${o.recent.map(jobRow).join('')}</div>` : ''}
      ${!o.queue && !o.activeCount && !o.recent.length ? html`<div class="empty">${icons.download}<h3>Keine Downloads</h3><p>Sammlung, Künstler oder Playlists füllen die Warteschlange.</p></div>` : ''}`;
    if (failedOpen) body.querySelector('.dl-failed')?.setAttribute('open', '');
  }


  function renderStatus(h) {
    const row = (name, s, okText) => html`<div class="status-item"><span class="dot ${s.ok ? 'ok' : 'bad'}"></span><span>${name}</span>
      <span class="detail">${esc(s.ok ? okText : s.error ?? 'nicht erreichbar')}</span></div>`;
    body.innerHTML = html`<div class="version-line">Tonspur Version ${esc(h.version ?? '?')}</div>
    <div class="status-grid" style="margin-top:12px">
      ${row('Jellyfin', h.jellyfin, `${h.jellyfin.name ?? ''} ${h.jellyfin.version ?? ''}`.trim())}
      ${row('Deemix', h.deemix, [h.deemix.loggedIn ? 'eingeloggt' : 'erreichbar', h.deemix.quality?.name].filter(Boolean).join(' · '))}
      ${row('yt-dlp (Sofort-Stream)', h.ytdlp, h.ytdlp.version ?? '')}
      ${row('ffmpeg (SoundCloud)', h.ffmpeg ?? { ok: false }, h.ffmpeg?.version ?? '')}
      ${row('SoundCloud', h.soundcloud ?? { ok: false }, 'erreichbar')}
      ${row('Spotify-Import', h.spotify ?? { ok: false }, h.spotify?.mode ?? '')}
      ${row('Auto-Download beim Hören', { ok: h.autoDownloadOnPlay, error: 'aus' }, 'an')}
      ${row('Service Worker', { ok: Boolean(navigator.serviceWorker?.controller), error: isSecureContext ? 'lädt…' : 'braucht HTTPS' }, 'aktiv')}
    </div>
    ${h.deemix.quality?.reduced ? html`<p class="footnote">Dein Deezer-Konto darf kein ${h.deemix.quality.bitrate < 3 ? 'MP3 320 oder FLAC' : 'FLAC'} laden – Downloads kommen deshalb als ${esc(h.deemix.quality.name)}.</p>` : ''}
    ${h.ytdlp.lastError ? html`<p class="footnote">Letzter yt-dlp-Fehler (${esc(new Date(h.ytdlp.lastError.at).toLocaleTimeString('de-DE'))}, ${esc(h.ytdlp.lastError.track)}):<br>${esc(h.ytdlp.lastError.message)}</p>` : ''}
    <p class="footnote">Ohne yt-dlp spielt die Sofort-Wiedergabe nur 30-Sekunden-Vorschauen, bis der Song in Jellyfin liegt.</p>`;
  }

  // --- Spotify-Konto: Lieblingssongs und eigene Playlists -----------------------
  async function renderSpotify() {
    await renderSpotifyAccount();
    if (tab !== 'spotify') return;
    const box = document.createElement('div');
    box.className = 'panel';
    box.dataset.history = '';
    body.append(box);
    await renderHistory(box);
  }

  // Spotify-Datenexport: alles, was du je oft gehört hast
  async function renderHistory(box) {
    const h = await api.history().catch((err) => ({ error: err.message }));
    if (!box.isConnected) return;
    const year = (ts) => (ts ? ts.slice(0, 4) : '?');
    const upload = html`<label class="btn small upload">ZIP von Spotify hochladen<input type="file" accept=".zip,.json,application/zip,application/json" multiple data-history-file hidden></label>`;
    if (h.error) {
      box.innerHTML = `<p class="warn">${esc(h.error)}</p>`;
      return;
    }
    if (!h.loaded) {
      box.innerHTML = html`<div class="panel-title">Deine Spotify-Hörhistorie</div>
        <div class="panel-sub">Damit nichts fehlt, was du je gern gehört hast: Spotify gibt dir auf Anfrage jede Wiedergabe seit Kontoerstellung heraus. Tonspur legt daraus „Meistgehört (Spotify)“ und „Wiederentdecken (Spotify)“ an und lädt alles.</div>
        <ol class="steps">
          <li>Auf <b>spotify.com/account/privacy</b> unten „<b>Erweiterter Streamingverlauf</b>“ anhaken und anfordern (nicht „Kontodaten“).</li>
          <li>Spotify schickt die ZIP per Mail – das dauert bis zu 30 Tage.</li>
          <li>Die ZIP hier hochladen (ungeöffnet; entpackte JSON-Dateien gehen auch).</li>
        </ol>
        <a class="btn small" href="https://www.spotify.com/de/account/privacy/" target="_blank" rel="noopener">Bei Spotify anfordern</a> ${upload}`;
      return;
    }
    const j = h.job;
    const running = j?.running;
    box.innerHTML = html`<div class="panel-title">Deine Spotify-Hörhistorie</div>
      <div class="panel-sub">${num(h.streams)} Wiedergaben von ${year(h.from)} bis ${year(h.to)} · ${num(h.songs)} verschiedene Songs (ab 30 Sekunden gezählt)</div>
      <details><summary>Deine Top 15</summary>${h.top.map((t, i) => `<div>${i + 1}. ${esc(t.artist)} – ${esc(t.title)} <span class="muted">${num(t.plays)}×</span></div>`).join('')}</details>
      ${
        running
          ? `<div class="panel-sub">Abgleich mit Deezer: ${num(j.done)} von ${num(j.total)} (${num(j.found)} gefunden) …</div>`
          : html`<div class="row-inline">Alles ab
              <select data-history-min>${h.thresholds.map((t) => `<option value="${t.min}" ${t.min === (h.applied?.minPlays ?? 5) ? 'selected' : ''}>${t.min}× gehört – ${num(t.count)} Songs</option>`).join('')}</select></div>
            <div class="row-buttons"><button class="btn small primary-red" data-history-apply>${h.applied ? 'Erneut übernehmen' : 'Übernehmen'}</button> ${upload}</div>`
      }
      ${j?.error ? `<p class="warn">${esc(j.error)}</p>` : ''}
      ${h.applied ? `<div class="panel-sub">Übernommen (ab ${h.applied.minPlays}×): ${num(h.applied.found)} über Deezer, ${num(h.applied.youtube)} über YouTube, ${num(h.applied.rediscover)} zum Wiederentdecken. Geladen wird vor der Sammlung, in MP3 320.</div>` : ''}`;
    if (running) setTimeout(() => box.isConnected && renderHistory(box), 3000);
  }

  async function renderSpotifyAccount() {
    body.innerHTML = skeleton(3);
    const acc = await api.spotifyAccount();
    if (tab !== 'spotify') return;
    const redirect = `${location.origin}/api/spotify/callback`;
    const secure = location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname);
    const setup = html`<ol class="steps">
        <li>Auf <b>developer.spotify.com</b> → Dashboard → „Create app“ (mit deinem Premium-Konto).</li>
        <li>Als Redirect URI genau diese Adresse eintragen:<code class="copy" data-copy="${esc(redirect)}">${esc(redirect)}</code></li>
        <li>Bei „Which API/SDKs“ <b>Web API</b> ankreuzen, speichern.</li>
        <li>Client ID und Client Secret in die <code>.env</code> (SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET), Tonspur neu starten.</li>
      </ol>
      ${secure ? '' : '<p class="warn">Spotify akzeptiert nur HTTPS-Adressen. Öffne Tonspur über die Tailscale-Adresse (https://…ts.net), dann stimmt die Redirect URI.</p>'}`;

    if (!acc.credentials) {
      body.innerHTML = html`<div class="panel"><div class="panel-title">Spotify verbinden</div>
        <p>Damit kommen deine <b>Lieblingssongs</b> und deine <b>eigenen Playlists</b> komplett (ohne 100-Titel-Grenze) nach Jellyfin. Fremde Playlists und Charts laufen wie bisher.</p>
        ${setup}</div>`;
      return;
    }
    if (!acc.connected) {
      body.innerHTML = html`<div class="panel"><div class="panel-title">Spotify verbinden</div>
        <p>Die Spotify-App ist eingetragen. Jetzt mit deinem Konto anmelden – am besten im normalen Browser (Safari/Mac), nicht in der Home-Bildschirm-App.</p>
        <a class="btn primary" href="/api/spotify/login?redirect=${encodeURIComponent(redirect)}">Spotify verbinden</a>
        ${acc.error ? `<p class="warn">${esc(acc.error)}</p>` : ''}
        <details><summary>Redirect URI prüfen</summary>${setup}</details></div>`;
      return;
    }

    let playlists = [];
    let listError = null;
    try {
      playlists = await api.spotifyPlaylists();
    } catch (err) {
      listError = err.message;
    }
    const synced = await api.syncStatus().catch(() => []);
    if (tab !== 'spotify') return;
    const likedSync = synced.find((s) => s.id === 'sp-liked-me');
    const btn = (p, on) =>
      on
        ? `<a class="btn small on" href="#/imported/${esc(p.id)}">Sync an</a>`
        : `<button class="btn small" data-sp-sync="${esc(p.link)}">Synchronisieren</button>`;
    const rowFor = (p) => html`<div class="sp-row">
        ${p.cover ? `<img src="${esc(p.cover)}" alt="" loading="lazy">` : `<div class="sp-ph">${icons.heart}</div>`}
        <a class="sp-meta" href="${p.imported ? `#/imported/${esc(p.id)}` : `#/import?u=${encodeURIComponent(p.link)}`}">
          <div class="sp-title">${esc(p.title)}</div>
          <div class="sp-sub">${esc([p.trackCount != null ? `${p.trackCount} Titel` : null, p.own ? null : `von ${p.owner} · max. ~100 Titel`].filter(Boolean).join(' · '))}</div>
        </a>
        ${btn(p, p.sync)}
      </div>`;
    body.innerHTML = html`<div class="panel">
        <div class="panel-head"><div><div class="panel-title">Verbunden als ${esc(acc.user?.name ?? '?')}</div>
          <div class="panel-sub">Lieblingssongs und eigene Playlists kommen komplett. Spotify verlangt dafür Premium beim App-Besitzer – läuft es aus, bleiben die Playlists auf dem letzten Stand.</div></div>
          <button class="btn small" data-sp-logout>Trennen</button></div>
        ${acc.error ? `<p class="warn">${esc(acc.error)}</p>` : ''}
      </div>
      <div class="sp-list">
        ${rowFor({ id: 'sp-liked-me', link: 'https://open.spotify.com/collection/tracks', title: 'Lieblingssongs', own: true, trackCount: likedSync?.result?.current ?? null, imported: Boolean(likedSync?.result), sync: likedSync?.enabled })}
        ${listError ? `<p class="warn">${esc(listError)}</p>` : playlists.map(rowFor).join('')}
      </div>
      <p class="footnote">„Synchronisieren“ legt die Playlist in Jellyfin an und lädt alle Songs. Ob alte Songs drin bleiben, stellst du auf der Playlist-Seite ein. Große Listen (Lieblingssongs) brauchen beim ersten Mal etwas.</p>`;
  }

  // --- Künstler: Top-Songs und Radio per Name -----------------------------------
  const artistLine = (a) => {
    if (a.status === 'error') return `Fehler: ${a.error}`;
    if (a.status !== 'ready') return 'wird zusammengestellt …';
    const parts = [`Top ${num(a.inLibrary)}/${num(a.count)}`];
    if (a.radio) parts.push(`Radio ${num(a.radioInLibrary)}/${num(a.radioCount ?? 0)}`);
    if (a.asked && norm(a.asked) !== norm(a.name)) parts.push(`gesucht: „${a.asked}“`);
    return parts.join(' · ');
  };
  const norm = (x) => String(x ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

  const artistSummary = (st) => {
    const total = st.artists.reduce((n, a) => n + (a.count ?? a.top) + (a.radio ? a.radioCount ?? 100 : 0), 0);
    return `${st.queued ? `${num(st.queued)} Songs warten noch` : 'Nichts mehr in der Warteschlange'} · zusammen ~${num(total)} Songs (Doppelte nur einmal) · Fortschritt unter Downloads`;
  };

  async function renderArtists() {
    body.innerHTML = skeleton(3);
    const st = await api.artists();
    if (tab !== 'artists') return;
    body.innerHTML = html`<div class="panel">
        <div class="panel-title">Lieblingskünstler</div>
        <div class="panel-sub">Namen einfügen, einer pro Zeile. Tonspur lädt ihre Top-Songs von Deezer (Playlist „Top: Name“) und auf Wunsch ein Radio mit ähnlichen Songs und Künstlern („Radio: Name“). Geladen wird vor der Sammlung, in MP3 320.</div>
        <textarea data-artist-names rows="6" placeholder="Cro&#10;Pashanim&#10;Kanye West&#10;Ski Aggu"></textarea>
        <div class="row-inline">Top
          <select data-artist-top>${st.sizes.map((n) => `<option value="${n}" ${n === 50 ? 'selected' : ''}>${n} Songs</option>`).join('')}</select>
          <label class="check"><input type="checkbox" data-artist-radio checked> Radio-Playlist</label></div>
        <div class="row-buttons"><button class="btn small primary-red" data-artist-add>Hinzufügen</button></div>
        <div data-artist-result></div>
      </div>
      ${
        st.artists.length
          ? html`<div class="col-group"><h2>${num(st.artists.length)} Künstler</h2>
              <span class="chip-group">${st.artists.some((a) => a.radio) ? '<button class="chip" data-radio-off-all>Radio überall aus</button>' : ''}
              <button class="chip" data-artist-refresh="all" title="Top-Songs und Radio neu zusammenstellen">alle ↻</button></span></div>
            <div class="panel-sub" style="margin: 0 var(--gutter) 8px" data-artist-summary>${esc(artistSummary(st))}</div>
            <div class="col-list">${st.artists
              .map(
                (a) => html`<div class="art-row">
                  ${a.picture ? `<img src="${esc(a.picture)}" alt="" loading="lazy">` : `<div class="sp-ph">${icons.heart}</div>`}
                  <div class="col-name"><div>${esc(a.name)}</div><div class="col-status" data-artist-status="${esc(a.id)}">${esc(artistLine(a))}</div></div>
                  <select data-artist-size="${esc(a.id)}" aria-label="Anzahl Top-Songs">${st.sizes.map((n) => `<option value="${n}" ${n === a.top ? 'selected' : ''}>${n}</option>`).join('')}</select>
                  <button class="chip ${a.radio ? 'on' : ''}" data-artist-radio-toggle="${esc(a.id)}" title="Radio-Playlist">Radio</button>
                  <button class="col-refresh" data-artist-remove="${esc(a.id)}" aria-label="${esc(a.name)} entfernen" title="Entfernen">×</button>
                </div>`,
              )
              .join('')}</div>`
          : ''
      }`;
    body.artistState = st;
    if (st.artists.length) renderArtistSuggestions().catch(() => {});
  }

  // Vorschläge: ähnliche Künstler, die bei mehreren deiner Favoriten auftauchen
  async function renderArtistSuggestions() {
    const box = document.createElement('div');
    box.className = 'panel';
    box.innerHTML = '<div class="panel-title">Vorschläge</div><div class="panel-sub">Suche ähnliche Künstler bei Deezer …</div>';
    body.append(box);
    const list = await api.artistSuggestions();
    if (!box.isConnected) return;
    if (!list.length) {
      box.remove();
      return;
    }
    box.innerHTML = html`<div class="panel-title">Vorschläge für dich</div>
      <div class="panel-sub">Künstler, die Deezer bei deinen Favoriten als ähnlich führt – je öfter, desto weiter oben. Vorausgewählt: alle, die zu mindestens zwei deiner Künstler passen.</div>
      ${selAll('data-sugg-artist')}
      <div class="sugg-list">${list
        .map(
          (a) => html`<label class="sugg-row">
            <input type="checkbox" data-sugg-artist="${esc(a.id)}" ${a.because.length >= 2 ? 'checked' : ''}>
            ${a.picture ? `<img src="${esc(a.picture)}" alt="" loading="lazy">` : ''}
            <span class="col-name"><span>${esc(a.name)}</span><span class="col-status">ähnlich wie ${esc(a.because.slice(0, 3).join(', '))}${a.because.length > 3 ? ` +${a.because.length - 3}` : ''}</span></span>
          </label>`,
        )
        .join('')}</div>
      <div class="row-inline">Top
        <select data-sugg-top>${[10, 25, 50].map((n) => `<option value="${n}" ${n === 25 ? 'selected' : ''}>${n} Songs</option>`).join('')}</select>
        <label class="check"><input type="checkbox" data-sugg-radio> Radio</label></div>
      <div class="row-buttons"><button class="btn small primary-red" data-sugg-add>Ausgewählte hinzufügen</button></div>`;
    box.suggestions = list;
  }

  async function refreshArtists() {
    if (tab !== 'artists') return;
    const st = await api.artists();
    for (const a of st.artists) {
      const el = body.querySelector(`[data-artist-status="${CSS.escape(a.id)}"]`);
      if (el) el.textContent = artistLine(a);
    }
    const sum = body.querySelector('[data-artist-summary]');
    if (sum) sum.textContent = artistSummary(st);
    // Neue Künstler (z. B. gerade hinzugefügt) → einmal komplett neu zeichnen
    if (st.artists.length !== (body.artistState?.artists.length ?? 0)) renderArtists();
  }

  // Ordner in Manet: Jellyfin-Sammlungen je Gruppe
  function foldersPanel(fo) {
    if (!fo) return '';
    const t = (ms) => new Date(ms).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    const mood = fo.mode !== 'source';
    return html`<div class="panel" data-folders>
      <div class="panel-head"><div><div class="panel-title">Ordner in Manet</div>
        <div class="panel-sub">Tonspur legt in Jellyfin Sammlungen an und sortiert die Playlists hinein – in Manet unter Bibliothek → Sammlungen. ${mood ? 'Wie bei Spotify nach Stimmung, Richtung, Sprache und Jahrzehnt; eine Playlist kann in mehreren Ordnern stecken. Tonspurs eigene Kategorien sind fest zugeordnet, den Rest ordnet die KI ein – ändern kannst du jede Playlist unten in der Liste.' : 'Nach Herkunft: Stimmungen, Genres, Künstler, Importiert, Eigene Playlists …'} Neue Playlists kommen automatisch dazu, die Playlists selbst bleiben unverändert. Sammlungen sehen alle Jellyfin-Nutzer, darin aber nur die Playlists, die für sie freigegeben sind.</div></div>
        <label class="switch"><input type="checkbox" data-folders-toggle ${fo.enabled ? 'checked' : ''}><span></span></label></div>
      ${fo.enabled ? `<div class="row-inline">Ordner nach <select data-folders-mode><option value="mood" ${mood ? 'selected' : ''}>Stimmung, Richtung, Sprache</option><option value="source" ${mood ? '' : 'selected'}>Herkunft</option></select></div>` : ''}
      ${fo.enabled && mood && !fo.ai ? '<p class="warn">Ohne OpenRouter-Schlüssel ordnet Tonspur nur seine eigenen Kategorien, Künstler und Radios ein – alles andere landet in „Weitere“, bis du es unten selbst zuordnest.</p>' : ''}
      ${fo.enabled && mood && fo.aiError ? `<p class="warn">KI-Einordnung: ${esc(fo.aiError)} – betroffene Playlists stehen vorerst in „Weitere“.</p>` : ''}
      ${fo.running ? '<p class="muted">Sortiere ein … läuft im Hintergrund, du kannst die Seite verlassen.</p>' : fo.lastError ? `<p class="warn">${esc(fo.lastError)}</p>` : ''}
      ${fo.enabled && fo.groups.length ? `<div class="chip-group">${fo.groups.map((g) => `<span class="chip">${esc(g.name)} · ${g.count}</span>`).join('')}</div>` : ''}
      ${fo.enabled ? `<div class="row-buttons"><button class="btn small" data-folders-run ${fo.running ? 'disabled' : ''}>${fo.running ? 'Sortiere ein …' : 'Jetzt einsortieren'}</button>${mood && fo.ai ? `<button class="btn small" data-folders-reclassify ${fo.running ? 'disabled' : ''}>Neu einordnen (KI)</button>` : ''}${fo.lastRun ? `<span class="muted">zuletzt ${esc(t(fo.lastRun))}</span>` : ''}</div>` : ''}
    </div>`;
  }

  // Ordner einer Playlist (nur bei Einteilung nach Stimmung): anzeigen und per Chips ändern
  let folderEdit = null;
  function folderLine(p) {
    const fo = body.manageState?.folders;
    if (!fo?.enabled || fo.mode === 'source' || !p.jellyfinId) return '';
    const tags = fo.assign?.[p.jellyfinId] ?? [];
    const own = fo.manual?.includes(p.jellyfinId);
    const open = folderEdit === p.jellyfinId;
    return html`<div class="mg-folders"><span class="panel-sub">Ordner: ${esc(tags.join(', ') || 'noch nicht eingeordnet')}${own ? ' · eigene Wahl' : ''}</span>
        <button class="linkish" data-folder-edit="${esc(p.jellyfinId)}">${open ? 'fertig' : 'ändern'}</button></div>
      ${open ? html`<div class="share-chips">${fo.taxonomy.map((x) => `<button class="chip ${tags.includes(x.name) ? 'on' : ''}" data-folder-tag="${esc(x.name)}" data-id="${esc(p.jellyfinId)}" title="${esc(x.axis)}">${esc(x.name)}</button>`).join('')}
        ${own ? `<button class="chip" data-folder-auto="${esc(p.jellyfinId)}">Automatisch ↺</button>` : ''}</div>` : ''}`;
  }

  // Läuft das Einsortieren im Hintergrund weiter: nur das Panel alle 5 s auffrischen
  let foldersPoll = null;
  function watchFolders(fo) {
    clearTimeout(foldersPoll);
    if (!fo?.running) return;
    foldersPoll = setTimeout(async () => {
      const el = document.querySelector('[data-folders]');
      if (!el) return;
      const next = await api.folders().catch(() => null);
      if (!next) return watchFolders(fo);
      el.outerHTML = foldersPanel(next);
      if (body.manageState) body.manageState.folders = next;
      if (!next.running) toast(next.lastError ? `Ordner: ${next.lastError}` : `${next.groups.length} Sammlungen aktuell`);
      watchFolders(next);
    }, 5000);
  }

  // --- Entdecken: Geschmacks-Finder (KI) und Diskografie-Lücken ----------------------
  const RATE = [
    [1, '👍', 'Gefällt mir'],
    [0, '–', 'Egal'],
    [-1, '👎', 'Gefällt mir nicht'],
  ];

  function discRound(r, open) {
    // Reinhören löst keinen automatischen Download aus – geladen wird nur, was dir gefällt
    const tracks = r.tracks.map((t) => ({ ...t, noAutoDownload: true }));
    const listId = registerList(tracks);
    const rated = r.tracks.filter((t) => t.rating !== null && t.rating !== undefined).length;
    const rows = tracks
      .map(
        (t, i) => html`<div class="disc-row">
          <div class="row" data-list="${listId}" data-idx="${i}" data-track="${esc(`dz:${t.id}`)}">
            ${img(t.coverSmall ?? t.cover, 'row-art')}
            <div class="row-meta"><div class="row-title">${esc(t.title)}</div>
              <div class="row-sub"><span>${esc(t.artist)}${t.why ? ` · ${esc(t.why)}` : ''}</span></div></div>
          </div>
          <div class="disc-rate">${RATE.map(([v, sym, label]) => `<button class="chip ${t.rating === v ? 'on' : ''}" data-rate="${esc(t.id)}" data-value="${v}" title="${label}" aria-label="${label}">${sym}</button>`).join('')}</div>
        </div>`,
      )
      .join('');
    const head = `Runde ${r.no} · ${rated}/${r.tracks.length} bewertet`;
    return open ? `<div class="panel-sub">${esc(head)} – antippen zum Reinhören (volle Länge, lädt nichts herunter)</div>${rows}` : `<details><summary>${esc(head)}</summary>${rows}</details>`;
  }

  function autoPanel(st) {
    const a = st.auto;
    if (!a) return '';
    const t = (ms) => new Date(ms).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    const open = a.presets.filter((p) => !p.done && !p.skipped).length;
    const skipped = a.presets.filter((p) => p.skipped).length;
    const pct = Math.min(100, Math.round((a.added / a.target) * 100));
    return html`<div class="panel" data-disc-auto>
      <div class="panel-head"><div><div class="panel-title">Autopilot</div>
        <div class="panel-sub">Lädt selbstständig nach, bis das Ziel erreicht ist: die ${a.presets.length} Vorlagen-Playlists („KI: …“) und – sobald weniger als ${num(a.low)} Songs in der Warteschlange stehen, im Wechsel – je Runde ${'~'}40 Künstler, die zu deiner Bibliothek passen, mit ihren Top-Songs (Liste „KI-Nachschub“, ohne eigene Playlist). Kein Künstler kommt zweimal. Kosten: wenige Cent pro Runde.</div></div>
        <label class="switch"><input type="checkbox" data-auto-toggle ${a.enabled ? 'checked' : ''} ${st.ai.configured ? '' : 'disabled'}><span></span></label></div>
      <div class="row-inline">Ziel <select data-auto-target>${[2000, 4000, 6000, 10000].map((n) => `<option value="${n}" ${n === a.target ? 'selected' : ''}>${num(n)} Songs</option>`).join('')}</select>
        <span class="muted">${num(a.added)} nachgeladen (${pct} %) · ${num(a.queue)} in der Warteschlange</span></div>
      <div class="chip-group" style="justify-content:flex-start">${a.presets.map((p) => `<span class="chip ${p.done ? 'on' : ''}" title="${p.done ? 'erledigt' : p.skipped ? 'übersprungen (KI-Fehler)' : 'offen'}"${p.skipped ? ' style="opacity:.45;text-decoration:line-through"' : ''}>${esc(p.title)}</span>`).join('')}</div>
      <div class="panel-sub">${open ? `${open} Vorlagen offen` : 'Alle Vorlagen erledigt'}${skipped ? ` · ${skipped} übersprungen` : ''}${a.lastAt ? ` · zuletzt ${esc(t(a.lastAt))}` : ''}${a.running ? ' · arbeitet gerade …' : ''}</div>
      ${a.free ? '<p class="warn">Gratis-Modus (kein Premium): der Autopilot pausiert, bis Deemix wieder in 320 lädt.</p>' : ''}
      ${a.lastError ? `<p class="warn">${esc(a.lastError)}</p>` : ''}
      ${a.log?.length ? `<details><summary>Verlauf</summary>${a.log.map((l) => `<div><span class="muted">${esc(t(l.at))}</span> ${esc(l.text)}</div>`).join('')}</details>` : ''}
      <div class="row-buttons"><button class="btn small" data-auto-run ${st.busy || a.running || !st.ai.configured ? 'disabled' : ''}>Jetzt eine Runde</button></div>
    </div>`;
  }

  /** "alle auswählen / keine" für eine Liste von Checkboxen (Attributname) */
  const selAll = (attr) => `<div class="chip-group sel-all"><button class="chip" data-check-all="${attr}">alle auswählen</button><button class="chip" data-check-none="${attr}">keine</button></div>`;

  function discPicks(st) {
    const p = st.picks;
    if (!p) return '';
    const accepted = new Set(st.acceptedAlbums);
    const albums = p.albums
      .map((a) => {
        const done = accepted.has(String(a.id));
        const note = done ? 'übernommen' : a.have ? 'schon in der Bibliothek' : `${a.trackCount ?? '?'} Songs${a.year ? ` · ${a.year}` : ''}`;
        return html`<label class="sugg-row"><input type="checkbox" data-pick-album="${esc(a.id)}" ${!a.have && !done ? 'checked' : ''} ${done ? 'disabled' : ''}>
          ${a.coverSmall ? `<img class="sq" src="${esc(a.coverSmall)}" alt="" loading="lazy">` : ''}
          <span class="col-name"><span>${esc(a.artist)} – ${esc(a.title)}</span><span class="col-status">${esc(note)}${a.why ? ` · ${esc(a.why)}` : ''}</span></span></label>`;
      })
      .join('');
    const arts = p.artists
      .map(
        (a) => html`<label class="sugg-row"><input type="checkbox" data-pick-artist="${esc(a.id)}" ${a.known ? 'disabled' : ''}>
          ${a.pictureSmall ? `<img src="${esc(a.pictureSmall)}" alt="" loading="lazy">` : ''}
          <span class="col-name"><span>${esc(a.name)}</span><span class="col-status">${a.known ? 'schon in deiner Künstlerliste' : a.libSongs ? `${a.libSongs} Songs schon da` : 'neu'}${a.why ? ` · ${esc(a.why)}` : ''}</span></span></label>`,
      )
      .join('');
    return html`<div class="panel">
      <div class="panel-title">Dein Profil</div>
      <div class="panel-sub disc-profile">${esc(st.profile?.text ?? '')}</div>
      <div class="col-group" style="margin:12px 0 0"><h2>${p.albums.length} Alben</h2></div>
      ${selAll('data-pick-album')}
      <div class="sugg-list">${albums || '<div class="panel-sub">Keine Alben bei Deezer gefunden.</div>'}</div>
      <div class="col-group" style="margin:12px 0 0"><h2>${p.artists.length} Künstler</h2></div>
      <div class="panel-sub">Ausgewählte kommen in deine Künstlerliste (Top-Songs, ohne Radio).</div>
      ${selAll('data-pick-artist')}
      <div class="sugg-list">${arts}</div>
      <div class="row-inline">Top <select data-pick-top>${[10, 25, 50].map((n) => `<option value="${n}" ${n === 25 ? 'selected' : ''}>${n} Songs</option>`).join('')}</select></div>
      <div class="row-buttons"><button class="btn small primary-red" data-pick-accept>Ausgewählte laden</button></div>
    </div>`;
  }

  async function renderDiscover() {
    body.innerHTML = skeleton(3);
    const st = await api.discover();
    if (tab !== 'discover') return;
    const busyText = { round: 'KI stellt die nächste Runde zusammen …', picks: 'KI schreibt dein Profil und sucht Alben …', wish: 'KI baut deine Playlist …', auto: 'Autopilot sucht passende Künstler …' }[st.busy];
    const ai = st.ai.configured
      ? ''
      : '<p class="warn">Für den Geschmacks-Finder fehlt der OpenRouter-Schlüssel: <code>OPENROUTER_API_KEY=…</code> in die .env auf dem Server, dann Tonspur neu starten. Die Diskografie-Lücken unten gehen auch ohne.</p>';
    const [current, ...older] = st.rounds;
    body.innerHTML = html`${autoPanel(st)}<div class="panel">
        <div class="panel-title">Geschmacks-Finder</div>
        <div class="panel-sub">Die KI spielt dir Runden mit je 10 bewusst unterschiedlichen Songs vor. Du hörst rein und bewertest – jede Runde lernt aus allen Bewertungen. Was dir gefällt, landet in der Playlist „Gefällt mir (Finder)“ und wird geladen. Nach ein paar Runden: Profil und Album-Vorschläge.</div>
        ${ai}
        <textarea data-disc-note rows="2" placeholder="Optional: was du magst oder gar nicht magst – z. B. „Deutschrap ja, Schlager nein, abends gern ruhig mit Oud“">${esc(st.note)}</textarea>
        <div class="panel-sub">${st.counts.rated} bewertet · ${st.counts.liked} gefallen · ${st.counts.disliked} nicht${st.queued ? ` · ${num(st.queued)} Songs aus dem Finder in der Warteschlange` : ''}${st.ai.usage?.cost ? ` · KI-Kosten bisher $${st.ai.usage.cost.toFixed(2)}` : ''}</div>
        <div class="row-buttons">
          <button class="btn small primary-red" data-disc-round ${st.busy || !st.ai.configured ? 'disabled' : ''}>${st.rounds.length ? 'Nächste Runde' : 'Erste Runde starten'}</button>
          <button class="btn small" data-disc-picks ${st.busy || !st.ai.configured || st.counts.rated < 5 ? 'disabled' : ''} title="ab 5 Bewertungen">Profil und Vorschläge</button>
        </div>
        ${busyText ? `<div class="panel-sub" data-disc-busy>${esc(busyText)} (dauert bis zu einer Minute)</div>` : ''}
        ${current ? discRound(current, true) : ''}
        ${older.map((r) => discRound(r, false)).join('')}
      </div>
      ${discPicks(st)}
      <div class="panel">
        <div class="panel-title">Playlist nach Wunsch</div>
        <div class="panel-sub">Beschreib, was du hören willst – die KI stellt 40 Songs zusammen, alle bei Deezer geprüft. Übernehmen legt die Playlist „KI: …“ an und lädt die Songs.</div>
        <div class="row-inline"><input type="text" data-disc-wish placeholder="z. B. Autofahrt nachts, melancholischer Deutschrap und Synthwave" ${!st.ai.configured ? 'disabled' : ''}>
          <button class="btn small" data-disc-wish-go ${st.busy || !st.ai.configured ? 'disabled' : ''}>Zusammenstellen</button></div>
        ${st.wishes
          .map(
            (w) => html`<div class="disc-wish"><div><b>${esc(w.title)}</b> <span class="muted">· ${w.count} Songs · „${esc(w.text)}“</span></div>
              <div class="panel-sub">${esc(w.sample.join(' · '))}</div>
              ${w.accepted ? '<span class="muted">übernommen</span>' : `<button class="btn small" data-disc-wish-accept="${esc(w.id)}">Übernehmen</button>`}</div>`,
          )
          .join('')}
      </div>
      <div class="panel" data-disc-gaps><div class="panel-title">Diskografie-Lücken</div><div class="panel-sub">Suche fehlende Alben deiner Künstler …</div></div>`;
    if (st.busy || st.auto?.running) setTimeout(() => tab === 'discover' && renderDiscover().catch(() => {}), 5000);
    renderGaps().catch((err) => {
      const box = body.querySelector('[data-disc-gaps]');
      if (box) box.innerHTML = `<div class="panel-title">Diskografie-Lücken</div><p class="warn">${esc(err.message)}</p>`;
    });
  }

  async function renderGaps() {
    const g = await api.discoverGaps();
    const box = body.querySelector('[data-disc-gaps]');
    if (!box || tab !== 'discover') return;
    if (g.computing) {
      box.innerHTML = '<div class="panel-title">Diskografie-Lücken</div><div class="panel-sub">Wird im Hintergrund berechnet (geht alle deine Künstler bei Deezer durch) – gleich noch einmal öffnen.</div>';
      return;
    }
    const total = g.albums.length;
    box.innerHTML = html`<div class="panel-title">Diskografie-Lücken</div>
      <div class="panel-sub">Studioalben und EPs deiner Künstler (Künstlerliste, im Finder gemocht, meistgehört), die noch nicht in der Bibliothek sind. ${total ? `${total} Alben bei ${g.artists.length} Künstlern.` : 'Keine Lücken gefunden.'}</div>
      ${total ? selAll('data-gap-album') : ''}
      ${g.artists
        .map(
          (a) => html`<details class="disc-gap"><summary>${esc(a.name)} <span class="muted">· ${a.albums.length} fehlen${a.libSongs ? ` · ${a.libSongs} Songs da` : ''}</span></summary>
            <div class="chip-group"><button class="chip" data-gap-all="${esc(a.id)}">alle markieren</button></div>
            ${a.albums
              .map(
                (al) => html`<label class="sugg-row"><input type="checkbox" data-gap-album="${esc(al.id)}" data-gap-artist="${esc(a.id)}">
                  ${al.coverSmall ? `<img class="sq" src="${esc(al.coverSmall)}" alt="" loading="lazy">` : ''}
                  <span class="col-name"><span>${esc(al.title)}</span><span class="col-status">${esc([al.year, al.recordType === 'ep' ? 'EP' : null, al.trackCount ? `${al.trackCount} Songs` : null].filter(Boolean).join(' · '))}</span></span></label>`,
              )
              .join('')}</details>`,
        )
        .join('')}
      ${total ? '<div class="row-buttons"><button class="btn small primary-red" data-gap-accept>Markierte Alben laden</button></div>' : ''}`;
  }

  /** Klicks im Tab Entdecken. true = erledigt. */
  function discoverClick(t) {
    let el;
    if ((el = t.closest('[data-auto-run]'))) {
      el.disabled = true;
      api.discoverAutoRun().then(() => {
        toast('Autopilot-Runde läuft – dauert 1–3 Minuten');
        setTimeout(() => tab === 'discover' && renderDiscover().catch(() => {}), 5000);
      }, (err) => toast(`Fehler: ${err.message}`));
      return true;
    }
    if ((el = t.closest('[data-rate]'))) {
      const v = Number(el.dataset.value);
      const on = el.classList.contains('on');
      const group = el.parentElement;
      group.querySelectorAll('button').forEach((b) => b.classList.remove('on'));
      if (!on) el.classList.add('on');
      api.discoverRate(el.dataset.rate, on ? null : v).catch((err) => toast(`Fehler: ${err.message}`));
      return true;
    }
    if ((el = t.closest('[data-disc-round]'))) {
      const note = body.querySelector('[data-disc-note]')?.value ?? '';
      el.disabled = true;
      el.textContent = 'KI stellt zusammen …';
      api.discoverRound(note).then(() => renderDiscover(), (err) => {
        toast(`Fehler: ${err.message}`);
        renderDiscover();
      });
      return true;
    }
    if ((el = t.closest('[data-disc-picks]'))) {
      el.disabled = true;
      el.textContent = 'KI schreibt dein Profil … (bis zu 2 Min.)';
      api.discoverPicks().then(() => renderDiscover(), (err) => {
        toast(`Fehler: ${err.message}`);
        renderDiscover();
      });
      return true;
    }
    if ((el = t.closest('[data-pick-accept]'))) {
      const albums = [...body.querySelectorAll('[data-pick-album]:checked:not(:disabled)')].map((x) => x.dataset.pickAlbum);
      const artistsSel = [...body.querySelectorAll('[data-pick-artist]:checked:not(:disabled)')].map((x) => x.dataset.pickArtist);
      const top = Number(body.querySelector('[data-pick-top]')?.value ?? 25);
      if (!albums.length && !artistsSel.length) return toast('Nichts ausgewählt'), true;
      el.disabled = true;
      api.discoverAccept({ albums, artists: artistsSel, top }).then((r) => {
        toast(`${r.albums} Alben und ${r.artists} Künstler werden geladen – Fortschritt unter Downloads`);
        renderDiscover();
      }, (err) => {
        toast(`Fehler: ${err.message}`);
        el.disabled = false;
      });
      return true;
    }
    if ((el = t.closest('[data-disc-wish-go]'))) {
      const text = body.querySelector('[data-disc-wish]')?.value ?? '';
      el.disabled = true;
      el.textContent = 'KI baut …';
      api.discoverWish(text).then(() => renderDiscover(), (err) => {
        toast(`Fehler: ${err.message}`);
        renderDiscover();
      });
      return true;
    }
    if ((el = t.closest('[data-disc-wish-accept]'))) {
      el.disabled = true;
      api.discoverWishAccept(el.dataset.discWishAccept).then(() => {
        toast('Playlist wird in Jellyfin angelegt, die Songs werden geladen');
        renderDiscover();
      }, (err) => {
        toast(`Fehler: ${err.message}`);
        el.disabled = false;
      });
      return true;
    }
    if ((el = t.closest('[data-gap-all]'))) {
      body.querySelectorAll(`[data-gap-artist="${CSS.escape(el.dataset.gapAll)}"]`).forEach((c) => (c.checked = true));
      return true;
    }
    if ((el = t.closest('[data-gap-accept]'))) {
      const albums = [...body.querySelectorAll('[data-gap-album]:checked')].map((x) => x.dataset.gapAlbum);
      if (!albums.length) return toast('Keine Alben markiert'), true;
      el.disabled = true;
      api.discoverAccept({ albums }).then((r) => {
        toast(`${r.albums} Alben werden geladen – Playlist „Entdeckt (KI)“`);
        renderDiscover();
      }, (err) => {
        toast(`Fehler: ${err.message}`);
        el.disabled = false;
      });
      return true;
    }
    return false;
  }

  // --- Verwalten: alle Jellyfin-Playlists (auch selbst angelegte) ---------------
  const SOURCES = ['Alle', 'Eigene', 'Spotify', 'Deezer', 'SoundCloud', 'Sammlung', 'Künstler', 'Historie'];
  let manageFilter = 'Alle';
  let manageQuery = '';

  async function renderManage() {
    body.innerHTML = skeleton(4);
    const [users, pl, st, dupes, fo] = await Promise.all([api.users(), api.playlists(), api.settings(), api.duplicates().catch(() => []), api.folders().catch(() => null)]);
    if (tab !== 'manage') return;
    // Doppelte nicht in der Liste zeigen – sie stehen oben im Hinweis
    const dupeIds = new Set(dupes.map((d) => d.id));
    body.manageState = { users, playlists: pl.playlists.filter((p) => !dupeIds.has(p.jellyfinId)), st, dupes, session: pl.session, folders: fo };
    drawManage();
    watchFolders(fo);
  }

  function drawManage() {
    const { users, playlists, st, dupes, session } = body.manageState;
    const present = new Set(playlists.map((p) => p.source));
    const q = manageQuery.trim().toLowerCase();
    const list = playlists.filter((p) => (manageFilter === 'Alle' || p.source === manageFilter) && (!q || p.name.toLowerCase().includes(q)));
    const chips = (p) => {
      if (!p.share) return `<div class="panel-sub">${session?.connected ? 'Freigabe nicht lesbar' : 'Freigabe erst nach „Mit Jellyfin verbinden“ (Status) sichtbar'}</div>`;
      const pub = p.share.public !== false;
      const on = new Set(p.share.users ?? []);
      const state = (u) => (pub ? 'implied' : (u.self ? !p.share.hideSelf : on.has(u.id)) ? 'on' : '');
      return html`<div class="share-chips">
        <button class="chip ${pub ? 'on' : ''}" data-share-all="${esc(p.jellyfinId)}">Alle</button>
        ${users.map((u) => `<button class="chip ${state(u)} ${u.self ? 'self' : ''}" data-share-user="${esc(u.id)}" data-self="${u.self ? '1' : ''}" data-id="${esc(p.jellyfinId)}">${esc(u.name)}${u.self ? ' (du)' : ''}</button>`).join('')}
      </div>`;
    };
    const row = (p) => html`<div class="mg-row">
        ${p.image ? `<img src="${esc(p.image)}" alt="" loading="lazy" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'sp-ph'}))">` : `<div class="sp-ph">${icons.heart}</div>`}
        <div class="mg-main">
          <div class="sp-title">${esc(p.name)}</div>
          <div class="sp-sub">${p.hidden && p.share?.hideSelf ? '<span class="hidden-badge">für dich ausgeblendet</span> ' : ''}${esc([p.source, p.count != null ? `${num(p.count)} ${p.count === 1 ? 'Song' : 'Songs'}` : null, p.customName ? 'eigener Name' : null, p.coverLocked ? 'eigenes Cover' : null].filter(Boolean).join(' · '))}</div>
          ${chips(p)}
          ${folderLine(p)}
          ${p.writeError && p.writeError.reason !== 'reconnect' ? `<p class="warn">Schreiben fehlgeschlagen (${esc(p.writeError.op)}, ${p.writeError.attempts}/3${p.writeError.paused ? ', pausiert – „Jetzt abgleichen“ auf der Playlist-Seite startet neu' : ''}): ${esc(p.writeError.message)}</p>` : ''}
          <div class="mg-actions">
            <button data-pl-rename="${esc(p.jellyfinId)}">Umbenennen</button>
            ${p.customName ? `<button data-pl-name-reset="${esc(p.jellyfinId)}">Name ↺</button>` : ''}
            ${p.coverLocked ? `<button data-cover-reset="${esc(p.syncId)}">Cover ↺</button>` : ''}
            ${p.source === 'Sammlung' ? '' : `<button class="danger" data-pl-delete="${esc(p.jellyfinId)}">Löschen</button>`}
          </div>
        </div>
      </div>`;
    const dupePanel = dupes?.length
      ? html`<div class="panel warn-panel">
          <div class="panel-title">${num(dupes.length)} doppelte Playlists gefunden</div>
          <div class="panel-sub">Gleicher Name wie eine Playlist, die Tonspur pflegt, aber veraltet – sie werden nicht mehr aktualisiert. Entstanden durch einen inzwischen behobenen Fehler. Die Songs bleiben beim Löschen erhalten.</div>
          <details><summary>Anzeigen</summary>${dupes.map((d) => `<div>${esc(d.name)} <span class="muted">${d.count ?? '?'} Songs</span></div>`).join('')}</details>
          <button class="btn small primary-red" data-dupes-remove>Alle ${num(dupes.length)} löschen</button>
        </div>`
      : '';
    const connectPanel = session && !session.connected
      ? html`<div class="panel warn-panel"><div class="panel-title">${session.invalid ? 'Jellyfin-Zugang ungültig' : 'Nicht mit Jellyfin verbunden'}</div>
          <div class="panel-sub">Name und Freigabe deiner eigenen Playlists kann Tonspur nur ändern, wenn du es einmal per Quick Connect verbindest. Bis dahin bleiben sie unverändert.</div>
          <a class="btn small primary-red" href="#/library/status">${session.invalid ? 'Neu verbinden' : 'Mit Jellyfin verbinden'}</a></div>`
      : '';
    body.innerHTML = html`${connectPanel}${foldersPanel(body.manageState.folders)}${dupePanel}<div class="panel">
        <div class="panel-title">Alle Playlists in Jellyfin</div>
        <div class="panel-sub">Auch die, die du in Manet, Finamp oder Jellyfin selbst anlegst. Freigaben, Namen und Cover, die du hier oder in einer App änderst, behält Tonspur bei. Tippst du dich selbst ab, wird die Playlist für dich ausgeblendet – hier in Tonspur bleibt sie sichtbar.</div>
        <div class="row-inline">Neue Playlists sehen
          <select data-share-default><option value="all" ${st.sharing?.default !== 'me' ? 'selected' : ''}>alle</option><option value="me" ${st.sharing?.default === 'me' ? 'selected' : ''}>nur ich</option></select></div>
        <div class="row-inline"><input type="search" data-manage-search placeholder="Playlist suchen" value="${esc(manageQuery)}"></div>
      </div>
      <div class="segmented manage-filter">${SOURCES.filter((x) => x === 'Alle' || present.has(x))
        .map((x) => `<button class="${x === manageFilter ? 'on' : ''}" data-manage-filter="${x}">${x}</button>`)
        .join('')}</div>
      <div class="col-list" style="margin-top:10px">${list.map(row).join('') || '<div class="panel-sub" style="padding:14px">Keine Playlists</div>'}</div>
      <p class="footnote">Löschen entfernt nur die Playlist, die Songs bleiben. Gesyncte Playlists bitte hier löschen – in einer App gelöscht, legt der Sync sie beim nächsten Abgleich neu an. Sammlungs-Playlists entfernst du über Sammlung → „–“.</p>`;
    const search = body.querySelector('[data-manage-search]');
    search?.addEventListener('input', () => {
      manageQuery = search.value;
      const pos = search.selectionStart;
      drawManage();
      const again = body.querySelector('[data-manage-search]');
      again.focus();
      again.setSelectionRange(pos, pos);
    });
  }

  async function changeShare(jfId, update) {
    const { users, playlists } = body.manageState;
    const p = playlists.find((x) => x.jellyfinId === jfId);
    const others = users.filter((u) => !u.self).map((u) => u.id);
    const next = update(p.share ?? { public: true }, others);
    if (!next) return drawManage();
    // Erstes Ausblenden einer eigenen Playlist: sie zieht zum Hilfskonto um
    if (next.public === false && next.hideSelf && !p.hidden) {
      const ok = confirm(`„${p.name}“ für dich ausblenden?\n\nDafür legt Tonspur die Playlist unter einem unsichtbaren Hilfskonto neu an – gleicher Name, gleiche Songs, gleiches Cover – und löscht die alte. In Finamp offline gespeicherte Kopien laden einmal neu.`);
      if (!ok) return drawManage();
    }
    if (next.public === false && next.hideSelf && !next.users.length && !confirm('Dann sieht diese Playlist niemand außer in Tonspur. Trotzdem?')) return drawManage();
    const r = await api.playlistShare(jfId, next);
    p.share = r.share ?? next;
    if (r.jellyfinId && r.jellyfinId !== jfId) {
      p.jellyfinId = r.jellyfinId;
      p.hidden = true;
    }
    drawManage();
  }

  // --- Sammlung: Jahrzehnte und Genres in großen Mengen ------------------------
  const SIZES = [0, 100, 250, 500, 1000, 2000];
  const gb = (bytes) => `${(bytes / 1e9).toFixed(bytes < 1e10 ? 1 : 0).replace('.', ',')} GB`;
  const num = (n) => Number(n).toLocaleString('de-DE');

  function colStatus(c) {
    if (!c.target) return '';
    if (c.status === 'collecting') return 'wird zusammengestellt …';
    if (c.status === 'error') return `Fehler: ${c.error}`;
    if (c.status === 'ready') return `${num(c.inLibrary)} von ${num(c.count)} in Jellyfin`;
    return 'wartet';
  }

  function colSummary(st) {
    const selected = [...body.querySelectorAll('[data-col-size]')].reduce((sum, el) => sum + Number(el.value), 0);
    return html`<div class="panel-sub">Ausgewählt: ${num(selected)} Songs ≈ ${gb(selected * st.mbPerSong * 1e6)}${st.disk ? ` · frei: ${gb(st.disk.free)}` : ''} (Songs, die in mehreren Kategorien stehen, werden nur einmal geladen)</div>
      <div class="panel-sub">${st.queue ? `${num(st.queue)} Songs warten noch` : 'Nichts mehr in der Warteschlange'}${st.paused ? ' · pausiert' : ''} – Fortschritt, Restdauer und Vorziehen unter <a href="#/library/downloads">Downloads</a></div>
      ${st.notice ? `<p class="warn">${esc(st.notice)}</p>` : ''}`;
  }

  async function renderCollection() {
    body.innerHTML = skeleton(4);
    const st = await api.collection();
    if (tab !== 'collection') return;
    const groups = [...new Set(st.categories.map((c) => c.group))];
    body.innerHTML = html`<div class="panel">
        <div class="panel-title">Bibliothek aufbauen</div>
        <div class="panel-sub">Wähle Jahrzehnte und Genres. Tonspur sucht bei Deezer die passenden Playlists und nimmt die Songs, die dort am häufigsten vorkommen – also die Klassiker zuerst. Jede Kategorie wird in Jellyfin eine eigene Playlist (z. B. „80er (Sammlung)“). Geladen wird nur in MP3 320, über mehrere Tage verteilt.</div>
      </div>
      ${groups
        .map(
          (g) => html`<div class="col-group"><h2>${esc(g)}</h2>
              <select data-col-all="${esc(g)}" aria-label="Alle in ${esc(g)}"><option value="">alle …</option>${SIZES.map((n) => `<option value="${n}">${n ? `alle ${num(n)}` : 'alle –'}</option>`).join('')}</select></div>
            <div class="col-list" data-col-group="${esc(g)}">${st.categories
            .filter((c) => c.group === g)
            .map(
              (c) => html`<div class="col-row">
                <div class="col-name"><div>${esc(c.name)}</div><div class="col-status" data-col-status="${c.id}">${esc(colStatus(c))}</div></div>
                ${c.status === 'ready' || c.status === 'error' ? `<button class="col-refresh" data-col-refresh="${c.id}" aria-label="${esc(c.name)} neu zusammenstellen" title="Neu zusammenstellen">↻</button>` : ''}
                <select data-col-size="${c.id}">${[...new Set([...SIZES, c.target])].sort((x, y) => x - y).map((n) => `<option value="${n}" ${n === c.target ? 'selected' : ''}>${n ? num(n) : '–'}</option>`).join('')}</select>
              </div>`,
            )
            .join('')}</div>`,
        )
        .join('')}
      <div class="panel">
        <div class="row-inline">Pro Tag höchstens
          <select data-col-limit>${[300, 500, 1000, 1500, 2000].map((n) => `<option value="${n}" ${n === st.dailyLimit ? 'selected' : ''}>${num(n)} Songs</option>`).join('')}</select></div>
        <div data-col-summary>${colSummary(st)}</div>
        <div class="row-buttons">
          <button class="btn small primary-red" data-col-apply>Übernehmen</button>
          ${st.queue ? `<button class="btn small" data-col-pause="${st.paused ? '' : '1'}">${st.paused ? 'Fortsetzen' : 'Pausieren'}</button>` : ''}
          ${st.categories.some((c) => c.target) ? '<button class="btn small" data-col-refresh="all">Alle neu zusammenstellen</button>' : ''}
        </div>
        <p class="footnote" style="padding:8px 0 0">Mehr als etwa 1.000 Songs am Tag fallen bei Deezer eher auf. Auf „–“ stellen entfernt eine Kategorie aus der Warteschlange; schon geladene Songs und die Playlist bleiben.</p>
      </div>`;
    const updateSummary = () => (body.querySelector('[data-col-summary]').innerHTML = colSummary(st));
    body.querySelectorAll('[data-col-size]').forEach((el) => el.addEventListener('change', updateSummary));
    // Schnellwahl: alle Kategorien einer Gruppe auf einen Wert (wirkt erst mit „Übernehmen“)
    body.querySelectorAll('[data-col-all]').forEach((sel) =>
      sel.addEventListener('change', () => {
        if (sel.value === '') return;
        body.querySelectorAll(`[data-col-group="${CSS.escape(sel.dataset.colAll)}"] [data-col-size]`).forEach((s) => (s.value = sel.value));
        sel.value = '';
        updateSummary();
      }),
    );
    body.collectionState = st;
  }

  async function refreshCollection() {
    if (tab !== 'collection') return;
    const st = await api.collection();
    for (const c of st.categories) {
      const el = body.querySelector(`[data-col-status="${c.id}"]`);
      if (el) el.textContent = colStatus(c);
    }
    const sum = body.querySelector('[data-col-summary]');
    if (sum) sum.innerHTML = colSummary(st);
    body.collectionState = st;
  }

  // --- Status: Aufräumen, Qualität, Push -------------------------------------
  async function renderExtras() {
    // Jedes Panel erscheint für sich, sobald seine Daten da sind – ein langsames (z. B. Qualität
    // bei großer Bibliothek) blockiert nicht mehr die anderen, allen voran die Jellyfin-Verbindung.
    const box = document.createElement('div');
    box.className = 'extras';
    const slot = (attr = '') => `<div class="panel" ${attr}><div class="panel-sub muted">Lädt …</div></div>`;
    box.innerHTML = slot('data-jf-session') + slot('data-x-clean') + slot('data-x-up') + slot('data-x-ntfy') + slot('data-x-lyrics') + slot('data-x-scan');
    body.append(box);
    const fill = (sel, promise, render) =>
      promise
        .then((data) => {
          const el = box.querySelector(sel);
          if (!el || tab !== 'status') return;
          const out = render(data);
          if (out === null) el.remove();
          else el.innerHTML = out;
        })
        .catch((err) => {
          const el = box.querySelector(sel);
          if (el) el.innerHTML = `<p class="warn">${esc(err.message)}</p>`;
        });
    fill('[data-jf-session]', api.jellyfinSession(), (js) => sessionPanel(js));
    fill('[data-x-clean]', api.cleanup(), (clean) => cleanPanelHtml(clean));
    fill('[data-x-up]', api.upgrade(), (up) => upPanelHtml(up));
    fill('[data-x-ntfy]', api.settings(), (st) => ntfyPanelHtml(st));
    fill('[data-x-lyrics]', api.lyrics(), (ly) => lyricsPanel(ly));
    fill('[data-x-scan]', api.scanStatus(), (sc) => (sc ? scanPanel(sc) : null));
  }

  const computingHtml = (title) => `<div class="panel-title">${title}</div><div class="panel-sub muted">Wird im Hintergrund berechnet – gleich noch einmal öffnen.</div>`;
  const dateFmt = (t) => new Date(t).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' });

  function cleanPanelHtml(clean) {
    if (clean.computing) return computingHtml('Aufräumen');
    return clean.error
      ? `<p class="warn">${esc(clean.error)}</p>`
      : html`<div class="panel-head"><div><div class="panel-title">Aufräumen</div>
          <div class="panel-sub">Löscht Songs, die über einen Spotify-Sync kamen und seit ${clean.days} Tagen in keiner Playlist mehr stehen – z. B. aus den Charts gefallen. Favoriten, Songs in eigenen Playlists und kürzlich gehörte bleiben.</div></div>
          <label class="switch"><input type="checkbox" data-cleanup-toggle ${clean.enabled ? 'checked' : ''}><span></span></label></div>
        <div class="row-inline">Frist
          <select data-cleanup-days>${[14, 30, 60, 90, 180].map((d) => `<option value="${d}" ${d === clean.days ? 'selected' : ''}>${d} Tage</option>`).join('')}</select></div>
        <div class="panel-sub">${clean.candidates.length ? `${clean.candidates.length} ${clean.candidates.length === 1 ? 'Song würde' : 'Songs würden'} ${clean.enabled ? 'beim nächsten Lauf' : 'jetzt'} gelöscht` : 'Gerade nichts zu löschen'}${clean.waiting ? ` · ${clean.waiting} warten (kürzlich aus Playlists gefallen)` : ''}${clean.lastRun ? ` · letzter Lauf ${dateFmt(clean.lastRun.at)}: ${clean.lastRun.deleted} gelöscht` : ''}</div>
        ${clean.candidates.length ? `<details><summary>Anzeigen</summary>${clean.candidates.map((c) => `<div>${esc(c.name)} <span class="muted">seit ${dateFmt(c.since)}</span></div>`).join('')}</details>` : ''}
        ${clean.enabled && clean.candidates.length ? '<button class="btn small" data-cleanup-run>Jetzt aufräumen</button>' : ''}`;
  }

  function upPanelHtml(up) {
    if (up.computing) return computingHtml('Qualität');
    const c = up.counts ?? {};
    return up.error
      ? `<p class="warn">${esc(up.error)}</p>`
      : html`<div class="panel-title">Qualität</div>
        <div class="panel-sub">${up.low ? `${up.low} ${up.low === 1 ? 'Song' : 'Songs'} unter 320 kbps (YouTube, SoundCloud, alte 128er).` : 'Alle Songs mindestens 320 kbps.'} Deemix lädt gerade: ${esc(up.quality?.name ?? '?')}.</div>
        ${c.queued || c.done || c.failed || c.nomatch ? `<div class="panel-sub">Upgrade: ${c.done} fertig · ${c.queued} laufen · ${c.nomatch} nicht bei Deezer · ${c.failed} fehlgeschlagen</div>` : ''}
        ${up.sample?.length ? `<details><summary>Anzeigen</summary>${up.sample.map((s) => `<div>${esc(s.name)} <span class="muted">${s.kbps} kbps</span></div>`).join('')}</details>` : ''}
        <div class="row-buttons">
          ${up.open && !up.running && up.quality?.bitrate >= 3 ? `<button class="btn small" data-upgrade-start>${up.open === 1 ? 'Song' : `${up.open} Songs`} auf 320 kbps bringen</button>` : ''}
          ${up.running ? '<span class="muted">Upgrade läuft …</span>' : ''}
          ${c.failed || c.nomatch ? '<button class="btn small" data-upgrade-reset>Fehlgeschlagene erneut versuchen</button>' : ''}
        </div>
        ${up.quality?.bitrate < 3 ? '<p class="warn">Upgrade geht nur mit Deezer Premium (Deemix muss MP3 320 laden).</p>' : ''}`;
  }

  function ntfyPanelHtml(st) {
    const suggestion = `https://ntfy.sh/tonspur-${Math.random().toString(36).slice(2, 12)}`;
    return html`<div class="panel-title">Push-Nachrichten</div>
      <div class="panel-sub">Über die kostenlose App „ntfy“: neue Songs in Sync-Playlists, Fehler (z. B. Deezer-ARL abgelaufen), Aufräumen. In der App das Thema abonnieren – der Name ist wie ein Passwort, also nicht zu einfach.</div>
      <div class="row-inline"><input type="url" data-ntfy-url placeholder="${esc(suggestion)}" value="${esc(st.ntfy.url)}" autocomplete="off" autocapitalize="off" spellcheck="false"></div>
      <div class="row-buttons">
        <button class="btn small" data-ntfy-save>Speichern</button>
        ${st.ntfy.url ? '<button class="btn small" data-ntfy-test>Test senden</button>' : `<button class="btn small" data-ntfy-suggest="${esc(suggestion)}">Vorschlag übernehmen</button>`}
      </div>`;
  }

  // Jellyfin-Verbindung per Quick Connect (für Name und Freigabe deiner Playlists)
  function sessionPanel(js) {
    const qc = js.quickConnect;
    if (qc?.state === 'waiting') {
      return html`<div class="panel-title">Mit Jellyfin verbinden</div>
        <div class="qc-code">${esc(qc.code)}</div>
        <div class="panel-sub">In Jellyfin (Web oder App) als <b>tim</b>: Profil → <b>Quick Connect</b> → diesen Code eingeben und bestätigen. Tonspur wartet …</div>`;
    }
    const note = qc?.state === 'error' || qc?.state === 'expired' ? `<p class="warn">${esc(qc.error)}</p>` : '';
    if (js.connected) {
      return html`<div class="panel-head"><div><div class="panel-title">Mit Jellyfin verbunden</div>
        <div class="panel-sub">als ${esc(js.userName)} seit ${esc(new Date(js.connectedAt).toLocaleDateString('de-DE'))} – nur für Name und Freigabe deiner Playlists.</div></div>
        <button class="btn small" data-jf-disconnect>Trennen</button></div>`;
    }
    return html`<div class="panel-title">${js.invalid ? 'Jellyfin-Zugang ungültig' : 'Mit Jellyfin verbinden'}</div>
      <div class="panel-sub">${js.invalid ? 'Der Zugang wurde widerrufen oder ist abgelaufen. ' : ''}Name und Freigabe deiner Playlists kann Jellyfin nur im Namen deines Benutzers ändern. Die Anmeldung läuft per Quick Connect – ohne Passwort; der Zugang bleibt nur auf dem Server.</div>
      ${note}
      <button class="btn small primary-red" data-jf-connect>${js.invalid ? 'Neu verbinden' : 'Mit Jellyfin verbinden'}</button>`;
  }

  async function watchSession(box) {
    for (;;) {
      await new Promise((r) => setTimeout(r, 2000));
      if (!box.isConnected) return;
      const js = await api.jellyfinSession().catch(() => null);
      if (!js) continue;
      box.innerHTML = sessionPanel(js);
      if (js.quickConnect?.state !== 'waiting') {
        if (js.connected) toast(`Verbunden als ${js.userName}`);
        return;
      }
    }
  }

  // Jellyfin-Aktualisierung: wann zuletzt, warum, was ist geplant
  function scanPanel(sc) {
    const t = (ms) => new Date(ms).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    const next = sc.pending
      ? sc.waitingForScan
        ? 'Geplant – wartet, bis der laufende Jellyfin-Scan fertig ist.'
        : sc.night
          ? `Geplant${sc.nextAt ? ` ${t(sc.nextAt)}` : ''} – im Nachtfenster 02–06 Uhr (mind. 30 Minuten Abstand).`
          : `Geplant${sc.nextAt ? ` frühestens ${t(sc.nextAt)}` : ''} – erst wenn keine Downloads mehr laufen und 5 Minuten Ruhe ist (mind. 30 Minuten Abstand).`
      : 'Nichts geplant.';
    return html`<div class="panel-title">Jellyfin-Aktualisierung</div>
      <div class="panel-sub">Nach Downloads meldet Tonspur nur die geänderten Ordner an Jellyfin – gebündelt, schonend. ${esc(next)}</div>
      <div class="panel-head" style="margin-top:10px"><div class="panel-sub" style="margin:0">Nur nachts (02–06 Uhr): tagsüber bleibt Jellyfin frei für Manet und Finamp, neue Songs erscheinen am nächsten Morgen.</div>
        <label class="switch"><input type="checkbox" data-scan-night ${sc.night ? 'checked' : ''}><span></span></label></div>
      ${sc.history?.length ? `<details><summary>Letzte Aktualisierungen</summary>${sc.history.map((h) => `<div>${esc(t(h.at))} · ${esc(h.method)}<br><span class="muted">${esc((h.reasons ?? []).join('; '))}${h.more ? ` +${h.more}` : ''}</span></div>`).join('')}</details>` : ''}
      <div class="row-buttons"><button class="btn small" data-full-scan>Komplett scannen (alle Bibliotheken)</button></div>`;
  }

  function lyricsPanel(ly) {
    if (ly.error) return `<p class="warn">${esc(ly.error)}</p>`;
    const c = ly.counts;
    const p = ly.progress;
    return html`<div class="panel-title">Songtexte</div>
      <div class="panel-sub">Tonspur holt Songtexte von LRCLIB und legt sie neben die Musikdateien – Finamp zeigt sie mitlaufend. Neue Songs bekommen ihren Text automatisch.</div>
      <div class="panel-sub">${c.synced} mitlaufend · ${c.plain} nur Text · ${c.had} hatten schon einen · ${c.none} nicht gefunden${c.instrumental ? ` · ${c.instrumental} instrumental` : ''}</div>
      ${ly.missing?.length ? `<details><summary>Nicht gefunden anzeigen</summary>${ly.missing.map((n) => `<div>${esc(n)}</div>`).join('')}</details>` : ''}
      ${ly.running && p ? `<div class="panel-sub">Suche läuft: ${p.done} von ${p.total} (${p.found} gefunden) – etwa 1 Song pro Sekunde</div>` : ''}
      <div class="row-buttons">
        ${ly.running ? '' : '<button class="btn small" data-lyrics-run>Jetzt suchen</button>'}
        ${!ly.running && c.none ? '<button class="btn small" data-lyrics-retry>Nicht gefundene erneut</button>' : ''}
      </div>`;
  }

  body.addEventListener('change', async (e) => {
    const t = e.target;
    if (t.matches('[data-auto-toggle], [data-auto-target]')) {
      try {
        const patch = t.matches('[data-auto-toggle]') ? { enabled: t.checked } : { target: Number(t.value) };
        await api.discoverAuto(patch);
        toast(patch.enabled === true ? 'Autopilot an – lädt ab jetzt selbstständig nach' : patch.enabled === false ? 'Autopilot aus' : `Ziel: ${num(patch.target)} Songs`);
      } catch (err) {
        toast(`Fehler: ${err.message}`);
      }
      if (tab === 'discover') setTimeout(() => renderDiscover().catch(() => {}), 1500);
      return;
    }
    if (t.matches('[data-scan-night]')) {
      try {
        await api.saveSettings({ scanNight: t.checked });
        toast(t.checked ? 'Jellyfin wird nur noch nachts aktualisiert' : 'Jellyfin wird wieder nach Downloads aktualisiert');
      } catch (err) {
        toast(`Fehler: ${err.message}`);
      }
      return;
    }
    if (t.matches('[data-folders-mode]')) {
      t.disabled = true;
      toast('Ordner werden umgebaut …');
      try {
        const r = await api.setFolderMode(t.value);
        toast(r.running ? 'Ordner werden umgebaut … läuft im Hintergrund weiter' : r.lastError ? `Fehler: ${r.lastError}` : `${r.groups.length} Ordner aktuell`);
      } catch (err) {
        toast(`Fehler: ${err.message}`);
      }
      renderManage();
      return;
    }
    if (t.matches('[data-folders-toggle]')) {
      const on = t.checked;
      if (!on && !confirm('Ordner ausschalten? Tonspur löscht seine Sammlungen in Jellyfin – die Playlists darin bleiben erhalten.')) {
        t.checked = true;
        return;
      }
      t.disabled = true;
      toast(on ? 'Sammlungen werden angelegt …' : 'Sammlungen werden entfernt …');
      try {
        const r = await api.setFolders(on);
        toast(r.running ? 'Sortiere ein … läuft im Hintergrund weiter' : r.lastError ? `Fehler: ${r.lastError}` : on ? `${r.groups.length} Sammlungen in Jellyfin – in Manet unter Bibliothek → Sammlungen` : 'Sammlungen entfernt');
      } catch (err) {
        toast(`Fehler: ${err.message}`);
      }
      renderManage();
      return;
    }
    if (t.matches('[data-history-file]')) {
      const files = [...t.files];
      if (!files.length) return;
      toast('Wird hochgeladen und ausgewertet …');
      try {
        for (const [i, f] of files.entries()) await api.uploadHistory(f, i > 0);
        toast('Hörhistorie eingelesen');
      } catch (err) {
        toast(`Fehler: ${err.message}`);
      }
      const box = body.querySelector('[data-history]');
      if (box) renderHistory(box);
      return;
    }
    try {
      if (t.matches('[data-cleanup-toggle]')) {
        await api.saveSettings({ cleanup: { enabled: t.checked } });
        toast(t.checked ? 'Aufräumen an – läuft einmal am Tag' : 'Aufräumen aus');
        render();
      } else if (t.matches('[data-premium-until]')) {
        await api.saveSettings({ premiumUntil: t.value });
        toast('Gespeichert');
        render();
      } else if (t.matches('[data-free-limit]')) {
        await api.setCollection({ freeLimit: Number(t.value) });
        toast(Number(t.value) ? `Ohne Premium: höchstens ${t.value} am Tag` : 'Ohne Premium: nichts aus der Warteschlange');
        render();
      } else if (t.matches('[data-dl-limit]')) {
        await api.setCollection({ dailyLimit: Number(t.value) });
        toast(`Tageslimit: ${t.value}`);
        render();
      } else if (t.matches('[data-artist-size]')) {
        await api.updateArtist(t.dataset.artistSize, { top: Number(t.value) });
        toast('Wird neu zusammengestellt');
      } else if (t.matches('[data-share-default]')) {
        await api.saveSettings({ sharing: { default: t.value } });
        toast(t.value === 'me' ? 'Neue Playlists siehst erst mal nur du' : 'Neue Playlists sehen alle');
      } else if (t.matches('[data-cleanup-days]')) {
        await api.saveSettings({ cleanup: { days: Number(t.value) } });
        render();
      }
    } catch (err) {
      toast(`Fehler: ${err.message}`);
    }
  });

  seg.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]');
    if (!b || b.dataset.tab === tab) return;
    tab = b.dataset.tab;
    render();
  });

  body.addEventListener('click', async (e) => {
    const all = e.target.closest('[data-check-all], [data-check-none]');
    if (all) {
      e.preventDefault();
      const attr = all.dataset.checkAll ?? all.dataset.checkNone;
      const on = Boolean(all.dataset.checkAll);
      const boxes = body.querySelectorAll(`input[${attr}]:not(:disabled)`);
      boxes.forEach((b) => (b.checked = on));
      toast(on ? `${boxes.length} ausgewählt` : 'Auswahl aufgehoben');
      return;
    }
    const retry = e.target.closest('[data-retry]');
    if (retry) {
      const [type, id] = retry.dataset.retry.split(':');
      await api.download(type, id, 'manual', true).catch((err) => toast(err.message));
      renderDownloads();
    }
    if (e.target.closest('[data-action="clear-downloads"]')) {
      await api.clearDownloads();
      renderDownloads();
    }
    const t = e.target;
    const act = async (el, fn, ok) => {
      el.disabled = true;
      try {
        const r = await fn();
        if (ok) toast(typeof ok === 'function' ? ok(r) : ok);
        render();
      } catch (err) {
        toast(`Fehler: ${err.message}`);
        el.disabled = false;
      }
    };
    if (tab === 'discover' && discoverClick(t)) return;
    if (t.closest('[data-folder-edit]')) {
      const id = t.closest('[data-folder-edit]').dataset.folderEdit;
      folderEdit = folderEdit === id ? null : id;
      drawManage();
      return;
    }
    if (t.closest('[data-folder-tag], [data-folder-auto]')) {
      const el = t.closest('[data-folder-tag], [data-folder-auto]');
      const fo = body.manageState.folders;
      let tags = null;
      const id = el.dataset.id ?? el.dataset.folderAuto;
      if (el.dataset.folderTag) {
        const cur = new Set(fo.assign?.[id] ?? []);
        if (cur.has(el.dataset.folderTag)) cur.delete(el.dataset.folderTag);
        else cur.add(el.dataset.folderTag);
        if (!cur.size) return toast('Mindestens ein Ordner – sonst „Weitere“ antippen');
        tags = [...cur];
      }
      el.disabled = true;
      api.setFolderTags(id, tags).then((r) => {
        body.manageState.folders = r;
        drawManage();
        toast(tags ? 'Gespeichert – Manet zeigt es nach dem nächsten Einsortieren (gleich)' : 'Wieder automatisch');
      }, (err) => {
        el.disabled = false;
        toast(`Fehler: ${err.message}`);
      });
      return;
    }
    if (t.closest('[data-folders-reclassify]')) {
      if (!confirm('Alle Playlists neu von der KI einordnen lassen? Deine eigenen Zuordnungen bleiben. Kostet ein paar Cent.')) return;
      const b = t.closest('[data-folders-reclassify]');
      b.disabled = true;
      api.reclassifyFolders().then((r) => {
        toast(r.running ? 'Ordne neu ein … läuft im Hintergrund weiter' : r.lastError ? `Fehler: ${r.lastError}` : `${r.groups.length} Ordner aktuell`);
        renderManage();
      }, (err) => {
        toast(`Fehler: ${err.message}`);
        b.disabled = false;
      });
      return;
    }
    if ((t.closest('[data-folders-run]'))) {
      const b = t.closest('[data-folders-run]');
      b.disabled = true;
      b.textContent = 'Sortiere ein …';
      api.runFolders().then((r) => {
        toast(r.running ? 'Sortiere ein … läuft im Hintergrund weiter' : r.lastError ? `Fehler: ${r.lastError}` : `${r.groups.length} Sammlungen aktuell`);
        renderManage();
      }, (err) => {
        toast(`Fehler: ${err.message}`);
        b.disabled = false;
      });
      return;
    }
    let el;
    if ((el = t.closest('[data-sp-sync]'))) {
      act(el, () => api.syncLink(el.dataset.spSync), 'Sync an – Songs werden geladen, die Playlist erscheint in Jellyfin');
    } else if ((el = t.closest('[data-sp-logout]'))) {
      if (confirm('Spotify trennen? Gesyncte Playlists bleiben auf dem letzten Stand.')) act(el, () => api.spotifyLogout(), 'Spotify getrennt');
    } else if ((el = t.closest('[data-copy]'))) {
      navigator.clipboard?.writeText(el.dataset.copy).then(() => toast('Kopiert'), () => {});
    } else if ((el = t.closest('[data-cleanup-run]'))) {
      if (confirm('Die angezeigten Songs jetzt endgültig löschen?')) act(el, () => api.runCleanup(), (r) => `${r.deleted.length} Songs gelöscht`);
    } else if ((el = t.closest('[data-reprobe]'))) {
      act(el, () => api.reprobe(), 'Beim nächsten Download wird Premium geprüft');
    } else if ((el = t.closest('[data-upgrade-start]'))) {
      act(el, () => api.startUpgrade(), (r) => `${r.started} Songs werden gesucht und in 320 neu geladen – Fortschritt unter Downloads`);
    } else if ((el = t.closest('[data-upgrade-reset]'))) {
      act(el, () => api.resetUpgrade(), 'Zurückgesetzt');
    } else if ((el = t.closest('[data-sugg]')) || (el = t.closest('[data-sugg-all]'))) {
      const items = el.dataset.sugg ? [el.dataset.sugg] : [...body.querySelectorAll('[data-sugg]')].map((b) => b.dataset.sugg);
      act(
        el,
        async () => {
          for (const it of items) {
            const [source, ...rest] = it.split(':');
            const id = rest.join(':');
            if (source === 'sp') await api.setSync(id, true);
            else await api.syncSource(source, id);
          }
          return items.length;
        },
        (n) => `${n === 1 ? 'Playlist wird' : `${n} Playlists werden`} in Jellyfin angelegt`,
      );
    } else if ((el = t.closest('[data-cover-reset]'))) {
      if (!confirm('Eigenes Cover verwerfen und wieder das ursprüngliche verwenden?')) return;
      act(el, () => api.resetCover(el.dataset.coverReset), 'Cover zurückgesetzt');
    } else if ((el = t.closest('[data-artist-add]'))) {
      const names = body.querySelector('[data-artist-names]').value;
      const top = Number(body.querySelector('[data-artist-top]').value);
      const radio = body.querySelector('[data-artist-radio]').checked;
      el.disabled = true;
      el.textContent = 'Suche bei Deezer …';
      api
        .addArtists(names, top, radio)
        .then((r) => {
          const odd = r.added.filter((a) => !a.exact);
          toast(`${r.added.length} Künstler hinzugefügt${r.missing.length ? `, ${r.missing.length} nicht gefunden` : ''}`);
          return renderArtists().then(() => {
            const box = body.querySelector('[data-artist-result]');
            box.innerHTML = [
              r.missing.length ? `<p class="warn">Nicht gefunden: ${r.missing.map(esc).join(', ')}</p>` : '',
              odd.length ? `<p class="warn">Bitte prüfen – anders geschrieben gefunden: ${odd.map((a) => `„${esc(a.asked)}“ → ${esc(a.name)}`).join(', ')}</p>` : '',
            ].join('');
          });
        })
        .catch((err) => {
          toast(`Fehler: ${err.message}`);
          el.disabled = false;
          el.textContent = 'Hinzufügen';
        });
    } else if ((el = t.closest('[data-sugg-add]'))) {
      const box = el.closest('.panel');
      const picked = new Set([...box.querySelectorAll('[data-sugg-artist]:checked')].map((c) => c.dataset.suggArtist));
      const items = box.suggestions.filter((a) => picked.has(a.id)).map(({ id, name, picture }) => ({ id, name, picture }));
      if (!items.length) return toast('Nichts ausgewählt');
      const top = Number(box.querySelector('[data-sugg-top]').value);
      const radio = box.querySelector('[data-sugg-radio]').checked;
      act(el, () => api.addArtistsById(items, top, radio), `${items.length} Künstler hinzugefügt`);
    } else if ((el = t.closest('[data-radio-off-all]'))) {
      if (!confirm('Radio bei allen Künstlern ausschalten? Noch nicht geladene Radio-Songs werden nicht mehr geladen. Top-Songs bleiben.')) return;
      const del = confirm('Die schon angelegten Radio-Playlists auch in Jellyfin löschen?\n\nOK = löschen, Abbrechen = behalten. Die Songs bleiben in jedem Fall.');
      act(el, () => api.radioOffAll(del), (r) => `Radio bei ${r.radioOff} Künstlern aus${del ? `, ${r.deleted} Playlists gelöscht` : ''}`);
    } else if ((el = t.closest('[data-prioritize]'))) {
      act(el, () => api.prioritize(el.dataset.prioritize), 'Vorgezogen – kommt als Nächstes dran');
    } else if ((el = t.closest('[data-retry-failed]'))) {
      act(el, () => api.retryFailed(), 'Fehlgeschlagene werden erneut versucht');
    } else if ((el = t.closest('[data-artist-radio-toggle]'))) {
      const a = body.artistState.artists.find((x) => x.id === el.dataset.artistRadioToggle);
      act(el, () => api.updateArtist(a.id, { radio: !a.radio }), a.radio ? 'Radio aus' : 'Radio wird zusammengestellt');
    } else if ((el = t.closest('[data-artist-remove]'))) {
      const a = body.artistState.artists.find((x) => x.id === el.dataset.artistRemove);
      if (confirm(`${a.name} entfernen? Noch nicht geladene Songs werden nicht mehr geladen. Geladene Songs und die Playlists bleiben.`)) {
        act(el, () => api.removeArtist(a.id), `${a.name} entfernt`);
      }
    } else if ((el = t.closest('[data-artist-refresh]'))) {
      if (confirm('Top-Songs und Radio aller Künstler neu zusammenstellen?')) act(el, () => api.refreshArtists('all'), 'Wird neu zusammengestellt');
    } else if ((el = t.closest('[data-dupes-remove]'))) {
      if (confirm('Alle doppelten Playlists löschen? Die Playlists, die Tonspur pflegt, und alle Songs bleiben.')) {
        act(el, () => api.removeDuplicates(), (r) => `${r.removed} doppelte Playlists gelöscht`);
      }
    } else if ((el = t.closest('[data-manage-filter]'))) {
      manageFilter = el.dataset.manageFilter;
      drawManage();
    } else if ((el = t.closest('[data-pl-rename]'))) {
      const p = body.manageState.playlists.find((x) => x.jellyfinId === el.dataset.plRename);
      const name = prompt('Neuer Name der Playlist:', p.name);
      if (name && name.trim() && name.trim() !== p.name) act(el, () => api.renamePlaylist(p.jellyfinId, name.trim()), 'Umbenannt – der Name bleibt so');
    } else if ((el = t.closest('[data-pl-name-reset]'))) {
      act(el, () => api.renamePlaylist(el.dataset.plNameReset, null), 'Name zurückgesetzt');
    } else if ((el = t.closest('[data-pl-delete]'))) {
      const p = body.manageState.playlists.find((x) => x.jellyfinId === el.dataset.plDelete);
      if (confirm(`Playlist „${p.name}“ löschen? Die Songs bleiben in der Bibliothek.${p.syncId ? ' Der Sync wird beendet.' : ''}`)) {
        act(el, () => api.deletePlaylist(p.jellyfinId), 'Playlist gelöscht');
      }
    } else if ((el = t.closest('[data-share-all]'))) {
      el.disabled = true;
      // "Alle" aus → nur noch du; "Alle" an → jeder
      changeShare(el.dataset.shareAll, (cur) => (cur.public !== false ? { public: false, users: [], hideSelf: false } : { public: true })).catch((err) => toast(`Fehler: ${err.message}`));
    } else if ((el = t.closest('[data-share-user]'))) {
      el.disabled = true;
      const uid = el.dataset.shareUser;
      const self = Boolean(el.dataset.self);
      changeShare(el.dataset.id, (cur, others) => {
        const pub = cur.public !== false;
        // "Alle" aktiv und jemand wird angetippt → alle außer diesem
        const set = new Set(pub ? others : cur.users ?? []);
        let hideSelf = pub ? false : Boolean(cur.hideSelf);
        if (self) hideSelf = !hideSelf;
        else if (set.has(uid)) set.delete(uid);
        else set.add(uid);
        return { public: false, users: [...set], hideSelf };
      }).catch((err) => toast(`Fehler: ${err.message}`));
    } else if ((el = t.closest('[data-col-apply]'))) {
      const st = body.collectionState;
      const targets = {};
      body.querySelectorAll('[data-col-size]').forEach((s) => {
        const n = Number(s.value);
        const before = st?.categories.find((c) => c.id === s.dataset.colSize)?.target ?? 0;
        if (n !== before) targets[s.dataset.colSize] = n;
      });
      const dailyLimit = Number(body.querySelector('[data-col-limit]').value);
      act(el, () => api.setCollection({ targets, dailyLimit }), Object.keys(targets).length ? 'Übernommen – die Kategorien werden jetzt zusammengestellt' : 'Gespeichert');
    } else if ((el = t.closest('[data-history-apply]'))) {
      const min = Number(body.querySelector('[data-history-min]').value);
      el.disabled = true;
      api
        .applyHistory(min)
        .then(() => {
          toast('Wird mit Deezer abgeglichen – das dauert ein paar Minuten');
          renderHistory(body.querySelector('[data-history]'));
        })
        .catch((err) => {
          toast(`Fehler: ${err.message}`);
          el.disabled = false;
        });
    } else if ((el = t.closest('[data-col-refresh]'))) {
      const all = el.dataset.colRefresh === 'all';
      if (all && !confirm('Alle Kategorien neu zusammenstellen? Neue Hits kommen dazu, rausgefallene Songs verschwinden aus den Playlists (die Dateien bleiben).')) return;
      act(el, () => api.setCollection({ refresh: el.dataset.colRefresh }), all ? 'Alle Kategorien werden neu zusammengestellt' : 'Wird neu zusammengestellt');
    } else if ((el = t.closest('[data-col-pause]'))) {
      const paused = Boolean(el.dataset.colPause);
      act(el, () => api.setCollection({ paused }), paused ? 'Pausiert' : 'Geht weiter');
    } else if ((el = t.closest('[data-jf-connect]'))) {
      el.disabled = true;
      api
        .jellyfinConnect()
        .then((js) => {
          const box = body.querySelector('[data-jf-session]');
          box.innerHTML = sessionPanel(js);
          watchSession(box);
        })
        .catch((err) => {
          toast(`Fehler: ${err.message}`);
          el.disabled = false;
        });
    } else if ((el = t.closest('[data-jf-disconnect]'))) {
      if (confirm('Verbindung zu Jellyfin trennen? Name und Freigabe deiner Playlists werden dann nicht mehr geändert.')) act(el, () => api.jellyfinDisconnect(), 'Getrennt');
    } else if ((el = t.closest('[data-full-scan]'))) {
      if (confirm('Alle Jellyfin-Bibliotheken komplett scannen? Das kann bei vielen Songs eine Weile dauern und den Server auslasten.')) {
        act(el, () => api.fullScan(), (r) => (r.started ? 'Komplett-Scan gestartet' : r.reason));
      }
    } else if ((el = t.closest('[data-lyrics-run]'))) {
      act(el, () => api.runLyrics(false), 'Suche gestartet – läuft im Hintergrund');
    } else if ((el = t.closest('[data-lyrics-retry]'))) {
      act(el, () => api.runLyrics(true), 'Suche gestartet – läuft im Hintergrund');
    } else if ((el = t.closest('[data-ntfy-suggest]'))) {
      body.querySelector('[data-ntfy-url]').value = el.dataset.ntfySuggest;
    } else if ((el = t.closest('[data-ntfy-save]'))) {
      const url = body.querySelector('[data-ntfy-url]').value.trim();
      act(el, () => api.saveSettings({ ntfy: { url } }), url ? 'Gespeichert – jetzt „Test senden“' : 'Push-Nachrichten aus');
    } else if ((el = t.closest('[data-ntfy-test]'))) {
      act(el, () => api.testNotify(), 'Test gesendet – kam die Nachricht an?');
    }
  });

  const onFavs = () => {
    if (tab === 'songs') renderSongs();
    if (tab === 'albums') renderAlbums();
    if (tab === 'playlists') {
      api.imports().catch(() => []).then((list) => tab === 'playlists' && renderPlaylists(list));
    }
  };
  document.addEventListener('favorites', onFavs);

  render();
  return {
    el,
    cleanup() {
      clearInterval(timer);
      document.removeEventListener('favorites', onFavs);
    },
  };
}
