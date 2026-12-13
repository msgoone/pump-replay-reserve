# RESERVE TIDE — buyer-pressure probes, trailing-reserve pyramid, 45% harvest

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=badge&utm_medium=readme)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/msgoone/pump-replay-reserve/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=badge&utm_medium=readme)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/msgoone/pump-replay-reserve/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=badge&utm_medium=readme)

Deterministic paper-trading bot for the make.fun Pump.fun 6h free paper replay
(`pumpfun-forward-6h`, ranked by net PnL, 10 SOL paper capital, 5 open positions max).

## How it trades

- **Buyer-pressure radar:** every mint is scored live on decayed buy/sell flow,
  unique recent buyers, and seasoned buyers (wallets already seen buying 3+ other mints).
- **Reserve-band probes:** stage-1 entries only inside a 12–45 SOL real-reserve band
  with 45–110% reserve growth over ~160 slots, at least 78% buy share, 12 recent
  buyers and 5 seasoned buyers — one episode per mint, small probes, fast slot recycling.
- **Trailing-reserve pyramid:** adds fire on +4.6% reserve confirmation or on a
  4.6% pullback that holds above entry with buy flow still leading; the per-coin
  cost cap is earned upward by profit (1.25x / 1.6x), never granted up front.
- **Harvest, don't hope:** 45% clipped at 1.35x, another 45% of the remainder at
  ~1.8x, the rest rides an 18% trailing exit.
- **Shock shield:** a 16% reserve collapse exits immediately and counts against
  the creator; three shocks ban the creator, and only one live position per
  creator is allowed. Hard stop 0.90x, stale/time exits recycle dead slots,
  full exit at the 80 SOL completer door.

No clock, no environment, no randomness — the same window always produces the
same action log. Entry code in `main.ts`; `vendor/makefun-bot.ts` is the
unmodified house SDK shim.
