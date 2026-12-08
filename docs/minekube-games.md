# Minekube Games: Minecraft spielen, verändern und weiterbauen

*Produktvision und Architekturentwurf, 4. Dezember 2026. „Minekube Games“ ist der Arbeitstitel. Das Dokument beschreibt bestehende Bausteine, Ergebnisse aus Prototypen und die geplante Plattform.*

> **„Finde ein Survival Game für mich und meine Freunde.“** Du joinst aus dem Hub. Danach: **„Mach mir davon eine eigene Version. Kürzere Schutzzeit, besserer Loot in der Mitte, nur für unsere Gruppe.“** Du kannst die Kopie spielen und ihre Regeln im Chat ändern. Ob sie sofort gelten oder erst zu einem vereinbarten Zeitpunkt, gehört zur Änderung.

## Die Idee

Minekube wird der Ort, an dem man **Minecraft-Erlebnisse findet, spielt, baut, verändert und teilt**. Wer nur spielen will, kann das sofort. Wer etwas Eigenes will, beginnt mit einer freigegebenen Vorlage, einem leeren Server oder einer bestehenden Welt. Ein Agent kann aus einer Beschreibung eine spielbare Version erstellen, sie testen und veröffentlichen. Der Einstieg funktioniert mit einem normalen Minecraft-Client und dem Hub; für die Erstellung braucht man weder eine eigene IDE noch einen eigenen Agenten, Host oder Kubernetes-Cluster.

Die Idee reicht über Minigames hinaus: eine private Solo-Welt, ein Survival-Server für Freunde, ein öffentliches Event, ein Netzwerk mit Lobbys und Matchmaking oder ganz eigene Welten und Spielmechaniken. Ein kleines Projekt kann zu einem Netzwerk wachsen. Wer schon eine IDE, einen Coding-Agenten, eigene Plugins oder Infrastruktur hat, kann sie mitbringen. Code, Welten und exportierbare Projektdaten gehören zur eigenen Instanz und lassen sich mitnehmen.

**Der entscheidende Produktmoment:** Ein Spieler formuliert eine Idee und kann sie dort ausprobieren, wo er ohnehin gerade spielt. Bei einer unterstützten Regeländerung bleiben Spielserver, Proxy und Verbindungen online. Die bestehende Infrastruktur wird dadurch selbst programmierbar: pro Netzwerk andere Regeln und Funktionen, unabhängig voneinander und ohne separates Proxy-Deployment.

**Warum daraus eine offene Bauplattform werden kann:** Connect löst den Zugang zum Spiel, die Runtime macht die echte Server-API typisiert nutzbar, Craftless bringt steuerbare Spieler ins Spiel, Effect verbindet Regeln und Zustand, und Akua kümmert sich um die Server. Jedes dieser Werkzeuge ist einzeln per API nutzbar. Zusammen ergeben sie einen kurzen Entwicklungszyklus: **Fähigkeiten lesen → Änderung bauen → mit echten Clients spielen → Wirkung beobachten → anpassen.** Dieselben Bausteine taugen für eine Testfigur, einen mitspielenden KI-Gegner oder ein ganzes Netzwerk. Wie weit man damit kommt, hängt von der API des Servers und seiner Plugins ab. Performance zeigt sich dabei im Spiel: Die Server-Ticks bleiben stabil, die Vorschau ist schnell und der Entwickler sieht die Wirkung sofort, sobald die Änderung aktiv ist.

| Für wen | Was sich dadurch ändert |
|---|---|
| Spieler | Im Chat nach „Parkour für drei Freunde, gerade offen, Bedrock-kompatibel“ fragen, Ergebnisse sehen und direkt joinen. Wer nur spielt, braucht keine Werkzeuge zum Bauen. |
| Freunde und Solo-Spieler | Aus „eine Welt für uns“ wird eine konkrete, private Instanz. Regeln können sich mit der Gruppe ändern. Die Welt lässt sich sichern, wiederherstellen und umziehen. |
| Creator | Eine Spielidee testen, als Vorlage veröffentlichen, Spielern zugänglich machen und weiterentwickeln. Eine Vorlage kann viele eigenständige Instanzen haben. |
| Netzwerkbetreiber | Bestehende Server verbinden und Lobby, Events, Routing und Spiele schrittweise erweitern. Ein Dashboard, typisierte APIs und eigene Automatisierung greifen auf dieselben Fähigkeiten zu. |
| Minekube | Connect bringt den Zugang zu Spielern; Games macht daraus einen Kreislauf aus Spielen, Erstellen, Teilen und erneutem Spielen. Verwaltetes Hosting, Agent-Sessions, Backups und Betrieb sind Dienste, für die Nutzer bezahlen könnten, auch wenn der Plattformkern offen ist. |

Der Vergleich mit **Roblox** trifft den Kreislauf aus Entdecken, Spielen, Erstellen und Veröffentlichen. Der Unterschied ist der Einstieg im vertrauten Minecraft und die Möglichkeit, bestehende Welten, Server und Werkzeuge weiterzuverwenden. Gegenüber **Minehut und anderen Serverhostern** wäre der Mehrwert die Verbindung von Discovery, sofort spielbaren Projekten und Live-Entwicklung. Ob das als Plattform trägt, zeigen Wiederkehr, Einladungen und tatsächlich weitergebaute Kopien.

## User Journeys

### 1. Finden und spielen

1. Ich joine den Minekube-Hub oder öffne den Web-Chat. Ich frage: „Wo können vier von uns heute Survival Games spielen? Zwei haben Bedrock.“
2. Der Assistent fragt bei Bedarf nach und sucht im Spielekatalog nach Spieltyp, Edition, Sichtbarkeit, Gruppenplätzen und aktuellem Status. Er zeigt, warum die Treffer passen und ob sofort ein Join möglich ist.
3. Ich wähle ein Spiel und lade meine Freunde ein. Connect prüft Zugriff und Verfügbarkeit beim Join und leitet uns aus dem Hub weiter. Wer lieber selbst stöbert, nutzt den Browser im Hub bzw. `/browser`.
4. Nach der Runde kann ich erneut joinen, etwas Ähnliches suchen oder eine zur Weiterverwendung freigegebene Vorlage öffnen. Der Spielerassistent hat Zugriff auf Katalog und erlaubte Spielaktionen; Erstellen und Veröffentlichen sind eigene Berechtigungen.

### 2. Im Hub ein Spiel für Freunde erstellen

1. Ich starte im Hub oder auf einem leeren Server und sage: „Mach mir Survival Games für acht Freunde, mit zwei Minuten Schutzzeit, zufälligem Loot und diesem Plugin.“ Ich kann eine Karte hochladen, eine Vorlage wählen oder mit einer vorbereiteten Arena starten.
2. Akua stellt einen passenden Server bereit oder verbindet meinen vorhandenen. Bei einer kostenpflichtigen Bereitstellung sehe und bestätige ich Angebot und Budget. Hetzner, ein verwalteter Akua-Server sowie eigener Linux-Host oder Cluster sind mögliche Wege. Der Connect-Adapter meldet, was der konkrete Server und seine installierten Adapter beherrschen. Ein vorhandenes Plugin kann Teil der Umgebung sein; seine Funktionen werden erst nach bewusster Integration zu Aktionen für den Agenten.
3. Der Coding-Agent erstellt ein Projekt mit lesbarem TypeScript/Effect, passenden Regeln und einem Test. Craftless spielt mit echten Minecraft-Clients einen Testablauf durch. Ich sehe, wann Server und Revision spielbereit sind.
4. Wir wechseln direkt aus dem Hub in die Arena. Ich sage: „Schalte die Anzeige jetzt um. Die kürzere Schutzzeit und den besseren Loot wollen wir ab der nächsten Runde.“ Der Agent setzt beides zum vereinbarten Zeitpunkt um. Wir bleiben verbunden.
5. Ich mache das Spiel später öffentlich oder lasse es privat. Bei Bedarf kann ich Lobby, weitere Spielmodi, eigene Domain und Server hinzufügen.

### 3. Spielen, kopieren, verändern, teilen

1. Wir mögen ein Spiel im Katalog. „Kopiere diese Variante für uns und ersetze das Finale durch Parkour.“
2. Die Plattform zeigt an, welche Revision kopiert wird, welche Lizenz und Assets gelten und was übernommen werden darf. Die Kopie erhält eine eigene Instanz mit eigenen Regeln, eigener Weltkopie oder Startkarte und eigenen Berechtigungen. Spielerdaten, Zugangsdaten und laufende Matches der Vorlage werden nicht übernommen.
3. Wir testen privat. Danach teile ich einen Invite-Link für unsere Instanz oder veröffentliche meine Version als eigene Vorlage mit Herkunft und Lizenz. Das ursprüngliche Spiel bleibt eigenständig.
4. Ein Creator kann ein Spiel öffentlich spielbar machen, ohne Code oder Karte zum Kopieren freizugeben. Rechte zum Spielen, Bearbeiten und Weiterveröffentlichen sind voneinander unabhängig.

### 4. Eine eigene Welt behalten und überall weiterbauen

1. Ich will alleine spielen oder mit wenigen Freunden Survival machen. Ich starte eine private Welt oder importiere einen vorhandenen Spielstand. Die erste Instanz kann verwaltet laufen; für eine vorhandene lokale Welt ist zunächst ein Import in einen unterstützten Dedicated Server der einfache Weg. Direktes Verändern einer reinen Client-Singleplayer-Welt wäre ein eigener Adapterpfad.
2. Ich ändere Gamerules und Funktionen im Chat oder in meiner IDE. Später setze ich denselben gehosteten Chat auf einem anderen Gerät fort oder lasse einen eigenen Agenten über API, MCP oder Code Mode am selben Projekt weiterarbeiten.
3. Ich lade Quellcode, veröffentlichte Revision, Konfiguration und Welt-Backup herunter. Ich kann die Welt auf einem lokalen Host, in einer anderen Cloud oder in meinem Cluster wiederherstellen. Temporäre Infrastruktur und laufende Agent-Sessions sind vom Projektzustand getrennt; der Wechsel des Tools braucht keinen Neuaufbau des Spiels.

### 5. Den eigenen Server verbinden und ein bestehendes Netzwerk erweitern

1. Mein Paper-Server läuft schon, etwa zu Hause hinter dem Router, auf einer eigenen VM oder in einem gemanagten Cluster. Ich installiere das Connect-Plugin und ordne den Endpoint meinem Minekube-Workspace zu. Der Connector baut die Verbindung nach außen auf. Ich kann die bestehende Welt weiterverwenden und brauche weder einen offenen Admin-Port noch einen Umzug zu Akua.
2. Der Server erscheint als Ziel im Workspace, mit Online-Status und den tatsächlich verfügbaren Fähigkeiten. Ich kann ihn im Chat auswählen oder aus meiner IDE dagegen programmieren. Wenn der Server zusätzlich in meinem verknüpften Akua-Cluster läuft, stehen dem Agenten mit separater Freigabe auch Betriebsaktionen zur Verfügung.
3. Ich bitte den Agenten: „Begrüße neue Spieler, leite sie am Wochenende in die Event-Lobby und öffne am Parkour-Schild das Matchmaking.“ Er sieht die Fähigkeiten von Proxy und Backend. Standardziel und Fallback laufen lokal; das Schild kann serverseitig sofort reagieren; die Warteschlange darf über mehrere Server hinweg arbeiten.
4. Ich teste auf dem eigenen Test-Endpunkt, aktiviere nur für mein Netzwerk und kann die vorige Revision wieder aktivieren. Andere Netzwerke am selben Edge sehen davon nichts. Wenn der Cloud-Handler für das Join-Ziel ausfällt, behält mein Netzwerk ein funktionierendes Standardziel.

### 6. Bots bauen, spielen lassen und beobachten

1. Ich sage: „Lass drei Bots durch meine Arena laufen. Einer soll exakt den Weg zur ersten Truhe testen, einer soll wie ein neuer Spieler erkunden und einer soll im Training als Gegner gegen mich antreten.“
2. Der Agent startet Craftless-Sessions auf meiner Testinstanz. Für den ersten Bot schreibt er einen reproduzierbaren Ablauf aus Joins, Bewegung, Interaktionen und Erwartungen. Der zweite kann aus beobachtetem Spielzustand per KI entscheiden. Aus demselben Clientzugang kann ich später einen bewusst ins Spiel integrierten Trainingsgegner, Mitspieler oder Statisten machen.
3. Der Agent sieht, was die Clients tatsächlich beobachten und tun konnten. Auf einem zweiten Server ist eine Mod-Funktion nicht verfügbar. Er erkennt das an den Fähigkeiten des Zielservers und prüft mit einem Testclient, ob die Vanilla-Alternative funktioniert. Wenn es keinen passenden Ersatz gibt, meldet er die fehlende Fähigkeit, bevor er veröffentlicht.
4. Ich ändere die Arena oder das Verhalten der Bots, spiele unmittelbar neu und sehe am Ergebnis, was sich verbessert hat. Für einen Fehler kann ich den deterministischen Test erneut ausführen, ohne eine KI-Antwort reproduzieren zu müssen.

### 7. Vom Spiel in den eigenen Betriebs-Workspace

1. Mein Games-Projekt ist mit meinem Akua-Workspace verknüpft. Ich frage: „Zeig mir, warum der Server gerade stockt, und bau mir eine Statusseite für das Turnier.“ Im Web oder in der IDE kann ich mit derselben Projektidentität weiterarbeiten.
2. Der Agent nutzt Minekube für Spielstatus, Revisionen, Join und Katalogeintrag. In Akua kann er mit den erteilten Rechten Server und Installs ansehen, Logs lesen und den Betrieb verwalten. Terminalzugriff ist ein eigenes Recht.
3. Aus denselben APIs kann er ein Betriebsdashboard, eine Turnier-Webseite oder ein externes Admin-Tool bauen. Ich kann diese Werkzeuge auch außerhalb von Minecraft benutzen. Wenn ich mein Spiel öffentlich mache, erscheint es im **Minekube Browser**; meine internen Logs und Betriebswerkzeuge bleiben im Workspace.

### 8. Ein Netzwerk aus festen Servern und einem skalierenden Cluster bauen

1. Im Workspace sehe ich meinen lokalen Paper-Server, eine entfernte VM und einen angebundenen Kubernetes-Cluster. Ich sage: „Die Survival-Welt bleibt auf dem Rechner zu Hause. Die VM ist unsere Lobby. Survival-Games-Runden starten im Cluster, wenn Spieler warten.“
2. Der Agent liest, welche Ziele verbunden sind und was er dort tun darf. Eine erreichbare VM mit Connect kann er als Lobby nutzen, auch wenn er sie nicht starten oder skalieren kann. Im Cluster kann er mit Freigabe den Match-Workload deployen und eine Regel für Kapazität hinterlegen. Ich sehe die gewählte Zuordnung, bevor sie aktiv wird.
3. Freunde landen über denselben Hub im passenden Teil des Netzwerks. Wenn mehr Gruppen kommen, starten zusätzliche Match-Instanzen. Nach dem Match werden leere Instanzen wieder abgebaut. Die private Survival-Welt und die Lobby behalten ihren eigenen Lebenszyklus.

### 9. Lokal entwickeln, Freunde einladen, als Spiel veröffentlichen

1. Ich entwickle auf meinem eigenen Rechner mit meiner IDE und meinem Coding-Agenten. Mein Paper-Server und mein Minecraft-Client laufen lokal; ich joine direkt über `localhost`. Der Agent arbeitet über dieselben typisierten Minekube-APIs gegen das Testziel in meinem Workspace, die er später für ein gehostetes Ziel nutzt.
2. Ich lade Freunde ein, ohne den Server umzuziehen. Wenn der lokale Server online und per Connect erreichbar ist, joinen sie über einen freigegebenen Test-Endpoint. Das Spiel bleibt privat und erscheint noch nicht im Minekube Browser.
3. Nach dem Test sage ich: „Mach daraus ein Spiel, das andere spielen können.“ Der Agent baut auf dem getesteten Stand auf, ergänzt bei Bedarf Matchmaking, verwendet eine freigegebene Karte als Startvorlage und bereitet ein Deploy mit den passenden Server-Eingaben vor. Er kann dafür vorhandene Open-Source-Beispiele und Agent Skills nutzen. Die veröffentlichte Instanz erhält eigene Einstellungen und eigenen Spielzustand; meine lokale Testwelt bleibt meine Testwelt.
4. Ich kann die Revision auf meinem Server für Spieler freigeben oder sie mit Akua auf einem angebundenen Cluster betreiben. Ein Eintrag im Minekube Browser macht das fertige Spiel auffindbar. Wenn ich anderen eine eigene Installation anbieten will, kann ich das Spiel oder ein einzelnes Plugin zusätzlich als Paket teilen.

### 10. Eine Runde ansehen und einen Fehler teilen

Nach dem Test öffne ich die Runde am Marker „Loot beginnt“. Ich pausiere meine Wiedergabe, springe vor und zurück und markiere den Moment, in dem eine Kiste leer bleibt. Ich teile die wenigen Sekunden mit einer Entwicklerin. Sie landet an derselben Stelle, sieht die beobachtete Arena und kann mit Testrechten nachlesen, welche Aktion die Regel ausgab und was Paper tatsächlich bestätigte. Eine andere Gruppe spielt währenddessen weiter.

## Was die Plattform zusammenhält

**Minekube Connect** verbindet Spieler, Proxy und Server. **Minekube Games** liefert Projekte, Spiellogik, Agent-Erfahrung und Weiterverwendung. **Minekube Browser** ist der Katalog für veröffentlichte Spiele und ihre Einstiegspunkte im Hub, im Web und im Spielerchat. **Akua** kann provisionieren, deployen und Game-Server betreiben. Diese Teile können getrennte Produkte sein und trotzdem einen durchgehenden Ablauf ergeben.

Ein **Projekt** enthält Quellcode, verknüpfte Fähigkeiten, Build-Konfiguration und Veröffentlichungen. Eine **Revision** ist unveränderlich und beschreibt die Worker-Bundles und lokalen Regeln. Eine **Instanz** führt eine Revision mit eigenen Eingaben, eigener Welt und eigenen Zugriffsrechten aus. Ein **Netzwerk** gruppiert Endpoints und Routing. Ein **Katalogeintrag** kann zu einer spielbaren Instanz, einer kopierbaren Vorlage oder zu beidem führen. Chat-Sessions referenzieren das Projekt; die Session ist nicht der Ort, an dem das Projekt gespeichert wird.

Das knüpft an den früheren Games-Ansatz an: Ein **Akua Package** (`akua.toml`, `package.k`, typisierte Inputs, `akua pkg check/publish`) beschreibt das auslieferbare Spiel bzw. den Server. Ein **Install** läuft auf einem Cluster. **Product/Offer** kann eine Paketversion mit Eingaben teilbar machen, sodass Empfänger ihre eigene Instanz erhalten. Der Paper-Quickstart und Connect/Browser als Weg zu Spielern passen dazu. Live-Regeln, KI-Discovery und Remix sind zusätzliche Plattformfunktionen. Die erste Version braucht weder einen Marktplatz mit Auszahlungen noch das alte Launch-, Voting- oder Wishlist-Modell.

**Wiederverwendbare Starts für Menschen und Agenten:** Offene, lauffähige Beispiele für ein Paper-Game, einen Effect-Handler mit Craftless-Test, eine Matchmaking-Queue und einen Kubernetes-Deploy. Agent Skills erklären, wie man sie mit den tatsächlichen Fähigkeiten des Zielservers kombiniert, lokal testet und mit Akua paketiert, prüft und ausrollt. Der Agent soll einen bekannten Ablauf verwenden und den projektspezifischen Teil schreiben können, statt Matchmaking und Deployment jedes Mal neu zu erfinden.

**Minekube CLI im Monorepo:** `minekube` ist der volle Befehlsname, `mk` die Kurzform, sofern sie in der Umgebung frei ist. Nach dem Vorbild der [Akua CLI](https://docs.akua.dev/cli) können die Befehle für Workspaces, Endpoints und Revisionen später aus der Minekube-Plattform-OpenAPI entstehen. Lokale Aufgaben wie Projektanlage, Dev-Server, Live-Installation und Check brauchen diese API nicht. `minekube server` startet den lokalen Paper-Server mit der Runtime, `minekube dev` installiert ein Game bei jedem Speichern neu. `minekube init` legt eine kurze `AGENTS.md` und den Games-Skill an. Die CLI-Hilfe bleibt die Quelle für Befehle und Optionen.

**Strikter TypeScript-Check ab dem ersten Commit:** Das Starter-Projekt nutzt Bun, einen strikten `tsconfig.json` und fest versioniertes [Effect-TS/tsgo](https://github.com/Effect-TS/tsgo) mit kompatiblen Oxlint- und TSRS-Versionen. Derselbe `check`-Befehl für Agent, Entwickler und CI meldet Typfehler und Effect-Lintregeln in einem Aufruf: `effect-tsgo --tsrs-lint oxlint --type-aware --type-check` mit dem [Effect-Preset `strict`](https://github.com/Effect-TS/tsgo/blob/9fc9a8e5c64dca3860c00c6d1a54c5a20793e177/docs/README.md#oxlint-setup). `strict` erhebt die standardmäßig aktiven Effect-Diagnosen zu Fehlern. Weil Oxlint den Typecheck auf die geprüften Dateien begrenzt, muss das Template Quellen, Tests und Konfigurationen abdecken und Abhängigkeiten sowie Build-Ausgaben ausklammern. Replay- und Craftless-Tests bleiben eigene Prüfungen.

**Ein Spiel veröffentlichen und Software anbieten sind zwei verschiedene Dinge.** Ein Browser-Eintrag lässt Leute ein laufendes Spiel finden und joinen. Ein Akua Product/Offer kann ein installierbares Spiel, Plugin oder Serverpaket mit eigenen Eingaben bereitstellen. Bezahlte Offers wären ein optionaler Vertriebsweg, abhängig von den verfügbaren Zahlungs-, Lizenz- und Verkaufsfunktionen. Der erste Weg vom lokalen Test zum öffentlichen Spiel braucht keinen Verkaufsschritt.

## Architektur

### Das System auf einen Blick

```mermaid
flowchart TB
    subgraph Entry["Einstieg und Entwicklung"]
        Player["Minecraft-Client<br/>Java oder Bedrock"]
        Creator["Hub-Chat · Web · IDE<br/>gehosteter oder eigener Agent"]
        Craftless["Craftless<br/>echte Java-Testclients und Bots"]
    end

    subgraph Minekube["Minekube-Kontrollebene · Cloudflare"]
        API["Effect-API<br/>REST / OpenAPI · MCP · Code Mode"]
        Games["Games + Browser<br/>Projekte · Revisionen · Katalog"]
        Runtime["Effect-Laufzeit<br/>Dynamic Workers · Entities · Workflows"]
        Connect["Connect-Kontrolle<br/>Endpoint-Registry · Watch · Aktionen"]
    end

    subgraph Servers["Minecraft-Datenpfad"]
        Edge["Regionaler Edge · Moxy/Gate<br/>Login · Routing · Serverwechsel"]
        Server["Hub oder Spielserver<br/>Connect-Plugin · lokale Regeln · Welt"]
    end

    Akua["Akua · optional<br/>Workspace · Kubernetes · Installs"]
    Backups["R2<br/>Weltbackups und Exporte"]

    Player -->|"Minecraft-Protokoll"| Edge
    Craftless -->|"Java-Protokoll"| Edge
    Edge -->|"Gameplay-Tunnel"| Server
    Creator -->|"finden, ändern, veröffentlichen"| API
    API --> Games
    API --> Connect
    Games -->|"aktivierte Worker-Revision"| Runtime
    Games -.->|"Vorschau starten und auswerten"| Craftless
    Games -.->|"Spielserver bereitstellen, wenn gewünscht"| Akua
    Akua -.->|"deployen, starten und skalieren"| Server
    Edge <-->|"Join-Proposal und Routing"| Connect
    Server <-->|"ausgehender Watch: Fähigkeiten, Events, Aktionen, Regeln"| Connect
    Connect <-->|"abonnierte Events und erlaubte Aktionen"| Runtime
    Server -.->|"sichern und wiederherstellen"| Backups
```

Der **Gameplay-Pfad** bleibt Edge → Server. Der **Kontrollpfad** macht denselben Server für Dashboard, Agenten und Regeln adressierbar. Der **Entwicklungszyklus** verbindet beide: Änderung über die API bauen, mit Craftless über den echten Gameplay-Pfad prüfen und als Revision aktivieren. Akua erweitert die Betriebsfunktionen, wenn der Server daran angebunden ist. Minekube betreibt seine Cloudflare-Dienste selbst.

### Die Bausteine und wem sie gehören

<!-- OUTDATED: there is no Minekube workspace per account (rights are `@minekube/permissions`, docs/network.md) -->

| Ebene | Komponenten | Bausteine, aus denen man etwas bauen kann |
|---|---|---|
| **Zugang und Gestaltung** | Hub, Web/Dashboard, Browser, gehosteter OpenCode oder eigener Agent | Ein **Katalogeintrag** verweist auf eine spielbare Instanz, eine freigegebene Vorlage oder beides. Ein **Join** prüft Zugriff und Verfügbarkeit. Eine **Chat-Session** referenziert das Projekt; dieselben Projekt-APIs sind in der IDE verfügbar. |
| **Projekt und Bereitstellung** | Games-API, Autorisierung, Build, Test und Veröffentlichung | Ein **Workspace** legt Rechte fest und hält Verweise auf Projekte, Netzwerke und optional Akua. Ein **Projekt** hält Code und Konfiguration. Eine **Revision** ist unveränderlich; eine **Instanz** aktiviert eine Revision mit eigenen Eingaben und eigener Welt. **Vorschau**, **Publish**, **Rollback** und **Fork** sind eigenständige Operationen. |
| **Erreichbarkeit und Spiel** | Connect-Registry und Watch, Moxy/Gate, lokales Connect-Plugin | Ein **Netzwerk** gruppiert Routing und Endpoints. Ein **Endpoint** ist ein stabiles, autorisiertes Ziel im Workspace. Eine **Capability** beschreibt, welche **Events**, **Aktionen** und lokalen Regeln dort tatsächlich verfügbar sind. Eine **Spielersitzung** bindet Aktionen wie Serverwechsel an die richtige Verbindung. |
| **Logik, Zustand und Beobachtung** | Lokaler Regel-Interpreter, Cloudflare Dynamic Workers, Effect Entities/Workflows, Craftless | **Lokale Regeln** laufen bei zeitkritischen Ereignissen am Spielserver. **Handler** reagieren auf ausgewählte Events. **Entities** halten langlebigen Spielservice-Zustand, etwa `MatchQueue`; **Workflows** koordinieren mehrstufige Arbeit. Ein **Craftless-Testlauf** liefert Beobachtungen aus Sicht eines echten Clients. |
| **Replay und Review** | Capture-Adapter, Aufnahmespeicher, isolierter Viewer | [Replay-Primitiven](#replay-primitiven-für-matches) verbinden Regelspur und beobachtete Arena über dieselbe Match-Zeitachse. **Clips** geben einen begrenzten Ausschnitt frei. |
| **Betrieb und Daten** | Eigener Host oder Akua, Spielserver-Speicher, R2 | Ein optionaler **Akua-Install** verweist auf die Betriebsressourcen eines Ziels. Der **Spielserver** ist autoritativ für die laufende Welt. Ein **Weltbackup** dient der Wiederherstellung und dem Umzug; es ist von einem Rollback der Logik getrennt. |

Die zentrale Kette ist **`Workspace → Endpoint → Capability → Event/Aktion`** für das laufende Spiel und **`Projekt → Revision → Instanz`** für Änderungen. Browser, Agent und Dashboard verwenden dieselben Verträge. Die Komponenten sind Zuständigkeiten; mehrere davon können gemeinsam in einem Worker oder Prozess laufen.

### Beispiel: Vom Chat zur wirksamen Änderung

```mermaid
sequenceDiagram
    actor Spieler
    participant Agent
    participant Games as Games API und Pipeline
    participant Test as Craftless und Testserver
    participant Ziel as Connect und Zielserver

    Spieler->>Agent: Schutzzeit auf 30 Sekunden setzen
    Agent->>Games: Fähigkeiten des Ziel-Endpoints abfragen
    Games-->>Agent: Unterstützte Regeln und API-Version
    Agent-->>Spieler: Soll das schon für das laufende Spiel gelten?
    Spieler->>Agent: Zeitpunkt und Geltungsbereich festlegen
    Agent->>Games: Entwurf bauen und Vorschau testen
    Games->>Test: Revision in Vorschau laden und Runde spielen
    Test-->>Games: Beobachtung aus dem Spiel und Testergebnis
    Games-->>Agent: Getestete Revision mit Ergebnis
    Agent-->>Spieler: Änderung und Wirkungstermin zur Freigabe zeigen
    Spieler->>Games: Veröffentlichung freigeben
    Games->>Ziel: Revision und vereinbarten Aktivierungszeitpunkt übergeben
    Ziel-->>Games: Status melden
    alt Sofort und mit laufendem Spiel vereinbar
        Ziel-->>Spieler: Neue Regel gilt im laufenden Spiel
    else Späterer Spielzustand oder Zeitpunkt vereinbart
        Ziel-->>Spieler: Neue Regel gilt am vereinbarten Übergang
    end
```

In diesem Beispiel entscheidet der Server lokal über den Schutz. Ist schon klar, wann die Änderung gelten soll, braucht der Agent nicht nachzufragen. Beim Matchmaking wäre die Kette anders: Das Schild reagiert lokal, eine Entity verwaltet die Warteschlange, ein Workflow kann eine Instanz starten und Connect wechselt die Spieler dorthin.

### Eine typisierte Schnittstelle für Dashboard, Agenten und Spiele

- **Effect Schema und HttpApi** definieren Eingaben, Ausgaben, Fehler und Rechte. REST/OpenAPI ist die Oberfläche zum Lesen, Bearbeiten, Testen, Publizieren und Auslösen freigegebener Aktionen. Der [Effect OpenAPI Generator](https://effect.website/docs/v4/api/openapi-generator/OpenApiGenerator) kann aus bestehenden Specs Schema-basierten Client-Code erzeugen. Eigene TypeScript-Verträge bleiben die Quelle für APIs, die wir selbst besitzen; der Generator ist besonders wertvoll für eingebundene Server und Fremd-Specs.
- **Ein Server beschreibt seine tatsächlichen Fähigkeiten.** Die Typen eines Games entstehen aus den JARs genau dieses Servers: Minecraft-Version, Paper-Build und die öffentlichen APIs installierter Plugins. Ein Agent sieht beispielsweise `PlayerInteractEvent` oder `Player.teleport` mit Originalnamen, Overloads und Nullability. Welche Klassen eine Installation tatsächlich aufrufen darf, legt ihre Freigabe fest; die Runtime setzt sie im Server durch.
- **Drei Zugänge, dieselben Operationen:** Das Dashboard nutzt dieselbe API wie eigene Tools. MCP liefert aufgabenbezogene Tools. Code Mode erlaubt dem Agenten wie bei Akua, mehrere typisierte Operationen in einem Programm zu kombinieren. Die Vorschau, Veröffentlichung und der Rollback funktionieren auch ohne Agent.
- **Open Source macht die Bausteine nachvollziehbar.** Ein eigener Agent kann öffentliche Verträge, SDKs, Adapter und Beispiele lesen, um zu verstehen, wie die Plattform gedacht ist. Die Live-API sagt ihm, welche Teile im konkreten Projekt, auf diesem Server und mit seinen Rechten tatsächlich verfügbar sind. Der Minekube Browser stellt auch seine Such- und Katalogfunktionen über dieselbe Plattform-API bereit.
- **Chat dort, wo man arbeitet.** In-Game-Chat kann Suche und einfache Änderungswünsche anbieten; Web und IDE können Diff, Tests und Freigabe zeigen. Gehostetes [OpenCode auf `workerd` in einem Durable Object](https://opencode.ai/docs/build/sdk/cloudflare) passt zum mit Akua erprobten Hosting-Modell. Durable Session-Events erlauben Wiederaufnahme über Geräte hinweg. Eigene Agenten übernehmen ein Projekt über dieselben APIs; der Import fremder Chatverläufe ist eine davon getrennte Funktion.
- **Pi und OpenCode als Vorbilder:** [Pi](https://github.com/earendil-works/pi) zeigt, wie weit eine kleine API aus Hooks und registrierbaren Tools reicht. [OpenCode V2](https://github.com/anomalyco/opencode) zeigt [Effect-Plugins mit Lebensdauer](https://opencode.ai/docs/build/plugins/effect) und [typisierte RPC-Methoden und Events](https://opencode.ai/docs/build/plugins/rpc). Wir übernehmen die Ideen für Erweiterungen, klare Verträge und Live-Aktivierung. Pi-Erweiterungen haben Host-Rechte; im gemeinsamen Minekube-Proxy gibt es dafür keine In-Process-Plugins mit Kundencode. Gates [bestehende Protobuf-API](https://github.com/minekube/gate/blob/v0.83.4/api/minekube/gate/v1/gate_service.proto) kann bereits Spieler und Server verwalten; die Games-API ergänzt projektbezogene Fähigkeiten, Events und Revisionen.

### Ein Connect-Plugin, mehrere Ausführungsorte

**Eine Installation** für Serverbetreiber: Tunnel und Identität, Capability-Erkennung, typisierte Spielereignisse und Aktionen sowie bei Bedarf lokale Regelausführung. Der Hauptpfad nutzt Paper/Bukkit- oder Fabric-Schnittstellen. Unterstützung für vorhandene Plugins, Reflection oder interne Minecraft-Klassen ist adapterspezifisch und muss für die jeweilige Version getestet werden.

| Ausführungsort | Beispiel | Entwurf |
|---|---|---|
| Edge, lokal | Host-Routing, MOTD, Standardziel, Fallback | Kompakte, validierte Tabellen je Netzwerk. Die Auswertung braucht keinen Worker und keine Skript-Runtime im Proxy. |
| Spielserver, synchron | Klick abbrechen, Spawn-Schutz | Ein lokales TypeScript/Effect-Bundle entscheidet vor der Rückkehr aus dem Server-Event. Es erhält einen typisierten Ausschnitt des Events und gibt eine begrenzte Entscheidung zurück. Für diese Handler liegt kein Netzwerk-Roundtrip im Tick. Die Paper-Demo prüft das mit einer eingebetteten JavaScript-Laufzeit. |
| Spielserver, asynchron | Lokale Regeln, Dateizugriffe über freigegebene Bindings, Aktionen nach einem Event | Ein vom Plugin verwalteter separater Runner, etwa `workerd`, ist eine Option, wenn die Antwort nach dem Event kommen darf. Betreiber sollen weiterhin nur das Connect-Plugin verwalten müssen. [`workerd`](https://workerd.dev/docs/security/) ist selbst gehostet keine gehärtete Sandbox für fremden Code. Für diesen Betrieb braucht der Runner eine getrennte Isolationsgrenze und Ressourcenlimits. |
| Cloudflare | Matchmaking, Quests, Zeitpläne, Regeln über mehrere Server | TypeScript/Effect in von Minekube verwalteten [Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/api-reference/) oder in einem eigenen Worker des Creators. Ausgewählte Ereignisse lösen Handler aus. |
| Test, Vorschau und Bots | Einen Hub joinen, eine Runde spielen, einen Trainingsgegner steuern | [Craftless](https://github.com/minekube/craftless) steuert echte Minecraft-Java-Clients. Es kann separat von Proxy und Spielserver laufen. |

**Was wir von Craftless übernehmen:** Der heutige Fabric-Treiber steckt im Minecraft-**Client**, nutzt unter anderem Reflection, entdeckt verfügbare Laufzeitfähigkeiten und projiziert sie als OpenAPI. Der Testserver wird separat gestartet. Die Idee für Games ist dieselbe Capability-Erkennung **auf der Serverseite**. Nutze dafür die unterstützte Server-API, wo sie reicht, statt alle internen Methoden der JAR zu exportieren. Vanilla hat schon Mojangs [Server Management Protocol](https://www.minecraft.net/en-us/article/minecraft-java-edition-26-3), JSON-RPC über WebSocket: Das Schema aus unserer 26.3-JAR enthält Join-/Leave-Events, Gamerules, Systemnachrichten und Welt-Saves. Für Blockinteraktionen, Teleport und eigene Spielmechaniken ruft das Game die Server-API direkt auf, siehe [Game-Runtime](runtime.md). Ein eigener Rust-Spielserver bekommt später seine eigenen Typen.

**Die Server-API ist der Vertrag.** Der Typgenerator der [Paper-Runtime](runtime.md) liest die öffentlichen Klassen aus den JARs des Servers und erzeugt TypeScript-Deklarationen mit Originalnamen, Overloads, Nullability und Deprecations. Ein Game ruft diese Objekte direkt auf und registriert Events über ihren Klassennamen. Es gibt keine Projektion, kein JSON dazwischen und keinen Treibercode pro Feature. Ein Agent durchsucht die Typen wie jede andere Bibliothek.

**Games sind backend-spezifisch.** Ein Paper-Game verwendet Papers Klassen, Methodensignaturen und Felder. Ein Minestom-Game bekommt Typen aus seiner eigenen API. Wiederverwendung ist eine Entscheidung im TypeScript-Code.

**Objekte statt Referenzen.** Im Server hält ein Game echte `Player`- und `World`-Objekte. Ein Handler, der später läuft, prüft selbst, ob der Spieler noch online ist (`isOnline()`), damit ein verspäteter Aufruf einen Rejoin nicht trifft. Referenzen mit UUID braucht erst die Ausführung außerhalb des Servers; dieselbe API kommt dann über einen Remote-Layer.

**Offline vorbereiten, live verifizieren.** Die Typen entstehen ohne Serverstart aus den JARs; fremde Plugins können mitgescannt werden. Ob ein Aufruf in dieser Installation erlaubt ist und wie er wirkt, zeigt der laufende Server: `mk dev` installiert die Änderung auf derselben Verbindung.

**So ändert sich Plugin-Deployment:** Spieler, Creator und Agenten schreiben die Spiellogik in TypeScript/Effect. Auch Menüinhalte, Klickverhalten, Zeitpunkte, Loot und Siegbedingungen gehören zum Game-Projekt. Änderungen werden als Revision aktiv, während Server und Spielerverbindungen bestehen bleiben. Das Plugin ändert sich nur, wenn der Runtime selbst etwas für alle Games fehlt, etwa eine Typkonvertierung, eine Thread-Regel oder eine Rechteprüfung.

### Craftless als Spielzugang für Agenten

Ein Coding-Agent kann die **Server-API** zum Bauen nutzen und über **Craftless** selbst sehen, wie sich die Änderung aus Spielersicht verhält. Ein Bot verbindet sich als regulärer Minecraft-Java-Client. Seine verfügbaren Aktionen und Beobachtungen hängen vom Client-Treiber, der Version und dem Zielserver ab; er erhält dadurch keine Adminrechte. Das eröffnet drei getrennt nutzbare Betriebsarten:

- **Reproduzierbare Bots:** Fester Code führt einen Ablauf aus und prüft Erwartungen. Gut für Kompatibilitätstests, Rundenabläufe und wiederholbare Fehler. Mehrere echte Clients können z. B. prüfen, ob zwei Gruppen korrekt in verschiedene Matches kommen.
- **Spielende KI-Agenten:** Ein Agent entscheidet anhand freigegebener Beobachtungen, etwa wohin er läuft, was er erkundet oder womit er interagiert. Der Agent kann asynchron nachdenken; zeitkritische Inputs kann ein lokales Skript ausführen. Die Tick-Schleife wartet auf keine Modellantwort.
- **Bots als Teil eines Spiels:** Ein Betreiber kann Bots bewusst als Trainingspartner, Gegner, Guide oder Mitspieler einsetzen. Das Verhalten kann vollständig geskriptet, KI-gesteuert oder gemischt sein. Start, maximale Bot-Zahl und Ressourcenverbrauch gehören zur Instanz; Craftless-Clients brauchen eigene Rechenkapazität.

Für den **Kompatibilitätscheck** fragt der Agent die Capability-API des verbundenen Backends und die Möglichkeiten seines Craftless-Clients getrennt ab. Wenn eine modded Kiste auf Server A ein Event anbietet und auf Server B fehlt, kann der Agent dort einen unterstützten Vanilla-Ablauf wählen oder die Funktion klar als nicht verfügbar markieren. Reine Spielbeobachtung verrät keine privaten Mod-APIs; ein fremder Server ohne verbundene Games-API ist nur im Rahmen des erlaubten Clientzugangs beobachtbar. Der praktische Test mit Craftless bleibt wichtig: Ein vorhandener API-Eintrag beweist noch nicht, dass die Änderung für den Spieler funktioniert.

### Maßstab für die Capability-API: Browser-Rahmen im Spiel

Der bestehende [Hub-Bildschirm auf Minestom](https://github.com/minekube/hub/blob/main/src/main/kotlin/com/minekube/hub/map/MapScreenInteractionListener.kt) setzt dieselben Karten-IDs in allen Item-Frames für alle Zuschauer ein. Der Hub schickt Augenposition, Blickrichtung, Handbewegung und Hotbar-Slotwechsel je Spieler per WebSocket zum [Browser-Dienst](https://github.com/minekube/hub/blob/main/hack/gobrw/screenapi/instance.go). Dort wird der Blickstrahl mit der Wand geschnitten. Minestom teilt die zurückkommenden Bilder in 128 × 128 Pixel große Kacheln und schickt nur inhaltlich geänderte Kacheln an den jeweiligen Client. Paper kann dieselbe Wand mit seiner öffentlichen Karten-API bedienen.

| Bedarf | Öffentliche Paper-API | Umsetzung im Game |
|---|---|---|
| Exakt zielen | [`LivingEntity.getEyeLocation()`](https://jd.papermc.io/paper/1.21.11/org/bukkit/entity/LivingEntity.html#getEyeLocation()) liefert `Location` mit `double`-Koordinaten, `float` für `yaw`/`pitch` und `getDirection()`. [`World.rayTrace`](https://jd.papermc.io/paper/1.21.11/org/bukkit/World.html) kann Blöcke und gefilterte Entities im selben Strahl prüfen; `RayTraceResult` liefert Trefferposition und Entity. | Das Game ruft `getEyeLocation()` und `World.rayTrace` direkt auf, akzeptiert nur unverdeckte Treffer auf eigenen Rahmen und berechnet aus Ausrichtung und Raster Wandpixel `0..255`. Hover bei Bedarf gedrosselt für aktive Zuschauer. |
| Klick und Scroll | `PlayerArmSwingEvent.getHand()` unterscheidet die Hände. `PlayerInteractEntityEvent` liefert Ziel und Hand für Rechtsklicks; `PlayerInteractAtEntityEvent` kann zusätzlich feuern. `PrePlayerAttackEntityEvent` liefert das Angriffsziel. `PlayerItemHeldEvent` liefert den alten und neuen Hotbar-Slot. | Nur die Haupthand mit bestätigtem Wandtreffer als Klick werten. Aus Slots lässt sich eine Scroll-Geste ableiten, inklusive `8 ↔ 0`; Paper unterscheidet Mausrad und Zahlentasten hier nicht. Der Handler kann die Vanilla-Aktion im selben Tick abbrechen. |
| Wand und Karten-IDs | `World.spawn(location, ItemFrame.class, …)`, `setFacingDirection`, `setFixed` und `setItem` setzen den Rahmen; ein `PersistentDataContainer`-Tag kann Besitzer und Kachel kennzeichnen. `Server.createMap(world)` vergibt eine ID, `Server.getMap(id)` lädt sie wieder, `MapMeta.setMapView(view)` bindet sie ans Karten-Item. | Das Game legt Rahmen und Karten selbst an und markiert sie per `PersistentDataContainer`. Wände über Serverneustarts hinweg brauchen gespeicherte Karten-IDs. `setFixed(true)` schützt vor normalen Interaktionen; Creative-Schaden muss das Game abfangen. |
| Bild je Zuschauer | [`MapRenderer(true)`](https://jd.papermc.io/paper/1.21.11/org/bukkit/map/MapRenderer.html) hat einen separaten `MapCanvas` je Spieler. Der installierte `CraftMapView` trennt auch den Renderpuffer nach Spieler. `Player.sendMap(view)` rendert für genau diesen Spieler und sendet auf diesem Build stets eine ganze 128 × 128-Kachel. | Ein eigener Renderer ist eine Java-Unterklasse von `MapRenderer`, aus dem Game per `Java.extend` (noch nicht erprobt). Endet eine Sitzung, leere Kacheln setzen statt einen alten Canvas stehen zu lassen. `MapCanvas.drawImage` und `setPixelColor` sind öffentlich; `setPixel(x, y, byte)` für Palettenindizes ist seit 1.20.5 veraltet. Partielle `sendMap`-Updates sind keine öffentliche API. |

**Nächster Schritt:** Die Wand wird ein Game unter `examples/`. Erst Testfarben je Zuschauer, dann Bilder aus Kitesurf. PNG-Dekodierung, Palettenumrechnung und Kacheldiff laufen außerhalb des Ticks; Rahmen, Canvas und `sendMap` bleiben auf dem Server-Thread. Pro aktiver Sitzung und Kachel nur den neuesten Stand vorhalten, ältere verwerfen und die Arbeit pro Tick begrenzen.

**Hot Reload:** Kartenausgabe, Trefferprüfung und Pixeltransport sind Game-Code und brauchen kein Plugin-Update. Jedes Game ist ein eigenes Bundle mit eigener Revision im selben Paper-Prozess; Browser und Survival wechseln unabhängig. Offen ist die Zuweisung geteilter Ressourcen wie Welten und serverweiter Events.

**Testgame:** Erst mit Craftless prüfen, dass zwei Zuschauer an derselben Wand unterschiedliche Testfarben sehen, ein Update nur eine Kachel eines Zuschauers ändert und ein Disconnect die andere Sitzung intakt lässt. Dann die Browserseite mit Button, Zähler und scrollbarer Liste anschließen. Blicktreffer, Klick und Hotbar-Scroll am sichtbaren Ergebnis prüfen; danach nur die Browser-Revision neben laufendem Survival wechseln. Minestom kann denselben Testablauf gegen seine eigenen Capabilities durchlaufen.

**Lokaler Kitesurf-Probe:** Das offizielle Docker-Image [`ghcr.io/cloudflare/kitesurf:2026.12.2`](https://github.com/cloudflare/kitesurf/tree/df8f5bbd21fde8f606eff4b034f6f13632a5f678) rendert zwei eigene Inline-Seiten in getrennten Browser-Kontexten ohne Chrome. Mit `puppeteer-core@25.17.0` funktionierten sowohl eine gemeinsame als auch zwei getrennte CDP-Verbindungen. Ein Klick erhöhte den Zähler; ein echtes `Input.dispatchMouseEvent` mit `mouseWheel` bewegte die innere Liste um `+64` bzw. `−64` Pixel. Beides änderte die erwarteten Pixel im jeweils nächsten passenden 256 × 256-PNG. Zustand und Bild von B blieben unverändert, als A bedient und bei laufendem Stream geschlossen wurde. Danach lieferte B weiterhin Klick- und Scroll-Frames.

Die Auflösung beim Start direkt über [`Page.startScreencast`](https://github.com/cloudflare/kitesurf/blob/df8f5bbd21fde8f606eff4b034f6f13632a5f678/packages/engine/test/e2e/demos/screencast-viewport-demo.e2e.test.ts) mit `format: "png"`, `maxWidth: 256` und `maxHeight: 256` setzen und jeden Frame mit `Page.screencastFrameAck` bestätigen. Ohne diese Maße setzte der Stream-Start einen zuvor auf 256 × 256 emulierten Viewport auf 1280 × 720 zurück. Die empfangenen PNGs waren vollständige Bilder; für die Kartenwand muss der Empfänger Änderungen an den vier Tiles selbst ermitteln.

**Messung und nächster Vergleich:** Auf einem M4 Pro waren es über Loopback mit gemeinsamer CDP-Verbindung in fünf Durchläufen je Modus **159–175 ms** vom Anlegen der Sitzung bis zum ersten passenden Bild, **9–42 ms** vom Klickbeginn bis zum passenden Bild und **23–34 ms** für Wheel. Mit dem im [Upstream dokumentierten](https://github.com/cloudflare/kitesurf/blob/df8f5bbd21fde8f606eff4b034f6f13632a5f678/README.md#run-with-docker) Boa-Modus (`KITESURF_NATIVE_EVAL=`) waren es lokal **169–245 ms**, **8–40 ms** und **20–29 ms**. Die Klick- und Scroll-PNGs waren in beiden Modi 5.534–5.674 Byte groß, vor Base64. Damit kann Kitesurf für eigene Testseiten zuerst als Render-Adapter erprobt werden. Cloudflare-Laufzeit und -Kosten, der Minecraft-Kartenpfad und ein direkter Chrome-Vergleich bleiben ungemessen. Der [gehostete Kitesurf-Pfad](https://github.com/cloudflare/kitesurf/blob/df8f5bbd21fde8f606eff4b034f6f13632a5f678/README.md#cloudflare-deployment) braucht Dynamic Workers im Workers-Paid-Tarif sowie vorgeschaltete Authentifizierung; die lokale Engine ist laut Upstream nur für vertrauenswürdige Seiten gedacht.

### Games komponieren und auf einem Server installieren

**Ein Game ist ein explizit gewählter TypeScript-Export.** Ein Export kann aus einer Effect-UI-`Component.logic` oder aus mehreren Komponenten, Regeln und Effect-Services bestehen. Ein Menü kann auch als Modul in anderen Games wiederverwendet werden. `minekube init` erzeugt einen Starter; wie viele Games daraus werden und wie sie ihre Logik importieren, entscheidet der Creator. Mehrere Game-Exporte können aus demselben Paket kommen; ein Export kann Module aus mehreren Paketen oder Workspaces kombinieren. Die Plattform sucht keine Games anhand von `package.json` oder Ordnernamen.

**Installation und Laufzeit sind getrennte Entscheidungen.** Ein Paper- oder Minestom-Prozess kann mehrere Games gleichzeitig hosten. Jedes installierte Game hat eine eigene Identität, aktive Revision, Rechte und Ressourcen und kann mehrere Matches starten. Die asynchrone Logik verwandter Games kann in einem Worker laufen oder sich auf mehrere Worker verteilen. In einem gemeinsamen Worker adressiert der Router gezielt die Installation; dort ausgeführter Code teilt sich die Laufzeit. Getrennte Vertrauensgrenzen brauchen getrennte Ausführung. Ist der gemeinsame Worker ein einziges Deploy-Artefakt, erfordern unabhängig aktivierbare Revisionen explizit adressierbare Versionen oder separat geladene Handler.

Der Treiber ordnet Eingaben dem Match, der Arena oder der aktiven Interaktion zu. Der Browser bekommt etwa Klicks auf seine Kartenwand, während Survival seine Menü- und Inventar-Events behält. Serverweite Abonnements und gemeinsam genutzte Welten oder Ressourcen brauchen eine ausdrückliche Zuweisung. Ein erster Koexistenztest führt beide Games auf demselben Paper-Server aus und wechselt nur die Display-Revision. Survival und die Spielerverbindungen laufen dabei weiter.

**Heute:** Jedes Game unter [`examples/`](../examples) ist ein eigenes Bundle mit eigener Revision; die Runtime hostet beliebig viele nebeneinander und tauscht jedes einzeln. Mehrere Game-Exporte aus einem Paket sind der nächste Schritt für `mk dev`.

### Events, Aktionen und Live-Aktivierung

1. **Ereignisse:** `player.joined`, `server.kicked`, `command.invoked`, `block.interacted` oder `portal.entered` werden typisiert übertragen. Ein Event trägt Netzwerk, Quelle, ID und, wo nötig, Sitzung und Revision. Abonnements und begrenzte Warteschlangen verhindern, dass uninteressante oder zu häufige Events zum Worker gelangen. Nachträgliche Benachrichtigungen blockieren den Join nicht.
2. **Aktionen:** Ein Handler antwortet mit einer typisierten Aktion oder ruft eine erlaubte Operation auf, etwa `sendMessage` oder `connectPlayer`. Die Plattform prüft Netzwerkzugehörigkeit, Ziel und aktuelle Sitzung an der ausführenden Instanz. Wiederholbarkeit ist Teil der Schnittstelle: Aktionen mit Seiteneffekten bekommen nach Bedarf einen Idempotenzschlüssel; abgelaufene Sitzungen und verspätete Entscheidungen werden verworfen. Ein remote Join-Hook darf nur für notwendige Zielentscheidungen mit enger Deadline blockieren und hat ein Standardziel.
3. **Transport:** Für den ersten Schnitt reicht authentifiziertes HTTPS für Events und Antworten. Asynchrone Events können später über eine Queue oder als Webhooks zugestellt werden. Für serverinitiierte Aktionen und schnelle Revisions-Updates eignet sich ein ausgehender, gemeinsam genutzter WebSocket pro Edge-Instanz. Beim Reconnect gleicht der Edge seine Revisionen ab. Der separate Connector-Watch bleibt je Endpoint, Gameplay hat seinen eigenen Pfad.
4. **Publizieren und wirksam schalten:** Der Agent schreibt einen Entwurf. Die Pipeline prüft Typen, Capability-Vertrag und Rechte, baut das Bundle und führt einen Test aus. **Eine veröffentlichte Revision und der Zeitpunkt ihrer Wirkung sind getrennt.** Je nach Wunsch und verfügbaren Fähigkeiten gilt sie sofort auf der laufenden Instanz, ab einem Spielereignis, für neu gestartete Matches oder zu einem geplanten Zeitpunkt. Der Agent macht sichtbar, wen die Änderung ab wann betrifft. Ist sie mit dem laufenden Zustand nicht vereinbar, schlägt er einen konkreten Übergang vor. Bei der Umschaltung nutzt der Server die neue Revision lokal atomar. Bei verwalteten Dynamic Workers bleiben Worker-IDs pro Mandant und unveränderlicher Revision stabil. Ein Isolat kann wiederverwendet werden, ist aber weder garantiert warm noch dauerhafter Speicher.
5. **Rollback und Latenz:** Ein Rollback aktiviert die vorige kompatible Revision. Bereits ausgeführte Weltänderungen, Nachrichten oder Serverwechsel bleiben bestehen; Welt-Restore und Zustandsmigration sind separat. **Sekunden von einer vorbereiteten, geprüften Veröffentlichung bis spielbar** sind ein Messziel. Die lokale Umschaltung kann nach Empfang sehr schnell sein. Agent-Generierung, Build, globale Verteilung, Kaltstart sowie Provisionierung und Weltstart sind eigenständige Zeiten; eine globale Millisekunden-Garantie ist nicht belegt.

### Replay-Primitiven für Matches

**Ein Match bekommt eine gemeinsame Zeitachse mit getrennten Spuren für Regelentscheidungen, beobachtete Arena und optionalen POV.** Daraus entstehen zwei Werkzeuge: ein Viewer, der eine aufgezeichnete Runde pausiert und in beide Richtungen scrubbt, und ein Test-Runner, der Entscheidungen erneut prüft. Beide lesen dieselbe Aufnahme. Die Live-Instanz bleibt autoritativ und läuft weiter.

#### Effect UI liefert das Muster für Entscheidungen und Zeitreise

Im offiziellen Upstream **Effect-TS/effect** ist `MessageLog` in `effect@4.2.0` ein experimenteller, standardmäßig deaktivierter Hook. Das Log verbindet geordnete Messages, gelesene Werte, Folgezustand und ausgegebene Commands; zugestellte Command-Ergebnisse erscheinen nach ihrer Abbildung als spätere, zugeordnete Messages ([MessageLog](https://effect.website/docs/v4/api/effect/ui/MessageLog), [Command-Ausführung](https://github.com/Effect-TS/effect/blob/effect%404.2.0/packages/effect/src/ui/internal/commandRun.ts#L203-L262)). `Story.fromLog` startet am ältesten verfügbaren Mount oder gespeicherten Post-State, wertet spätere Updates neu aus und meldet die erste Abweichung. Command-Bodies und Subscription-Streams laufen dabei nicht. Die DevTools zeigen beim Scrub eine inerte historische Ansicht; Resume zeigt wieder den weitergelaufenen Live-Zustand ([Replay-Engine](https://github.com/Effect-TS/effect/blob/effect%404.2.0/packages/effect/src/ui/internal/replay.ts#L409-L495), [BrowserHost](https://github.com/Effect-TS/effect/blob/effect%404.2.0/packages/effect/src/ui/html/BrowserHost.ts#L976-L1023)). Minekube übernimmt diese Trennung mit einem eigenen Aufnahmeformat.

#### Aufnahme und Seek bauen denselben Zustand wieder auf

Die **Aufnahme** bindet Workspace, Projekt, Instanz und Match an Schema-Version, initiale Regelrevision mit Bundle-Hash, Karten- und Konfigurationshash sowie Backend- und Capability-/Adapter-Version. Einträge tragen Server-Tick, eindeutige `seq`, Quelle und Kausal-ID. `seq` hält die tatsächlich angewandte Reihenfolge fest, auch innerhalb eines Ticks; ein Revisionswechsel hält seine wirksame Sequenz und den neuen Bundle-Hash fest. Die **Regelspur** erfasst am autoritativen Übergang Startzustand, normalisierte Eingaben, tatsächlich gelesene Uhr-, Zufalls- und Weltwerte, Folgezustand, Aktionsabsichten und zugeordnete Ergebnisse wie „ausgeführt“, „abgelehnt“ oder „abgelaufen“. Alte Aufnahmen bekommen den passenden Decoder und das aufgezeichnete Regelbundle oder eine explizite Migration. Ein anderes Bundle ist ein Vergleichslauf.

Die **Arenaspur** kombiniert einen versionierten Welt-Ausschnitt mit anfänglichem Zustand und beobachteten Deltas für Blöcke, ausgewählte Container, Entitäten und sichtbare Spielwerte. Eine bewusst erfasste Region kann detailgetreu sein; ihr Manifest nennt Grenzen, Felder, Auflösung und Lücken. Paper-Chunk-Snapshots und separate Entity-Zugriffe bzw. Minestom-Snapshots liefern unterschiedliche Bausteine für denselben semantischen Vertrag ([Paper `Chunk`](https://jd.papermc.io/paper/26.3/org/bukkit/Chunk.html), [Minestom `ChunkSnapshot`](https://javadoc.minestom.net/net/minestom/server/snapshot/ChunkSnapshot.html)). Plugin-Speicher und Scheduler sind damit nicht rekonstruierbar. Ein **POV** kann zusätzlich protokollgebundene Client-Daten wie privates HUD aufnehmen. Freie Kamera und Kamerafahrt sind Zuschauerzustand; sie erschließen keine nie erfassten Chunks.

Ein **Checkpoint** bezeichnet den Zustand nach einer Sequenz und enthält dessen Hash. Ein Index nach Tick und Sequenz findet beim Sprung den letzten vollständigen Checkpoint am oder vor dem Ziel. Der Viewer baut ihn separat auf, wendet die folgenden Deltas in Sequenzreihenfolge an und zeigt dann den Zielzustand. Beim Aufbau bleiben transiente Sounds und Partikel stumm. Der Checkpoint-Abstand begrenzt die nachzuholende Arbeit; das passende Intervall hängt von Arena und Messwerten ab. Pro Sitzung hält der **Replay-Viewer** Cursor, Pause und Tempo. Weiterspielen setzt am gewählten Tick an; schnelle Sprünge ersetzen ältere Seek-Aufträge, und nur der jüngste Auftrag darf seinen Zustand anzeigen. Ein Reset betrifft allein die isolierte Projektion oder Wiedergabewelt. Ein späterer interaktiver **Test-Fork** braucht eine neue Sandbox und einen explizit unterstützten Startzustand; die Aufnahme erteilt keine Schreibrechte für das Live-Match.

#### Die besten Vorbilder lösen jeweils einen Teil

Nach Nutzen für diesen Entwurf, anhand von Quellen und ohne eigene Laufzeittests: **1. Flashback** (`0.41.1`, Fabric 26.2) zeigt Snapshot-Seek: Der geprüfte Player lädt bei Rück- und bestimmten größeren Vorwärtssprüngen den Snapshot am Segmentanfang und spielt bis zum Ziel-Tick vor ([Release](https://modrinth.com/mod/flashback/version/cGezdWTX), [Seek-Code](https://github.com/Moulberry/Flashback/blob/a612feaeb95ca0a65df884e8aa6e6d6c409ed3c1/src/main/java/com/moulberry/flashback/playback/ReplayServer.java#L1290-L1376)). **2. ServerReplay** (`3.4.3+26.1`, Fabric 26.1 bis 26.1.2) trennt Spieler-Sichtweite und gewählte Chunk-Flächen. Sein separater Server-Viewer dokumentiert Pause, Tempo und Neustart; freier Seek ist dort nicht belegt ([Release](https://modrinth.com/mod/server-replay/version/FHOXeRDk), [Aufnahme und Viewer](https://github.com/senseiwells/ServerReplay/blob/26.1/README.md)).

**3. AdvancedReplay** (`1.8.19`, u. a. Paper 26.1 bis 26.1.2 mit ProtocolLib) belegt Stock-Client-Steuerung per Hotbar und `/replay jump` in Sekunden. Der geprüfte Code durchläuft Tick-Aktionen vor- oder rückwärts; reale Blockänderungen bei der Wiedergabe sind konfigurierbar ([Release](https://modrinth.com/plugin/advancedreplay/version/8AJTvkx0), [Befehle und Konfiguration](https://www.spigotmc.org/resources/advancedreplay-1-8-26-1.52849/), [Sprungcode](https://github.com/Jumper251/AdvancedReplay/blob/6a6c2979b5021b33e3a966a447bac6a71f11c686/src/main/java/me/jumper251/replay/replaysystem/replaying/ReplayingUtils.java#L434-L459)). **4. FlashbackServer** (`1.2.0`, Paper/Purpur/Folia 1.21.5 bis 1.21.11) liefert einen Zwei-Segment-Clip-Puffer mit Startzuständen; im geprüften Recorder erhält eine Normalaufnahme dagegen nur im ersten Segment einen Snapshot. Lokale Wiedergabe braucht Flashback ([Release](https://modrinth.com/plugin/flashback-server/version/1.2.0), [ClipBuffer](https://github.com/Zeffut/FlashbackServer/blob/de7286a0676ba6c32a3ce2532ad9dc745abf141c/core/src/main/java/dev/zeffut/flashbackserver/clip/ClipBuffer.java), [Recorder](https://github.com/Zeffut/FlashbackServer/blob/de7286a0676ba6c32a3ce2532ad9dc745abf141c/core/src/main/java/dev/zeffut/flashbackserver/record/FlashbackRecorder.java#L119-L151)).

[ReplayStudio](https://github.com/ReplayMod/ReplayStudio#about-replaystudio) dokumentiert `.mcpr` als zeitgestempelten Server-zu-Client-Mitschnitt; [ReplayMod](https://www.replaymod.com/docs/) führt Replay-Zeit und Kamerafahrt getrennt. [Hypixel](https://support.hypixel.net/hc/en-us/articles/4411166834834-About-the-Hypixel-Replay-System-and-Atlas) liefert das Produktvorbild für teilbare Marker und gemeinsames Schauen mit einer vom Party-Leader gesteuerten Zeitachse. [CoreProtect](https://docs.coreprotect.net/commands/) zeigt, wie man Änderungen nach Ort, Zeit und Akteur abfragt; sein selektiver Rollback ist ein Eingriff in die Welt und damit eine andere Operation.

#### Clips, Betrieb und der erste Paper-Pilot

Ein **Clip** gehört dem Workspace und referenziert Aufnahme, Tick-Bereich, Einstiegspunkt und optional POV. Berechtigte Tester speichern ihn aus dem Aufnahmefenster privat; der Workspace-Eigentümer oder eine delegierte Rolle gibt ihn gezielt und widerrufbar frei. Die API prüft beim Öffnen und bei jedem Abruf Empfänger, Ablauf und Sichtbereich. Empfänger bekommen nur die freigegebene Projektion ab Clip-Start, auch wenn intern ein älterer Checkpoint nötig ist. Private Nachrichten und Zugangsdaten werden gar nicht erfasst; Spielerkennungen für geteilte Artefakte werden pseudonymisiert.

**Effect Schema und HttpApi** definieren Verträge und autorisierte Operationen für Hub, Web und Testwerkzeuge. Effect-Services kapseln Aufnahme, Projektion und Clip-Lebenszyklus. Paper kopiert nur die erfassten Werte und Deltas in einen begrenzten lokalen Puffer; Serialisierung, Kompression und Upload laufen gebündelt außerhalb des Tick-Threads. Der gemeinsame Proxy zeichnet keine Pakete mit. Größen-, Zeit- und Zuschauerlimits gelten je Match und Workspace; bei Überlast markiert der Recorder Lücken. Fehlende Pflichtdaten sperren betroffene Tests oder Sprünge. Der Index referenziert unveränderliche Segmente im Objektspeicher (z. B. R2), die sich über Spur und Sequenzbereich bei erneutem Upload deduplizieren lassen. Clips halten benötigte Segmente samt Basis bis zum Ablauf, danach greift die Löschfrist. Minestom kann denselben Vertrag mit eigenen Capture- und Viewer-Capabilities bedienen.

**Erster Schnitt:** Die erste Demo hatte eine Regelspur mit CLI-Replay und Web-Viewer, gebaut auf dem OpenAPI-Vertrag; beides ist mit ihm gelöscht. In der [neuen Runtime](runtime.md) entsteht die Regelspur aus den Events, die `Paper.on` zustellt. Regeln mit nicht deterministischen Lesezugriffen brauchen die aufgezeichneten Werte und passende Test-Layer. Ein Replay-Runner hat keinen Live-Aktionszugang.

**Abnahme für Weltspur und Clip-Freigabe:** Craftless vergleicht Blockzustand, Spawn/Despawn und Phasenanzeige im Java-Viewer am selben Tick bei linearer Wiedergabe und nach Sprüngen in beide Richtungen. Eine zweite Sitzung und das Live-Match laufen unabhängig. Ein freigegebener Clip startet am Marker; der Abruf aus einem Workspace ohne Freigabe und der Abruf nach Widerruf scheitern. Seek-Latenz, Bytes pro Match und p95-Tickzeit mit und ohne Aufnahme werden gemessen.

### Wie ein Endpoint die zugewiesene Revision erhält

Ein Game-Build veröffentlicht eine Revision. Das Manifest kennzeichnet, wo die Handler laufen: synchron auf dem Spielserver, asynchron in einem lokalen Runner oder als Worker bei Minekube oder beim Creator. Eine Revision referenziert die benötigten Artefakte, Ausführungsziele und Berechtigungen.

**Privater Worker im eigenen Cloudflare-Account:** Der Creator deployt seine asynchronen Regeln im eigenen Account und registriert ein HTTPS-Ziel samt Version, Capability-Vertrag und Event-Abonnements. Die Plattform liefert authentifizierte Events für zugewiesene Server an dieses Ziel. Antworten und spätere API-Aufrufe werden auf den registrierten Worker, Workspace und erlaubte Spielaktionen begrenzt. Connect vermittelt die Spielerseite wie beim verwalteten Worker. Ein öffentlich spielbares Game kann daher privaten Quellcode, eigene Secrets und einen eigenen Deployment-Prozess behalten. Für reproduzierbare Zuweisung und Rollback muss der Creator ein versionsgebundenes Ziel bereitstellen und alte Versionen verfügbar halten. Eine veränderliche URL allein garantiert keine feste Revision.

**Same-Tick-Logik:** Nur Handler, die auf dem Spielserver vor Rückkehr aus dem Event entscheiden müssen, brauchen dort ein lokales Bundle. Der Creator kann diese Bundles separat halten und über einen eigenen Artefaktpfad bereitstellen. Betreiber mit Zugriff auf das Bundle können es einsehen; Minifizierung verkleinert es, bietet aber keinen Quellschutz. Wer sämtliche Logik im eigenen Account behalten will, wählt asynchrone Handler.

- **Automatisch verwalteter Endpoint:** Beim Anmelden und Wiederverbinden meldet Connect Backend-Version, Capability-Vertrag, Runner und aktive Revision. Der Workspace hält die gewünschte Revision und den Aktivierungszeitpunkt. Connect übermittelt die Zuweisung über den ausgehenden Kontrollpfad. Der Endpoint lädt fehlende Artefakte, prüft Hash und Kompatibilität, bereitet sie außerhalb des Tick-Threads vor und meldet `bereit` bzw. `aktiv`. Dieselbe Zuweisung kann nach einem Verbindungsabbruch erneut zugestellt werden.
- **Austauschbare Match-Server:** Eine vorbereitete Server-Instanz mit Karte und Connect kann erst beim Start einem Spiel zugewiesen werden. Für kurzlebige Match-Server darf die Bereitschaft an die zugewiesene Revision gebunden sein. Ein bereits spielbarer Server kann bei einem fehlerhaften Update auf der letzten gültigen Revision weiterlaufen. Die Plattform zeigt den tatsächlichen Stand und bietet Rollback über dieselbe Zuweisung an.
- **Manuell verwalteter Endpoint:** Der Betreiber oder sein Agent kann dieselben Bundles über lokale Konfiguration, eine CI-Pipeline oder einen vorhandenen Hostzugang bereitstellen. Connect meldet auch dann den Ist-Stand. Automatische Zuweisung ist eine Wahl pro Endpoint. Datei- und Shellzugriff gehören zu separaten Betriebsrechten, etwa über Akua.

Die lokale Demo lädt ein vom Betreiber angegebenes Bundle aus einer Datei und ruft einen separat gestarteten Worker auf. [`minekube revision publish`](../apps/cli/README.md#local-revisions) baut und speichert eine lokale Revision unter ihrem SHA-256-Hash; `activate` weist sie dem laufenden Paper-Server zu. Paper meldet beim Umschalten die aktive ID. Der Test wechselt die Drop-Regel für den Kompass und rollt sie auf derselben Spielerverbindung zurück. Die Registrierung eigener Worker, serverseitige Zuweisung, der Artefakt-Download und die Bestätigung über Connect gehören zum Entwurf der Plattform-API.

### State, Hosting und Weltbetrieb

- **Minekube auf Akua mit verknüpften Workspaces:** Ein Nutzer soll einen eigenen Akua-Workspace anlegen oder einen bestehenden verbinden können. Games verknüpft Projekte und Instanzen mit den freigegebenen Akua-Ressourcen. Akua stellt Server, Cluster und Installationen bereit und liefert deren Betriebs-APIs, Logs und bei Freigabe Terminalzugriff. Minekube behält seine eigenen Games-, Connect- und Browser-APIs und veröffentlicht seine Cloudflare Workers und Durable Objects über die eigene Infrastruktur, etwa mit Alchemy. Derselbe Agent kann beide APIs über MCP oder Code Mode kombinieren und daraus Websites, Statusseiten oder Dashboards bauen. Die Verbindung erteilt Rechte auf konkrete Ressourcen; Zugriff auf ein Game ist keine Freigabe für den ganzen Akua-Workspace.
<!-- OUTDATED: there is no Minekube workspace per account; the way to an own server or cluster is the user's own Akua account (docs/cloud-games.md) -->
- **Effect Entities und Workflows:** [`CloudflareCluster`](https://effect.website/docs/v4/api/platform-cloudflare/CloudflareCluster) unterstützt Effect Entities auf SQLite-backed Durable Objects; die [Alchemy-Integration](https://effect.website/docs/v4/api/platform-cloudflare/AlchemyCloudflareCluster) passt zum vorgesehenen Stack. Eine Entity verwaltet zum Beispiel eine `MatchQueue` pro Netzwerk/Modus. Ein Workflow reserviert Kapazität, startet die Spielinstanz über Akua, wartet auf Readiness, übergibt die Spieler an Connect und räumt später auf. Wiederholte Ausführung darf nicht doppelt provisionieren oder teleportieren. Kundencode erhält scoped State-Bindings. [Durable Object Facets](https://developers.cloudflare.com/dynamic-workers/usage/durable-object-facets/) sind später eine Option für isolierten SQLite-Zustand dynamischer Erweiterungen.
- **Edge überall, Simulation nah an der Gruppe:** Lobbys mit vorbereiteten Karten können in mehreren Regionen laufen; ein Match startet nahe seinen Spielern. Eine persistente Welt hat eine autoritative schreibende Instanz mit lokalem Speicher und versionierten R2-Backups. Plattformzustand und Weltdateien haben verschiedene Lebenszyklen. Chunks, Entities, Bewegung und die Tick-Schleife bleiben beim Spielserver. Kleine Hubs können vorberechnete Chunks teilen; leere Match-Instanzen können beendet werden.
- **Mehrere Hosting-Pfade:** Verwalteter Akua-Server, vom Betreiber provisionierte Hetzner-/Cloud-VM, lokaler Linux-Host oder Container, eigener angebundener Kubernetes-Cluster. Akua kann je nach Betreiber einen verwalteten Cluster nutzen, eigene Linux-Knoten aufnehmen oder an einen bestehenden Cluster bzw. freigegebene Namespaces anbinden. Schwerere, dynamische Serverflotten sind ein Anwendungsfall für Kubernetes; der Einstieg mit einem Paper-Server braucht ihn aus Nutzersicht nicht. Server- und Infrastrukturaktionen haben explizite Rechte, Budgets und sichtbaren Status.
- **Cloudflare-Experimente:** [Pumpkin als Rust/Wasm in einem Durable Object](https://blog.cloudflare.com/rust-workers-emscripten-target/#running-a-minecraft-server-on-workers) und [ein schlafender Paper-Container mit R2-Restore](https://github.com/sshkeda/minecraft-server-on-orange-cloud) zeigen mögliche Bauformen. Stock-Client-Ingress, Verfügbarkeit, Tick-Limits und Kosten entscheiden, ob sie auch für den Betrieb passen. Regionale Linux-Hosts sind die Basis für echte Spielserverlast.

### Ein Server als Ziel im Workspace, unabhängig vom Hosting

**Connect macht den Spielserver für den Agenten erreichbar. Akua macht bei Bedarf auch die Infrastruktur verwaltbar.** Das sind kombinierbare Ebenen:

| Wo der Server läuft | Was der Agent erreichen kann |
|---|---|
| **Zu Hause oder im lokalen Netzwerk, nur mit Connect** | Das Plugin registriert den Endpoint und baut einen ausgehenden Kontrollpfad auf. Der Agent liest freigegebene Fähigkeiten, empfängt Spielereignisse und kann Regeln und Spielaktionen ausführen, solange der Server erreichbar ist. Die Welt bleibt vor Ort. Eine öffentliche Kataloglistung oder Portfreigabe für die Administration ist dafür nicht nötig. |
| **Auf einer fremdverwalteten VM oder bei einem Hoster, nur mit Connect** | Derselbe Spielserver-Vertrag, sofern der Betreiber das Plugin installieren kann. Neustarts auf Host-Ebene, Ressourcenänderungen und Provisionierung sind ohne zusätzliche Integration keine verfügbaren Fähigkeiten. |
| **Im mit Akua verbundenen Cluster oder als gemanagter Akua-Install** | Derselbe Spielserver-Vertrag über Connect plus separate Betriebsfähigkeiten über Akua, etwa Logs, Ressourcen, Deployment oder Serverstart. Auch ein selbst betriebener Cluster kann angebunden sein. Die Rechte für Spiel und Infrastruktur werden getrennt erteilt. |

Für den Agenten ist das Ziel eine **stabile Endpoint-ID im Workspace**, keine IP und kein SSH-Zugang. Der Connect-Kontrollpfad liefert Ereignisse und nimmt autorisierte Aktionen für dieses Ziel entgegen; der Gameplay-Tunnel und eine eventuelle Browser-Listung sind getrennt. Ein Reconnect soll dieselbe Identität wiederherstellen und die Fähigkeiten des Servers neu erfassen. Ist ein lokaler Server aus, kann der Agent weiter an einem Entwurf arbeiten. Erst nach Reconnect und Bestätigung des Adapters gilt eine Revision als auf dem Server aktiv.

### Gemischte Netzwerke und elastische Match-Instanzen

Ein Netzwerk kann beliebig kombinierbare **feste Endpoints** und **Pools für startbare Instanzen** haben: eine lokale Survival-Welt, einen Hub auf der VM und viele kurzlebige Arenen auf Kubernetes. Alle spielbereiten Instanzen erscheinen als Connect-Endpoints. Die Unterschiede liegen in Platzierung, Fähigkeiten und darin, wer ihren Betrieb steuert.

**Der Workspace zeigt, was wirklich verbunden und verwaltbar ist.** Für feste Ziele sieht man z. B. Name, Region, Status, Version, Fähigkeiten, aktive Revision und erteilte Rechte. Für einen freigegebenen Cluster oder Namespace sieht man zusätzlich, welche Workloads man deployen darf, wie viel Kapazität bereitsteht und welche Instanzen starten, spielbereit sind oder auslaufen. Der Agent liest dieselbe Übersicht. „Ich habe noch eine Maschine zu Hause“ kann eine geplante Zuordnung sein; sie wird erst mit der Connector-Registrierung zu einem erreichbaren Ziel.

```mermaid
flowchart LR
    Queue["Effect Entity<br/>Warteschlange und Platzreservierung"]
    Workflow["Effect Workflow<br/>starten, warten, freigeben"]
    Cluster["Akua / Kubernetes<br/>gewünschte Kapazität ausführen"]
    Ready["Connect<br/>spielbereiten Endpoint melden"]
    Match["Match läuft<br/>keine neuen Spieler beim Auslaufen"]
    Queue -->|"freie Plätze fehlen"| Workflow
    Workflow --> Cluster
    Cluster --> Ready
    Ready -->|"Gruppe verbinden"| Match
    Match -->|"leer: wiederverwenden oder abbauen"| Workflow
```

Die **Entity** hält Warteschlange und Reservierungen. Der **Workflow** koordiniert Start, Readiness, Join und Aufräumen. **Kubernetes** führt den gewünschten Workload aus; zusätzliche Nodes sind eine separate Frage der Cluster-Kapazität. Reconnects oder Workflow-Retries dürfen weder doppelt deployen noch dieselben Plätze zweimal vergeben. Beim Herunterskalieren nehmen betroffene Instanzen keine neuen Matches an und beenden die laufenden zuerst. Persistente Welten brauchen eine eigene Stop- und Speicherregel. Min-/Max-Kapazität, Budget und die gewünschte Wartezeit sind Teil der Pool-Konfiguration; welcher Kubernetes-Controller das am besten umsetzt, bleibt eine Implementierungsentscheidung.

## Connect: der gemeinsame, schlanke Edge

> **Neue Architektur (5. Dezember 2026):** [Netzwerke: jeder Endpunkt erreichbar, jede Plattform programmierbar](network.md). Jeder Endpunkt (Velocity, Paper, BungeeCord, später Gate und ein Minekube-Proxy) bekommt denselben Connector im eigenen Prozess und ist über dumme Relays per iroh erreichbar, auch hinter NAT. Netzwerk-Code läuft in Runtimes für Velocity und Paper mit Hot Reload, geteilter Zustand auf Cloudflare. Fly und eine Edge-Flotte entfallen. Die Abschnitte hier beschreiben den bisherigen Edge-Plan; ihre Messungen und Kosten bleiben die Grundlage für den Vergleich.

**Baseline: Moxy/Gate auf Fly behalten und mit dem bestehenden Pfad vergleichen.** Eine Edge-Instanz bedient viele Mandanten. Der Proxy kennt Hostname, Java-Protokollnummer, Status, Login und Identität, Handshake- und Konfigurationsphasen sowie ausgewählte Ereignisse im Spiel. Er erhält `/browser`, Serverwechsel und Hub-Fallback mit ursprünglichem Kick-Grund. Unbeteiligte Gameplay-Payloads wie Bewegung, Chunks oder Inventar werden möglichst ohne Objekt-Dekodierung weitergereicht. Framing, Backpressure, Verschlüsselung, Kompression und Zustandswechsel bleiben pro Verbindung korrekt. Das gilt auch bei unveränderter Payload auf beiden Seiten.

**Java-Versionen:** Client- und Backend-Codecs separat nach Version, Phase und Richtung auswählen. Die [Gate-Paket-Registry](https://github.com/minekube/gate/blob/75dd6b549ad897ecea080dd155bba624a6f95267/pkg/edition/java/proto/state/registry.go) ist die Referenz. Bei identischen Protokollen direkt weiterleiten; ViaLite nur dort hinzunehmen, wo die beteiligten Versionen wirklich abweichen. Ein Velocity- oder BungeeCord-Ziel kann das ursprüngliche Client-Protokoll akzeptieren; eine pauschale Übersetzung zur neuesten Version kann den Join brechen. ViaLite `v0.3.12` läuft im aktuellen Fly-Setup als GraalVM-Subprozess (`-O2`). Dynamische Registrierungen können einen Prozessstart pro Connect-Session auslösen. Übersetzte Joins, deren Anteil und Reconnect-Spitzen getrennt messen. Ein warmer ViaLite-Sidecar pro Edge wäre ein sinnvoller Versuch, wenn der Start dominiert; der Embedded-Modus hatte Shutdown-Crashes in der CI.

**Bedrock:** GeyserLite ist die native Baseline. Geyserite ist ein Rust-Kandidat und hat am untersuchten Stand RakNet und Protokoll 2169; NetherNet war am Pin nicht verifiziert. Die [Rust-NetherNet-Bibliothek](https://github.com/bedrock-crustaceans/nethernet) ist eine Option. Aktuelle stock Bedrock-Clients müssen über NetherNet-Signaling und WebRTC/UDP joinen können. RakNet bleibt für benötigte ältere Clients. Stock-Client-Updates auf unterschiedlichen Plattformen können zeitweise Versionsüberlappung erfordern. Signaling und Gameplay müssen zur selben verantwortlichen Instanz führen. HTTPS-Signaling kann auf Workers laufen, wenn der Stock-Client den öffentlichen Port, Host und TLS akzeptiert. Öffentliches Raw UDP ist kein normaler Workers-Ingress; Realtime TURN ist höchstens ein zu testender Fallback, die SFU kein kompatibler NetherNet-Endpunkt.

**Connect-Kontrollpfad:** [Moxy](https://github.com/minekube/moxy) betreibt die aktuelle Connect-API und den Watch-Service. Eine mögliche eigene Migration ist ein Effect-Worker mit hibernierenden Durable Objects pro Endpoint und Postgres über Hyperdrive für aktuelle Auth-/Rechteprüfungen. Serverlisten-Pings aus kurzlebigen Status-Snapshots beantworten, damit sie weder für jeden Ping den Connector noch dessen DO wecken. Join-Proposals per HTTPS mit Deadline; der Gameplay-Tunnel geht zurück an exakt den Edge, der den Join besitzt. Erst wenn ein unveränderter Connector nach Hibernation und Reconnect zuverlässig joint und Ablehnung sowie abgelaufene Proposals korrekt behandelt, entscheiden wir über den Ausstieg aus separater Watch-VM und NATS im Join-Pfad.

**Transport und Betrieb:** Der beobachtete produktive Connect-Pfad nutzte WebSocket-Tunnel. Der optionale libp2p-Pfad betrifft Edge ↔ Connector, nicht den Minecraft-Client. Die Untersuchung von Iroh/QUIC und libp2p war Ausgangspunkt für die Frage nach direktem Transport und Relays; Games braucht für den ersten Schnitt keinen neuen P2P-Pfad. Tunnels sind an registrierte Endpoints und erlaubte Sessions gebunden. Circuit Relay bleibt privat oder deaktiviert, bis beide Peers autorisiert werden. Accountgebundene Connector-Registrierung, Bandbreiten- und Session-Quotas sowie auditiertes Sperren und Schließen aktiver Tunnels sind in [Moxy #776](https://github.com/minekube/moxy/issues/776), [#777](https://github.com/minekube/moxy/issues/777), [#778](https://github.com/minekube/moxy/issues/778) und [#779](https://github.com/minekube/moxy/issues/779) erfasst. Gate und Moxy zählen Bytes bereits an verschiedenen Seiten desselben Pfads; für Endpoint-Zuordnung brauchen wir die vorhandenen Session-Zusammenfassungen mit Pseudonym und keine Payload-Aufzeichnung.

**Mandantengrenze:** Keine frei adressierbaren Routing-Ziele, keine Connector-Schlüssel oder Adminrechte im Kontext des Spieleragenten. Spielen, Bearbeiten, Deployen, Veröffentlichen und Provisionieren werden separat autorisiert. Kundencode bekommt gebundene Netzwerkschnittstellen für genau seine Aktionen. Bei Dynamic Workers kann `globalOutbound: null` den Standard-Egress sperren. Pro Mandant und Ereignistyp Last begrenzen; Heartbeats, Quotas, Audit und Revisionsstatus müssen bei Reconnects gelten. Neustart des Agenten oder Ausfall eines Workers darf laufendes Gameplay nicht unterbrechen.

### Speicher, Kosten und Alternativen

Die Produktanforderung ist **wenig RAM insgesamt und wenig zusätzlicher RAM pro offenem Tunnel**. Vergleiche müssen Guest-RAM inklusive Kernel-Sockets, Puffer, ViaLite und Betriebsreserve messen. Ein Proxy-Prozess pro Edge, native Sockets, kleine oder erst bei Rückstau angelegte Puffer, ein Cache je Netzwerk und kontrollierter Backpressure sind der Ausgangspunkt. Keine Runtime pro Spieler oder Paket. Dynamic Workers nur bei abonnierten Events aufrufen. [Die Abrechnung](https://developers.cloudflare.com/dynamic-workers/pricing/) berücksichtigt u. a. Worker-ID/Code-Paare und Requests/CPU; Versions-IDs werden nicht pro Invocation erzeugt.

| Messung aus der Session | Was sie zeigt |
|---|---|
| Linux ARM64, 2.048 TCP-Tunnel: Bun/Effect für Aufbau, dann native Sockets **30 → 43 MiB RSS**, **46 MiB** unter Last. Mit aktiver Effect-Fiber pro Tunnel **58 MiB** unter Last. | Rund 6,4 KiB zusätzlicher Prozess-RSS je offenem Tunnel im schlanken Test; beide Bun-Varianten schafften rund 20.480 kleine Roundtrips/s. Reales Minecraft, Kompression, ViaLite und Kernel-Speicher fehlen in diesem Test. |
| Tokio mit 2.048 Tunneln **9 MiB RSS** bei 1 KiB Puffer je Richtung vs. **37 MiB** bei 8 KiB. | Rust und Puffergröße wirken sich stark aus. 9 MiB sind ein Relay, keine Prognose für Connect oder einen Spielserver. |
| Lokaler Relay auf M4 Pro: Gate Lite rund **61.400**, Bun/Effect **59.500**, Tokio **61.900 Roundtrips/s** unter Volllast. Matched Bun Canary Bytecode/JIT vs. AOT rund **31,8 vs. 31,1 MiB** und **59.500 vs. 59.200/s**. | Bun kann für Setup und Orchestrierung sinnvoll sein. [AOT](https://bun.com/bun-aot-how) behält JavaScriptCore und GC; im separaten VarInt-Framing-Test war Bun AOT sogar langsamer (62 ms vs. 24 ms JIT; Rust 21 ms, Go 22 ms). Wasm in Bun entfernt die Bun-Runtime nicht. |
| Fly-Moxy: **78–167 MiB** Go-RSS p95 gegenüber **256–718 MiB** Guest-RAM p95; OOMs auf 512-MiB-Gästen. | Erst mit gleicher CPU und echten Joins/Reconnects auf 512 MiB profilieren, danach 256 MiB prüfen. Separat messen: Heap, Kernel und ViaLite. Kleine VMs sind ein Ziel, kein bereits belegtes Ergebnis. |

**Runtime-Entscheidung:** Effect für API, Policy, Connect-Ablauf, Lebensdauer, Autorisierung und Veröffentlichung. Bytes über native I/O bewegen. Rust für einen ganzen Datenpfad oder klar abgegrenzte, gemessene Arbeit wie Chunk-Transformation; Sprachgrenzen und zusätzliche Kopien nicht pro Paket einführen. Ein modularer Rust-Proxy kann Wire-Codecs, Session-State-Machine, I/O und Produktpolicy trennen. [Tokio](https://github.com/tokio-rs/tokio) ist die Basis für einen Vergleich, [Pingora](https://github.com/cloudflare/pingora) ein Raw-TCP- und Lifecycle-Kandidat. Cloudflares Oxy unter FL2 ist intern. [Infrarust](https://github.com/shadowner/infrarust) liefert Proxy-Referenzen mit AGPL-Lizenzgrenze, [Azalea](https://github.com/azalea-rs/azalea) Java-Client und Codec-Referenzen. Ein kleiner Rust-Hub mit Karte, Bewegung und Portal wäre ein separater Versuch gegen Paper oder Pumpkin: gleiche Karte und Sichtweite, Idle-RAM, RAM pro Spieler, p99-Tickzeit, Zeit bis zum ersten Chunk. Cargo bleibt Standard; Blaze war in einem Versuch warm schneller, aber der erzeugte Edge startete nicht korrekt.

**Ingress und Provider:** Fly anycast bleibt der Vergleichspunkt (Java in Amsterdam, Frankfurt, Ashburn, Los Angeles, Tokio und Singapur; Bedrock in Paris). Der nächstgelegene öffentliche Einstieg und der tatsächlich zuständige Moxy- oder Spielserver sind verschiedene Dinge. [Bunny Magic Containers](https://bunny.net/magic-containers/) mit demselben Java-Build messen: RAM, CPU, Traffic in beiden Richtungen, Client-IP und Routing; raw Anycast schließt DDoS-Schutz nicht ein. Ein separates Mumbai-Pilot-Hostname auf Civo oder Akamai kann regionale Nachfrage prüfen. Günstige regionale VM-Origins (Akamai, UpCloud, OVH, Hetzner) mit GeoDNS können sinnvoll sein, halten aber keinen einzelnen globalen Anycast-Endpunkt. Geschützte Alternativen wie TCPShield, Arvoris und Gcore hängen an Routing, Protokollabdeckung und Betreiberbedingungen. Maßstab ist ein Stock-Client-Join zum **selben Backend** sowie der vollständige Preis pro Route.

**Historische Kostenbasis, keine Preisliste:** November 2026 bei Fly: rund **$160** für den Proxy, davon **$115 Compute** und **$37 öffentlicher Egress**, plus **$7,82 Watch**. Die kleinere Flotte lag am 3. Dezember hochgerechnet bei etwa **$121 Proxy für 30 Tage**. Cloudflare-Workers-Ingress für öffentliches Java-TCP ist [Spectrum-Beta](https://developers.cloudflare.com/spectrum/how-to/route-tcp-traffic-to-a-worker/) mit Tarifvoraussetzungen; der eigene Beta-Tarif war nicht verifiziert. Gameplay bei rund einem TB pro Monat komplett über Spectrum zu leiten kann den Kostenvorteil aufheben. Ein Transfer-only-Einstieg für moderne Java-Clients wäre einen Versuch wert, wenn Stock-Join, Fallback für ältere Clients und End-to-End-Abrechnung passen. Weitere kurzfristige Hebel: statische Dashboard-Assets ohne Worker-Aufruf ausliefern, Routine-Logs sinnvoll samplen und Status-Pings aus Snapshots bedienen. Kein Providerwechsel oder Produktiv-Cutover wurde in der Session vorgenommen.

## Monorepo, Open Source und Name

**Aktueller Stand:** [`minekube/minekube`](https://github.com/minekube/minekube) ist das private [Games-Workspace](../README.md). Es enthält die Paper-Demo mit Capability-Codegenerierung und Effect-Runtime, die Minekube CLI, den lokalen Effect-UI-Replay-Viewer und die Alchemy-Entwicklungsumgebung. Die vorhandene [Connect-Webseite](https://github.com/minekube/website) bleibt der öffentliche Einstieg. Connect, [Connect Java](https://github.com/minekube/connect-java), Edge, Bedrock, [Hub](https://github.com/minekube/hub) und [Status](https://github.com/minekube/status) bleiben in ihren Projekten. Games nutzt deren Schnittstellen und kann Integrationstests mit veröffentlichten Versionen ausführen.

**Richtung aus der Diskussion: ein offener Games-Kern.** Zuerst wachsen Treiber, Verträge, Runtime, CLI und Tests gemeinsam. Dazu kommen die Games-Schnittstellen für Workspaces, Revisionen und Aktivierung, die Aufnahmen und später der Katalog. Hub und Website nutzen diese Schnittstellen. Wir ziehen eine Paketgrenze, wenn ein zweiter Verbraucher sie braucht. Lizenz und Sichtbarkeit des Games-Repos bleiben eigene Entscheidungen.

| Modell | Konsequenz |
|---|---|
| **Offenes Plattform-Monorepo + verwalteter Dienst** | Creator und Betreiber können den Kern selbst ausführen, verstehen, verändern und integrieren. Ein gehosteter Dienst verdient an einfacher Bereitstellung, Agent, Betrieb und Komfort. Private Produktionskonfiguration, Accounts und Secrets bleiben außerhalb des öffentlichen Quellbaums. |
| **Offener Kern + private Betriebs-/Produktteile** | Offene Verträge, SDK und Adapter bauen ein Ökosystem auf; verwaltete Funktionen bleiben privat. Die Grenze muss so liegen, dass lokale Entwicklung und Self-Hosting tatsächlich nutzbar sind. |
| **Privates Plattform-Monorepo + offene Einzelprojekte** | Entspricht dem bisherigen Setup und kann in der Aufbauphase pragmatisch sein. Externe können die Bausteine nutzen, aber die Plattform nur über angebotene APIs prüfen oder erweitern. |

Vor einem Wechsel: Lizenz für Plattformcode und Regeln für Beiträge wählen; Lizenzen und Herkunft von übernommenem Code, Karten und Assets prüfen; Git-Historie, private Abhängigkeiten und Submodule bewusst behandeln. Ein frischer Public-Export kann besser passen als das bestehende Repo samt Geschichte umzuschalten. Der Wunsch nach Open Source ist eine Produktentscheidung in Arbeit; weder Repo-Sichtbarkeit noch eine Lizenz sind mit diesem Entwurf festgelegt.

**Name:** `Minekube` kann der Dachname bleiben, `Minekube Connect` die Verbindungsschicht und **Minekube Games** das Erlebnis für Spieler und Creator. „Games“ ist ein guter Einstieg und der vorhandene Produktname. Wenn Welten und ganze Netzwerke gleichwertig in den Vordergrund rücken, wären **Minekube Worlds** oder **Minekube** mit „Play / Create / Connect“ als Bereichen mögliche Varianten. „Minecraft Games“ beschreibt die Kategorie; als Hauptmarke würde es Verwechslungen mit einem offiziellen Minecraft-Produkt riskieren.

## Die erste Version

*Festgelegt am 5. Dezember 2026. Die Reihenfolge, in der wir sie bauen, steht in [tasks.md](../tasks.md).*

Minecraft selbst ist der Einstieg, und lokal entwickeln und Production sind derselbe Weg mit einem anderen Ziel. Wer schreibt den Code? Der Coding-Agent des Nutzers. Die Docs und der Skill sind deshalb für Agenten genauso geschrieben wie für Menschen.

**Story 1: Spieler zuerst, ohne Installation.**
1. Ich joine `play.g.minekube.net`. Mit dem Join im Online-Modus bin ich angemeldet.
2. `/create` gibt mir einen eigenen, leeren Server, auf dem ich Sekunden später stehe.
3. Im Chat steht „Gib das deinem Coding-Agent“ mit einem Knopf, der einen Prompt mit Einmal-Code kopiert (`copy_to_clipboard`).
4. Mein Agent installiert damit das CLI, meldet sich an (`mk login --code …`), legt das Projekt an und baut, was ich ihm sage.
5. Ich bleibe auf dem Server stehen, und das Spiel entsteht bei jedem Speichern um mich herum.
6. `/invite` holt Freunde dazu. Ein öffentliches Spiel erscheint im Browser des Hubs.

Der Einmal-Code entsteht im Spiel bei mir, und ich gebe ihn selbst meinem Agenten. So kann mir niemand eine fremde Anmeldung unterschieben.

**Story 2: Entwickler zuerst, lokal.** CLI installieren, dann `mk init`, `mk server` und `mk dev .`, und ich spiele auf `localhost`. `mk login` bestätige ich per Join. Danach hat mein lokaler Dev-Server eine öffentliche Adresse ohne offenen Port, und Freunde joinen meinem Laptop.

**Story 3: Von lokal nach Production.**
1. Der Skill zeigt meinem Agenten den Weg zu einem eigenen Server mit Akua: Trial-Server, eigener Linux-Server oder eigener Cluster.
2. Startpunkt ist ein Akua-Paket im Skill, das der Agent wie den Spielcode anpasst.
3. Der Server tritt per Token meinem Netzwerk bei, mit Labels wie `game=parkour`.
4. `mk deploy` auf dem Stack, dessen Deployment das Netzwerk `mein-netz` und den Selektor `game=parkour` nennt, bringt genau die Version dorthin, die ich lokal gespielt habe.

**Story 4: Das Netzwerk wächst.** Lobby, Arenen, `/lobby` und das Zurückfallen nach einem Kick sind ein Network-Bundle. Server finden sich per Selektor. Ein schlafender Match-Server wird beim Join geweckt, der Spieler wartet so lange.

**Story 5: Gehostete Agents, später.** OpenCode über Akua, mit angemeldetem CLI und der Plattform-API. Story 1 geht dann ohne eigenen Rechner.

**Was es dafür braucht und noch nicht gibt:**
- **Konten:** Login per Minecraft-Join, Kontenspeicher in Better Auth auf Workers.
- **Production:** Relay und Registry.
- **Verteilung:** Pakete ohne npm und `mk` außerhalb des Monorepos.
- **Revisionen über die Registry:** Sie sind zugleich `mk dev` gegen einen entfernten Server und `mk deploy`, ein Mechanismus für zwei Features.
- **Runtime für Production:** Server, die per Token beitreten, und das Akua-Paket mit der Runtime.
- **Hub:** `/create` und der Server-Pool.
- **Wartesaal:** `Route.Hold`.

## Was schon da ist und wie wir es beweisen

**Vorhanden:** Moxy/Gate, Java-Connector, Hub/Browser, Bedrock-Baseline, Craftless und der Akua-Paket-/Hosting-Pfad. Die Referenzstände der früheren Integrations-Checkouts waren Gate `75dd6b5` (`v0.83.4`), Geyserite `c29924e` und Connect Java `35e70a2` (`0.16.0`). Der separate Prototyp unter `tools/java-protocol-codegen/` nutzt Mojang-Download mit Größen-/SHA-1-Prüfung oder eine lokale JAR, Effect für CLI/HTTP/Dateisystem/Prozesse, ein mit Effect Schema validiertes Zwischenformat und einen Rust-Renderer. Für Java 26.2/776 und 26.3/777 wurden **256 bzw. 260 Paket-IDs** und **131 geänderte bestehende IDs** gefunden. Vier Payload-Codecs wurden bytegenau gegen Mojang geprüft, Multi-Version-Rust wurde kompiliert. Komplexe Registry- und bedingte Layouts bleiben offen. [PrismarineJS](https://github.com/PrismarineJS/minecraft-data/blob/master/doc/protocol.md) ist eine Referenz: Der JAR-Extractor liefert Teile, die gepflegten Layouts speisen ProtoDef. `effect/Codegen` kann bei Textausgabe helfen; es ist kein Minecraft-Rust-Codec-Generator.

1. **Technischer Beweis:** Bestehendes Moxy, ein Paper-Adapter, ein Schild/Portal oder Join-Hook, zwei Testnetzwerke und ein Effect-Worker. Craftless joint, löst das Event aus und prüft das Ziel. Netzwerk A ändert Ziel oder Begrüßung aus dem Chat; Netzwerk B bleibt gleich. Der gleiche Client bleibt während der Änderung online. Rollback und Worker-Timeout mit normalem Join prüfen.
2. **Produktdemo:** Eine lokale Solo-Runde als Game unter `examples/` prüft den ersten vollständigen Spielfluss: Hotbar-Tools und Kistenmenü für Einstellungen und Start, Countdown, Loot, Zombiewellen und Sieg. Alle Regeln und Menüeinträge liegen als Effect-Code vor und rufen die Paper-API direkt auf. Der lokale Hot-Reload-Test zeigt vor und nach einer reinen TypeScript-Änderung zwei verschiedene Menüs auf derselben Minecraft-Verbindung. Darauf aufbauend: Aus dem Hub ein privates Match erstellen und mit einem Freund spielen, Änderungen zum vereinbarten Zeitpunkt anwenden und einen mitgebrachten Testserver anschließen. Den Ablauf mit Craftless wiederholbar prüfen und einen Server mit und einen ohne optionale Mod-Fähigkeit in den Test aufnehmen.
3. **Plattformdemo:** Ein Spiel mit eigenem Agenten gegen den lokalen Server entwickeln, einen Freund über den privaten Connect-Test-Endpoint einladen und die getestete Revision aus demselben Projekt als öffentliches Spiel bereitstellen. Eine zweite Gruppe findet es per Chat im Minekube Browser, joint und baut eine eigene Version einer freigegebenen Vorlage.
4. **Betriebsbeweis:** Eine lokale Welt, einen Remote-Hub und einen Kubernetes-Match-Pool im selben Netzwerk betreiben. Der Agent muss die drei Zieltypen im Workspace unterscheiden. Eine zweite Gruppe soll Kapazität auslösen; anschließend soll die Plattform leere Instanzen abbauen, ohne aktive Matches oder die lokale Welt anzufassen. Authentifizierung, Mandantengrenzen, Reconnects und abgesicherte Aktionen unter Last prüfen. Stock-Java und aktuelles Bedrock getrennt verifizieren und reale Hostkosten messen. Erst danach entscheiden, ob Bundle-Runner, Geyserite, ein Rust-Datenpfad oder ein weiterer Ingress-Anbieter den größten Nutzen bringt.

**Woran wir Erfolg erkennen:** Zeit vom Wunsch bis zum ersten spielbaren privaten Match; Zeit von der Änderung bis zum mit Craftless beobachteten Ergebnis sowie von geprüfter Revision bis zum ersten Event mit neuer Logik; Join-Erfolg und Zeit zum Spiel; Anteil der Spiele, zu denen Freunde eingeladen werden; Anteil der gefundenen Spiele, aus denen eine eigene Variante entsteht; Wiederkehr von Creatorn und Spielern; Ressourcen pro aktivem Tunnel, Match, Spieler und Bot. Die Kernfrage ist, ob jemand ohne Minecraft-Serverwissen aus einer Spielidee ein Erlebnis für Freunde macht und es beim Spielen selbst weiterentwickelt.

**Offene Entscheidungen:** Name und Open-Source-Grenze; minimaler Satz an Spielereignissen und Aktionen; Kompatibilitäts- und Lizenzmodell für kopierbare Vorlagen; Preis und Nutzerfreigabe für Hosting/Agent; welche lokalen Regeln als Daten reichen; tatsächlich benötigte lokale Sandbox; Revisionsverteilung und Zustandsmigration; reale Join-, RAM- und Latenzbudgets; Moderation und Sichtbarkeit des Katalogs.

*Grundlage: der exportierte OpenCode-Verlauf von der Connect-/Iroh-Recherche über Proxy-Experimente bis zur Games-Diskussion, der frühere Games-Doku-Entwurf zu Akua/Packages und die Discovery-/Remix-Idee.*
