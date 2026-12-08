# Offene Aufgaben

Die User Stories der ersten Version stehen in [docs/minekube-games.md](docs/minekube-games.md#die-erste-version), die Netzwerk-Schritte in [docs/network.md](docs/network.md#reihenfolge-und-versuche), der Bauplan für Connector, Relay und Registry in [docs/connector.md](docs/connector.md), Projekt-Konfiguration, Ausrollen und Updates in [docs/projects.md](docs/projects.md). Die Infrastruktur ist in [infra/](infra/AGENTS.md) mit Alchemy beschrieben, Stages `local`, `staging` und `prod`.

## Stand

- **Lokal:** `mk init`, `mk server`, `mk dev`, Tests, Replays, Devtools und MCP; Velocity-Netzwerke mit Labels und Selektoren; Connector, Relay und die Minekube API.
- **Verteilung:** Jeder Build von `main`, der CI besteht, ist ein GitHub Release (Tag = Build) mit CLI, SDK-Paketen, Runtime-JARs und `manifest.json`. `bun add -g https://github.com/minekube/minekube/releases/latest/download/minekube-cli.tgz` installiert `mk`.
- **Staging** (`network.run.ts`, Cluster minekube-prod): Minekube API auf `api.staging.minekube.com` (Worker, öffentlich per Access-Bypass), Relay auf `relay.staging.minekube.net`, Netzwerke auf `<netzwerk>.staging.minekube.net`, der Hub `play` auf `play.staging.minekube.net` (`apps/networks/hub` auf dem Image `ghcr.io/minekube/minekube-minestom`).
- **Keine festen Tokens:** Server treten per OIDC-Federation bei (Vertrauensregeln, `POST /v1/joins`, Kubernetes-Tokens mit Projektion). Betreiber der Minekube API sind die ServiceAccounts `relay` und `mk-admin` des Clusters.

## Reihenfolge

### A. Lokal anfangen, Freunde einladen (Story 2)

1. ~~**Pakete ohne npm.**~~ Erledigt: GitHub Releases aus CI (Job `release`).
2. **`mk` außerhalb des Monorepos.** Erledigt bis auf das Dev-Netzwerk: `mk server --network`, `relay` und `api` brauchen das Relay-Programm je Plattform und die Minekube API (workerd) in der Verteilung.
3. **Production.** Staging läuft. Die Domain ist entschieden: Netzwerke unter `<netzwerk>.g.minekube.net`, der Hub auf `play.g.minekube.net`, die Minekube API auf `api.minekube.com`; `*.minekube.net` und `*.play.minekube.net` bleiben bei Connect. Offen: die Stage `prod` mit dieser Domain.
4. **Konten per Minecraft-Join.** Gebaut und auf Staging: eigene Lösung in Effect (`docs/network.md`, „Konten“), Codes vom Login-Server, `mk login`, `logout`, `whoami`, Netzwerke mit Besitzern (`mk network create`, `list`; `claim`, `trust`, `instances` als Besitzer). Der Hub gibt Spielern den Code (`/login`, [Log in]). Offen: Tokens für CI per GitHub-OIDC statt fester Schlüssel, Anmeldung im Web.
5. **Ein lokaler Dev-Server mit öffentlicher Adresse** über das Relay, ohne offenen Port: `mk server --join <netzwerk>`. Gebaut und gegen Staging geprüft: Der Server tritt bei, `<netzwerk>.staging.minekube.net` beantwortet den Status-Ping über das Relay, und der Login verlangt Verschlüsselung (Online-Modus). Ein Join mit echtem Konto steht aus.

### B. Von lokal nach Production (Story 3)

6. **Versionen über die Registry.** Gebaut: der Stack als Konfiguration (`alchemy.run.ts` mit `@minekube/alchemy`, am 8. Dezember; `@minekube/vite`, `vite.config.ts` als Konfiguration, `mk build` und die Ziele sind ersetzt), Bauen mit Vite und Rolldown unter Bun, `mk dev` als `alchemy dev`, `mk deploy`, `mk plan`, `mk destroy`, `mk versions list|deploy`, `mk deployments list`, `mk rollback`, `mk undeploy` als Ansichten der API (6. Dezember; `mk versions deploy` und `mk rollback` lösen im `Network`-Objekt auf und rollen zurück); Bundles in R2, Deployments im `Network`-Objekt, Auslieferung über den Kontrollkanal, der Connector installiert wie `mk dev`. Als Nächstes, in dieser Reihenfolge ([docs/projects.md](docs/projects.md#reihenfolge)):
   1. Kontrollierte Updates: `Paper.holdUpdates`, `Paper.updatePending`, `--deadline`.
   2. Stand vom Connector an die Registry, Label `minekube.com/update`, Fortschritt in `mk deployments list`.
   3. Wellen (`--batch`), Aufbewahrung der letzten 100 Versionen.
   4. Eigene Domains mit Prüfung (Routen und Hostnamen unter dem Netzwerk sind gebaut).
   5. `mk dev` gegen einen Server im Netzwerk (Entwicklungs-Versionen bei jedem Speichern).
7. **Server, die selbst beitreten.** Gebaut und auf Staging im Einsatz (der Hub). Labels aus Regel und Einladung sind gebaut (`--labels`). Offen: Instanz-Tokens im SDK signieren, Schlüssel des Netzwerks.
8. **Akua-Paket mit der Minekube-Runtime.** `akua-paper-server/` im Skill (`references/production.md`) nutzt noch das Connect-Plugin und `<endpoint>.play.minekube.net`. Umstellen auf das Image `ghcr.io/minekube/minekube-paper`, Beitritt per Einladung (`mk network invite`, gebaut: Akua-Cluster haben keinen öffentlichen Issuer) und Labels; `infra/src/Hub.ts` zeigt, wie ein Server damit läuft. Das Hosting-Kapitel der Docs zeigt es.

### C. Spieler zuerst (Story 1)

9. **`Route.Hold` im Relay** für Neustarts und Wecken.
10. **Hub:** läuft auf Staging mit Begrüßung. Offen: `/create`, Prompt mit Einmal-Code per `copy_to_clipboard`, `/invite`, Browser für Netzwerke mit `minekube.com/public=true`; danach `play.minekube.net` in Prod.
11. **Pool für eigene Server**, mit Schlafen und Wecken. Offen: Minekube-Pool auf einem Akua-Cluster oder ein Akua-Trial-Server je Spieler, und was ein kostenloser Server kostet.

### D. Später

12. Eigene Routing-Bundles auf Cloudflare, `Transfer` mit signiertem Cookie.
13. Gehostete Agents über Akua (OpenCode), mit angemeldetem CLI und Plattform-API.
14. Ideal-Ausbau aus [network.md](docs/network.md#reihenfolge-und-versuche): Proxy-Betriebsart, Bedrock, iroh im Client, Anycast.
15. **Bewusst nach dem Alchemy-Umbau (8. Dezember):**
    - Der Akua-Provider für Alchemy kommt von Akua, generiert aus Akuas OpenAPI-Dokument wie Akuas CLI und SDK; nichts davon wird hier von Hand geschrieben. Danach: der Cloud Games Host als Akua-Package und Stacks mit `Akua.Cluster`, `Akua.NodePool`, `Akua.Install`.
    - Akua in CI: wartet auf OIDC-Federation bei Akua; lokal nutzt der Provider die eigene Session des Nutzers.
    - Paper-Plugins typisiert im Stack (`plugins`).
    - `DELETE /v1/networks/:network` mit Tombstone, reserviertem Namen und behaltenen Volumes, nur für den Besitzer.
    - Versionen unabhängig vom Network (`POST /v1/versions`, `POST /v1/networks/:network/deployments`).
    - Eine Rolle `viewer`, falls Bedarf; `MINEKUBE_OPERATORS` setzt bis dahin nur den ersten Admin auf.
    - Die Referenz der Minekube API generiert aus den `HttpApi`-Definitionen (siehe „Docs nach Produkten“).
    - `mk profile` für die Server eines Stacks: Der Profiler (`mk profile`, `Control.kt`) misst bisher nur den Dev-Server von `mk server`, ein Endpunkt je Slot. Die Instanzen, die `mk dev` auf dem Dev-Host startet, bekommen keinen; dafür braucht jede Entwicklungsinstanz einen eigenen Endpunkt, den der Daemon nach Instanz wählt, und dann wieder die Taste `p` in `mk dev`.
    - Das `bun.lock` der Vorlage (`apps/cli/template/bun.lock`) nennt noch `@minekube/vite`; neu erzeugen mit den Paketen eines Release.

## Daneben

- **Updates der Plattform** ([docs/projects.md](docs/projects.md#updates-der-plattform)): `mk update` nach dem Vorbild der Akua-CLI (neueste Version über `releases/latest`, SHA-256 aus dem Manifest, `bun add -g`), `/minekube update` für die Runtime auf jedem Setup über `plugins/update/` und einen Neustart, der auf die Holds der Spiele wartet.
- **Vite+** für Lint und Tests, sobald `vp lint` die `effecttsgo`-Regeln lädt.
- **Minekube API statt Registry** (entschieden am 6. Dezember), direkt nach den Instanz-Tokens: nach außen eine API für alle Networks, `api.minekube.com` (Staging `api.staging.minekube.com`), Bereiche nach Pfad (`/v1/networks/<netz>/instances`, `…/deployments`, Accounts, Identität mit dem Issuer unter `/n/<netz>/`), dahinter je Bereich eine eigene `HttpApiGroup` mit eigenen Durable Objects, erst ein Worker, bei Bedarf mehrere hinter demselben Host per Service Bindings. Umbenennen ohne Altlasten: `registry` → `api` in der Konfiguration, `MINEKUBE_API`, `--api`, `mk api` lokal. „Registry“ heißt nur noch der Teil, der Instanzen, Networks und Labels kennt. Domains: `minekube.com` für alles, was wir betreiben (Website, Docs, API), `minekube.net` für Adressen von Spielern und Inhalte von Nutzern (Networks, Relays, Connect); Staging zieht dafür nach `staging.minekube.com`, auch die Website. Die URL bleibt Konfiguration für Self-Hoster. **Umbenannt am 6. Dezember:** `apps/platform/api` (Worker `Api`, per `Alchemy.renamedFrom("Registry")` mit denselben Durable Objects), `MinekubeApi`, `api`, `MINEKUBE_API`, `--api`, `mk api`, `"directory": {"api": …}` in `connector.json`; Staging auf `api.staging.minekube.com`, die Website auf `staging.minekube.com`. Offen: Bereiche nach Pfad mit je einer `HttpApiGroup` (heute Gruppen nach Aufrufer: `instance`, `join`, `relay`, `admin`, `issuer`, `login`, `session`, `account`).
- **Docs nach Produkten** (entschieden am 6. Dezember, abgeglichen mit `cloudflare-docs`, nach der Minekube API; umgesetzt am 6. Dezember): Ein Produkt ist das erste Segment der URL mit eigener Sidebar; ein Verzeichnis ordnet Produkte Gruppen zu, auch mehreren. Gruppen sind Menü und Verzeichnis, keine URL-Ebene. Ein Produkt ist eine Fähigkeit, die man allein nutzen kann und mit Namen nennt, mit eigener API-Gruppe, Konfiguration und Limits; Produkt, API-Gruppe und Modul im Code haben dieselben Grenzen. Die Minekube API ist kein Produkt, sondern eine Referenz, nach Produkten gegliedert. Gebaut: `apps/platform/website/src/content/directory/*.yaml` (ein Produkt je Datei, gelesen von `src/directory.ts`), eine Sidebar je Produkt in `src/sidebars.ts`, Produktmenü im Header nach Gruppen und `/products/` aus dem Verzeichnis, Redirects für alles Verschobene in `src/redirects.ts`. Gruppen und Produkte: Connect (Connect `/guide/`, Networks `/networks/`, Relays `/relays/`), Identity (Identity `/identity/`: Instanz-Schlüssel, Issuer, Instanz-Tokens, Trust-Regeln; Accounts `/accounts/`), Games (Games `/games/` mit dem Stack des Projekts unter `/games/configuration/`, Deployments `/deployments/`, Clients `/clients/`, `mk` CLI), Cloud (ein Produkt, Abschnitte schon unter `/cloud/servers/`, `/cloud/clusters/`, `/cloud/packages/`), Platform (Fundamentals `/fundamentals/` mit Übersicht, Konzepten, Glossar, Limits, Performance, Open Source; Minekube API `/api/`; `mk` CLI `/cli/`, auch in Games). Offen: die Referenz der Minekube API generiert aus den `HttpApi`-Definitionen, nach Produkten gegliedert (`/api/` ist bisher nur die Konzeptseite; wartet auf „Minekube API statt Registry“, denn die heutigen Gruppen `instance`, `join`, `relay`, `admin`, `issuer`, `login`, `session`, `account` haben noch nicht die Grenzen der Produkte, `admin` mischt Networks, Trust-Regeln und Deployments); Routing als eigenes Produkt (heute „Entry and routing“ in Networks); Reference architectures und Universe, sobald es Inhalt gibt; Learning paths; die geänderte `algolia-crawler.config.js` (Produkt je erstem URL-Segment, `lvl0` mit Produktnamen) von Hand im Algolia-Dashboard eintragen; Deploy auf Staging.
- **Minekube Universe** (Arbeitstitel, [docs/philosophy.md](docs/philosophy.md#das-minekube-universe-ein-gemeingut)): Freunde, Partys, Auffindbarkeit und Identität über alle Networks, eine bewusste Wahl bei `mk network create`, `@minekube/universe` als Komponente für die Lobby, ein gemeinsamer Worker; baut auf `examples/friends` auf.
- **Eigene Backends** ([docs/backends.md](docs/backends.md)): Instanz-Tokens, die neue Mitgliedschaft (ein Eintrag pro Schlüssel mit Aufnahme-Epoche, `mk instances remove`, Regeln für andere Networks mit `--network-issuer`), `examples/friends` (Worker und Bundle in einem Stack) sind auf `main` und auf Staging (6. Dezember). Offen: ein Worker als Mitglied eines Networks, der Hub auf `examples/friends`, Docs-Seite „Backends on Cloudflare“, `examples/matchmaking`. Auf Staging noch prüfen: eine Regel mit `--network-issuer` auf ein Network derselben Registry liest deren JWKS auf Cloudflare (lokal in workerd geht es).
- **Dev-Instanzen mit Namen** ([docs/projects.md](docs/projects.md#mehrere-dev-instanzen-namen-statt-ports)): der Name der Stage (Standard: Ordnername), portless für die HTTP-Dienste, ein gemeinsames lokales Relay auf 25565 routet `<name>.localhost` nach Handshake-Hostname, keine festen Ports, Tests lesen Adressen von der Instanz.
- **Cloud Games** ([docs/cloud-games.md](docs/cloud-games.md), Entwurf vom 6. Dezember): `Instances.allocate`/`release`/`watch` als einzige Laufzeit-Primitive in der Minekube API, Vorlagen aus den Bundles abgeleitet oder in `servers`, Starten als Entscheidung im Code des Networks, Hosts als Controller (Prozess, Docker, Kubernetes, Agones, Fly, Pterodactyl; jeder kann einen schreiben), Kapazität als Einstellung des Networks, Wecken über Relay und Wartesaal. **Minestom ist eine Plattform** (6. Dezember): `Minestom.Bundle` und die Minestom-Version im Stack, `@minekube/minestom` und `@minekube/minestom-types` (auch über `mk types`), `apps/runtimes/minestom` auf `runtime-core` (Minestom als Programm mit der Runtime, Welten nur als `Instance`s der Spiele, Spieler ohne Instanz werden mit Meldung getrennt), `mk server` (von selbst in einem Projekt nur aus Minestom-Bundles, sonst `--platform minestom`) und `mk dev`, der Connector über Loopback-Verbindungen und Minestoms öffentliche `ConnectionFactory` (ohne Änderung an Minestom), das Image `ghcr.io/minekube/minekube-minestom`, die Doku unter `/games/write/minestom`. Minestom kommt mit allem, was es lädt, aus Maven Central (Gradle-Metadaten, sonst POM, wie Gradle aufgelöst). Gepinnt ist `2026.12.07a-26.3` (7. Dezember), Minestoms erstes Release für Minecraft 26.3 (Protokoll 777), die Version unserer Clients und der Fabric-Runtime; `2026.12.05a-26.2` bleibt als Image. Als Nächstes die Primitive mit dem Prozess-Host für `mk dev`. Offen: `mk init --minestom`, wo der Code des Networks läuft, was bei voller Kapazität passiert, die Felder einer Vorlage.
- **Routen statt Entry-Label** ([docs/projects.md](docs/projects.md#routen-hostnamen-und-eigene-domains), gebaut am 8. Dezember): `Minekube.Route`, `PUT /v1/networks/:network/routes/:hostname`, `mk route`; der Eingang ist die Route `@`. Später das Routing-Bundle in Effect.
- **Spec und `Minekube.Instance`** ([docs/cloud-games.md](docs/cloud-games.md#drei-ebenen), gebaut am 8. Dezember): `Paper.spec` und `Minestom.spec`, die Standard-Spec mit Fähigkeiten des Hosts, `properties`, `wake: "always"` per Freigabe; keine Arten, Vorlagen oder Flotten von uns.
- **Freigaben und Limits** ([docs/cloud-games.md](docs/cloud-games.md#freigaben-und-limits-einwilligung-von-beiden-seiten), gebaut am 8. Dezember, Schritt B): Rechte sagen wer, eine Freigabe ist Daten mit Limits und `until`; gewünschter und wirksamer Zustand mit Bedingungen (`WakeLimited`, `OverQuota`, `NoGrant`, `GrantExpired`); `priority` je Instanz bei schrumpfendem Kontingent. Offen: ein geordnetes Stoppen auf Entzug (der Host räumt noch auf, wie bei einem verschwundenen Network), `mk hosts use` als eigener Befehl (heute `mk access add uses host:<id>`).
- **Zugriff** ([docs/network.md](docs/network.md#zugriff-und-rollen-minekubepermissions), entschieden am 8. Dezember): `Minekube.Access` und `Oidc` auf `@minekube/permissions`, `mk access`; Hosts gehören Konten und weisen sich mit eigenem Schlüssel aus, gebaut am 8. Dezember als Schritt B ([docs/cloud-games.md](docs/cloud-games.md#hosts-gehören-konten)). Beim nächsten Deploy: die Schritte in [infra/AGENTS.md](infra/AGENTS.md) (zwei Deploys für die neuen Durable-Object-Methoden, der Host meldet sich mit einem Code an, die Rolle `host` des Operators entfällt).
- **Docs-Seite „Wie ein Projekt wächst“** ([docs/projects.md](docs/projects.md#wie-ein-projekt-wächst)): sobald Instanzen, Routen und Zugriff gebaut sind, mit je einem Beispiel im Repository, das Tests ausführen.
- **Kleineres Paper-Image:** heute 1,6 GB mit dem vollen GraalVM-JDK.
- **`scene.e2e`:** Die Browser-Ansicht zeichnet ein leeres Bild.
- **GraalJS nur bei Bedarf:** Das Minekube-Plugin ist eins pro Plattform, modular. Ein Server nur mit Connect lädt weder die JS-Engine noch ihre Bibliotheken: Paper löst sie heute über `libraries` in `plugin.yml` bei jedem Start auf, künftig ein Plugin-Loader, der sie erst auflöst, wenn ein Bundle da ist (auf Velocity entsprechend). Vorher messen: Größe der Bibliotheken, Speicher einer leeren Engine.
- **HTTP auf Netzwerk-Domains:** Wer `<netzwerk>.g.minekube.net` oder die Domain eines Spiels im Browser öffnet, landet auf der Seite des Netzwerks im Minekube-Browser (Effect UI). Das Relay antwortet selbst, weil `g.minekube.net` nicht über Cloudflares Proxy läuft: auf Port 80 ein Redirect, auf 443 mit einem Wildcard-Zertifikat per DNS-01. Ziel und Domains sind Konfiguration, damit Self-Hoster und Forks ihre eigenen setzen.
- **Relay-Logs:** TLS-Scanner auf der nackten IP des Relays erscheinen als ERROR von iroh (falsches SNI, keine gemeinsame Cipher, `Parse(Method)`). Harmlos; gezielt leiser filtern, ohne echte Fehler zu verdecken.
- **Client-Runtime (Fabric):** generische Bausteine `onTick` und „Screen geöffnet“, damit Bots auf Ereignisse warten statt alle 100 ms abzufragen.
- **Befehle mit Typen:** eine Befehls-API für Paper und Velocity, Argumente als Effect Schema mit Vorschlägen pro Argument; auf Velocity ein echter Brigadier-Baum, auf Paper parst dasselbe Schema den Text der CommandMap (Paper nimmt Brigadier-Befehle nur beim Start des Plugins an). `Velocity.command` bekommt Argumente und Vorschläge wie `Paper.command`. Die Runtime erklärt im Log, wenn eine `Java.extend`-Klasse an „Multi threaded access“ scheitert.
- **Den echten Client streamen** ([docs/live-view.md](docs/live-view.md#den-echten-client-streamen)): Schritt 1, `mk client --stream` in die Devtools, nach dem Vite-Plugin.
- **Browser-Wand:** `examples/browser-wall`, Kitesurf rendert Webseiten auf eine Kartenwand, je Zuschauer eine eigene Seite. Ungetestet: echte Web-URLs, stark animierte Seiten.

## Website

- **minekube.com aus `apps/platform/website`:** Staging läuft auf `staging.minekube.com` (`infra/website.run.ts`). Prod nur mit dem Go des Owners: `bun run website:deploy` mit `--adopt` übernimmt die Wrangler-Worker, `minekube.dev` und `www.minekube.dev` werden Aliasse, Algolia auf die neue Struktur prüfen.
- **Connect-Repo aufräumen:** PR, der `.web` und `docs-deploy.yml` entfernt; [minekube/connect#216](https://github.com/minekube/connect/pull/216) mit Verweis aufs Monorepo schließen.
- **Aufräumen auf Staging:** der verwaiste Ordner `/data/plugins/MinekubeGames/` auf dem Volume des Hubs, das Test-Netzwerk `joinprobe`. Die Migration der Registry (`apps/platform/api/src/Migrate.ts`) entfernen, sobald jedes Network-Objekt auf Staging einmal geweckt wurde (`mk instances --network <name>` für jedes).
- **Kamera-Bundle auf games.minekube.com:** Wetter, Partikel und Himmel (`packages/sdk/view/camera/`) sind gebaut, live läuft noch die alte Kamera.
  1. `mk server` und den Camera-Client starten.
  2. Das Bundle in den laufenden Client installieren.
  3. In `infra` `bun run deploy` ausführen.
  4. `mk share Camera --relay https://games.minekube.com` mit geladener `infra/.env` neu starten.

## Ungetestet

- Die e2e-Tests von Launcher und Browser-Wand nach dem Lint-Umbau (sie brauchen den Dev-Server auf 25569 mit diesen Games); die Paper-Runtime-e2e liefen auf einem eigenen Server durch.
- Der Live-Tausch ohne Hänger auf dem Hub selbst (lokal gemessen: 138 ms bei der Installation, 39 ms beim Tausch statt 1,8 s).
- Login im Hub (`/login`, [Log in]) mit echtem Konto bis `mk login`.
- `mk server --join` mit echtem Client über das Staging-Relay.
- Ein Join mit echtem Account auf `play.staging.minekube.net` bis zur Begrüßung.
- Der Live-Tausch des Hub-Games auf Staging per Revision mit Spielern online (die Erstinstallation per Revision lief am 6. Dezember).
- Ein echter IP-Wechsel, zum Beispiel von WLAN auf Mobilfunk, während Spieler verbunden sind.
- Latenz und Last unter Linux sowie über den direkten Pfad ohne Relay.
- Der Timer für Bestätigungscodes, live statt im Unit-Test.
- Ein Cache im Connector für das Nachschlagen von Selektoren: den Routen-Cache des Relays in eine gemeinsame Crate ziehen.
