// Dispatch console: live map, incident queue, stages, quick questions, messages with read receipts,
// and the full timeline of every incident (docs/protocol.md, incident rules 1-7).
const state = { stations: new Map(), incidents: [], selected: null, healthMs: 30000, consoles: 0 };
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const time = (iso) => (iso ? new Date(iso).toLocaleTimeString() : "—");
const ago = (iso) => { const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000)); return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h`; };
const KIND = { alert: "Alert", tamper: "Tamper", acoustic: "Sound" };
const STAGES = ["New", "Acknowledged", "Responding", "Wrapping up", "Closed"];
const isOpen = (i) => i.state !== "Closed";
const slug = (s) => String(s).replace(/\s+/g, "-");
// The next step for each stage, as one clear button.
const NEXT = {
  New: { label: "Acknowledge (Space)", path: "ack" },
  Acknowledged: { label: "Mark responding: help sent", path: "stage", stage: "Responding" },
  Responding: { label: "Mark wrapping up: responders are with the caller", path: "stage", stage: "Wrapping up" },
  "Wrapping up": { label: "Close incident", path: "close" },
};
// Personal, specific messages. The station shows them with the dispatcher's name.
const CANNED = [
  "I'm here with you. Stay near the station if it is safe.",
  "Officers are on their way to you now.",
  "Hold the red button and tell me what happened.",
  "If you can't talk, answer the questions on the screen.",
];
// One-tap questions the caller answers with big buttons on the station.
const QUESTIONS = [
  "Are you being attacked or chased right now?",
  "Are you hurt?",
  "Do you need first aid?",
  "Is the person who hurt you still nearby?",
  "Can you stay at the station safely?",
  "Are you still at the station?",
];

// The dispatcher's name goes to the caller ("Jordan from UCF dispatch has your alert"). No login in SD1.
let me = "Dispatcher";
try { me = localStorage.getItem("beacon-dispatcher") || me; } catch {}
$("meName").value = me;
$("meName").addEventListener("change", () => {
  me = $("meName").value.trim() || "Dispatcher";
  try { localStorage.setItem("beacon-dispatcher", me); } catch {}
  send({ type: "hello", name: me });
});

// ---------- Map ----------
// Vector basemap drawn by MapLibre with our dark style (map_style.js). The map is created on the
// first snapshot so it opens framed on the stations in config/stations.json, wherever they are.
// Station pins are HTML markers so they keep the console's alert styling.
let map = null, mapReady = false;
const markers = new Map();
let safety = [];
const mapNote = (text) => { const n = $("mapNote"); n.textContent = text || ""; n.hidden = !text; };

function stationBounds() {
  const pts = [...state.stations.values()].filter((s) => s.lat != null);
  if (!pts.length) return null;
  const lons = pts.map((s) => s.lon), lats = pts.map((s) => s.lat);
  return [[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]];
}
function fitStations(animate) {
  const b = stationBounds();
  if (map && b) map.fitBounds(b, { padding: 90, maxZoom: 17, duration: animate ? 800 : 0 });
}
function initMap() {
  if (map || !stationBounds()) return;
  try {
    map = new maplibregl.Map({
      container: "map", style: BEACON_STYLE, bounds: stationBounds(), fitBoundsOptions: { padding: 90, maxZoom: 17 },
      pitch: 45, bearing: -15, maxPitch: 70, attributionControl: false,
    });
  } catch (e) {
    mapNote("This browser cannot draw the map (WebGL is turned off). Alerts, stations and messages still work.");
    return;
  }
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "top-right");
  map.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution:
    '<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> © <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a> © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap contributors</a>' }));
  map.on("load", () => { mapReady = true; drawSafety(); });
  map.on("error", (e) => {
    if (/fetch|network|ajax|load/i.test(String(e.error?.message))) mapNote("Map tiles are not loading. Check the internet connection; alerts and messages still work.");
  });
  map.on("sourcedata", (e) => { if (e.sourceId === "omt" && e.tile) mapNote(""); }); // a basemap tile arrived
}

function pinClass(st) {
  const open = state.incidents.some((i) => i.station === st.id && isOpen(i));
  if (open) return "alert";
  if (st.fault) return "fault";
  return st.status;
}
function drawMarker(st) {
  if (!map || st.lat == null) return;
  if (!markers.has(st.id)) {
    const el = document.createElement("div");
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const inc = state.incidents.find((i) => i.station === st.id && isOpen(i));
      if (inc) select(inc.id);
    });
    markers.set(st.id, { el, m: new maplibregl.Marker({ element: el, anchor: "left", offset: [-9, 0] }).setLngLat([st.lon, st.lat]).addTo(map) });
  }
  const { el } = markers.get(st.id), cls = pinClass(st);
  el.className = `pin-wrap ${cls}`;
  el.title = `${st.name} · ${st.status}`;
  el.innerHTML = `<div class="pin ${esc(cls)}"></div><span class="pin-tag">${esc(st.name)}</span>`;
}

// AEDs and emergency phones from the backend's landmark lookup; vector tiles rarely include them.
function drawSafety() {
  if (!mapReady) return;
  const data = { type: "FeatureCollection", features: safety.map((p) => ({ type: "Feature", geometry: { type: "Point", coordinates: [p.lon, p.lat] }, properties: { name: p.name, cat: p.cat } })) };
  if (map.getSource("safety")) return map.getSource("safety").setData(data);
  map.addSource("safety", { type: "geojson", data });
  map.addLayer({ id: "safety-dot", type: "circle", source: "safety", minzoom: 15,
    paint: { "circle-radius": 6, "circle-color": ["match", ["get", "cat"], "aed", "#ff5a6e", "#3ccf8e"], "circle-stroke-color": "#fff", "circle-stroke-width": 1.5 } });
  map.addLayer({ id: "safety-label", type: "symbol", source: "safety", minzoom: 16.5,
    layout: { "text-field": ["get", "name"], "text-font": ["Noto Sans Bold"], "text-size": 11, "text-anchor": "left", "text-offset": [0.9, 0] },
    paint: { "text-color": ["match", ["get", "cat"], "aed", "#ff8a98", "#7fe3b3"], "text-halo-color": "#1d2025", "text-halo-width": 1.5 } });
}
fetch("/api/landmarks").then((r) => r.json()).then((d) => { safety = d.safety || []; drawSafety(); }).catch(() => {});
$("fitBtn").addEventListener("click", () => fitStations(true));

// ---------- Sound (browsers allow it after the first click) ----------
let audio = null;
document.addEventListener("click", () => { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); }, { once: true });
function beep(times = 2, freq = 880) {
  if (!audio) return;
  for (let n = 0; n < times; n++) {
    const o = audio.createOscillator(), g = audio.createGain();
    o.frequency.value = freq; g.gain.value = 0.08;
    o.connect(g).connect(audio.destination);
    const t = audio.currentTime + n * 0.25;
    o.start(t); o.stop(t + 0.15);
  }
}

// ---------- Ordering: most urgent first ----------
const KIND_RANK = { alert: 0, tamper: 1, acoustic: 2 };
function byUrgency(a, b) {
  if (isOpen(a) !== isOpen(b)) return isOpen(a) ? -1 : 1;
  if (!isOpen(a)) return Date.parse(b.createdAt) - Date.parse(a.createdAt);        // closed: newest first
  if ((a.state === "New") !== (b.state === "New")) return a.state === "New" ? -1 : 1;
  if (KIND_RANK[a.kind] !== KIND_RANK[b.kind]) return KIND_RANK[a.kind] - KIND_RANK[b.kind];
  if ((b.presses || 0) !== (a.presses || 0)) return (b.presses || 0) - (a.presses || 0);
  return Date.parse(a.createdAt) - Date.parse(b.createdAt);                         // then the one waiting longest
}
const shown = () => state.incidents.filter((i) => !i.mergedInto).sort(byUrgency);

// ---------- Rendering ----------
function renderIncidents() {
  const box = $("incidents");
  const list = shown();
  if (!list.length) { box.innerHTML = `<p class="empty">No incidents yet. Press the red button on the station screen to raise one.</p>`; }
  else box.innerHTML = list.slice(0, 40).map((i) => {
    const st = state.stations.get(i.station) || { name: i.station };
    return `<button class="inc ${i.state === "New" ? "new" : ""} ${isOpen(i) ? "" : "resolved"} ${state.selected === i.id ? "sel" : ""}" data-id="${esc(i.id)}">
      <span class="badge ${esc(i.kind)}">${KIND[i.kind] || esc(i.kind)}</span>
      <span class="who">${esc(st.name)}</span>
      <span class="when">${time(i.createdAt)}</span>
      <span class="sub">${esc(i.id)} · <span class="pill s-${slug(i.state)}">${esc(i.state)}</span>
        ${i.presses > 1 ? `<span class="chip press">pressed ${i.presses}×</span>` : ""}
        ${i.linkedTo && isOpen(i) ? `<span class="chip link">follow-up?</span>` : ""}
        ${i.noDispatcher && i.state === "New" ? `<span class="chip warn">no dispatcher was online</span>` : ""}</span>
    </button>`;
  }).join("");
  const open = list.filter(isOpen).length;
  $("openCount").textContent = `${open} open`;
  $("openCount").classList.toggle("hot", list.some((i) => i.state === "New"));
}

function renderStations() {
  $("stations").innerHTML = [...state.stations.values()].map((s) => {
    const h = s.health;
    const meta = h ? `${h.soc}% · ${h.batt_v} V · ${h.rssi_dbm} dBm · ${h.temp_c} °C` : "no health report yet";
    return `<div class="st"><span class="dot ${s.fault ? "fault" : esc(s.status)}"></span><strong>${esc(s.name)}</strong><span class="pill">${esc(s.status)}</span>
      <span class="meta">${meta}${s.lastHealthAt ? " · " + time(s.lastHealthAt) : ""}</span>
      ${s.fault ? `<span class="fault-msg">${esc(s.fault)}</span>` : ""}</div>`;
  }).join("");
  for (const s of state.stations.values()) drawMarker(s);
}

// Stage stepper: where this incident is, at a glance.
function stepper(i) {
  const at = STAGES.indexOf(i.state);
  const label = { Acknowledged: "Acknowl&shy;edged", Responding: "Respond&shy;ing" };   // soft hyphens so labels fit
  return `<ol class="stepper">${STAGES.map((s, n) => `<li class="${n < at ? "done" : n === at ? "now" : ""}">${label[s] || esc(s)}</li>`).join("")}</ol>`;
}

function banners(i, st) {
  const out = [];
  if (isOpen(i) && st.status === "offline") out.push(`<div class="note-bar amber">Lost contact with the station. It keeps the incident and picks it up again when it reconnects.</div>`);
  if (i.noDispatcher && i.state === "New") out.push(`<div class="note-bar red">This alert arrived while no dispatcher was online (${ago(i.createdAt)} ago).</div>`);
  if (i.linkedTo && isOpen(i)) {
    const prev = state.incidents.find((x) => x.id === i.linkedTo);
    const gap = prev?.closedAt ? Math.round((Date.parse(i.createdAt) - Date.parse(prev.closedAt)) / 1000) : null;
    out.push(`<div class="note-bar blue"><div>Pressed ${gap != null ? (gap < 120 ? gap + " s" : Math.round(gap / 60) + " min") : "soon"} after <b>${esc(i.linkedTo)}</b> was closed. Same person?</div>
      <div class="row"><button class="btn" id="mergeBtn">Same person: merge into ${esc(i.linkedTo)}</button><button class="btn ghost" id="unlinkBtn">Different emergency</button></div></div>`);
  }
  const lastDispatch = [...i.messages].reverse().find((m) => m.from === "dispatch");
  if (isOpen(i) && i.presses > 1 && (!lastDispatch || Date.parse(i.lastTriggerAt) > Date.parse(lastDispatch.at)))
    out.push(`<div class="note-bar red pulse">Pressed again: <b>${i.presses}×</b>, last ${ago(i.lastTriggerAt)} ago. Answer the caller.</div>`);
  return out.join("");
}

function chatHtml(i) {
  const msgs = i.messages.map((m) => {
    if (m.from === "dispatch") {
      const receipt = m.shownAt ? `Seen ${time(m.shownAt)} ✓` : "Sent";
      const q = m.kind === "question" ? `<span class="q-tag">Question</span>` : "";
      const ans = m.kind === "question" ? (m.answer ? `<span class="answer">Answer: <b>${esc(m.answer)}</b></span>` : `<span class="answer dim">Waiting for an answer</span>`) : "";
      return `<div class="msg dispatch"><small>${esc(m.by || "Dispatcher")} · ${time(m.at)} · ${receipt}</small>${q}${esc(m.text)}${ans}</div>`;
    }
    const q = m.answers && i.messages.find((x) => x.id === m.answers);
    return `<div class="msg station"><small>Caller · ${time(m.at)}${m.readAt ? ` · read by ${esc(m.readBy)}` : ""}</small>${q ? `<span class="q-tag">Answer to: ${esc(q.text)}</span>` : ""}${esc(m.text)}</div>`;
  });
  return msgs.length ? msgs.join("") : `<p class="empty">No messages yet. Ask a quick question or send a message; the caller sees your name.</p>`;
}

function renderDetail() {
  const box = $("detail");
  const prev = $("msgInput"); const draft = prev ? prev.value : ""; const hadFocus = prev && document.activeElement === prev;
  const asQ = $("asQuestion")?.checked || false;
  const tlOpen = $("tl")?.open || false;
  const i = state.incidents.find((x) => x.id === state.selected);
  if (!i) { box.innerHTML = `<div class="placeholder"><h2>No incident selected</h2><p>New alerts open here automatically. Acknowledge first, then talk to the caller.</p></div>`; return; }
  if (i.mergedInto) { state.selected = i.mergedInto; return renderDetail(); }
  const st = state.stations.get(i.station) || { name: i.station };
  const d = i.data || {};
  const b = i.battery || (d.soc != null ? { soc: d.soc, batt_v: d.batt_v } : null);
  const trig = Object.entries(i.triggers || {}).map(([k, n]) => `${k} ×${n}`).join(", ") || i.trigger;
  const next = NEXT[i.state];
  box.innerHTML = `
    <div class="d-head"><span class="badge ${esc(i.kind)}">${KIND[i.kind] || esc(i.kind)}</span><h3>${esc(st.name)}</h3><span class="pill s-${slug(i.state)}">${esc(i.state)}</span></div>
    ${stepper(i)}
    <div id="timer" class="timer ${i.state === "New" ? "" : "ok"}"></div>
    ${banners(i, st)}
    ${whereCard(i.place || st.place, i, d)}
    <dl class="d-grid">
      <dt>Incident</dt><dd>${esc(i.id)}${i.linkedTo ? ` · linked to ${esc(i.linkedTo)}` : ""}</dd>
      <dt>Triggers</dt><dd>${esc(trig)}</dd>
      <dt>Battery</dt><dd class="${b && b.soc < 20 ? "low" : ""}">${b ? `${b.soc}% · ${b.batt_v} V` : "—"}</dd>
      <dt>Signal</dt><dd>${d.rssi_dbm != null ? d.rssi_dbm + " dBm" : "—"}</dd>
    </dl>
    <div class="chat" id="chat">${chatHtml(i)}</div>
    <div class="actions">
      ${next ? `<button class="btn primary" id="nextBtn" data-path="${next.path}" data-stage="${next.stage || ""}">${esc(next.label)}</button>` : `<p class="empty">Closed ${time(i.closedAt)}.</p>`}
      ${isOpen(i) ? `
        <div class="quick"><h2>Quick questions <small>(caller taps Yes or No)</small></h2>
          ${QUESTIONS.map((q, n) => `<button class="btn ghost" data-q="${n}">${esc(q)}</button>`).join("")}</div>
        <div class="canned"><h2>Messages</h2>${CANNED.map((c, n) => `<button class="btn ghost" data-canned="${n}">${esc(c)}</button>`).join("")}</div>
        <form class="send" id="sendForm">
          <input id="msgInput" maxlength="280" placeholder="Type a message or a question" autocomplete="off">
          <button class="btn" type="submit">Send</button>
          <label class="asq"><input type="checkbox" id="asQuestion"> Ask as a Yes / No question</label>
        </form>
        ${i.state !== "Wrapping up" ? `<button class="btn ghost danger" id="closeBtn">Close incident now</button>` : ""}` : ""}
      <details class="timeline" id="tl"><summary>Full timeline (${i.timeline.length} events)</summary>
        <ol>${i.timeline.map((e) => `<li class="t-${esc(e.type)}"><time>${time(e.at)}</time>${esc(e.text)}</li>`).join("")}</ol>
      </details>
    </div>`;
  const chat = $("chat"); chat.scrollTop = chat.scrollHeight;
  const inp = $("msgInput"); if (inp && draft) inp.value = draft; if (inp && hadFocus) inp.focus();
  if ($("asQuestion")) $("asQuestion").checked = asQ;
  if ($("tl")) $("tl").open = tlOpen;
  tick();
}

// Where it is, in words first: the nearest landmark, the road, the nearest AED and police.
// Coordinates stay at the bottom for the record.
function whereCard(p, i, d) {
  const coords = `${i.lat?.toFixed?.(5) ?? "—"}, ${i.lon?.toFixed?.(5) ?? "—"}${d.loc_src ? " · " + esc(d.loc_src) : ""}`;
  if (!p) return `<div class="where"><div class="where-head">Location</div><div class="where-dim">Landmarks not loaded yet. Showing coordinates.</div><div class="where-coords">${coords}</div></div>`;
  return `<div class="where">
    <div class="where-head">${esc(p.headline || "No named landmark within 300 m")}</div>
    ${p.road ? `<div class="where-road">${esc(p.road)}</div>` : ""}
    <dl class="where-grid">
      <dt>Nearest AED</dt><dd>${esc(p.aed || "None mapped nearby")}</dd>
      <dt>Police</dt><dd>${esc(p.police || "None in the search area")}</dd>
      ${p.around?.length ? `<dt>Also near</dt><dd>${p.around.slice(0, 3).map(esc).join("<br>")}</dd>` : ""}
    </dl>
    <div class="where-coords">${coords}</div>
  </div>`;
}

function renderAll() { renderIncidents(); renderStations(); renderDetail(); }

function tick() {
  $("clock").textContent = new Date().toLocaleTimeString();
  const i = state.incidents.find((x) => x.id === state.selected);
  const el = $("timer");
  if (!i || !el) return;
  if (i.state === "New") {
    const s = Math.floor((Date.now() - Date.parse(i.createdAt)) / 1000);
    el.textContent = `Waiting ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  } else if (i.ackAt) {
    el.textContent = `Acknowledged by ${i.dispatcher || "a dispatcher"} in ${Math.round((Date.parse(i.ackAt) - Date.parse(i.createdAt)) / 1000)} s`;
  } else el.textContent = "";
}
setInterval(tick, 1000);

function select(id) { state.selected = id; renderIncidents(); renderDetail(); sendPresence(); }

// ---------- Actions ----------
async function act(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: me, ...(body || {}) }) });
  if (!r.ok) alert((await r.json()).error || "Request failed");
}
document.addEventListener("click", (e) => {
  const inc = e.target.closest(".inc"); if (inc) return select(inc.dataset.id);
  const id = state.selected;
  const t = e.target.closest("button"); if (!t) return;
  if (t.id === "nextBtn") act(`/api/incidents/${id}/${t.dataset.path}`, t.dataset.stage ? { stage: t.dataset.stage } : {});
  if (t.id === "closeBtn") act(`/api/incidents/${id}/close`);
  if (t.id === "mergeBtn") act(`/api/incidents/${id}/merge`);
  if (t.id === "unlinkBtn") act(`/api/incidents/${id}/unlink`);
  if (t.dataset.canned) act(`/api/incidents/${id}/message`, { text: CANNED[t.dataset.canned] });
  if (t.dataset.q) act(`/api/incidents/${id}/message`, { text: QUESTIONS[t.dataset.q], options: ["Yes", "No"] });
});
document.addEventListener("submit", (e) => {
  if (e.target.id !== "sendForm") return;
  e.preventDefault();
  const input = $("msgInput"); const text = input.value.trim(); if (!text) return;
  act(`/api/incidents/${state.selected}/message`, $("asQuestion").checked ? { text, options: ["Yes", "No"] } : { text });
  input.value = ""; $("asQuestion").checked = false;
});
document.addEventListener("keydown", (e) => {
  if (e.code === "Space" && document.activeElement?.tagName !== "INPUT" && $("nextBtn")?.dataset.path === "ack") { e.preventDefault(); $("nextBtn").click(); }
});
// "Jordan is typing…" on the station, only while the dispatcher really is.
let lastTyping = 0;
document.addEventListener("input", (e) => {
  if (e.target.id !== "msgInput" || Date.now() - lastTyping < 1500) return;
  lastTyping = Date.now(); sendPresence(true);
});
document.addEventListener("visibilitychange", () => sendPresence());

// ---------- Live connection ----------
let ws = null;
function send(obj) { if (ws?.readyState === 1) ws.send(JSON.stringify(obj)); }
function sendPresence(typing = false) { send({ type: "presence", incident: state.selected, typing, visible: document.visibilityState === "visible" }); }
let warnTimer = null;
function warn(text) { $("warn").textContent = text; $("warn").hidden = false; clearTimeout(warnTimer); warnTimer = setTimeout(() => { $("warn").hidden = true; }, 30000); }

function connect() {
  ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  ws.onopen = () => { $("conn").textContent = "Live"; $("conn").className = "conn up"; send({ type: "hello", name: me }); sendPresence(); };
  ws.onclose = () => { $("conn").textContent = "Reconnecting…"; $("conn").className = "conn down"; setTimeout(connect, 2000); };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "snapshot") {
      state.stations = new Map(msg.stations.map((s) => [s.id, s]));
      state.incidents = msg.incidents; state.healthMs = msg.healthMs;
      initMap();
      if (!state.incidents.some((i) => i.id === state.selected)) state.selected = shown().find(isOpen)?.id || null;
      renderAll(); sendPresence();
    } else if (msg.type === "station") {
      state.stations.set(msg.station.id, msg.station); renderStations();
      if (state.incidents.some((i) => i.station === msg.station.id && i.id === state.selected)) renderDetail();
    } else if (msg.type === "landmarks") {
      safety = msg.safety || []; drawSafety();
    } else if (msg.type === "warning") {
      warn(msg.text);
    } else if (msg.type === "consoles") {
      state.consoles = msg.count;
    } else if (msg.type === "incident") {
      const n = msg.incident;
      const idx = state.incidents.findIndex((i) => i.id === n.id);
      if (idx >= 0) {
        state.incidents[idx] = n;
        if (msg.repeat) beep(3, 990);                  // pressed again / another trigger: louder
        else if (msg.reply) beep(1, 660);              // the caller answered
      } else {
        state.incidents.unshift(n); beep();
        const cur = state.incidents.find((i) => i.id === state.selected);
        if (!cur || !isOpen(cur) || (n.kind === "alert" && cur.state !== "New")) state.selected = n.id;
        const st = state.stations.get(n.station);
        if (map && st?.lat != null && n.id === state.selected)
          map.flyTo({ center: [st.lon, st.lat], zoom: Math.max(map.getZoom(), 17.5), duration: 900 });
        sendPresence();
      }
      renderAll();
    }
  };
}
connect();
