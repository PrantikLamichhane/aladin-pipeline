const express = require('express');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const path = require('path');
const db = require('../db/schema');
const { requireOperatorClientAccess } = require('../middleware/auth');
const cronScheduler = require('../services/cronScheduler');

const router = express.Router({ mergeParams: true });

// GET /api/clients/:clientId/crons
router.get('/', requireOperatorClientAccess, (req, res) => {
  const crons = db.prepare('SELECT * FROM cron_jobs WHERE client_id = ? ORDER BY name ASC').all(req.params.clientId);
  res.json(crons);
});

// POST /api/clients/:clientId/crons
router.post('/', requireOperatorClientAccess, (req, res) => {
  const { name, cron_expr, timezone, agent_id, payload, enabled } = req.body;
  if (!name || !cron_expr) return res.status(400).json({ error: 'name and cron_expr required' });

  const id = uuidv4();
  db.prepare(`
    INSERT INTO cron_jobs (id, client_id, agent_id, name, cron_expr, timezone, enabled, payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, req.params.clientId, agent_id || null, name, cron_expr, timezone || 'UTC', enabled !== false ? 1 : 0, JSON.stringify(payload || {}));

  const job = db.prepare('SELECT * FROM cron_jobs WHERE id = ?').get(id);

  if (job.enabled) {
    cronScheduler.schedule(job);
  }

  res.status(201).json(job);
});

// PUT /api/clients/:clientId/crons/:cronId
router.put('/:cronId', requireOperatorClientAccess, (req, res) => {
  const { name, cron_expr, timezone, agent_id, payload, enabled } = req.body;
  const existing = db.prepare('SELECT * FROM cron_jobs WHERE id = ? AND client_id = ?').get(req.params.cronId, req.params.clientId);
  if (!existing) return res.status(404).json({ error: 'Cron job not found' });

  try {
    db.prepare(`
      UPDATE cron_jobs SET
        name = COALESCE(?, name),
        cron_expr = COALESCE(?, cron_expr),
        timezone = COALESCE(?, timezone),
        agent_id = COALESCE(?, agent_id),
        payload = COALESCE(?, payload),
        enabled = COALESCE(?, enabled)
      WHERE id = ?
    `).run(
      name ?? null,
      cron_expr ?? null,
      timezone ?? null,
      agent_id ?? null,
      payload != null ? JSON.stringify(payload) : null,
      enabled !== undefined ? (enabled ? 1 : 0) : null,
      req.params.cronId
    );

    const updated = db.prepare('SELECT * FROM cron_jobs WHERE id = ?').get(req.params.cronId);

    cronScheduler.unschedule(req.params.cronId);
    if (updated.enabled) cronScheduler.schedule(updated);

    res.json(updated);
  } catch (err) {
    console.error('[Crons] Update failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/clients/:clientId/crons/:cronId
router.delete('/:cronId', requireOperatorClientAccess, (req, res) => {
  cronScheduler.unschedule(req.params.cronId);
  const result = db.prepare('DELETE FROM cron_jobs WHERE id = ? AND client_id = ?').run(req.params.cronId, req.params.clientId);
  if (result.changes === 0) return res.status(404).json({ error: 'Cron job not found' });
  res.json({ success: true });
});

// POST /api/clients/:clientId/crons/run-lead-gen
// Manually trigger one pipeline run for testing. Responds immediately — result appears in Linda's chat.
// Body: { maxResults?: number, city?: string, state?: string }
//   maxResults — how many businesses to scrape (default 10, max 200). Use 1–10 for quick smoke tests.
//   city/state — run a specific city directly (bypasses queue). Omit to use next queued city.
router.post('/run-lead-gen', requireOperatorClientAccess, async (req, res) => {
  const { clientId } = req.params;
  const maxResults = Math.min(Math.max(1, Number(req.body.maxResults) || 10), 200);
  const { city, state, country, cachedRunSlug, bypassMarketCache, clearProbeCache, clearRunHistory, clearProbeHistory } = req.body;

  const client = db.prepare('SELECT workspace_path, template_vars FROM clients WHERE id = ?').get(clientId);
  if (!client) return res.status(404).json({ error: 'Client not found' });
  if (!client.workspace_path) return res.status(400).json({ error: 'Client has no workspace configured' });

  const { loadClientEnv } = require('../services/agentRuntime');
  const env = await loadClientEnv(clientId);

  // Respond immediately — pipeline runs in background
  res.json({
    ok: true,
    maxResults,
    city: city || '(next in queue)',
    state: state || '',
    country: country || 'us',
    cachedRunSlug: cachedRunSlug || null,
    message: cachedRunSlug
      ? `Re-run started using cached source from ${cachedRunSlug} — skipping scrape.`
      : 'Run started — result will appear in Linda\'s chat when complete.',
  });

  // Run pipeline async after response is sent
  setImmediate(async () => {
    let output;
    try {
      let rawResult;

      if (city && state) {
        // Direct city override — bypass queue for testing
        const { runLeadPipeline } = require('../services/leadPipeline');
        const templateVars = JSON.parse(client.template_vars || '{}');
        const niche = templateVars.NICHE || env.NICHE || 'HVAC';
        const runId = `test-${city.toLowerCase().replace(/\s+/g, '-')}-${state.toLowerCase()}-${Date.now()}`;

        // cachedRunSlug: re-use source_results.json from a prior run — skips Apify/Outscraper entirely
        let cachedSourcePath = null;
        if (cachedRunSlug) {
          const candidatePath = path.join(client.workspace_path, 'runs', cachedRunSlug, 'source_results.json');
          if (fs.existsSync(candidatePath)) {
            // Copy to a temp file so persistArtifacts can't overwrite the original
            const tmpPath = path.join(client.workspace_path, 'runs', cachedRunSlug, '.cached_source_tmp.json');
            fs.copyFileSync(candidatePath, tmpPath);
            cachedSourcePath = tmpPath;
            console.log(`[run-lead-gen] using cached source: ${candidatePath} (${JSON.parse(fs.readFileSync(tmpPath,'utf8')).length} places)`);
          } else {
            console.warn(`[run-lead-gen] cachedRunSlug not found: ${candidatePath}`);
          }
        }

        if (bypassMarketCache) {
          const db2 = require('../db/schema');
          const cityKey = city.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
          const nicheKey = niche.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
          const today = new Date().toISOString().slice(0, 10);
          const marketKey = `${cityKey}-${nicheKey}-${today}`;
          db2.prepare('DELETE FROM market_run_cache WHERE market_key = ?').run(marketKey);
          console.log(`[run-lead-gen] cleared market cache for ${marketKey}`);
        }

        // clearRunHistory: delete normalized_leads.json from cached run dir so domain dedup sees leads as fresh
        if (clearRunHistory && cachedRunSlug) {
          const normPath = path.join(client.workspace_path, 'runs', cachedRunSlug, 'normalized_leads.json');
          if (fs.existsSync(normPath)) {
            fs.unlinkSync(normPath);
            console.log(`[run-lead-gen] cleared run history: deleted ${normPath}`);
          }
        }

        // clearProbeHistory: delete voice_probe_attempts rows so DB dedup gate sees phones as never probed
        if (clearProbeHistory && cachedRunSlug) {
          const sourcePath = path.join(client.workspace_path, 'runs', cachedRunSlug, 'source_results.json');
          if (fs.existsSync(sourcePath)) {
            try {
              const places = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
              const db2 = require('../db/schema');
              let cleared = 0;
              for (const p of places) {
                const phone = p.phone || p.phone_number || '';
                if (phone) {
                  const r = db2.prepare('DELETE FROM voice_probe_attempts WHERE client_id = ? AND phone = ?').run(clientId, phone);
                  cleared += r.changes;
                }
              }
              console.log(`[run-lead-gen] cleared probe history: ${cleared} voice_probe_attempts rows removed`);
            } catch (e) {
              console.warn('[run-lead-gen] clearProbeHistory error:', e.message);
            }
          }
        }

        // clearProbeCache: delete global_probe_results entries for phones in the source file
        if (clearProbeCache && cachedRunSlug) {
          const sourcePath = path.join(client.workspace_path, 'runs', cachedRunSlug, 'source_results.json');
          if (fs.existsSync(sourcePath)) {
            try {
              const places = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
              const db2 = require('../db/schema');
              let cleared = 0;
              for (const p of places) {
                const phone = p.phone || p.phone_number || '';
                if (phone) {
                  const r = db2.prepare('DELETE FROM global_probe_results WHERE phone = ?').run(phone);
                  cleared += r.changes;
                }
              }
              console.log(`[run-lead-gen] cleared probe cache: ${cleared} entries removed`);
            } catch (e) {
              console.warn('[run-lead-gen] clearProbeCache error:', e.message);
            }
          }
        }

        rawResult = await runLeadPipeline({
          workspacePath: client.workspace_path,
          env,
          clientId,
          runId,
          niche,
          city,
          state,
          country: country || 'us',
          maxResults,
          cachedSourcePath,
        });
      } else {
        // Use next city from queue
        const { runScheduledLeadGen } = require('../services/leadScheduler');
        rawResult = await runScheduledLeadGen(clientId, {
          env,
          workspacePath: client.workspace_path,
          maxResults,
        });
      }

      // Normalise result to output string
      if (rawResult && typeof rawResult === 'object' && rawResult.skipped) {
        output = rawResult.reason === 'no_targets_due'
          ? '[TEST RUN] No cities in queue were due to run. Add a city first.'
          : `[TEST RUN] Skipped: ${rawResult.reason}`;
      } else if (rawResult && typeof rawResult === 'object' && rawResult.error) {
        const t = rawResult.target;
        output = `[TEST RUN] Failed for ${t?.city || city}, ${t?.state || state}: ${rawResult.error}`;
      } else if (rawResult && typeof rawResult === 'object' && rawResult.metrics) {
        const { target: t, metrics } = rawResult;
        output = `[TEST RUN] Complete — ${t.city}, ${t.state} (${t.niche}). Scraped ${metrics.raw_scraped}, qualified ${metrics.qualified}.`;
      } else if (rawResult && typeof rawResult === 'object' && rawResult.report) {
        output = `[TEST RUN]\n${rawResult.report}`;
      } else {
        output = `[TEST RUN]\n${String(rawResult || 'No output')}`;
      }
    } catch (err) {
      console.error('[run-lead-gen] Pipeline error:', err.message);
      output = `[TEST RUN] Pipeline error: ${err.message}`;
    }

    // Inject result into Linda's conversation + proactive banner
    try {
      db.prepare('INSERT INTO proactive_messages (id, client_id, from_agent_id, message) VALUES (?, ?, ?, ?)')
        .run(uuidv4(), clientId, 'lead-gen-agent', output);
      const conv = db.prepare('SELECT * FROM conversations WHERE client_id = ? AND agent_id = ?')
        .get(clientId, 'lead-gen-agent');
      if (conv) {
        const msgs = JSON.parse(conv.messages || '[]');
        msgs.push({ role: 'assistant', content: output });
        db.prepare("UPDATE conversations SET messages = ?, updated_at = datetime('now') WHERE id = ?")
          .run(JSON.stringify(msgs.slice(-200)), conv.id);
      } else {
        db.prepare('INSERT INTO conversations (id, client_id, agent_id, messages) VALUES (?, ?, ?, ?)')
          .run(uuidv4(), clientId, 'lead-gen-agent', JSON.stringify([{ role: 'assistant', content: output }]));
      }
    } catch (e) {
      console.error('[run-lead-gen] Failed to inject result into chat:', e.message);
    }
  });
});

// GET /api/clients/:clientId/crons/run-artifacts/:runSlug
// List artifact files for a run, or read one file: ?file=qualified_leads.json
router.get('/run-artifacts/:runSlug', requireOperatorClientAccess, (req, res) => {
  const client = db.prepare('SELECT workspace_path FROM clients WHERE id = ?').get(req.params.clientId);
  if (!client?.workspace_path) return res.status(404).json({ error: 'No workspace' });

  const runDir = path.join(client.workspace_path, 'runs', req.params.runSlug);
  if (!fs.existsSync(runDir)) return res.status(404).json({ error: 'Run not found', runDir });

  const { file } = req.query;
  if (file) {
    // Prevent path traversal
    const safe = path.basename(file);
    const filePath = path.join(runDir, safe);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });
    const content = fs.readFileSync(filePath, 'utf8');
    const ext = path.extname(safe);
    res.setHeader('Content-Type', ext === '.json' ? 'application/json' : 'text/plain');
    return res.send(content);
  }

  const files = fs.readdirSync(runDir).map(f => {
    const stat = fs.statSync(path.join(runDir, f));
    return { name: f, size: stat.size };
  });
  res.json({ runSlug: req.params.runSlug, files });
});

module.exports = router;
