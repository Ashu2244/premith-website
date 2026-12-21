const CAMS = [
  { id: "gate", name: "Main Gate", role: "gate", src: "footage/gate.mp4", poster: "footage/gate.jpg" },
  { id: "class", name: "Class 1", role: "classroom", src: "footage/class.mp4", poster: "footage/class.jpg" },
  { id: "corridor", name: "Corridor", role: "corridor", src: "footage/corridor.mp4", poster: "footage/corridor.jpg" },
  { id: "playground", name: "Playground", role: "playground", src: "footage/playground.mp4", poster: "footage/playground.jpg" },
];

const ZONES = {
  gateLine: { y: 0.68, x1: 0.08, x2: 0.94 },
  teacher: { x: 0.02, y: 0.10, w: 0.38, h: 0.86 },
  students: { x: 0.40, y: 0.26, w: 0.58, h: 0.70 },
  corridor: { x: 0.08, y: 0.30, w: 0.88, h: 0.66 },
  playground: { x: 0.04, y: 0.22, w: 0.92, h: 0.74 },
};

const STORE_KEY = "premith-school-demo-v2";
const $ = (id) => document.getElementById(id);

const state = {
  view: "landing",
  tab: "overview",
  paused: false,
  enhance: true,
  overlay: true,
  demoHours: true,
  fastTimers: true,
  detectorReady: false,
  detectorError: "",
  gate: { in: 0, out: 0 },
  classNow: 0,
  classPeak: 0,
  alerts: [],
  nextId: 1,
  focus: null,
  cams: {},
};

let detector = null;
let pose = null;
let scanIndex = 0;
let lastScan = 0;
let mediaStarted = false;
const posters = {};
const cropCanvas = document.createElement("canvas");

function toast(msg) {
  const el = $("toast");
  el.hidden = false;
  el.textContent = msg;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 2400);
}

function save() {
  localStorage.setItem(STORE_KEY, JSON.stringify({
    gate: state.gate,
    classPeak: state.classPeak,
    alerts: state.alerts.slice(0, 80),
    nextId: state.nextId,
  }));
}

function load() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
    if (!raw) return;
    state.gate = raw.gate || state.gate;
    state.classPeak = raw.classPeak || 0;
    state.alerts = raw.alerts || [];
    state.nextId = raw.nextId || (state.alerts[0]?.id || 0) + 1;
  } catch (_) {}
}

function ruleNow() {
  const now = new Date();
  if (state.demoHours) now.setHours(10, 0, 0, 0);
  return now;
}

function inShift(d = ruleNow()) {
  const m = d.getHours() * 60 + d.getMinutes();
  return m >= 8 * 60 && m < 15 * 60;
}

function teacherWait() {
  return state.fastTimers ? 10000 : 10 * 60 * 1000;
}

function loiterWait() {
  return state.fastTimers ? 12000 : 120000;
}

function camState(id) {
  if (!state.cams[id]) {
    state.cams[id] = {
      people: 0,
      score: 0,
      health: "starting",
      online: false,
      dets: [],
      tracks: [],
      nextTrack: 1,
      teacherSeen: Date.now(),
      teacherAlerted: false,
      teacherPresent: false,
      loiterSince: {},
      zoneOccupiedSince: 0,
      lastAlert: {},
      lyingSince: 0,
      uprightAt: 0,
      fallPose: false,
      lastTime: 0,
      seenAfterHoursAt: 0,
    };
  }
  return state.cams[id];
}

function iou(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a.w * a.h + b.w * b.h - inter;
  return union ? inter / union : 0;
}

function inZone(d, zone, w, h) {
  const cx = (d.x + d.w / 2) / w;
  const cy = (d.y + d.h / 2) / h;
  return cx >= zone.x && cx <= zone.x + zone.w && cy >= zone.y && cy <= zone.y + zone.h;
}

function overlapsZone(d, zone, w, h) {
  const zx = zone.x * w;
  const zy = zone.y * h;
  const zw = zone.w * w;
  const zh = zone.h * h;
  const x1 = Math.max(d.x, zx);
  const y1 = Math.max(d.y, zy);
  const x2 = Math.min(d.x + d.w, zx + zw);
  const y2 = Math.min(d.y + d.h, zy + zh);
  return x2 - x1 > 8 && y2 - y1 > 8;
}

function nms(dets) {
  const sorted = dets.slice().sort((a, b) => b.score - a.score);
  const keep = [];
  sorted.forEach((d) => {
    if (keep.every((k) => iou(k, d) < 0.42)) keep.push(d);
  });
  return keep;
}

function loadPosters() {
  CAMS.forEach((cam) => {
    if (posters[cam.id]) return;
    const img = new Image();
    img.src = cam.poster;
    posters[cam.id] = img;
  });
}

function feedLabel(cam) {
  const st = camState(cam.id);
  const video = $(`vid-${cam.id}`);
  if (st.health === "offline") return "Feed offline";
  if (!video || video.readyState < 2) return "Buffering feed...";
  if (!state.detectorReady && !state.detectorError) return "Loading AI model...";
  if (state.detectorError) return "Live · AI unavailable";
  const n = st.people;
  return `${n} ${n === 1 ? "person" : "people"}`;
}

function teacherBadge() {
  const st = camState("class");
  if (st.teacherPresent) return "Teacher: Present";
  const wait = teacherWait();
  const elapsed = Math.min(wait, Date.now() - st.teacherSeen);
  return `Teacher desk empty (${Math.round(elapsed / 1000)}s / ${Math.round(wait / 1000)}s)`;
}

function ruleStatus(cam) {
  const st = camState(cam.id);
  if (cam.role === "gate") return `Gate Line · in ${state.gate.in} · out ${state.gate.out}${inShift() ? "" : " · after-hours armed"}`;
  if (cam.role === "classroom") return `${teacherBadge()} · Class now ${state.classNow}`;
  if (cam.role === "corridor") {
    const limit = loiterWait();
    const longest = st.zoneOccupiedSince ? Date.now() - st.zoneOccupiedSince : 0;
    if (!inShift()) return "Corridor · after-hours armed";
    if (longest >= limit) return "Loitering watch · lingering";
    if (longest > 0) return `Corridor zone · ${Math.round(longest / 1000)}s / ${Math.round(limit / 1000)}s`;
    return "Corridor watch · clear";
  }
  if (st.fallPose || st.lyingSince) return "Playground · FALL posture";
  return "Playground · upright / clear";
}

function ensureMedia() {
  if (mediaStarted) return;
  mediaStarted = true;
  const bank = $("mediaBank");
  CAMS.forEach((cam) => {
    if ($(`vid-${cam.id}`)) return;
    const video = document.createElement("video");
    video.id = `vid-${cam.id}`;
    video.src = cam.src;
    video.poster = cam.poster;
    video.muted = true;
    video.defaultMuted = true;
    video.loop = true;
    video.playsInline = true;
    video.autoplay = true;
    video.preload = "auto";
    video.setAttribute("playsinline", "");
    video.setAttribute("webkit-playsinline", "");
    bank.appendChild(video);
    camState(cam.id);
    video.addEventListener("loadeddata", () => {
      const st = camState(cam.id);
      if (video.readyState >= 2) {
        st.online = true;
        if (st.health === "starting") st.health = state.detectorReady ? "ok" : "loading-ai";
      }
    });
    video.addEventListener("playing", () => {
      const st = camState(cam.id);
      st.online = true;
      st.health = state.detectorReady ? "ok" : "loading-ai";
    });
    video.addEventListener("waiting", () => {
      const st = camState(cam.id);
      if (st.online) st.health = "buffering";
    });
    video.addEventListener("error", () => {
      const st = camState(cam.id);
      st.online = false;
      st.health = "offline";
    });
    video.play().catch(() => {});
  });
}

function drawSource(cam, ctx, w, h) {
  const video = $(`vid-${cam.id}`);
  if (video && video.readyState >= 2) {
    ctx.drawImage(video, 0, 0, w, h);
    return true;
  }
  const poster = posters[cam.id];
  if (poster && poster.complete && poster.naturalWidth) {
    ctx.drawImage(poster, 0, 0, w, h);
    return true;
  }
  ctx.fillStyle = "#07131c";
  ctx.fillRect(0, 0, w, h);
  return false;
}

function drawLabel(ctx, text, x, y, color) {
  ctx.font = "15px Outfit, sans-serif";
  const width = Math.min(ctx.canvas.width - 16, ctx.measureText(text).width + 12);
  ctx.fillStyle = "rgba(7,19,28,0.78)";
  ctx.fillRect(x, y - 16, width, 20);
  ctx.fillStyle = color;
  ctx.fillText(text, x + 6, y);
}

function drawCam(cam, canvas) {
  const video = $(`vid-${cam.id}`);
  const st = camState(cam.id);
  if (!canvas) return;
  const w = (video && video.videoWidth) || 854;
  const h = (video && video.videoHeight) || 480;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext("2d");
  drawSource(cam, ctx, w, h);
  if (state.enhance) {
    ctx.save();
    ctx.globalCompositeOperation = "overlay";
    ctx.fillStyle = "rgba(255,255,255,0.06)";
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  }
  if (!state.overlay) return;
  ctx.lineWidth = 2;
  ctx.font = "16px Outfit, sans-serif";
  if (cam.role === "gate") {
    const y = h * ZONES.gateLine.y;
    ctx.strokeStyle = "#e2b15a";
    ctx.beginPath();
    ctx.moveTo(w * ZONES.gateLine.x1, y);
    ctx.lineTo(w * ZONES.gateLine.x2, y);
    ctx.stroke();
    drawLabel(ctx, "Gate Line", w * ZONES.gateLine.x1, y - 8, "#e2b15a");
  }
  if (cam.role === "classroom") {
    const t = ZONES.teacher;
    ctx.save();
    ctx.setLineDash([8, 6]);
    ctx.strokeStyle = st.teacherPresent ? "#7ddea0" : "#ff8a7a";
    ctx.strokeRect(w * t.x, h * t.y, w * t.w, h * t.h);
    ctx.restore();
    drawLabel(ctx, "Teacher Desk", w * t.x + 6, h * t.y + 20, st.teacherPresent ? "#7ddea0" : "#ff8a7a");
    drawLabel(ctx, teacherBadge(), w * t.x + 6, h * t.y + 42, "#f4efe4");
    const s = ZONES.students;
    ctx.save();
    ctx.setLineDash([6, 5]);
    ctx.strokeStyle = "#3ecfb2";
    ctx.strokeRect(w * s.x, h * s.y, w * s.w, h * s.h);
    ctx.restore();
    drawLabel(ctx, `Class now ${state.classNow}`, w * s.x + 6, h * s.y + 20, "#3ecfb2");
  }
  if (cam.role === "corridor") {
    const z = ZONES.corridor;
    ctx.save();
    ctx.setLineDash([8, 6]);
    ctx.strokeStyle = "#e2b15a";
    ctx.strokeRect(w * z.x, h * z.y, w * z.w, h * z.h);
    ctx.restore();
    drawLabel(ctx, "Corridor", w * z.x + 6, h * z.y + 20, "#e2b15a");
  }
  if (cam.role === "playground") {
    const z = ZONES.playground;
    ctx.save();
    ctx.setLineDash([8, 6]);
    ctx.strokeStyle = st.fallPose ? "#ff8a7a" : "#e2b15a";
    ctx.strokeRect(w * z.x, h * z.y, w * z.w, h * z.h);
    ctx.restore();
    drawLabel(ctx, st.fallPose ? "Playground · FALL" : "Playground", w * z.x + 6, h * z.y + 20, st.fallPose ? "#ff8a7a" : "#e2b15a");
  }
  st.dets.forEach((d) => {
    ctx.strokeStyle = "#3ecfb2";
    ctx.strokeRect(d.x, d.y, d.w, d.h);
    ctx.fillStyle = "#3ecfb2";
    ctx.fillText(`person ${d.score.toFixed(2)}`, d.x, Math.max(16, d.y - 6));
  });
  ctx.fillStyle = "rgba(7,19,28,0.72)";
  ctx.fillRect(8, 8, 230, 28);
  ctx.fillStyle = "#f4efe4";
  ctx.fillText(feedLabel(cam), 16, 28);
}

function snapshotOf(camId) {
  const canvas = document.createElement("canvas");
  const cam = CAMS.find((c) => c.id === camId);
  drawCam(cam, canvas);
  return canvas.toDataURL("image/jpeg", 0.72);
}

function snapshotPng(camId) {
  const canvas = document.createElement("canvas");
  const cam = CAMS.find((c) => c.id === camId);
  drawCam(cam, canvas);
  const ctx = canvas.getContext("2d");
  const stamp = new Date().toLocaleString();
  ctx.fillStyle = "rgba(7,19,28,0.82)";
  ctx.fillRect(8, canvas.height - 40, Math.min(canvas.width - 16, 420), 30);
  ctx.fillStyle = "#f4efe4";
  ctx.font = "16px Outfit, sans-serif";
  ctx.fillText(`${cam.name} · ${stamp}`, 16, canvas.height - 18);
  return canvas.toDataURL("image/png");
}

function downloadDataUrl(dataUrl, filename) {
  const a = document.createElement("a");
  a.href = dataUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function canAlert(st, kind, waitMs) {
  const last = st.lastAlert[kind] || 0;
  if (Date.now() - last < waitMs) return false;
  st.lastAlert[kind] = Date.now();
  return true;
}

function addAlert(kind, cam, text, score) {
  if (state.paused) return;
  const item = {
    id: state.nextId++,
    kind,
    camera: cam.name,
    camId: cam.id,
    text,
    score: Number(score || 0),
    time: new Date().toISOString(),
    snap: snapshotOf(cam.id),
    feedback: null,
  };
  state.alerts.unshift(item);
  state.alerts = state.alerts.slice(0, 80);
  save();
  toast(`${kind} · ${cam.name}`);
  renderAlerts();
  if (state.tab === "score") renderScore();
}

function updateTracks(st, dets) {
  const used = new Set();
  dets.forEach((d) => {
    let best = null;
    let bestIou = 0.18;
    const cx0 = d.x + d.w / 2;
    const cy0 = d.y + d.h / 2;
    st.tracks.forEach((t) => {
      if (used.has(t.id)) return;
      const v = iou(t, d);
      const dist = Math.hypot((t.cx || 0) - cx0, (t.cy || 0) - cy0);
      if (v > bestIou || (v > 0.05 && dist < 90)) {
        bestIou = Math.max(bestIou, v);
        best = t;
      }
    });
    const cx = d.x + d.w / 2;
    const cy = d.y + d.h / 2;
    if (best) {
      used.add(best.id);
      d.trackId = best.id;
      d.prevCy = best.cy;
      best.x = d.x; best.y = d.y; best.w = d.w; best.h = d.h;
      best.cx = cx; best.cy = cy; best.seen = Date.now();
    } else {
      const id = st.nextTrack++;
      d.trackId = id;
      d.prevCy = cy;
      st.tracks.push({ id, x: d.x, y: d.y, w: d.w, h: d.h, cx, cy, seen: Date.now() });
    }
  });
  st.tracks = st.tracks.filter((t) => Date.now() - t.seen < 2500);
}

function resetCamMotion(st) {
  st.tracks = [];
  st.loiterSince = {};
}

function applyRules(cam, dets, poseLying) {
  const st = camState(cam.id);
  const video = $(`vid-${cam.id}`);
  const h = video.videoHeight || 480;
  const w = video.videoWidth || 854;
  if (video.currentTime + 0.4 < st.lastTime) resetCamMotion(st);
  st.lastTime = video.currentTime;
  updateTracks(st, dets);
  st.dets = dets;
  st.people = dets.length;
  st.score = dets.reduce((m, d) => Math.max(m, d.score), 0);
  st.fallPose = !!poseLying;

  if (cam.role === "gate") {
    dets.forEach((d) => {
      const track = st.tracks.find((t) => t.id === d.trackId);
      if (!track) return;
      const feet = d.y + d.h;
      const line = h * ZONES.gateLine.y;
      const side = feet >= line ? "near" : "far";
      if (track.side && track.side !== side) {
        if (side === "near") state.gate.in += 1;
        else state.gate.out += 1;
      }
      track.side = side;
      track.prevFeet = feet;
    });
    if (!inShift() && dets.length) {
      if (!st.seenAfterHoursAt) st.seenAfterHoursAt = Date.now();
      if (Date.now() - st.seenAfterHoursAt >= 1500 && canAlert(st, "intrusion", 8000)) {
        addAlert("intrusion", cam, "Person seen on Main Gate after hours", st.score);
      }
    } else {
      st.seenAfterHoursAt = 0;
    }
  }

  if (cam.role === "classroom") {
    const students = dets.filter((d) => inZone(d, ZONES.students, w, h));
    state.classNow = students.length;
    state.classPeak = Math.max(state.classPeak, students.length);
    const teacherBusy = dets.some((d) => overlapsZone(d, ZONES.teacher, w, h) && d.h > h * 0.28);
    st.teacherPresent = teacherBusy;
    if (teacherBusy) {
      st.teacherSeen = Date.now();
      st.teacherAlerted = false;
    } else if (inShift()) {
      const wait = teacherWait();
      if (!st.teacherAlerted && Date.now() - st.teacherSeen >= wait && canAlert(st, "no_person", wait)) {
        st.teacherAlerted = true;
        addAlert("no_person", cam, "Teacher is not in Class 1", 0.7);
      }
    }
  }

  if (cam.role === "corridor") {
    const now = Date.now();
    const inCorridor = dets.filter((d) => inZone(d, ZONES.corridor, w, h));
    if (inCorridor.length) {
      if (!st.zoneOccupiedSince) st.zoneOccupiedSince = now;
    } else if (st.zoneOccupiedSince && now - st.zoneOccupiedSince > 1800) {
      st.zoneOccupiedSince = 0;
    }
    const limit = loiterWait();
    const lingering = st.zoneOccupiedSince && now - st.zoneOccupiedSince >= limit;
    if (inShift() && lingering && canAlert(st, "loitering", 15000)) {
      addAlert("loitering", cam, "Loitering on Corridor", st.score);
    }
    if (!inShift() && dets.length) {
      if (!st.seenAfterHoursAt) st.seenAfterHoursAt = Date.now();
      if (Date.now() - st.seenAfterHoursAt >= 1500 && canAlert(st, "intrusion", 8000)) {
        addAlert("intrusion", cam, "Person seen on Corridor after hours", st.score);
      }
    } else if (inShift()) {
      st.seenAfterHoursAt = 0;
    }
  }

  if (cam.role === "playground" && inShift()) {
    if (poseLying) {
      if (!st.lyingSince) st.lyingSince = Date.now();
      const sudden = st.uprightAt && Date.now() - st.uprightAt < 10000;
      if ((sudden || Date.now() - st.lyingSince > 1800) && Date.now() - st.lyingSince > 1200 && canAlert(st, "fall", 20000)) {
        addAlert("fall", cam, "Possible fall on Playground", 0.66);
      }
    } else {
      st.lyingSince = 0;
      if (dets.length) st.uprightAt = Date.now();
    }
  }
  save();
}

async function loadModels() {
  try {
    const vision = await import("https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/+esm");
    const files = await vision.FilesetResolver.forVisionTasks(
      "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/wasm"
    );
    detector = await vision.ObjectDetector.createFromOptions(files, {
      baseOptions: {
        modelAssetPath: "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite",
      },
      scoreThreshold: 0.32,
      categoryAllowlist: ["person"],
      runningMode: "IMAGE",
    });
    pose = await vision.PoseLandmarker.createFromOptions(files, {
      baseOptions: {
        modelAssetPath: "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task",
      },
      runningMode: "IMAGE",
      numPoses: 2,
    });
    state.detectorReady = true;
    CAMS.forEach((cam) => {
      const st = camState(cam.id);
      if (st.online) st.health = "ok";
    });
  } catch (err) {
    state.detectorError = "Detector could not load. Live video still plays.";
  }
}

function boxesFrom(result, ox, oy, sx, sy) {
  return (result.detections || []).map((d) => {
    const box = d.boundingBox;
    return {
      x: ox + box.originX * sx,
      y: oy + box.originY * sy,
      w: box.width * sx,
      h: box.height * sy,
      score: d.categories?.[0]?.score || 0,
    };
  }).filter((d) => d.w * d.h > 280);
}

function detectCloserLook(video) {
  const w = video.videoWidth;
  const h = video.videoHeight;
  const crops = [
    { x: 0.00, y: 0.08, w: 0.42, h: 0.90 },
    { x: 0.40, y: 0.22, w: 0.32, h: 0.72 },
    { x: 0.66, y: 0.22, w: 0.32, h: 0.74 },
  ];
  const dets = boxesFrom(detector.detect(video), 0, 0, 1, 1);
  crops.forEach((crop) => {
    const cw = Math.max(32, Math.round(w * crop.w));
    const ch = Math.max(32, Math.round(h * crop.h));
    cropCanvas.width = cw;
    cropCanvas.height = ch;
    const ctx = cropCanvas.getContext("2d");
    ctx.drawImage(video, w * crop.x, h * crop.y, w * crop.w, h * crop.h, 0, 0, cw, ch);
    const mapped = boxesFrom(detector.detect(cropCanvas), w * crop.x, h * crop.y, (w * crop.w) / cw, (h * crop.h) / ch);
    dets.push(...mapped);
  });
  return nms(dets);
}

function detectCam(cam) {
  const video = $(`vid-${cam.id}`);
  if (!detector || !video || video.readyState < 2) return;
  const dets = cam.role === "classroom" ? detectCloserLook(video) : boxesFrom(detector.detect(video), 0, 0, 1, 1);
  let lying = false;
  if (cam.role === "playground" && pose) {
    const poseResult = pose.detect(video);
    const lm = poseResult.landmarks?.[0];
    if (lm) {
      const shoulder = (lm[11].y + lm[12].y) / 2;
      const hip = (lm[23].y + lm[24].y) / 2;
      const ankle = (lm[27].y + lm[28].y) / 2;
      const wide = Math.abs(lm[11].x - lm[12].x) + Math.abs(lm[23].x - lm[24].x);
      const box = dets[0];
      const flatBox = box ? box.w > box.h * 1.05 : false;
      lying = Math.abs(ankle - shoulder) < 0.14 && Math.abs(hip - shoulder) < 0.08 && wide > 0.10 && (flatBox || Math.abs(lm[11].x - lm[27].x) > 0.14);
    }
  }
  applyRules(cam, dets, lying);
}

function paintStatus(prefix, cam) {
  const el = $(`st-${prefix}-${cam.id}`);
  if (!el) return;
  const label = feedLabel(cam);
  el.textContent = label;
  el.hidden = label !== "Buffering feed..." && label !== "Loading AI model..." && label !== "Feed offline";
}

function renderLanding() {
  CAMS.forEach((c) => {
    drawCam(c, $(`land-${c.id}`));
    paintStatus("land", c);
    const fig = $("landWall").querySelector(`[data-cam="${c.id}"]`);
    if (fig) fig.classList.toggle("live", camState(c.id).online);
  });
  const online = CAMS.filter((c) => camState(c.id).online).length;
  $("landPill").textContent = online ? `${online}/4 cameras live` : "Starting cameras";
  $("landMeta").textContent = online === 4
    ? `Demo Public School · shift 08:00–15:00 · ${state.demoHours ? "demo school hours on" : "after-hours armed"}`
    : "Showing first frames while feeds buffer…";
  $("landKpis").innerHTML = `
    <div class="kpi"><span>Gate in</span><b>${state.gate.in}</b></div>
    <div class="kpi"><span>Gate out</span><b>${state.gate.out}</b></div>
    <div class="kpi"><span>Class now</span><b>${state.classNow}</b></div>
    <div class="kpi"><span>Cameras live</span><b>${online}</b></div>`;
}

function renderDash() {
  $("clock").textContent = new Date().toLocaleTimeString();
  $("statusPill").textContent = state.paused ? "Alerts paused" : (state.detectorReady ? (state.demoHours ? "Live" : "After-hours") : "Loading AI");
  $("siteLine").textContent = `Demo Public School · shift 08:00–15:00 · ${state.demoHours ? "demo hours 10:00" : "after-hours armed"}`;
  $("btnPause").textContent = state.paused ? "Resume alerts" : "Pause alerts";
  $("btnPause2").textContent = $("btnPause").textContent;
  $("btnOverlay").textContent = state.overlay ? "Boxes on" : "Boxes off";
  $("btnEnhance").textContent = state.enhance ? "Enhance on" : "Enhance off";
  $("togEnhance").checked = state.enhance;
  $("togDemo").checked = state.demoHours;
  $("togAfterHours").checked = !state.demoHours;
  $("togOverlay").checked = state.overlay;
  $("togFast").checked = state.fastTimers;
  const online = CAMS.filter((c) => camState(c.id).online).length;
  $("overviewStats").innerHTML = `
    <div class="stat"><span>Gate in</span><b>${state.gate.in}</b></div>
    <div class="stat"><span>Gate out</span><b>${state.gate.out}</b></div>
    <div class="stat"><span>Class now</span><b>${state.classNow}</b></div>
    <div class="stat"><span>Cameras live</span><b>${online}/4</b></div>`;
  $("healthList").innerHTML = CAMS.map((c) => {
    const st = camState(c.id);
    return `<div class="health-row"><span>${c.name}</span><span class="${st.online ? "ok" : "bad"}">${feedLabel(c)}${st.online && state.detectorReady ? ` · ${st.score.toFixed(2)}` : ""}</span></div>`;
  }).join("");
  const filterCam = $("filterCam");
  if (filterCam.options.length === 1) {
    CAMS.forEach((c) => {
      const opt = document.createElement("option");
      opt.value = c.name;
      opt.textContent = c.name;
      filterCam.appendChild(opt);
    });
  }
  CAMS.forEach((c) => {
    drawCam(c, $(`live-${c.id}`));
    paintStatus("live", c);
    const card = $("camGrid").querySelector(`[data-cam="${c.id}"] .cam-meta`);
    if (card) card.textContent = `${feedLabel(c)} · ${ruleStatus(c)}`;
    const tile = $("camGrid").querySelector(`[data-cam="${c.id}"]`);
    if (tile) tile.classList.toggle("live", camState(c.id).online);
  });
  if (state.focus) {
    const cam = CAMS.find((c) => c.id === state.focus);
    drawCam(cam, $("focusCanvas"));
    const st = camState(cam.id);
    $("focusMeta").textContent = `${feedLabel(cam)} · count ${st.people} · ${ruleStatus(cam)}`;
  }
}

function filteredAlerts() {
  const kind = $("filterKind").value;
  const camera = $("filterCam").value;
  return state.alerts.filter((a) => (!kind || a.kind === kind) && (!camera || a.camera === camera));
}

function alertCard(a) {
  return `<article class="alert">
    <h3>${a.kind} · ${a.camera}</h3>
    <p>${a.text} · ${new Date(a.time).toLocaleTimeString()} · score ${Number(a.score).toFixed(2)}${a.feedback ? ` · ${a.feedback}` : ""}</p>
    ${a.snap ? `<img alt="" src="${a.snap}" />` : ""}
    <div class="row">
      <button type="button" data-clip="${a.camId}">Play clip</button>
      <button type="button" data-fb="${a.id}" data-ok="1">Correct</button>
      <button type="button" data-fb="${a.id}" data-ok="0">Wrong</button>
    </div>
  </article>`;
}

function renderAlerts() {
  const rows = filteredAlerts();
  $("alertList").innerHTML = rows.length ? rows.map(alertCard).join("") : `<p class="hint">No alerts yet. Keep the live wall open — rules fire as people move.</p>`;
  $("overviewAlerts").innerHTML = state.alerts.slice(0, 4).map(alertCard).join("") || `<p class="hint">No alerts yet.</p>`;
}

function scorePrecision() {
  const judged = state.alerts.filter((a) => a.feedback);
  const correct = judged.filter((a) => a.feedback === "correct").length;
  return {
    judged,
    correct,
    wrong: judged.filter((a) => a.feedback === "wrong").length,
    precision: judged.length ? (correct / judged.length).toFixed(2) : "",
  };
}

function renderScore() {
  const { correct, wrong, precision } = scorePrecision();
  const kinds = {};
  state.alerts.forEach((a) => { kinds[a.kind] = (kinds[a.kind] || 0) + 1; });
  $("scoreBody").innerHTML = `
    <div class="stats">
      <div class="stat"><span>Gate in</span><b>${state.gate.in}</b></div>
      <div class="stat"><span>Gate out</span><b>${state.gate.out}</b></div>
      <div class="stat"><span>Alerts</span><b>${state.alerts.length}</b></div>
      <div class="stat"><span>Precision</span><b>${precision || "—"}</b></div>
    </div>
    <div class="split">
      <div class="panel"><h2>Class counts</h2><p>Class 1 · latest ${state.classNow}, peak ${state.classPeak}</p></div>
      <div class="panel"><h2>Alert kinds</h2>${Object.entries(kinds).map(([k, n]) => `<p>${k}: ${n}</p>`).join("") || "<p>No alerts today.</p>"}<p>Correct ${correct} · Wrong ${wrong}</p></div>
    </div>`;
}

function answerAsk(q) {
  const text = (q || "").trim().toLowerCase();
  if (!text) return "Ask about gate count, class strength, falls, teacher desk, corridor, or camera health.";
  if (/fall|gir/.test(text)) {
    const rows = state.alerts.filter((a) => a.kind === "fall");
    return rows.length ? `${rows.length} fall alert(s). Last: ${rows[0].text}` : "No fall alerts yet.";
  }
  if (/teacher|desk|shikshak/.test(text)) {
    const rows = state.alerts.filter((a) => a.kind === "no_person");
    return rows.length ? `${rows.length} empty teacher-desk alert(s).` : "No teacher-desk empty alerts yet.";
  }
  if (/loiter|corridor|ghum/.test(text)) {
    const rows = state.alerts.filter((a) => a.kind === "loitering");
    return rows.length ? `${rows.length} loitering alert(s).` : "No corridor loitering alerts yet.";
  }
  if (/intrusion|after|night|ghusa/.test(text)) {
    const rows = state.alerts.filter((a) => a.kind === "intrusion");
    return rows.length ? `${rows.length} intrusion alert(s).` : "No after-hours intrusion alerts yet.";
  }
  if (/health|camera|offline/.test(text)) {
    return "Camera health — " + CAMS.map((c) => `${c.name}: ${feedLabel(c)}`).join("; ");
  }
  if (/class|strength|haziri/.test(text)) {
    return `Class strength — Class 1: ${state.classNow} now (peak ${state.classPeak})`;
  }
  if (/student|kitne|gate|aaye|bacche|count/.test(text)) {
    return `Gate in ${state.gate.in} / out ${state.gate.out}. This is people crossing the gate line, not named students.`;
  }
  return `Gate in ${state.gate.in} / out ${state.gate.out}, alerts ${state.alerts.length}. Try: aaj kitne students aaye?`;
}

function showView(name) {
  state.view = name === "landing" ? "landing" : "dash";
  $("view-landing").hidden = state.view !== "landing";
  $("view-dash").hidden = state.view !== "dash";
  if (state.view === "dash") showTab(name === "landing" ? "overview" : name);
  history.replaceState(null, "", name === "landing" ? "/school/" : `/school/#${name}`);
}

function showTab(name) {
  const titles = { overview: "Overview", live: "Live wall", alerts: "Alerts", score: "Scorecard", ask: "Ask AI", controls: "Controls" };
  state.tab = titles[name] ? name : "overview";
  document.querySelectorAll(".tab").forEach((el) => { el.hidden = el.id !== `tab-${state.tab}`; });
  document.querySelectorAll("#tabs button").forEach((btn) => btn.classList.toggle("on", btn.dataset.tab === state.tab));
  $("pageTitle").textContent = titles[state.tab];
  if (state.tab === "alerts") renderAlerts();
  if (state.tab === "score") renderScore();
}

function openFocus(id) {
  const cam = CAMS.find((c) => c.id === id);
  if (!cam) return;
  state.focus = id;
  $("focusName").textContent = cam.name;
  $("focusMeta").textContent = `${feedLabel(cam)} · count ${camState(id).people} · ${ruleStatus(cam)}`;
  $("focus").hidden = false;
  drawCam(cam, $("focusCanvas"));
}

function closeFocus() {
  $("focus").hidden = true;
  state.focus = null;
}

function setAfterHours(on) {
  state.demoHours = !on;
  CAMS.forEach((cam) => {
    const st = camState(cam.id);
    st.lastAlert.intrusion = 0;
    st.seenAfterHoursAt = 0;
  });
  toast(on ? "After-hours intrusion armed" : "Demo school hours on");
}

function triggerDemo(kind) {
  if (kind === "teacher") {
    addAlert("no_person", CAMS.find((c) => c.id === "class"), "Teacher is not in Class 1", 0.72);
  } else if (kind === "fall") {
    camState("playground").fallPose = true;
    addAlert("fall", CAMS.find((c) => c.id === "playground"), "Possible fall on Playground", 0.68);
  } else if (kind === "intrusion") {
    setAfterHours(true);
    addAlert("intrusion", CAMS.find((c) => c.id === "gate"), "Person seen on Main Gate after hours", 0.74);
  }
}

function tick() {
  CAMS.forEach((cam) => {
    const video = $(`vid-${cam.id}`);
    const st = camState(cam.id);
    if (video && video.readyState >= 2 && !video.paused) {
      st.online = true;
      st.health = state.detectorReady ? "ok" : (state.detectorError ? "ok" : "loading-ai");
    } else if (video && video.readyState < 2 && st.health !== "offline") {
      st.online = false;
      st.health = "starting";
    }
  });
  if (detector && Date.now() - lastScan > 240) {
    detectCam(CAMS[scanIndex % CAMS.length]);
    scanIndex += 1;
    lastScan = Date.now();
  }
  if (state.view === "landing") renderLanding();
  else renderDash();
  requestAnimationFrame(tick);
}

function bindTiles() {
  const openFrom = (el) => {
    const id = el.dataset.cam;
    if (!id) return;
    if (state.view !== "dash") showView("live");
    else if (state.tab !== "live") showTab("live");
    openFocus(id);
  };
  document.querySelectorAll("#landWall [data-cam], #camGrid [data-cam]").forEach((tile) => {
    tile.addEventListener("click", () => openFrom(tile));
    tile.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openFrom(tile);
      }
    });
  });
}

function bind() {
  document.querySelectorAll("[data-open]").forEach((btn) => {
    btn.addEventListener("click", () => showView(btn.dataset.open));
  });
  document.querySelectorAll("#tabs button").forEach((btn) => {
    btn.addEventListener("click", () => showTab(btn.dataset.tab));
  });
  document.querySelectorAll("[data-jump]").forEach((btn) => {
    btn.addEventListener("click", () => showTab(btn.dataset.jump));
  });
  $("btnPause").onclick = $("btnPause2").onclick = () => { state.paused = !state.paused; };
  $("btnOverlay").onclick = () => { state.overlay = !state.overlay; };
  $("btnEnhance").onclick = () => { state.enhance = !state.enhance; };
  $("togEnhance").onchange = () => { state.enhance = $("togEnhance").checked; };
  $("togDemo").onchange = () => { setAfterHours(!$("togDemo").checked); };
  $("togAfterHours").onchange = () => { setAfterHours($("togAfterHours").checked); };
  $("togOverlay").onchange = () => { state.overlay = $("togOverlay").checked; };
  $("togFast").onchange = () => { state.fastTimers = $("togFast").checked; };
  $("filterKind").onchange = $("filterCam").onchange = renderAlerts;
  $("btnCloseFocus").onclick = closeFocus;
  $("focus").addEventListener("click", (e) => { if (e.target === $("focus")) closeFocus(); });
  $("btnCloseClip").onclick = () => { $("clipModal").hidden = true; $("clipPlayer").pause(); };
  $("btnFull").onclick = () => $("focusCanvas").requestFullscreen?.();
  $("btnSnap").onclick = () => {
    if (!state.focus) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    downloadDataUrl(snapshotPng(state.focus), `${state.focus}-snapshot-${stamp}.png`);
    toast("Snapshot saved");
  };
  $("btnAsk").onclick = () => {
    $("askOut").hidden = false;
    $("askOut").textContent = answerAsk($("askInput").value);
  };
  $("askInput").addEventListener("keydown", (e) => { if (e.key === "Enter") $("btnAsk").click(); });
  $("askChips").onclick = (e) => {
    const btn = e.target.closest("[data-q]");
    if (!btn) return;
    $("askInput").value = btn.dataset.q;
    $("btnAsk").click();
  };
  $("btnCsv").onclick = () => {
    const { precision } = scorePrecision();
    const lines = [
      "Gate in,Gate out,Class 1 latest,Class 1 peak,Alerts,Precision",
      `${state.gate.in},${state.gate.out},${state.classNow},${state.classPeak},${state.alerts.length},${precision || "n/a"}`,
    ];
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "school-scorecard.csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast("Scorecard CSV downloaded");
  };
  document.querySelectorAll("[data-demo]").forEach((btn) => {
    btn.addEventListener("click", () => triggerDemo(btn.dataset.demo));
  });
  document.body.addEventListener("click", (e) => {
    const clip = e.target.closest("[data-clip]");
    if (clip) {
      const cam = CAMS.find((c) => c.id === clip.dataset.clip);
      $("clipPlayer").src = cam.src;
      $("clipModal").hidden = false;
      $("clipPlayer").play().catch(() => {});
    }
    const fb = e.target.closest("[data-fb]");
    if (fb) {
      const row = state.alerts.find((a) => String(a.id) === fb.dataset.fb);
      if (!row) return;
      row.feedback = fb.dataset.ok === "1" ? "correct" : "wrong";
      save();
      renderAlerts();
      renderScore();
      toast(row.feedback === "correct" ? "Marked correct" : "Marked wrong");
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && state.focus) closeFocus();
  });
  bindTiles();
}

function startBackground() {
  ensureMedia();
  loadModels();
}

load();
loadPosters();
bind();
const hash = (location.hash || "").replace("#", "");
if (hash) showView(hash);
else showView("landing");
requestAnimationFrame(tick);
if (document.readyState === "complete") startBackground();
else window.addEventListener("load", startBackground, { once: true });
