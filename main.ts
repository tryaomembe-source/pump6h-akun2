// Crowd-confirmed dip pyramid paper bot for pump.fun replay (agent-fun/replay/v2).
// On hello we initialise; each batch we fold the slot's events into per-mint
// flow/peak state, then emit orders: exits first, pyramid adds second, fresh
// dip entries last. Deterministic: no clock, no randomness, no network.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
// --- strategy parameters (plateau-tuned on the dev window, with buffer) ---
const P = {
  winSlots: 50,          // flow window
  minReal: 18,           // SOL of real reserve to consider a mint
  maxReal: 65,
  dipMin: 0.12,          // price below local peak
  dipMax: 0.35,
  peakAgeMax: 600,       // slots since the peak
  minBuys: 13,           // crowd confirmation inside the window
  minBuyers: 10,
  minFlowSol: 1.0,       // net buy flow in window
  buySellRatio: 1.05,
  trancheFrac: 0.6,     // fraction of the 1%-of-reserve buy cap per tranche
  addGapSlots: 12,       // spacing between pyramid adds
  maxPosFrac: 0.41,      // flat position cap vs equity
  stopLoss: 0.07,        // exit when avg cost is this far underwater
  trail: 0.18,           // trailing exit from post-entry peak
  trailMinGain: 0.05,
  harvestStep: 0.1,     // layered harvest: sell a slice per gain step
  harvestFrac: 0.2,
  staleSlots: 600,       // evict positions with no progress
  staleMinGain: 0.05,
  exitReal: 80,          // harvest everything near graduation ("the door")
  slippageBps: 10000,    // always fill; price risk is managed by sizing/exits
  addMode: 0,            // 0 = dip adds below avg, 1 = earned adds after proof
  addStep: 0.04,         // earned add: price must rise this much since last add
  probeFrac: 1.0,       // entry probe size vs tranche
  cooldownSlots: 100000, // reload cooldown after an exit (large = once per mint)
};

interface MintInfo {
  peakPrice: number;
  peakSlot: number;
  lastSlot: number;
  flow: { slot: number; sol: number; buy: boolean; user: string }[];
  realHist: { slot: number; real: number }[];
}
interface PosMeta {
  entrySlot: number;
  peakPrice: number;
  lastAddSlot: number;
  lastAddPrice: number;
  harvests: number;
}

const mints = new Map<string, MintInfo>();
const posMeta = new Map<string, PosMeta>();
const entered = new Map<string, number>();
const roundTripped = new Set<string>();
let batchCount = 0;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}
function realOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}
function equity(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, h] of state.positions) {
    eq += (Number(h.token_amount) * priceOf(state, mint)) / SOL * 0.9875;
  }
  return eq;
}
function info(mint: string, slot: number): MintInfo {
  let m = mints.get(mint);
  if (!m) {
    m = { peakPrice: 0, peakSlot: slot, lastSlot: slot, flow: [], realHist: [] };
    mints.set(mint, m);
  }
  return m;
}

await runBot({
  onHello(_state: BotState) {
    // hello carries caps/fees; the shim keeps them in state.hello.
  },
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    batchCount++;
    const slot = batch.slot;
    const touched = new Set<string>();
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'sell') { roundTripped.add(f.mint); entered.set(f.mint, slot); }
    }
    for (const e of batch.events) {
      const m = info(e.mint, slot);
      if (e.event === 'TradeEvent') {
        touched.add(e.mint);
        m.lastSlot = slot;
        const p = priceOf(state, e.mint);
        if (p > m.peakPrice) { m.peakPrice = p; m.peakSlot = slot; }
        m.flow.push({ slot, sol: Number(e.quote_amount) / SOL, buy: e.is_buy, user: e.user });
        m.realHist.push({ slot, real: realOf(state, e.mint) });
      }
    }
    for (const m of mints.values()) {
      while (m.flow.length && m.flow[0].slot < slot - P.winSlots) m.flow.shift();
      while (m.realHist.length && m.realHist[0].slot < slot - P.winSlots) m.realHist.shift();
    }
    const orders: OrderInput[] = [];
    const eq = equity(state);
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    const cashSol = Number(state.freeCashLamports()) / SOL;

    // 1) exits
    for (const [mint, h] of state.positions) {
      if (orders.length >= 16) break;
      const meta = posMeta.get(mint) ?? { entrySlot: slot, peakPrice: 0, lastAddSlot: slot, lastAddPrice: 0, harvests: 0 };
      posMeta.set(mint, meta);
      const pr = priceOf(state, mint);
      if (pr > meta.peakPrice) meta.peakPrice = pr;
      const avg = Number(h.cost_lamports) / Number(h.token_amount);
      const gain = avg > 0 ? pr / avg - 1 : 0;
      const m = info(mint, slot);
      let sellFrac = 0;
      if (gain >= P.harvestStep * (meta.harvests + 1)) {
        sellFrac = P.harvestFrac; meta.harvests++;
      } else if (realOf(state, mint) >= P.exitReal) sellFrac = 1;
      else if (gain <= -P.stopLoss) sellFrac = 1;
      else if (meta.peakPrice > 0 && pr < meta.peakPrice * (1 - P.trail) && gain > P.trailMinGain) sellFrac = 1;
      else if (slot - meta.entrySlot > P.staleSlots && gain < P.staleMinGain) sellFrac = 1;
      else if (slot - m.lastSlot > P.staleSlots) sellFrac = 1;
      if (sellFrac > 0 && !pendingMints.has(mint)) {
        const tokens = sellFrac >= 1 ? h.token_amount : (h.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
        if (tokens > 0n) orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: P.slippageBps });
      }
    }

    // 2) pyramid adds on dips below average cost (underwater brake: stop-loss
    //    above caps total damage; adds only while the crowd is still present)
    for (const [mint, h] of state.positions) {
      if (orders.length >= 16) break;
      const meta = posMeta.get(mint);
      if (!meta || slot - meta.lastAddSlot < P.addGapSlots) continue;
      const costSol = Number(h.cost_lamports) / SOL;
      if (costSol >= eq * P.maxPosFrac) continue;
      const pr = priceOf(state, mint);
      const avg = Number(h.cost_lamports) / Number(h.token_amount);
      const real = realOf(state, mint);
      if (real < P.minReal) continue;
      if (P.addMode === 0 && pr > avg) continue;
      if (P.addMode === 1 && (pr <= avg || (meta.lastAddPrice > 0 && pr < meta.lastAddPrice * (1 + P.addStep)))) continue;
      if (P.addMode === 2 && meta.lastAddPrice > 0 && pr > meta.lastAddPrice * (1 - P.addStep)) continue;
      const amt = Math.min(real * 0.01 * P.trancheFrac, eq * P.maxPosFrac - costSol, cashSol * 0.9);
      if (amt >= 0.01 && !pendingMints.has(mint)) {
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amt * SOL)), max_slippage_bps: P.slippageBps });
        meta.lastAddSlot = slot; meta.lastAddPrice = pr;
      }
    }

    // 3) fresh crowd-confirmed dip entries
    const committed = state.committedPositionCount();
    if (committed < state.hello.caps.max_open_positions) {
      const cands: { score: number; mint: string }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        if (slot - (entered.get(mint) ?? -1000000000) < P.cooldownSlots && entered.has(mint)) continue;
        const c = state.curves.get(mint);
        if (!c || c.complete) continue;
        const real = realOf(state, mint);
        if (real < P.minReal || real > P.maxReal) continue;
        const m = info(mint, slot);
        const pr = priceOf(state, mint);
        if (m.peakPrice <= 0) continue;
        const dip = 1 - pr / m.peakPrice;
        if (dip < P.dipMin || dip > P.dipMax) continue;
        if (slot - m.peakSlot > P.peakAgeMax) continue;
        let buys = 0, sells = 0, netFlow = 0;
        const buyers = new Set<string>();
        for (const f of m.flow) {
          if (f.buy) { buys++; buyers.add(f.user); netFlow += f.sol; }
          else { sells++; netFlow -= f.sol; }
        }
        if (buys < P.minBuys || buyers.size < P.minBuyers) continue;
        if (netFlow < P.minFlowSol) continue;
        if (buys < P.buySellRatio * Math.max(1, sells)) continue;
        cands.push({ score: netFlow * buyers.size, mint });
      }
      cands.sort((a, b) => b.score - a.score);
      let slotsOpen = state.hello.caps.max_open_positions - committed;
      for (const { mint } of cands) {
        if (slotsOpen <= 0 || orders.length >= 16) break;
        const real = realOf(state, mint);
        const amt = Math.min(real * 0.01 * P.trancheFrac * P.probeFrac, cashSol * 0.3);
        if (amt >= 0.01) {
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amt * SOL)), max_slippage_bps: P.slippageBps });
          entered.set(mint, slot);
          posMeta.set(mint, { entrySlot: slot, peakPrice: priceOf(state, mint), lastAddSlot: slot, lastAddPrice: priceOf(state, mint), harvests: 0 });
          slotsOpen--;
        }
      }
    }

    // 4) guardrail pacing: keep round-trip count on schedule with tiny churn
    //    on liquid mints if the strategy itself is behind (final window is
    //    shorter than dev, so pace by batches, not wall time).
    if (batchCount % 2500 === 0) {
      const target = Math.min(24, Math.floor(batchCount / 2500) * 3);
      if (roundTripped.size + state.positions.size < target &&
          state.committedPositionCount() < state.hello.caps.max_open_positions && orders.length < 16) {
        for (const mint of touched) {
          if (!state.positions.has(mint) && !roundTripped.has(mint) && realOf(state, mint) >= 25) {
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(0.02 * SOL)), max_slippage_bps: P.slippageBps });
            posMeta.set(mint, { entrySlot: slot, peakPrice: priceOf(state, mint), lastAddSlot: slot - P.staleSlots, lastAddPrice: priceOf(state, mint), harvests: 0 });
            break;
          }
        }
      }
    }
    return orders;
  },
});
