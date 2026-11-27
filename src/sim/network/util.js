// Constants and small pure helpers private to the network module.

import { TILE, DX4, DY4, BRIDGE_MIN_CLEARANCE } from '../core/index.js';

/** Edge.part: who owns the edge's price and upkeep. */
export const PART = Object.freeze({
  NONE: 0,      // ordinary road / track: priced, maintained and refunded per edge
  STATION: 1,   // inside a station (platform track, truck yard): covered by the station
  LINK: 2,      // free automatic join between a depot / station and the open network
});

// Yearly upkeep (base prices) for things constants.js prices but gives no upkeep for.
export const TRAM_TRACK_MAINT = 60;
export const TRAM_WIRE_MAINT = 30;
export const BUS_LANE_MAINT = 20;
export const SIGNAL_MAINT = 60;

/** Vertical gap needed between two things sharing a tile at different levels (m). */
export const CLEARANCE = BRIDGE_MIN_CLEARANCE;
/** Height of a bridge deck above the water it crosses, when the banks allow it (m). */
export const WATER_DECK = 2;
/** Minimum height of a road or track bed above water next to it (m). */
export const SHORE_FREEBOARD = 0.5;
export const YARD_SPEED_KMH = 20;
export const MAX_PATH_TILES = 2048;
/** Speed above which only high-speed sets may run, and only on high-speed track (km/h). */
export const HS_LIMIT_KMH = 200;

/**
 * Local frame of a rotated footprint. Tile (u, v) of the frame is
 * (ox + u*fx + v*sx, oy + u*fy + v*sy): u runs along DIR4 `fdir`, v to its right. The continuous
 * point (U, V) in tile units is (cx + (U*fx + V*sx)*TILE, cz + (U*fy + V*sy)*TILE).
 */
export function frame(tx, ty, w, h, fdir) {
  const fx = DX4[fdir], fy = DY4[fdir], sd = (fdir + 1) & 3, sx = DX4[sd], sy = DY4[sd];
  const negX = fx < 0 || sx < 0, negY = fy < 0 || sy < 0;
  return {
    fx, fy, sx, sy,
    ox: negX ? tx + w - 1 : tx, oy: negY ? ty + h - 1 : ty,
    cx: (negX ? tx + w : tx) * TILE, cz: (negY ? ty + h : ty) * TILE,
  };
}

/** Footprint {w, h} of a frame that is `u` tiles long and `v` tiles wide, for DIR4 `fdir`. */
export function dims(u, v, fdir) { return fdir & 1 ? { w: v, h: u } : { w: u, h: v }; }

export function emptyPreview() { return { tiles: [], bad: [], segs: [], boxes: [] }; }

export function clampInt(v, lo, hi, def) {
  v = Number.isFinite(v) ? Math.round(v) : def;
  return v < lo ? lo : v > hi ? hi : v;
}
