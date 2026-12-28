// Solana 1h-bar paper bot (agent-fun/bars-replay/v1).
//
// Strategy: per-asset EMA-trend / RSI-dip / breakout hybrid. Unlike a
// cross-sectional ranking, every symbol earns its own target weight:
// fast-EMA above slow-EMA with price over its 20h mean is a trend
// holding, an RSI washout that is still near the 20h mean is a dip buy,
// and a fresh 12h high (without an overbought RSI) is a breakout buy.
// Weights shrink as hourly volatility rises and are capped per name
// and in total, leaving a cash buffer. Exits: a fixed loss stop, a
// trend-break exit after a minimum hold, an overbought-RSI exit, and
// a one-time half trim into a large gain. Rebalances run every twelfth
// bar with a wide no-trade band to keep fees down. A five-name starter
// basket covers the history-free opening bars. Fully deterministic.
import { createInterface } from "node:readline";

interface Asset {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  firstSeenSeq: number;
  trimmed: boolean;
  bannedUntil: number;
}

let universe: string[] = [];
const priceDigits = new Map<string, number>();
const qtyDigits = new Map<string, number>();
const assets = new Map<string, Asset>();
let quoteDigits = 6;
let warmup = 0;
let orderCap = 16;
let weightCap = 0.25;
let minTradeUsd = 1;
let fillsSeen = 0;
let ordersSent = 0;
let opened = false;

const bounded = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);
const tail = (xs: number[]) => xs[xs.length - 1];

function rsi(closes: number[], period = 14): number {
  if (closes.length <= period) return 50;
  let gain = 0, loss = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}
function meanLast(closes: number[], n: number): number {
  const part = closes.slice(-n);
  return part.reduce((a, b) => a + b, 0) / part.length;
}
function hourlyMove(closes: number[]): number {
  const part = closes.slice(-11);
  if (part.length < 3) return 0.008;
  let sum = 0;
  for (let i = 1; i < part.length; i++) sum += Math.abs(part[i] / part[i - 1] - 1);
  return Math.max(0.003, sum / (part.length - 1));
}

type WireOrder = { [k: string]: unknown };

function plan(seq: number, account: any): WireOrder[] {
  const unit = 10 ** quoteDigits;
  const cashUsd = Number(BigInt(account.cash_quote_units)) / unit;
  const equityUsd = Number(BigInt(account.equity_quote_units)) / unit;
  if (!(equityUsd > 0)) return [];

  const holding = new Map<string, { rawQty: bigint; valueUsd: number; avgCost: number }>();
  for (const p of account.positions || []) {
    const units = Number(BigInt(p.qty)) / 10 ** (qtyDigits.get(p.symbol) ?? 0);
    const px = tail(assets.get(p.symbol)?.closes || [0]) || 0;
    const costUsd = Number(BigInt(p.cost_quote_units)) / unit;
    holding.set(p.symbol, { rawQty: BigInt(p.qty), valueUsd: units * px, avgCost: units > 0 ? costUsd / units : 0 });
  }

  const out: WireOrder[] = [];
  const add = (o: WireOrder) => { if (out.length < orderCap) out.push(o); };
  const exitAll = (symbol: string) => {
    const h = holding.get(symbol);
    if (!h || h.rawQty <= 0n) return;
    add({ side: "sell", client_id: `b${seq}-${out.length}`, symbol, qty: h.rawQty.toString(), max_slippage_bps: 2000 });
    holding.delete(symbol);
    const a = assets.get(symbol);
    if (a) { a.trimmed = false; a.firstSeenSeq = -1; }
  };

  // Exit rules first, every bar.
  for (const symbol of [...holding.keys()]) {
    const a = assets.get(symbol)!;
    const h = holding.get(symbol)!;
    const px = tail(a.closes);
    if (!px || a.closes.length < 5) continue;
    if (a.firstSeenSeq < 0) a.firstSeenSeq = seq;
    const heldBars = seq - a.firstSeenSeq;
    const r = rsi(a.closes);
    const lossStop = h.avgCost > 0 && px <= h.avgCost * 0.91;
    const trendBreak = heldBars >= 6 && px < a.emaSlow * 0.96 && a.emaFast < a.emaSlow;
    const blowOff = r > 86 && heldBars >= 2;
    if (lossStop || trendBreak || blowOff) {
      exitAll(symbol);
      a.bannedUntil = seq + 16;
      continue;
    }
    if (!a.trimmed && h.avgCost > 0 && px >= h.avgCost * 1.18) {
      const half = h.rawQty / 2n;
      if (half > 0n) {
        add({ side: "sell", client_id: `b${seq}-${out.length}`, symbol, qty: half.toString(), max_slippage_bps: 2000 });
        a.trimmed = true;
      }
    }
  }
  if (out.length) return out;

  // Opening basket while indicators warm up.
  const longest = Math.max(0, ...universe.map((s) => assets.get(s)?.closes.length || 0));
  if (!opened && longest < 8) {
    opened = true;
    const starters = ["SOL", "WETH", "JITOSOL", "RAY", "WIF"].filter((s) => (assets.get(s)?.closes.length || 0) > 0);
    const slice = Math.min(0.14 * equityUsd, (0.9 * cashUsd) / Math.max(1, starters.length));
    if (slice >= Math.max(minTradeUsd, 50)) {
      for (const s of starters) {
        add({ side: "buy", client_id: `b${seq}-${out.length}`, symbol: s,
          notional_quote_units: String(Math.floor(slice * unit)), max_slippage_bps: 500 });
      }
    }
    return out;
  }
  opened = true;

  // Make sure the minimum-trades guardrail is met inside a 72h window.
  if (seq >= 40 && fillsSeen + ordersSent < 11 && seq % 2 === 0) {
    if (cashUsd > 380) {
      const dip = universe
        .filter((s) => (holding.get(s)?.valueUsd || 0) < 0.15 * equityUsd)
        .sort((x, y) => rsi(assets.get(x)!.closes) - rsi(assets.get(y)!.closes))[0];
      if (dip) add({ side: "buy", client_id: `b${seq}-${out.length}`, symbol: dip,
        notional_quote_units: String(Math.floor(320 * unit)), max_slippage_bps: 500 });
    } else {
      const biggest = [...holding.entries()].sort((x, y) => y[1].valueUsd - x[1].valueUsd)[0];
      if (biggest) {
        const q = (biggest[1].rawQty * 25n) / 100n;
        if (q > 0n) add({ side: "sell", client_id: `b${seq}-${out.length}`, symbol: biggest[0], qty: q.toString(), max_slippage_bps: 2000 });
      }
    }
    if (out.length) return out;
  }

  if ((seq - warmup) % 12 !== 0) return out;

  // Independent per-asset target weights.
  const wishes: { symbol: string; weight: number; strength: number }[] = [];
  for (const symbol of universe) {
    const a = assets.get(symbol)!;
    if (a.closes.length < 8 || seq < a.bannedUntil) continue;
    const px = tail(a.closes);
    const mean20 = meanLast(a.closes, 20);
    const r = rsi(a.closes);
    const priorHigh = Math.max(...a.closes.slice(-13, -1));
    const trendUp = a.emaFast > a.emaSlow && px > mean20;
    const dipBuy = r < 38 && px > mean20 && a.emaFast > a.emaSlow;
    const breakout = px >= priorHigh * 0.998 && r < 72 && px > mean20;
    if (!trendUp && !dipBuy && !breakout) continue;
    let strength = 0;
    if (trendUp) strength += 1 + bounded((a.emaFast / a.emaSlow - 1) * 40, 0, 0.8);
    if (dipBuy) strength += 0.9 + bounded((38 - r) / 40, 0, 0.5);
    if (breakout) strength += 0.8;
    const volScale = bounded(0.009 / hourlyMove(a.closes), 0.45, 1.25);
    if (strength < 1.0) continue;
    const weight = bounded(0.15 * strength * volScale, 0.06, Math.min(weightCap - 0.04, 0.2));
    wishes.push({ symbol, weight, strength });
  }
  wishes.sort((x, y) => y.strength - x.strength);
  const chosen = wishes.slice(0, 5);
  let total = chosen.reduce((acc, w) => acc + w.weight, 0);
  const trendBreadth = universe.filter((s) => {
    const a = assets.get(s)!;
    return a.closes.length >= 8 && a.emaFast > a.emaSlow;
  }).length / Math.max(1, universe.length);
  const totalCap = 0.4 + 0.58 * trendBreadth;
  if (total > totalCap) for (const w of chosen) w.weight *= totalCap / total;
  const targetUsd = new Map(chosen.map((w) => [w.symbol, w.weight * equityUsd]));

  const band = Math.max(450, 0.045 * equityUsd);
  for (const [symbol, h] of [...holding.entries()]) {
    const want = targetUsd.get(symbol) || 0;
    if (h.valueUsd - want > band) {
      if (want < 70) exitAll(symbol);
      else {
        const frac = Math.min(1, (h.valueUsd - want) / h.valueUsd);
        const q = BigInt(Math.floor(Number(h.rawQty) * frac));
        if (q > 0n) add({ side: "sell", client_id: `b${seq}-${out.length}`, symbol, qty: q.toString(), max_slippage_bps: 2000 });
      }
    }
  }
  let budget = cashUsd - 0.02 * equityUsd;
  for (const w of chosen) {
    const have = holding.get(w.symbol)?.valueUsd || 0;
    const need = Math.min((targetUsd.get(w.symbol) || 0) - have, budget);
    if (need > band && need >= minTradeUsd) {
      add({ side: "buy", client_id: `b${seq}-${out.length}`, symbol: w.symbol,
        notional_quote_units: String(Math.floor(need * unit)), max_slippage_bps: 500 });
      budget -= need;
    }
  }
  return out;
}

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    universe = msg.symbols.map((s: any) => s.symbol);
    for (const s of msg.symbols) {
      priceDigits.set(s.symbol, s.price_scale);
      qtyDigits.set(s.symbol, s.qty_scale);
      assets.set(s.symbol, { closes: [], emaFast: 0, emaSlow: 0, firstSeenSeq: -1, trimmed: false, bannedUntil: 0 });
    }
    quoteDigits = msg.capital.quote_scale;
    warmup = msg.warmup_bars || 0;
    orderCap = msg.caps.max_orders_per_bar;
    weightCap = msg.caps.max_weight_bps / 10000;
    minTradeUsd = Number(BigInt(msg.fees.min_notional_quote_units)) / 10 ** quoteDigits;
  } else if (msg.type === "batch") {
    for (const bar of msg.bars || []) {
      const a = assets.get(bar.symbol);
      if (!a) continue;
      const px = Number(BigInt(bar.c)) / 10 ** (priceDigits.get(bar.symbol) ?? 0);
      if (!(px > 0)) continue;
      a.closes.push(px);
      a.emaFast = a.emaFast === 0 ? px : a.emaFast + (px - a.emaFast) * (2 / 6);
      a.emaSlow = a.emaSlow === 0 ? px : a.emaSlow + (px - a.emaSlow) * (2 / 17);
    }
    for (const f of msg.fills || []) if (f.status === "filled") fillsSeen++;
    const orders = msg.seq < warmup ? [] : plan(msg.seq, msg.account);
    ordersSent += orders.length;
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  } else if (msg.type === "done") {
    break;
  }
}
