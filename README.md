# Aladin — Automated Lead Generation Pipeline

Aladin is a fully automated B2B lead generation pipeline built for HVAC businesses. Given a city and niche, it finds, qualifies, scores, and enriches local business leads — without any manual work.

## What it does

```
Google Maps (Apify)
       ↓
  Deduplication          — domain + DB gate (no repeat calls)
       ↓
  Rule Filter            — rating, review count, website required
       ↓
  Carrier Lookup         — Twilio lookup (landline vs mobile)
       ↓
  Voice Probe            — calls the business, AMD detects voicemail/live answer
       ↓
  AI Signal Scan         — Puppeteer checks site for existing voice AI tools
       ↓
  Email Enrichment       — Anymail Finder → static fetch → Puppeteer → JS bundle scan
       ↓
  Intent Scoring         — 0–100 score based on reviews, ads, voicemail, email source
       ↓
  CRM Push               — qualified leads pushed to GoHighLevel
```

## Key files

| File | What it does |
|------|-------------|
| `src/services/leadPipeline.js` | The full pipeline — all 8 stages end to end |
| `src/services/voiceProbe.js` | Twilio AMD probe — calls the business and records the result |
| `src/services/twilioClient.js` | Raw Twilio REST API client (no SDK, just fetch) |
| `src/services/browserScanner.js` | Puppeteer browser — renders pages, intercepts network requests |
| `src/routes/crons.js` | Express endpoint that triggers a pipeline run |
| `src/db/schema.js` | SQLite schema — leads, probe attempts, market cache |

## How the voice probe works

The pipeline calls each business phone number using Twilio's Answering Machine Detection (AMD):

- **voicemail / no_answer** → passes — this business is missing calls (the pain point we sell against)
- **live_answer** → disqualified — they're already answering, no need for voice AI
- **existing voice AI detected** → hard rejected — they already have a solution

## Scoring (0–100)

| Signal | Points |
|--------|--------|
| 500+ Google reviews | +25 |
| 200–499 reviews | +15 |
| 50–199 reviews | +8 |
| Running Google Ads | +20 |
| Running Facebook Pixel | +10 |
| Voicemail confirmed | +15 |
| Email found via Anymail (owner email) | +10 |
| Email found via website | +5 |
| Owner name found | +5 |

Grades: **A** ≥ 70 · **B** ≥ 40 · **C** < 40

## Setup

```bash
git clone https://github.com/your-username/aladin-lead-pipeline
cd aladin-lead-pipeline
npm install
cp .env.example .env
# fill in your API keys in .env
```

## Running a pipeline job

```bash
POST /api/clients/:clientId/crons/run-lead-gen
{
  "city": "Toronto",
  "state": "ON",
  "country": "ca",
  "maxResults": 20
}
```

Results appear in the workspace run directory:
```
workspaces/<client>/runs/<city>-<state>-<date>/
  qualified_leads.json     # enriched + scored leads
  needs_review_leads.csv   # leads flagged for human review
  run_metrics.json         # funnel stats
```

## Stack

- **Runtime**: Node.js
- **Scraping**: Apify (Google Maps) + Outscraper fallback
- **Browser**: Puppeteer (AI signal detection + JS bundle email scanning)
- **Voice**: Twilio (AMD probe + carrier lookup)
- **Email enrichment**: Anymail Finder + static fetch fallback
- **Database**: SQLite (dedup, probe history, market cache)
- **Hosting**: Railway
