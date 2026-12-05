# Offene Aufgaben

Die Reihenfolge der großen Schritte steht in [docs/network.md](docs/network.md#reihenfolge-und-versuche), der Bauplan für Schritt 2 in [docs/connector.md](docs/connector.md).

## Deployen

- **Kamera-Bundle auf games.minekube.com:** Wetter, Partikel und Himmel (`packages/view/camera/`) sind gebaut, live läuft noch die alte Kamera. Ablauf:
  1. `mk server` und den Camera-Client starten.
  2. Das Bundle in den laufenden Client installieren.
  3. In `infra` `bun run deploy` ausführen.
  4. `mk share Camera --relay https://games.minekube.com` mit geladener `infra/.env` neu starten.
- **Registry auf Cloudflare:** `bun run network:plan` und `bun run network:deploy` in `infra` sind noch nie gelaufen. Bisher läuft die Registry nur lokal.
- **Relay auf einem VPS:** Es gibt noch keinen Server und kein Deployment. Bisher läuft das Relay nur lokal über `mk server --network`.

## Ungetestet in Schritt 2

- Der CI-Job `natives`, der den Connector für alle Plattformen baut.
- Ein echter IP-Wechsel, zum Beispiel von WLAN auf Mobilfunk, während Spieler verbunden sind.
- Latenz und Last unter Linux sowie über den direkten Pfad ohne Relay.
- Ein vollständiger TLS-Handshake gegen eine `https`-Registry.
- Der Timer für Bestätigungscodes, live statt im Unit-Test.
- Ein Cache im Connector für das Nachschlagen von Selektoren.

## Nächste Schritte

3. `mk publish`
4. Route und Wartesaal
5. Hub
