// Collect today's market context (BTC price facts + recent crypto headlines) and cache it for the day.
//   node scripts/market-context.mjs            use today's cache if it exists, otherwise collect
//   node scripts/market-context.mjs --refresh  collect again (e.g. later in the day)
// Output: data/foredex/context/<YYYY-MM-DD>.json and .md (what the writer sees). draft.mjs calls the same code.

import { loadOrCollectContext } from '../src/market-store.mjs';
import { renderMarketContext } from '../src/market-context.mjs';

const { ctx, file, cached } = await loadOrCollectContext({ refresh: process.argv.includes('--refresh') });
console.error(`${cached ? 'cached' : 'collected'}: ${file}${ctx.errors.length ? ` · problems: ${ctx.errors.join('; ')}` : ''}`);
console.log(renderMarketContext(ctx));
