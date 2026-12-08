# Zuschauen und spielen im Browser

*Vorschlag, 4. Dezember 2026. Noch nicht entschieden. Bezug: [Craftless im Monorepo](craftless.md), [Game-Runtime](runtime.md).*

Wer ein Minekube Game im Games-Browser findet, soll es sofort live im Browser sehen und ohne installiertes Minecraft mitspielen können: die echte Welt mit den echten Texturen, flüssig, einem Spieler folgend, frei fliegend oder selbst spielend. Über Minekube Connect gilt das für jeden erreichbaren Server, auch einen lokalen hinter dem Tunnel. Dieselben Daten sind die Welt-Spur jeder Aufnahme, sodass ein Replay im Browser und die Devtools tickgenau dasselbe zeigen. Dieses Dokument hält fest, was wir von bestehenden Projekten lernen und wie die Teile zusammenpassen.

## Was es schon gibt

Gelesen im Quelltext, Stand Dezember 2026:

| Projekt | Was es macht | Was wir lernen |
|---|---|---|
| [prismarine-viewer](https://github.com/PrismarineJS/prismarine-viewer) (410 Sterne, MIT) | Ein Mineflayer-Bot dekodiert das Protokoll in Node und schickt Chunks per socket.io an three.js im Browser. Section-Meshing in Web Workern. | Worker pro Section ist richtig. Es sieht schlecht aus, weil Tönungen fest aus 1.16.2 stammen (`minecraft-data('1.16.2').tints`), es kein Licht gibt ("Fake lighting"), AO vereinfacht ist (`TODO correctly interpolate ao`), Entity-Modelle handgebaut sind und Assets aus einer Community-Kopie kommen. three.js 0.128. |
| [minecraft-web-client](https://github.com/zardoy/minecraft-web-client) (375 Sterne, MIT) | Voller Client im Browser über einen Protokoll-Proxy, React-UI. | Gute Steuerung im Browser: `requestPointerLock({ unadjustedMovement: true })`, Gamepad, Touch. Laut eigener Doku "we don't even support lighting". Wartung eingestellt. |
| [ServerReplay](https://github.com/senseiwells/ServerReplay) / [Arcade](https://github.com/CasualChampionships/arcade) (MIT) | Serverseitige Aufnahme der Pakete an zwei Stellen: `ChunkHolder.broadcast` und `TrackedEntity.sendToTrackingPlayers`. Der Start ist ein simulierter Login (`ChunkSender`). `ReplayViewer` spielt einem Spieler eine Aufnahme über seine Verbindung vor, ohne Weltkopie. | Pakete statt Events: vollständig. Schnappschuss plus Deltas. |
| [Flashback](https://modrinth.com/mod/flashback) (462 Sterne, alle Rechte vorbehalten, nur Ideen) | Client-Aufnahme, Zeit in Ticks (`NextTick`), alle 5 Minuten ein Abschnitt mit Schnappschuss, Chunk-Daten dedupliziert. | Ticks als Uhr. Schnappschüsse in Abständen machen Spulen schnell. |
| [ReplayMod](https://github.com/ReplayMod/ReplayMod) (1030 Sterne, GPL-3) | Client-Aufnahme der Pakete als `.mcpr`. | Offenes Format, Marker auf der Zeitleiste. |
| [CoreProtect](https://github.com/PlayPro/CoreProtect), [Ledger](https://github.com/QuiltServerTools/Ledger), [AdvancedReplay](https://github.com/Jumper251/AdvancedReplay) | Blockänderungen über 95 Listener, 105 Mixins oder einzelne Events. | Event-basiert bleibt lückenhaft (`/fill`, Physik, Flüssigkeiten). Nicht so. |

## Grundsätze

1. **Echte Ressourcen, nicht von uns verteilt.** Der Browser lädt das Client-JAR der Server-Version direkt von Mojang. Geprüft: `piston-meta` und `piston-data` senden `Access-Control-Allow-Origin: *`. Er lädt das JAR (41 MB) einmal ganz, prüft es gegen Mojangs SHA-1 und legt es in die Cache Storage des Browsers; jeder weitere Besuch liest es von dort. Nur Ausschnitte per `Range` zu laden, spart nichts: Mojangs CDN ignoriert `Range` oft und schickt das ganze JAR, und Chrome nimmt Teilantworten kaum aus dem Cache. Gemessen waren das 110 MB beim ersten und 170 MB beim zweiten Besuch. Skins kommen ebenso direkt von `textures.minecraft.net` (CORS offen).
2. **Die Welt wird so gezeichnet wie im Spiel.** Blockstates mit Varianten und Multipart, Modell-Vererbung, Element-Rotation, UV-Lock, die Tönung aus dem Spiel selbst, Smooth Lighting aus Himmels- und Blocklicht mit AO wie Vanilla, animierte Texturen, Mipmaps, sortierte Transparenz für Wasser und Glas, Nebel und Himmelsfarbe nach Tageszeit.
3. **Ein Weltstrom für alles.** Live-Ansicht, Welt-Spur einer Aufnahme, Replay im Browser und Devtools lesen dasselbe Format mit derselben Tick-Uhr wie das Game-Log (`tick`, die Spielzeit der Welt).
4. **Kein handgeschriebener Feature-Code auf der JVM.** Wer den Weltstrom erzeugt, ist ein Bundle in Effect TS gegen die generierten Typen. Die Runtimes bekommen höchstens generische Mechanik.
5. **Effect UI für die App.** Spielliste, Folgen, Zeitleiste, Steuerung und Zustand sind Effect-UI-Komponenten; die 3D-Ansicht ist eine Komponente, die ihr Canvas und ihre Worker als Effect-Services hält.

## Pflege bei Updates

Jede Minecraft-Version soll ohne Handarbeit laufen:

- **Was in den Assets steht, liest der Browser zur Laufzeit aus dem JAR**: welche Blöcke es gibt, ihre Modelle und Rotationen, welche Texturen in den Atlas gehören (`atlases/blocks.json`), Animationen, Colormaps. Auch die Render-Schicht (fest, ausgeschnitten, durchscheinend) steht seit 26.x nicht mehr in einer Liste im Code: Der Client bestimmt sie aus den Pixeln im UV-Bereich und `force_translucent`.
- **Was nur im Spielcode steckt, berechnet der echte Client und schickt es im Weltstrom mit**: Tönung (Biome, Rotstein), Zustände als Namen statt als IDs. Keine Tabellen wie in [minecraft-web-client](https://github.com/zardoy/minecraft-web-client), dessen Tönungen aus 1.16 stammen.
- **Die Backregeln folgen benannten Client-Klassen** (`FaceBakery`, `BlockModelRotation`, `BlockMath`, `CuboidRotation`, `VariantSelector`, `KeyValueCondition`). Ein Orakel prüft sie: Ein Client-Bundle schreibt die gebackenen Quads des echten Clients für jeden Blockzustand, `packages/sdk/view/test/models.e2e.ts` vergleicht sie mit unseren. Nach einem Update nennt der Test jeden Zustand, der anders backt. Es prüft auch jede Blocktextur: dekodierte Pixel, Transparenz, Animationsframes und alle Mip-Stufen. Stand 26.3: alle 35.723 Zustände und alle 1.300 Texturen gleich.

## Datenweg

```
Game-Server (Paper) ──Spielerpakete──▶ Kamera-Client (Fabric, Bundle in Effect TS, Spectator)
                                              │ Weltstrom: Schnappschuss + Deltas pro Tick
                                              ▼
                                       Daemon (HttpApi, Stream pro Game)
                                         │                    │
                              Browser-Zuschauer (viele)   Aufnahme (Welt-Spur neben dem Game-Log)
```

**Erzeuger, erster Schritt: ein Kamera-Client.** Der Daemon startet pro beobachtetem Game einen headless Client im Spectator-Modus. Das echte Spiel dekodiert jedes Paket jeder Version, hält Licht und Biome und kennt die Tönung. Ein Kamera-Bundle liest daraus den Weltstrom: beim Start die geladenen Sections, danach Änderungen und Entity-Positionen pro Tick. Die Fabric-Runtime meldet Bundles dafür generisch jede Section, die der Client neu zeichnen will (`ClientHost.onSectionsChanged`, ein Mixin auf `LevelExtractor.setSectionDirty`): Dort enden Blockänderungen, Licht, das der Client selbst nachrechnet, und ankommende Chunks. Kosten: ein Client-Prozess pro beobachtetem Game, nicht pro Zuschauer.

**Erzeuger, später: auf dem Server.** Für viele Server ohne zusätzlichen Prozess liest die Paper-Runtime den Schnappschuss über die stabile `ChunkSnapshot`-API und die Deltas aus den Paketen, die der Server ohnehin an Spieler schickt (Netty-Pipeline, wie ProtocolLib). Das braucht Server-Interna pro Version und kommt erst, wenn der Browser-Teil steht. Der Browser merkt den Unterschied nicht: Das Format ist dasselbe.

## Im Browser spielen

Drei Wege, ein Spiel im Browser spielbar zu machen:

| Weg | Genauigkeit | Kosten pro Spieler | Bild |
|---|---|---|---|
| Client in JS nachbauen (minecraft-web-client) | Protokoll, Physik und Inventar nachgebaut; laut eigener Doku ungenau, Arbeit pro Version | keine | eigener Renderer |
| Echten Client als Video streamen (Cloud-Gaming) | exakt | GPU und Video-Encoder | komprimiertes Video, Latenz bei jeder Bewegung |
| **Echter Client ohne Bild, unser Renderer im Browser** | exakt: das echte Spiel spricht das Protokoll, simuliert Bewegung und Inventar | ein Client-Prozess ohne GPU | scharf, in Bildschirmauflösung, lokal gezeichnet |

Für Zuschauer und für Spieler ohne eigenes Minecraft nehmen wir den dritten Weg. Er ist derselbe Datenweg wie das Zuschauen: Zuschauen ist Spielen ohne Eingaben. Den zweiten Weg bauen wir daneben, als zweite Säule (entschieden am 6. Dezember 2026, siehe [Den echten Client streamen](#den-echten-client-streamen)): Er zeigt das ganze Spiel ohne Nachbau, und die Agent-Schleife sieht und steuert damit genau, was ein Spieler sieht.

- Der Daemon startet pro Spieler einen Client der Fabric-Runtime, der nicht rendert (generische Mechanik in der Runtime) und den Weltstrom aus seiner Sicht erzeugt.
- Der Browser zeichnet den Strom und schickt Eingaben zurück: Tasten, Blickrichtung, Klicks, Hotbar, Chat. Die Blickrichtung wirkt sofort lokal; Bewegung kommt zunächst vom Client zurück (Latenz Browser zu Client), später mit lokaler Vorhersage und Abgleich.
- Hotbar, Leben, Chat, Inventar und Container sind Effect-UI-Komponenten aus dem Zustand des Clients, mit den echten Item-Texturen.
- Der Client verbindet sich mit jeder Adresse, auch mit lokalen Servern über einen Connect-Tunnel. Für Server im Online-Modus meldet sich der Spieler im Browser bei Microsoft an; das Token nutzt nur sein Client.

## Den echten Client streamen

*Entschieden am 6. Dezember 2026, noch nicht gebaut.* Neben dem Weltstrom streamt ein echter Client sein Bild als Video in den Browser, und der Browser steuert ihn. Das ist das echte Spiel, pixelgenau: Shader, Resource Packs, Inventar, Dialoge, alles, was der Client zeichnet, ohne dass der Browser es nachbaut.

| | Weltstrom und eigener Renderer | Gestreamter Client |
|---|---|---|
| Bild | scharf in Bildschirmauflösung, nur was portiert ist | exakt das Spiel, als Video |
| Kosten pro Zuschauer | fast keine: der Browser zeichnet selbst | ein Client mit GPU und Hardware-Encoder pro Strom |
| Bandbreite | 10 bis 20 KB/s | einige Mbit/s |
| Wofür | viele Zuschauer, freie Kamera, Karten, Einbetten, die Kamera von games.minekube.com | im Browser spielen, Bug zeigen, Agenten und Bots, Trailer |

Kein Screenshot-Strom: Das Bild wird dort abgegriffen, wo der Client den fertigen Frame anzeigt, und verlässt die GPU nicht, bis es kodiert ist.

1. **Abgreifen am Frame-Ende.** Ein generischer Baustein der Fabric-Runtime (Kotlin) hängt sich direkt vor den Buffer-Swap. Der fertige Frame liegt dort als Textur auf der GPU.
2. **Ohne Kopie zum Encoder.** Auf macOS landet der Frame in einer IOSurface, die VideoToolbox direkt liest. Auf Linux mit NVIDIA nimmt NVENC die Textur über GPU-Interop. Rendert der Client mit Vulkan, geht dasselbe über den Speicher-Export von Vulkan. Wo das nicht geht, liest die Runtime asynchron über mehrere Puffer zurück, ohne dass der Render-Thread auf die GPU wartet.
3. **Farbraum auf der GPU.** Ein Shader wandelt RGB in das Eingabeformat des Encoders (NV12), die CPU fasst kein Pixel an.
4. **Encoder auf Latenz.** Hardware-Encoder (H.264, HEVC oder AV1), keine B-Frames, Ratecontrol für niedrige Latenz, Intra-Refresh statt großer Keyframes, jeder Frame geht raus, sobald er kodiert ist, unveränderte Frames werden übersprungen.
5. **WebRTC.** Video und Ton über UDP mit Staukontrolle, NACK und FEC; der Browser dekodiert in Hardware. Encoder und Transport sind Rust über FFM, wie der Connector.
6. **Eingaben zurück.** Über einen DataChannel: Mausbewegung unzuverlässig und sofort, Tasten und Klicks zuverlässig. Ein zweiter generischer Baustein der Fabric-Runtime speist sie in das Eingabesystem des Clients ein. Derselbe Baustein fängt im Headless-Modus nie die Maus des Rechners ein.
7. **Ton.** Wird ebenso direkt abgegriffen und im selben Strom geschickt.

Ziele, gemessen und auf der Performance-Seite eingetragen: unter 1 ms pro Frame auf dem Render-Thread, im LAN unter 30 bis 50 ms vom Rendern bis zum Bild im Browser, so viele Frames pro Sekunde, wie der Client rendert.

**In der Agent-Schleife.** Ein Agent sieht über MCP denselben Strom wie ein Mensch: einzelne Frames auf Anfrage, an die Zeitleiste der Aufnahme gebunden, und steuert den Client über dieselben Eingaben, die der Browser schickt. Bots und Menschen benutzen damit dieselben Bausteine, und ein Mensch kann einen Bot mitten im Test übernehmen.

Ein Client, der für jemanden spielt, braucht dessen Minecraft-Account: Im Browser spielen heißt mit dem eigenen Account. Anonyme Zuschauer bekommen den Weltstrom.

Schritte:

1. Lokal: `mk client --stream` zeigt das Bild eines Bots in den Devtools, nur ansehen; gemessen.
2. Steuern aus dem Browser: Maus und Tastatur, ein Mensch übernimmt einen Bot.
3. Agenten: Frames und Eingaben über MCP, an Aufnahmen gebunden.
4. Im Browser spielen für Spieler, auf Servern mit GPU, betrieben über Minekube Cloud.

## Ohne Kamera-Bot im Spiel

*Idee, 6. Dezember 2026. Wird genauer durchdacht, wenn sie gebraucht wird.* Heute erzeugt ein Kamera-Client im Spiel den Weltstrom. Der Browser zeichnet Blöcke selbst, aber Entity-Modelle und ihre Animationen, Partikel, Himmelszustand, Glyphen und Skins kommen vom echten Client. Ohne Client müssten wir genau das nachbauen. Drei Stufen, ohne diesen Nachbau:

1. **Unsichtbarer Kamera-Client.** Der Bot bleibt, aber die Runtime des Servers führt Kamera-Instanzen generisch: nicht in der Tab-Liste, kein Spieler. Ein Kamera-Client bedient über das Relay schon heute beliebig viele Zuschauer.
2. **Kein Spieler auf dem Server, der Client läuft abgekoppelt (Standard für das volle Bild).** Die Runtime des Servers erzeugt für einen virtuellen Zuschauer die Pakete, die der Server einem Spectator an dieser Stelle schicken würde (Chunks mit Licht, Entities, Wetter, Zeit), mit der Serialisierung des Servers selbst. Ein headless Client verbindet sich nicht, sondern bekommt diesen Strom eingespeist, wie bei der Replay Mod, und das Kamera-Bundle erzeugt daraus den Weltstrom wie heute. Der Server sieht keinen Spieler, der Client bleibt die Quelle des Renderings, neue Versionen bringen ihre Entities und Partikel selbst mit. Derselbe Paketstrom ist eine Welt-Aufnahme: Replays laufen im Browser, ohne dass der Server noch läuft.
3. **Nur der Server, ohne Client (Vorschau).** Blöcke, Licht, Wetter und Zeit kommen direkt vom Server, Spieler und Entities nur als einfache Marker. Fast ohne Kosten, für viele Games gleichzeitig im Games-Browser: Vorschaubilder und Übersichtskarten (Schritt 7, Erzeuger auf dem Server). Das volle Bild auf diesem Weg hieße, das Rendering des Clients für Hunderte Entity-Arten nachzubauen und bei jedem Update nachzuziehen; das bauen wir nicht.

## Weltstrom

Ein eigenes Format mit Effect Schema (`packages/sdk/view/src/World.ts`), eine JSON-Zeile pro Frame, nicht das Minecraft-Protokoll. Das Kamera-Bundle (`packages/sdk/view/camera/camera.ts`) schreibt es nach `<Spielverzeichnis>/minekube/world/stream.ndjson`, der Daemon reicht es unter `GET /clients/:name/world` durch (`HttpApiSchema.StreamUint8Array`, nur der laufende Lauf). Der Browser bleibt frei von Protokoll-Codecs pro Version; Blockstates reisen als Namen (`Block{minecraft:oak_stairs}[facing=north,...]`) und werden mit den Modellen aus demselben JAR aufgelöst. Was nur Spielcode weiß, rechnet der Client aus und schickt es mit, sodass der Browser keine Blocktabellen kennt.

- `Hello`: Minecraft-Version, Dimension, Höhe; bei jedem Dimensionswechsel.
- `States`: neue Blockstates, fortlaufend nummeriert, mit den Fakten, die Licht und AO brauchen (Lichtemission, `solidRender`, `shadeBrightness`, volle Kollisionsform, ...).
- `Section`: Blockstate-Nummern, pro Block die sichtbaren Flächen (`Block.shouldRenderFace` mit allen Ausnahmen wie Glas an Glas), Himmels- und Blocklicht aus dem Lichtspeicher des Clients, Tönungen (Biome, Rotstein) und Modell-Versätze. Einheitliche Arrays reisen als ein Eintrag. Im Mittel 1,3 KB pro Section, 0,35 ms Client-Zeit; die Kamera nimmt sich höchstens 4 ms pro Tick.
- `Unload`: Section verlassen.
- `View`: Position, Blick und die Matrizen des Clients, mit der Uhrzeit des Clients, wenn sie sich ändern.
- `Look`: Lichtkarte, Nebel, Flächenhelligkeit, die zwei Richtungslichter für Entities (`Lighting`), die Stärke des Verzauberungsschimmers (Option "Glint Strength"), der Himmel (`SkyRenderState` samt Blitz des End) und die Wolken (Farbe, Höhe, Option, Reichweite), nur die geänderten Felder und nur, wenn sich dadurch ein Pixel der gesendeten Sections ändert. Das Flackern des Blocklichts würfelt der Client jeden Tick neu; es zählt nur, wenn in den Sections Blocklicht vorkommt.
- `Tick`: Spielzeit und Tageszeit, einmal pro Sekunde und wenn sich der Takt ändert, mit der Uhrzeit des Clients und dem Takt (Ticks pro Millisekunde, 0 bei `tick freeze`), damit der Browser die Spielzeit zwischen Ticks weiterzählt (Wolken, Wetter, Endportal); zeigt auch, dass der Client noch in einer Welt ist.
- `Weather`: Stärke von Regen und Schnee, der Radius und die Säulen, die `WeatherEffectRenderer` zeichnet (Position, Unter- und Oberkante, Licht, Regen oder Schnee, 14 Byte pro Säule). Die Säulen kommen nur, wenn sie sich ändern (ein anderer Block unter der Kamera, ein anderer Radius, sonst höchstens einmal pro Sekunde); die Bewegung der Tropfen und Flocken rechnet der Browser mit dem Zufall des Clients aus Spielzeit und Säule. Ein Regentest schickt so rund 70 Frames mit zusammen 13 bis 22 KB.
- `Particles`: pro Tick die Partikel, wie die Partikelgruppen des Clients sie für ein Bild ablegen (`QuadParticleRenderState`), am Anfang und am Ende des Ticks: Position, Drehung gegen die Kamera, Größe, Sprite mit Namen und Atlas, Licht und Farbe, 56 Byte pro Partikel. Der Browser bewegt sie dazwischen. Ändert sich nichts (eingefrorene Ticks), schweigt dieser Teil. Bei Regen mit Spritzern sind es um 13 KB pro Tick.
- `Models`: neue Entity-Modelle und Render-Typen, fortlaufend nummeriert wie `States`, jedes einmal. Ein Modell ist sein Teilebaum (`ModelPart.visit`): pro Teil Elternteil, Ruhepose und die Flächen seiner Würfel (Normale, vier Ecken mit UV, als Float32 in Base64). Ein Render-Typ trägt, was der Client in `RenderType` und `RenderPipeline` festlegt: Textur, Shader-Defines (Cutout, Licht pro Fläche, Overlay, ...), Culling, Mischen, Tiefentest, Tiefe schreiben, Lichtkarte, Overlay, die Ebenen-Transformation, die Schimmer-Textur (`GlintSampler`) und ob der Client seine Quads von hinten nach vorn sortiert (`sortOnUpload`). Render-Typen sind nach ihrem Inhalt nummeriert: Manche Renderer bauen jedes Bild einen neuen (Wirbel eines geladenen Creepers, Wind einer Breeze), die nur in der Texturmatrix abweichen. Dazu Meshes: die gebackenen Quads eines Items, Blockmodells oder Textes, gruppiert nach Render-Typ, Sprite, Tönungsindex und Leuchten, jedes einmal. Und Texturen, die der Client zur Laufzeit gebaut hat: Skins und Ausschnitte von Font-Seiten.
- `Entities`: pro Tick die Entities und Block-Entities in Sicht, die sich geändert haben, und die verschwundenen. Jedes ist, was sein Renderer in `SubmitNodeStorage` submittet: pro Modell Modell- und Render-Typ-Nummer, Atlas-Sprite (Truhen), Pose- und Normalenmatrix, Lichtkoordinaten, Overlay-Farbe, Tönung und die Teile, deren Pose `setupAnim` geändert hat, versteckt oder ausgelassen, und die Texturmatrix des Render-Typs in diesem Tick (Schimmer, Wirbel). Items, Blockmodelle und Text kommen als Mesh-Nummer mit Pose, Licht, Overlay und Tönungsschichten. Alles andere (Schatten, Flammen, Leinen, Fallblöcke) zeichnet eine frische Instanz des Feature-Renderers des Clients in einen eigenen Vertex-Puffer; die Vertices reisen so, wie der Client sie geschrieben hat, nach Render-Typ und Atlas-Sprite. Dazu die Position und die Uhrzeit des Clients, damit der Browser zwischen Ticks interpoliert wie beim Blick. Stehen alle still, schweigt dieser Teil des Stroms. Ein bewegtes Entity kostet 0,4 bis 2,7 KB pro Tick (Zombie mit vier Rüstungsteilen: sechs Modelle), die Kamera 0,4 bis 0,8 ms pro Tick für 4 bis 44 Entities.

In Ruhe, ohne Blocklicht in Sicht und ohne bewegte Entities, schickt der Strom so nur den `Tick` pro Sekunde (unter 50 Bytes).

- Später: in Aufnahmen alle paar Minuten ein voller Schnappschuss, damit Spulen nicht von vorn beginnt.

## Renderer

- **WebGPU mit [vgpu](https://github.com/vercel-labs/vgpu)** (Vercel Labs, MIT, 0.6). Ein Voxel-Renderer braucht keinen Szenengraph, keine PBR-Materialien und keine Loader von three.js, sondern eigene Shader: Atlas, Lichtkarte, AO pro Ecke, Nebel. vgpu ist eine dünne Schicht genau dafür: eigene Vertex-Buffer pro Section, Tiefe, Render-Bundles (einmal aufzeichnen, jedes Bild abspielen), Indirect-Draws für Culling auf der GPU. WGSL-Dateien werden typisiert importiert, Bindungen kommen aus der Reflexion. Derselbe Code rendert headless in Node (Dawn) und gegen einen Mock. So vergleicht ein Test echte Pixel mit einem Screenshot aus dem Client. vgpu ist nicht von sich aus schneller als three.js, beide laufen auf WebGPU. Der Gewinn ist, dass nichts zwischen unseren Buffern und der GPU liegt.
- **Kein WebGL2-Rückfall.** vgpu kennt nur WebGPU. Das ist [in allen großen Browsern verfügbar](https://web.dev/blog/webgpu-supported-major-browsers). Ohne WebGPU zeigt die Seite einen Hinweis. Assets, Modelle und Meshing hängen nicht an der GPU-Schicht; ein WebGL2-Pfad könnte dieselben Buffer zeichnen, wenn Nutzerzahlen ihn verlangen.
- **Risiko**: vgpu steht vor 1.0, die API kann sich ändern. Die GPU-Schicht bleibt deshalb klein und an einer Stelle.
- **Meshing in einem Worker-Pool** (`Mesher`): min(4, Kerne - 1) Worker, je zwei Aufträge unterwegs, nachgefüllt, sobald einer zurückkommt, aus einer Warteschlange, die einmal pro Bild nach Abstand sortiert wird. Ein Auftrag trägt die Section (16³) und ihre 26 Nachbarn; die Worker kennen nur die Blockstates und ihre gebackenen Modelle, das Ergebnis kommt als Transferable. Flächen zu verdeckten Nachbarn entfallen; Licht und AO pro Ecke wie Vanilla. Der Haupt-Thread lädt nur noch hoch und zeichnet.
- **Sichtkegel**: Sections außerhalb des Sichtkegels (die vier Seitenebenen aus Projektion mal Blick, um einen Block erweitert) werden nicht gezeichnet, Entities in Sections, die der Client nicht zeichnet, schickt das Bundle nicht.
- **Atlas im Worker** aus den PNGs des JARs, mit `.mcmeta`-Animationen und Mipmaps.
- **Entities wie im Client.** Entity-Modelle stecken im Spielcode, nicht in den Assets. Der Client baut seit 26.x für jedes Entity einen Render-State und "submittet" dann Modelle an einen Sammler (`SubmitNodeCollector`): einen Baum aus `ModelPart`s mit Würfeln, dazu Render-Typ mit Textur, Pose, Licht, Overlay und Tönung. Das Kamera-Bundle ruft dafür jeden Tick die Methoden des Clients auf (`EntityRenderDispatcher.extractEntity` und `submit` in einen eigenen `SubmitNodeStorage`), ruft `setupAnim` des Modells auf und liest die Teile ab (`ModelPart.visit`; Bundles dürfen Java-Interfaces mit JS-Funktionen bedienen). So kommen Animationen, Rüstung, Sättel, Köpfe und Block-Entities (Truhen, Schilder, Banner, Betten) auf einem Weg, ohne Tabelle pro Mob. Nichts wird vorab exportiert oder von uns gehostet: Der laufende Client des Zuschauers liefert die Geometrie wie die Sections.
- **Entity-Shader**: Portierung von `entity.vsh`/`entity.fsh` des Clients (zwei Richtungslichter aus `Lighting`, Lichtkarte über die Lichtkoordinaten, Overlay-Textur für das Rot bei Schaden, Tönung, Cutout und Transparenz je Render-Typ). Welche Eigenschaften ein Render-Typ hat (Mischen, Culling, Tiefe schreiben), schickt der Client mit.
- **Spieler-Skins** sind keine Dateien im JAR: Standard-Skins schon, echte Skins lädt der Client von `textures.minecraft.net` und verarbeitet sie (altes Format, Transparenz). Das Kamera-Bundle schickt die Pixel dieser `DynamicTexture` einmal mit dem ersten Render-Typ, der sie nutzt; der Browser lädt nichts von Mojang nach.
- **Text** (Namensschilder, Schilder) zeichnet der Client mit Glyphen aus Font-Seiten, die nur auf der GPU liegen (`FontTexture`). Das Bundle legt die Glyphen eines Textes mit `Font.prepareText` aus und liest die benutzten Stellen einer Seite einmal per GPU-Kopie zurück (wie `Screenshot`); sie reisen als Ausschnitt dieser Textur.
- **Bewegung zwischen Ticks interpoliert**, gezeichnet mit der Bildrate des Bildschirms.
- **Kamera**: Spieler folgen (weich, wahlweise aus seiner Sicht oder dahinter), frei fliegen mit Pointer Lock (`unadjustedMovement`), WASD und Beschleunigung, Touch und Gamepad.
- **Budget**: 60 fps bei 8 Chunks Sichtweite auf einem Laptop. Gemessen mit einem synthetischen Hügelstrom (1.902 Sections, 750 Meshes) auf diesem Mac, Mittelwerte mehrerer Läufe:

  | | vorher | Worker | Worker und Sichtkegel |
  |---|---|---|---|
  | bis alles vernetzt ist | 1,45 bis 1,5 s | 0,37 bis 0,43 s | 0,34 bis 0,38 s |
  | Skriptzeit pro Bild beim Vernetzen (Median) | 9,5 ms | 5,4 ms | 4,3 ms |
  | Skriptzeit pro Bild danach | 4,4 ms | 4,4 ms | 1,8 ms |

  Die Bilder blieben dabei immer bei 16,7 ms.

## Schritte

1. Assets im Browser: Version wählen, JAR laden und im Browser behalten, Blockstates, Modelle und Texturen laden, Atlas bauen. Eine Testseite zeigt jeden Block einzeln, gegen Screenshots aus dem echten Client geprüft. Erledigt: Laden (`Mojang`, `Zip`, `Assets`), Backen (`BlockState`, `Model`, Zufallsvarianten mit dem Positions-Seed des Clients), Texturen samt Mip-Stufen und Render-Schicht (`Png`, `Sprite`, `Atlas`), alles gegen das Orakel geprüft; `/blocks` in `apps/platform/web` zeichnet jeden Block mit vgpu. Der Renderer portiert die Shader des Clients (Lichtkarte, Nebel, `sampleNearest`, umgekehrte Tiefe). `scene.e2e.ts` vergleicht ein Bild aus dem Browser mit dem Screenshot des Clients: Stand 26.3 weichen 0,4 % der Pixel im Inneren um mehr als 8 von 255 ab, im Mittel 0,1.
2. Weltstrom-Schema und Kamera-Bundle im Client; der Daemon reicht den Strom durch. Erledigt: `world.e2e.ts` liest den Strom eines echten Clients über den Daemon und prüft Flächen, Licht, Tönung und eine Änderung danach.
3. Section-Renderer mit Licht und Tönung; die Launcher-Welt im Browser neben einem Screenshot aus dem Client. Erledigt: `Terrain` vernetzt die Sections des Stroms wie `ModelBlockRenderer` (Flächenmasken des Clients, Zufallsvarianten, Versätze, Tönungen), `Lighter` portiert `BlockModelLighter` (AO und weiches Licht, flaches Licht bei leuchtenden Blöcken), der Atlas hat den Rand des Clients um jedes Sprite. Eine Section kostet im Mittel 1,6 ms. `terrain.e2e.ts` vergleicht ein Bauwerk auf der Launcher-Welt mit dem Screenshot des Clients: 2 von 1,1 Millionen Pixeln weichen um mehr als 8 von 255 ab, im Mittel 0,01. `/watch?client=<Name>` in `apps/platform/web` zeigt einen laufenden Client live (Vite leitet `/daemon` an den lokalen Daemon weiter). Den Blick spielt `Playback` weich ab: Jeder View trägt die Uhrzeit des Clients, der Browser läuft 120 ms hinterher und interpoliert Position, Yaw und Pitch zwischen zwei Views, egal wie gebündelt sie ankommen. Seitdem dazugekommen:

- **Flüssigkeiten**: Das Bundle (`camera/fluids.ts`) rechnet pro Flüssigkeitsblock, was von `FluidRenderer.tesselate` vom Nachbarn abhängt (sichtbare Flächen nach Verdeckung, Höhe pro Ecke, Fließrichtung, Tönung, Licht, Overlay neben Glas und Laub), und schickt es als 40 Byte im Feld `fluids` der Section. Der Browser (`Fluid`) baut daraus die Quads wie der Client. Gleitkommamethoden des Clients rechnet das Bundle mit `Math.fround` nach, weil Graal `Float` beim Reflexionsaufruf zu einer JS-Zahl auspackt.
- **Sortierung innerhalb einer Section**: Durchscheinende Quads stehen wie bei `MeshData.sortQuads` nach Abstand ihrer Mitte vom Auge, weit zuerst, und werden neu sortiert, wenn das Auge den Block wechselt (`scheduleTranslucentSectionResort`).
- **Animierte Texturen**: Das Bundle schickt Bild und Tick jeder Animation (`Animations`, `Animate`), der Browser spielt sie auf der Uhr des Stroms ab, wie `AnimationState.tick` auch mit Interpolation.
- **Himmel**: Das Bundle schickt den `SkyRenderState` des Clients mit dem Environment, `Sky` portiert `SkyRenderer` (Himmelsscheibe unter Nebel, Glut bei Sonnenauf- und -untergang, Sonne, Mond mit Phase, die Sterne mit dem Seed des Clients, die dunkle untere Hälfte). `sky.e2e.ts` schaut in der Dämmerung nach Westen in die untergehende Sonne: 2 von 1,6 Millionen Pixeln weichen ab, im Mittel 0,00.
- Das Bundle schickt nur Sections, die der Client zeichnet (die Ecken des Quadrats fallen weg wie bei `isInViewDistance`), und nur Entities in solchen Sections, wie `LevelExtractor.isEntityVisible`.

- **Worker und Sichtkegel**: Vernetzt wird im Worker-Pool, gezeichnet nur, was im Sichtkegel liegt (Zahlen unter Renderer).
- **Wolken**: `Clouds` portiert `CloudRenderer` (Zellen aus `clouds.png`, schöne und schnelle Wolken, Reihenfolge Ring um Ring, `clouds.vsh`/`clouds.fsh`), bewegt mit der Spielzeit des Stroms.
- **Wetter**: `Weather` zeichnet die Säulen des Clients mit `rain.png` und `snow.png` wie `WeatherEffectRenderer`, mit dem Zufall des Clients pro Säule (`Random`, Javas LCG mit Float-Rechnung) und dem Partikel-Shader des Clients. Verdunkelung und Blitzhelligkeit stecken schon im Himmel und in der Lichtkarte des Clients; der Blitz selbst kommt als Geometrie eines Entities und läuft durch eine Portierung von `rendertype_lightning`.
- **Partikel**: Das Bundle (`camera/particles.ts`) lässt die Partikelgruppen des Clients ablegen, was sie zeichnen würden, und schickt es als `Particles`; `Particles` im Browser baut die Quads wie `renderRotatedQuad`, mit Sprites aus dem JAR in einem eigenen Atlas, undurchsichtig nach den Entities, gemischt nach den gemischten Entities. Keine Zeile Code kennt eine Partikelart.
- **End und Nether**: `Sky` zeichnet den Kasten aus `end_sky.png` und den Blitz des End an der Stelle und in der Stärke, die der Client schickt; der Nether hat wie beim Client keinen Himmel, nur Nebel.
- **Leuchtfeuer, Endportal, Endtransitportal**: Der Strahl läuft durch eine Portierung von `rendertype_beacon_beam`, Portal und Transitportal durch `rendertype_end_portal` mit allen Ebenen und der Spielzeit; Render-Typen tragen dazu ihre weiteren Texturen (`Sampler1`). Leuchtfeuer sind globale Block-Entities (`shouldRenderOffScreen`), das Bundle holt sie jetzt wie der Client.
- **Tiefenversatz und Kompass-Schimmer**: Entity-Draws nutzen den `glPolygonOffset` des Render-Typs (leuchtender Schildtext). Kompass und Uhr (`FoilType.SPECIAL`) bekommen den Schimmer nach ihrer Form wie bei `SheetedDecalTextureGenerator`.

`terrain.e2e.ts` zeigt jetzt dazu Wasser hinter Glas, eine geflutete Treppe, fließendes Wasser und Lava, unter dem Himmel: 1 bis 2 von 1,6 Millionen Pixeln weichen ab, im Mittel 0,00, keines von 5.332 Randpixeln. `sky.e2e.ts` vergleicht ganze Bilder (1.634.348 Pixel, mehr als 8 von 255 daneben): Dämmerung 2, Wolken von unten 2 bis 5 und von oben 4 bis 5, Regen 37 bis 49, Partikel aus allen Atlanten 5 bis 12, Blitz bei Nacht im Regen 48 bis 210, End beim Blitz 46, Nether 9, Leuchtfeuer, Portale, leuchtender Schildtext, Kompass und Uhr 35 bis 68. Schnee liegt bei 1.600 bis 2.300 (0,1 bis 0,15 %, Mittel 0,07 bis 0,1) und hat deshalb eine eigene Grenze von 0,2 %: Flocken sind einzelne Texel einer Textur, die der Client mit der Spielzeit um Tausende Umdrehungen verschiebt, und wo eine Texelkante auf eine Pixelmitte fällt, runden die GPU des Clients und die des Browsers verschieden.
4. Entities und Spieler. Erledigt für Modelle: Das Kamera-Bundle (`camera/entities.ts`) lässt jeden Tick `EntityRenderDispatcher` und `BlockEntityRenderDispatcher` in einen eigenen `SubmitNodeStorage` submitten und schickt `Models` und `Entities`. Was der Client privat hält (Textur und Eigenschaften eines Render-Typs, Overlay-Textur, Richtungslichter), liest es per Reflexion. `Entities` im Browser interpoliert Positionen, Posen und Teile-Posen zwischen Ticks auf derselben Uhr wie `Playback` (`Clock`), der Renderer portiert `entity.vsh`/`entity.fsh` und zeichnet Undurchsichtiges nach den festen Blöcken, Gemischtes nach dem durchscheinenden Terrain von hinten nach vorn. `/watch` zeigt die Entities eines laufenden Clients. `entities.e2e.ts` stellt Schwein, Zombie mit Eisenhelm, Diamantbrust, gefärbter Lederhose und Goldstiefeln, Rüstungsständer, Bauern-Dorfbewohner und eine Truhe ohne KI auf, hält die Server-Ticks für den Screenshot an und vergleicht: Von 90.000 Pixeln der Entities weicht 1 um mehr als 8 von 255 ab, im Mittel 0,02; im ganzen Bild 107 von 1 Million (Partikel, die der Browser nicht zeichnet). Seitdem dazugekommen: Items in der Hand, am Boden und in Rahmen, Blockmodelle in Submits (Minecart-Inhalt, getragene Blöcke), Spieler-Skins, Namensschilder und Schildtext, Schatten, Flammen am Entity, Leinen, Fallblöcke, der Verzauberungsschimmer an Items und Rüstung, Wirbel und Wind mit Texturmatrix, Augen (`EMISSIVE`), sortierte durchscheinende Quads. Ein Frame, ein Modell oder ein Submit, das der Browser nicht kennt (etwa von einem älteren Publisher), wird ausgelassen und gemeldet, statt das Bild anzuhalten; eine Zeile, die sich nicht lesen lässt, ebenso. `entities.e2e.ts` zeigt dazu gefärbte Items am Boden, ein Item im Rahmen, ein benanntes Ofen-Minecart, einen Mannequin mit Skin, ein Schild mit farbigem und fettem Text, ein angeleintes Schwein, einen geladenen Creeper, schwebende Eichenblätter als Fallblock und alle Schatten: Von 190.000 Pixeln der Entities weichen 18 um mehr als 8 von 255 ab, im Mittel 0,03; im ganzen Bild samt Himmel 24 von 1,6 Millionen (zuletzt 15 von 190.925 und 154 im ganzen Bild, jetzt mit den Partikeln der Szene). Der Rest sind Schimmer und Wirbel, die mit der Zeit wandern: Das Bundle nimmt sie am Ende des Ticks ab, der angehaltene Client zeichnet sie etwas später. Die Kamera braucht nach dem Aufwärmen etwa 1 ms pro Tick für 19 Entities mit Items, Text und Skin; ob sich die Geometrie eines Entities geändert hat, vergleicht sie als Zeichenkette.
5. Spielen: Eingaben an den Client, Hotbar, Chat, Inventar; der Client rendert nicht mehr selbst.
6. Welt-Spur in Aufnahmen, Replay im Browser mit Zeitleiste neben dem Game-Log.
7. Erzeuger auf dem Server, wenn viele Games gleichzeitig zu sehen sein sollen.

## Deployment

Alles auf Cloudflare, deklariert mit Alchemy in `infra` (`alchemy.run.ts`, Stage `prod`): ein Worker `Web` unter `https://games.minekube.com`. Er liefert die gebaute App (`apps/platform/web/dist`) als statische Assets aus und beantwortet `/streams/<id>`. `workers.dev` ist im Konto standardmäßig gesperrt; die Domain liegt neben dem Wildcard-Eintrag `*.minekube.com`.

- **Relay**: ein Durable Object `Stream` pro Strom. Der Publisher meldet sich per WebSocket an `/streams/<id>/publish` mit `Authorization: Bearer <MINEKUBE_PUBLISH_KEY>` an, Zuschauer an `/streams/<id>`. Der Strom fließt nur, solange jemand zuschaut: Kommt der erste Zuschauer, sagt das Relay dem Publisher `watched`, und der schickt den verdichteten Stand (`Snapshot` in `packages/sdk/view`: letztes `Hello`, alle `States` und `Models`, jede Section in ihrer neuesten Fassung, zusammengeführtes `Look`, letzter `View`, jedes Entity in seiner neuesten Fassung, das Wetter mit seinen letzten Säulen, die Namen der Partikel-Sprites und `Tick`), dann jede Zeile. Geht der letzte, sagt es `unwatched`, und der Publisher schweigt. Wer zu einem laufenden Strom dazukommt, bekommt den Stand vom Relay, das ihn im Speicher mitführt.
- **Publisher**: `mk share <Client> --relay https://games.minekube.com` (oder `MINEKUBE_RELAY`) liest den Strom des Clients vom lokalen Daemon und hält selbst einen `Snapshot`, auch während niemand zuschaut. Zeilen gehen gebündelt alle 50 ms raus, Nachrichten bleiben unter 512 KiB (Cloudflare nimmt bis 1 MiB). Ohne Zuschauer schickt er alle 30 s nur `ping`, damit Cloudflare die Verbindung nicht schließt; das beantwortet Cloudflare selbst (`setWebSocketAutoResponse`), ohne das Objekt zu wecken.
- **Zuschauen**: `https://games.minekube.com/watch?stream=<id>`. Lokal liest `/watch?client=<Name>` weiter direkt vom Daemon.
- **Deploy**: `bun run deploy` in `infra` baut die App und deployt; `bun run plan` zeigt vorher, was sich ändert. Der Schlüssel `MINEKUBE_PUBLISH_KEY` steht lokal in `infra/.env` (ignoriert) und wird beim Deploy als Secret gebunden. `alchemy dev` in `infra` startet dasselbe lokal unter `http://localhost:1337`.

**Kosten: Durable Objects oder Cloudflare Realtime (WebRTC)?** Stand Dezember 2026:

- Durable Objects rechnen nach eingehenden WebSocket-Nachrichten (20 zählen als eine Anfrage, 0,15 $ pro Million) und nach Laufzeit (12,50 $ pro Million GB-s, 128 MB pro Objekt), aber nur, solange das Objekt wach ist. Ausgehende Daten an Zuschauer kosten nichts. Ohne Zuschauer schläft es (Hibernation) und kostet nichts. Mit Zuschauern hält der Publisher es wach (mindestens ein `Tick` pro Sekunde): etwa 0,006 $ pro Stunde Zuschauen, egal wie viele zuschauen; 400.000 GB-s im Monat sind im Workers-Paid-Plan frei.
- Realtime (SFU mit DataChannels) rechnet nach Daten zu den Zuschauern: 0,05 $ pro GB, das erste TB im Monat frei. Ein Zuschauer, der einem laufenden Spieler folgt, zieht grob 10 bis 20 KB/s, also 25 bis 50 GB im Monat. Ab dem freien TB kostet jeder Dauerzuschauer etwa 1 bis 2,50 $ im Monat. Dazu kämen WebRTC im Publisher (Bun hat kein WebRTC), Signalisierung über einen Worker und die Grenzen von DataChannel-Nachrichten.
- Für viele Zuschauer pro Strom sind Durable Objects günstiger und einfacher. Realtime lohnt sich erst, wenn die Latenz zwischen Kontinenten zählt (beim Spielen, nicht beim Zuschauen) oder wenn Video dazukommt.

## Offen

Im Bild fehlt noch:

- Von den Entities: Render-Typen mit Shadern, die noch nicht portiert sind, lässt der Browser aus und meldet es einmal. Text mit `obfuscated` baut jeden Tick ein neues Mesh. Der Kompass-Schimmer folgt der Pose des Items, wie der Client es in der Welt tut; im Inventar und in der Hand skaliert der Client ihn anders, beides zeigt der Browser noch nicht.
- Partikel, die keine einfachen Quads sind (`ITEM_PICKUP`, `ELDER_GUARDIANS`), fehlen. Viele Partikel kosten: 56 Byte pro Partikel und Tick, Regen mit Spritzern rund 13 KB pro Tick, und die Kamera rechnet zweimal pro Tick ab. Kürzer ginge es mit Deltas statt zweier Positionen.
- Hand und gehaltenes Item in der Ich-Ansicht, Block-Umriss, Abbau-Animation.

Technik:

- Der Kamera-Bot verliert `/spectate`, wenn der beobachtete Spieler neu verbindet oder die Dimension wechselt. Das Bundle sollte dem Ziel selbst wieder folgen.
- Lokal über den Daemon bekommt ein Browser, der später einsteigt, weiter den ganzen Strom seit dem Start des Clients; über das Relay bekommt er den verdichteten Stand. Der Daemon könnte denselben `Snapshot` nutzen.
- Relay: Wer zuschauen darf, ist offen; heute jeder mit dem Link. Ströme haben den Namen des Clients als Kennung.
- Startseite `https://games.minekube.com` zeigt nur "Minekube": Liste der geteilten Ströme oder ein Link zur Galerie.

Entscheidungen:

- Kosten und Ort der Clients beim Spielen (ein Prozess pro Spieler, nahe am Spieler für kurze Latenz): Minekube entscheidet.
- Entity-Modelle: Nichts wird vorab exportiert, der laufende Client schickt die Geometrie im Weltstrom wie die Sections. Ob das so in Ordnung ist, wenn ein gehosteter Kamera-Client viele Zuschauer bedient: Minekube entscheidet.
- Das Kamera-Bundle liest private Felder des Clients per Reflexion (`RenderType.state`, `RenderSetup`, `OverlayTexture`, `Lighting`, die Gruppen eines `RenderTypeFeatureRenderer`, `TextureAtlas.texturesByName`), statt sie nachzubauen. Benennt Mojang sie um, bricht der Test, nicht still das Bild.
- Was kein Modell, Item oder Text ist, zeichnet der Client selbst: Das Bundle ruft `prepareGroup` einer frischen Instanz des jeweiligen Feature-Renderers auf, mit einem `FeatureFrameContext` wie `FeatureRenderDispatcher.prepareFrame`, und liest die Vertices aus seinem eigenen `StagedVertexBuffer`. So gibt es keine Nachbauten von Schatten, Flammen oder Leinen, und neue Features kommen ohne Code an, sobald der Browser ihren Shader kennt.
- Glyphen liest das Bundle per GPU-Kopie aus den Font-Seiten des Clients, statt Schriften aus dem JAR selbst zu rastern; Skins schickt es als Pixel mit, statt sie im Browser von Mojang zu laden. Beides zeigt genau, was der Client zeigt.
- Flüssigkeiten teilen sich: Was vom Nachbarn abhängt, rechnet das Bundle mit den Methoden des Clients, die Geometrie baut der Browser. So bleibt der Strom klein (40 Byte pro Block statt vier Quads mit Vertices), und keine Regel über Nachbarn steckt im Browser.
- Den Himmel schickt das Bundle als Zustand (`SkyRenderState`), nicht als Geometrie: Scheibe, Fächer und Sterne sind feste Formen aus `SkyRenderer`, nur Winkel, Farben und Mondphase ändern sich. Ebenso Wolken (Farbe, Höhe, Option) und Wetter (die Säulen von `WeatherRenderState`): Was daraus folgt, rechnet der Browser wie der Client aus der Spielzeit.
- Partikel reisen als Zustand des Clients (`QuadParticleRenderState`, am Anfang und am Ende des Ticks), nicht als Partikelart mit eigener Logik im Browser: Was eine Flamme oder ein Spritzer tut, bleibt im Client, und neue Partikel kommen ohne Code an. Die Kamera liest dazu die privaten Speicher der Gruppen per Reflexion.
- Der Kompass-Schimmer (`GLINT_SPECIAL`) braucht Texturkoordinaten, die der Client beim Schreiben der Vertices aus Position und Richtung jeder Ecke berechnet; der Browser rechnet dieselbe feste Formel nach, statt sie mitzuschicken.
- Im Orakel blendet der Client das HUD aus, und mit ihm die Namensschilder von Lebewesen. Der Test prüft Namen deshalb an einem benannten Minecart.
- Ob Browser ohne WebGPU einen WebGL2-Pfad bekommen: erst, wenn Zahlen zeigen, dass Spieler fehlen.
- Ob der Games-Browser in diese App oder auf die Minekube-Website gehört (`apps/platform/web/README.md`).
- Replay im Spiel (wie Arcades `ReplayViewer`) bleibt möglich: Der Server kann aus dem Weltstrom Pakete für einen Zuschauer erzeugen.
