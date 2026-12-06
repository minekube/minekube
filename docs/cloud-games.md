# Cloud Games: Spiele ohne eigenen Server

*Besprochen am 6. Dezember, Entwurf.* „Build your first game in a few minutes“ endet heute lokal: Wer es live bringen will, braucht einen Server, und ein Paper-Server braucht 2 bis 4 GB RAM, startet in Sekunden und läuft auch ohne Spieler. Cloud Games ist der Teil von Minekube Cloud, in dem ein Spiel nach `mk deploy` einfach läuft: es startet, wenn jemand spielen will, kostet nur, solange gespielt wird, und schläft sonst. In den Docs heißt das „on demand“ oder „instant“; Minekube Cloud selbst läuft auf Akua.

## Keine neuen Begriffe: Minestom ist eine Plattform

[Minestom](https://github.com/minestom/Minestom) ist ein Minecraft-Server ohne Vanilla (Apache 2.0): kein Mob-Verhalten, keine Weltgenerierung, Start unter einer Sekunde, rund 100 MB. Für Minispiele, Lobbys, Arenen und Parkour ist das genau richtig, und es ist für uns **eine weitere Plattform wie Paper und Velocity**, mit denselben Primitiven:

- `platform: "minestom"` und `minestom: { version }` in `vite.config.ts`, Pakete `@minekube/minestom` und `@minekube/minestom-types` mit Typen aus der Minestom-JAR, die echte API mit freier Interop über GraalJS, eine Runtime auf `runtime-core`.
- Registry, Labels, Selektoren, Versionen, Deployments, Routing und `mk dev` gelten unverändert. Eine Minestom-Instanz ist eine Instanz eines Networks wie jede andere.
- Welten sind Minestoms eigene `Instance`s, gesteuert vom Effect-Code des Spiels; wie viele ein Spiel anlegt und wofür, entscheidet das Spiel. Wir geben dafür keine eigene Abstraktion vor.
- Wer Vanilla braucht (Survival, Bukkit-Plugins), nimmt Paper, im selben Network.

## Die eigentliche Aufgabe: Hosting, das schnell, günstig und sicher ist

### Sicherheit: eine Grenze pro Network

Freie Interop heißt, dass Code eines Networks alles im Prozess erreicht (`MinecraftServer.getInstanceManager()` liefert jede Instanz). Prozesse werden deshalb nie zwischen Networks geteilt: **ein Network ist die Vertrauensgrenze**, wie überall bei uns. Beim gehosteten Angebot läuft jede Instanz in einer MicroVM; ohne öffentlichen Port (Spieler kommen über Relay und iroh), mit ausgehendem Verkehr nur über eine Schranke mit Limits, mit Quoten für CPU und Speicher. Der iroh-Schlüssel und die Zugangsdaten zum Beitreten entstehen erst nach dem Start oder Restore, nie in einem Snapshot.

### Schnell: Snapshots statt Starten

Ein Basis-Snapshot pro Runtime-Version: eine VM mit JVM, Minestom, `runtime-core` und warmem GraalJS, ohne Code eines Kunden. Joint ein Spieler auf eine Route ohne laufende Instanz, stellt ein Host die VM daraus wieder her, sie bekommt Identität und Network, lädt die Bundles aus dem Cache (nach Digest) und ist bereit; der Spieler wartet so lange im Wartesaal. Ziel: rund eine Sekunde vom Join bis ins Spiel.

### Günstig

- **Scale-to-zero:** Ein leeres Network hat keine laufende Instanz.
- **Suspend statt Stop:** Eine leere Instanz wird als Snapshot auf die Platte gelegt und beim nächsten Join mit dem Zustand ihrer Welten fortgesetzt. Damit sind auch persistente Welten (Housing, Creative-Plots) ohne eigene Logik möglich, und sie können beim Fortsetzen auf einen anderen Host umziehen.
- **Geteilter Speicher:** VMs, die aus demselben Basis-Snapshot kommen, teilen dessen Speicherseiten (Copy-on-Write per `mmap`); jede bezahlt nur, was sie ändert.
- **Billige Hardware:** Hosts sind bis auf Snapshots zustandslos und laufen auf Bare Metal mit KVM, auch auf Knoten, die wegfallen dürfen; fällt einer weg, hält der Wartesaal die Spieler.
- **Abrechnung wie Workers:** pro aktiver Zeit und Speicher, schlafende Snapshots für Centbeträge, ein großzügiger Free Tier.

### Steuerung mit den Primitiven, die es gibt

Das Relay hält die Verbindungen der Spieler (wie das Gateway bei Agent Substrate), die Registry entscheidet: Sieht sie einen Join für eine Route ohne Instanz, weckt sie über den Hosting-Anbieter eine mit den passenden Labels („Aufwecken“ aus [network.md](network.md)). Skalierung ist Konfiguration (API, `mk`, `vite.config.ts`), etwa Minimum, Maximum und wie lange eine leere Instanz wach bleibt.

## Die Hosting-Schicht ist austauschbar

Minekube definiert eine kleine Schnittstelle, der Rest ist eine Implementierung, so wie Akua für Minekube Cloud. Skizze:

```ts
interface HostingProvider {
  capabilities: { isolation: "microvm" | "gvisor" | "container" | "process"; snapshot: "memory" | "disk" | "none"; sharedBase: boolean; relocate: boolean }
  prepareBase(runtime: RuntimeVersion): Effect<BaseRef>
  ensure(spec: { network: NetworkId; base: BaseRef; resources: Resources; labels: Labels; worldVolume?: VolumeRef }): Effect<InstanceRef>
  wake(ref: InstanceRef, options: { placement?: Selector; enroll: Redacted }): Effect<void>  // bereit = Connector beim Relay
  suspend(ref: InstanceRef, options: { durability: "local" | "durable" }): Effect<SnapshotRef>
  relocate(ref: InstanceRef, placement: Selector): Effect<void>  // Standard: suspend (durable), dann wake
  destroy(ref: InstanceRef): Effect<void>
  watch(ref: InstanceRef): Stream<InstanceState>
}
```

| Implementierung | Isolation | Schlafen |
|---|---|---|
| Eigener Host-Agent auf Bare Metal (Firecracker oder Cloud Hypervisor) | MicroVM | Speicher-Snapshot, geteilte Basis |
| Fly Machines | MicroVM | Suspend von Fly |
| Kubernetes, auch Akua | Container oder gVisor | Volume, Neustart |
| Agent Substrate (optional) | gVisor oder MicroVM | Speicher-Snapshot, ohne geteilte Basis |
| Einfache Prozesse (Self-Hosting, `mk dev`) | keine, man vertraut sich selbst | Welten auf der Platte |
| Eingebettet in Paper oder Velocity (Opt-in) | eigener Classloader im eigenen Prozess | keins |

Eingebettet heißt: Der Betreiber schaltet es im Minekube-Plugin ein, und freie Kapazität seines Servers trägt Minispiele, Limbos und Warteräume seines Networks; auf Velocity ist das der Fallback-Raum im Proxy. Der Connector reicht die Streams intern weiter, ein Port ist nicht nötig.

## Von Agent Substrate gelernt

[Agent Substrate](https://github.com/agent-substrate/substrate) (Apache 2.0, CNCF Sandbox, 1.0 im November 2026, getragen von Google) bringt viel davon mit: Akteure auf einem Pool von Workern, Suspend und Resume über Snapshots, Umzug zwischen Hosts, Placement per Labels, ein Gateway, das Verbindungen hält. Als Standard passt es nicht: Es ist für Agenten gebaut, die meist ruhen; Eingang nur per HTTP, ausgehend nur HTTP oder TLS und kein UDP (iroh müsste über den Relay-Pfad), Speicher-Snapshots ohne geteilte Basis, Kubernetes, Postgres, S3 und Envoy als Voraussetzung, und ein gemessener Resume von 3,4 s für einen kleinen Node-Agenten. Wir übernehmen die Ideen: Snapshot-Stufen (Volumes, Root-FS, Speicher) mit Rückfall auf einen Kaltstart, ein Basis-Snapshot pro Runtime-Version mit Bereitschaftsprüfung, Snapshots lokal am Knoten und dauerhaft im Objektspeicher, synchrones Suspend beim Leeren eines Knotens, den Zufallsgenerator vor dem ersten ausgehenden Paket neu säen, Weckanfragen bündeln und begrenzen, Suspend wird vom Aufrufer bestimmt und ist keine eingebaute Politik. Als optionale Implementierung für Kubernetes bleibt es möglich.

## Später: fremder Code, dicht gepackt

Code, der zur Laufzeit kommt (von Spielern gebaute Minispiele, von Agenten erzeugte Spiele), kann in abgeschotteten GraalJS-Kontexten ohne Zugriff auf Java laufen, nur mit den Fähigkeiten, die der Code des Networks ihm gibt, wie Dynamic Workers bei Cloudflare. Erst damit ließen sich Spiele verschiedener Networks dicht in einem Prozess packen. Ein noch dichterer Weg ist Pumpkin (Rust) in workerd über seine WIT-Plugin-API, sobald deren Version 0.2 stabil ist; Ergebnis des Spikes vom 6. Dezember: die WIT-API deckt ein typisches Minispiel ab bis auf das Laden einer fertigen Map, eine eigene Generierung aus Rust ist zu teuer in der Pflege, und der Server ist GPLv3.

## Reihenfolge

1. Minestom als Plattform: Runtime, Typen, `mk dev`, Deploy, Polar-Welten als Assets; nützlich schon auf eigenen Servern.
2. Eingebettet in Paper und Velocity als Opt-in, zuerst für Limbos und den Fallback-Raum.
3. Die Schnittstelle `HostingProvider` mit „einfache Prozesse“ und Kubernetes, Aufwecken über Registry und Relay.
4. Spike auf einem Bare-Metal-Server mit KVM: Restore-Zeit einer Minestom-JVM aus dem Basis-Snapshot, geteilter Speicher bei 20 VMs, Suspend und Resume mit einer Welt, Verhalten von JIT und GraalJS nach dem Restore. Daraus folgt der eigene Host-Agent.
5. Cloud Games auf Akua: Pool, Abrechnung, Docs.
