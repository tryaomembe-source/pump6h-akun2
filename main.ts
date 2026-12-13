// Akun 2 — conservative momentum bot for the Pump.fun 6h paper replay.
//
// Idea: never snipe creates. Only buy coins that already proved demand (real SOL
// reserve, many distinct buyers, net buy flow, price rising but not vertical),
// size small (order cap is 1% of real reserve anyway), and leave fast:
// take-profit, stop-loss, trailing stop, time stop, reserve-collapse exit.
// Guardrail: round trips >= 0.01 SOL on >= 20 coins, so the bot cycles
// positions and, if it is behind on distinct coins late in the window,
// takes small filler round trips on the most liquid coins available.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const WINDOW_SLOTS = 54_000; // ~6h at ~0.4s/slot; only used for late-window logic

interface MintStats {
  createdSlot: number | null;
  creator: string | null;
  firstSeenSlot: number;
  lastTradeSlot: number;
  trades: number;
  priceHist: { slot: number; price: number }[];
  recent: { slot: number; buy: boolean; sol: number; user: string }[];
  creatorNetRecent: number;
}

interface HeldInfo {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  entryReserve: number;
  soldHalf: boolean;
}

const stats = new Map<string, MintStats>();
const held = new Map<string, HeldInfo>();
const cooldownUntil = new Map<string, number>();
const tradedMints = new Set<string>(); // mints we bought >= 0.01 SOL (guardrail)
let startSlot = -1;
let peakEquity = 10;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      stats.set(e.mint, {
        createdSlot: e.slot, creator: e.creator, firstSeenSlot: e.slot,
        lastTradeSlot: e.slot, trades: 0, priceHist: [], recent: [], creatorNetRecent: 0,
      });
    } else if (e.event === 'TradeEvent') {
      let s = stats.get(e.mint);
      if (!s) {
        s = { createdSlot: null, creator: e.creator, firstSeenSlot: e.slot,
              lastTradeSlot: e.slot, trades: 0, priceHist: [], recent: [], creatorNetRecent: 0 };
        stats.set(e.mint, s);
      }
      s.trades += 1;
      s.lastTradeSlot = e.slot;
      const sol = Number(BigInt(e.quote_amount)) / 1e9;
      s.recent.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
      if (e.user === s.creator) s.creatorNetRecent += e.is_buy ? sol : -sol;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > 0) s.priceHist.push({ slot: e.slot, price: p });
    }
  }
  // prune old flow data (keep last ~1200 slots); decay creator flow so an
  // old creator sell does not blacklist a coin forever
  const cutoff = batch.slot - 1200;
  for (const s of stats.values()) {
    while (s.recent.length && s.recent[0].slot < cutoff) s.recent.shift();
    while (s.priceHist.length > 2 && s.priceHist[0].slot < cutoff) s.priceHist.shift();
    s.creatorNetRecent *= 0.995;
  }
}

function flow(s: MintStats, sinceSlot: number) {
  let buySol = 0, sellSol = 0, buys = 0, sells = 0;
  const buyers = new Map<string, number>();
  for (const t of s.recent) {
    if (t.slot < sinceSlot) continue;
    if (t.buy) { buySol += t.sol; buys++; buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol); }
    else { sellSol += t.sol; sells++; }
  }
  let topBuyer = 0;
  for (const v of buyers.values()) topBuyer = Math.max(topBuyer, v);
  return { buySol, sellSol, buys, sells, distinctBuyers: buyers.size,
           topBuyerShare: buySol > 0 ? topBuyer / buySol : 1 };
}

function priceChange(s: MintStats, sinceSlot: number): number | null {
  if (s.priceHist.length < 2) return null;
  const last = s.priceHist[s.priceHist.length - 1].price;
  let base: number | null = null;
  for (const h of s.priceHist) { if (h.slot >= sinceSlot) { base = h.price; break; } }
  if (base === null || base <= 0) return null;
  return last / base - 1;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (startSlot < 0) startSlot = batch.slot;
    ingest(batch);
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    const elapsed = slot - startSlot;

    // record fills into held/traded bookkeeping
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        if (BigInt(f.quote_lamports) >= SOL / 100n) tradedMints.add(f.mint);
        const c = state.curves.get(f.mint);
        const p = c ? priceOf(c.virtual_quote_reserves, c.virtual_token_reserves) : 0;
        if (!held.has(f.mint)) {
          held.set(f.mint, { entrySlot: slot, entryPrice: p, peakPrice: p,
                             entryReserve: c ? Number(c.real_quote_reserves) / 1e9 : 0, soldHalf: false });
        }
      } else if (!state.positions.has(f.mint)) {
        held.delete(f.mint);
        cooldownUntil.set(f.mint, slot + 600);
      }
    }

    // equity / drawdown guard
    let equity = Number(state.cash) / 1e9;
    for (const [mint, pos] of state.positions) {
      const c = state.curves.get(mint);
      if (c && c.virtual_token_reserves > 0n) {
        equity += Number(pos.token_amount) * priceOf(c.virtual_quote_reserves, c.virtual_token_reserves) / 1e9;
      }
    }
    peakEquity = Math.max(peakEquity, equity);
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSells.add(p.order.mint);

    // ---- exits first
    for (const [mint, pos] of state.positions) {
      const c = state.curves.get(mint);
      const info = held.get(mint);
      if (!c || c.complete || pendingSells.has(mint)) continue;
      const p = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
      if (p <= 0) continue;
      if (info) info.peakPrice = Math.max(info.peakPrice, p);
      const entry = info && info.entryPrice > 0 ? info.entryPrice : p;
      const gain = p / entry - 1;
      const reserve = Number(c.real_quote_reserves) / 1e9;
      const s = stats.get(mint);
      const f = s ? flow(s, slot - 150) : null;
      const sellPressure = f !== null && f.sellSol > f.buySol * 1.8 && f.sells >= 4;

      let sellFrac = 0;
      const costSol = Number(pos.cost_lamports) / 1e9;
      if (costSol <= 0.02 && info && slot - info.entrySlot > 140 && gain > -0.04) sellFrac = 1; // filler round trip done
      else if (gain >= 0.45) sellFrac = 1;                  // big win: bank it
      else if (gain >= 0.20 && info && !info.soldHalf) sellFrac = 0.5;
      else if (gain <= -0.12) sellFrac = 1;                  // stop loss
      else if (info && info.peakPrice > entry * 1.10 && p < info.peakPrice * 0.90) sellFrac = 1; // trail
      else if (info && slot - info.entrySlot > 1100) sellFrac = 1;  // time stop ~7min
      else if (info && info.entryReserve > 0 && reserve < info.entryReserve * 0.62) sellFrac = 1; // rug
      else if (sellPressure && gain < 0.05) sellFrac = 1;    // flow flipped

      if (sellFrac > 0) {
        const tokens = sellFrac >= 1 ? pos.token_amount : pos.token_amount / 2n;
        if (tokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 600 });
          if (info && sellFrac < 1) info.soldHalf = true;
        }
      }
    }

    // ---- entries
    const committed = state.committedPositionCount();
    const slotsLeft = Math.max(0, WINDOW_SLOTS - elapsed);
    const coinsNeeded = Math.max(0, 22 - tradedMints.size);
    const behindOnGuardrail = coinsNeeded > 0 && slotsLeft < coinsNeeded * 1600;
    const riskOff = drawdown > 0.16 || equity < 8.6;
    const maxNew = Math.min(3, 5 - committed, 16 - orders.length);

    if (maxNew > 0 && !riskOff && slotsLeft > 500) {
      interface Cand { mint: string; score: number; reserve: number; filler: boolean }
      const cands: Cand[] = [];
      for (const [mint, c] of state.curves) {
        if (c.complete || state.positions.has(mint)) continue;
        if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
        const s = stats.get(mint);
        if (!s) continue;
        const reserve = Number(c.real_quote_reserves) / 1e9;
        const age = slot - (s.createdSlot ?? s.firstSeenSlot);
        const f = flow(s, slot - 300);
        const chg = priceChange(s, slot - 300);
        if (behindOnGuardrail && !tradedMints.has(mint)
            && reserve >= 15 && s.trades >= 20 && slot - s.lastTradeSlot <= 60) {
          // filler candidate (tiny size below); normal candidates still compete
          cands.push({ mint, score: 2 + Math.log(reserve), reserve, filler: true });
        }
        if (reserve < 8 || reserve > 220) continue;          // liquidity band
        if (age < 50) continue;                               // let the first dump happen
        if (s.trades < 14) continue;
        if (slot - s.lastTradeSlot > 45) continue;            // still active
        if (f.distinctBuyers < 6 || f.buys < 8) continue;     // broad demand
        if (f.buySol < f.sellSol * 1.35) continue;            // net inflow
        if (f.topBuyerShare > 0.42) continue;                 // whale-dominated
        if (chg === null || chg < 0.04 || chg > 0.85) continue; // rising, not vertical
        if (s.creatorNetRecent < -1.5) continue;              // creator dumping
        const score = Math.log(reserve) + f.distinctBuyers * 0.15
          + Math.min(f.buySol / Math.max(f.sellSol, 0.01), 4) * 0.4 + chg;
        cands.push({ mint, score, reserve, filler: false });
      }
      cands.sort((a, b) => b.score - a.score);

      let freeCash = state.freeCashLamports();
      for (const cand of cands.slice(0, maxNew)) {
        const cap = state.maxBuyLamports(cand.mint);
        let size: bigint;
        if (cand.filler) {
          size = SOL / 80n; // 0.0125 SOL filler
        } else {
          const target = Math.min(0.28, cand.reserve * 0.009, equity * 0.035);
          size = BigInt(Math.floor(target * 1e9));
        }
        if (size > cap) size = (cap * 95n) / 100n;
        if (size < SOL / 60n) continue; // < ~0.0167 SOL: fees eat it
        if (size + state.txFeeLamports() > freeCash) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: size, max_slippage_bps: 350 });
        freeCash -= size + state.txFeeLamports();
      }
    }

    return orders.slice(0, 16);
  },
});
