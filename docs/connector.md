# Bauplan: Connector, Relay und Registry

*Schritt 2 aus [network.md](network.md#reihenfolge-und-versuche), geschrieben am 5. Dezember 2026. Simpel zuerst: Was hier steht, macht jeden Endpunkt ohne offenen Port für einen echten Client erreichbar. Alles unter „Nicht in diesem Schritt“ kommt danach.*

## Beweis am Ende

1. `mk server --network` startet Velocity und zwei Paper-Server, jeder mit Connector im Prozess. Keiner nimmt von außen Verbindungen an: Velocity bindet nur an Loopback, die Paper-Server ebenso.
2. Ein lokales Relay (`minekube-relay`) läuft daneben. Ein echter 26.3-Client aus dem Daemon joint über den Port des Relays, landet in der Lobby, `/lobby` antwortet, ein Kick schickt ihn zurück in die Lobby, alles auf einer Verbindung. Der bestehende Test `lobby-network.e2e.ts` läuft unverändert, nur über das Relay.
3. Velocity findet seine Backends per Selektor (`stage=lobby`, `game=arena`) über die Registry, nicht über IP und Port in `velocity.toml`. Ein Backend, das unter neuem Schlüssel neu startet, ist ohne Änderung wieder erreichbar.
4. Paper allein (ohne Velocity) ist genauso erreichbar.
5. Die Registry läuft lokal in `workerd` (über Alchemy im Dev-Modus) und kennt Instanzen mit Labels, Status und Heim-Relay. Ein neuer Connector ohne Zuordnung gibt einen Bestätigungscode aus; nach `mk claim <code>` ist er im Netzwerk.
6. Gemessen und in `network.md` eingetragen: Latenz über das Relay gegenüber direkt, RSS des Connectors im Prozess, RSS und CPU des Relays mit 0 und 200 Streams, Startzeit bis „erreichbar“, Ausfallzeit, wenn die Plattform neu startet.
7. Ein Netzwechsel des Endpunkts trennt keinen Spieler (siehe [Netzwechsel](#netzwechsel)).

## Nicht in diesem Schritt

- Wartesaal, `Route.Hold`, `Routing.make` (Schritt 4). Ist kein Endpunkt erreichbar, trennt das Relay mit einer klaren Nachricht.
- Server-Listen-Pings aus Snapshots: Das Relay reicht den Ping an den Endpunkt durch; ohne Endpunkt antwortet es selbst mit einem schlichten „offline“.
- `mk publish`, Revisionen (Schritt 3).
- Proxy-Betriebsart, Paket-Generator, Bedrock, iroh im Minekube-Client, Anycast.
- Produktion: Kein Relay auf einer VPS, kein DNS-Eintrag, kein Deploy der Registry ohne ausdrückliche Zustimmung. Der heutige Connect-Dienst unter `*.play.minekube.net` bleibt unberührt.
- Login im Browser für die Bestätigung. In diesem Schritt bestätigt `mk claim <code>` mit einem Dev-Token.

## Bausteine

```
Cargo.toml                    Workspace: packages/connect-wire, packages/connector, apps/relay
packages/connect-wire/        Rust: Handshake lesen, ALPN, Präambel eines Streams, Registry-Typen (generiert)
packages/connector/           Rust: Bibliothek + cdylib mit C-ABI für FFM
apps/relay/                   Rust: Binary minekube-relay (TCP-Eingang + iroh-Relay-Dienst + iroh-Endpunkt)
apps/runtime-core/            Kotlin: FFM-Bindung, LocalChannel-Server, Adresse des Spielers
apps/paper-runtime/           Kotlin: Injektor für Paper, Connector beim Start
apps/velocity-runtime/        Kotlin: Injektor für Velocity, Backends per Selektor
packages/network/src/         TS: LabelSelector (Schema, Textform, matches), Registry-Schema
infra/src/Registry.ts         Worker + Durable Object pro Netzwerk
tools/minekube-cli/           mk relay, mk claim, mk server --network mit Connector
```

Die Namen sind ein Vorschlag; wer beim Bauen eine klarere Aufteilung findet, nimmt sie und schreibt sie hier hinein.

### Eine Quelle für Typen

Was zwischen Cloudflare und Rust läuft (Registrierung, Status, Route-Antwort der Registry), ist einmal als Effect Schema in `packages/network` beschrieben. `JSONSchema.make` erzeugt daraus JSON Schema, `typify` daraus die Rust-Typen in `connect-wire` (generiert, nicht von Hand ändern; CI prüft auf Drift wie bei den Velocity-Typen). Die Präambel zwischen Relay und Connector ist Rust zu Rust und bleibt ein kleines Binärformat in `connect-wire`.

### `connect-wire`

- **Handshake lesen:** VarInt-Länge, Paket-ID 0, Protokollversion, Hostname, Port, nächster Zustand. Mit Grenzen: höchstens 1 KiB, 5 s Zeitlimit, sonst schließen. Hostname normalisieren: Punkt am Ende weg, Kleinbuchstaben, Forge-Anhang (`\0FML…\0`) und TCPShield/BungeeCord-Anhänge abtrennen und unverändert weiterreichen. Getestet mit `proptest` und echten Mitschnitten von 1.20.6 bis 26.3 (die Versionsmatrix hat die Clients).
- **ALPN:** `minekube/play/0`. Die Zahl ist die Version der Präambel.
- **Präambel**, die das Relay vor die Bytes des Spielers schreibt: Version, Client-Adresse (IP und Port), Hostname wie getippt, Netzwerk, die schon gelesenen Bytes des Handshakes. Der Connector reicht danach alles unverändert weiter; die Plattform liest den Handshake selbst.

### Relay (`apps/relay`)

Ein Binary, drei Aufgaben:

1. **TCP-Eingang** auf 25565: Handshake lesen, Hostname nachschlagen (Registry, im Relay gecacht), unter den passenden Instanzen eine gesunde wählen (bereit, freie Plätze, verbunden), iroh-Stream öffnen, Präambel schreiben, Bytes in beide Richtungen kopieren (`tokio::io::copy_bidirectional`). Pro Verbindung zum Connector eine QUIC-Verbindung, pro Spieler ein Stream; die Verbindung bleibt offen und wird wiederverwendet.
2. **iroh-Relay-Dienst** (`iroh-relay` mit Feature `server`) für Endpunkte ohne ausgehendes UDP und als Heim-Relay. Lokal ohne TLS im Dev-Modus.
3. **Ein iroh-Endpunkt** mit eigenem Schlüssel, über den es Connectoren anwählt.

Cache der Registry: Antworten pro Hostname 5 s gültig, danach im Hintergrund erneuern und so lange die alte Antwort nutzen (stale-while-revalidate). Ist die Registry weg, läuft das Relay mit dem Cache weiter. Später (Ideal) schiebt die Registry Änderungen per WebSocket.

Ein dummes Relay soll einige zehn MB RAM brauchen. Keine Allokation pro Byte, Puffer pro Stream begrenzt, `mimalloc` nur, wenn eine Messung es rechtfertigt.

### Connector (`packages/connector`)

- **Schlüssel** in `<plugin-ordner>/instance.key`, Rechte 0600, beim ersten Start erzeugt. Er ist die Identität der Instanz.
- **iroh-Endpunkt** mit der Relay-Liste aus der Registry (lokal: das Dev-Relay). iroh misst selbst, welches Relay am nächsten ist, und nimmt es als Heim-Relay; der Connector meldet es der Registry.
- **Kontrollkanal:** eine WebSocket-Verbindung zur Registry (Durable Object mit Hibernation, kostet im Leerlauf fast nichts). Darüber: Anmelden mit Signatur des Schlüssels, Labels, Status alle 10 s (Spieler, Plätze, bereit), Heim-Relay. Fällt sie weg, verbindet er mit Backoff neu; Spieler sind davon nicht betroffen.
- **Streams annehmen:** nur von Relays und Instanzen, die die Registry für dieses Netzwerk nennt. Jeden Stream als Sitzung an Java reichen.
- **Ausgehend wählen** (für Velocity zu seinen Backends): Selektor an die Registry, Instanz wählen, Stream öffnen.

**Die FFM-Grenze**, so schmal wie möglich, ohne Threads pro Spieler:

| Richtung | Aufruf | Verhalten |
|---|---|---|
| Java zu Rust | `mk_start(config_json, callbacks) -> handle` | Startet eine eigene Tokio-Runtime mit zwei Worker-Threads |
| Rust zu Java (Upcall) | `on_session(session, preamble_ptr, len)` | Neue Sitzung; Java öffnet einen LocalChannel |
| Rust zu Java (Upcall) | `on_data(session, ptr, len)` | Bytes vom Spieler; Java kopiert in einen `ByteBuf` und schreibt in den LocalChannel (Netty erlaubt Schreiben von jedem Thread) |
| Java zu Rust | `mk_write(session, ptr, len) -> accepted` | Nimmt die Bytes in eine begrenzte Queue; voll heißt: Java schaltet `autoRead` ab, bis `on_writable(session)` kommt |
| Java zu Rust | `mk_pause(session)`, `mk_resume(session)` | Gegendruck in die andere Richtung, an die Schreibbarkeit des LocalChannels gekoppelt |
| beide | `mk_close(session)`, `on_closed(session, reason)` | Ende |
| Java zu Rust | `mk_dial(selector_json) -> session`, `mk_status(json)`, `mk_stop(handle)` | Ausgehend, Status, Herunterfahren |

`catch_unwind` an jeder Grenze, Fehler als Code plus Text, nie ein Panic über die Grenze. Upcalls kommen von Rust-Threads; Java tut darin nur das Nötigste und kehrt zurück.

### Java-Seite

- **FFM-Bindung** in `runtime-core`, gegen Java 25. Ohne `--enable-native-access` warnt die JVM nur; `mk server` setzt das Flag, die Doku nennt es.
- **Native Bibliotheken** im Plugin-JAR unter `natives/<os>-<arch>/`, beim Start in den Plugin-Ordner entpackt. In diesem Schritt nur für den Rechner, auf dem gebaut wird; die Matrix (Linux x64 und arm64, macOS arm64 und x64, Windows x64) mit `cargo zigbuild` ist ein eigener Punkt am Ende.
- **Injektion:** aus `vendor/connect-java` übernehmen, was nötig ist, und nicht mehr: einen `LocalServerChannel` in die Server-Pipeline von Paper (`SpigotInjector`) und Velocity (`VelocityInjector`) hängen, die echte Adresse über einen Wrapper wie `ChannelWrapper` setzen. Alles zu libp2p, Bedrock-Identität und Add-ons bleibt weg. Die Tests von dort (`SpigotInjectorTest`, `VelocityInjectorLateBindingTest`) zeigen, worauf es ankommt.
- **Velocity-Backends per Selektor:** Die Velocity-Runtime liest `[minekube.servers]` (Name zu Selektor) und registriert jeden Server über `ProxyServer.registerServer` mit einer Loopback-Adresse, hinter der der Connector per `mk_dial` zum gewählten Backend wählt. Modern Forwarding trägt die echte IP weiter. Ideal wäre ausgehend auch ein LocalChannel statt eines Loopback-Ports; erst messen, ob der Port etwas kostet.
- **Kein Feature-Code auf der JVM.** Connector und Injektion sind Mechanik. Welche Labels eine Instanz hat, steht in der Konfiguration; wohin Spieler gehen, entscheidet später Routing in TS.

### Registry (`infra/src/Registry.ts`)

Ein Worker und ein Durable Object pro Netzwerk, in Effect wie der Rest von `infra`:

- **Instanzen:** Schlüssel, Labels, Status, Heim-Relay, zuletzt gesehen. Offline, sobald der Kontrollkanal 30 s schweigt.
- **Hostnamen:** Hostname zu Selektor. `<netz>.<domain>` zeigt standardmäßig auf alle Instanzen mit `minekube.com/entry=true` (Velocity setzt das von selbst, ein einzelnes Paper auch).
- **`GET /v1/route?host=…`** für Relays: Netzwerk und passende Instanzen mit Status. Relays weisen sich mit einem Token aus.
- **`GET /v1/select?selector=…`** für Connectoren beim Wählen, nur im eigenen Netzwerk.
- **Bestätigung:** Ein unbekannter Schlüssel bekommt einen Code mit 8 Zeichen, 15 min gültig. `mk claim <code> --network <netz>` mit einem Dev-Token ordnet ihn zu.
- **System-Labels** setzt die Registry, nicht der Connector: `minekube.com/platform`, `minekube.com/version`, `minekube.com/region` (aus dem Heim-Relay).

`LabelSelector` liegt in `packages/network`: Effect Schema für `matchLabels` und `matchExpressions`, Parser für die Textform (`a=b,c in (d,e),!f`), `matches(labels)`. Getestet gegen die Beispiele aus der Kubernetes-Doku. Dieselbe Implementierung nutzt die CLI (`mk instances -l …`).

### CLI

- `mk relay` startet das Relay lokal (Dev-Modus, ohne TLS, Port 25565).
- `mk server --network` startet Velocity und Paper mit Connector, alle an Loopback gebunden, und nennt den Hostnamen, über den man joint.
- `mk claim <code>`, `mk instances [-l selector]`.
- Ohne DNS lokal: Das Relay nimmt im Dev-Modus `--default-network <netz>` für Hostnamen, die es nicht kennt (`localhost`, IPs). Das Routing nach Hostnamen testen Rust-Tests mit echten Handshakes.

## Reihenfolge

Jeder Punkt endet mit grünen Tests und einem Commit.

1. **Rust allein.** `connect-wire`, Relay und Connector mit einem Fake-Minecraft-Server in Rust. Integrationstest: Handshake, Status-Ping, Login-Bytes kommen unverändert an; 200 parallele Streams; Relay neu gestartet, Connector verbindet wieder.
2. **In die JVM.** FFM-Bindung, Injektion in Paper, echter Client über das Relay mit einer statischen Registry-Datei. Dann Velocity.
3. **Registry.** Schema in TS, JSON Schema, Rust-Typen, Worker und Durable Object lokal, Kontrollkanal, Bestätigung, Relay fragt die Registry. Test für die Netzwerkgrenze: Eine Instanz eines anderen Netzwerks und ein unbekannter Schlüssel werden abgewiesen, ein Relay mit gültigem Token nicht (siehe [Rechte](network.md#rechte-primitive-statt-regeln)).
4. **Backends per Selektor.** Velocity zu Paper über iroh; `lobby-network.e2e.ts` über das Relay; zwei Versionen der Matrix (1.20.6, 26.3) über das Relay.
5. **Messen und Netzwechsel.** Die Zahlen aus „Beweis am Ende“, eingetragen in `network.md` unter dem Stand.
6. **Native Bibliotheken für alle Plattformen** in CI, wenn 1 bis 5 stehen.

## Netzwechsel

iroh 1.0 testet den Wechsel des Uplinks in `tests/patchbay/switch-uplink.rs`. Lokal reicht ein Test, der dem Connector mitten in einer Sitzung eine neue Adresse gibt (zweiter Loopback-Alias oder neuer Socket, dann `Endpoint::network_change()`) und prüft, dass die Sitzung weiterläuft und der direkte Weg wiederkommt. Wenn das lokal nicht sauber nachzustellen ist: aufschreiben, was fehlt, und weiter.

## Regeln beim Bauen

- Rust: so wenig Abhängigkeiten wie nötig, `cargo clippy -D warnings`, `cargo test` im normalen `bun run test`.
- TS mit Effect; `bun`, nie `npm` oder `npx`.
- Ein e2e zur Zeit, danach Server und Clients stoppen. Der Rechner hat wenig Speicher übrig (`top -l1 | grep PhysMem`, Kompressor unter 15 GB halten).
- Nichts nach außen: kein Deploy, kein DNS, keine VPS ohne Rückfrage.
- Commits ohne Co-Authored-By und ohne Session-Zeilen. Kein langer Gedankenstrich (U+2014), nur ein einfacher Bindestrich.
- Was sich beim Bauen als falsch herausstellt, hier korrigieren statt drumherum bauen.
