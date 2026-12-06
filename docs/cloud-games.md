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
- Aus Code lassen sich Server steuern, wie eine Binding bei Cloudflare: `Instances.allocate({ template: "bedwars", selector })`, dann `sessions.route(players, Route.To({ instance }))`. So wird ein Matchmaker zu ein paar Zeilen.
- **Der Funnel:** lokal, dann Cloud Games, dann eigene Kapazität auf Akua (verifiziert, eigenes Cluster) mit einer Einstellung des Networks, ohne dass sich Spielcode ändert.

## Vorlagen sind Definitionen mit Schema

Eine Vorlage ist eine Effect-Definition mit einem Schema für ihre Inputs, so wie `Workflow.make` oder `Entity.make` einen Payload haben, und kein `servers`-Block mit Strings. Die Vorlagen liegen in `src/templates.ts`, geteilt vom Code des Networks und den Bundles:

```ts
import { Template } from "@minekube/games"
import { Schema } from "effect"

export const Bedwars = Template.make("bedwars", {
  platform: "minestom",
  bundles: ["bedwars"],                       // typed from the project's bundles (mk types)
  input: Schema.Struct({ map: Schema.Literal("castle", "desert"), mode: Schema.Literal("solo", "duo") }),
  resources: { memory: "1G" },
  warm: 2,
})

export const Smp = Template.make("smp", {
  platform: "paper",
  bundles: ["survival"],
  input: Schema.Struct({ world: Schema.String }),
  key: (input) => input.world,                // same world = same instance, running or asleep
  world: "persistent",
  sleepAfter: "15 minutes",
})
```

```ts
const match = yield* Instances.allocate(Bedwars, { map: "castle", mode: "solo" })  // checked at compile time
const open = yield* Instances.find(Bedwars, { mode: "solo" })                      // part of the input as selector
const { map, mode } = yield* Instance.input(Bedwars)                               // in the bedwars bundle
```

- **Upload und Prüfung:** `mk deploy` lädt die Vorlagen mit der Version hoch, das Schema als JSON Schema. Die Minekube API prüft jede Allocation, egal woher sie kommt:
  - aus Code;
  - aus `mk`, zum Beispiel `mk instances allocate bedwars --input map=castle --input mode=solo`, mit Hilfe und Fehlern aus dem Schema;
  - per HTTP.
- **Inputs statt freier Labels:** Was eine Instanz unterscheidet, steht typisiert im Input, und `find` filtert darüber. Labels bleiben für Betreiber und Hosts.
- **`key`** ist eine Funktion des Inputs.
- **Vorlagen gehören zur Version.** Eine Allocation ist an ihre Version gebunden. Ein Deploy ändert laufende Instanzen nur, wenn man sie bewusst ausrollt.
- **Ohne eigene Vorlagen** gibt es pro Plattform eine Standard-Vorlage ohne Input, damit Journey 1 ohne Konfiguration auskommt.
- **Offen:** Ressourcen, die vom Input abhängen, zum Beispiel `duo` mit mehr RAM. Zuerst bleiben sie statisch.

Wo der Entwurf weiter oben noch `servers` in `vite.config.ts`, `template: "…"` als String oder `selector: { labels }` zeigt, gilt diese Form.

## User Journeys

1. **Das erste Spiel, ohne Konfiguration.** `mk init`, `mk dev`, `mk deploy`, live unter `mein-spiel.g.minekube.net`. Ein `servers`-Block ist nicht nötig: Aus den Bundles folgt eine Standard-Vorlage pro Plattform (`paper` führt alle Paper-Bundles aus). Der erste Join löst die Standard-Regel aus, `allocate({ template: "paper", key: "main" })`; der Spieler wartet kurz im Wartesaal; nach 10 Minuten ohne Spieler schläft der Server. Der Entwickler sieht nie die Wörter Server oder Container.
2. **SMP mit Freunden.** `smp: { platform: "paper", world: "persistent", sleepAfter: "15 minutes", resources: { memory: "4G" } }`. Ein Join um 3 Uhr nachts: Das Relay hält den Spieler („Server startet…“), die Allocation mit `key: "smp"` findet die schlafende Instanz, der Host weckt sie mit ihrer Welt, der Spieler geht per Transfer hinein. Leer: `release`, Welt gesichert, Schlaf.
3. **Minispiele mit eigenem Matchmaker.**
   ```ts
   // src/network.ts: the network's code
   export default Network.make({
     join: ({ player }) => Route.to(Instances.allocate({ template: "lobby", key: "lobby" })),
   })
   // lobby bundle, /play bedwars
   const match = yield* Instances.allocate({ template: "bedwars", selector: { labels: { mode: "solo" } } })
   yield* Sessions.route(party, Route.To({ instance: match.instance }))
   // bedwars bundle, end of the round
   yield* Instances.release(Instance.self)
   ```
   Mit `warm: 2` hält der Host leere Server bereit; sie gehören erst ab der Allocation zu einem Network.
4. **Selbst entscheiden, wann gestartet wird.** Normaler Effect-Code um `allocate`: Wartung, Closed Beta, Kontingente, ein Cron, der Event-Server um 19:55 weckt. Kein Sonderfall in der Primitive.
5. **Größer werden.** `mk host --network mein-netz` auf einer Hetzner-Maschine oder per Klick in einem Akua-Cluster, dann `mk network set mein-netz --capacity mein-host`. Kein Bundle ändert sich.
6. **Lokal wie entfernt.** `mk dev` startet den Prozess-Host in `mk daemon`; Routing, `allocate` und Wecken laufen wie in der Produktion.

**Kapazität gehört nicht in die Vorlage.** Spielcode soll nicht wissen, wo er läuft: Die Kapazität ist eine Einstellung des Networks (API, `mk`, deklarierbar auf Ebene des Networks). Vorlagen äußern höchstens Wünsche wie `placement: { region: "eu" }`.

## Hosts sind Controller, und jeder kann einen schreiben

Programmierbar sind zwei Stellen: **entscheiden** (der Code des Networks ruft `Instances.allocate`) und **umsetzen** (ein Host erfüllt Allocations). Unsere Hosts (Prozess, Docker, Kubernetes, Agones, Fly) sind mitgelieferte Implementierungen auf demselben SDK, das jeder nutzen kann.

Ein Host ist ein Controller, keine aufgerufene Funktion: Die Minekube API hält den Soll-Zustand (welche Allocations, Vorlage, Key, ob sie laufen, schlafen oder weg sein sollen), der Host beobachtet ihn und gleicht seine Welt ab. Nach einem Absturz macht er weiter; doppelte Durchläufe schaden nicht.

```ts
// my-host.ts: implements allocations on Fly Machines, for example
import { Host } from "@minekube/host"

export default Host.make({
  capabilities: { snapshot: "memory", warmPool: false },
  // for each allocation assigned to this host; idempotent
  reconcile: (allocation) =>
    Effect.gen(function* () {
      const machine = yield* Fly.machines.findOrCreate(allocation.id, {
        image: allocation.template.image,
        env: { MINEKUBE_ENROLL: Redacted.value(allocation.enroll) },  // one-time, for this allocation only
        ...allocation.native.fly,
      })
      if (allocation.desired === "running") yield* Fly.machines.start(machine)
      if (allocation.desired === "asleep") yield* Fly.machines.suspend(machine)
      if (allocation.desired === "gone") yield* Fly.machines.destroy(machine)
    }),
})
```

`mk host ./my-host.ts --network mein-netz` läuft als Prozess, der sich nach außen verbindet; für Anbieter mit HTTP-API reicht auch ein Worker, der dem Network als `role=host` beitritt.

Die Minekube API bleibt in der Mitte, weil ein Host Instanzen starten, aber nicht für bereit erklären darf:

- **Identität:** Pro Allocation ein Enroll-Token, einmalig und an das Network gebunden; ein Host kann keine fremden Instanzen einschleusen.
- **Bereit ist, wer beitritt:** Ready heißt, der Connector der Instanz ist dem Network beigetreten; erst dann holt das Relay den Spieler aus dem Wartesaal.
- **Ein Zustand für alle Hosts:** Kontingente, Keys und `watch` funktionieren gleich, egal wer erfüllt.

## Hoster: nur eine API, kein Marktplatz

Hoster müssen bei uns nicht mitmachen. Sie brauchen nur eine API: Jemand schreibt einen Host, der sie aufruft, und deployt ihn mit seinem Network, für eine HTTP-API als Worker ohne eigene Maschine.

```ts
// src/host.ts, deployed with the network
export default Host.make({
  reconcile: (allocation) =>
    Effect.gen(function* () {
      const server = yield* MyHoster.servers.findOrCreate(allocation.id, { plan: "4gb", env: { MINEKUBE_ENROLL: Redacted.value(allocation.enroll) } })
      if (allocation.desired === "running") yield* MyHoster.servers.start(server)
      if (allocation.desired === "gone") yield* MyHoster.servers.delete(server)
    }),
})
```

- Den Vertrag hat das Network direkt mit dem Hoster; dessen Zugangsdaten liegen beim Network, nicht bei uns. Für die Minekube API ist ein Hoster dasselbe wie eigene Hardware: kein Marktplatz, keine Abrechnung, keine Verifizierung durch uns.
- Hosts sind Pakete wie Provider für Terraform oder Alchemy; Cloud Games und Akua sind selbst nur Hosts.
- **Pterodactyl und Pelican:** Die meisten Minecraft-Hoster laufen darauf, beide haben eine HTTP-API. Ein Open-Source-Host dafür macht hunderte Hoster nutzbar, ohne dass einer etwas tun muss. Dort gibt es Starten, Stoppen und Löschen, kein Suspend, Server sind feste Slots; für SMPs und kleine Networks reicht das.
- Ein Host gehört einem Konto oder einer Organisation und bedient Networks per Freigabe, statt an ein Network gebunden zu sein.

## Offen

- Wo läuft der Code des Networks: im Durable Object der Minekube API (isoliert pro Network, wie Workers for Platforms) oder als eigener Worker, der Mitglied ist? Hängt an den Routen.
- Kapazität voll: typisierter Fehler, den der Code behandelt, mit einer Warteschlange im Wartesaal als Standard-Regel obendrauf?
- Die Felder einer Vorlage: so wenig wie möglich, `native` als Ausweg, aber `world` und `resources` von Anfang an richtig.

## Die Ebenen

| Ebene | Was | Wo | Wer |
|---|---|---|---|
| Vorlagen | Wie ein Server aussieht: Plattform, Version, Bundles, Welt, Labels | `vite.config.ts`, über die Minekube API | Spiele-Entwickler |
| Steuerung | Was gerade läuft: starten, stoppen, schlafen, wecken, zuweisen | Minekube API: Durable Object pro Network mit Effect Workflows, lokal in workerd | wir, mit Standards als Code, die jedes Network ersetzen kann |
| Kapazität | Wo etwas laufen kann: unser Pool, ein Akua-Cluster, Fly, Hetzner, der eigene Rechner | Anbieter hinter einer Schnittstelle; Betreiber legen sie per Klick bei Akua, mit `mk` oder mit Alchemy an | Betreiber (oder wir für Cloud Games) |
| Eingang | Den Spieler halten, während ein Server aufwacht, dann hinschicken | Relay und Wartesaal | wir |

Alchemy ist das Werkzeug für Kapazität (selten, beim Deploy, Plan und Apply), nicht für die Steuerung (bei jedem Join, ereignisgesteuert, viele Abläufe gleichzeitig). So trennt es auch Cloudflare: Wrangler oder Alchemy legen die Container-Klasse an, zur Laufzeit ruft das Durable Object `start()` auf.

## Starten ist eine Entscheidung im Code

Ein Server startet nicht automatisch, weil jemand joint. Das Network entscheidet in Code, wann ein Server startet, und der Join ist nur einer der Anlässe:

```ts
// network routing code: the question "where does this player go?"
Join: ({ player }) =>
  Effect.gen(function* () {
    if (!(yield* whitelist.has(player))) return Route.Kick("Closed beta")
    const lobby = yield* Instances.allocate({ template: "lobby", key: "lobby" })  // or not, or only during opening hours, …
    return Route.Hold.until(lobby.ready, { then: Route.To({ instance: lobby.instance }) })
  })
```

`Instances` (`allocate`, `release`, `watch`) ist ein Effect-Service, lokal und deployt mit demselben Code, so wie die Bindings eines Cloudflare Containers. Es ist zugleich die Instanz-API der Minekube API, nur von zwei Seiten gesehen:

- **In der Minekube API** liegen der Lebenszyklus und der Zustand, im Durable Object des Networks. Dort läuft auch der Routing-Code des Networks und ruft `Instances` direkt auf.
- **Überall sonst** ist `Instances` ein typisierter Client derselben HTTP-API: in einem Bundle mit dem Token seiner Instanz, in einem Worker per Cron, in einem Matchmaker, in `mk`. Wer aufrufen darf, regeln Besitzer und Trust-Regeln des Networks; wie viel, regelt die Kapazität (Kontingente bei Cloud Games, Hardware bei eigener).

**Allocation statt Start.** Wer aufruft, sagt, was er braucht, nicht wie es entsteht; ob der Anbieter eine warme Instanz aus dem Pool gibt, eine schlafende weckt oder kalt startet, entscheidet er:

```ts
const allocation = yield* Instances.allocate({
  template: "bedwars",                      // or a full template
  key: "match-4711",                        // optional: same key = same instance (an SMP and its world), get-or-wake
  selector: { labels: { map: "castle" } },  // pick among ready or sleeping ones
  placement: { region: "eu" },
  native: { kubernetes: { runtimeClassName: "gvisor" } },  // for the provider, typed by its capabilities
})
// Pending, then Ready with the instance; Instances.release(instance) when done
```

- `key` ist Cloudflares `getContainer(name)`: derselbe Name, dieselbe Instanz, ob sie läuft oder schläft. Ohne Key irgendeine passende, für Minispiele.
- Was ein Anbieter nicht kann, ist ein typisierter Fehler, nie still ignoriert.
- `release` statt `stop`: ob die Instanz danach schläft, verworfen wird oder warm bleibt, entscheiden Vorlage oder Code.
- Der Name ist Instance, nicht Container: Ein Container ist nur eine Umsetzung (daneben Prozess, MicroVM, Pod, eingebettet in Paper), und Instanzen gibt es schon (Tokens, `mk instances`, `Route.To({ instance })`). Eine Instanz muss kein Minecraft-Server sein, nur dem Network beitreten.

„Allocate beim Join, schlafen nach Leerlauf“ ist nur die mitgelieferte Standardlösung.

## Wie die Minekube API einen Host erreicht

**Ein Host-Agent, der sich nach außen verbindet, wie der Connector.** In der Kapazität läuft ein kleiner Agent: im Kubernetes-Cluster, auf der Hetzner-VM, auf dem Rechner. Er verbindet sich ausgehend mit der Minekube API, als Mitglied des Networks mit `role=host`, also mit derselben Identität und denselben Trust-Regeln wie jede Instanz. Er bekommt Allocations und Releases, führt sie mit den Mitteln seiner Umgebung aus (Pod, Docker, Prozess, Firecracker, Agones-Allocation) und meldet den Zustand zurück.

- Keine offenen Ports, auch hinter NAT; selbst gehostet genauso.
- Wir speichern keine Cloud-Zugangsdaten unserer Kunden.
- Lokal ist das `mk daemon`, der heute schon Clients startet: `mk dev` geht denselben Weg wie die Produktion.

Wo nichts dauerhaft läuft (Fly Machines ohne laufende Maschine), ruft die Minekube API die HTTP-API des Anbieters direkt auf, mit einem eng begrenzten Token des Betreibers. Beide Wege stehen hinter derselben Schnittstelle.

Ein Join auf einen schlafenden Server: Das Relay nimmt den Spieler an; der Routing-Code antwortet `Hold.until` mit einer Allocation; die Minekube API schickt den Befehl an den Host-Agent; die Instanz startet, ihr Connector tritt dem Network bei; die Minekube API meldet „bereit“; der Spieler geht aus dem Wartesaal per `Transfer` hinein.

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
