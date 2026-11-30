# Message protocol

The rules every part of BEACON follows when it talks over MQTT. The real firmware, both simulators and the backend all send and expect exactly what is written here. This is the single source of truth for messages (midterm report §7.7, Table 7.6).

**Rule:** change this file first, then change the firmware, the simulator and the backend to match.

## Quick terms

- **Topic**: the address a message is sent to, like `beacon/st07/alert`.
- **QoS 0**: sent once, no confirmation. Used where losing one message is harmless.
- **QoS 1**: delivered at least once; the broker retries until the receiver confirms. Used for anything that matters.
- **Retained**: the broker keeps the last message on the topic and hands it to anyone who subscribes later.
- **Last will**: a message a station leaves with the broker when it connects. If the station disappears without saying goodbye, the broker publishes it for the station.

## Incident rules (version 1.1, 2026-11-30)

1. **One open incident per station.** Anything a station sends while it has an open incident (more button presses, a sound flag, a tamper event) is added to that incident's timeline. It never opens a second incident. Two different stations are always two different incidents.
2. **Every press counts.** Each press is recorded, and the incident shows the total ("pressed 4×").
3. **Escalate, don't duplicate.** A sound or tamper incident becomes an alert when someone presses the button.
4. **Stages.** `New` → `Acknowledged` → `Responding` → `Wrapping up` → `Closed`. Only a dispatcher moves an incident forward.
5. **A press after a close** opens a new incident **linked** to the one just closed (within 10 minutes). The dispatcher can merge it into the old one with one click. Linking never delays the alert.
6. **The backend is the source of truth.** It publishes each station's current incident on the retained `state` topic, so a station that reboots or reconnects picks up exactly where it left off.
7. **Truthful status.** The station only says a person has the alert after a dispatcher acknowledges it, and only says help is on the way after the dispatcher marks the incident `Responding`.

## Topics

Every topic starts with `beacon/{station_id}/`.

| Topic | Direction | QoS | Payload |
|---|---|---|---|
| `alert` | station → backend | 1 | `{"v":1,"id":"st07-000123","station":"st07","ts":"…","trigger":"button","presses":1,"lat":28.6024,"lon":-81.2001,"loc_src":"surveyed","soc":86,"batt_v":13.28,"temp_c":31.5,"rssi_dbm":-87,"fw":"0.3.1"}` |
| `event/tamper`, `event/acoustic` | station → backend | 1 | same fields as `alert`, plus the sensor data |
| `health` | station → backend | 0 | `soc`, `batt_v`, `solar_w`, `temp_c`, `rssi_dbm`, `uptime_s`, `fw` |
| `status` (retained) | station → broker | 1 | plain text `online` / `idle`; last will `offline` |
| `reply` | station → backend | 1 | `{"incident":"inc-00001","text":"I'm OK"}`; answering a question adds `"answers":"inc-00001-m3"` |
| `seen` | station → backend | 1 | `{"incident":"inc-00001","msgs":["inc-00001-m3"]}`: these dispatcher messages are on the screen now |
| `ack` | backend → station | 1 | `{"incident":"inc-00001","alert":"st07-000123"}`: **the backend has recorded this alert** (a receipt, not a person). The station stops resending that alert id |
| `state` (retained) | backend → station | 1 | the station's current incident, below |
| `cmd` | backend → station | 1 | `{"type":"text","incident":"…","msg":"inc-00001-m2","from":"Jordan","text":"…"}`, `{"type":"question", …same…, "options":["Yes","No"]}`, `{"type":"close","incident":"…"}`, `{"type":"ping"}` |

### `state` payload

```json
{
  "v": 1,
  "incident": "inc-00001",
  "stage": "Acknowledged",
  "since": "2026-11-30T19:41:03Z",
  "presses": 3,
  "dispatcher": "Jordan",
  "viewer": "Jordan",
  "viewing": true,
  "typing": false,
  "dispatchersOnline": 1,
  "readUpTo": "2026-11-30T19:42:10Z"
}
```

- `stage` is `null` when the station has no incident, and `"Closed"` right after one closes.
- `dispatcher` is the name of the dispatcher who acknowledged it (`null` before that).
- `viewer` is the name of a dispatcher who has it on screen right now (`null` if nobody).
- `viewing` / `typing` are true only while a dispatcher really has the incident open / is typing to the station.
- `dispatchersOnline` is the number of consoles connected. `0` means nobody is watching; the station shows the 911 fallback.
- `readUpTo`: every caller reply at or before this time has been read on a console.

## Rules for every station

- **Client id:** `station-{id}`, with clean session **off**, so commands queued while the station is idle are delivered when it reconnects.
- **Only one connection per station id.** A second connection with the same id knocks the first off the broker. The backend warns the console when it sees this.
- **On connect:** set the last will (`status` = `offline`, retained), publish `status` = `online` (retained), subscribe to `ack`, `cmd` and `state`. The retained `state` message arrives at once and restores any open incident.
- **Alerts:** give each alert a unique `id` and resend it every 5 s until an `ack` with that id arrives (Table 7.3). Presses made while an alert is still unacknowledged raise its `presses` count; presses after the `ack` send a new alert id. The backend adds them to the open incident either way.
- **Messages:** show every `text` and `question` on the screen and publish `seen` with its `msg` id. A question shows one large button per option; tapping one publishes a `reply` with `answers`.
- **Going idle:** publish `status` = `idle` (retained) before disconnecting, so the backend knows the station is asleep rather than lost. A station with an open incident stays connected.

## Connecting the real ESP32

Point the firmware at the backend's broker on port 1883 (Wi-Fi first, then LTE through the modem) and publish the same JSON to the same topics. To reach a laptop from the LTE modem, the broker needs a public address, for example a small cloud server running Mosquitto with `config/mosquitto.conf`, then `MQTT_URL=mqtt://<host>:1883 npm start`.

Before deployment the broker moves to port 8883 with TLS and one certificate per station. See `docs/security.md`.
