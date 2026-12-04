// Application wiring: source -> pose -> motion -> shuttle/racket -> render,
// plus recording and the settings sheet.

import { PoseEngine, PersonTracker } from './pose.js';
import { MotionField } from './motion.js';
import { ShuttleTracker, estimateKmh } from './shuttle.js';
import { RacketEstimator } from './racket.js';
import { MotionAnalyzer } from './analysis.js';
import { Renderer } from './render.js';
import { SMOOTH_PRESETS } from './geometry.js';
import { openCamera, openScreen, onStreamEnded, stopStream, waitForVideo, driveFrames } from './camera.js';
import {
  DualRecorder, isSupported as recSupported, pickMime, extFor,
  timestampName, formatDuration, formatBytes,
} from './recorder.js';
import * as Settings from './settings.js';

const $ = (id) => document.getElementById(id);

// ~15 minutes at 30 fps; beyond this the JSON buffer starts costing real memory.
const JSON_FRAME_CAP = 27000;

// Recordings are buffered entirely in memory until they are stopped, so warn
// well before a phone would run out and lose the lot.
const MEM_WARN_BYTES = 450 * 1024 * 1024;

const el = {
  view: $('view'),
  source: $('source'),
  stage: $('stage'),
  startPanel: $('startPanel'),
  loadingPanel: $('loadingPanel'),
  loadingText: $('loadingText'),
  startHint: $('startHint'),
  stageControls: $('stageControls'),
  btnStartCam: $('btnStartCam'),
  btnPickFile: $('btnPickFile'),
  btnStartScreen: $('btnStartScreen'),
  btnSource: $('btnSource'),
  fileInput: $('fileInput'),
  btnRecord: $('btnRecord'),
  btnFlip: $('btnFlip'),
  btnSnap: $('btnSnap'),
  recBadge: $('recBadge'),
  recTime: $('recTime'),
  btnSettings: $('btnSettings'),
  btnCloseSheet: $('btnCloseSheet'),
  sheet: $('sheet'),
  toast: $('toast'),
  clipList: $('clipList'),
  statsPanel: $('statsPanel'),
  heatWhoField: $('heatWhoField'),
  optHeatWho: $('optHeatWho'),
  btnResetStats: $('btnResetStats'),
  meterFps: $('meterFps'),
  meterInfer: $('meterInfer'),
  meterPeople: $('meterPeople'),
  codecNote: $('codecNote'),
  heightField: $('heightField'),
  btnReset: $('btnReset'),
};

const settings = Settings.load();

const state = {
  mode: null,              // 'camera' | 'screen' | 'file'
  detachEnded: null,       // unsubscribes the source's 'ended' listener
  fileUrl: null,           // object URL of a loaded video file, revoked on teardown
  stream: null,
  engine: null,
  engineVariant: null,
  engineLoading: false,
  tracker: new PersonTracker(),
  motion: new MotionField(208),
  shuttle: new ShuttleTracker(),
  racket: new RacketEstimator(),
  analyzer: new MotionAnalyzer(),
  renderer: new Renderer(el.view),
  recorder: new DualRecorder(),
  stopLoop: null,
  frameNo: 0,
  lastPoses: [],
  bodyTrails: new Map(),
  fpsWindow: [],
  lastFrameT: 0,
  recTimer: null,
  jsonFrames: null,
  clips: [],
  inferSamples: [],
  perfHintShown: false,
  heatWhoKey: null,
  statsTimer: null,
};

/* ------------------------------------------------------------------ *
 * UI helpers
 * ------------------------------------------------------------------ */

let toastTimer = null;
function toast(msg, ms = 2600) {
  el.toast.textContent = msg;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.hidden = true; }, ms);
}

function showLoading(text) {
  el.loadingText.textContent = text;
  el.loadingPanel.classList.remove('hidden');
}
function hideLoading() { el.loadingPanel.classList.add('hidden'); }

/** Non-blocking progress line in the top bar, used once the preview is live. */
function setStatus(text) {
  if (text) {
    el.meterInfer.textContent = text;
    el.meterInfer.dataset.status = '1';
  } else {
    delete el.meterInfer.dataset.status;
  }
}

function syncLabels() {
  $('valSmooth').textContent = SMOOTH_PRESETS[settings.smooth]?.label ?? '中';
  $('valThick').textContent = settings.thickness;
  $('valRacketLen').textContent = settings.racketLen.toFixed(1);
  $('valRacketTrail').textContent = settings.racketTrail.toFixed(1);
  $('valSens').textContent = settings.sensitivity;
  $('valShuttleTrail').textContent = settings.shuttleTrail.toFixed(1);
  el.heightField.hidden = !settings.speed;
}

/* ------------------------------------------------------------------ *
 * Source management
 * ------------------------------------------------------------------ */

async function ensureEngine() {
  if (state.engine && state.engineVariant === settings.model) {
    await state.engine.setNumPoses(settings.people);
    return state.engine;
  }
  if (state.engineLoading) return null;
  state.engineLoading = true;
  setStatus('載入姿態模型…');
  try {
    state.engine?.close();
    state.engine = await PoseEngine.create({
      variant: settings.model,
      numPoses: settings.people,
      // Progress goes to the top bar, NOT the full-screen panel: the camera
      // preview is already live by this point and must stay visible.
      onProgress: setStatus,
    });
    state.engineVariant = settings.model;
    state.tracker.reset();
    state.racket.reset();
    state.perfHintShown = false;
    state.inferSamples.length = 0;
    if (state.engine.meta.delegate === 'CPU') {
      toast('GPU 推論不可用，已改用 CPU（速度較慢）。', 4200);
    }
  } catch (err) {
    console.error(err);
    const offline = /fetch|network|load/i.test(err.message ?? '');
    toast(offline
      ? '模型下載失敗，請確認網路連線；離線使用請先執行 npm run badminton:assets。'
      : `模型載入失敗：${err.message}`, 7000);
    state.engine = null;
  } finally {
    state.engineLoading = false;
    setStatus(null);
    hideLoading();   // nothing below should ever leave the overlay up
  }
  return state.engine;
}

async function startCamera() {
  try {
    showLoading('開啟相機…');
    teardownSource();
    state.stream = await openCamera({
      facing: settings.facing,
      height: settings.resolution,
      fps: settings.fps,
      audio: settings.recAudio,
    });
    el.source.srcObject = state.stream;
    el.source.removeAttribute('src');
    el.source.muted = true;
    el.source.loop = false;
    el.source.controls = false;
    await el.source.play();
    await waitForVideo(el.source);
    state.mode = 'camera';
    state.detachEnded = onStreamEnded(state.stream, () => handleSourceEnded('相機連線中斷'));
    onSourceReady();
  } catch (err) {
    console.error(err);
    hideLoading();
    el.startHint.textContent = `無法開啟相機：${err.message}`;
    toast(`無法開啟相機：${err.message}`, 5000);
  }
}

async function startScreen() {
  try {
    showLoading('等待你選擇要擷取的視窗…');
    teardownSource();
    state.stream = await openScreen({ fps: settings.fps });
    el.source.srcObject = state.stream;
    el.source.removeAttribute('src');
    // The captured tab may carry its own audio; muting the preview avoids the
    // feedback loop of hearing it twice while still recording the track.
    el.source.muted = true;
    el.source.loop = false;
    await el.source.play();
    await waitForVideo(el.source);
    state.mode = 'screen';
    // Chrome's own "Stop sharing" bar ends the track behind our back.
    state.detachEnded = onStreamEnded(state.stream, () => handleSourceEnded('螢幕擷取已結束'));
    onSourceReady();
    toast('螢幕擷取中。想量測球速的話，用「球員身高」校正會比相機模式更不準。', 5200);
  } catch (err) {
    hideLoading();
    if (err.name === 'NotAllowedError') return;   // user simply cancelled
    console.error(err);
    toast(`無法擷取螢幕：${err.message}`, 5000);
  }
}

async function startFile(file) {
  try {
    showLoading('載入影片…');
    teardownSource();
    el.source.srcObject = null;
    state.fileUrl = URL.createObjectURL(file);
    el.source.src = state.fileUrl;
    el.source.muted = false;
    el.source.loop = true;
    await el.source.play().catch(() => {});
    await waitForVideo(el.source);
    state.mode = 'file';
    onSourceReady();
    toast('影片模式：可錄製骨架疊加影片（原始影像請直接用原檔）。', 4200);
  } catch (err) {
    console.error(err);
    hideLoading();
    toast(`無法載入影片：${err.message}`, 5000);
  }
}

async function onSourceReady() {
  el.startPanel.classList.add('hidden');
  el.stageControls.hidden = false;
  el.btnFlip.hidden = state.mode !== 'camera';
  resetAnalysis();
  // Start painting immediately. The model takes seconds to download on a
  // phone the first time, and staring at a spinner when the camera is already
  // live feels broken; the skeleton simply appears once the model is ready.
  hideLoading();
  startLoop();
  await ensureEngine();
}

function teardownSource() {
  state.detachEnded?.();
  state.detachEnded = null;
  stopStream(state.stream);
  state.stream = null;
  if (state.fileUrl) {
    URL.revokeObjectURL(state.fileUrl);
    state.fileUrl = null;
  }
}

/**
 * The source went away without us asking: the browser's own "stop sharing"
 * bar, a camera unplugged, iOS suspending the tab.
 *
 * Stopping the recorder FIRST matters. Once the track ends the render loop
 * stops being called, so the canvas freezes on its last frame while
 * MediaRecorder happily keeps encoding it — the timer runs on and the clip
 * fills with a still image. Whatever was captured before the source died is
 * worth keeping, so this saves it rather than discarding it.
 */
async function handleSourceEnded(reason) {
  if (state.recorder.active) {
    toast(`${reason}，已自動停止錄影並保留已錄到的內容。`, 5600);
    await stopRecording();
  } else {
    toast(reason);
  }
  showSourcePicker();
}

function showSourcePicker() {
  if (state.recorder.active) { toast('錄影中無法更換來源。'); return; }
  state.stopLoop?.();
  state.stopLoop = null;
  teardownSource();
  el.source.srcObject = null;
  el.source.removeAttribute('src');
  state.mode = null;
  el.stageControls.hidden = true;
  el.startPanel.classList.remove('hidden');
  state.renderer.clear(false);
}

function resetAnalysis() {
  state.tracker.reset();
  state.racket.reset();
  state.analyzer.reset();
  state.shuttle.resetAll();
  state.bodyTrails.clear();
  state.motion = new MotionField(208);
  state.frameNo = 0;
}

/* ------------------------------------------------------------------ *
 * Main loop
 * ------------------------------------------------------------------ */

function startLoop() {
  state.stopLoop?.();
  state.stopLoop = driveFrames(el.source, onFrame);
}

function onFrame(nowMs) {
  const video = el.source;
  if (!video.videoWidth) return;

  const tSec = nowMs / 1000;
  const dt = state.lastFrameT ? Math.min(0.25, tSec - state.lastFrameT) : 1 / 30;
  state.lastFrameT = tSec;
  state.frameNo++;

  const r = state.renderer;
  if (!r.sync(video, settings.rotate, settings.mirror && state.mode === 'camera')) return;
  const ar = r.vw / r.vh;

  // ---- analysis ------------------------------------------------------
  if (settings.pose && state.engine && state.frameNo % settings.stride === 0) {
    const raw = state.engine.detect(video, nowMs);
    state.lastPoses = state.tracker.update(raw, tSec, ar);
  } else if (!settings.pose) {
    state.lastPoses = [];
  }
  const people = state.lastPoses;

  const needMotion = settings.shuttle || settings.racket;
  if (needMotion) state.motion.update(video, settings.sensitivity);

  let shuttleRes = null;
  if (settings.shuttle) {
    shuttleRes = state.shuttle.update(state.motion, people, tSec, ar, settings.shuttleTrail);
  }

  const rackets = [];
  if (settings.racket) {
    for (const p of people) {
      const res = state.racket.update(p, state.motion, tSec, ar, {
        lengthFactor: settings.racketLen,
        trailSeconds: settings.racketTrail,
        dtSec: dt,
      });
      if (res) rackets.push({ person: p, racket: res });
    }
  }

  if (settings.bodyTrail) {
    const alive = new Set(people.map((p) => p.id));
    for (const p of people) {
      if (!state.bodyTrails.has(p.id)) state.bodyTrails.set(p.id, []);
      state.bodyTrails.get(p.id).push({ x: p.anchor.x, y: p.anchor.y, t: tSec });
    }
    // Trim every trail, not just the visible ones, so a player who walks out
    // of frame does not leave a stale entry behind for the rest of the session.
    for (const [id, trail] of state.bodyTrails) {
      while (trail.length && trail[0].t < tSec - 4) trail.shift();
      if (!trail.length && !alive.has(id)) state.bodyTrails.delete(id);
    }
  }
  const aliveIds = new Set(people.map((p) => p.id));
  state.racket.prune(aliveIds);

  if (settings.analysis) {
    const byPerson = new Map(rackets.map(({ person, racket }) => [person.id, racket]));
    for (const p of people) state.analyzer.update(p, byPerson.get(p.id) ?? null, tSec, ar, dt);
    state.analyzer.prune(aliveIds, tSec);
  }

  // ---- draw ----------------------------------------------------------
  r.clear(settings.skeletonOnly);
  r.begin();
  if (!settings.skeletonOnly) r.drawVideo(video);

  const unit = Math.max(r.vw, r.vh) / 720;
  if (settings.analysis && settings.heatmap) {
    const target = pickHeatTarget(people);
    if (target) r.drawHeatmap(target.heat, target.heatMax);
  }
  if (settings.bodyTrail) {
    for (const p of people) {
      const t = state.bodyTrails.get(p.id);
      if (t) r.drawBodyTrail(t, p.color.line, unit);
    }
  }
  for (const { person, racket } of rackets) r.drawRacket(racket, person.color.line);
  for (const p of people) r.drawPerson(p, { thickness: settings.thickness });
  if (shuttleRes) {
    if (settings.shuttleDebug) r.drawCandidates(shuttleRes.candidates);
    r.drawShuttle(shuttleRes, { now: tSec, trailSeconds: settings.shuttleTrail });
  }
  r.end();

  r.drawHud(buildHud(people, shuttleRes, rackets));

  // ---- capture data ----------------------------------------------------
  if (state.jsonFrames && state.recorder.active) {
    if (state.jsonFrames.length >= JSON_FRAME_CAP) {
      if (state.jsonFrames.length === JSON_FRAME_CAP) {
        toast('動作資料已達上限，停止記錄（影片不受影響）。', 4000);
        state.jsonFrames.push(null);
      }
    } else state.jsonFrames.push({
      t: +(state.recorder.elapsedMs / 1000).toFixed(3),
      poses: people.map((p) => ({
        id: p.id,
        lm: p.lms.map((l) => [+l.x.toFixed(4), +l.y.toFixed(4), +l.z.toFixed(4), +(l.visibility ?? 0).toFixed(2)]),
      })),
      rackets: rackets.map(({ person, racket }) => ({
        id: person.id, side: racket.side,
        head: [+racket.head.x.toFixed(4), +racket.head.y.toFixed(4)],
      })),
      shuttle: shuttleRes?.pos
        ? { x: +shuttleRes.pos.x.toFixed(4), y: +shuttleRes.pos.y.toFixed(4), c: +shuttleRes.confidence.toFixed(2) }
        : null,
    });
  }

  // ---- meters ----------------------------------------------------------
  state.fpsWindow.push(nowMs);
  while (state.fpsWindow.length > 40) state.fpsWindow.shift();
  if (state.engine?.lastInferMs) {
    state.inferSamples.push(state.engine.lastInferMs);
    if (state.inferSamples.length > 60) state.inferSamples.shift();
  }
  if (state.frameNo % 10 === 0) {
    const span = state.fpsWindow.at(-1) - state.fpsWindow[0];
    const fps = span > 0 ? ((state.fpsWindow.length - 1) * 1000) / span : 0;
    el.meterFps.textContent = `${fps.toFixed(0)} fps`;
    if (!el.meterInfer.dataset.status) {
      el.meterInfer.textContent = `${(state.engine?.lastInferMs ?? 0).toFixed(0)} ms`;
    }
    el.meterPeople.textContent = `${people.length} 人`;
    maybeSuggestLighterSettings();
  }
}

/**
 * Inference runs on the render thread, so a slow model does not just lower the
 * frame rate — it freezes the preview. Rather than silently degrading, tell the
 * user once what would fix it and let them choose.
 */
function maybeSuggestLighterSettings() {
  if (state.perfHintShown || state.inferSamples.length < 45) return;
  const sorted = [...state.inferSamples].sort((a, b) => a - b);
  const median = sorted[sorted.length >> 1];
  if (median < 70) return;
  state.perfHintShown = true;
  if (settings.model !== 'lite') {
    toast(`推論耗時 ${median.toFixed(0)} ms，畫面會卡。建議在設定中把模型改為 Lite。`, 6500);
  } else if (settings.stride < 2) {
    toast(`推論耗時 ${median.toFixed(0)} ms。建議把「推論頻率」改為每 2 幀，或降低解析度。`, 6500);
  }
}

/**
 * One heatmap at a time. Overlapping washes from several players read as a
 * single meaningless blur, and the ramp is one hue by design, so it cannot
 * carry identity as well as magnitude.
 */
function pickHeatTarget(people) {
  const stats = [...state.analyzer.players.values()];
  if (!stats.length) return null;
  const wanted = settings.heatWho;
  return stats.find((s) => s.id === wanted) ?? stats[0];
}

function buildHud(people, shuttleRes, rackets) {
  const lines = [];
  if (settings.speed && shuttleRes?.active) {
    const withHeight = people.find((p) => p.bodyHeight);
    if (withHeight) {
      // bodyHeight is the player's height as a fraction of the frame height;
      // dividing the real height by it gives how many metres the frame spans.
      const frameMeters = (settings.playerHeight / 100) / withHeight.bodyHeight;
      const kmh = estimateKmh(shuttleRes.speed, frameMeters);
      if (kmh != null && kmh < 600) lines.push(`羽球 ≈ ${kmh.toFixed(0)} km/h`);
    } else {
      lines.push('球速：需拍到全身');
    }
  }
  if (settings.analysis && settings.heatmap) {
    const t = pickHeatTarget(people);
    const who = people.find((p) => p.id === t?.id);
    if (who) lines.push(`步法熱區：${who.color.name}`);
  }
  for (const { person, racket } of rackets) {
    lines.push(`${person.color.name}：${racket.side === 'right' ? '右' : '左'}手持拍`);
  }
  if (settings.shuttle && settings.shuttleDebug && shuttleRes) {
    const d = shuttleRes.diagnostics.summary();
    lines.push(`候選 ${shuttleRes.candidates.length}（平均 ${d.candidatesPerFrame}）`);
    lines.push(`假設 ${shuttleRes.hypotheses}・鎖定率 ${(d.trackedRate * 100).toFixed(0)}%`);
    lines.push(`確認 ${d.confirmations}・中位長度 ${d.medianTrackFrames} 幀`);
  }
  return lines;
}

/* ------------------------------------------------------------------ *
 * Stats panel
 * ------------------------------------------------------------------ */

const PLAYER_HUES = ['#4fd1c5', '#f472b6', '#fbbf24', '#818cf8'];
const fmt = (v, d = 1) => (v == null ? '—' : v.toFixed(d));

function renderStats() {
  const rows = state.analyzer.summary();
  syncHeatWho(rows);

  if (!rows.length) {
    el.statsPanel.innerHTML = '<p class="note">開始追蹤後這裡會顯示數據。</p>';
    return;
  }

  el.statsPanel.innerHTML = rows.map((r) => {
    const hue = PLAYER_HUES[(r.id - 1) % PLAYER_HUES.length];
    const mmss = `${String(Math.floor(r.seconds / 60)).padStart(2, '0')}:${String(Math.floor(r.seconds % 60)).padStart(2, '0')}`;
    return `
      <div class="pcard">
        <div class="who">
          <span class="swatch" style="background:${hue}"></span>
          <span>球員 ${r.id}</span>
          <span class="dur">${mmss}</span>
        </div>
        <div class="tiles">
          <div class="tile">
            <div class="v">${r.swings}</div>
            <div class="k">揮拍次數</div>
          </div>
          <div class="tile">
            <div class="v">${fmt(r.swingsPerMin, 0)}</div>
            <div class="k">每分鐘揮拍</div>
          </div>
          <div class="tile">
            <div class="v">${fmt(r.avgHeight, 2)}</div>
            <div class="k">平均擊球高度</div>
          </div>
          <div class="tile">
            <div class="v">${fmt(r.comTravel, 0)}<small>身高</small></div>
            <div class="k">重心移動</div>
          </div>
          <div class="tile">
            <div class="v">${fmt(r.spreadX, 1)}<small>身高</small></div>
            <div class="k">左右涵蓋</div>
          </div>
          <div class="tile">
            <div class="v">${fmt(r.spreadY, 1)}<small>身高</small></div>
            <div class="k">前後涵蓋</div>
          </div>
        </div>
        <div class="breakdown">
          <span><b>${r.counts.overhead}</b>高手拍</span>
          <span><b>${r.counts.drive}</b>平抽</span>
          <span><b>${r.counts.underarm}</b>低手拍</span>
        </div>
      </div>`;
  }).join('');
}

/** Keep the heatmap target picker in step with who is actually on court. */
function syncHeatWho(rows) {
  const ids = rows.map((r) => r.id);
  const key = ids.join(',');
  if (key !== state.heatWhoKey) {
    state.heatWhoKey = key;
    el.optHeatWho.innerHTML = ids.map((id) => `<option value="${id}">球員 ${id}</option>`).join('');
    if (!ids.includes(settings.heatWho) && ids.length) {
      settings.heatWho = ids[0];
      Settings.save(settings);
    }
    el.optHeatWho.value = String(settings.heatWho);
  }
  el.heatWhoField.hidden = !(settings.heatmap && ids.length > 1);
}

/* ------------------------------------------------------------------ *
 * Recording
 * ------------------------------------------------------------------ */

function toggleRecord() {
  state.recorder.active ? stopRecording() : startRecording();
}

function startRecording() {
  try {
    state.recorder.start({
      cameraStream: state.stream,
      canvas: el.view,
      raw: settings.recRaw && !!state.stream,   // any live stream, camera or screen
      overlay: settings.recOverlay,
      audio: settings.recAudio,
      bitrate: settings.bitrate,
      fps: settings.fps,
    });
  } catch (err) {
    toast(err.message, 4500);
    return;
  }
  state.jsonFrames = settings.recJson ? [] : null;
  el.btnRecord.classList.add('on');
  el.recBadge.classList.remove('hidden');
  el.btnFlip.disabled = true;
  el.btnSource.disabled = true;
  state.memWarned = false;
  state.recTimer = setInterval(() => {
    const bytes = state.recorder.bufferedBytes;
    el.recTime.textContent = `${formatDuration(state.recorder.elapsedMs)} · ${formatBytes(bytes)}`;
    if (!state.memWarned && bytes > MEM_WARN_BYTES) {
      state.memWarned = true;
      el.recBadge.classList.add('warn');
      toast('錄影已佔用約 ' + formatBytes(bytes) + ' 記憶體。手機上建議先停止存檔，再開始下一段。', 7000);
    }
  }, 250);
}

async function stopRecording() {
  clearInterval(state.recTimer);
  el.btnRecord.classList.remove('on');
  el.recBadge.classList.add('hidden');
  el.recBadge.classList.remove('warn');
  el.btnFlip.hidden = state.mode !== 'camera';
  el.btnSource.disabled = false;
  const results = await state.recorder.stop();
  const stamp = timestampName();

  for (const rres of results) {
    addClip({
      name: `badminton-${stamp}-${rres.kind === 'raw' ? '原始' : '骨架'}.${extFor(rres.mime)}`,
      label: rres.kind === 'raw' ? '原始影像' : '骨架疊加',
      ...rres,
    });
  }

  if (state.jsonFrames?.length) {
    const blob = new Blob([JSON.stringify({
      version: 1,
      createdAt: new Date().toISOString(),
      frame: { width: state.renderer.vw, height: state.renderer.vh },
      model: state.engine?.meta ?? null,
      note: 'landmarks are normalised to the unrotated video frame; MediaPipe Pose 33-point topology',
      analysis: state.analyzer.summary(),
      shuttleDiagnostics: state.shuttle.diagnostics.summary(),
      settings: { ...settings },
      frames: state.jsonFrames.filter(Boolean),
    })], { type: 'application/json' });
    addClip({
      name: `badminton-${stamp}-data.json`,
      label: '動作資料',
      blob, mime: 'application/json', bytes: blob.size,
      url: URL.createObjectURL(blob),
      durationMs: results[0]?.durationMs ?? 0,
    });
  }
  state.jsonFrames = null;

  const failures = state.recorder.failures;
  if (failures.length) {
    console.error('[recorder]', failures);
    toast(`有 ${failures.length} 軌錄影中途失敗，其餘已保留。`, 6000);
  }
  if (!results.length) toast('沒有錄到影片，請確認錄影選項。', 4000);
  else { toast(`已完成 ${results.length} 個檔案，可在設定 → 錄影檔案中下載。`, 4200); openSheet(); }
}

function addClip(clip) {
  state.clips.unshift(clip);
  renderClips();
}

function renderClips() {
  if (!state.clips.length) {
    el.clipList.innerHTML = '<p class="note">尚未有錄影。</p>';
    return;
  }
  el.clipList.innerHTML = '';
  state.clips.forEach((c, i) => {
    const wrap = document.createElement('div');
    wrap.className = 'clip';
    if (c.mime.startsWith('video/')) {
      const v = document.createElement('video');
      v.src = c.url; v.controls = true; v.playsInline = true; v.preload = 'metadata';
      wrap.appendChild(v);
    }
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.innerHTML = `<strong>${c.label}</strong><span>${formatDuration(c.durationMs)} · ${formatBytes(c.bytes)}</span>`;
    const acts = document.createElement('div');
    acts.className = 'acts';
    const a = document.createElement('a');
    a.href = c.url; a.download = c.name; a.textContent = '下載';
    const del = document.createElement('button');
    del.className = 'mini'; del.textContent = '刪除';
    del.onclick = () => { URL.revokeObjectURL(c.url); state.clips.splice(i, 1); renderClips(); };
    acts.append(a, del);
    meta.appendChild(acts);
    wrap.appendChild(meta);
    el.clipList.appendChild(wrap);
  });
}

function snapshot() {
  el.view.toBlob((blob) => {
    if (!blob) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `badminton-${timestampName()}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast('已擷取畫面。');
  }, 'image/png');
}

/* ------------------------------------------------------------------ *
 * Settings sheet
 * ------------------------------------------------------------------ */

function openSheet() {
  el.sheet.classList.add('open');
  el.sheet.setAttribute('aria-hidden', 'false');
  if (settings.analysis) renderStats();
}
function closeSheet() { el.sheet.classList.remove('open'); el.sheet.setAttribute('aria-hidden', 'true'); }

async function onSettingChange(key) {
  syncLabels();
  if (key === 'heatmap' || key === 'analysis') { state.heatWhoKey = null; renderStats(); }
  if (key === 'smooth') state.tracker.setSmoothing(settings.smooth);
  if (key === 'model' || key === 'people') await ensureEngine();
  if ((key === 'facing' || key === 'resolution' || key === 'fps' || key === 'recAudio') && state.mode === 'camera') {
    if (state.recorder.active) { toast('錄影中無法更換相機設定。'); return; }
    await startCamera();
  }
  if (key === 'sensitivity') state.shuttle.resetAll();
}

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */

function boot() {
  Settings.bind(settings, onSettingChange);
  syncLabels();
  state.tracker.setSmoothing(settings.smooth);

  el.btnStartCam.onclick = startCamera;
  el.btnPickFile.onclick = () => el.fileInput.click();
  el.btnStartScreen.onclick = startScreen;
  el.btnSource.onclick = showSourcePicker;
  el.fileInput.onchange = (e) => { const f = e.target.files?.[0]; if (f) startFile(f); };
  el.btnRecord.onclick = toggleRecord;
  el.btnSnap.onclick = snapshot;
  el.btnFlip.onclick = () => {
    if (state.recorder.active) return toast('錄影中無法切換鏡頭。');
    settings.facing = settings.facing === 'user' ? 'environment' : 'user';
    $('optFacing').value = settings.facing;
    Settings.save(settings);
    startCamera();
  };
  el.btnSettings.onclick = openSheet;
  el.btnCloseSheet.onclick = closeSheet;
  el.btnReset.onclick = () => { Settings.reset(); location.reload(); };
  el.btnResetStats.onclick = () => {
    state.analyzer.reset();
    state.heatWhoKey = null;
    renderStats();
    toast('統計已歸零。');
  };

  // The panel is only readable when the sheet is open, so do not pay for it
  // on every frame — four refreshes a second is plenty for numbers people read.
  state.statsTimer = setInterval(() => {
    if (el.sheet.classList.contains('open') && settings.analysis) renderStats();
  }, 250);

  if (!recSupported()) {
    el.codecNote.textContent = '⚠️ 此瀏覽器不支援 MediaRecorder，無法錄影（其他功能可正常使用）。';
  } else {
    const m = pickMime();
    el.codecNote.textContent = `錄影格式：${m || '瀏覽器預設'}（副檔名 .${extFor(m)}）。`;
  }

  if (!navigator.mediaDevices?.getDisplayMedia) {
    el.btnStartScreen.hidden = true;
  }

  if (!window.isSecureContext) {
    el.startHint.textContent = '⚠️ 目前不是安全連線（HTTPS），瀏覽器會拒絕開啟相機。仍可使用「載入影片檔」。';
  }

  window.addEventListener('beforeunload', (e) => {
    if (state.recorder.active) { e.preventDefault(); e.returnValue = ''; }
  });

  // Keep the canvas crisp when the phone rotates.
  window.addEventListener('orientationchange', () => setTimeout(() => state.renderer.sync(el.source, settings.rotate, settings.mirror), 350));
}

boot();
