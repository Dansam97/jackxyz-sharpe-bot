// SteadyFlow: a conservative strategy for the pump.fun bonding-curve replay
// (agent-fun/replay/v2), built for the Sharpe sprint: the score is the hourly Sharpe ratio,
// so the bot risks little per trade, exits on the first trigger, and keeps most of the
// account in cash. Its hunting ground is deep curves (real SOL reserves of 20 or more),
// where the dev window shows buy pressure continuing for minutes at a time: an entry needs
// a fresh whale-sized buy or strong net inflow on such a curve, and the position is closed
// whole on a take-profit, a stop-loss, a trailing stop, a flow fade, or a time limit. Tiny
// probe round trips pace the run so it always clears the guardrail of round trips of at
// least 0.01 SOL on at least 20 distinct coins.
//
// Deterministic by construction: no clock, no environment, no randomness. Every decision
// is a pure function of the batch stream, so the two grading executions agree byte for byte.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry style: ride deep curves ('deep'), chase strength ('momentum'), buy dips ('dip'). */
  mode: 'deep' | 'momentum' | 'dip';
  /** Entry lookback, in slots. */
  window: number;
  /** Net SOL inflow (buys minus sells) over the window at entry. */
  minNetSol: number;
  /** Buy trades inside the window at entry. */
  minBuys: number;
  /** Distinct buying wallets inside the window at entry. */
  minBuyers: number;
  /** Price rise over the window at entry: at least this, at most maxPriceUp. */
  minPriceUp: number;
  maxPriceUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half's (momentum). */
  accel: number;
  /** Price must sit at least at this share of the window high (momentum). */
  nearHigh: number;
  /** Largest single buyer's share of window buy SOL (momentum). */
  maxBuyerShare: number;
  /** A single buy of at least this many SOL counts as a whale buy (deep). */
  bigBuySol: number;
  /** A whale buy stays an entry trigger for this many slots (deep). */
  bigBuyFresh: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots after the CreateEvent before an entry is allowed. */
  minAge: number;
  /** Most slots after the CreateEvent at entry (0 = no cap). */
  maxAge: number;
  /** Dip mode: price fall over the window, at least minDrop and at most maxDrop. */
  minDrop: number;
  maxDrop: number;
  /** SOL per position (one buy, no pyramiding). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage tolerance on buys, bps. Sells always go at 10000 (fill at market). */
  buySlipBps: number;
  /** Exit when close value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Exit when close value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: arms at cost * (1 + trailArm), exits at peak * (1 - trail). */
  trailArm: number;
  trail: number;
  /** Fade exit: net SOL over the last fadeWindow slots below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit after this many slots in the position. */
  maxHold: number;
  /** Slots after an exit before the same curve may be re-entered. */
  cooldown: number;
  /** Most entries per curve over the whole run. */
  maxEntries: number;
  /** Most strategy positions open at once (the harness cap is 5; probes share it). */
  maxMain: number;
  /** Most SOL at cost across open strategy positions. */
  maxExposureSol: number;
  /** Stop opening strategy positions once equity falls this share below the start. */
  ddHalt: number;
  /** Guardrail pacing: counted round-trip coins to reach by paceSecs of elapsed block time. */
  targetCoins: number;
  paceSecs: number;
  /** Probe round-trip size in SOL (must stay >= the 0.01 SOL round-trip floor). */
  probeSol: number;
  /** Deepest curves only for probes: minimum real SOL reserve of a probe coin. */
  probeMinRqSol: number;
  /** A probe coin is calm when no trade of at least this many SOL hit it in 50 slots. */
  probeCalmSol: number;
  /** Most probe round trips in flight at once. */
  maxProbes: number;
  /** Hard cap on strategy entries over the whole run (a fee-bleed brake). */
  maxMainTrades: number;
}

export const DEFAULT_PARAMS: Params = {
  mode: 'deep',
  window: 50,
  minNetSol: 2,
  minBuys: 3,
  minBuyers: 3,
  minPriceUp: -0.05,
  maxPriceUp: 0.8,
  accel: 1,
  nearHigh: 0.97,
  maxBuyerShare: 0.7,
  bigBuySol: 2.5,
  bigBuyFresh: 12,
  minRqSol: 8,
  maxRqSol: 85,
  minAge: 60,
  maxAge: 0,
  minDrop: 0.06,
  maxDrop: 0.5,
  stakeSol: 0.08,
  minBuySol: 0.02,
  buySlipBps: 50,
  takeProfit: 10,
  stopLoss: 0.09,
  trailArm: 0.12,
  trail: 0.1,
  fadeWindow: 30,
  fadeNetSol: 2.5,
  maxHold: 400,
  cooldown: 400,
  maxEntries: 1,
  maxMain: 3,
  maxExposureSol: 0.26,
  ddHalt: 0.12,
  targetCoins: 26,
  paceSecs: 10_800,
  probeSol: 0.012,
  probeMinRqSol: 12,
  probeCalmSol: 2,
  maxProbes: 3,
  maxMainTrades: 120,
};

const LAMPORTS = 1e9;
/** Curve fee share used when valuing a position for an exit decision (95 + 30 bps). */
const CURVE_FEE = 0.0125;
const MIN_COUNTED_BUY = 10_000_000n;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  /** The coin's creator wallet (from its CreateEvent), when seen. */
  creator: string | null;
  /** Wallet behind the most recent whale-sized buy. */
  bigBuyer: string | null;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
  /** Slot and size of the most recent whale-sized buy. */
  bigBuySlot: number;
  bigBuySol: number;
  /** Slot of the most recent whale-sized sell. */
  bigSellSlot: number;
}

interface HeldPos {
  opened: number;
  peakValue: number;
  exiting: boolean;
  filled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, HeldPos>();
  /** Probe round trips in flight, by mint: false while the buy is out, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Buy lamports accumulated in the currently open round trip of a mint. */
  const tripBought = new Map<Pubkey, bigint>();
  /** Mints with a completed round trip whose buys reached the 0.01 SOL floor. */
  const countedMints = new Set<Pubkey>();
  /** Strategy entries sent so far (the fee-bleed brake counts these). */
  let mainTrades = 0;
  let firstBt: number | null = null;
  let lastBt: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, bigBuyer: null, trades: [], entries: 0, lastExit: -1e12, bigBuySlot: -1e12, bigBuySol: 0, bigSellSlot: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL flow (buys minus sells) over the last w slots of a tape. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Does the tape show the entry pattern right now? */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    // A curve first seen through its trades (created before the window opened) has no
    // CreateEvent in the stream: its first recorded trade stands in for its birth slot.
    const born = t.created ?? (t.trades.length > 0 ? t.trades[0]!.slot : null);
    if (born === null || now - born < p.minAge) return false;
    if (p.maxAge > 0 && t.created !== null && now - t.created > p.maxAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let low = Infinity;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      if (tr.price < low) low = tr.price;
      last = tr.price;
    }
    if (startPrice <= 0 || high <= 0) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    const up = last / startPrice - 1;
    if (p.mode === 'deep') {
      // Whale-follow: a whale-sized buy landed in this very batch on an established curve.
      // The position then rides with a trailing stop: losses are cut small, winners keep
      // their tail. Anything older than this batch is already priced in and is skipped.
      if (t.bigBuySlot !== now) return false;
      // A whale buy from the coin's own creator is distribution dressed as demand: skip.
      if (t.creator !== null && t.bigBuyer === t.creator) return false;
      if (t.trades.length < 5) return false;
      if (up < p.minPriceUp || up > p.maxPriceUp) return false;
      if (now - t.bigSellSlot <= 10) return false;
      return true;
    }
    if (p.mode === 'dip') {
      // A dip worth buying: a real fall, selling pressure fading in the newer half,
      // bargain hunters already stepping in, and the price lifting off the low.
      if (buys < 3 || byUser.size < 3) return false;
      if (up > -p.minDrop || up < -p.maxDrop) return false;
      if (netNew < netOld || netNew < -0.5) return false;
      if (last < low * 1.02) return false;
      if (top > 0.8 * Math.max(buySol, 0.0001)) return false;
      return true;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * Math.max(netOld, 0)) return false;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // --- ingest fills: accumulate each open round trip's buy total ---
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') tripBought.set(f.mint, (tripBought.get(f.mint) ?? 0n) + BigInt(f.quote_lamports));
      }

      // --- ingest events into tapes ---
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBt === null) firstBt = e.block_time;
          if (lastBt === null || e.block_time > lastBt) lastBt = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
          if (e.is_buy && sol >= p.bigBuySol) {
            t.bigBuySlot = e.slot;
            t.bigBuySol = sol;
            t.bigBuyer = e.user;
          }
          if (!e.is_buy && sol >= p.bigBuySol) t.bigSellSlot = e.slot;
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const cur = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') cur.buy = true;
        else cur.sell = true;
        pendingByMint.set(po.order.mint, cur);
      }

      /** Close value of a position in SOL: what a sell now would net, curve and tx fees out. */
      const closeValue = (mint: Pubkey, tokens: bigint): number => {
        const mk = marks.get(mint);
        const curve = state.curves.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : curve ? Number(curve.virtual_quote_reserves) : 0;
        const vt = mk ? Number(mk.virtual_token_reserves) : curve ? Number(curve.virtual_token_reserves) : 0;
        if (vt <= 0) return 0;
        const t = Number(tokens);
        return ((t * vq) / (vt + t) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
      };

      // --- settle finished round trips for the guardrail count ---
      for (const [mint, bought] of tripBought) {
        if (state.positions.has(mint)) continue;
        const pend = pendingByMint.get(mint);
        if (pend !== undefined && (pend.buy || pend.sell)) continue;
        if (bought >= MIN_COUNTED_BUY) countedMints.add(mint);
        tripBought.delete(mint);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;

      // --- exits first: a held position is sold whole on the first trigger ---
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue; // the harness closes it
        const value = closeValue(mint, pos.token_amount);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(tapeOf(mint), now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        const pend = pendingByMint.get(mint);
        if (pend !== undefined && pend.sell) continue; // a sell is already in flight
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // --- probe exits: sell the whole probe as soon as its buy has landed ---
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // --- equity guard: stop opening strategy positions after a deep drawdown ---
      let equity = Number(state.cash) / LAMPORTS;
      let exposure = 0;
      for (const [mint, pos] of state.positions) {
        equity += Math.max(0, closeValue(mint, pos.token_amount));
        if (held.has(mint)) exposure += Number(pos.cost_lamports) / LAMPORTS;
      }
      const startSol = Number(state.hello.capital.lamports) / LAMPORTS;
      const halted = equity < startSol * (1 - p.ddHalt);

      // --- entries: one fixed-size buy per signalled curve ---
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (!halted && mainTrades < p.maxMainTrades) {
        for (const mint of traded) {
          if (orders.length >= cap || slotsLeft <= 0) break;
          if (held.size >= p.maxMain) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
          const t = tapes.get(mint);
          if (t === undefined) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (!entrySignal(t, now, rqSol)) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
          if (amount > free - txSol) amount = free - txSol;
          if (amount < p.minBuySol) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= amount + txSol;
          exposure += amount;
          slotsLeft--;
          mainTrades++;
          held.set(mint, { opened: now, peakValue: 0, exiting: false, filled: false });
          t.entries++;
        }
      }

      // --- guardrail pacing: open a probe round trip when counted coins lag the pace ---
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstBt !== null && lastBt !== null && orders.length < cap) {
        const pace = Math.min(1, (lastBt - firstBt) / p.paceSecs);
        const want = Math.ceil(p.targetCoins * pace);
        if (countedMints.size + probes.size < want) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (countedMints.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            // Probes want deep, calm curves: enough real reserve that the size cap clears
            // the probe with room to spare and price impact is negligible, and no big trade
            // in the last 50 slots (a quiet tape barely moves mid-trip).
            if (Number(curve.real_quote_reserves) / LAMPORTS < Math.max(p.probeMinRqSol, p.probeSol * 130)) continue;
            const pt = tapes.get(mint);
            if (pt !== undefined) {
              let calm = true;
              for (let i = pt.trades.length - 1; i >= 0; i--) {
                const tr = pt.trades[i]!;
                if (tr.slot <= now - 50) break;
                if (tr.sol >= p.probeCalmSol) { calm = false; break; }
              }
              if (!calm) continue;
            }
            if (free < p.probeSol + 2 * txSol) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + txSol;
            slotsLeft--;
          }
        }
      }
      return orders;
    },
  };
}
