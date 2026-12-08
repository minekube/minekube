# Cloud Games: Spiele ohne eigenen Server

*Entschieden am 6. Dezember, ersetzt den Entwurf davor.* „Build your first game in a few minutes“ endet heute lokal: Wer ein Spiel live bringen will, braucht einen Server, und ein Paper-Server braucht 2 bis 4 GB RAM, startet in Sekunden und läuft auch ohne Spieler. Cloud Games ist der Teil von Minekube Cloud, in dem ein Spiel nach `mk deploy` einfach läuft: Server entstehen, wenn jemand spielen will, kosten nur, solange gespielt wird, und schlafen sonst. In den Docs heißt das „on demand“.

Stand 8. Dezember 2026: gebaut sind die Instanzen der Minekube API (`ensure`, `get`, `list`, `set`, `delete`, `watch`, `ready`) mit Mitgliedschaft, Beitritt, Kontingenten und Phasen, der WebSocket für Hosts, der Prozess-Host (`mk dev`, `mk daemon --host`), der Kubernetes-Host auf Staging (gVisor seit dem 7. Dezember), Wecken beim Join mit dem Relay, das den Spieler hält, Minestom als Plattform, Volumes und die Freigabe eines Hosts für ein Netzwerk, und im Stack `Minekube.Instance`, `Volume` und `Grant`. Gebaut ist auch Schritt B vom 8. Dezember (Hosts von Konten mit eigenem Schlüssel, zweiseitige Freigaben, gewünschter und wirksamer Zustand). Geplant sind die übrigen Entscheidungen vom 8. Dezember (Spec aus dem Paket der Plattform, Fähigkeiten des Hosts, `properties`, `wake: "always"`) und der Weg zu eigenem Server oder Cluster über Akua; der Host für Cloudflare Containers hängt an einem Spike. Die Reihenfolge steht am Ende.

## Ziel und Journeys

- **Live ohne eigenen Server.** Ein leerer Server schläft mit seiner Welt und wacht auf, wenn jemand joint; Minispiel-Server startet der Code des Spiels.
- **Günstig und sicher.** Ein Network ist die Vertrauensgrenze. Gehostet läuft jede Instanz isoliert, ohne öffentlichen Port.
- **Hosting ist austauschbar:** unser Kubernetes-Cluster, Cloudflare Containers, ein eigener Cluster, ein Hoster mit API, lokale Prozesse.
- **Die Primitive schreibt nichts vor,** so wie Bundles die echte API von Paper und Velocity bekommen statt einer Abstraktion darüber.

Die Journeys:

1. **Das erste Spiel, ohne Konfiguration.**
   - `mk init` legt ein Projekt mit einem Stack und einer festen Instanz `main` an, `mk dev` startet es lokal, `mk deploy` bringt es live unter `mein-spiel.g.minekube.net`.
   - `main` existiert danach, läuft aber nicht. Der erste Join weckt sie, das Relay hält den Spieler, bis sie bereit ist.
   - Nach 10 Minuten ohne Spieler schläft sie wieder, mit ihrer Welt.
2. **SMP mit Freunden.** Dieselbe feste Instanz mit mehr Speicher und größerem Volume. Ein Join um 3 Uhr nachts weckt sie mit ihrer Welt und ihrem Schlüssel; niemand tritt neu bei.
3. **Minispiele.**
   - Die Lobby ruft `Bedwars.ensure("bedwars-…", { map, mode })` und schickt die Party hin, sobald die Instanz bereit ist.
   - Das Bedwars-Bundle liest seinen Input typisiert und löscht die Instanz am Ende der Runde.
4. **Selbst entscheiden, wann gestartet wird.** Wartung, Closed Beta, Kontingente, ein Cron, der einen Event-Server um 19:55 weckt: normaler Effect-Code um `ensure` und `set`.
5. **Größer werden.** Ein eigener Host (ein Cluster, ein Hoster) bekommt eine Freigabe für das Network. Kein Bundle ändert sich.
6. **Lokal wie entfernt.**
   - `mk dev` spricht mit der lokalen Minekube API (`mk api`), Instanzen laufen auf einem lokalen Host.
   - Ziel ist der Host für Cloudflare Containers unter `alchemy dev` (Container in Docker oder OrbStack), damit lokal genau wie in der Produktion läuft; ohne Docker bleibt der Prozess-Host als Rückfall.

## Drei Ebenen

*Entschieden am 8. Dezember: Stack und Code teilen ein Modell, die Requests der API.*

| Ebene | Was | Wer |
|---|---|---|
| 0, Primitive | Benannte, verwaltete Instanzen in der Minekube API: `ensure`, `get`, `list`, `set`, `delete`, `watch`, `ready` | wir, so roh wie möglich |
| 1, Bausteine | Wenige Helfer, die einen Request typisieren, keine Arten: `Paper.spec` und `Minestom.spec`, `Instances`, `Instance.encode(schema, value)` und `Instance.input(schema)` | das SDK, dünn |
| 2, Politik | Eine „Art“ ist die eigene Funktion des Projekts, die aus ihrem Input einen Request baut (Speicher oder alles andere aus dem Input berechnet); Bibliotheken wie `sleepWhenEmpty`; Matchmaker, Pools, Zeitpläne | Code des Projekts, von `mk init` als editierbarer Code mitgegeben |

Es gibt keine Arten, Vorlagen oder Flotten von uns, kein `allocate`, kein `warm`, kein `sleepAfter` in der Primitive. `Instance.define`, `WrongDefinition` und `definition` in der Spec gehen. Ein Server im Stack ist `Minekube.Instance(id, { network, ...ensureRequest })`: dieselben Props wie der `ensure`-Request, derselbe Typ, den `instances.ensure(...)` zur Laufzeit nimmt und `mk instances` sendet. Der Stack ist nur ihr deklarativer Besitzer (planen, vergleichen, `set`, löschen, wenn es wegfällt); was Code selbst startet, gehört dem Code.

## Entscheidungen

### Die Ressource
- **Eine Ressource namens Instanz.**
  - Eine *verwaltete* Instanz hat einen Namen, eine Spec und einen Soll-Zustand. Eine *selbst beigetretene* (der Hub, `mk server --join`, ein Server mit Invite oder einer `join`-Rolle für eine OIDC-Regel) hat keins davon.
  - `GET /v1/networks/<netz>/instances` listet beide.
  - Eine Instanz heißt im Pfad mit ihrem Namen (ein DNS-Label, höchstens 63 Zeichen) oder ihrer Schlüssel-ID (genau 64 Hex-Zeichen); beides kann nicht kollidieren.
- **Pfade unter dem Network.** Die flachen `/v1/instances` entfallen ohne Rückfall. `mk instances` ist ein Befehl für beide Arten.
- **Soll-Zustand `Running` oder `Stopped`, dazu `delete`.**
  - `Stopped` heißt: Volume, Schlüssel und Mitgliedschaft bleiben, nur die Rechenzeit endet. Das kann jeder Host.
  - Ein Snapshot des Speichers ist später eine optionale Fähigkeit.
- **`ensure` legt an oder gibt zurück.** Bei gleicher Spec kommt die bestehende zurück, bei anderer ein `Conflict`. Der Anfangszustand (`initially`) gilt nur beim Anlegen, also weckt oder stoppt ein zweites `ensure` nie etwas.
- **`set` ändert, mit Vergleich der Revision** (`ifRevision`): `revision` bewegt sich nur, wenn sich ändert, was `set` ändert (Spec, Soll-Zustand, Labels, `wake`) oder die Instanz gelöscht wird; `resourceVersion` bewegt sich auch mit dem Status und ist der Cursor der Long-Polls:
  - Zustand und Labels;
  - eine neue Spec ist eine neue Generation, der Host ersetzt die Instanz, Volumes bleiben;
  - Stoppen oder Ersetzen mit Spielern online ist `Occupied`, außer mit `force`.
- **Feste und dynamische Instanzen.**
  - Feste (eine Lobby, eine SMP-Welt) sind `Minekube.Instance` im Stack des Projekts. `mk deploy` und `mk dev` legen sie mit `initially: "Stopped"` an: Sie existieren, schlafen und wachen beim Join. Der Stack ist ihr Besitzer und löscht sie, wenn sie aus ihm verschwinden.
  - Dynamische (Runden, Matches) stehen nie im Stack; Code legt sie zur Laufzeit an und besitzt sie.
- **Arten sind Code, nicht Konfiguration und nicht unsere.** Eine Art ist die eigene Funktion des Projekts, die aus ihrem Input einen `ensure`-Request baut, mit Speicher oder allem anderen aus dem Input berechnet, geteilt von Lobby und Spiel. Wir liefern dafür nur Bausteine: `Paper.spec`, `Instances`, `Instance.encode(schema, value)` und `Instance.input(schema)` (das typisierte Kodieren und Lesen des Inputs).

### Bundles, Input, Bereitschaft
- **Labels statt einer Liste von Bundles.**
  - Bundles kommen wie bei jedem Server über Deployments (Selektor auf Version) zur Instanz.
  - Die Registry gibt jeder verwalteten Instanz `minekube.com/instance=<name>` und ihre Labels; ein Selektor trifft sie außerdem über `minekube.com/platform` und `minekube.com/version` ihrer Spec, wie einen selbst beigetretenen Server.
  - Ein neues Label per `set` tauscht Bundles live; so bekommt auch ein warmer Server sein Spiel.
- **Der Input kommt über den Kontrollkanal,** vom Durable Object des Networks nach der Aufnahme, nie über den Host oder eine Umgebungsvariable.
- **Bereit** heißt: Mitglied, Kontrollkanal online, `Load.ready`, und die Runtime läuft die Bundles, die sie bekommen hat. Dafür meldet der Connector die Hashes seiner Bundles.

### Wecken und Warten
- **Wecken beim Join ist die eine eingebaute Regel, und sie ist ausdrücklich.**
  - Nur ein Login weckt, kein Ping der Serverliste.
  - Die Route des Eingangs sieht auch verwaltete Instanzen über ihre Labels, schlafende eingeschlossen. Ist keine passende bereit oder im Start, weckt sie die erste schlafende mit `wake: "onRoute"` (Standard) und antwortet `starting`.
  - `wake: "manual"` schaltet das ab. `Route.To({ instance })` bedeutet später dasselbe.
  - `wake: "always"` (gebaut am 8. Dezember): Die Instanz läuft immer und startet nach einem Absturz neu, aber nur dort, wo die Freigabe es erlaubt, ein Wert des Hosts und nicht des Projekts. Die Freigabe trägt die erlaubten Wake-Modi (`mk hosts grant --wake`, Standard `onRoute` und `manual`); erlaubt sie den gewünschten nicht, gilt wirksam `onRoute` mit der Bedingung `WakeLimited` (`mk instances get` und der Plan zeigen sie).
- **Der wartende Spieler, v0: das Relay hält ihn während des Logins, ohne dass er etwas merkt.**
  - Das Relay puffert das Login Start des Clients und schickt alle 10 s eine Login Plugin Request auf einem unbekannten Kanal. Der Client antwortet „nicht verstanden“, und jedes Paket setzt sein Zeitlimit von 30 s zurück.
  - Ist die Instanz bereit, öffnet das Relay den Stream und spielt das gepufferte Login Start ab. Der Spieler sieht „Logging in…“ und joint nie von Hand neu.
  - Das geht ab 1.13. Nach einer Frist (Standard 120 s) trennt das Relay mit einer Meldung.
  - Ein Ping der Serverliste zeigt „Starting…“.
- **v1, der Wartesaal mit Text:** in der Konfigurationsphase, mit Dialog ab 1.21.6, Keep-alives und `Transfer` ab 1.20.5, mit Warteschlangen.

### Mitgliedschaft und Beitritt
- **Eine verwaltete Instanz ist ein abgesicherter Platz über der bestehenden Mitgliedschaft,** kein zweites System.
  - Pro Name und Generation gibt es höchstens einen Schlüssel. `Network.admit` bindet ihn in derselben Transaktion, in der es das Mitglied aufnimmt, und lehnt eine veraltete Generation oder einen zweiten Schlüssel ab.
  - Löschen und Ersetzen nehmen den Schlüssel sofort aus dem Network, egal was der Host tut.
- **Beitritt mit einem Token pro Instanz (`mke_…`).**
  - Gebunden an Network, Name und Generation; einmalig, 15 Minuten gültig, in der Registry nur als SHA-256.
  - Der Host legt es als Datei ab, nie als Umgebungsvariable. Der Connector zeigt es über den bestehenden Beitritt (`join` in `connector.json`, `POST /v1/joins`), ohne Änderung am Connector.
  - Liegt der Schlüssel auf dem Volume, bleibt eine geweckte Instanz Mitglied und braucht kein neues Token.
  - Der Schlüssel einer verwalteten Instanz gehört ihrem Network und tritt nur mit ihrem Token bei. Zeigt er dort eine Einladung oder ein Token einer Regel, bleibt er, wie er ist, und die Einladung bleibt unbenutzt; ein anderes Network nimmt ihn nicht auf, mit keinem Token und auch nicht, wenn ein Admin ihn hinzufügt. So verliert seine Mitgliedschaft die Instanz nie.
  - Ein Token zeigen kann jeder Schlüssel, bis einer damit aufgenommen ist; erst die Aufnahme bindet den Schlüssel und verbraucht das Token, in einem Schreibvorgang. Ein Schlüssel, der schon an eine andere Instanz gebunden ist, wird abgelehnt, bevor sein Beitritt etwas bewegt. Die Registry findet das Token über einen Index seines Hashes (`enroll:<digest>`) und zählt pro Adresse die Versuche mit einem Token, das niemanden hereinlässt; ein Neustart mit dem verbrauchten Token zählt nicht, denn alle Pods eines Clusters teilen sich seine Adresse.
  - Ein neues Token für eine Instanz mit Schlüssel gibt es nur als Re-Key genau dieses Schlüssels (`rekey`); ohne ihn antwortet die API 409. Welcher Schlüssel gebunden ist, sagt `Assigned.member` in `Snapshot` und `Changed`, ohne dass der Host erst eine Ablehnung braucht. Verliert der Host seine Freigabe, verfallen die Tokens seiner Instanzen.
  - Hat der Host eine Generation einer Instanz ohne Volume als weg gemeldet, vergessen Network und Directory die Schlüssel, die ein Ersetzen, Löschen oder neues Token dieser Instanz zurückgezogen hat (`left:` und den Zeiger), denn ihr einziger Ausweis war ein verbrauchtes Token. Erst vergisst das `Directory` den Zeiger, dann das Network (`forgotten`) seine Notiz `retired:`; was ein Ausfall dazwischen liegen lässt, nennt jede spätere Meldung wieder; einen Schlüssel, mit dem das `Directory` noch nicht fertig ist (`Pending`), erst nach fünf Minuten, damit solche nie alle 64 Plätze einer Meldung belegen.
- **Hosts sind keine Mitglieder.**
  - Ein Schlüssel ist in höchstens einem Network, ein Host bedient mehrere.
  - Ein Host gehört einem Konto und hat einen eigenen Schlüssel, gebaut am 8. Dezember (siehe [Hosts gehören Konten](#hosts-gehören-konten)); die Rolle `host` des Operators gibt es nicht mehr.
  - Ein Network gibt einen Host per Freigabe mit Limits frei.
- **Bundles dürfen die API aufrufen,** in ihrem eigenen Network, über einen Proxy im Connector, der mit dem Schlüssel der Instanz signiert; der Schlüssel verlässt den Connector nie. Ein Matchmaker in der Lobby braucht das; das Kontingent begrenzt es.

### Plattformen, Volumes, Kontingente
- **Minestom ist in v0.**
  - Plattformen der Instanzen sind `paper` und `minestom`, mit einem Image pro Plattform und Version.
  - Ein Host sagt, welche Versionen er bedient; eine andere lehnt `ensure` mit `Unsupported` ab.
- **Volumes sind benannte Teile der Spec** (`volumes: { "/data": { name, sizeMiB } }`), keine eigene Ressource des Stacks.
  - Ihr Leben hängt nicht an einer Instanz: Ein Ersetzen behält die Welt, ein Löschen der Instanz auch; die API behält die Volumes eines Netzwerks.
  - In v0 liegen sie bei dem Host, der sie hält.
- **Kontingente pro Network aus der Freigabe** (laufende Instanzen, Speicher, Volumes, und mit `maxInstances` alle Instanzen, laufend oder nicht, höchstens 500), geprüft beim Anlegen und Wecken (`OverQuota`, 403). Ohne freigegebenen Host lehnen `ensure` und `set` mit `NoHost` ab (403, `{ "_tag": "NoHost", "network": …, "reason": … }`).
- **Der Input liegt neben der Instanz,** nicht in ihr: Routen, Kontingente und `list` lesen ihn nie, `list` zeigt die Spec ohne ihn; `get` und `Self` haben ihn.
- **Phasen werden abgeleitet, nie gespeichert:**
  - `Pending`, `Starting`, `Joined`, `Ready`, `Stopping`, `Stopped`, `Terminating`, `Failed`;
  - `Failed` mit Grund: `NeverJoined`, `Unschedulable`, `Unsupported`, `CrashLoop`, `HostLost`, `EulaNotAccepted` (ein Paper-Server auf einem Host, dessen Betreiber die Minecraft-EULA nicht akzeptiert hat).

  Gespeichert sind nur Soll-Zustand, Generation und was der Host zuletzt gemeldet hat.

## API und Code

```ts
// a fixed instance in the project's stack: mk deploy and mk dev ensure it, asleep until someone joins
yield* Minekube.Instance("main", {
  network,
  spec: Paper.spec({ memoryMiB: 1536, volumes: { "/data": { name: "main", sizeMiB: 2048 } } }),
  labels: { "minekube.com/entry": "true" },
})

// a "kind" is your own function from an input to a request, shared by the lobby and the game
const bedwars = (input: { map: "castle" | "desert"; mode: "solo" | "duo" }) =>
  Instance.encode(BedwarsInput, input).pipe(Effect.map((encoded) => ({
    spec: Minestom.spec({ memoryMiB: input.mode === "solo" ? 768 : 1024, startWithin: 60, input: encoded }),
    labels: { game: "bedwars" },
  })))
yield* instances.ensure(`bedwars-${id}`, yield* bedwars({ map: "castle", mode: "solo" }))   // lobby
yield* instances.ready(`bedwars-${id}`, "30 seconds")
const { map, mode } = yield* Instance.input(BedwarsInput)                                    // in the bedwars bundle

// policy as editable code: stop this instance after 10 minutes without players
yield* instances.set(self.name, { desired: "Stopped" })
```

Die HTTP-API unter `/v1/networks/<netz>/instances`:
- `PUT …/:ref`: `ensure`;
- `GET …/:ref`: mit `after` und `wait` als Long-Poll für `watch`; er antwortet, sobald sich ändert, was die Instanz zeigt: Phase (auch eine, die nur mit der Zeit kommt, wie `NeverJoined`), Last und Bundles ihres Mitglieds, online oder nicht;
- `GET …`: `list` mit Selektor, als `{ resourceVersion, instances }` mit dem Zähler des Networks; mit `after` und `wait` (höchstens 25 s) ein Long-Poll, der antwortet, sobald sich eine Instanz, die der Selektor trifft, nach `after` ändert oder eine getroffene das Network verlässt;
- `PATCH …/:ref`: `set`;
- `DELETE …/:ref`: löschen.

Wer fragt: eine Instanz des Networks, signiert über ihren Connector (ein Bundle), oder `mk` als Besitzer des Networks oder Admin. Eine Instanz darf die verwalteten Instanzen ihres Networks ändern, aber keinen selbst beigetretenen Server hinausnehmen; das bleibt dem Besitzer. Ablehnungen kommen als JSON mit ihrem Tag (`{ "_tag": "OverQuota", "reason": "…" }`), weil sich Status teilen: `Forbidden`, `OverQuota` und `NoHost` sind alle 403, wie Kubernetes ein überschrittenes ResourceQuota ablehnt. Ein Client unterscheidet sie am Tag, nie am Status allein. Jeder Schlüssel und jedes Konto hat höchstens 100 Anfragen in 10 s (Cloudflares Rate Limiting, lokal ebenso), darüber `429 TooManyRequests` mit `Retry-After`. Ein Schlüssel zählt, sobald seine Signatur stimmt, bevor die API fragt, in welchem Network er ist; auch einer, der in keinem ist.

Für Hosts gibt es den WebSocket `GET /v1/networks/<netz>/host` (erst `Capabilities` vom Host, dann `Snapshot` und `Changed` von der API), `POST …/:ref/enrollments` und `POST /v1/networks/<netz>/observations`, für Admins die Freigaben unter `/v1/networks/<netz>/hosts/<host>` und ihre Liste unter `GET /v1/networks/<netz>/hosts` (mit `connected`). Ein Host weist sich mit einem Token aus, das sein eigener Schlüssel signiert hat (siehe [Hosts gehören Konten](#hosts-gehören-konten)); sein Subject ist die Host-ID. Die Freigaben schreibt der Eigentümer des Hosts oder ein Admin der API (`PUT /v1/networks/<netz>/hosts/<host>`, Antwort `{ applied }`).

Eine verwaltete Instanz ist auch unter ihrem eigenen Hostnamen erreichbar, `<name>.<netz>.<domain>`. Findet ein Login keine Instanz, fragt das Relay die Route einmal am Cache vorbei mit `wake=true`: Eine schlafende Instanz mit `wake: "onRoute"`, die die Route trifft, wacht, und die Route sagt `starting`, bis sie `Ready` ist. Eine Route ohne `wake` sagt `sleeping`, wenn sie eine solche Instanz wecken würde und die Freigabe das Wecken zuließe (Host, laufende Instanzen, Speicher); nur dann fragt das Relay mit `wake`. Mitglieder verwalteter Instanzen erscheinen in einer Route und in `select` erst, wenn ihre Instanz `Ready` ist.

`Instances` ist ein Effect-Service mit genau einer Implementierung, dem HTTP-Client. Was sich unterscheidet, ist nur, wer sich ausweist:
- in einem Bundle die Instanz über ihren Connector;
- in `mk` das Konto;
- lokal dieselbe API unter einer anderen Adresse.

## Hosts

**Ein Host ist ein Controller, keine aufgerufene Funktion.**
- Das Durable Object des Networks hält den Soll-Zustand und schiebt ihn per WebSocket an den Host: erst einen vollständigen Stand, dann Änderungen.
- Der Host gleicht seine Welt idempotent ab; nach einem Absturz macht er weiter, doppelte Durchläufe schaden nicht.
- Was er zurückschreibt (Beitritte anfordern, Zustand melden), geht per HTTP über den Worker, weil es auch das `Directory` betrifft und nur der Worker zwei Objekte aufruft.
- Löschen tut ein Host nur, was ein frischer Stand nicht mehr enthält oder wofür das Network 403/410 antwortet, nie nach einem Timeout.

**Unsere Hosts:**
- **Kubernetes (Cloud Games, v0).**
  - Ein Controller im Cluster minekube-prod, zuerst auf Staging. Er weist sich mit einem projizierten Service-Account-Token aus, wie Hub und Relays.
  - Pro Network ein Namespace mit `ResourceQuota`, `LimitRange` und einer NetworkPolicy ohne Eingang.
  - Pro Instanz ein StatefulSet mit 0 oder 1 Replika. Schlafen ist 0 Replikas, mit 60 s zum Speichern der Welt.
  - Pro Volume ein PVC `ReadWriteOncePod`, sodass zwei Pods für einen Namen ausgeschlossen sind.
  - Die Images sind per Digest gepinnt.
- **Cloudflare Containers (geplant, Ziel für `mk dev`).**
  - Ein Worker mit einem Durable Object samt Container pro Instanz; lokal führt `alchemy dev` die Container in Docker oder OrbStack aus.
  - Ziel: `mk dev` nutzt diesen Host standardmäßig, damit lokal genau wie in der Produktion läuft.
  - Offenes Risiko: Ein Spike misst gerade Persistenz der Welt, ausgehendes UDP für iroh, Speicher und Kaltstart; seine Ergebnisse können das Ziel einschränken oder verschieben.
- **Prozess (`mk daemon`).** Instanzen als Prozesse, Volumes als Ordner. Nur der Rückfall für Rechner ohne Docker. Er kommt trotzdem zuerst, weil er ohne Spike geht und den Ablauf von Anfang bis Ende in CI prüfbar macht.
- **Später:** Agones (warme Fleets für große Minispiele), Fly Machines (Suspend mit Speicher), Pterodactyl und Pelican.

**Jeder kann einen Host schreiben** mit `Host.make({ capabilities, reconcile, inventory, observe })` aus `@minekube/host`.
- Hoster müssen bei uns nicht mitmachen; sie brauchen nur eine API.
- Den Vertrag hat das Network mit dem Hoster, dessen Zugangsdaten liegen beim Host, nicht bei uns. Für die Minekube API ist ein Hoster dasselbe wie eigene Hardware: kein Marktplatz, keine Abrechnung, keine Verifizierung durch uns.
- Pterodactyl und Pelican betreiben die meisten Minecraft-Hoster. Dort gibt es Starten, Stoppen und Löschen, also genau `Running`, `Stopped` und Löschen; ein Open-Source-Host dafür macht hunderte Hoster nutzbar.

### Standard-Spec und Fähigkeiten des Hosts

*Entschieden am 8. Dezember.* Die Spec ist die Standard-Spec der API, und ein Host sagt, was er betreibt: `Spec` und `Capabilities` (Versionen je Plattform, Klassen) in `packages/platform/network/src/Instances.ts` sind der Vertrag. Ein Host-eigenes Schema für `run`, ein `minecraft/v1`-Umschlag um die Spec und ein stackseitiges `Host.make` (ein Vertrag, den jeder Host als Paket veröffentlicht, samt `@minekube/minekube-host`) entfallen; der Host sagt in `Capabilities` nur, was er kann, und die API prüft beim `ensure` dagegen, wie sie es mit `Unsupported` schon tut. Der Plan eines Stacks prüft einen Server gegen die Fähigkeiten des Hosts und die Freigabe des Netzwerks, bevor etwas deployt wird; die Hosts liest er mit `GET /v1/networks/:network/hosts`, den der Eigentümer, Admins und die Server des Netzwerks sehen dürfen, samt `capabilities` je Host.

- **JVM-Systemeigenschaften** sind ein allgemeines `properties`-Feld der Spec (höchstens 16, `mk instances ensure --property`), für jede Plattform (etwa Minestoms `entity-view-distance`); `minestom.accept-transfers` bleibt der eigene Standard des Hosts. Welche Eigenschaften ein Host zulässt, sagt er in seinen Fähigkeiten.
- **Was ein Server sonst braucht** (Plugins, Konfigurationsdateien, eine Welt zum Herunterladen, Ops) sind geplante Ressourcen des Stacks mit eigenen Schemas ([projects.md](projects.md#plattform-und-netzwerk-zwei-schichten)); ob ein Host sie erlaubt, ist seine Politik, und die API und der Host prüfen noch einmal. Ein Host für „ein Container, er gehört dir“ nimmt beliebige Images und Plugins, ein anderer nur Minekube-Spiele auf Paper mit begrenztem ausgehenden Verkehr.
- **Ein Panel als Host** (Pterodactyl, Pelican) setzt `Running`, `Stopped` und Löschen um und nimmt, was dessen API hergibt.

### Hosts gehören Konten

*Entschieden und gebaut am 8. Dezember (Schritt B).* Ein Host gehört einem Konto (`host#owner@account`, im `Accounts`-Objekt): Jeder gibt seinen eigenen Host für sein eigenes Network frei, ohne Admin (`mk hosts create`, höchstens 16 je Konto). Die IDs der alten Hosts bleiben, auch `system:serviceaccount:…`; `self` ist keine ID. Ein Host, den ein Operator der Installation anlegt (`PUT /v1/hosts/:host` als Admin ohne `owner`), hat keinen Eigentümer; ihn verwalten die Admins der API, und nur ein Admin übergibt ihn, indem er einen Eigentümer nennt. Ein Konto übernimmt nie einen Host ohne Eigentümer (403), auch keinen, den Networks schon vor den Konten freigaben, und ein `PUT` eines Admins ohne `owner` auf den Host eines anderen ist ein Konflikt (409). Wer einen Host anlegt, legt seinen Eigentümer fest; `Minekube.Host` schlägt fehl, wenn der Host einem anderen gehört.

Der Host weist sich mit einem eigenen Ed25519-Schlüssel aus; der private Teil verlässt ihn nie:

- **Anmelden:** Der Eigentümer fragt einen Einmal-Code (`mk hosts enroll`, `Minekube.Host`): `mkh_` und 32 Zufallsbytes, gespeichert nur als SHA-256, 15 Minuten gültig, einmal benutzbar, ein neuer ersetzt den alten. Der Host macht seinen Schlüssel und schickt Code, öffentlichen Schlüssel und einen Beweis, ein JWT, das der neue Schlüssel signiert und das an den Code gebunden ist (`POST /v1/hosts/:host/enroll`, ohne Token; Fehlversuche zählen je Adresse). Er behält den Schlüssel in einer Datei mit Modus 600 oder in einem Kubernetes-Secret.
- **Ausweisen:** Jede Anfrage und jeder Socket zeigt ein JWT, das der Schlüssel eben signiert hat (`kid`, `iss` und `sub` sind die Host-ID, `aud` der Ursprung der API, `iat` und `exp` Pflicht, höchstens 10 Minuten, der Host signiert 2). Die API liest den Schlüssel bei jeder Anfrage aus dem `Hosts`-Objekt, nie aus einem Cache: Ein entzogener Schlüssel wirkt sofort (`DELETE /v1/hosts/:host/key`), und die Sockets des Hosts schließen.
- **Wechseln:** `PUT /v1/hosts/self/key` mit dem alten Schlüssel und einem Beweis des neuen; der alte gilt sofort nicht mehr. Ein verlorener Schlüssel wird durch Entziehen und einen neuen Code ersetzt.

Löschen eines Hosts zieht erst den Schlüssel, nimmt dann jede Freigabe des Hosts (die Instanzen darauf stoppen), vergisst, was der Host hält, und schließt seine Sockets in jedem Network, das ihn nutzt; Volumes und Konfiguration auf dem Host löscht es nie. Die ID bleibt seinem Eigentümer: Networks, die ihn nutzten, nennen diesen Host, also bekommt kein anderer sie und erbt damit kein `uses` und keine Instanzen; der Eigentümer legt ihn wieder an. Ein Admin der API gibt die ID frei, indem er sie noch einmal löscht.

### Freigaben und Limits: Einwilligung von beiden Seiten

*Entschieden am 8. Dezember, gebaut mit Schritt B.* Zwei Primitive, die man nicht vermischt:

- **Rechte entscheiden, WER etwas darf.** Beziehungstupel, boolesch, ohne Daten (siehe [network.md](network.md#zugriff-und-rollen-minekubepermissions)). Limits stehen nie in Tupeln.
- **Eine Freigabe (Grant) ist DATEN:** das Angebot des Host-Eigentümers an ein Network mit seinen Limits: `maxRunning`, `maxMemoryMiB`, `maxVolumeMiB`, `maxInstances`, die erlaubten Wake-Modi, die Plattformen, Versionen und Klassen aus den Fähigkeiten des Hosts, und ein optionales `until`. Der Eigentümer des Hosts schreibt sie (`host#owner`; `mk hosts grant`, `Minekube.Grant`), und der Admin des Networks entscheidet, den Host zu nutzen (`network#uses@host`; `mk access add uses host:<id>`, `Minekube.Access` mit der Rolle `uses`). Eine Instanz läuft nur, wenn beides da ist. Schreibt der Eigentümer die Freigabe zuerst, bleibt sie angeboten (`pending`, höchstens 64 je Host, der Host sieht sie nicht), und sie gilt, sobald das Network `uses` gibt; ein Entzug wirkt immer sofort. „Grant“ bleibt der Name in der API, in `mk hosts grant` und in `Minekube.Grant`; der freie Anteil eines Hosts ist genau so eine Freigabe.

Gewünscht und wirksam sind getrennt:

- **Die Instanz behält ihre gewünschte Spec** (etwa `wake: "always"`) und ihren gewünschten Zustand. Die API berechnet den wirksamen Zustand aus der Freigabe und sagt in den Status-Bedingungen, warum er abweicht (`WakeLimited`, `OverQuota`, `NoGrant`, `GrantExpired`); `mk instances get` und `alchemy plan` zeigen sie. Der Host bekommt nur den wirksamen Zustand; eine gehaltene Instanz hat für ihn `Stopped`.
- **Schrumpft die Freigabe,** läuft nur so viel, wie die Summe der Freigaben des Hosts zulässt, nach `priority`. Fehlt sie (nie geschrieben, vom Network nicht genutzt, `until` vorbei oder entzogen), stoppen die Instanzen dieses Networks auf dem Host; Volumes und Konfiguration bleiben und werden nie gelöscht. Kommt sie zurück, gilt der gewünschte Zustand von selbst wieder, ohne neues Deployment. Ein Entzug stoppt geordnet: Solange der Host Instanzen des Networks hat, bleibt sein Socket offen und er hört jede als `Stopped`, wie bei jedem Stopp, auch nach einem neuen Verbindungsaufbau; erst wenn keine mehr da ist, schließt das Network seinen Socket, und der Host räumt auf, wie er es bei einem verschwundenen Network immer tat.
- **Ein Host kann immer entziehen;** laufende Instanzen eines Networks blockieren das nie.
- **Reihenfolge, wenn ein Kontingent schrumpft** (`maxRunning` von 3 auf 1): Jede Instanz hat eine optionale ganze Zahl `priority`, die ihr Network setzt (Standard 0). Höhere bleibt, bei Gleichstand die älteste Instanz (`mk instances ensure --priority`, `mk instances priority`). Von den gewünschten Instanzen laufen die ersten, die ganz in `maxRunning` und `maxMemoryMiB` passen; die übrigen warten mit `OverQuota`.
- **`until`** begrenzt eine Freigabe in der Zeit (immer an bis Freitag; `mk hosts grant --until`): Die API setzt einen Alarm auf die nächste Frist und hält die Instanzen mit `GrantExpired`.

Dasselbe Muster gilt für jedes Limit: keine eingebaute Politik, kein Datenverlust, Entzug immer möglich.

### Eigener Server oder Cluster über Akua

*Entschieden am 8. Dezember, geplant.* Der Weg zu einem eigenen Server oder Cluster ist das eigene Konto des Nutzers bei [Akua](https://docs.akua.dev), und er bezahlt Akua direkt. Minekube baut keine eigene Abrechnung, keinen Proxy der Akua-API und hält keine Akua-Zugangsdaten. Ohne Konto auszuprobieren heißt Minekubes eigener Cloud-Games-Host mit seiner freien Freigabe (eine Freigabe wie jede). Ein eigenes Akua-Konto ist optional und für jeden, der Kontrolle will, empfohlen.

- **Akuas Wege, im Stack deklariert,** mit Akuas eigenem Alchemy-Provider, den Akua aus seinem veröffentlichten OpenAPI-Dokument erzeugt, wie seine CLI und sein SDK (nichts davon schreiben wir in diesem Repository): `Akua.Cluster` (ein gehosteter Cluster), `Akua.NodePool`, `Akua.JoinToken` (der eigene Linux-Server tritt bei), `Akua.Install`, `Akua.Upstream` (private Images, über Akua gezogen) und `Akua.Package` (KCL aus einem Verzeichnis, veröffentlicht, wenn es sich ändert). Nie eine rohe VM mit einem von Hand installierten Kubernetes. Unsere Stacks nutzen ihn, sobald Akua ihn liefert. Der Cloud-Games-Host kommt dann als Akua-Paket neben `@minekube/host-kubernetes`; unsere eigene Produktion zieht später genauso um.
- **Ohne statische Tokens, wo Akua es erlaubt.** Der Provider nutzt die eigene Akua-CLI-Sitzung des Nutzers auf seinem Rechner. In CI braucht er ein Akua-API-Token, bis es ohne geht; ob CI darauf wartet, ist offen. Ein Host braucht keinen Issuer des Clusters, er weist sich mit seinem Schlüssel aus.
- **Ein Cluster zum Testen:** `const cluster = yield* Akua.Cluster(...)`, dann `KubernetesHost({ kubeconfig: cluster.kubeconfig })`, dann die Networks; ein Hoster nutzt denselben Provider für seine Flotte.

**Kapazität gehört nicht in Spielcode.**
- Welcher Host ein Network bedient, ist eine Freigabe des Networks.
- Eine Spec nennt höchstens eine `class`, die der Host definiert (wie eine StorageClass).
- Einen Ausweg für Host-spezifisches gibt es in der Spec nicht: Ein durchgereichter Pod-Spec könnte gVisor umgehen und bindet Spielcode an einen Host.

**Viele Networks, ein Host.**
- In v0 hält der Host eine Verbindung zu jedem Network, das ihn freigab; die Freigaben sind die Allowlist, also Dutzende.
- Bei 10 000 Networks wären das 10 000 Verbindungen; ein Neustart des Hosts verzögerte das Wecken um bis zu etwa 100 s.
- Vor dem öffentlichen Start verbindet sich der Host deshalb nur zu Networks mit laufenden Instanzen und wird für ein schlafendes über ein eigenes Objekt pro Host angestoßen. Das kostet etwa 200 ms bei einem Kaltstart von 5 bis 30 s.

## Sicherheit und Isolation

- **Ein Network ist die Vertrauensgrenze.** Der Code eines Networks erreicht im Prozess alles; Prozesse werden deshalb nie zwischen Networks geteilt, auch kein warmer Server.
- **Gehostet läuft jede Instanz ohne öffentlichen Port;** Spieler kommen über Relay und iroh.
- **v0 läuft nur für Networks, die ein Admin freigibt:** unsere und Tester. Seit dem 7. Dezember läuft jeder Server in gVisor (`runsc`, RuntimeClass `gvisor`), auf den geteilten Knoten. Die Härtung gilt zusätzlich:
  - kein Root, Dateisystem nur lesbar, keine Capabilities, seccomp `RuntimeDefault`;
  - kein Service-Account-Token;
  - eine NetworkPolicy, die Cluster-, private und Metadaten-Adressen sperrt;
  - eine Admission Policy gegen privilegierte Pods und `hostPath`.
- **Der öffentliche Start setzt voraus:** einen eigenen, getainteten Knoten-Pool für gVisor, ausgehenden Verkehr nur über eine Schranke mit Limits, und Quoten für CPU und Speicher.
- **Schlüssel und Beitritts-Tokens entstehen erst nach dem Start,** nie in einem Image oder Snapshot. Ein Host kann nur Namen bedienen, die ihm zugewiesen sind, in Networks, die ihn freigaben; innerhalb davon vertraut man ihm, weil er den Prozess ausführt.
- **Die Wahrheit über eine Instanz kommt aus Mitgliedschaft und Kontrollkanal,** nicht aus der Meldung des Hosts. Meldet ein Host `Stopped`, während der Kanal der Instanz offen ist, ist das sichtbar.

## Was wir nicht wissen und wie wir es herausfinden

Zur Korrektur früherer Schätzungen:
- Ein Prozess mit JVM, Minestom und GraalJS braucht eher 250 bis 500 MB, nicht 30 bis 60.
- Geteilter Speicher über Snapshots bringt wegen des Garbage Collectors eher 30 bis 50 % als fast alles.
- Ein Restore in einer Sekunde ist für eine JVM unbewiesen.
- Die meisten Kosten spart Scale-to-zero, und das geht mit einfachen Containern; Snapshots helfen bei Startzeit und schlafenden Welten.

Messen:
1. **Auf dem Cluster:** Kaltstart bis zum ersten Join für Paper und Minestom, mit und ohne Welt auf dem Volume, RAM mit 0, 10 und 50 Bots. Daraus folgen die Standards für `startWithin` und die Frist im Relay.
2. **Cloudflare Containers:** der laufende Spike (Persistenz, UDP, Speicher, Kaltstart).
3. **Snapshots ohne eigene Hardware:** Fly Machines haben Firecracker mit Suspend; damit messen, wie schnell eine JVM zurückkommt, ob die Welt bleibt und wie sich iroh danach verhält.
4. **Erst wenn das überzeugt:** Bare Metal mit KVM, MicroVMs und geteilter Speicher.

## Gelernt von

- **Cloudflare Containers:** Ein Durable Object ist die Steuerung eines Containers; derselbe Name ist dieselbe Instanz (`getByName`), Ansprechen weckt sie. Die Container-Klasse steht im Code. Daher unsere Arten als Code und das Wecken beim Join. Selbst hosten lässt sich nur workerd; Container laufen lokal über Docker.
- **Agones** (Apache 2.0, CNCF, v1.62):
  - warme Fleets und schnelle Allocation für Sessions; `portPolicy: None` passt zu Servern ohne Eingang;
  - Zustände mit Heartbeat;
  - Allocation ist ein Vergleichen-und-Setzen auf Labels, bei uns `list` und `set` mit `ifRevision` als Code;
  - nur Kubernetes, kein Warten beim Join, kein Suspend, keine persistenten Welten in Fleets, viel Betrieb. Später ein Host, wenn Cloud Games große Fleets für Minispiele hat.
- **Agent Substrate** (Apache 2.0, CNCF, 1.0): Akteure auf einem Pool, Suspend und Resume, Umzug, Placement per Labels, ein Gateway hält Verbindungen.
  - Für ruhende Agenten gebaut: nur HTTP hinein, kein UDP hinaus, kein geteilter Speicher, schwer zu betreiben.
  - Übernommen:
    - Snapshot-Stufen mit Rückfall auf Kaltstart;
    - ein Basis-Snapshot pro Runtime-Version;
    - lokale plus dauerhafte Snapshots;
    - synchrones Suspend beim Leeren eines Knotens;
    - den Zufallsgenerator nach einem Restore neu säen;
    - Suspend entscheidet der Aufrufer.
- **Kubernetes-Controller:** Soll-Zustand und Abgleich statt Befehlen, Generationen, `resourceVersion` für Vergleichen-und-Setzen, Klassen statt Durchreichen.
- **Pumpkin in workerd:** der dichteste Weg für später, über seine WIT-Plugin-API, sobald deren Version 0.2 stabil ist (der Server ist GPLv3).

## Minestom ist eine Plattform

[Minestom](https://github.com/minestom/Minestom) (Apache 2.0) ist ein Server ohne Vanilla, startet in unter einer Sekunde und passt zu Minispielen. Für uns ist es eine Plattform wie Paper und Velocity:
- `platform: "minestom"`, mit `@minekube/minestom` und `@minekube/minestom-types` aus der JAR;
- die echte API, eine Runtime auf `runtime-core`;
- ein eigenes Image pro Version für die Hosts.

Welten sind Minestoms eigene `Instance`s, gesteuert vom Code des Spiels; wie viele ein Spiel anlegt, entscheidet das Spiel. Eine SMP läuft eher auf Paper; das Volume funktioniert für beide.

## Reihenfolge

Minestom als Plattform ist erledigt (6. Dezember): Runtime, Typen, `mk server`, `mk dev`, Image. Offen: Minecraft 26.3 (Minestom spricht noch 26.2) und `mk deploy` mit Minestom Ende zu Ende.

Jeder Schritt ist einzeln mergebar und getestet.
- **[2D]:** neue Methoden der Durable Objects, also zwei Deploys.
- **[R]:** Identität, Relay oder Produktions-Infrastruktur, mit unabhängigem Review.

1. **Unabhängig voneinander:**
   - Schemas der API und die reinen Regeln (Platz, Absicherung, Phasen) mit Tests, die Beitritte verschränkt und an jeder Stelle abbrechen lassen [R];
   - das Halten im Relay [R];
   - Connector und Runtime: Hashes der Bundles melden, `Self` mit Input, signierter Proxy für Bundles [R];
   - Images pro Plattform und Version.
2. **Darauf:**
   - das Durable Object des Networks und der Worker, mit Wecken über die Route und Verbindung zum Host [2D] [R];
   - der Beitritt mit `mke_` [2D] [R];
   - SDK und CLI: `Instances`, `mk instances`, im Stack `Minekube.Instance`.
3. **Dann:**
   - `@minekube/host` mit dem Prozess-Host und dem ganzen Ablauf von Anfang bis Ende lokal;
   - der Kubernetes-Host auf Staging [R], parallel `sleepWhenEmpty` und die Vorlage von `mk init`;
   - messen, dann Produktion für freigegebene Networks.
4. **Bevor Runden öffnen:** Aufräumen alter Grabsteine und Aufteilen des `Directory` [2D] [R]; die Schlüssel aus Runden räumt schon auf, was der Host meldet (`observe`): Meldet er eine Generation weg, vergessen Network und `Directory` ihre Schlüssel.
   - Jeder Rundenstart kostet etwa vier Aufrufe des einen globalen `Directory`.
   - Die Regel: Ist eine Generation beim Host weg, vergessen Network und `Directory` den Schlüssel, der nur mit dem Token dieser Generation beitrat und kein Volume hatte.
5. **Vor dem öffentlichen Start [R]:**
   - eigener Knoten-Pool für gVisor, Grenzen für ausgehenden Verkehr;
   - Verbindungen zu Hosts nur bei Bedarf;
   - der Wartesaal in der Konfigurationsphase;
   - Hosts, die einem Konto gehören (mit eigenem Schlüssel statt der Rolle `host`) [gebaut am 8. Dezember];
   - Volumes löschen per API.
6. **Nach dem Spike:** der Host für Cloudflare Containers, dann `mk dev` standardmäßig darauf, der Prozess-Host nur ohne Docker.

## Offen

- Was der Spike zu Cloudflare Containers findet:
  - Persistenz, UDP, Speicher, Kaltstart, und damit, ob `mk dev` ihn wie geplant nutzt;
  - wie dieser Host den Soll-Zustand bekommt: ein Durable Object als WebSocket-Client schläft nicht, also vielleicht per HTTP-Push.
- Volumes zwischen Hosts umziehen (Export nach R2).
- Snapshots mit Speicher (CRaC, MicroVMs) als Fähigkeit eines Hosts.
- Ein Worker als Mitglied eines Networks ([backends.md](backends.md)) für Cron und externe Matchmaker.
- Eine Freigabe, die einschränkt, welche Mitglieder `ensure` aufrufen dürfen.
- Den Input in der API gegen ein JSON Schema der Art prüfen, für Hilfe in `mk instances ensure`.
- Der Hub auf Cloud Games, nach dem Start. Heute ist nur sein Spiel ein Network wie jedes andere (`mk deploy`); seinen Server legt `infra/src/Hub.ts` als eigenes Deployment an, ohne gVisor und Kontingent. Damit er als feste Instanz im Stack des Hubs (`apps/networks/hub/alchemy.run.ts`) läuft, fehlen, jeweils allgemein:
  - die Rolle Login-Server für ein Network, die ein Admin vergibt und mit der seine Instanzen sich mit ihrem Schlüssel ausweisen, statt dem Service-Account des Deployments [R];
  - `wake: "always"`: eine Instanz, die immer läuft und nach einem Absturz neu startet, soweit der Grant es erlaubt;
  - ein Grant eines Admins für `play`, in Alchemy deklariert, den das Abschalten ungenutzter freier Networks nie trifft;
  - `properties` in der Spec der Instanz (der Hub braucht `entity-view-distance=8` für Minestom).
  - Dann Staging, dann Produktion, und `Hub.ts` schrumpft auf den Grant. Zu messen: der erste Render unter gVisor (etwa 25 s statt 9 s auf 2 CPUs) und der Speicher auf dem Knoten.
