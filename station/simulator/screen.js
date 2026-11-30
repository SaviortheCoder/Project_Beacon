// Browser station: a real MQTT client that sends exactly what the ESP32 firmware will send
// (docs/protocol.md: same topics, JSON, last will, persistent session, 5 s alert resends).
// Open /station?id=st07 (or ?id=st03 for a second station).
//
// What the screen says always comes from the backend's retained `state` message, so it is true:
// it only says a person has the alert after a dispatcher acknowledges, and only says help is on
// the way after the dispatcher marks the incident Responding.
(() => {
  const $ = (id) => document.getElementById(id);
  const ID = (new URLSearchParams(location.search).get("id") || "st07").replace(/[^a-z0-9_-]/gi, "");
  const T = (s) => `beacon/${ID}/${s}`;
  const now = () => new Date().toISOString();
  const LAT = { st07: [28.6024, -81.2001], st03: [28.6058, -81.1968] }[ID] || [28.6024, -81.2001];
  const SCREEN_ON_S = 60;
  const HOLD_MS = 600;                  // shorter than this is a press; longer is push-to-talk

  let client = null, cfg = null, linkState = "down", powered = true, healthTimer = null;
  let state = "off", incident = null, info = null, pending = null, soc = 86;
  let shownFor = null;                  // incident whose messages are on screen
  const answered = new Set();
  // Sequence seeded from the clock so ids never repeat across page reloads (the ESP32 keeps its counter in NVS)
  let seq = Math.floor(Date.now() / 1000) % 1000000;
  let screenOffAt = 0, closedTimer = null, talkTimer = null, talkStart = 0, faultTimer = null, pressNoteTimer = null;

  // Only one copy of a station may be connected: the broker drops the older connection whenever a
  // second client uses the same id. The newest tab takes over and older tabs stop.
  const TAB = Math.random().toString(36).slice(2);
  const bc = "BroadcastChannel" in window ? new BroadcastChannel("beacon-station") : null;
  let replaced = false;
  bc?.addEventListener("message", (e) => {
    if (e.data?.type === "claim" && e.data.id === ID && e.data.tab !== TAB && !replaced) stopForTakeover();
  });
  function claim() { replaced = false; $("takeover").hidden = true; bc?.postMessage({ type: "claim", id: ID, tab: TAB }); }
  function stopForTakeover() {
    replaced = true;
    clearInterval(healthTimer); clearTimeout(faultTimer);
    if (pending) { clearInterval(pending.timer); pending = null; }
    if (client) client.end(false);
    $("takeover").hidden = false;
    $("link").className = "link-pill idle"; $("link").textContent = "Stopped: open in another tab";
    log("sys", "", `Station ${ID} was opened in another tab; this tab stopped`);
  }

  $("sid").textContent = ID;
  $("sname").textContent = `Station ${ID.replace(/^st/, "")}`;
  document.title = `BEACON Station ${ID}`;

  // ---------- Log of messages on the wire ----------
  function log(dir, topic, body) {
    const li = document.createElement("li");
    li.className = dir;
    const arrow = dir === "out" ? "SENT" : dir === "in" ? "RECV" : "NOTE";
    li.innerHTML = `<span class="dir">${arrow}</span>${new Date().toLocaleTimeString()} ${topic ? `<b>${esc(topic.replace(`beacon/${ID}/`, ""))}</b> ` : ""}${body ? esc(body) : ""}`;
    $("log").prepend(li);
    while ($("log").children.length > 50) $("log").lastChild.remove();
  }
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  function pub(sub, obj, opts = { qos: 1 }) {
    if (!client) return;
    const payload = typeof obj === "string" ? obj : JSON.stringify(obj);
    client.publish(T(sub), payload, opts);
    log("out", T(sub), sub === "health" ? `soc ${obj.soc}%` : payload.length > 100 ? payload.slice(0, 100) + "…" : payload);
  }

  // ---------- Screen, ring and strobe ----------
  const RING_TEXT = { off: "Ring: off (nobody near)", ready: "Ring: solid red (ready)", sending: "Ring: pulsing red (sending)", talk: "Ring: green (press again or hold to talk)", talking: "Ring: bright green (talking)" };
  function ring(r) { $("ring").dataset.ring = r; $("ringText").textContent = RING_TEXT[r]; }
  function strobe(on) { $("strobe").classList.toggle("on", on); }
  function show(s) {
    state = s;
    $("screen").dataset.state = s;
    $("stScreen").textContent = s;
    if (s === "home") screenOffAt = Date.now() + SCREEN_ON_S * 1000;
  }
  function setLink(s) {
    linkState = s;
    const el = $("link");
    el.className = "link-pill " + (s === "up" ? "up" : s === "idle" ? "idle" : "down");
    el.textContent = { up: "Online", idle: "Idle (modem asleep)", down: powered ? "No connection" : "Power off" }[s];
    $("stLink").textContent = { up: "online", idle: "idle", down: powered ? "disconnected" : "power off" }[s];
    $("idle").innerHTML = s === "idle" ? "Wake up<small>button, motion or SMS</small>" : "Go idle<small>modem sleeps, MQTT closed</small>";
    $("cut").innerHTML = powered ? "Lose power<small>tests the last-will message</small>" : "Restore power<small>station boots again</small>";
  }
  function showBattery() {
    const s = Math.round(soc);
    $("stBatt").textContent = s + "%";
    $("battHome").textContent = `Battery ${s}%`;
    $("battIn").textContent = `Station battery ${s}%`;
    $("battIn").classList.toggle("low", s < 20);
  }

  // ---------- The stage box: words for each stage (docs/protocol.md rule 7) ----------
  const mmss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  function renderStage() {
    if (!info || !incident) return;
    const d = info.dispatcher || "A dispatcher";
    const watcher = info.dispatcher || info.viewer || "A dispatcher";   // a real name only when a real person is there
    const t = info.since ? new Date(info.since).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
    const words = {
      New: [`Your alert reached UCF dispatch${t ? " at " + t : ""}`,
        info.dispatchersOnline > 0 ? "Alerting a dispatcher now. Stay near the station if it is safe." : "No dispatcher is at the console this moment. Your alert is saved and first in line."],
      Acknowledged: [`${d} from UCF dispatch has your alert`, "Stay near the station if it is safe. Answer on the screen, or hold the red button to talk."],
      Responding: ["Help is on the way", `${d} has sent responders to this station. Stay here if it is safe.`],
      "Wrapping up": ["Responders are with you", `${d} is still here if you need anything.`],
    }[info.stage] || ["Your alert reached UCF dispatch", ""];
    $("stageBox").dataset.stage = info.stage;
    $("stageHead").textContent = words[0];
    $("stageSub").textContent = words[1];
    $("presenceLine").textContent = info.typing ? `${watcher} is typing…` : info.viewing ? `${watcher} is viewing your alert` : "";
    $("stStage").textContent = info.stage;
    $("stPresses").textContent = info.presses ?? 0;
    tickStage();
    markRead();
  }
  function tickStage() {
    if (!info || !incident || state !== "incident") return;
    const s = info.since ? Math.max(0, Math.floor((Date.now() - Date.parse(info.since)) / 1000)) : 0;
    $("elapsed").textContent = mmss(s);
    const nobody = info.stage === "New" && (info.dispatchersOnline === 0 || s > (info.fallbackS || cfg?.fallbackS || 45));
    $("fallback").hidden = !nobody;
  }

  // Screen timeout and clocks
  setInterval(() => {
    $("clock").textContent = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    tickStage();
    if (state === "home") {
      const left = Math.ceil((screenOffAt - Date.now()) / 1000);
      $("screenTimer").textContent = left > 0 ? `Screen turns off in ${left} s with no one nearby` : "";
      if (left <= 0) { show("off"); ring("off"); }
    } else $("screenTimer").textContent = "";
  }, 500);

  // ---------- MQTT link ----------
  function connect() {
    if (!cfg.mqttWs) { log("sys", "", "No MQTT WebSocket address. Use the built-in broker (npm start without MQTT_URL)."); return; }
    const url = new URL(cfg.mqttWs, location.href);
    if (url.protocol.startsWith("http")) url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    client = mqtt.connect(url.href, {
      clientId: "station-" + ID,
      clean: false,                                         // persistent session: queued commands arrive on reconnect
      reconnectPeriod: 2000,
      will: { topic: T("status"), payload: "offline", qos: 1, retain: true },
    });
    client.on("connect", () => {
      clearTimeout(faultTimer);
      setLink("up");
      log("sys", "", "Connected to the broker");
      client.publish(T("status"), "online", { qos: 1, retain: true });
      // `state` is retained: it arrives at once and restores any open incident after a reboot
      client.subscribe([T("ack"), T("cmd"), T("state")], { qos: 1 });
      sendHealth();
      clearInterval(healthTimer);
      healthTimer = setInterval(sendHealth, cfg.healthMs || 30000);
      if (state === "fault") show(incident ? "incident" : "home");
    });
    client.on("close", () => {
      if (replaced || !powered || linkState !== "up") return;
      setLink("down");
      // A real station rides out short network blips; show the fault screen only after 5 s offline
      clearTimeout(faultTimer);
      faultTimer = setTimeout(() => { if (linkState === "down" && powered && !replaced && state !== "off") show("fault"); }, 5000);
    });
    client.on("message", onMessage);
  }

  function sendHealth() {
    soc = Math.max(5, soc - Math.random() * 0.3);
    showBattery();
    pub("health", { v: 1, station: ID, ts: now(), soc: Math.round(soc), batt_v: +(12.9 + soc / 300).toFixed(2), solar_w: +(Math.random() * 25).toFixed(1), temp_c: +(30 + Math.random() * 6).toFixed(1), rssi_dbm: -80 - Math.round(Math.random() * 15), uptime_s: Math.round(performance.now() / 1000), fw: "0.3.1" }, { qos: 0 });
  }

  function enterIncident(id) {
    if (incident !== id) {
      incident = id;
      $("stInc").textContent = id;
      if (shownFor !== id) { $("msgs").innerHTML = `<p class="hint">Messages from the dispatcher will appear here.</p>`; $("question").hidden = true; shownFor = id; }
    }
    clearTimeout(closedTimer);
    if (state !== "incident") { show("incident"); ring("talk"); strobe(true); }
  }

  function onMessage(topic, buf) {
    const text = buf.toString();
    log("in", topic, text.length > 100 ? text.slice(0, 100) + "…" : text);
    let p; try { p = JSON.parse(text); } catch { return; }
    if (topic === T("ack")) {
      // Receipt: the backend has recorded this alert. A person has not necessarily seen it yet.
      if (pending && p.alert === pending.id) { clearInterval(pending.timer); pending = null; }
      enterIncident(p.incident);
    } else if (topic === T("state")) {
      info = p;
      if (p.incident && p.stage && p.stage !== "Closed") {
        enterIncident(p.incident);
        restoreMessages(p.recent || []);
        renderStage();
      } else if (incident) closeIncident();
    } else if (topic === T("cmd")) {
      if (p.type === "text" || p.type === "question") {
        if (p.incident) enterIncident(p.incident);
        addMsg(p.from || "Dispatcher", p.text, false, { id: p.msg, options: p.options });
      } else if (p.type === "close") closeIncident();
    }
  }

  // ---------- Messages, questions and receipts ----------
  function addMsg(who, text, mine, extra = {}) {
    if (extra.id && document.querySelector(`[data-msg="${CSS.escape(extra.id)}"]`)) return;   // already on screen
    const box = $("msgs");
    box.querySelector(".hint")?.remove();
    box.querySelectorAll(".latest").forEach((m) => m.classList.remove("latest"));
    const d = document.createElement("div");
    d.className = "msg" + (mine ? " mine" : " latest");
    if (extra.id) d.dataset.msg = extra.id;
    d.dataset.at = extra.at || now();
    d.innerHTML = `<small>${esc(who)} · ${new Date(d.dataset.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</small>${esc(text)}${mine ? `<span class="read"></span>` : ""}`;
    box.appendChild(d);
    box.scrollTop = box.scrollHeight;
    if (!mine && extra.options?.length && !extra.answer && !answered.has(extra.id)) showQuestion(extra.id, text, extra.options);
    // Read receipt: tell the backend this dispatcher message is on the screen now.
    if (!mine && extra.id && !extra.restored) pub("seen", { v: 1, station: ID, ts: now(), incident, msgs: [extra.id] });
    markRead();
  }
  function restoreMessages(recent) {
    if (!recent.length || $("msgs").querySelector(".msg")) return;   // only after a reload/reboot
    for (const m of recent) {
      if (m.from === "station") addMsg("You", m.text, true, { id: m.id, at: m.at, restored: true });
      else addMsg(m.by || "Dispatcher", m.text, false, { id: m.id, at: m.at, options: m.options, answer: m.answer, restored: true });
    }
    log("sys", "", `Restored ${incident} and ${recent.length} recent messages after reconnecting`);
  }
  function showQuestion(id, text, options) {
    $("qText").innerHTML = `<small>Tap an answer</small>${esc(text)}`;
    $("qOpts").innerHTML = options.map((o) => `<button type="button" data-answer="${esc(o)}">${esc(o)}</button>`).join("");
    $("question").dataset.msg = id;
    $("question").hidden = false;
  }
  $("qOpts").addEventListener("click", (e) => {
    const b = e.target.closest("[data-answer]"); if (!b) return;
    const id = $("question").dataset.msg;
    answered.add(id);
    $("question").hidden = true;
    reply(b.dataset.answer, id);
  });
  // "Read ✓" under the caller's own replies once a dispatcher has read them on a console.
  function markRead() {
    const upTo = info?.readUpTo ? Date.parse(info.readUpTo) : 0;
    document.querySelectorAll(".msg.mine").forEach((m) => {
      m.querySelector(".read").textContent = upTo && Date.parse(m.dataset.at) <= upTo ? `Read by ${info.dispatcher || "dispatch"} ✓` : "Sent";
    });
  }

  // ---------- Station behavior ----------
  function wakeScreen() {
    if (!powered) return;
    if (state === "off" || state === "closed") { show("home"); }
    else if (state === "home") screenOffAt = Date.now() + SCREEN_ON_S * 1000;
    if ($("ring").dataset.ring === "off") ring("ready");
  }

  // Every press is sent. While an alert is still unacknowledged, more presses raise its count;
  // after the receipt, a press sends a new alert id that the backend adds to the same incident.
  function raise(trigger) {
    if (replaced || !powered) return;
    if (linkState === "idle") { log("sys", "", "Panic press wakes the modem"); connect(); }
    if (pending) {
      pending.payload.presses++;
      pending.send();
      repeatNote();
      return;
    }
    const id = `${ID}-${String(++seq).padStart(6, "0")}`;
    const payload = { v: 1, id, station: ID, ts: now(), trigger, presses: 1, lat: LAT[0], lon: LAT[1], loc_src: "surveyed", soc: Math.round(soc), batt_v: +(12.9 + soc / 300).toFixed(2), temp_c: 31.5, rssi_dbm: -87, fw: "0.3.1" };
    let tries = 0;
    if (!incident) { show("sending"); ring("sending"); strobe(true); } else repeatNote();
    const send = () => {
      tries++;
      if (!client || !client.connected) { $("attempt").textContent = `Waiting for the network… attempt ${tries}`; if (client) client.publish(T("alert"), JSON.stringify(payload), { qos: 1 }); return; }
      $("attempt").textContent = tries === 1 ? "Attempt 1" : `Attempt ${tries} · retrying every 5 s until dispatch receives it`;
      pub("alert", payload);
    };
    pending = { id, payload, send, timer: setInterval(send, 5000) };
    send();
  }
  // What the caller sees after pressing again: true, specific, and not a canned "help is on the way".
  function repeatNote() {
    if (!incident) return;
    const n = (info?.presses || 1) + 1;
    const d = info?.dispatcher;
    const v = info?.viewing ? info.dispatcher || info.viewer : null;
    $("pressNote").textContent = !d && v ? `${v} sees that you pressed again (${n} times).`
      : d && info?.viewing ? `${d} sees that you pressed again (${n} times).`
      : d ? `Pressed again (${n} times). ${d}'s screen shows every press.`
      : `Pressed again (${n} times). Every press is on the dispatcher's screen.`;
    $("pressNote").hidden = false;
    clearTimeout(pressNoteTimer);
    pressNoteTimer = setTimeout(() => { $("pressNote").hidden = true; }, 8000);
  }

  function reply(text, answers) {
    if (!incident) return;
    const at = now();
    pub("reply", { v: 1, station: ID, ts: at, incident, text, ...(answers ? { answers } : {}) });
    addMsg("You", text, true, { at });
  }

  function closeIncident() {
    incident = null; info = null; shownFor = null;
    $("stInc").textContent = "none"; $("stStage").textContent = "none"; $("stPresses").textContent = "0";
    $("question").hidden = true; $("pressNote").hidden = true; $("fallback").hidden = true;
    if (pending) { clearInterval(pending.timer); pending = null; }
    strobe(false); show("closed"); ring("ready");
    clearTimeout(closedTimer);
    closedTimer = setTimeout(() => { if (state === "closed") show("home"); }, 6000);
  }

  // Panic button: a click raises an alert (or adds a press); during an incident, hold to talk.
  const panic = $("panic");
  panic.addEventListener("pointerdown", (e) => {
    if (!powered) return;
    panic.setPointerCapture(e.pointerId);
    if (state === "incident") {
      talkTimer = setTimeout(() => { talkStart = Date.now(); ring("talking"); $("talking").hidden = false; }, HOLD_MS);
    }
  });
  panic.addEventListener("pointerup", () => {
    if (!powered) return;
    clearTimeout(talkTimer);
    if (talkStart) {
      const s = Math.max(1, Math.round((Date.now() - talkStart) / 1000));
      talkStart = 0; ring("talk"); $("talking").hidden = true;
      // Real audio clips go over HTTPS; the simulator sends a note so the dispatcher sees it
      reply(`[Voice message, ${s} s: audio playback comes with push-to-talk]`);
      return;
    }
    wakeScreen();
    raise("button");
  });
  panic.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); wakeScreen(); raise("button"); } });

  $("touchSos").addEventListener("click", () => raise("screen"));
  document.querySelectorAll("[data-reply]").forEach((b) => b.addEventListener("click", () => reply(b.dataset.reply)));

  // ---------- Simulation controls ----------
  $("walk").addEventListener("click", () => { log("sys", "", "Motion sensor: someone approaches"); wakeScreen(); });
  $("knock").addEventListener("click", () => {
    if (!powered || linkState !== "up") return log("sys", "", "Tamper detected but the station is not connected");
    pub("event/tamper", { v: 1, station: ID, ts: now(), trigger: "tamper", lat: LAT[0], lon: LAT[1], soc: Math.round(soc), source: "adxl345", peak_g: +(1.5 + Math.random() * 2).toFixed(1) });
  });
  $("bang").addEventListener("click", () => {
    if (!powered || linkState !== "up") return log("sys", "", "Impulsive sound detected but the station is not connected");
    pub("event/acoustic", { v: 1, station: ID, ts: now(), trigger: "acoustic", lat: LAT[0], lon: LAT[1], soc: Math.round(soc), peak_db: 108 + Math.round(Math.random() * 8), rise_ms: 3, clip: null });
  });
  $("idle").addEventListener("click", () => {
    if (!powered) return;
    if (linkState === "idle") { log("sys", "", "Woken up (button, motion or SMS)"); connect(); return; }
    if (!client || !client.connected) return;
    if (incident) return log("sys", "", "A station with an open incident stays connected (docs/protocol.md)");
    clearInterval(healthTimer);
    client.publish(T("status"), "idle", { qos: 1, retain: true }, () => {
      log("out", T("status"), "idle");
      const c = client; setLink("idle"); c.end(false, () => log("sys", "", "MQTT closed; modem stays registered on the network"));
    });
  });
  $("cut").addEventListener("click", () => {
    if (powered) {
      powered = false; clearInterval(healthTimer);
      if (pending) { clearInterval(pending.timer); pending = null; }
      // Power loss wipes the screen; the backend still has the incident and gives it back on reboot.
      incident = null; info = null; shownFor = null; $("stInc").textContent = "none";
      $("msgs").innerHTML = ""; $("question").hidden = true;
      if (client) client.end(true);                       // no goodbye: the broker publishes the last will
      setLink("down"); show("off"); ring("off"); strobe(false);
      panic.disabled = true;
      log("sys", "", "Power lost. The broker will announce the last will: offline");
    } else {
      powered = true; panic.disabled = false;
      log("sys", "", "Power restored; station boots and asks the backend for its incident");
      show("off"); ring("off"); connect();
    }
  });

  // ---------- Start ----------
  ring("off"); strobe(false); show("off"); setLink("down"); showBattery();
  $("takeBack").addEventListener("click", () => { claim(); connect(); });
  claim();
  fetch("/api/config").then((r) => r.json()).then((c) => { cfg = c; connect(); })
    .catch(() => log("sys", "", "Can't reach the backend. Is npm start running?"));
})();
