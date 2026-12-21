// Dip-buying strategy for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: on a mature, liquid bonding curve, a sharp short dip is usually one or two
// sellers hitting the curve, not new information. The price impact of those sells
// overshoots, and the buyers who were already there tend to refill part of it within
// minutes. Chasing strength does the opposite: it pays the 1.25% curve fee on each
// side plus two slots of latency to buy the top of someone else's exit. So this bot
// buys weakness and sells the refill.
//
// Entry: a curve at least 500 slots old holding at least 10 SOL of real reserve,
// whose price fell at least 3% over the last 15 slots while net outflow stayed
// bounded (at most 2 SOL), with several distinct buyers still active in the window,
// no single wallet dominating the buying, and the latest trade a buy. The first buy
// aims for 0.5 SOL (the harness caps each reply at 1% of real reserve, so thin
// curves get less); size is added in 0.3 SOL steps, only on fresh trades at or above
// the last buy price while window flow is non-negative, up to 1.5 SOL per position.
// False starts stay small, refills that keep working get the capital, and total
// exposure is capped at half the 10 SOL stake.
//
// Exits are mechanical: a 25% stop against cost, a trailing stop once a position has
// been at least 15% green, a fade exit when net flow over 30 slots turns below
// -0.5 SOL (the refill has failed), and a 300-slot time limit so capital recycles
// into fresher dips. A single large recorded sell is deliberately not an exit: it
// is the event this strategy buys, and selling into it realizes the overshoot.
//
// Guardrail pacing: the run needs a round trip of at least 0.01 SOL on at least 20
// coins. Main entries cover that in an active window, but if the count of distinct
// coins traded lags a simple elapsed-slot pace, the bot opens a tiny 0.02 SOL probe
// round trip on a liquid curve and sells it as soon as it lands. Probes cost roughly
// the round-trip fees and exist only to keep the guardrail safe in a quiet window.
//
// Deterministic by construction: no clock, no randomness, no I/O. Every decision is
// a pure function of the hello and the batches received so far, and iteration follows
// insertion-ordered maps fed by the batch stream, so two executions of the same
// window produce byte-identical order logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Tape window (slots) the entry signal is measured over. */
  window: number;
  /** Net SOL flow (buys minus sells) over the window must be at least this; negative allows bounded outflow. */
  minNetSol: number;
  /** Buy trades required in the window. */
  minBuys: number;
  /** Distinct buying wallets required in the window. */
  minBuyers: number;
  /** Price change over the window must sit inside [minPriceUp, maxPriceUp]. */
  minPriceUp: number;
  maxPriceUp: number;
  /** Price now must be at least this share of the window high. */
  nearHigh: number;
  /** Net inflow in the newer half of the window must be at least this multiple of the older half's. */
  accel: number;
  /** Largest single wallet's share of window buy SOL. */
  maxBuyerShare: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before a curve may be bought. */
  minAge: number;
  /** First buy of a position (SOL, still capped at 1% of real reserve). */
  initialSol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Most SOL put into one position in total. */
  stakeSol: number;
  /** Slots between add-on buys of one position. */
  addGap: number;
  /** An add needs the price at least this far above the last buy's decision price. */
  addStep: number;
  /** Smallest buy worth sending (tx fees are 0.000105 SOL per order). */
  minBuySol: number;
  /** Buy slippage tolerance (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when liquidation value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: once value reached cost * (1 + trailArm), exit below peak * (1 - trail). */
  trailArm: number;
  trail: number;
  /** Exit when net flow over fadeWindow slots drops below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit on any single recorded sell of at least this many SOL (set far away: large sells are the entry event, not an exit). */
  bigSellSol: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Slots to ignore a curve after an exit. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most main positions open at once (one slot of the cap is left for probes). */
  maxMain: number;
  /** Most SOL at cost across all main positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing: aim for targetCoins distinct coins by paceSlots elapsed. */
  targetCoins: number;
  paceSlots: number;
  /** Probe round-trip size (SOL). */
  probeSol: number;
  /** How qualifying curves are ranked when several compete for a slot. */
  candidateSort: 'netDesc' | 'netAsc' | 'rqDesc';
}

export const DEFAULT_PARAMS: Params = {
  window: 15,
  minNetSol: -2,
  minBuys: 4,
  minBuyers: 4,
  minPriceUp: -0.6,
  maxPriceUp: -0.03,
  nearHigh: 0.9,
  accel: 0,
  maxBuyerShare: 0.6,
  minRqSol: 10,
  maxRqSol: 90,
  minAge: 500,
  initialSol: 0.5,
  addSol: 0.3,
  stakeSol: 1.5,
  addGap: 0,
  addStep: 0,
  minBuySol: 0.02,
  buySlipBps: 300,
  stopLoss: 0.25,
  trailArm: 0.15,
  trail: 0.08,
  fadeWindow: 30,
  fadeNetSol: 0.5,
  bigSellSol: 1000,
  maxHold: 300,
  cooldown: 100,
  maxEntries: 2,
  maxMain: 4,
  maxExposureSol: 5,
  targetCoins: 26,
  paceSlots: 40000,
  probeSol: 0.02,
  candidateSort: 'netDesc',
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 bps protocol + 30 bps creator, charged on each side.

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  lastAddSlot: number;
  lastBuyPrice: number;
  exiting: boolean;
  filled: boolean;
}

interface Flow {
  net: number;
  netOld: number;
  netNew: number;
  buys: number;
  buyers: number;
  maxShare: number;
  startPrice: number;
  high: number;
  lastBuy: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>(); // mint -> sell already sent
  const tradedCoins = new Set<Pubkey>(); // coins with a filled buy of at least 0.01 SOL
  let firstSlot = -1;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1_000_000 };
      tapes.set(mint, t);
    }
    return t;
  };

  const flow = (t: Tape, slot: number, window: number): Flow => {
    let net = 0;
    let netOld = 0;
    let netNew = 0;
    let buys = 0;
    let buySol = 0;
    let high = 0;
    let startPrice = 0;
    let lastBuy = false;
    const byBuyer = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= slot - window) {
        startPrice = tr.price; // last price at or before the window start
        continue;
      }
      if (startPrice === 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= slot - window / 2) netOld += signed;
      else netNew += signed;
      if (tr.price > high) high = tr.price;
      lastBuy = tr.buy;
      if (tr.buy) {
        net += tr.sol;
        buySol += tr.sol;
        buys++;
        byBuyer.set(tr.user, (byBuyer.get(tr.user) ?? 0) + tr.sol);
      } else {
        net -= tr.sol;
      }
    }
    let maxShare = 0;
    if (buySol > 0) for (const v of byBuyer.values()) maxShare = Math.max(maxShare, v / buySol);
    return { net, netOld, netNew, buys, buyers: byBuyer.size, maxShare, startPrice, high, lastBuy };
  };

  /** Liquidation value of a position in SOL: curve proceeds after fees, minus the sell tx fee. */
  const closeValue = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined) return 0;
    const tokens = Number(pos.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
    if (tokens <= 0 || vt <= 0) return 0;
    const gross = (tokens / (vt + tokens)) * vq;
    return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
  };

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  };

  const pendingSide = (state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean => {
    for (const pend of state.pending.values()) {
      if (pend.order.mint === mint && pend.order.side === side) return true;
    }
    return false;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;
      const orders: OrderInput[] = [];

      // Fold this batch's events into the tapes.
      const bigSells = new Set<Pubkey>();
      const tradedNow = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const vt = Number(e.virtual_token_reserves);
          const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
          const sol = Number(e.quote_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          tradedNow.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSells.add(e.mint);
          // Keep only what the widest lookback can still need.
          const keep = Math.max(p.window, p.fadeWindow) + 600;
          while (t.trades.length > 0 && t.trades[0]!.slot <= slot - keep) t.trades.shift();
        }
      }

      // Learn from fills: which coins count toward the guardrail, which exits failed.
      for (const f of batch.fills) {
        if (f.status === 'filled' && f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) {
          tradedCoins.add(f.mint);
          const h = held.get(f.mint);
          if (h !== undefined) h.filled = true;
        }
        if (f.side === 'sell' && f.status !== 'filled') {
          const h = held.get(f.mint);
          if (h !== undefined) h.exiting = false;
          if (probes.get(f.mint) === true) probes.set(f.mint, false);
        }
        if (f.side === 'buy' && f.status !== 'filled' && probes.has(f.mint) && !held.has(f.mint)) {
          probes.delete(f.mint);
        }
      }
      // A held entry whose buy never landed and is no longer pending is dead weight.
      for (const [mint, h] of held) {
        if (!h.filled && !state.positions.has(mint) && !pendingSide(state, mint, 'buy')) held.delete(mint);
      }

      // Exits first, so a freed slot can be reused in the same reply.
      for (const [mint, h] of held) {
        if (h.exiting || pendingSide(state, mint, 'sell')) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = closeValue(state, mint);
        if (value > h.peakValue) h.peakValue = value;
        const t = tapeOf(mint);
        const fade = flow(t, slot, p.fadeWindow).net;
        const exit =
          bigSells.has(mint) ||
          value <= cost * (1 - p.stopLoss) ||
          (h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) ||
          (slot - h.opened > p.fadeWindow && fade < -p.fadeNetSol) ||
          slot - h.opened >= p.maxHold;
        if (exit) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          h.exiting = true;
          t.lastExit = slot;
          held.delete(mint);
        }
      }

      // Probe sells: close each probe as soon as its buy has landed.
      for (const [mint, sellSent] of probes) {
        if (pendingSide(state, mint, 'sell')) continue;
        if (sellSent) {
          if (!state.positions.has(mint)) probes.delete(mint);
          continue;
        }
        const pos = state.positions.get(mint);
        if (pos !== undefined && !held.has(mint)) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          probes.set(mint, true);
        } else if (pos === undefined && !pendingSide(state, mint, 'buy')) {
          probes.delete(mint);
        }
      }

      const exposure = (): number => {
        let sum = 0;
        for (const mint of held.keys()) {
          const pos = state.positions.get(mint);
          if (pos !== undefined) sum += Number(pos.cost_lamports) / LAMPORTS;
        }
        return sum;
      };

      // Add-ons: only into strength, only while flow holds, never past the stake.
      for (const [mint, h] of held) {
        if (orders.length >= 12) break;
        if (h.exiting || !h.filled || pendingSide(state, mint, 'buy')) continue;
        if (slot - h.lastAddSlot < p.addGap) continue;
        if (h.invested >= p.stakeSol) continue;
        if (exposure() >= p.maxExposureSol) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (!tradedNow.has(mint)) continue;
        if (priceOf(state, mint) < h.lastBuyPrice * (1 + p.addStep)) continue;
        if (flow(tapeOf(mint), slot, p.window).net < 0) continue;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const size = Math.min(p.addSol, p.stakeSol - h.invested, cap);
        if (size < p.minBuySol) continue;
        if (size * LAMPORTS > Number(state.freeCashLamports())) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(size * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        h.invested += size;
        h.lastAddSlot = slot;
        h.lastBuyPrice = priceOf(state, mint);
      }

      // New entries: rank qualifying curves by net inflow, strongest first.
      if (held.size < p.maxMain && exposure() < p.maxExposureSol) {
        const candidates: { mint: Pubkey; net: number; rq: number }[] = [];
        for (const mint of tradedNow) {
          const t = tapeOf(mint);
          if (held.has(mint) || probes.has(mint)) continue;
          if (t.entries >= p.maxEntries) continue;
          if (slot - t.lastExit < p.cooldown) continue;
          if (t.created === null || slot - t.created < p.minAge) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rq < p.minRqSol || rq > p.maxRqSol) continue;
          if (curve.reserves_slot < slot - 2) continue; // tape must be live, not stale
          const f = flow(t, slot, p.window);
          if (f.net < p.minNetSol || f.buys < p.minBuys || f.buyers < p.minBuyers) continue;
          if (f.netNew <= 0 || f.netNew < p.accel * f.netOld) continue;
          if (!f.lastBuy || f.maxShare > p.maxBuyerShare) continue;
          const price = priceOf(state, mint);
          if (f.startPrice <= 0 || price <= 0) continue;
          const up = price / f.startPrice - 1;
          if (up < p.minPriceUp || up > p.maxPriceUp) continue;
          if (price < f.high * p.nearHigh) continue;
          candidates.push({ mint, net: f.net, rq });
        }
        candidates.sort((a, b) => {
          const d =
            p.candidateSort === 'netAsc' ? a.net - b.net : p.candidateSort === 'rqDesc' ? b.rq - a.rq : b.net - a.net;
          return d || (a.mint < b.mint ? -1 : 1);
        });
        for (const c of candidates) {
          if (orders.length >= 12 || held.size >= p.maxMain) break;
          if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
          if (exposure() >= p.maxExposureSol) break;
          const cap = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
          const size = Math.min(p.initialSol, cap);
          if (size < p.minBuySol) continue;
          if (size * LAMPORTS > Number(state.freeCashLamports())) continue;
          orders.push({
            side: 'buy',
            mint: c.mint,
            quote_lamports: BigInt(Math.floor(size * LAMPORTS)),
            max_slippage_bps: p.buySlipBps,
          });
          held.set(c.mint, {
            opened: slot,
            peakValue: 0,
            invested: size,
            lastAddSlot: slot,
            lastBuyPrice: priceOf(state, c.mint),
            exiting: false,
            filled: false,
          });
          tapeOf(c.mint).entries++;
        }
      }

      // Guardrail probe: keep distinct coins on pace for the 20-coin round-trip bar.
      const elapsed = slot - firstSlot;
      const paceTarget = Math.min(p.targetCoins, Math.floor((p.targetCoins * elapsed) / p.paceSlots));
      const coinsCovered = new Set<Pubkey>([...tradedCoins, ...held.keys(), ...probes.keys()]).size;
      if (
        coinsCovered < paceTarget &&
        probes.size === 0 &&
        orders.length < 12 &&
        state.committedPositionCount() < state.hello.caps.max_open_positions
      ) {
        let best: Pubkey | null = null;
        let bestRq = 0;
        for (const mint of tradedNow) {
          const t = tapeOf(mint);
          if (held.has(mint) || probes.has(mint) || tradedCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (curve.reserves_slot < slot - 2) continue;
          const rq = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rq < 5 || rq > p.maxRqSol) continue;
          if (t.created === null || slot - t.created < p.minAge) continue;
          if (rq > bestRq) {
            bestRq = rq;
            best = mint;
          }
        }
        if (best !== null) {
          const cap = Number(state.maxBuyLamports(best)) / LAMPORTS;
          const size = Math.min(p.probeSol, cap);
          if (size >= 0.011) {
            orders.push({
              side: 'buy',
              mint: best,
              quote_lamports: BigInt(Math.floor(size * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(best, false);
          }
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
