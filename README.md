# solana-1h-bar-paper-bot

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/matthias221x-spec/solana-1h-bar-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/matthias221x-spec/solana-1h-bar-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)

A Solana 1h-bar paper-trading bot. Each asset earns its own target weight from an EMA-trend / RSI-dip / breakout hybrid signal, sized down as hourly volatility rises, with a loss stop, trend-break and overbought exits, and a one-time trim into large gains. Rebalances use a wide no-trade band to keep fees low.

## Run

Run with Node 22: `node main.ts` speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout (one JSON reply per batch). No dependencies and no network.
