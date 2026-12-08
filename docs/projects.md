# Projekte: bauen, entwickeln, ausrollen, aktualisieren

Wie ein Minekube-Projekt beschreibt, was es baut und wohin es geht, wie es lokal läuft, wie Updates kontrolliert auf Server kommen und wie sich die Plattform selbst aktualisiert. Vorbild ist Cloudflare Workers: eine Konfiguration, ein Vite-Plugin und eine CLI auf einem gemeinsamen Kern, Versionen und Deployments. Viele Begriffe passen eins zu eins; wo Minekube anders ist, steht es dabei.

Stand 6. Dezember 2026: gebaut sind die Konfiguration in `vite.config.ts` mit dem Vite-Plugin `@minekube/vite` (`bundles`, `targets`, `api`, `dev.join`), `vite build` und `mk build` mit `dist/minekube.json`, `vite dev` und `mk dev` auf einem gemeinsamen Kern, `mk deploy`, `mk versions upload|list|deploy`, `mk deployments list`, `mk rollback` und `mk undeploy` mit `--message` und `--tag`, Bundles in R2, Zuweisungen im Durable Object des Netzwerks, Auslieferung über den Connector und das Laden von Bundles außerhalb des Main-Threads. `hostnames`, `domains`, `dev.name` und `network.routes` stehen schon im Schema und werden mit „not yet supported“ abgelehnt, statt still ignoriert. Alles andere hier ist geplant; die [Reihenfolge](#reihenfolge) steht am Ende. Für Legacy gilt: Minekube ist nicht gestartet, die neue Form ersetzt die alte ganz, ohne Rückfall-Konventionen.

## Die Konfiguration: `vite.config.ts`

Ein Projekt sagt in seiner `vite.config.ts`, welche Bundles es baut und wohin sie gehen. Das Plugin prüft die Angaben mit einem Effect-Schema und nennt bei einem Fehler das Feld.

```ts
import { minekube } from "@minekube/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    minekube({
      bundles: {
        arena: { platform: "paper", entry: "src/game.ts" },
        lobby: { platform: "velocity", entry: "proxy/velocity.ts" },
      },
      paper: { version: "26.3" },
      velocity: { version: "4.3.1" },
      targets: {
        canary: { network: "play", selector: "channel=canary" },
        prod: {
          network: "play",
          selector: "*",
          hostnames: ["arena"],           // arena.play.g.minekube.net
          domains: ["arena.meinnetz.de"], // per CNAME, nach Prüfung
        },
      },
    }),
  ],
});
```

- **`bundles`** ist Pflicht. Ohne Eintrag wird nichts gebaut; es gibt keine Konvention wie „`src/game.ts` ist das Game“. Name, Plattform und Einstieg stehen ausdrücklich da, und ein Projekt kann mehrere Bundles je Plattform haben.
- **`targets`** sind die Ziele von `mk deploy`, wie die `env`-Blöcke von Wrangler. Gibt es nur eines, reicht `mk deploy`. Ein Ziel kann mit `bundles: ["arena"]` nennen, welche Bundles es hochlädt; ohne Angabe sind es alle, die auf Servern laufen.
- **`selector`** ist Pflicht. Alle Server des Netzwerks heißen ausdrücklich `"*"`, damit ein vergessener Selektor nicht still auf alle ausrollt.
- **Build-Commands gibt es nicht.** Der Build ist Vite selbst; ein eigener Schritt ist ein Vite-Plugin oder ein Script in `package.json`.

Was wohin gehört:

| Wo | Was |
|---|---|
| Projekt (`vite.config.ts`) | Bundles, Plattform-Versionen, Ziele, Hostnamen, Domains |
| Server (`connector.json`) | Labels, Schlüssel, Beitritt |
| Netzwerk (`mk network`, `mk trust`) | Besitzer, Admins, Vertrauensregeln, Einladungen |

Der Server sagt, was er ist (`channel=canary`); das Projekt sagt, welche Server es ansteuert.

### Plattform-Versionen

Gebaut am 6. Dezember. Ein Projekt nennt die Version jeder Plattform, auf der seine Bundles laufen, wie `compatibility_date` bei Cloudflare: `paper: { version: "26.3" }` und `velocity: { version: "4.3.1" }`, Pflicht für jede Plattform mit Bundles; `build: 273` pinnt einen Build, sonst gilt der neueste stabile. Das Format ist das von PaperMC (Paper nennt die Minecraft-Version, Velocity seine eigene); der Build steht getrennt, weil Versionen wie `26.3-rc-3` einen Bindestrich tragen.

- **Pro Plattform, nicht pro Bundle.** Alle Paper-Bundles eines Projekts teilen `types/paper`, den einen Dev-Server und die Server, auf die eine Version geht. Eine Version pro Bundle ließe zwei Bundles über denselben Server uneins sein.
- **Typen ohne Server.** `mk types` (und `mk dev` vorher, `mk init` beim Anlegen) holt den Build über PaperMCs Fill-API in `<home>/cache/<plattform>`, geprüft per SHA-256; der Hash liegt als `<jar>.sha256` daneben und wird bei jeder Nutzung wieder geprüft, und jeder Download schreibt in eine eigene Teildatei, damit zwei `mk` gleichzeitig sich nicht stören. Bei Paper lädt Paperclip mit `-Dpaperclip.patchonly=true` Mojangs Server und die Bibliotheken wie beim Serverstart, in einem eigenen Ordner, der erst nach Exit-Code 0 an seinen Platz umbenannt wird; das gepatchte Server-JAR kommt zuerst in den Klassenpfad, weil Paper Brigadier patcht. Der Generator ist derselbe wie in den Runtimes (`PlatformTypes.main` in `minekube-typegen.jar`, mit derselben Auswahl an JARs und Paketen), einmal pro Build nach `<home>/types/<plattform>/<version>-<build>`, von dort ins Projekt kopiert, mit `minekube-platform.json` daneben. Für denselben Build sind die Typen Byte für Byte die, die der Server beim Start schreibt. `vite dev` allein erzeugt nichts (dazu braucht es das Java von `mk`) und warnt nur.
- **Dev-Server.** `mk server` im Projektordner startet die Version des Projekts und merkt sie sich in `minekube-platform.json`; `mk dev` warnt, wenn der Dev-Server zuletzt eine andere lief.
- **Build und Registry.** `minekube.json` speichert pro Bundle die Version, die Registry speichert sie an der Revision. Die Revisions-ID nimmt die Version nur auf, wenn sie gesetzt ist, damit alte IDs bleiben.
- **Deploy warnt, statt abzulehnen.** `mk deploy`, `mk versions deploy` und `mk rollback` listen die Server des Ziels, deren Label `minekube.com/version` von der Version eines Bundles ihrer Plattform abweicht, und deployen trotzdem. Die beiden letzten lesen die Version dafür mit ihrer ID (`GET /v1/revisions/:revision`, `find` im `Network`-Objekt), egal wie alt sie ist: Paper entfernt selten API, und ein Netzwerk, das Server nacheinander aktualisiert, hat eine Weile zwei Versionen. `--strict-versions` oder `strictVersions: true` am Ziel lehnt ab. Der Connector installiert ein Bundle für eine andere Version mit einer Warnung im Log; für ihn ist die Version ein einfacher String, damit ein Muster, das die Registry später erlaubt, nie die Liste der Bundles unlesbar macht.
- **Typen anderer Plugins** (Opt-in, gebaut am 6. Dezember): `plugins: ["net.luckperms:api:5.5"]` neben der Version, oder `{ maven, repository }`. `mk types` lädt das API-JAR von Maven (Central, sonst das genannte Repository), geprüft mit der stärksten Prüfsumme, die das Repository veröffentlicht (`.sha512`, `.sha256`, `.sha1`), und der Generator nimmt alle Klassen davon mit `--plugin` zu denen der Plattform. Maven statt des Plugin-JARs (Modrinth, Hangar): Ein Plugin-JAR bringt Implementierung und geshadete Bibliotheken mit, oft als JAR im JAR (LuckPerms); das API-Artefakt ist, wogegen Java-Plugins kompilieren. Zur Laufzeit sieht ein Bundle die Klassen anderer Plugins über den Classloader des Minekube-Plugins (auf einem Paper-1.21.11-Server mit LuckPerms 5.5.71 geprüft). Die Typen liegen dann in `<home>/types/<plattform>/<version>-<build>-<hash>`.
- **Offen:** Client-Bundles haben keine Version (der Client läuft mit der Minecraft-Version von `mk client`).

## Ein Kern für Plugin und CLI

Wie `@cloudflare/vite-plugin` und Wrangler teilen sich das Vite-Plugin und `mk` einen Kern: Konfiguration lesen und prüfen, Prelude einbinden, bauen, den Dev-Server starten, installieren und hochladen. `mk dev`, `mk build` und `mk deploy` rufen dieselben Funktionen wie `vite dev` und `vite build`.

- **Vite 8 mit Rolldown** baut die Bundles (gebaut am 6. Dezember, vorher `Bun.build`): IIFE-Bundles für GraalJS, jedes Bundle in einer eigenen Umgebung der Environment API, weil Rolldown IIFE nur für einen Einstieg schreibt, so wie jeder Worker im Cloudflare-Plugin seine eigene Umgebung hat. Der Einstieg ist ein virtuelles Modul: Prelude der Plattform, dann der Default-Export des Einstiegs als `globalThis.minekubeBundle`. Der Launcher wird so 670 kB groß statt 769 kB mit `Bun.build` (Vite lässt die JSDoc-Kommentare der Quellen weg, und `vite build` nimmt die `production`-Exporte), in rund 60 ms. `vite build` nimmt die `production`-Exporte der Pakete, `vite dev` und `mk dev` die `development`-Exporte, nach dem Modus von Vite statt nach `NODE_ENV`, damit beide Wege dasselbe Bundle bauen. Die e2e-Tests der Runtimes laufen auf echten Bundles und sichern, dass GraalJS die Ausgabe genauso ausführt.
- **`mk` lädt den Kern aus dem Projekt** (`@minekube/vite/core`), so baut immer das Vite des Projekts. Die CLI selbst bündelt kein Vite; sie ruft den Kern über Promises auf und prüft, was zurückkommt, mit Schemas.
- **Bun bleibt** Runtime, Paketmanager und Testläufer. Vite läuft unter Bun (`bun --bun vite`; `apps/platform/web` baut so in 0,26 s, Vite meldet Bun als Runtime).
- **Später Vite+:** Lint und Tests in derselben Datei, sobald `vp lint` die `effecttsgo`-Regeln lädt. Die Lint-Konfiguration bleibt bis dahin die eine `.oxlintrc.json`, die `mk init` jedem Projekt mitgibt.

## Lokal entwickeln

`mk dev` und `vite dev` machen dasselbe (gebaut am 6. Dezember): Jedes Bundle baut in seiner Umgebung im Watch-Modus von Vite nach `.minekube/dev`, damit `dist/` behält, was `vite build` gemacht hat, und jeder Build wird installiert, wo seine Plattform läuft: Paper-Bundles auf dem Dev-Server, Velocity-Bundles auf dem Proxy des Dev-Netzwerks, Client-Bundles in die Clients des Daemons. Die Runtime tauscht das Bundle im laufenden Server; Spieler bleiben verbunden. Ein Build dauert beim Launcher rund 50 ms. Den Dev-Server startet weiter `mk server`; ein Fehler im Build lässt den letzten guten Stand auf dem Server. Seit dem 6. Dezember wertet die Runtime ein neues Bundle in einem eigenen Thread aus und nur das Starten läuft auf dem Main-Thread: Ein Tausch des 1-MB-Hub-Bundles hält den Main-Thread lokal höchstens 39 ms an (vorher 1,8 s, auf dem Hub mit 250m CPU rund 20 s).

Echtes HMR über den Module Runner von Vite in GraalJS ist ein späterer Schritt; der Aufbau verbaut ihn nicht.

**Lokal ist Standard, entfernt ist Opt-in** (entschieden am 6. Dezember), wie bei Cloudflare, wo alles in Miniflare läuft und einzelne Bindings `remote: true` bekommen. `vite dev` und `mk dev` ohne weitere Angaben sprechen mit keiner Minekube-API: Dev-Server, Bots, Devtools und `mk server --network` mit lokaler Registry und lokalem Relay laufen auf Loopback. `dev: { join: "mein-netz" }` lässt den Dev-Server beim Start einem echten Netzwerk beitreten, mit Invite wie `mk server --join`: Freunde joinen den lokalen Stand, und jedes Speichern tauscht live. `registry` in der Konfiguration (Standard: die lokale, `MINEKUBE_API` und `--api` gehen vor) gilt für `dev.join` und `mk deploy`; Forks und Self-Hoster setzen ihre eigene.

### Mehrere Dev-Instanzen: Namen statt Ports

*Entschieden am 6. Dezember, gebaut nach dem Vite-Plugin.* Heute haben Dev-Server (25569), Minekube API (4776), Relay (25577) und Devtools (4774) feste Ports; bis dahin verschiebt `MINEKUBE_DEV_SLOT=N` sie alle um N×100, an einer Stelle (`packages/sdk/alchemy/src/DevSlot.ts`), die dieser Plan ersetzt. Zwei Checkouts oder Worktrees kommen sich in die Quere, und Tests setzen Ports voraus. Stattdessen:

- **Jeder Checkout ist eine Dev-Instanz mit Namen,** `dev.name` in der Konfiguration, Standard ist der Name des Ordners.
- **Projekt und Instanz liegen getrennt.** Das Projekt liegt, wo der Entwickler es hinlegt, wie jedes Git-Repo. Was die Instanz zur Laufzeit hat (Server mit Welt, Clients, lokale Minekube API und Relay), liegt im Minekube-Home unter `instances/<name>/`: `~/.minekube` (oder `MINEKUBE_HOME`), in einem Minekube-Checkout `.dev`. Java, Downloads und Sitzungen teilen sich alle Instanzen. Die CLI listet die Instanzen und setzt eine zurück; die Befehlsnamen stehen noch aus (`mk instances` ist schon die Liste der Server eines Netzwerks).
- **Alle Dienste nehmen freie Ports.** HTTP-Dienste bekommen über [portless](https://github.com/vercel-labs/portless) Namen: `api.<name>.localhost`, `devtools.<name>.localhost`, `daemon.<name>.localhost`, die Browser-Ansicht.
- **Minecraft nach Hostnamen.** portless kann nur HTTP, aber der Handshake trägt den getippten Hostnamen. Ein gemeinsames lokales Relay auf 25565 leitet `<name>.localhost` auf den Server dieser Instanz und `lobby.<name>.localhost` auf die Lobby ihres Dev-Netzwerks. macOS löst `*.localhost` auf 127.0.0.1 auf (geprüft); in Minecraft tippt man `<name>.localhost`.
- **Tests und Agenten fragen die Instanz nach ihren Adressen** (Statusdatei oder Umgebung), statt Ports einzubauen. Die e2e-Tests der Beispiele laufen so parallel in jedem Worktree und in CI.
- `vite dev` und `mk dev` zeigen beim Start die Adressen, wie Vite seine URL. Feste Ports fallen weg, bis auf den Proxy von portless und das gemeinsame Relay.

## Bauen

`vite build` (oder `mk build`) schreibt `dist/` mit den Bundles und einer `minekube.json`: jedes Bundle mit Name, Plattform, Plattform-Version und SHA-256, dazu die Ziele. Wie die `wrangler.json`, die das Cloudflare-Plugin in seine Ausgabe legt, ist das die Einheit, die hochgeladen wird: Was getestet wurde, geht auch hoch.

## Versionen und Deployments

Das Modell ist das von Cloudflare Workers, mit Selektoren statt Prozent des Traffics:

| Cloudflare Workers | Minekube |
|---|---|
| **Version:** fester Stand aus Code und Einstellungen | **Version:** die Bundles eines Builds. Ihre ID ist der Hash der Bundles, dieselben Bundles sind dieselbe Version |
| **Deployment:** welche Versionen Traffic bekommen, höchstens zwei mit Anteil | **Deployment:** Selektor zeigt auf Version, beliebig viele nebeneinander. Ein Server läuft die Bundles aller Deployments, deren Selektor auf seine Labels passt; bei gleichem Bundle-Namen gewinnt das neuere |
| Version-Key für Affinität | Ein Server läuft immer genau eine Version je Bundle; Spieler auf einem Server sehen dieselbe |
| `wrangler deploy` | `mk deploy [ziel]`: bauen, hochladen, zuweisen |
| `wrangler versions upload` | `mk versions upload`: hochladen, ohne zuzuweisen |
| `wrangler versions deploy` | `mk versions deploy <id> [--batch 20%]` |
| `wrangler versions list`, `deployments list` | `mk versions list`, `mk deployments list` |
| `wrangler rollback` | `mk rollback [id]` |
| Kein Entfernen ohne den Worker zu löschen | `mk undeploy [ziel]`: Das Deployment endet, die Server behalten, was andere Deployments ihnen geben. Die Version bleibt |
| `--message`, `--tag` | dasselbe; ohne Angabe nimmt `mk deploy` Commit-Nachricht und Hash aus git |
| Versions-URLs | später `<version>.<netz>.g.minekube.net` zu einem Server, der genau diese Version läuft |
| 100 Versionen, sonst 30 Tage | die letzten 100 Versionen und alles, was zugewiesen ist; die Registry räumt ältere Bundles aus R2 |

Gebaut am 6. Dezember sind `mk deploy`, `mk versions upload|list|deploy`, `mk deployments list`, `mk rollback` und `mk undeploy`, mit `--message` und `--tag` (ohne Angabe Betreff und Hash des letzten Commits, 12 Zeichen, mit `-dirty` bei ungespeicherten Änderungen). Das Ziel steht in der Konfiguration; für einen einzelnen Lauf ersetzen `--bundle` (`mk deploy`, `mk versions upload`) und `--selector` (`mk deploy`, `mk versions deploy`, `mk rollback`, `mk undeploy`) die Bundles und den Selektor des Ziels, das Netzwerk kommt immer aus dem Ziel. Nennt `--selector` den Selektor eines anderen Ziels, sagt `mk`, dass es dessen Deployment ändert, denn ein Selektor hat ein Deployment. Jeder Befehl ist ein Aufruf der `MinekubeApi`, die CLI liest nur Konfiguration und `dist/minekube.json`: `mk versions upload` schickt die Bundles ohne Selektor (das Durable Object speichert sie mit `store`, ohne zuzuweisen), `mk versions deploy` und `mk rollback` nennen eine Version mit ihren ersten 12 Zeichen, das `Network`-Objekt löst sie unter allen seinen Versionen auf (`find`, Präfix-Suche im Storage, die auch Mehrdeutigkeit erkennt). Ein Rollback liest und weist in einem Aufruf des Objekts zu (`rollback`), damit ein gleichzeitiges Deploy davor oder danach kommt, nie dazwischen. Beide Methoden sind neu: `mk versions deploy` und `mk rollback` gehen im zweiten Deploy der Registry live, weil Durable Objects bis zu 5 Minuten alten Code behalten. Ein Rollback (`POST /v1/rollbacks`) geht ohne Angabe auf die Version zurück, die der Selektor vorher lief: Jede Zuweisung merkt sich ihre Vorgängerin, zweimal zurück ist wieder vorwärts, wie bei Wrangler. Ein Rollback bleibt ein Befehl, weil er einen Moment zurücksetzt und nicht in die Konfiguration gehört. Noch geplant: `--batch`, die Aufbewahrung der letzten 100 Versionen und Versions-URLs.

Eine Version gehört als Ganzes zu einem Selektor; Zuweisungen pro Bundle gibt es nicht. Sollen Bundles eines Projekts an verschiedene Server gehen, ist das ein Ziel pro Servergruppe mit seinen `bundles`: Jedes lädt eine eigene Version aus genau diesen Bundles hoch, ganz in der CLI, ohne Änderung an der API.

## Wie ein Server zu seinen Bundles kommt

Die Registry hält den Soll-Zustand; ein Server bekommt ihn bei jedem Verbinden und muss nichts nachholen.

- **Inhalt:** in R2 unter `networks/<netz>/bundles/<sha256>`, lesbar nur für Server des Netzwerks.
- **Versionen und Deployments:** im Durable Object des Netzwerks, `revision:<id>` (die Bundles mit ihren Hashes) und `assignment:<selektor>` (welche Version, seit wann, von wem).
- **Beim Verbinden:** Der Connector öffnet den Kontrollkanal zum Durable Object. Das rechnet aus den Deployments und den Labels des Servers die Bundles aus und schickt die Liste mit Hashes (`Bundles`).
- **Im Connector:** Er vergleicht die Hashes mit den Dateien in `plugins/Minekube/games/`, lädt nur, was fehlt oder anders ist, prüft den Hash und schreibt atomar. Was er selbst geschrieben hat und nicht mehr in der Liste steht, löscht er; welche Dateien das sind, steht in `.minekube-published.json`. Eine gleichnamige Datei, die er nicht geschrieben hat (etwa von `mk dev`), lässt er stehen und warnt.
- **In der Runtime:** Sie sieht die geänderte Datei, wertet die neue Version im Hintergrund aus und tauscht.
- **Im Betrieb:** Jede Änderung an einem Deployment geht sofort an alle verbundenen Server, und der Ablauf ist derselbe.
- **Ohne Registry:** Die Bundles liegen auf der Platte des Servers; er startet mit dem letzten Stand.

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

**2. Der Server meldet seinen Stand.** Der Connector sagt der Registry, welche Version läuft und ob eine wartet. Die Registry setzt daraus ein Label wie `minekube.com/update=pending`. Das Routing eines Netzwerks kann damit neue Spieler auf andere Server schicken, während die Runden zu Ende gehen; `mk deployments list` zeigt, wie viele Server schon die neue Version laufen und wie viele warten.

**3. In Wellen ausrollen.** `mk versions deploy <id> --batch 20%` weist die Version zuerst einem Teil der passenden Server zu. Die nächste Welle beginnt, wenn diese melden, dass die neue Version läuft. Läuft sie auf einem nicht an, hält die Welle an; zurück geht es mit `mk rollback`, später auch automatisch bei auffälligen Fehlern oder Joins. Aufgeteilt wird nach Servern, nicht nach Anfragen: Ein Server läuft eine Version, wie bei Cloudflares Version-Key.

Ein Neustart für ein Runtime-Update wartet genauso auf die Holds.

## Hostnamen und eigene Domains

Wie `routes` und `custom_domain` bei Cloudflare gehören sie zu einem Ziel.

- **Hostnamen unter dem Netzwerk:** `hostnames: ["arena"]` macht `arena.<netz>.g.minekube.net` zu einem Eintrag des Netzwerks, der auf den Selektor des Ziels zeigt. Ein Spieler, der ihn eintippt, landet auf diesen Servern. Beansprucht ein anderes Projekt im Netzwerk denselben Hostnamen, lehnt die Registry ab, statt still zu überschreiben.
- **Eigene Domains:** Der Minecraft-Handshake trägt den getippten Hostnamen, also reicht ein CNAME auf unseren Hostnamen. Die Registry prüft vorher, dass die Domain dem Netzwerk gehört (per DNS-Eintrag, wie Cloudflare), und das Relay ordnet fremde Hostnamen über eine Tabelle zu; heute schneidet es nur das Suffix ab. `mk deploy` sagt, welchen Eintrag man setzen muss, und schaltet nach der Prüfung.

Wie Namen, IPs und Relays zusammenhängen, steht in [network.md](network.md#namen-ips-und-relays).

### Der Eingang: ein Selektor statt eines festen Labels

*Entschieden am 6. Dezember, noch nicht gebaut.* Heute landet ein Spieler, der die Adresse eines Netzwerks eintippt, auf einer Instanz mit dem fest eingebauten Label `minekube.com/entry=true` (`apps/platform/api/src/Instances.ts`). Das ist eine Vorgabe von uns. Stattdessen hat jedes Netzwerk **Routen**: Hostname zu Selektor, und der Eingang ist die Route der blanken Adresse.

```ts
minekube({
  network: {
    routes: {
      "": "role=proxy",      // mein-netz.g.minekube.net
      arena: "game=arena",   // arena.mein-netz.g.minekube.net
    },
  },
})
```

- Ohne Angabe bleibt der Eingang `minekube.com/entry=true`; wer nichts einstellt, merkt keinen Unterschied.
- Die Routen gehören dem Netzwerk, nicht einem Spielprojekt: Sie stehen im Projekt mit den Proxy-Bundles (wie `examples/lobby`) oder werden per CLI gesetzt. Die `hostnames` eines Ziels sind Routen, die ein Projekt beansprucht; Konflikte lehnt die Registry ab.
- Die Registry speichert die Routen im Durable Object des Netzwerks, das Relay fragt sie wie heute die Eingänge ab und cacht sie.
- Wohin ein Spieler nach dem Eingang geht und was bei Kick, Ausfall oder Wartesaal passiert, entscheidet Effect-Code: heute die Proxy-Bundles in Velocity, später das Routing-Bundle aus [network.md](network.md#route-eine-frage-drei-antworten) für jede Netzwerkform. Das Relay führt keinen Code aus, es cacht Antworten und fällt auf die statischen Routen zurück.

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

## Reihenfolge

1. **Eine Zuweisung entfernen** (heute `mk undeploy`): gebaut am 6. Dezember, mit Integrationstest gegen die lokale Minekube API. Der Endpoint geht in einem zweiten Deploy live, weil Durable Objects bis zu 5 Minuten alten Code behalten.
2. **Konfiguration, Vite-Plugin und gemeinsamer Kern;** `mk build`, `mk deploy`, `mk versions`, `mk deployments`, `mk rollback`, `mk undeploy` ersetzen die alten Befehle. Template, Beispiele, `apps/networks/hub` und Docs im selben Umbau. Gebaut am 6. Dezember, dazu `registry` und `dev.join` in der Konfiguration und `--message` und `--tag` aus Schritt 5.
3. **`Paper.holdUpdates` und `Paper.updatePending`** in Runtime und SDK, `--deadline`.
4. **Stand vom Connector an die Registry,** das Label `minekube.com/update`, Fortschritt in `mk deployments list`.
5. **Wellen** mit `--batch` und Anhalten bei Fehlern; Aufbewahrung der letzten 100 Versionen. (`--message` und `--tag` kamen mit Schritt 2.)
6. **Routen:** der Eingang als Selektor, Hostnamen unter dem Netzwerk, dann **eigene Domains** mit Prüfung.
6a. **Dev-Instanzen mit Namen** (portless, lokales Relay auf 25565, keine festen Ports).
7. **`mk update`** und **`/minekube update`**.
8. **Vite+** für Lint und Tests, **Versions-URLs**, **HMR** in GraalJS.
