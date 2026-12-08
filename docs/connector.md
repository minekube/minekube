# Bauplan: Connector, Relay und Registry

*Schritt 2 aus [network.md](network.md#reihenfolge-und-versuche), geschrieben am 5. Dezember 2026. Simpel zuerst: Was hier steht, macht jeden Endpunkt ohne offenen Port für einen echten Client erreichbar. Alles unter „Nicht in diesem Schritt“ kommt danach. Stand: alle sechs Punkte der [Reihenfolge](#reihenfolge) gebaut; 1 bis 5 lokal getestet, die Messungen stehen in [network.md](network.md#stand-schritt-2). Punkt 6 ist in CI eingerichtet und lokal für Linux und macOS (beide Architekturen) und Windows (GNU-Toolchain mit zig) gebaut; gelaufen ist der CI-Job noch nicht, die MSVC-Bibliothek für Windows und das Laden auf anderen Plattformen sind also ungeprüft. Wo der Bau vom Plan abwich, ist der Text unten berichtigt.*

## Beweis am Ende

1. `mk server --network` startet Velocity und zwei Paper-Server, jeder mit Connector im Prozess. Keiner nimmt von außen Verbindungen an: Velocity bindet nur an Loopback, die Paper-Server ebenso.
2. Ein lokales Relay (`minekube-relay`) läuft daneben. Ein echter 26.3-Client aus dem Daemon joint über den Port des Relays, landet in der Lobby, `/lobby` antwortet, ein Kick schickt ihn zurück in die Lobby, alles auf einer Verbindung. Der bestehende Test `lobby.e2e.ts` läuft unverändert, nur über das Relay.
3. Velocity findet seine Backends per Selektor (`stage=lobby`, `game=arena`) über die Registry, nicht über IP und Port in `velocity.toml`. Ein Backend, das unter neuem Schlüssel neu startet, ist ohne Änderung wieder erreichbar.
4. Paper allein (ohne Velocity) ist genauso erreichbar.
5. Die Registry läuft lokal in `workerd` (über Alchemy im Dev-Modus) und kennt Instanzen mit Labels, Status und Heim-Relay. Ein neuer Connector ohne Zuordnung gibt einen Bestätigungscode aus; nach `mk claim <code>` ist er im Netzwerk.
6. Gemessen und in `network.md` eingetragen: Latenz über das Relay gegenüber direkt, RSS des Connectors im Prozess, RSS und CPU des Relays mit 0 und 200 Streams, Startzeit bis „erreichbar“, Ausfallzeit, wenn die Plattform neu startet.
7. Ein Netzwechsel des Endpunkts trennt keinen Spieler (siehe [Netzwechsel](#netzwechsel)).

## Nicht in diesem Schritt

- Wartesaal, `Route.Hold`, `Routing.make` (Schritt 4). Ist kein Endpunkt erreichbar, trennt das Relay mit einer klaren Nachricht.
- Server-Listen-Pings aus Snapshots: Das Relay reicht den Ping an den Endpunkt durch; ohne Endpunkt antwortet es selbst mit einem schlichten „offline“.
- `mk deploy`, Versionen und Deployments (Schritt 3).
- Proxy-Betriebsart, Paket-Generator, Bedrock, iroh im Minekube-Client, Anycast.
- Produktion: Kein Relay auf einer VPS, kein DNS-Eintrag, kein Deploy der Minekube API ohne ausdrückliche Zustimmung. Der heutige Connect-Dienst unter `*.play.minekube.net` bleibt unberührt.
- Login im Browser für die Bestätigung. In diesem Schritt bestätigt `mk claim <code>` als Admin der Minekube API (siehe Operatoren).

## Bausteine

```
Cargo.toml                    Workspace: packages/connect/connect-wire, packages/connect/connector, apps/platform/relay
packages/connect/connect-wire/        Rust: Handshake lesen, ALPN, Präambel eines Streams, Registry-Typen (generiert)
packages/connect/connector/           Rust: Bibliothek + cdylib mit C-ABI für FFM
apps/platform/relay/                   Rust: Binary minekube-relay (TCP-Eingang + iroh-Relay-Dienst + iroh-Endpunkt)
apps/runtimes/core/            Kotlin: FFM-Bindung, LocalChannel-Server, Adresse des Spielers
apps/runtimes/paper/           Kotlin: Injektor für Paper, Connector beim Start
apps/runtimes/velocity/        Kotlin: Injektor für Velocity, Backends per Selektor
packages/platform/network/src/         TS: LabelSelector (Schema, Textform, matches), Registry-Schema
apps/platform/api/                TS: Minekube API, Worker + Durable Objects (darin die Registry), infra/network.run.ts deployt sie
apps/cli/           mk relay, mk claim, mk server --network mit Connector
```

Die Namen sind ein Vorschlag; wer beim Bauen eine klarere Aufteilung findet, nimmt sie und schreibt sie hier hinein.

### Eine Quelle für Typen

Was zwischen Cloudflare und Rust läuft (Kontrollkanal, Route-Antwort, Peers, Bestätigung), ist einmal als Effect Schema in `packages/platform/network/src/Registry.ts` beschrieben. `bun packages/platform/network/scripts/registry-schema.ts` schreibt daraus `packages/connect/connect-wire/registry.schema.json` (Draft 07, über `SchemaRepresentation` und `JsonSchema.toDocumentDraft07` aus Effect 4), `typify::import_types!` macht daraus beim Bauen die Rust-Typen in `connect_wire::registry`. Das Skript glättet zwei Dinge für typify: `additionalProperties: true` fällt weg, und Unions mit `_tag` werden als Objekte inline in `oneOf` geschrieben, sonst erkennt typify die getaggten Enums nicht. Muster (Instanz-ID, Netzwerkname) brauchen das `u`-Flag, damit Effect sie ausgibt. CI erzeugt die Datei neu und prüft auf Drift. Die Präambel zwischen Relay und Connector ist Rust zu Rust und bleibt ein kleines Binärformat in `connect-wire`.

### `connect-wire`

- **Handshake lesen:** VarInt-Länge, Paket-ID 0, Protokollversion, Hostname, Port, nächster Zustand. Mit Grenzen: höchstens 1 KiB, 5 s Zeitlimit, sonst schließen. Hostname normalisieren: Punkt am Ende weg, Kleinbuchstaben, Forge-Anhang (`\0FML…\0`) und TCPShield/BungeeCord-Anhänge abtrennen und unverändert weiterreichen. Getestet mit `proptest` und echten Mitschnitten von 1.20.6 bis 26.3 (die Versionsmatrix hat die Clients).
- **ALPN:** `minekube/play/0`. Die Zahl ist die Version der Präambel.
- **Präambel**, die das Relay vor die Bytes des Spielers schreibt: Version, Client-Adresse (IP und Port), Hostname wie getippt, Netzwerk, die schon gelesenen Bytes des Handshakes. Der Connector reicht danach alles unverändert weiter; die Plattform liest den Handshake selbst.

### Relay (`apps/platform/relay`)

Ein Binary, drei Aufgaben:

1. **TCP-Eingang** auf 25565: Handshake lesen, Hostname nachschlagen (Registry, im Relay gecacht), unter den passenden Instanzen eine gesunde wählen (bereit, freie Plätze, verbunden), iroh-Stream öffnen, Präambel schreiben, Bytes in beide Richtungen kopieren (`tokio::io::copy_bidirectional`). Pro Verbindung zum Connector eine QUIC-Verbindung, pro Spieler ein Stream; die Verbindung bleibt offen und wird wiederverwendet.
2. **iroh-Relay-Dienst** (`iroh-relay` mit Feature `server`) für Endpunkte ohne ausgehendes UDP und als Heim-Relay. Lokal ohne TLS im Dev-Modus.
3. **Ein iroh-Endpunkt** mit eigenem Schlüssel, über den es Connectoren anwählt.

Cache der Registry: Antworten pro Hostname 1 s gültig, danach im Hintergrund erneuern und so lange die alte Antwort nutzen (stale-while-revalidate). Eine Antwort, die niemanden unterbringt, gilt nur 250 ms und wird vor dem Antworten erneuert; scheitert jeder Stream einer Antwort (3 s Zeitlimit je Instanz), fragt der nächste Spieler neu. So kommt ein neu gestarteter Endpunkt ohne Wartezeit aus dem Cache zurück (geplant waren 5 s; gemessen hat das jeden Neustart um diese 5 s verlängert). Ist die Registry weg, läuft das Relay mit dem Cache weiter. Gefragt wird nur nach Hostnamen der Form `<netz>.<domain>` (`--domain`, Standard `localhost` wie die lokale Registry); andere bekommen sofort „offline“, im Dev-Modus gehen sie zum `--default-network`. Der Cache hält höchstens 10 000 Einträge: Ist er voll, machen Antworten Platz, die seit 10 min niemand brauchte, und abgelaufene ohne Instanz; findet sich keiner, wird ohne Cache gefragt. Wer schweigt, nachdem das Relay ihn abweist, hat dafür so lange wie für den Handshake (5 s). Später (Ideal) schiebt die Registry Änderungen per WebSocket.

**Halten, während eine Instanz startet** (`apps/platform/relay/src/hold.rs`): Sagt die Route `starting` und nimmt keine Instanz Spieler, hält das Relay einen Beitritt (Login oder Transfer), statt ihn abzuweisen. Es behält die TCP-Verbindung, puffert, was der Client schickt (seinen Login Start, höchstens 4 KiB), und schickt alle 10 s einen Login Plugin Request auf `minekube:hold`, einen Kanal, den kein Client kennt. Der Client antwortet „nicht verstanden“, und jedes Paket, das er liest, setzt sein Lese-Zeitlimit von 30 s zurück; er zeigt „Logging in…“. Nimmt eine Instanz Spieler und ist die letzte Frage beantwortet, öffnet das Relay den Stream und reicht Handshake und Puffer weiter: Die Instanz sieht einen gewöhnlichen Login, der Spieler tritt nie von Hand neu bei. Die Antworten auf die Fragen erreichen die Instanz nie. Gemessen mit echten Clients (1.20.6 und 26.3, 6. Dezember 2026): Beide antworten binnen 0,1 s und warten 80 s ohne Zeitüberschreitung; ein 26.3-Client wartete 46 s am Relay und landete danach ohne neuen Beitritt auf Paper. Clients vor 1.13 kennen die Frage nicht; sie werden ohne Fragen höchstens 30 s gehalten, so lange wie ihr eigenes Zeitlimit reicht. Die Route eines Hostnamens mit gehaltenen Spielern fragt das Relay alle 500 ms neu, in einer Abfrage, die sich alle teilen; sie endet mit dem letzten Spieler. Nach 120 s hört der Spieler, dass das Netzwerk nicht rechtzeitig gestartet ist. Ein gehaltener Beitritt kostet das Relay eine Task und einige KiB, also hält es nur, wer seinen Login Start binnen 5 s schickt und jede Frage binnen 5 s beantwortet (sonst ein Login-Disconnect), und höchstens 200 Spieler pro Netzwerk, 8 Beitritte pro Adresse (IPv6 je /64; Spieler teilen sich Adressen, hinter Carrier-NAT, auf einer LAN-Party, hinter einem Geyser-Proxy) und 2000 insgesamt; wer darüber liegt, hört, es später zu versuchen (die Werte in `hold::Holding`, für Tests über `Relay::start_with`). Sagen drei Antworten der Registry in Folge weder `starting` noch eine Instanz, die Spieler nimmt, endet das Halten mit der üblichen Nachricht; eine einzelne solche Antwort beendet es nicht. Ein Server-Listen-Ping bekommt solange „offline“ mit „Starting…“. Wecken: Sagt die Route `sleeping` (keine Instanz nimmt Spieler, aber eine gestoppte würde für einen Login wachen), fragt das Relay für einen Login einmal am Cache vorbei mit `wake`; pro Host fragt höchstens ein Login zugleich, die anderen warten höchstens 10 s und nehmen seine Antwort, was immer sie sagt, so dass Logins nie nacheinander fragen. Ohne `sleeping` bleibt es bei der zwischengespeicherten leeren Route.

**QUIC-Zeiten** gelten für Relay und Connector gleich (`minekube_connector::transport()`): Keep-alive alle 2 s, eine Verbindung ohne Lebenszeichen ist nach 10 s tot (iroh: 5 s und 30 s). Kommt ein Endpunkt unter neuen direkten Adressen zurück, öffnet der Pool für neue Spieler eine neue Verbindung, statt die alte, womöglich tote zu nehmen; wer auf der alten spielt, bleibt dort. Eine neue Verbindung baut der Pool in einer eigenen Task auf, die alle wartenden Spieler teilen (`dial::Pool`, höchstens 15 s): Wer nach 3 s aufgibt (`OPEN_TIMEOUT`) und die nächste Instanz versucht, bricht sie nicht ab, und der nächste Spieler bekommt sie fertig. Vorher hing die Verbindung am Spieler, und eine, die länger als 3 s brauchte, kam nie zustande. Endet eine solche Task ohne Ergebnis (Panic, abgebrochen), wählt der nächste Spieler neu, statt am Fehler hängen zu bleiben; und scheitert ein Stream auf einer Verbindung, baut der Pool nur dann neu, wenn er noch genau diese hält, nicht eine, die ein anderer inzwischen gebaut hat.

Kein Beitritt bleibt still hängen: Fragen an die Registry geben nach 5 s ohne Antwort auf (`api::TIMEOUT`, für Verbindung und jedes Lesen) und nach 10 s insgesamt (`REQUEST_TIMEOUT`), auch wenn sie ihre Antwort tröpfeln lässt. Scheitert die Frage nach einer Route, die das Relay nicht im Cache hat, hört der Spieler „Try again in a moment“, nicht, dass die Adresse nirgends hinführt; das hört nur, wessen Hostname wirklich kein Netzwerk nennt. Höchstens 64 solche Fragen laufen zugleich (`MAX_LOOKUPS`), denn den Hostnamen wählt der Spieler; wer 2 s auf eine wartet, hört ebenfalls „Try again“. Das Relay warnt, wenn eine Instanz einem Spieler 10 s lang nicht antwortet, der Connector, wenn die Plattform es nicht tut (`silence::ANSWER_WARNING`). Die Zeit läuft erst, wenn der Spieler nach dem Handshake etwas geschickt hat: Auf einen bloßen Handshake antwortet kein Server, und ein Scanner, der nur ihn schickt, soll keinen Server beschuldigen. Höchstens eine Warnung pro Instanz und Minute, die nächste nennt, wie viele zurückgehalten wurden (`silence::Limiter`); ebenso für alles, was Spieler oder eine ausgefallene Registry beliebig oft auslösen können (gescheiterte Lookups, Streams, die sich nicht öffnen, die letzte Antwort statt einer neuen). Die Adresse eines Spielers steht nur in Debug-Zeilen. Auf Info schreibt das Relay nur Beitritte, die die Instanz abbricht (ihr Stream scheitert, oder kein Byte zurück an einen Spieler, der nach dem Handshake etwas geschickt hat), ebenso begrenzt, und einmal pro Minute, wie viele Spieler gegangen sind, denen die Instanz geantwortet hat, auch mit einem Reset der Spielerseite, wie ihn ein mitten im Spiel geschlossenes Spiel schickt. Welche Seite zuerst scheiterte, merkt sich das Relay je Beitritt; ein Scanner, der nach dem bloßen Handshake die Verbindung zurücksetzt, steht nur in Debug; Pings zählen nicht, unbekannte Absichten (`Intent::Other`) gehen auf Debug.

Ein dummes Relay soll einige zehn MB RAM brauchen. Keine Allokation pro Byte, Puffer pro Stream begrenzt, `mimalloc` nur, wenn eine Messung es rechtfertigt.

### Connector (`packages/connect/connector`)

- **Schlüssel** in `<plugin-ordner>/instance.key`, Rechte 0600, beim ersten Start erzeugt. Er ist die Identität der Instanz.
- **iroh-Endpunkt** mit der Relay-Liste aus der Registry (lokal: das Dev-Relay). iroh misst selbst, welches Relay am nächsten ist, und nimmt es als Heim-Relay; der Connector meldet es der Registry.
- **Kontrollkanal:** eine WebSocket-Verbindung zur Registry (Durable Object mit Hibernation, kostet im Leerlauf fast nichts), angemeldet mit der Signatur des Schlüssels über Instanz-ID und Zeit in drei Headern (`x-minekube-instance`, `-at`, `-signature`, Ed25519, 60 s Fenster). Darüber geht nur, was die Registry vom Connector wissen muss und umgekehrt: `Hello` (Labels, Plattform, Version, Last, Heim-Relay, Adressen), alle 10 s `Report`; zurück `Unclaimed` (Code), `Joined`, `Welcome` (Netzwerk). Fällt er weg, verbindet er mit Backoff (1 s bis 30 s) neu; Spieler sind davon nicht betroffen. Bei `https` laufen er und die HTTP-Aufrufe über TLS mit rustls, dem ring-Provider von iroh und den Wurzelzertifikaten des Systems (`registry::tls`); ein Test prüft, dass ein `https`-Ziel einen ClientHello bekommt.
- **Fragen an die Registry** (`GET /v1/select`, `GET /v1/peers`) sind signierte HTTP-Aufrufe, keine Nachrichten auf dem Kanal: So bleibt der Kanal einseitig einfach, und jede Antwort kommt mit einem Hop vom Worker zum Durable Object.
- **Streams annehmen:** nur von Relays (die Registry kennt sie, weil jedes Relay sich mit dem Relay-Token anmeldet) und Instanzen des eigenen Netzwerks (`Peers { relays, instances }`, 1 s gecacht). Die Client-Adresse aus der Präambel gilt nur von einem Relay; von einer Instanz setzt der Connector `0.0.0.0:0`, bis signierte Herkunfts-Cookies kommen. Jeden Stream als Sitzung an die Plattform reichen.
- **Ausgehend** (für Velocity zu seinen Backends): Für jeden Eintrag in `servers` (Name zu Selektor) öffnet der Connector einen Port auf Loopback; jede Verbindung dort fragt die Registry nach dem Selektor (antwortet sie nicht, ist sie zu langsam oder scheitert sie selbst mit 5xx oder 429, gilt ihre letzte Antwort, höchstens 10 Minuten lang wie eine Route im Relay; lehnt sie ab, mit 401, 403 oder 404, etwa weil die Instanz ihr Netzwerk verlassen hat, gilt keine; ebenso für die erlaubten Peers) und versucht die bereiten Instanzen mit freien Plätzen der Reihe nach wie das Relay, die mit den meisten freien Plätzen zuerst, je 3 s, bis eine einen Stream öffnet.
- **Ohne Registry** liest der Connector eine statische Datei (`{"file": …}` statt `{"api": …}`) und braucht dann das Netzwerk in der Konfiguration. Das nutzen Schritt 2 und die Rust-Tests.

**Die FFM-Grenze**, so schmal wie möglich, ohne Threads pro Spieler:

| Richtung | Aufruf | Verhalten |
|---|---|---|
| Java zu Rust | `mk_start(config_json, directory, platform, version, callbacks) -> handle` | Startet eine eigene Tokio-Runtime mit zwei Worker-Threads; Pfade in der Konfiguration gelten relativ zum Plugin-Ordner |
| Rust zu Java (Upcall) | `on_session(session, preamble_ptr, len)` | Neue Sitzung; Java öffnet einen LocalChannel |
| Rust zu Java (Upcall) | `on_data(session, ptr, len)` | Bytes vom Spieler; Java kopiert in einen `ByteBuf` und schreibt in den LocalChannel (Netty erlaubt Schreiben von jedem Thread) |
| Java zu Rust | `mk_write(session, ptr, len) -> accepted` | Nimmt die Bytes in eine begrenzte Queue; voll heißt: Java schaltet `autoRead` ab, bis `on_writable(session)` kommt |
| Java zu Rust | `mk_pause(session)`, `mk_resume(session)` | Gegendruck in die andere Richtung, an die Schreibbarkeit des LocalChannels gekoppelt. QUIC erlaubt bis zu 10 000 Streams pro Verbindung (iroh: 100), sonst wartet der 101. Spieler |
| beide | `mk_close(session)`, `on_closed(session, reason)` | Ende |
| Java zu Rust | `mk_servers(handle) -> json` | Name zu Loopback-Port für jeden Eintrag in `servers`; Velocity registriert sie |
| Java zu Rust | `mk_report(handle, ready, players, max_players)` | Last der Plattform, beim Start und dann alle 5 s, immer auf dem Report-Thread; der Connector schickt sie mit dem nächsten `Report`, sofort, wenn `ready` wechselt. Bis zum ersten Bericht nimmt eine Plattform keine Spieler (`mk_start` startet sie so, auch im `Hello`); ein Paper-Server nimmt sie, sobald er tickt und die Bundles, die er bis dahin fand, gestartet sind |
| Java zu Rust | `mk_id`, `mk_stop(handle)` | Instanz-ID, Herunterfahren |
| Java zu Rust | `mk_token(handle, audience) -> jwt` | Instanz-Token für `audience`, signiert mit dem Schlüssel der Instanz; -2, solange sie in keinem Netzwerk ist ([backends.md](backends.md#2-wer-ruft-an-instanz-tokens-gebaut)) |

`catch_unwind` an jeder Grenze, Fehler als Code plus Text, nie ein Panic über die Grenze. Upcalls kommen von Rust-Threads; Java tut darin nur das Nötigste und kehrt zurück.

### JVM-Seite (Kotlin)

- **Kotlin**, wie der Rest der Runtimes; Java nur, wo Kotlin noch nicht geladen ist (`MinekubePlugin`, das `VelocityConnector` per Reflection lädt).
- **FFM-Bindung** in `runtime-core` (`Native.kt`, `Connector.kt`, `PlayerChannels.kt`), kompiliert mit `-Xjdk-release=22`: FFM ist seit Java 22 final, Paper 1.21 läuft auf 21 und lädt den Connector dort nicht (er ist ein eigenes Source-Set, nur auf 22+ aktiv). Ohne `--enable-native-access` warnt die JVM nur; `mk server` setzt das Flag, die Doku nennt es.
- **Native Bibliotheken** im Plugin-JAR unter `natives/<os>-<arch>/`, beim Start in den Plugin-Ordner entpackt. Lokal baut Gradle nur die für den eigenen Rechner. Für alle Plattformen (Linux x64 und arm64 gegen glibc 2.17 mit `cargo zigbuild`, macOS arm64 und x64, Windows x64 auf eigenen Runnern) baut sie der CI-Job `natives` im Profil `dist` (fette LTO, ohne Symbole: ein Drittel kleiner als `release`), `runtimes` packt sie mit `-PconnectorNatives=<ordner>` in beide JARs und prüft, dass alle fünf drin sind. Jede Bibliothek wiegt gepackt rund 4,5 MB, das JAR also gut 20 MB mehr.
- **Injektion:** aus `vendor/connect-java` übernehmen, was nötig ist, und nicht mehr: einen `LocalServerChannel` in die Server-Pipeline von Paper (`SpigotInjector`) und Velocity (`VelocityInjector`) hängen, die echte Adresse über einen Wrapper wie `ChannelWrapper` setzen. Alles zu libp2p, Bedrock-Identität und Add-ons bleibt weg. Die Tests von dort (`SpigotInjectorTest`, `VelocityInjectorLateBindingTest`) zeigen, worauf es ankommt.
- **Velocity-Backends per Selektor:** `connector.json` nennt `servers` (Name zu Selektor); die Velocity-Runtime registriert jeden über `ProxyServer.registerServer` mit dem Loopback-Port aus `mk_servers`, hinter dem der Connector zum gewählten Backend wählt. Modern Forwarding trägt die echte IP weiter. Ideal wäre ausgehend auch ein LocalChannel statt eines Loopback-Ports; erst messen, ob der Port etwas kostet.
- **Stoppen mit Spielern:** Jeder native Aufruf hält eine Lese-Sperre und prüft den Handle; `close()` nimmt ihn unter der Schreib-Sperre weg, bevor `mk_stop` ihn freigibt, wartet die Meldungen der Last ab und schließt die lokalen Kanäle erst danach. `ConnectorTest` in `apps/runtimes/velocity` (`./gradlew test`, auch in CI) stoppt dreimal mit 50 Spielern, die über ein echtes Relay senden; vorher stürzte die JVM dabei in `mk_write` ab.
- **Kein Feature-Code auf der JVM.** Connector und Injektion sind Mechanik. Welche Labels eine Instanz hat, steht in der Konfiguration; wohin Spieler gehen, entscheidet später Routing in TS.

### Minekube API und Registry (`apps/platform/api`)

Ein Worker und zwei Durable Objects in Effect, als eigene App mit eigenem Alchemy-Stack für die Entwicklung (`apps/platform/api/api.run.ts`, lokaler State, ohne Cloudflare-Konto). `bun run dev` dort (oder `mk api`) startet ihn in `workerd` auf Port 4776 (`MINEKUBE_RELAY_TOKEN`, `MINEKUBE_DEV_TOKEN` aus der Umgebung). Nach den Regeln aus akua: der Worker ohne Zustand, die Objekte transaktional, vom Worker genau ein Hop zu einem Objekt, nie Objekt zu Objekt im Pfad eines Spielers, Fehler als getaggte Werte.

- **`Directory`** (eines): Schlüssel zu Netzwerk, offene Codes, Relays. Hält die Kanäle der Instanzen ohne Netzwerk, bis sie bestätigt sind; dann `Joined` und Schließen mit 4001, der Connector verbindet sofort neu und landet im Netzwerk. Zieht ein Schlüssel in ein anderes Netzwerk um, lässt der Worker das alte ihn danach los (`leave`): Er ist dort kein Mitglied mehr, sein Kanal schließt mit 4001.
- **`Network`** (eines pro Netzwerk): Instanzen mit Labels, Last, Heim-Relay, Adressen, zuletzt gesehen; ihre Kanäle mit Hibernation.

Effect Cluster (`Entity`) und Workflows passen hier noch nicht: Eine Entity braucht `Sharding` mit einem Runner, den es auf Cloudflare nicht gibt, und ein Durable Object ist schon eine Entity mit Adresse und Zustand. Eine Workflow-Engine für die Bestätigung hätte ein weiteres Objekt und einen Hop gebracht für etwas, das in einer Transaktion des `Directory` passiert.

Was es speichert und beantwortet:


- **Instanzen:** Schlüssel, Labels, Status, Heim-Relay, zuletzt gesehen. Offline, sobald der Kontrollkanal 30 s schweigt.
- **Hostnamen:** Hostname zu Selektor. `<netz>.<domain>` zeigt standardmäßig auf alle Instanzen mit `minekube.com/entry=true` (Velocity setzt das von selbst, ein einzelnes Paper auch).
- **`GET /v1/route?host=…[&default=…][&wake=true]`** und **`POST /v1/relays`** für Relays, mit einem Relay-Token (siehe Operatoren): Netzwerk und Einstiegs-Instanzen, für `<name>.<netz>.<domain>` die verwaltete Instanz `name`; `wake=true` fragt das Relay nur für einen Login, der keine Instanz fand, auf einer Route, die `sleeping` sagt, und weckt eine schlafende (`docs/cloud-games.md`). Das Relay meldet sich mit ID, URL und Region an.
- **`GET /v1/select?selector=…`**, **`GET /v1/peers`**, **`GET /v1/connect`** (WebSocket) für Instanzen, signiert; `select` und `peers` nur im eigenen Netzwerk, eine Instanz ohne Netzwerk bekommt 403.
- **`POST /v1/claims`** für `mk`, mit einem Admin-Token; **`GET /v1/networks/<netz>/instances?selector=…`** und `DELETE …/instances/<id>` für `mk` als Besitzer oder Admin und für die Instanzen des Netzwerks, signiert (`docs/cloud-games.md`).
- **Operatoren statt statischer Tokens:** Wer Relays betreibt (`relay`), Hosts (`host`) und die ersten Admins der API (`admin`), sagt `MINEKUBE_OPERATORS`: Regeln wie die OIDC-Regeln eines Netzwerks (Issuer, Audience, Subject, optional JWKS), je mit Rolle; es ist nur Verdrahtung des Deployments. Jedes andere Recht ist eine Rolle (`mk access`, `docs/network.md`, "Zugriff und Rollen"); weitere API-Admins und die Login-Server (`api#login_server`) sind Tupel, nicht Operatoren. Die Registry prüft jeden Bearer-Token als JWT dagegen. Es gibt keinen statischen Token: in Staging sind es die ServiceAccounts des Clusters (projizierte Tokens, die Kubernetes erneuert), lokal ist `mk` der Issuer, mit einem Schlüssel nur dieses Rechners (`.dev/operator.json`) und Tokens von wenigen Minuten.
- **Bestätigung:** Ein unbekannter Schlüssel bekommt einen Code mit 8 Zeichen (ohne 0/O, 1/I/L), 15 min gültig, danach ein neuer. `mk claim <code> --network <netz>` ordnet ihn zu.
- **System-Labels** setzt die Registry, nicht der Connector: `minekube.com/platform`, `minekube.com/version`, `minekube.com/region` (aus dem Heim-Relay).

`LabelSelector` liegt in `packages/platform/network`: Effect Schema für `matchLabels` und `matchExpressions`, Parser für die Textform (`a=b,c in (d,e),!f`), `matches(labels)`. Getestet gegen die Beispiele aus der Kubernetes-Doku. Dieselbe Implementierung nutzt die CLI (`mk instances list -l …`).

### CLI

- `mk api` startet die Minekube API lokal in `workerd` (Port 4776) mit `mk` als Operator; `mk relay` das Relay (Dev-Modus, ohne TLS, Port 25565) und hält ihm einen Relay-Token in `api.token` aktuell, den es vor jeder Anfrage liest (`--api-token-file`).
- `mk server --network` startet die Minekube API (falls sie nicht schon läuft), das Relay auf 25577, dem Port, auf dem man bisher Velocity erreichte, und Velocity (127.0.0.1:25578) und die beiden Paper-Server (127.0.0.1:25580 und 25581) mit Connector. Es schreibt jedem `connector.json` (Labels `minekube.com/entry=true`, `stage=lobby`, `game=arena`; Velocity dazu `servers`), macht fehlende Schlüssel selbst und nimmt sie als Admin ohne Code ins Netzwerk `dev` auf (`POST /v1/admissions`). Die JVMs laufen mit `--enable-native-access=ALL-UNNAMED`. Velocity läuft ohne Login-Limit pro Adresse (`login-ratelimit = 0`): Alle Spieler kommen von diesem Rechner, und mit Velocitys 3 s wurde ein zweiter Spieler, der binnen 3 s nach dem ersten kam, still abgewiesen. `MINEKUBE_DEV_SLOT=N` (0 bis 99) verschiebt alle Ports um N×100, für ein zweites Dev-Netzwerk; seine Verzeichnisse im Minekube-Home enden auf `-N` (`network-N`), die Adressen und Verzeichnisse stehen an einer Stelle (`packages/sdk/alchemy/src/DevSlot.ts`), und die Registry jedes Slots hat ihren eigenen State. Die Einträge unter `[servers]` in `velocity.toml` braucht Velocity zum Start; der Connector ersetzt sie durch seine Selektor-Ports. `velocity.toml` liest `mk` als TOML und schreibt sie ganz neu (`apps/cli/velocity.ts`), ohne Kommentare, damit sie in jeder Form gültig bleibt.
- `mk claim <code> --network <netz>`, `mk instances list --network <netz> [-l selector]` gegen `MINEKUBE_API` (Standard: die lokale Minekube API) als Admin: lokal mit einem Token, den `mk` selbst macht, sonst mit `MINEKUBE_API_TOKEN`, einem kurzlebigen Token vom Issuer der Registry (Staging: `kubectl create token mk-admin -n minekube-staging --audience https://api.staging.minekube.com`).
- Ohne DNS lokal: Das Relay nimmt im Dev-Modus `--default-network <netz>` für Hostnamen außerhalb seiner Domain (`localhost`, IPs). Das Routing nach Hostnamen testen Rust-Tests mit echten Handshakes.

## Reihenfolge

Jeder Punkt endet mit grünen Tests und einem Commit.

1. **Rust allein.** `connect-wire`, Relay und Connector mit einem Fake-Minecraft-Server in Rust. Integrationstest: Handshake, Status-Ping, Login-Bytes kommen unverändert an; 200 parallele Streams; Relay neu gestartet, Connector verbindet wieder.
2. **In die JVM.** FFM-Bindung, Injektion in Paper, echter Client über das Relay mit einer statischen Registry-Datei. Dann Velocity.
3. **Registry.** Schema in TS, JSON Schema, Rust-Typen, Worker und Durable Object lokal, Kontrollkanal, Bestätigung, Relay fragt die Registry. Test für die Netzwerkgrenze: Eine Instanz eines anderen Netzwerks und ein unbekannter Schlüssel werden abgewiesen, ein Relay mit gültigem Token nicht (siehe [Rechte](network.md#rechte-primitive-statt-regeln)).
4. **Backends per Selektor.** Velocity zu Paper über iroh; `lobby.e2e.ts` über das Relay; zwei Versionen der Matrix (1.20.6, 26.3) über das Relay.
5. **Messen und Netzwechsel.** Die Zahlen aus „Beweis am Ende“, eingetragen in `network.md` unter dem Stand.
6. **Native Bibliotheken für alle Plattformen** in CI, wenn 1 bis 5 stehen.

## Netzwechsel

iroh 1.0 testet den Wechsel des Uplinks in `tests/patchbay/switch-uplink.rs`. Lokal reicht ein Test, der dem Connector mitten in einer Sitzung eine neue Adresse gibt (zweiter Loopback-Alias oder neuer Socket, dann `Endpoint::network_change()`) und prüft, dass die Sitzung weiterläuft und der direkte Weg wiederkommt. Wenn das lokal nicht sauber nachzustellen ist: aufschreiben, was fehlt, und weiter.

Gebaut: `keeps_players_across_a_network_change` in `apps/platform/relay/tests/relay.rs` schickt 100 Ticks im Abstand von 50 ms durch Relay und Connector und meldet beiden Seiten zweimal mittendrin einen Netzwechsel. Kein Tick geht verloren, die Sitzung bleibt, das langsamste Echo braucht 14 ms. Was fehlt: Eine echte neue Adresse lässt sich ohne Root nicht anlegen (ein Loopback-Alias braucht `sudo ifconfig`), der Test prüft also den Neuaufbau der Pfade in iroh, nicht den Wechsel der IP. Den deckt der Patchbay-Test von iroh ab; ein eigener unter Linux mit Netzwerk-Namespaces gehört in die CI-Matrix.

## Regeln beim Bauen

- Rust: so wenig Abhängigkeiten wie nötig, `cargo clippy -D warnings`, `cargo test` im normalen `bun run test`. Der Test der Netzwerkgrenze (`apps/platform/relay/tests/api.rs`) läuft gegen die lokale Registry und nur mit `MINEKUBE_API`; ohne wird er übersprungen.
- TS mit Effect; `bun`, nie `npm` oder `npx`.
- Ein e2e zur Zeit, danach Server und Clients stoppen. Der Rechner hat wenig Speicher übrig (`top -l1 | grep PhysMem`, Kompressor unter 15 GB halten).
- Nichts nach außen: kein Deploy, kein DNS, keine VPS ohne Rückfrage.
- Commits ohne Co-Authored-By und ohne Session-Zeilen. Kein langer Gedankenstrich (U+2014), nur ein einfacher Bindestrich.
- Was sich beim Bauen als falsch herausstellt, hier korrigieren statt drumherum bauen.
