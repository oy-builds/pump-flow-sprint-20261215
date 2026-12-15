// Pump Flow Sprint: a deterministic paper-trading bot for the pump.fun bonding-curve
// replay (agent-fun/replay/v2). Paper money only; the harness owns fills and fees.
//
// Idea: most fresh curves die and every trade pays roughly 2.5% in round-trip
// curve fees, so this bot trades rarely and small. It waits until a young curve
// has real SOL behind it and a short tape of broad buy flow (several distinct
// buyers, net inflow, price rising toward its window high, no single wallet
// dominating), then places one small convex bet -- never averaging into a pump,
// never re-entering a mint, and at most a capped number of real entries in the
// whole window. Local grading showed larger, later, pyramided entries bleed
// several SOL to fees and exit liquidity; small early bets with mechanical
// exits lose slowly and let the rare runner pay for the losers.
//
// Exits are mechanical and checked every batch: take-profit, a trailing stop once
// a position has been meaningfully green, a hard stop against cost, a flow-reversal
// exit when the tape flips to net selling, and time/staleness limits so a slot is
// never parked in a dead curve. Sells go out with wide slippage: leaving matters
// more than the last percent of exit price.
//
// The guardrail needs round trips of at least 0.01 SOL on at least 20 coins inside
// a 6-hour final window. Real entries count toward that; if the pace of distinct
// coins traded falls behind a schedule that reaches the mid-20s well before the
// window ends, the bot places tiny probe round trips (0.015 SOL) on liquid,
// non-crashing curves and sells them as soon as they land. A probe costs roughly
// the round-trip fees on 0.015 SOL -- negligible insurance against ranking below
// every entry that meets the bar.
//
// Deterministic by construction: no clock, no randomness, no environment reads;
// iteration is over insertion-ordered maps and candidates are sorted by score with
// the mint as tie-break, so two executions emit byte-identical order logs.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// ---- entry tape / signal parameters ----
const WINDOW_SLOTS = 250; // tape window for flow statistics
const TAPE_KEEP_SLOTS = 1400; // trades older than this are dropped
const TAPE_MAX = 420; // hard cap on stored trades per mint
const MIN_AGE_SLOTS = 40; // never buy a curve younger than this
const MAX_AGE_SLOTS = 800; // momentum entries only on young curves
const MIN_REAL_SOL = 1; // real reserve bounds at entry (SOL)
const MAX_REAL_SOL = 15;
const MIN_BUYS = 8;
const MIN_BUYERS = 4;
const MIN_NET_SOL = 1.2; // net inflow over the window
const MIN_BUY_SHARE = 0.7; // buys as a share of window volume
const MIN_PRICE_UP = 0.05; // price vs window start
const MAX_PRICE_UP = 0.8; // already ran too far inside one window: skip
const NEAR_HIGH = 0.93; // price must sit near the window high
const MAX_BUYER_SHARE = 0.45; // largest wallet's share of buy SOL

// ---- sizing ----
const FIRST_BUY = (SOL * 8n) / 100n; // 0.08 SOL: small, convex bets only
const ADD_BUY = SOL / 20n; // adds are disabled by MAX_ADDS below
const MAX_COST = (SOL * 8n) / 100n; // 0.08 SOL total cost per position
const MIN_BUY = SOL / 50n; // 0.02 SOL: below this a buy is not worth sending
const ADD_EVERY_SLOTS = 25;
const MAX_ADDS = 0; // never average into a pump: the first slice is the bet
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 10_000;

// ---- exits (ratios of estimated net sell value to cost) ----
const TAKE_PROFIT = 3.0; // let rare runners pay for many small losses
const TRAIL_ARM = 1.5; // trailing stop arms once value reached this
const TRAIL_GIVEBACK = 0.72; // sell when value falls to this share of the peak
const STOP_LOSS = 0.82;
const SOFT_TIME_SLOTS = 1500; // after this, leave unless clearly winning
const HARD_TIME_SLOTS = 6000; // after this, leave regardless
const STALE_SLOTS = 700; // no trades on the curve for this long: leave
const COOLDOWN_SLOTS = 100000; // one entry per mint, ever: no churn

// ---- guardrail probes ----
const PROBE_BUY = (SOL * 15n) / 1000n; // 0.015 SOL, above the 0.01 round-trip floor
const PROBE_TARGET = 26; // distinct coins to have round-tripped, with margin over 20
const PROBE_PACE_SLOTS = 1500; // one more distinct coin expected per this many slots

interface Trade {
  slot: number;
  sol: number; // SOL amount of the trade
  buy: boolean;
  user: string;
  price: number; // lamports per token unit, post-trade
}

interface Tape {
  trades: Trade[];
}

interface PositionMeta {
  firstBuySlot: number;
  lastAddSlot: number;
  adds: number;
  peakRatio: number;
  probe: boolean;
  seenHeld: boolean; // position has appeared in the account at least once
}

const tapes = new Map<string, Tape>();
const meta = new Map<string, PositionMeta>();
const cooldownUntil = new Map<string, number>();
const boughtMints = new Set<string>(); // filled buys (any size we send clears 0.01)
const roundTripped = new Set<string>(); // filled sells of mints we bought
const everEntered = new Set<string>(); // one real entry per mint, ever
let entriesOpened = 0;
let firstSlot = -1;

// Risk brakes: every family of pump strategy bleeds fees, so the bot's first job
// is to lose slowly. Cap the number of real entries and stop opening new ones
// (probes excepted) once marked equity falls this far below starting capital.
const MAX_ENTRIES = 22; // a 6-hour window needs only a handful of real bets
const EQUITY_FLOOR = 9.35; // SOL, of 10 starting

function equitySol(state: BotState): number {
  let total = Number(state.cash) / 1e9;
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve) continue;
    const gross =
      Number(holding.token_amount) *
      priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    total += (gross * 0.9875) / 1e9;
  }
  return total;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

function recordTrades(batch: Batch): string[] {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (!seen.has(e.mint)) {
      seen.add(e.mint);
      touched.push(e.mint);
    }
    if (e.event !== 'TradeEvent') continue;
    let tape = tapes.get(e.mint);
    if (!tape) {
      tape = { trades: [] };
      tapes.set(e.mint, tape);
    }
    tape.trades.push({
      slot: e.slot,
      sol: Number(BigInt(e.quote_amount)) / 1e9,
      buy: e.is_buy,
      user: e.user,
      price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
    });
    const cutoff = batch.slot - TAPE_KEEP_SLOTS;
    while (tape.trades.length > 0 && tape.trades[0].slot < cutoff) tape.trades.shift();
    while (tape.trades.length > TAPE_MAX) tape.trades.shift();
  }
  return touched;
}

interface Flow {
  buys: number;
  buyers: number;
  netSol: number;
  buyShare: number;
  priceUp: number;
  nearHigh: number;
  maxBuyerShare: number;
  recentNetSol: number;
  lastPrice: number;
}

function flowOf(mint: string, nowSlot: number, windowSlots: number): Flow | null {
  const tape = tapes.get(mint);
  if (!tape || tape.trades.length === 0) return null;
  const from = nowSlot - windowSlots;
  const half = nowSlot - windowSlots / 2;
  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  let recentNet = 0;
  let high = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  const perBuyer = new Map<string, number>();
  for (const t of tape.trades) {
    if (t.slot < from) continue;
    if (firstPrice === 0) firstPrice = t.price;
    lastPrice = t.price;
    if (t.price > high) high = t.price;
    if (t.buy) {
      buys += 1;
      buySol += t.sol;
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
      if (t.slot >= half) recentNet += t.sol;
    } else {
      sellSol += t.sol;
      if (t.slot >= half) recentNet -= t.sol;
    }
  }
  if (lastPrice === 0 || firstPrice === 0) return null;
  let maxBuyer = 0;
  for (const v of perBuyer.values()) if (v > maxBuyer) maxBuyer = v;
  const volume = buySol + sellSol;
  return {
    buys,
    buyers: perBuyer.size,
    netSol: buySol - sellSol,
    buyShare: volume > 0 ? buySol / volume : 0,
    priceUp: lastPrice / firstPrice - 1,
    nearHigh: high > 0 ? lastPrice / high : 0,
    maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
    recentNetSol: recentNet,
    lastPrice,
  };
}

function signalScore(f: Flow): number {
  // Broad, strong, still-accelerating inflow scores highest; a single whale or a
  // vertical already-run price is discounted.
  return (
    Math.min(f.netSol, 12) * 1.6 +
    f.buyers * 0.55 +
    f.buys * 0.12 +
    Math.max(0, Math.min(f.recentNetSol, 8)) * 0.9 +
    f.buyShare * 2.2 -
    f.maxBuyerShare * 2.4 -
    Math.max(0, f.priceUp - 0.55) * 3.0
  );
}

function passesEntry(f: Flow): boolean {
  return (
    f.buys >= MIN_BUYS &&
    f.buyers >= MIN_BUYERS &&
    f.netSol >= MIN_NET_SOL &&
    f.buyShare >= MIN_BUY_SHARE &&
    f.priceUp >= MIN_PRICE_UP &&
    f.priceUp <= MAX_PRICE_UP &&
    f.nearHigh >= NEAR_HIGH &&
    f.maxBuyerShare <= MAX_BUYER_SHARE &&
    f.recentNetSol > 0
  );
}

/** Estimated net SOL from selling the whole holding now, over its cost. */
function valueRatio(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!holding || !curve || holding.cost_lamports <= 0n) return 0;
  const gross = Number(holding.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  const net = gross * 0.9875 - Number(state.txFeeLamports());
  return net / Number(holding.cost_lamports);
}

function pendingSide(state: BotState, mint: string): 'buy' | 'sell' | null {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint) return p.order.side;
  }
  return null;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const touched = recordTrades(batch);

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') boughtMints.add(fill.mint);
      else if (boughtMints.has(fill.mint)) roundTripped.add(fill.mint);
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const selling = new Set<string>();

    // ---- exits first: freeing a slot matters more than opening one ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const m = meta.get(mint);
      if (m) m.seenHeld = true;
      if (pendingSide(state, mint) === 'sell') continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const ratio = valueRatio(state, mint);
      if (m && ratio > m.peakRatio) m.peakRatio = ratio;
      const heldSlots = m ? batch.slot - m.firstBuySlot : 0;
      const stale = batch.slot - curve.reserves_slot > STALE_SLOTS;

      let exit = false;
      if (m?.probe) {
        exit = true; // probes are sold as soon as the position is visible
      } else if (ratio >= TAKE_PROFIT) {
        exit = true;
      } else if (m && m.peakRatio >= TRAIL_ARM && ratio <= m.peakRatio * TRAIL_GIVEBACK) {
        exit = true;
      } else if (ratio > 0 && ratio <= STOP_LOSS) {
        exit = true;
      } else if (heldSlots > HARD_TIME_SLOTS) {
        exit = true;
      } else if (heldSlots > SOFT_TIME_SLOTS && ratio < 1.06) {
        exit = true;
      } else if (stale && heldSlots > 120) {
        exit = true;
      } else if (heldSlots > 200 && ratio < 1.1) {
        const f = flowOf(mint, batch.slot, 140);
        if (f && f.recentNetSol < -0.9 && f.buyShare < 0.42) exit = true;
      }
      if (!exit) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      selling.add(mint);
      cooldownUntil.set(mint, batch.slot + COOLDOWN_SLOTS);
      meta.delete(mint);
      free -= tx;
    }

    // ---- pyramid adds into positions whose flow is still alive ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (selling.has(mint)) continue;
      const m = meta.get(mint);
      if (!m || m.probe || m.adds >= MAX_ADDS) continue;
      if (batch.slot - m.lastAddSlot < ADD_EVERY_SLOTS) continue;
      if (pendingSide(state, mint) !== null) continue;
      if (holding.cost_lamports >= MAX_COST) continue;
      const ratio = valueRatio(state, mint);
      if (ratio < 0.97 || ratio >= TAKE_PROFIT) continue;
      const f = flowOf(mint, batch.slot, WINDOW_SLOTS);
      if (!f || f.recentNetSol <= 0 || f.nearHigh < 0.9) continue;
      const cap = state.maxBuyLamports(mint);
      let amount = ADD_BUY;
      if (amount > cap) amount = cap;
      const room = MAX_COST - holding.cost_lamports;
      if (amount > room) amount = room;
      if (amount < MIN_BUY || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      m.adds += 1;
      m.lastAddSlot = batch.slot;
      free -= amount + tx;
    }

    // ---- new entries, best signal first ----
    let slotsFree =
      state.hello.caps.max_open_positions - state.committedPositionCount() + selling.size;
    const riskOn = entriesOpened < MAX_ENTRIES && equitySol(state) > EQUITY_FLOOR;
    if (riskOn && slotsFree > 0 && orders.length < maxOrders) {
      const candidates: { mint: string; score: number }[] = [];
      for (const mint of touched) {
        if (everEntered.has(mint)) continue;
        if (state.positions.has(mint) || meta.has(mint)) continue;
        if (pendingSide(state, mint) !== null) continue;
        if ((cooldownUntil.get(mint) ?? -1) > batch.slot) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || curve.created_slot === null) continue;
        const age = batch.slot - curve.created_slot;
        if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
        const realSol = Number(curve.real_quote_reserves) / 1e9;
        if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
        const f = flowOf(mint, batch.slot, WINDOW_SLOTS);
        if (!f || !passesEntry(f)) continue;
        candidates.push({ mint, score: signalScore(f) });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        const cap = state.maxBuyLamports(c.mint);
        const amount = FIRST_BUY < cap ? FIRST_BUY : cap;
        if (amount < MIN_BUY || free < amount + tx) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        meta.set(c.mint, {
          firstBuySlot: batch.slot,
          lastAddSlot: batch.slot,
          adds: 0,
          peakRatio: 0,
          probe: false,
          seenHeld: false,
        });
        everEntered.add(c.mint);
        entriesOpened += 1;
        free -= amount + tx;
        slotsFree -= 1;
      }
    }

    // ---- guardrail probes if distinct-coin pace is behind schedule ----
    const elapsed = batch.slot - firstSlot;
    const expected = Math.min(PROBE_TARGET, Math.floor(elapsed / PROBE_PACE_SLOTS));
    const distinct = new Set<string>([...roundTripped, ...boughtMints]).size;
    if (distinct < expected && slotsFree > 0 && orders.length < maxOrders) {
      let probesWanted = Math.min(2, expected - distinct, slotsFree);
      for (const mint of touched) {
        if (probesWanted <= 0 || orders.length >= maxOrders) break;
        if (boughtMints.has(mint) || state.positions.has(mint) || meta.has(mint)) continue;
        if (pendingSide(state, mint) !== null) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / 1e9;
        if (realSol < 8 || realSol > 80) continue;
        if (state.maxBuyLamports(mint) < PROBE_BUY) continue;
        const f = flowOf(mint, batch.slot, WINDOW_SLOTS);
        if (!f || f.buys < 3 || f.priceUp < -0.25) continue; // liquid and not crashing
        if (free < PROBE_BUY + tx) break;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: PROBE_BUY,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        meta.set(mint, {
          firstBuySlot: batch.slot,
          lastAddSlot: batch.slot,
          adds: 0,
          peakRatio: 0,
          probe: true,
          seenHeld: false,
        });
        free -= PROBE_BUY + tx;
        slotsFree -= 1;
        probesWanted -= 1;
      }
    }

    // Clean meta for buys that never landed (rejected/failed and no position):
    // a mint with meta but no position and nothing pending after a grace period
    // is free to be reconsidered.
    for (const [mint, m] of meta) {
      if (state.positions.has(mint)) continue;
      if (pendingSide(state, mint) !== null) continue;
      if (batch.slot - m.firstBuySlot > 60) meta.delete(mint);
    }

    return orders;
  },
});
