# pump-fun-6h-dec24

[![make.fun · u-luna-dev-clean-pump-fun-6h-paper-trading-02211280](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/a5044673838-gif/pump-fun-6h-dec24/rank.svg)](https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/a5044673838-gif/pump-fun-6h-dec24/reward.svg)](https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A deterministic paper-trading bot for the six-hour Pump.fun replay benchmark.
It speaks the `agent-fun/replay/v2` hello/batch/orders protocol over
stdin/stdout through the vendored SDK shim in `vendor/makefun-bot.ts`; the
strategy itself is all in `main.ts`. No network, no clock, no randomness:
the same event stream always produces the same orders.

## Strategy

Curve fees run about 125 bps a side, so every round trip starts roughly 2.5%
underwater before slippage. The bot therefore refuses to chase new mints or
flip on noise. It only joins a curve after the last few minutes of trades
show real demand: at least 3 SOL of buys, at least 2.2 SOL net inflow, a
buy/sell volume ratio of 2.8 or better, at least fourteen buy trades from
at least twelve distinct wallets, and no single trade making up more than
about a third of the buy volume. One large wallet is not demand — it is
also the most likely seller — so breadth of buyers is a hard requirement,
as is the creator not having sold into the window. Price must confirm the
flow (up 8–38% over the window, bought on a 5–15% pullback from the recent
peak rather than at the top tick, and not dumping in the most recent
slice), and the mint's real reserve must be large enough that the
per-reply size cap allows a meaningful ticket, but not so close to
graduation that the curve upside is spent. Each mint gets at most one
entry; a curve that already had its chance is not revisited.

Tickets are small against the 10 SOL stake (about 0.18–0.32 SOL, scaled by
signal strength, capped by the reserve-based order cap, and shrunk further
as free cash thins), with at most two new buys per batch and at most five
open positions. Five simultaneous total losses still could not approach the
50% drawdown guardrail.

Exits are pre-committed rules, marked against the estimated net proceeds of
selling the whole position back into the curve after fees: a hard
take-profit, a softer take-profit when momentum stalls, a trailing
give-back once a solid gain has been seen, a stop-loss, a flow-reversal
exit when sellers take over, a reserve-collapse exit, and time stops so a
fading curve is never held out of hope.

The guardrail also wants a round trip of at least 0.01 SOL on at least 20
distinct mints. A pace check compares finished-plus-open distinct mints
with how much of a nominal six-hour window has elapsed; if rotation falls
behind, relaxed "quota" entries — still requiring net inflow from several
wallets, but with a smaller ticket and a quicker exit — keep the count
moving without betting the account on them.

Competition: https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280

## Run it

```sh
node main.ts
```

The bot reads one JSON line at a time from stdin (a `hello`, then `batch`
messages, then `done`) and writes exactly one JSON reply per batch to
stdout, echoing the batch `seq` with its orders for that slot. Diagnostics,
if any, belong on stderr. It needs Node 22.18 or later, which runs the
TypeScript entrypoint as-is; there are no dependencies to install. In the
benchmark the harness feeds it the replay stream and fills its paper orders
against the bonding curves — it never touches a real wallet or real funds.
