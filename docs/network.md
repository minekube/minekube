# Netzwerke: der Proxy beim Server

*Entwurf, 5. Dezember 2026. Noch nicht entschieden, nichts davon ist gebaut. Ersetzt den Edge-Teil von [Connect: der gemeinsame, schlanke Edge](minekube-games.md#connect-der-gemeinsame-schlanke-edge); die Messungen dort bleiben die Grundlage. Bezug: [Game-Runtime](runtime.md), [Live-Ansicht](live-view.md). Am selben Tag gegen Primärquellen geprüft: Korrekturen stehen im Text, Gegenvorschläge zu Kernentscheidungen unter [Zur Entscheidung](#zur-entscheidung).*

Ein Netzwerk soll sich so entwickeln lassen wie heute ein Game auf Paper: Effect-Code gegen die echte, generierte API, `mk dev`, speichern, und die Änderung wirkt, während die Spieler verbunden bleiben. Dazu gehören Befehle wie `/lobby`, Routing zwischen Servern, Warteschlangen, Partys und was nach einem Kick passiert. Gleichzeitig soll Minekube dafür keine eigene Proxy-Flotte mehr brauchen.

## Grundsätze

1. **Der Proxy sitzt beim Server, nicht in unserer Cloud.** Login, Sitzung, Erweiterungen und Versionsübersetzung laufen auf dem Host des Servers. Damit skalieren unsere Kosten nicht mit den Spielern, und Netzwerk-Code ist Code des Betreibers in seiner eigenen Vertrauensgrenze wie ein Paper-Plugin.
2. **Kein Feature-Code im Proxy.** Der Proxy ist Mechanik: Verbindungen halten, Pakete kodieren, Sitzungen verwalten, Spieler verbinden oder weiterreichen, Bundles hosten und tauschen, Abos und Befehle eines Bundles am Ende seiner Revision abräumen. `/lobby`, Warteschlangen und Kick-Verhalten sind Netzwerk-Code.
3. **Das Minecraft-Protokoll ist der Vertrag.** Pakettypen entstehen aus Mojangs JAR, als Rust-Codecs für den Proxy und als Effect Schema für TypeScript, mit Mojangs Klassen- und Feldnamen. Selbst geschrieben ist nur die kleine Proxy-Mechanik. Kein eigenes Event-Set wie `player.joined`; solche Begriffe sind kleine TS-Bibliotheken über Paketen und Mechanik.
4. **Wo Code läuft, entscheidet das Deployment.** Derselbe Effect-Code läuft im Proxy (im Pfad des Pakets, ohne Netzwerk), in Paper (im Tick) oder auf Cloudflare (netzwerkweiter Zustand). Der Unterschied steckt in einem Layer.
5. **Relays sind dumme Leitungen.** Sie lesen den Hostnamen, reichen Bytes weiter und führen keinen Kundencode aus. Technisch kann sie darum jeder betreiben; wer eines betreibt, sieht aber Spieler-IPs und kann Clients einen falschen Server zeigen (siehe [Spieler erreichen den Server](#spieler-erreichen-den-server)). Wer Relays für fremde Netzwerke betreiben darf, ist deshalb eine Vertrauensfrage, keine technische.
6. **Generiert, wo es geht; gepflegt und gegen Mojang getestet, wo nicht.** Wie beim [Codegen-Prototyp](../tools/java-protocol-codegen/README.md).

## Aufbau

Ein Rust-Programm aus denselben Crates in drei Rollen; der Proxy bringt dazu `workerd` als Host für Netzwerk-Code mit (siehe [JS im Proxy](#ein-netzwerk-entwickeln)):

```mermaid
flowchart LR
    Java["Java-Client"] -->|"TCP, DNS/SRV"| Relay
    Java -.->|"direkt, wenn erreichbar"| Proxy
    Bedrock["Bedrock-Client"] -->|"HTTPS :443: Signalisierung"| Workers
    Bedrock -->|"WebRTC/UDP, direkt oder über TURN"| Proxy
    subgraph Host["Server-Host des Betreibers"]
        Proxy["Proxy (Rust)<br/>Login · Sitzungen<br/>Bedrock-Übersetzung · ViaLite bei Bedarf"]
        Scripts["workerd<br/>Netzwerk-Bundle pro Revision"]
        Proxy <-->|"nur abonnierte Pakete"| Scripts
        Paper["Paper + Runtime<br/>nur localhost"]
        Proxy -->|"Modern Forwarding"| Paper
    end
    Relay["Relay<br/>Minekube oder Betreiber"] -->|"iroh/QUIC, ein Stream pro Spieler"| Proxy
    Workers["Cloudflare<br/>Autorisierung · Discovery · DNS<br/>Signalisierung · Durable Objects"]
    Proxy <-->|"Revisionen, Abos, Zustand"| Workers
```

| Rolle | Läuft wo | Aufgabe |
|---|---|---|
| **Proxy** | Auf jedem Server-Host, gestartet und überwacht vom Runtime-Plugin, als eigener Prozess | Terminiert den Login im Online-Modus, hält die Client-Verbindung, gibt sie an Paper auf localhost weiter, hostet das Netzwerk-Bundle, übersetzt Bedrock und bei Bedarf Versionen. Als eigener Prozess überlebt er einen Absturz oder Neustart von Paper, **aber nur, wenn seine Lebensdauer nicht an die von Paper gebunden ist** (siehe [Lebensdauer des Proxys](#1-wo-die-sitzung-einen-neustart-überlebt)). In Hosting-Panels mit einem Container pro Server ist sie das. |
| **Relay** | Bei Minekube auf beliebigen VPS, beim Betreiber selbst, oder gar nicht | Nimmt Java-TCP an, liest den Hostnamen aus dem Handshake und reicht die Bytes per iroh/QUIC an den Proxy des Servers. Beantwortet Server-Listen-Pings aus signierten Status-Snapshots. Hostname-Routing ohne Login macht [Gate Lite](../vendor/gate/.web/docs/guide/lite.md) heute schon; neu ist nur der Tunnel zum Proxy. |
| **Lokal** | `mk dev` | Proxy und Paper auf dem Entwicklerrechner, Netzwerk-Bundle mit Hot Reload. |

**Begriffe:** „Relay“ meint hier unseren Java-Einstieg. iroh hat eigene [Relay-Server](https://docs.iroh.computer/concepts/relays) für Verbindungen, die nicht direkt zustande kommen. Damit ein iroh-Rückfall keinen zweiten Umweg erzeugt, sollte unser Relay den iroh-Relay-Dienst selbst mitbringen ([`iroh-relay`](https://docs.rs/crate/iroh-relay/1.0.0) ist eine Bibliothek und ein Binary).

## Ein Netzwerk entwickeln

Ein Netzwerk-Bundle hat dieselbe Form wie ein Game: eine Effect-UI-Komponente mit Zustand und Nachrichten, Abos, die Pakete oder Proxy-Ereignisse in Nachrichten verwandeln, und Commands als Layer, die die Mechanik des Proxys aufrufen. Skizze, die Namen sind nicht festgelegt:

```ts
import { Network, Proxy } from "@minekube/network";
import { Effect, Layer } from "effect";
import { Lobby, LobbyMessage, SendToLobby } from "./Lobby.ts";

const LobbyNetwork = Network.component(Lobby).make({
  subscriptions: () => [
    // Ein Befehl: der Proxy hängt ihn in den Befehlsbaum, den Paper schickt, und fängt ihn ab.
    Network.command("lobby", (session) => LobbyMessage.Asked({ session: session.id })),
    // Ein Kick von Paper: abgefangen, bevor der Client ihn sieht.
    Network.packet("net.minecraft.network.protocol.common.ClientboundDisconnectPacket", (packet, session) =>
      LobbyMessage.Kicked({ session: session.id, reason: packet.reason }), { cancel: true }),
    // Paper ist weg (Absturz, Neustart): die Sitzung wartet im Ladebildschirm.
    Network.backendLost((session) => LobbyMessage.ServerGone({ session: session.id })),
  ],
});

const Commands = Layer.mergeAll(
  SendToLobby.toLayer(Effect.gen(function* () {
    const proxy = yield* Proxy;
    return ({ session, reason }) => proxy.transfer(session, "lobby.example.net", { reason });
  })),
);
```

**Der Ablauf:**

1. `mk init` legt ein Projekt an, das Games und Netzwerk-Code nebeneinander enthalten kann. `mk dev` startet lokal Paper mit Runtime und den Proxy davor; man joint `localhost` wie heute.
2. Speichern baut das Bundle neu und tauscht es im laufenden Proxy. Der alte Scope räumt seine Abos und Befehle ab. Der Proxy schickt dem Client den neuen Befehlsbaum, also erscheint `/lobby` sofort in der Tab-Vervollständigung. Die Verbindung bleibt.
3. Paper neu starten oder abstürzen lassen: Der Proxy holt den Client in die Konfigurationsphase (Ladebildschirm, Keepalive läuft weiter), meldet ihn an, sobald Paper zurück ist, oder führt aus, was das Netzwerk für `backendLost` vorsieht. Die Konfigurationsphase gibt es ab 1.20.2; ältere Clients brauchen eine Limbo-Welt im Spielzustand, wie sie Velocity-Plugins ([LimboAPI](https://github.com/Elytrium/LimboAPI/releases/), [VelocityReconnect](https://hangar.papermc.io/MrFinky/Velocityautoreconnect)) bauen. Velocity selbst hält Spieler nicht, es leitet bei einem Ausfall nur auf einen anderen Server um oder kickt.
4. Die Devtools zeigen Nachrichten und Zustand des Netzwerk-Bundles wie bei Games; MCP gibt Agenten denselben Zugang. Ein Agent sieht über die Typen, welche Pakete es gibt, mit Mojangs Namen.
5. Tests wie bei Games: Regeln gegen aufgezeichnete Nachrichten, und e2e mit echten Clients, die über den Proxy joinen.
6. `mk publish` erzeugt eine Revision. Jeder Proxy im Netzwerk bekommt sie über die Kontrollebene und schaltet sie zum gewünschten Zeitpunkt um, wie eine Game-Revision.

**Wo welcher Teil läuft:**

| Ort | Wofür | Kosten pro Aufruf |
|---|---|---|
| Im Proxy | Alles, was ein Paket betrifft: abbrechen, ändern, beantworten, Befehle, Kick-Verhalten | Kein Netzwerk. Nur abonnierte Pakete werden dekodiert und an JS gegeben; alles andere geht roh durch |
| In Paper | Spiellogik im Tick (Games wie heute) | Kein Netzwerk |
| Auf Cloudflare | Was mehrere Server teilen: Warteschlangen und Partys als Effect Entities auf Durable Objects, Workflows für das Starten von Instanzen | Ein Aufruf von wenigen Millisekunden; nie im Pfad eines Pakets, das auf die Antwort warten müsste |

**JS im Proxy: `workerd`, nicht `deno_core`.** Der Entwurf wollte V8 über `deno_core` einbetten. Das ist eine Sackgasse: Cloudflare hat am 9. Oktober 2026 das Deno-Team übernommen, Deno bekommt bis Oktober 2027 nur noch Fehler- und Sicherheitsreleases, neue Features werden nicht mehr gemergt ([Socket](https://socket.dev/blog/deno-acquisition)). Das Repository von `deno_core` ist archiviert und in `denoland/deno` aufgegangen; die letzte Crate-Version ist 0.413.0 vom 21. Oktober 2026. Weiter gepflegt wird `rusty_v8`, mit dem Ziel, es in `workerd` zu integrieren. Der Ersatz ist [`workerd`](https://github.com/cloudflare/workerd), Cloudflares Open-Source-Runtime für Workers, als eigener Prozess neben dem Rust-Kern:

- **Hot Reload über den Worker Loader.** Selbst betriebenes `workerd` kennt die Bindung `workerLoader` ([`workerd.capnp`](https://github.com/cloudflare/workerd/blob/main/src/workerd/server/workerd.capnp)): Sie lädt Worker aus Code, der zur Laufzeit übergeben wird, cacht sie unter einem Namen und entlädt unbenutzte. Jede Revision eines Netzwerk-Bundles ist ein solcher Worker mit der Revisions-ID als Namen ([Worker Loader API](https://developers.cloudflare.com/workers/runtime-apis/bindings/worker-loader/)). Speichern heißt: neue ID laden, der Rust-Kern leitet abonnierte Pakete an die neue Revision und schließt die Abos der alten. Cloudflares [Kitesurf](https://github.com/cloudflare/kitesurf) macht genau das: lokal frische Isolates in `workerd` (sein `scripts/workerd-config.mjs` übersetzt `worker_loaders` aus Wrangler in `(name = …, workerLoader = ())`), auf Cloudflare dieselbe API als Dynamic Workers.
- **Derselbe Code lokal und auf Cloudflare.** Ein Bundle läuft unverändert im Proxy und auf [Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/), und Warteschlangen und Partys auf Durable Objects nutzen dieselbe Runtime. Für Netzwerk-Code gibt es damit eine Laufzeit statt zwei; Grundsatz 4 wird wörtlich wahr.
- **Kein gehärteter Sandkasten.** `workerd` trennt Worker nach ihren Bindungen, hat aber laut [README](https://github.com/cloudflare/workerd#security) keine Verteidigung in der Tiefe gegen eigene Fehler. Auf dem Host des Betreibers ist das sein eigener Code, also dieselbe Vertrauensstufe wie ein Paper-Plugin. Fremder Code mehrerer Mandanten gehört auf Cloudflare.
- **Speicher beim häufigen Tauschen.** Kitesurf berichtet: Gestoppte Isolates bleiben bis zum nächsten V8-GC im Speicher; ohne `--expose-gc` und ein GC nach jedem Stopp lief `workerd` nach rund 300 Seiten in einen Out-of-Memory-Fehler, mit beidem blieben 940 Seiten unter 4 GB. Ohne `--no-flush-liftoff-code` kompiliert jedes neue Isolate mitgebrachtes Wasm neu und behält den alten Code. Für `mk dev` mit vielen Speichervorgängen gilt dasselbe.
- **Kanal zum Rust-Kern.** Der Rust-Kern macht alle Arbeit pro Byte (Verbindungen, AES-CFB8, Kompression, Durchreichen, Codecs, Halten über Paper-Neustarts) und gibt nur abonnierte Pakete über einen lokalen Kanal an `workerd`, etwa einen Unix-Socket mit einem `connect()`-Handler, der an die geladene Revision verteilt. Ein Paket wartet auf die Antwort nur bis zu einem Zeitbudget und geht danach unverändert weiter. Hängt `workerd`, startet der Kern es neu und läuft solange ohne Skripte; das ist der Vorteil eines eigenen Prozesses. Ob `workerd` eine Endlosschleife in einem Isolate selbst abbricht, ist zu prüfen.

Speicher und Startzeit von `workerd` sind ein Versuch (siehe unten); die rund 350 MiB, die Kitesurfs Docker-Image im Leerlauf braucht, enthalten seine Browser-Engine und sagen über einen Proxy nichts. Ein Anhaltspunkt für den Preis eines Bundles: Das gebaute Launcher-Bundle (680 KB) evaluiert in Node 24, also V8, in einem frischen Kontext in rund 9 ms und belegt danach rund 1 MiB Heap bei rund 8 MiB mehr RSS (lokal auf dem Entwicklerrechner gemessen, ohne laufende Fibers). QuickJS und Boa wären kleiner, aber deutlich langsamer; GraalJS bräuchte eine JVM im Proxy.

**Alternative: der ganze Proxy als Worker.** Selbst betriebenes `workerd` kann Sockets als `tcp` (Klartext, TLS oder `startTls`) und sogar `udp` öffnen und sie an den `connect()`-Handler eines Workers geben ([`workerd.capnp`](https://github.com/cloudflare/workerd/blob/main/src/workerd/server/workerd.capnp), Abschnitt Sockets). Ein Proxy ganz in TypeScript, mit AES-CFB8 und Codecs als Rust nach Wasm, wäre also möglich und könnte auf Cloudflare hinter Spectrum laufen. Dagegen spricht die Arbeit pro Byte: AES-CFB8 rechnet einen AES-Block pro Byte, Wasm hat keine AES-Befehle der CPU, und jedes Paket kreuzt die Grenze zwischen JS und Wasm. Auf Cloudflare kostet das CPU-Zeit pro Byte, und Spectrum erlaubt auf Pro und Business nur eine Worker-App pro Zone (siehe [Anycast](#6-anycast-als-ausfallschutz)). Das halte ich für den schwächeren Weg; Versuch 2 sollte trotzdem einen Durchsatz pro Kern für beide messen, damit die Entscheidung auf Zahlen steht.

**Die größte Lücke ist die Typquelle, nicht die Engine.** Der [Codegen-Prototyp](../tools/java-protocol-codegen/README.md) liefert Paket-IDs für alle 260 Pakete von 26.3, aber Payload-Codecs für vier. Zusammengesetzte und registry-abhängige Felder (Text-Komponenten, Item-Stacks mit Data Components, Befehlsbaum) fehlen. Genau die braucht das Beispiel oben (`reason` ist eine Text-Komponente, `/lobby` ändert den Befehlsbaum). Bis der Generator sie trägt, hängt das Modell „Pakete als Vertrag“ an Handarbeit. Siehe [Wo Netzwerk-Code läuft](#2-wo-netzwerk-code-läuft) für einen Weg, der darauf nicht wartet.

## Spieler erreichen den Server

- **Java:** Der Hostname des Servers zeigt per DNS (SRV-Eintrag, verwaltet in Cloudflare) direkt auf den Proxy, wenn er erreichbar ist: öffentliche IPv4, IPv6 oder eine per UPnP geöffnete Portweiterleitung. Der Proxy erkennt das selbst. Sonst zeigt der Eintrag auf ein Relay nahe am Server. Der Handshake trägt den eingegebenen Hostnamen, nicht das SRV-Ziel; darauf beruhen Gate Lite und TCPShield, und so findet das Relay den Proxy. Was dabei zu beachten ist:
  - **SRV taugt nicht für Ausfallsicherheit.** Der Client wählt bei mehreren SRV-Einträgen zufällig, ignoriert Priorität und Gewicht und versucht nach einem Fehlschlag keinen weiteren Eintrag ([MC-49826](https://mojira.dev/MC-49826), [MC-151920](https://mojira.dev/MC-151920), beide offen; zuletzt bestätigt für 1.21.5 in [MC-297458](https://mojira.dev/MC-297458)). Umschalten geht also nur über einen geänderten Eintrag: Cloudflare erlaubt außerhalb von Enterprise mindestens 60 s [TTL](https://developers.cloudflare.com/dns/manage-dns-records/reference/ttl/), dazu kommen Caches in JVM, Betriebssystem und Resolvern. Bestehende TCP-Verbindungen über ein ausgefallenes Relay sind ohnehin weg.
  - **IPv6 direkt hilft Java-Spielern kaum.** Java bevorzugt bei A und AAAA standardmäßig IPv4 ([`java.net.preferIPv6Addresses=false`](https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/net/doc-files/net-properties.html)); ein AAAA-Eintrag auf den Proxy neben einem A-Eintrag auf das Relay wird meist nicht genutzt.
  - **Direkt heißt: die IP des Hosts ist öffentlich.** Für einen Server zu Hause ist das die Adresse des Anschlusses, und DDoS trifft ihn ungeschützt. Direkt sollte deshalb eine Entscheidung des Betreibers sein, kein automatischer Standard.
  - Anycast bringt bei einem Server an festem Ort wenig Latenz; die Strecke ist ohnehin ungefähr Spieler bis Server. Sein eigentlicher Wert ist Ausfallsicherheit: Fällt ein Standort aus, nimmt der nächste dieselbe IP, ohne dass DNS oder der Client etwas tun müssen. Siehe [Anycast als Ausfallschutz](#6-anycast-als-ausfallschutz).
- **Relay zum Proxy: iroh.** [iroh 1.0](https://iroh.computer/blog/v1) ist seit dem 15. Juni 2026 draußen, mit stabilem Wire-Protokoll und API, eigener QUIC-Multipath-Implementierung und Hole Punching. Der Proxy ist über seinen Schlüssel erreichbar; sein Schlüssel ist seine Identität und gehört zum Workspace. Jeder Spieler ist ein Stream auf dieser Verbindung: kein Handshake pro Join, und ein Spieler blockiert die anderen nicht. iroh-Relays (HTTPS) sind der Rückfall für Netze, die ausgehendes UDP sperren; die öffentlichen Relays von n0 sind für weitergeleiteten Verkehr rate-limitiert, wir brauchen also [eigene](https://docs.iroh.computer/iroh-services/relays/self-hosted), mit eigener Zugriffskontrolle. Discovery (welcher Schlüssel über welches Relay erreichbar ist) beantwortet ein Worker, mit Cache im Relay, damit Joins einen Cloudflare-Ausfall überstehen. Wenn der Proxy ohnehin ausgehend zu einem festen, öffentlichen Relay verbindet, ist Hole Punching dort nicht nötig; iroh lohnt sich wegen Wählen per Schlüssel, Rückfall über HTTPS und Verbindungen Proxy zu Proxy. Fly eignet sich für diesen Teil nicht: Fly-UDP unterstützt [QUIC nicht ausdrücklich](https://docs.fly.io/networking/udp-and-tcp), kein UDP über öffentliches IPv6, und Pakete eines Flows können auf verschiedenen Maschinen landen.
- **Ein Relay kann nicht mitlesen und sich nicht als Spieler anmelden, aber es kann dem Client einen falschen Server zeigen.** Der Java-Client prüft den Schlüssel des Servers nicht. Die einzige Bindung ist der Hash aus Server-ID, gemeinsamem Geheimnis und öffentlichem Schlüssel, den der Client mit seinem Zugangstoken an Mojangs Session-Server meldet und den der Server per `hasJoined` abfragt ([Protokoll: Verschlüsselung](https://minecraft.wiki/w/Java_Edition_protocol/Encryption)). Ein bösartiges Relay kann also selbst die Verschlüsselung beenden und dem Client den Server spielen: Chat, Phishing, Ressourcenpakete. Es kommt damit aber nicht weiter zum Proxy, weil der Hash zu seinem Schlüssel gehört und es für den Schlüssel des Proxys den Token des Spielers bräuchte. Das gilt nur, solange der Proxy jede Anmeldung bei Mojang prüft; siehe signierte Cookies unten. Ein Relay sieht außerdem Metadaten: IPs, Hostnamen, Zeiten, Datenmenge.
- **Bedrock:** Seit Bedrock 26.60 (27. Oktober 2026) verbinden sich Clients nur noch über NetherNet, RakNet ist entfernt ([Geyser](https://geysermc.org/blog/preparing-for-nethernet/), [BedrockConnect #723](https://github.com/Pugmatt/BedrockConnect/issues/723)). Mojang beschreibt das Verfahren im [NetherNet-Onboarding-Guide](https://mojang.github.io/bedrock-protocol-docs/guides/nether-net-onboarding-guide/):
  - **Signalisierung:** genau ein HTTP-Request pro Versuch, `GET {serverUrl}/v1/join` und `POST {serverUrl}/v1/join/{networkId}` mit SDP, ohne Trickle ICE. Über HTTPS ist das Zertifikat der Vertrauensanker; über HTTP fragt der Client einmal nach und pinnt den Schlüssel aus `a=identity` („trust on first use“). Signalisierung und WebRTC dürfen auf verschiedenen Hosts liegen: [Warden](https://warden.cloud) von Ziax beantwortet die Signalisierung zentral per HTTPS auf Port 443, und der Spielverkehr geht direkt zum Server. Ein Worker auf 443 kann dasselbe. Damit braucht der Host keinen TCP-Port für Bedrock, und ein Panel-Port reicht für Java-TCP und Bedrock-UDP. Ein Netzwerk sollte einen Identitätsschlüssel für alle Proxys teilen; dann wechselt ein Spieler per `TransferPacket` ohne neue Nachfrage.
  - **Kein Xbox-Token in der Signalisierung.** Der Request trägt nur SDP; die Xbox-Anmeldekette kommt erst im Login über die fertige WebRTC-Verbindung. Der Worker kann also nur nach Hostname und Rate begrenzen; geprüft wird im Proxy.
  - **NAT:** Der Client sammelt nur Host-Kandidaten und nutzt weder STUN noch TURN; die Antwort des Servers muss einen Kandidaten enthalten, den der Client erreicht. Die Freundes-Joins über Xbox, die der Entwurf als Beleg nannte, laufen über Mojangs eigene Signalisierung mit STUN und TURN und taugen nicht als Vergleich. Ein Proxy hinter NAT ist deshalb nur erreichbar mit Portweiterleitung, UPnP oder einem NAT, das eingehend von beliebigen Adressen annimmt. Sonst braucht er einen Relay-Kandidaten, den der Proxy selbst bei einem TURN-Server holt (Cloudflare Realtime TURN: [0,05 $/GB, 1.000 GB frei](https://developers.cloudflare.com/realtime/turn/faq/); vom Proxy aus auch über TCP/TLS, also auch ohne ausgehendes UDP). Wie oft welcher Fall eintritt, misst Versuch 5.
  - **Die IP des Hosts ist für jeden Bedrock-Spieler sichtbar**, weil sie in der SDP-Antwort steht. Warden sagt das ausdrücklich. Wer seine IP verbergen will, braucht nur den TURN-Kandidaten.
  - WebRTC im Proxy mit [`str0m`](https://github.com/algesten/str0m): Sans-IO, ohne eigene Threads oder Tasks, Datenkanäle, viele Peers auf einem UDP-Socket. Peer-to-Peer-Betrieb ist laut Autor weniger getestet als sein SFU-Einsatz. NetherNet nutzt zwei Datenkanäle (`ReliableDataChannel`, `UnreliableDataChannel`).
  - Geyserite wird teilweise neu gebaut: Transport und Bedrock-Codecs, generiert aus Mojangs veröffentlichten [Bedrock-Protokoll-Schemas](https://github.com/Mojang/bedrock-protocol-docs) (Pakete, Typen und Enums als JSON); sein Übersetzer mit den Block-, Item- und Entity-Zuordnungen bleibt. Ein Bedrock-Spieler wird im selben Prozess zu einer Java-Sitzung.

## Zwischen Servern wechseln

- **`Transfer` (ab 1.20.5):** Der Client verbindet sich neu mit dem Zielserver, über dessen Relay oder direkt, mit Absicht „Transfer“ im Handshake. Kein Proxy dazwischen, kein Umweg für den Verkehr. Ein Vanilla- oder Paper-Ziel ohne unseren Proxy lehnt solche Verbindungen ab, solange `accepts-transfers=false` (Standard) in `server.properties` steht. Paper kann selbst transferieren und Cookies setzen und lesen (`PlayerCommonConnection.transfer`, `storeCookie`, `retrieveCookie` in [`@minekube/paper`](../packages/paper/paper.d.ts)), also schon heute aus einem Game.
- **Signierte Cookies, ohne die Mojang-Prüfung zu überspringen.** Das Netzwerk signiert Identität und Kontext, etwa einen Kick-Grund oder ein Ziel. Ein Cookie hat höchstens 5 KiB, und jeder Server, zu dem der Client danach transferiert wird, kann jeden Schlüssel abfragen; der Cookie braucht also Ziel, Ablaufzeit und Einmal-Nonce. Zwischen `storeCookie` und `Transfer` muss ein Client-Tick liegen, sonst fehlt der Cookie ([MC-270609](https://bugs.mojang.com/browse/MC-270609)). Den Entwurf, mit dem Cookie die erneute Mojang-Prüfung zu überspringen, halte ich mit Relays für falsch: Ohne `hasJoined` bindet nichts die Verschlüsselung an den Spieler. Seit 1.20.5 kann der Server zwar ohne Mojang-Prüfung verschlüsseln ([„should authenticate“](https://minecraft.wiki/w/Java_Edition_protocol/Encryption)), aber dann kann ein Relay die Verschlüsselung selbst beenden, den Cookie lesen und sich damit beim Ziel-Proxy als Spieler anmelden. Eine Bindung an die Client-IP wie bei [Passage](https://passage.scrayos.net/overview/security/) hilft nicht, weil das Relay die IP meldet. Sicher ist das Überspringen nur, wenn kein fremdes Relay im Pfad liegt. Die Prüfung kostet einen Aufruf bei Mojang auf beiden Seiten; Versuch 3 misst, ob sich das Überspringen überhaupt lohnt.
- **Ältere Clients:** Der erste Proxy verbindet selbst zum Ziel-Proxy weiter (per iroh) und wechselt über die Konfigurationsphase (ab 1.20.2) oder eine Limbo-Welt. Der Verkehr macht dann einen Umweg.

## Versionen

Der Proxy übersetzt, nur für Sitzungen, deren Version von der des Servers abweicht, mit ViaLite. Netzwerk-Code und Paper sehen damit immer die Version des Servers, und die generierten Typen sind die einer Version. ViaLite läuft als ein warmer Prozess pro Proxy, der viele Sitzungen trägt, und nur, wenn eine solche Sitzung existiert. Gate betreibt [ViaLite](../vendor/gate/.web/docs/vialite/index.md) heute hinter dem Proxy, als Subprozess (Standard) oder eingebettete native Bibliothek, wo unterstützt. Wie oft das vorkommt, wird zuerst gemessen.

Versionsgrenzen, die der Entwurf voraussetzt: Velocity Modern Forwarding zu Paper ab [1.13](https://docs.papermc.io/velocity/player-information-forwarding/) (Paper mit `online-mode=false` und `proxies.velocity.secret`), Konfigurationsphase ab 1.20.2, `Transfer` und Cookies ab 1.20.5. Ältere Clients bekommen diese Funktionen nur, wenn ViaLite sie im Proxy nachbildet.

## Was auf Cloudflare liegt

Autorisierung (welcher Proxy-Schlüssel gehört zu welchem Workspace und Netzwerk), iroh-Discovery, DNS-Steuerung, Bedrock-Signalisierung, Revisionen und ihre Zuweisung, netzwerkweiter Zustand (Effect Entities, Workflows), Dashboard und API, der Minekube Browser und das Live-Relay. Kein Watch-Service und kein NATS im Join-Pfad: Ein Relay öffnet einfach einen Stream zum Proxy, und der nimmt an oder lehnt ab. Java-Joins hängen damit nur an Caches in Relay und Proxy, nicht an einem Aufruf bei Cloudflare. Bedrock-Joins hängen dagegen an der Signalisierung auf dem Worker; fällt Cloudflare aus, joint kein Bedrock-Spieler, der über diesen Hostnamen kommt.

## Sicherheit und Missbrauch

- Relays bedienen nur registrierte Schlüssel und nur Hostnamen, die zu diesem Schlüssel gehören (Moxy #776, #777).
- Quotas pro Netzwerk für Bandbreite und Sitzungen auf Minekube-Relays (#778). Sperren heißt: Schlüssel aus der Tabelle nehmen, offene Streams schließen (#779).
- Relays sehen Spieler-IPs, und eine IP ist nach DSGVO ein personenbezogenes Datum. Wer ein Relay für fremde Netzwerke betreibt, verarbeitet sie im Auftrag und braucht eine Vereinbarung nach Art. 28 DSGVO, außerhalb der EU auch eine Grundlage für die Übermittlung. Für den Betreiber eines Relays gilt für durchgeleitete Inhalte das Haftungsprivileg der reinen Durchleitung ([DSA Art. 4](https://eur-lex.europa.eu/legal-content/DE/TXT/?uri=CELEX:32022R2065)), solange er nichts auswählt oder ändert; Missbrauchsmeldungen und DDoS gegen seine IP landen trotzdem bei ihm. Das ist eine Einschätzung, keine Rechtsberatung. Stufen: Minekube-Relays als Standard, Relays, die ein Betreiber für sein eigenes Netzwerk betreibt (er sieht die IPs ohnehin), und verifizierte Partner mit Vereinbarung.
- Ein Relay kann eine falsche Spieler-IP weitergeben. Bans hängen an Konto und UUID, die IP ist nur ein Hinweis.
- DDoS trifft das Relay, nicht den Server, solange die Adresse des Servers nicht veröffentlicht ist. Direkter Java-Zugang und direktes WebRTC für Bedrock veröffentlichen sie. DNS schwenkt auf andere Relays; für große Netzwerke ein geschütztes Relay (TCPShield, Spectrum) als bezahlte Stufe.
- Netzwerk-Code läuft beim Betreiber und hat dessen Rechte. Relays führen keinen Kundencode aus.

## Zur Entscheidung

Die Prüfung hat sechs Stellen gefunden, an denen der Entwurf eine Annahme trifft, die nicht überall trägt, oder an denen ein anderer Weg besser sein kann. Jede endet mit einer Empfehlung; entschieden ist nichts.

### 1. Wo die Sitzung einen Neustart überlebt

Der Entwurf verspricht unsichtbare Neustarts, weil der Proxy ein eigener Prozess neben Paper ist. In Docker-basierten Panels (Pterodactyl, Pelican und die meisten Hoster) ist Java oder sein Startskript Prozess 1 des Containers. Endet er, beendet der Kernel alle Prozesse im PID-Namespace ([pid_namespaces(7)](https://www.man7.org/linux/man-pages/man7/pid_namespaces.7.html)), also auch den Proxy, und mit dem Container verschwindet sein Port. Ein Neustart über das Panel ist dort ein Stopp und ein Start des Containers. Das Versprechen gilt damit auf VPS mit systemd, in Kubernetes als Sidecar im selben Pod (ein neu gestarteter Paper-Container lässt den Sidecar laufen) und lokal, aber nicht für die Mehrheit der kleinen Server.

| Weg | Was er hält | Wo er versagt |
|---|---|---|
| Proxy beim Server (Entwurf) | Absturz und Neustart, alle Versionen | Panels mit einem Container pro Server; der Proxy stirbt mit |
| **Wartesaal per `Transfer`** | Geplante Neustarts und Updates. Die Runtime schickt Spieler vor dem Herunterfahren (`PlayerKickEvent` mit Grund `RESTART_COMMAND` oder beim Stoppen) mit signiertem Cookie in einen kleinen, geteilten Limbo-Dienst; der schickt sie zurück, sobald der Server meldet, dass er bereit ist | Abstürze (die TCP-Verbindung ist sofort weg) und Clients vor 1.20.5 |
| Sitzung im Relay (alter Edge-Plan) | Alles, auch Abstürze und Panels | Das Relay ist nicht mehr dumm, und Minekube betreibt wieder eine zustandsbehaftete Flotte |

**Empfehlung:** Wartesaal als Grundlage überall, weil er ohne Prozess beim Server und ohne Feature-Code auskommt (der Limbo-Dienst ist Mechanik: halten, Ziel aus dem Cookie lesen, zurückschicken). Der Proxy beim Server kommt dazu, wo seine Lebensdauer unabhängig ist. Ein Startprogramm, das im Panel statt Paper startet und Proxy und Paper als Kinder führt, verschiebt das Problem nur: Neustarts über das Panel treffen es genauso.

### 2. Wo Netzwerk-Code läuft

Der Entwurf hostet Netzwerk-Code im Proxy (jetzt in `workerd`, siehe [JS im Proxy](#ein-netzwerk-entwickeln)) und tippt ihn gegen Pakete. Daneben stehen zwei Wege, die auf den Proxy nicht warten, und der Proxy ganz als Worker:

| | **A: Rust-Kern plus `workerd`** (Entwurf) | **A2: Proxy ganz als Worker in `workerd`** | **B: Netzwerk-Code in der Paper-Runtime** | **C: Velocity-Runtime** |
|---|---|---|---|---|
| Typen | Pakete aus Mojangs JAR, heute 4 von 260 Payloads generiert | Wie A | `paper.d.ts`, gibt es schon: `transfer`, Cookies, `PlayerKickEvent`, Konfigurationsphase (`AsyncPlayerConnectionConfigureEvent`), Befehle | Aus der Velocity-API-JAR mit demselben Typgenerator; `KickedFromServerEvent`, `ServerPreConnectEvent`, `createConnectionRequest` |
| Laufzeit | Zweiter Prozess pro Host; dieselbe Runtime wie auf Cloudflare | Ein Prozess, ein Codebestand, Krypto und Codecs als Wasm | Dieselbe GraalJS-Runtime wie Games, derselbe `mk dev`, dieselben Devtools | `apps/runtime-core` in einem Velocity-Plugin, wie heute Paper und Fabric |
| Paper ist weg | Code läuft weiter | Code läuft weiter | Code steht; der Proxy folgt einer Regel, die das Bundle als Daten hinterlegt hat (halten bis N s, dann Wartesaal oder Ziel aus dem Durable Object des Netzwerks) | Code läuft weiter |
| RAM und CPU | Rust-Kern plus `workerd` (zu messen) | Nur `workerd`, aber Arbeit pro Byte in Wasm | Nur der Proxy, ohne JS | JVM, für Velocity-Nutzer schon bezahlt |
| Pakete abfangen | Ja, jedes abonnierte | Ja, jedes | Nur, was die Paper-API zeigt | Was Velocity zeigt, plus Plugin-Kanäle |

Der Entscheid, wohin ein Spieler nach einem Absturz soll, braucht ohnehin netzwerkweites Wissen (welche Lobby hat Platz), liegt also auf Cloudflare. Dort ist die Latenz egal, weil der Server gerade nicht antwortet. Das schwächt das Argument für Code im Proxy. Mit `workerd` statt `deno_core` gewinnt A dafür ein neues: Netzwerk-Code hat lokal und auf Cloudflare dieselbe Runtime und dieselbe Loader-API. Für bestehende Netzwerke mit Velocity ist C der direkte Weg: Velocitys API ist dort die echte Schnittstelle, und der Grundsatz „Die echte API ist der Vertrag“ gilt unverändert.

**Empfehlung:** A mit `workerd` als Ziel für Code im Proxy, A2 nur, wenn Versuch 2 zeigt, dass Wasm die Arbeit pro Byte zu vertretbaren Kosten schafft. Die Netzwerk-Funktionen aber nicht auf den Proxy warten lassen: B liefert `/lobby`, Transfer, Cookies und Kick-Verhalten für Clients ab 1.20.5 schon mit der heutigen Runtime, ohne neue Engine und ohne neuen Generator. C für Netzwerke mit Velocity. Was B und C nicht abdecken (Pakete abfangen, Logik ohne laufendes Paper), ist der Auftrag für A, und der Generator muss die dafür nötigen Pakete tragen, bevor A mehr als eine Vorführung ist. Bun als Host im Proxy ist keine bessere Alternative: Bun lässt sich nicht in Rust einbetten, also hieße das Rust als N-API-Modul in Bun und ein Worker pro Bundle, ohne die gemeinsame Runtime mit Cloudflare.

**Typen zwischen Netzwerk- und Game-Code:** In jedem Modell gleich. Ein gemeinsames Modul im Projekt beschreibt Nachrichten als Effect Schema bzw. RPC-Gruppe (etwa „Spieler X zur Lobby“, „Match beendet“). Der Transport ist ein Layer: im selben Prozess, über einen Plugin-Kanal auf der bestehenden Minecraft-Verbindung zwischen Proxy und Paper, oder per RPC zum Durable Object. Kein Projekt schreibt dafür eigene Kanäle mit Hand-Serialisierung.

### 3. Gate statt eines neuen Rust-Programms

Der Entwurf nennt Gate nicht. Gate ([`vendor/gate`](../vendor/gate)) ist Minekubes eigener Proxy und hat schon, was hier Mechanik heißt: Login, Velocity-Forwarding, Serverwechsel über die Konfigurationsphase, `TransferToHost`, Cookies, Kick-Ereignisse, Lite-Modus als Hostname-Relay, ViaLite und GeyserLite. Die früheren Fly-Messungen (78 bis 167 MiB Go-RSS) gelten für Moxy mit vielen Mandanten, nicht für einen Gate pro Server.

**Empfehlung:** Gate classic und Gate Lite als Basis für Versuche 1 und 4 messen. Ein neues Rust-Programm lohnt sich, wenn der Unterschied in RAM pro Host und der NetherNet-Teil es tragen; dann mit Gate als Referenz für das Verhalten.

### 4. Bestehende Netzwerke und kleine Hoster

- **Velocity und BungeeCord:** Ein Netzwerk mit Velocity vor zehn Paper-Servern stellt keinen zweiten Proxy vor jeden Server. Dort bleibt Velocity der Proxy, mit Runtime nach C, und Relays zeigen auf Velocity.
- **Mehrere Server auf einem Host:** Ein Proxy pro Maschine oder Pod mit mehreren Backends, nicht einer pro Paper-Prozess; sonst zahlt jeder Server den festen RAM-Preis.
- **Panels mit einem Port:** Der Proxy übernimmt den öffentlichen Port, Paper zieht auf localhost um. Das ändert `server.properties` und braucht einmal einen Neustart. Mit Bedrock-Signalisierung auf dem Worker reicht derselbe Port für Bedrock-UDP.
- **Hosts ohne UDP:** Java über iroh-Relay per HTTPS, Bedrock nur über einen TURN-Kandidaten per TCP/TLS.
- **Alte Clients:** Ohne Konfigurationsphase (vor 1.20.2) und ohne `Transfer` (vor 1.20.5) bleiben Limbo im Proxy und Verbindungen Proxy zu Proxy; das ist der teuerste Teil des Entwurfs und sollte erst gebaut werden, wenn Messungen zeigen, wie viele Spieler das betrifft.

### 5. Community-Relays

Spieler wählen ihr Relay nicht, sie tippen einen Hostnamen. Ein fremdes Relay sieht ihre IPs, kann ihnen einen falschen Server zeigen und wird zum Ziel von DDoS und Missbrauchsmeldungen. In der Minecraft-Szene sind IP-Grabber ein echtes Problem.

**Empfehlung:** Kein offener Pool, in dem Freiwillige den Verkehr fremder Netzwerke tragen. Stattdessen Minekube-Relays als Standard, Relays des Betreibers für sein eigenes Netzwerk (keine neue Partei) und Partner mit Vertrag.

### 6. Anycast als Ausfallschutz

Ohne Anycast hängt die Ausfallsicherheit an DNS, und das kann der Java-Client nicht (siehe SRV oben). Ein ausgefallenes Relay kostet neue Joins mindestens eine TTL lang. Fly bietet Anycast, aber kein brauchbares QUIC; Spectrum bietet Anycast mit Schutz, auf Pro und Business aber nur [eine Minecraft-App](https://developers.cloudflare.com/spectrum/protocols-per-plan/) pro Zone und [10 Hostnamen pro Konto](https://developers.cloudflare.com/spectrum/reference/limitations/), Bedrock gar nicht, und [TCP zu einem Worker](https://developers.cloudflare.com/spectrum/how-to/route-tcp-traffic-to-a-worker/) ist Beta. Ein einziger Minekube-Einstieg auf Spectrum, dessen Worker den Handshake liest und über [Workers VPC](https://developers.cloudflare.com/workers-vpc/) und einen Tunnel zum Host weiterreicht, wäre die Variante ganz ohne eigene Relays; ihre Kosten bei rund einem TB Gameplay pro Monat sind nicht bekannt.

**Empfehlung:** Zwei Minekube-Relays pro Region hinter einer Health-Prüfung mit 60-s-TTL als Start. Anycast (eigene Adressen oder Spectrum) als bezahlte Stufe für Netzwerke, denen ein paar Minuten Ausfall zu viel sind. Die Spectrum-Variante als eigener Kostenversuch.

## Betrieb und Kosten

**Was Minekube noch betreibt:** Cloudflare (Workers, Durable Objects, DNS, Bedrock-Signalisierung, TURN als Rückfall), Relays mit eingebautem iroh-Relay in einigen Regionen und den Wartesaal. Alles andere läuft beim Betreiber.

**Größenordnung, Listenpreise, nicht gemessen:** Bei Hetzner sind in EU-Standorten 20 TB Traffic pro Monat enthalten, Überschreitung rund 1 € pro TB; in USA und Singapur weniger und je nach Tarif ([Abrechnung](https://docs.hetzner.com/cloud/billing/faq/)). Rund ein TB Gameplay im Monat passt damit in die Inklusivmenge. Ein Dutzend kleine VPS für sechs Regionen läge um eine Größenordnung unter den bisherigen 121 bis 160 $ für Fly. TURN kostet erst nach 1.000 GB im Monat. Den Workers-Tarif und Durable Objects zahlt Minekube ohnehin.

**Was um 3 Uhr nachts ausfällt:**

| Ausfall | Wirkung | Gegenmittel |
|---|---|---|
| Ein Relay | Alle Java-Spieler darauf fliegen; neue Joins scheitern bis DNS umschaltet und Caches ablaufen | Zwei Relays pro Region, Health-Prüfung, Anycast als Stufe |
| Proxy beim Server | Spieler dieses Hosts fliegen; Plugin startet ihn neu | Wenig Zustand im Proxy, schneller Neustart |
| Netzwerk-Bundle hängt im Paketpfad | Abonnierte Pakete warten | Zeitbudget im Rust-Kern, danach unverändert weiter; `workerd` neu starten, bis dahin reine Mechanik |
| Cloudflare | Keine Revisionen, kein Dashboard, keine Bedrock-Joins; Java-Joins laufen aus Caches weiter | Caches in Relay und Proxy; Bedrock hat keinen Rückfall außer direkter Signalisierung im Proxy |
| Mojangs Session-Server | Keine neuen Online-Logins, für alle Minecraft-Server gleich | Keiner, der die Sicherheit hält (siehe Cookies) |

## Was sich gegenüber dem bisherigen Plan ändert

| Bisher | Jetzt |
|---|---|
| Rust-Edge auf Fly mit Anycast, Connector im Server | Proxy beim Server, Relays ohne Logik; Fly optional |
| Festes Event-Set (`player.joined`, `server.kicked`) | Pakete aus Mojangs JAR plus kleine Mechanik |
| Kundencode nur auf Cloudflare, weil der Proxy geteilt war | Kundencode im Proxy, weil der Proxy dem Betreiber gehört; Cloudflare für geteilten Zustand |
| Watch auf Durable Objects | Kein Watch im Join-Pfad |
| GeyserLite als eigene Maschine in Paris | Bedrock im Proxy jedes Servers, Signalisierung auf dem Worker, direkt per WebRTC oder über TURN |
| ViaLite auf jedem Edge | ViaLite im Proxy, nur für abweichende Sitzungen |

## Versuche, die den Entwurf tragen oder kippen

1. **Neustart überbrücken:** Ein Proxy hält einen echten 26.3-Client über einen Paper-Neustart hinweg und bringt ihn zurück ins Spiel. Dazu: derselbe Neustart über ein Pterodactyl-Panel, und der Wartesaal per `Transfer` als Vergleich. Gate classic als Basis messen.
2. **Bundle im Proxy:** Ein Netzwerk-Bundle in `workerd`, geladen über den Worker Loader, fängt `/lobby` und einen Kick ab und wird beim Speichern getauscht, ohne dass der Client die Verbindung verliert. Gemessen: RSS von Rust-Kern und `workerd` im Leerlauf und mit 100 Sitzungen, Zeit zum Tauschen, Speicher nach 500 Speichervorgängen mit und ohne `--expose-gc`, Latenz eines abonnierten Pakets über den lokalen Kanal, Verhalten bei einer Endlosschleife. Daneben Durchsatz pro Kern für AES-CFB8 und Kompression in Rust nativ und als Wasm in `workerd` (A2). Und dasselbe Netzwerk als Bundle in der Paper-Runtime (B); was B nicht kann, ist der Auftrag für A.
3. **Schneller Wechsel:** `Transfer` mit signiertem Cookie, mit Mojang-Prüfung. Wie lange dauert der Wechsel, und wie viel davon ist die Prüfung?
4. **Dummes Relay:** Hostname aus dem Handshake, per iroh zu einem Proxy hinter NAT. Gemessen: Latenz, Speicher, wie oft ausgehendes UDP gesperrt ist, Gate Lite als Vergleich.
5. **Bedrock direkt:** Ein Bedrock-Client ab 26.60 verbindet sich per WebRTC mit einem Proxy, signalisiert über einen Worker per HTTPS auf Port 443. Matrix: öffentliche IP, Portweiterleitung, typischer Heimrouter, CGNAT, Host ohne UDP mit TURN über TLS. Prüfen, dass Transfer zwischen zwei Proxys mit geteiltem Identitätsschlüssel ohne Nachfrage geht.
6. **DNS:** Wie lange dauert es bei einem Relay-Ausfall mit 60-s-TTL, bis neue Java-Joins wieder gehen, über verbreitete Resolver?
