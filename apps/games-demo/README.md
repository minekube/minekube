# Minekube Games: lokale Demo

Zwei Beispiele in einem Paket: [`sign`](src/sign.ts) und [`survival`](src/survival.ts). `MINEKUBE_GAMES_DEMO` wählt eins davon. **Spielverhalten ändern:** Das ausgewählte Modul speichern. Der lokale Worker lädt neu; Paper und die Minecraft-Verbindungen laufen weiter. Der Adapter liefert Spielereignisse und führt typisierte Aktionen auf dem Server-Thread aus.

```text
Minecraft Java 1.21.11 ──→ Paper + Demo-Adapter
                           │ Events über HTTP
                           ▼
Agent / curl ────────────→ Effect-Worker unter Alchemy / workerd
                           │ typisierte Aktionen über HTTP
                           ▼
                          Paper
```

## Starten

Voraussetzungen: Bun, Node.js für Alchemy, JDK 21 oder neuer und Gradle. Die Demo wurde mit [Paper 1.21.11, Build 132](https://fill-data.papermc.io/v1/objects/5ffef465eeeb5f2a3c23a24419d97c51afd7dbb4923ff42df9a3f58bba1ccfba/paper-1.21.11-132.jar) getestet. Lege die JAR als `paper.jar` in ein separates Serververzeichnis. Beim ersten Start Paper die Dateien anlegen lassen, die Minecraft-EULA lesen und in `eula.txt` akzeptieren. Für die Demo `server-ip=127.0.0.1` und `server-port=25565` in `server.properties` einstellen.

Im Repo:

```sh
bun install --frozen-lockfile
export MINEKUBE_GAMES_CAPABILITIES_FILE="$PWD/apps/games-demo/probes/paper-world-selection.json"
gradle -p apps/games-demo/paper jar openApi
bun run --cwd apps/games-demo contract
```

Kopiere `apps/games-demo/paper/build/libs/minekube-games-demo.jar` nach `plugins/` im Serververzeichnis. Erzeuge für diese Demo einen Token mit `openssl rand -hex 32`. Setze `MINEKUBE_GAMES_TOKEN` in **beiden** Terminals auf denselben erzeugten Wert. Setze im Paper-Terminal `MINEKUBE_GAMES_CAPABILITIES_FILE` auf denselben absoluten Pfad wie beim Build.

| Terminal | Befehl |
|---|---|
| Im Paper-Serververzeichnis | `java -Xms256M -Xmx1G -jar paper.jar nogui` |
| Im Repo | `bun --cwd infra alchemy dev --no-input games.demo.run.ts` |

Joine `localhost:25565` mit Minecraft Java 1.21.11. Du bekommst eine Nachricht aus dem Join-Handler. Ein Rechtsklick auf ein Schild teleportiert dich nach oben und erzeugt dort türkisfarbene Pixelpartikel. Ändere die Nachricht, Höhe oder Partikelfarbe in `src/sign.ts`, speichere und teste erneut.

## Survival Games

Starte eine eigene Paper-Testwelt mit `level-type=minecraft:flat`, `spawn-protection=0` und `difficulty=normal`. Setze in der Paper-Konsole `gamerule minecraft:spawn_mobs false`, damit natürlich spawnende Mobs wie Slimes nicht in den Countdown oder die Loot-Phase eingreifen. Die Zombie-Wellen spawnen über das Skript. Die Arena verwendet den Weltspawn und Platz für die Kisten und Zombies auf Bodenhöhe im Umkreis von sieben Blöcken. Das Skript setzt den teilnehmenden Spieler in Survival und leert sein Inventar beim Start. Verwende dafür eine eigene Sandbox-Welt.

Wähle beim Start des Workers `MINEKUBE_GAMES_DEMO=survival` und stelle Paper das lokale Effect-Bundle bereit:

```sh
bun build apps/games-demo/src/survival.local.ts --target=browser --format=iife \
  --minify --outfile /pfad/zum/server/survival.local.js
```

Setze im Paper-Terminal `MINEKUBE_GAMES_LOCAL_BUNDLE=/pfad/zum/server/survival.local.js`. Paper lädt beim ersten Start des Plugins die GraalJS-Bibliotheken. Änderungen an [`survival.local.ts`](src/survival.local.ts) werden durch erneutes Bundling wirksam. Für atomare Updates schreibe das neue Bundle zuerst in eine temporäre Datei und benenne sie dann auf den konfigurierten Pfad um. Paper lädt die Datei außerhalb des Tick-Threads und wechselt beim nächsten lokalen Event. Der Prototyp ist für vom Betreiber vertraute Bundles gedacht.

Mit [`minekube revision publish` und `activate`](../../tools/minekube-cli/README.md#local-revisions) lassen sich Builds getrennt speichern und demselben laufenden Server zuweisen. Paper meldet die tatsächlich aktivierte Revision im Log. Eine frühere ID lässt sich erneut zuweisen.

Ein Spieler reicht. Nach dem Join liegen in der Hotbar ein **Smaragd (Slot 1)** und ein **Kompass (Slot 5)**. Rechtsklick mit dem Smaragd startet das Spiel. Der Kompass öffnet ein Kistenmenü: **Uhr** wechselt zwischen 3, 5 und 10 Sekunden Countdown, **Kiste** zwischen 12, 20 und 30 Sekunden Loot-Zeit. Die Einstellungen aktualisieren sich im offenen Menü. Der **Smaragd** schließt es und startet mit diesen Einstellungen. Sie gelten für diesen Versuch und sind auch beim direkten Start aus der Hotbar ausgewählt.

`/game survival settings` öffnet in der Survival-Lobby dasselbe Menü mit den aktuell auf dem Kompass gespeicherten Werten. Zuschauer und Spieler in einer laufenden Runde können es darüber nicht öffnen. Der Befehl ist für Spieler mit `minekube.games.command` verfügbar (standardmäßig erlaubt). Er benötigt die neue Adapter-JAR und den dazu generierten Worker-Vertrag. Paper registriert `/game` über seine Command-Lifecycle-API und sendet `command.invoked` an den Worker; die Spielregeln bleiben in TypeScript. `/browser` bleibt bei Connect.

Mit der [World-Auswahl](probes/paper-world-selection.json) und der Berechtigung `minekube.games.admin` (standardmäßig OP) sind in beiden Demos diese Befehle verfügbar:

```text
/game world create test-flat flat
/game world create test-normal normal
/game world delete test-flat
/game world delete test-normal
```

`normal` verwendet Papers `WorldType.NORMAL`. Weltnamen bestehen aus 1–32 Kleinbuchstaben, Ziffern, Unterstrichen oder Bindestrichen und beginnen mit einem Buchstaben oder einer Ziffer. Paper lädt die neue Welt im laufenden Server; zusätzliche Welten werden beim nächsten Serverstart nicht automatisch geladen. Die Löschfunktion erkennt auch nach einem Neustart die von ihr erstellten Verzeichnisse. Sie löscht keine bestehenden Standardwelten, fremden Verzeichnisse oder Welten mit Spielern. Kann Paper die Welt nicht entladen, bleiben ihre Daten erhalten.

Dieser erste Stand teilt einen festen Pfad und feste Tab-Vorschläge zwischen Ausführung und Vervollständigung. Es gibt noch keine live aktualisierte Installationsliste und keinen Deinstallationsvorgang. Künftig soll eine gemeinsame Liste aktiver Spielinstallationen sowohl Tab-Vorschläge als auch die Ausführung steuern: Ein entferntes Spiel verschwindet aus den Vorschlägen, und ein trotzdem eingegebener Pfad wird abgelehnt. Bereits unterwegs befindliche Aktionen benötigen dann zusätzlich eine Prüfung gegen die aktive Installationsrevision bei der Ausführung.

Nach dem Countdown enthalten drei Kisten in der Mitte Schwert und Schild, Rüstung sowie Essen. Zieh die Rüstung an und nimm das Schwert in die Hand. Danach kommen drei Zombiewellen mit zwei, drei und vier Gegnern. Wer die letzte Welle überlebt, bekommt den Siegtitel. Nach dem eigenen Tod geht es beim Respawn zurück zum Startmenü. Ein später hinzukommender Spieler schaut zu.

[`survival.ts`](src/survival.ts) enthält Arena, Loot, Menüoptionen, Zeitpunkte und Sieg-/Niederlagenregeln. Änderungen daran lädt der Worker live. Der Kotlin-Treiber stellt allgemeine Primitive zur Verfügung: Hotbar-Items mit Aktionen, Menüs mit auswählbaren Slots, Titel, Container-Slots, Spieler-Reset, Mob-Gruppen und Timer in Server-Ticks. Effect generiert deren Verträge aus OpenAPI. Paper meldet beim Join, ob es die Menüfähigkeiten hat. Ein älterer Adapter startet den bisherigen Countdown direkt. Ein gestarteter Timer bleibt beim Neuladen des Workers im laufenden Paper-Prozess erhalten; sein Ereignis enthält die Daten für den nächsten Schritt.

**Beispiel für die Grenze:** Effect liefert für `ui.menu` Titel, Slots, Items und Schlüssel. Beim Klick ruft der Treiber das lokale Bundle auf. Das Bundle entscheidet synchron, ob Paper den Klick abbricht. Die Auswahl wird als `ui.menuSelected` an den Worker gemeldet, der etwa den Countdown ändert oder das Spiel startet. Eine mit der `selectionId` adressierte Aktualisierung verändert nur das Fenster, in dem die Auswahl stattfand. Nutzer und Agenten schreiben für beide Ausführungsorte TypeScript.

**Was der Test für die Plattform sichtbar macht:** Ein Game braucht mehr als einmalige Aktionen: lesbare UI, echte Inventare, verzögerte Ereignisse mit Kontext, zuordenbare Entity-Gruppen und einen definierten Abbruch bei Tod oder Disconnect. Für mehrere parallele Matches oder Ausfälle über Worker- und Servergrenzen hinweg fehlen noch eigene Match-Instanzen, serverseitig wiederaufnehmbare Zustellung und persistenter Match-Zustand, etwa in einer Effect Entity. Die Demo zeigt den Spielablauf auf einer einzelnen Paper-Instanz.

**Live-Update ist der normale Entwicklungsweg:** Ein neues Verhalten aus vorhandenen Events und Aktionen muss bei bestehender Minecraft-Verbindung und unverändertem Paper-Prozess ausprobierbar sein. Der Neustart beim ersten Einbau der Partikelaktion war ein Update der Demo-Adapter-JAR. Für die Plattform soll der Adapter allgemein nutzbare Fähigkeiten anbieten und ihren Vertrag zur Laufzeit ausgeben. Spielskripte und neu generierte Clients können gegen diesen Vertrag wechseln, ohne das Plugin neu zu laden. Fehlt auf dem Server tatsächlich eine native Fähigkeit, muss die Plattform das erkennen. Aus einem generierten Schema entsteht noch keine serverseitige Implementierung.

### Eine Runde als Regelspur aufnehmen

Starte den Worker zusätzlich mit `MINEKUBE_GAMES_RECORD=true`. Exportiere den Verlauf vor einem Neustart oder Hot Reload des Workers:

```sh
curl -fsS http://127.0.0.1:8787/api/recording \
  -H "Authorization: Bearer $MINEKUBE_GAMES_TOKEN" > recording.json

bun run --cwd apps/games-demo replay /absoluter/pfad/recording.json
```

`--through 12` vergleicht bis einschließlich Ereignis 12. Replay berechnet die aufgezeichneten Entscheidungen mit dem aktuellen Spielcode neu und meldet die erste Abweichung. Bei den Survival-Timerübergängen führt derselbe Effect-UI-Reducer auch im Live-Spiel das Rundenmodell fort. Aufgezeichnet werden der Folgezustand, geplante Aktionen und die tatsächlich empfangenen Paper-Bestätigungen. Fehlende Bestätigung beweist bei einem Timeout nicht, dass die Aktion nicht ausgeführt wurde. Wenn das Target zusätzliche Event-Projektionen enthält, muss der CLI-Build denselben generierten Vertrag wie der aufzeichnende Worker verwenden.

Für die visuelle Inspektion lässt sich dieselbe JSON-Datei im [Web-Replay-Viewer](../web/README.md#match-replay) öffnen und auf der Zeitachse abspielen oder durchsuchen.

Die Aufnahme ist lokal und optional. Sie hält bis zu 256 Worker-Events im Speicher und kann Spielerdaten enthalten. Das Replay führt keine Paper-Aktionen aus. Es ist eine Regelspur für Tests, keine Aufnahme der Welt oder Spielerperspektive.

## Browser-Rahmen: 2×2-Testwand auf Paper

Die Testwand entsteht erst durch `display.testWallPlace`. Vier Karten-IDs stecken in denselben Rahmen für alle. Zwei Zuschauer können unterschiedliche Testfarben sehen; ein Zuschauer ohne Farbzuweisung sieht die Grundfarbe Dunkelgrau. Die Aktionen stehen in der Ziel-Spec und nutzen den vorhandenen Bearer-geschützten Aktionspfad. Survival und Worker benötigen keine neue Konfiguration.

**Nach dem vereinbarten Adapter-Update:** Einmal die neue JAR aus `gradle -p apps/games-demo/paper jar openApi` auf dem Testserver installieren. Die folgenden Schritte verwenden zwei Minecraft-Java-Clients mit unterschiedlichen Spielernamen. Die Befehle setzen den lokalen Adapter-Port `8797` und den bereits im Terminal gesetzten `MINEKUBE_GAMES_TOKEN` voraus.

1. Außerhalb der Survival-Arena vier solide Trägerblöcke senkrecht anordnen. In diesem Beispiel einer flachen Welt kann die Paper-Konsole `fill 34 -60 33 35 -59 33 minecraft:stone keep` ausführen. Die vier freien Luftblöcke direkt südlich davon nehmen die Rahmen auf; `at` ist die obere linke Position, von Süden gesehen. Träger und Rahmen müssen in einem bereits geladenen Chunk liegen. Beide Clients stehen südlich vor der Wand (z. B. bei `z=37.5`) und schauen nach Norden. Bei anderer Geländehöhe die Y-Koordinaten anpassen.

   ```sh
   adapter=http://127.0.0.1:8797
   post() {
     curl -fsS "$adapter/actions" \
       -H "Authorization: Bearer ${MINEKUBE_GAMES_TOKEN:?}" \
       -H 'Content-Type: application/json' --data "$1"
   }
   post '{"_tag":"display.testWallPlace","at":{"world":"world","x":34,"y":-59,"z":34}}'
   ```

   Erwartung: `affected: 4`, nach der ersten Kartenzustellung vier dunkelgraue Karten. Erneutes Platzieren an derselben Position ergibt `affected: 0`.

2. `ViewerA` und `ViewerB` in den Befehlen durch die exakten Spielernamen ersetzen. Die Clients müssen die Rahmen bereits sehen. Ohne `tile` färbt die Aktion alle vier Kacheln. `tile` zählt von oben links zeilenweise von 0 bis 3.

   ```sh
   post '{"_tag":"display.testWallPaint","player":"ViewerA","color":"red"}'
   post '{"_tag":"display.testWallPaint","player":"ViewerB","color":"blue"}'
   post '{"_tag":"display.testWallPaint","player":"ViewerA","color":"green","tile":0}'
   ```

   Erwartung: `affected: 4`, `4`, dann `1`. A sieht oben links Grün und sonst Rot. B sieht weiterhin vier blaue Kacheln. Wiederholtes Grün auf Kachel 0 ergibt `affected: 0`.

3. B trennt die Verbindung. A behält sein Bild; ein Farbauftrag an den offline befindlichen B ergibt `affected: 0`. B tritt erneut bei und sieht nach der Kartenzustellung Dunkelgrau, bis seine Farbe erneut gesetzt wird. Die regulären Survival-Join-Regeln gelten weiterhin: Ein späterer Join im Solo-Spiel bleibt Zuschauer. Prüfe, dass der Survival-Spieler sein Menü bedienen oder die laufende Runde fortsetzen kann.
4. `post '{"_tag":"display.testWallRemove"}'` entfernt die vier Rahmen und gibt das Chunk-Ticket frei. Die vorbereiteten Trägerblöcke bleiben stehen.

Die vier IDs werden im laufenden Adapter-Prozess wiederverwendet. Rahmen und Zuschauerfarben sind temporär; Paper speichert die vergebenen Karten-IDs auch nach dem Entfernen. Die Fixture verarbeitet nur Rot, Blau und Grün; sie hat keinen Bild-Upload, Browser-Input oder eigenes Game-Routing.

## Den laufenden Server per HTTP benutzen

Die OpenAPI-Spec liegt unter <http://127.0.0.1:8787/openapi.json>. `GET /api/status` meldet Minecraft-Version, Welt-Spawn, Online-Spieler und die vom Adapter angebotenen Aktionen und Events. `POST /api/actions` führt eine einzelne Aktion direkt aus. `POST /api/events` nimmt typisierte Ereignisse entgegen und führt die vom zuständigen Handler zurückgegebenen Aktionen aus. Der Paper-Adapter sendet Events im Hintergrund; Minecraft wartet nicht auf die HTTP-Antwort.

```sh
curl -fsS http://127.0.0.1:8787/api/status \
  -H "Authorization: Bearer $MINEKUBE_GAMES_TOKEN"

curl -fsS http://127.0.0.1:8787/api/actions \
  -H "Authorization: Bearer $MINEKUBE_GAMES_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"_tag":"chat.send","text":"Hallo aus dem Minekube-Worker!"}'
```

Für einen Block setzt du `_tag` auf `block.set`, `block` z. B. auf `minecraft:gold_block` und `at` auf `{ "world": "world", "x": 0, "y": 65, "z": 0 }` mit passenden Koordinaten in einem geladenen Chunk. Mit `player.teleport` gibst du `player` und `to` an. `to` unterstützt optional `yaw` und `pitch`; ohne die Felder bleibt die Blickrichtung erhalten. [`src/sign.ts`](src/sign.ts) zeigt, wie ein Spiel solche Aktionen abhängig vom Event kombiniert.

## Wo der Vertrag herkommt

[`GameContract.kt`](paper/src/main/kotlin/com/minekube/games/demo/GameContract.kt) liest den Vertrag aus dem Aktionsregister und den typisierten Ereignissen. Bei eigenen Adapter-Operationen kommen Eingabefelder direkt aus den Funktionsparametern, ohne Action-Annotation oder separate Request-Klasse. Dieselbe Bindung validiert und dispatcht den Aufruf und liefert das OpenAPI-Schema. Paper bietet den Vertrag authentifiziert auf `http://127.0.0.1:8788/openapi.json` an. `gradle openApi` exportiert denselben Vertrag ohne laufenden Spielserver. Die [Minekube CLI](../../tools/minekube-cli/README.md#target-schemas) erzeugt und formatiert daraus [`generated-contract.ts`](src/generated-contract.ts), inklusive Actions, Events und `Position` mit `yaw` und `pitch`. [`api.ts`](src/api.ts) verdrahtet diese Schemas mit den HTTP-Routen. Das Demo-Skript `bun run contract` ruft denselben Generator mit den Demo-Pfaden auf.

Gegen einen laufenden Zielserver kannst du die Typen ohne Serverneustart neu erzeugen. Nutze die Paper-URL direkt oder `/api/contract` am Worker, der die Spec vom verbundenen Paper-Adapter liest:

```sh
bun run --cwd apps/games-demo contract http://127.0.0.1:8788
bun run --cwd apps/games-demo contract http://127.0.0.1:8787/api/contract
```

### Ohne Serverstart: JARs und Plugin-Ordner

Der Build packt dieselbe OpenAPI unter `META-INF/minekube/openapi.json` in die Adapter-JAR. Der Generator kann eine JAR, einen Plugin-Ordner oder ein Serververzeichnis mit `plugins/` lesen. Er liest Archivdaten, lädt keine Plugin-Klassen und startet keinen Server. `--schemas-out` wählt den Ausgabepfad für die Effect-Schemas, `--openapi-out` exportiert zusätzlich die Spec.

```sh
minekube contract /pfad/zum/server \
  --openapi-out /pfad/zum/game/server.openapi.json \
  --schemas-out /pfad/zum/game/server-contract.ts

minekube contract --inspect /pfad/zum/server
```

`--inspect` liest auch fremde Plugins ohne Minekube-Vertrag: bei Bukkit/Paper deklarierte Commands und Permissions sowie öffentliche Bytecode-Signaturen der Einstiegsklasse; bei Fabric und Forge/NeoForge die jeweiligen Mod-Metadaten. Benötigt werden `unzip` und für Signaturen `javap` aus einem aktuellen JDK. Das sind Hinweise für die Auswahl einer Integration. Dynamisch registrierte Commands, durch Konfiguration ein- oder ausgeschaltete Fähigkeiten und die tatsächlichen Laufzeitrechte müssen am gestarteten Target ermittelt werden. Ein gefundenes Plugin oder eine öffentliche Java-Methode wird dadurch nicht automatisch als ausführbare Minekube-Action freigeschaltet.

Diese Ein-Server-Demo erzeugt einen Vertrag für das ausgewählte Ziel. Beim normalen Schreiben von Spielregeln änderst du nur das Spielskript. Braucht eine neue Fähigkeit besondere Aufbereitung, bekommt sie eine Adapter-Bindung. Vorhandene Methoden können bei unterstützter Signatur auch direkt eingebunden werden.

### Fähigkeiten direkt aus dem Backend entdecken

Der OpenAPI-Export inventarisiert automatisch die nativen Paper-Events sowie öffentliche Methoden von `Player`, `World` und `Server`. `x-minekube-native-events` zeigt Originalnamen, Getter und nicht abbildbare Felder; `x-minekube-native-methods` zeigt Signaturen, Parameter und Gründe für derzeit nicht aufrufbare Methoden.

Mit [`paper-native-selection.json`](probes/paper-native-selection.json) wählt der Betreiber Originalnamen aus dem Inventar. Die Auswahl enthält keine JSON-Schemas, Getter-Projektionen oder Namen für Alias-Aktionen. Der Treiber erzeugt aus denselben Bindungen OpenAPI und Ausführung. Nur ausgewählte Events werden registriert; nur ausgewählte native Methoden kommen in die authentifizierte Aktions-API. Falsche oder nicht bindbare Einträge brechen den Export und den Adapterstart ab.

```sh
export MINEKUBE_GAMES_CAPABILITIES_FILE="$PWD/apps/games-demo/probes/paper-native-selection.json"
gradle -p apps/games-demo/paper jar
minekube contract apps/games-demo/paper/build/libs/minekube-games-demo.jar \
  --openapi-out /pfad/zum/game/paper.openapi.json \
  --schemas-out /pfad/zum/game/src/generated-contract.ts
```

Starte Paper mit derselben Auswahl und verwende die passende generierte Spec im Worker. Die Selektion wird beim Adapterstart gelesen. Native Events verwenden die Paper-Klasse als `_tag` und die originalen Getter als Felder. Derzeit werden synchrone Events sowie `Player`-/`World`-Referenzen, Positionen, Enums und unterstützte skalare Werte abgebildet. Native Aktionen nutzen die vollständige Methodensignatur als `_tag`. Ihr `target` und die Argumente stammen aus der reflektierten Signatur; wo die JAR keine Parameternamen enthält, heißen die Felder `arg0`, `arg1` usw.

Die beiden bestehenden Demo-Spiele verwenden weiter ihre [bisherigen Aliase](paper/src/main/resources/demo-aliases.json). `MINEKUBE_GAMES_EVENTS_FILE` bleibt für bestehende Projektionsdateien lesbar. Neue Paper-Games verwenden die native Auswahl.

```json
{ "_tag": "world.setTime", "world": "world", "value": 18000 }
```

Weitere Backends wie Minestom, Sponge und Forge können ihre jeweils eigene API im OpenAPI-/Effect-Format anbieten. Craftless bleibt der Treiber für Clients.

## Wie daraus der gehostete Einstieg wird

[`infra/games.demo.run.ts`](../../infra/games.demo.run.ts) deklariert den Worker in Alchemy. `alchemy dev` startet ihn lokal in `workerd`; es ist derselbe Worker-Einstieg wie in der Cloud. In der Demo sprechen Worker und Paper über Loopback. `MINEKUBE_GAMES_WORKER_PORT` und `MINEKUBE_GAMES_ADAPTER_PORT` setzen bei parallelen lokalen Instanzen die Listener-Ports. Dazu müssen `MINEKUBE_GAMES_ADAPTER_URL` im Worker und `MINEKUBE_GAMES_EVENTS_URL` in Paper auf die jeweiligen Gegenstellen zeigen. Für den gehosteten Betrieb braucht es einen autorisierten, ausgehenden Connect-Kontrollpfad und eine Zuordnung zu Workspaces und Zielservern. Die Demo bindet keine öffentliche Worker-Route und provisioniert keine Cloud-Ressourcen.

Für den User soll dann der Hub der Einstieg sein: eigenen Server verbinden oder nach Anmeldung einen Akua-Trial-Server verwenden. Der Agent liest die Fähigkeiten des dort installierten Adapters und entwickelt gegen denselben Spielvertrag. Lokales HMR zeigt die Entwicklungsschleife; gehostete Spielrevisionen brauchen eine getrennte Veröffentlichung und Aktivierung, damit sich ein Projekt ändern lässt, ohne den gemeinsamen Worker für andere Projekte zu ersetzen.
