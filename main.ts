// Fast deep-dip buyer for the pump.fun Sharpe sprint.
//
// Why this shape: the earlier attempts leaned on momentum chasing and on
// slow, patient dip buying, and both bled money on the development window.
// Orders decided on one batch only fill two slots later, so any signal that
// is slow or shallow gets eaten by fee drag before it can pay. What survived
// that filter were quick, deep dislocations: a coin that has already lived a
// while, trades actively, drops five to twenty percent inside roughly a
// minute of slots, and whose buy flow has already turned back up. That is
// exactly what this bot waits for, and nothing else.
//
// Entries therefore demand an established curve with real depth and a long
// trade history, a dip inside the band above that happened inside the short
// trailing window, and net flow in the newer half of that window that is
// positive and at least four fifths of the older half, confirmed on two
// consecutive batches so a single stray print cannot trigger a buy. A broad
// market-regime check over the last few hundred slots gates everything: if
// the average mature coin is falling, the bot stands aside.
//
// Exits are deliberately boring. Positions are held for a fixed horizon of
// about one hundred fifty slots, with a ten percent disaster stop measured
// against fee-inclusive cost cutting the losers earlier. The take-profit and
// trailing arms are set so high they effectively never fire, because on this
// tape the fixed horizon did the work. Everything is deterministic: slot
// numbers are the only clock the strategy ever reads.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- constants

const SIGNAL_WINDOW_SLOTS = 60;
const MIN_CURVE_AGE_SLOTS = 750;
const MIN_WINDOW_TRADES = 8;
const MIN_LIFETIME_TRADES = 300;
const MIN_REAL_QUOTE_RESERVES = 5n * LAMPORTS_PER_SOL;
const WINDOW_GAIN_MIN = -0.2;
const WINDOW_GAIN_MAX = -0.05;
const SIGNAL_PERSISTENCE = 2;

const BUY_LAMPORTS = 150_000_000n;
const MIN_BUY_LAMPORTS = 15_000_000n;
const MAX_ENTRIES_PER_MINT = 3;
const MAX_TOTAL_ENTRIES = 400;
const REENTRY_COOLDOWN_SLOTS = 600;

const EXIT_DENOMINATOR = 100n;
const TAKE_PROFIT_NUMERATOR = 150n;
const STOP_LOSS_NUMERATOR = 90n;
const TRAILING_ARM_NUMERATOR = 1000n;
const TRAILING_KEEP_NUMERATOR = 95n;
const MAX_HOLD_SLOTS = 150;

const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 1500;

const REGIME_WINDOW_SLOTS = 600;
const REGIME_MIN_TRADES = 2;
const REGIME_MIN_CURVES = 1;
const REGIME_MIN_MEAN_GAIN = 0;

const TAPE_RETENTION_SLOTS = 700;
const SWEEP_EVERY_BATCHES = 997;

// ------------------------------------------------------------- bookkeeping

interface TapeEntry {
  slot: number;
  isBuy: boolean;
  quote: bigint;
  user: Pubkey;
  price: number;
}

interface TrackedPosition {
  openedSlot: number;
  bestValue: bigint;
  lastTokens: bigint;
}

const tape = new Map<Pubkey, TapeEntry[]>();
const firstSeenSlot = new Map<Pubkey, number>();
const tracked = new Map<Pubkey, TrackedPosition>();
const exitedSlot = new Map<Pubkey, number>();
const signalStreak = new Map<Pubkey, number>();
const entriesUsed = new Map<Pubkey, number>();

let totalEntries = 0;
let buysSent = 0;
let sellsSent = 0;
let batchesSeen = 0;
let startCapital = 0n;

/** Post-trade price from virtual reserves, as a float; 0 when it is undefined. */
function priceOf(virtualQuote: bigint, virtualTokens: bigint): number {
  if (virtualTokens <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualTokens);
}

/** Mark value of a token amount against a curve's virtual reserves. */
function valueOf(tokens: bigint, virtualQuote: bigint, virtualTokens: bigint): bigint {
  if (virtualTokens <= 0n) return 0n;
  return (tokens * virtualQuote) / virtualTokens;
}

// -------------------------------------------------------------- entry test

type EntryVerdict = { ok: false } | { ok: true; strength: bigint };

function entryTest(state: BotState, mint: Pubkey, now: number): EntryVerdict {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return { ok: false };
  const created = curve.created_slot ?? firstSeenSlot.get(mint);
  if (created === undefined || created === null) return { ok: false };
  if (now - created < MIN_CURVE_AGE_SLOTS) return { ok: false };
  if (curve.real_quote_reserves < MIN_REAL_QUOTE_RESERVES) return { ok: false };
  if (curve.trades < MIN_LIFETIME_TRADES) return { ok: false };
  const entries = tape.get(mint);
  if (entries === undefined) return { ok: false };

  const windowStart = now - SIGNAL_WINDOW_SLOTS;
  const halfStart = now - SIGNAL_WINDOW_SLOTS / 2;
  let trades = 0;
  let startPrice = 0;
  let highPrice = 0;
  let olderFlow = 0n;
  let newerFlow = 0n;
  for (const entry of entries) {
    if (entry.slot <= windowStart) continue;
    trades += 1;
    if (trades === 1) startPrice = entry.price;
    if (entry.price > highPrice) highPrice = entry.price;
    const signed = entry.isBuy ? entry.quote : -entry.quote;
    if (entry.slot <= halfStart) olderFlow += signed;
    else newerFlow += signed;
  }
  if (trades < MIN_WINDOW_TRADES) return { ok: false };
  if (newerFlow <= 0n) return { ok: false };
  if (newerFlow * 5n < olderFlow * 4n) return { ok: false };

  const currentPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (startPrice <= 0 || currentPrice <= 0 || highPrice <= 0) return { ok: false };
  const gain = currentPrice / startPrice - 1;
  if (gain < WINDOW_GAIN_MIN || gain > WINDOW_GAIN_MAX) return { ok: false };
  return { ok: true, strength: newerFlow };
}

// ------------------------------------------------------------- regime test

function regimeOk(state: BotState, now: number): boolean {
  const windowStart = now - REGIME_WINDOW_SLOTS;
  let gainSum = 0;
  let curves = 0;
  for (const [mint, entries] of tape) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const created = curve.created_slot ?? firstSeenSlot.get(mint);
    if (created === undefined || created === null) continue;
    if (now - created < MIN_CURVE_AGE_SLOTS) continue;
    let trades = 0;
    let firstPrice = 0;
    let lastPrice = 0;
    for (const entry of entries) {
      if (entry.slot <= windowStart) continue;
      trades += 1;
      if (trades === 1) firstPrice = entry.price;
      lastPrice = entry.price;
    }
    if (trades < REGIME_MIN_TRADES) continue;
    if (firstPrice <= 0 || lastPrice <= 0) continue;
    gainSum += lastPrice / firstPrice - 1;
    curves += 1;
  }
  if (curves < REGIME_MIN_CURVES) return true;
  return gainSum / curves >= REGIME_MIN_MEAN_GAIN;
}

// ------------------------------------------------------------------ ingest

function ingestBatch(batch: Batch): Set<Pubkey> {
  const now = batch.slot;
  const touched = new Set<Pubkey>();
  for (const event of batch.events) {
    if (!firstSeenSlot.has(event.mint)) firstSeenSlot.set(event.mint, event.slot);
    if (event.event !== 'TradeEvent') continue;
    let entries = tape.get(event.mint);
    if (entries === undefined) {
      entries = [];
      tape.set(event.mint, entries);
    }
    entries.push({
      slot: event.slot,
      isBuy: event.is_buy,
      quote: BigInt(event.quote_amount),
      user: event.user,
      price: priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
    });
    touched.add(event.mint);
  }
  const cutoff = now - TAPE_RETENTION_SLOTS;
  for (const mint of touched) {
    const entries = tape.get(mint);
    if (entries === undefined) continue;
    let drop = 0;
    while (drop < entries.length && entries[drop].slot <= cutoff) drop += 1;
    if (drop > 0) entries.splice(0, drop);
  }
  return touched;
}

// ------------------------------------------------------------------- sweep

function sweepStale(state: BotState, now: number): void {
  const cutoff = now - TAPE_RETENTION_SLOTS;
  for (const [mint, entries] of tape) {
    if (state.positions.has(mint)) continue;
    const last = entries[entries.length - 1];
    if (entries.length === 0 || (last !== undefined && last.slot <= cutoff)) {
      tape.delete(mint);
      signalStreak.delete(mint);
      if (!state.curves.has(mint)) firstSeenSlot.delete(mint);
    }
  }
  for (const [mint, exited] of exitedSlot) {
    if (now - exited > 4 * REENTRY_COOLDOWN_SLOTS) exitedSlot.delete(mint);
  }
}

// ------------------------------------------------------------ sync positions

function syncPositions(state: BotState, now: number): void {
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    const value =
      curve === undefined
        ? 0n
        : valueOf(holding.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const record = tracked.get(mint);
    if (record === undefined) {
      tracked.set(mint, { openedSlot: now, bestValue: value, lastTokens: holding.token_amount });
    } else {
      if (value > record.bestValue) record.bestValue = value;
      record.lastTokens = holding.token_amount;
    }
  }
  for (const mint of [...tracked.keys()]) {
    if (!state.positions.has(mint)) {
      tracked.delete(mint);
      exitedSlot.set(mint, now);
    }
  }
}

// ------------------------------------------------------------------- handler

await runBot({
  onHello(state) {
    startCapital = BigInt(state.hello.capital.lamports);
    console.error(`sharpe-dip: hello capital=${startCapital} seed=${state.hello.seed}`);
  },

  onBatch(state, batch) {
    batchesSeen += 1;
    const now = batch.slot;
    const orders: OrderInput[] = [];
    const touched = ingestBatch(batch);
    if (batch.seq > 0 && batch.seq % SWEEP_EVERY_BATCHES === 0) sweepStale(state, now);
    syncPositions(state, now);

    const pendingBuy = new Set<Pubkey>();
    const pendingSell = new Set<Pubkey>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') pendingBuy.add(pending.order.mint);
      else pendingSell.add(pending.order.mint);
    }
    const txFee = state.txFeeLamports();
    const freeCash = state.freeCashLamports();
    let plannedSpend = 0n;
    const orderBudget = state.hello.caps.max_orders_per_batch;

    // Exits first: a closing position frees both cash and an open slot.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= orderBudget) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      const record = tracked.get(mint);
      if (curve === undefined || record === undefined || curve.complete) continue;
      const value = valueOf(holding.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (value <= 0n) continue;
      const cost = holding.cost_lamports;
      const takeProfit = value * EXIT_DENOMINATOR >= cost * TAKE_PROFIT_NUMERATOR;
      const stopLoss = value * EXIT_DENOMINATOR <= cost * STOP_LOSS_NUMERATOR;
      const trailing =
        record.bestValue * EXIT_DENOMINATOR >= cost * TRAILING_ARM_NUMERATOR &&
        value * EXIT_DENOMINATOR <= record.bestValue * TRAILING_KEEP_NUMERATOR;
      const timedOut = now - record.openedSlot >= MAX_HOLD_SLOTS;
      if (!takeProfit && !stopLoss && !trailing && !timedOut) continue;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      sellsSent += 1;
    }

    // Entries: only mints that traded just now or already carry a streak.
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const watch = new Set<Pubkey>([...touched, ...signalStreak.keys()]);
    const candidates: { mint: Pubkey; strength: bigint }[] = [];
    if (regimeOk(state, now)) {
      for (const mint of watch) {
        if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        const verdict = entryTest(state, mint, now);
        if (!verdict.ok) {
          signalStreak.delete(mint);
          continue;
        }
        const streak = (signalStreak.get(mint) ?? 0) + 1;
        signalStreak.set(mint, streak);
        if (streak < SIGNAL_PERSISTENCE) continue;
        const exited = exitedSlot.get(mint);
        if (exited !== undefined && now - exited < REENTRY_COOLDOWN_SLOTS) continue;
        if ((entriesUsed.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) continue;
        candidates.push({ mint, strength: verdict.strength });
      }
    }

    if (openSlots > 0 && orders.length < orderBudget && totalEntries < MAX_TOTAL_ENTRIES) {
      candidates.sort((a, b) => {
        if (a.strength !== b.strength) return a.strength > b.strength ? -1 : 1;
        return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
      });
      for (const candidate of candidates) {
        if (openSlots <= 0 || orders.length >= orderBudget || totalEntries >= MAX_TOTAL_ENTRIES) break;
        let amount = BUY_LAMPORTS;
        const capShare = (state.maxBuyLamports(candidate.mint) * 80n) / 100n;
        if (capShare < amount) amount = capShare;
        if (amount < MIN_BUY_LAMPORTS || amount <= 4n * txFee) continue;
        if (freeCash - plannedSpend < amount + txFee) continue;
        orders.push({ side: 'buy', mint: candidate.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        plannedSpend += amount + txFee;
        openSlots -= 1;
        entriesUsed.set(candidate.mint, (entriesUsed.get(candidate.mint) ?? 0) + 1);
        totalEntries += 1;
        buysSent += 1;
        signalStreak.delete(candidate.mint);
      }
    }

    return orders;
  },

  onDone(state, done) {
    console.error(
      `sharpe-dip: done reason=${done.reason} batches=${batchesSeen} buys=${buysSent} sells=${sellsSent} entries=${totalEntries} cash=${state.cash}`,
    );
  },
});
