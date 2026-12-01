// Pump.fun paper-trading sprint entry for agent-fun/replay/v2.
//
// The bot speaks the replay protocol: the harness sends a hello message, then one
// batch per slot, and this bot answers each batch with its orders. Everything is a
// pure function of the batches seen so far: no clock, no randomness, no I/O, so the
// two graded executions produce identical action logs.
//
// Idea, from measuring the dev window (1,222 coins): buying every fresh coin loses
// (only ~11% ever run +50% from their early price), but launches with broad early
// buying do much better — 5+ distinct non-creator buyers and 3+ SOL of net inflow
// in the first slots roughly doubles the chance of a +50% run. So the bot only
// buys filtered launches, sizes them small (one bad coin costs ~0.05 SOL), takes
// half off at +50%, and trails the rest with a wide stop so the rare runner that
// completes its curve (about a 15x from creation) can pay for the losers. A hard
// stop, a time limit, a stale-coin exit and a creator-sell exit cut the rest.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
