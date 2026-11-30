// B.E.A.C.O.N. dispatch backend (Senior Design I sample)
//
// - Runs an MQTT broker for development (Aedes), or connects to Mosquitto if MQTT_URL is set
// - Turns station alerts and events into incidents, one open incident per station (docs/protocol.md)
// - Moves incidents through New -> Acknowledged -> Responding -> Wrapping up -> Closed
// - Keeps a timeline of everything that happens to an incident
// - Pushes every change to the dispatch consoles over a WebSocket
// - Publishes each station's current incident on its retained `state` topic, so a station that
//   reboots or reconnects picks up exactly where it left off
//
// Topics: beacon/{station_id}/{alert|event/...|health|status|reply|seen} in, {ack|state|cmd} out

const fs = require("fs");
const net = require("net");
const path = require("path");
const http = require("http");
const express = require("express");
const mqtt = require("mqtt");
const { WebSocketServer, createWebSocketStream } = require("ws");
const landmarks = require("./landmarks");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.PORT) || 3000;
const MQTT_URL = process.env.MQTT_URL || "";          // e.g. mqtt://localhost:1883 to use Mosquitto
const MQTT_PORT = Number(process.env.MQTT_PORT) || 1883;
// Real stations report every 4 h. The demo uses 30 s so the fault check is visible.
const HEALTH_MS = (Number(process.env.HEALTH_INTERVAL_S) || 30) * 1000;
// An idle station sleeps between reports, and the simulators stop reporting while idle,
// so an idle station is only faulted after two missed real-station reports (2 x 4 h).
const IDLE_HEALTH_MS = (Number(process.env.IDLE_HEALTH_INTERVAL_S) || 4 * 3600) * 1000;
// A press this soon after a close opens a new incident linked to the closed one (Option A).
const LINK_WINDOW_MS = (Number(process.env.LINK_WINDOW_S) || 600) * 1000;
// Seconds without a dispatcher's acknowledgment before the station suggests calling 911 too.
const FALLBACK_S = Number(process.env.FALLBACK_S) || 45;
const LOW_BATTERY = 20;
const DEMO = process.env.NODE_ENV !== "production";   // enables POST /api/demo/reset
const DATA_FILE = path.join(__dirname, "data", "incidents.json");

const STAGES = ["New", "Acknowledged", "Responding", "Wrapping up", "Closed"];
const STAGE_TEXT = { Responding: "Responding (help sent)", "Wrapping up": "Wrapping up (responders are with the caller)" };

const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);
const nowIso = () => new Date().toISOString();

// ---------- State ----------
const stations = new Map();
for (const s of JSON.parse(fs.readFileSync(path.join(ROOT, "config", "stations.json"), "utf8"))) {
  stations.set(s.id, { ...s, status: "unknown", fault: null, lastHealthAt: null, health: null });
}

// Older saved incidents (before version 1.1) are brought up to the current shape.
function normalize(i) {
  if (i.state === "Resolved") i.state = "Closed";
  i.timeline ||= [{ at: i.createdAt, type: "created", text: `${i.kind} received` }];
  i.triggers ||= {};
  i.pressByAlert ||= {};
  i.alertIds ||= i.alertId ? [i.alertId] : [];
  i.presses ??= i.kind === "alert" ? 1 : 0;
  i.messages ||= [];
  i.msgSeq ??= i.messages.length;
  return i;
}
let incidents = [];
try { incidents = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")).map(normalize); } catch { /* first run */ }
let seq = incidents.reduce((m, i) => Math.max(m, Number(i.id.slice(4)) || 0), 0);

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(incidents, null, 1));
  }, 200);
}

function station(id) {
  if (!stations.has(id)) stations.set(id, { id, name: id, lat: null, lon: null, status: "unknown", fault: null, lastHealthAt: null, health: null });
  return stations.get(id);
}
const stName = (id) => station(id).name;
const openIncident = (sid) => incidents.find((i) => i.station === sid && i.state !== "Closed");
const byId = (id) => incidents.find((i) => i.id === id);

// Append-only record of everything that happens to an incident (the per-incident report reads this).
function note(inc, type, text, extra = {}) {
  inc.timeline.push({ at: nowIso(), type, text, ...extra });
}

// ---------- Web server ----------
const app = express();
app.use(express.json());
app.use(express.static(path.join(ROOT, "frontend_console")));
app.use("/vendor/maplibre", express.static(path.join(ROOT, "node_modules", "maplibre-gl", "dist")));
app.use("/vendor/mqtt", express.static(path.join(ROOT, "node_modules", "mqtt", "dist")));
app.use("/station", express.static(path.join(ROOT, "station", "simulator"), { index: "screen.html" }));
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });       // dispatch consoles
const mqttWs = new WebSocketServer({ noServer: true });    // MQTT over WebSocket for the browser station screen
let aedes = null;
server.on("upgrade", (req, socket, head) => {
  const { pathname } = new URL(req.url, "http://localhost");
  if (pathname === "/ws") wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  else if (pathname === "/mqtt" && aedes) mqttWs.handleUpgrade(req, socket, head, (ws) => aedes.handle(createWebSocketStream(ws)));
  else socket.destroy();
});
// The browser station connects to the built-in broker at /mqtt. With Mosquitto, set MQTT_WS_URL
// (for example ws://localhost:9001 with a websockets listener in mosquitto.conf).
app.get("/api/config", (req, res) => res.json({ mqttWs: aedes ? "/mqtt" : (process.env.MQTT_WS_URL || null), healthMs: HEALTH_MS, fallbackS: FALLBACK_S }));

// ---------- Consoles: who is connected, what they are looking at ----------
// Each console says who is at it ("hello") and which incident it has on screen ("presence").
// That is what lets the station truthfully say "Jordan is viewing your alert" or "Jordan is typing".
const consoles = () => [...wss.clients].filter((c) => c.readyState === 1 && c.info);
function presence(incId) {
  const watching = consoles().filter((c) => c.info.visible && c.info.viewing === incId);
  return { viewing: watching.length > 0, typing: watching.some((c) => c.info.typingUntil > Date.now()), names: watching.map((c) => c.info.name) };
}

function broadcast(msg) {
  const data = JSON.stringify(msg);
  for (const c of wss.clients) if (c.readyState === 1) c.send(data);
}
const pushIncident = (i, extra = {}) => { save(); broadcast({ type: "incident", incident: i, ...extra }); };
const pushStation = (s) => broadcast({ type: "station", station: s });
const pushConsoles = () => broadcast({ type: "consoles", count: consoles().length, names: consoles().map((c) => c.info.name) });

wss.on("connection", (ws) => {
  ws.info = { name: "Dispatcher", viewing: null, visible: true, typingUntil: 0 };
  ws.send(JSON.stringify({ type: "snapshot", stations: [...stations.values()], incidents, healthMs: HEALTH_MS, consoles: consoles().length }));
  syncAllStations();                                       // a dispatcher is now watching
  pushConsoles();
  ws.on("message", (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const before = ws.info.viewing;
    if (m.type === "hello") ws.info.name = String(m.name || "Dispatcher").slice(0, 40);
    if (m.type === "presence") {
      ws.info.viewing = m.incident || null;
      ws.info.visible = m.visible !== false;
      if (m.typing) {
        ws.info.typingUntil = Date.now() + 4000;
        setTimeout(() => syncIncident(byId(ws.info.viewing)), 4100);   // clear "typing" when they stop
      }
      if (ws.info.visible && ws.info.viewing) markRead(byId(ws.info.viewing), ws.info.name);
    }
    syncIncident(byId(before));
    syncIncident(byId(ws.info.viewing));
    if (m.type === "hello") pushConsoles();
  });
  ws.on("close", () => { syncAllStations(); pushConsoles(); });
});

// ---------- MQTT ----------
let client;
function publish(stationId, sub, obj, opts = {}) {
  const st = station(stationId);
  if (st.status !== "online" && sub === "cmd") {
    // Section 7.7.3: an idle station is reached by SMS. The broker keeps the QoS 1
    // command (persistent session) and delivers it when the station reconnects.
    log(`[sms] ${stationId} is ${st.status}: would send a wake-up SMS through the 1NCE API now`);
  }
  client.publish(`beacon/${stationId}/${sub}`, JSON.stringify({ v: 1, ts: nowIso(), ...obj }), { qos: 1, ...opts });
}

// The station's view of its incident, published retained on beacon/{id}/state.
function stationState(sid) {
  const inc = openIncident(sid) || lastClosedRecently(sid);
  const base = { incident: null, stage: null, dispatchersOnline: consoles().length };
  if (!inc) return base;
  const p = presence(inc.id);
  return {
    ...base, incident: inc.id, stage: inc.state, since: inc.createdAt, presses: inc.presses,
    dispatcher: inc.dispatcher, viewer: p.names[0] || null, viewing: p.viewing, typing: p.typing, readUpTo: inc.readUpTo || null,
    closedAt: inc.closedAt, fallbackS: FALLBACK_S,
    // The last few messages, so a rebooted station shows the conversation, not just the stage.
    recent: inc.messages.slice(-4).map(({ id, from, by, text, at, options, answer, answers }) => ({ id, from, by, text, at, options, answer, answers })),
  };
}
// A just-closed incident stays in the station's state for a minute so a reboot doesn't lose the "call ended" screen.
function lastClosedRecently(sid) {
  const c = incidents.find((i) => i.station === sid && i.state === "Closed" && !i.mergedInto);
  return c && Date.now() - Date.parse(c.closedAt) < 60000 ? c : null;
}
const syncTimers = new Map();
function syncStation(sid) {
  if (!client) return;
  clearTimeout(syncTimers.get(sid));
  syncTimers.set(sid, setTimeout(() => publish(sid, "state", stationState(sid), { retain: true }), 120));
}
const syncIncident = (inc) => inc && syncStation(inc.station);
const syncAllStations = () => { for (const sid of stations.keys()) syncStation(sid); };

function receipt(sid, inc, alertId) {
  if (alertId) publish(sid, "ack", { incident: inc.id, alert: alertId });
}

const TRIGGER_TEXT = { button: "Emergency button pressed", screen: "Emergency touched on the screen", tamper: "Tamper detected", acoustic: "Loud sound detected" };
function batteryOf(p, st) {
  const h = p.soc != null ? p : st.health;
  return h ? { soc: h.soc, batt_v: h.batt_v, at: nowIso() } : null;
}
function addPresses(inc, n, trig) {
  if (n <= 0) return;
  const first = inc.presses === 0;
  inc.presses += n;
  inc.triggers[trig] = (inc.triggers[trig] || 0) + n;
  inc.lastTriggerAt = nowIso();
  if (!first) note(inc, "press", `${TRIGGER_TEXT[trig] || "Pressed"} again (${inc.presses}× in total)`, { presses: inc.presses });
}

// One open incident per station (docs/protocol.md, rules 1-5).
function onTrigger(sid, kind, p) {
  const st = station(sid);
  const trig = p.trigger || kind;
  const isPress = kind === "alert";
  const presses = Math.max(1, Number(p.presses) || 1);

  // A resend of an alert we already have: send the receipt again and pick up any extra presses.
  if (p.id) {
    let known = incidents.find((i) => i.alertIds.includes(p.id));
    if (known) {
      if (known.mergedInto) known = byId(known.mergedInto) || known;
      const extra = presses - (known.pressByAlert[p.id] || 0);
      if (extra > 0) {
        known.pressByAlert[p.id] = presses; addPresses(known, extra, trig);
        pushIncident(known, { repeat: true }); syncStation(sid);
      }
      return receipt(sid, known, p.id);
    }
  }

  let inc = openIncident(sid);
  if (inc) {
    // Same emergency: add to it, never start over.
    if (isPress && inc.kind !== "alert") { inc.kind = "alert"; note(inc, "escalate", "Escalated to an alert: someone pressed the emergency button"); }
    if (isPress) { inc.pressByAlert[p.id] = presses; addPresses(inc, presses, trig); }
    else {
      inc.triggers[trig] = (inc.triggers[trig] || 0) + 1; inc.lastTriggerAt = nowIso();
      note(inc, "event", kind === "acoustic" ? `Loud sound detected (${p.peak_db ?? "?"} dB)` : `Tamper detected (${p.peak_g ?? "?"} g)`);
    }
    if (p.id) inc.alertIds.push(p.id);
    inc.battery = batteryOf(p, st) || inc.battery;
    log(`[incident] ${inc.id} +${trig} from ${sid} (${inc.presses} presses)`);
    pushIncident(inc, { repeat: true });
  } else {
    inc = {
      id: "inc-" + String(++seq).padStart(5, "0"),
      station: sid, kind, trigger: trig, state: "New",
      createdAt: nowIso(), ackAt: null, closedAt: null, dispatcher: null,
      presses: 0, triggers: {}, pressByAlert: {}, alertIds: p.id ? [p.id] : [], lastTriggerAt: nowIso(),
      lat: p.lat ?? st.lat, lon: p.lon ?? st.lon,
      place: landmarks.describe({ lat: p.lat ?? st.lat, lon: p.lon ?? st.lon }),
      data: p, battery: batteryOf(p, st),
      linkedTo: null, mergedInto: null, noDispatcher: consoles().length === 0,
      messages: [], msgSeq: 0, timeline: [], readUpTo: null,
    };
    note(inc, "created", `${TRIGGER_TEXT[trig] || trig} at ${st.name}`);
    if (isPress) { inc.pressByAlert[p.id] = presses; addPresses(inc, presses, trig); }
    else inc.triggers[trig] = 1;
    // Option A: a press soon after a close is a new incident, linked, and the dispatcher decides.
    const prev = incidents.find((i) => i.station === sid && i.state === "Closed" && !i.mergedInto);
    if (prev && Date.now() - Date.parse(prev.closedAt) < LINK_WINDOW_MS) {
      inc.linkedTo = prev.id;
      const s = Math.round((Date.now() - Date.parse(prev.closedAt)) / 1000);
      note(inc, "linked", `Arrived ${s < 120 ? s + " s" : Math.round(s / 60) + " min"} after ${prev.id} was closed. It may be the same person.`);
    }
    if (inc.noDispatcher) {
      note(inc, "no-dispatcher", "No dispatcher was online when this arrived");
      log(`[escalate] ${inc.id}: no dispatcher online. Would text the on-call supervisor now.`);
    }
    if (st.status === "offline") note(inc, "station-offline", "Station was offline when this was processed");
    incidents.unshift(inc);
    log(`[incident] ${inc.id} ${kind} from ${sid} (${trig})`);
    pushIncident(inc);
  }
  receipt(sid, inc, p.id);
  syncStation(sid);
}

function markRead(inc, name) {
  if (!inc) return;
  const unread = inc.messages.filter((m) => m.from === "station" && !m.readAt);
  if (!unread.length) return;
  const at = nowIso();
  for (const m of unread) { m.readAt = at; m.readBy = name; }
  inc.readUpTo = at;
  pushIncident(inc); syncStation(inc.station);
}

function handle(topic, buf) {
  const m = topic.match(/^beacon\/([^/]+)\/(.+)$/);
  if (!m) return;
  const [, sid, sub] = m;
  if (["ack", "state", "cmd"].includes(sub)) return;      // our own outgoing topics
  const text = buf.toString();
  let p = {};
  if (sub !== "status") { try { p = JSON.parse(text); } catch { log(`[warn] bad JSON on ${topic}`); return; } }
  const st = station(sid);
  const inc = openIncident(sid);

  if (sub === "alert") onTrigger(sid, "alert", p);
  else if (sub.startsWith("event/")) onTrigger(sid, sub.slice(6), p);
  else if (sub === "health") {
    st.health = p; st.lastHealthAt = nowIso(); st.fault = null;
    if (st.status !== "online") st.status = "online";
    if (inc) {
      const was = inc.battery?.soc;
      inc.battery = { soc: p.soc, batt_v: p.batt_v, at: nowIso() };
      if (p.soc < LOW_BATTERY && !(was < LOW_BATTERY)) note(inc, "battery", `Station battery low: ${p.soc}%`);
      pushIncident(inc);
    }
    pushStation(st);
  } else if (sub === "status") {
    const was = st.status;
    st.status = text;                       // online | idle | offline (last will)
    if (text === "offline") st.fault = "Connection dropped (last will)";
    else if (text === "online" && st.fault?.startsWith("Connection dropped")) st.fault = null; // back on the broker
    log(`[status] ${sid} ${text}`);
    if (inc && was !== text) {
      if (text === "offline") note(inc, "station-offline", "Lost contact with the station (connection dropped)");
      if (text === "online" && was === "offline") note(inc, "station-online", "Station back online");
      if (text === "idle") note(inc, "station-idle", "Station went idle during the incident");
      pushIncident(inc);
    }
    if (text === "online") syncStation(sid);  // a reconnecting station gets its incident back
    pushStation(st);
  } else if (sub === "reply") {
    const target = byId(p.incident) || inc;
    const live = target?.mergedInto ? byId(target.mergedInto) : target;
    if (!live) return;
    const msg = { id: `${live.id}-m${++live.msgSeq}`, from: "station", text: String(p.text || "").slice(0, 280), at: nowIso(), answers: p.answers || null };
    live.messages.push(msg);
    const q = p.answers && live.messages.find((x) => x.id === p.answers);
    if (q) { q.answer = msg.text; q.answeredAt = msg.at; note(live, "answer", `Caller answered "${q.text}": ${msg.text}`); }
    else note(live, "reply", `Caller: ${msg.text}`);
    log(`[reply] ${sid}: ${msg.text}`);
    pushIncident(live, { reply: true });
    const watching = consoles().find((c) => c.info.visible && c.info.viewing === live.id);
    if (watching) markRead(live, watching.info.name);
  } else if (sub === "seen") {
    const target = byId(p.incident) || inc;
    const live = target?.mergedInto ? byId(target.mergedInto) : target;
    if (!live) return;
    for (const id of p.msgs || []) {
      const msg = live.messages.find((x) => x.id === id);
      if (msg && !msg.shownAt) { msg.shownAt = nowIso(); note(live, "seen", `Shown on the station screen: "${msg.text}"`); }
    }
    pushIncident(live);
  }
}

// Health check: two missed reports raise a fault (Section 7.12)
setInterval(() => {
  const now = Date.now();
  for (const st of stations.values()) {
    if (!st.lastHealthAt || st.status === "offline") continue;
    const every = st.status === "idle" ? IDLE_HEALTH_MS : HEALTH_MS;
    const late = now - Date.parse(st.lastHealthAt) > 2 * every + 5000;
    if (late && !st.fault) { st.fault = "Missed two health reports"; log(`[fault] ${st.id} missed two health reports`); pushStation(st); }
  }
}, 5000);

// ---------- Console actions ----------
function findInc(req, res) {
  const inc = byId(req.params.id);
  if (!inc) res.status(404).json({ error: "No incident with that id" });
  return inc;
}
const who = (req) => String(req.body?.name || "Dispatcher").slice(0, 40);
function acknowledge(inc, name) {
  if (inc.state !== "New") return;
  inc.state = "Acknowledged"; inc.ackAt = nowIso(); inc.dispatcher = name;
  note(inc, "stage", `Acknowledged by ${name}, ${Math.round((Date.parse(inc.ackAt) - Date.parse(inc.createdAt)) / 1000)} s after the alert`, { by: name });
  log(`[ack] ${inc.id} by ${name}`);
}

app.get("/api/state", (req, res) => res.json({ stations: [...stations.values()], incidents }));
app.get("/api/landmarks", (req, res) => res.json({ safety: landmarks.safetyPoints() }));
app.post("/api/incidents/:id/ack", (req, res) => {
  const inc = findInc(req, res); if (!inc) return;
  acknowledge(inc, who(req));
  pushIncident(inc); syncStation(inc.station); res.json(inc);
});
// Move forward to Responding or Wrapping up. Only forward: an incident never goes back a stage.
app.post("/api/incidents/:id/stage", (req, res) => {
  const inc = findInc(req, res); if (!inc) return;
  const to = req.body.stage;
  if (!["Responding", "Wrapping up"].includes(to)) return res.status(400).json({ error: "Stage must be Responding or Wrapping up" });
  if (inc.state === "Closed") return res.status(400).json({ error: "Incident is closed" });
  if (STAGES.indexOf(to) <= STAGES.indexOf(inc.state)) return res.json(inc);
  acknowledge(inc, who(req));
  inc.state = to;
  note(inc, "stage", `${who(req)} marked: ${STAGE_TEXT[to]}`, { by: who(req) });
  log(`[stage] ${inc.id} -> ${to}`);
  pushIncident(inc); syncStation(inc.station); res.json(inc);
});
// A message or a quick question (options: ["Yes","No"]) for the station screen.
app.post("/api/incidents/:id/message", (req, res) => {
  const inc = findInc(req, res); if (!inc) return;
  if (inc.state === "Closed") return res.status(400).json({ error: "Incident is closed" });
  const text = String(req.body.text || "").trim().slice(0, 280);
  if (!text) return res.status(400).json({ error: "Message is empty" });
  const options = Array.isArray(req.body.options) ? req.body.options.map((o) => String(o).slice(0, 30)).slice(0, 4) : null;
  const name = who(req);
  const msg = { id: `${inc.id}-m${++inc.msgSeq}`, from: "dispatch", by: name, text, at: nowIso(), kind: options ? "question" : "text", options, shownAt: null };
  inc.messages.push(msg);
  note(inc, options ? "question" : "message", options ? `${name} asked: "${text}" (${options.join(" / ")})` : `${name}: ${text}`, { by: name });
  publish(inc.station, "cmd", { type: options ? "question" : "text", incident: inc.id, msg: msg.id, from: name, text, options });
  log(`[${options ? "question" : "text"}] ${inc.id} -> ${inc.station}: ${text}`);
  pushIncident(inc); res.json(inc);
});
app.post("/api/incidents/:id/close", (req, res) => {
  const inc = findInc(req, res); if (!inc) return;
  if (inc.state === "Closed") return res.json(inc);
  inc.state = "Closed"; inc.closedAt = nowIso();
  note(inc, "stage", `Closed by ${who(req)}`, { by: who(req) });
  publish(inc.station, "cmd", { type: "close", incident: inc.id });
  log(`[close] ${inc.id}`);
  pushIncident(inc); syncStation(inc.station); res.json(inc);
});
// Option A: the dispatcher decides a linked incident is the same person, and merges it into the closed one.
app.post("/api/incidents/:id/merge", (req, res) => {
  const inc = findInc(req, res); if (!inc) return;
  const target = byId(inc.linkedTo);
  if (!target || inc.state === "Closed") return res.status(400).json({ error: "Nothing to merge into" });
  if (openIncident(inc.station) !== inc) return res.status(400).json({ error: "Station has another open incident" });
  const name = who(req);
  target.state = STAGES.indexOf(inc.state) > 1 ? inc.state : "Acknowledged";
  target.closedAt = null; target.dispatcher ||= inc.dispatcher || name;
  target.presses += inc.presses;
  for (const [k, n] of Object.entries(inc.triggers)) target.triggers[k] = (target.triggers[k] || 0) + n;
  Object.assign(target.pressByAlert, inc.pressByAlert);
  target.alertIds.push(...inc.alertIds);
  target.messages.push(...inc.messages);
  target.timeline.push(...inc.timeline.map((e) => ({ ...e, from: inc.id })));
  if (inc.kind === "alert") target.kind = "alert";
  target.battery = inc.battery || target.battery; target.lastTriggerAt = inc.lastTriggerAt;
  note(target, "merged", `Reopened: ${name} merged ${inc.id} into this incident (same person)`, { by: name });
  inc.mergedInto = target.id; inc.state = "Closed"; inc.closedAt = nowIso();
  note(inc, "merged", `Merged into ${target.id} by ${name}`, { by: name });
  log(`[merge] ${inc.id} -> ${target.id}`);
  pushIncident(inc); pushIncident(target); syncStation(inc.station); res.json(target);
});
app.post("/api/incidents/:id/unlink", (req, res) => {
  const inc = findInc(req, res); if (!inc) return;
  if (inc.linkedTo) { note(inc, "unlinked", `${who(req)} kept this as a separate emergency from ${inc.linkedTo}`, { by: who(req) }); inc.linkedTo = null; }
  pushIncident(inc); res.json(inc);
});
app.post("/api/stations/:id/ping", (req, res) => {
  publish(req.params.id, "cmd", { type: "ping" });
  res.json({ ok: true });
});
// Demo reset: every run starts clean. `npm run reset` calls this, or deletes the file if the server is off.
app.post("/api/demo/reset", (req, res) => {
  if (!DEMO) return res.status(403).json({ error: "Reset is off in production" });
  incidents = []; seq = 0; save();
  for (const st of stations.values()) st.fault = null;
  syncAllStations();
  broadcast({ type: "snapshot", stations: [...stations.values()], incidents, healthMs: HEALTH_MS, consoles: consoles().length });
  log("[demo] reset: all incidents cleared");
  res.json({ ok: true });
});

// ---------- Start ----------
(async () => {
  let url = MQTT_URL;
  if (!url) {
    aedes = require("aedes")();
    // Two clients with the same id knock each other off the broker every few seconds. Say so plainly,
    // in the log and on the console.
    const connects = new Map(), warned = new Map();
    aedes.on("client", (c) => {
      const t = Date.now(), list = (connects.get(c.id) || []).filter((x) => t - x < 15000);
      list.push(t); connects.set(c.id, list);
      if (list.length >= 4 && t - (warned.get(c.id) || 0) > 30000) {
        warned.set(c.id, t);
        const sid = c.id.replace("station-", "");
        const text = `Two copies of ${stName(sid)} are connected and keep knocking each other offline. Close the extra station tab or stop "npm run station".`;
        log(`[warn] ${text}`);
        broadcast({ type: "warning", text });
      }
    });
    await new Promise((r) => net.createServer(aedes.handle).listen(MQTT_PORT, r));
    url = `mqtt://localhost:${MQTT_PORT}`;
    log(`[broker] built-in development broker on port ${MQTT_PORT}`);
  }
  client = mqtt.connect(url, { clientId: "beacon-backend", clean: false });
  client.on("connect", () => {
    log(`[mqtt] connected to ${url}`);
    client.subscribe(["beacon/+/alert", "beacon/+/event/#", "beacon/+/health", "beacon/+/status", "beacon/+/reply", "beacon/+/seen"], { qos: 1 });
    syncAllStations();                                   // stations get their current incident (or none)
  });
  client.on("message", handle);
  client.on("error", (e) => log("[mqtt] " + e.message));
  server.listen(PORT, () => log(`[console] open http://localhost:${PORT}`));
  describeStations();
})();

// ---------- Landmarks: plain-language station locations for the console ----------
// Looked up in the background so the console starts at once; retried every 15 min until it works.
async function describeStations() {
  const ok = await landmarks.load([...stations.values()], log);
  for (const st of stations.values()) { st.place = landmarks.describe(st); pushStation(st); }
  for (const inc of incidents) if (!inc.place && inc.state !== "Closed") { inc.place = landmarks.describe(inc); pushIncident(inc); }
  broadcast({ type: "landmarks", safety: landmarks.safetyPoints() });
  if (!ok) setTimeout(describeStations, 15 * 60 * 1000);
}
