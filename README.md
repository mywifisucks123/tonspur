# Tonspur – persönlicher Musik-Player (iOS-PWA)

Dunkles UI im Stil von Apple Music/Spotify, Suche über den kompletten Deezer-Katalog, Sofort-Wiedergabe und automatischer Download in voller Qualität in die Jellyfin-Bibliothek auf dem Mac Mini.

```
iPhone (PWA)  ──HTTPS──▶  Tonspur-Backend (Node, Port 3000)
                               ├─ Deezer-API ........ Suche, Cover, Metadaten, 30-s-Vorschau
                               ├─ Jellyfin :8096 .... Bibliothek, Streaming, Scan
                               ├─ yt-dlp ............ Sofort-Stream kompletter Songs
                               └─ Deemix :6595 ...... FLAC-Download → ~/jellyfin-app/media/music
```

## Empfohlener Dauerbetrieb: native App + Spotify-Sync

Für den Alltag auf dem iPhone brauchst du die Tonspur-Web-App nicht. Stabiler ist eine native Jellyfin-App aus dem App Store, empfohlen: **Finamp** (kostenlos, Open Source, Offline-Downloads, CarPlay). Tonspur läuft dann als Dienst im Hintergrund und sorgt dafür, dass in Jellyfin alles liegt, was du hören willst:

- **Spotify-Playlists** werden als echte Jellyfin-Playlists gespiegelt. Neue Titel bei Spotify landen automatisch in der Bibliothek und in der Playlist, entfernte verschwinden aus der Playlist (die Datei bleibt). Abgleich alle `SYNC_INTERVAL_HOURS` Stunden (Standard 6) und nach jedem Download-Schub.
- Titel holt Deemix von Deezer. Kann Deemix einen Titel nicht liefern oder gibt es ihn bei Deezer nicht, kommt er über YouTube Music als M4A mit Tags und Cover in den Musikordner.
- Das Spotify-Cover wird als Bild der Jellyfin-Playlist gesetzt (und erneuert, wenn es sich bei Spotify ändert).
- Die Playlist behält in Jellyfin dieselbe ID. Finamp aktualisiert sie also, statt eine neue anzulegen, auch wenn du sie offline geladen hast.

**Playlists einrichten**, zwei Wege:

1. In der Tonspur-Web-App: Spotify-Link (Teilen → Link kopieren) ins Suchfeld → „Übernehmen" → auf der Playlist-Seite „Synchronisieren".
2. Ohne Oberfläche in der `.env`:
   ```
   SYNC_SPOTIFY_PLAYLISTS=https://open.spotify.com/playlist/AAA,https://open.spotify.com/playlist/BBB
   ```
   Nach `pm2 restart tonspur` bzw. `docker compose … up -d` legt der Dienst die Playlists innerhalb einer Minute an.

**Modus pro Playlist** (Schalter auf der Playlist-Seite):

- „Wie bei Spotify": exakte Kopie, bei Spotify entfernte Songs fliegen auch in Jellyfin raus. Gut für Charts.
- „Songs behalten": neue Songs kommen dazu, entfernte bleiben stehen (hinten angehängt). Gut für „meine Musik".

In der `.env` schaltet ein angehängtes `|behalten` den zweiten Modus beim ersten Anlegen ein: `…/playlist/AAA|behalten`. Die Dateien selbst löscht Tonspur in keinem Modus.

Die Playlists gehören dem Jellyfin-Benutzer, mit dem Tonspur arbeitet (erster Admin oder `JELLYFIN_USER_ID`), und sind als öffentlich markiert. Melde dich in Finamp mit diesem Benutzer an.

Ohne Spotify-Zugangsdaten liest Tonspur höchstens etwa 100 Titel pro Playlist (siehe „Spotify-Playlists übernehmen").

## So funktioniert die Wiedergabe

Tippst du auf einen Song, entscheidet das Backend in dieser Reihenfolge:

1. Song liegt schon in Jellyfin → Stream direkt vom Mac Mini (FLAC, volle Qualität). Badge im Player: „Bibliothek".
2. Sonst kompletter Song über yt-dlp (YouTube Music, offizielle Audio-Version, per Dauer und Titel abgeglichen). Badge: „Stream". Die ersten Treffer jeder Suche, Album- und Künstlerseite werden schon beim Anzeigen vorgeladen, deshalb startet der Song nach dem Tippen ohne Wartezeit.
3. Braucht yt-dlp länger als 8 s → zuerst die 30-Sekunden-Vorschau von Deezer (Badge: „Vorschau · 30 s"). Sobald der ganze Song bereit ist, wechselt der Player automatisch darauf und meldet „Ganzer Song geladen". Endet die Vorschau vorher, wartet er auf den ganzen Song, statt weiterzuspringen. Ohne yt-dlp bleibt es bei der Vorschau.

YouTube drosselt Downloads ohne festes Ende auf etwa doppelte Abspielgeschwindigkeit. Der Server holt die Audiodatei deshalb in festen 10-MB-Stücken (wie yt-dlp selbst) und reicht sie an das iPhone weiter – damit kommt sie mit voller Bandbreite.

Turbo: Beim Öffnen einer Playlist, eines Albums oder einer Künstlerseite werden die Stream-Adressen der ersten 30 Titel vorab geholt, während der Wiedergabe immer die nächsten 5. Ein angetippter Song wartet nie auf vorgeladene Songs. Gefundene YouTube-Videos merkt sich das Backend dauerhaft (`data/yt-ids.json`), beim zweiten Abspielen entfällt die Suche. Wenn der Stream hakt, zeigt Bibliothek → Status den letzten yt-dlp-Fehler.

Nach 5 Sekunden Wiedergabe schickt die App lautlos `POST /api/download` ans Backend. Die 5 Sekunden sind Absicht: Wer durch Charts skippt, soll nicht 40 Songs auf die Platte laden. Das Backend prüft, ob der Song schon in Jellyfin liegt, und schickt ihn sonst an Deemix. Es fragt den Fortschritt alle 3 s ab und startet nach dem letzten fertigen Download (15 s Puffer, damit mehrere Downloads nur einen Scan auslösen) den Jellyfin-Scan. Ab dann kommt derselbe Song automatisch aus der Bibliothek.

Das Herz bei einem Song oder Album macht dasselbe sofort, beim Album für das komplette Album. Öffentliche Deezer-Playlists findest du in der Suche unter „Playlists"; der Download-Knopf auf der Playlist-Seite lädt jeden Titel einzeln, damit die Ordnerstruktur nach Künstler/Album sauber bleibt. Favoriten liegen in `data/favorites.json` auf dem Mac Mini, nicht im Browser.

## SoundCloud

Die Suche zeigt SoundCloud-Treffer unter „Alle" und im Reiter „SoundCloud", dazu SoundCloud-Playlists. Kein Konto nötig; Tonspur nutzt dieselbe Schnittstelle wie soundcloud.com. Abgespielt wird über yt-dlp: Der Song wird in 1–3 s komplett als MP3 auf den Mac geladen (Zwischenspeicher `data/cache/sc`, begrenzt auf `CACHE_LIMIT_MB`) und von dort gestreamt. Go+-Titel (bei SoundCloud nur 30-s-Ausschnitt) werden ausgeblendet.

Gehörte oder gelikte SoundCloud-Songs landen mit Titel, Künstler und Cover als `<Künstler>/<Titel>/<Titel>.mp3` in `MUSIC_DIR` (Standard `~/jellyfin-app/media/music`), danach folgt der Jellyfin-Scan. SoundCloud liefert meist 128–160 kbps, nicht FLAC.

Voraussetzung: `brew install ffmpeg`.

## Spotify-Playlists übernehmen

Spotify-Link einer Playlist oder eines Albums (Teilen → Link kopieren) in die Suche einfügen → „Übernehmen". Tonspur sucht jeden Titel bei Deezer (über ISRC, sonst Künstler + Titel + Dauer) und legt die Playlist unter Bibliothek → Playlists ab. Abgespielt und geladen wird dann ganz normal über Deezer/YouTube; Spotify selbst lässt sich nicht abspielen (DRM). „Neu abgleichen" holt den aktuellen Stand der Playlist.

Ohne Zugangsdaten liest Tonspur die öffentliche Einbettungsseite von Spotify. Das klappt auch für Spotifys eigene Playlists (Today's Top Hits, RapCaviar …), liefert aber höchstens etwa 100 Titel.

### Spotify verbinden (Lieblingssongs, eigene Playlists ohne 100er-Grenze)

Seit Februar 2026 gilt für selbst angelegte Spotify-Apps: Der Besitzer braucht **Spotify Premium** (läuft es aus, antwortet die API nicht mehr), und Inhalte gibt es nur für **eigene bzw. gemeinsame** Playlists und die Lieblingssongs. Fremde und Spotify-eigene Playlists laufen weiter über die Einbettungsseite.

1. Tonspur über die HTTPS-Adresse öffnen (Tailscale, `https://…ts.net:8451`) → Bibliothek → Spotify. Dort steht die Redirect URI.
2. developer.spotify.com → Dashboard → „Create app“: Name egal, Redirect URI von Schritt 1 eintragen, „Web API“ ankreuzen.
3. Client ID und Secret als `SPOTIFY_CLIENT_ID`/`SPOTIFY_CLIENT_SECRET` in die `.env`, Tonspur neu starten (`docker compose … up -d`).
4. Bibliothek → Spotify → „Spotify verbinden“ (am besten im normalen Browser), danach bei Lieblingssongs und eigenen Playlists „Synchronisieren“.

Läuft Premium aus, meldet Tonspur das (Status + Push) und lässt die Playlists auf dem letzten Stand – sie schrumpfen nicht auf 100 Titel. Mit Premium wieder an geht es automatisch weiter.

## Deezer- und SoundCloud-Playlists als Jellyfin-Playlists

Wie bei Spotify: Auf der Playlist-Seite „Synchronisieren“ (oder der Download-Knopf) legt die Playlist in Jellyfin an, lädt die Songs und hält sie aktuell – wahlweise „Wie bei Deezer/SoundCloud“ oder „Songs behalten“. Früher nur als Songs geladene Playlists schlägt Bibliothek → Playlists zum nachträglichen Anlegen vor (erkannt über die Download-Historie, mind. 80 % Übereinstimmung).

## Lieblingskünstler (Bibliothek → Künstler)

Namen einfügen (einer pro Zeile, Aufzählungszeichen egal), Top 10/25/50/100 wählen. Tonspur sucht jeden Künstler bei Deezer (exakter Name mit den meisten Fans, sonst bester Treffer – abweichende werden zum Prüfen angezeigt), lädt seine Top-Songs als „Top: Name“ und auf Wunsch „Radio: Name“: Deezers Künstler-Radio plus die Top-5 von bis zu zehn ähnlichen Künstlern, abwechselnd gemischt, bis 100 Songs. Geladen wird vorrangig über die Sammlungs-Warteschlange (MP3 320, Tageslimit, Künstler reihum). „alle ↻“ stellt im Premium-Monat neu zusammen.

## Entdecken (Bibliothek → Entdecken)

Geschmacks-Finder für alle ohne verlässliche Hörhistorie: Eine KI (über [OpenRouter](https://openrouter.ai), Schlüssel als `OPENROUTER_API_KEY` in der `.env`) stellt Runden mit je 10 bewusst unterschiedlichen Songs zusammen. Antippen spielt den Song in voller Länge, ohne ihn herunterzuladen. Du bewertest mit 👍, – oder 👎. Jede Runde lernt aus allen Bewertungen, deiner Künstlerliste und deinen Wiedergaben in Jellyfin. Gemochte Songs kommen in die Playlist „Gefällt mir (Finder)“ und werden geladen. Ab 5 Bewertungen: „Profil und Vorschläge“ – dein Geschmack in Klartext, 30 Alben und 20 Künstler zum Auswählen. Übernommene Alben landen in „Entdeckt (KI)“, Künstler in der Künstlerliste. „Playlist nach Wunsch“ baut aus einem Satz eine Playlist („KI: …“). Jeder Vorschlag wird vorher bei Deezer geprüft; erfundene Titel werden verworfen. Kosten: wenige Cent pro Runde, angezeigt im Tab.

Diskografie-Lücken (ohne KI): Studioalben und EPs deiner Künstler, die noch nicht in der Bibliothek sind – zum Markieren und Laden.

Alles läuft über die Sammlungs-Warteschlange: vorrangig, mit Tageslimit, in MP3 320.

Autopilot (oben in Entdecken, Schalter): lädt selbstständig nach, bis das Ziel (2.000–10.000 Songs) erreicht ist. Erst arbeitet er die 12 eingebauten Vorlagen ab (Club-Pop 2008–2013, R&B für den Club, Latin-Party, Dancehall, Crunk, Rock'n'Roll, Crooner, Deutschrap Straße und Party, Gym, Autofahrt-Mix, Vergessene Hits) – je eine Playlist „KI: …“, schon vorhandene werden erkannt. Danach, sobald weniger als 1.500 Songs in der Warteschlange stehen, alle 5 Minuten höchstens eine Runde: die KI nennt ~40 Künstler, die zu Bibliothek, Künstlerliste, Bewertungen und Profil passen (nie dieselben zweimal), Tonspur lädt je 20 Top-Songs. Diese Songs sammeln sich in der Liste „KI-Nachschub“ – ohne eigene Jellyfin-Playlist. „Jetzt eine Runde“ startet sofort. Listen mit Auswahl (Künstler-Vorschläge, Alben und Künstler aus dem Profil, Diskografie-Lücken) haben „alle auswählen“ / „keine“.

## Downloads (Bibliothek → Downloads)

Übersicht über alles, was Sammlung, Künstler und Historie laden: wartet noch (mit voraussichtlichem Ende beim Tageslimit), läuft bei Deemix, heute geladen, Bibliotheksgröße. „Premium bis“ eintragen → Tonspur sagt, ob die Warteschlange bis dahin durchläuft. „Als Nächstes“ zeigt die Warteschlange nach Listen; „Vorziehen“ holt eine Liste komplett nach vorn. Fehlgeschlagene lassen sich gesammelt erneut versuchen.

Unter Künstler schlägt Tonspur zusätzlich ähnliche Künstler vor (bei Deezer als ähnlich geführt, sortiert nach Anzahl deiner Favoriten, zu denen sie passen).

## Spotify-Hörhistorie (Bibliothek → Spotify)

Auf spotify.com/account/privacy den „Erweiterten Streamingverlauf“ anfordern (dauert bis zu 30 Tage), die ZIP hochladen und „ab X-mal gehört“ wählen. Tonspur zählt Wiedergaben ab 30 Sekunden, gleicht mit Deezer ab und legt „Meistgehört (Spotify)“ und „Wiederentdecken (Spotify)“ (seit 2 Jahren nicht gehört) an. Geladen wird vor der Sammlung in MP3 320; was Deezer nicht hat, kommt von YouTube.

## Ohne Premium: Gratis-Modus

Lädt Deemix nur noch MP3 128 (Premium abgelaufen oder „Premium bis“ überschritten), schaltet Tonspur in den Gratis-Modus: Spotify-Sync, Suche und die eigenen Listen (Wünsche, Künstler, Verlauf, Imports) laden weiter in 128, aus der Warteschlange höchstens „Pro Tag ohne Premium“ (0/100/250/500, Standard 250). Die großen Sammlungs-Kategorien und der KI-Autopilot warten auf Premium. Alles unter 320 kbps ersetzt später das Qualitäts-Upgrade – Playlists bleiben erhalten. Ob Premium wieder da ist, prüft Tonspur alle 6 Stunden beim nächsten Download (nicht, solange „Premium bis“ in der Vergangenheit liegt) – oder sofort per „Premium prüfen“ unter Downloads.

## Einmal im Jahr Deezer Premium

1. Premium abschließen, unter Downloads „Premium bis“ auf das neue Datum setzen (oder „Premium prüfen“) – ab dem nächsten Download lädt Deemix wieder 320.
2. Bibliothek → Status → Qualität: alles unter 320 kbps neu laden.
3. Bibliothek → Sammlung → „Alle neu zusammenstellen“: neue Hits kommen dazu.
4. Ggf. neuen Spotify-Datenexport hochladen.

## Backup

`scripts/backup.sh <Ziel>` sichert Musik, YouTube-Audio, Jellyfin-Einstellungen (Playlists, Favoriten), Tonspur-Daten, Deemix/Pinchflat-Einstellungen und die `.env` auf eine zweite Platte. Bricht ab, wenn das Ziel nicht eingebunden ist. Gelöschte Dateien bleiben 30 Tage unter `<Ziel>/tonspur/geloescht/`. Nächtlich per `sudo crontab -e`:
```
30 4 * * * /home/tim/tonspur/scripts/backup.sh /mnt/backup >> /home/tim/tonspur/backup.log 2>&1
```

Deemix-Warteschlange: Deemix liefert bei jeder Abfrage die komplette Warteschlange inklusive aller fertigen Einträge (bei 16.000 Einträgen ≈ 19 MB). Tonspur fragt deshalb nur alle 15 s (`DEEMIX_POLL_MS`) und räumt fertige Einträge in Paketen zu 100 pro Minute weg – erst, wenn der Song dauerhaft in `data/downloaded.json` steht und die Datei existiert. Fehlgeschlagene und laufende Einträge bleiben. Die Dublettenprüfung nutzt diese Liste statt der Deemix-Warteschlange; ein aufgeräumter Song wird also nicht erneut geladen. Löscht das Aufräumen einen Song, fliegt er auch aus der Liste.

## Playlists verwalten (Bibliothek → Verwalten)

Alle Jellyfin-Playlists an einer Stelle – gesyncte und selbst angelegte (z. B. in Manet oder Finamp): Freigaben, Umbenennen, Löschen, Cover zurücksetzen, Filter nach Quelle. Eigene Namen und Cover bleiben bei gesyncten Playlists erhalten, auch wenn sie in einer App geändert wurden („Name ↺“ / „Cover ↺“ holt das Original zurück). Gesyncte Playlists in Tonspur löschen – in einer App gelöscht, legt der Sync sie neu an.

Für dich ausblenden: In den Freigaben stehst du selbst als „(du)“. Tippst du dich ab, legt Tonspur die Playlist unter einem unsichtbaren Hilfskonto („Tonspur“, im Login versteckt, kein Admin) neu an – gleicher Name, Songs und Cover – und gibt sie nur den gewählten Nutzern frei. Jellyfin zeigt dem Besitzer einer Playlist sie immer an; deshalb der Umzug. Tonspur selbst zeigt und pflegt ausgeblendete Playlists weiter. Name des Kontos: `JELLYFIN_HIDDEN_OWNER`.

Mit Jellyfin verbinden (einmalig, Pflicht für Name und Freigabe): Jellyfin ändert Name und Freigabe einer Playlist nur im Namen eines Benutzers – der API-Schlüssel hat keinen (Fehler „Guid can't be empty“). Deshalb unter Bibliothek → Status „Mit Jellyfin verbinden“: Tonspur zeigt einen Code, den du in Jellyfin als tim unter Profil → Quick Connect bestätigst. Vorher im Jellyfin-Dashboard unter Allgemein „Quick Connect aktivieren“. Tonspur prüft, dass wirklich tim bestätigt hat, und speichert nur den Zugangstoken in `data/jellyfin-session.json` (Rechte 600, nie im Browser oder Log). Genutzt wird er nur für Name und Freigabe deiner eigenen Playlists und für die Tonspur-Sammlungen („Ordner in Manet“), alles andere läuft weiter über den API-Schlüssel. Wird der Zugang widerrufen, zeigt Tonspur „Neu verbinden“ und versucht nichts erneut.

Schreiben nur bei echter Änderung: Name, Freigabe und Songs werden vorher mit dem Stand in Jellyfin verglichen. Scheitert ein Schreibversuch, gibt es höchstens 3 Versuche (nach 2 und 10 Minuten), danach pausiert die Playlist sichtbar, bis sie sich ändert oder du „Jetzt synchronisieren“ tippst. Während Jellyfin die Bibliothek scannt, wartet der Abgleich und läuft danach genau einmal. Der automatische Abgleich legt nie eine Playlist neu an oder löscht eine – IDs bleiben.

Freigaben: Pro Playlist festlegen, welche Jellyfin-Nutzer sie sehen: „Alle“ oder einzelne Nutzer (nur lesen). Dazu eine Voreinstellung für neu angelegte Playlists („alle“ oder „nur ich“). Braucht Jellyfin 10.9 oder neuer. Die Songs selbst sehen weiterhin alle Nutzer mit Zugriff auf die Musikbibliothek.

Ordner in Manet: Jellyfin kennt keine Playlist-Ordner, aber Sammlungen – Manet zeigt sie unter Bibliothek → Sammlungen. Schalter „Ordner in Manet“ in Verwalten. Standard ist die Einteilung wie bei Spotify nach Stimmung & Anlass (Party, Chill, Workout & Motivation …), Richtung (Pop, Hip-Hop & Rap, Deutschrap, Latin …), Sprache (Deutsch, Arabisch, Türkisch) und Jahrzehnt (Oldies bis 2020er), dazu Künstler, Künstler-Radio und Weitere. Eine Playlist kann in mehreren Ordnern stecken (z. B. Party + Deutschrap + Deutsch). Tonspurs eigene Kategorien, Top- und Radio-Playlists sind fest zugeordnet; alle anderen ordnet die KI einmalig anhand von Name und 10 Beispielsongs ein (OpenRouter, ein paar Cent für alle), danach nur neue oder umbenannte Playlists. In der Playlist-Liste zeigt jede Playlist ihre Ordner – „ändern“ setzt eine eigene Zuordnung, die immer Vorrang hat („Automatisch ↺“ gibt sie zurück an die KI). Ohne OpenRouter-Schlüssel landet alles ohne feste Zuordnung in „Weitere“. Alternativ: Einteilung „Herkunft“ (Stimmungen, Genres, Künstler, Importiert, Eigene Playlists). Neue Playlists kommen nach jedem Scan automatisch dazu, leere Ordner verschwinden. Die Playlists selbst werden nicht angefasst. Was du selbst in eine Tonspur-Sammlung legst, bleibt drin; Sammlungen, die Tonspur nicht angelegt hat, bleiben unberührt. Sammlungen sehen alle Jellyfin-Nutzer, darin aber nur die Playlists, die für sie freigegeben sind. Antwortet Jellyfin zu langsam (z. B. während eines Scans), arbeitet Tonspur in kleinen Häppchen weiter, merkt sich den Fortschritt und macht nach 10 Minuten automatisch weiter – ohne doppelte Sammlungen. Ausschalten löscht nur die Sammlungen. Braucht die Quick-Connect-Verbindung, weil Jellyfin Sammlungen nur im Namen eines Benutzers anlegt.

## YouTube-Videos (Pinchflat)

`homeserver.compose.yml` startet zusätzlich [Pinchflat](https://github.com/kieraneglin/pinchflat) (Port 8945): YouTube-Kanäle oder -Playlists abonnieren, neue Videos landen automatisch in `YOUTUBE_HOST_DIR` (Standard `./youtube`). Jellyfin sieht den Ordner unter `/media/youtube` (nur lesend) – als Bibliothek vom Typ „Serien“ anlegen, Medienprofil in Pinchflat mit der Vorlage für Mediacenter und NFO-Dateien. Einzelne Videos: eine eigene (nicht private) YouTube-Playlist „Später“ als Quelle abonnieren und Videos dort hinzufügen.

## Sammlung: Bibliothek in großen Mengen aufbauen (Bibliothek → Sammlung)

Jahrzehnte (60er bis 2020er), Genres, International (Arabisch und Türkisch, Klassiker und Aktuelles), Stimmungen (Gute Laune, Traurig, Romantisch, Sinnlich, Party …) und Aktivitäten (Gym, Laufen, Roadtrip, Wandern, Fokus, Kochen …) auswählen, je Kategorie 100 bis 2.000 Songs. Tonspur sucht bei Deezer passende Playlists (Redaktions-Playlists bevorzugt) und nimmt die Songs, die dort am häufigsten vorkommen, danach nach Deezer-Beliebtheit. Songs in mehreren Kategorien werden nur einmal geladen. Jede Kategorie wird eine Jellyfin-Playlist „<Name> (Sammlung)“.

Geladen wird nur über Deemix in MP3 320 (kein YouTube-Rückfall), höchstens 20 gleichzeitig und bis zum Tageslimit (Standard 1.000). Das Limit zählt fertige Downloads – Fehlschläge fressen es nicht auf; zum Schutz des Deezer-Kontos sind höchstens 1,5 × Limit Versuche pro Tag erlaubt. Vorübergehende Fehler (Zeitüberschreitung, Neustart, Deemix kurz weg) werden bis zu 2 Mal automatisch wiederholt, „nicht verfügbar“ nicht. Lädt Deemix nur noch 128 (Premium abgelaufen), warten die Kategorien (siehe Gratis-Modus). Vor dem Start prüft Tonspur den freien Speicher (~9 MB pro Song).

Jellyfin nur nachts aktualisieren (Status → Jellyfin-Aktualisierung, Standard an): Neue Downloads meldet Tonspur nur zwischen 02 und 06 Uhr an Jellyfin – dann auch während weiter geladen wird. Tagsüber bleibt Jellyfin für Manet und Finamp frei, neue Songs erscheinen am nächsten Morgen. Im Homeserver-Compose hat Deemix doppelte CPU-Priorität, Jellyfin ein Viertel.

Version: neben „Bibliothek“ steht „Version N“ (= Nummer des Updates), ebenso oben unter Status und im Log beim Start.

## Aufräumen, Qualität, Push (Bibliothek → Status)

- **Aufräumen** (Standard aus): löscht Songs, die über einen Spotify-Sync kamen und seit X Tagen (Standard 30) in keiner Jellyfin-Playlist mehr stehen. Geschützt: Favoriten in Finamp/Jellyfin oder Tonspur (Song oder Album), Songs in irgendeiner Playlist (auch selbst angelegten), in der Frist gehörte Songs, alles ohne Sync-Herkunft. Vorschau zeigt vorher, was weg würde. Läuft einmal täglich.
- **Qualitäts-Upgrade**: findet Songs unter 320 kbps (YouTube-Rückfälle, SoundCloud, alte 128er), sucht sie bei Deezer und lädt sie in MP3 320 neu. Die alte Datei wird erst gelöscht, wenn die neue in Jellyfin angekommen ist; sonst kommt sie zurück. Geht nur, solange Deemix 320 laden darf (Deezer Premium).
- **Push-Nachrichten** über die App „ntfy“: neue Songs in Sync-Playlists, Sync-Fehler, abgelaufene Deezer-ARL, gesperrter Spotify-Zugriff, Aufräumen, Upgrade fertig. Adresse in Tonspur eintragen, in der ntfy-App dasselbe Thema abonnieren.
- **Songtexte**: Tonspur holt sie von LRCLIB (ein Song pro Sekunde, wartet bei Drosselung) und legt sie als `.lrc` (mitlaufend) bzw. `.txt` neben die Musikdatei; Jellyfin liest sie ein, Finamp zeigt sie an. Läuft nach neuen Downloads und täglich, manuell unter Status. Das Jellyfin-Plugin „LrcLib“ ist dafür nicht nötig – es gibt bei Drosselung schnell auf und braucht ein Künstler-Tag.

## Deezer-Qualität

Tonspur fordert bei Deemix zuerst `DEEMIX_BITRATE` an (Standard FLAC). Lehnt Deemix mit „CantStream" ab, weil das Konto diese Qualität nicht laden darf, geht es automatisch auf MP3 320 und dann MP3 128 herunter. Die tatsächlich genutzte Qualität steht unter Bibliothek → Status.

## Homeserver mit Docker (z. B. ThinkCentre)

`homeserver.compose.yml` startet Jellyfin, Deemix und Tonspur zusammen. Sie teilen sich den Musikordner (`./music` oder `MUSIC_HOST_DIR` in der `.env`).

```bash
git clone https://github.com/mywifisucks123/tonspur.git ~/tonspur
cd ~/tonspur
cp .env.example .env          # JELLYFIN_API_KEY bleibt erst mal leer
docker compose -f homeserver.compose.yml up -d --build
```

Ist Port 3000 auf dem Server schon belegt, in der `.env` z. B. `TONSPUR_PORT=8787` setzen.

Danach:

1. `http://<server>:8096`: Jellyfin einrichten, Musikbibliothek mit dem Ordner `/media/music` anlegen, unter Dashboard → API-Schlüssel einen Schlüssel erzeugen.
2. `http://<server>:6595`: In Deemix mit dem ARL anmelden. Download-Ordner ist `/downloads`, das ist bereits der Musikordner.
3. In der `.env` `JELLYFIN_API_KEY`, `DEEMIX_ARL` und optional `SYNC_SPOTIFY_PLAYLISTS` eintragen, dann `docker compose -f homeserver.compose.yml up -d`.
4. Tailscale auf dem Server installieren und Jellyfin per HTTPS freigeben: `sudo tailscale serve --bg 8096`. In Finamp dann die angezeigte Adresse `https://<server>.<tailnet>.ts.net` eintragen. Die Tonspur-Web-App ist parallel erreichbar über `sudo tailscale serve --bg --https=8443 3000`.

Hardware-Transcoding mit Intel Quick Sync: Die `devices`-Zeilen bei Jellyfin einkommentieren, wenn `/dev/dri` existiert.

## Vorab: zwei Punkte, an denen es sonst hakt

HTTPS ist Pflicht für den Service Worker. Über `http://192.168.0.104:3000` läuft die App zwar und lässt sich auch als Vollbild-App auf den Home-Bildschirm legen, aber iOS registriert ohne HTTPS keinen Service Worker. Die saubere Lösung ist Tailscale Serve (siehe unten): echtes Zertifikat, funktioniert zu Hause und unterwegs, nichts wird ins Internet geöffnet.

Der Deemix-Container muss in den Jellyfin-Ordner schreiben. Das Backend sagt Deemix nur *was* geladen wird, *wohin* bestimmt der Container. Prüfen:

```bash
docker inspect deemix --format '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}'
```

Dort muss `~/jellyfin-app/media/music -> /downloads` auftauchen (bzw. der Pfad, den Deemix in den Einstellungen als Download-Ordner nutzt). Wenn nicht, den Container mit `-v ~/jellyfin-app/media/music:/downloads` neu anlegen. In den Deemix-Einstellungen „Ordner für Künstler" und „Ordner für Alben" anlassen, dann sortiert Jellyfin sauber.

## Einrichtung

```bash
git clone https://github.com/mywifisucks123/tonspur.git ~/tonspur
cd ~/tonspur
cp .env.example .env
```

In der `.env` drei Werte setzen:

- `JELLYFIN_API_KEY`: Jellyfin → Dashboard → API-Schlüssel → „+" → Name „Tonspur".
- `DEEMIX_ARL`: dasselbe ARL, das Deemix nutzt. Aus dem Container lesen: `docker exec deemix cat /config/.arl` (Containername ggf. anpassen).
- `DEEMIX_BITRATE`: `9` = FLAC (Standard), `3` = MP3 320.

Optional `JELLYFIN_MUSIC_LIBRARY_ID`, damit nur die Musikbibliothek gescannt wird statt aller Bibliotheken (die ID steht in der Jellyfin-URL, wenn du die Bibliothek öffnest: `...&topParentId=<ID>`).

### Variante A: PM2 (empfohlen, nativ auf dem Mac)

```bash
brew install node yt-dlp deno ffmpeg
npm install -g pm2

cd ~/tonspur
npm install --omit=dev
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup          # gibt einen sudo-Befehl aus → den ausführen, dann startet alles nach Reboot
```

Logs: `pm2 logs tonspur`. Neustart nach Änderungen an der `.env`: `pm2 restart tonspur`.

Falls die Status-Seite nach einem Reboot „yt-dlp nicht installiert" meldet, fehlt Homebrew im PATH von launchd. Dann in der `.env` `YTDLP_BIN=/opt/homebrew/bin/yt-dlp` setzen und `pm2 restart tonspur`.

yt-dlp regelmäßig aktualisieren, YouTube ändert ständig etwas: `brew upgrade yt-dlp`. Die JavaScript-Runtime, die yt-dlp seit Ende 2025 für YouTube braucht, setzt das Backend selbst (Deno, falls installiert, sonst das vorhandene Node).

### Variante B: Docker

```bash
cd ~/tonspur
docker compose up -d --build
docker compose logs -f
```

`docker-compose.yml` biegt `JELLYFIN_URL` und `DEEMIX_URL` automatisch auf `host.docker.internal` um, weil Jellyfin und Deemix aus Sicht des Containers auf dem Host laufen. yt-dlp ist im Image enthalten; aktualisieren mit `docker compose build --no-cache && docker compose up -d`.

### Läuft es?

`http://192.168.0.104:3000` im Browser öffnen → Bibliothek → Status. Alle fünf Punkte sollten grün sein (Service Worker wird erst unter HTTPS grün).

## Aufs iPhone

1. Tailscale-Adminkonsole → DNS: MagicDNS und „HTTPS Certificates" aktivieren.
2. Auf dem Mac Mini:
   ```bash
   tailscale serve --bg 3000
   ```
   Mit der Tailscale-App aus dem App Store heißt der Befehl `/Applications/Tailscale.app/Contents/MacOS/Tailscale serve --bg 3000`. Die Ausgabe zeigt die Adresse, etwa `https://mac-mini.tailXXXX.ts.net`.
3. Auf dem iPhone Tailscale aktivieren (auch zu Hause), die Adresse in Safari öffnen.
4. Teilen → „Zum Home-Bildschirm". Ab jetzt startet Tonspur ohne Safari-Leisten, mit Sperrbildschirm-Steuerung, AirPlay und Hintergrund-Wiedergabe.

## Projektstruktur

```
tonspur/
├── src/
│   ├── server.js       Express-Server, alle API-Routen, liefert das Frontend aus
│   ├── config.js       liest .env
│   ├── resolver.js     wählt die Audioquelle (Jellyfin → yt-dlp → Vorschau)
│   ├── ytdlp.js        YouTube-Music-Suche, Treffer-Scoring, Audio-URL
│   ├── proxy.js        Range-fähiger Stream-Proxy (iOS braucht 206-Antworten)
│   ├── downloads.js    Download-Queue, Deemix-Polling, Jellyfin-Scan
│   ├── deemix.js       Deemix-API (Login per ARL, addToQueue, getQueue)
│   ├── jellyfin.js     Jellyfin-API (Suche, Abgleich, Stream, Scan)
│   ├── deezer.js       öffentliche Deezer-API
│   ├── soundcloud.js   SoundCloud-Suche, -Audio, Ablage im Musikordner
│   ├── spotify.js      Spotify-Import und Abgleich mit Deezer
│   ├── imports.js      gespeicherte Spotify-Importe
│   ├── sync.js         Spotify-Playlists → Jellyfin-Playlists
│   ├── cleanup.js      Aufräumen nicht mehr gebrauchter Sync-Songs
│   ├── upgrade.js      Songs unter 320 kbps von Deezer neu laden
│   ├── notify.js       Push über ntfy
│   ├── lyrics.js       Songtexte von LRCLIB als .lrc neben die Dateien
│   ├── collection.js   Sammlung: Jahrzehnte/Genres in großen Mengen laden
│   ├── history.js      Spotify-Hörhistorie (Datenexport) importieren
│   ├── artists.js      Lieblingskünstler: Top-Songs und Radio-Playlists
│   ├── settings.js     in der App geänderte Einstellungen
│   ├── media.js        ffmpeg, schneller Download, Tags/Cover, Zwischenspeicher
│   ├── favorites.js    Favoriten als JSON
│   └── util.js
├── public/             PWA: index.html, manifest, Service Worker, CSS, JS, Icons
├── data/               favorites.json, downloads.json (wird angelegt)
├── Dockerfile, docker-compose.yml, ecosystem.config.cjs
└── .env.example
```

## API

| Methode | Pfad | Zweck |
|---|---|---|
| GET | `/api/search?q=` | Deezer-Songs/Alben/Künstler + Treffer aus Jellyfin |
| GET | `/api/charts` | Startseite |
| GET | `/api/album/:id`, `/api/artist/:id`, `/api/playlist/:id` | Deezer-Details |
| GET | `/api/stream/dz/:id` | Audio für einen Deezer-Track (Quelle automatisch) |
| GET | `/api/stream/jf/:id` | Audio direkt aus Jellyfin |
| GET | `/api/source/dz/:id` | welche Quelle gerade genutzt wird |
| POST | `/api/prefetch` `{ids}` | yt-dlp-Auflösung vorwärmen |
| POST | `/api/download` `{type, id, reason, source}` | Track/Album/Playlist laden (`type: sc` für SoundCloud) |
| GET | `/api/sc/playlist/:id`, `/api/stream/sc/:id` | SoundCloud-Playlist / -Audio |
| POST | `/api/import` `{url}` | Spotify-Playlist/-Album übernehmen oder SoundCloud-Link auflösen |
| GET/DELETE | `/api/imports`, `/api/imports/:id` | übernommene Spotify-Playlists |
| GET/POST | `/api/sync`, `/api/sync/:id` `{enabled}` | Spotify → Jellyfin-Sync ein/aus, Status |
| POST | `/api/sync/:id/run` | sofort abgleichen |
| POST | `/api/sync-link` `{url, mode}` | Spotify-Link direkt synchronisieren (auch Lieblingssongs) |
| POST | `/api/sync-source` `{source, id, mode}` | Deezer-/SoundCloud-Playlist synchronisieren |
| GET | `/api/sync-suggestions` | früher geladene Playlists, die man als Playlist anlegen kann |
| GET | `/api/users` | Jellyfin-Nutzer (für Freigaben) |
| POST/GET | `/api/history/upload`, `/api/history`, `/api/history/apply` `{minPlays}` | Spotify-Hörhistorie |
| GET/POST/DELETE | `/api/artists` `{names, top, radio}`, `/api/artists/:id`, `/api/artists/refresh` | Lieblingskünstler |
| POST | `/api/sync/:id/share` `{public, users}` | Freigabe einer Playlist setzen |
| GET | `/api/playlists` | alle Jellyfin-Playlists mit Quelle, Freigabe, eigenem Namen/Cover |
| POST/DELETE | `/api/playlists/:jfId/share`, `/rename` `{name}`, `/api/playlists/:jfId` | verwalten |
| GET | `/api/spotify/account`, `/api/spotify/playlists` | Spotify-Verbindung, eigene Playlists |
| GET | `/api/spotify/login?redirect=`, `/api/spotify/callback` | Spotify verbinden (OAuth) |
| GET/POST | `/api/settings` | Aufräumen, ntfy |
| GET/POST | `/api/cleanup`, `/api/cleanup/run` | Vorschau / jetzt aufräumen |
| GET/POST | `/api/upgrade`, `/api/upgrade/reset` | Qualitäts-Upgrade |
| POST | `/api/notify/test` | Test-Push |
| GET/POST | `/api/lyrics`, `/api/lyrics/run` `{retryNone}` | Songtexte: Stand / jetzt suchen |
| GET/POST | `/api/collection` `{targets, dailyLimit, paused}` | Sammlung: Stand / Kategorien und Tageslimit setzen |
| GET/DELETE | `/api/downloads` | Download-Status / erledigte ausblenden |
| GET/POST/DELETE | `/api/favorites` | Favoriten |
| GET | `/api/library/albums`, `/api/jf/album/:id` | Jellyfin-Bibliothek |
| GET | `/api/health` | Status aller Dienste |

## Grenzen

- Das Backend hat keinen Login. Es gehört nur ins LAN bzw. Tailnet, keine Portfreigabe im Router.
- Der Abgleich Deezer ↔ Jellyfin läuft über Titel + Künstler bzw. Dauer. Da Deemix die Tags aus Deezer schreibt, passt das fast immer; bei Dateien aus anderen Quellen kann ein Song doppelt geladen werden.
- iOS kann eine Home-Bildschirm-App nach langer Zeit im Hintergrund beenden. Läuft Musik, passiert das praktisch nicht; nach dem Pausieren über Nacht startet die App neu, Warteschlange und Position bleiben gespeichert.
- yt-dlp und Deemix verstoßen gegen die Nutzungsbedingungen von YouTube bzw. Deezer. Für den privaten Gebrauch ist das dein Risiko, nicht weiterverbreiten.
