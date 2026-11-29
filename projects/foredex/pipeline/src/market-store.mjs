// Cache of the daily market context under data/foredex/context/ (one file per local date).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectMarketContext, renderMarketContext, localDate } from './market-context.mjs';

const ROOT = process.env.AGENTWS_ROOT || fileURLToPath(new URL('../../../../', import.meta.url));
const DATA = process.env.AGENTWS_DATA_DIR || path.join(ROOT, 'data');
export const CONTEXT_DIR = path.join(DATA, 'foredex', 'context');
const CONFIG = fileURLToPath(new URL('../market.json', import.meta.url));

export async function loadOrCollectContext({ refresh = false, now = new Date() } = {}) {
  const file = path.join(CONTEXT_DIR, `${localDate(now)}.json`);
  if (!refresh && fs.existsSync(file)) return { ctx: JSON.parse(fs.readFileSync(file, 'utf8')), file, cached: true };
  const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  const ctx = await collectMarketContext(cfg, { now });
  fs.mkdirSync(CONTEXT_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(ctx, null, 2), 'utf8');
  fs.writeFileSync(file.replace(/\.json$/, '.md'), renderMarketContext(ctx) + '\n', 'utf8');
  return { ctx, file, cached: false };
}
