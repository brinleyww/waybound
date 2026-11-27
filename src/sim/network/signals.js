// Rail signals ('signal.build' / 'signal.remove') and the blocks they divide the track into.

import {
  TILE, NET, SIGNAL, SIGNAL_COST, REFUND_FACTOR, LEDGER, ERR, ok, fail, markTileDirty, dirHeading,
} from '../core/index.js';
import { emptyPreview } from './util.js';

export function createSignals(ctx) {
  const { sim, state, net, G } = ctx;
  const N = G.N;

  /** The edge, both end tiles and a post beside the track, on the right of the direction it faces. */
  function target(cmd) {
    const e = net.edges[cmd.edge | 0];
    if (!e || e.net !== NET.RAIL) return null;
    const a = net.nodes[e.a], b = net.nodes[e.b], ab = !!cmd.ab;
    const preview = emptyPreview();
    preview.tiles.push(a.ty * N + a.tx, b.ty * N + b.tx);
    const h = dirHeading(ab ? e.dir : (e.dir + 4) & 7);
    const mx = (a.tx + b.tx + 1) * TILE * 0.5, mz = (a.ty + b.ty + 1) * TILE * 0.5;
    preview.boxes.push(mx - Math.sin(h) * 2.6, (a.y + b.y) * 0.5, mz + Math.cos(h) * 2.6, 0.6, 5, 0.6, h);
    return { e, a, b, ab, preview };
  }

  function apply(t, kind) {
    const e = t.e;
    G.applyMaint(e, -1);
    net.counts.signals += (kind ? 1 : 0) - ((t.ab ? e.sigAB : e.sigBA) ? 1 : 0);
    if (t.ab) e.sigAB = kind; else e.sigBA = kind;
    G.applyMaint(e, 1);
    markTileDirty(state, 'net', t.a.tx, t.a.ty);
    markTileDirty(state, 'net', t.b.tx, t.b.ty);
    ctx.changed(NET.RAIL, Math.min(t.a.tx, t.b.tx), Math.min(t.a.ty, t.b.ty), Math.max(t.a.tx, t.b.tx), Math.max(t.a.ty, t.b.ty));
  }

  function build(cmd) {
    const kind = cmd.kind;
    if (kind !== SIGNAL.BLOCK && kind !== SIGNAL.ONEWAY) return fail(ERR.BAD_ARGS);
    const t = target(cmd);
    if (!t) return fail(ERR.NOT_FOUND);
    const e = t.e, preview = t.preview;
    if (e.part) return fail(ERR.INVALID, 'No signals on platform or depot track', { preview });
    if (t.a.crossing || t.b.crossing) return fail(ERR.INVALID, 'No signals on a level crossing', { preview });
    const cur = t.ab ? e.sigAB : e.sigBA, other = t.ab ? e.sigBA : e.sigAB;
    if (cur === kind) return fail(ERR.NOTHING, null, { preview });
    if (kind === SIGNAL.ONEWAY && other === SIGNAL.ONEWAY) return fail(ERR.INVALID, 'That would close the track in both directions', { preview });
    const cost = cur ? 0 : sim.money.price(SIGNAL_COST);
    if (cmd.dryRun) return ok({ cost, preview, edge: e.id });
    if (!sim.money.canAfford(cost)) return fail(ERR.NO_MONEY, null, { cost, preview });
    apply(t, kind);
    if (cost) sim.money.spend(LEDGER.CONSTRUCTION, cost);
    return ok({ cost, preview, edge: e.id });
  }

  function remove(cmd) {
    const t = target(cmd);
    if (!t) return fail(ERR.NOT_FOUND);
    if (!(t.ab ? t.e.sigAB : t.e.sigBA)) return fail(ERR.NOTHING, null, { preview: t.preview });
    const cost = -Math.round(sim.money.price(SIGNAL_COST) * REFUND_FACTOR);
    if (cmd.dryRun) return ok({ cost, preview: t.preview, edge: t.e.id });
    apply(t, SIGNAL.NONE);
    sim.money.spend(LEDGER.CONSTRUCTION, cost);
    return ok({ cost, preview: t.preview, edge: t.e.id });
  }

  // Blocks: rail nodes joined by edges without a signal. Derived, relabelled when ver.rail moves.
  let blockVer = -1, nodeBlock = null, blockCount = 0;
  const stack = [];
  function syncBlocks() {
    if (blockVer === state.ver.rail && nodeBlock) return;
    blockVer = state.ver.rail;
    const nodes = net.nodes, edges = net.edges;
    if (!nodeBlock || nodeBlock.length < nodes.length) nodeBlock = new Int32Array(Math.max(256, nodes.length * 2));
    else nodeBlock.fill(0);
    blockCount = 0;
    for (let id = 1; id < nodes.length; id++) {
      const n0 = nodes[id];
      if (!n0 || n0.net !== NET.RAIL || nodeBlock[id]) continue;
      nodeBlock[id] = ++blockCount;
      stack.length = 0; stack.push(id);
      while (stack.length) {
        const n = nodes[stack.pop()];
        for (let i = 0; i < n.edges.length; i++) {
          const e = edges[n.edges[i]];
          if (e.sigAB || e.sigBA) continue;
          const m = e.a === n.id ? e.b : e.a;
          if (!nodeBlock[m]) { nodeBlock[m] = blockCount; stack.push(m); }
        }
      }
    }
  }

  /** Block of a rail node, 0 for anything else. */
  function blockOfNode(id) {
    const n = net.nodes[id];
    if (!n || n.net !== NET.RAIL) return 0;
    syncBlocks();
    return nodeBlock[id];
  }

  /**
   * Block of a rail edge. A signalled edge straddles two blocks: it reports the one its signal
   * guards (the block entered when passing sigAB; with only sigBA, the block at end a).
   */
  function blockOf(id) {
    const e = net.edges[id];
    if (!e || e.net !== NET.RAIL) return 0;
    syncBlocks();
    return nodeBlock[e.sigBA && !e.sigAB ? e.a : e.b];
  }

  function blockTotal() { syncBlocks(); return blockCount; }

  return { build, remove, blockOf, blockOfNode, blockTotal };
}
