require('dotenv').config();

const path = require('path');
const express = require('express');
const cron = require('node-cron');

const store = require('./lib/store');
const { checkAllSites, isCheckAllRunning, checkOneSite, checkOnePage, checkAllForSite, discoverAndAddPages } = require('./lib/monitor');
const { isConfigured: emailConfigured } = require('./lib/mailer');

const app = express();
const PORT = Number(process.env.PORT || 3000);

// ---- Basic auth (recommended once this is deployed somewhere public) ----
function basicAuth(req, res, next) {
  const user = process.env.DASHBOARD_USER;
  const pass = process.env.DASHBOARD_PASS;
  if (!user || !pass) return next(); // auth disabled — not set

  const header = req.headers.authorization || '';
  const [scheme, encoded] = header.split(' ');
  if (scheme === 'Basic' && encoded) {
    const [reqUser, reqPass] = Buffer.from(encoded, 'base64').toString().split(':');
    if (reqUser === user && reqPass === pass) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="Uptime Watch"');
  return res.status(401).send('Authentication required.');
}

app.use(basicAuth);
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---- Live scheduler (interval is stored in the database, adjustable from the UI) ----
let scheduledTask = null;

function startScheduler(cronExpr) {
  if (scheduledTask) scheduledTask.stop();
  if (!cron.validate(cronExpr)) {
    console.error(`[scheduler] Invalid cron expression "${cronExpr}", falling back to hourly.`);
    cronExpr = '0 * * * *';
  }
  console.log(`[scheduler] Automated checks scheduled with cron "${cronExpr}"`);
  scheduledTask = cron.schedule(cronExpr, () => {
    console.log(`[scheduler] Running scheduled check at ${new Date().toISOString()}`);
    checkAllSites().catch((e) => console.error('[scheduler] check run failed', e));
  });
}

// ---- Optional history pruning ----
// Off unless RETENTION_DAYS is set (e.g. RETENTION_DAYS=180). Once a day it
// deletes checks older than that, which keeps the database small on a free
// plan. Nothing is ever deleted if the variable is missing or not a number.
function startRetentionJob() {
  const days = Number(process.env.RETENTION_DAYS);
  if (!process.env.RETENTION_DAYS || !Number.isFinite(days) || days < 7) {
    if (process.env.RETENTION_DAYS) console.warn(`[retention] Ignoring RETENTION_DAYS="${process.env.RETENTION_DAYS}" (needs a number, 7 or more).`);
    return;
  }
  console.log(`[retention] Checks older than ${days} days will be deleted daily at 03:30.`);
  cron.schedule('30 3 * * *', async () => {
    try {
      const removed = await store.pruneOldChecks(days);
      console.log(`[retention] Deleted ${removed} check(s) older than ${days} days.`);
    } catch (e) {
      console.error('[retention] prune failed', e.message);
    }
  });
}

// ---- API ----

app.get('/api/status', async (req, res) => {
  const settings = await store.getSettings();
  res.json({ emailConfigured: emailConfigured(), checkIntervalCron: settings.checkIntervalCron });
});

app.get('/api/settings', async (req, res) => {
  res.json(await store.getSettings());
});

app.put('/api/settings', async (req, res) => {
  const { checkIntervalCron, requestTimeoutMs, alertRecipients, slowThresholdMs } = req.body || {};
  const patch = {};
  if (checkIntervalCron) {
    if (!cron.validate(checkIntervalCron)) return res.status(400).json({ error: 'Invalid cron expression' });
    patch.checkIntervalCron = checkIntervalCron;
  }
  if (requestTimeoutMs) patch.requestTimeoutMs = Number(requestTimeoutMs);
  if (slowThresholdMs) patch.slowThresholdMs = Number(slowThresholdMs);
  // Recipients live in the database (editable live, no redeploy) but the
  // mailer/digest read them from ALERT_TO_EMAIL, same pattern as the cron
  // schedule and timeout below — an empty string is a valid choice (turns
  // alerts off), so check `!== undefined` rather than truthiness.
  if (alertRecipients !== undefined) patch.alertRecipients = String(alertRecipients).trim();

  const settings = await store.updateSettings(patch);
  if (patch.checkIntervalCron) {
    process.env.CHECK_INTERVAL_CRON = patch.checkIntervalCron;
    startScheduler(patch.checkIntervalCron);
  }
  if (patch.requestTimeoutMs) process.env.REQUEST_TIMEOUT_MS = String(patch.requestTimeoutMs);
  if (patch.slowThresholdMs) process.env.SLOW_THRESHOLD_MS = String(patch.slowThresholdMs);
  if (patch.alertRecipients !== undefined) process.env.ALERT_TO_EMAIL = patch.alertRecipients;
  res.json(settings);
});

app.get('/api/analytics', async (req, res) => {
  res.json(await store.getCollectiveAnalytics());
});

// Recent digest-email send attempts — timestamp, subject, recipients,
// success/failure — shown in the dashboard's "Mail log" view.
app.get('/api/mail-log', async (req, res) => {
  const { limit } = req.query;
  res.json(await store.getMailLog(limit ? Number(limit) : undefined));
});

// Download a spreadsheet snapshot of everything currently in the database —
// a manual backup, and the "Excel view" of your data if you want one.
app.get('/api/export', async (req, res) => {
  const buffer = await store.exportWorkbookBuffer();
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename="uptime-watch-backup-${new Date().toISOString().slice(0, 10)}.xlsx"`);
  res.send(buffer);
});

function normalizeUrl(url) {
  let u = url.trim();
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u;
}

function deriveNameFromUrl(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function validateAndNormalize(url) {
  const normalized = normalizeUrl(url);
  // eslint-disable-next-line no-new
  new URL(normalized); // throws if still invalid
  return normalized;
}

// ---- Sites ----

app.get('/api/sites', async (req, res) => {
  res.json(await store.listSites());
});

app.get('/api/sites/:id', async (req, res) => {
  const site = await store.getSite(req.params.id);
  if (!site) return res.status(404).json({ error: 'site not found' });
  res.json(site);
});

app.post('/api/sites', async (req, res) => {
  const { name, url } = req.body || {};
  if (!url) return res.status(400).json({ error: 'url is required' });
  let normalizedUrl;
  try {
    normalizedUrl = validateAndNormalize(url);
  } catch {
    return res.status(400).json({ error: 'That does not look like a valid URL' });
  }
  const site = await store.addSite(name || deriveNameFromUrl(normalizedUrl), normalizedUrl);
  try {
    await checkOneSite(site);
  } catch (e) {
    console.error('[api] initial check failed', e);
  }
  res.status(201).json(await store.getSite(site.id));

  // Scan the new site for pages in the background — doesn't block the
  // response, since a full scan can take several seconds. Its pages show up
  // in the site's card/detail view a little after it's added.
  discoverAndAddPages(site).catch((e) => console.error('[api] page discovery failed for', site.url, e.message));
});

app.post('/api/sites/bulk', async (req, res) => {
  const { entries } = req.body || {};
  if (!Array.isArray(entries) || !entries.length) {
    return res.status(400).json({ error: 'entries must be a non-empty array of { name?, url }' });
  }
  const normalized = [];
  const invalid = [];
  for (const e of entries) {
    if (!e || !e.url) { invalid.push(e); continue; }
    try {
      const url = validateAndNormalize(e.url);
      normalized.push({ name: (e.name && e.name.trim()) || deriveNameFromUrl(url), url });
    } catch {
      invalid.push(e);
    }
  }

  const { created, skipped } = await store.addSitesBulk(normalized);
  for (const site of created) {
    try {
      await checkOneSite(site);
    } catch (e) {
      console.error('[api] bulk initial check failed for', site.url, e);
    }
  }

  res.status(201).json({
    createdCount: created.length,
    skippedCount: skipped.length,
    invalidCount: invalid.length,
    sites: await store.listSites(),
  });

  // Same as the single-add route: scan each newly added site for pages in
  // the background so the bulk-add response doesn't wait on it.
  for (const site of created) {
    discoverAndAddPages(site).catch((e) => console.error('[api] page discovery failed for', site.url, e.message));
  }
});

app.delete('/api/sites/:id', async (req, res) => {
  const ok = await store.removeSite(req.params.id);
  if (!ok) return res.status(404).json({ error: 'site not found' });
  res.status(204).end();
});

app.get('/api/sites/:id/history', async (req, res) => {
  const site = await store.getSite(req.params.id);
  if (!site) return res.status(404).json({ error: 'site not found' });
  const { from, to, limit } = req.query;
  res.json(await store.getHistory(req.params.id, { from, to, limit: limit ? Number(limit) : undefined }));
});

// Combined analytics for the site-detail dashboard: the site's root URL PLUS
// every page tracked under it, so the range stats / chart / daily summary
// reflect the whole site. (A single page's own detail view uses the
// page-scoped analytics endpoint further down instead.)
app.get('/api/sites/:id/analytics', async (req, res) => {
  const site = await store.getSite(req.params.id);
  if (!site) return res.status(404).json({ error: 'site not found' });
  const { from, to } = req.query;
  const analytics = await store.getSiteCombinedAnalytics(req.params.id, { from, to });
  res.json({ site, ...analytics });
});

app.post('/api/sites/:id/check', async (req, res) => {
  const site = await store.getSite(req.params.id);
  if (!site) return res.status(404).json({ error: 'site not found' });
  const result = await checkOneSite(site);
  res.json({ site: await store.getSite(site.id), result });
});

// Check the site's root URL AND every page under it in one go — this is what
// the site-detail dashboard's "Check now" button calls.
app.post('/api/sites/:id/check-all', async (req, res) => {
  const site = await store.getSite(req.params.id);
  if (!site) return res.status(404).json({ error: 'site not found' });
  const results = await checkAllForSite(site);
  res.json({
    checked: results.length,
    site: await store.getSite(site.id),
    pages: await store.listPages(site.id),
  });
});

// "Mark as Fixed" for a site's root URL, called from the in-app button (JS
// fetch — expects JSON back).
app.post('/api/sites/:id/acknowledge', async (req, res) => {
  const ok = await store.acknowledgeSite(req.params.id);
  if (!ok) return res.status(404).json({ error: 'site not found' });
  res.json(await store.getSite(req.params.id));
});

// Same action, but as a plain GET that redirects into the tool afterward —
// this is what the "Mark as Fixed" link in the digest email points at, since
// an email client can only ever follow a link (GET), never fire our JSON
// POST route or attach anything to the request.
app.get('/api/sites/:id/ack', async (req, res) => {
  await store.acknowledgeSite(req.params.id);
  res.redirect(`/site.html?id=${req.params.id}`);
});

// Hidden feature: back-fill a downtime window the monitor missed. There is no
// visible UI for it — the site page opens a modal via a keyboard shortcut —
// and the rows it creates look identical to automatic checks.
app.post('/api/sites/:id/downtime', async (req, res) => {
  try {
    const { pageId, start, end, note } = req.body || {};
    const result = await store.addManualDowntime(req.params.id, pageId || null, start, end, note);
    res.json(result);
  } catch (err) {
    if (err instanceof store.ManualDowntimeError) return res.status(400).json({ error: err.message });
    console.error('manual downtime failed:', err);
    res.status(500).json({ error: 'Could not save the downtime.' });
  }
});

// Re-scans the site for pages (sitemap first, homepage-link crawl as a
// fallback) and adds any newly found ones — pages already tracked are left
// untouched (never duplicated or removed). Runs synchronously since it's an
// explicit user action; a scan can take up to ~20 seconds on a slow site.
app.post('/api/sites/:id/scan-pages', async (req, res) => {
  const site = await store.getSite(req.params.id);
  if (!site) return res.status(404).json({ error: 'site not found' });
  const result = await discoverAndAddPages(site);
  res.json({ ...result, pages: await store.listPages(site.id) });
});

// ---- Pages (URLs nested under a site) ----

app.get('/api/sites/:id/pages', async (req, res) => {
  const site = await store.getSite(req.params.id);
  if (!site) return res.status(404).json({ error: 'site not found' });
  res.json(await store.listPages(req.params.id));
});

app.get('/api/sites/:id/pages/:pageId', async (req, res) => {
  const page = await store.getPage(req.params.id, req.params.pageId);
  if (!page) return res.status(404).json({ error: 'page not found' });
  res.json(page);
});

app.post('/api/sites/:id/pages', async (req, res) => {
  const site = await store.getSite(req.params.id);
  if (!site) return res.status(404).json({ error: 'site not found' });
  const { name, url } = req.body || {};
  if (!url) return res.status(400).json({ error: 'url is required' });
  let normalizedUrl;
  try {
    normalizedUrl = validateAndNormalize(url);
  } catch {
    return res.status(400).json({ error: 'That does not look like a valid URL' });
  }
  const page = await store.addPage(site.id, name || deriveNameFromUrl(normalizedUrl), normalizedUrl);
  try {
    await checkOnePage(site, page);
  } catch (e) {
    console.error('[api] initial page check failed', e);
  }
  res.status(201).json(await store.getPage(site.id, page.id));
});

app.post('/api/sites/:id/pages/bulk', async (req, res) => {
  const site = await store.getSite(req.params.id);
  if (!site) return res.status(404).json({ error: 'site not found' });
  const { entries } = req.body || {};
  if (!Array.isArray(entries) || !entries.length) {
    return res.status(400).json({ error: 'entries must be a non-empty array of { name?, url }' });
  }
  const normalized = [];
  const invalid = [];
  for (const e of entries) {
    if (!e || !e.url) { invalid.push(e); continue; }
    try {
      const url = validateAndNormalize(e.url);
      normalized.push({ name: (e.name && e.name.trim()) || deriveNameFromUrl(url), url });
    } catch {
      invalid.push(e);
    }
  }

  const { created, skipped } = await store.addPagesBulk(site.id, normalized);
  for (const page of created) {
    try {
      await checkOnePage(site, page);
    } catch (e) {
      console.error('[api] bulk initial page check failed for', page.url, e);
    }
  }

  res.status(201).json({
    createdCount: created.length,
    skippedCount: skipped.length,
    invalidCount: invalid.length,
    pages: await store.listPages(site.id),
  });
});

app.delete('/api/sites/:id/pages/:pageId', async (req, res) => {
  const ok = await store.removePage(req.params.id, req.params.pageId);
  if (!ok) return res.status(404).json({ error: 'page not found' });
  res.status(204).end();
});

// "Mark as Fixed" for a single page — same two flavors as the site-level
// route above (JSON for the in-app button, GET-redirect for the email link).
app.post('/api/sites/:id/pages/:pageId/acknowledge', async (req, res) => {
  const ok = await store.acknowledgePage(req.params.id, req.params.pageId);
  if (!ok) return res.status(404).json({ error: 'page not found' });
  res.json(await store.getPage(req.params.id, req.params.pageId));
});

app.get('/api/sites/:id/pages/:pageId/ack', async (req, res) => {
  await store.acknowledgePage(req.params.id, req.params.pageId);
  res.redirect(`/site.html?id=${req.params.id}&page=${req.params.pageId}`);
});

app.get('/api/sites/:id/pages/:pageId/analytics', async (req, res) => {
  const page = await store.getPage(req.params.id, req.params.pageId);
  if (!page) return res.status(404).json({ error: 'page not found' });
  const { from, to } = req.query;
  const analytics = await store.getPageAnalytics(req.params.id, req.params.pageId, { from, to });
  res.json({ site: await store.getSite(req.params.id), page, ...analytics });
});

app.post('/api/sites/:id/pages/:pageId/check', async (req, res) => {
  const site = await store.getSite(req.params.id);
  const page = await store.getPage(req.params.id, req.params.pageId);
  if (!site || !page) return res.status(404).json({ error: 'not found' });
  const result = await checkOnePage(site, page);
  res.json({ page: await store.getPage(site.id, page.id), result });
});

// ---- Check everything now (also what an external scheduler pings) ----

// By default this answers right away and does the work in the background:
// external pingers (cron-job.org etc.) give up after ~30 seconds, and a full
// run over many sites/pages takes longer than that — repeated "failures" get
// the ping job auto-disabled, after which nothing wakes a sleeping free-tier
// instance. The dashboard's own "Check all" button passes ?wait=1 so it still
// gets the finished results back.
app.post('/api/check-all', async (req, res) => {
  const wait = req.query.wait === '1' || req.query.wait === 'true';
  if (!wait) {
    const alreadyRunning = isCheckAllRunning();
    checkAllSites().catch((e) => console.error('[check-all] background run failed', e));
    return res.status(202).json({ started: !alreadyRunning, alreadyRunning });
  }
  const results = await checkAllSites();
  res.json({ checked: results.length, sites: await store.listSites() });
});

// ---- Boot ----
(async () => {
  const settings = await store.getSettings();
  if (!process.env.REQUEST_TIMEOUT_MS && settings.requestTimeoutMs) {
    process.env.REQUEST_TIMEOUT_MS = String(settings.requestTimeoutMs);
  }
  if (!process.env.SLOW_THRESHOLD_MS && settings.slowThresholdMs) {
    process.env.SLOW_THRESHOLD_MS = String(settings.slowThresholdMs);
  }
  // The database is the source of truth for recipients once the app has run
  // once — this only seeds ALERT_TO_EMAIL from it on the very first boot
  // after a redeploy, before anyone has touched the Settings panel.
  if (settings.alertRecipients) process.env.ALERT_TO_EMAIL = settings.alertRecipients;
  startScheduler(settings.checkIntervalCron);
  startRetentionJob();
  checkAllSites().catch((e) => console.error('[startup] initial check run failed', e));

  app.listen(PORT, () => {
    console.log(`\nUptime Watch running at http://localhost:${PORT}`);
    console.log('[store] Backed by Postgres (DATABASE_URL)');
    console.log(emailConfigured() ? '[mailer] SMTP is configured — alerts will be emailed.' : '[mailer] SMTP not configured — set SMTP_* vars in .env to enable email alerts.');
  });
})();
