# Game-Runtime: Games direkt gegen die Server-API

*Technische Entscheidung, 4. Dezember 2026. Ersetzt den OpenAPI-Adapter aus der ersten Demo. Produktvision: [minekube-games.md](minekube-games.md).*

## Grundsätze

Diese Regeln gelten für jede Änderung. Wer eine davon brechen muss, stoppt und beschreibt die Lücke.

1. **Kein Feature-Code auf der JVM.** `apps/runtimes/paper` enthält nur Mechanik: JS-Runtime hosten, Bundles laden und tauschen, Listener und Tasks besitzen und abräumen, JS auf dem Server-Thread halten, Rechte durchsetzen. Ein neues Game, Event, Menü, Befehl oder Weltfeature ändert dort nichts. Fehlt etwas, ist das eine Lücke der Runtime, die für alle Games gleich geschlossen wird.
2. **Die echte API ist der Vertrag.** Games rufen Paper-Objekte direkt auf. Die Typen entstehen aus den JARs des Servers, mit Originalnamen, Overloads und Nullability. Kein Umbenennen, keine Projektion, keine gemeinsame Schicht für mehrere Backends. Ein Minestom-Game bekommt Minestom-Typen.
3. **Spiellogik ist Effect.** Listener, Timer, Fibers und Befehle hängen am Scope einer Game-Revision. Wird sie ersetzt oder deinstalliert, räumt der Scope alles ab.
4. **Wo Code läuft, entscheidet das Deployment.** Derselbe Game-Code läuft im Server (gleicher Tick, kein Netzwerk) oder später remote. Der Unterschied steckt in einem Layer, nicht im Game.
5. **Ein Dev-Server, Hot Reload.** Änderungen werden auf dem laufenden Server getauscht, auf derselben Verbindung. Kein zweiter Server, kein Neustart für Game-Änderungen.
6. **Überholten Code löschen.** Nichts ist veröffentlicht. Kein „Legacy“, kein „Compat“.

## Warum der erste Ansatz nicht trug

Die erste Demo hat jeden Paper-Aufruf in eigenes JSON übersetzt: ein OpenAPI-Vertrag, ein HTTP-Aufruf pro Aktion, ein Konverter pro Java-Typ. Jeder neue Typ und jedes neue Feature brauchte damit neuen Kotlin-Code (`LegacyDemoBindings`, `DisplayTestWall`, `ManagedWorldStorage`, ein eigenes Java-Plugin für den OpenCode-Chat). Das Design hat Feature-Code auf der JVM erzwungen. Außerdem konnte ein Game Events nicht im selben Tick abbrechen und keine Java-Interfaces implementieren.

## Aufbau

```mermaid
flowchart LR
    subgraph Dev["Entwicklung"]
        SRC["examples/&lt;game&gt;/src/game.ts<br/>Effect + Paper-Typen"]
        CLI["mk dev<br/>Bun.build → Bundle"]
        TYPES["packages/types/paper<br/>paper.d.ts aus der JAR"]
    end
    subgraph Server["Paper-Server"]
        RT["apps/runtimes/paper<br/>Minekube-Plugin"]
        CTX["JS-Context pro Game<br/>GraalJS"]
        API["Paper-API<br/>Player, World, Events …"]
    end
    TYPES -. Typen .-> SRC
    SRC --> CLI -->|"games/&lt;id&gt;.js, atomar"| RT
    RT -->|"neuer Context, alter Scope geschlossen"| CTX
    CTX -->|"direkte Aufrufe"| API
    API -->|"Events im selben Tick"| CTX
```

| Teil | Ort | Aufgabe |
|---|---|---|
| Runtime-Kern | `apps/runtimes/core` | Gemeinsam für Server und Client. Beobachtet ein Verzeichnis mit `*.js`, ein JS-Context pro Bundle, Tausch bei neuer Revision (Inhalts-Hash), Deinstallation beim Löschen. |
| Runtime | `apps/runtimes/paper` | Paper-Plugin auf dem Kern, für `plugins/Minekube/games/*.js`. |
| Client-Runtime | `apps/runtimes/fabric` | Fabric-Mod auf dem Kern, für `minekube/bundles/*.js` im Client. Typen in `packages/types/minecraft`. |
| Typgenerator | `apps/runtimes/core/src/typegen` | Liest alle öffentlichen Klassen aus `paper-api`, Adventure, Brigadier und JOML per Reflection, Nullability per ASM aus dem Bytecode. Schreibt `packages/types/paper/paper.d.ts` im Monorepo (`bun run types`) und läuft in der Runtime selbst, die beim Start die Typen ihres Servers schreibt, und in `mk types`, das für die Plattform-Version eines Projekts dieselben Typen ohne Server aus den Jars dieses Builds erzeugt. Die Typen stehen in keinem Paket und nicht in Git. |
| Typen | `packages/types/paper` | `Java.type("org.bukkit.Particle$DustOptions")` ist typisiert, `JavaEvents` listet jedes registrierbare Event. |
| SDK | `packages/sdk/runtime`, `packages/sdk/paper`, `packages/sdk/velocity`, `packages/sdk/client`, ein Paket pro Plattform | Gemeinsam: Host, Lebenszyklus, Prelude mit Timern auf dem Scheduler der Plattform. Paper: `Paper.make`, `Paper.on`, der `PaperServer`-Service. Velocity: `Velocity.make`, der `VelocityServer`-Service. Client: `Client.make`, der `MinecraftClient`-Service. |
| CLI | `apps/cli` | `mk server` richtet den einen Dev-Server ein und startet ihn, `mk dev <game>` baut und installiert bei jeder Änderung. |
| Beispiele | `examples/` | Games als Vorlage für Agents und als Beweis, dass kein Kotlin nötig ist. |

### Die ganze Kotlin-Fläche für Games

`PaperHost` ist alles, was die Runtime neben der Server-API anbietet:

- `listen(eventClass, priority, ignoreCancelled, handler)` registriert einen Listener für jede Event-Klasse, auch aus fremden Plugins.
- `schedule(delayTicks, periodTicks, task)` ist der Server-Scheduler. Das Prelude baut darauf `setTimeout` und `setInterval` auf, sodass `Effect.sleep` und `Schedule` funktionieren.
- `log`, `report` für Server-Log und Fehler im Chat von Entwicklern.
- `server`, `plugin`, `revision`, `previousState`.

Beide Registrierungsarten gehören der Runtime. Stoppt ein Game, auch nach einem Absturz, sind seine Listener und Tasks weg.

### Paper-Versionen

Die Runtime unterstützt Paper 1.21 und neuer mit einem einzigen JAR: Sie kompiliert gegen die älteste unterstützte API (1.21.11) zu Java-21-Bytecode und läuft unverändert auf neueren Servern. Versionsabhängig ist nur `@minekube/paper-types`, Typen und Schemas aus den JARs einer Paper-Version. `@minekube/paper` erwartet es als Peer-Dependency, also wählt jedes Game die Version seines Zielservers. `apps/runtimes/paper/gradle.properties` pinnt den Build, auf dem der Dev-Server läuft und aus dem die Typen im Repo entstehen (heute 26.3). Später erzeugt CI `@minekube/paper-types` pro unterstützter Paper-Version.

### Version der Runtime und der SDKs

*Gebaut: die Prüfung; entschieden am 8. Dezember: woher die Version kommt.* Die Minekube-Runtime (das Plugin auf Paper und Velocity, auf Minestom der Server selbst) und die SDKs einer Plattform gehören zu einem Release. Ein Plan prüft, dass die Runtime der Server die Bundles ausführt (`compatible`: dieselbe Major-Version, solange 0.x dieselbe Minor-Version, die Runtime nicht älter): Ein Bundle, gebaut gegen ein SDK, das sie nicht ausführt, lässt `alchemy plan` und noch einmal das Veröffentlichen scheitern, und nichts wird deployt („Die Runtime 0.1.0 führt keine Bundles aus, die gegen SDK 0.2.0 gebaut sind“). Welche Runtime ein Server hat, kommt aus dem Minekube-Release, das das Paket der Plattform ist (`package.json` und Lockfile sind die eine Angabe, `mk upgrade` bewegt sie); eine eigene `Runtime`-Ressource mit `latest` gibt es nicht. Ein Fork nennt über `MINEKUBE_RELEASES` seine eigenen Releases; keine Domain steht im Code.

- **Geplant: ein echter Vertrag.** Heute sagt jedes Release 0.1.0, und SDKs und Runtimes teilen die Version. Die Prüfung soll eine deklarierte Spanne lesen: die Versionsnummer des Bundle-Vertrags der Runtime im `manifest.json` des Releases und die des SDKs in seiner `package.json`, damit ein SDK-Patch kein Runtime-Release braucht. Dazu gehören Releases mit Semver-Versionen, eine Änderung am Release-Prozess.
- **Geplant: aktualisieren statt ablehnen.** Wer ein neueres SDK nutzt, bewegt seine Server im selben Plan weiter (sie rollen über den Austausch des Hosts), statt dass der Plan scheitert.
- **Geplant: installieren.** Heute trägt das Image des Hosts die Runtime, mit der es gebaut wurde, und ein lokaler Dev-Server das `runtimeJar` des Checkouts. Künftig installiert der Host die Runtime, die ein Server braucht, wie itzgs Image Plugins von einer URL mit Digest.
- **Offen:** `@minekube/alchemy` ist nicht veröffentlicht und importiert `@minekube/cli` (`upgrade`, `platforms`, `minekube-api`). Diese Helfer (die Release-Abfrage, PaperMCs Fill, das Token) ziehen nach `@minekube/network` oder in ein kleines öffentliches Paket um, dann erscheint `@minekube/alchemy` mit den SDKs; erst dann nutzt ein Entwickler in einem eigenen Repository `alchemy`, `@minekube/alchemy` und das SDK seiner Plattform aus npm.

### Threading

GraalJS-Contexts sind single-threaded. JS läuft deshalb nur auf dem Server-Thread. Asynchrone Events wie `AsyncChatEvent` warten bis zu einer Sekunde auf den Server-Thread und laufen dort. Der Handler kann sie damit ganz normal abbrechen.

Dasselbe gilt für jede JS-Funktion und jedes JS-Objekt, das Java als Interface bekommt, auf jeder Plattform (`Callbacks` in `apps/runtimes/core`): ein `Runnable` für `runTaskAsynchronously`, ein `BiConsumer` für `CompletableFuture.whenComplete`, ein Brigadier-`Command`. Ruft Java sie auf dem Server-Thread auf, laufen sie sofort. Von einem anderen Thread wird ein Aufruf ohne Rückgabewert eingereiht und kehrt sofort zurück. Ein Aufruf mit Rückgabewert läuft auf dem Server-Thread und wartet bis zu einer Sekunde, danach scheitert er. Der Server-Thread selbst wartet nie, also kein Deadlock. Welche Interfaces das sind, schreibt `generateTypes` mit den Typen. Nicht abgedeckt sind Klassen aus `Java.extend`.

### Hot Reload

`mk dev` (oder der Connector für ein Deployment) schreibt das Bundle atomar. Die Runtime sieht die neue Datei und evaluiert sie in einem neuen Context auf einem eigenen Lade-Thread; ein Context darf nacheinander von mehreren Threads benutzt werden. Erst `start()` und der Tausch laufen auf dem Server-Thread, der so beim 1-MB-Hub-Bundle höchstens rund 40 ms steht statt Sekunden. Kommt während des Ladens eine neuere Datei, verwirft die Runtime die ältere. ICU, das GraalJS beim ersten formatierten Datum lädt, wärmt das Laden mit auf. Ein Bundle, das nicht evaluiert, ersetzt die laufende Revision nicht. Beim Tausch schließt die alte Revision ihren Scope. `stop()` kann einen serialisierten Zustand zurückgeben, den die neue Revision als `previousState` bekommt.

### Effect im Server

Game-Code ist normales Effect. Ein Handler aus `Paper.on` läuft synchron in Paper's Dispatch (`Effect.runSyncWith`), kann also abbrechen und ändern. Wer länger arbeitet, forkt in den Scope des Games (`Effect.forkScoped`). Die Fiber läuft über Timer weiter und wird beim Reload unterbrochen.

## Games als Effect-UI-Komponenten

Ein Game, das getestet und abgespielt werden soll, besteht aus zwei Hälften. Effect UI trennt Logik und Host genauso, etwa mit `Html.component(logic)`.

| Hälfte | Datei im Beispiel | Inhalt | Läuft in |
|---|---|---|---|
| Logik | [`Launcher.ts`](../examples/launcher/src/Launcher.ts) | `Component.define(...).logic(...)`: Model, Messages, `update`, Commands als Deklarationen. Kein `Java.type`. | Bun (Tests, Replay) und Server |
| Server | [`game.ts`](../examples/launcher/src/game.ts) | `Paper.component(logic).make({ subscriptions })`: Paper-Events werden mit `Paper.event` zu Messages, Commands rufen Paper direkt auf (`toLayer`). | Server |

- **Events im selben Tick.** `Paper.event` ist eine `Subscription.direct`. Paper liefert das Event, `update` läuft synchron, und die Commands laufen bis zu ihrem ersten Warten, bevor Paper weitermacht. `cancel: true` bricht das Event ab, sobald daraus eine Message wird.
- **Daten aus der API.** Messages und Command-Argumente sind Daten. Ihre Schemas für Java-Werte erzeugt der Typgenerator aus den JARs ([`@minekube/paper-types/schemas`](../packages/types/paper/schemas.ts)): `java.util.UUID` als geprüfter, gebrandeter String, jedes Enum als Literal-Union und jeder Registry-Typ (`Sound`, `Biome`, …) als sein Schlüssel. `fromJava` und `toJava` aus `@minekube/paper` übersetzen an der Grenze, generisch anhand einer ebenfalls generierten Tabelle. Kein handgeschriebenes Schema für Paper-Typen, und keine Logik im generierten Code.
- **`Paper.vocabulary` ist ein Effect-UI-Vokabular** (`Component.withElements`), `Paper.component` setzt es ein. Der Host-Marker ist `PaperServer`. Menüs, Sidebar und Bossbar kommen als Tags dazu.

## Testen, Aufnehmen, Nachvollziehen

| Ebene | Werkzeug | Prüft | Braucht |
|---|---|---|---|
| Regeln | `Story`, `Story.explore` | `update` und ausgelöste Commands, alle Reihenfolgen bis zu einer Tiefe | nur Bun |
| Aufnahmen | `Story.fromLog` über `recordings/*.ndjson` | Eine echte Runde läuft durch die heutigen Regeln, Abweichungen zeigen die erste andere Message | nur Bun |
| Runtime | [`runtime.e2e.ts`](../apps/runtimes/paper/test/runtime.e2e.ts) mit einem Probe-Game | Installieren ohne Neustart, Revision ersetzt Listener, kaputtes Bundle wird abgewiesen, Async-Events auf dem Server-Thread, Deinstallation, `float`-Konvertierung | laufender Dev-Server (RCON, Status-Ping), kein Client |
| Im Spiel | [`launcher.e2e.ts`](../examples/launcher/launcher.e2e.ts) mit einem Client-Bundle | Was ein Spieler sieht: ein echter Client läuft zum Schild, klickt, fliegt; die Aufnahme des Servers zeigt denselben Klick | Dev-Server mit dem Game, Java 25; siehe [Craftless im Monorepo](craftless.md) |

`bun run test` läuft in CI. `bun run test:e2e` braucht `mk server`.

**Aufnahme.** Jede Revision schreibt ihr `MessageLog` als Wire-Frames nach `plugins/Minekube/recordings/<game>/<start>-<revision>.ndjson`, kodiert über die Schemas der Komponente. Eine Runde wird zum Regressionstest, indem man die Datei nach `examples/<game>/recordings/` kopiert.

**Devtools.** `mk server` startet die [Effect-UI-Devtools](https://github.com/Effect-TS/effect/tree/main/packages/ui/devtools) und streamt jede laufende Aufnahme als Session hinein. `http://127.0.0.1:4774` zeigt Timeline, Ursachenketten und Model-Diffs read-only. Agents nutzen dieselben Daten über MCP (`.mcp.json`, `list_sessions`, `get_state`, `get_chain`, `diff_state`). `dispatch` bleibt aus.

## Nächste Schritte

### Paper-Vokabular

Das `Paper`-Vokabular bekommt Tags für sichtbaren Spielerzustand (`sidebar`, `line`, `bossbar`, `actionbar`, `menu`, `slot`). Ein Inventar-Menü ist dann ein View mit Klick-Handlern, die Messages senden. Scenes und Plays von `effect/ui/testing` greifen darauf ohne Server, weil der Host denselben Baum (`tag`, `attrs`, `text`, `children`) hält, den die Locators lesen. Die Welt selbst (Blöcke) bleibt imperativ.

### Remote-Ausführung

Für Logik im Worker oder Durable Object: Cloudflares Cap'n Web als RPC mit Objekt-Referenzen und Promise-Pipelining. `Paper.local` (synchron, im Tick) und `Paper.remote` (asynchron) werden zwei Layer desselben Services.

### Visuelles Replay am Tunnel

Das Message-Log rekonstruiert Spiellogik, nicht das, was Spieler sahen. Pakete an die Clients laufen ohnehin durch Connect. Ein Mitschnitt pro Match am Tunnel liefert echte Replays ohne Last auf Paper.

### Typen als Pakete

`@minekube/paper-types` wird pro Paper-Build in CI erzeugt und veröffentlicht. Ein Server meldet seinen Fingerabdruck (Version, Plugins); nur für fremde Plugins wird lokal ergänzt. Parameternamen fehlen heute (`arg1`), weil die API-JAR sie nicht enthält. Sie kommen aus dem Sources-JAR.

### Sicherheit

Heute sieht ein Game die ganze öffentliche JVM (`HostAccess.ALL`), wie ein Plugin. Für fremde Games: Allowlist pro Installation, Ressourcenlimits, getrennte Contexts. Das ist die Aufgabe des früheren „Auswahl“-Katalogs: Rechte, nicht Codegenerierung.

### Performance

Mit GraalVM-JDK wird Game-Code per Truffle JIT-kompiliert. Auf Standard-JDKs läuft GraalJS nur im Interpreter. Der Dev-Server nutzt deshalb GraalVM (`mise.toml`). Die Runtime warnt, wenn ein Handler den Server-Thread länger als 10 ms belegt.
