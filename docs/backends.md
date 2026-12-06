# Eigene Backends: Worker, Server und Networks

*Entschieden am 6. Dezember.* Wer ein größeres Network baut, braucht Code außerhalb der Server: Matchmaking, Freunde, Partys, Ranglisten, Shops, Orchestrierung von Servern. Dieser Code ist **ein ganz normales Cloudflare-Workers-Projekt** des Entwicklers, auf seinem eigenen Konto, mit Durable Objects, D1, Effect Cluster oder Workflows, wie er will. Minekube baut dafür kein eigenes Backend-Produkt und beschreibt Workers nicht neu. Minekube liefert die Primitive, damit ein Worker sicher mit Servern und Networks spricht, und fertige Beispiele zum Kopieren. Unser eigener Hub ist genau so ein Projekt.

## Die Wege zwischen Worker und Server

### 1. Der Server verbindet sich zum Worker (gebaut)

Bundles haben `fetch` und `WebSocket` (`packages/runtime/src/fetch.ts`, `webSocket.ts`); die Browser-Wand nutzt beides. Für Nachrichten in beide Richtungen hält ein Bundle eine WebSocket-Verbindung zu einem Durable Object, und über diese Verbindung schickt der Worker Befehle zurück („schick Spieler X in Match 7“).

- **Beide Seiten verbinden sich nach außen zu Cloudflare.** Der Server braucht keinen offenen Port und keinen Tunnel, wie beim Connector.
- **Typsicher mit Effect RPC.** Ein gemeinsames Modul beschreibt die Aufrufe als `RpcGroup` mit Schemas; der Durable Object ist der Server, das Bundle der Client. Beide Seiten sind Effect, eine Änderung bricht beim Typecheck.
- **Wiederverbinden** übernimmt das Bundle mit Effect-Schedules; der Durable Object kennt die verbundenen Server und ihre Labels.

### 2. Wer ruft an: Instanz-Tokens (gebaut)

Jedes Network ist ein OIDC-Issuer, `/n/<network>/jwks` listet die Schlüssel seiner Mitglieder, und jede Instanz hat ihren Ed25519-Schlüssel. Ein Bundle bekommt ein Token mit `Instance.token({ audience })` (`@minekube/runtime`, in jedem Plattform-Paket wie `Jvm`), ein `Effect<string, Instance.NoNetwork>`:

- **Ein kurzlebiges JWT, signiert mit dem Schlüssel der Instanz.** Issuer ist das Network, `sub` die Instanz-ID, `aud` der Empfänger (der Worker), dazu die Labels der Instanz. Die Runtime fragt den Connector, der den Schlüssel hält; der Schlüssel verlässt den Connector nie.
- **Der Worker prüft es gegen die öffentlichen Schlüssel des Networks** mit jeder JWT-Bibliothek, und weiß dann: Server `lobby-3` aus `mein-netz` mit diesen Labels. Im Bundle liegt kein Geheimnis, es gibt kein statisches Token.
- **API zuerst:** ein Endpunkt des Connectors für die Runtime, ein plattformfreier Aufruf im SDK, beschrieben in den Docs; lokal gegen `mk registry` genauso wie gegen die von Minekube.
- **Stand:** `mk_token` in der C-ABI des Connectors signiert (`packages/connector/src/token.rs`); `iss` ist `<Origin der Registry-URL des Connectors>/n/<network>`, wie die Registry ihr Discovery-Dokument ausstellt, `sub` und `kid` die Instanz-ID, `exp` 5 min nach `iat`, `labels` die eigenen aus `connector.json`, darüber die vom Invite oder der Trust-Regel vergebenen (die Registry schickt sie jetzt in `Welcome` mit) und `minekube.com/platform` und `/version`; die Region nicht, die kennt nur die Registry. Die Runtime reicht den Aufruf über `Host.instanceToken` und `com.minekube.runtime.Instance` durch, gesetzt vom Connector, solange er läuft. Ohne Network (kein Connector, nicht bestätigt, Datei statt Registry) gibt es `NoNetwork`; `Unclaimed` löscht das Network im Connector jetzt auch. Getestet: Rust-Einheitstests für die Form, `tools/minekube-cli/instance-token.test.ts` (Connector gegen eine eigene lokale Registry, geprüft mit `jose` gegen `/n/<network>/jwks`), und ein Fall in `apps/paper-runtime/test/runtime.e2e.ts` (über FFM, mit `jose`). CLI und `vite.config.ts` bleiben ohne Gegenstück, weil keins von beiden den Schlüssel eines Servers hat. Doku: „Authenticate servers to your backend“ unter Networks.
- **Spieler:** Was ein geprüfter Server über seine Spieler sagt, kann der Worker glauben. Spieler-Tokens für Website, Shop oder „Sign in with our server“ sind in `network.md` geplant.

### 3. Der Worker als Mitglied eines Networks (geplant)

Ein Worker, der das Network abfragen will (welche Arena-Server sind frei, welche Labels haben sie), braucht eine Identität ohne statisches Token. Er wird **selbst Mitglied des Networks**: ein eigener Schlüssel, Labels wie `role=backend`, aufgenommen mit Zustimmung wie jeder Server (Invite oder Claim-Code), nur ohne Minecraft. Dann

- ruft er die Registry-API mit eigenen Tokens auf,
- können Server seine Tokens gegen dieselben Schlüssel prüfen, wenn er sie anruft,
- und es bleibt ein einziges Modell für alles, was zu einem Network gehört.

Offen ist, wo der Worker seinen privaten Schlüssel hält (ein Secret des Workers, beim Beitritt erzeugt) und wie er ihn rotiert.

### 4. Ein Tunnel zum Server (später, nur bei Bedarf)

Den Server direkt ansprechen, ohne dass er eine Verbindung hält, ginge über den Connector, der ohnehin eine Leitung zum Relay hält, wie Cloudflare Tunnel für HTTP. Gebaut wird das erst, wenn Weg 1 irgendwo nicht reicht.

## Spieler verschieben

Der Worker entscheidet, der Server oder Proxy führt mit seiner echten API aus: Velocity mit `createConnectionRequest`, Paper mit Transfer. Das geplante Routing-Bundle ([network.md](network.md#route-eine-frage-drei-antworten)) stellt die Frage „wohin mit diesem Spieler?“ und kann dafür den Matchmaker des Networks fragen; seine Antworten bleiben Daten, die das Relay cacht.

## Ein Projekt, eine Konfiguration

`cloudflare()` und `minekube()` stehen nebeneinander in einer `vite.config.ts`; beide bauen auf Umgebungen der Environment API von Vite.

- `vite dev` startet den Worker lokal in `workerd` und das Bundle auf dem Dev-Server mit Live-Swap. Lokal ist Standard, lokal funktioniert wie entfernt.
- Deployt wird mit `wrangler deploy` (oder Alchemy) und `mk deploy`.
- Die Adresse des Workers ist Konfiguration des Bundles, lokal die von `workerd`, sonst die des Deployments.
- Noch zu prüfen: dass beide Plugins in einem Vite-Server zusammen laufen.

## Beispiele und Docs

- **`examples/friends`:** Worker mit Durable Object und D1, Paper-Bundle für die Lobby, Effect RPC, Instanz-Tokens. Grundlage für den Hub.
- **`examples/matchmaking`:** eine Warteschlange als Durable Object oder Effect-Cluster-Entity, Spieler verschieben per Proxy-Bundle.
- Ein Agent kopiert ein Beispiel und deployt es auf sein eigenes Cloudflare-Konto; nichts hängt an Minekubes Konto oder Domains.
- **Docs:** eine Seite „Backends on Cloudflare“ mit dem Muster (Effect RPC über WebSocket, Instanz-Token, Prüfung im Worker, Spieler verschieben), für alles andere ein Link zu den Docs von Cloudflare.

## Unser Hub

Der Hub ist genau so ein Projekt: ein Game-Bundle in jeder Lobby (Freunde, Partys, `/login`, später Befehle für Akua-Cluster oder eine Agent-Shell im Spiel), dahinter unser Worker mit eigener API und Datenbank, auf denselben öffentlichen Primitiven. Das folgt Grundsatz 7 und 8 in [network.md](network.md#grundsätze): Wir bauen auf derselben Basis wie alle, und was wir selbst ausrollen, läuft auf Cloudflare statt auf dem Server des Betreibers.

## Das Universe

Das gemeinsame Freunde-, Party- und Auffindbarkeitssystem über alle Networks ([philosophy.md](philosophy.md#das-minekube-universe-ein-gemeingut)) ist genau so gebaut: eine Komponente, die der Betreiber nach seiner Entscheidung in seine Lobby einbaut (`@minekube/universe`), und ein gemeinsamer Worker, den wir für alle Networks im Universe betreiben. Dieselbe Software ist die Reference Architecture für ein eigenes Freundesystem; `examples/friends` wird ihr Anfang.

## Reihenfolge

1. Instanz-Tokens: Connector-Endpunkt, Runtime, SDK, Docs, Test gegen die lokale Registry. Gebaut.
2. Ein Worker als Mitglied eines Networks.
3. `cloudflare()` neben `minekube()` in einer Konfiguration, lokal und deployt.
4. `examples/friends`, dann der Hub darauf.
5. Die Docs-Seite, dann `examples/matchmaking`.
