# B.E.A.C.O.N.

**Battery-Backed Emergency Alert, Call & Observation Network** — a solar-powered, cellular-connected campus safety call station. UCF Senior Design, Group 23 (EEL 4914, Fall 2026).

A person presses the button on a station. The alert travels over LTE to the backend, which opens an incident and shows it on the dispatcher's screen. The dispatcher acknowledges, talks to the caller, and closes the incident. The design is described in full in the midterm report.

## How the pieces connect

```
station  ──►  broker  ──►  backend  ──►  frontend_console
(call box)    (MQTT)       (the brain)   (dispatcher's screen)
```

Stations and the backend never talk directly. They send messages through the MQTT broker using the topics in [`docs/protocol.md`](docs/protocol.md). The backend and the dispatcher's screen talk over a WebSocket.

## Folder guide

| Folder | What lives here | Report |
|---|---|---|
| `config/` | Settings every part reads: station list, broker settings, encryption keys | §7.7, §8.5 |
| `station/simulator/` | A call box made of software, for demos and testing. Sends exactly what the firmware will send | §7.7 |
| `station/firmware/` | The real ESP32-S3 code (ESP-IDF + FreeRTOS) | §7.2–7.11 |
| `hardware/` | PCB design files (main board, power board) and the enclosure CAD | Ch. 6 |
| `backend/` | Receives station messages, runs each incident, feeds the dispatcher's screen | §7.12 |
| `frontend_console/` | The dispatcher's screen ("dispatch console" in the report) | §7.13 |
| `tests/` | Programs that run BEACON by themselves and check the results | Ch. 10 |
| `deploy/` | Running BEACON on a real server instead of a laptop | §7.14 |
| `docs/` | Message rules (`protocol.md`) and the encryption plan (`security.md`) | §7.7, §8.5 |

### Station: simulator vs. firmware

- **firmware/** is the code that runs on the real ESP32-S3 inside the call box.
- **simulator/** is a call box made of software. It sends exactly the same messages as the firmware, so the backend cannot tell them apart.
- Use the simulator to build and test the backend and the dispatcher's screen without hardware, to run many stations at once for scale testing, and as a backup during demos. Use the firmware for the real station.
- **Rule:** if a message changes, update `docs/protocol.md` first, then both the firmware and the simulator.

## Run the demo

Needs Node.js 18 or newer. No hardware needed. The browser station is the demo station: it looks and behaves like the real 10.1" screen and button.

```bash
npm install
npm run reset             # start clean (clears old incidents)
npm start                 # backend + built-in broker + dispatcher's screen
```

**One laptop:** open http://localhost:3000 (dispatcher) and http://localhost:3000/station?id=st07 (station) side by side. Type your name in the **Dispatcher** box at the top of the console; the caller sees it.

**Two laptops (the demo plan):** run `npm start` on the dispatch laptop and find its address (`ipconfig getifaddr en0` on a Mac). On the station laptop, open `http://<that address>:3000/station?id=st07`. Both laptops must be on the same network. Campus Wi-Fi often blocks laptops from reaching each other, so use a phone hotspot or a small travel router. Allow Node through the Mac firewall when asked.

The console needs internet for the map tiles and, on first start, the landmark lookup; without it, alerts and messages still work and the location shows as coordinates. Click the console page once so the browser allows sound.

### A full run

1. On the station, click **Someone walks up**, then the red button. The station says *"Your alert reached UCF dispatch"*; the console beeps.
2. Press the red button again. It stays **one incident**; the console shows *pressed 2×* and asks you to answer the caller.
3. **Acknowledge** (Space). The station says *"Jordan from UCF dispatch has your alert"* and *"Jordan is viewing your alert"*.
4. Click a **quick question**. The station shows big Yes / No buttons; the answer appears under the question in the console. Messages show *Seen ✓* when they reach the station screen, and the caller sees *Read by Jordan ✓*.
5. **Mark responding**, then **Mark wrapping up**, then **Close**. The station follows each stage.
6. Press the red button within 10 minutes of the close: a new incident appears, **linked** to the old one, with **Same person: merge** or **Different emergency**.
7. Reload the station page mid-incident (a reboot): it picks up the same incident and its recent messages.

`npm run reset` clears everything between runs (it works whether or not the server is running).

> **Run each station id only once.** Two copies of `st07` (for example the terminal station and a browser tab) knock each other off the broker every few seconds. The console shows a warning naming the station when this happens.

### Terminal station (quick tests)

```bash
npm run station           # st07;  npm run station2 for st03
```

Keys: `a` press the button (again = another press on the same incident) · `1`–`4` answer the dispatcher's question · `t` tamper · `s` sound flag · `o` "I'm OK" · `m` "I need medical help" · `i` go idle · `w` wake · `x` crash (tests the last-will message) · `q` quit.

- Hands-free alert for screen recordings: `npm run station -- --auto`.
- Stations and their map positions: `config/stations.json`.
- Health reports default to every 30 s so the missed-report fault shows quickly. Change with `HEALTH_INTERVAL_S=60 npm start` (the real station reports every 4 h).
- Other settings: `LINK_WINDOW_S` (how long after a close a press is linked, default 600) and `FALLBACK_S` (seconds without an acknowledgment before the station also suggests 911, default 45).

## What already works

| Behavior | Report |
|---|---|
| **One open incident per station**: repeat presses, sounds and tamper events join it; every press is counted; a second station is always a separate incident | protocol rules 1–3 |
| Stages New → Acknowledged → Responding → Wrapping up → Closed, moved only by the dispatcher | protocol rule 4 |
| A press soon after a close opens a **linked** incident with one-click **merge** | protocol rule 5 |
| Retained `state` topic: a rebooted or reconnected station picks up its incident and recent messages | protocol rule 6 |
| Station words follow the real stage, dispatcher name, "viewing"/"typing"; 911 fallback when nobody acknowledges | protocol rule 7 |
| Quick Yes/No questions; read receipts both ways (`seen`, `readUpTo`) | protocol |
| Full timeline of every incident; battery in each incident with a low-battery note | §7.12 |
| Incidents that arrive with no console open are flagged and logged for escalation | §8 |
| Station resends the alert every 5 s until the backend's receipt (`ack`); a resend never makes a second incident | Table 7.3 |
| Persistent sessions: a command sent to an idle station is held by the broker and delivered when it reconnects; the backend logs where the wake-up SMS would go | §7.7.3 |
| Retained `status` topic: `online`, `idle` before a normal disconnect, last-will `offline` on a crash | Table 7.6 |
| Fault after two missed health reports | §7.12 |
| Caller replies ("I'm OK", "I need medical help") shown in the conversation | §2.3.1 |
| Vector map (MapLibre) with a dark style, 3D buildings, road and place labels; opens framed on the stations in `config/stations.json` | §7.13 |
| Incident location in words: nearest landmark, road, nearest AED and police, looked up from OpenStreetMap and cached weekly | §7.13 |

## Known bugs

- **Online/offline flapping** when two copies of the same station id run at once. This is the broker doing its job; the backend now warns on the console, naming the station.

## Not built yet

- TLS on port 8883 with one client certificate per station and per-station topic permissions — see `docs/security.md` (§8.5)
- PostgreSQL in place of the JSON file in `backend/data/` — see `backend/db/`
- HTTPS upload endpoint for photos and push-to-talk clips; transcription in Senior Design II
- The real wake-up SMS through the 1NCE API
- Dispatcher logins and roles (SD2); more than one dispatcher at once works, but there is no claiming yet
- Master and per-incident reports (the timeline is recorded; the report pages come next)
- Scripted demo scenarios
- Self-hosted map tiles: the console uses the free OpenFreeMap vector tiles for the demo (§8.6); `TILES` and `GLYPHS` at the top of `frontend_console/map_style.js` switch to a self-hosted file
- Landmark lookups use the public Overpass API once a week per station area (cached in `backend/data/landmarks.json`); a deployment would run its own
