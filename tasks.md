# Offene Aufgaben

Die User Stories der ersten Version stehen in [docs/minekube-games.md](docs/minekube-games.md#die-erste-version), die Netzwerk-Schritte in [docs/network.md](docs/network.md#reihenfolge-und-versuche), der Bauplan für Connector, Relay und Registry in [docs/connector.md](docs/connector.md).

## Reihenfolge

### A. Lokal anfangen, Freunde einladen (Story 2)

1. **Pakete ohne npm.** CI baut die Verteilung bei jedem Push auf `main` (Job `distribution`, `dist/<build>/` mit `manifest.json`, CLI, SDK-Paketen und Runtime-JARs, Aufbau im `minekube-monorepo`-Skill unter „Releases“). Offen: sie unter einer öffentlichen URL ausliefern (R2 und ein kleiner Worker, `<host>/<build>/…` und ein `latest`), dann `--dist <host>` in CI, damit das CLI sie ohne `MINEKUBE_DIST` findet. Das CLI kommt dann mit `bun add -g <host>/latest/minekube-cli.tgz`.
2. **`mk` außerhalb des Monorepos.** Erledigt bis auf das Dev-Netzwerk: Ein Release des CLI (`bun run dist`, CI-Artefakt `distribution`) lebt in `~/.minekube`, lädt GraalVM, Paper und die Runtime-JARs seiner Version aus `MINEKUBE_DIST` und prüft sie gegen sein Manifest; `bun run test:release` beweist es. Offen: `mk server --network` außerhalb des Monorepos braucht das Relay-Programm je Plattform und die Registry (workerd) in der Verteilung.
3. **Production-Infrastruktur.** Registry mit `bun run network:deploy` in `infra`, ein Relay auf einem Hetzner-VPS (Programm aus CI, systemd, TLS per ACME, Wildcard-DNS). Offen: die Domain für Netzwerke.
4. **Konten per Minecraft-Join.** Better Auth auf Workers mit D1 als Kontenspeicher. `mk login`: Geräteanmeldung, bestätigt per Join im Online-Modus und klickbarem [Bestätigen] im Chat. Tokens für CI. Der Login-Server ist ein Minekube-Netzwerk, gebaut mit dem öffentlichen SDK.
5. **Ein lokaler Dev-Server mit öffentlicher Adresse** über das Relay, ohne offenen Port.

### B. Von lokal nach Production (Story 3)

6. **Revisionen über die Registry.** Bundle mit Hash in R2, Zuweisung an einen Selektor im Durable Object, Auslieferung über den Kontrollkanal des Connectors, Installation wie bei `mk dev`. Daraus werden zwei Befehle: `mk dev` gegen einen Server im Netzwerk (Entwicklungs-Revisionen bei jedem Speichern) und `mk publish -l …` (feste Revision, Rollback durch erneutes Zuweisen).
7. **Server, die selbst beitreten, per OIDC-Federation:** Jedes Netzwerk ist ein OIDC-Issuer ([network.md](docs/network.md#jedes-netzwerk-ist-ein-oidc-issuer)). Ein Server zeigt das Token seiner Umgebung (Kubernetes-Service-Account, GitHub Actions), eine Vertrauensregel des Netzwerks gibt ihm Mitgliedschaft und Labels, ohne Secret von uns. Dazu Discovery und JWKS je Netzwerk und Instanz-Tokens, die die Instanz mit ihrem Schlüssel selbst signiert. Offen: ob Akua-Cluster ihren Service-Account-Issuer öffentlich anbieten.
8. **Akua-Paket mit der Minekube-Runtime.** Startpunkt ist `akua-paper-server/` im Skill (`references/production.md`), erweitert um Runtime-JAR und Beitritt per Token. Das Hosting-Kapitel der Docs zeigt es.

### C. Spieler zuerst (Story 1)

9. **`Route.Hold` im Relay** für Neustarts und Wecken.
10. **Hub `play.minekube.net`:** `/create`, Prompt mit Einmal-Code per `copy_to_clipboard`, `/invite`, Browser für Netzwerke mit `minekube.com/public=true`.
11. **Pool für eigene Server**, mit Schlafen und Wecken. Offen: Minekube-Pool auf einem Akua-Cluster oder ein Akua-Trial-Server je Spieler, und was ein kostenloser Server kostet.

### D. Später

12. Eigene Routing-Bundles auf Cloudflare, `Transfer` mit signiertem Cookie.
13. Gehostete Agents über Akua (OpenCode), mit angemeldetem CLI und Plattform-API.
14. Ideal-Ausbau aus [network.md](docs/network.md#reihenfolge-und-versuche): Proxy-Betriebsart, Bedrock, iroh im Client, Anycast.

## Website

- **minekube.com und Games-Docs:** Branch `docs/games` im Connect-Repo, Worktree `~/Developer/minekube/connect-games-docs`. Beim Deploy: Custom Domain `minekube.com` am Docs-Worker, die bestehende 302-Regel minekube.com → connect.minekube.com entfernen, `www` klären, Algolia auf minekube.com umstellen.
- **Kamera-Bundle auf games.minekube.com:** Wetter, Partikel und Himmel (`packages/view/camera/`) sind gebaut, live läuft noch die alte Kamera.
  1. `mk server` und den Camera-Client starten.
  2. Das Bundle in den laufenden Client installieren.
  3. In `infra` `bun run deploy` ausführen.
  4. `mk share Camera --relay https://games.minekube.com` mit geladener `infra/.env` neu starten.

## Ungetestet in Schritt 2

Auf dem Relay-VPS nachholen, sobald er läuft:

- Ein echter IP-Wechsel, zum Beispiel von WLAN auf Mobilfunk, während Spieler verbunden sind.
- Latenz und Last unter Linux sowie über den direkten Pfad ohne Relay.
- Ein vollständiger TLS-Handshake gegen eine `https`-Registry.
- Der Timer für Bestätigungscodes, live statt im Unit-Test.
- Ein Cache im Connector für das Nachschlagen von Selektoren: den Routen-Cache des Relays in eine gemeinsame Crate ziehen.
