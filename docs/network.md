# Netzwerke: der Proxy beim Server

*Entwurf, 5. Dezember 2026. Noch nicht entschieden, nichts davon ist gebaut. Ersetzt den Edge-Teil von [Connect: der gemeinsame, schlanke Edge](minekube-games.md#connect-der-gemeinsame-schlanke-edge); die Messungen dort bleiben die Grundlage. Bezug: [Game-Runtime](runtime.md), [Live-Ansicht](live-view.md).*

Ein Netzwerk soll sich so entwickeln lassen wie heute ein Game auf Paper: Effect-Code gegen die echte, generierte API, `mk dev`, speichern, und die Änderung wirkt, während die Spieler verbunden bleiben. Dazu gehören Befehle wie `/lobby`, Routing zwischen Servern, Warteschlangen, Partys und was nach einem Kick passiert. Gleichzeitig soll Minekube dafür keine eigene Proxy-Flotte mehr brauchen.

## Grundsätze

1. **Der Proxy sitzt beim Server, nicht in unserer Cloud.** Login, Sitzung, Erweiterungen und Versionsübersetzung laufen auf dem Host des Servers. Damit skalieren unsere Kosten nicht mit den Spielern, und Netzwerk-Code ist Code des Betreibers in seiner eigenen Vertrauensgrenze wie ein Paper-Plugin.
2. **Kein Feature-Code im Proxy.** Der Proxy ist Mechanik: Verbindungen halten, Pakete kodieren, Sitzungen verwalten, Spieler verbinden oder weiterreichen, Bundles hosten und tauschen, Abos und Befehle eines Bundles am Ende seiner Revision abräumen. `/lobby`, Warteschlangen und Kick-Verhalten sind Netzwerk-Code.
3. **Das Minecraft-Protokoll ist der Vertrag.** Pakettypen entstehen aus Mojangs JAR, als Rust-Codecs für den Proxy und als Effect Schema für TypeScript, mit Mojangs Klassen- und Feldnamen. Selbst geschrieben ist nur die kleine Proxy-Mechanik. Kein eigenes Event-Set wie `player.joined`; solche Begriffe sind kleine TS-Bibliotheken über Paketen und Mechanik.
4. **Wo Code läuft, entscheidet das Deployment.** Derselbe Effect-Code läuft im Proxy (im Pfad des Pakets, ohne Netzwerk), in Paper (im Tick) oder auf Cloudflare (netzwerkweiter Zustand). Der Unterschied steckt in einem Layer.
5. **Relays sind dumme Leitungen.** Sie lesen den Hostnamen, reichen Bytes weiter und führen keinen Kundencode aus. Darum kann sie jeder betreiben.
6. **Generiert, wo es geht; gepflegt und gegen Mojang getestet, wo nicht.** Wie beim [Codegen-Prototyp](../tools/java-protocol-codegen/README.md).

## Aufbau

Ein Rust-Programm aus denselben Crates in drei Rollen:

```mermaid
flowchart LR
    Java["Java-Client"] -->|"TCP, DNS/SRV"| Relay
    Java -.->|"direkt, wenn erreichbar"| Proxy
    Bedrock["Bedrock-Client"] -->|"HTTPS: Signalisierung"| Workers
    Bedrock -->|"WebRTC/UDP, durch NAT"| Proxy
    subgraph Host["Server-Host des Betreibers"]
        Proxy["Proxy<br/>Login · Sitzungen · Netzwerk-Bundle<br/>Bedrock-Übersetzung · ViaLite bei Bedarf"]
        Paper["Paper + Runtime<br/>nur localhost"]
        Proxy -->|"Modern Forwarding"| Paper
    end
    Relay["Relay<br/>Minekube oder Community"] -->|"iroh/QUIC, ein Stream pro Spieler"| Proxy
    Workers["Cloudflare<br/>Autorisierung · Discovery · DNS<br/>Signalisierung · Durable Objects"]
    Proxy <-->|"Revisionen, Abos, Zustand"| Workers
```

| Rolle | Läuft wo | Aufgabe |
|---|---|---|
| **Proxy** | Auf jedem Server-Host, gestartet und überwacht vom Runtime-Plugin, als eigener Prozess | Terminiert den Login im Online-Modus, hält die Client-Verbindung, gibt sie an Paper auf localhost weiter, hostet das Netzwerk-Bundle, übersetzt Bedrock und bei Bedarf Versionen. Weil er ein eigener Prozess ist, überlebt er einen Absturz oder Neustart von Paper. |
| **Relay** | Bei Minekube auf beliebigen VPS, bei der Community, oder gar nicht | Nimmt Java-TCP an, liest den Hostnamen aus dem Handshake und reicht die Bytes per iroh/QUIC an den Proxy des Servers. Beantwortet Server-Listen-Pings aus signierten Status-Snapshots. |
| **Lokal** | `mk dev` | Proxy und Paper auf dem Entwicklerrechner, Netzwerk-Bundle mit Hot Reload. |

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
3. Paper neu starten oder abstürzen lassen: Der Proxy holt den Client in die Konfigurationsphase (Ladebildschirm, Keepalive läuft weiter), meldet ihn an, sobald Paper zurück ist, oder führt aus, was das Netzwerk für `backendLost` vorsieht. Server-Neustarts und Paper-Updates sind für Spieler unsichtbar.
4. Die Devtools zeigen Nachrichten und Zustand des Netzwerk-Bundles wie bei Games; MCP gibt Agenten denselben Zugang. Ein Agent sieht über die Typen, welche Pakete es gibt, mit Mojangs Namen.
5. Tests wie bei Games: Regeln gegen aufgezeichnete Nachrichten, und e2e mit echten Clients, die über den Proxy joinen.
6. `mk publish` erzeugt eine Revision. Jeder Proxy im Netzwerk bekommt sie über die Kontrollebene und schaltet sie zum gewünschten Zeitpunkt um, wie eine Game-Revision.

**Wo welcher Teil läuft:**

| Ort | Wofür | Kosten pro Aufruf |
|---|---|---|
| Im Proxy | Alles, was ein Paket betrifft: abbrechen, ändern, beantworten, Befehle, Kick-Verhalten | Kein Netzwerk. Nur abonnierte Pakete werden dekodiert und an JS gegeben; alles andere geht roh durch |
| In Paper | Spiellogik im Tick (Games wie heute) | Kein Netzwerk |
| Auf Cloudflare | Was mehrere Server teilen: Warteschlangen und Partys als Effect Entities auf Durable Objects, Workflows für das Starten von Instanzen | Ein Aufruf von wenigen Millisekunden; nie im Pfad eines Pakets, das auf die Antwort warten müsste |

**JS im Proxy:** V8, eingebettet über `deno_core`. Es ist für Effect schnell genug, hängt sich an Tokio, und ein Bundle bekommt einen eigenen Kontext, der beim Tausch verworfen wird. QuickJS und Boa sind kleiner, aber deutlich langsamer; GraalJS bräuchte eine JVM im Proxy. Speicher und Startzeit sind ein Versuch (siehe unten).

## Spieler erreichen den Server

- **Java:** Der Hostname des Servers zeigt per DNS (SRV-Eintrag, verwaltet in Cloudflare) direkt auf den Proxy, wenn er erreichbar ist: öffentliche IPv4, IPv6 oder eine per UPnP geöffnete Portweiterleitung. Der Proxy erkennt das selbst. Sonst zeigt der Eintrag auf ein Relay nahe am Server. Anycast bringt bei einem Server an festem Ort wenig; die Strecke ist ohnehin ungefähr Spieler bis Server.
- **Relay zum Proxy: iroh.** Der Proxy baut eine QUIC-Verbindung nach außen auf; sein Schlüssel ist seine Identität und gehört zum Workspace. Jeder Spieler ist ein Stream auf dieser Verbindung: kein Handshake pro Join, und ein Spieler blockiert die anderen nicht. iroh-Relays (HTTPS) sind der Rückfall für Netze, die ausgehendes UDP sperren. Discovery (welcher Schlüssel über welches Relay erreichbar ist) beantwortet ein Worker.
- **Ein Relay kann nicht mitlesen und sich nicht als Server ausgeben.** Ein bösartiges Relay könnte dem Client gegenüber den Server spielen. Um sich danach beim Proxy als dieser Spieler anzumelden, bräuchte es dessen Mojang-Token, und das bekommt es nie. Ein Relay sieht Metadaten: IPs, Zeiten, Datenmenge.
- **Bedrock:** NetherNet ist WebRTC. Die Signalisierung läuft über HTTPS auf einem Worker, der das Xbox-Token prüft und die Antwort des Proxys durchreicht. Danach verbindet sich der Client per STUN direkt mit dem Proxy, auch hinter NAT; so verbinden sich Xbox-Freunde schon heute. TURN (Cloudflare oder Community) ist nur Rückfall. WebRTC im Proxy mit `str0m` (ohne eigene Tasks pro Peer). Geyserite wird teilweise neu gebaut: Transport und Bedrock-Codecs, generiert aus Mojangs veröffentlichten Bedrock-Protokoll-Schemas; sein Übersetzer mit den Block-, Item- und Entity-Zuordnungen bleibt. Ein Bedrock-Spieler wird im selben Prozess zu einer Java-Sitzung.

## Zwischen Servern wechseln

- **`Transfer` (ab 1.20.5):** Der Client verbindet sich neu mit dem Zielserver, über dessen Relay oder direkt. Kein Proxy dazwischen, kein Umweg für den Verkehr.
- **Signierte Cookies:** Das Netzwerk signiert Identität und Kontext, etwa einen Kick-Grund. Der Ziel-Proxy prüft die Signatur und kann die erneute Mojang-Prüfung überspringen; das macht den Wechsel schneller.
- **Ältere Clients:** Der erste Proxy verbindet selbst zum Ziel-Proxy weiter (per iroh) und wechselt über die Konfigurationsphase. Der Verkehr macht dann einen Umweg.

## Versionen

Der Proxy übersetzt, nur für Sitzungen, deren Version von der des Servers abweicht, mit ViaLite. Netzwerk-Code und Paper sehen damit immer die Version des Servers, und die generierten Typen sind die einer Version. ViaLite läuft als ein warmer Prozess pro Proxy, der viele Sitzungen trägt, und nur, wenn eine solche Sitzung existiert. Wie oft das vorkommt, wird zuerst gemessen.

## Was auf Cloudflare liegt

Autorisierung (welcher Proxy-Schlüssel gehört zu welchem Workspace und Netzwerk), iroh-Discovery, DNS-Steuerung, Bedrock-Signalisierung, Revisionen und ihre Zuweisung, netzwerkweiter Zustand (Effect Entities, Workflows), Dashboard und API, der Minekube Browser und das Live-Relay. Kein Watch-Service und kein NATS im Join-Pfad: Ein Relay öffnet einfach einen Stream zum Proxy, und der nimmt an oder lehnt ab.

## Sicherheit und Missbrauch

- Relays bedienen nur registrierte Schlüssel und nur Hostnamen, die zu diesem Schlüssel gehören (Moxy #776, #777).
- Quotas pro Netzwerk für Bandbreite und Sitzungen auf Minekube-Relays (#778). Sperren heißt: Schlüssel aus der Tabelle nehmen, offene Streams schließen (#779).
- Relays sehen Spieler-IPs. Stufen: verifizierte Community-Betreiber mit Vereinbarung, Minekube-Relays als Standard für alle, die das nicht wollen.
- Ein Relay kann eine falsche Spieler-IP weitergeben. Bans hängen an Konto und UUID, die IP ist nur ein Hinweis.
- DDoS trifft das Relay, nicht den Server. DNS schwenkt auf andere Relays; für große Netzwerke ein geschütztes Relay (TCPShield, Spectrum) als bezahlte Stufe.
- Netzwerk-Code läuft beim Betreiber und hat dessen Rechte. Relays führen keinen Kundencode aus.

## Was sich gegenüber dem bisherigen Plan ändert

| Bisher | Jetzt |
|---|---|
| Rust-Edge auf Fly mit Anycast, Connector im Server | Proxy beim Server, Relays ohne Logik; Fly optional |
| Festes Event-Set (`player.joined`, `server.kicked`) | Pakete aus Mojangs JAR plus kleine Mechanik |
| Kundencode nur auf Cloudflare, weil der Proxy geteilt war | Kundencode im Proxy, weil der Proxy dem Betreiber gehört; Cloudflare für geteilten Zustand |
| Watch auf Durable Objects | Kein Watch im Join-Pfad |
| GeyserLite als eigene Maschine in Paris | Bedrock im Proxy jedes Servers, meist direkt per WebRTC |
| ViaLite auf jedem Edge | ViaLite im Proxy, nur für abweichende Sitzungen |

## Versuche, die den Entwurf tragen oder kippen

1. **Neustart überbrücken:** Ein Proxy hält einen echten 26.3-Client über einen Paper-Neustart hinweg und bringt ihn zurück ins Spiel.
2. **Bundle im Proxy:** Ein Netzwerk-Bundle in V8 fängt `/lobby` und einen Kick ab und wird beim Speichern getauscht, ohne dass der Client die Verbindung verliert. Gemessen: Speicher des Proxys, Zeit zum Tauschen.
3. **Schneller Wechsel:** `Transfer` mit signiertem Cookie ohne erneute Mojang-Prüfung. Wie lange dauert der Wechsel?
4. **Dummes Relay:** Hostname aus dem Handshake, per iroh zu einem Proxy hinter NAT. Gemessen: Latenz, Speicher, wie oft ausgehendes UDP gesperrt ist.
5. **Bedrock direkt:** Ein normaler Bedrock-Client verbindet sich per WebRTC mit einem Proxy hinter NAT, signalisiert über einen Worker auf Port 443.
6. **DNS:** Wie verhält sich der Java-Client bei SRV-Wechsel und Relay-Ausfall?
