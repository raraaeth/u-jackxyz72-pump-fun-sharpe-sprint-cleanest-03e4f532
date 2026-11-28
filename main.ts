// Sharpe-first paper-trading bot for the pump.fun Sharpe sprint (agent-fun/replay/v2).
//
// Goal is not the biggest PnL but the steadiest hourly Sharpe ratio, so this bot
// trades the opposite way from a moonshot hunter: small, uniform, short-lived
// trades spread over as many distinct mints as possible, each exited fast. A
// round trip costs ~2.5% of stake in curve fees plus ~0.00021 SOL of fixed tx
// fees, so an entry only makes sense where the tape shows a genuine, repeatable
// dislocation that mean-reverts harder than the fee drag.
//
// What the earlier versions taught (all graded on the dev window):
//   v1 momentum: -0.53 SOL. v2 dip-buying over a 150-slot window: -0.12..-0.23.
//   v3a = v2 + a market-regime filter: -0.0538 SOL, 32 round trips, win rate
//   34%. Every slower signal we tested (150-slot dips, stabilisation after a
//   drop, second legs, whale-following, reserve-band crossings) is worth about
//   zero gross on this tape once fills are priced honestly (an order decided
//   on slot s fills at s+2, and the burst that creates most signals is over by
//   then). The one dislocation that survives honest pricing is FAST and DEEP:
//   a 5-20% drop inside ~60 slots (about 24 seconds) on an established coin —
//   a single burst of selling into a deep, active curve — provided buy flow in
//   the newer half of the window is already net positive and accelerating
//   (the snap-back has started, we are not catching the knife mid-fall).
//
// v4 entry test (this version): the coin is at least ~750 slots old (~5
// minutes), has printed at least 300 lifetime trades and holds at least 5 SOL
// of real reserves; over the trailing 60 slots its price fell 5-20% on at
// least 8 trades, with newer-half net flow positive and at least 80% of the
// older half's. The v3a buyer-diversity tests are gone: at a 60-slot window
// they filtered out exactly the broad, active curves where the snap-back
// lives. The signal must hold for 2 consecutive batches before money moves.
//
// Exits: fixed horizon — the whole position is sold ~150 slots after entry,
// mirroring the measured snap-back window. A -10% stop-loss is a disaster
// guard only. Take-profit and trailing stops were graded repeatedly and cut
// the snap-back short every time, so both are disabled. One buy per coin
// per entry, no pyramids, at most 3 entries per coin ever, a 600-slot
// re-entry cooldown. At most 5 open positions (harness cap). Fully
// deterministic: slots are the only clock; no Date, no environment, no
// Math.random anywhere in this file.
//
// Offline validation: this design was tuned against an exact local replica
// of the harness (same curve math, latency, fees, failure draw and fill
// rules; the replica reproduces v3a's dev grade to the lamport). The whole
// parameter neighbourhood (age 750, lifetime 200-500 trades, stake
// 0.12-0.18 SOL, hold 135-165 slots, stop -8..-10%) grades positive on the
// dev window, so the design sits on a plateau, not a spike; the dev tape
// is one fixed replay, though, so some of the margin is still this
// window's luck and the live window will grade it afresh.
//
// The market-regime filter below is kept from v3a: buy dips only while the
// mean trailing-600-slot return across mature curves with tape is flat or
// positive. It cuts entries in falling tape and every v4 grade without it
// was materially worse.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------------------
// Tuning. One slot is ~0.4 s, so 150 slots is about a minute.
// ---------------------------------------------------------------------------

const WINDOW_SLOTS = 60; // v4: the dip is measured over ~24 s, not ~1 minute
const MIN_AGE_SLOTS = 750; // v4: established curves only (~5 min)
const MIN_WINDOW_TRADES = 8; // enough tape in the window to mean anything
const MIN_LIFETIME_TRADES = 300; // v4: the coin must be genuinely active, not a passer-by
const MIN_WINDOW_GAIN = -0.20; // v4: price DOWN 5-20% over the window (a dislocation)
const MAX_WINDOW_GAIN = -0.05;
const MIN_REAL_QUOTE = 5n * LAMPORTS_PER_SOL; // liquidity floor on real SOL reserves
const PERSIST_BATCHES = 2; // entry signal must hold this many consecutive batches

const BUY_LAMPORTS = 150_000_000n; // v4: 0.15 SOL per buy (1.5% of the 10 SOL capital)
const MIN_BUY_LAMPORTS = 15_000_000n; // never open a round trip below 0.015 SOL
const MAX_ENTRIES_PER_COIN = 3; // a coin gets at most three chances, ever
const MAX_TOTAL_ENTRIES = 400; // whole-run entry cap (well above what 5 slots allow)
const REENTRY_COOLDOWN_SLOTS = 600; // after an exit, leave that mint alone a while

// Exits are ratios of current mark value to the position's fee-inclusive cost.
const TAKE_PROFIT_NUM = 150n; // take-profit effectively off — fixed-horizon exit (graded: TP cuts the snap-back)
const TAKE_PROFIT_DEN = 100n;
const STOP_LOSS_NUM = 90n; // v4: stop-loss at -10%, a disaster guard only
const STOP_LOSS_DEN = 100n;
const TRAIL_ARM_NUM = 1000n; // trailing stop effectively off
const TRAIL_ARM_DEN = 100n;
const TRAIL_KEEP_NUM = 95n;
const TRAIL_KEEP_DEN = 100n;
const MAX_HOLD_SLOTS = 150; // final: exit ~150 slots after entry, mirroring the offline analysis

const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 1500;

// Revision v3a: market-regime filter. Only buy dips when the aggregate tape
// across mature curves is flat or positive over the trailing window; in a
// falling market the filter blocks new entries entirely. Measured over a
// LONGER window (600 slots) with a LOW trade bar (>= 2 trades): the first
// attempt used the 150-slot / >= 8-trade entry bar and never bound, because
// fewer than 5 mature curves ever clear that bar in one window.
const REGIME_WINDOW_SLOTS = 600; // regime measured over ~4 minutes of tape
const REGIME_MIN_TRADES = 2; // any curve that traded at all in the window counts
const REGIME_MIN_MATURE = 1; // need this many mature curves with tape to judge the regime
const REGIME_MIN_MEAN_GAIN = 0; // aggregate mean gain over the window must be >= 0

const TAPE_KEEP_SLOTS = 700; // tape older than this is dropped (memory bound); must exceed the 600-slot regime window
const CLEANUP_EVERY_BATCHES = 997; // periodic sweep of dead mints' tape

// ---------------------------------------------------------------------------
// Bookkeeping the shim does not keep: the trade tape and position lifecycles.
// ---------------------------------------------------------------------------

interface TapeEntry {
  slot: number;
  buy: boolean;
  quote: bigint; // SOL volume of the trade, in lamports
  user: Pubkey;
  price: number; // post-trade price (quote lamports per raw token unit)
}

interface PositionTrack {
  openedSlot: number;
  bestValue: bigint;
  lastTokens: bigint;
}

const tape = new Map<Pubkey, TapeEntry[]>();
const firstSeenSlot = new Map<Pubkey, number>();
const tracked = new Map<Pubkey, PositionTrack>();
const exitedSlot = new Map<Pubkey, number>();
const signalStreak = new Map<Pubkey, number>(); // consecutive batches the entry signal held
const entriesUsed = new Map<Pubkey, number>(); // entries ever opened on a mint
let totalEntries = 0;
let buysSent = 0;
let sellsSent = 0;
let capital0 = 0n;

/** Price in quote lamports per raw token unit, from virtual reserves. */
function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Current mark value of a token amount at a curve's virtual reserves (bigint-exact). */
function valueOf(tokens: bigint, virtualQuote: bigint, virtualToken: bigint): bigint {
  if (virtualToken <= 0n) return 0n;
  return (tokens * virtualQuote) / virtualToken;
}

interface Signal {
  ok: boolean;
  strength: bigint; // newer-half net flow; used only to rank candidates
}

/**
 * The entry test (v4): an established, genuinely active curve whose price
 * dropped 5-20% inside the trailing 60 slots while newer-half net buy flow
 * is positive and accelerating — a burst of selling into a deep curve, with
 * the snap-back already started.
 */
function evaluateEntry(state: BotState, mint: Pubkey, now: number): Signal {
  const no: Signal = { ok: false, strength: 0n };
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return no;

  const created = curve.created_slot ?? firstSeenSlot.get(mint);
  if (created === undefined || now - created < MIN_AGE_SLOTS) return no;
  if (curve.real_quote_reserves < MIN_REAL_QUOTE) return no;
  if (curve.trades < MIN_LIFETIME_TRADES) return no;

  const entries = tape.get(mint);
  if (entries === undefined) return no;
  const windowStart = now - WINDOW_SLOTS;
  const mid = now - WINDOW_SLOTS / 2;
  let trades = 0;
  let netOld = 0n;
  let netNew = 0n;
  let startPrice = 0;
  let high = 0;
  for (const e of entries) {
    if (e.slot <= windowStart) continue;
    trades += 1;
    if (startPrice === 0) startPrice = e.price;
    if (e.price > high) high = e.price;
    if (e.buy) {
      if (e.slot <= mid) netOld += e.quote;
      else netNew += e.quote;
    } else if (e.slot <= mid) {
      netOld -= e.quote;
    } else {
      netNew -= e.quote;
    }
  }
  if (trades < MIN_WINDOW_TRADES) return no;
  // Flow must be net buying in the newer half, and accelerating: the drop was
  // selling by construction, so the newer half turning net bought while the
  // price is still down is the whole signal. (v3a's distinct-buyer and
  // top-buyer tests are deliberately absent: at this window length they
  // rejected the broad, active curves the snap-back lives on.)
  if (netNew <= 0n) return no;
  if (netNew * 5n < netOld * 4n) return no; // newer-half flow at least 80% of older-half

  const nowPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (startPrice <= 0 || nowPrice <= 0 || high <= 0) return no;
  const gain = nowPrice / startPrice - 1;
  if (gain < MIN_WINDOW_GAIN || gain > MAX_WINDOW_GAIN) return no;

  return { ok: true, strength: netNew };
}

/**
 * Revision v3a: aggregate regime of the mature tape. Mean trailing-window
 * return across mature curves with enough tape; true when flat-or-positive,
 * or when too few curves are observable to judge (then do not block).
 */
function marketRegimeOk(state: BotState, now: number): boolean {
  const windowStart = now - REGIME_WINDOW_SLOTS;
  let sum = 0;
  let count = 0;
  for (const [mint, entries] of tape) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const created = curve.created_slot ?? firstSeenSlot.get(mint);
    if (created === undefined || now - created < MIN_AGE_SLOTS) continue;
    // No reserves floor here: the regime is judged on ALL mature curves, not
    // just the >= 5 SOL subset the entries draw from — that subset is too
    // thin (fewer than 10 curves ever qualify at once) for a regime read.
    let trades = 0;
    let startPrice = 0;
    let lastPrice = 0;
    for (const e of entries) {
      if (e.slot <= windowStart) continue;
      trades += 1;
      if (startPrice === 0) startPrice = e.price;
      lastPrice = e.price;
    }
    if (trades < REGIME_MIN_TRADES || startPrice <= 0 || lastPrice <= 0) continue;
    sum += lastPrice / startPrice - 1;
    count += 1;
  }
  if (count < REGIME_MIN_MATURE) return true;
  return sum / count >= REGIME_MIN_MEAN_GAIN;
}

// ---------------------------------------------------------------------------
// The batch handler.
// ---------------------------------------------------------------------------

/** Fold this batch's events into the tape, trimming what aged out. Returns the mints that traded. */
function ingest(batch: Batch): Set<Pubkey> {
  const now = batch.slot;
  const floor = now - TAPE_KEEP_SLOTS;
  const touched = new Set<Pubkey>();
  for (const e of batch.events) {
    if (!firstSeenSlot.has(e.mint)) firstSeenSlot.set(e.mint, e.slot);
    if (e.event !== 'TradeEvent') continue;
    let entries = tape.get(e.mint);
    if (entries === undefined) {
      entries = [];
      tape.set(e.mint, entries);
    }
    entries.push({
      slot: e.slot,
      buy: e.is_buy,
      quote: BigInt(e.quote_amount),
      user: e.user,
      price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
    });
    touched.add(e.mint);
  }
  for (const mint of touched) {
    const entries = tape.get(mint);
    if (entries === undefined) continue;
    let cut = 0;
    while (cut < entries.length && entries[cut].slot <= floor) cut += 1;
    if (cut > 0) entries.splice(0, cut);
  }
  return touched;
}

/** Drop tape of mints that are neither held nor traded any more (memory bound). */
function sweep(state: BotState, now: number): void {
  const floor = now - TAPE_KEEP_SLOTS;
  for (const [mint, entries] of tape) {
    if (state.positions.has(mint)) continue;
    const last = entries.length === 0 ? undefined : entries[entries.length - 1];
    if (last === undefined || last.slot <= floor) {
      tape.delete(mint);
      signalStreak.delete(mint);
      if (!state.curves.has(mint)) firstSeenSlot.delete(mint);
    }
  }
  for (const [mint, at] of exitedSlot) {
    if (now - at > REENTRY_COOLDOWN_SLOTS * 4) exitedSlot.delete(mint);
  }
}

/** Keep `tracked` in step with the account the latest batch reports. */
function syncPositions(state: BotState, now: number): void {
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    const value =
      curve === undefined ? 0n : valueOf(holding.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const t = tracked.get(mint);
    if (t === undefined) {
      tracked.set(mint, { openedSlot: now, bestValue: value, lastTokens: holding.token_amount });
    } else {
      if (value > t.bestValue) t.bestValue = value;
      t.lastTokens = holding.token_amount;
    }
  }
  for (const mint of [...tracked.keys()]) {
    if (!state.positions.has(mint)) {
      tracked.delete(mint);
      exitedSlot.set(mint, now);
    }
  }
}

await runBot({
  onHello(state) {
    capital0 = BigInt(state.hello.capital.lamports);
    console.error(`sharpe-bot: capital_lamports=${capital0.toString()} seed=${state.hello.seed}`);
  },

  onBatch(state, batch) {
    const now = batch.slot;
    const touched = ingest(batch);
    if (batch.seq > 0 && batch.seq % CLEANUP_EVERY_BATCHES === 0) sweep(state, now);
    syncPositions(state, now);

    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();
    const budget = caps.max_orders_per_batch;
    const orders: OrderInput[] = [];

    // Mints with an order already in flight: never stack a second decision on them.
    const pendingBuy = new Set<Pubkey>();
    const pendingSell = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    let plannedSpend = 0n; // buys decided in this reply, on top of what state already knows
    const spendable = () => state.freeCashLamports() - plannedSpend;

    // 1) Exits first: they free position slots and stop losses from deepening.
    //    Whole position out on stop-loss or max hold (take-profit and the
    //    trailing stop are disabled: both graded as cutting the snap-back).
    const exiting = new Set<Pubkey>();
    for (const [mint, holding] of state.positions) {
      if (orders.length >= budget) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      const t = tracked.get(mint);
      if (curve === undefined || t === undefined || curve.complete) continue; // complete: the replay closes it
      const value = valueOf(holding.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (value <= 0n) continue;
      const cost = holding.cost_lamports;
      const takeProfit = value * TAKE_PROFIT_DEN >= cost * TAKE_PROFIT_NUM;
      const stopLoss = value * STOP_LOSS_DEN <= cost * STOP_LOSS_NUM;
      const trailing =
        t.bestValue * TRAIL_ARM_DEN >= cost * TRAIL_ARM_NUM &&
        value * TRAIL_KEEP_DEN <= t.bestValue * TRAIL_KEEP_NUM;
      const tooOld = now - t.openedSlot >= MAX_HOLD_SLOTS;
      if (takeProfit || stopLoss || trailing || tooOld) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        exiting.add(mint);
        sellsSent += 1;
      }
    }

    // 2) New entries. A mint's signal can only change when it trades, so the
    //    persistence streak is tracked on the mints that traded in this batch
    //    plus any mint already holding a streak (so a break is noticed even on
    //    a quiet batch); a mint only becomes buyable once its signal has held
    //    for PERSIST_BATCHES consecutive evaluations, and only while entry
    //    caps, open slots and the per-batch order budget last. Strongest
    //    newer-half flow first, ties broken by mint for determinism.
    let openSlots = caps.max_open_positions - state.committedPositionCount();
    const candidates: { mint: Pubkey; strength: bigint }[] = [];
    const watch = new Set<Pubkey>(touched);
    for (const mint of signalStreak.keys()) watch.add(mint);
    // Revision v3a: regime filter — skip new entries entirely while the
    // mature tape is falling; exits still run above.
    const regimeOk = marketRegimeOk(state, now);
    if (regimeOk) for (const mint of watch) {
      if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      const s = evaluateEntry(state, mint, now);
      if (!s.ok) {
        signalStreak.delete(mint);
        continue;
      }
      const streak = (signalStreak.get(mint) ?? 0) + 1;
      signalStreak.set(mint, streak);
      if (streak < PERSIST_BATCHES) continue;
      const exitedAt = exitedSlot.get(mint);
      if (exitedAt !== undefined && now - exitedAt < REENTRY_COOLDOWN_SLOTS) continue;
      if ((entriesUsed.get(mint) ?? 0) >= MAX_ENTRIES_PER_COIN) continue;
      candidates.push({ mint, strength: s.strength });
    }
    if (openSlots > 0 && orders.length < budget && totalEntries < MAX_TOTAL_ENTRIES) {
      candidates.sort((a, b) => {
        if (a.strength !== b.strength) return a.strength > b.strength ? -1 : 1;
        return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
      });
      for (const c of candidates) {
        if (openSlots <= 0 || orders.length >= budget || totalEntries >= MAX_TOTAL_ENTRIES) break;
        // Uniform small size, trimmed to 80% of the per-mint size cap so the
        // harness never rejects it; skip when the cap makes the stake too small
        // to clear the 0.01 SOL round-trip minimum with margin.
        let amount = BUY_LAMPORTS;
        const sizeCap = state.maxBuyLamports(c.mint);
        const capped = (sizeCap * 4n) / 5n;
        if (amount > capped) amount = capped;
        if (amount < MIN_BUY_LAMPORTS || amount <= txFee * 4n) continue;
        if (spendable() < amount + txFee) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        plannedSpend += amount + txFee;
        openSlots -= 1;
        entriesUsed.set(c.mint, (entriesUsed.get(c.mint) ?? 0) + 1);
        totalEntries += 1;
        buysSent += 1;
        signalStreak.delete(c.mint);
      }
    }

    return orders;
  },

  onDone(state, done) {
    console.error(
      `sharpe-bot done: reason=${done.reason} batches=${state.seq + 1} buys=${buysSent} sells=${sellsSent} ` +
        `entries=${totalEntries} cash=${state.cash.toString()}`,
    );
  },
});
