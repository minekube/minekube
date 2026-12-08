# Projekte: bauen, entwickeln, ausrollen, aktualisieren

Wie ein Minekube-Projekt beschreibt, was es baut und wohin es geht, wie es lokal läuft, wie Updates kontrolliert auf Server kommen und wie sich die Plattform selbst aktualisiert. Vorbild ist Cloudflare Workers: Ein Projekt ist ein [Alchemy](https://alchemy.run)-Stack, wie dort der Worker, `mk` ist die freundliche, dünne Schicht darüber (wie Wrangler), und Versionen und Deployments heißen wie dort. Viele Begriffe passen eins zu eins; wo Minekube anders ist, steht es dabei.

Stand 8. Dezember 2026: gebaut sind der Stack als Konfiguration eines Projekts (`alchemy.run.ts` mit `@minekube/alchemy`, geschrieben von `mk init` und `mk add`), die Ressourcen `Network`, `Rule`, `Instance` (mit `Paper.spec` und `Minestom.spec`), `Route`, `Grant`, `Deployment` (mit `Version` und `Rollout`) und die Bundle-Klassen `Minekube.Paper.Bundle`, `Minestom.Bundle` und `Velocity.Bundle`, die Bindings `ServerToken`, `TrustServers` und `LoginServer`, Routen (`Minekube.Route`, `mk route`, `PUT /v1/networks/:network/routes/:hostname`), `mk dev` als `alchemy dev` mit der TUI als Ansicht, `mk deploy`, `mk plan` und `mk destroy` auf derselben Grundlage, `mk versions list|deploy`, `mk deployments list`, `mk rollback` und `mk undeploy` als Ansichten der API, Bundles in R2, Zuweisungen im Durable Object des Netzwerks, Auslieferung über den Connector und das Laden von Bundles außerhalb des Main-Threads. Das Vite-Plugin `@minekube/vite`, `vite.config.ts` als Konfiguration, `mk build` und die Ziele (`targets`) gibt es nicht mehr: Minekube ist nicht gestartet, die neue Form ersetzt die alte ganz. Alles andere hier ist geplant und steht als „geplant“ oder „entschieden am 8. Dezember“ da; die [Reihenfolge](#reihenfolge) steht am Ende.

## Der Stack ist die Konfiguration

Ein Projekt sagt in seinem Stack, `alchemy.run.ts`, was es baut und wohin es geht. Nichts wird nach Konvention gefunden. Die Grundentscheidungen:

- **Alchemy ist die Konfigurationsfläche, die Minekube API bleibt die Wahrheit.** Jede Ressource ruft nur die API unter einer beliebigen URL auf (`MINEKUBE_API`, sonst `mk api` auf diesem Rechner), je ein oder zwei Aufrufe; `read` fragt die API. Was nur der Provider könnte, gibt es nicht. So laufen derselbe Stack gegen die lokale API und gegen Minekubes, und ein Skript, `mk` und ein Stack können dasselbe.
- **Stack und Code teilen ein Modell: die Requests der API** (gebaut am 8. Dezember). Ein Server im Stack ist `Minekube.Instance(name, { network, spec, labels?, wake?, initially? })`: Die Id der Ressource ist der Name der Instanz als DNS-Label (`WorldData` wird `world-data`), und die Props sind genau der `ensure`-Request aus `@minekube/network`, derselbe Typ, den `instances.ensure(...)` zur Laufzeit nimmt und `mk instances` sendet. Der Stack ist nur der deklarative Besitzer (planen, vergleichen, `set`, löschen, wenn es wegfällt); was Code selbst startet, gehört dem Code. „Server“ und „Instanz“ meinten dasselbe; `Minekube.Server` gibt es nicht mehr. Eine zweite Abstraktion neben den Requests gibt es nicht.
- **Alchemy treibt Vite.** Ein Bundle baut Vite, ohne dass das Projekt eine `vite.config.ts` braucht; sie ist nur für Vite-Plugins des Projekts selbst, und optional.
- **`mk` umhüllt, es gabelt nie.** Es führt Alchemy aus dem Projekt aus (nie ein eigenes, weil zwei Kopien von Effect keine Werte teilen) und fügt hinzu, was nur `mk` hat. Wer will, ruft `alchemy` selbst auf: derselbe Stack, derselbe Zustand.

```ts
export default Alchemy.Stack("mein-spiel", { providers: Minekube.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const network = yield* Minekube.Network("Network", { name: "mein-netz" });
    // der Server als Request der API, die Plattform aus ihrem Paket; die Id ist sein Name
    const lobby = yield* Minekube.Instance("lobby", { network, spec: Paper.spec({ memoryMiB: 1024 }) });
    yield* Minekube.Route("Entry", { network, hostname: "@", to: lobby });
    yield* Minekube.Deployment("Game", { bundles: [yield* Game], network, on: [lobby] });
  }));
```

| Ressource | Was | Stand |
|---|---|---|
| `Minekube.Network` | Ein Netzwerk, Besitzer ist das Konto des Stacks; ein anderer Name ersetzt. Löschen lässt es stehen, bis die API es löschen kann | gebaut |
| `Minekube.Access`, `Minekube.Oidc` | Wer welche Rolle auf einem Netzwerk (oder der API) hat, und welche Tokens eines OIDC-Issuers eine Rolle halten (`Minekube.player`, `Minekube.serversOf`); ersetzt `Minekube.Rule`, siehe [network.md](network.md#zugriff-und-rollen-minekubepermissions) | gebaut |
| `Minekube.Instance` | Ein Server des Netzwerks als `ensure`-Request; ein neuer `spec` ist eine neue Generation | gebaut (`Paper.spec`, `Minestom.spec`; Volumes gehören zur Spec; keine Arten, keine `kind`-Hilfen) |
| `Minekube.Grant` | Was ein Host für ein Netzwerk höchstens betreibt, bis `until`; das Angebot des Eigentümers des Hosts, das Netzwerk sagt mit der Rolle `uses` (`Minekube.Access`, `Minekube.host(id)`), dass es den Host nutzt | gebaut, Schritt B vom 8. Dezember |
| `Minekube.Paper.Bundle`, `Minestom.Bundle`, `Velocity.Bundle` | Ein Bundle, im eigenen Modul erklärt | gebaut |
| `Minekube.Deployment` | Welche Bundles auf welchen Servern laufen: im Deploy eine `Version` und ein `Rollout`, in `alchemy dev` ein Watch | gebaut |
| `Minekube.Route` | Hostname zu Instanz oder Selektor, der Eingang ist die Route des Hostnamens `@` | gebaut am 8. Dezember, siehe [Routen](#routen-hostnamen-und-eigene-domains) |
| `Minekube.Access`, `Oidc` | Wer welche Rolle im Netzwerk hat, CI ohne statische Tokens | geplant, siehe [network.md](network.md#zugriff-und-rollen-minekubepermissions) |
| `Minekube.Host` | Ein Host, der einem Konto gehört, mit einem Schlüssel und einem Code für die erste Anmeldung | gebaut am 8. Dezember, siehe [cloud-games.md](cloud-games.md#hosts-gehören-konten) |
| `Minekube.ServerToken`, `TrustServers`, `LoginServer` | Bindings: die Tokens eines Servers für einen Worker, das Vertrauen eines Workers in die Server eines Netzwerks, die API als Login-Server | gebaut |

Was wohin gehört:

| Wo | Was |
|---|---|
| Projekt (`alchemy.run.ts`) | Netzwerke, Server, Bundles, Deployments, Routen, Zugriff, Hosts |
| Server (`connector.json`) | Labels, Schlüssel, Beitritt |
| Netzwerk (`mk network`, `mk access`, `mk oidc`) | Besitzer, Rollen (Admins, Deployer, Allocator, Join), OIDC-Regeln, Einladungen |

Der Server sagt, was er ist (`channel=canary`); das Projekt sagt, welche Server es ansteuert.

### Ein Bundle erklärt sich selbst

*Gebaut.* Das Modul erklärt sein Bundle als Klasse, mit `main: import.meta.url` und dem Programm, das auf dem Server läuft, wie ein Effect-nativer Worker sich erklärt; der Stack liefert die Klasse nur:

```ts
// src/game.ts
export default class Game extends Minekube.Paper.Bundle<Game>()("game", { main: import.meta.url }, program) {}

// alchemy.run.ts
yield* Minekube.Deployment("Game", { bundles: [yield* Game], network, on: [lobby] });
```

- Wer die Klasse holt (`yield* Game`), bekommt `{ name, platform, main, sdk }`; `sdk` ist die Version von `@minekube/paper`, die das Projekt installiert hat. Die Bundle-Ressource schreibt den Einstieg, den die Runtime lädt (`.minekube/alchemy/<name>.entry.ts`), und baut ihn mit Vite; ein Plugin ersetzt `@minekube/alchemy` im Bundle durch `OnServer.ts` (nur Typen und ein Halter für das Programm), sodass nichts von Alchemy oder dem Stack im Bundle landet.
- **Ein Bundle kennt seinen Ort nicht.** Bundles werden geteilt, auf Staging und dann Produktion oder auf gewählte Server ausgerollt: Ein Bundle nennt kein Netzwerk, keine Server, keine konkrete Ressource. Es ist Code plus das, was es braucht, als Effect-Anforderungen (`yield* Backend`), und sein Typ trägt sie. Wer es zusammensetzt, liefert sie als Layer in einem eigenen Modul; wo es läuft, sagt der Stack mit `network` und `on`, je Stage. Befördern ist dieselbe Version (derselbe Hash) in einem anderen Deployment. Ein Bundle, dessen Anforderungen niemand liefert, übersetzt nicht.
- **Typen folgen den Schichten.** Eine Bundle-Klasse gilt für eine Plattform: Ein Paper-Bundle geht nicht auf einen Minestom-Server, `Deployment` übersetzt nicht (`@ts-expect-error` in `packages/sdk/alchemy/test/Host.test.ts`).
- **Mehrere Spiele auf einem Server** sind mehrere Deployments: Ein Server läuft die Bundles jedes Deployments, das ihn wählt, das neueste je Bundle-Name. `on: [lobby]` ist der Selektor `minekube.com/instance in (lobby)`, `on: "*"` oder ein Label-Selektor geht wie bisher.
- **Der Plan liest sich wie die Schichten:** Eine Code-Änderung ist `Game/Version update` und `Game/Rollout update`, der Server bleibt `noop`.
- **Offen:** Das Modul läuft auch im Stack (unter Bun) und darf die JVM nicht auf Top-Level berühren; ein Bundle sucht seine `Java.type` beim Start des Programms, was die Lint-Regel `minekube/java-type` meldet (an diesen Zeilen mit Grund abgeschaltet). Entweder lernt die Regel, dass das Programm einer Bundle-Klasse der Ort ist, oder `Java.type` bekommt im SDK eine lazy Form.

### Bindings: das Bundle erreicht, was der Stack deklariert

*Gebaut für `ServerToken`, `TrustServers` und `LoginServer`.* Wie bei `yield* Cloudflare.R2.ReadWriteBucket(...)` im Worker ist jedes `yield*` einer Ressource im Programm ein Binding: Beim Plan sagt es dem Provider, was das Bundle braucht, auf dem Server gibt es einen typisierten Client. Ein Binding ist ein Vertrag (`ServerToken`, `LoginServer`) mit einem Layer, der ihn beantwortet (`ServerTokenInstance`, `LoginServerToken`); beim Plan trägt der Layer in die Umgebung des Bundles ein, womit es ausgeliefert wird (die URL eines Workers, die API), und auf dem Server liest er sie mit `Config` und fragt den Connector. Es läuft nichts auf der JVM, was nicht schon da ist.

- **`ServerToken(worker)`** gibt die URL des Workers aus dem Stack und die Tokens dieses Servers dafür: mit dem Instanzschlüssel signiert (den hält der Connector, das Bundle hält kein Secret), die URL des Workers als Audience, 5 Minuten gültig.
- **`TrustServers(network)`** im Worker prüft diese Tokens gegen die Schlüssel des Netzwerks (`<api>/n/<netzwerk>/jwks`). Der Worker vertraut nur, was sein Stack ihm gibt, nie dem, was eine Anfrage oder ein Token sagt; welche Aktion ein Server darf, entscheidet seine Instanz-ID, nicht seine Labels. Die Vertrauensregel und die Rolle des Login-Servers werden Rollen in `Minekube.Access`.
- **`LoginServer`** gibt dem Bundle die API als Login-Server des Netzwerks (Login-Codes und die Netzwerke eines Spielers).
- **Geplant:** `Minekube.Rpc(worker)` als typisierter RPC-Client mit der URL des Workers als Audience (`FRIENDS_BACKEND` und der localhost-Standard entfallen), `Minekube.Network.bind(network)` für Name und Issuer und Secrets als `Redacted` über ein Binding. Dann kann auch das Spiel selbst im Modul wohnen, und der Stack liefert nur die Klasse.

Eine Besonderheit: Die URL eines Workers ist erst bekannt, wenn er existiert. Mit `Worker.URL` löst Alchemy sie auf, sobald er da ist; für Werte, die sich selbst enthalten, braucht es eine Domain im Stack (`Cloudflare.Domain`) oder einen zweiten Deploy.

### Plattform-Versionen

Ein Projekt nennt die Version jeder Plattform, auf der seine Bundles laufen, wie `compatibility_date` bei Cloudflare. Das Format ist das von PaperMC (Paper nennt die Minecraft-Version, Velocity seine eigene), Minestom nimmt sein Release von Maven Central, das keine Builds hat; bei Paper und Velocity pinnt `build: 273` einen Build, sonst gilt der neueste stabile, und der Build steht getrennt, weil Versionen wie `26.3-rc-3` einen Bindestrich tragen.

- **Gebaut:** Die Plattform ist eine Ressource im Stack (`Minekube.Paper("Paper", { version: "26.3" })`, `Minestom`, `Velocity`), die den Build über PaperMCs Fill-API auflöst; ein neuer Build ist ein Update, und alle Bundles dafür bauen neu.
- **Gebaut am 8. Dezember:** Plattform und Version kommen aus dem Paket der Plattform. `Paper.spec({ memoryMiB, volumes?, properties?, class?, version? })` und `Minestom.spec(...)` geben ein typisiertes `Spec<"paper">`: die Plattform aus dem Paket, Paper oder Minestom und die Minekube-Runtime aus dem Minekube-Release, das dieses Paket ist (`package.json` und Lockfile sind die eine Angabe; `mk upgrade` bewegt sie). `version` pinnt nur eine andere Plattform-Version, die das Release unterstützt. Kein `platform: "paper"` als String, keine `Runtime`-Ressource mit `latest`.
- **Pro Plattform, nicht pro Bundle.** Alle Paper-Bundles eines Projekts teilen `types/paper`, den einen Dev-Server und die Server, auf die eine Version geht. Eine Version pro Bundle ließe zwei Bundles über denselben Server uneins sein.
- **Typen ohne Server.** `mk types` (und `mk dev` vorher, `mk init` beim Anlegen) liest die Plattformen, die der Stack nennt, ohne ihn auszuführen, und holt den Build über PaperMCs Fill-API in `<home>/cache/<plattform>`, geprüft per SHA-256; der Hash liegt als `<jar>.sha256` daneben und wird bei jeder Nutzung wieder geprüft, und jeder Download schreibt in eine eigene Teildatei, damit zwei `mk` gleichzeitig sich nicht stören. Bei Paper lädt Paperclip mit `-Dpaperclip.patchonly=true` Mojangs Server und die Bibliotheken wie beim Serverstart, in einem eigenen Ordner, der erst nach Exit-Code 0 an seinen Platz umbenannt wird; das gepatchte Server-JAR kommt zuerst in den Klassenpfad, weil Paper Brigadier patcht. Der Generator ist derselbe wie in den Runtimes (`PlatformTypes.main` in `minekube-typegen.jar`, mit derselben Auswahl an JARs und Paketen), einmal pro Build nach `<home>/types/<plattform>/<version>-<build>`, von dort ins Projekt kopiert, mit `minekube-platform.json` daneben. Für denselben Build sind die Typen Byte für Byte die, die der Server beim Start schreibt. Eine Version, die kein String-Literal ist, lässt sich ohne Ausführen des Stacks nicht lesen; `mk types` sagt dann, wo sie stehen soll.
- **Dev-Server.** `mk server` im Projektordner startet die Version des Projekts und merkt sie sich in `minekube-platform.json`; `mk dev` warnt, wenn der Dev-Server zuletzt eine andere lief.
- **Build und API.** `minekube.json` speichert pro Bundle die Version, die API speichert sie an der Revision. Die Revisions-ID nimmt die Version nur auf, wenn sie gesetzt ist, damit alte IDs bleiben.
- **Deploy warnt, statt abzulehnen.** `mk deploy`, `mk versions deploy` und `mk rollback` listen die Server des Ziels, deren Label `minekube.com/version` von der Version eines Bundles ihrer Plattform abweicht, und deployen trotzdem. `mk versions deploy` und `mk rollback` lesen die Version dafür mit ihrer ID (`GET /v1/revisions/:revision`), egal wie alt sie ist: Paper entfernt selten API, und ein Netzwerk, das Server nacheinander aktualisiert, hat eine Weile zwei Versionen. `--strict-versions` an diesen beiden lehnt ab. Der Connector installiert ein Bundle für eine andere Version mit einer Warnung im Log; für ihn ist die Version ein einfacher String, damit ein Muster, das die API später erlaubt, nie die Liste der Bundles unlesbar macht.
- **Die Runtime und ihr Vertrag** stehen in [runtime.md](runtime.md#version-der-runtime-und-der-sdks).
- **Typen anderer Plugins** (Opt-in, gebaut für `mk types` am 6. Dezember): Maven-Artefakte (`net.luckperms:api:5.5`, oder `{ maven, repository }`) neben der Version. `mk types` lädt das API-JAR von Maven (Central, sonst das genannte Repository), geprüft mit der stärksten Prüfsumme, die das Repository veröffentlicht (`.sha512`, `.sha256`, `.sha1`), und der Generator nimmt alle Klassen davon mit `--plugin` zu denen der Plattform. Maven statt des Plugin-JARs (Modrinth, Hangar): Ein Plugin-JAR bringt Implementierung und geshadete Bibliotheken mit, oft als JAR im JAR (LuckPerms); das API-Artefakt ist, wogegen Java-Plugins kompilieren. Zur Laufzeit sieht ein Bundle die Klassen anderer Plugins über den Classloader des Minekube-Plugins (auf einem Paper-1.21.11-Server mit LuckPerms 5.5.71 geprüft). Die Typen liegen dann in `<home>/types/<plattform>/<version>-<build>-<hash>`. **Geplant:** Diese Angabe im Stack (`plugins`), bewusst nach dem Alchemy-Umbau.
- **Offen:** Client-Bundles haben keine Version (der Client läuft mit der Minecraft-Version von `mk client`).

## Ein Kern für Stack und CLI

Der Stack und `mk` teilen sich Module von `@minekube/alchemy`, jedes ein eigener Export und frei von Alchemy: `DevSlot` (jede lokale Adresse und jeder Ordner, verschoben durch `MINEKUBE_DEV_SLOT`), `Vite` (ein Bundle bauen, ohne eine `vite.config.ts` zu lesen: ein Builder je Bundle, ein IIFE für GraalJS, ein virtueller Einstieg mit den Preludes der Plattform zuerst; `buildBundles`, `bundle`, `watch`, `develop`), `Manifest` (`minekube.json`, die Bundles eines Builds mit SHA-256, geprüft gegen die Dateien zurückgelesen), `PlatformRelease` (die Version, für die ein Projekt baut, mit Plugin-APIs) und `ReleasedApi` (die API, für die ein Release gebaut wurde).

- **Vite 8 mit Rolldown** baut die Bundles (seit dem 6. Dezember, vorher `Bun.build`): IIFE-Bundles für GraalJS, jedes Bundle in einer eigenen Umgebung der Environment API, weil Rolldown IIFE nur für einen Einstieg schreibt. Der Einstieg ist ein virtuelles Modul: Prelude der Plattform, dann der Default-Export des Einstiegs als `globalThis.minekubeBundle`. Der Launcher wird so 670 kB groß statt 769 kB mit `Bun.build` (Vite lässt die JSDoc-Kommentare der Quellen weg und nimmt die `production`-Exporte), in rund 60 ms. `mk dev` nimmt die `development`-Exporte, nach dem Modus von Vite statt nach `NODE_ENV`. Die e2e-Tests der Runtimes laufen auf echten Bundles und sichern, dass GraalJS die Ausgabe genauso ausführt.
- **`mk` lädt Alchemy aus dem Projekt**, so läuft immer die Kopie von Effect, die auch der Stack nutzt; die CLI bündelt weder Alchemy noch Vite.
- **Bun bleibt** Runtime, Paketmanager und Testläufer.
- **Später Vite+:** Lint und Tests aus einer Datei, sobald `vp lint` die `effecttsgo`-Regeln lädt. Die Lint-Konfiguration bleibt bis dahin die eine `.oxlintrc.json`, die `mk init` jedem Projekt mitgibt.

## Lokal entwickeln

*Gebaut.* **`mk dev` ist `alchemy dev`** auf dem Stack des Projekts, mit dem, was ein Stack auf diesem Rechner braucht: Die lokale API, das Relay und der Prozess-Host laufen, solange `mk dev` läuft, und die API gibt jedem Netzwerk, das ein Stack in ihr deklariert, ihren eigenen Host frei, wie es der Standard-Host der Produktion täte. Dann baut, lädt und deployt das Alchemy des Projekts jedes Speichern des Spiels auf die Server, die der Stack nennt, und die der Host betreibt. Die Runtime tauscht das Bundle im laufenden Server; Spieler bleiben verbunden. Ein Build dauert beim Launcher rund 50 ms, das Speichern bis zur neuen Version rund 30 ms danach; ein Fehler im Build lässt den letzten guten Stand auf dem Server.

- **Dev ist ein Modus, kein Ort.** In `alchemy dev` erklärt `Deployment` statt `Version` und `Rollout` eine Ressource, die Vites Watch fährt und jeden Build, der klappte, als Version ins Netzwerk gibt. Weil sie dieselbe API aufruft, ist die Schleife dieselbe gegen einen lokalen und einen entfernten Stage: gegen Minekubes API lädt derselbe Befehl in ein Staging-Netzwerk. Lokal ist Standard, entfernt ist Opt-in über die API-URL.
- **Stages sind Namen,** wie Alchemy sie hat: `dev_<user>` für `alchemy dev`, sonst `--stage`. `mk init` deklariert in `prod` das Netzwerk des Projekts und in jedem anderen Stage eines mit dem Stage im Namen, sodass Stages sich nie treffen. Ein zweites Deploy ohne Änderung ist durchweg `noop`; der Plan dauert rund 170 ms.
- **Die TUI ist eine Ansicht auf Alchemys Dev-Sitzung,** kein Orchestrator: die Ressourcen und ihre Zustände, der Plan jeder Änderung, die Logs jeder Quelle (Alchemys `--log-format json`-Ereignisse und die der Provider), die Konsole der Server. Ein Agent, eine Pipe und `--plain` bekommen dieselben Ereignisse als Zeilen mit Namen davor. Was `mk dev` früher selbst startete und stoppte, tun die Ressourcen des Stacks.
- **Lokal ist ein Host wie jeder andere.** Dieselbe Abgleich-Schleife wie in Produktion: Ein Dev-Server ist eine Instanz, die der Prozess-Host auf diesem Rechner betreibt, so wie ein Kubernetes-Host es im Cluster tut. Geplant: Ein Wechsel der Plattform (Paper zu Minestom) ersetzt die Instanz, ihre Bundles werden neu gebaut, und das Deployment zieht um; der Typ-Check kommt zuerst, denn ein Paper-Bundle geht nicht auf Minestom, also ist der Wechsel auch eine Änderung am Code des Spiels. Löschen ist dann die Stopp-Logik des Hosts: `save-all`, Spieler per Relay auf die neue Instanz schicken, stoppen, Ordner oder Container entfernen; derselbe Code auf Kubernetes (preStop) und lokal (stdin des Prozesses, wie `stop.ts` es heute tut).
- **Ein Dev-Server im echten Netzwerk** (geplant): `alchemy dev --stage staging` lässt den Server des Entwicklers auf seinem Rechner einem Netzwerk des Stacks beitreten, mit dem Vertrauen, das das Netzwerk ihm gibt; Freunde joinen den lokalen Stand, und jedes Speichern tauscht live. Dazu `onStop: "keep" | "rollback"`: ob beim Beenden die letzte oder die vorige Version bleibt.

Echtes HMR über den Module Runner von Vite in GraalJS ist ein späterer Schritt; der Aufbau verbaut ihn nicht.

Seit dem 6. Dezember wertet die Runtime ein neues Bundle in einem eigenen Thread aus und nur das Starten läuft auf dem Main-Thread: Ein Tausch des 1-MB-Hub-Bundles hält den Main-Thread lokal höchstens 39 ms an (vorher 1,8 s, auf dem Hub mit 250m CPU rund 20 s).

### Mehrere Dev-Instanzen: Namen statt Ports

*Entschieden am 6. Dezember, geplant.* Heute haben Dev-Server (25569), Minekube API (4776), Relay (25577) und Devtools (4774) feste Ports; bis dahin verschiebt `MINEKUBE_DEV_SLOT=N` (oder `--slot N`) sie alle um N×100, an einer Stelle (`packages/sdk/alchemy/src/DevSlot.ts`). Zwei Checkouts oder Worktrees kommen sich in die Quere, und Tests setzen Ports voraus. Stattdessen:

- **Jeder Checkout ist eine Dev-Instanz mit Namen,** der Name der Stage (`dev_<user>`) oder des Ordners. Der Dev-Slot wird der Port-Versatz der Stage, den die lokalen Provider lesen.
- **Projekt und Instanz liegen getrennt.** Das Projekt liegt, wo der Entwickler es hinlegt, wie jedes Git-Repo. Was die Instanz zur Laufzeit hat (Server mit Welt, Clients, lokale Minekube API und Relay), liegt im Minekube-Home unter `instances/<name>/`: `~/.minekube` (oder `MINEKUBE_HOME`), in einem Minekube-Checkout `.dev`. Java, Downloads und Sitzungen teilen sich alle Instanzen. Die CLI listet die Instanzen und setzt eine zurück; die Befehlsnamen stehen noch aus (`mk instances` ist schon die Liste der Server eines Netzwerks).
- **Alle Dienste nehmen freie Ports.** HTTP-Dienste bekommen über [portless](https://github.com/vercel-labs/portless) Namen: `api.<name>.localhost`, `devtools.<name>.localhost`, `daemon.<name>.localhost`, die Browser-Ansicht; ein Eintrag in portless ist eine Ressource, die beim Löschen verschwindet.
- **Minecraft nach Hostnamen.** portless kann nur HTTP, aber der Handshake trägt den getippten Hostnamen. Ein gemeinsames lokales Relay auf 25565 leitet `<name>.localhost` auf den Server dieser Instanz und `lobby.<name>.localhost` auf die Lobby ihres Dev-Netzwerks. macOS löst `*.localhost` auf 127.0.0.1 auf (geprüft); in Minecraft tippt man `<name>.localhost`.
- **Tests und Agenten fragen die Instanz nach ihren Adressen** (Statusdatei oder Umgebung), statt Ports einzubauen. Die e2e-Tests der Beispiele laufen so parallel in jedem Worktree und in CI.
- `mk dev` zeigt beim Start die Adressen, wie Vite seine URL. Feste Ports fallen weg, bis auf den Proxy von portless und das gemeinsame Relay.

## Bauen

Ein Bundle baut Vite aus dem Einstieg, den seine Klasse schreibt: eine Datei mit allen Abhängigkeiten, für die JavaScript-Engine der Runtime. In einem Deploy baut die Bundle-Ressource es in ein Verzeichnis mit einer `minekube.json`: jedes Bundle mit Name, Plattform, Plattform-Version und SHA-256. Wie die `wrangler.json`, die ein Cloudflare-Build in seine Ausgabe legt, ist das die Einheit, die hochgeladen wird: Was getestet wurde, geht auch hoch, jede Datei geprüft gegen ihren Hash. Eine Änderung der Dateien eines Projekts oder seiner Umgebung ist ein Update der Bundle-Ressource, nie ein Ersetzen. Ein eigener Befehl zum Bauen (`mk build`) und ein `dist/` gibt es nicht; der Stack baut, wenn er etwas braucht.

## Versionen und Deployments

Das Modell ist das von Cloudflare Workers, mit Selektoren statt Prozent des Traffics:

| Cloudflare Workers | Minekube |
|---|---|
| **Version:** fester Stand aus Code und Einstellungen | **Version:** die Bundles eines Builds. Ihre ID ist der Hash der Bundles, dieselben Bundles sind dieselbe Version |
| **Deployment:** welche Versionen Traffic bekommen, höchstens zwei mit Anteil | **Deployment:** Selektor zeigt auf Version, beliebig viele nebeneinander. Ein Server läuft die Bundles aller Deployments, deren Selektor auf seine Labels passt; bei gleichem Bundle-Namen gewinnt das neuere |
| Version-Key für Affinität | Ein Server läuft immer genau eine Version je Bundle; Spieler auf einem Server sehen dieselbe |
| `wrangler deploy` | `alchemy deploy`, oder `mk deploy [stage]`: bauen, hochladen, zuweisen, und was der Stack sonst deklariert |
| `wrangler versions upload` / `versions deploy` | `Version` und `Rollout` des Stacks; ohne den Stack `mk versions deploy <id> [--selector …]` für eine Version, die es gibt |
| `wrangler versions list`, `deployments list` | `mk versions list`, `mk deployments list` |
| `wrangler rollback` | `mk rollback [id]`, oder den Commit zurücknehmen und deployen |
| Kein Entfernen ohne den Worker zu löschen | `mk undeploy`: Das Deployment endet, die Server behalten, was andere Deployments ihnen geben. Die Version bleibt |
| `--message`, `--tag` | `message` am `Deployment`; das Bundle ändert nichts daran |
| Versions-URLs | später `<version>.<netz>.g.minekube.net` zu einem Server, der genau diese Version läuft |
| 100 Versionen, sonst 30 Tage | die letzten 100 Versionen und alles, was zugewiesen ist; die API räumt ältere Bundles aus R2 |

Gebaut ist das vom Stack aus: `mk deploy`, `mk plan` und `mk destroy` sind `alchemy deploy`, `plan` und `destroy` für eine Stage (Standard `prod`), im Projekt, mit der API, die `--api`, `MINEKUBE_API` oder der Stack nennt (in dieser Reihenfolge nach dem, was `mk` gebaut wurde); `--json` gibt eine stabile Zusammenfassung der Ressourcen aus Alchemys Ereignissen (`stack-events.ts`), weil `alchemy plan` selbst kein stabiles JSON hat. Ein zweites Deploy ohne Änderung ändert nichts. `mk versions list`, `mk deployments list`, `mk rollback`, `mk versions deploy` und `mk undeploy` sind Ansichten und einmalige Eingriffe der API, kein Soll-Zustand: Das nächste `mk deploy` macht, was der Stack sagt, wieder. Jeder Befehl ist ein Aufruf der `MinekubeApi`. `mk versions deploy` und `mk rollback` nennen eine Version mit ihren ersten 12 Zeichen, das `Network`-Objekt löst sie unter allen seinen Versionen auf (`find`, Präfix-Suche im Storage, die auch Mehrdeutigkeit erkennt). Ein Rollback liest und weist in einem Aufruf des Objekts zu (`rollback`), damit ein gleichzeitiges Deploy davor oder danach kommt, nie dazwischen. Ein Rollback (`POST /v1/rollbacks`) geht ohne Angabe auf die Version zurück, die der Selektor vorher lief: Jede Zuweisung merkt sich ihre Vorgängerin, zweimal zurück ist wieder vorwärts, wie bei Wrangler. Ein Rollback bleibt ein Befehl, weil er einen Moment zurücksetzt und nicht in die Konfiguration gehört. Noch geplant: `--batch`, die Aufbewahrung der letzten 100 Versionen und Versions-URLs.

Eine Version gehört als Ganzes zu einem Selektor; Zuweisungen pro Bundle gibt es nicht. Sollen Bundles eines Projekts an verschiedene Server gehen, ist das ein `Deployment` pro Servergruppe mit seinen `bundles` (jedes macht eine eigene Version aus genau diesen Bundles), ganz im Stack, ohne Änderung an der API.

**Geplant (API-Primitiv 7, siehe [Reihenfolge](#reihenfolge)):** Versionen unabhängig vom Netzwerk. Heute lädt ein Deployment seine Version pro Netzwerk hoch; künftig lädt dieselbe Version einmal hoch und geht auf Staging und Produktion (und in das Netzwerk eines anderen), und Befördern ist ein neues Deployment, kein neuer Upload (`POST /v1/versions`, `POST /v1/networks/:network/deployments`).

## Wie ein Server zu seinen Bundles kommt

Die API hält den Soll-Zustand; ein Server bekommt ihn bei jedem Verbinden und muss nichts nachholen.

- **Inhalt:** in R2 unter `networks/<netz>/bundles/<sha256>`, lesbar nur für Server des Netzwerks.
- **Versionen und Deployments:** im Durable Object des Netzwerks, `revision:<id>` (die Bundles mit ihren Hashes) und `assignment:<selektor>` (welche Version, seit wann, von wem).
- **Beim Verbinden:** Der Connector öffnet den Kontrollkanal zum Durable Object. Das rechnet aus den Deployments und den Labels des Servers die Bundles aus und schickt die Liste mit Hashes (`Bundles`).
- **Im Connector:** Er vergleicht die Hashes mit den Dateien in `plugins/Minekube/games/`, lädt nur, was fehlt oder anders ist, prüft den Hash und schreibt atomar. Was er selbst geschrieben hat und nicht mehr in der Liste steht, löscht er; welche Dateien das sind, steht in `.minekube-published.json`. Eine gleichnamige Datei, die er nicht geschrieben hat (etwa von `mk dev`), lässt er stehen und warnt.
- **In der Runtime:** Sie sieht die geänderte Datei, wertet die neue Version im Hintergrund aus und tauscht.
- **Im Betrieb:** Jede Änderung an einem Deployment geht sofort an alle verbundenen Server, und der Ablauf ist derselbe.
- **Ohne API:** Die Bundles liegen auf der Platte des Servers; er startet mit dem letzten Stand.

## Kontrollierte Updates

Heute tauscht die Runtime, sobald eine neue Version ankommt; eine laufende Runde startet mitten im Spiel neu. Drei Bausteine machen das kontrolliert. Sie sind Primitive: Wann getauscht wird und wohin neue Spieler gehen, entscheidet der Code des Netzwerks.

**1. Das Spiel hält den Tausch auf.** Ein Scope in `@minekube/paper`:

```ts
const round = Effect.gen(function* () {
  yield* Paper.holdUpdates // solange dieser Scope offen ist, wartet ein Update
  // … die Runde …
}).pipe(Effect.scoped);
```

- Die neue Version ist schon geladen und ausgewertet, während sie wartet. Ist der letzte Hold weg, tauscht die Runtime in Millisekunden.
- `Paper.updatePending` meldet dem Spiel ein wartendes Update, damit es keine neuen Runden mehr startet oder „Update nach dieser Runde“ zeigt.
- `mk deploy --deadline 30m` setzt eine Obergrenze. Danach tauscht die Runtime auch, wenn ein Spiel hängt, so wie Cloudflare alte Durable Objects nach einer Frist ersetzt.

**2. Der Server meldet seinen Stand.** Der Connector sagt der API, welche Version läuft und ob eine wartet. Die API setzt daraus ein Label wie `minekube.com/update=pending`. Das Routing eines Netzwerks kann damit neue Spieler auf andere Server schicken, während die Runden zu Ende gehen; `mk deployments list` zeigt, wie viele Server schon die neue Version laufen und wie viele warten.

**3. In Wellen ausrollen.** `mk versions deploy <id> --batch 20%` weist die Version zuerst einem Teil der passenden Server zu. Die nächste Welle beginnt, wenn diese melden, dass die neue Version läuft. Läuft sie auf einem nicht an, hält die Welle an; zurück geht es mit `mk rollback`, später auch automatisch bei auffälligen Fehlern oder Joins. Aufgeteilt wird nach Servern, nicht nach Anfragen: Ein Server läuft eine Version, wie bei Cloudflares Version-Key.

Ein Neustart für ein Runtime-Update wartet genauso auf die Holds.

## Routen, Hostnamen und eigene Domains

*Gebaut am 8. Dezember (Routen); eigene Domains sind geplant.* Ein Netzwerk hat **Routen**: Hostname zu Selektor. Der Eingang, wo ein Spieler landet, der die blanke Adresse des Netzwerks tippt, ist die Route des Hostnamens `@`. Ohne Route gilt weiter das Label `minekube.com/entry=true` (eine Vorgabe von uns, die eine Route ersetzt).

```ts
yield* Minekube.Route("Entry", { network, hostname: "@", to: lobby });             // mein-netz.g.minekube.net
yield* Minekube.Route("Arena", { network, hostname: "arena", to: "game=arena" }); // arena.mein-netz.g.minekube.net
```

- **Eine Ressource je Hostname,** damit mehrere Stacks je ihren eigenen beanspruchen können. `to` ist ein Selektor oder eine Instanz des Stacks (sie wird zu `minekube.com/instance=<name>`). Der Stack besitzt genau seine eigene Route: Er legt sie an, ändert sie nur bei ihrer Revision und löscht sie nur bei ihrer Revision. Eine Route, die jemand anders hält, lehnt er ab; mit `--adopt` übernimmt man sie.
- **Die API:** `GET /v1/networks/:network/routes` (`{ hostname, selector, revision }`, `@` zuerst), `PUT /v1/networks/:network/routes/:hostname` mit `{ selector, replace? }` (anlegen; 409, wenn der Hostname vergeben ist; `replace: <revision>` ersetzt nur bei dieser Revision, `replace: "any"` mit Absicht), `DELETE …/routes/:hostname?ifRevision=n`. Nur der Eigentümer oder ein Admin; höchstens 128 Routen je Netzwerk; Selektoren in Textform (`game=arena,mode in (solo,duo)`), nie leer. CLI: `mk route set <hostname> <selector> --network [--replace]`, `mk route remove`, `mk route list`: eine Fähigkeit auf allen drei Wegen.
- **So löst die API einen getippten Host auf:** das erste DNS-Label (`arena` in `arena.play.<domain>`) oder `@`. Eine gespeicherte Route gewinnt; ohne sie fällt `<label>.<netz>` auf die verwaltete Instanz dieses Namens zurück und die blanke Adresse auf `minekube.com/entry=true`. Der Selektor jeder Route sieht auch verwaltete Instanzen, schlafende eingeschlossen, und weckt eine (`wake: "onRoute"`).
- **`entry` ist keine Eigenschaft des Servers mehr.** Wer nichts einstellt, merkt keinen Unterschied.
- **Die Routen gehören dem Netzwerk,** nicht einem Spielprojekt: Sie stehen im Stack, der die Proxy-Bundles hat (wie `examples/lobby`), oder werden per CLI gesetzt. Die API speichert sie im Durable Object des Netzwerks (`route:<hostname>`, mit `routeRevision`), das Relay fragt sie wie die Eingänge ab und cacht sie.
- **Eigene Domains (geplant):** Der Minecraft-Handshake trägt den getippten Hostnamen, also reicht ein CNAME auf unseren Hostnamen. Die API prüft vorher, dass die Domain dem Netzwerk gehört (per DNS-Eintrag, wie Cloudflare), und das Relay ordnet fremde Hostnamen über eine Tabelle zu; heute schneidet es nur das Suffix ab. `mk deploy` sagt, welchen Eintrag man setzen muss, und schaltet nach der Prüfung. Ob die Domain eine Ressource des Stacks wird (`Minekube.Domain`), hängt davon ab, wann die API sie kennt.
- **Wohin ein Spieler nach dem Eingang geht** und was bei Kick, Ausfall oder Wartesaal passiert, entscheidet Effect-Code: heute die Proxy-Bundles in Velocity, später das Routing-Bundle aus [network.md](network.md#route-eine-frage-drei-antworten) für jede Netzwerkform. Das Relay führt keinen Code aus, es cacht Antworten und fällt auf die statischen Routen zurück.

Wie Namen, IPs und Relays zusammenhängen, steht in [network.md](network.md#namen-ips-und-relays).

## Updates der Plattform

Native Teile (CLI, Runtime-JARs, Connector) wechseln selten und kommen aus signierten Releases: Jeder Build von `main`, der CI besteht, ist ein GitHub Release mit `manifest.json`, das jede Datei mit SHA-256 nennt.

**`mk update`** aktualisiert die CLI, wie es die Akua-CLI tut:

- Die neueste Version kommt aus der Weiterleitung von `releases/latest` (ein HEAD-Request, die `Location` nennt den Build).
- `mk` lädt `manifest.json` und `minekube-cli.tgz` dieses Builds, prüft den SHA-256 gegen das Manifest und installiert die geprüfte Datei mit `bun add -g`.
- In einem Checkout des Monorepos lehnt `mk update` ab: Dort heißt es `git pull`.
- Ein Hinweis auf eine neue Version erscheint höchstens alle 20 Stunden, mit Zeitbudget von einer Sekunde, abschaltbar per Umgebungsvariable und nie in CI.

**Die Runtime auf einem Server** aktualisiert sich ohne Kubernetes, auf jedem Setup:

- `/minekube update` in der Konsole oder im Spiel lädt das Runtime-JAR des neuesten Release, prüft es gegen das Manifest und legt es in `plugins/update/`. Den Ordner kennt jeder Bukkit-Server: Beim nächsten Start ersetzt er das Plugin damit.
- `/minekube update --restart` startet danach neu, sobald die Holds der Spiele frei sind. Ein Supervisor startet den Server wieder: Docker mit Restart-Policy, systemd, Kubernetes oder `mk server`. Ohne Supervisor stoppt er, und der nächste Start nimmt das neue JAR.
- Unser Image lädt die Runtime heute per `--add-plugin` aus `/opt/minekube`. Greift der Update-Ordner dafür nicht, kopiert der Einstieg die Runtime nach `plugins/`, und der Weg ist derselbe wie überall.
- Ein Reload ohne Neustart ist nicht vorgesehen: Die Runtime bringt native Bibliotheken mit (Connector, Truffle), und eine JVM lädt eine native Bibliothek nur einmal pro Prozess.

**Unser Hub** bekommt Game-Updates wie jedes Netzwerk über `mk deploy` (Dogfooding); ein neues Minestom-Image deployt `infra/` wie bisher.

## Wo der Zustand liegt

- **Lokal** (`Alchemy.localState()`, `.alchemy/`, nicht in git): Standard für Projekte aus `mk init` und für Dev-Stages.
- **Gehostet** (geplant): ein Zustandsdienst hinter der Minekube API auf Alchemys HTTP-Vertrag für Zustand (`makeHttpStateStore`), damit ein Team ihn mit seinem Minekube-Login teilt; er ist eine weitere API-Ressource, keine Pflicht.
- **Selbst betrieben:** `Cloudflare.state()` im eigenen Konto (wie unser `infra/`), oder irgendein HTTP-Zustandsspeicher.
- **Der Zustand ist ein Cache der Wahrheit der API:** Jedes `read` einer Minekube-Ressource fragt die API, also wird ein verlorener Zustand wieder übernommen (das Netzwerk ist dann `adopted`).

## Wie ein Projekt wächst

*Entschieden am 8. Dezember, geplant.* Ein Projekt beginnt mit einem Server und einem Spiel und kann zu vielen Spielen, Netzwerken, Servern und mehr Infrastruktur wachsen, bis zu einem Hoster, und bleibt Code: Eine Ressource ist ein Wert, dort deklariert, wo sie genutzt wird, und dort importiert, wo andere sie brauchen. Nichts in `@minekube/alchemy` legt ein Layout fest; jeder Schritt verschiebt nur Code.

1. **Ein Projekt.** Das Bundle, sein Netzwerk und sein Server in einem Stack; eine Ressource steht inline oder neben dem Modul, das sie bindet (`friends`: das Netzwerk neben dem Worker, der ihm vertraut).
2. **Mehrere Spiele, ein Netzwerk.** Jedes Spiel ein eigenes Paket mit seiner Bundle-Klasse, die kein Netzwerk nennt; das Netzwerk in einem Modul, das beide importieren; ein Stack platziert alle (ein `Deployment` je Spiel, `on` je Server). Dazu Lobby und Runden: die Lobby startet Instanzen mit Code.
3. **Mehrere Netzwerke, mehrere Stacks.** Alchemys Regel: Was auf eigenem Takt ausgerollt wird, bekommt einen eigenen Stack. Ein Stack je Netzwerk oder Team, das Gemeinsame (ein Netzwerk, die Regeln eines Hosts, ein Worker) in Paketen des Monorepos; die Ausgaben eines anderen Stacks liest ein typisierter Handle (`yield* NetworkStack` oder `Minekube.Network.ref("Play", { stack: "play" })`), bei jedem Plan neu gelesen. Team und Stages mit CI über OIDC (`Minekube.Oidc`, geplant), die Stages `staging` und `prod` in einem Repository.
4. **Ein eigener Host.** Wer Server auf eigener Hardware betreibt, deklariert den Host in einem Stack: ein Kubernetes-Cluster, ein Prozess-Host, ein Panel; die Regeln des Hosts sind seine Freigaben und `Capabilities`, nicht Code im Stack der Kunden (siehe [cloud-games.md](cloud-games.md)). Der Weg zu eigenem Server oder Cluster führt über das eigene Konto bei Akua ([Eigener Server oder Cluster](cloud-games.md#eigener-server-oder-cluster-über-akua)).

Hub und `infra/` sind heute Schritt 3 und 4: Der Stack des Hubs nennt Minekubes Cloud-Games-Host, `infra/` gibt ihm seine Freigabe und die Login-Rolle. Eine **Seite in den Docs** erzählt diesen Weg von `mk init` bis zum Monorepo, jeder Schritt mit einem Beispiel im Repository, das Tests ausführen; sie entsteht, sobald Instanzen, Routen und Zugriff gebaut sind.

## Plattform und Netzwerk: zwei Schichten

*Entschieden, geplant.* Alles ist Alchemy, von Cloudflare, Kubernetes und DNS aufwärts, aber in zwei Schichten, die ein Wert verbindet, die URL der API:

- **Die Plattform-Schicht** baut ein Minekube aus tieferen Providern, als Komponenten: `Api` (ein Worker mit Durable Objects und R2 auf `@alchemy.run/cloudflare`), `Relay` (der iroh-Relay und TCP-Ingress auf `@alchemy.run/kubernetes`, heute `infra/src/Relay.ts`), `KubernetesHost` (Cloud Games), `FreeTier`, DNS. Jede ist eine duale Ressource: `alchemy dev` fährt die API in workerd und das Relay als Prozess (was `mk api` und `mk relay` heute mit eigenem Code tun), ein Deploy fährt sie in der Cloud. Unsere Infrastruktur, ein Self-Hoster und ein Fork deployen dieselben Komponenten.
- **Die Netzwerk-Schicht** (`Minekube.Network`, `Rule`, `Instance`, `Deployment`, `Grant`, `Route`, `Access`) ruft nur die API auf, deren URL sie bekommt, nie das Relay oder den Cluster darunter. Ein Spielentwickler hat keine Rechte auf Minekubes Relay oder Cluster, und das Relay bedient jedes Netzwerk: Als Teil eines Netzwerks trüge es Logik, die die API nicht hat, und Rechte, die kein Nutzer hat.

Ein Stack kann beide halten („das ganze Bild deployen“): `const minekube = yield* Minekube.Platform(...)`, dann `Minekube.providers({ api: minekube.url })` für die Netzwerke darauf. Ein Entwickler auf Minekubes Plattform schreibt nur die zweite Hälfte, mit Minekubes URL.

**Was die CLI heute an Infrastruktur fährt** und die Ressource, zu der es wird (jede dual: `local` in `alchemy dev`, `live` im Deploy): `mk api` wird `Minekube.Api`, `mk relay` wird `Minekube.Relay`, `mk server` und `mk server --network` werden der Prozess-Host mit Paper, Minestom und Velocity, `mk daemon --host` wird `Minekube.ProcessHost` als Host-Komponente wie `KubernetesHost`, die portless-Routen werden `Portless.Route`, Devtools und `mk share` werden `Minekube.Devtools` und `Minekube.Share`. `mk types` und `maven.ts` bleiben Build-Schritt, `mk client` und `mk daemon` bleiben `mk`: Der Client einer Person ist keine Infrastruktur. In `mk` bleiben die TUI, der Login, der Client, `mk init` und der Aufruf von `alchemy`.

**Wie ein Minecraft-Server aus Providern entsteht** (geplant, nach `itzg/docker-minecraft-server` und dessen Helm-Chart gedacht, in der Umsetzung zu prüfen): Servertyp und Version, Speicher und JVM-Flags, die EULA, `server.properties`, Whitelist und Ops, Plugins und Mods aus URLs, Modrinth und CurseForge, eine Welt zum Herunterladen, Konfigurationsdateien kopiert oder als JSON gepatcht, Auto-Pause, Backups als Sidecar. Als Effect-Ressourcen mit Schemas, je eine eigene: `Minecraft.Server`, `Minecraft.Properties`, `Minecraft.ConfigFile` (ein typisierter Patch von `paper-global.yml` oder `velocity.toml`), `Minecraft.Plugin` (aus Modrinth, Hangar, Maven oder einer URL, mit seinem SHA-256), `Minecraft.World`, `Minecraft.Ops`; darunter eine Naht `Files` und `Process`, die jeder Host umsetzt (ein Verzeichnis und ein Prozess lokal, ein Volume und ein Container auf Kubernetes, die Datei- und Power-API eines Panels). Ein Paper-Server mit drei Modrinth-Plugins und einer Welt ist dann ein Stack, kein Dockerfile. Was ein Host davon erlaubt, ist seine Sache: [cloud-games.md](cloud-games.md#standard-spec-und-fähigkeiten-des-hosts).

**Skills.** Der öffentliche Skill `minekube-games` lehrt den Stack als Standardweg und eine Umstellung (ein `vite.config.ts` mit Zielen, ein docker-compose mit itzg, ein Pterodactyl-Egg) auf `alchemy.run.ts`, damit der Agent eines Entwicklers ein Projekt umzieht. Der Code ist das Produkt; Minekubes Dienste sind die Standardwerte, auf die er zeigt.

## Risiken

- **Alchemy ist Beta.** Brechende Änderungen zwischen Betas (beta.88 änderte die Form des R2-Bindings und den Zustandsspeicher). Exakte Versionen pinnen (der Katalog tut es), bewusst aktualisieren, den Provider klein halten, damit ein Bruch klein ist.
- **Zustandsspeicher-Versionen wandern.** beta.88 will v9, Alchemys `main` ist weiter. Jeder Sprung ist ein Schreibvorgang ohne Rückweg: Eine Person führt ihn bei einem Deploy aus, mit der exakten Version überall vorher gepinnt.
- **Kein stabiles JSON für `plan`.** Agenten lesen `--log-format json`-Ereignisse (`plan.resource.completed`), deren Schema nicht stabil ist; `mk plan --json` druckt deshalb ein eigenes stabiles JSON aus diesen Ereignissen.
- **Lokale Provider laufen in Alchemys Sidecar,** einem zweiten Prozess: Logs gehen über Alchemy, und ein Absturz dort meldet Alchemy.
- **Zwei Kopien von Effect:** Der Provider läuft im Prozess des Stacks mit dem Effect des Projekts; `mk` muss Alchemy immer aus dem Projekt laden, nie bündeln.

## Reihenfolge

1. **Eine Zuweisung entfernen** (heute `mk undeploy`): gebaut am 6. Dezember, mit Integrationstest gegen die lokale Minekube API. Der Endpoint geht in einem zweiten Deploy live, weil Durable Objects bis zu 5 Minuten alten Code behalten.
2. **Der Stack als Konfiguration** (gebaut am 8. Dezember): `alchemy.run.ts` und `@minekube/alchemy`, Bundle-Klassen, Bindings, `mk dev` als `alchemy dev`, `mk deploy`, `mk plan`, `mk destroy`, `mk init` und `mk add` schreiben den Stack; Template, Beispiele, `apps/networks/hub` und Docs im selben Umbau. `@minekube/vite`, `vite.config.ts` als Konfiguration, `mk build` und die Ziele sind ersetzt, ohne Rückfall.
3. **Spec und `Minekube.Instance`** (gebaut am 8. Dezember): `Paper.spec` und `Minestom.spec`, `Minekube.Instance` mit den Props des `ensure`-Requests (die Id ist der Name), der Plan prüft die Instanz gegen die Fähigkeiten des Hosts (`GET /v1/networks/:network/hosts`); `Minekube.Server`, `Minekube.Volume`, `Runtime`, stackseitiges `Host.make`, `Instance.define` und `entry` gibt es nicht mehr.
4. **Routen** (gebaut): `Minekube.Route`, `PUT /v1/networks/:network/routes/:hostname`, `mk route`; der Eingang als Route `@`, Hostnamen unter dem Netzwerk. Offen: **eigene Domains** mit Prüfung.
5. **Zugriff** ([network.md](network.md#zugriff-und-rollen-minekubepermissions)): `@minekube/permissions`, `Minekube.Access` und `Oidc`, `mk access`, mit Hosts von Konten und Host-Schlüsseln ([cloud-games.md](cloud-games.md#hosts-gehören-konten)).
6. **Akuas Provider im Stack und der Host als Akua-Paket** ([cloud-games.md](cloud-games.md#eigener-server-oder-cluster-über-akua)), dann die Docs-Seite über das Wachsen eines Projekts.
7. **`Paper.holdUpdates` und `Paper.updatePending`** in Runtime und SDK, `--deadline`.
8. **Stand vom Connector an die API,** das Label `minekube.com/update`, Fortschritt in `mk deployments list`.
9. **Wellen** mit `--batch` und Anhalten bei Fehlern; Aufbewahrung der letzten 100 Versionen.
10. **Dev-Instanzen mit Namen** (portless, lokales Relay auf 25565, keine festen Ports).
11. **Weitere API-Primitive** für den Stack, jedes eine eigene Änderung mit eigenem Review (Identität und schreibende API bekommen ein unabhängiges Review), der Provider folgt jeder im selben Schritt: Netzwerk-Lebenszyklus (`DELETE /v1/networks/:network` und ein ausdrückliches Lesen, heute bleibt ein Netzwerk beim Zerstören stehen), Konto-JWTs (kurzlebige, begrenzte Tokens für Stacks und CI statt der CLI-Sitzung und des statischen `MINEKUBE_API_TOKEN`), Versionen unabhängig vom Netzwerk.
12. **`mk update`** und **`/minekube update`**.
13. **Vite+** für Lint und Tests, **Versions-URLs**, **HMR** in GraalJS.
