const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');
const { loadEnv } = require('../config/env');

loadEnv();

const dbPath = process.env.DB_PATH || path.join(__dirname, '../../data/platform.db');
const dbDir = path.dirname(dbPath);
if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

const db = new DatabaseSync(dbPath);

db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'client',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS clients (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    slug TEXT UNIQUE NOT NULL,
    operator_id TEXT NOT NULL,
    workspace_path TEXT,
    timezone TEXT NOT NULL DEFAULT 'America/New_York',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (operator_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'subagent',
    model TEXT NOT NULL DEFAULT 'claude-sonnet-4-6',
    worker_model TEXT,
    system_prompt TEXT NOT NULL DEFAULT '',
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE,
    UNIQUE(client_id, agent_id)
  );

  CREATE TABLE IF NOT EXISTS tools (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    code TEXT NOT NULL DEFAULT '',
    input_schema TEXT NOT NULL DEFAULT '{}',
    client_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS agent_tools (
    agent_id TEXT NOT NULL,
    tool_id TEXT NOT NULL,
    PRIMARY KEY (agent_id, tool_id),
    FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE,
    FOREIGN KEY (tool_id) REFERENCES tools(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS cron_jobs (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    agent_id TEXT,
    name TEXT NOT NULL,
    cron_expr TEXT NOT NULL,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    enabled INTEGER NOT NULL DEFAULT 1,
    run_once INTEGER NOT NULL DEFAULT 0,
    payload TEXT NOT NULL DEFAULT '{}',
    last_run_at TEXT,
    last_status TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    messages TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS env_vars (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(client_id, key),
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS client_users (
    user_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    PRIMARY KEY (user_id, client_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS testimonials (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    agency TEXT NOT NULL DEFAULT '',
    review TEXT NOT NULL,
    rating INTEGER NOT NULL DEFAULT 5,
    approved INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    type TEXT DEFAULT 'briefing',
    title TEXT,
    content TEXT,
    read INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS proactive_messages (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    from_agent_id TEXT NOT NULL,
    message TEXT NOT NULL,
    read INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS oauth_connections (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    access_token TEXT NOT NULL,
    refresh_token TEXT,
    expires_at TEXT,
    account_id TEXT,
    account_name TEXT,
    connected_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(client_id, provider),
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS client_usage (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    year_month TEXT NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 0,
    run_count INTEGER NOT NULL DEFAULT 0,
    UNIQUE(client_id, year_month),
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS prompt_templates (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    variables TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS chat_jobs (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    response TEXT,
    history TEXT,
    error TEXT,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at TEXT
  );

  CREATE TABLE IF NOT EXISTS run_events (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    agent_id TEXT NOT NULL DEFAULT '',
    run_id TEXT NOT NULL DEFAULT '',
    event_type TEXT NOT NULL,
    message TEXT NOT NULL DEFAULT '',
    payload TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS failed_runs (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    agent_id TEXT NOT NULL DEFAULT '',
    run_id TEXT NOT NULL DEFAULT '',
    stage TEXT NOT NULL DEFAULT 'unknown',
    error_message TEXT NOT NULL,
    retryable INTEGER NOT NULL DEFAULT 0,
    workspace_path TEXT,
    metadata TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS lead_review_runs (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    agent_id TEXT NOT NULL DEFAULT 'lead-gen-agent',
    pipeline_run_id TEXT NOT NULL DEFAULT '',
    niche TEXT NOT NULL DEFAULT '',
    city TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    total_leads INTEGER NOT NULL DEFAULT 0,
    approved_count INTEGER NOT NULL DEFAULT 0,
    rejected_count INTEGER NOT NULL DEFAULT 0,
    pushed_count INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0,
    summary TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    finalized_at TEXT,
    pushed_at TEXT,
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS lead_review_items (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    business_name TEXT NOT NULL DEFAULT '',
    website TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '',
    owner_name TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    city TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT '',
    qualification_reason TEXT NOT NULL DEFAULT '',
    ai_signals TEXT NOT NULL DEFAULT '[]',
    ai_evidence TEXT NOT NULL DEFAULT '[]',
    lead_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending',
    operator_notes TEXT NOT NULL DEFAULT '',
    push_status TEXT,
    push_error TEXT,
    ghl_contact_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (run_id) REFERENCES lead_review_runs(id) ON DELETE CASCADE,
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS voice_probe_attempts (
    id                TEXT PRIMARY KEY,
    client_id         TEXT NOT NULL,
    run_id            TEXT NOT NULL DEFAULT '',
    business_name     TEXT NOT NULL DEFAULT '',
    phone             TEXT NOT NULL DEFAULT '',
    twilio_call_sid   TEXT,
    recording_url     TEXT,
    transcript        TEXT,
    has_voice_ai      INTEGER,
    confidence        TEXT,
    reason            TEXT,
    status            TEXT NOT NULL DEFAULT 'dialing',
    error             TEXT,
    cost_usd          REAL NOT NULL DEFAULT 0,
    started_at        TEXT NOT NULL DEFAULT (datetime('now')),
    completed_at      TEXT,
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_voice_probe_client_date
    ON voice_probe_attempts (client_id, started_at);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_voice_probe_call_sid
    ON voice_probe_attempts (twilio_call_sid) WHERE twilio_call_sid IS NOT NULL;
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS ghl_contacts (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    normalized_phone TEXT NOT NULL,
    business_name TEXT NOT NULL DEFAULT '',
    ghl_contact_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_ghl_contacts_client_phone
    ON ghl_contacts(client_id, normalized_phone);
`);

// Migrations — add columns to existing tables if they don't exist
db.exec(`
  CREATE TABLE IF NOT EXISTS billing_records (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    period TEXT NOT NULL,
    amount_usd REAL NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    paid_at TEXT,
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_billing_records_client_id
    ON billing_records (client_id, created_at);
`);

try { db.exec('ALTER TABLE tools ADD COLUMN client_id TEXT REFERENCES clients(id) ON DELETE CASCADE'); } catch (e) { /* already exists */ }
try { db.exec("ALTER TABLE clients ADD COLUMN plan TEXT NOT NULL DEFAULT 'starter'"); } catch (e) { /* already exists */ }
try { db.exec("ALTER TABLE clients ADD COLUMN daily_lead_quota INTEGER NOT NULL DEFAULT 50"); } catch (e) { /* already exists */ }
try { db.exec("ALTER TABLE clients ADD COLUMN quota_running INTEGER NOT NULL DEFAULT 0"); } catch (e) { /* already exists */ }
try { db.exec("ALTER TABLE ghl_contacts ADD COLUMN run_date TEXT"); } catch (e) { /* already exists */ }
try { db.exec('ALTER TABLE agents ADD COLUMN worker_model TEXT'); } catch (e) { /* already exists */ }
try { db.exec('ALTER TABLE clients ADD COLUMN template_vars TEXT'); } catch (e) { /* already exists */ }
try { db.exec("ALTER TABLE clients ADD COLUMN template_type TEXT NOT NULL DEFAULT 'voice_agency'"); } catch (e) { /* already exists */ }
try { db.exec("ALTER TABLE clients ADD COLUMN timezone TEXT NOT NULL DEFAULT 'America/New_York'"); } catch (e) { /* already exists */ }
try {
  db.exec('ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0');
  // All users created before verification was introduced are considered verified
  db.exec('UPDATE users SET email_verified = 1');
} catch (e) { /* already exists */ }
try { db.exec('ALTER TABLE users ADD COLUMN password_changed_at TEXT'); } catch (e) { /* already exists */ }
try { db.exec('ALTER TABLE cron_jobs ADD COLUMN run_once INTEGER NOT NULL DEFAULT 0'); } catch (e) { /* already exists */ }
try { db.exec("ALTER TABLE lead_review_items ADD COLUMN qualification_reason TEXT NOT NULL DEFAULT ''"); } catch (e) { /* already exists */ }
try { db.exec("ALTER TABLE lead_review_items ADD COLUMN voice_probe_status TEXT"); } catch (e) { /* already exists */ }
try { db.exec("ALTER TABLE lead_review_items ADD COLUMN voice_probe_confidence TEXT"); } catch (e) { /* already exists */ }
try { db.exec("ALTER TABLE lead_review_items ADD COLUMN voice_probe_reason TEXT"); } catch (e) { /* already exists */ }
try { db.exec("ALTER TABLE lead_review_items ADD COLUMN voice_probe_recording_url TEXT"); } catch (e) { /* already exists */ }
try { db.exec("ALTER TABLE voice_probe_attempts ADD COLUMN call_type TEXT"); } catch (e) { /* already exists */ }
try { db.exec("ALTER TABLE voice_probe_attempts ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0"); } catch (e) { /* already exists */ }

// Distributor (white-label partner) support
db.exec(`
  CREATE TABLE IF NOT EXISTS distributors (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    slug         TEXT UNIQUE NOT NULL,
    logo_url     TEXT NOT NULL DEFAULT '',
    primary_color TEXT NOT NULL DEFAULT '#B8962E',
    custom_domain TEXT,
    contact_email TEXT NOT NULL DEFAULT '',
    plan         TEXT NOT NULL DEFAULT 'standard',
    active       INTEGER NOT NULL DEFAULT 1,
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_distributors_slug ON distributors (slug);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_distributors_domain ON distributors (custom_domain) WHERE custom_domain IS NOT NULL;
`);
try { db.exec('ALTER TABLE users ADD COLUMN distributor_id TEXT REFERENCES distributors(id)'); } catch (e) { /* already exists */ }

// Set Haiku as worker model for existing Linda agents — cuts pipeline run cost ~60% with no behavior change
try {
  db.exec(`UPDATE agents SET worker_model = 'claude-haiku-4-5-20251001' WHERE agent_id = 'lead-gen-agent' AND (worker_model IS NULL OR worker_model = '')`);
} catch (e) { /* ignore */ }

// Cost tracking
db.exec(`
  CREATE TABLE IF NOT EXISTS cost_events (
    id                 TEXT PRIMARY KEY,
    client_id          TEXT NOT NULL,
    agent_id           TEXT NOT NULL,
    run_id             TEXT NOT NULL,
    event_type         TEXT NOT NULL,
    model              TEXT,
    tool_name          TEXT,
    input_tokens       INTEGER DEFAULT 0,
    output_tokens      INTEGER DEFAULT 0,
    cache_write_tokens INTEGER DEFAULT 0,
    cache_read_tokens  INTEGER DEFAULT 0,
    result_count       INTEGER DEFAULT 0,
    cost_usd           REAL NOT NULL DEFAULT 0,
    created_at         TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_cost_events_client_date
    ON cost_events (client_id, created_at);
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS scheduled_emails (
    id       TEXT PRIMARY KEY,
    to_email TEXT NOT NULL,
    to_name  TEXT NOT NULL DEFAULT '',
    subject  TEXT NOT NULL,
    html     TEXT NOT NULL,
    send_at  TEXT NOT NULL,
    sent     INTEGER NOT NULL DEFAULT 0,
    sent_at  TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_scheduled_emails_due
    ON scheduled_emails (sent, send_at);
`);

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_run_events_client_date
    ON run_events (client_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_failed_runs_client_date
    ON failed_runs (client_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_cron_jobs_client_id
    ON cron_jobs (client_id);
  CREATE INDEX IF NOT EXISTS idx_conversations_client_agent
    ON conversations (client_id, agent_id);
  CREATE INDEX IF NOT EXISTS idx_notifications_client_id
    ON notifications (client_id);
  CREATE INDEX IF NOT EXISTS idx_proactive_messages_client_id
    ON proactive_messages (client_id);
  CREATE INDEX IF NOT EXISTS idx_chat_jobs_client_id
    ON chat_jobs (client_id);
  CREATE INDEX IF NOT EXISTS idx_chat_jobs_status
    ON chat_jobs (status);
  CREATE INDEX IF NOT EXISTS idx_client_users_client_id
    ON client_users (client_id);
  CREATE INDEX IF NOT EXISTS idx_lead_review_runs_client_status
    ON lead_review_runs (client_id, status, created_at);
  CREATE INDEX IF NOT EXISTS idx_lead_review_items_run_status
    ON lead_review_items (run_id, status);
`);

// Lead queue — pre-probe staging buffer. Businesses are scraped into this table
// and probed on demand each night rather than re-scraped fresh every run.
db.exec(`
  CREATE TABLE IF NOT EXISTS lead_queue (
    id              TEXT PRIMARY KEY,
    client_id       TEXT NOT NULL,
    niche           TEXT NOT NULL,
    city            TEXT NOT NULL,
    state           TEXT NOT NULL,
    business_name   TEXT NOT NULL DEFAULT '',
    phone           TEXT NOT NULL DEFAULT '',
    website         TEXT NOT NULL DEFAULT '',
    scrape_batch_id TEXT NOT NULL DEFAULT '',
    scraped_at      TEXT NOT NULL DEFAULT (datetime('now')),
    probe_status    TEXT NOT NULL DEFAULT 'pending',
    retry_count     INTEGER NOT NULL DEFAULT 0,
    probed_at       TEXT,
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_lead_queue_client_niche_status
    ON lead_queue (client_id, niche, probe_status, scraped_at);
`);

// Shared market runs — one scrape/probe/enrich per city+niche per night, fan-out to all clients
db.exec(`
  CREATE TABLE IF NOT EXISTS market_run_cache (
    id                   TEXT PRIMARY KEY,
    market_key           TEXT NOT NULL UNIQUE,
    status               TEXT NOT NULL DEFAULT 'pending',
    qualified_leads_json TEXT,
    created_at           TEXT NOT NULL DEFAULT (datetime('now')),
    completed_at         TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_market_run_cache_key ON market_run_cache (market_key);
`);

// Global probe results — skip Twilio calls for phones probed recently across any client
db.exec(`
  CREATE TABLE IF NOT EXISTS global_probe_results (
    phone       TEXT PRIMARY KEY,
    call_type   TEXT NOT NULL,
    answered_by TEXT,
    probed_at   TEXT NOT NULL
  );
`);

// City queue — what the nightly scheduler reads to decide which city to run next.
// Linda reads and writes this table when the user asks to add, pause, or reprioritize cities.
db.exec(`
  CREATE TABLE IF NOT EXISTS lead_gen_targets (
    id                 TEXT PRIMARY KEY,
    client_id          TEXT NOT NULL,
    niche              TEXT NOT NULL DEFAULT 'HVAC',
    city               TEXT NOT NULL,
    state              TEXT NOT NULL,
    country            TEXT NOT NULL DEFAULT 'us',
    status             TEXT NOT NULL DEFAULT 'active',   -- active | paused | archived
    priority           INTEGER NOT NULL DEFAULT 10,       -- lower = runs sooner
    run_frequency_days INTEGER NOT NULL DEFAULT 7,        -- re-run this city every N days (0 = run once)
    last_run_at        TEXT,                              -- null means never run yet
    next_run_at        TEXT,                              -- null means run ASAP
    run_count          INTEGER NOT NULL DEFAULT 0,
    total_qualified    INTEGER NOT NULL DEFAULT 0,        -- cumulative qualified leads across all runs
    notes              TEXT NOT NULL DEFAULT '',
    created_at         TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at         TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(client_id, niche, city, state),
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_lead_gen_targets_client_status
    ON lead_gen_targets (client_id, status, next_run_at);
`);

module.exports = db;
