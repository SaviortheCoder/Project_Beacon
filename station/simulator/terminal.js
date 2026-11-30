// Fake B.E.A.C.O.N. station in the terminal. It sends exactly what the ESP32 firmware will send
// (docs/protocol.md), so the backend and console can be built before any hardware arrives.
// For the demo, use the browser station (/station?id=st07); this one is for quick tests.
//
//   npm run station                    station st07, keyboard control
//   npm run station -- --id st03       a second station
//   npm run station -- --auto          raises an alert by itself (handy for screen recordings)
//
// Keys:  a press the emergency button (again = another press on the same incident)
//        1-4 answer the dispatcher's latest question   t tamper   s sound flag
//        o "I'm OK"   m "I need medical help"   i go idle   w wake up   x crash   q quit
//
// Do not run this and a browser station with the same id at the same time: the broker allows one
// connection per station, and the two would knock each other offline.

const fs = require("fs");
const path = require("path");
const mqtt = require("mqtt");
const readline = require("readline");

const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf("--" + k); return i >= 0 ? args[i + 1] : d; };
const ID = arg("id", "st07");
const URL = arg("url", process.env.MQTT_URL || "mqtt://localhost:1883");
const HEALTH_S = Number(arg("health", process.env.HEALTH_INTERVAL_S || 30));
const AUTO = args.includes("--auto");
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "config", "stations.json"), "utf8")).find((s) => s.id === ID) || { lat: 28.6024, lon: -81.2001 };

const T = (s) => `beacon/${ID}/${s}`;
// Sequence seeded from the clock so alert ids never repeat between runs (the ESP32 keeps its counter in NVS)
let client = null, alertSeq = Math.floor(Date.now() / 1000) % 1000000, pending = null, incident = null, info = null, question = null, healthTimer = null, soc = 86;
const say = (tag, msg) => console.log(`${new Date().toLocaleTimeString()}  ${tag.padEnd(9)} ${msg}`);
const now = () => new Date().toISOString();

function connect() {
  client = mqtt.connect(URL, {
    clientId: "station-" + ID,
    clean: false,                                     // persistent session: queued commands arrive on reconnect
    will: { topic: T("status"), payload: "offline", qos: 1, retain: true },
  });
  client.on("connect", () => {
    say("[link]", `connected to ${URL} as ${ID}`);
    client.publish(T("status"), "online", { qos: 1, retain: true });
    client.subscribe([T("ack"), T("cmd"), T("state")], { qos: 1 });   // `state` is retained: restores any open incident
    sendHealth();
    clearInterval(healthTimer);
    healthTimer = setInterval(sendHealth, HEALTH_S * 1000);
  });
  client.on("message", onMessage);
  client.on("error", (e) => say("[link]", e.message));
}

function sendHealth() {
  soc = Math.max(5, soc - Math.random() * 0.3);
  client.publish(T("health"), JSON.stringify({
    v: 1, station: ID, ts: now(), soc: Math.round(soc), batt_v: +(12.9 + soc / 300).toFixed(2),
    solar_w: +(Math.random() * 25).toFixed(1), temp_c: +(30 + Math.random() * 6).toFixed(1),
    rssi_dbm: -80 - Math.round(Math.random() * 15), uptime_s: Math.round(process.uptime()), fw: "0.3.1",
  }), { qos: 0 });
}

// Every press is sent: more presses before the receipt raise `presses`; after it, a new alert id.
function raise(trigger) {
  if (pending) {
    pending.payload.presses++;
    pending.send();
    return say("[alert]", `pressed again (${pending.payload.presses} presses on ${pending.id}, not yet received)`);
  }
  const id = `${ID}-${String(++alertSeq).padStart(6, "0")}`;
  const payload = {
    v: 1, id, station: ID, ts: now(), trigger, presses: 1, lat: cfg.lat, lon: cfg.lon, loc_src: "surveyed",
    soc: Math.round(soc), batt_v: 13.28, temp_c: 31.5, rssi_dbm: -87, fw: "0.3.1",
  };
  let tries = 0;
  const send = () => {
    client.publish(T("alert"), JSON.stringify(payload), { qos: 1 });
    if (tries++ === 0) say("[alert]", incident ? `pressed again during ${incident} (${id})` : `sent ${id} (${trigger}). Screen: "Sending your alert"`);
    else say("[alert]", `resent ${id} (not received yet)`);
  };
  pending = { id, payload, send, timer: setInterval(send, 5000) };
  send();
}

const STAGE_SCREEN = {
  New: (i) => `"Your alert reached UCF dispatch" ${i.dispatchersOnline ? "(alerting a dispatcher)" : "(NO dispatcher online: 911 fallback shown)"}`,
  Acknowledged: (i) => `"${i.dispatcher} from UCF dispatch has your alert"`,
  Responding: (i) => `"Help is on the way. ${i.dispatcher} has sent responders"`,
  "Wrapping up": (i) => `"Responders are with you. ${i.dispatcher} is still here"`,
};

function onMessage(topic, buf) {
  const p = JSON.parse(buf.toString());
  if (topic === T("ack")) {
    if (pending && p.alert === pending.id) { clearInterval(pending.timer); pending = null; say("[receipt]", `backend recorded the alert on ${p.incident}`); }
    incident = p.incident;
  } else if (topic === T("state")) {
    const prev = info;
    info = p;
    if (p.incident && p.stage && p.stage !== "Closed") {
      if (!incident) say("[restore]", `picked up ${p.incident} from the backend (${p.stage}, ${p.presses} presses)`);
      incident = p.incident;
      if (!prev || prev.stage !== p.stage || prev.dispatcher !== p.dispatcher || prev.dispatchersOnline !== p.dispatchersOnline)
        say("[screen]", `${p.stage}: ${STAGE_SCREEN[p.stage](p)}`);
      if (prev?.incident === p.incident && p.presses > prev.presses) say("[screen]", `pressed ${p.presses} times in total`);
      if (p.typing && !prev?.typing) say("[screen]", `${p.dispatcher || "A dispatcher"} is typing…`);
    } else if (incident) { say("[screen]", "Incident closed. Strobe off, ring off."); incident = null; question = null; }
  } else if (topic === T("cmd")) {
    if (p.type === "text" || p.type === "question") {
      say("[screen]", `${p.from}: "${p.text}"`);
      if (p.type === "question") { question = p; say("[question]", p.options.map((o, n) => `${n + 1} = ${o}`).join("   ")); }
      client.publish(T("seen"), JSON.stringify({ v: 1, station: ID, ts: now(), incident: p.incident, msgs: [p.msg] }), { qos: 1 });
    } else if (p.type === "close") { if (incident) say("[screen]", "Incident closed. Strobe off, ring off."); incident = null; question = null; }
    else if (p.type === "ping") say("[cmd]", "ping from backend");
  }
}

function reply(text, answers) {
  if (!incident) return say("[reply]", "no open incident to reply to");
  client.publish(T("reply"), JSON.stringify({ v: 1, station: ID, ts: now(), incident, text, ...(answers ? { answers } : {}) }), { qos: 1 });
  say("[reply]", answers ? `caller answered "${text}"` : `caller tapped "${text}"`);
}

function event(kind, extra) {
  client.publish(T("event/" + kind), JSON.stringify({ v: 1, station: ID, ts: now(), trigger: kind, lat: cfg.lat, lon: cfg.lon, soc: Math.round(soc), ...extra }), { qos: 1 });
  say("[event]", `${kind} sent`);
}

function goIdle() {
  if (incident) return say("[link]", "a station with an open incident stays connected");
  client.publish(T("status"), "idle", { qos: 1, retain: true }, () => {
    clearInterval(healthTimer);
    client.end(false, () => say("[link]", "idle: MQTT closed, modem stays registered (press w to wake)"));
  });
}

connect();

if (AUTO) {
  setTimeout(() => raise("button"), 3000);
} else if (process.stdin.isTTY) {
  readline.emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  console.log("Keys: a press | 1-4 answer question | t tamper | s sound | o I'm OK | m medical help | i idle | w wake | x crash | q quit");
  process.stdin.on("keypress", (str, key) => {
    if (!key) return;
    if (key.ctrl && key.name === "c") process.exit(0);
    if (/^[1-4]$/.test(str || "")) {
      const opt = question?.options?.[Number(str) - 1];
      if (!opt) return say("[question]", "no question waiting for that answer");
      reply(opt, question.msg); question = null; return;
    }
    switch (key.name) {
      case "a": raise("button"); break;
      case "t": event("tamper", { source: "adxl345", peak_g: 2.4 }); break;
      case "s": event("acoustic", { peak_db: 112, rise_ms: 3, clip: null }); break;
      case "o": reply("I'm OK"); break;
      case "m": reply("I need medical help"); break;
      case "i": goIdle(); break;
      case "w": say("[wake]", "woken (button, motion or SMS)"); connect(); break;
      case "x": say("[crash]", "connection lost without a goodbye"); client.stream.destroy(); setTimeout(() => process.exit(0), 300); break;
      case "q": client.end(false, () => process.exit(0)); break;
    }
  });
}
