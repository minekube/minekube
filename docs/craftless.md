# Craftless im Monorepo

*Vorschlag, 4. Dezember 2026. Noch nicht entschieden. Bezug: [Game-Runtime](runtime.md).*

Games brauchen eine Testebene "aus Spielersicht": joinen, klicken, sehen, was passiert. Das war die Aufgabe von [Craftless](https://github.com/minekube/craftless). Dieses Dokument hält fest, was wir aus Craftless übernehmen, welche Fehler wir nicht wiederholen und wie ein Neubau im Monorepo aussieht.

## Was Craftless heute ist

Gemessen im Stand `0.3.7` (`09191eb0`):

- **48.000 Zeilen Kotlin**: Daemon (Ktor), Protokoll, Fabric-Treiber, Testkit.
- **Handgeschriebene Bindings pro Minecraft-Version**: `driver-fabric/.../v1_21_6/` mit `FabricExecutionAdapters`, `FabricRecipeProjection`, `FabricPathfinderBackend` und 14 weiteren Dateien. Jede Fähigkeit (Chat, Bewegung, Inventar, Crafting, Navigation) ist eigener JVM-Code.
- **Projektion statt API**: Fähigkeiten werden als Graph in ein OpenAPI pro Client projiziert, aufgerufen per JSON über HTTP (`POST /clients/{id}:run`). Architektur-Checks verbieten ausdrücklich, dass rohe Minecraft-Namen nach außen gelangen.
- **554 Prozess-Dokumente** (`docs/superpowers/specs`, `plans`, `evidence`).
- **Versionen 26.2, 1.21.6 und 1.20.6.** Unser Dev-Server lief bis zum 4. Dezember 2026 auf Paper 1.21.11 und war damit nicht erreichbar.

Das ist derselbe Fehler wie beim ersten Games-Adapter: Eine eigene Vertragsschicht über der echten API erzwingt Feature-Code auf der JVM, pro Version und pro Fähigkeit.

## Was wir übernehmen

- **Client-Bereitstellung**: Mojang-Metadaten, Client-JAR, Bibliotheken samt Natives und Regeln, Fabric-Loader-Profil, Java-Runtime, Asset-Index, Start-Argumente. Das ist das schwer erarbeitete Wissen in `CachePreparationService` und gehört portiert.
- **Start ohne Fenster** über eine echte Strategie (`xvfb-run` unter Linux, ein Wrapper) und klare Fehler, wenn ein Client beim Start stirbt (Log-Ende in der Antwort).
- **Offline-Profil aus einer ID**, stumm geschaltetes Audio.
- **Ereignisse als Stream** für Agents.

## Was wir anders machen

1. **Dieselbe Architektur wie die Paper-Runtime.** Ein generischer Fabric-Mod hostet GraalJS im Client, lädt Bundles, tauscht sie live und hält JS auf dem Client-Thread. Kein Kotlin pro Fähigkeit oder Version.
2. **Die Client-API ist der Vertrag.** Ab Minecraft 26.1 liefert Mojang die JARs ohne Obfuskierung. Der Typgenerator der Paper-Runtime erzeugt daraus Typen für `net.minecraft.client.*`. Ein Bot-Skript ruft den Client so direkt auf, wie ein Game Paper aufruft.
3. **Bot-Szenarien sind Effect-Programme**, gern als Effect-UI-Logik. Dann gelten Aufnahme, `Story.fromLog` und Devtools auch für die Client-Seite, und ein Test liest Server- und Client-Session nebeneinander.
4. **Daemon in Bun und Effect, REST über `HttpApi`.** Die API verwaltet nur den Lebenszyklus (Client anlegen, verbinden, Skript laufen lassen, Ereignisse, Logs). Das OpenAPI-Dokument entsteht aus der `HttpApi`-Definition, nicht aus einem Fähigkeitsgraphen.
5. **Eine Version, die zum Server passt.** Client und Dev-Server laufen auf derselben aktuellen Version (heute 26.3). Ältere Versionen nur, wenn ein Produkt sie braucht.
6. **Regeln statt Prozessdokumente**: Die Grundsätze stehen in `AGENTS.md`, Belege sind Tests.

## Erster Schnitt

1. Erledigt: Dev-Server auf Paper 26.3, Typen neu erzeugt.
2. Erledigt: `mk client` stellt einen 26.3-Client mit Fabric und dem Runtime-Mod bereit und startet ihn mit Offline-Name, ohne sichtbares Fenster.
3. Erledigt: `apps/fabric-runtime` auf dem gemeinsamen Kern (`apps/runtime-core`), Typen in `packages/minecraft-types` aus demselben Generator, Client-Bundles mit `@minekube/client`.
4. Erledigt: `examples/launcher/launcher.e2e.ts`. Die Regeln des Bots sind eine Effect-UI-Komponente (`examples/launcher/client/LauncherBot.ts`, mit Story getestet), seine Commands rufen die Client-API (`bot.ts`): Schild suchen, hinlaufen, klicken, Höhe messen.
5. Erledigt: Client-Bundles werden aufgenommen wie Games (`Client.mount`, nach `<Spielverzeichnis>/minekube/recordings`, Wire-Host `native`), mit demselben Supervisor. Der Test liest beide Seiten aus ihren Aufnahmen, und `mk server` schickt die Aufnahmen der Clients unter `.dev/clients` mit in die Devtools.
6. Erledigt: `mk daemon` mit Effect `HttpApi` (`tools/minekube-cli/api.ts`): Clients starten, auflisten und beenden, Bundles installieren, und pro Client ein SSE-Strom mit Zustand, Log-Zeilen und jedem aufgezeichneten Frame. OpenAPI unter `/openapi.json`. `mk client` und der Spieler-Test nutzen ihn über `HttpApiClient`; `daemon.test.ts` prüft die API mit einem Fake-Client.
7. Als Nächstes: gemeinsame Tick-Uhr und Welt-Spur für Replays.

## Offen

- **Ohne Fenster.** Gelöst: Die Runtime erzeugt das SDL-Fenster gleich versteckt (`MINEKUBE_HIDE_WINDOW`), es erscheint also nie kurz auf dem Bildschirm; der Client spielt und rendert weiter. Unter Linux ohne Display trägt weiterhin `xvfb`.
- **CI.** Ein Linux-Runner mit `xvfb` kann Server und Client starten. Dafür muss die Minecraft-EULA dort akzeptiert werden. Das entscheidet Minekube.
