# Cloud Games: Spiele ohne eigenen Server

*Besprochen am 6. Dezember, Entwurf.* „Build your first game in a few minutes“ endet heute lokal: Wer ein Spiel live bringen will, braucht einen Server, und ein Paper-Server braucht 2 bis 4 GB RAM, startet in Sekunden und läuft auch ohne Spieler. Cloud Games ist der Teil von Minekube Cloud (auf Akua), in dem ein Spiel nach `mk deploy` einfach läuft: Server entstehen, wenn jemand spielen will, kosten nur, solange gespielt wird, und schlafen sonst. In den Docs heißt das „on demand“ oder „instant“.

## Für Entwickler: nur Konfiguration und `mk deploy`

Wie bei Cloudflare, wo ein Worker seine Container und Durable Objects in seiner Konfiguration deklariert und der Deploy sie anlegt, muss niemand Infrastruktur aufsetzen, um ein Spiel live zu bringen:

```ts
minekube({
  network: "mein-netz",
  paper: { version: "26.3" },
  minestom: { version: "2026.10.07-26.2" },
  bundles: {
    lobby: { platform: "paper", entry: "src/lobby.ts" },
    bedwars: { platform: "minestom", entry: "src/bedwars.ts" },
  },
  servers: {
    lobby: { platform: "paper", run: ["lobby"], sleepAfter: "10 minutes", world: "persistent" },
    bedwars: { platform: "minestom", run: ["bedwars"], max: 50, warm: 1 },
  },
})
```

- Joint jemand auf einen schlafenden Server, wartet er im Wartesaal des Relays, bis der Server wach ist. Ein leerer Server schläft nach `sleepAfter`, mit seiner Welt.
- Ohne weitere Angabe läuft das auf Cloud Games, also auf Kapazität, die wir stellen: kein Cluster, keine Karte, ein kleines Kontingent (Login mit echtem Minecraft-Konto statt Kreditkarte, Limits gegen Missbrauch).
- `mk dev` startet dieselbe Konfiguration lokal, Server auf Abruf als Prozesse oder in Docker. Lokal funktioniert wie entfernt.
- Aus Code lassen sich Server steuern, wie eine Binding bei Cloudflare: `Servers.start("bedwars", { labels })`, dann `sessions.route(players, Route.To({ instance }))`. So wird ein Matchmaker zu ein paar Zeilen.
- **Der Funnel:** lokal, dann Cloud Games, dann eigene Kapazität auf Akua (verifiziert, eigenes Cluster) mit einer Zeile (`on: "akua:mein-cluster"`), ohne dass sich Spielcode ändert.

## Die Ebenen

| Ebene | Was | Wo | Wer |
|---|---|---|---|
| Vorlagen | Wie ein Server aussieht: Plattform, Version, Bundles, Welt, Labels | `vite.config.ts`, über die Minekube API | Spiele-Entwickler |
| Steuerung | Was gerade läuft: starten, stoppen, schlafen, wecken, zuweisen | Minekube API: Durable Object pro Network mit Effect Workflows, lokal in workerd | wir, mit Standards als Code, die jedes Network ersetzen kann |
| Kapazität | Wo etwas laufen kann: unser Pool, ein Akua-Cluster, Fly, Hetzner, der eigene Rechner | Anbieter hinter einer Schnittstelle; Betreiber legen sie per Klick bei Akua, mit `mk` oder mit Alchemy an | Betreiber (oder wir für Cloud Games) |
| Eingang | Den Spieler halten, während ein Server aufwacht, dann hinschicken | Relay und Wartesaal | wir |

Alchemy ist das Werkzeug für Kapazität (selten, beim Deploy, Plan und Apply), nicht für die Steuerung (bei jedem Join, ereignisgesteuert, viele Abläufe gleichzeitig). So trennt es auch Cloudflare: Wrangler oder Alchemy legen die Container-Klasse an, zur Laufzeit ruft das Durable Object `start()` auf.

## Die Primitive darf nichts einschränken

So wie Bundles die echte API von Paper und Velocity bekommen statt einer Abstraktion darüber:

- **Dünn, mit Fähigkeiten im Typ.** Die Primitive kann, was jeder Anbieter kann: anlegen, starten, stoppen, zerstören, Zustand und Ereignisse beobachten. Was nur manche können (Suspend mit Speicher, Snapshot, Umzug, Zuweisung aus einem warmen Pool), steht als Fähigkeit im Typ des Anbieters, kein kleinster gemeinsamer Nenner.
- **Ein nativer Ausweg pro Anbieter:** Kubernetes bekommt seinen Pod-Spec, Fly seine Machine-Konfiguration, Agones seine Allocation.
- **Politik ist Code.** `sleepAfter`, `warm`, „starten beim Join“ sind eine mitgelieferte Effect-Bibliothek auf der Primitive, ersetzbar durch eigenen Code.
- **`servers` in `vite.config.ts` ist Bequemlichkeit obendrauf**, nie der einzige Weg.

Skizze der Schnittstelle eines Anbieters:

```ts
interface HostingProvider {
  capabilities: { isolation: "microvm" | "gvisor" | "container" | "process"; snapshot: "memory" | "disk" | "none"; sharedBase: boolean; relocate: boolean; warmPool: boolean }
  ensure(spec: { network: NetworkId; template: Template; resources: Resources; labels: Labels; world?: VolumeRef; native?: unknown }): Effect<InstanceRef>
  wake(ref: InstanceRef, options: { placement?: Selector; enroll: Redacted }): Effect<void>  // bereit = Connector beim Relay
  suspend(ref: InstanceRef, options: { durability: "local" | "durable" }): Effect<SnapshotRef>
  relocate(ref: InstanceRef, placement: Selector): Effect<void>
  destroy(ref: InstanceRef): Effect<void>
  watch(ref: InstanceRef): Stream<InstanceState>
}
```

Zustände nach dem Vorbild von Agones: Starting, Ready, Reserved (für einen aufwachenden Join gehalten), Allocated, Shutdown, Unhealthy, mit Heartbeat. Server melden Kapazität (Spieler, Welten) als Zähler und Listen an die Steuerung.

## Zwei Muster unter derselben Primitive

- **Sessions (Minispiele, Runden):** ein warmer Pool leerer Runtime-Server, die noch keinem Network gehören. Eine Zuweisung gibt einem davon Network und Bundle-Digest mit; die Runtime tritt bei und lädt die Bundles (sie tauscht Bundles schon heute live), auf Minestom wie auf Paper. Nach dem Spiel wird der Server beendet, nie an ein anderes Network weitergegeben.
- **Persistente Server (SMP, Lobby, Housing):** ein eigener Server pro Network mit Volume, der schläft und aufwacht; mit Snapshots (MicroVM, CRaC) später schneller.

## Sicherheit

Freie Interop heißt, dass der Code eines Networks alles im Prozess erreicht. Prozesse werden deshalb nie zwischen Networks geteilt: Ein Network ist die Vertrauensgrenze. Gehostet läuft jede Instanz in gVisor oder einer MicroVM, ohne öffentlichen Port (Spieler kommen über Relay und iroh), mit ausgehendem Verkehr nur über eine Schranke mit Limits und mit Quoten für CPU und Speicher. Schlüssel und Zugangsdaten zum Beitreten entstehen erst nach Start oder Restore, nie in einem Snapshot.

## Was wir nicht wissen und wie wir es herausfinden

Zur Korrektur früherer Schätzungen: Ein Prozess mit JVM, Minestom und GraalJS braucht eher 250 bis 500 MB, nicht 30 bis 60; geteilter Speicher über Snapshots bringt wegen des Garbage Collectors eher 30 bis 50 % als fast alles; ein Restore in einer Sekunde ist für eine JVM unbewiesen. Die meisten Kosten spart Scale-to-zero, und das geht auch mit einfachen Containern; Snapshots helfen bei Startzeit und schlafenden Welten.

1. **Messen, lokal:** Kaltstart bis zum ersten Join und RAM mit 0, 10 und 50 Bots, für Minestom und Paper, Paper auch mit AOT-Cache des JDK und CRaC.
2. **Snapshots ohne eigene Hardware:** Fly Machines haben Firecracker mit Suspend; damit messen, wie schnell eine JVM zurückkommt, ob die Welt bleibt und wie sich iroh danach verhält.
3. **Erst wenn das überzeugt:** ein Bare-Metal-Server mit KVM für einen eigenen Host-Agent und geteilten Speicher.

Stand jetzt: v0 ist ein Prozess pro Network in gVisor-Containern auf Akua, Scale-to-zero, Kaltstart im Wartesaal, zuerst Paper, dann Minestom.

## Gelernt von

- **Cloudflare Containers:** Ein Durable Object ist die Steuerung eines Containers (`start`, `stop`, `sleepAfter`, Traffic durchreichen). Selbst hosten lässt sich nur workerd, Container laufen lokal nur über Docker; die API-Form ist die Vorlage, Docker ist unser lokaler Anbieter.
- **Agones** (Apache 2.0, CNCF, v1.62): warme Fleets und schnelle Allocation für Sessions, `portPolicy: None` passt zu Servern ohne Eingang. Nur Kubernetes, kein Warten beim Join, kein Suspend, keine persistenten Welten in Fleets, viel Betrieb. Eine Option im Anbieter für Kubernetes, wenn Cloud Games große Fleets für Minispiele hat; die Begriffe übernehmen wir sofort.
- **Agent Substrate** (Apache 2.0, CNCF, 1.0): Akteure auf einem Pool, Suspend und Resume, Umzug, Placement per Labels, ein Gateway hält Verbindungen. Für ruhende Agenten gebaut, nur HTTP hinein, kein UDP hinaus, kein geteilter Speicher, schwer zu betreiben. Übernommen: Snapshot-Stufen mit Rückfall auf Kaltstart, Basis-Snapshot pro Runtime-Version, lokale plus dauerhafte Snapshots, synchrones Suspend beim Leeren eines Knotens, Zufallsgenerator neu säen, Suspend entscheidet der Aufrufer.
- **Pumpkin in workerd:** der dichteste Weg für später, über seine WIT-Plugin-API, sobald deren Version 0.2 stabil ist (der Server ist GPLv3).

## Minestom ist eine Plattform

[Minestom](https://github.com/minestom/Minestom) (Apache 2.0) ist ein Server ohne Vanilla, Start unter einer Sekunde, ideal für Minispiele. Für uns eine Plattform wie Paper und Velocity: `platform: "minestom"`, `@minekube/minestom` und `@minekube/minestom-types` aus der JAR, die echte API, eine Runtime auf `runtime-core`. Welten sind Minestoms eigene `Instance`s, gesteuert vom Code des Spiels; wie viele ein Spiel anlegt, entscheidet das Spiel.

## Reihenfolge

1. Minestom als Plattform: Runtime, Typen, `mk dev`, Deploy.
2. Die Primitive in der Minekube API mit dem lokalen Anbieter (Prozesse, Docker) und `servers` in `vite.config.ts`; Standards als Effect-Bibliothek.
3. Wecken über Relay und Wartesaal.
4. Der Anbieter für Kubernetes und Akua, Cloud Games darauf mit Limits und Free Tier.
5. Messen und optimieren: Kaltstart, RAM, Fly Machines, dann vielleicht MicroVMs mit Snapshots.
6. Weitere Anbieter (Fly, Hetzner), Kapazität per `mk` und Alchemy.
