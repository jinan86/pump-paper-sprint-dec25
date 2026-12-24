// Pump.fun 6H Paper Sprint — deterministic paper-trading agent.
//
// Protocol: the harness opens with a `hello` (capital, caps, fees), then
// sends one `batch` per slot carrying that slot's chain events, marks and
// our fills; we answer each batch with `orders` (buys/sells) decided on
// that slot, filling `latency_slots` later. Every decision depends only on
// the hello/batch stream — no network, no clock, no randomness — so two
// executions over the same window produce byte-identical orders.
//
// What the dev data taught (and what this bot therefore does):
//  - Chasing momentum and churning positions bleeds ~2.5% round-trip fees
//    plus adverse selection; the house pilots lose heavily that way.
//  - The least-bad entries are early and near the curve's price floor: a
//    fresh coin whose real SOL reserve has just crossed a small threshold
//    (real traction, price still close to its first print) has bounded
//    downside and convex upside if it runs. Buying later, higher, or
//    adding into strength all tested worse.
//  - Order size is capped at 1% of real reserve, so early entries are
//    necessarily small; that is a feature — losses stay tiny, drawdown
//    stays in low single digits, and a single runner can pay for the book.
//  - Exits are patient: a +35% take-profit (or trailing stop armed at
//    +30%), a wide -40% stop-loss, and a ~3h max-hold. Cutting losers
//    early or taking profit at +5% both tested worse — near the floor
//    there is little left to lose, and the occasional runner needs time.
//
// Two sleeves share the 5 position slots:
//  - Core (up to 4-5 slots): crossing entries as above, held up to ~3h.
//  - Guardrail (1 slot, until safely past the bar): tiny 0.0125 SOL flips
//    on liquid, active coins, sold after ~4 minutes or a small TP/SL, so
//    the >=20 distinct-coin round-trip guardrail is cleared with margin
//    at a cost of a few thousandths of a SOL in fees.

import { runBot, type Batch, type BotState, type OrderInput } from "./vendor/makefun-bot.ts";

// Slots run ~4.7/s: 6 hours is roughly 100k slots, 700 slots ~2.5 min.
const LAMPORTS = 1_000_000_000;

// Core entry: fresh coin, reserve just crossed, price near its floor.
const CORE_CROSS_RESERVE_SOL = 2;
const CORE_MAX_AGE_SLOTS = 700;
const CORE_MAX_MULTIPLE = 1.35; // vs first observed price
const CORE_MIN_TRADES = 2; // at least one buyer beyond the first print
const CORE_TARGET_BUY = 50_000_000; // 0.05 SOL (cap usually binds first)
const MIN_BUY = 11_000_000; // 0.011 SOL, above the 0.01 guardrail floor
const CAP_FRACTION = 0.9; // of the 1%-of-real-reserve order cap

// Core exits: let runners run, bound the tail, recycle after ~2h.
const CORE_STOP_LOSS = -0.4;
const CORE_TAKE_PROFIT = 0.35;
const CORE_TRAILING_ARM = 0.3;
const CORE_TRAILING_GIVEBACK = 0.2;
const CORE_MAX_HOLD_SLOTS = 51_000;

// Guardrail sleeve.
const GUARDRAIL_TARGET_DISTINCT = 28;
const SLEEVE_BUY = 12_500_000; // 0.0125 SOL
const SLEEVE_MIN_RESERVE_SOL = 12;
const SLEEVE_MIN_TRADES = 20;
const SLEEVE_MAX_STALE_SLOTS = 60;
const SLEEVE_HOLD_SLOTS = 1_200; // ~4 min
const SLEEVE_TAKE_PROFIT = 0.06;
const SLEEVE_STOP_LOSS = -0.08;
const SLEEVE_DEADLINE_SLOT_OFFSET = 88_000; // stop starting flips late

const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1500;

// ---------------------------------------------------------------------------
// State tracked from the batch stream
// ---------------------------------------------------------------------------

interface Coin {
  mint: string;
  createdSlot: number;
  firstPrice: number;
  lastPrice: number;
  prevRealReserveSol: number;
  realReserveSol: number;
  trades: number;
  lastTradeSlot: number;
  recentBuyLamports: number;
  recentSellLamports: number;
  recentWindowStart: number;
}

interface PositionMeta {
  sleeve: boolean;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, PositionMeta>();
const pendingSell = new Set<string>();
const pendingBuySleeve = new Set<string>();
const boughtEnough = new Set<string>(); // filled buy >= 0.01 SOL
const roundTripped = new Set<string>();
const everBought = new Set<string>();
let startSlot: number | null = null;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken === 0n ? 0 : Number(virtualQuote) / Number(virtualToken);
}

function distinctProgress(): number {
  // Distinct coins already round-tripped plus distinct coins currently
  // held/bought that will count once sold.
  const s = new Set<string>(roundTripped);
  for (const m of boughtEnough) s.add(m);
  return s.size;
}

function sleeveNeeded(slot: number): boolean {
  if (startSlot === null) return true;
  return (
    distinctProgress() < GUARDRAIL_TARGET_DISTINCT &&
    slot - startSlot < SLEEVE_DEADLINE_SLOT_OFFSET
  );
}

// ---------------------------------------------------------------------------
// Batch handling
// ---------------------------------------------------------------------------

await runBot({
  onHello() {
    // hello carries capital/caps/fees; read from state on every batch.
  },

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (startSlot === null) startSlot = slot;
    const caps = state.hello.caps;
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();

    // --- Fills: update bookkeeping. ---
    for (const fill of batch.fills) {
      if (fill.status !== "filled") {
        if (fill.side === "sell") pendingSell.delete(fill.mint);
        if (fill.side === "buy") pendingBuySleeve.delete(fill.mint);
        continue;
      }
      if (fill.side === "buy") {
        if (Number(fill.quote_lamports) >= 10_000_000) boughtEnough.add(fill.mint);
        const coin = coins.get(fill.mint);
        const px = coin?.lastPrice ?? 0;
        if (!positions.has(fill.mint)) {
          positions.set(fill.mint, {
            sleeve: pendingBuySleeve.has(fill.mint),
            entrySlot: fill.slot,
            entryPrice: px,
            peakPrice: px,
          });
        }
        pendingBuySleeve.delete(fill.mint);
      } else {
        pendingSell.delete(fill.mint);
        positions.delete(fill.mint);
        if (boughtEnough.has(fill.mint)) roundTripped.add(fill.mint);
      }
    }

    // --- Events: track coins; note core crossings and sleeve candidates
    //     on the batch where they happen (decide once, at the print). ---
    const coreCandidates: Coin[] = [];
    const sleeveCandidates: Coin[] = [];

    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        if (!coins.has(e.mint)) {
          const px = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          coins.set(e.mint, {
            mint: e.mint,
            createdSlot: slot,
            firstPrice: px,
            lastPrice: px,
            prevRealReserveSol: 0,
            realReserveSol: 0,
            trades: 0,
            lastTradeSlot: slot,
            recentBuyLamports: 0,
            recentSellLamports: 0,
            recentWindowStart: slot,
          });
        }
      } else if (e.event === "TradeEvent") {
        let coin = coins.get(e.mint);
        const px = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (!coin) {
          coin = {
            mint: e.mint,
            createdSlot: slot,
            firstPrice: px,
            lastPrice: px,
            prevRealReserveSol: 0,
            realReserveSol: 0,
            trades: 0,
            lastTradeSlot: slot,
            recentBuyLamports: 0,
            recentSellLamports: 0,
            recentWindowStart: slot,
          };
          coins.set(e.mint, coin);
        }
        coin.prevRealReserveSol = coin.realReserveSol;
        coin.realReserveSol = Number(e.real_quote_reserves) / LAMPORTS;
        if (coin.firstPrice === 0 && px > 0) coin.firstPrice = px;
        if (px > 0) coin.lastPrice = px;
        coin.trades += 1;
        coin.lastTradeSlot = slot;
        if (slot - coin.recentWindowStart > 700) {
          coin.recentWindowStart = slot;
          coin.recentBuyLamports = 0;
          coin.recentSellLamports = 0;
        }
        if (e.is_buy) coin.recentBuyLamports += Number(e.sol_amount);
        else coin.recentSellLamports += Number(e.sol_amount);

        const crossed =
          coin.prevRealReserveSol < CORE_CROSS_RESERVE_SOL &&
          coin.realReserveSol >= CORE_CROSS_RESERVE_SOL;
        if (
          crossed &&
          !everBought.has(coin.mint) &&
          slot - coin.createdSlot <= CORE_MAX_AGE_SLOTS &&
          coin.trades >= CORE_MIN_TRADES &&
          coin.firstPrice > 0 &&
          coin.lastPrice / coin.firstPrice <= CORE_MAX_MULTIPLE
        ) {
          coreCandidates.push(coin);
        }

        if (
          !everBought.has(coin.mint) &&
          coin.realReserveSol >= SLEEVE_MIN_RESERVE_SOL &&
          coin.trades >= SLEEVE_MIN_TRADES &&
          coin.recentBuyLamports >= coin.recentSellLamports
        ) {
          sleeveCandidates.push(coin);
        }
      }
    }

    // --- Exits first, freeing slots for entries in the same batch. ---
    for (const [mint, meta] of [...positions.entries()]) {
      const holding = state.positions.get(mint);
      if (!holding || holding.token_amount === 0n) {
        positions.delete(mint);
        continue;
      }
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      const px = curve
        ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)
        : coins.get(mint)?.lastPrice ?? 0;
      if (px <= 0) continue;
      if (meta.entryPrice === 0) meta.entryPrice = px;
      if (px > meta.peakPrice) meta.peakPrice = px;
      const pnl = px / meta.entryPrice - 1;
      const held = slot - meta.entrySlot;

      const shouldSell = meta.sleeve
        ? held >= SLEEVE_HOLD_SLOTS || pnl >= SLEEVE_TAKE_PROFIT || pnl <= SLEEVE_STOP_LOSS
        : pnl <= CORE_STOP_LOSS ||
          pnl >= CORE_TAKE_PROFIT ||
          (meta.peakPrice / meta.entryPrice - 1 >= CORE_TRAILING_ARM &&
            px / meta.peakPrice - 1 <= -CORE_TRAILING_GIVEBACK) ||
          held >= CORE_MAX_HOLD_SLOTS;

      if (shouldSell && orders.length < caps.max_orders_per_batch) {
        orders.push({
          side: "sell",
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingSell.add(mint);
        freeCash -= txFee;
      }
    }

    // --- Entries. Reserve one slot for the sleeve while it is needed. ---
    const committed = state.committedPositionCount();
    const sleeveOpen =
      [...positions.values()].some((p) => p.sleeve) || pendingBuySleeve.size > 0;
    const wantSleeve = sleeveNeeded(slot) && !sleeveOpen;
    let coreSlots =
      caps.max_open_positions - committed - (wantSleeve ? 1 : 0);

    for (const coin of coreCandidates) {
      if (coreSlots <= 0 || orders.length >= caps.max_orders_per_batch) break;
      if (state.positions.has(coin.mint) || positions.has(coin.mint)) continue;
      const cap = state.maxBuyLamports(coin.mint);
      const size = BigInt(Math.floor(Math.min(CORE_TARGET_BUY, Number(cap) * CAP_FRACTION)));
      if (size < BigInt(MIN_BUY)) continue;
      if (freeCash < size + txFee) continue;
      orders.push({
        side: "buy",
        mint: coin.mint,
        quote_lamports: size,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      everBought.add(coin.mint);
      freeCash -= size + txFee;
      coreSlots -= 1;
    }

    if (
      wantSleeve &&
      committed + orders.filter((o) => o.side === "buy").length < caps.max_open_positions &&
      orders.length < caps.max_orders_per_batch
    ) {
      // Most liquid candidate first; mint order breaks ties deterministically.
      sleeveCandidates.sort(
        (a, b) => b.realReserveSol - a.realReserveSol || (a.mint < b.mint ? -1 : 1),
      );
      for (const coin of sleeveCandidates) {
        if (slot - coin.lastTradeSlot > SLEEVE_MAX_STALE_SLOTS) continue;
        if (state.positions.has(coin.mint) || positions.has(coin.mint)) continue;
        const size = BigInt(SLEEVE_BUY);
        if (freeCash < size + txFee) break;
        if (state.maxBuyLamports(coin.mint) < size) continue;
        orders.push({
          side: "buy",
          mint: coin.mint,
          quote_lamports: size,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        everBought.add(coin.mint);
        pendingBuySleeve.add(coin.mint);
        freeCash -= size + txFee;
        break;
      }
    }

    return orders;
  },
});
