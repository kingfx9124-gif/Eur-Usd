# Scalp v7 (Phase 1) — what changed
Scalp-only. The ICT 15min path is kept separate from SC_* overrides. A local synthetic comparison was performed during review; it is not a real-market validation.
Rollback: set SC_UPGRADE = 0 in active settings to disable the V7 scalp overrides.

1. Separate settings: new SC_* keys, applied only in engineFactory's scalp branch.
2. Confirmed structure is a HARD gate: reversal needs sweep + CHoCH; continuation needs confirmed resume.
3. Displacement: CHoCH candle body >= SC_MSS_DISPLACEMENT_ATR; FVG middle candle body >= SC_FVG_DISP_ATR.
4. FVG ranking: size, displacement, freshness (mitigation depth), proximity, recency; gaps filled past 50% rejected.
5. Momentum: EMA9/21 alignment + slope + RSI as score support; rejects exhausted RSI, overstretched price, extended candle, momentum-vs-structure conflict.
6. Stops: scalp max 2 ATR, min 0.8 ATR (ICT keeps 3 / 0.5).
7. Entry: limit lifetime 2 candles, max wait 0.8 ATR, entryInvalidateAt (FVG far edge) added to the setup. The value is retained in signal history and used by the server-side outcome tracker/backtester for pre-fill gap invalidation. The MT5 EA does not yet consume this field; see SCALP_V7_NIGHT_SETUP.md.
Also on for scalp: premium/discount (soft score), news blackout.
Not done yet: new 100-point score, session learning, daily loss lock, sizing, partial/trailing changes (Phases 2-4).
