// Deterministic momentum trader for agent-fun/replay/v3.
// Decisions use replay slots and event data only; no wall clock, randomness, or network.
import { runBot } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const CURVE_FEE = 0.0125;
const HISTORY_SLOTS = 72;           // about 29 seconds; enough for short and medium momentum
const SHORT_SLOTS = 12;             // about 5 seconds
const MEDIUM_SLOTS = 48;            // about 19 seconds
const MIN_AGE = 3;
const MIN_SHORT_RISE = 0.008;
const MAX_SHORT_RISE = 0.14;
const MIN_MEDIUM_RISE = 0.030;
const MAX_MEDIUM_RISE = 0.38;
const MIN_NET_SOL = 0.06;
const MIN_RECENT_VOLUME = 0.075;
const MIN_SURGE_RATIO = 1.10;
const POSITION_SOL = 0.045;
const MIN_ORDER_SOL = 0.01;
const MAX_ENTRIES = 36;
const MAX_POSITIONS = 3;
const STOP_LOSS = 0.10;
const TAKE_PROFIT = 0.24;
const TRAIL_ARM = 0.12;
const TRAIL = 0.085;
const MAX_HOLD_SLOTS = 90;           // 36 seconds at normal slot cadence
const REENTRY_COOLDOWN = 1_200;
const EXIT_BUFFER_SECONDS = 300;

type Trade = { slot: number; buy: boolean; sol: number; price: number };
type Tape = { created: number | null; trades: Trade[]; lastExit: number };
type Held = { opened: number; peak: number };

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
let firstEventTime: number | null = null;
let entriesSent = 0;

function tape(mint: string): Tape {
  let t = tapes.get(mint);
  if (!t) {
    t = { created: null, trades: [], lastExit: -1_000_000_000 };
    tapes.set(mint, t);
  }
  return t;
}

await runBot({
  onBatch(state, batch) {
    const now = batch.slot;
    const txFee = Number(state.txFeeLamports()) / LAMPORTS;
    const traded = new Set<string>();

    for (const event of batch.events) {
      if (event.block_time !== null && (firstEventTime === null || event.block_time < firstEventTime)) {
        firstEventTime = event.block_time;
      }
      if (event.event === 'CreateEvent') {
        tape(event.mint).created = event.slot;
      } else if (event.event === 'TradeEvent') {
        const t = tape(event.mint);
        const price = Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
        t.trades.push({ slot: event.slot, buy: event.is_buy, sol: Number(event.sol_amount) / LAMPORTS, price });
        traded.add(event.mint);
      }
    }

    for (const mint of traded) {
      const history = tapes.get(mint)!.trades;
      while (history.length && history[0]!.slot < now - HISTORY_SLOTS) history.shift();
    }

    const pending = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      pending.add(p.order.mint);
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    }
    const orders: Array<Record<string, unknown>> = [];
    const marks = new Map(batch.marks.map(m => [m.mint, m] as const));
    const eventTimes = batch.events.filter(e => e.block_time !== null).map(e => e.block_time!);
    const endSoon = firstEventTime !== null && eventTimes.some(t => t >= firstEventTime! + 6 * 60 * 60 - EXIT_BUFFER_SECONDS);

    // Exit first. Mark value includes the curve fee and estimated transaction fee.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      if (!pos) {
        if (!pending.has(mint)) {
          held.delete(mint);
          tape(mint).lastExit = now;
        }
        continue;
      }
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pendingSell.has(mint)) continue;
      const mark = marks.get(mint);
      const vq = mark ? BigInt(mark.virtual_quote_reserves) : curve.virtual_quote_reserves;
      const vt = mark ? BigInt(mark.virtual_token_reserves) : curve.virtual_token_reserves;
      const tokenAmount = BigInt(pos.token_amount);
      const value = Number((tokenAmount * vq) / (vt + tokenAmount)) / LAMPORTS * (1 - CURVE_FEE) - txFee;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      h.peak = Math.max(h.peak, value);
      const exit = value <= cost * (1 - STOP_LOSS) || value >= cost * (1 + TAKE_PROFIT) ||
        (h.peak >= cost * (1 + TRAIL_ARM) && value <= h.peak * (1 - TRAIL)) ||
        now - h.opened >= MAX_HOLD_SLOTS || endSoon;
      if (exit) orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    let openSlots = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions) - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= state.hello.caps.max_orders_per_batch || openSlots <= 0 || entriesSent >= MAX_ENTRIES) break;
      if (held.has(mint) || pending.has(mint) || state.positions.has(mint)) continue;
      const t = tapes.get(mint)!;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || t.created === null || now - t.created < MIN_AGE || now - t.lastExit < REENTRY_COOLDOWN) continue;

      const short = t.trades.filter(x => x.slot > now - SHORT_SLOTS);
      const medium = t.trades.filter(x => x.slot > now - MEDIUM_SLOTS);
      if (short.length < 3 || medium.length < 6) continue;
      const shortBase = short[0]!.price;
      const mediumBase = medium[0]!.price;
      const lastPrice = short[short.length - 1]!.price;
      const shortRise = lastPrice / shortBase - 1;
      const mediumRise = lastPrice / mediumBase - 1;

      let recentBuySol = 0, recentSellSol = 0, recentVolume = 0;
      let earlierVolume = 0, buyCount = 0;
      for (const x of medium) {
        if (x.slot > now - SHORT_SLOTS) {
          recentVolume += x.sol;
          if (x.buy) { recentBuySol += x.sol; buyCount++; }
          else recentSellSol += x.sol;
        } else earlierVolume += x.sol;
      }
      const surge = recentVolume / SHORT_SLOTS >= (earlierVolume / Math.max(1, MEDIUM_SLOTS - SHORT_SLOTS)) * MIN_SURGE_RATIO;
      if (buyCount < 2 || recentBuySol - recentSellSol < MIN_NET_SOL ||
          recentBuySol < recentSellSol * 1.5 || recentVolume < MIN_RECENT_VOLUME || !surge ||
          shortRise < MIN_SHORT_RISE || shortRise > MAX_SHORT_RISE ||
          mediumRise < MIN_MEDIUM_RISE || mediumRise > MAX_MEDIUM_RISE) continue;

      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const amount = Math.min(POSITION_SOL, reserveSol * state.hello.caps.max_order_bps_of_real_reserve / 10_000, freeSol - txFee);
      if (amount < MIN_ORDER_SOL) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: 800 });
      held.set(mint, { opened: now, peak: 0 });
      entriesSent++;
      freeSol -= amount + txFee;
      openSlots--;
    }
    return orders;
  },
});
