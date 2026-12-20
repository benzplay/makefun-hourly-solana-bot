// Hourly Solana bot: diversified start, then volatility-scaled cross-sectional
// momentum rotation with a regime-scaled gross exposure and a drawdown brake.
//
// The scored window is short (72 hourly bars, no warm-up guaranteed), long only,
// at most 25% in one asset, and every trade pays fee + slippage + pool impact,
// so the design is deliberately low-turnover:
//   - Bar 0: buy a diversified basket tilted to the calmer assets (SOL, WETH,
//     JITOSOL) and away from the memecoins, leaving a cash buffer. This keeps
//     most of buy-and-hold's upside if the window trends up from the start,
//     while the buffer funds later rotations without waiting for sell proceeds.
//   - Every 12 bars after that (backtests on the dev window and synthetic
//     regimes showed 6-bar rotation churns away its edge in fees/impact):
//     score each asset by multi-horizon momentum
//     (3h/6h/12h/24h log returns) divided by its own hourly volatility, minus
//     a penalty for sitting far below its recent high. Convert scores to
//     target weights (softmax over positive scores, 25% cap, small weights
//     dropped), and scale total exposure by market breadth/trend: mostly
//     invested when most assets trend up, mostly cash when they trend down.
//   - Trade only when the target differs enough from current weights to be
//     worth the ~25bps round-trip cost (an L1 drift gate), sells first, buys
//     with cash on hand, and any shortfall topped up on the next bar.
//   - Risk brake: if equity falls 8% below its peak, exposure is halved; at
//     12% it drops to a quarter. No new rebalances in the last 8 bars of a
//     72-bar window (risk exits still allowed), so late churn cannot eat the
//     result; the harness flattens what remains at the end.
//
// Deterministic: no clock, no environment, no randomness; only bars seen so
// far are used (orders decided on bar k fill at bar k+1's open, per protocol).

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// Prior basket for bar 0, before any history exists. Unknown symbols (the
// universe is fixed by the harness, but stay defensive) get a small weight.
const PRIOR: Record<string, number> = {
  SOL: 0.198, WETH: 0.198, JITOSOL: 0.156, RAY: 0.114,
  WIF: 0.094, POPCAT: 0.083, FARTCOIN: 0.083,
}; // sums to ~0.926: high enough not to lag a rising window, buffer for rotation
const PRIOR_DEFAULT = 0.08;
const MAX_WEIGHT = 0.245;      // stay under the 25% cap after price drift
const MIN_WEIGHT = 0.035;      // drop dust targets; each order costs ~25bps
const REBALANCE_EVERY = 12;    // bars between rotation checks
const DRIFT_GATE = 0.16;       // min L1 weight drift worth trading on
const LAST_REBALANCE_BAR = 63; // of a 72-bar window; exits still allowed after
const SLIPPAGE_BPS = 400;      // bound vs latest close; fills price at next open

const closes = new Map<string, number[]>(); // per symbol, by tradeable bar
let peakEquity = 0;
let pendingTarget: Map<string, number> | null = null; // buys owed after sells

function price(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function logReturn(hist: number[], bars: number): number | null {
  if (hist.length <= bars) return null;
  const then = hist[hist.length - 1 - bars];
  const now = hist[hist.length - 1];
  if (!(then > 0) || !(now > 0)) return null;
  return Math.log(now / then);
}

function hourlyVol(hist: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, hist.length - 24); i < hist.length; i++) {
    if (hist[i] > 0 && hist[i - 1] > 0) rets.push(Math.log(hist[i] / hist[i - 1]));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varr = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(varr), 0.0015);
}

// Momentum score: horizon returns weighted toward 6-12h, each scaled by the
// asset's own volatility so a calm grinder can outrank a wild memecoin, minus
// a drawdown-from-recent-high penalty (falling knives score badly twice).
function score(hist: number[]): number | null {
  const vol = hourlyVol(hist);
  const parts: [number, number][] = [[3, 0.2], [6, 0.35], [12, 0.3], [24, 0.15]];
  let s = 0;
  let wsum = 0;
  for (const [bars, w] of parts) {
    const r = logReturn(hist, bars);
    if (r === null) continue;
    s += w * (r / (vol * Math.sqrt(bars)));
    wsum += w;
  }
  if (wsum === 0) return null;
  s /= wsum;
  const window = hist.slice(-25);
  const high = Math.max(...window);
  const now = hist[hist.length - 1];
  if (high > 0) s -= 2.0 * Math.max(0, Math.log(high / now)) / (vol * 5);
  return s;
}

// Gross exposure from breadth + trend: fraction of assets with positive 12h
// return and the median 12h return, mapped to 0.30..0.95.
function grossExposure(scores: Map<string, number>, hists: Map<string, number[]>): number {
  const r12: number[] = [];
  for (const hist of hists.values()) {
    const r = logReturn(hist, Math.min(12, hist.length - 1));
    if (r !== null) r12.push(r);
  }
  if (r12.length === 0) return 0.85;
  r12.sort((a, b) => a - b);
  const median = r12[Math.floor(r12.length / 2)];
  const breadth = r12.filter((r) => r > 0).length / r12.length;
  const trend = Math.max(-1, Math.min(1, median / 0.04)); // +-4% median = full signal
  const g = 0.7 + 0.45 * trend + 0.18 * (breadth - 0.5);
  return Math.max(0.3, Math.min(0.98, g));
}

function targetWeights(state: BarsState, bar: number): Map<string, number> {
  const scores = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) {
    const hist = closes.get(symbol) ?? [];
    const s = score(hist);
    if (s !== null) scores.set(symbol, s);
  }
  const target = new Map<string, number>();
  if (scores.size === 0) return target;
  let gross = grossExposure(scores, closes);
  // Drawdown brake on the whole book.
  const equity = Number(state.equity);
  if (peakEquity > 0) {
    const dd = 1 - equity / peakEquity;
    if (dd > 0.12) gross = Math.min(gross, 0.25);
    else if (dd > 0.08) gross = Math.min(gross, 0.5);
  }
  // Softmax over scores shifted so only clearly positive momentum is held;
  // temperature 0.7 keeps it concentrated but not winner-take-all.
  const weights = new Map<string, number>();
  let total = 0;
  for (const [symbol, s] of scores) {
    if (s <= 0.05) continue;
    const w = Math.exp(Math.min(3, s) / 0.7);
    weights.set(symbol, w);
    total += w;
  }
  if (total === 0) return target; // nothing trending: hold cash
  for (const [symbol, w] of weights) {
    const tw = Math.min(MAX_WEIGHT, (gross * w) / total);
    if (tw >= MIN_WEIGHT) target.set(symbol, tw);
  }
  // Renormalize after caps/dust so gross exposure is actually deployed,
  // respecting the per-asset cap (a couple of passes is plenty for 7 assets).
  for (let pass = 0; pass < 3; pass++) {
    const sum = [...target.values()].reduce((a, b) => a + b, 0);
    if (sum <= 0 || sum >= gross - 0.01) break;
    const room = [...target].filter(([, w]) => w < MAX_WEIGHT - 1e-9);
    if (room.length === 0) break;
    const add = Math.min((gross - sum) / room.length, 0.05);
    for (const [symbol, w] of room) target.set(symbol, Math.min(MAX_WEIGHT, w + add));
  }
  void bar;
  return target;
}

function currentWeights(state: BarsState): Map<string, number> {
  const equity = Number(state.equity);
  const out = new Map<string, number>();
  if (equity <= 0) return out;
  for (const [symbol, p] of state.positions) {
    out.set(symbol, Number(state.value(symbol, p.qty)) / equity);
  }
  return out;
}

// Orders moving current weights toward target: sells first (full exits and
// trims), then buys limited to cash actually on hand. Returns the orders and
// whether buys were left unfunded (to top up next bar once sells settle).
function ordersToward(state: BarsState, target: Map<string, number>): { orders: OrderInput[]; unfunded: boolean } {
  const equity = Number(state.equity);
  const cash = Number(state.cash);
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
  const cur = currentWeights(state);
  const orders: OrderInput[] = [];
  let unfunded = false;

  for (const [symbol, p] of state.positions) {
    const want = target.get(symbol) ?? 0;
    const have = cur.get(symbol) ?? 0;
    if (have - want < 0.02) continue; // trim dust is not worth the cost
    const sellValue = (have - want) * equity;
    const qty = want <= 0 ? p.qty : (p.qty * BigInt(Math.round(((have - want) / have) * 1e9))) / 1000000000n;
    if (qty > 0n && sellValue >= minNotional) {
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    }
  }

  let budget = cash * 0.995; // leave a hair for fees/rounding
  const buys: [string, number][] = [];
  for (const [symbol, want] of target) {
    const have = cur.get(symbol) ?? 0;
    if (want - have < 0.02) continue;
    if (price(state, symbol) === null) continue;
    buys.push([symbol, (want - have) * equity]);
  }
  buys.sort((a, b) => b[1] - a[1]); // fund the biggest conviction first
  for (const [symbol, wantValue] of buys) {
    const spend = Math.min(wantValue, budget, Number(state.weightRoom(symbol)));
    if (spend < Math.max(minNotional, equity * 0.015)) {
      if (wantValue >= equity * 0.03) unfunded = true;
      continue;
    }
    orders.push({
      side: 'buy', symbol,
      notional_quote_units: BigInt(Math.floor(spend)),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    budget -= spend;
    if (spend < wantValue * 0.7) unfunded = true;
  }
  return { orders: orders.slice(0, state.hello.caps.max_orders_per_bar), unfunded };
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.seq - state.warmupBars; // tradeable bar index
    for (const { symbol } of state.hello.symbols) {
      const hist = closes.get(symbol) ?? [];
      const p = price(state, symbol);
      hist.push(p ?? hist[hist.length - 1] ?? 0);
      closes.set(symbol, hist);
    }
    peakEquity = Math.max(peakEquity, Number(state.equity));
    if (state.warmingUp) return [];

    // Bar 0: the diversified prior basket (also guarantees >= 8 trades with
    // later rotations; the basket itself is 7 buys).
    if (bar === 0) {
      const equity = Number(state.equity);
      const orders: OrderInput[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (price(state, symbol) === null) continue;
        const w = Math.min(PRIOR[symbol] ?? PRIOR_DEFAULT, MAX_WEIGHT);
        orders.push({
          side: 'buy', symbol,
          notional_quote_units: BigInt(Math.floor(equity * w)),
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
      return orders;
    }

    // Top up buys that sell proceeds could not fund on the rebalance bar.
    if (pendingTarget) {
      const target = pendingTarget;
      pendingTarget = null;
      const { orders } = ordersToward(state, target);
      return orders.filter((o) => o.side === 'buy');
    }

    // Scheduled rotation, plus an off-schedule check if the book is in a
    // deep drawdown so the brake does not wait up to 11 bars in a crash.
    const ddNow = peakEquity > 0 ? 1 - Number(state.equity) / peakEquity : 0;
    if (bar % REBALANCE_EVERY !== 0 && ddNow <= 0.1) return [];
    const target = targetWeights(state, bar);
    const cur = currentWeights(state);
    let drift = 0;
    for (const { symbol } of state.hello.symbols) {
      drift += Math.abs((target.get(symbol) ?? 0) - (cur.get(symbol) ?? 0));
    }
    const riskExit = target.size === 0 && cur.size > 0;
    if (bar > LAST_REBALANCE_BAR && !riskExit) return [];
    if (drift < DRIFT_GATE && !riskExit) return [];
    const { orders, unfunded } = ordersToward(state, target);
    if (unfunded) pendingTarget = target;
    return orders;
  },
});
