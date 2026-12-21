# EUR/USD Scalping Bot (fork of Gold Bot V7 — separate project)

Same V7 structural scalper (5min), re-scaled for EUR/USD. Does NOT touch the gold bot.
Defaults to SCALP mode; watcher defaults to scalp.

## Deploy on Render (new, separate web service)
- Root directory: backend   |  Build: npm install   |  Start: npm start
- Env vars (use NEW values, don't reuse the gold bot's):
  - TWELVE_DATA_API_KEY  (same key works; it symbol-maps EUR/USD. Shared key = shared credit limit)
  - ACCESS_PASSWORD / MASTER_PASSWORD / EA_SECRET  (new secrets)
  - VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY  (only if you want push alerts; can reuse)
  - DATA_DIR  (point at a persistent disk if you want settings/history to survive redeploys)
- Without a Twelve Data key it runs in DEMO mode (fake candles).

## What was re-scaled for EUR/USD
- Prices use 5 decimals everywhere (signals, tracker, backtest, dashboard).
- Spread: half-spread 0.00005 (1 pip total), BUY-limit allowance 0.0001, backtest spread 0.0001, slippage 0.00002.
- Round-number guard: 0.00015 around every 0.005 (50 pips) level.
- Lot math: 1 lot = 100,000 EUR ($10/pip). Messages show pips instead of dollars.
- Everything else (ATR multiples, FVG ranking, confirmed-structure gate, momentum filter) is ATR-based, so it scales automatically.

## EUR/USD strategy tuning (v2 of this fork) — these are reasoned defaults, NOT optimised on data
- Sessions: London 07-11 UTC + NY open/overlap 12-16 UTC. Late NY (16-21) is OFF (slow, spreads widen toward rollover). 11-12 lull skipped.
- Liquidity: Asian range + previous-day high/low ON (the classic London-sweeps-Asia setup). A sweep must clear the level by 1.5 pips.
- Quiet/volatile band: skip if 5m ATR < 3 pips (spread eats the move) or > 15 pips (news spike).
- Stops: floor 3 pips, spread gate 30%; FVG must be >= 0.25 ATR (sub-pip gaps are spread noise).
- Exits: half off at TP1 (1R), stop to breakeven, rest to TP2. Min R:R 1.2. 15 min cooldown after a stop-out.
- Every one of these can be A/B tested: run Backtest > Compare filters and look at the EUR/USD rows (no ATR band / no pools / hold to TP2 / late NY / strict killzones).
  Keep a change only if it holds up on real data; don't trust a handful of trades.
- NEWS: calendar is USD-only and its CPI list stops mid-2026. Add ECB decisions / EZ CPI / 2027 CPI via NEWS_EXTRA (ISO UTC, comma-separated).

## Settings that matter (SC_* = scalp v7)
SC_UPGRADE=1, SC_SIGNAL_THRESHOLD=65, SC_MAX_SL_ATR_MULT=2, SC_MIN_SL_ATR=0.8, SC_REQUIRE_CONFIRMED=1.

## Be honest with yourself
- Synthetic-data checks only. NOT validated on real EUR/USD. Run the in-app backtest on real 5min data, then demo.
- EUR/USD 5min ATR is ~4-6 pips, so stops are ~3.5-10 pips and a 1-pip spread is a big chunk of that.
  If the spread gate rejects almost everything, your real broker spread is probably the issue — use a raw/ECN account (0.1-0.4 pip + commission) and lower SPREAD_HALF_USD to match.
- Static news list is USD-only (no ECB). Avoid ECB/CPI/NFP/FOMC yourself.
- MT5 EA (ea/EurUsdBotEA.mq5) is converted but UNTESTED: keep AllowLiveTrading=false until demo-checked.
  It doesn't receive entryInvalidateAt (see SCALP_V7_CHANGES.md).
