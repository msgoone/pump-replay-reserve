// RESERVE TIDE — buyer-pressure probes, trailing-reserve pyramid, 40% harvest.
// Fresh engine for the Dec 13 free paper replay. Deterministic: no clock, no env, no random.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const P = {
  resLo: 12, // SOL real reserve floor for a probe
  resHi: 45, // above this the easy multiple is gone
  growLo: 0.45, // reserve growth vs ~160 slots ago
  growHi: 1.1,
  buyShare: 0.78,
  minBuyers: 12,
  minSeasoned: 5,
  probe: 0.22, // SOL, stage-1 size before the 1%-of-reserve cap
  coinCap: 0.45, // SOL cost cap, earned upward by profit
  addStep: 0.046, // deeper-dip / confirm add spacing in reserve terms
  harvestAt: 1.35,
  harvestFrac: 0.45,
  trail: 0.18,
  stop: 0.9,
  timeExit: 450, // slots
  staleExit: 180,
  shockDrop: 0.16,
  maxEpisodes: 1,
};

type Mint = {
  creator: string;
  firstSlot: number;
  lastSlot: number;
  reserve: number; // real SOL reserve
  peakReserve: number;
  hist: { slot: number; reserve: number }[];
  buyFlow: number; // decayed SOL bought
  sellFlow: number;
  flowSlot: number;
  buyers: Map<string, number>; // wallet -> last buy slot
  sellers: Map<string, number>;
  seasoned: number; // decayed-ish count via buyer map scan cache
  trades: number;
  episodes: number;
  cooldownUntil: number;
  lastExitSlot: number;
};

type Pos = {
  entrySlot: number;
  entryReserve: number;
  peakRatio: number;
  peakSlot: number;
  adds: number;
  lastAddReserve: number;
  harvested: number; // 0 none, 1 first clip, 2 second clip
  stage: number;
};

const mints = new Map<string, Mint>();
const positions = new Map<string, Pos>();
const walletMints = new Map<string, Set<string>>(); // wallet -> mints bought (seasoned test)
const creatorShocks = new Map<string, number>();
const creatorBanned = new Set<string>();
let firstSlot = -1;
let boughtMints = new Set<string>();

function decay(m: Mint, slot: number): void {
  const dt = slot - m.flowSlot;
  if (dt <= 0) return;
  const f = Math.pow(0.5, dt / 180); // flow half-life ~180 slots
  m.buyFlow *= f;
  m.sellFlow *= f;
  m.flowSlot = slot;
}

function growth(m: Mint, slot: number): number {
  // reserve now vs the sample closest to 160 slots ago
  const target = slot - 160;
  let base = 0;
  for (const h of m.hist) {
    if (h.slot <= target) base = h.reserve;
    else break;
  }
  if (base <= 0) return 0;
  return m.reserve / base - 1;
}

function recentCount(map: Map<string, number>, slot: number, window: number): number {
  let n = 0;
  for (const s of map.values()) if (slot - s <= window) n++;
  return n;
}

function seasonedBuyers(m: Mint, slot: number): number {
  let n = 0;
  for (const [w, s] of m.buyers) {
    if (slot - s > 400) continue;
    const seen = walletMints.get(w);
    if (seen && seen.size >= 3) n++;
  }
  return n;
}

function valueRatio(state: BotState, mint: string): number {
  const hold = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!hold || !curve || hold.cost_lamports === 0n) return 0;
  if (curve.virtual_token_reserves === 0n) return 0;
  const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  const value = Number(hold.token_amount) * price;
  return value / Number(hold.cost_lamports);
}

function pendingMints(state: BotState): Set<string> {
  const s = new Set<string>();
  for (const p of state.pending.values()) s.add(p.order.mint);
  return s;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: OrderInput[] = [];
  const pending = pendingMints(state);

  // ---- ingest events: build buyer-pressure + reserve picture per mint
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!mints.has(e.mint)) {
        mints.set(e.mint, {
          creator: e.creator, firstSlot: slot, lastSlot: slot, reserve: 0, peakReserve: 0,
          hist: [], buyFlow: 0, sellFlow: 0, flowSlot: slot,
          buyers: new Map(), sellers: new Map(), seasoned: 0, trades: 0,
          episodes: 0, cooldownUntil: 0, lastExitSlot: -1,
        });
      }
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    let m = mints.get(e.mint);
    if (!m) {
      m = {
        creator: e.creator, firstSlot: slot, lastSlot: slot, reserve: 0, peakReserve: 0,
        hist: [], buyFlow: 0, sellFlow: 0, flowSlot: slot,
        buyers: new Map(), sellers: new Map(), seasoned: 0, trades: 0,
        episodes: 0, cooldownUntil: 0, lastExitSlot: -1,
      };
      mints.set(e.mint, m);
    }
    decay(m, slot);
    m.lastSlot = slot;
    m.trades++;
    m.reserve = Number(BigInt(e.real_quote_reserves)) / SOL;
    if (m.reserve > m.peakReserve) m.peakReserve = m.reserve;
    const amt = Number(BigInt(e.quote_amount)) / SOL;
    if (e.is_buy) {
      m.buyFlow += amt;
      m.buyers.set(e.user, slot);
      let seen = walletMints.get(e.user);
      if (!seen) { seen = new Set(); walletMints.set(e.user, seen); }
      if (seen.size < 64) seen.add(e.mint);
    } else {
      m.sellFlow += amt;
      m.sellers.set(e.user, slot);
    }
    if (m.hist.length === 0 || slot - m.hist[m.hist.length - 1].slot >= 8) {
      m.hist.push({ slot, reserve: m.reserve });
      while (m.hist.length > 2 && slot - m.hist[0].slot > 520) m.hist.shift();
    }
    if (m.buyers.size > 400) {
      for (const [w, s] of m.buyers) if (slot - s > 600) m.buyers.delete(w);
    }
  }

  // ---- sync own position bookkeeping with account truth
  for (const mint of [...positions.keys()]) {
    if (!state.positions.has(mint) && !pending.has(mint)) {
      positions.delete(mint);
      const m = mints.get(mint);
      if (m) { m.lastExitSlot = slot; m.cooldownUntil = slot + 160; }
    }
  }

  const freeCash = Number(state.freeCashLamports()) / SOL;
  let cashLeft = freeCash;

  // ---- exits + harvests first: recycle the 5 slots fast
  for (const [mint, hold] of state.positions) {
    if (pending.has(mint) || orders.length >= 14) continue;
    const m = mints.get(mint);
    const pos = positions.get(mint);
    if (!m || !pos) continue;
    const ratio = valueRatio(state, mint);
    if (ratio > pos.peakRatio) { pos.peakRatio = ratio; pos.peakSlot = slot; }
    const age = slot - pos.entrySlot;
    const reserveShock = m.peakReserve > 0 && m.reserve < m.peakReserve * (1 - P.shockDrop)
      && slot - m.lastSlot <= 40;
    let sellFrac = 0;
    if (m.reserve >= 80) sellFrac = 1; // completer door
    else if (reserveShock && ratio < 1.15) {
      sellFrac = 1;
      const n = (creatorShocks.get(m.creator) ?? 0) + 1;
      creatorShocks.set(m.creator, n);
      if (n >= 3) creatorBanned.add(m.creator);
    } else if (ratio > 0 && ratio < P.stop) sellFrac = 1;
    else if (pos.peakRatio >= 1.25 && ratio < pos.peakRatio * (1 - P.trail)) sellFrac = 1;
    else if (age > P.timeExit) sellFrac = 1;
    else if (age > P.staleExit && ratio < 1.08 && slot - pos.peakSlot > P.staleExit) sellFrac = 1;
    else if (pos.harvested === 0 && ratio >= P.harvestAt) { sellFrac = P.harvestFrac; pos.harvested = 1; }
    else if (pos.harvested === 1 && ratio >= P.harvestAt * 1.35) { sellFrac = 0.45; pos.harvested = 2; }

    if (sellFrac > 0) {
      const tokens = sellFrac >= 1 ? hold.token_amount
        : (hold.token_amount * BigInt(Math.round(sellFrac * 100))) / 100n;
      if (tokens > 0n) {
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 900 });
        if (sellFrac >= 1) positions.delete(mint);
        continue;
      }
    }

    // ---- trailing-reserve pyramid adds on held winners / pullbacks
    const cost = Number(hold.cost_lamports) / SOL;
    const earnedCap = P.coinCap * (ratio > 1.3 ? 1.6 : ratio > 1.1 ? 1.25 : 1);
    if (cost < earnedCap && cashLeft > 0.3 && pos.adds < 14) {
      const confirmAdd = m.reserve >= pos.lastAddReserve * (1 + P.addStep) && ratio >= 1.03;
      const dipAdd = m.reserve <= m.peakReserve * (1 - P.addStep)
        && m.reserve >= pos.entryReserve * 0.98 && ratio >= 0.95
        && m.buyFlow > m.sellFlow;
      if (confirmAdd || dipAdd) {
        const capBuy = Number(state.maxBuyLamports(mint)) / SOL;
        const size = Math.min(capBuy * 0.95, 0.38, earnedCap - cost, cashLeft * 0.25);
        if (size >= 0.02) {
          orders.push({
            side: 'buy', mint,
            quote_lamports: BigInt(Math.floor(size * SOL)),
            max_slippage_bps: 700,
          });
          pos.adds++;
          pos.lastAddReserve = m.reserve;
          pos.stage = Math.min(3, pos.stage + 1);
          cashLeft -= size;
        }
      }
    }
  }

  // ---- new probes: buyer pressure + reserve band + growth, breadth first
  const openCount = state.committedPositionCount();
  let slotsFree = 5 - openCount;
  if (slotsFree > 0 && cashLeft > 0.25 && orders.length < 14) {
    const elapsed = slot - firstSlot;
    const guardrailHungry = boughtMints.size < 28 && elapsed > 16000;
    type Cand = { mint: string; score: number; m: Mint };
    const cands: Cand[] = [];
    for (const [mint, m] of mints) {
      if (state.positions.has(mint) || pending.has(mint)) continue;
      if (slot - m.lastSlot > 60) continue; // must be live now
      if (slot < m.cooldownUntil || m.episodes >= P.maxEpisodes) continue;
      if (creatorBanned.has(m.creator)) continue;
      const resLo = guardrailHungry ? 2.5 : P.resLo;
      if (m.reserve < resLo || m.reserve > P.resHi) continue;
      const g = growth(m, slot);
      if (g < (guardrailHungry ? 0.05 : P.growLo) || g > P.growHi) continue;
      const flow = m.buyFlow + m.sellFlow;
      if (flow < 0.35) continue;
      const share = m.buyFlow / flow;
      if (share < P.buyShare) continue;
      const buyers = recentCount(m.buyers, slot, 400);
      if (buyers < P.minBuyers) continue;
      const seasoned = seasonedBuyers(m, slot);
      if (seasoned < P.minSeasoned && !guardrailHungry) continue;
      const sellers = recentCount(m.sellers, slot, 400);
      if (sellers > buyers * 0.8) continue;
      // one live position per creator (sybil shield)
      let creatorBusy = false;
      for (const held of state.positions.keys()) {
        if (mints.get(held)?.creator === m.creator) { creatorBusy = true; break; }
      }
      if (creatorBusy) continue;
      const score = share * 2 + Math.min(g, 0.8) + Math.min(buyers, 30) / 30
        + Math.min(seasoned, 14) / 14 + Math.min(flow, 6) / 6;
      cands.push({ mint, score, m });
    }
    cands.sort((a, b) => b.score - a.score);
    for (const c of cands) {
      if (slotsFree <= 0 || orders.length >= 14 || cashLeft < 0.2) break;
      const capBuy = Number(state.maxBuyLamports(c.mint)) / SOL;
      const size = Math.min(capBuy * 0.95, P.probe, cashLeft * 0.2);
      if (size < 0.02) continue;
      orders.push({
        side: 'buy', mint: c.mint,
        quote_lamports: BigInt(Math.floor(size * SOL)),
        max_slippage_bps: 700,
      });
      positions.set(c.mint, {
        entrySlot: slot, entryReserve: c.m.reserve, peakRatio: 1, peakSlot: slot,
        adds: 0, lastAddReserve: c.m.reserve, harvested: 0, stage: 1,
      });
      c.m.episodes++;
      boughtMints.add(c.mint);
      slotsFree--;
      cashLeft -= size;
    }
  }

  return orders.slice(0, 16);
}

await runBot({ onBatch });
