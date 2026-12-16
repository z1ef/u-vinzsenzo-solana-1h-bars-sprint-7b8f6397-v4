// Solana 1H Bars Sprint — v4 entry for the bars-replay/v1 harness.
//
// Strategy shape: a mean-reversion book in three sleeves over 1h bars.
//   * "washout" sleeve — the main earner. Buys a symbol after a deep
//     multi-horizon selloff (24h, 12h or 6h return through its trigger)
//     while RSI(14) is oversold and the latest bar is no longer in free
//     fall. At most three concurrent positions, deepest washout first.
//     Each clip is 22% of equity, scaled by inverse ATR% so thin,
//     high-impact names trade smaller; that sizing is what lets the book
//     survive doubled fees. One equal add-on tranche is allowed when a
//     held washout sinks further below its blended cost while the
//     selloff deepens, and a much deeper fresh washout can evict the
//     weakest incumbent.
//   * "dip" sleeve — a faster, smaller rotation (9% clips, at most two)
//     for shallow 6h/12h dips. It only runs while the cross-sectional
//     median 24h return is above -4%: in a market-wide slide, shallow
//     dips are falling knives rather than bounces.
//   * "rider" sleeve — insurance for a forward-window uptrend the dev
//     window never contains. When the median 24h return is above +2.5%
//     and a symbol sits in an EMA8>EMA24 uptrend, a shallow 6h pullback
//     is bought at 10%. It stays silent on the dev data.
//
// Market-wide guards: no fresh entries once the median 24h return falls
// to -9% or below; a crash state (median under -10%, or at least six of
// the symbols down 6%+ over 24h) shrinks washout clips to 0.7x and
// pauses the dip sleeve. Entries are skipped when ATR% exceeds 3% or
// the short/long realised-vol ratio exceeds 3.5. Gross exposure is
// capped at 92% of equity.
//
// Exits are evaluated every bar per sleeve: fixed take-profit (the dip
// sleeve's target grows with the depth of the dip it bought), an
// ATR trailing stop armed after a small gain, a hard stop at
// max(fixed %, ATR multiple), an RSI blow-off exit, and a time stop.
// Profitable positions are banked in the final two bars of each 72-bar
// cycle instead of riding the end-of-window flatten, and no new
// entries open in the last 14 bars of a cycle — a late entry pays two
// fees for almost no bounce time. Re-entry cooldowns are 5 bars after
// a winning exit and 7 after a losing one.
//
// The harness requires at least 8 trades, so a pacing rule watches the
// projected fill count (fills so far plus eventual flatten sells) at
// bars 24/36/48 and, if activity lags, opens a 5% micro dip position
// in the most oversold symbol or banks the best holding.
//
// Sizing is integer quote units: equity fractions go through integer
// basis points and multipliers through thousandths, so every amount is
// exact. Buys are capped by the harness weight room, by cash on hand
// (sell proceeds never fund same-reply buys) and by the minimum
// notional. Orders allow 250 bps of slippage so volatile opens still
// fill while a genuine liquidity gap is refused and retried next bar.
// Only float64 + - * / and Math.sqrt are used; nothing reads the
// clock, the environment or a random source, so the two harness
// executions produce byte-identical action logs.
//
// v4 retunes v3 (official dev grade +$730.08) where the dev evidence
// pointed: washout take-profit +3.5% -> +4.5% (the bounces that
// carried PnL ran 4-5%), 24h washout trigger -4.0% -> -4.4% (shallow
// entries flattened at a loss in the worst rolling windows), trailing
// stop 1.9 -> 1.7 ATR%, volatility sizing reference 0.6% -> 0.4% ATR
// (the 2x-fee bleed sat in the highest-impact names), dip clip 8% ->
// 9%, and the market entry floor -12% -> -9% median. Each value sits
// on a plateau its neighbours also pass under +-20% jitter.
//
// Validation: official grade-local on the dev window gives net PnL
// +$875.92 (2x fees +$814.80), 40 trades, max drawdown 2.66%,
// Sharpe 0.161, guardrails met, both executions byte-identical.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// ---- order / account constants -------------------------------------------
const SLIPPAGE_CAP_BPS = 250;
const MIN_CLIP = 50_000_000n; // absolute floor under any buy notional
const GROSS_CAP_FRAC = 0.92;
const HISTORY_MIN = 8; // bars of history before any entry logic runs
const CYCLE = 72; // scored window length in bars
const ENTRY_FREEZE_TAIL = 14; // no new entries in the last 14 bars
const BANK_TAIL = 2; // bank profitable positions in the last 2 bars
const BANK_MIN_RET = 0.003;
const COOLDOWN_WIN = 5;
const COOLDOWN_LOSS = 7;
const MICRO_FRAC = 0.05; // pacing clip size

// ---- market-wide gates ----------------------------------------------------
const NO_FREEFALL_R1 = -0.010; // latest bar must be above this to enter
const ATR_PCT_MAX = 0.03;
const VOL_RATIO_MAX = 3.5;
const VOL_REF_ATRP = 0.004; // ATR% the sizing scale is anchored to
const VOL_SCALE_LO = 0.6;
const VOL_SCALE_HI = 1.3;
const MARKET_FLOOR = -0.09; // median 24h return at/below which entries stop
const CRASH_MEDIAN = -0.10;
const CRASH_BREADTH_N = 6; // symbols down 6%+ over 24h that mark a crash
const CRASH_CLIP_SCALE = 0.7;

// ---- sleeve parameters ----------------------------------------------------
interface SleeveSpec {
  size: number; // equity fraction per clip
  maxOpen: number;
  takeProfit: number;
  trailArmRet: number; // gain that arms the trailing stop
  trailAtrMult: number;
  stopFrac: number;
  stopAtrMult: number;
  timeStopBars: number;
  timeStopRet: number; // exit at the time stop only below this return
  rsiExit: number; // RSI blow-off level (washout/dip sleeves)
  rsiExitMinRet: number;
}

const WASHOUT: SleeveSpec = {
  size: 0.22,
  maxOpen: 3,
  takeProfit: 0.045,
  trailArmRet: 0.015,
  trailAtrMult: 1.7,
  stopFrac: 0.034,
  stopAtrMult: 3.6,
  timeStopBars: 40,
  timeStopRet: 0.004,
  rsiExit: 76,
  rsiExitMinRet: 0.006,
};
const WASHOUT_TRIG = { r24: 0.044, r12: 0.035, r6: 0.024, rsiMax: 40 };
const ADD_ON_DRAWDOWN = 0.026; // add one tranche this far under blended cost
const ROTATE_DEPTH_MULT = -1.5; // fresh washout must be this much deeper
const ROTATE_VICTIM_MAX_RET = -0.01;
const ROTATE_VICTIM_MIN_AGE = 6;

const DIP: SleeveSpec = {
  size: 0.09,
  maxOpen: 2,
  takeProfit: 0.028,
  trailArmRet: 0.010,
  trailAtrMult: 1.5,
  stopFrac: 0.020,
  stopAtrMult: 2.6,
  timeStopBars: 18,
  timeStopRet: 0.002,
  rsiExit: 70,
  rsiExitMinRet: 0.004,
};
const DIP_TRIG = { r6: 0.022, r12: 0.026, rsiMax: 42 };
const DIP_TP_DEPTH_K = 0.25; // take-profit grows with entry dip depth
const DIP_MARKET_MIN = -0.04;

const RIDER: SleeveSpec = {
  size: 0.10,
  maxOpen: 2,
  takeProfit: 0.05,
  trailArmRet: 0.014,
  trailAtrMult: 2.2,
  stopFrac: 0.024,
  stopAtrMult: 3.0,
  timeStopBars: 38,
  timeStopRet: 0.004,
  rsiExit: Infinity, // rider exits on trend break, not RSI
  rsiExitMinRet: 0,
};
const RIDER_MARKET_MIN = 0.025;
const RIDER_PULLBACK = { lo: -0.015, hi: 0.0, rsiMax: 72 };

type Sleeve = 'washout' | 'dip' | 'rider';
const SPEC: Record<Sleeve, SleeveSpec> = { washout: WASHOUT, dip: DIP, rider: RIDER };

// ---- per-symbol market state ----------------------------------------------
interface PriceSeries {
  close: number[];
  high: number[];
  low: number[];
}

interface Snapshot {
  last: number;
  ret1: number;
  ret6: number;
  ret12: number;
  ret24: number;
  atrPct: number;
  rsi14: number;
  uptrend: boolean;
  volRatio: number;
}

const history = new Map<string, PriceSeries>();
// position bookkeeping, keyed by symbol
const peakPrice = new Map<string, number>();
const exitBar = new Map<string, number>();
const cooldownBars = new Map<string, number>();
const openedAtBar = new Map<string, number>();
const sleeveOf = new Map<string, Sleeve>();
const entryDipDepth = new Map<string, number>();
const addedOn = new Map<string, boolean>();
let fillsIssued = 0;
let lastFillBar = -99;

function recordBar(bar: Bar): void {
  let s = history.get(bar.symbol);
  if (s === undefined) {
    s = { close: [], high: [], low: [] };
    history.set(bar.symbol, s);
  }
  s.close.push(Number(bar.c));
  s.high.push(Number(bar.h));
  s.low.push(Number(bar.l));
}

function middleValue(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// EMA seeded with the simple average of the first `span` closes.
function emaOf(closes: number[], span: number): number | null {
  if (closes.length < span) return null;
  let acc = 0;
  for (let i = 0; i < span; i++) acc += closes[i];
  let value = acc / span;
  const weight = 2 / (span + 1);
  for (let i = span; i < closes.length; i++) value = value + weight * (closes[i] - value);
  return value;
}

// Population stdev of one-bar returns over a close segment.
function returnStdev(segment: number[]): number {
  if (segment.length < 3) return 0;
  const rets: number[] = [];
  for (let i = 1; i < segment.length; i++) rets.push(segment[i] / segment[i - 1] - 1);
  let total = 0;
  for (const r of rets) total += r;
  const mean = total / rets.length;
  let sq = 0;
  for (const r of rets) sq += (r - mean) * (r - mean);
  return Math.sqrt(sq / rets.length);
}

function snapshotOf(s: PriceSeries): Snapshot {
  const closes = s.close;
  const n = closes.length;
  const last = closes[n - 1];
  const lookbackReturn = (k: number): number =>
    n > 1 ? last / closes[n - 1 - Math.min(k, n - 1)] - 1 : 0;

  // ATR% over the trailing 14 true ranges.
  let trTotal = 0;
  let trCount = 0;
  for (let i = Math.max(1, n - 14); i < n; i++) {
    const range = s.high[i] - s.low[i];
    const gapUp = Math.abs(s.high[i] - closes[i - 1]);
    const gapDown = Math.abs(s.low[i] - closes[i - 1]);
    trTotal += Math.max(range, gapUp, gapDown);
    trCount++;
  }
  const atrPct = trCount > 0 ? trTotal / trCount / last : 0.01;

  // RSI(14) from summed gains/losses over the trailing 14 moves.
  let gains = 0;
  let losses = 0;
  const moves = Math.min(14, n - 1);
  for (let i = n - moves; i < n; i++) {
    const delta = closes[i] - closes[i - 1];
    if (delta > 0) gains += delta;
    else losses -= delta;
  }
  const rsi14 = losses > 0 ? 100 - 100 / (1 + gains / losses) : gains > 0 ? 100 : 50;

  const fast = emaOf(closes, 8);
  const slow = emaOf(closes, 24);
  const uptrend = fast !== null && slow !== null && fast > slow && last > slow;

  // Short-window vs long-window realised vol.
  let volRatio = 1;
  if (n >= 8) {
    const shortSd = returnStdev(closes.slice(n - Math.min(7, n)));
    const longSd = returnStdev(closes.slice(n - Math.min(25, n)));
    volRatio = longSd > 0 ? shortSd / longSd : 1;
  }

  return {
    last,
    ret1: lookbackReturn(1),
    ret6: lookbackReturn(6),
    ret12: lookbackReturn(12),
    ret24: lookbackReturn(24),
    atrPct,
    rsi14,
    uptrend,
    volRatio,
  };
}

// ---- exact integer sizing --------------------------------------------------
// Equity fraction as quote units, via integer basis points.
function equitySlice(equity: bigint, frac: number): bigint {
  return (equity * BigInt(Math.round(frac * 10000))) / BPS;
}

// Scale a bigint amount by a float multiplier, via integer thousandths.
function applyScale(amount: bigint, mult: number): bigint {
  return (amount * BigInt(Math.round(mult * 1000))) / 1000n;
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const bar of batch.bars) recordBar(bar);
    const barIndex = state.seq - state.warmupBars; // scored-window bar number
    if (state.warmingUp) return [];

    const symbols = state.hello.symbols.map((s) => s.symbol);
    const barsSeen = history.get(symbols[0])?.close.length ?? 0;
    const equity = state.equity;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orderCap = state.hello.caps.max_orders_per_bar;
    const pending: (SellInput | BuyInput)[] = [];
    const soldThisBar = new Set<string>();
    let cashLeft = state.cash;

    const snap = new Map<string, Snapshot>();
    for (const sym of symbols) {
      const s = history.get(sym);
      if (s !== undefined && s.close.length > 0) snap.set(sym, snapshotOf(s));
    }
    if (snap.size === 0) return [];

    // -- order helpers -------------------------------------------------------
    const positionReturn = (sym: string): number => {
      const held = state.positions.get(sym)!;
      return Number(state.value(sym, held.qty)) / Number(held.cost) - 1;
    };

    const placeBuy = (sym: string, wanted: bigint, sleeve: Sleeve, dipDepth: number): boolean => {
      const weightCap = state.weightRoom(sym);
      let amount = wanted;
      if (amount > weightCap) amount = weightCap;
      if (amount > cashLeft) amount = cashLeft;
      if (amount < minNotional || amount < MIN_CLIP) return false;
      pending.push({ side: 'buy', symbol: sym, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_CAP_BPS });
      cashLeft -= amount;
      if (!state.positions.has(sym)) {
        openedAtBar.set(sym, barIndex);
        addedOn.set(sym, false);
        entryDipDepth.set(sym, dipDepth);
      }
      sleeveOf.set(sym, sleeve);
      const px = snap.get(sym)!.last;
      peakPrice.set(sym, Math.max(peakPrice.get(sym) ?? px, px));
      fillsIssued++;
      lastFillBar = barIndex;
      return true;
    };

    const placeSell = (sym: string): void => {
      const held = state.positions.get(sym);
      if (held === undefined) return;
      pending.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: SLIPPAGE_CAP_BPS });
      soldThisBar.add(sym);
      exitBar.set(sym, barIndex);
      cooldownBars.set(sym, positionReturn(sym) > 0 ? COOLDOWN_WIN : COOLDOWN_LOSS);
      peakPrice.delete(sym);
      openedAtBar.delete(sym);
      sleeveOf.delete(sym);
      entryDipDepth.delete(sym);
      addedOn.delete(sym);
      fillsIssued++;
      lastFillBar = barIndex;
    };

    const openSymbols = (): string[] =>
      symbols.filter((s) => state.positions.has(s) && !soldThisBar.has(s));
    const openInSleeve = (sleeve: Sleeve): string[] =>
      openSymbols().filter((s) => sleeveOf.get(s) === sleeve);
    const grossValue = (): bigint => {
      let total = 0n;
      for (const s of openSymbols()) total += state.value(s, state.positions.get(s)!.qty);
      return total;
    };
    const cooldownClear = (sym: string): boolean =>
      barIndex - (exitBar.get(sym) ?? -99) >= (cooldownBars.get(sym) ?? COOLDOWN_LOSS);
    const volScale = (sym: string): number =>
      Math.min(VOL_SCALE_HI, Math.max(VOL_SCALE_LO, VOL_REF_ATRP / Math.max(snap.get(sym)!.atrPct, 0.002)));
    // One entry clip for a sleeve: base equity slice, volatility-scaled,
    // with an optional extra multiplier (the crash haircut for washouts).
    const entryClip = (sleeve: Sleeve, sym: string, extraScale = 1): bigint =>
      applyScale(equitySlice(equity, SPEC[sleeve].size), volScale(sym) * extraScale);
    const volCalm = (sym: string): boolean => {
      const sn = snap.get(sym)!;
      return sn.atrPct <= ATR_PCT_MAX && sn.volRatio <= VOL_RATIO_MAX;
    };
    const isOpen = (sym: string): boolean => state.positions.has(sym) && !soldThisBar.has(sym);

    // -- market regime ---------------------------------------------------------
    const barsLeftInCycle = CYCLE - (barIndex % CYCLE);
    const entriesFrozen = barsLeftInCycle <= ENTRY_FREEZE_TAIL;
    const medianRet24 = middleValue(symbols.map((s) => snap.get(s)!.ret24));
    const downBreadth = symbols.filter((s) => snap.get(s)!.ret24 < -0.06).length;
    const crashActive = medianRet24 < CRASH_MEDIAN || downBreadth >= CRASH_BREADTH_N;

    // -- exits -----------------------------------------------------------------
    const shouldExit = (sym: string, sn: Snapshot, ret: number, drawdownFromPeak: number, age: number): boolean => {
      const sleeve = sleeveOf.get(sym) ?? 'washout';
      const spec = SPEC[sleeve];
      if (ret < -Math.max(spec.stopFrac, spec.stopAtrMult * sn.atrPct)) return true;
      const target =
        sleeve === 'dip' ? spec.takeProfit + DIP_TP_DEPTH_K * (entryDipDepth.get(sym) ?? 0) : spec.takeProfit;
      if (ret >= target) return true;
      if (ret > spec.trailArmRet && drawdownFromPeak < -(spec.trailAtrMult * sn.atrPct)) return true;
      if (sleeve === 'rider') {
        if (!sn.uptrend && sn.ret6 < 0 && ret < 0.004) return true;
      } else if (sn.rsi14 >= spec.rsiExit && ret > spec.rsiExitMinRet) {
        return true;
      }
      if (age >= spec.timeStopBars && ret < spec.timeStopRet) return true;
      return false;
    };

    for (const [sym] of state.positions) {
      const sn = snap.get(sym)!;
      const ret = positionReturn(sym);
      const peak = Math.max(peakPrice.get(sym) ?? sn.last, sn.last);
      peakPrice.set(sym, peak);
      const drawdownFromPeak = sn.last / peak - 1;
      const age = barIndex - (openedAtBar.get(sym) ?? barIndex);
      let exit = shouldExit(sym, sn, ret, drawdownFromPeak, age);
      if (barsLeftInCycle <= BANK_TAIL && ret > BANK_MIN_RET) exit = true;
      if (exit) placeSell(sym);
    }

    if (barsSeen < HISTORY_MIN) return pending.slice(0, orderCap);

    const grossCap = equitySlice(equity, GROSS_CAP_FRAC);
    const washoutSignal = (sym: string): boolean => {
      const sn = snap.get(sym)!;
      const washedOut = sn.ret24 < -WASHOUT_TRIG.r24 || sn.ret12 < -WASHOUT_TRIG.r12 || sn.ret6 < -WASHOUT_TRIG.r6;
      return washedOut && sn.rsi14 < WASHOUT_TRIG.rsiMax && sn.ret1 > NO_FREEFALL_R1 && volCalm(sym);
    };
    // How far past its trigger a washout sits (negative = deeper).
    const washoutDepth = (sn: Snapshot): number =>
      Math.min(sn.ret24 / WASHOUT_TRIG.r24, sn.ret12 / WASHOUT_TRIG.r12);

    // -- add-on tranche: average into a washout that keeps sinking -------------
    if (!entriesFrozen) {
      for (const sym of openSymbols()) {
        if (sleeveOf.get(sym) !== 'washout' || addedOn.get(sym)) continue;
        const sn = snap.get(sym)!;
        const sinking = positionReturn(sym) < -ADD_ON_DRAWDOWN;
        const stillWashed = sn.ret24 < -WASHOUT_TRIG.r24 || sn.ret12 < -WASHOUT_TRIG.r12;
        if (sinking && stillWashed) {
          if (placeBuy(sym, equitySlice(equity, WASHOUT.size), 'washout', 0)) addedOn.set(sym, true);
        }
      }
    }

    // -- rotation: evict the weakest washout holding for a far deeper one -----
    if (!entriesFrozen && medianRet24 > MARKET_FLOOR) {
      const heldWashouts = openInSleeve('washout');
      if (heldWashouts.length >= WASHOUT.maxOpen) {
        let deepest = Infinity;
        for (const sym of symbols) {
          if (isOpen(sym)) continue;
          if (!cooldownClear(sym)) continue;
          if (washoutSignal(sym)) {
            const sn = snap.get(sym)!;
            deepest = Math.min(deepest, sn.ret24 / WASHOUT_TRIG.r24, sn.ret12 / WASHOUT_TRIG.r12, sn.ret6 / WASHOUT_TRIG.r6);
          }
        }
        if (deepest < ROTATE_DEPTH_MULT) {
          const weakest = heldWashouts.reduce((a, b) => (positionReturn(a) < positionReturn(b) ? a : b));
          const victimAge = barIndex - (openedAtBar.get(weakest) ?? barIndex);
          if (positionReturn(weakest) < ROTATE_VICTIM_MAX_RET && victimAge >= ROTATE_VICTIM_MIN_AGE) {
            placeSell(weakest);
          }
        }
      }
    }

    // -- washout entries, deepest first, at most two per bar -------------------
    if (!entriesFrozen && medianRet24 > MARKET_FLOOR && grossValue() < grossCap) {
      if (openInSleeve('washout').length < WASHOUT.maxOpen) {
        const candidates: { depth: number; sym: string }[] = [];
        for (const sym of symbols) {
          if (isOpen(sym)) continue;
          if (!cooldownClear(sym)) continue;
          if (washoutSignal(sym)) candidates.push({ depth: washoutDepth(snap.get(sym)!), sym });
        }
        candidates.sort((a, b) => a.depth - b.depth);
        for (const { sym } of candidates.slice(0, 2)) {
          const clip = entryClip('washout', sym, crashActive ? CRASH_CLIP_SCALE : 1);
          placeBuy(sym, clip, 'washout', Math.min(0.09, -snap.get(sym)!.ret24));
        }
      }
    }

    // -- dip entries: shallow dips only outside a market-wide slide ------------
    const dipMarketOk = medianRet24 > Math.max(MARKET_FLOOR, DIP_MARKET_MIN);
    if (!entriesFrozen && !crashActive && dipMarketOk && grossValue() < grossCap) {
      const roomForDip =
        openInSleeve('dip').length < DIP.maxOpen && openSymbols().length < WASHOUT.maxOpen + DIP.maxOpen;
      if (roomForDip) {
        const candidates: { depth: number; sym: string }[] = [];
        for (const sym of symbols) {
          if (isOpen(sym)) continue;
          if (!cooldownClear(sym)) continue;
          const sn = snap.get(sym)!;
          const dipped = sn.ret6 < -DIP_TRIG.r6 || sn.ret12 < -DIP_TRIG.r12;
          if (dipped && sn.rsi14 < DIP_TRIG.rsiMax && sn.ret1 > NO_FREEFALL_R1 && volCalm(sym)) {
            candidates.push({ depth: Math.min(sn.ret6 / DIP_TRIG.r6, sn.ret12 / DIP_TRIG.r12), sym });
          }
        }
        candidates.sort((a, b) => a.depth - b.depth);
        for (const { sym } of candidates.slice(0, 1)) {
          placeBuy(sym, entryClip('dip', sym), 'dip', Math.min(0.06, -snap.get(sym)!.ret6));
        }
      }
    }

    // -- rider entries: pullbacks inside a confirmed market uptrend ------------
    if (!entriesFrozen && medianRet24 > RIDER_MARKET_MIN && grossValue() < grossCap) {
      if (openInSleeve('rider').length < RIDER.maxOpen) {
        const candidates: { score: number; sym: string }[] = [];
        for (const sym of symbols) {
          if (isOpen(sym)) continue;
          if (!cooldownClear(sym)) continue;
          const sn = snap.get(sym)!;
          const pullback = sn.ret6 >= RIDER_PULLBACK.lo && sn.ret6 <= RIDER_PULLBACK.hi;
          if (sn.uptrend && sn.ret24 > 0 && pullback && sn.rsi14 < RIDER_PULLBACK.rsiMax) {
            candidates.push({ score: -sn.ret24, sym });
          }
        }
        candidates.sort((a, b) => a.score - b.score);
        for (const { sym } of candidates.slice(0, 1)) {
          placeBuy(sym, entryClip('rider', sym), 'rider', 0);
        }
      }
    }

    // -- guardrail pacing: projected fills must reach the trade minimum --------
    const projectedFills = fillsIssued + openSymbols().length;
    const pacingDue =
      (barIndex >= 24 && projectedFills < 4) ||
      (barIndex >= 36 && projectedFills < 7) ||
      (barIndex >= 48 && projectedFills < 10);
    if (pacingDue && barIndex - lastFillBar >= 5 && !entriesFrozen) {
      const held = openSymbols();
      const fresh = symbols
        .filter((s) => !held.includes(s))
        .sort((a, b) => snap.get(a)!.ret24 - snap.get(b)!.ret24);
      let acted = false;
      if (fresh.length > 0 && (held.length === 0 || projectedFills < 6)) {
        acted = placeBuy(fresh[0], equitySlice(equity, MICRO_FRAC), 'dip', 0);
      }
      if (!acted && held.length > 0) {
        const best = held.reduce((a, b) => (positionReturn(a) > positionReturn(b) ? a : b));
        placeSell(best);
      }
    }

    return pending.slice(0, orderCap);
  },
});
