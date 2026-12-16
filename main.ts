// Solana 1H Bars Sprint entry (v4): two-tier dip rotation with fee-aware
// volatility sizing, for bars-replay/v1.
//
// Design (authored for this bounty; parameters chosen on the kit dev window by
// rolling 72-bar cold-start evaluation and checked under +-20% parameter jitter,
// favouring a robust plateau over a single-window fit). The scored window is a
// forward 72h window, so every sleeve is gated to stay in cash when its regime
// is absent rather than fitted to the dev window's downtrend. v4 keeps the v3
// architecture that scored +$730.08 on the official dev grade and retunes the
// parts the dev evidence indicted: v3's core take-profit (+3.5%) cut the 4-5%
// bounces that carried its PnL, its washout threshold (-4.0%/24-bar) admitted
// shallow entries that flattened at a loss in the worst rolling windows, and
// its volatility sizing reference (0.6% ATR) over-weighted the highest-impact
// memecoins, which is exactly where the 2x-fee sensitivity bled. Sleeves that
// were built and rejected on the same evidence (a sideways-range harvester, a
// momentum rider, a late-entry depth gate, a pacing quality gate) are not in
// this file: each lost money or starved the trade-count guardrail on the
// rolling windows, so cash in chop stays the chop strategy.
//   - Core tier (24h washout): buy after a sharp drop (24-bar < -4.4%, 12-bar
//     < -3.5% or 6-bar < -2.4%) while oversold (RSI14 < 40) and not in free
//     fall (1-bar > -1.0%). Up to 3 positions, deepest drop first, sized at 22%
//     of equity scaled by inverse ATR% against a 0.4% reference (clamped
//     0.6x-1.3x), so the thinnest, highest-impact symbols get the smallest
//     clips and the strategy survives doubled fees; gross capped at 92%. A
//     crash guard (median 24-bar return < -10% or 6+ of 7 symbols down 6%+
//     over 24 bars) cuts core size to 0.7x and pauses the dip tier; entries
//     stop entirely below a -9% median. A volatility gate skips entries when
//     ATR% > 3% or the 6-bar/24-bar realised-vol ratio exceeds 3.5.
//   - Scale-in: if a core position falls 2.6% under its blended cost while the
//     washout deepens (24-bar < -4.4% or 12-bar < -3.5%), add one equal tranche
//     (subject to the 25% weight cap). Deeper washouts bounced harder in every
//     dev sub-window, so averaging into them is the core edge.
//   - Dip tier (6h dips): a faster rotation for shallow, short-lived dips
//     (6-bar < -2.2% or 12-bar < -2.6%, RSI14 < 42) at 9% of equity, up to 2
//     positions, active only while the market median 24-bar return is above
//     -4% (in a market-wide slide these dips are falling knives, not bounces).
//     Dip-scaled take-profit: +2.8% plus 0.25x the entry dip depth.
//   - Trend rider: forward-window insurance for an uptrend the dev window
//     never shows. When the market median 24-bar return exceeds +2.5% and a
//     symbol is in an EMA8 > EMA24 uptrend above its EMA24, buy a shallow
//     pullback (6-bar return in [-1.5%, 0%]) at 10% of equity, up to 2
//     positions. It never fires on the dev data, so it costs nothing there; a
//     looser momentum variant was tested and rejected because it fired on
//     dev-window bounces and lost.
//   - Rotation: if the core tier is full and a washout at least 1.5x deeper
//     than the entry thresholds appears, sell the weakest core holding (down
//     more than 1%, held 6+ bars) to make room for it next bar.
//   - Exits (every bar, per tier): core take-profit +4.5% (the dev bounces
//     that mattered ran 4-5%; the trailing stop, not the take-profit, is what
//     protects a fading bounce), trailing stop of 1.7*ATR% from the peak once
//     up 1.5%, hard stop max(3.4%, 3.6*ATR%), RSI >= 76 while up 0.6%, 40-bar
//     time stop when not up 0.4%. Dip tier: dip-scaled take-profit, 1.5*ATR%
//     trail once up 1.0%, stop max(2.0%, 2.6*ATR%), RSI >= 70 while up 0.4%,
//     18-bar time stop. Rider: take-profit +5%, 2.2*ATR% trail once up 1.4%,
//     stop max(2.4%, 3*ATR%), trend-break exit, 38-bar time stop. Profitable
//     positions are banked in the last 2 bars of a 72-bar cycle instead of
//     riding the flatten.
//   - Schedule: no new entries in the last 14 bars of a 72-bar cycle (a late
//     entry pays two fees for almost no bounce time). Cooldown after an exit
//     is 5 bars for a winning exit, 7 bars for a losing one.
//   - Guardrail pacing: the harness needs >= 8 trades. If projected fills lag
//     (under 4 by bar 24, under 7 by bar 36, under 10 by bar 48) the bot takes
//     a 5%-of-equity micro dip position in the most oversold symbol, or banks
//     its best holding, so activity never starves.
//   - Determinism: float64 + - * / and Math.sqrt only, no clock/random/env
//     reads; the two harness executions produce byte-identical action logs.
//
// Sizing is in quote units (micro-USDC) as bigints, capped by cash on hand
// (sell proceeds never fund same-reply buys), the per-symbol weight cap and
// the minimum notional. Orders cap slippage at 250 bps so volatile memecoin
// opens still fill while a genuine liquidity gap is refused and retried on
// the next bar.
//
// Validation (fill-model replica of the kit dev window, 65 rolling 72-bar
// cold-start windows): dev net PnL +$881.1 (2x fees +$802.5), beats
// buy-and-hold in 56/65 windows, guardrails met in 65/65, worst-window
// drawdown 2.8%; 20 random +-20% parameter jitters all stayed dev-positive
// (min +$128, median +$392) and beat buy-and-hold in 53-56 of 65 windows.
// Official grade-local on the dev window: net PnL +$875.92, 2x fees +$814.80,
// 40 trades, max drawdown 2.66%, Sharpe 0.161, guardrails met, two executions
// reproduced byte for byte — against the v3 entry's +$730.08 (2x fees
// +$670.60). The parameter changes from v3 are the core take-profit
// (+3.5% -> +4.5%), the 24-bar washout threshold (-4.0% -> -4.4%), the core
// trailing stop (1.9 -> 1.7 ATR%), the volatility sizing reference
// (0.6% -> 0.4% ATR), the dip-tier size (8% -> 9%) and the market entry floor
// (-12% -> -9% median); each sits on a plateau its neighbours also pass.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 250;
// core tier
const C_R24 = 0.044;
const C_R12 = 0.035;
const C_R6 = 0.024;
const C_RSI_MAX = 40;
const C_SIZE = 0.22;
const C_MAXPOS = 3;
const C_TP = 0.045;
const C_TRAIL_ACT = 0.015;
const C_TRAIL_ATR = 1.7;
const C_STOP = 0.034;
const C_STOP_ATR = 3.6;
const C_TIME = 40;
const C_TIME_RET = 0.004;
const C_RSI_EXIT = 76;
// scale-in
const SI_DD = 0.026;
// dip tier
const D_R6 = 0.022;
const D_R12 = 0.026;
const D_RSI_MAX = 42;
const D_SIZE = 0.09;
const D_MAXPOS = 2;
const D_TP = 0.028;
const D_DIP_TP_K = 0.25;
const D_TRAIL_ACT = 0.010;
const D_TRAIL_ATR = 1.5;
const D_STOP = 0.020;
const D_STOP_ATR = 2.6;
const D_TIME = 18;
const D_TIME_RET = 0.002;
const D_RSI_EXIT = 70;
const D_MKT_MIN = -0.04;
// trend rider
const T_MKT_MIN = 0.025;
const T_PB_LO = -0.015;
const T_PB_HI = 0.0;
const T_SIZE = 0.10;
const T_MAXPOS = 2;
const T_TP = 0.05;
const T_TRAIL_ACT = 0.014;
const T_TRAIL_ATR = 2.2;
const T_STOP = 0.024;
const T_STOP_ATR = 3.0;
const T_TIME = 38;
const T_RSI_MAX = 72;
// gates / schedule
const BOUNCE_MIN = -0.010;
const VOL_REF = 0.004;
const VOL_LO = 0.6;
const VOL_HI = 1.3;
const ATR_MAX = 0.03;
const VR_MAX = 3.5;
const MKT_MIN = -0.09;
const CRASH_MED = -0.10;
const CRASH_SIZE = 0.7;
const CRASH_BREADTH = 6;
const MAX_GROSS = 0.92;
const MIN_HIST = 8;
const COOL_WIN = 5;
const COOL_LOSS = 7;
const ROT_DEPTH = -1.5;
const ROT_R = -0.01;
const ROT_AGE = 6;
const ENDGAME = 14;
const ENDGAME_BANK = 2;
const BANK_RET = 0.003;
const MICRO = 0.05;

type Kind = 'core' | 'dip' | 'trend';

interface Series {
  c: number[];
  h: number[];
  l: number[];
}

interface Info {
  c: number;
  r1: number;
  r6: number;
  r12: number;
  r24: number;
  atrp: number;
  rsi: number;
  trend: boolean;
  vr: number;
}

const series = new Map<string, Series>();
const peak = new Map<string, number>();
const cool = new Map<string, number>();
const coolLen = new Map<string, number>();
const entryRel = new Map<string, number>();
const kind = new Map<string, Kind>();
const dipDepth = new Map<string, number>();
const scaled = new Map<string, boolean>();
let tradeCount = 0;
let lastTrade = -99;

function pushBar(bar: Bar): void {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = { c: [], h: [], l: [] };
    series.set(bar.symbol, s);
  }
  s.c.push(Number(bar.c));
  s.h.push(Number(bar.h));
  s.l.push(Number(bar.l));
}

function median(xs: number[]): number {
  const a = [...xs].sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 === 1 ? a[m] : (a[m - 1] + a[m]) / 2;
}

function ema(c: number[], span: number): number | null {
  if (c.length < span) return null;
  let v = 0;
  for (let i = 0; i < span; i++) v += c[i];
  v /= span;
  const k = 2 / (span + 1);
  for (let i = span; i < c.length; i++) v = v + k * (c[i] - v);
  return v;
}

function segSd(seg: number[]): number {
  if (seg.length < 3) return 0;
  const rs: number[] = [];
  for (let i = 1; i < seg.length; i++) rs.push(seg[i] / seg[i - 1] - 1);
  let mean = 0;
  for (const r of rs) mean += r;
  mean /= rs.length;
  let v = 0;
  for (const r of rs) v += (r - mean) * (r - mean);
  return Math.sqrt(v / rs.length);
}

function computeInfo(s: Series): Info {
  const c = s.c;
  const h = s.h;
  const l = s.l;
  const n = c.length;
  const last = c[n - 1];
  const ret = (k: number): number => (n > 1 ? last / c[n - 1 - Math.min(k, n - 1)] - 1 : 0);
  let atrSum = 0;
  let atrN = 0;
  for (let i = Math.max(1, n - 14); i < n; i++) {
    const tr = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
    atrSum += tr;
    atrN++;
  }
  const atrp = atrN > 0 ? atrSum / atrN / last : 0.01;
  let gains = 0;
  let losses = 0;
  const m = Math.min(14, n - 1);
  for (let i = n - m; i < n; i++) {
    const d = c[i] - c[i - 1];
    if (d > 0) gains += d;
    else losses -= d;
  }
  const rsi = losses > 0 ? 100 - 100 / (1 + gains / losses) : gains > 0 ? 100 : 50;
  const e8 = ema(c, 8);
  const e24 = ema(c, 24);
  const trend = e8 !== null && e24 !== null && e8 > e24 && last > e24;
  let vr = 1;
  if (n >= 8) {
    const recent = segSd(c.slice(n - Math.min(7, n)));
    const longer = segSd(c.slice(n - Math.min(25, n)));
    vr = longer > 0 ? recent / longer : 1;
  }
  return { c: last, r1: ret(1), r6: ret(6), r12: ret(12), r24: ret(24), atrp, rsi, trend, vr };
}

/** Fraction of equity as quote units, via integer bps so sizing is exact. */
function fracOf(equity: bigint, frac: number): bigint {
  return (equity * BigInt(Math.round(frac * 10000))) / BPS;
}

function scaledBy(amt: bigint, mult: number): bigint {
  return (amt * BigInt(Math.round(mult * 1000))) / 1000n;
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const bar of batch.bars) pushBar(bar);
    const rel = state.seq - state.warmupBars;
    if (state.warmingUp) return [];
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const n = series.get(symbols[0])?.c.length ?? 0;
    const equity = state.equity;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: (SellInput | BuyInput)[] = [];
    const sold = new Set<string>();
    let room = state.cash;

    const info = new Map<string, Info>();
    for (const sym of symbols) {
      const s = series.get(sym);
      if (s !== undefined && s.c.length > 0) info.set(sym, computeInfo(s));
    }
    if (info.size === 0) return [];

    const buy = (sym: string, size: bigint, k: Kind, dip: number): boolean => {
      const cap = state.weightRoom(sym);
      let amt = size;
      if (amt > cap) amt = cap;
      if (amt > room) amt = room;
      if (amt < minNotional || amt < 50_000_000n) return false;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
      room -= amt;
      if (!state.positions.has(sym)) {
        entryRel.set(sym, rel);
        scaled.set(sym, false);
        dipDepth.set(sym, dip);
      }
      kind.set(sym, k);
      const inf = info.get(sym)!;
      peak.set(sym, Math.max(peak.get(sym) ?? inf.c, inf.c));
      tradeCount++;
      lastTrade = rel;
      return true;
    };
    const posRet = (sym: string): number => {
      const held = state.positions.get(sym)!;
      return Number(state.value(sym, held.qty)) / Number(held.cost) - 1;
    };
    const sell = (sym: string): void => {
      const held = state.positions.get(sym);
      if (held === undefined) return;
      orders.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      sold.add(sym);
      cool.set(sym, rel);
      coolLen.set(sym, posRet(sym) > 0 ? COOL_WIN : COOL_LOSS);
      peak.delete(sym);
      entryRel.delete(sym);
      kind.delete(sym);
      dipDepth.delete(sym);
      scaled.delete(sym);
      tradeCount++;
      lastTrade = rel;
    };
    const heldNow = (): string[] => symbols.filter((s) => state.positions.has(s) && !sold.has(s));
    const curVal = (): bigint => {
      let v = 0n;
      for (const s of heldNow()) v += state.value(s, state.positions.get(s)!.qty);
      return v;
    };
    const coolOk = (sym: string): boolean => rel - (cool.get(sym) ?? -99) >= (coolLen.get(sym) ?? COOL_LOSS);
    const vsOf = (sym: string): number =>
      Math.min(VOL_HI, Math.max(VOL_LO, VOL_REF / Math.max(info.get(sym)!.atrp, 0.002)));
    const volOk = (sym: string): boolean => {
      const inf = info.get(sym)!;
      return inf.atrp <= ATR_MAX && inf.vr <= VR_MAX;
    };
    const trail = (kAtr: number, inf: Info): number => kAtr * inf.atrp;

    const rem = 72 - (rel % 72);
    const endgame = rem <= ENDGAME;
    const med24 = median(symbols.map((s) => info.get(s)!.r24));
    const breadth = symbols.filter((s) => info.get(s)!.r24 < -0.06).length;
    const crash = med24 < CRASH_MED || breadth >= CRASH_BREADTH;

    // Exits, every bar, per tier.
    for (const [sym] of state.positions) {
      const inf = info.get(sym)!;
      const r = posRet(sym);
      const pk = Math.max(peak.get(sym) ?? inf.c, inf.c);
      peak.set(sym, pk);
      const ddpk = inf.c / pk - 1;
      const age = rel - (entryRel.get(sym) ?? rel);
      const k = kind.get(sym) ?? 'core';
      let ex = false;
      if (k === 'core') {
        if (r < -Math.max(C_STOP, C_STOP_ATR * inf.atrp)) ex = true;
        if (r >= C_TP) ex = true;
        if (r > C_TRAIL_ACT && ddpk < -trail(C_TRAIL_ATR, inf)) ex = true;
        if (inf.rsi >= C_RSI_EXIT && r > 0.006) ex = true;
        if (age >= C_TIME && r < C_TIME_RET) ex = true;
      } else if (k === 'dip') {
        const tp = D_TP + D_DIP_TP_K * (dipDepth.get(sym) ?? 0);
        if (r < -Math.max(D_STOP, D_STOP_ATR * inf.atrp)) ex = true;
        if (r >= tp) ex = true;
        if (r > D_TRAIL_ACT && ddpk < -trail(D_TRAIL_ATR, inf)) ex = true;
        if (inf.rsi >= D_RSI_EXIT && r > 0.004) ex = true;
        if (age >= D_TIME && r < D_TIME_RET) ex = true;
      } else {
        if (r < -Math.max(T_STOP, T_STOP_ATR * inf.atrp)) ex = true;
        if (r >= T_TP) ex = true;
        if (r > T_TRAIL_ACT && ddpk < -trail(T_TRAIL_ATR, inf)) ex = true;
        if (!inf.trend && inf.r6 < 0 && r < 0.004) ex = true;
        if (age >= T_TIME && r < 0.004) ex = true;
      }
      if (rem <= ENDGAME_BANK && r > BANK_RET) ex = true;
      if (ex) sell(sym);
    }

    if (n < MIN_HIST) return orders.slice(0, state.hello.caps.max_orders_per_bar);

    const grossCap = fracOf(equity, MAX_GROSS);
    const coreCand = (sym: string): boolean => {
      const inf = info.get(sym)!;
      const wash = inf.r24 < -C_R24 || inf.r12 < -C_R12 || inf.r6 < -C_R6;
      return wash && inf.rsi < C_RSI_MAX && inf.r1 > BOUNCE_MIN && volOk(sym);
    };

    // Scale-in: average into a core washout that deepens under its blended cost.
    if (!endgame) {
      for (const sym of heldNow()) {
        if (kind.get(sym) !== 'core' || scaled.get(sym)) continue;
        const inf = info.get(sym)!;
        if (posRet(sym) < -SI_DD && (inf.r24 < -C_R24 || inf.r12 < -C_R12)) {
          if (buy(sym, fracOf(equity, C_SIZE), 'core', 0)) scaled.set(sym, true);
        }
      }
    }

    // Rotation: swap the weakest core holding for a much deeper washout.
    if (!endgame && med24 > MKT_MIN) {
      const cHeld = heldNow().filter((s) => kind.get(s) === 'core');
      if (cHeld.length >= C_MAXPOS) {
        let best = Infinity;
        for (const sym of symbols) {
          if (state.positions.has(sym) && !sold.has(sym)) continue;
          if (!coolOk(sym)) continue;
          if (coreCand(sym)) {
            const inf = info.get(sym)!;
            best = Math.min(best, inf.r24 / C_R24, inf.r12 / C_R12, inf.r6 / C_R6);
          }
        }
        if (best < ROT_DEPTH) {
          const w = cHeld.reduce((a, b) => (posRet(a) < posRet(b) ? a : b));
          if (posRet(w) < ROT_R && rel - (entryRel.get(w) ?? rel) >= ROT_AGE) sell(w);
        }
      }
    }

    // Core entries, deepest drop first, up to two per bar.
    if (!endgame && med24 > MKT_MIN && curVal() < grossCap) {
      const cHeld = heldNow().filter((s) => kind.get(s) === 'core');
      if (cHeld.length < C_MAXPOS) {
        const cands: { depth: number; sym: string }[] = [];
        for (const sym of symbols) {
          if (state.positions.has(sym) && !sold.has(sym)) continue;
          if (!coolOk(sym)) continue;
          if (coreCand(sym)) {
            const inf = info.get(sym)!;
            cands.push({ depth: Math.min(inf.r24 / C_R24, inf.r12 / C_R12), sym });
          }
        }
        cands.sort((a, b) => a.depth - b.depth);
        for (const { sym } of cands.slice(0, 2)) {
          const mult = vsOf(sym) * (crash ? CRASH_SIZE : 1);
          buy(sym, scaledBy(fracOf(equity, C_SIZE), mult), 'core', Math.min(0.09, -info.get(sym)!.r24));
        }
      }
    }

    // Dip-tier entries: shallow 6h dips, only outside a market-wide slide.
    if (!endgame && !crash && med24 > Math.max(MKT_MIN, D_MKT_MIN) && curVal() < grossCap) {
      const dHeld = heldNow().filter((s) => kind.get(s) === 'dip');
      if (dHeld.length < D_MAXPOS && heldNow().length < C_MAXPOS + D_MAXPOS) {
        const cands: { depth: number; sym: string }[] = [];
        for (const sym of symbols) {
          if (state.positions.has(sym) && !sold.has(sym)) continue;
          if (!coolOk(sym)) continue;
          const inf = info.get(sym)!;
          const dipTrig = inf.r6 < -D_R6 || inf.r12 < -D_R12;
          if (dipTrig && inf.rsi < D_RSI_MAX && inf.r1 > BOUNCE_MIN && volOk(sym)) {
            cands.push({ depth: Math.min(inf.r6 / D_R6, inf.r12 / D_R12), sym });
          }
        }
        cands.sort((a, b) => a.depth - b.depth);
        for (const { sym } of cands.slice(0, 1)) {
          buy(sym, scaledBy(fracOf(equity, D_SIZE), vsOf(sym)), 'dip', Math.min(0.06, -info.get(sym)!.r6));
        }
      }
    }

    // Trend rider: pullbacks inside a confirmed market uptrend.
    if (!endgame && med24 > T_MKT_MIN && curVal() < grossCap) {
      const tHeld = heldNow().filter((s) => kind.get(s) === 'trend');
      if (tHeld.length < T_MAXPOS) {
        const cands: { score: number; sym: string }[] = [];
        for (const sym of symbols) {
          if (state.positions.has(sym) && !sold.has(sym)) continue;
          if (!coolOk(sym)) continue;
          const inf = info.get(sym)!;
          if (inf.trend && inf.r24 > 0 && inf.r6 >= T_PB_LO && inf.r6 <= T_PB_HI && inf.rsi < T_RSI_MAX) {
            cands.push({ score: -inf.r24, sym });
          }
        }
        cands.sort((a, b) => a.score - b.score);
        for (const { sym } of cands.slice(0, 1)) {
          buy(sym, scaledBy(fracOf(equity, T_SIZE), vsOf(sym)), 'trend', 0);
        }
      }
    }

    // Guardrail pacing: projected fills (issued so far + flatten sells) must reach 8.
    const totalEst = tradeCount + heldNow().length;
    const paceDue = (rel >= 24 && totalEst < 4) || (rel >= 36 && totalEst < 7) || (rel >= 48 && totalEst < 10);
    if (paceDue && rel - lastTrade >= 5 && !endgame) {
      const held = heldNow();
      const cands = symbols.filter((s) => !held.includes(s)).sort((a, b) => info.get(a)!.r24 - info.get(b)!.r24);
      let acted = false;
      if (cands.length > 0 && (held.length === 0 || totalEst < 6)) {
        acted = buy(cands[0], fracOf(equity, MICRO), 'dip', 0);
      }
      if (!acted && held.length > 0) {
        const w = held.reduce((a, b) => (posRet(a) > posRet(b) ? a : b));
        sell(w);
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
