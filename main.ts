// Entry point for the Pump.fun 6H Paper Sprint bot (agent-fun/replay/v2).
// The grader runs `node /bot/main.ts`: hello arrives first, then one batch per slot,
// and each batch is answered with the orders decided on that slot. The strategy lives
// in strategy.ts; vendor/makefun-bot.ts is the kit SDK shim, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
