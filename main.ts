// Entry point for the Pump.fun 6H Paper Sprint (Dec 25): a deterministic,
// capital-first flip bot with tight stops and guardrail pacing probes
// (see strategy.ts). Run by the grader as `node /bot/main.ts`; the SDK shim
// is vendored in vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createBot } from './strategy.ts';

await runBot(createBot());
