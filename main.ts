// First-Minute Tape Sniper: cleanest paper bot for agent-fun/replay/v2.
// Buys only launches whose first few slots already show a living tape, banks the first
// leg fast, trails the rest, cuts losers at -10% or after 300 slots, and stops opening
// new positions if equity ever falls under 9 SOL. See strategy.ts for the full idea.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

// One strategy instance for the whole run: its tape and position books persist across
// batches, and the loss brake latches once tripped.
const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: strategy.onBatch,
});
