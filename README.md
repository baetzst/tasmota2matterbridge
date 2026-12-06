# tasmota2matterbridge

ioBroker-Skript, das Tasmota-Geräte (Relais, Steckdosen, Lampen) über das Plugin [`matterbridge-mqtt`](https://github.com/Luligu/matterbridge-mqtt) als Matter-Geräte bereitstellt, zum Beispiel für Apple Home, Google Home, Alexa oder SmartThings.

Das Skript liest die Geräte aus dem ioBroker-Adapter `sonoff.x` und legt sie in Matterbridge an.

## Funktionen

- Findet alle Tasmota-Geräte im Adapter `sonoff.x` automatisch (über den Datenpunkt `INFO.Mac` und die GPIO-Konfiguration).
- Geräte mit mehreren Relais werden zu einzelnen Matter-Geräten (`Name 1`, `Name 2`, …), weil `matterbridge-mqtt` noch keine zusammengesetzten Geräte kann.
- Erkennt Lampen automatisch am Namen (Schlüsselwörter wie `licht`, `beleuchtung`, `lampe`). Alles andere wird als Steckdose angelegt.
- Schalten in beide Richtungen, auch wenn ein Gerät direkt an Tasmota oder in ioBroker geschaltet wird.
- Erreichbarkeit (`alive`) wird an Matter weitergegeben.
- Erkennt den Neustart von Matterbridge und legt die Geräte danach selbst wieder an.

## Voraussetzungen

- ioBroker mit Adapter `sonoff.x` **ab Version 4.0.0**. Erst ab dieser Version legt der Adapter die MAC-Adresse als Datenpunkt `INFO.Mac` ab (zusammen mit weiteren Netzwerk- und Firmware-Infos). Das Skript erkennt die Geräte darüber und bildet aus der MAC die Geräte-ID, ohne den Datenpunkt findet es kein Gerät.
- ioBroker-MQTT-Adapter, der mit dem Broker von `matterbridge-mqtt` verbunden ist (Client-Instanz, `mqtt.x`)
- Matterbridge **3.11.0 oder neuer** mit dem Plugin `matterbridge-mqtt` (Node.js 22.13, 24 oder 26)
- Empfohlen: ein ioBroker-MQTT-Server als Broker (für die Neustart-Erkennung, siehe unten)

## Einrichtung

1. **Plugin installieren.** Im Matterbridge-Frontend `matterbridge-mqtt` installieren und hinzufügen.
2. **Plugin konfigurieren:**
   - `host` und `port` des Brokers
   - `topic`: `matterbridge` (einstufig, ohne `/`)
   - `clientId`: ein fester Name, z. B. `matterbridge-mqtt`
   - `protocolVersion`: `4`, falls der Broker kein MQTT 5 kann (z. B. der ioBroker-MQTT-Server)
3. **MQTT-Adapter einstellen.** Bei der MQTT-Client-Instanz unter „Subscribe patterns“ eintragen:
   ```
   matterbridge/+/write/root
   ```
   Darüber kommen die Schaltbefehle aus Matter zurück. `matterbridge/#` ist nicht nötig und legt unnötig viele States an.
4. **Skript anlegen.** Die Datei `tasmota-matterbridge-mqtt.js` in ioBroker (JavaScript-Adapter) als neues Skript einfügen und oben die `CONFIG` anpassen (mindestens `sonoffAdapter` und `mqttAdapter`).
5. **Skript starten.** Nach einigen Sekunden erscheinen die Geräte in Matterbridge und können von dort in die Smart-Home-App übernommen werden.

## Konfiguration

Alle Einstellungen stehen im Block `CONFIG` am Anfang des Skripts.

| Option | Standard | Bedeutung |
| --- | --- | --- |
| `sonoffAdapter` | `sonoff.0` | Instanz des Sonoff-Adapters |
| `mqttAdapter` | `mqtt.1` | MQTT-Client-Instanz. Gesendet wird per `sendTo`, es wird nicht auf Datenpunkte dieser Instanz geschrieben. Gelesen werden nur ihre Datenpunkte `<instanz>.matterbridge.<id>.write.root` mit den Schaltbefehlen |
| `baseTopic` | `matterbridge` | Muss zur Plugin-Einstellung `topic` passen, einstufig |
| `defaultDeviceType` | `OnOffPlugInUnit` | Typ für alle Geräte ohne Treffer bei der Lampenerkennung (Steckdose) |
| `lightKeywords` | `licht`, `beleuchtung`, `lampe`, `leuchte`, `light`, `lamp` | Steht eines davon im Gerätenamen (Groß-/Kleinschreibung egal), wird das Gerät als Lampe angelegt |
| `lightDeviceType` | `OnOffLight` | Typ für erkannte Lampen |
| `deviceTypes` | `{}` | Feste Zuordnung pro Gerät oder Relais, hat Vorrang vor der Erkennung, z. B. `{ 'Mueckenstecker': 'OnOffPlugInUnit', 'Dual_1': 'OnOffLight' }` |
| `brokerAdapter` | `mqtt.0` | ioBroker-MQTT-**Server**, dessen State `info.connection` die verbundenen Clients auflistet |
| `pluginClientId` | `matterbridge-mqtt` | Muss zur Plugin-Einstellung `clientId` passen. Leer lassen schaltet die Neustart-Erkennung aus |
| `republishMinutes` | `5` | Alles zusätzlich alle N Minuten neu senden (`0` = aus) |
| `publishDelayMs` | `150` | Pause zwischen den MQTT-Nachrichten |
| `removeAll` | `false` | Einmalig auf `true`: entfernt alle vom Skript angelegten Geräte (danach wieder auf `false`) |
| `debug` | `false` | Ausführliche Logs, jede gesendete Nachricht und jeder Durchlauf |

Als Schlüssel in `deviceTypes` dient der Name des Geräts im ioBroker-Objektbaum (`sonoff.0.<Name>`). Bei Geräten mit mehreren Relais hängst du die Nummer an (`Dual_1`, `Dual_2`).

### Gerätetypen

Das Skript sendet `OnOffPlugInUnit` (Steckdose) oder `OnOffLight` (Lampe). Beide funktionieren nach Angaben aus der Community mit Apple Home, Google Home, Alexa und SmartThings. Den Typ `MountedOnOffControl` solltest du vermeiden, er wird laut Matterbridge von Apple nicht unterstützt.

## So funktioniert es

Das Plugin legt Geräte über drei Nachrichten an, die pro Gerät unter `matterbridge/<id>/<config|subscribe|state>/root` gesendet werden:

1. `config`: Gerätetyp, Name und Seriennummer. Daraus entsteht das Matter-Gerät.
2. `subscribe`: Das Gerät möchte Änderungen von Matter erhalten (`OnOff.onOff`).
3. `state`: aktueller Schaltzustand und Erreichbarkeit.

Die drei Nachrichten werden per `sendTo` (`sendMessage2Client`) über die MQTT-Client-Instanz gesendet, es wird dabei nichts auf Datenpunkte der Instanz geschrieben. Schaltbefehle kommen auf `matterbridge/<id>/write/root` zurück. Die Client-Instanz legt dafür den Datenpunkt `<instanz>.matterbridge.<id>.write.root` an, auf den das Skript reagiert und den Befehl auf das Relais im Sonoff-Adapter schreibt. Rückmeldungen, die nur den eigenen Zustand wiedergeben, werden erkannt und ignoriert, damit nichts doppelt schaltet.

Das Skript sendet mit `sendTo` über die MQTT-Client-Instanz, und `sendTo` kann das Retain-Flag nicht zuverlässig setzen. Der Broker merkt sich die Nachrichten deshalb nicht, und das Plugin braucht nach einem Neustart von Matterbridge `config` und `subscribe` neu. Das Skript sendet darum alles:

- beim Start,
- sobald das Plugin neu mit dem Broker verbunden ist (Neustart-Erkennung über `info.connection` des MQTT-Servers),
- zusätzlich alle `republishMinutes` Minuten als Sicherheitsnetz.

Die Nachrichten gehen einzeln mit kurzer Pause raus. In Tests gingen sonst bei vielen Geräten auf einmal Nachrichten im ioBroker-MQTT-Server verloren.

## Hinweise

- **Namen:** Matter erlaubt für den Gerätenamen höchstens 32 Byte. Längere Namen werden gekürzt.
- **Log in Matterbridge:** Bei jedem erneuten Senden meldet Matterbridge für schon angelegte Geräte den Error `Device with name … is already registered`. Das ist harmlos.
- **Gerätetyp ändern:** Das Plugin ändert ein schon angelegtes Gerät nicht. Nach einem Typwechsel Matterbridge neu starten. Manche Smart-Home-Systeme merken sich den Typ, dann das Gerät dort entfernen und neu hinzufügen.
- **IDs und Namen:** Die Geräte-ID (`tasmota_<MAC>_<Relais>`) entsteht aus der MAC-Adresse und bleibt stabil. Der angezeigte Name ist der Gerätename aus dem Sonoff-Adapter. Matter verlangt eindeutige Namen: Gibt es einen Namen schon in Matterbridge, meldet das Plugin `already registered` und legt das Gerät nicht an.
- **Alte Schaltbefehle:** Der ioBroker-MQTT-Server kann den zuletzt gespeicherten Schaltbefehl beim Verbinden erneut ausliefern. Das Skript ignoriert Befehle, bis alle Geräte gesendet sind.

## Lizenz

MIT, siehe [LICENSE](LICENSE).
