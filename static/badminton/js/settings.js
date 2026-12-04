// Settings: a plain object mirrored into localStorage and bound to the DOM by
// element id. Each entry declares the element id, the kind of control, and a
// default; everything else (load, save, wiring, reset) is generic.

const KEY = 'badminton-pose-settings-v1';

export const SCHEMA = {
  facing:        { el: 'optFacing',        kind: 'value',   def: 'environment', values: ['environment', 'user'] },
  resolution:    { el: 'optRes',           kind: 'number',  def: 960, values: [640, 960, 1280, 1920] },
  fps:           { el: 'optFps',           kind: 'number',  def: 30, values: [30, 60] },
  rotate:        { el: 'optRotate',        kind: 'number',  def: 0, values: [0, 90, 180, 270] },
  mirror:        { el: 'optMirror',        kind: 'checked', def: false },

  pose:          { el: 'optPose',          kind: 'checked', def: true },
  model:         { el: 'optModel',         kind: 'value',   def: 'full', values: ['lite', 'full', 'heavy'] },
  people:        { el: 'optPeople',        kind: 'number',  def: 2, min: 1, max: 4 },
  stride:        { el: 'optStride',        kind: 'number',  def: 1, min: 1, max: 3 },
  smooth:        { el: 'optSmooth',        kind: 'number',  def: 2, min: 0, max: 4 },
  thickness:     { el: 'optThick',         kind: 'number',  def: 4, min: 1, max: 10 },
  bodyTrail:     { el: 'optTraceBody',     kind: 'checked', def: false },

  racket:        { el: 'optRacket',        kind: 'checked', def: true },
  racketLen:     { el: 'optRacketLen',     kind: 'number',  def: 1.7, min: 0.8, max: 3.0 },
  racketTrail:   { el: 'optRacketTrail',   kind: 'number',  def: 0.8, min: 0.2, max: 3 },

  shuttle:       { el: 'optShuttle',       kind: 'checked', def: true },
  sensitivity:   { el: 'optSens',          kind: 'number',  def: 18, min: 6, max: 40 },
  shuttleTrail:  { el: 'optShuttleTrail',  kind: 'number',  def: 1.5, min: 0.3, max: 5 },
  shuttleDebug:  { el: 'optShuttleDebug',  kind: 'checked', def: false },
  speed:         { el: 'optSpeed',         kind: 'checked', def: false },
  playerHeight:  { el: 'optHeight',        kind: 'number',  def: 150, min: 90, max: 210 },

  analysis:      { el: 'optAnalysis',      kind: 'checked', def: true },
  heatmap:       { el: 'optHeatmap',       kind: 'checked', def: false },
  heatWho:       { el: 'optHeatWho',       kind: 'number',  def: 0, min: 0, max: 9999 },

  recRaw:        { el: 'optRecRaw',        kind: 'checked', def: true },
  recOverlay:    { el: 'optRecOverlay',    kind: 'checked', def: true },
  recAudio:      { el: 'optRecAudio',      kind: 'checked', def: true },
  skeletonOnly:  { el: 'optSkeletonOnly',  kind: 'checked', def: false },
  bitrate:       { el: 'optBitrate',       kind: 'number',  def: 8e6, values: [4e6, 8e6, 16e6] },
  recJson:       { el: 'optRecJson',       kind: 'checked', def: false },
};

export function defaults() {
  const o = {};
  for (const [k, s] of Object.entries(SCHEMA)) o[k] = s.def;
  return o;
}

/**
 * Coerce stored settings back onto the schema, falling back to the default
 * for anything that does not fit.
 *
 * Stored settings outlive the code that wrote them. A value saved under an
 * older schema — or edited by hand, or left as an empty string by a cleared
 * number field — used to flow straight into the app, where a number that
 * turned out to be a string threw on `.toFixed()` during start-up. That
 * takes the whole app down before the settings panel exists to reset it, so
 * the one safe moment to check is here.
 */
export function sanitize(raw) {
  const out = defaults();
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, spec] of Object.entries(SCHEMA)) {
    if (!(key in raw)) continue;
    const v = raw[key];
    if (spec.kind === 'checked') {
      if (typeof v === 'boolean') out[key] = v;
      continue;
    }
    if (spec.kind === 'number') {
      // Number(null), Number('') and Number([]) are all 0, which is a legal
      // value for several of these settings — so a missing or blank field
      // would quietly read as a deliberate zero. Only a real number, or a
      // non-blank string that parses as one, counts.
      let n = NaN;
      if (typeof v === 'number') n = v;
      else if (typeof v === 'string' && v.trim() !== '') n = Number(v);
      if (!Number.isFinite(n)) continue;
      if (spec.values && !spec.values.includes(n)) continue;
      if (spec.min !== undefined) n = Math.max(spec.min, n);
      if (spec.max !== undefined) n = Math.min(spec.max, n);
      out[key] = n;
      continue;
    }
    if (typeof v === 'string' && v && (!spec.values || spec.values.includes(v))) {
      out[key] = v;
    }
  }
  return out;
}

export function load() {
  try {
    const raw = localStorage.getItem(KEY);
    return sanitize(raw ? JSON.parse(raw) : null);
  } catch {
    // storage blocked, or stored JSON is corrupt — defaults are fine
    return defaults();
  }
}

export function save(settings) {
  try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch { /* noop */ }
}

/** Push settings into the DOM, then listen for changes. */
export function bind(settings, onChange) {
  for (const [key, s] of Object.entries(SCHEMA)) {
    const el = document.getElementById(s.el);
    if (!el) continue;
    if (s.kind === 'checked') el.checked = !!settings[key];
    else el.value = String(settings[key]);

    const handler = () => {
      settings[key] = s.kind === 'checked' ? el.checked
        : s.kind === 'number' ? Number(el.value)
        : el.value;
      save(settings);
      onChange(key, settings[key]);
    };
    el.addEventListener('change', handler);
    if (el.type === 'range') el.addEventListener('input', handler);
  }
}

export function reset() {
  try { localStorage.removeItem(KEY); } catch { /* noop */ }
}
