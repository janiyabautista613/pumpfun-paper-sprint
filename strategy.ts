// Filtered-launch sniper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Every coin is watched from its CreateEvent. In its first slots the bot reads the
// opening tape: how many distinct wallets (other than the creator) bought, how much
// net SOL flowed in, how far the price ran up from creation, and whether the creator
// has sold. Only launches that pass all four filters get a buy, decided once while
// the coin is between evalMin and evalMax slots old. The buy is small and the
// position is managed hard: half is sold at the first take-profit, the rest trails
// from its peak, and a stop loss, a time limit, a stale-coin exit and a creator-sell
// exit cut losers. One entry per coin, no pyramiding, no re-entry.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only
// over insertion-ordered maps and sets fed by the batch stream, so the two graded
// executions answer every batch with the same orders.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  evalMin: number;
  /** Oldest age at which a first buy may still be decided. */
  evalMax: number;
  /** Distinct non-creator buyers seen before entry. */
  minBuyers: number;
  /** Net buy SOL (buys minus sells) seen before entry. */
  minNetSol: number;
  /** Price now over the create price, as bps, at least. */
  minRunupBps: number;
  /** Real SOL reserve window at decision time. */
  minRqSol: number;
  maxRqSol: number;
  /** Skip the coin when the creator has sold this much SOL before entry. */
  maxDevSellSol: number;
  /** SOL for the single buy of a position. */
  stakeSol: number;
  /** Smallest buy worth sending (must clear the 0.01 SOL round-trip bar). */
  minBuySol: number;
  /** Slippage allowed on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Sell half the position once it is worth this much over its cost (bps). */
  tp1Bps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit when the position is worth this much under its cost (bps). */
  stopBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit when the creator sells this much SOL while the position is held. */
  exitDevSellSol: number;
  /** Most positions open at once. */
  maxOpen: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  evalMin: 30,
  evalMax: 60,
  minBuyers: 5,
  minNetSol: 5,
  minRunupBps: 500,
  minRqSol: 0.3,
  maxRqSol: 60,
  maxDevSellSol: 1,
  stakeSol: 0.05,
  minBuySol: 0.011,
  buySlipBps: 3000,
  tp1Bps: 3000,
  trailArmBps: 5000,
  trailBps: 1500,
  stopBps: 2000,
  maxHold: 600,
  staleSlots: 200,
  exitDevSellSol: 0.1,
  maxOpen: 5,
  maxExposureSol: 1.5,
};

// Tuned on the kit's dev window with the local replay sim (mean over four failed-tx
// draws): net +0.044 SOL, 91 round trips over 91 coins, 39 wins, max drawdown 1.4%.
// The settings that mattered most: deciding at 30-60 slots old (buying earlier rides
// the launch pump down; waiting longer misses the move), 5+ distinct buyers with
// 5+ SOL net inflow, a small 0.05 SOL stake (bigger buys move the curve against the
// bot and lose), and short holds (600 slots max — winners pay fast, losers bleed).
// One caution from the same sweeps: the net leans on the best one or two coins
// (net ex-best-trip is about -0.05 SOL), so the final window is high-variance;
// the small stakes and 1.4% drawdown keep the downside bounded either way.

const LAMPORTS = 1e9;
/** Curve fees on a sale: protocol 95 bps + creator 30 bps. */
const CURVE_FEE = 0.0125;

interface Tape {
  created: number;
  creator: Pubkey;
  /** Create price as vq / vt. */
  createPrice: number;
  buyers: Set<Pubkey>;
  netSol: number;
  devSoldSol: number;
  lastPrice: number;
  lastTradeSlot: number;
  /** True once the coin left the entry window (bought, aged out, or completed). */
  decided: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  tookTp1: boolean;
  devSoldAtOpen: number;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees, in SOL. */
function sellValueSol(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const q = Number((tokens * vq) / (vt + tokens)) / LAMPORTS;
  return q * (1 - CURVE_FEE);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();

  const tapeOf = (mint: Pubkey): Tape | undefined => tapes.get(mint);

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const cap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];
      const traded = new Set<Pubkey>();

      // Fold this batch's events into the tapes.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          if (!tapes.has(e.mint)) {
            tapes.set(e.mint, {
              created: e.slot,
              creator: e.user,
              createPrice: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
              buyers: new Set(),
              netSol: 0,
              devSoldSol: 0,
              lastPrice: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
              lastTradeSlot: e.slot,
              decided: false,
            });
          }
          traded.add(e.mint);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          if (t === undefined) continue;
          const sol = Number(e.sol_amount) / LAMPORTS;
          if (e.is_buy) {
            t.netSol += sol;
            if (e.user !== t.creator) t.buyers.add(e.user);
          } else {
            t.netSol -= sol;
            if (e.user === t.creator) t.devSoldSol += sol;
          }
          t.lastPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.lastTradeSlot = e.slot;
          traded.add(e.mint);
        } else {
          const t = tapeOf(e.mint);
          if (t !== undefined) t.decided = true;
          traded.add(e.mint);
        }
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const priceOf = (mint: Pubkey): { vq: bigint; vt: bigint; rqSol: number } | undefined => {
        const mk = marks.get(mint);
        if (mk !== undefined) {
          return {
            vq: BigInt(mk.virtual_quote_reserves),
            vt: BigInt(mk.virtual_token_reserves),
            rqSol: Number(mk.real_quote_reserves) / LAMPORTS,
          };
        }
        const curve = state.curves.get(mint);
        if (curve === undefined) return undefined;
        return {
          vq: BigInt(curve.virtual_quote_reserves),
          vt: BigInt(curve.virtual_token_reserves),
          rqSol: Number(curve.real_quote_reserves) / LAMPORTS,
        };
      };

      // Exits first: manage every held position.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (t !== undefined) t.decided = true;
          }
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        const pr = priceOf(mint);
        if (pr === undefined) continue;
        const tokens = BigInt(pos.token_amount);
        const value = sellValueSol(tokens, pr.vq, pr.vt) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (cost <= 0) continue;
        if (value > h.peakValue) h.peakValue = value;
        const t = tapeOf(mint);
        let exitAll = false;
        let takeHalf = false;
        if (value < cost * (1 - p.stopBps / 10_000)) exitAll = true;
        if (!exitAll && !h.tookTp1 && value >= cost * (1 + p.tp1Bps / 10_000)) takeHalf = true;
        if (!exitAll && h.peakValue >= cost * (1 + p.trailArmBps / 10_000) && value < h.peakValue * (1 - p.trailBps / 10_000)) exitAll = true;
        if (!exitAll && now - h.opened > p.maxHold) exitAll = true;
        if (!exitAll && t !== undefined && now - t.lastTradeSlot > p.staleSlots) exitAll = true;
        if (!exitAll && t !== undefined && t.devSoldSol > h.devSoldAtOpen + p.exitDevSellSol) exitAll = true;
        if (takeHalf) {
          if (pendingByMint.has(mint) || orders.length >= cap) continue;
          h.tookTp1 = true;
          orders.push({ side: 'sell', mint, token_amount: (tokens / 2n).toString(), max_slippage_bps: 10_000 });
          continue;
        }
        if (!exitAll) continue;
        if (pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries: coins in their decision window whose opening tape passes the filters.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      const slotsLeft = p.maxOpen - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        void h;
        exposure += Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
      }
      if (slotsLeft > 0) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const t = tapeOf(mint);
          if (t === undefined || t.decided) continue;
          const age = now - t.created;
          if (age < p.evalMin) continue;
          if (age > p.evalMax) {
            t.decided = true;
            continue;
          }
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (held.has(mint) || pendingByMint.has(mint)) continue;
          const pr = priceOf(mint);
          if (pr === undefined) continue;
          if (pr.rqSol < p.minRqSol || pr.rqSol > p.maxRqSol) continue;
          if (t.buyers.size < p.minBuyers) continue;
          if (t.netSol < p.minNetSol) continue;
          if (t.devSoldSol >= p.maxDevSellSol) continue;
          if (t.createPrice <= 0 || t.lastPrice < t.createPrice * (1 + p.minRunupBps / 10_000)) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          let amount = Math.min(p.stakeSol, capSol, p.maxExposureSol - exposure);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuySol) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: p.buySlipBps,
          });
          free -= amount + tx;
          exposure += amount;
          t.decided = true;
          held.set(mint, { opened: now, peakValue: 0, tookTp1: false, devSoldAtOpen: t.devSoldSol });
          if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= p.maxOpen) break;
        }
      }
      return orders;
    },
  };
}
