// First-Minute Tape Sniper — cleanest paper bot for agent-fun/replay/v2.
//
// Idea: on pump.fun the money in a launch is made in its first minute. The burst is too fast
// to chase (a coin crosses 2x within ~1-7s of creation, peaks ~71s in), so this bot buys at
// launch, but only launches that already show a living tape in their first few slots: at least
// two trades and one distinct non-creator buyer, at most two distinct buyers (a launch bundled
// by many wallets in its first slots is the creator's cluster waiting to dump), a small creator
// buy (<= 1 SOL) and no creator sell. It then banks the first leg fast (sell half at +30%) and
// lets the rest ride a trailing stop, so one runner pays for many small losers. Losers are cut
// at -10% or after 300 slots (~2 min). A hard loss brake stops new entries if equity ever
// falls under 9 SOL: this competition is ranked by hourly Sharpe, and a smooth near-zero
// line beats a wild one.
//
// Everything here is a pure function of the batches the harness sends: no clock, no
// randomness, no I/O, so the two graded executions produce byte-identical action logs.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Lamports staked on each launch. */
  stakeLamports: bigint;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: bigint;
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAgeSlots: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAgeSlots: number;
  /** Trades that must have hit the coin before entry. */
  minTrades: number;
  /** Distinct non-creator buyers before entry: at least / at most. */
  minBuyers: number;
  maxBuyers: number;
  /** Creator's own buys before entry: at most this many lamports. */
  maxCreatorBuyLamports: bigint;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSolLamports: bigint;
  maxRealSolLamports: bigint;
  /** First take-profit: sell this share of the position once it is worth this much over cost. */
  takeProfitBps: number;
  takeProfitShareBps: number;
  /** After the first take-profit, exit if value falls this far under its peak (bps). */
  trailBps: number;
  /** After the first take-profit, never let value fall under cost plus this (bps). */
  floorAfterTpBps: number;
  /** Exit when the position is worth this much under its cost (bps). */
  stopLossBps: number;
  /** Exit after holding this many slots regardless. */
  maxHoldSlots: number;
  /** Exit when the creator sells while held. */
  exitOnCreatorSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** After an exit, ignore the coin for this many slots. */
  cooldownSlots: number;
  /** Stop opening new positions once equity falls under this (lamports). */
  lossBrakeLamports: bigint;
  /** Slippage tolerance on buys and on sells (bps). */
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Most new entries per reply. */
  maxEntriesPerBatch: number;
}

// Chosen on the kit dev window (24h, 1222 launches) by sweeping the entry filters first and
// the exits second, then keeping the middle of the surviving region rather than the single
// best point: -0.13 SOL over 24h at 1.6% max drawdown, 115 round trips on 115 coins.
// Tighter entry filters scored better but left too few trips for the 20-trip guardrail in
// a 6h final window; wider exits scored worse (losers bled longer than winners ran).
export const DEFAULT_PARAMS: Params = {
  stakeLamports: 50_000_000n,
  minBuyLamports: 5_000_000n,
  minAgeSlots: 0,
  maxAgeSlots: 10,
  minTrades: 2,
  minBuyers: 1,
  maxBuyers: 2,
  maxCreatorBuyLamports: 1_000_000_000n,
  minRealSolLamports: 1_000_000_000n,
  maxRealSolLamports: 30_000_000_000n,
  takeProfitBps: 3000,
  takeProfitShareBps: 5000,
  trailBps: 1500,
  floorAfterTpBps: 500,
  stopLossBps: 1000,
  maxHoldSlots: 300,
  exitOnCreatorSell: true,
  staleSlots: 300,
  cooldownSlots: 300,
  lossBrakeLamports: 9_000_000_000n,
  buySlippageBps: 10_000,
  sellSlippageBps: 3000,
  maxEntriesPerBatch: 2,
};

const BPS = 10_000n;

interface Tape {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  trades: number;
  buyers: Set<Pubkey>;
  creatorBuy: bigint;
  creatorSold: boolean;
  /** Fee bps seen on the coin's last trade (0 when none seen yet). */
  lastFeeBps: bigint;
  lastCreatorFeeBps: bigint;
  /** Slot of the coin's last trade. */
  lastTradeSlot: number;
  /** Decided for good: entered once, or rejected after its entry window closed. */
  decided: boolean;
  /** Slot until which the coin is ignored after an exit. */
  coolUntil: number;
}

interface Held {
  mint: Pubkey;
  entrySlot: number;
  /** Liquidation value at entry (lamports), for the trailing stop's peak. */
  peakValue: bigint;
  tookProfit: boolean;
  /** A sell is in flight: do not send another. */
  exiting: boolean;
}

/**
 * What selling `tokens` would pay, curve fees deducted, against the reserves the harness
 * holds for the mint. Mirrors the replay's own quote: virtual reserves set the price, the
 * protocol + creator fee bps of the coin's last trade (fallbacks 95 / 30) come off the top.
 */
function liquidationValue(state: BotState, tape: Tape | undefined, tokens: bigint): bigint {
  if (tokens <= 0n) return 0n;
  const mint = tape?.mint;
  if (mint === undefined) return 0n;
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return 0n;
  const vq = curve.virtual_quote_reserves;
  const vt = curve.virtual_token_reserves;
  const rq = curve.real_quote_reserves;
  if (vt + tokens === 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  const protocolBps = tape !== undefined && tape.lastFeeBps > 0n ? tape.lastFeeBps : 95n;
  const creatorBps = tape !== undefined && tape.lastCreatorFeeBps > 0n ? tape.lastCreatorFeeBps : 30n;
  const fee = (q * protocolBps + BPS - 1n) / BPS + ((q * creatorBps + BPS - 1n) / BPS);
  return q > fee ? q - fee : 0n;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  let brakeTripped = false;

  const tapeFor = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        mint,
        createSlot: -1,
        creator: '',
        trades: 0,
        buyers: new Set(),
        creatorBuy: 0n,
        creatorSold: false,
        lastFeeBps: 0n,
        lastCreatorFeeBps: 0n,
        lastTradeSlot: -1,
        decided: false,
        coolUntil: -1,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const tx = state.txFeeLamports();
      const orders: OrderInput[] = [];
      const touched: Pubkey[] = [];

      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeFor(e.mint);
          t.createSlot = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeFor(e.mint);
          t.trades += 1;
          t.lastTradeSlot = slot;
          t.lastFeeBps = BigInt(e.fee_basis_points);
          t.lastCreatorFeeBps = BigInt(e.creator_fee_basis_points);
          if (e.user === t.creator) {
            if (e.is_buy) t.creatorBuy += BigInt(e.sol_amount);
            else t.creatorSold = true;
          } else if (e.is_buy) {
            t.buyers.add(e.user);
          }
          if (touched[touched.length - 1] !== e.mint && !touched.includes(e.mint)) touched.push(e.mint);
        } else if (e.event === 'CompleteEvent') {
          const h = held.get(e.mint);
          if (h !== undefined) held.delete(e.mint);
        }
      }

      // A position whose sell resolved (or failed) may need another exit attempt.
      for (const f of batch.fills) {
        const h = held.get(f.mint);
        if (h === undefined) continue;
        if (f.side === 'sell') {
          h.exiting = false;
          if (!state.positions.has(f.mint)) {
            held.delete(f.mint);
            const t = tapes.get(f.mint);
            if (t !== undefined) t.coolUntil = slot + p.cooldownSlots;
          }
        } else if (f.status !== 'filled' && !state.positions.has(f.mint)) {
          let stillPending = false;
          for (const o of state.pending.values()) if (o.order.mint === f.mint) stillPending = true;
          if (!stillPending) {
            held.delete(f.mint);
            const t = tapes.get(f.mint);
            if (t !== undefined) {
              t.decided = false;
              t.coolUntil = slot + p.cooldownSlots;
            }
          }
        }
      }

      // 1. Exits on held positions, in mint order (deterministic).
      const heldMints = [...held.keys()].sort();
      for (const mint of heldMints) {
        const h = held.get(mint);
        const pos = state.positions.get(mint);
        if (h === undefined || pos === undefined || h.exiting) continue;
        const t = tapes.get(mint);
        const tokens = BigInt(pos.token_amount);
        const cost = BigInt(pos.cost_lamports);
        if (tokens <= 0n || cost <= 0n) continue;
        const value = liquidationValue(state, t, tokens);
        if (value > h.peakValue) h.peakValue = value;
        const age = slot - h.entrySlot;
        let sellTokens: bigint | null = null;
        let reason = '';
        if (!h.tookProfit && value >= (cost * (BPS + BigInt(p.takeProfitBps))) / BPS) {
          sellTokens = (tokens * BigInt(p.takeProfitShareBps)) / BPS;
          reason = 'take-profit';
        } else if (h.tookProfit) {
          const trailFloor = (h.peakValue * (BPS - BigInt(p.trailBps))) / BPS;
          const costFloor = (cost * (BPS + BigInt(p.floorAfterTpBps))) / BPS;
          const floor = trailFloor > costFloor ? trailFloor : costFloor;
          if (value <= floor) {
            sellTokens = tokens;
            reason = 'trailing-stop';
          }
        }
        if (sellTokens === null && value <= (cost * (BPS - BigInt(p.stopLossBps))) / BPS) {
          sellTokens = tokens;
          reason = 'stop-loss';
        }
        if (sellTokens === null && age >= p.maxHoldSlots) {
          sellTokens = tokens;
          reason = 'time-stop';
        }
        if (sellTokens === null && p.exitOnCreatorSell && t !== undefined && t.creatorSold) {
          sellTokens = tokens;
          reason = 'creator-sold';
        }
        if (sellTokens === null && t !== undefined && t.lastTradeSlot >= 0 && slot - t.lastTradeSlot >= p.staleSlots) {
          sellTokens = tokens;
          reason = 'stale';
        }
        if (sellTokens !== null && sellTokens > 0n) {
          if (reason === 'take-profit') h.tookProfit = true;
          h.exiting = true;
          orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: p.sellSlippageBps });
        }
      }

      // 2. Loss brake: equity is cash plus what every held position would liquidate for.
      if (!brakeTripped) {
        let equity = state.cash;
        for (const [mint, pos] of state.positions) {
          equity += liquidationValue(state, tapes.get(mint), BigInt(pos.token_amount));
        }
        if (equity < p.lossBrakeLamports) brakeTripped = true;
      }

      // 3. New entries on coins whose tape just qualified, in event order.
      if (!brakeTripped && orders.length < state.hello.caps.max_orders_per_batch) {
        let free = state.freeCashLamports();
        let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
        let entries = 0;
        for (const mint of touched) {
          if (entries >= p.maxEntriesPerBatch || slots <= 0) break;
          const t = tapes.get(mint);
          if (t === undefined || t.decided || t.createSlot < 0) continue;
          const age = slot - t.createSlot;
          if (age < p.minAgeSlots || age > p.maxAgeSlots) {
            if (age > p.maxAgeSlots) t.decided = true;
            continue;
          }
          if (slot < t.coolUntil) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) {
            t.decided = true;
            continue;
          }
          if (t.trades < p.minTrades) continue;
          if (t.buyers.size < p.minBuyers || t.buyers.size > p.maxBuyers) continue;
          if (t.creatorBuy > p.maxCreatorBuyLamports) continue;
          if (t.creatorSold) continue;
          const realSol = curve.real_quote_reserves;
          if (realSol < p.minRealSolLamports || realSol > p.maxRealSolLamports) continue;
          let amount = p.stakeLamports;
          const cap = (state.maxBuyLamports(mint) * 97n) / 100n;
          if (amount > cap) amount = cap;
          if (amount < p.minBuyLamports) continue;
          if (free < amount + tx) continue;
          t.decided = true;
          held.set(mint, { mint, entrySlot: slot, peakValue: 0n, tookProfit: false, exiting: false });
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
          free -= amount + tx;
          slots -= 1;
          entries += 1;
        }
      }

      return orders;
    },
  };
}
