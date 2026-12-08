# Wie wir Minekube bauen

*Festgehalten am 6. Dezember.* Was hinter den einzelnen Entscheidungen steht, an einer Stelle. Neue Entscheidungen prüfen wir hieran; die Website erzählt es nach außen ([apps/platform/website](../apps/platform/website)), `AGENTS.md` macht daraus Regeln für den Code.

Minekube ist **die Cloudflare für Minecraft**. Schon die erste Website von Minekube Connect hat das gesagt; mit Connect, Games und Minekube Cloud stimmt es jetzt für den ganzen Stack. Wir ändern, wie Entwickler Minecraft-Netzwerke bauen: Server sind Hosts für Spiele, Netzwerke sind Code, und der Weg von der Idee zum Spiel, das Spieler joinen, ist so kurz wie ein Speichern.

## Nimm, so viel du willst, bring mit, was du willst

Man muss nichts mitbringen, aber man kann alles mitbringen. Die Plattform, so wie wir sie betreiben, ist sofort nutzbar: Server dazunehmen, eigene Spiele entwickeln, Networks, Relays, API und Hub von uns. Auf jeder Ebene kann man stattdessen sein Eigenes nehmen, je nachdem, wie viel Kontrolle, Anpassung oder Bequemlichkeit ein Projekt will:

| Ebene | Von Minekube | Selbst |
|---|---|---|
| Spieler und Auffindbarkeit | Das Minekube-Network mit Hub, Freunden und Login | Ein eigenes Network mit eigenem Einstieg |
| Server | Minekube Cloud (auf Akua, auf unserer Hardware) | Eigene Server, zu Hause, beim Hoster, im eigenen Cluster (Akua auf eigener Hardware) |
| Spiel- und Proxy-Code | Fertige Bundles und Beispiele | Eigene Bundles mit den SDKs |
| Backends | Unsere Dienste (Freunde, Partys, Matchmaking) | Ein eigenes Workers-Projekt im eigenen Cloudflare-Konto |
| Erreichbarkeit | Unsere Relays an vielen Orten | Ein eigenes Relay |
| Plattform | Die Minekube API | Der ganze Stack als Fork, selbst deployt |

Die Ebenen sind unabhängig: Wer eigene Server und eigene Backends nutzt, kann trotzdem unsere Relays und unseren Hub nehmen. Wir hoffen, dass die meisten sich integrieren statt den Stack selbst aufzusetzen, und dass das Minekube-Network so das größte Network mit den meisten Spielern wird; jedes Network, das sich anschließt, bringt Spieler zu allen anderen. Die Möglichkeit, alles selbst zu betreiben, ist aber echt und kein Versprechen auf dem Papier, und genau sie macht das Mitmachen leicht: Niemand ist eingesperrt.

## Das Minekube Universe: ein Gemeingut

*Arbeitstitel „Universe“, entschieden am 6. Dezember.* Über allen Networks liegt eine gemeinsame Schicht: eine Identität für Spieler, Freunde und Partys über Networks hinweg, Auffindbarkeit und der Hub. Sie heißt bewusst nicht „Minekube Network“, weil ein Network bei uns Name, Grenze und Zuordnung in der Registry ist. Das Universe ist ein Gemeingut: Jedes Network, das mitmacht, macht es für alle größer, und alle verbessern es zusammen.

- **Eine bewusste Wahl, weder still an noch versteckt aus.** `mk network create` fragt einmal und sagt in einem Satz, was es bringt; in der Konfiguration und im Dashboard ist es ein Schalter. Niemand ist dabei, ohne sich entschieden zu haben, und Austreten geht jederzeit ohne Nachteil.
- **Kein Spieler verlässt ein Network ohne den Code des Networks.** Freunde, Partys und „nachjoinen“ sind Effect-Komponenten, die der Betreiber selbst in seine Lobby einbaut und anpasst (`@minekube/universe`); ob und wie ein Network Spieler zu anderen schickt, entscheidet es selbst.
- **Es geht in beide Richtungen, und das ist sichtbar.** Wer mitmacht, bekommt über Auffindbarkeit und Freunde auch Spieler; der Betreiber sieht, wie viele über das Universe kamen und gingen.
- **Keine Werbung, kein Verkauf von Daten.** Nur was der Betreiber freigibt, verlässt sein Network.
- **Offen und ersetzbar.** Das Universe ist Bundle plus Worker, wie in [backends.md](backends.md). Wer nicht mitmachen will, betreibt dieselbe Software für sein eigenes Network.
- **Wir verdienen an Minekube Cloud, nicht an den Spielern anderer.** Das Universe soll jedes Network größer machen, nie uns auf Kosten eines Networks.

## Grundsätze

1. **Primitive statt Vorgaben.** Wir garantieren, was allein schwer ist und worauf sich alle verlassen müssen: Erreichbarkeit, Identität, die Grenze eines Networks, geprüfte Fakten. Die Regeln schreibt jedes Network selbst, in Code. Wo wir eine Vorgabe eingebaut haben (wie das Entry-Label), wird sie ein Standardwert, den man ersetzen kann.
2. **Die echte API, pro Plattform.** Paper-Code spricht Paper, Velocity-Code Velocity, ein Client den Minecraft-Client, mit Typen aus ihren JARs. Ein Paket pro Plattform, kein gemeinsamer Nenner darüber. Was Menschen und Agenten über eine Plattform wissen, gilt bei uns unverändert. Portabel werden Spiele durch plattformfreie Regeln (`logic`-Komponenten, Schemas, Commands als Nachrichten); eine portable Schicht kann später als Opt-in obendrauf kommen, nie anstelle der echten API.
3. **Alles ist Code, mit Effect.** Spiele, Proxies, Routing und Backends sind Effect-TypeScript: versioniert, getestet, reviewbar, mit typisierten Fehlern und Ressourcen, die beim Tausch sauber freigegeben werden. Keine Panels voller Schalter, keine handgeschriebenen Plugins pro Feature.
4. **Eine Fähigkeit, drei Wege.** Jede Fähigkeit ist zuerst eine HTTP-API; das `mk`-CLI ruft nur diese API auf; was zu einem Projekt gehört, deklariert sein Alchemy-Stack (`alchemy.run.ts`); Stack und Code teilen ein Modell, die Requests der API, und der Stack ist nur ihr deklarativer Besitzer, nie eine zweite Abstraktion. Agenten, Skripte und Menschen können damit dasselbe.
5. **Lokal funktioniert wie entfernt.** Minekube API, Relay und Server laufen auf dem eigenen Rechner mit demselben Code und derselben API wie bei Minekube. Lokal ist Standard, die Cloud ist ein Opt-in per URL.
6. **Die kürzeste Feedback-Schleife.** Speichern tauscht das Spiel, während Spieler verbunden bleiben. Bots joinen und spielen, Aufnahmen halten jede Regel fest, Replays prüfen sie, die Devtools zeigen jede Nachricht. Zahlen dazu messen wir und zeigen sie auf der Performance-Seite.
7. **Agenten sind Entwickler.** Ein Coding-Agent soll ein Spiel schreiben, mit echten Clients testen, Fehler in Aufnahmen finden und so lange iterieren, bis es funktioniert. Dafür sind die echten Typen, die Tests, die Aufnahmen, die Devtools und die Skills da.
8. **Dein Backend gehört dir.** Code außerhalb der Server (Matchmaking, Freunde, Shops) ist ein normales Cloudflare-Workers-Projekt im eigenen Konto. Wir liefern die Primitive, damit es sicher mit Servern und Networks spricht, und Beispiele zum Kopieren ([backends.md](backends.md)), kein abgeschlossenes Backend.
9. **Wir bauen auf derselben Basis wie alle.** Hub, Freunde, Login, Routing: unsere Features sind Bundles und Worker auf denselben öffentlichen SDKs. Fehlt uns etwas, ist es eine Lücke der Plattform und wird für alle geschlossen.
10. **Ein kleiner, stabiler Kern beim Betreiber.** Auf fremden Servern laufen nur Connector und Runtime. Was wir selbst ausrollen, läuft auf Cloudflare oder unseren Endpunkten, nicht im Prozess des Betreibers.
11. **Offen, selbst hostbar, forkbar.** Der Code ist MIT. Domains, die Minekube API, Relays und Konten sind Konfiguration mit unseren Werten als Standard. Wer will, betreibt sein eigenes Relay oder den ganzen Stack.
12. **Drei Produkte, die zusammen funktionieren, und jedes allein.** Connect macht Server erreichbar und fasst sie zu Networks, Games führt Code auf ihnen aus, Minekube Cloud betreibt die Server auf Akua, auf eigener Hardware oder unserer. Nichts setzt die anderen voraus.
13. **Server sind Hosts, Networks sind Daten.** Ein Server sagt mit Labels, was er ist, und bekommt per Selektor, was er ausführen soll, auch mehrere Spiele. Ein Network ist Name, Grenze und Zuordnung in der Registry, kein Programm und kein Proxy.
14. **Global von Anfang an.** Relays an vielen Orten, Minekube API und Routing auf Cloudflare: Ein Network für zehn Freunde und eines für hunderttausend Spieler nutzen dieselben Wege.
