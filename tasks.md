# Offene Aufgaben

Die User Stories der ersten Version stehen in [docs/minekube-games.md](docs/minekube-games.md#die-erste-version), die Netzwerk-Schritte in [docs/network.md](docs/network.md#reihenfolge-und-versuche), der Bauplan für Connector, Relay und Registry in [docs/connector.md](docs/connector.md). Die Infrastruktur ist in [infra/](infra/AGENTS.md) mit Alchemy beschrieben, Stages `local`, `staging` und `prod`.

## Stand

- **Lokal:** `mk init`, `mk server`, `mk dev`, Tests, Replays, Devtools und MCP; Velocity-Netzwerke mit Labels und Selektoren; Connector, Relay und Registry.
- **Verteilung:** Jeder Build von `main`, der CI besteht, ist ein GitHub Release (Tag = Build) mit CLI, SDK-Paketen, Runtime-JARs und `manifest.json`. `bun add -g https://github.com/minekube/minekube/releases/latest/download/minekube-cli.tgz` installiert `mk`.
- **Staging** (`network.run.ts`, Cluster minekube-prod): Registry auf `registry.staging.minekube.net` (Worker, öffentlich per Access-Bypass), Relay auf `relay.staging.minekube.net`, Netzwerke auf `<netzwerk>.staging.minekube.net`, der Hub `play` auf `play.staging.minekube.net` (`apps/hub` auf dem Image `ghcr.io/minekube/minekube-paper`).
- **Keine festen Tokens:** Server treten per OIDC-Federation bei (Vertrauensregeln, `POST /v1/joins`, Kubernetes-Tokens mit Projektion). Betreiber der Registry sind die ServiceAccounts `relay` und `mk-admin` des Clusters.

## Reihenfolge

### A. Lokal anfangen, Freunde einladen (Story 2)

1. ~~**Pakete ohne npm.**~~ Erledigt: GitHub Releases aus CI (Job `release`).
2. **`mk` außerhalb des Monorepos.** Erledigt bis auf das Dev-Netzwerk: `mk server --network`, `relay` und `registry` brauchen das Relay-Programm je Plattform und die Registry (workerd) in der Verteilung.
3. **Production.** Staging läuft. Offen: die Domain für Netzwerke in Prod, dann die Stage `prod`. Beide naheliegenden Namen gehören heute Connect auf Fly.io: `*.minekube.net` und `<endpoint>.play.minekube.net` (die Endpoints, auch `play.minekube.net` selbst).
4. **Konten per Minecraft-Join.** Gebaut und auf Staging: eigene Lösung in Effect (`docs/network.md`, „Konten“), Codes vom Login-Server, `mk login`, `logout`, `whoami`, Netzwerke mit Besitzern (`mk network create`, `list`; `claim`, `trust`, `instances` als Besitzer). Der Hub gibt Spielern den Code (`/login`, [Log in]). Offen: Tokens für CI per GitHub-OIDC statt fester Schlüssel, Anmeldung im Web.
5. **Ein lokaler Dev-Server mit öffentlicher Adresse** über das Relay, ohne offenen Port: `mk server --join <netzwerk>`. Gebaut und gegen Staging geprüft: Der Server tritt bei, `<netzwerk>.staging.minekube.net` beantwortet den Status-Ping über das Relay, und der Login verlangt Verschlüsselung (Online-Modus). Ein Join mit echtem Konto steht aus.

### B. Von lokal nach Production (Story 3)

6. **Revisionen über die Registry.** Gebaut: `mk publish [-l selektor]`, `mk revisions`, Rollback mit `--revision`; Bundles in R2, Zuweisungen im `Network`-Objekt, Auslieferung über den Kontrollkanal, der Connector installiert wie `mk dev`. Offen: Zuweisung entfernen, Canary mit Anteil, `mk dev` gegen einen Server im Netzwerk (Entwicklungs-Revisionen bei jedem Speichern).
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

## Daneben

- **Bundles außerhalb des Ticks laden:** Ein Tausch parst und startet das Bundle auf dem Main-Thread. Auf dem Hub (250m CPU) blockierte das erste Laden des 988-KB-Bundles den Tick etwa 20 s (Watchdog-Dump, ICU-Initialisierung von GraalJS darin); ein Live-Tausch friert Spieler genauso ein. Parsen und Auswerten in einem eigenen Thread, nur das Starten auf dem Main-Thread.
- **Lokal mit portless:** Registry, Relay, Web und Daemon unter festen Namen statt Ports.
- **`mk` startet `alchemy dev`** für die Stage `local`.
- **Kleineres Paper-Image:** heute 1,6 GB mit dem vollen GraalVM-JDK.
- **`scene.e2e`:** Die Browser-Ansicht zeichnet ein leeres Bild.
- **Browser-Wand:** `examples/browser-wall`, Kitesurf rendert Webseiten auf eine Kartenwand, je Zuschauer eine eigene Seite. Ungetestet: echte Web-URLs, stark animierte Seiten.

## Website

- **minekube.com und Games-Docs:** Draft-PR [minekube/connect#216](https://github.com/minekube/connect/pull/216), Branch `docs/games`, Worktree `~/Developer/minekube/connect-games-docs`. Beim Deploy: Custom Domain `minekube.com` am Docs-Worker, die bestehende 302-Regel minekube.com → connect.minekube.com entfernen, `www` klären, Algolia auf minekube.com umstellen.
- **Kamera-Bundle auf games.minekube.com:** Wetter, Partikel und Himmel (`packages/view/camera/`) sind gebaut, live läuft noch die alte Kamera.
  1. `mk server` und den Camera-Client starten.
  2. Das Bundle in den laufenden Client installieren.
  3. In `infra` `bun run deploy` ausführen.
  4. `mk share Camera --relay https://games.minekube.com` mit geladener `infra/.env` neu starten.

## Ungetestet

- Login im Hub (`/login`, [Log in]) mit echtem Konto bis `mk login`.
- `mk server --join` mit echtem Client über das Staging-Relay.
- Ein Join mit echtem Account auf `play.staging.minekube.net` bis zur Begrüßung.
- Der Live-Tausch des Hub-Games auf Staging per Revision mit Spielern online (die Erstinstallation per Revision lief am 6. Dezember).
- Ein echter IP-Wechsel, zum Beispiel von WLAN auf Mobilfunk, während Spieler verbunden sind.
- Latenz und Last unter Linux sowie über den direkten Pfad ohne Relay.
- Der Timer für Bestätigungscodes, live statt im Unit-Test.
- Ein Cache im Connector für das Nachschlagen von Selektoren: den Routen-Cache des Relays in eine gemeinsame Crate ziehen.
