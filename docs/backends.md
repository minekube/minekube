# Eigene Backends: Worker, Server und Networks

*Entschieden am 6. Dezember.* Wer ein größeres Network baut, braucht Code außerhalb der Server: Matchmaking, Freunde, Partys, Ranglisten, Shops, Orchestrierung von Servern. Dieser Code ist **ein ganz normales Cloudflare-Workers-Projekt** des Entwicklers, auf seinem eigenen Konto, mit Durable Objects, D1, Effect Cluster oder Workflows, wie er will. Minekube baut dafür kein eigenes Backend-Produkt und beschreibt Workers nicht neu. Minekube liefert die Primitive, damit ein Worker sicher mit Servern und Networks spricht, und fertige Beispiele zum Kopieren. Unser eigener Hub ist genau so ein Projekt.

## Die Wege zwischen Worker und Server

### 1. Der Server verbindet sich zum Worker (gebaut, im Beispiel `examples/friends`)

Bundles haben `fetch` und `WebSocket` (`packages/sdk/runtime/src/fetch.ts`, `webSocket.ts`); die Browser-Wand nutzt beides. Für Nachrichten in beide Richtungen hält ein Bundle eine WebSocket-Verbindung zu einem Durable Object, und über diese Verbindung schickt der Worker Befehle zurück („schick Spieler X in Match 7“).

- **Beide Seiten verbinden sich nach außen zu Cloudflare.** Der Server braucht keinen offenen Port und keinen Tunnel, wie beim Connector.
- **Typsicher mit Effect RPC.** Ein gemeinsames Modul beschreibt die Aufrufe als `RpcGroup` mit Schemas; der Durable Object ist der Server, das Bundle der Client. Beide Seiten sind Effect, eine Änderung bricht beim Typecheck.
- **Wiederverbinden** übernimmt das Bundle mit Effect-Schedules; der Durable Object kennt die verbundenen Server und ihre Labels.

### 2. Wer ruft an: Instanz-Tokens (gebaut)

Jedes Network ist ein OIDC-Issuer, `/n/<network>/jwks` listet die Schlüssel seiner Mitglieder, und jede Instanz hat ihren Ed25519-Schlüssel. Ein Bundle bekommt ein Token mit `Instance.token({ audience })` (`@minekube/runtime`, in jedem Plattform-Paket wie `Jvm`), ein `Effect<string, Instance.NoNetwork | Instance.TokenFailed>`:

- **Ein kurzlebiges JWT, signiert mit dem Schlüssel der Instanz.** Issuer ist das Network, `sub` die Instanz-ID, `aud` der Empfänger (der Worker), dazu die Labels der Instanz. Die Runtime fragt den Connector, der den Schlüssel hält; der Schlüssel verlässt den Connector nie.
- **Der Worker prüft es gegen die öffentlichen Schlüssel des Networks** mit jeder JWT-Bibliothek, und weiß dann: Server `lobby-3` aus `mein-netz`. Im Bundle liegt kein Geheimnis, es gibt kein statisches Token. Weil der Key-Set jedes Mitglied enthält, muss der Worker `kid == sub` prüfen, sonst gibt sich ein Server als ein anderer aus.
- **Labels sind die Aussage des Servers selbst.** Der Connector schreibt sie ins Token, ein veränderter Connector also beliebige, auch die vom Invite oder der Trust-Regel. Gut zum Anzeigen und als Routing-Hinweis; was ein Server darf, entscheidet der Worker nach der Instanz-ID (Allowlist in seiner Konfiguration). Eine Trennung in „eigene“ und „vergebene“ Labels im selben Token wäre nicht ehrlich, weil derselbe Connector beide signiert; vergebene Labels belegen könnte nur die Registry, mit einem eigenen Token oder einer Abfrage.
- **Entfernen wirkt:** `mk instances delete` (API `DELETE /v1/networks/<netz>/instances/<id>`) nimmt den Schlüssel aus dem Network, aus dem Key-Set und schließt den Kanal; `mk trust remove` nimmt in demselben Schritt die Server mit, die die Regel hereinließ. Ein Server, der sofort neu verbindet, wird abgelehnt, weil das `Network` ihn nur mit der Aufnahme annimmt, die es noch kennt (`docs/network.md`, „Ein Schlüssel, höchstens ein Netzwerk“), und die Einladung, mit der er kam, ist verbraucht. Ein Worker merkt es, sobald er den Key-Set neu liest (`createRemoteJWKSet`, `cacheMaxAge`, Standard 10 min, im Beispiel 1 min), und offene Verbindungen schließt er spätestens 5 min nach `iat`, auch wenn `exp` später liegt.
- **Föderation:** Lässt eine Trust-Regel Tokens eines anderen Minekube-Networks herein, nimmt der Join nur den Schlüssel, der das Token signiert hat (`sub == kid ==` beitretende Instanz); sonst brächte jedes Mitglied beliebige Schlüssel mit. Das gilt nur für Regeln der Art `network` (`mk trust add --network-issuer`), deren Issuer die Registry auf die kanonische Form prüft und deren Schlüssel sie immer selbst holt; eine gewöhnliche Regel für einen Issuer mit `/n/<name>` am Ende des Pfads lehnt sie ab. Der Connector gibt keine Tokens für die eigene Registry, ihre Netzwerke oder die Audience `minekube` heraus (`TokenFailed`).
- **API zuerst:** ein Endpunkt des Connectors für die Runtime, ein plattformfreier Aufruf im SDK, beschrieben in den Docs; lokal gegen `mk api` genauso wie gegen die von Minekube.
- **Stand:** `mk_token` in der C-ABI des Connectors signiert (`packages/connect/connector/src/token.rs`); `iss` ist `<Origin der API-URL des Connectors>/n/<network>`, wie die Minekube API ihr Discovery-Dokument ausstellt, `sub` und `kid` die Instanz-ID, `exp` 5 min nach `iat`, `labels` die eigenen aus `connector.json`, darüber die vom Invite oder der Trust-Regel vergebenen (die Registry schickt sie jetzt in `Welcome` mit) und `minekube.com/platform` und `/version`; die Region nicht, die kennt nur die Registry. Die Runtime reicht den Aufruf über `Host.instanceToken` und `com.minekube.runtime.Instance` durch, gesetzt vom Connector, solange er läuft. Ohne Network (kein Connector, nicht bestätigt, Datei statt Registry) gibt es `NoNetwork`; `Unclaimed` löscht das Network im Connector jetzt auch. Getestet: Rust-Einheitstests für die Form, `apps/cli/instance-token.test.ts` (Connector gegen eine eigene lokale Registry, geprüft mit `jose` gegen `/n/<network>/jwks`), und ein Fall in `apps/runtimes/paper/test/runtime.e2e.ts` (über FFM, mit `jose`). CLI und `vite.config.ts` bleiben ohne Gegenstück, weil keins von beiden den Schlüssel eines Servers hat. Doku: „Authenticate servers to your backend“ unter Networks.
- **Spieler:** Ein Mitgliedsserver bürgt für seine Spieler. Nur er weiß, wer ihm beigetreten ist (im Online-Modus von Mojang geprüft), also glaubt der Worker ihm, was er über sie sagt, aber nur über Spieler, die er als beigetreten gemeldet hat; jeder Server des Netzwerks führt den Code seiner Bundles aus, und ein Mitglied, dem man das nicht zutraut, gehört nicht ins Netzwerk. Im Beispiel `examples/friends` liest und ändert ein Server nur Freundeslisten seiner eigenen Spieler, und ein Name bleibt beim Spieler, der ihn hat, bis dieser unter einem anderen beitritt. Gegen ein unehrliches Mitglied schützt das nicht: Es kann jeden Spieler als beigetreten melden und dann für ihn handeln oder ihn umbenennen. Spieler-Tokens für Website, Shop oder „Sign in with our server“ sind in `network.md` geplant.

### Ein Bundle fragt die Minekube API (gebaut)

Ein Bundle verwaltet die Instanzen seines eigenen Networks (`docs/cloud-games.md`), etwa ein Matchmaker in der Lobby, der Runden startet. Es fragt die Minekube API als der Server, auf dem es läuft, ohne Geheimnis im Bundle:

- **`Instance.apiRequest({ method, path, body? })`** (`@minekube/runtime`, in jedem Plattform-Paket) gibt die Anfrage an den Connector, der sie mit dem Instanzschlüssel signiert. Der Schlüssel verlässt den Connector nie; das Bundle bekommt Status und Body der Antwort, ohne die Header des Beweises.
- **Nur die eigenen Instanzen.** Der Connector baut die Anfrage selbst unter dem Origin seiner API neu und lässt nur zu: `GET /v1/networks/<eigenes Network>/instances` mit `selector`; `GET …/instances/<Name oder ID>` mit `after` und `wait` (Long-Poll bis 25 s); `PUT` und `PATCH` dort mit JSON bis 256 KiB; `DELETE` dort mit `ifGeneration`. Jedes Segment wird so verglichen, wie es geschrieben ist: `..`, `%2F`, ein anderes Network, ein anderer Origin, ein unbekannter oder doppelter Query-Schlüssel scheitern vor dem Senden mit `ApiRefused`. Weiterleitungen folgt der Connector nicht, auch bei seinen eigenen Anfragen, damit die Header des Beweises nur die API sehen.
- **Höchstens 16 Anfragen gleichzeitig je Server**, für alle Bundles zusammen; die 17. scheitert sofort mit `ApiRefused` („too many requests in flight“). Eine Antwort ist höchstens 8 MiB groß. Ohne Network gibt es `NoNetwork`, ohne Antwort `ApiUnreachable`.
- **`Instance.self`** sagt, welche verwaltete Instanz der Server ist: `{ name, generation, input? }` aus der Nachricht `Self` des Kontrollkanals, die die API nach jedem `Welcome` vor den folgenden `Bundles` schickt. Kommen die `Bundles` ohne `Self`, ist der Server keine verwaltete Instanz (`NotManaged`), wie ein mit Invite, Claim oder Trust-Regel beigetretener. Bis der Connector das von der API gehört hat (ein geweckter Server startet seine Bundles von der Platte, bevor der Kanal steht), wartet `Instance.self` bis zu 10 s und scheitert dann mit `SelfUnknown`.
- **Stand:** `mk_api`, `mk_self` und `mk_running` in der C-ABI des Connectors (`packages/connect/connector/src/api.rs`, `control.rs`); die Runtime meldet die Digests der laufenden Bundles bei jeder Änderung (`Report.bundles`). Getestet: Rust-Tests mit Ausbruchsversuchen (Pfad, Network, Origin, Query, Methode, Body) und gegen eine Fake-API, TS-Tests, und ein Fall in `apps/runtimes/paper/test/runtime.e2e.ts`. Die API bedient `/v1/networks/:network/instances` ab Schritt S6.

### 3. Der Worker als Mitglied eines Networks (geplant)

Ein Worker, der das Network abfragen will (welche Arena-Server sind frei, welche Labels haben sie), braucht eine Identität ohne statisches Token. Er wird **selbst Mitglied des Networks**: ein eigener Schlüssel, Labels wie `role=backend`, aufgenommen mit Zustimmung wie jeder Server (Invite oder Claim-Code), nur ohne Minecraft. Dann

- ruft er die Minekube API mit eigenen Tokens auf,
- können Server seine Tokens gegen dieselben Schlüssel prüfen, wenn er sie anruft,
- und es bleibt ein einziges Modell für alles, was zu einem Network gehört.

Offen ist, wo der Worker seinen privaten Schlüssel hält (ein Secret des Workers, beim Beitritt erzeugt) und wie er ihn rotiert.

### 4. Ein Tunnel zum Server (später, nur bei Bedarf)

Den Server direkt ansprechen, ohne dass er eine Verbindung hält, ginge über den Connector, der ohnehin eine Leitung zum Relay hält, wie Cloudflare Tunnel für HTTP. Gebaut wird das erst, wenn Weg 1 irgendwo nicht reicht.

## Spieler verschieben

Der Worker entscheidet, der Server oder Proxy führt mit seiner echten API aus: Velocity mit `createConnectionRequest`, Paper mit Transfer. Das geplante Routing-Bundle ([network.md](network.md#route-eine-frage-drei-antworten)) stellt die Frage „wohin mit diesem Spieler?“ und kann dafür den Matchmaker des Networks fragen; seine Antworten bleiben Daten, die das Relay cacht.

## Ein Projekt, ein Stack

*Gebaut, am 8. Dezember an den Stack angepasst.* Netzwerk, Worker und Bundle stehen in einem Alchemy-Stack (`alchemy.run.ts`), so wie ein Cloudflare Worker dort steht: der Worker mit seinem Durable Object als `Cloudflare.Worker`, das Netzwerk und der Server als Minekube-Ressourcen, das Bundle als Klasse in seinem Modul. Es gibt keine Wrangler-Datei und keine `vite.config.ts`.

- `alchemy dev` (oder `mk dev`) startet den Worker lokal in `workerd`, die API, das Relay und den Server als Prozesse und das Bundle mit Live-Swap bei jedem Speichern, unter Bun. Lokal ist Standard, lokal funktioniert wie entfernt. `alchemy deploy --stage <stage>` deployt dasselbe auf Cloudflare und Minekube.
- **Nichts wird von Hand durchgereicht.** Der Worker trägt `Minekube.TrustServers(network)` in seinem Konstruktor: Er vertraut den Servern des Netzwerks, dessen Issuer der Stack ihm gibt. Das Bundle trägt `Minekube.ServerToken(worker)`: Es bekommt die URL des Workers und die Tokens dieses Servers dafür, mit der URL als Audience. Beide Seiten stehen in ihrem eigenen Modul, mit dem, was sie brauchen, als Bindings (siehe [projects.md](projects.md#bindings-das-bundle-erreicht-was-der-stack-deklariert)).
- Die Adresse des Workers ist erst bekannt, wenn er existiert: Die Audience eines Workers kommt nicht aus der Anfrage (`worker/Caller.ts`), sondern aus seinem Stack (`Worker.URL`). Bis ein Stack eine Domain deklariert (`Cloudflare.Domain`), ist `FRIENDS_BACKEND` in `examples/friends` Konfiguration.
- **Stand:** `examples/friends` läuft so in `alchemy dev`; deployt ist es nicht. Dass Cloudflares Vite-Plugin `workerd` nicht unter Bun startet, ist damit kein Problem mehr: Alchemy startet den Worker.

## Beispiele und Docs

- **`examples/friends`:** Worker mit Durable Object und D1, Paper-Bundle für die Lobby, Effect RPC, Instanz-Tokens. Grundlage für den Hub. **Begonnen:** Worker mit einem Durable Object (synchroner KV-Speicher statt D1), `FriendsApi` als `RpcGroup` für beide Seiten, ein RPC-Server je Verbindung über die WebSocket des Durable Object, das Bundle als `RpcClient` mit einem neuen Instanz-Token bei jedem Verbindungsaufbau; der Worker prüft es mit `jose` vor dem Upgrade (`kid == sub`, `maxTokenAge` 5 min, Token im `Sec-WebSocket-Protocol` statt in der URL) und schließt die Verbindung bei `exp`. Die Schlüssel im Speicher des Durable Object sind nicht nach Issuer getrennt: ein Worker, ein Network. Getestet mit Stories, den RPC-Handlern, der Prüfung der Tokens und einer Verbindung im Speicher; von Hand Ende zu Ende geprüft (Paper-Bundle, Connector, lokale Registry, Worker in `workerd` unter `alchemy dev`).
- **`examples/matchmaking`:** eine Warteschlange als Durable Object oder Effect-Cluster-Entity, Spieler verschieben per Proxy-Bundle.
- Ein Agent kopiert ein Beispiel und deployt es auf sein eigenes Cloudflare-Konto; nichts hängt an Minekubes Konto oder Domains.
- **Docs:** eine Seite „Backends on Cloudflare“ mit dem Muster (Effect RPC über WebSocket, Instanz-Token, Prüfung im Worker, Spieler verschieben), für alles andere ein Link zu den Docs von Cloudflare.

## Unser Hub

Der Hub ist genau so ein Projekt: ein Game-Bundle in jeder Lobby (Freunde, Partys, `/login`, später Befehle für Akua-Cluster oder eine Agent-Shell im Spiel), dahinter unser Worker mit eigener API und Datenbank, auf denselben öffentlichen Primitiven. Das folgt Grundsatz 7 und 8 in [network.md](network.md#grundsätze): Wir bauen auf derselben Basis wie alle, und was wir selbst ausrollen, läuft auf Cloudflare statt auf dem Server des Betreibers.

## Das Universe

Das gemeinsame Freunde-, Party- und Auffindbarkeitssystem über alle Networks ([philosophy.md](philosophy.md#das-minekube-universe-ein-gemeingut)) ist genau so gebaut: eine Komponente, die der Betreiber nach seiner Entscheidung in seine Lobby einbaut (`@minekube/universe`), und ein gemeinsamer Worker, den wir für alle Networks im Universe betreiben. Dieselbe Software ist die Reference Architecture für ein eigenes Freundesystem; `examples/friends` wird ihr Anfang.

## Reihenfolge

1. Instanz-Tokens: Connector-Endpunkt, Runtime, SDK, Docs, Test gegen die lokale Minekube API. Gebaut.
2. Ein Worker als Mitglied eines Networks.
3. Worker, Server und Bundle in einem Stack, lokal und deployt. Lokal gebaut (`alchemy dev` auf `examples/friends`); deployt nicht.
4. `examples/friends`, dann der Hub darauf. Begonnen.
5. Die Docs-Seite, dann `examples/matchmaking`.
