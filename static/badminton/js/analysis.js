// Stroke and footwork analysis, derived from the skeleton alone.
//
// Everything here is normalised by the player's own body height, not by the
// frame, so a child near the camera and a coach at the back of the court are
// measured on the same scale. That is the whole reason these numbers are worth
// reading: raw pixel distances say more about where the phone was than about
// how anyone moved.

import { LM, dist, mid, clamp } from './geometry.js';

const SWING_ON = 3.0;        // body-heights/s: wrist speed that starts a swing
const SWING_OFF = 1.4;       // ...and the speed it must fall back below
const SWING_MIN_GAP = 0.32;  // seconds; a racket does not swing twice faster
const COM_NOISE = 0.004;     // body-heights: below this, it is landmark jitter
const COM_JUMP = 0.5;        // body-heights: above this, it is an ID swap

export const GRID_W = 64;
export const GRID_H = 36;

/** Stroke classes by contact height, in body-heights above the floor. */
const STROKE_BANDS = [
  { min: 1.05, key: 'overhead', label: '高手拍' },
  { min: 0.60, key: 'drive', label: '平抽' },
  { min: -Infinity, key: 'underarm', label: '低手拍' },
];
const classify = (h) => STROKE_BANDS.find((b) => h >= b.min);

/**
 * Body height in normalised units, smoothed. Landmarks flicker frame to frame
 * and this is the denominator of every metric, so a raw per-frame value makes
 * all of them jitter in sympathy.
 */
function bodyScaleOf(person, prev) {
  const raw = person.bodyHeight ?? person.scale * 2.6;
  if (!prev) return raw;
  return prev * 0.9 + raw * 0.1;
}

/** Floor line: the lowest visible ankle, or an estimate from the hips. */
function groundOf(lms, scale) {
  const ankles = [lms[LM.leftAnkle], lms[LM.rightAnkle]].filter((p) => p && p.visibility > 0.5);
  if (ankles.length) return Math.max(...ankles.map((p) => p.y));
  const hip = mid(lms[LM.leftHip], lms[LM.rightHip]);
  return hip.y + scale * 0.47;   // hips sit a little under halfway up the body
}

function feetOf(lms) {
  const l = lms[LM.leftAnkle], r = lms[LM.rightAnkle];
  const vl = l?.visibility ?? 0, vr = r?.visibility ?? 0;
  if (vl > 0.5 && vr > 0.5) return mid(l, r);
  if (vl > 0.5) return { x: l.x, y: l.y };
  if (vr > 0.5) return { x: r.x, y: r.y };
  return null;
}

class PlayerStats {
  constructor(id) {
    this.id = id;
    this.startedAt = null;
    this.lastT = null;
    this.bodyScale = null;

    this.prevWrist = null;
    this.swinging = false;
    this.peak = null;             // best sample inside the current swing
    this.lastSwingT = -Infinity;

    this.swings = [];             // [{t, height, type, label, speed}]
    this.prevCom = null;
    this.comTravel = 0;           // body-heights

    this.heat = new Float32Array(GRID_W * GRID_H);
    this.heatMax = 0;
    this.bounds = null;           // {minX,maxX,minY,maxY} of the feet
    this.ar = 1;                  // needed to report lateral spread in body heights
  }

  get elapsed() {
    return this.startedAt === null ? 0 : Math.max(1e-3, this.lastT - this.startedAt);
  }

  _splat(p) {
    // A small Gaussian rather than a single cell: feet land in slightly
    // different spots each rally and a one-cell histogram looks like noise.
    const gx = p.x * GRID_W, gy = p.y * GRID_H;
    const r = 1.6;
    const x0 = Math.max(0, Math.floor(gx - r * 2)), x1 = Math.min(GRID_W - 1, Math.ceil(gx + r * 2));
    const y0 = Math.max(0, Math.floor(gy - r * 2)), y1 = Math.min(GRID_H - 1, Math.ceil(gy + r * 2));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d2 = (x + 0.5 - gx) ** 2 + (y + 0.5 - gy) ** 2;
        const w = Math.exp(-d2 / (2 * r * r));
        if (w < 0.02) continue;
        const i = y * GRID_W + x;
        this.heat[i] += w;
        if (this.heat[i] > this.heatMax) this.heatMax = this.heat[i];
      }
    }
  }

  update(person, racket, tSec, ar, dt) {
    if (this.startedAt === null) this.startedAt = tSec;
    this.lastT = tSec;
    this.ar = ar;
    const L = person.lms;
    this.bodyScale = bodyScaleOf(person, this.bodyScale);
    const scale = Math.max(this.bodyScale, 0.02);

    // ---- centre of mass travel ----
    const com = mid(L[LM.leftHip], L[LM.rightHip]);
    if (this.prevCom) {
      const d = dist(com, this.prevCom, ar) / scale;
      if (d > COM_NOISE && d < COM_JUMP) this.comTravel += d;
    }
    this.prevCom = com;

    // ---- footwork ----
    const feet = feetOf(L);
    if (feet) {
      this._splat(feet);
      const b = this.bounds ?? (this.bounds = { minX: feet.x, maxX: feet.x, minY: feet.y, maxY: feet.y });
      b.minX = Math.min(b.minX, feet.x); b.maxX = Math.max(b.maxX, feet.x);
      b.minY = Math.min(b.minY, feet.y); b.maxY = Math.max(b.maxY, feet.y);
    }

    // ---- swings ----
    if (!racket) { this.prevWrist = null; return; }
    const wrist = racket.wrist;
    if (this.prevWrist) {
      const speed = dist(wrist, this.prevWrist, ar) / Math.max(dt, 1e-3) / scale;
      const contact = racket.head ?? wrist;
      const ground = groundOf(L, scale);
      const height = (ground - contact.y) / scale;

      if (!this.swinging) {
        if (speed >= SWING_ON && tSec - this.lastSwingT >= SWING_MIN_GAP) {
          this.swinging = true;
          this.peak = { t: tSec, speed, height };
        }
      } else {
        // Track the fastest moment of the swing: that is the contact instant,
        // which is what the contact-height number is supposed to describe.
        // `>=` deliberately keeps the LATEST of equal speeds — a real swing
        // decelerates after contact, so ties only happen on a flat profile,
        // where the end of the fast phase is far closer to contact than the
        // wind-up that `>` would have picked.
        if (speed >= this.peak.speed) this.peak = { t: tSec, speed, height };
        if (speed <= SWING_OFF) {
          const band = classify(this.peak.height);
          this.swings.push({
            t: this.peak.t,
            height: this.peak.height,
            speed: this.peak.speed,
            type: band.key,
            label: band.label,
          });
          this.lastSwingT = this.peak.t;
          this.swinging = false;
          this.peak = null;
        }
      }
    }
    this.prevWrist = { x: wrist.x, y: wrist.y };
  }

  snapshot() {
    const mins = this.elapsed / 60;
    const counts = { overhead: 0, drive: 0, underarm: 0 };
    let heightSum = 0;
    for (const s of this.swings) { counts[s.type]++; heightSum += s.height; }
    const b = this.bounds;
    return {
      id: this.id,
      seconds: this.elapsed,
      swings: this.swings.length,
      swingsPerMin: mins > 0.08 ? this.swings.length / mins : null,
      avgHeight: this.swings.length ? heightSum / this.swings.length : null,
      counts,
      last: this.swings.at(-1) ?? null,
      comTravel: this.comTravel,
      comTravelPerMin: mins > 0.08 ? this.comTravel / mins : null,
      // x must be aspect-corrected before it is comparable with y, or lateral
      // coverage silently reads ~44% low on a 16:9 frame.
      spreadX: b && this.bodyScale ? ((b.maxX - b.minX) * this.ar) / this.bodyScale : null,
      spreadY: b && this.bodyScale ? (b.maxY - b.minY) / this.bodyScale : null,
    };
  }
}

export class MotionAnalyzer {
  constructor() { this.players = new Map(); }

  reset() { this.players.clear(); }

  /** @returns {PlayerStats} */
  for(id) {
    if (!this.players.has(id)) this.players.set(id, new PlayerStats(id));
    return this.players.get(id);
  }

  update(person, racket, tSec, ar, dt) {
    const st = this.for(person.id);
    st.update(person, racket, tSec, ar, dt);
    return st;
  }

  /** Drop players who are gone, so a brief mis-ID does not litter the panel. */
  prune(aliveIds, tSec) {
    for (const [id, st] of this.players) {
      if (!aliveIds.has(id) && st.swings.length === 0 && tSec - st.lastT > 3) {
        this.players.delete(id);
      }
    }
  }

  summary() {
    return [...this.players.values()]
      .map((p) => p.snapshot())
      .sort((a, b) => a.id - b.id);
  }
}

/**
 * Sequential ramp for the footwork heatmap: ONE hue (the system's sequential
 * blue), stepped for a dark surface — near-zero recedes into the video, high
 * magnitude comes forward as the lightest step. Alpha carries magnitude too,
 * because the video underneath is not a flat chart surface.
 */
const HEAT_RAMP = [
  { t: 0.00, c: [23, 87, 172], a: 0.00 },   // blue 600
  { t: 0.25, c: [35, 112, 205], a: 0.30 },  // blue 500
  { t: 0.50, c: [51, 140, 237], a: 0.46 },  // blue 400
  { t: 0.75, c: [132, 185, 243], a: 0.60 }, // blue 250
  { t: 1.00, c: [204, 227, 253], a: 0.72 }, // blue 100
];

export function heatColor(t) {
  const v = clamp(t, 0, 1);
  for (let i = 1; i < HEAT_RAMP.length; i++) {
    const b = HEAT_RAMP[i];
    if (v > b.t && i < HEAT_RAMP.length - 1) continue;
    const a = HEAT_RAMP[i - 1];
    const k = (v - a.t) / (b.t - a.t || 1);
    return {
      r: Math.round(a.c[0] + (b.c[0] - a.c[0]) * k),
      g: Math.round(a.c[1] + (b.c[1] - a.c[1]) * k),
      b: Math.round(a.c[2] + (b.c[2] - a.c[2]) * k),
      a: a.a + (b.a - a.a) * k,
    };
  }
  const last = HEAT_RAMP.at(-1);
  return { r: last.c[0], g: last.c[1], b: last.c[2], a: last.a };
}
