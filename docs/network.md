# Netzwerke: jeder Endpunkt erreichbar, jede Plattform programmierbar

*Architektur, festgelegt am 5. Dezember 2026. Gebaut: Paper-Runtime, Velocity-Runtime (`mk server --network`, `examples/lobby`), Proxy-Projekte mit `mk init --proxy`, Versionsmatrix mit dem offiziellen Client von 1.20.6 bis 26.3 (`bun run test:matrix`; 1.21.2 scheitert noch an ViaVersion), Connector, Relay und Registry lokal ([Schritt 2](#stand-schritt-2): Velocity und Paper ohne offenen Port, über ein Relay und Selektoren erreichbar; Natives für Linux, macOS und Windows aus CI). Jeder Bereich nennt zuerst die einfachste Version, die schon trägt, dann das Ziel; die [Übersicht](#simpel-und-ideal) fasst beides zusammen. Ersetzt den Edge-Teil von [Connect: der gemeinsame, schlanke Edge](minekube-games.md#connect-der-gemeinsame-schlanke-edge); die Messungen dort bleiben die Grundlage. Bezug: [Game-Runtime](runtime.md), [Live-Ansicht](live-view.md).*

Ein Netzwerk soll sich so entwickeln lassen wie heute ein Game auf Paper: Effect-Code gegen die echte, generierte API, `mk dev`, speichern, und die Änderung wirkt, während die Spieler verbunden bleiben. Dazu gehören Befehle wie `/lobby`, Routing zwischen Servern, Warteschlangen, Partys und was nach einem Kick passiert. Jeder Server und jeder Proxy soll für Spieler erreichbar sein, auch zu Hause hinter NAT, ohne dass Minekube pro Server etwas betreibt.

## Die Entscheidung in Kürze

Drei Fragen, die der erste Entwurf vermischt hat, haben drei verschiedene Antworten:

| Frage | Wer sie löst | Für wen |
|---|---|---|
| **Wie kommt ein Spieler hin?** | Der **Connector**, in jedem Endpunkt gleich, im Prozess der Plattform | Velocity, Paper, BungeeCord, später Minestom und der Minekube-Proxy |
| **Wer hält die Sitzung, wenn ein Server wegfällt?** | Wer Proxy ist: der Minekube-Proxy, wo er unabhängig von Paper lebt, oder Velocity. Ohne Proxy der **Wartesaal** im Relay | Wer einen Proxy hat oder will |
| **Wo läuft programmierbarer Code?** | Die **Runtime der jeweiligen Plattform**, mit Typen aus deren echter API | Paper (gibt es), Velocity (gibt es), Fabric-Client (gibt es), später der Minekube-Proxy |

Ein Velocity-Netzwerk ist damit genauso erreichbar wie ein einzelner Paper-Server; der Unterschied ist nur, welcher Endpunkt der Einstieg ist. Minekube betreibt Relays in einigen Regionen und Cloudflare, nichts pro Server, und beim Betreiber läuft kein zweiter Prozess.

## Simpel und Ideal

Mit dem Simplen allein läuft ein komplettes Netzwerk: Plugin auf zwei Paper-Servern hinter NAT, Labels gesetzt, Spieler joinen `netz.g.minekube.net`, das Relay tunnelt zum Connector, `/lobby` und Kick-Behandlung sind ein Bundle, `mk deploy` rollt es aus, Wechsel laufen per `Transfer` über Minekube-Hostnamen, und fällt ein Ziel aus, hält der Wartesaal. Minekube betreibt dafür ein paar VPS und Cloudflare.

| Bereich | Simpel | Ideal | Stand |
|---|---|---|---|
| Programmierbarkeit | Paper- und Velocity-Runtime, Effect-Bundles mit Hot Reload | Dazu Routing auf Cloudflare und die Protokoll-API des Proxys | gebaut: Paper, Velocity, `mk init --proxy` |
| Erreichbarkeit | Connector im Prozess (Rust und iroh per FFM), Relays auf ein paar VPS | Relay-Wahl nach Latenz mit DNS, Anycast als bezahlte Stufe, Minekube-Client direkt per iroh | lokal gebaut, ohne VPS |
| Labels | Labels aus der Plugin-Konfiguration, Bestätigungslink, Registry auf Cloudflare | Labels von Akua, typisierte Label-Schemas, Hostnamen im Dashboard | Registry lokal in `workerd`, Bestätigung mit `mk claim` |
| Netzwerkform | Nur Paper, Zustand in Durable Objects; Velocity, wo vorhanden | Dazu der Minekube-Proxy, wo er unabhängig von Paper lebt | Velocity gebaut |
| Halten | `Route.Hold` im Wartesaal des Relays | Im Fallback-Raum des Proxys, ohne Verbindungsabbruch, auch bei Abstürzen | offen |
| Routing | `Routing.make` auf Cloudflare mit `Route.To`, `Hold`, `Kick` | Offline-Antworten im Proxy, Paket-Abfangen in `workerd` | offen |
| Ausrollen | `mk deploy` an das ganze Netzwerk, Soll-Zustand | Selektoren, Canary, automatisches Zurückrollen, Tauschzeitpunkt aus dem Bundle | offen |
| Versionen | ViaVersion auf Paper, Matrix lokal | Matrix nachts in CI unter `xvfb`, Paket-Tabellen als signierte Daten | Matrix gebaut, läuft nachts in CI |
| Bedrock | Geyser als Plugin am Einstieg, Signalisierung auf einem Worker | WebRTC über Cloudflare TURN oder direkt, Geyserite | offen |
| Hub | `play.g.minekube.net` als Netzwerk aus Paper-Servern mit Browser-Bundle | Live-Vorschau, `/browser` als Standard, Hub-Knopf im Minekube-Client | Live-Ansicht gebaut |
| Unsere Updates | Signierte Releases, Aushandlung der Fähigkeiten | Paket-Tabellen und unsere Bundles als Revisionen, Selbst-Update des Proxys | offen |

## Drei Begriffe: Labels, Route, Revision

Das ganze Modell kennt **Netzwerke** (wer darf was), **Instanzen** (ein laufender Endpunkt, identifiziert durch den Schlüssel seines Connectors) und drei Begriffe, die alles Weitere tragen.

### Labels und Selektoren, wie in Kubernetes

Jede Instanz hat **Labels** und einen **Status**. Labels sagen, was eine Instanz ist; der Status, wie es ihr gerade geht.

| Was | Wer setzt es | Beispiel |
|---|---|---|
| **Freie Labels** | Der Betreiber: Plugin-Konfiguration, Dashboard, Akua beim Start | `game=bedwars`, `mode=solo`, `stage=lobby`, `kanal=canary` |
| **System-Labels** mit Präfix, damit nichts kollidiert | Minekube, automatisch | `minekube.com/platform=paper`, `minekube.com/version=26.3`, `minekube.com/region=eu-central` (aus der Latenz zum Relay) |
| **Instanz-ID** | Der Schlüssel des Connectors, kein Label | für „genau diese Instanz“, etwa Freunde in dieselbe Runde |
| **Status** | Der Connector meldet ihn laufend | Spieler, freie Plätze, bereit |

Ausgewählt wird mit einem **`LabelSelector` wie in Kubernetes**: `matchLabels` und `matchExpressions` (`In`, `NotIn`, `Exists`, `DoesNotExist`), dazu dieselbe Textform (`game=bedwars,mode in (solo,duo),!beta`) für CLI und `Selector.parse`. Unter den Treffern entscheidet der Status, etwa die Instanz mit den meisten freien Plätzen. Label-Schlüssel sind frei; ein Netzwerk beschreibt seine einmal als Effect Schema, damit Tippfehler in Code und CLI auffallen. Eine Kurzform ohne `matchLabels` gibt es bewusst nicht, weil ein freier Schlüssel sonst mit ihr kollidieren könnte. Annotations übernehmen wir nicht; was sich ändert, ist Status.

Dieselben Selektoren wählen überall: wohin ein Spieler geht, wohin eine Revision geht, was Dashboard und Browser zeigen, welche Instanzen eine Server-Liste beantworten. **Hostnamen** sind Einträge des Netzwerks von Hostname zu Selektor (`bedwars.meinnetz.g.minekube.net` zu `game=bedwars`); der Einstieg des Netzwerks zeigt auf einen Selektor oder fragt das Routing. Velocity behält seine Namen in `velocity.toml`; der Connector löst jeden über einen Selektor auf.

### Route: eine Frage, drei Antworten

Überall, wo das Netz nicht weiß, wohin mit einem Spieler (Join, Server weg, Kick, im Wartesaal), stellt es **eine** Frage mit dem Grund als Tagged Union, und die Antwort ist Daten:

| Antwort | Bedeutung |
|---|---|
| `Route.To(selector)` | Zu einer passenden Instanz. Ob das innerhalb der Sitzung geschieht (gleicher Proxy, Velocity) oder per `Transfer` (anderer Host, anderes Netzwerk), entscheidet das System. „Reconnect“ ist `To` auf dieselbe Instanz |
| `Route.Hold` | Halten, bis etwas eintritt, mit Zeitlimit und Folgeantwort. Gehalten wird dort, wo der Spieler ist: im Proxy (übersteht auch Abstürze), sonst im Wartesaal des Relays |
| `Route.Kick(message)` | Trennen, mit Nachricht |

```ts
import { Route, Routing } from "@minekube/network";

export default Routing.make((player, reason) =>
  Match.valueTags(reason, {
    Join: () => Route.To({ matchLabels: { stage: "lobby", "minekube.com/region": player.region } }),
    Lost: ({ instance }) => Route.Hold.until(instance, { timeout: "30 seconds", then: Route.To({ matchLabels: { stage: "lobby" } }) }),
    Kicked: ({ message }) => Route.To({ matchLabels: { stage: "lobby" } }, { message }),
  }),
);
```

- **Ein Routing-Bundle für jede Netzwerkform.** Es läuft auf Cloudflare und gilt, ob das Netzwerk Velocity, den Minekube-Proxy oder nur Paper nutzt; für Velocity übersetzt unsere TS-Bibliothek eine `Route` in Velocitys `RedirectPlayer`, dessen API unverändert bleibt.
- **Offline-Antworten aus dem Bundle.** `Route.Hold.until(…, then: …)` ist schon Daten; der Proxy cacht genau diese Werte und nutzt sie, wenn Cloudflare nicht erreichbar ist. Ein eigenes Regelwerk gibt es nicht.
- **Der Eingang ist schon eine Route** (entschieden am 6. Dezember): Jedes Netzwerk hat statische Routen von Hostname zu Selektor, die blanke Adresse (`@`) ist der Eingang, Standard `minekube.com/entry=true`, im Stack `Minekube.Route` (gebaut). Das Routing-Bundle beantwortet dieselbe Frage dynamisch; ohne Antwort gilt die statische Route. Siehe [projects.md](projects.md#routen-hostnamen-und-eigene-domains).
- **`Sessions` hat zwei Aktionen:** `sessions.route(player, route)` und `sessions.send(player, packet)`. Ein Game vor einem Neustart ruft `sessions.route(player, Route.Hold)`.

### Revision: alles, was ausgerollt wird

Eine **Revision** ist unveränderlicher, inhaltsadressierter Inhalt, der einem **Selektor** zugewiesen wird. Jede passende Instanz gleicht sich an (Soll-Zustand, kein Push); eine später gestartete Instanz bekommt die aktuelle Revision ihres Selektors von selbst. Zurückrollen heißt, die vorige Revision zuzuweisen; Canary heißt, erst `kanal=canary`, dann einen Anteil, dann alle, mit automatischem Stopp bei auffälligen Joins oder Fehlern. Eine Projekt-Revision enthält Games, Proxy-Bundles und Routing; jede Instanz nimmt sich den Teil, der zu ihrer Plattform passt.

Derselbe Weg trägt, was wir ausrollen: Paket-Tabellen für Proxy und Wartesaal sind eine Revision an alle Proxys, unser `/browser` ist eine Revision an Instanzen, deren Betreiber `kanal=minekube` gesetzt haben; der „Opt-in-Kanal“ ist damit nur ein Label. Native Releases (Connector, Runtime-JARs, Proxy) bleiben der einzige Sonderweg.

```
mk deploy prod                              # die Stage prod des Stacks: seine Deployments, etwa on: "*"
mk versions deploy <id> --selector game=bedwars   # eine Version an einen Selektor, wie kubectl -l
mk versions deploy <id> --batch 20%         # in Wellen (geplant), siehe projects.md
mk instances list -l minekube.com/region=eu-central
```

### Was dadurch wegfällt

| Vorher | Jetzt |
|---|---|
| Server-Name, Pool, Gruppe zum Ausrollen, Status-Snapshot, Filter im Browser | Labels, Selektoren und Status |
| Vier Routing-Fragen, Antworten `To`, `Reconnect`, `Transfer`, `Hold`, Aktionen `connect`, `reconnect`, `transfer`, `hold`, Wartesaal und Fallback-Raum als getrennte Begriffe, ein Regelwerk | Eine Frage, `Route.To`, `Route.Hold`, `Route.Kick`, `sessions.route` |
| Fünf Ausrollwege, Opt-in-Kanal | Revision an einen Selektor |
| Bestätigungslink, `mk login`, Anmeldung im Minekube-Client | Ein Ablauf mit kurzem Code, dazu Tokens für CI |

## Grundsätze

1. **Erreichbarkeit gehört jedem Endpunkt.** Ein Endpunkt ist alles, was die Serverseite des Minecraft-Protokolls spricht. Jeder bekommt denselben Connector und ist auf demselben Weg erreichbar; kein Endpunkt-Typ ist Voraussetzung für einen anderen.
2. **Kein zweiter Prozess, wo er nicht überlebt.** Der Connector läuft immer im Prozess der Plattform; den Minekube-Proxy als eigenen Prozess gibt es nur, wo er unabhängig von Paper lebt. Hosting-Panels mit einem Container pro Server (Pterodactyl, Pelican und die meisten Hoster) beenden beim Ende von Java alle Prozesse im Container ([pid_namespaces(7)](https://www.man7.org/linux/man-pages/man7/pid_namespaces.7.html)); ein Begleitprozess würde dort nichts überleben, sondern nur RAM kosten.
3. **Die echte API ist der Vertrag, pro Plattform.** Paper-Code bekommt Paper-Typen, Velocity-Code Velocity-Typen, beide aus den JARs generiert. Keine gemeinsame Schicht über Plattformen, wie in der [Game-Runtime](runtime.md).
4. **Kein Feature-Code in nativen Schichten.** Connector, Runtimes, Relay und Wartesaal sind Mechanik. `/lobby`, Warteschlangen und Kick-Verhalten sind Code des Netzwerks.
5. **Relays sind dumme Leitungen.** Sie lesen den Hostnamen, reichen Bytes weiter und führen keinen Kundencode aus. Wer eines betreibt, sieht trotzdem Spieler-IPs und könnte Clients einen falschen Server zeigen; wer Relays für fremde Netzwerke betreiben darf, ist eine Vertrauensfrage (siehe [Community-Relays](#community-relays)).
6. **Netzwerke sind eigenständig.** Ein Netzwerk läuft auf eigener Hardware mit offenem Code; Minekube liefert, was allein schwer ist: Erreichbarkeit, Schutz, Bedrock, Wartesaal, Auffindbarkeit (siehe [Wer was kontrolliert](#wer-was-kontrolliert)).
7. **Wir bauen auf derselben Basis wie alle.** Minekubes eigene Netzwerk-Features (Routing für Wartesaal und Rückweg nach einem Kick, Aufwecken, Warteschlangen, Routing zwischen Netzwerken) sind Effect-Bundles gegen dieselben öffentlichen SDKs und Runtimes, die jedes Netzwerk bekommt. Sie sind offen, lassen sich ändern oder ersetzen, und es gibt keinen privaten Pfad für uns. Fehlt uns etwas, ist es eine Lücke der Plattform und wird für alle geschlossen.
8. **Was wir selbst ausrollen, gehört nicht auf den Server des Betreibers.** Beim Betreiber läuft ein kleiner, stabiler Kern (Connector, Runtime), der Fähigkeiten aushandelt, damit alte Versionen lange weiter funktionieren. Unsere Features laufen als Bundles auf Cloudflare (Dynamic Workers, Durable Objects) oder auf Minekube-Endpunkten, und dort rollen wir sie selbst aus. Code im Prozess eines Betreibers ändert sich nur, wenn er neu veröffentlicht, oder über einen Opt-in-Kanal mit signierten Revisionen, stufenweisem Ausrollen und automatischem Zurückrollen. Die Ausnahme sind Teile, die Mojang folgen müssen (Geyser, ViaVersion); für sie lohnt dieser Kanal.

## Aufbau

```mermaid
flowchart TB
    Java["Vanilla Java<br/>TCP"]
    MkClient["Minekube-Client<br/>iroh, übersteht Netzwechsel"]
    Bedrock["Bedrock<br/>NetherNet = WebRTC"]
    Browser["Browser<br/>später"]
    subgraph Minekube
        Relay["Relay<br/>Hostname lesen · Ping-Snapshots · Wartesaal<br/>mit eingebautem iroh-Relay"]
        CF["Cloudflare<br/>Discovery · Zugriff · DNS · Bedrock-Signalisierung<br/>Revisionen · Netzwerk-Zustand · Live-View"]
    end
    subgraph Endpunkt["Endpunkt beim Betreiber (jeder Typ gleich)"]
        Connector["Connector<br/>Rust + iroh, im Prozess"]
        Platform["Velocity · Paper · BungeeCord · Minekube-Proxy"]
        Runtime["Runtime<br/>Effect-Bundles, Typen aus der echten API, Hot Reload"]
        Connector -->|"lokale Netty-Verbindung"| Platform
        Platform --- Runtime
    end
    Java -->|"TCP, DNS"| Relay
    Browser -->|"WebSocket"| CF
    CF -->|"TCP connect()"| Relay
    Relay -->|"iroh/QUIC, ein Stream pro Spieler"| Connector
    MkClient -->|"iroh, meist direkt"| Connector
    Bedrock -->|"HTTPS :443"| CF
    Bedrock -->|"WebRTC über Cloudflare TURN oder direkt"| Connector
    Connector <-->|"Discovery, Revisionen, Zustand"| CF
```

| Teil | Läuft wo | Aufgabe |
|---|---|---|
| **Connector** | Im Prozess jedes Endpunkts: per FFM als native Bibliothek in der JVM (Paper, Velocity, BungeeCord), direkt im Minekube-Proxy | Hält eine iroh-Verbindung zu den Relays, nimmt Spieler-Streams an und reicht sie als lokale Netty-Verbindung in die Plattform, mit der echten Client-IP. Wählt andere Endpunkte des Netzwerks per Schlüssel an. Antwortet auf Bedrock-Signalisierung. Die Netty-Injektion gibt es schon in [`connect-java`](../vendor/connect-java) für Paper, Velocity und BungeeCord; neu ist der Transport (iroh statt `jvm-libp2p`) und dass es eine Implementierung für alle Sprachen ist |
| **Relay** | Minekube-VPS in einigen Regionen, oder beim Betreiber für sein eigenes Netzwerk | Nimmt Java-TCP an, liest den Hostnamen aus dem Handshake, wählt einen gesunden Einstiegs-Endpunkt und reicht die Bytes per iroh weiter. Beantwortet Server-Listen-Pings aus Snapshots. Betreibt den [Wartesaal](#der-wartesaal) und einen iroh-Relay-Dienst für Endpunkte ohne ausgehendes UDP. |
| **Runtime** | In jeder programmierbaren Plattform | Lädt Effect-Bundles, tauscht sie beim Speichern, räumt Listener und Befehle am Ende einer Revision ab. `apps/runtimes/core` ist der gemeinsame Kern, `apps/runtimes/paper`, `apps/runtimes/velocity` und `apps/runtimes/fabric` gibt es |
| **Cloudflare** | Workers, Durable Objects, DNS | Siehe [Was auf Cloudflare liegt](#was-auf-cloudflare-liegt) |

## Ein Join

```mermaid
sequenceDiagram
    participant C as Java-Client
    participant R as Relay
    participant CF as Cloudflare
    participant E as Connector + Velocity
    participant N as Netzwerk-Code
    C->>R: Handshake "play.a.net"
    R->>CF: Einstieg für a? (im Relay gecacht)
    CF-->>R: Schlüssel K1, K2 (gesund)
    R->>E: iroh-Stream zu K1, mit Client-IP
    C->>E: Bytes laufen durch, das Relay versteht nichts
    E->>E: Login im Online-Modus (Mojang)
    E->>N: Pre-Login: darf er? wohin?
    N-->>E: Lobby
    E-->>C: im Spiel
```

1. **Name:** `play.netz.de` ist ein CNAME auf `netz.g.minekube.net`; der zeigt auf Relays nahe am Netzwerk, später optional per Anycast. Mit öffentlicher IP und eigenem DNS geht es auch ganz ohne Relay.
2. **Relay:** Hostname lesen, Einstiegs-Endpunkte des Netzwerks aus dem Cache, einen gesunden wählen, Stream öffnen. Ist keiner erreichbar, übernimmt der Wartesaal.
3. **Connector:** reicht den Stream als lokale Verbindung in die Plattform. Den Login macht die Plattform selbst; Velocity mit Modern Forwarding zu seinen Backends, Paper allein im Online-Modus.
4. **Netzwerk-Code:** entscheidet im Pre-Login, ob der Spieler darf und wohin er kommt, auf der Plattform, die der Einstieg ist.
5. **Bedrock:** Signalisierung per HTTPS auf einem Worker; der Connector des Einstiegs antwortet mit einer Adresse bei Cloudflare TURN oder seiner eigenen, wenn er direkt erreichbar ist. Übersetzt wird am Einstieg, heute mit Geyser als Plugin, später mit Geyserite; ab dort ist ein Bedrock-Spieler eine Java-Sitzung.
6. **Minekube-Client:** verbindet sich per iroh direkt mit dem Connector, meist ohne Umweg über das Relay, und überlebt Netzwechsel.
7. **Browser (später):** spricht das Protokoll per WebSocket mit einem Worker, der per TCP-`connect()` zum Relay verbindet. Für das Relay ist das ein Java-Client wie jeder andere.

## Formen von Netzwerken

> **Simpel:** Nur Paper-Server mit `Transfer` über Minekube-Hostnamen und Zustand in Durable Objects; Velocity, wo ein Netzwerk es schon hat.
> **Ideal:** Dazu der Minekube-Proxy überall, wo er unabhängig von Paper lebt.

```mermaid
flowchart LR
    subgraph A["Netzwerk A: mit Velocity"]
        RA["Relay"] --> V["Velocity<br/>+ Runtime"]
        V --> L["Paper lobby<br/>gleicher Host"]
        V -->|"per Schlüssel"| AR["Paper arena<br/>anderer Host, hinter NAT"]
        V -->|"per Schlüssel"| AK["Paper arena-2<br/>von Akua"]
    end
    subgraph B["Netzwerk B: ohne Proxy"]
        RB["Relay"] --> PL["Paper lobby<br/>+ Runtime"]
        PL -.->|"Transfer zu arena.b.g.minekube.net"| RB2["Relay"]
        RB2 --> PA["Paper arena<br/>+ Runtime"]
    end
```

- **Mit Velocity** bleibt Velocity der Proxy. Neu ist, dass Velocity seine Backends über den Connector per Schlüssel erreicht: Paper-Server dürfen auf anderen Hosts hinter NAT stehen, ohne VPN und ohne offene Ports. Stürzt ein Backend ab, hält Velocity die Spieler, und der Netzwerk-Code schickt sie weiter.
- **Ohne Proxy** ist jeder Paper-Server ein eigener Einstieg mit eigenem Hostnamen. Gewechselt wird per `Transfer` (ab 1.20.5) über das Relay. Stürzt ein Server ab, fliegen seine Spieler; neue Joins landen im Wartesaal.

**Welche Form?** Velocity ist kein Muss. Wenn dieselbe Revision auf alle Game-Server ausgerollt wird, sind „globale“ Befehle wie `/lobby` einfach Teil jeder Revision, und was mehrere Server teilen (Partys, Warteschlangen, Chat über Server hinweg), liegt in Durable Objects.

| | Nur Paper, Zustand auf Cloudflare | Mit Minekube-Proxy beim Server | Mit Velocity |
|---|---|---|---|
| Für wen | **Standard für neue Netzwerke**, auch auf Panels | Wo der Proxy unabhängig von Paper lebt: VM, Kubernetes, Akua-Hosting, der Hub | Bestehende Netzwerke; wer Velocitys API und Plugins will |
| Backend stürzt ab | Spieler fliegen, neue Joins landen im Wartesaal | Fallback-Raum im Proxy hält sie | Velocity hält sie |
| Wechsel zwischen Servern | `Transfer` über das Relay, mit Mojang-Prüfung (Dauer misst Versuch 3) | Auf demselben Host ohne neuen Login, sonst `Transfer` | Ohne neuen Login |
| Clients vor 1.20.5 | Kein Wechsel | Proxy zu Proxy per iroh | Geht |
| Single Point of Failure | Keiner | Pro Host | Velocity |
| Kosten | Nichts extra | Einige zehn MB (Ziel, zu messen) | Eine JVM; unsere Dev-Velocity belegte über 2 GB RSS bei 1 GB Heap |
| Chat-Signaturen | Bleiben intakt | Bleiben intakt (Durchreichen nach dem Login) | Machen bei Proxys oft Ärger |

**Globale Netzwerke** gehen in jeder Form: mehrere Velocities, je eine pro Region, mit denselben Bundles; oder nur Paper-Server in allen Regionen mit Workers und Durable Objects, die ohnehin global sind und den Zustand eines Spielers nahe bei ihm halten. Abwägen muss jeder Betreiber selbst; der öffentliche Skill und `mk init` fragen nach Größe, Hosting und Clients und empfehlen eine Form.

## Was passiert, wenn …

| Fall | Ergebnis |
|---|---|
| Spieler wechselt das Netz (WLAN, Mobil) | Vanilla: Die TCP-Verbindung zum Relay bricht, der Spieler verbindet neu. Minekube-Client: bleibt verbunden (siehe [Netzwechsel](#netzwechsel)) |
| IP des Endpunkts wechselt (Router zu Hause, Umzug) | Bleibt verbunden; iroh verschiebt die Verbindung zwischen Relay und Connector |
| Paper-Backend hinter Velocity stürzt ab | Velocity hält die Spieler, der Netzwerk-Code schickt sie in eine andere Lobby oder in den Wartesaal |
| Paper ohne Proxy stürzt ab | Spieler fliegen; neue Joins landen im Wartesaal, bis der Server zurück ist |
| Geplanter Neustart oder Update | Die Runtime schickt Spieler vorher per `Transfer` in den Wartesaal, der schickt sie zurück; für Spieler ab 1.20.5 unsichtbar |
| Server schläft | Der Join landet im Wartesaal, Akua weckt den Server, `Transfer` zurück |
| Ein Relay fällt aus | Sitzungen darüber sind weg; neue Joins gehen wieder, wenn DNS umschaltet (60 s TTL plus Caches), mit Anycast sofort |
| Cloudflare fällt aus | Java-Joins laufen aus Caches in Relay und Connector weiter; Bedrock-Joins, Revisionen und Dashboard warten |

## Namen, IPs und Relays

> **Simpel:** Ein paar Hetzner-VPS als Relays, DNS des Netzwerks auf das Relay seiner Region, der Connector verbindet sich mit dem nächsten.
> **Ideal:** Relay-Wahl nach gemessener Latenz, DNS folgt automatisch; Anycast als bezahlte Stufe; der Minekube-Client verbindet direkt per iroh.

Ein Spieler tippt nie eine IP, sondern einen Namen, und DNS entscheidet, wohin er führt:

| Spieler tippt | DNS | Wer annimmt |
|---|---|---|
| `meinnetz.g.minekube.net` | IPs des Heim-Relays des Netzwerks | Relay, per iroh weiter zum Connector |
| `play.meinnetz.de` als CNAME | `meinnetz.g.minekube.net` | dasselbe, mit eigener Domain |
| `play.meinnetz.de` als A-Eintrag | IP des Netzwerks selbst | der Endpunkt direkt, ohne Minekube |

- **Alle Netzwerke teilen die wenigen IPs unserer Relays.** Der Handshake trägt den getippten Namen, wie SNI bei HTTPS; das Relay schlägt nach, welcher Connector dazu gehört. Ein Netzwerk braucht weder eine öffentliche IP noch einen offenen Port. Das ist das heutige Connect mit `*.g.minekube.net`, mit neuem Transport und für jeden Endpunkt-Typ.
- **Die ganze Sitzung läuft durch das Relay**, nicht nur der Einstieg. Anders als bei [Passage](#von-passage-gelernt) gibt es keinen Login am Einstieg und keinen `Transfer` an die IP eines Backends; das würde öffentliche IPs bei den Backends verlangen und das Sicherheitsnetz des Wartesaals aufgeben.
- **Wählen per Schlüssel.** Das Relay öffnet den Stream zum Connector über dessen Schlüssel. Möglich ist das, weil der Connector vorher von innen eine Verbindung zu seinem Heim-Relay aufgebaut hat (der iroh-Relay-Dienst steckt in unserem Relay); darüber laufen die ersten Pakete, danach entsteht per Hole Punching der direkte Weg. Weil unser Relay eine öffentliche IP hat, gelingt der praktisch immer.
- **Niedrige Latenz durch die Wahl des Relays, nicht durch Anycast.** Die Strecke Spieler zu Server ist fest; ein Relay nahe am Server liegt fast auf ihr und kostet wenige Millisekunden Umweg. Der Connector misst beim Start die Latenz zu allen Relays und nimmt das nächste als Heim-Relay; der DNS-Eintrag des Netzwerks zeigt auf genau dieses. Ein Server in Frankfurt wird über Falkenstein erreicht, auch von Spielern in den USA, deren Daten ohnehin nach Frankfurt müssen.
- **Wo die Relays stehen:** ein dummes Relay braucht einige zehn MB RAM, also kleine VPS statt Fly: Hetzner (Falkenstein, Nürnberg, Helsinki, Ashburn, Hillsboro, Singapur; ab etwa 4 € im Monat, in der EU 20 TB inklusive), Vultr oder OVH für weitere Regionen (São Paulo, Sydney, Tokio, Johannesburg; etwa 5 bis 6 $). Acht bis zehn Regionen liegen grob bei 50 € im Monat, geschätzt nach Listenpreisen. Anycast nur später für schnellen Ausfallschutz, über eigene IPs per BGP (Vultr unterstützt das) oder Spectrum; Fly braucht es dafür nicht.
- **Direkter Modus** ist eine Option für Betreiber, die uns nicht im Weg haben wollen. Dort gibt es kein Sicherheitsnetz von Minekube; das ist ihre Entscheidung.
- **Bandbreite kostet nur dort, wo ein Netzwerk uns braucht** (hinter NAT oder mit verborgener IP). Spieler mit dem Minekube-Client verbinden sich per iroh meist direkt. Wächst ein Netzwerk über ein Kontingent hinaus, ist das die natürliche bezahlte Stufe, zusammen mit DDoS-Schutz und Anycast.

## Instanzen und Anmeldung

> **Simpel:** Labels aus der Plugin-Konfiguration, Bestätigungslink, Registry auf Cloudflare, Hostnamen unter dem Netzwerk.
> **Ideal:** Labels von Akua beim Start, typisierte Label-Schemas pro Netzwerk, Hostnamen und Aliase im Dashboard.

Im Code stehen Selektoren; der Schlüssel ist die Identität darunter (siehe [Labels und Selektoren](#labels-und-selektoren-wie-in-kubernetes)).

- **Hierarchie:** Workspace (Team oder Konto), darin Netzwerke (Projekte), darin Instanzen mit je einem Schlüssel und ihren Labels. Die Registry liegt auf Cloudflare; Relays und Connectoren cachen sie.
- **Schlüssel wechseln, Labels bleiben:** Neu aufsetzen, umziehen oder Schlüssel austauschen ändert keinen Code.
- **Andere Netzwerke** über ihren Hostnamen oder einen Selektor mit Netzwerk (`netz-b`, `game=arena`); ob das Ziel Spieler aus deinem Netzwerk annimmt, entscheidet dessen Routing.

**Anmelden ohne Konfiguration**, wie beim heutigen Connect:

1. Plugin installieren, Server starten. Der Connector erzeugt seinen Schlüssel und liest seine Labels aus der Konfiguration; ohne sie hat er nur die System-Labels.
2. Er gibt einen Link mit kurzem Code aus, wie bei einer Geräteanmeldung; wer ihn eingeloggt öffnet, ordnet die Instanz seinem Workspace und Netzwerk zu. Derselbe Ablauf gilt für `mk login` und den Minekube-Client; für CI gibt es Tokens.
3. Die Instanz ist über Selektoren und die Hostnamen des Netzwerks erreichbar.

Labels allein geben keine Rechte: Der Schlüssel muss zum Netzwerk gehören. Hostnamen direkt unter `g.minekube.net` sind global eindeutig und gehen an das Netzwerk, das sie zuerst beansprucht; Hostnamen unter dem Netzwerk (`bedwars.meinnetz.g.minekube.net`) kennen keine Konflikte. Umbenennen lässt den alten Hostnamen eine Weile als Alias stehen.

**Routen** (gebaut am 8. Dezember). Ein Netzwerk hat Routen: Hostname zu Selektor, und der Eingang ist die Route des Hostnamens `@`. Jede Route ist eine Ressource im Stack, `Minekube.Route(id, { network, hostname: "@", to: instanz | selektor })`, eine je Hostname, damit mehrere Stacks je ihren beanspruchen können; die API lehnt Konflikte ab (`PUT /v1/networks/:network/routes/:hostname`, `mk route`). Ohne Route bleibt der Eingang das Label `minekube.com/entry=true`, und `<label>.<netz>` ohne Route fällt auf die verwaltete Instanz dieses Namens zurück. Das Relay fragt die Routen wie heute die Eingänge ab und cacht sie; was danach mit dem Spieler geschieht, entscheidet das Routing-Bundle (siehe [Route: eine Frage, drei Antworten](#route-eine-frage-drei-antworten)). Die Einzelheiten stehen in [projects.md](projects.md#routen-hostnamen-und-eigene-domains).

## Rechte: Primitive statt Regeln

Wer wen wohin routen darf, legen wir nicht fest. Jedes Netzwerk baut seine Regeln selbst, als Routing-Bundle; wir liefern nur Primitive, die stimmen müssen, weil sich niemand sie selbst bauen kann:

1. **Identität.** Jede Instanz hat einen Schlüssel, und die Registry sagt verbindlich, zu welchem Netzwerk er gehört. Labels geben keine Rechte.
2. **Die Netzwerkgrenze.** Ein Connector nimmt Streams nur von Minekube-Relays und von Instanzen seines eigenen Netzwerks an. Das ist die einzige feste Regel; ohne sie wäre keine andere sicher. Ein `Transfer` an einen öffentlichen Hostnamen geht immer, wie ein Link; ob das Ziel den Spieler nimmt, entscheidet das Ziel.
3. **Geprüfte Fakten in der Frage.** Die Routing-Frage trägt nur, was stimmt: UUID und Name nach der Mojang-Prüfung, Client-IP aus der Präambel des Relays, den getippten Hostnamen und die Herkunft.
4. **Herkunft, die man nicht fälschen kann.** Schickt eine Instanz einen Spieler per `Transfer` weiter, legt sie ein Cookie ab: ein Token, das sie mit ihrem Schlüssel signiert ([Instanz-Tokens](#jedes-netzwerk-ist-ein-oidc-issuer)). Das Ziel prüft es über die JWKS des Absender-Netzwerks und bekommt `from` als Netzwerk und Instanz. Ohne gültige Signatur ist `from` leer, nie geraten. Kein zentraler Dienst stellt dafür Tickets aus.
5. **Ablehnen.** `Route.Kick(message)`, an jeder Stelle, an der die Frage gestellt wird.
6. **Eigener Zustand.** Listen, Bans und Einladungen liegen im Durable Object des Netzwerks, das sein Routing ohnehin nutzt.

Die Probe, ob die Primitive reichen: Whitelist, Bans, „nur Spieler aus dem Hub“, ein Partner-Netzwerk, das Spieler direkt schicken darf, und ein ganz offener Server sind jeweils ein paar Zeilen Routing ohne eine neue Funktion von uns. Freigaben zum direkten Anwählen fremder Instanzen, Rollen im Workspace über „Besitzer“ hinaus und globale Bans bauen wir erst, wenn jemand sie braucht; die Relays haben nur eine Notbremse gegen Angriffe auf das ganze System.

### Zugriff und Rollen: `@minekube/permissions`

*Entschieden am 8. Dezember 2026; Schritt A (Rollen von Netzwerken und der API) und Schritt B (Hosts gehören Konten, zweiseitige Freigaben) sind gebaut.* Wer im Netzwerk was darf, die Rechte der *Betreiber* und ihrer Werkzeuge, ist ein festes Modell von uns, das Entwickler deklarativ schreiben: Sie sagen nur, wer welche Rolle auf ihrem Netzwerk hat. Das ist keine Routing-Politik; die Rechte der Spieler bleiben Sache des Routing-Bundles der Netzwerke (siehe oben).

- **Das Modell** (`apps/platform/api/src/Access.ts`, die Wörter in `packages/platform/network/src/Access.ts`). `@minekube/permissions` ist eine beziehungsbasierte Engine (Zanzibar-Stil) in Effect für Durable Objects; die API ist ihr einziger Ort für „wer darf was". Objekte: `api` (eines), `account`, `network`, `instance` (ein Mitgliedsschlüssel), `oidc_rule`. Rollen eines Netzwerks: `uses` (ein Host, auf dem es seine Instanzen laufen lässt, nur für `host:<id>`), `owner`, `admin` (ein Owner ist es), `deployer` (ein Admin ist es: Versionen veröffentlichen, ausrollen, Routen), `allocator` (ein Admin ist es, und die eigenen Server des Netzwerks: verwaltete Instanzen anlegen, ändern, löschen) und `join` (wer Server hereinbringen darf: eine OIDC-Regel oder die Server eines anderen Netzwerks, also Freunde). Rollen der API: `admin` (nur OIDC-Regeln, nie ein Konto; die Betreiber aus `MINEKUBE_OPERATORS` nur, solange keine OIDC-Regel der API die Rolle hat: sie richten die API ein, danach lässt die Deployment-Pipeline ihre eigene OIDC-Regel mit `admin` herein) und `login_server` (welche Server Login-Codes ausgeben, nur `servers:<netz>`: die verwalteten Instanzen eines Netzwerks und die, die es eingeladen hat, nie Server, die eine Rolle `join` hereinließ). Ein Konto ist nie Admin der API: Seine Sitzung kommt aus dem Code eines Login-Servers, und wer auf einen Login-Server deployt, kann sich damit als jedes Konto anmelden. **Die Deployer von `play` (und jedes Netzwerks mit `login_server`) können also jedes Konto übernehmen**; Admins melden sich deshalb nur mit einem Token ihrer OIDC-Regel an (`MINEKUBE_API_TOKEN`). Ein Präfix einer OIDC-Regel endet auf `:` oder `/`, damit `repo:acme/` nie `repo:acme-evil/…` trifft; ein Token eines Mitglieds gilt höchstens 10 Minuten. Subjekte: Konten, `oidc_rule:<netz>/<id>#match` und `network:<netz>#instance`. Höchstens 1000 Tupel je Netzwerk und 100 OIDC-Regeln; ein Netzwerk behält mindestens einen Owner.
- **Entwickler deklarieren Rollen,** sie definieren keine Typen oder Relationen: `Minekube.Access(id, { network, role, subjects })` (ohne `network`: die Rollen der API, nur für deren Admins), `Minekube.Oidc(id, { network, issuer, subject })` oder `subjectPrefix` für CI ohne statische Tokens, `Minekube.player(name)`, `Minekube.serversOf(network)`. Eine Ressource schreibt und entfernt genau die Tupel, die sie deklariert, in einem `PATCH` aus dem Unterschied zu dem, was sie vorher gab. Spiellogik (Ränge, Baurechte) bleibt im Spiel. Eine Fähigkeit auf allen drei Wegen: `GET` und `PATCH /v1/networks/:network/access` (`{adds, removes}`, idempotent, antwortet, was sich änderte), `GET .../access/check?role=&subject=`, `PUT|GET|DELETE /v1/networks/:network/oidc-rules/:id` und `GET .../oidc-rules`, dieselben für die API unter `/v1/access` und `/v1/oidc-rules`, `GET /v1/players/:name` (das Konto eines Minecraft-Namens); `mk access list|add|remove|check`, `mk oidc set|remove|list`; und im Stack `Minekube.Access`, `Minekube.Oidc`. Schreiben dürfen Owner und Admins (Owner nur der Owner); Rollen eines Netzwerks, dessen Besitzer ein Konto ist, sind seit der Umstellung Tupel (`network#owner`).
- **Speicher und Kosten.** Die Tupel eines Netzwerks liegen in dessen eigenem Durable Object, in derselben SQLite-Transaktion wie sein Zustand (`Sqlite.shard`, `transactions: "joined"`; ein fehlgeschlagener Commit macht den Cache der Engine mit `invalidate` ungültig). Die Tupel der API liegen im `Accounts`-Objekt. Ein kalter `check` ist eine Abfrage (die Tupel des Netzwerks), ein warmer keine; ein Schreiben eines Tupels sind zwei Zeilen (das Tupel, sein Outbox-Eintrag), dazu das spätere Löschen des Eintrags. Der Index „welche Netzwerke gehören diesem Konto" (`GET /v1/account/networks`, früher `owns:`) ist der Reverse-Index der Engine im `Accounts`-Objekt, den die Outbox des Netzwerks füttert; der Worker liefert sie aus (ein Aufruf eines Objekts je Schritt, nie ein Objekt über das andere), idempotent über die Wasserstandsmarke je Quelle.
- **Die Vertrauensregel des Stacks** (`TrustServers`, früher die Aktion `join` in `Minekube.Rule`) und die Login-Rolle sind Rollen dieses Modells: `join` für `oidc:<regel>` oder `servers:<netz>`, `api#login_server` für `servers:<netz>`. `Minekube.Rule`, `mk trust` und `/v1/trust` gibt es nicht mehr; was gespeichert war, ist beim ersten Start des Objekts umgezogen (`apps/platform/api/src/Migrate.ts`): der Besitzer eines Netzwerks wurde `network#owner`, jede Regel eine OIDC-Regel mit `join`, eine Regel für alle Server eines anderen Netzwerks ein `join` für `servers:<netz>`, und die Mitgliedschaft behält, welche Rolle sie hereinließ. Eine Regel für einen einzelnen Server oder einen Teil der Server eines anderen Netzwerks fällt weg, statt mehr hereinzulassen; ihr Netzwerk gibt sie mit `servers:<netz>` neu, wenn es das will.
- **Gespeicherte Tupel sind Entscheidungen; was ein Token beweist, kommt pro Anfrage** als kontextuelle Tupel, die nie gespeichert werden: die Instanz eines Mitglieds, der Treffer einer OIDC-Regel. Mitgliedschaften, Sitzungen und Anmeldungen bleiben, wie sie sind.
- **Hosts gehören Konten** (`host#owner@account`, gebaut): jeder gibt seinen Host für sein Netzwerk frei, ohne Admin; die Einzelheiten stehen in [cloud-games.md](cloud-games.md#hosts-gehören-konten).
- **Rechte sagen, wer; eine Freigabe ist Daten** (entschieden und gebaut am 8. Dezember). Der Eigentümer eines Hosts schreibt `host#owner`, der Admin des Netzwerks `network#uses@host`, und eine Instanz läuft nur mit beiden. Die Limits der Freigabe (`maxRunning`, `maxMemoryMiB`, `maxVolumeMiB`, `maxInstances`, Wake-Modi, Plattformen, `until`) stehen nie in Tupeln; wie gewünschter und wirksamer Zustand, Entzug und die `priority` einer Instanz zusammenspielen, steht in [cloud-games.md](cloud-games.md#freigaben-und-limits-einwilligung-von-beiden-seiten).

### Jedes Netzwerk ist ein OIDC-Issuer

*Festgelegt am 5. Dezember 2026.* Die Identität aus Punkt 1 soll auch außerhalb von Minekube prüfbar sein, mit Standardwerkzeugen und ohne dass jemand bei uns anfragt. Dafür ist jedes Netzwerk ein OpenID-Connect-Issuer, den die Registry hostet:

- **Issuer und Schlüssel.** Der Issuer ist `https://<api>/n/<netzwerk>`. Darunter liegen `/.well-known/openid-configuration` und die JWKS, beide aus dem Durable Object des Netzwerks. Die JWKS enthält den Schlüssel jeder Instanz des Netzwerks (Ed25519, `alg: EdDSA`, `kid` gleich der Instanz-ID) Später kommt ein eigener Schlüssel des Netzwerks dazu (ES256, aktiv und auslaufend rotiert) für Aussagen, die das Netzwerk selbst macht.
- **Instanz-Tokens.** Eine Instanz signiert ihre Tokens selbst mit ihrem iroh-Schlüssel: `iss` ist das Netzwerk, `sub` die Instanz, `aud` der Empfänger, gültig wenige Minuten. Dafür braucht es keine Anfrage und kein Secret. Ein Token gilt, solange der Schlüssel in der JWKS steht. Verlässt die Instanz das Netzwerk oder zieht sie um, gilt es nach Ablauf des JWKS-Caches nicht mehr. Der Cookie beim `Transfer` ist ein solches Token. Eigene Dienste eines Netzwerks prüfen damit, welche Instanz sie aufruft.
- **Federation nach innen.** Statt eines statischen Beitritts-Tokens kann ein Server das Token zeigen, das seine Umgebung ihm ohnehin gibt: das Service-Account-Token eines Kubernetes-Pods oder das OIDC-Token einer GitHub Action. Das Netzwerk hält dafür OIDC-Regeln (`mk oidc set`): Issuer, Audience und Subject (genau oder als Präfix), dazu optional das Key-Set des Issuers für einen, den die Registry nicht erreicht (etwa den Service-Account-Issuer eines privaten Clusters). Labels, die eine so beigetretene Instanz bekommt, kommen später dazu. Die Instanz schickt das fremde Token in einer Anfrage, die sie mit ihrem Schlüssel signiert. Die Registry prüft das Token über die JWKS des fremden Issuers. Trifft eine Regel, der das Netzwerk die Rolle `join` gegeben hat (`mk access add join oidc:<regel>`), wird der Schlüssel Mitglied. Auf dem Server liegt kein Secret von uns. `mk claim` mit Einmal-Code bleibt der Weg ohne Issuer.
- **So ist es gebaut.** `mk oidc set|list|remove` und `mk access` verwalten Regeln und Rollen (`/v1/networks/:network/oidc-rules`, `/access`, als Owner oder Admin des Netzwerks). Der Connector bekommt in `connector.json` `"join": {"network": …, "token": <Datei>}`, liest die Datei bei jedem Versuch neu (projizierte Tokens rotieren) und schickt das Token an `POST /v1/joins`, signiert mit seinem Schlüssel. Lehnt die Registry ab, steht der Grund im Log und die Instanz wartet auf einen Claim. Mit jedem neuen Code, alle 15 Minuten, versucht sie es wieder. Die Registry holt fremde Schlüssel nur über HTTPS (lokal auch über HTTP auf diesem Rechner) und ohne Weiterleitungen, über die Discovery des Issuers aus der Regel, nie aus dem Token allein, und für jeden Beitritt neu. `apps/platform/relay/tests/api.rs` prüft das gegen die echte Registry in workerd.
- **Ein anderes Minekube-Netzwerk als Issuer.** Dafür gibt es keine OIDC-Regel: eine Regel, deren Issuer so aussieht (der Pfad endet dekodiert, klein geschrieben, ohne doppelte und abschließende Schrägstriche auf `/n/<name>`, auf welchem Host auch immer), lehnt die API ab und nennt `servers:<netz>`, denn sie nähme das Token jedes Mitglieds für jedes Subject. Stattdessen gibt `mk access add join servers:<netz> --network <mein-netz>` die Rolle `join` an die Server des anderen Netzwerks: Dessen Token (`iss` `<Origin>/n/<netz>`, `aud` mein Netzwerk) lässt nur den Schlüssel herein, der es signiert hat (`kid == sub ==` beitretende Instanz, geprüft gegen die Schlüssel, die das Netzwerk jetzt hat; `Identity.memberToken`), und nur, solange der Schlüssel dort Mitglied ist. Die Mitgliedschaft behält, welche Rolle sie hereinließ (`servers:<netz>`); nimmt man die Rolle zurück, gehen die Server mit, die sie hereinließ.
- **Ein Schlüssel, höchstens ein Netzwerk.** In welches Netzwerk ein Schlüssel zuletzt eingetreten ist, sagt sein Zeiger im `Directory` (`pointer:<id>`), mit der Nummer dieser Aufnahme (Epoche, sie wächst nur) und der Liste der Netzwerke, die ihn noch loslassen müssen. Ein Beitritt setzt zuerst den Zeiger auf das neue Netzwerk mit einer neuen Epoche und das alte auf die Liste; dann lässt jedes Netzwerk der Liste ihn los, erst dann nimmt das neue ihn mit dieser Epoche auf (`membership:<id>` im `Network`, mit Labels und der Regel, die ihn hereinließ). Key-Set, Routen und `mk instances` folgen aus `membership:`; einen Steuerkanal oder eine Abfrage als Mitglied nimmt das Netzwerk nur für die Epoche an, auf die der Zeiger zeigt. Ein Netzwerk merkt sich die letzte Epoche, die es losgelassen hat, und nimmt mit ihr oder einer älteren nie wieder auf, egal welcher Aufruf zuerst ankommt; so überholt kein verspäteter Schritt einen neueren. Entfernen (`mk instances delete`) und eine OIDC-Regel oder die Rolle `join` samt der Schlüssel entfernen, die sie hereinließ (`mk oidc remove`), sind je ein Aufruf des `Network`, danach folgt der Zeiger, nur wenn er noch auf diese Epoche zeigt. Bricht der Worker mitten in einem Schritt ab, bleibt der Rest auf der Liste, und die nächste Verbindung, Abfrage oder der nächste Beitritt des Schlüssels erledigt ihn; ein Netzwerk, das ihn dabei nicht loslässt, hält jeden weiteren Beitritt auf und steht dann (höchstens einmal pro Minute) als Warnung im Log. Verbindet sich der Schlüssel, während das neue Netzwerk ihn noch aufnehmen soll, hält das `Directory` den Kanal, bis die Aufnahme ihn weiterschickt, statt ihn fallen zu lassen; und es hält ihn nur, solange der Zeiger noch so steht, wie der Worker ihn gelesen hat. Ein gescheiterter Beitritt in das Netzwerk, in dem der Schlüssel schon ist, lässt ihn dort. Kennt ein Netzwerk eine neuere Aufnahme als der Zeiger, etwa nachdem das `Directory` seine Daten verloren hat, beginnt der Beitritt einmal nach ihr neu. Die Logik steht rein in `apps/platform/api/src/Membership.ts`, die Schritte zwischen den Objekten in `Joins.ts`; `test/Joins.test.ts` spielt sie verschränkt und mit Abbrüchen an jeder Stelle durch.
- **Verwaltete Instanzen treten mit einem Token ihres Hosts bei (`mke_…`).** Der Host fragt es für eine Generation an (`POST /v1/networks/<netz>/instances/<name>/enrollments`, als Operator mit der Rolle `host`), schreibt es in die Datei, die `join.token` nennt, und startet die Instanz. Der Worker macht es (32 zufällige Bytes, Base32) und gibt es nur dem Host; das `Network` kennt nur seinen SHA-256, 15 Minuten lang, eines pro Instanz, ein neues macht das alte ungültig. Zeigt ein Schlüssel es (`POST /v1/joins`), merkt sich das Network diesen Schlüssel (`Network.enrollment`), und `admit` nimmt ihn als diese Generation auf und verbraucht das Token in derselben Transaktion, oder lehnt ab (`Fenced`), wenn die Instanz inzwischen eine andere Generation, ein neues Token oder einen anderen Schlüssel hat. Ein Neustart mit dem Schlüssel auf dem Volume zeigt das verbrauchte Token und bleibt drin, wie bei einer Einladung. Der Schlüssel einer verwalteten Instanz tritt nur mit ihrem Token bei: Zeigt er eine Einladung oder ein Token einer Regel, bleibt er, wie er ist, und die Einladung bleibt unbenutzt. Ein Token für eine Instanz mit Schlüssel gibt es nur als Re-Key dieses Schlüssels (`rekey`): Derselbe Schreibvorgang nimmt ihn heraus. In ein anderes Netzwerk tritt der Schlüssel einer verwalteten Instanz nicht über.
- **Einladungen, wo kein Issuer passt.** Ein Cluster ohne öffentlichen Issuer (Akuas Trial-Server: `https://kubernetes.default.svc`) oder ein einfacher VPS stellt kein Token aus, das eine Regel abdecken könnte. Dafür macht `mk network invite <netz>` eine Einladung (`mki_…`, `POST /v1/invites`, als Besitzer oder Admin): einmal nutzbar, eine Stunde gültig (höchstens eine Woche), in der Registry nur als SHA-256. Der Server zeigt sie wie jedes Token über `join` in `connector.json`; das `Directory`-Objekt hält sie für diesen Schlüssel fest und merkt sie sich am Zeiger; sobald das Netzwerk ihn mit ihr aufgenommen hat, ein anderer Beitritt diese Aufnahme ablöst oder das Netzwerk ihn loslässt, ist sie verbraucht. Danach ist der Schlüssel die Identität, und ein Neustart mit derselben, nun verbrauchten Einladung bleibt im Netzwerk, weil ein Schlüssel, der schon drin ist, drin bleibt. Wird er entfernt, lässt ihn die Einladung nicht wieder herein, auch wenn ein Schritt dazwischen ausfiel: Das Netzwerk merkt sich die Einladung, mit der ein Schlüssel drin war, den es losgelassen hat, und nimmt ihn mit ihr nie wieder auf. Dafür braucht er einen neuen Code, eine neue Einladung oder ein Token, das eine Regel abdeckt. Die Labels der Einladung bleiben beim Schlüssel, sodass das Netzwerk sie bei jedem Neustart wieder gibt. Ein Netzwerk hat höchstens 100 unbenutzte Einladungen. Kein festes Token: Wer eine unbenutzte Einladung abgreift, bringt bis zu ihrem Ablauf einen Server ins Netzwerk, danach nichts mehr. `mk server --join` nutzt denselben Weg.
- **Grenze:** Das fremde Token ist nicht an den Schlüssel der Instanz gebunden. Wer ein gültiges Token abgreift, bringt damit während seiner Laufzeit einen beliebigen Schlüssel ins Netzwerk. Deshalb gehören in eine Regel eine eigene Audience (`minekube`) und Tokens mit kurzer Laufzeit, wie Kubernetes sie projiziert.
- **Spieler-Tokens, später.** Nach der Anmeldung per Join stellt das Netzwerk mit seinem eigenen Schlüssel Tokens mit der Minecraft-UUID als `sub` aus. So bekommt die Website, der Shop oder das Forum eines Netzwerks „Mit unserem Server anmelden“, mit demselben Ablauf wie `mk login`.
- **Gebaut mit** `effect/jose`: `Jwt` und `Jws` zum Signieren und Prüfen, `Jwks.makeRemote` für fremde Issuer, mit Cache und ohne Anfrage pro unbekannter `kid`.

Die Rechte bleiben dabei Primitive. Labels in einer OIDC-Regel sagen, wie eine Instanz gefunden wird, nicht was sie darf: `mk oidc set --labels game=parkour` und `mk network invite --labels …` geben jeder Instanz, die damit beitritt, diese Labels von der Registry, über ihren eigenen und unter denen der Registry (`minekube.com/…`). So wählt ein Betreiber an einer Stelle, welche Server eine Revision bekommen (ein Deploy auf `game=parkour`), statt in jeder `connector.json`. Was ein Netzwerk mit einem geprüften Token anfängt, entscheidet sein Routing.

### Konten

*Festgelegt am 5. Dezember 2026.* Ein Minecraft-Konto ist ein Minekube-Konto. Eine eigene Lösung in Effect auf Workers, ohne Auth-Framework: Die Identität kommt von Mojang, nicht von E-Mail oder Passwort.

1. Der Spieler joint einen Login-Server von Minekube, heute den Hub, im Online-Modus. Mojang prüft dabei das Konto.
2. Der Server fragt die Minekube API nach einem Einmal-Code für diesen Spieler (`POST /v1/logins`). Das dürfen nur Login-Server: die Server eines Netzwerks mit `api#login_server` (siehe oben), mit dem Token, das ihr Instanzschlüssel signiert, und nur verwaltete oder eingeladene; im Stack gibt `Minekube.LoginServerToken` dem Bundle diese API. Wer auf einen Login-Server deployt, kann Codes für jedes Konto holen; darum ist kein Konto Admin der API.
3. Der Spieler bekommt den Code im Chat zum Kopieren und gibt ihn selbst `mk login` oder seinem Agenten. Weil der Code im Spiel beim Spieler entsteht, kann ihm niemand eine fremde Anmeldung unterschieben.
4. `mk login` löst den Code einmal ein (`POST /v1/sessions`) und bekommt eine Sitzung: einen Access-Token für eine Stunde und einen Refresh-Token, der einmal funktioniert (`POST /v1/sessions/refresh`). Die Sitzung endet nach 30 Tagen ohne Refresh, spätestens nach 90 Tagen; dann wieder über den Hub.
5. Der Login-Server zeigt dem Spieler, wo er spielen kann (`GET /v1/logins/:player`, auch nur für Rolle `login`, begrenzt je Spieler eines Login-Servers und je Login-Server insgesamt): ob er sein Konto verknüpft hat, also einmal einen Code eingelöst hat, und seine ersten 50 Netzwerke nach Namen, je mit „etwas deployed“ oder nicht, und ob er mehr hat. Sonst nichts, keine Sitzung, keine Versionen. Das gibt dem Login-Server nicht mehr Macht, als er hat: Er kann für jeden Spieler einen Code holen. Der Hub fragt danach, solange ein Spieler einen gültigen Code hält, und bei jedem Join.

**Gebaut so:** Ein Durable Object `Accounts` hält Konten, Codes und Sitzungen (`apps/platform/api/src/Accounts.ts`). Codes und Tokens liegen nur als SHA-256 im Speicher, eine Kopie davon meldet niemanden an. Alle Tokens sind zufällig (`mka_…`, `mkr_…`, das Präfix lässt Secret-Scanner sie erkennen) und werden bei jeder Anfrage nachgeschlagen: Eine beendete Sitzung gilt sofort nicht mehr, und die Registry braucht keinen Signierschlüssel. Ein Refresh-Token, der ein zweites Mal kommt, beendet seine Sitzung, denn dann hat ihn jemand anderes. Gelernt von [Yielded Auth](https://github.com/yielded-dev/auth): nur Digests speichern, rotieren mit genau einem Gewinner (im Durable Object ist das jede Anfrage), kurze Codes mit kurzer Laufzeit.

**Besitzer:** `mk network create` macht ein Netzwerk, das dem Konto gehört; als Besitzer ruft es `mk claim`, `trust`, `instances`, `deploy`, `versions`, `deployments`, `rollback`, `undeploy` und `network invite` für dieses Netzwerk auf, Admins für alle. Einen Server nimmt ein Besitzer nur mit etwas auf, das allein dessen Betreiber hat: dem Code, den er loggt (`mk claim`), einer Einladung oder einem Token, das eine Regel abdeckt. Ein Schlüssel allein ist öffentlich, und wer einen Server ins Netzwerk holt, führt per `mk deploy` Code auf ihm aus; nur Admins nehmen einen Schlüssel direkt auf (`POST /v1/admissions`). Netzwerke von vor den Konten haben keinen Besitzer. Ein Netzwerk ohne Besitzer, von dem noch etwas gespeichert ist oder in das ein Admin Server aufgenommen hat, kann kein Konto übernehmen.

**Noch nicht:** Tokens für CI per GitHub-OIDC (geplant als `Minekube.Oidc` und kurzlebige Konto-JWTs, siehe [Zugriff und Rollen](#zugriff-und-rollen-minekubepermissions)), Anmeldung im Web.

## Spieler erreichen den Server

> **Simpel:** Java über das Relay; Bedrock mit Geyser als Plugin am Einstieg und Signalisierung auf einem Worker.
> **Ideal:** Bedrock per WebRTC über Cloudflare TURN oder direkt, Geyserite statt Geyser.

- **Java:** Der Hostname des Servers zeigt per DNS (SRV-Eintrag, verwaltet in Cloudflare) direkt auf den Endpunkt, wenn er erreichbar ist und der Betreiber das will: öffentliche IPv4, IPv6 oder eine per UPnP geöffnete Portweiterleitung. Der Connector erkennt das selbst. Sonst zeigt der Eintrag auf ein Relay nahe am Server. Der Handshake trägt den eingegebenen Hostnamen, nicht das SRV-Ziel; darauf beruhen Gate Lite und TCPShield, und so findet das Relay den Endpunkt. Was dabei zu beachten ist:
  - **SRV taugt nicht für Ausfallsicherheit.** Der Client wählt bei mehreren SRV-Einträgen zufällig, ignoriert Priorität und Gewicht und versucht nach einem Fehlschlag keinen weiteren Eintrag ([MC-49826](https://mojira.dev/MC-49826), [MC-151920](https://mojira.dev/MC-151920), beide offen; zuletzt bestätigt für 1.21.5 in [MC-297458](https://mojira.dev/MC-297458)). Umschalten geht also nur über einen geänderten Eintrag: Cloudflare erlaubt außerhalb von Enterprise mindestens 60 s [TTL](https://developers.cloudflare.com/dns/manage-dns-records/reference/ttl/), dazu kommen Caches in JVM, Betriebssystem und Resolvern. Bestehende TCP-Verbindungen über ein ausgefallenes Relay sind ohnehin weg.
  - **IPv6 direkt hilft Java-Spielern kaum.** Java bevorzugt bei A und AAAA standardmäßig IPv4 ([`java.net.preferIPv6Addresses=false`](https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/net/doc-files/net-properties.html)); ein AAAA-Eintrag auf den Endpunkt neben einem A-Eintrag auf das Relay wird meist nicht genutzt.
  - **Direkt heißt: die IP des Hosts ist öffentlich.** Für einen Server zu Hause ist das die Adresse des Anschlusses, und DDoS trifft ihn ungeschützt. Direkt sollte deshalb eine Entscheidung des Betreibers sein, kein automatischer Standard.
  - Anycast bringt bei einem Server an festem Ort wenig Latenz; die Strecke ist ohnehin ungefähr Spieler bis Server. Sein eigentlicher Wert ist Ausfallsicherheit: Fällt ein Standort aus, nimmt der nächste dieselbe IP, ohne dass DNS oder der Client etwas tun müssen. Siehe [Anycast als Ausfallschutz](#anycast-als-ausfallschutz).
- **Relay zum Connector: iroh.** [iroh 1.0](https://iroh.computer/blog/v1) ist seit dem 15. Juni 2026 draußen, mit stabilem Wire-Protokoll und API, eigener QUIC-Multipath-Implementierung und Hole Punching. Jeder Endpunkt ist über den Schlüssel seines Connectors erreichbar; der Schlüssel ist seine Identität und gehört zum Workspace. Jeder Spieler ist ein Stream auf dieser Verbindung: kein Handshake pro Join, und ein Spieler blockiert die anderen nicht. iroh-Relays (HTTPS) sind der Rückfall für Netze, die ausgehendes UDP sperren; die öffentlichen Relays von n0 sind für weitergeleiteten Verkehr rate-limitiert, wir brauchen also [eigene](https://docs.iroh.computer/iroh-services/relays/self-hosted), mit eigener Zugriffskontrolle. Discovery (welcher Schlüssel über welches Relay erreichbar ist) beantwortet ein Worker, mit Cache im Relay, damit Joins einen Cloudflare-Ausfall überstehen. Wenn der Connector ohnehin ausgehend zu einem festen, öffentlichen Relay verbindet, ist Hole Punching dort nicht nötig; iroh lohnt sich wegen Wählen per Schlüssel, Rückfall über HTTPS und Verbindungen von Endpunkt zu Endpunkt (Velocity zu seinen Backends). Fly eignet sich für diesen Teil nicht: Fly-UDP unterstützt [QUIC nicht ausdrücklich](https://docs.fly.io/networking/udp-and-tcp), kein UDP über öffentliches IPv6, und Pakete eines Flows können auf verschiedenen Maschinen landen.
- **Ein Relay kann nicht mitlesen und sich nicht als Spieler anmelden, aber es kann dem Client einen falschen Server zeigen.** Der Java-Client prüft den Schlüssel des Servers nicht. Die einzige Bindung ist der Hash aus Server-ID, gemeinsamem Geheimnis und öffentlichem Schlüssel, den der Client mit seinem Zugangstoken an Mojangs Session-Server meldet und den der Server per `hasJoined` abfragt ([Protokoll: Verschlüsselung](https://minecraft.wiki/w/Java_Edition_protocol/Encryption)). Ein bösartiges Relay kann also selbst die Verschlüsselung beenden und dem Client den Server spielen: Chat, Phishing, Ressourcenpakete. Es kommt damit aber nicht weiter zum Endpunkt, weil der Hash zu seinem Schlüssel gehört und es für den Schlüssel des Endpunkts den Token des Spielers bräuchte. Das gilt nur, solange der Endpunkt jede Anmeldung bei Mojang prüft; siehe signierte Cookies unten. Ein Relay sieht außerdem Metadaten: IPs, Hostnamen, Zeiten, Datenmenge.
- **Bedrock:** Seit Bedrock 26.60 (27. Oktober 2026) verbinden sich Clients nur noch über NetherNet, RakNet ist entfernt ([Geyser](https://geysermc.org/blog/preparing-for-nethernet/), [BedrockConnect #723](https://github.com/Pugmatt/BedrockConnect/issues/723)). Mojang beschreibt das Verfahren im [NetherNet-Onboarding-Guide](https://mojang.github.io/bedrock-protocol-docs/guides/nether-net-onboarding-guide/):
  - **Signalisierung:** genau ein HTTP-Request pro Versuch, `GET {serverUrl}/v1/join` und `POST {serverUrl}/v1/join/{networkId}` mit SDP, ohne Trickle ICE. Über HTTPS ist das Zertifikat der Vertrauensanker; über HTTP fragt der Client einmal nach und pinnt den Schlüssel aus `a=identity` („trust on first use“). Signalisierung und WebRTC dürfen auf verschiedenen Hosts liegen: [Warden](https://warden.cloud) von Ziax beantwortet die Signalisierung zentral per HTTPS auf Port 443, und der Spielverkehr geht direkt zum Server. Ein Worker auf 443 kann dasselbe. Damit braucht der Host keinen TCP-Port für Bedrock, und ein Panel-Port reicht für Java-TCP und Bedrock-UDP. Ein Netzwerk sollte einen Identitätsschlüssel für alle Endpunkte teilen; dann wechselt ein Spieler per `TransferPacket` ohne neue Nachfrage.
  - **Kein Xbox-Token in der Signalisierung.** Der Request trägt nur SDP; die Xbox-Anmeldekette kommt erst im Login über die fertige WebRTC-Verbindung. Der Worker kann also nur nach Hostname und Rate begrenzen; geprüft wird im Proxy.
  - **NAT:** Der Client sammelt nur Host-Kandidaten und nutzt weder STUN noch TURN; die Antwort des Servers muss einen Kandidaten enthalten, den der Client erreicht. Die Freundes-Joins über Xbox, die der Entwurf als Beleg nannte, laufen über Mojangs eigene Signalisierung mit STUN und TURN und taugen nicht als Vergleich. Ein Endpunkt hinter NAT ist deshalb nur erreichbar mit Portweiterleitung, UPnP oder einem NAT, das eingehend von beliebigen Adressen annimmt. Sonst braucht er einen Relay-Kandidaten, den der Connector selbst bei einem TURN-Server holt (Cloudflare Realtime TURN: [0,05 $/GB, 1.000 GB frei](https://developers.cloudflare.com/realtime/turn/faq/); vom Connector aus auch über TCP/TLS, also auch ohne ausgehendes UDP). Wie oft welcher Fall eintritt, misst Versuch 5.
  - **Die IP des Hosts ist für jeden Bedrock-Spieler sichtbar**, weil sie in der SDP-Antwort steht. Warden sagt das ausdrücklich. Wer seine IP verbergen will, braucht nur den TURN-Kandidaten.
  - WebRTC im Connector mit [`str0m`](https://github.com/algesten/str0m): Sans-IO, ohne eigene Threads oder Tasks, Datenkanäle, viele Peers auf einem UDP-Socket. Peer-to-Peer-Betrieb ist laut Autor weniger getestet als sein SFU-Einsatz. NetherNet nutzt zwei Datenkanäle (`ReliableDataChannel`, `UnreliableDataChannel`).
  - Geyserite wird teilweise neu gebaut: Transport und Bedrock-Codecs, generiert aus Mojangs veröffentlichten [Bedrock-Protokoll-Schemas](https://github.com/Mojang/bedrock-protocol-docs) (Pakete, Typen und Enums als JSON); sein Übersetzer mit den Block-, Item- und Entity-Zuordnungen bleibt. Bis dahin übersetzt Geyser als Plugin auf dem Einstieg (Velocity oder Paper), mit NetherNet-Transport aus dem Connector. Ein Bedrock-Spieler wird im selben Prozess zu einer Java-Sitzung.

## Netzwechsel

> **Simpel:** iroh zwischen Relay und Connector: Der Endpunkt darf seine IP wechseln.
> **Ideal:** iroh auch im Minekube-Client: Spieler dürfen ihr Netz wechseln.

Die Verbindung zwischen Relay und Connector, zwischen Endpunkten und vom Minekube-Client zum Connector ist eine iroh-Verbindung. Sie hängt am Schlüssel, nicht an der IP: Wechselt eine Seite das Netz, wandert die QUIC-Verbindung mit (eigenes QUIC-Multipath), notfalls kurz über einen iroh-Relay, bis wieder ein direkter Weg steht. iroh 1.0 testet genau das in [`switch-uplink.rs`](https://docs.rs/crate/iroh/1.0.0/source/tests/patchbay/switch-uplink.rs): Jede Kombination aus wechselnder Seite (Client oder Server) und IPv4, IPv6 oder beidem; das Gerät wechselt den Router, ein neuer direkter Weg muss entstehen und Daten tragen. Keiner dieser Tests ist abgeschaltet. In 0.96 startete nach einem Netzwechsel meist kein neues Hole Punching ([Release-Notes](https://iroh.computer/blog/iroh-0-96-0-the-quic-multipaths-to-1-0)); die Tests in 1.0 decken das ab. Das heutige Connect auf `jvm-libp2p` verschiebt bestehende Verbindungen nicht, es baut neue auf.

- **Endpunkt wechselt die IP** (Router zu Hause, Notebook von WLAN auf LAN, Umzug): Spieler bleiben verbunden.
- **Vanilla-Spieler wechselt das Netz:** Daran ändert keine Server-Architektur etwas. Der Client spricht TCP zum Relay, und TCP endet mit der alten IP.
- **Spieler mit dem Minekube-Client:** Der Client verbindet sich per iroh direkt mit dem Connector, mit Hole Punching meist ohne Umweg über ein Relay, und bleibt beim Wechsel von WLAN ins Mobilnetz verbunden. Die Fabric-Runtime gibt es; der Transport ist eine Erweiterung des Clients, kein eigenes Protokoll.
- **Bedrock:** WebRTC könnte das mit einem ICE-Restart, der neue Signalisierung braucht. NetherNet signalisiert genau einmal per HTTP-Request, ohne Trickle ICE; vermutlich trennt ein Netzwechsel also. Nicht geprüft, gehört in den Bedrock-Versuch.

## Zwischen Servern wechseln

> **Simpel:** `Route.To` per `Transfer` an Minekube-Hostnamen, mit Mojang-Prüfung, Sitzungs-Cookie für Traces.
> **Ideal:** Wechsel ohne neuen Login, wo ein Proxy oder Velocity dazwischen sitzt.

- **`Transfer` (ab 1.20.5):** Der Client verbindet sich neu mit dem Zielserver, über dessen Relay oder direkt, mit Absicht „Transfer“ im Handshake. Kein Proxy dazwischen, kein Umweg für den Verkehr. Ein Ziel lehnt solche Verbindungen ab, solange es Transfers nicht annimmt, und das ist überall der Standard: Paper `accepts-transfers=true` in `server.properties`, Velocity `accepts-transfers = true` unter `[advanced]`, Minestom `-Dminestom.accept-transfers=true`. Die Server, die `mk` startet, setzen es (der Kubernetes-Host, der Prozess-Host, `mk server`, das Dev-Netzwerk und der Hub); ein Server, den jemand selbst mit dem Connector anschließt, muss es selbst setzen (`networks/get-started`). Das Relay reicht den Handshake unverändert weiter, damit Games `isTransferred()` und Cookies sehen. Paper kann selbst transferieren und Cookies setzen und lesen (`PlayerCommonConnection.transfer`, `storeCookie`, `retrieveCookie` in `@minekube/paper-types`), also schon heute aus einem Game.
- **Signierte Cookies, ohne die Mojang-Prüfung zu überspringen.** Das Netzwerk signiert Identität und Kontext, etwa einen Kick-Grund oder ein Ziel. Ein Cookie hat höchstens 5 KiB, und jeder Server, zu dem der Client danach transferiert wird, kann jeden Schlüssel abfragen; der Cookie braucht also Ziel, Ablaufzeit und Einmal-Nonce. Zwischen `storeCookie` und `Transfer` muss ein Client-Tick liegen, sonst fehlt der Cookie ([MC-270609](https://bugs.mojang.com/browse/MC-270609)). Den Entwurf, mit dem Cookie die erneute Mojang-Prüfung zu überspringen, halte ich mit Relays für falsch: Ohne `hasJoined` bindet nichts die Verschlüsselung an den Spieler. Seit 1.20.5 kann der Server zwar ohne Mojang-Prüfung verschlüsseln ([„should authenticate“](https://minecraft.wiki/w/Java_Edition_protocol/Encryption)), aber dann kann ein Relay die Verschlüsselung selbst beenden, den Cookie lesen und sich damit beim Ziel-Endpunkt als Spieler anmelden. Eine Bindung an die Client-IP wie bei [Passage](https://passage.scrayos.net/overview/security/) hilft nicht, weil das Relay die IP meldet. Sicher ist das Überspringen nur, wenn kein fremdes Relay im Pfad liegt. Die Prüfung kostet einen Aufruf bei Mojang auf beiden Seiten; Versuch 3 misst, ob sich das Überspringen überhaupt lohnt.
- **Ältere Clients:** Hinter Velocity wechseln sie wie immer, denn Velocity verbindet selbst zum Ziel, über den Connector auch zu Backends auf anderen Hosts. Ohne Proxy gibt es für sie keinen Wechsel ohne Neuverbinden; wer das braucht, nimmt Velocity oder den Minekube-Proxy.

## Der Wartesaal

> **Simpel:** `Route.Hold` im Relay für Neustart, Aufwecken und Warteschlange.
> **Ideal:** Halten im Fallback-Raum des Proxys, ohne dass der Spieler die Verbindung verliert.

Ein kleiner Limbo-Dienst im Relay-Programm, ohne Welt. Das Relay liefert nur die Mechanik: Spieler annehmen, halten, per `Transfer` weiterschicken. Er ist der Ort, an dem `Route.Hold` landet, wenn der Spieler nicht in einem Proxy ist. Wann und wohin es weitergeht, entscheidet das Routing des Netzwerks (siehe [Route](#route-eine-frage-drei-antworten)); ohne eigenes Routing gilt ein Standard-Bundle von Minekube, gegen dasselbe SDK wie jedes Netzwerk (Grundsatz 7). Er nimmt Spieler an, die gerade nirgends hinkönnen, hält sie in der Konfigurationsphase oder einer leeren Welt und schickt sie per `Transfer` zurück, sobald ihr Ziel meldet, dass es bereit ist. Er deckt ab:

- **Endpunkt nicht erreichbar:** Absturz, Neustart, Update. Das Relay schickt neue Joins dorthin statt sie abzuweisen.
- **Gescheiterte Transfers:** `Transfer` ist eine Einbahnstraße; scheitert das Ziel, sieht der Spieler den Disconnect-Bildschirm. Transfers gehen deshalb immer an Minekube-Hostnamen. Ist das Ziel nicht erreichbar, nimmt der Wartesaal den Spieler an und schickt ihn zurück oder weiter. Lehnt das Ziel nach dem Login ab, sieht das Relay das wegen der Verschlüsselung nicht; das bleibt Sache des Ziels.
- **Geplante Neustarts:** Die Runtime schickt Spieler vor dem Herunterfahren (`PlayerKickEvent` mit Grund `RESTART_COMMAND`, oder beim Stoppen) mit signiertem Cookie dorthin.
- **Aufwecken:** Ein schlafender Server wird beim Join über Akua gestartet.
- **Warteschlangen:** Ein volles Ziel hält Spieler, bis Platz ist; die Reihenfolge entscheidet der Netzwerk-Code im Durable Object.

Er braucht keine Mojang-Prüfung, denn er gibt keinen Zugang; das Ziel prüft beim Zurückkommen selbst. Grenzen: Abstürze trennen bestehende Verbindungen sofort, und `Transfer` gibt es erst ab 1.20.5. Ältere Clients bekommen eine Meldung und verbinden selbst neu.

## Ein Netzwerk entwickeln

> **Simpel:** Paper- und Velocity-Runtime mit `mk init --proxy` und `mk dev` (gebaut).
> **Ideal:** Routing-Bundles und Protokoll-API mit derselben Schleife, eine Devtools-Ansicht für alle Teile.

```
mein-netz/
├─ shared/messages.ts      Effect Schema / RPC: Nachrichten zwischen allen Teilen, ein Typ überall
├─ proxy/velocity.ts       /lobby, Kicks, Routing        → Velocity-Runtime (Typen aus der Velocity-API-JAR)
├─ games/arena/game.ts     das Spiel                     → Paper-Runtime (paper.d.ts, wie heute)
└─ state/queue.ts          Warteschlange, Partys         → Durable Object auf Cloudflare
```

- **`mk dev`** startet lokal Velocity und zwei Paper-Server mit ihren Runtimes, Connector an. Speichern tauscht das betroffene Bundle auf der laufenden Plattform; Spieler bleiben verbunden. Eine Devtools-Ansicht und MCP für alle Teile.
- **Velocity-Code** sieht Velocitys echte API: `KickedFromServerEvent`, `ServerPreConnectEvent`, `PlayerChooseInitialServerEvent`, `createConnectionRequest`, Befehle über den `CommandManager`. Ein Bundle hat dieselbe Form wie ein Game: Effect-UI-Komponente mit Zustand und Nachrichten, Abos auf Events, Commands als Layer.
- **Ohne Velocity** liegt Netzwerk-Code in der Paper-Runtime: `PlayerCommonConnection.transfer`, `storeCookie` und `retrieveCookie`, `PlayerKickEvent`, Events der Konfigurationsphase; alles schon in `@minekube/paper-types`.
- **Typen zwischen den Teilen:** Ein gemeinsames Modul beschreibt Nachrichten als Effect Schema oder RPC-Gruppe (etwa „Spieler X zur Lobby“, „Match beendet“). Der Transport ist ein Layer: im selben Prozess, über einen Plugin-Kanal auf der Minecraft-Verbindung zwischen Velocity und Paper, oder per RPC zum Durable Object. Kein Projekt schreibt eigene Kanäle mit Hand-Serialisierung.
- **`mk deploy`** erzeugt eine Revision (in `mk` eine Version); jede Plattform im Netzwerk bekommt ihren Teil über die Kontrollebene und schaltet zum gewünschten Zeitpunkt um.

## Der Minekube-Proxy: ein Programm, zwei Betriebsarten

> **Simpel:** Es gibt ihn noch nicht; der Connector allein reicht für das Simple.
> **Ideal:** Zwei Betriebsarten in einem Rust-Programm, Fallback-Raum, Protokoll als API, Paket-Tabellen als Daten.

Ein Programm in Rust mit zwei Betriebsarten, aus denselben Crates wie Connector und Relay:

- **Connector** (Standard, überall): im Prozess der Plattform, nur Erreichbarkeit.
- **Connector plus schlanker Proxy**, wo er unabhängig von Paper leben kann: auf einer VM mit systemd, als Sidecar in Kubernetes, bei Akua-Hosting, im Hub, lokal. In Panels mit einem Container pro Server stirbt er mit Java (siehe [Grundsatz 2](#grundsätze)); dort bleibt es beim Connector.

Der Proxy macht den Login, reicht den Spielverkehr danach nur durch (entschlüsseln und verschlüsseln, sonst nichts) und kennt nur Login, Konfigurationsphase, Kick und Disconnect:

- **Fallback-Raum:** Fällt Paper weg (Absturz, Neustart, Update), holt er den Client in die Konfigurationsphase, hält ihn mit Keepalives und bringt ihn zurück, sobald Paper wieder da ist. Der Spieler verliert die Verbindung nicht. Wohin er geht, wenn Paper nicht zurückkommt, entscheidet dasselbe Bundle auf Cloudflare wie beim Wartesaal.
- **Wechsel ohne neuen Login** zwischen Servern auf demselben Host über die Konfigurationsphase; auf einen anderen Host per `Transfer`, für alte Clients Proxy zu Proxy per iroh.
- **Wenig RAM und CPU:** nur was nötig ist, kein JVM-Proxy davor. Das Ziel sind einige zehn MB pro Host; gemessen wird es in Schritt 2.
- **Versionswissen als Daten, nicht als Code.** Paket-IDs und Felder der wenigen Pakete, die der Proxy versteht, generieren wir aus Mojangs JAR und liefern sie als signierte Tabelle über die Kontrollebene aus, wie Regeln. Eine neue Minecraft-Version braucht damit kein neues Binary; das braucht nur eine Änderung der Mechanik (Grundsatz 8).

Mit dem Minekube-Proxy ist Velocity für neue Netzwerke überflüssig. Netzwerk-Code bleibt in den Runtimes von Paper und Velocity; im Proxy steckt nur Mechanik.

### Den Proxy steuern

Im Proxy-Betrieb macht der Proxy den Login selbst und sieht damit jedes Paket im Klartext, in beide Richtungen, auch wenn gerade kein Paper dahinter läuft. Er kann also mindestens so viel wie Velocity. Seine API hat deshalb zwei Ebenen:

| Ebene | Was | Woher |
|---|---|---|
| **Protokoll** | Jedes Paket als Effect Schema mit Mojangs Namen (`ClientboundSetTitleTextPacket`, `ServerboundChatCommandPacket`, …): senden, beobachten, abfangen | Aus Mojangs JAR generiert (Grundsatz 3: für einen Proxy ist das Protokoll die echte API). Kein handgeschriebenes Feature-API |
| **Routing** | [`Route`](#route-eine-frage-drei-antworten): die eine Frage „wohin mit diesem Spieler?“ und ihre Antwort als Daten | Eine kleine TS-Bibliothek von uns auf der Protokoll-Ebene (Grundsatz 7) |

Wo der Code läuft, hängt davon ab, wie dicht er am Paket sein muss:

| Was | Wo | Kosten |
|---|---|---|
| Routing-Entscheidungen | Bundle auf Cloudflare (Dynamic Worker, Durable Object) | Ein Aufruf nur bei Join, Kick, Absturz; wenige Millisekunden fallen dort nicht auf |
| Pakete senden und beobachten | Von überall per RPC, auch von Cloudflare oder aus einem Game | Kein JS im Proxy |
| Offline-Antworten (aus dem Routing-Bundle abgeleitet) | Im Proxy gecacht | Der Proxy wendet sie selbst an, auch wenn Cloudflare nicht erreichbar ist |
| Pakete abfangen und ändern | `workerd` neben dem Proxy, Opt-in | Zusätzliche MB, erst messen |

Skizze, die Namen sind nicht festgelegt:

```ts
import { Packets, Route, Sessions } from "@minekube/network";

// Senden geht von überall, auch von Cloudflare oder aus einem Game ...
const warn = (player: PlayerId) =>
  Effect.flatMap(Sessions, (sessions) => sessions.send(player, Clientbound.SetTitleText({ text: Component.text("Neustart") })));

// ... abfangen braucht Code am Paketpfad (workerd neben dem Proxy).
export const packets = Packets.on("ServerboundChatCommandPacket", (packet, session) =>
  packet.command === "lobby"
    ? Effect.as(Sessions.route(session, Route.To({ matchLabels: { stage: "lobby" } })), Packets.Cancel)
    : Packets.Pass);
```

- **Benennung:** `Routing`, `Route` und `Sessions` statt `Proxy`. `Proxy` ist ein eingebautes JavaScript-Objekt, das ein Import verdecken würde, und „Proxy“ ist mehrdeutig, weil Velocity auch einer ist. `@minekube/paper-types` und `@minekube/velocity-types` bleiben generiert mit den Originalnamen; `Paper` und `Velocity` aus `@minekube/paper` und `@minekube/velocity` sind die SDKs für Code in Paper und Velocity.
- **Eine Quelle für die API.** `Route`, `LabelSelector`, die Routing-Frage und die Aktionen von `Sessions` sind einmal als Effect Schema und RPC-Gruppe beschrieben; die Rust-Typen entstehen daraus (über JSON Schema), sodass keine Seite abweichen kann.
- **Kein V8 im Proxy selbst.** Er soll einige zehn MB klein bleiben; `workerd` kommt nur dazu, wer Pakete abfangen will.
- **Die große Arbeit ist der Generator.** Heute erzeugt er Codecs für 4 von 260 Paketen; Text-Komponenten, Items mit Data Components und der Befehlsbaum fehlen. Weil Versionen Daten bleiben sollen, liest der Proxy die Feldbeschreibungen jeder Version aus der signierten Tabelle, statt sie einzukompilieren. Das ist anspruchsvoller als bei wenigen Paketen, hält aber Grundsatz 8.
- **Chat-Signaturen:** Wer Chat ändert, macht sie ungültig, wie bei Velocity.
- **`mk dev`** startet Proxy, Paper und eine lokale Cloudflare-Umgebung (`workerd` mit Worker Loader). Speichern tauscht Routing und Paket-Handler, ohne dass der Proxy neu startet oder Spieler die Verbindung verlieren.
- **Mit Games zusammen:** Ein Game in Paper nutzt `Sessions` über einen lokalen Kanal mit demselben Schema, etwa `sessions.route(player, Route.Hold)` vor einem Neustart.


**Warum Effect hier passt, und wo es aufpassen muss.** Was der Proxy von seinem Steuer-Code braucht, ist genau das, was Effect eingebaut hat:

- **Abbruch:** Verlässt ein Spieler `Route.Hold`, während das Bundle noch wartet, wird die Fiber unterbrochen und räumt auf. Mit Promises bliebe die Entscheidung hängen und würde später für einen Spieler ausgeführt, der weg ist.
- **Zeitlimits und Rückfall:** Jede Entscheidung hat ein Zeitbudget; läuft es ab, greift die Offline-Antwort, die das Bundle selbst als Daten hinterlegt hat.
- **Schema als Vertrag** zwischen Rust, Cloudflare und den Runtimes, und RPC, deren Transport ein Layer ist (lokal, Plugin-Kanal, Durable Object).
- **Testen ohne Warten:** `TestClock` spielt „Paper ist 30 Sekunden weg“ in Millisekunden durch.
- **Durable Objects und Workflows** sind mit Effect schon die Basis von Wartesaal und Warteschlangen; dieselbe Sprache auf allen Ebenen.

Aufpassen muss die API an zwei Stellen: Sie darf Einsteiger nicht mit Effect-Begriffen erschlagen (ein Handler, der einen einfachen Wert zurückgibt, muss reichen; Effect kommt erst ins Spiel, wenn gewartet, abgebrochen oder Zustand gelesen wird), und die Größe eines Bundles auf Dynamic Workers ist zu messen, weil sie die Kaltstartzeit bestimmt. Routing braucht keine UI-Komponente (`Routing.make({...})` statt `Paper.component`); es hat nichts anzuzeigen.

### Pakete abfangen in `workerd` (später, bei Bedarf)

Wer einzelne Pakete abfangen oder ändern will, braucht Code direkt am Paketpfad. Dafür hostet der Proxy auf Wunsch Bundles in `workerd`; Routing und Senden brauchen das nicht.

**JS im Proxy: `workerd`, nicht `deno_core`.** Der Entwurf wollte V8 über `deno_core` einbetten. Das ist eine Sackgasse: Cloudflare hat am 9. Oktober 2026 das Deno-Team übernommen, Deno bekommt bis Oktober 2027 nur noch Fehler- und Sicherheitsreleases, neue Features werden nicht mehr gemergt ([Socket](https://socket.dev/blog/deno-acquisition)). Das Repository von `deno_core` ist archiviert und in `denoland/deno` aufgegangen; die letzte Crate-Version ist 0.413.0 vom 21. Oktober 2026. Weiter gepflegt wird `rusty_v8`, mit dem Ziel, es in `workerd` zu integrieren. Der Ersatz ist [`workerd`](https://github.com/cloudflare/workerd), Cloudflares Open-Source-Runtime für Workers, als eigener Prozess neben dem Rust-Kern:

- **Hot Reload über den Worker Loader.** Selbst betriebenes `workerd` kennt die Bindung `workerLoader` ([`workerd.capnp`](https://github.com/cloudflare/workerd/blob/main/src/workerd/server/workerd.capnp)): Sie lädt Worker aus Code, der zur Laufzeit übergeben wird, cacht sie unter einem Namen und entlädt unbenutzte. Jede Revision eines Proxy-Bundles ist ein solcher Worker mit der Revisions-ID als Namen ([Worker Loader API](https://developers.cloudflare.com/workers/runtime-apis/bindings/worker-loader/)). Speichern heißt: neue ID laden, der Rust-Kern leitet abonnierte Pakete an die neue Revision und schließt die Abos der alten. Cloudflares [Kitesurf](https://github.com/cloudflare/kitesurf) macht genau das: lokal frische Isolates in `workerd` (sein `scripts/workerd-config.mjs` übersetzt `worker_loaders` aus Wrangler in `(name = …, workerLoader = ())`), auf Cloudflare dieselbe API als Dynamic Workers.
- **Derselbe Code lokal und auf Cloudflare.** Ein Bundle läuft unverändert im Proxy und auf [Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/), und Warteschlangen und Partys auf Durable Objects nutzen dieselbe Runtime. Für Netzwerk-Code gibt es damit eine Laufzeit statt zwei; Grundsatz 4 wird wörtlich wahr.
- **Kein gehärteter Sandkasten.** `workerd` trennt Worker nach ihren Bindungen, hat aber laut [README](https://github.com/cloudflare/workerd#security) keine Verteidigung in der Tiefe gegen eigene Fehler. Auf dem Host des Betreibers ist das sein eigener Code, also dieselbe Vertrauensstufe wie ein Paper-Plugin. Fremder Code mehrerer Mandanten gehört auf Cloudflare.
- **Speicher beim häufigen Tauschen.** Kitesurf berichtet: Gestoppte Isolates bleiben bis zum nächsten V8-GC im Speicher; ohne `--expose-gc` und ein GC nach jedem Stopp lief `workerd` nach rund 300 Seiten in einen Out-of-Memory-Fehler, mit beidem blieben 940 Seiten unter 4 GB. Ohne `--no-flush-liftoff-code` kompiliert jedes neue Isolate mitgebrachtes Wasm neu und behält den alten Code. Für `mk dev` mit vielen Speichervorgängen gilt dasselbe.
- **Kanal zum Rust-Kern.** Der Rust-Kern macht alle Arbeit pro Byte (Verbindungen, AES-CFB8, Kompression, Durchreichen, Codecs, Halten über Paper-Neustarts) und gibt nur abonnierte Pakete über einen lokalen Kanal an `workerd`, etwa einen Unix-Socket mit einem `connect()`-Handler, der an die geladene Revision verteilt. Ein Paket wartet auf die Antwort nur bis zu einem Zeitbudget und geht danach unverändert weiter. Hängt `workerd`, startet der Kern es neu und läuft solange ohne Skripte; das ist der Vorteil eines eigenen Prozesses. Ob `workerd` eine Endlosschleife in einem Isolate selbst abbricht, ist zu prüfen.

Speicher und Startzeit von `workerd` sind ein Versuch (siehe unten); die rund 350 MiB, die Kitesurfs Docker-Image im Leerlauf braucht, enthalten seine Browser-Engine und sagen über einen Proxy nichts. Ein Anhaltspunkt für den Preis eines Bundles: Das gebaute Launcher-Bundle (680 KB) evaluiert in Node 24, also V8, in einem frischen Kontext in rund 9 ms und belegt danach rund 1 MiB Heap bei rund 8 MiB mehr RSS (lokal auf dem Entwicklerrechner gemessen, ohne laufende Fibers). QuickJS und Boa wären kleiner, aber deutlich langsamer; GraalJS bräuchte eine JVM im Proxy.

**Alternative: der ganze Proxy als Worker.** Selbst betriebenes `workerd` kann Sockets als `tcp` (Klartext, TLS oder `startTls`) und sogar `udp` öffnen und sie an den `connect()`-Handler eines Workers geben ([`workerd.capnp`](https://github.com/cloudflare/workerd/blob/main/src/workerd/server/workerd.capnp), Abschnitt Sockets). Ein Proxy ganz in TypeScript, mit AES-CFB8 und Codecs als Rust nach Wasm, wäre also möglich und könnte auf Cloudflare hinter Spectrum laufen. Dagegen spricht die Arbeit pro Byte: AES-CFB8 rechnet einen AES-Block pro Byte, Wasm hat keine AES-Befehle der CPU, und jedes Paket kreuzt die Grenze zwischen JS und Wasm. Auf Cloudflare kostet das CPU-Zeit pro Byte, und Spectrum erlaubt auf Pro und Business nur eine Worker-App pro Zone (siehe [Anycast](#anycast-als-ausfallschutz)). Das halte ich für den schwächeren Weg; Versuch 2 sollte trotzdem einen Durchsatz pro Kern für beide messen, damit die Entscheidung auf Zahlen steht.

## Updates ausrollen

> **Simpel:** `mk deploy` an das ganze Netzwerk, Soll-Zustand im Durable Object.
> **Ideal:** Selektoren, Canary, automatisches Zurückrollen, Tauschzeitpunkt aus dem Bundle.

Alles außer nativen Releases ist eine [Revision an einen Selektor](#revision-alles-was-ausgerollt-wird). Gebaut ist der einfache Weg: `mk deploy [stage]` führt `alchemy deploy` auf dem Stack des Projekts aus (`alchemy.run.ts`), dessen `Deployment`s ihre Bundles bauen und als Revision hochladen (in R2, pro Netzwerk unter ihrem SHA-256), das `Network`-Objekt hält die Zuweisungen von Selektor zu Revision und sagt jeder Instanz über den Kontrollkanal, welche Bundles sie laufen lässt (`Bundles`, bei jedem `Hello` und jeder Zuweisung). Ihr Connector holt fehlende Bundles signiert von der Registry, prüft den Hash und legt sie in den Ordner der Runtime, die tauscht wie bei `mk dev`. Zurückrollen ist `mk rollback`, eine Zuweisung entfernen `mk undeploy`, beides einmalige Eingriffe, während der Stack den Soll-Zustand hält, Versionen und Deployments nach dem Vorbild von Cloudflare Workers. Wie es weitergeht, mit kontrollierten Updates für laufende Runden, Wellen, Hostnamen und den Updates der Plattform, steht in [projects.md](projects.md). Offen außerdem: `mk dev` gegen einen Server im Netzwerk.

| Was | Wer | Wie |
|---|---|---|
| **Code des Betreibers** (Games, Proxy-Bundles, Routing) | Der Betreiber, `mk deploy` | Revision, inhaltsadressiert auf Cloudflare (R2), Zuweisungen versioniert in einem Durable Object pro Netzwerk. Runtimes erfahren über den Connector davon und tauschen wie in `mk dev`, sofort, wenn leer, am Rundenende (das Bundle sagt, wann es sicher ist) oder stufenweise |
| **Unsere Bundles beim Betreiber** (`/browser`, Rückweg nach einem Kick) | Wir | Als Abhängigkeit mit seinem nächsten `mk deploy`, oder als Revision an Instanzen mit `kanal=minekube` |
| **Paket-Tabellen** für Proxy und Wartesaal | Wir, aus Mojangs JAR generiert | Revision an alle Proxys, signiert |
| **Unsere Bundles auf Cloudflare** (Routing-Standard, Hub, Browser) | Wir, wie `infra/` heute | Deploy über Alchemy; beim Betreiber ändert sich nichts |
| **Native Teile** (Connector, Runtime-JARs, Proxy) | Wir, selten | Signierte Releases. Der Connector handelt beim Verbinden Version und Fähigkeiten aus, alte Kerne funktionieren lange weiter, Dashboard und `mk` warnen. Der Proxy kann sich auf Wunsch selbst aktualisieren |

Was oft wechselt, ist damit Code im Bundle oder Daten; was beim Betreiber als Binary liegt, wechselt selten.

## Der Hub

> **Simpel:** `play.g.minekube.net` als Netzwerk aus Paper-Servern mit Browser-Bundle.
> **Ideal:** Live-Vorschau, `/browser` als Standard-Bundle, Hub-Knopf im Minekube-Client.

Der Minekube-Hub im Spiel ist selbst ein Minekube-Netzwerk, auf unseren Servern und gebaut wie jedes andere: Velocity mit Runtime, Paper-Server mit dem Browser als Effect-Bundle gegen dasselbe SDK. Er ist unser wichtigstes Dogfooding (Grundsatz 7).

```mermaid
flowchart LR
    P["Spieler"] -->|"play.g.minekube.net"| R1["Relay"]
    R1 --> V["Minekube-Velocity"]
    V --> H1["Paper hub<br/>Browser-Bundle"]
    V --> H2["Paper hub-2"]
    H1 -.->|"Transfer an netz.g.minekube.net"| R2["Relay"]
    R2 --> N["Connector des Netzwerks"]
```

- **Hin:** Spieler joinen `play.g.minekube.net`, stöbern im Browser (Netzwerke, Games, Live-Vorschau aus der [Live-Ansicht](live-view.md)) und werden per `Transfer` an den Minekube-Namen des Ziels geschickt. Ist das Ziel nicht erreichbar, fängt das Relay den Spieler im Wartesaal auf.
- **Zurück**, ohne Zwang, über drei Türen: `/browser` aus dem Standard-Bundle von Connect (Netzwerke lassen es an, weil der Hub ihnen Spieler bringt), „Zurück zum Hub“ im Wartesaal, und ein Hub-Knopf im Minekube-Client, unabhängig vom Server.
- **Kosten:** die Hub-Server selbst, wachsend mit den Spielern im Hub. Das ist das Schaufenster des Produkts, kein Aufwand pro Netzwerk.

## Wer was kontrolliert

Ein Netzwerk kann fast eigenständig sein. Velocity, Paper, Runtimes, Netzwerk-Code und Games laufen auf eigener Hardware, und der Code ist offen. Mit öffentlicher IP braucht es kein Relay. Identität und Login liegen bei Mojang und Xbox, wer rein darf, entscheidet der Netzwerk-Code im Pre-Login. Ein Betreiber kann sogar eigene Relays betreiben.

Minekube liefert, was allein schwer oder teuer ist:

| Dienst | Warum ein Netzwerk ihn will |
|---|---|
| Erreichbarkeit hinter NAT: Relays, iroh-Discovery, `*.g.minekube.net` | Zu Hause oder ohne offene Ports geht es sonst nicht |
| DDoS-Schutz, Anycast | Teuer und Betrieb |
| Bedrock-Signalisierung und TURN | Ohne Port 443, Zertifikat und Relay-Adresse kein Bedrock hinter NAT |
| Wartesaal, Aufwecken, Hosting über Akua | Schlafende Server, unsichtbare Neustarts |
| Minekube Browser, Live-View, Replays | Spieler finden das Netzwerk |
| Wechsel zwischen Netzwerken, Freunde und Partys über Netzwerke hinweg | Braucht eine gemeinsame Stelle |

**Kontrolle über Namen und Anmeldung, nicht über Verkehr.** Verkehr kostet Geld, Namen und Anmeldungen fast nichts. Diese Kontrollpunkte bleiben auch, wenn der Verkehr nicht durch uns läuft:

| Kontrollpunkt | Was Minekube damit kann | Kosten |
|---|---|---|
| Namen (`*.g.minekube.net`, CNAMEs auf uns) | Netzwerk umleiten, sperren, Namen entziehen | DNS bei Cloudflare, praktisch null |
| Anmeldung des Connectors (Schlüssel gehört zu einem Workspace) | Relays nehmen nur registrierte Schlüssel an; Schlüssel sperren heißt offline | Worker und Datenbank, Cent-Beträge |
| Verzeichnis (Discovery, Minekube Browser) | Wer gelistet und auffindbar ist, wer Ziel von Transfers sein darf | Worker, Cent-Beträge |
| Status-Snapshots (Relays beantworten Pings) | Spielerzahlen, Version, Online-Status | Ein paar Bytes pro Ping |
| Transfers an Minekube-Namen | Wohin Spieler wechseln; Fehlschläge landen im Wartesaal | Nur der Join |

Ein Netzwerk mit eigener IP, das im Browser gelistet sein, Transfers empfangen oder den Wartesaal nutzen will, meldet seinen Connector trotzdem an; es hängt dann an unserem Verzeichnis, nicht an unserer Bandbreite.

**Kontrolle im Spiel über die Runtime, nicht über das Relay.** Im Online-Modus ist die Verbindung zwischen Client und Endpunkt Ende-zu-Ende verschlüsselt; das Relay kann nicht mitlesen und nichts einfügen. Nachrichten, Befehle und Transfers kommen vom Endpunkt, über die echte API in seiner Runtime (`sendMessage`, `CommandManager`, `transferToHost`). Minekubes Standard-Features dort (`/browser`, Rückweg nach einem Kick, Hinweise) sind Bundles, die Connect mitbringt und der Betreiber abschalten kann (Grundsatz 7). Erzwungene Kontrolle im Spiel gäbe es nur mit einem Relay, das den Login terminiert und Pakete liest; das ist der alte Edge-Plan mit jeder Minecraft-Version nachziehen, CPU pro Byte und Zustand, den diese Architektur ersetzt. Wo Minekube Kontrolle braucht, betreibt es den Endpunkt selbst: im [Hub](#der-hub) und auf Servern, die Akua hostet.

Über Spieler hat Minekube bewusst kaum Kontrolle: Wir authentifizieren niemanden und sehen keinen Spielinhalt; ein Relay sieht Metadaten (IP, Hostname, Zeiten, Datenmenge). Bannen kann der Betreiber auf seinen Servern. Minekube kann ein *Netzwerk* von seinen Diensten nehmen: Relay-Schlüssel sperren, aus dem Browser nehmen, Namen entziehen. Das reicht für Missbrauch und rechtliche Fälle. Die Bindung zu Spielern entsteht dort, wo sie freiwillig Minekube-Produkte nutzen: Browser, Minekube-Client, ein optionales Minekube-Profil (Mojang-UUID plus Freunde, Verlauf, Partys über Netzwerke hinweg). Mehr Kontrolle gäbe es nur, wenn alle Logins durch Minekube liefen; das wäre wieder der teure, angreifbare Edge, den diese Architektur ersetzt.

## Was auf Cloudflare liegt

Autorisierung (welcher Connector-Schlüssel gehört zu welchem Workspace und Netzwerk), iroh-Discovery, DNS-Steuerung, Bedrock-Signalisierung, Revisionen und ihre Zuweisung, netzwerkweiter Zustand (Effect Entities, Workflows), Dashboard und API, der Minekube Browser und das Live-Relay. Kein Watch-Service und kein NATS im Join-Pfad: Ein Relay öffnet einfach einen Stream zum Connector, und der nimmt an oder lehnt ab. Java-Joins hängen damit nur an Caches in Relay und Connector, nicht an einem Aufruf bei Cloudflare. Bedrock-Joins hängen dagegen an der Signalisierung auf dem Worker; fällt Cloudflare aus, joint kein Bedrock-Spieler, der über diesen Hostnamen kommt.

## Versionen

> **Simpel:** ViaVersion auf den Paper-Servern, Matrix lokal (gebaut).
> **Ideal:** Matrix nachts in CI unter `xvfb`; ältere Clients nur hinter Velocity oder dem Proxy.

Übersetzt wird am Einstieg und nur für Sitzungen, deren Version von der des Servers abweicht: auf den Paper-Servern mit ViaVersion und ViaBackwards, auch hinter Velocity (Velocity spricht jede Client-Version selbst, und auf Paper kennt ViaVersion den Zustand des Servers), im Minekube-Proxy später mit ViaLite. Netzwerk-Code und Paper sehen damit immer die Version des Servers, und die generierten Typen sind die einer Version. ViaLite läuft dort als ein warmer Prozess pro Proxy, der viele Sitzungen trägt, und nur, wenn eine solche Sitzung existiert. Gate betreibt [ViaLite](../vendor/gate/.web/docs/vialite/index.md) heute hinter dem Proxy, als Subprozess (Standard) oder eingebettete native Bibliothek, wo unterstützt. Wie oft das vorkommt, wird zuerst gemessen.

Versionsgrenzen, die diese Architektur voraussetzt: Velocity Modern Forwarding zu Paper ab [1.13](https://docs.papermc.io/velocity/player-information-forwarding/) (Paper mit `online-mode=false` und `proxies.velocity.secret`), Konfigurationsphase ab 1.20.2, `Transfer` und Cookies ab 1.20.5. Ältere Clients bekommen Wartesaal und Wechsel ohne Velocity nicht.

## Sicherheit und Missbrauch

- Relays bedienen nur registrierte Schlüssel und nur Hostnamen, die zu diesem Schlüssel gehören (Moxy #776, #777).
- Quotas pro Netzwerk für Bandbreite und Sitzungen auf Minekube-Relays (#778). Sperren heißt: Schlüssel aus der Tabelle nehmen, offene Streams schließen (#779).
- Relays sehen Spieler-IPs, und eine IP ist nach DSGVO ein personenbezogenes Datum. Wer ein Relay für fremde Netzwerke betreibt, verarbeitet sie im Auftrag und braucht eine Vereinbarung nach Art. 28 DSGVO, außerhalb der EU auch eine Grundlage für die Übermittlung. Für den Betreiber eines Relays gilt für durchgeleitete Inhalte das Haftungsprivileg der reinen Durchleitung ([DSA Art. 4](https://eur-lex.europa.eu/legal-content/DE/TXT/?uri=CELEX:32022R2065)), solange er nichts auswählt oder ändert; Missbrauchsmeldungen und DDoS gegen seine IP landen trotzdem bei ihm. Das ist eine Einschätzung, keine Rechtsberatung. Stufen: Minekube-Relays als Standard, Relays, die ein Betreiber für sein eigenes Netzwerk betreibt (er sieht die IPs ohnehin), und verifizierte Partner mit Vereinbarung.
- Ein Relay kann eine falsche Spieler-IP weitergeben. Bans hängen an Konto und UUID, die IP ist nur ein Hinweis.
- DDoS trifft das Relay, nicht den Server, solange die Adresse des Servers nicht veröffentlicht ist. Direkter Java-Zugang und direktes WebRTC für Bedrock veröffentlichen sie. DNS schwenkt auf andere Relays; für große Netzwerke ein geschütztes Relay (TCPShield, Spectrum) als bezahlte Stufe.
- Netzwerk-Code läuft beim Betreiber und hat dessen Rechte. Relays führen keinen Kundencode aus.

## Betrieb und Kosten

**Was Minekube noch betreibt:** Cloudflare (Workers, Durable Objects, DNS, Bedrock-Signalisierung, TURN als Rückfall), Relays mit eingebautem iroh-Relay in einigen Regionen und den Wartesaal. Alles andere läuft beim Betreiber.

**Größenordnung, Listenpreise, nicht gemessen:** Bei Hetzner sind in EU-Standorten 20 TB Traffic pro Monat enthalten, Überschreitung rund 1 € pro TB; in USA und Singapur weniger und je nach Tarif ([Abrechnung](https://docs.hetzner.com/cloud/billing/faq/)). Rund ein TB Gameplay im Monat passt damit in die Inklusivmenge. Ein Dutzend kleine VPS für sechs Regionen läge um eine Größenordnung unter den bisherigen 121 bis 160 $ für Fly. TURN kostet erst nach 1.000 GB im Monat. Den Workers-Tarif und Durable Objects zahlt Minekube ohnehin.

**Was um 3 Uhr nachts ausfällt:**

| Ausfall | Wirkung | Gegenmittel |
|---|---|---|
| Ein Relay | Alle Java-Spieler darauf fliegen; neue Joins scheitern bis DNS umschaltet und Caches ablaufen | Zwei Relays pro Region, Health-Prüfung, Anycast als Stufe |
| Connector eines Endpunkts | Neue Joins über Relays landen im Wartesaal; bestehende Spieler bleiben, solange die Plattform läuft | Der Connector verbindet selbst neu; er hält keinen Zustand außer Schlüssel und Cache |
| Endpunkt (Velocity oder Paper) | Seine Spieler fliegen; neue Joins landen im Wartesaal | Hinter Velocity nur das Backend; der Rest hängt am Betreiber |
| Proxy-Bundle hängt (Minekube-Proxy) | Abonnierte Pakete warten | Zeitbudget im Rust-Kern, danach unverändert weiter; `workerd` neu starten, bis dahin reine Mechanik |
| Cloudflare | Keine Revisionen, kein Dashboard, keine Bedrock-Joins; Java-Joins laufen aus Caches weiter | Caches in Relay und Connector; Bedrock hat keinen Rückfall außer direkter Signalisierung im Connector |
| Mojangs Session-Server | Keine neuen Online-Logins, für alle Minecraft-Server gleich | Keiner, der die Sicherheit hält (siehe Cookies) |

## Festgelegt nach der Prüfung

### Kein Gate

Gate ([`vendor/gate`](../vendor/gate)) hat einen Großteil der Mechanik schon (Login, Konfigurationsphase, `TransferToHost`, Cookies, Lite-Modus, ViaLite, GeyserLite). **Festgelegt:** Wir bauen trotzdem nicht darauf. Connector, Relay und Proxy sind ein schlankes Rust-Programm, das nur kann, was nötig ist, mit wenig RAM und CPU und einer Implementierung für alle Betriebsarten. Gate bleibt eine Referenz zum Nachlesen, wie sich etwas verhalten soll, nicht zum Betreiben.

### Bestehende Netzwerke und kleine Hoster

- **Velocity und BungeeCord:** bleiben der Proxy. Velocity bekommt eine Runtime wie Paper; Relays zeigen auf Velocity, Backends hängen per Schlüssel dran.
- **Mehrere Server auf einem Host:** ein Connector pro Prozess, keine zusätzlichen Prozesse; der feste Preis ist eine iroh-Verbindung pro Endpunkt.
- **Panels mit einem Port:** Über das Relay braucht ein Endpunkt gar keinen offenen Port. Direkt erreichbar reicht der eine Port für Java-TCP und, mit Bedrock-Signalisierung auf dem Worker, für Bedrock-UDP.
- **Hosts ohne UDP:** Java über den iroh-Relay-Dienst per HTTPS, Bedrock nur über einen TURN-Kandidaten per TCP/TLS.
- **Alte Clients:** Ohne Konfigurationsphase (vor 1.20.2) und ohne `Transfer` (vor 1.20.5) gibt es Wechsel und Wartesaal nur hinter Velocity oder dem Minekube-Proxy. Mehr wird erst gebaut, wenn Messungen zeigen, wie viele Spieler das betrifft.

### Community-Relays

Spieler wählen ihr Relay nicht, sie tippen einen Hostnamen. Ein fremdes Relay sieht ihre IPs, kann ihnen einen falschen Server zeigen und wird zum Ziel von DDoS und Missbrauchsmeldungen. In der Minecraft-Szene sind IP-Grabber ein echtes Problem.

**Festgelegt:** Kein offener Pool, in dem Freiwillige den Verkehr fremder Netzwerke tragen. Stattdessen Minekube-Relays als Standard, Relays des Betreibers für sein eigenes Netzwerk (keine neue Partei) und Partner mit Vertrag.

### Anycast als Ausfallschutz

Ohne Anycast hängt die Ausfallsicherheit an DNS, und das kann der Java-Client nicht (siehe SRV oben). Ein ausgefallenes Relay kostet neue Joins mindestens eine TTL lang. Fly bietet Anycast, aber kein brauchbares QUIC; Spectrum bietet Anycast mit Schutz, auf Pro und Business aber nur [eine Minecraft-App](https://developers.cloudflare.com/spectrum/protocols-per-plan/) pro Zone und [10 Hostnamen pro Konto](https://developers.cloudflare.com/spectrum/reference/limitations/), Bedrock gar nicht, und [TCP zu einem Worker](https://developers.cloudflare.com/spectrum/how-to/route-tcp-traffic-to-a-worker/) ist Beta. Ein einziger Minekube-Einstieg auf Spectrum, dessen Worker den Handshake liest und über [Workers VPC](https://developers.cloudflare.com/workers-vpc/) und einen Tunnel zum Host weiterreicht, wäre die Variante ganz ohne eigene Relays; ihre Kosten bei rund einem TB Gameplay pro Monat sind nicht bekannt.

**Festgelegt:** Zwei Minekube-Relays pro Region hinter einer Health-Prüfung mit 60-s-TTL als Start. Anycast (eigene Adressen oder Spectrum) als bezahlte Stufe für Netzwerke, denen ein paar Minuten Ausfall zu viel sind. Die Spectrum-Variante als eigener Kostenversuch.

## Von Passage gelernt

[Passage](https://github.com/scrayosnet/passage) (Scrayos, Rust, MIT) ist ein Einstieg ohne Proxy: Login im Online-Modus, Ressourcenpakete in der Konfigurationsphase, dann `Transfer` zum Backend und die Verbindung ist weg. Wir deployen es nicht; jedes Backend muss dort für den Client direkt erreichbar sein, und Paket-IDs sind von Hand aus dem Wiki übertragen. Drei Dinge übernehmen wir:

- **Eine Versionsmatrix mit dem offiziellen Client.** Passage schreibt selbst, dass Unit-Tests falsche Paket-IDs nicht finden, weil beide Seiten denselben Code teilen. Sein [`client_conformance.rs`](https://github.com/scrayosnet/passage/blob/main/tests/client_conformance.rs) installiert den offiziellen Client wie ein Launcher (JAR, Bibliotheken, Assets, mit Cache) für jede Protokollgrenze von 1.20.6 bis 26.3, startet ihn mit Offline-Sitzung (`--accessToken 0`, feste `--uuid`) und `--quickPlayMultiplayer`, auf CI unter `xvfb-run`, nachts, und verlangt, dass er dem `Transfer` folgt. Unsere e2e-Tests mit echtem Client laufen nur gegen 26.3. Für Velocity, ViaVersion, Wartesaal und Connector bekommen sie dieselbe Matrix über die Versionen, die wir unterstützen. Hinweis von dort: 26.3 hängt ohne Vulkan-Treiber, statt abzubrechen.
- **Ein Trace pro Spielerreise.** Neben einem signierten Auth-Cookie setzt Passage einen unsignierten Sitzungs-Cookie (`passage:session`) mit Sitzungs-ID, ursprünglicher Adresse und OpenTelemetry-Kontext. Ein Join über Relay, Wartesaal und mehrere Transfers wird so ein Trace. Wir übernehmen nur den Sitzungs-Cookie: Er gibt keinen Zugang, also schadet es nicht, dass jeder Zielserver ihn lesen kann. Das Überspringen der Mojang-Prüfung per Auth-Cookie bleibt bei uns aus (siehe [Zwischen Servern wechseln](#zwischen-servern-wechseln)).
- **PROXY-Protokoll für die echte Client-IP.** Passage spricht HAProxy-PROXY-Protokoll v1 und v2, und Velocity und Paper verstehen es ab Werk (`proxy-protocol`). Der Connector setzt die Adresse der lokalen Verbindung im Prozess selbst; wo eine Verbindung über einen Socket weitergeht (Wartesaal, direkter Modus hinter einem Load Balancer, Minekube-Proxy zu Paper), übergeben wir die Client-IP als PROXY-Protokoll v2 statt in einem eigenen Format.

Außerdem bestätigt Passage, dass Halten in der Konfigurationsphase in der Praxis trägt (Keepalive alle 16 s, solange Ressourcenpakete laden), und sein Test-Adapter [`held.rs`](https://github.com/scrayosnet/passage/blob/main/passage-router/src/adapter/held.rs), der erst auf Freigabe antwortet, ist das Muster für Tests des Wartesaals, während er auf eine Entscheidung von Cloudflare wartet. Sein Protokoll-Toolkit `passage-core` (Login, Konfigurationsphase, Transfer) kommt als Bibliothek für den Wartesaal in Frage; entschieden wird das bei Schritt 3.

## Was sich gegenüber dem bisherigen Plan ändert

| Edge-Plan auf Fly | Erster Entwurf (Proxy beim Server) | Jetzt |
|---|---|---|
| Rust-Edge mit Anycast, Connector im Server | Rust-Proxy als zweiter Prozess auf jedem Host | Connector im Prozess jedes Endpunkts, dumme Relays, kein Prozess pro Server bei Minekube oder beim Betreiber |
| Festes Event-Set (`player.joined`, `server.kicked`) | Pakete aus Mojangs JAR | Die echte API jeder Plattform: Velocity, Paper; Pakete erst im Minekube-Proxy |
| Kundencode nur auf Cloudflare | Kundencode in `workerd` im Proxy | Kundencode in den Runtimes von Velocity und Paper, geteilter Zustand auf Cloudflare |
| Sitzungen im Edge | Sitzungen im Proxy beim Server | Der Minekube-Proxy hält Sitzungen, wo er unabhängig von Paper lebt, oder Velocity; sonst Wartesaal im Relay |
| GeyserLite als eigene Maschine | Bedrock im Proxy jedes Servers | Bedrock am Einstieg: Signalisierung auf dem Worker, WebRTC über TURN oder direkt, Geyser als Plugin, später Geyserite |
| ViaLite auf jedem Edge | ViaLite im Proxy | ViaVersion auf dem Einstieg, ViaLite nur im Minekube-Proxy |
| Watch auf Durable Objects | Kein Watch im Join-Pfad | Kein Watch im Join-Pfad |

## Reihenfolge und Versuche

**Simpel, in dieser Reihenfolge:**

1. **Velocity-Runtime.** Gebaut: Velocity 4.3.1, `mk server --network`, `examples/lobby`, `mk init --proxy`, Thread-Sicherheit für JS-Callbacks in `runtime-core`, Versionsmatrix (`bun run test:matrix`).
2. **Connector, Relay und Registry.** Gebaut, lokal; siehe [Stand](#stand-schritt-2). Bauplan: [connector.md](connector.md). Rust mit iroh, Connector per FFM in der JVM mit der Netty-Injektion aus `connect-java`, Relay liest den Hostnamen und öffnet den Stream, Registry mit Labels und Selektoren auf Cloudflare, Anmeldung per Bestätigungslink. Beweis: Velocity und ein Paper ohne offenen Port sind für einen echten Client über ein lokales Relay erreichbar; ein Backend auf einem anderen Host hängt per Selektor dran; die IP des Endpunkts wechselt während des Spiels ohne Disconnect. Gemessen: Latenz, Speicher im Prozess, wie oft ausgehendes UDP gesperrt ist. Die Schema-Quelle für `Route`, `LabelSelector` und `Sessions` entsteht hier.
3. **`mk deploy`.** Revisionen an Selektoren, Soll-Zustand im Durable Object, Tausch wie in `mk dev`.
4. **Route und Wartesaal.** `Routing.make` auf Cloudflare, `Route.Hold` im Relay für Neustart, Aufwecken und Warteschlange, `Transfer` über Minekube-Hostnamen mit Mojang-Prüfung. Gemessen: Dauer eines Wechsels und wie viel davon die Prüfung ist.
5. **Hub** `play.g.minekube.net` als erstes eigenes Netzwerk, mit Browser-Bundle.

**Ideal-Ausbau, wenn das Simple trägt:**

6. **Proxy-Betriebsart** im selben Programm: Fallback-Raum über einen Paper-Absturz auf einer VM, Wechsel ohne neuen Login, Paket-Tabellen als Daten, RAM pro Host. Dafür der Protokoll-Generator für alle Pakete.
7. **Bedrock.** Ein Client ab 26.60 verbindet sich per WebRTC mit einem Connector, signalisiert über einen Worker auf Port 443. Matrix: öffentliche IP, Portweiterleitung, typischer Heimrouter, CGNAT, Host ohne UDP mit TURN über TLS. Transfer zwischen zwei Endpunkten mit geteiltem Identitätsschlüssel ohne Nachfrage. Netzwechsel des Bedrock-Spielers.
8. **iroh im Minekube-Client.** Direkte Verbindung zum Connector, Wechsel von WLAN ins Mobilnetz ohne Disconnect.
9. **Versionsmatrix nachts in CI** unter Linux mit `xvfb`, damit lokal keine Fenster aufgehen. Gebaut: `.github/workflows/matrix.yml`, nachts, auf Knopfdruck und wenn sich die Matrix ändert; der erste Lauf spielte alle Versionen in 12 Minuten.
10. **DNS und Anycast.** Wie lange dauert es bei einem Relay-Ausfall mit 60-s-TTL, bis neue Java-Joins wieder gehen, über verbreitete Resolver? Danach Anycast als bezahlte Stufe.
11. **Pakete abfangen in `workerd`**, wenn Bedarf da ist: RSS, Zeit zum Tauschen, Speicher nach 500 Speichervorgängen, AES-CFB8 nativ gegen Wasm.

## Stand Schritt 2

*Gebaut und gemessen am 5. Dezember 2026, alles lokal auf einem Mac mit Apple Silicon, über Loopback. Nichts davon läuft in Produktion: kein Relay auf einer VPS, keine Registry auf Cloudflare.*

**Was läuft.** `mk server --network` startet die Minekube API in `workerd`, das Relay auf 25577 und Velocity und zwei Paper-Server mit Connector, alle nur auf 127.0.0.1. Velocity findet `lobby` und `arena` per Selektor (`stage=lobby`, `game=arena`) über die Registry und erreicht sie Connector zu Connector über iroh. Ein neuer Connector ohne Netzwerk gibt einen Code aus, `mk claim <code> --network <netz>` nimmt ihn auf, `mk instances list -l …` listet mit Labels, Spielern und Status.

| Beweis | Test |
|---|---|
| Echter 26.3-Client über das Relay: Lobby, `/lobby`, Kick zurück in die Lobby, eine Verbindung, kein Disconnect | `examples/lobby/lobby.e2e.ts`, unverändert |
| Offizielle Clients 1.20.6 und 26.3 über das Relay | `MINEKUBE_CLIENT_VERSIONS=1.20.6,26.3 bun run test:matrix` |
| Status-Pings an Velocity über das Relay | `apps/runtimes/velocity/test/runtime.e2e.ts` |
| Paper allein erreichbar | in Schritt 2 von Hand (Ping über das Relay direkt an die Lobby); in Rust `admits_relays_and_its_network_only` mit einem Einstiegs-Server ohne Proxy |
| Netzwerkgrenze: fremdes Netzwerk, unbestätigte Instanz und unbekannter Schlüssel abgewiesen, Relay mit Token angenommen, Relay ohne Token 401 | `apps/platform/relay/tests/api.rs` gegen die Minekube API in `workerd` |
| Backend startet unter neuem Schlüssel neu und ist per Selektor ohne Änderung wieder erreichbar | ebenda |
| Netzwechsel ohne Disconnect | `keeps_players_across_a_network_change` (mit der Einschränkung aus [connector.md](connector.md#netzwechsel)) |

**Messungen.** Latenz als Status-Ping, 200 Proben je Weg, je eine neue Verbindung, Median und p95:

| Weg | Ping in der Verbindung | Status ab Verbindungsaufbau |
|---|---|---|
| Velocity direkt (127.0.0.1:25578) | 0,08 / 0,12 ms | 0,26 / 0,44 ms |
| Velocity über das Relay (25577) | 0,25 / 0,30 ms | 0,44 / 0,58 ms |
| Paper direkt (25580) | 0,05 / 0,09 ms | 0,29 / 0,47 ms |
| Paper über Velocitys Selektor-Port (Connector zu Connector) | 0,30 / 0,38 ms | 1,68 / 2,41 ms |

Das Relay kostet auf Loopback rund 0,2 ms pro Hin und Zurück. Der Aufbau über den Selektor-Port enthält eine `select`-Anfrage an die Registry pro neuer Backend-Verbindung, lokal gut 1 ms, in Produktion eine Runde bis Cloudflare; ein Cache wie im Relay ist der nächste Schritt dort.

| Größe | Wert |
|---|---|
| RSS des Connectors (eigener Prozess, `packages/connect/connector/examples/echo.rs`, ohne JVM) | 15 MB beim Start, 18 MB im Netzwerk ohne Spieler, 20 MB mit 200 Sitzungen |
| Relay ohne Spieler | 20 MB RSS, 0,1 % CPU |
| Relay mit 200 Streams, jeder 1 KiB 20-mal pro Sekunde hin und zurück (4 MB/s je Richtung) | 27 MB RSS, 43 % eines Kerns; der Echo-Connector 16 % |
| Start bis erreichbar | rund 3 s (Paper selbst braucht 6,5 s bis `Done`, Velocity 1,6 s) |
| Ausfall beim Neustart, vom Signal bis zum ersten Echo über das Relay | 5,1 s nach `SIGTERM` wie nach `SIGKILL`; vorher 5 s und 28 s |

Was die Zahlen einschränkt:

- **Die 200 Streams liefen über den iroh-Relay-Dienst, nicht direkt.** Die macOS-Firewall (Stealth-Modus) lässt eingehendes UDP zu einem neuen, unsignierten Programm wie dem Echo-Beispiel nicht durch, also nahm iroh den Weg über den Relay-Dienst, und jedes Byte lief zweimal durch den Relay-Prozess. Java und `minekube-relay` sind freigegeben; zwischen ihnen lief Verkehr direkt über UDP.
- **RTT unter Last, nachgemessen am 5. Dezember 2026 (Europe/Berlin):** Die 11 ms im Median bei 200 Streams mit 20 Hz kamen vom Lastgenerator. Bun feuert 200 versetzte `setInterval` nicht gleichmäßig, sondern in Schüben von bis zu 100 pro Millisekunde. Mit einem Rust-Client, der gleichmäßig verteilt sendet, liegt das Echo über Relay und Connector in der JVM (direkt über UDP, Echo in Netty) bei 0,75 ms im Median. Was echt bleibt: 200 Nachrichten im selben Augenblick, wie ein Server-Tick sie an alle Spieler schickt, brauchen auf macOS rund 9 ms, bis die letzte durch ist, der Median 9 bis 11 ms, über den Relay-Dienst wie direkt. Das ist Rechenzeit pro Nachricht (rund 140 µs CPU für Hin und Zurück über alle Prozesse, drei Viertel davon im Kernel: ein UDP-Paket und mehrere Systemaufrufe pro Nachricht und Hop), keine Wartezeit: Ein größeres Staufenster ändert nichts, mehrere QUIC-Verbindungen pro Peer statt einer auch nicht, weniger Worker-Threads im Relay kaum (8,4 statt 10,8 ms). Linux bündelt Pakete mit GSO und GRO, macOS nicht; gemessen auf Linux ist das noch nicht.
- **Die 3 s bis erreichbar sind fast ganz die Wartezeit von iroh auf seine Netzwerk-Proben** (`PROBES_TIMEOUT`), bevor es das Heim-Relay wählt: Das lokale Relay hat ohne TLS keine QUIC-Adresserkennung, die Probe läuft ins Leere. Ein Relay mit TLS beantwortet sie in einer Runde.
- **Ausfall beim Neustart:** Die 5,1 s sind diese 3 s plus das Zeitlimit von 3 s für den ersten Stream, der vor dem Neustart losging. Vorher hielt das Relay nach einem Absturz die tote QUIC-Verbindung, bis iroh sie nach 30 s aufgab, und vertraute 5 s lang seinem Cache. Behoben: Keep-alive 2 s, totes Ende nach 10 s, eine Antwort ohne Ziel gilt 250 ms, und ein Endpunkt unter neuen Adressen bekommt eine neue Verbindung.
- **Speicher im Prozess:** Die Zahl ist der Connector als eigener Prozess. Im JVM-Prozess teilt er sich `malloc` mit der JVM und lässt sich dort nicht sauber trennen.

