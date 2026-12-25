// pump-fun-6h-dec24 — a deterministic paper-trading bot for the pumpfun-replay/v2
// hello/batch/orders protocol (see vendor/makefun-bot.ts for the wire shim).
//
// Idea in one line: only join a curve after many distinct wallets have already
// pushed net SOL into it over the last few minutes, size the ticket small
// against the 10 SOL stake, and leave on a pre-committed rule instead of hope.
//
// Why this shape:
//  * Curve fees are roughly 125 bps a side, so a round trip starts about 2.5%
//    underwater before slippage and priority fees. Chasing every new mint or
//    flipping on noise donates that fee over and over; entries therefore need
//    a flow signal strong enough to plausibly clear the fee hurdle.
//  * A single large buyer is not demand, it is one wallet that can also be the
//    exit liquidity problem. Entries require several distinct buyers and cap
//    how much of the recent buy volume any one trade may represent.
//  * Most bonding curves fade. The exit rules (take-profit, trailing give-back,
//    stop-loss, flow reversal, time stop, reserve collapse) are decided at
//    entry time so a position is never held just because it is red.
//  * The guardrail wants a >= 0.01 SOL round trip on at least 20 distinct
//    mints. A pace check compares finished-plus-open distinct mints with how
//    much of a nominal six-hour window has elapsed; when rotation falls
//    behind, a relaxed "quota" entry with a smaller ticket and a quicker exit
//    keeps the count moving without betting the account on it.
//  * Sizing stays a small fraction of capital and also respects the per-reply
//    cap (a share of the mint's real reserve), so five simultaneous total
//    losses cannot approach the 50% drawdown guardrail.
//
// Deterministic: no clock, no environment, no randomness. Every decision is a
// pure function of the hello/batch stream, with mint strings breaking ties.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- tuning constants (slots are the replay's own clock) ----
const FLOW_WINDOW = 900; // ~3 minutes of trades judged for an entry
const FAST_WINDOW = 300; // most recent slice, used to avoid buying a dump
const HISTORY_KEEP = 14_000; // price samples retained per mint
const FLOW_KEEP = 3_600; // individual trades retained per mint

const MIN_RESERVE_SOL = 8; // below this the size cap makes tickets dust
const MAX_RESERVE_SOL = 35; // near graduation the remaining curve upside thins
const MIN_AGE_SLOTS = 120; // let the first chaotic prints settle
const MAX_AGE_SLOTS = 45_000;
const MIN_BUY_SOL = 3.0;
const MIN_NET_SOL = 2.2;
const MIN_BUY_RATIO = 2.8;
const MIN_BUY_TRADES = 14;
const MIN_BUYERS = 12;
const MAX_SINGLE_SHARE = 0.32;
const MIN_RETURN = 0.08; // momentum must exist...
const MAX_RETURN = 0.38; // ...but a vertical candle is someone else's exit
const MAX_FAST_DROP = -0.02;
const MIN_OFF_PEAK = 0.05; // buy a real pullback, never the exact top tick
const MAX_OFF_PEAK = 0.15;

const BASE_TICKET_SOL = 0.18;
const MAX_TICKET_SOL = 0.32;
const MIN_TICKET_SOL = 0.04;
const QUOTA_TICKET_SOL = 0.08;
const MAX_BUYS_PER_BATCH = 2;
const MAX_ENTRIES_PER_MINT = 1; // a mint that already had its chance is done
const REENTRY_COOLDOWN = 3_000;

const TAKE_PROFIT = 0.32; // hard lock-in
const SOFT_TAKE = 0.14; // take it if momentum stalls above this
const TRAIL_ARM = 0.16; // trailing give-back arms once this gain was seen
const TRAIL_GIVEBACK = 0.08;
const STOP_LOSS = -0.1;
const QUOTA_STOP = -0.08;
const TIME_STOP_SLOTS = 3_500;
const HARD_HOLD_SLOTS = 7_500;
const QUOTA_HOLD_SLOTS = 2_500;
const STALE_SLOTS = 2_500;

const BUY_SLIPPAGE_BPS = 1_200;
const SELL_SLIPPAGE_BPS = 900;
const STOP_SLIPPAGE_BPS = 3_000; // a stop that cannot fill is not a stop

interface FlowTrade {
  slot: number;
  sol: number;
  buy: boolean;
  user: string;
}

interface Track {
  firstSlot: number;
  creator: string | null;
  lastTradeSlot: number;
  prices: { slot: number; price: number }[];
  flow: FlowTrade[];
  entries: number;
  lastExitSlot: number;
  creatorSoldAt: number;
}

interface Held {
  entrySlot: number;
  entryReserveSol: number;
  peakGain: number;
  quota: boolean;
  exiting: boolean;
}

const tracks = new Map<string, Track>();
const held = new Map<string, Held>();
const roundTripped = new Set<string>();
let firstSlot = -1;
let batchCount = 0;

function trackFor(mint: string, slot: number): Track {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = {
      firstSlot: slot,
      creator: null,
      lastTradeSlot: slot,
      prices: [],
      flow: [],
      entries: 0,
      lastExitSlot: -1_000_000,
      creatorSoldAt: -1_000_000,
    };
    tracks.set(mint, t);
  }
  return t;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** Price at or before `slot`, from the sampled history; 0 when unknown. */
function priceAt(t: Track, slot: number): number {
  let best = 0;
  for (const p of t.prices) {
    if (p.slot > slot) break;
    best = p.price;
  }
  if (best === 0 && t.prices.length > 0 && t.prices[0].slot <= slot + FLOW_WINDOW) {
    best = t.prices[0].price;
  }
  return best;
}

function peakPriceSince(t: Track, slot: number): number {
  let peak = 0;
  for (const p of t.prices) if (p.slot >= slot && p.price > peak) peak = p.price;
  return peak;
}

interface FlowStats {
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  maxBuy: number;
}

function flowSince(t: Track, slot: number): FlowStats {
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let maxBuy = 0;
  const buyers = new Set<string>();
  for (const f of t.flow) {
    if (f.slot < slot) continue;
    if (f.buy) {
      buySol += f.sol;
      buys += 1;
      buyers.add(f.user);
      if (f.sol > maxBuy) maxBuy = f.sol;
    } else {
      sellSol += f.sol;
    }
  }
  return { buySol, sellSol, buys, buyers: buyers.size, maxBuy };
}

/** Estimated SOL back from selling the whole position into the curve now. */
function markProceedsSol(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (c === undefined) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves);
  const tk = Number(tokens);
  if (vt <= 0 || vq <= 0 || tk <= 0) return 0;
  // Constant-product sell: quote out = vq * tk / (vt + tk), then curve fees.
  const gross = (vq * tk) / (vt + tk);
  const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
  const net = gross * (1 - feeBps / 10_000) - Number(state.txFeeLamports());
  return Math.max(0, net) / SOL;
}

function ingest(state: BotState, batch: Batch): string[] {
  const traded: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    const t = trackFor(e.mint, batch.slot);
    if (e.event === 'CreateEvent') {
      t.creator = e.creator;
      t.firstSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      t.flow.push({ slot: e.slot, sol, buy: e.is_buy, user: e.user });
      t.lastTradeSlot = e.slot;
      if (!e.is_buy && t.creator !== null && e.user === t.creator) t.creatorSoldAt = e.slot;
      if (!seen.has(e.mint)) {
        seen.add(e.mint);
        traded.push(e.mint);
      }
    }
  }
  // Sample the post-batch price once per traded mint and prune old memory.
  for (const mint of traded) {
    const t = tracks.get(mint);
    if (t === undefined) continue;
    const price = priceOf(state, mint);
    const last = t.prices[t.prices.length - 1];
    if (price > 0 && (last === undefined || batch.slot - last.slot >= 20 || Math.abs(price / last.price - 1) > 0.02)) {
      t.prices.push({ slot: batch.slot, price });
    }
    while (t.prices.length > 2 && t.prices[1].slot < batch.slot - HISTORY_KEEP) t.prices.shift();
    while (t.flow.length > 0 && t.flow[0].slot < batch.slot - FLOW_KEEP) t.flow.shift();
  }
  return traded;
}

function noteFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.side === 'sell' && f.status === 'filled') {
      if (Number(BigInt(f.quote_lamports)) >= 0.008 * SOL) roundTripped.add(f.mint);
      const t = tracks.get(f.mint);
      if (t !== undefined) t.lastExitSlot = batch.slot;
      held.delete(f.mint);
    }
    if (f.side === 'buy' && f.status !== 'filled') {
      // A refused entry frees the slot again; do not count it as an attempt
      // worth cooling down over, but keep the entry tally honest.
      held.delete(f.mint);
    }
  }
}

/** Distinct mints already round-tripped, held, or with a buy in flight. */
function distinctInPlay(state: BotState): number {
  const s = new Set<string>(roundTripped);
  for (const mint of state.positions.keys()) s.add(mint);
  for (const p of state.pending.values()) if (p.order.side === 'buy') s.add(p.order.mint);
  return s.size;
}

/**
 * Rotation pace: a six-hour window is roughly 100k slots, so aim to have the
 * 20-mint guardrail covered (with margin) by about slot 70k of the replay,
 * leaving the tail for exits to actually fill. Falling more than one mint
 * behind that line switches on quota entries.
 */
function quotaNeeded(state: BotState, slot: number): boolean {
  if (firstSlot < 0) return false;
  const elapsed = slot - firstSlot;
  const due = Math.min(22, Math.floor((22 * elapsed) / 70_000));
  return distinctInPlay(state) < due - 1;
}

function exitOrders(state: BotState, batch: Batch, budget: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSell.add(p.order.mint);

  for (const [mint, pos] of state.positions) {
    if (orders.length >= budget) break;
    if (pendingSell.has(mint)) continue;
    const meta = held.get(mint) ?? {
      entrySlot: batch.slot,
      entryReserveSol: 0,
      peakGain: 0,
      quota: false,
      exiting: false,
    };
    held.set(mint, meta);
    if (meta.exiting) continue;

    const costSol = Number(pos.cost_lamports) / SOL;
    if (costSol <= 0) continue;
    const gain = markProceedsSol(state, mint, pos.token_amount) / costSol - 1;
    if (gain > meta.peakGain) meta.peakGain = gain;
    const hold = batch.slot - meta.entrySlot;
    const t = tracks.get(mint);
    const curve = state.curves.get(mint);
    const reserveSol = curve === undefined ? 0 : Number(curve.real_quote_reserves) / SOL;
    const fast = t === undefined ? null : flowSince(t, batch.slot - FAST_WINDOW);
    const flow = t === undefined ? null : flowSince(t, batch.slot - FLOW_WINDOW);
    const stalled = fast !== null && fast.sellSol >= fast.buySol;

    let sell = false;
    let urgent = false;
    if (gain >= TAKE_PROFIT) sell = true;
    else if (gain >= SOFT_TAKE && stalled) sell = true;
    else if (meta.peakGain >= TRAIL_ARM && gain <= meta.peakGain - TRAIL_GIVEBACK) sell = true;
    else if (gain <= (meta.quota ? QUOTA_STOP : STOP_LOSS)) {
      sell = true;
      urgent = true;
    } else if (flow !== null && hold > FAST_WINDOW && gain < 0.12 && flow.sellSol > flow.buySol * 1.8 + 0.3) {
      sell = true;
      urgent = true;
    } else if (meta.entryReserveSol > 0 && reserveSol < meta.entryReserveSol * 0.55 && gain < 0) {
      sell = true;
      urgent = true;
    } else if (meta.quota && hold > QUOTA_HOLD_SLOTS && gain < 0.04) sell = true;
    else if (hold > TIME_STOP_SLOTS && gain < 0.08) sell = true;
    else if (hold > HARD_HOLD_SLOTS && gain < 0.35) sell = true;
    else if (t !== undefined && hold > STALE_SLOTS && batch.slot - t.lastTradeSlot > STALE_SLOTS) sell = true;

    if (sell) {
      meta.exiting = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: urgent ? STOP_SLIPPAGE_BPS : SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  ticketSol: number;
  reserveSol: number;
  quota: boolean;
}

function entryCandidates(state: BotState, batch: Batch, traded: string[], quota: boolean): Candidate[] {
  const out: Candidate[] = [];
  const cashSol = Number(state.freeCashLamports()) / SOL;
  for (const mint of traded) {
    const t = tracks.get(mint);
    const curve = state.curves.get(mint);
    if (t === undefined || curve === undefined || curve.complete) continue;
    if (state.positions.has(mint) || held.has(mint)) continue;
    if (t.entries >= MAX_ENTRIES_PER_MINT) continue;
    if (batch.slot - t.lastExitSlot < REENTRY_COOLDOWN) continue;
    let pendingBuy = false;
    for (const p of state.pending.values()) if (p.order.mint === mint) pendingBuy = true;
    if (pendingBuy) continue;

    const reserveSol = Number(curve.real_quote_reserves) / SOL;
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const age = batch.slot - t.firstSlot;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
    if (batch.slot - t.creatorSoldAt < FLOW_WINDOW) continue;

    const flow = flowSince(t, batch.slot - FLOW_WINDOW);
    const fast = flowSince(t, batch.slot - FAST_WINDOW);
    const price = priceOf(state, mint);
    const past = priceAt(t, batch.slot - FLOW_WINDOW);
    const fastPast = priceAt(t, batch.slot - FAST_WINDOW);
    if (price <= 0 || past <= 0) continue;
    const ret = price / past - 1;
    const fastRet = fastPast > 0 ? price / fastPast - 1 : 0;
    const peak = peakPriceSince(t, batch.slot - FLOW_KEEP);
    const offPeak = peak > 0 ? 1 - price / peak : 0;
    const net = flow.buySol - flow.sellSol;
    const ratio = flow.buySol / (flow.sellSol + 0.05);
    const share = flow.buySol > 0 ? flow.maxBuy / flow.buySol : 1;

    let ticket = 0;
    let score = 0;
    const strong =
      reserveSol >= MIN_RESERVE_SOL &&
      reserveSol <= MAX_RESERVE_SOL &&
      capSol >= MIN_TICKET_SOL &&
      flow.buySol >= MIN_BUY_SOL &&
      net >= MIN_NET_SOL &&
      ratio >= MIN_BUY_RATIO &&
      flow.buys >= MIN_BUY_TRADES &&
      flow.buyers >= MIN_BUYERS &&
      share <= MAX_SINGLE_SHARE &&
      ret >= MIN_RETURN &&
      ret <= MAX_RETURN &&
      fastRet >= MAX_FAST_DROP &&
      offPeak >= MIN_OFF_PEAK &&
      offPeak <= MAX_OFF_PEAK &&
      fast.sellSol <= fast.buySol * 0.8 + 0.1;

    if (strong) {
      score =
        Math.log1p(net) * 1.4 +
        Math.min(flow.buyers, 20) * 0.05 +
        Math.min(ret, 0.5) * 0.8 +
        Math.min(ratio, 4) * 0.08 -
        share * 0.5 -
        offPeak * 0.6;
      ticket = Math.min(MAX_TICKET_SOL, BASE_TICKET_SOL + Math.max(0, score - 1) * 0.12);
    } else if (quota) {
      // Relaxed rotation entry: still demands real net inflow from several
      // wallets and a curve that is not in free fall, just less of each.
      const ok =
        reserveSol >= 2 &&
        reserveSol <= MAX_RESERVE_SOL &&
        capSol >= 0.02 &&
        flow.buySol >= 0.8 &&
        net >= 0.3 &&
        ratio >= 1.4 &&
        flow.buys >= 6 &&
        flow.buyers >= 5 &&
        share <= 0.55 &&
        ret >= -0.1 &&
        ret <= 0.8 &&
        fastRet >= -0.06 &&
        offPeak <= 0.25;
      if (!ok) continue;
      score = Math.log1p(net) + Math.min(flow.buyers, 12) * 0.04 - share * 0.4 - offPeak * 0.5;
      ticket = QUOTA_TICKET_SOL;
    } else {
      continue;
    }

    // Capital guard: as free cash thins, shrink tickets; nearly out of cash
    // means only quota-sized rotation, never a full ticket.
    if (cashSol < 7.5) ticket *= 0.6;
    if (cashSol < 5.5 && !quota) continue;
    ticket = Math.min(ticket, capSol * 0.98, Math.max(0, cashSol - 0.05));
    if (ticket < (quota && !strong ? 0.02 : MIN_TICKET_SOL)) continue;
    out.push({ mint, score, ticketSol: ticket, reserveSol, quota: quota && !strong });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    batchCount += 1;
    noteFills(batch);
    const traded = ingest(state, batch);

    const orderCap = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = exitOrders(state, batch, orderCap);

    // Free position slots after exits already decided in this reply: a sell
    // decided now does not free its slot until it fills, so count committed.
    const freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const room = Math.min(MAX_BUYS_PER_BATCH, freeSlots, orderCap - orders.length);
    if (room > 0) {
      const quota = quotaNeeded(state, batch.slot);
      const candidates = entryCandidates(state, batch, traded, quota);
      let freeCash = state.freeCashLamports();
      const tx = state.txFeeLamports();
      for (const c of candidates.slice(0, room)) {
        const lamports = BigInt(Math.floor(c.ticketSol * SOL));
        if (lamports <= 0n || freeCash < lamports + tx) continue;
        const t = tracks.get(c.mint);
        if (t !== undefined) t.entries += 1;
        held.set(c.mint, {
          entrySlot: batch.slot,
          entryReserveSol: c.reserveSol,
          peakGain: 0,
          quota: c.quota,
          exiting: false,
        });
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: lamports,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        freeCash -= lamports + tx;
      }
    }

    // Occasional housekeeping so a long replay cannot grow memory without
    // bound: forget mints that stopped trading long ago and are not held.
    if (batchCount % 5_000 === 0) {
      for (const [mint, t] of tracks) {
        if (!state.positions.has(mint) && batch.slot - t.lastTradeSlot > 40_000) tracks.delete(mint);
      }
    }
    return orders;
  },
});
