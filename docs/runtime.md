# Game-Runtime: Games direkt gegen die Server-API

*Technische Entscheidung, 4. Dezember 2026. Ersetzt den OpenAPI-Adapter aus der ersten Demo. Produktvision: [minekube-games.md](minekube-games.md).*

## Grundsätze

Diese Regeln gelten für jede Änderung. Wer eine davon brechen muss, stoppt und beschreibt die Lücke.

1. **Kein Feature-Code auf der JVM.** `apps/paper-runtime` enthält nur Mechanik: JS-Runtime hosten, Bundles laden und tauschen, Listener und Tasks besitzen und abräumen, JS auf dem Server-Thread halten, Rechte durchsetzen. Ein neues Game, Event, Menü, Befehl oder Weltfeature ändert dort nichts. Fehlt etwas, ist das eine Lücke der Runtime, die für alle Games gleich geschlossen wird.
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
        TYPES["packages/paper<br/>paper.d.ts aus der JAR"]
    end
    subgraph Server["Paper-Server"]
        RT["apps/paper-runtime<br/>MinekubeGames-Plugin"]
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
| Runtime | `apps/paper-runtime` | Paper-Plugin. Beobachtet `plugins/MinekubeGames/games/*.js`, ein JS-Context pro Game, Tausch bei Änderung, Deinstallation beim Löschen. Rund 250 Zeilen Kotlin. |
| Typgenerator | `apps/paper-runtime/src/typegen` | Liest alle öffentlichen Klassen aus `paper-api`, Adventure, Brigadier und JOML per Reflection, Nullability per ASM aus dem Bytecode. Schreibt `packages/paper/paper.d.ts`. |
| Typen | `packages/paper` | `Java.type("org.bukkit.Particle$DustOptions")` ist typisiert, `JavaEvents` listet jedes registrierbare Event. |
| SDK | `packages/games` | `Game.make`, `Game.on`, der `Paper`-Service und das Prelude mit Timern auf dem Server-Scheduler. |
| CLI | `tools/minekube-cli` | `mk server` richtet den einen Dev-Server ein und startet ihn, `mk dev <game>` baut und installiert bei jeder Änderung. |
| Beispiele | `examples/` | Games als Vorlage für Agents und als Beweis, dass kein Kotlin nötig ist. |

### Die ganze Kotlin-Fläche für Games

`GameHost` ist alles, was die Runtime neben der Server-API anbietet:

- `listen(eventClass, priority, ignoreCancelled, handler)` registriert einen Listener für jede Event-Klasse, auch aus fremden Plugins.
- `schedule(delayTicks, periodTicks, task)` ist der Server-Scheduler. Das Prelude baut darauf `setTimeout` und `setInterval` auf, sodass `Effect.sleep` und `Schedule` funktionieren.
- `log`, `report` für Server-Log und Fehler im Chat von Entwicklern.
- `server`, `plugin`, `revision`, `previousState`.

Beide Registrierungsarten gehören der Runtime. Stoppt ein Game, auch nach einem Absturz, sind seine Listener und Tasks weg.

### Threading

GraalJS-Contexts sind single-threaded. JS läuft deshalb nur auf dem Server-Thread. Asynchrone Events wie `AsyncChatEvent` warten bis zu einer Sekunde auf den Server-Thread und laufen dort. Der Handler kann sie damit ganz normal abbrechen.

### Hot Reload

`mk dev` schreibt das Bundle atomar. Die Runtime sieht die neue Datei, evaluiert sie in einem neuen Context und tauscht erst dann. Ein Bundle, das nicht evaluiert, ersetzt die laufende Revision nicht. Beim Tausch schließt die alte Revision ihren Scope. `stop()` kann einen serialisierten Zustand zurückgeben, den die neue Revision als `previousState` bekommt.

### Effect im Server

Game-Code ist normales Effect. Ein Handler aus `Game.on` läuft synchron in Paper's Dispatch (`Effect.runSyncWith`), kann also abbrechen und ändern. Wer länger arbeitet, forkt in den Scope des Games (`Effect.forkScoped`). Die Fiber läuft über Timer weiter und wird beim Reload unterbrochen.

## Nächste Schritte

### Effect UI als Minecraft-Renderer

`effect/ui` trennt den Renderer über eine öffentliche `Host`-Schnittstelle ab, ausdrücklich auch für native Ziele. Eine Minecraft-Vocabulary (`sidebar`, `line`, `bossbar`, `actionbar`, `menu`, `slot`) macht sichtbaren Spielerzustand zu `view(model)`. Ein Inventar-Menü ist dann ein View mit Klick-Handlern, die Messages senden, statt einer Kette von Aktionen. Hot Reload tauscht `update` und `view` und behält das Model. Der `MessageLog` von Effect UI liefert das Logik-Replay. Die Welt selbst (Blöcke) bleibt imperativ.

### Remote-Ausführung

Für Logik im Worker oder Durable Object: Cloudflares Cap'n Web als RPC mit Objekt-Referenzen und Promise-Pipelining. `Paper.local` (synchron, im Tick) und `Paper.remote` (asynchron) werden zwei Layer desselben Services.

### Visuelles Replay am Tunnel

Das Message-Log rekonstruiert Spiellogik, nicht das, was Spieler sahen. Pakete an die Clients laufen ohnehin durch Connect. Ein Mitschnitt pro Match am Tunnel liefert echte Replays ohne Last auf Paper.

### Typen als Pakete

`@minekube/paper` wird pro Paper-Build in CI erzeugt und veröffentlicht. Ein Server meldet seinen Fingerabdruck (Version, Plugins); nur für fremde Plugins wird lokal ergänzt. Parameternamen fehlen heute (`arg1`), weil die API-JAR sie nicht enthält. Sie kommen aus dem Sources-JAR.

### Sicherheit

Heute sieht ein Game die ganze öffentliche JVM (`HostAccess.ALL`), wie ein Plugin. Für fremde Games: Allowlist pro Installation, Ressourcenlimits, getrennte Contexts. Das ist die Aufgabe des früheren „Auswahl“-Katalogs: Rechte, nicht Codegenerierung.

### Performance

Mit GraalVM-JDK wird Game-Code per Truffle JIT-kompiliert. Auf Standard-JDKs läuft GraalJS nur im Interpreter. Der Dev-Server nutzt deshalb GraalVM (`mise.toml`). Die Runtime warnt, wenn ein Handler den Server-Thread länger als 10 ms belegt.
