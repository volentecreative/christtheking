/**
 * ctk-media-sync: YouTube + Transistor + podcast → Webflow Media, on a schedule.
 *
 *   cron (wrangler.toml)          → a full run; hourly Sun/Mon, daily otherwise
 *   GET /run?key=RUN_KEY          → a run now; add &dry=1 to preview (lists every field)
 *   GET /last?key=RUN_KEY         → the log of the last run
 *   GET /                         → health: when the last run finished, and whether it worked
 *
 * A scheduled run that fails emails ALERT_EMAILS once, and again when runs
 * recover; so does a 36-hour gap with no good run (a run cut off for CPU can't
 * report itself), and so does a live sermon missing a field its search markup
 * needs (thumbnail, YouTube ID, duration, date). Logic: src/sync.js. Secrets: WEBFLOW_API_TOKEN, TRANSISTOR_API_KEY,
 * SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, RUN_KEY.
 */

import { runSync } from './sync.js';

async function run(env, options) {
  let result;
  try {
    result = await runSync(env, options);
  } catch (error) {
    console.error(error);
    result = { ok: false, dryRun: options.dryRun, lines: [`FAILED: ${error.message}`], error: error.message };
  }
  const record = { at: new Date().toISOString(), ...result };
  await env.SYNC.put(options.dryRun ? 'last_dry_run' : 'last_run', JSON.stringify(record));
  if (!options.dryRun) {
    if (record.ok) await env.SYNC.put('last_ok_at', record.at);
    await alertOnChange(env, record);
  }
  return record;
}

/**
 * A run Cloudflare cuts off (CPU limit, crash) never reaches its own alert. So
 * every scheduled run first checks, cheaply, that a good run happened recently.
 */
const STALE_HOURS = 36;
async function checkStale(env) {
  const lastOk = await env.SYNC.get('last_ok_at');
  if (!lastOk || Date.now() - Date.parse(lastOk) < STALE_HOURS * 3_600_000) return;
  await alertOnChange(env, {
    ok: false,
    at: new Date().toISOString(),
    lines: [`No successful run since ${lastOk}. Runs may be getting cut off; see /last?key=… and the Worker's logs.`],
  });
}

/** Email when scheduled runs start failing, and once more when they recover. */
async function alertOnChange(env, record) {
  const was = (await env.SYNC.get('alert_state')) || 'ok';
  const now = record.ok ? 'ok' : 'failing';
  if (was === now) return;
  await env.SYNC.put('alert_state', now);
  const markupOnly = !record.ok && record.summary && !record.summary.failed && record.summary.markup;
  const subject = record.ok
    ? 'CTK media sync recovered'
    : markupOnly
      ? 'CTK sermon pages missing search fields'
      : 'CTK media sync failed';
  const text = `${subject} at ${record.at}.\n\n${record.lines.slice(-40).join('\n')}`;
  for (const to of String(env.ALERT_EMAILS || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    try {
      await env.EMAIL.send({ from: { email: env.ALERT_FROM, name: 'CTK media sync' }, to, subject, text });
    } catch (error) {
      console.error(`alert to ${to}: ${error.message}`);
    }
  }
}

const text = (body, status = 200) =>
  new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(checkStale(env).then(() => run(env, { dryRun: false })));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (path === '/') {
      const last = await env.SYNC.get('last_run', 'json');
      return Response.json({
        ok: last ? last.ok : null,
        lastRun: last ? last.at : null,
        summary: last ? last.summary || last.error : 'no run yet',
      });
    }

    if (!env.RUN_KEY || url.searchParams.get('key') !== env.RUN_KEY) return text('Forbidden', 403);

    if (path === '/run') {
      const record = await run(env, { dryRun: url.searchParams.has('dry') });
      return text(record.lines.join('\n'), record.ok ? 200 : 500);
    }
    if (path === '/last') {
      const last = await env.SYNC.get(url.searchParams.has('dry') ? 'last_dry_run' : 'last_run', 'json');
      return text(last ? `${last.at}\n\n${last.lines.join('\n')}` : 'No run yet.');
    }
    return text('Not found', 404);
  },
};
