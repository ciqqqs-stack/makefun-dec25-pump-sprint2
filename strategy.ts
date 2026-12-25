// Pump.fun paper-sprint strategy v2: capital-first small-stake flips.
//
// Ranked by net PnL after fees, paid only above 0 SOL, with a guardrail of a
// >=0.01 SOL round trip on at least 20 coins and max drawdown <= 50%. A round
// trip costs ~2.5% in curve fees plus two tx fees, and most bonding-curve
// coins bleed after their opening burst, so this bot trades rarely, small,
// and exits mechanically. Two channels, both one decision per coin:
//
//   1. Launch flips: in a coin's first few slots, buy only quiet launches the
//      creator actually funded (dev buy in a sane band, nobody has sold yet,
//      at most one outside buyer, modest reserve), then exit within a few
//      slots on a small take-profit or a tight stop.
//   2. Strength flips: a young coin that already pulled in a large real SOL
//      reserve from many distinct buyers and still trades near its high has
//      real demand; buy a modest stake and ride it briefly behind a
//      take-profit, a tighter stop than v1, and a short time stop.
//
// Versus the earlier sprint/clean entries: smaller stakes and exposure cap,
// a hard cap on total main entries (fee/overtrading control), at most 4 main
// positions so a slot always remains for guardrail probes, buy slippage caps
// instead of accept-any-price, a 0.92 haircut under the 1%-of-reserve order
// cap to avoid rejected/failed orders, breadth and no-sell filters, and
// pacing probes (0.011 SOL) that complete the 20-coin guardrail inside the
// first ~5 hours whether the scored window runs 6h or the 24h the kit's
// resolution text describes; main entries then continue at the same small
// size until late in a long window instead of sitting idle after hour six.
// Everything is a pure function of the batch stream: no clock reads, no
// randomness, insertion-ordered maps only, so the two grading executions
// agree byte for byte.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // Launch channel.
  launchMaxAgeSlots: number;
  launchMinReserveSol: number;
  launchMaxReserveSol: number;
  launchMaxBuyers: number;
  launchMinDevBuySol: number;
  launchMaxDevBuySol: number;
  launchStakeSol: number;
  launchTakeProfit: number;
  launchStopLoss: number;
  launchMaxHoldSlots: number;
  // Strength channel.
  strengthMaxAgeSlots: number;
  strengthMinReserveSol: number;
  strengthMinBuyers: number;
  strengthMaxFromHigh: number; // price may be at most this far below its high (share)
  strengthStakeSol: number;
  strengthTakeProfit: number;
  strengthStopLoss: number;
  strengthMaxHoldSlots: number;
  // Shared risk controls.
  maxExposureSol: number;
  maxMainPositions: number;
  maxMainEntries: number;
  buySlippageBps: number;
  targetTrips: number;
  paceHours: number;
  probeSol: number;
  entryCutoffHours: number;
  probeCutoffHours: number;
}

export const DEFAULT_PARAMS: Params = {
  launchMaxAgeSlots: 3,
  launchMinReserveSol: 0.4,
  launchMaxReserveSol: 3,
  launchMaxBuyers: 1,
  launchMinDevBuySol: 0.15,
  launchMaxDevBuySol: 2.5,
  launchStakeSol: 0.025,
  launchTakeProfit: 0.12,
  launchStopLoss: 0.1,
  launchMaxHoldSlots: 5,
  strengthMaxAgeSlots: 80,
  strengthMinReserveSol: 35,
  strengthMinBuyers: 8,
  strengthMaxFromHigh: 0.07,
  strengthStakeSol: 0.25,
  strengthTakeProfit: 0.4,
  strengthStopLoss: 0.15,
  strengthMaxHoldSlots: 120,
  maxExposureSol: 1.5,
  maxMainPositions: 4,
  maxMainEntries: 64,
  buySlippageBps: 2500,
  targetTrips: 24,
  paceHours: 5,
  probeSol: 0.011,
  entryCutoffHours: 22.5,
  probeCutoffHours: 23.5,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator fallback, for value estimates only
const MIN_TRIP_LAMPORTS = 10_000_000n; // guardrail round-trip floor: 0.01 SOL
const CAP_HAIRCUT = 0.92; // stay under the harness cap net of our own fills

interface Coin {
  createdSlot: number;
  creator: string;
  devBuySol: number;
  devSold: boolean;
  anySell: boolean;
  buyers: Set<string>;
  highPrice: number;
  launchDecided: boolean;
  strengthDone: boolean;
}

interface Held {
  openedSlot: number;
  takeProfit: number;
  stopLoss: number;
  maxHoldSlots: number;
  probe: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

/** Estimated SOL received for selling `tokens` now, curve fees deducted, tx fee excluded. */
function sellValueSol(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens === 0n || vt === 0n) return 0;
  const gross = (Number(tokens) * Number(vq)) / (Number(vt) + Number(tokens));
  return (gross / LAMPORTS) * (1 - CURVE_FEE);
}

export function createBot(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const launches: Pubkey[] = []; // recent creates, oldest first
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  const boughtCoins = new Set<Pubkey>(); // filled buys at or above the guardrail floor
  const trippedCoins = new Set<Pubkey>(); // of those, coins with a filled sell since
  let startTime: number | null = null;
  let startSlot: number | null = null;
  let mainEntries = 0;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (startSlot === null) startSlot = slot;
      const devSoldNow = new Set<Pubkey>();
      for (const e of batch.events) {
        if (startTime === null && e.block_time !== null) startTime = e.block_time;
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            createdSlot: e.slot,
            creator: e.creator,
            devBuySol: 0,
            devSold: false,
            anySell: false,
            buyers: new Set(),
            highPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            launchDecided: false,
            strengthDone: false,
          });
          launches.push(e.mint);
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
          const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          if (price > c.highPrice) c.highPrice = price;
          if (e.is_buy) {
            if (e.user !== c.creator) c.buyers.add(e.user);
            if (e.user === c.creator && e.slot - c.createdSlot <= p.launchMaxAgeSlots) {
              c.devBuySol += sol;
            }
          } else {
            c.anySell = true;
            if (e.user === c.creator) {
              c.devSold = true;
              devSoldNow.add(e.mint);
            }
          }
        }
      }
      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          if (f.side === 'sell') selling.delete(f.mint);
          continue;
        }
        if (f.side === 'buy' && BigInt(f.quote_lamports) >= MIN_TRIP_LAMPORTS) boughtCoins.add(f.mint);
        if (f.side === 'sell') {
          selling.delete(f.mint);
          if (boughtCoins.has(f.mint)) trippedCoins.add(f.mint);
          held.delete(f.mint);
        }
      }

      // Elapsed window time from chain timestamps when present, else slot count.
      let elapsedHours = ((slot - startSlot) * 0.4) / 3600;
      for (const e of batch.events) {
        if (startTime !== null && e.block_time !== null) {
          elapsedHours = Math.max(0, (e.block_time - startTime) / 3600);
          break;
        }
      }

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      // Reserve one harness slot for probes: main entries may use at most
      // maxMainPositions of the committed-position budget.
      let mainSlotsFree = p.maxMainPositions - state.committedPositionCount();
      let probeSlotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const h of state.positions.values()) exposure += Number(h.cost_lamports) / LAMPORTS;
      const pendingBuy = new Set<Pubkey>();
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'buy') {
          pendingBuy.add(pend.order.mint);
          exposure += Number(BigInt(pend.order.quote_lamports)) / LAMPORTS;
        }
      }

      // ---- exits: mechanical, sells accept any price so we always get out ----
      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxOrders) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || selling.has(mint)) continue;
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: slot, takeProfit: p.launchTakeProfit, stopLoss: p.launchStopLoss, maxHoldSlots: p.launchMaxHoldSlots, probe: false };
          held.set(mint, h);
        }
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = sellValueSol(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const exit =
          h.probe ||
          value >= cost * (1 + h.takeProfit) ||
          value <= cost * (1 - h.stopLoss) ||
          slot - h.openedSlot >= h.maxHoldSlots ||
          devSoldNow.has(mint);
        if (exit) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          selling.add(mint);
          free -= tx;
        }
      }

      const tryBuy = (mint: Pubkey, stakeSol: number, exit: Omit<Held, 'openedSlot' | 'probe'>): boolean => {
        if (orders.length >= maxOrders || mainSlotsFree <= 0) return false;
        if (mainEntries >= p.maxMainEntries || exposure >= p.maxExposureSol) return false;
        if (state.positions.has(mint) || pendingBuy.has(mint) || selling.has(mint)) return false;
        const cap = BigInt(Math.floor(Number(state.maxBuyLamports(mint)) * CAP_HAIRCUT));
        const want = BigInt(Math.round(stakeSol * LAMPORTS));
        const amount = cap < want ? cap : want;
        if (amount < MIN_TRIP_LAMPORTS || free < amount + tx) return false;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        free -= amount + tx;
        exposure += Number(amount) / LAMPORTS;
        mainSlotsFree--;
        probeSlotsFree--;
        mainEntries++;
        held.set(mint, { openedSlot: slot, probe: false, ...exit });
        return true;
      };

      if (elapsedHours <= p.entryCutoffHours) {
        // ---- strength entries (rare and time-sensitive, checked first) ----
        for (const mint of launches) {
          const c = coins.get(mint);
          if (c === undefined || c.strengthDone) continue;
          const age = slot - c.createdSlot;
          if (age > p.strengthMaxAgeSlots) {
            c.strengthDone = true;
            continue;
          }
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (slot - curve.reserves_slot > 10) continue;
          const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
          if (reserve < p.strengthMinReserveSol || c.buyers.size < p.strengthMinBuyers) continue;
          c.strengthDone = true; // one decision per coin
          if (c.devSold) continue;
          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (c.highPrice > 0 && price < c.highPrice * (1 - p.strengthMaxFromHigh)) continue;
          tryBuy(mint, p.strengthStakeSol, {
            takeProfit: p.strengthTakeProfit,
            stopLoss: p.strengthStopLoss,
            maxHoldSlots: p.strengthMaxHoldSlots,
          });
        }

        // ---- launch entries ----
        for (const mint of launches) {
          const c = coins.get(mint);
          if (c === undefined || c.launchDecided) continue;
          const age = slot - c.createdSlot;
          if (age > p.launchMaxAgeSlots) {
            c.launchDecided = true;
            continue;
          }
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
          if (reserve < p.launchMinReserveSol) continue; // may still grow into range
          c.launchDecided = true; // one decision per coin, as soon as it is fundable
          if (reserve > p.launchMaxReserveSol) continue;
          if (c.devSold || c.anySell) continue;
          if (c.devBuySol < p.launchMinDevBuySol || c.devBuySol > p.launchMaxDevBuySol) continue;
          // buyers counts every outside buyer so far; within the launch age
          // window that is exactly the early-buyer count we want to cap.
          if (c.buyers.size > p.launchMaxBuyers) continue;
          tryBuy(mint, p.launchStakeSol, {
            takeProfit: p.launchTakeProfit,
            stopLoss: p.launchStopLoss,
            maxHoldSlots: p.launchMaxHoldSlots,
          });
        }
      }

      // ---- guardrail pacing probes: cheapest legal round trips, on pace ----
      const paceTarget = Math.floor(p.targetTrips * Math.min(1, elapsedHours / p.paceHours));
      const inFlight = trippedCoins.size + state.committedPositionCount();
      if (
        elapsedHours <= p.probeCutoffHours &&
        elapsedHours > 0.25 &&
        inFlight < paceTarget &&
        probeSlotsFree > 0 &&
        orders.length < maxOrders
      ) {
        let best: Pubkey | null = null;
        let bestReserve = 0;
        for (const [mint, curve] of state.curves) {
          if (curve.complete || state.positions.has(mint) || pendingBuy.has(mint) || trippedCoins.has(mint)) continue;
          if (slot - curve.reserves_slot > 25) continue;
          const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
          if (reserve >= 8 && reserve > bestReserve && state.maxBuyLamports(mint) >= BigInt(Math.round(p.probeSol * LAMPORTS))) {
            best = mint;
            bestReserve = reserve;
          }
        }
        if (best !== null) {
          const amount = BigInt(Math.round(p.probeSol * LAMPORTS));
          if (free >= amount + tx) {
            orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: 3000 });
            held.set(best, { openedSlot: slot, takeProfit: 0, stopLoss: 0, maxHoldSlots: 0, probe: true });
          }
        }
      }

      // Prune launch records too old for either channel and not held.
      while (launches.length > 0) {
        const c = coins.get(launches[0]);
        if (c !== undefined && slot - c.createdSlot <= p.strengthMaxAgeSlots) break;
        const old = launches.shift();
        if (old !== undefined && !state.positions.has(old)) coins.delete(old);
      }

      return orders;
    },
  };
}
