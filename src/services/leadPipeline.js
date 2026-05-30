'use strict';

const path = require('path');
const fs   = require('fs');
const { v4: uuidv4 } = require('uuid');
const db = require('../db/schema');
const { resolveWorkspacePath } = require('../utils/workspaces');
const { atomicWriteFile }      = require('../utils/atomicFiles');

// ─── Constants ────────────────────────────────────────────────────────────────

// Niche-specific business name blacklist: large national / publicly-traded companies that
// will never be owner-operated small businesses and are not our ICP.
// Matched against business name (case-insensitive). Add new niches as we expand.
const NICHE_BUSINESS_BLACKLIST = {
  Solar: /\b(sunrun|constellation|sunpower|sunnova|vivint solar|vivint|freedom forever|spruce power|momentum solar|trinity solar|blue raven solar|loanpal|goodleap)\b/i,
  HVAC:  null,
};
const BAD_DOMAINS = /facebook\.com|yelp\.com|yellowpages\.com|bbb\.org|angi\.com|homeadvisor\.com/i;

// Niche-specific category denylist. Matched against p.categories + p.type + p.subtypes combined.
// Add a key per niche as new niches are onboarded.
// NOTE: do NOT use broad terms like "cleaning service" — HVAC companies list "Air duct cleaning
// service" as a sub-category and would be falsely rejected. Keep denylists narrow and explicit.
const NICHE_CATEGORY_POLICY = {
  Solar: /\b(nail salon|beauty salon|hair salon|day spa|window treatment|window tinting service|window tinting|window film|screen door|janitorial service|maid service|house cleaning|restaurant|grocery|municipal|government office|electric utility company|electric utility)\b/i,
  HVAC:  /\b(nail salon|beauty salon|hair salon|day spa|restaurant|grocery|municipal|government office)\b/i,
};
// Fallback for any niche not yet listed
const DEFAULT_BAD_CATEGORIES = /\b(nail salon|beauty salon|hair salon|day spa|janitorial service|maid service|house cleaning|restaurant|grocery|municipal|government office)\b/i;

const HIGH_PAIN = [
  'never called back', 'ghosted', 'no show', "didn't show up", 'out of business',
  'closed down', 'unreliable', 'scam', 'fraud', 'rip off', 'ripoff', 'overcharged',
  'worst', 'terrible service', '0 stars', 'one star', 'avoid', 'do not use',
  'not recommended'
];
const MED_PAIN = [
  'slow response', 'hard to reach', 'waited weeks', 'weeks to respond', 'rescheduled',
  'cancelled', 'unprofessional', 'rude', 'dismissive', 'left us hanging',
  'no communication', 'poor communication', 'quote never came', 'estimate never'
];
const LOW_PAIN = [
  'could be better', 'not great', 'okay at best', 'average', 'disappointing',
  'a bit slow', 'not the best', 'took too long', 'long wait'
];

// Phone/scheduling pain keywords — the exact problem voice AI solves.
// A review mentioning these = explicit evidence the owner is losing calls.
const PHONE_PAIN_KEYWORDS = [
  "didn't answer", "did not answer", "no answer", "never answered", "never answers",
  "hard to reach", "hard to get a hold", "impossible to reach", "couldn't reach",
  "went to voicemail", "goes to voicemail", "straight to voicemail", "got voicemail",
  "left a message", "left messages", "left voicemail", "left several messages",
  "never called back", "never returned my call", "no return call", "no callback",
  "no one picked up", "no one answered", "no one available", "nobody answered",
  "couldn't get through", "could not get through", "can't get through",
  "answering machine", "busy signal", "missed my call", "missed calls",
  "unreachable", "phone goes", "called multiple times", "tried calling",
];

// Ad spend detection — businesses running ads have marketing budget and
// are actively paying for leads they may be missing due to unanswered calls.
const AD_SPEND_PATTERNS = {
  googleAds: [
    /gtag\s*\(\s*['"]config['"]\s*,\s*['"]AW-/i,
    /'AW-\d{7,}'/,
    /"AW-\d{7,}"/,
    /google_conversion_id/i,
    /googleadservices\.com/i,
    /\/pagead\/conversion/i,
  ],
  facebookPixel: [
    /fbq\s*\(\s*['"]init['"]/i,
    /connect\.facebook\.net\/[a-z_]+\/fbevents\.js/i,
    /facebook\.com\/tr[?;]/i,
  ],
};

// Tier 0: confirmed AI voice tools — business already has the solution. Hard reject.
const AI_HARD_EXCLUDE = [
  { name: 'synthflow', patterns: [/synthflow/i] },
  { name: 'bland.ai',  patterns: [/bland\.ai/i] },
  { name: 'retell',    patterns: [/retell/i] },
  { name: 'vapi',      patterns: [/vapi/i] },
];

// Tier 1: strong AI/automation signal — routes to needs_review, not CRM.
// These tools suggest the business is already invested in AI-powered lead capture or
// conversation automation. Worth human review before deciding to outreach.
const AI_TIER1 = [
  { name: 'mountain',              patterns: [/dx\.mountain\.com/i, /px\.mountain\.com/i] },
  { name: 'voiceflow',             patterns: [/voiceflow/i] },
  { name: 'smith.ai',              patterns: [/smith\.ai/i] },
  { name: 'goodcall',              patterns: [/goodcall/i] },
  { name: 'numa',                  patterns: [/numaconnect/i] },
  { name: 'rosie',                 patterns: [/heyrosie/i] },
  { name: 'hatch',                 patterns: [/usehatchapp/i] },
  { name: 'intercom',              patterns: [/widget\.intercom\.io/i, /intercomSettings/i, /window\.Intercom/i] },
  { name: 'drift',                 patterns: [/js\.driftt\.com/i, /drift\.load\(/i, /drift\.identify\(/i] },
  { name: 'hubspot-chat',          patterns: [/js\.hs-scripts\.com\/conversations-embed/i, /HubSpotConversations/i] },
  { name: 'freshchat',             patterns: [/fwcrm\.freshchat\.com/i, /fcWidget/i] },
  // AI-powered messaging/communication platforms — all have automated AI response features
  { name: 'podium',                patterns: [/connect\.podium\.com/i, /js\.podiumapp\.com/i, /podium-widget/i] },
  { name: 'birdeye',               patterns: [/birdeye\.com\/messaging/i, /js\.birdeye\.com/i, /cdn\.birdeye\.com/i] },
  { name: 'avoca',                 patterns: [/avoca\.ai/i] },
  { name: 'broadly',               patterns: [/broadly\.com/i, /app\.broadly\.com/i] },
  // gpt-koda: Scorpion Connect is AI chat; caught after Modern Heating slipped through.
  { name: 'scorpion-connect-ai-chat', patterns: [/api\.scorpion\.co\/platformapp\/connect/i, /sc-connect\.scorpion\.co/i] },
  // GHL Conversation AI widget — leadconnectorhq.com/loader.js is the widget loader for
  // GoHighLevel's AI chatbot feature embedded on business sites.
  { name: 'ghl-ai-widget',        patterns: [/widgets\.leadconnectorhq\.com/i] },
  // Universal: explicit AI disclosure in SMS/call consent fine print — vendor-agnostic signal.
  { name: 'ai-consent-disclosure', patterns: [/ai.generated calls/i, /ai.generated.*content.*calls/i, /automated means.*ai.generated/i, /ai.generated calls\/content/i] },
  // Universal: any script/request loaded from a *.ai TLD — in home services this exclusively
  // means an AI communication/automation product. Works against URL corpus from browser scan.
  // Assumption: no legitimate non-AI vendor in the home-services space uses a .ai TLD.
  { name: 'ai-tld-script',         patterns: [/https?:\/\/[\w.-]+\.ai\//i] },
  // Universal: "powered by [vendor]" attribution text and WP Rocket/lazy-loader deferred
  // widget.js scripts — both are strong signals that a third-party chat/messaging widget
  // is installed, regardless of vendor name.
  { name: 'chat-widget',           patterns: [
    /website texting powered by/i,
    /live chat powered by/i,
    /chat powered by/i,
    /messaging powered by/i,
    /texting powered by/i,
    /data-rocket-src=["'][^"']*\/widget\.js/i,
    /data-lazy-src=["'][^"']*\/widget\.js/i,
    /data-src=["'][^"']*\/widget\.js/i,
  ]},
];

// Tier 2: weak/legacy chat or VoIP widget — stays in qualified but flags are persisted.
// These tools are often old installs, free widgets, or basic telephony. Not a strong
// signal that the business is already using AI for lead capture.
const AI_TIER2 = [
  { name: 'tidio',         patterns: [/code\.tidio\.co/i, /tidioChatApi/i] },
  { name: 'tawk.to',       patterns: [/embed\.tawk\.to/i, /tawk_api/i] },
  { name: 'olark',         patterns: [/static\.olark\.com/i, /olark\.identify/i] },
  { name: 'livechat',      patterns: [/cdn\.livechatinc\.com/i, /__lc\./i] },
  { name: 'crisp',         patterns: [/client\.crisp\.chat/i, /\$crisp/i, /crisp\.chat\/l\.js/i] },
  { name: 'zendesk',       patterns: [/static\.zdassets\.com/i, /zE\(/i, /web_widget/i] },
  { name: 'aircall',       patterns: [/aircall/i] },
  { name: 'dialpad',       patterns: [/dialpad/i] },
  { name: 'servicetitan',  patterns: [/embed\.scheduler\.servicetitan\.com/i, /servicetitan\.com\/marketing-ads\/dni\.js/i, /ServiceTitanDniObject/i] },
  { name: 'weave',         patterns: [/weaveup\.com/i, /weave\.care/i] },
  { name: 'callrail',      patterns: [/cdn\.callrail\.com/i, /CallTrk/i, /calltracking_number/i] },
];

// Human-readable display names for Tier 2 tool keys used in buildWhyThisLead
const TIER2_DISPLAY_NAMES = {
  callrail:     'CallRail',
  servicetitan: 'ServiceTitan',
  weave:        'Weave',
  aircall:      'Aircall',
  dialpad:      'Dialpad',
  tidio:        'Tidio',
  'tawk.to':    'Tawk.to',
  olark:        'Olark',
  livechat:     'LiveChat',
  crisp:        'Crisp',
  zendesk:      'Zendesk',
};

// ─── Pure helper functions ────────────────────────────────────────────────────

function scorePain(text) {
  const t = text.toLowerCase();
  if (HIGH_PAIN.some(k => t.includes(k))) return { tier: 'high', score: 2 };
  if (MED_PAIN.some(k => t.includes(k))) return { tier: 'med', score: 1 };
  if (LOW_PAIN.some(k => t.includes(k))) return { tier: 'low', score: 0.5 };
  return null;
}

function countPhonePainReviews(reviewTexts) {
  let count = 0;
  for (const text of reviewTexts) {
    const t = text.toLowerCase();
    if (PHONE_PAIN_KEYWORDS.some(k => t.includes(k))) count++;
  }
  return count;
}

function detectAdSpend(html) {
  if (!html) return { googleAds: false, facebookPixel: false };
  return {
    googleAds:     AD_SPEND_PATTERNS.googleAds.some(p => p.test(html)),
    facebookPixel: AD_SPEND_PATTERNS.facebookPixel.some(p => p.test(html)),
  };
}

function detectWebsiteModernity(html) {
  if (!html) return 0;
  let score = 0;
  if (/<meta[^>]+name=["']viewport["']/i.test(html))   score += 4; // mobile-responsive
  if (/application\/ld\+json/i.test(html))              score += 3; // structured schema
  if (/react|vue\.js|angular|next\.js|gatsby/i.test(html)) score += 3; // modern framework
  return score;
}

function detectLocationCount(html) {
  if (!html) return 0;
  const m = html.match(/(\d+)\s+(?:locations?|offices?|service\s+areas?)/i)
         || html.match(/serving\s+(\d+)\s+(?:cities|areas|communities)/i);
  if (m) {
    const n = parseInt(m[1], 10);
    return n >= 2 ? n : 0;
  }
  if (/href=["'][^"']*\/locations["']/i.test(html)) return 2;
  return 0;
}

function detectTeamSize(html) {
  if (!html) return 0;
  const m = html.match(/(?:fleet\s+of\s+)?(\d+)\s+(?:service\s+)?(?:trucks?|vehicles?|vans?|technicians?|service\s+pros?)/i)
         || html.match(/(\d+)[- ](?:member|person|employee)\s+(?:team|staff)/i)
         || html.match(/(?:team|staff)\s+of\s+(\d+)/i)
         || html.match(/(\d+)\s+employees/i);
  if (m) {
    const n = parseInt(m[1], 10);
    return n >= 2 ? n : 0;
  }
  return 0;
}

function scoreIntent(lead) {
  let s = 0;
  const reviews = Number(lead.reviewCount || 0);
  const rating  = Number(lead.rating || 0);
  const ads     = lead.adSpend || {};

  // 1. Contact reachability — email source determines points
  // Anymail = verified owner email (+10), website/bundle/gmb = generic contact (+5)
  if (lead.email && lead.emailSource === 'anymail-finder') s += 10;
  else if (lead.email && lead.emailType !== 'not_found') s += 5;
  if (lead.ownerName && lead.ownerName !== 'not_found' && lead.ownerName !== '') s += 5;

  // 2. Call volume pressure (25 pts) — more reviews = busier phones = more pain
  if (reviews > 500)      s += 25;
  else if (reviews > 200) s += 20;
  else if (reviews > 100) s += 13;
  else if (reviews > 50)  s += 7;
  else if (reviews > 20)  s += 3;

  // 3. Phone / scheduling pain in reviews (20 pts) — explicit evidence of the problem
  const phonePain = Number(lead.phonePainCount || 0);
  if (phonePain >= 3)      s += 20;
  else if (phonePain >= 1) s += 12;
  else if (reviews > 200)  s += 5;  // implied pain from volume alone

  // 4. Ad spend detected (20 pts) — investing in growth = open to new tools
  if (ads.googleAds && ads.facebookPixel) s += 20;
  else if (ads.googleAds)                 s += 12;
  else if (ads.facebookPixel)             s += 8;

  // 5. Rating (10 pts) — higher rating = established, busy, more to lose from missed calls
  if (rating >= 4.8)                       s += 10;
  else if (rating >= 4.0)                  s += 7;
  else if (rating >= 3.5)                  s += 5;
  if (lead.website)                        s += 3;

  // 6. Website modernity (10 pts) — modern site = tech-forward owner, easier sell
  s += Math.min(10, Number(lead.websiteModernity || 0));

  // 7. Confirmed no active AI answering (10 pts)
  // Landline: called and confirmed voicemail — direct proof the phone drops calls
  // Mobile: passed full website AI scan — no competitor tool running
  const probeCallType = lead.voiceProbe?.call_type;
  if (probeCallType === 'voicemail' || probeCallType === 'human_voicemail') s += 10;
  else if (lead.outreachType === 'manual-outreach' && lead.cellScan) s += 10;

  // 8. Tool investment (10 pts) — paying for call/ops tech already (callrail, weave, etc.)
  // Has budget for digital tools but hasn't solved missed calls yet — good ICP fit
  if ((lead.tier2Flags || []).length > 0) s += 10;

  return Math.min(100, s);
}

function intentGradeLabel(score) {
  if (score >= 70) return 'A';
  if (score >= 40) return 'B';
  return 'C';
}

function buildWhyThisLead(lead) {
  const parts = [];
  const reviews       = Number(lead.reviewCount || 0);
  const phonePain     = Number(lead.phonePainCount || 0);
  const ads           = lead.adSpend || {};
  const probeCallType = lead.voiceProbe?.call_type;
  const tier2         = lead.tier2Flags || [];

  const adParts = [];
  if (ads.googleAds)     adParts.push('Google Ads');
  if (ads.facebookPixel) adParts.push('Facebook ads');
  const adLabel = adParts.join(' and ');

  const voicemailConfirmed = probeCallType === 'voicemail' || probeCallType === 'human_voicemail';
  const noAnswerConfirmed  = probeCallType === 'no_answer';
  const probeConfirmed     = voicemailConfirmed || noAnswerConfirmed;
  const probePhrase        = voicemailConfirmed
    ? 'we called their number and it went to voicemail'
    : 'we called and nobody picked up';

  // Lead with the hardest evidence first
  if (probeConfirmed && adLabel) {
    // Strongest: paying for inbound calls AND missing them
    parts.push(`Running ${adLabel} to drive inbound calls — ${probePhrase}. Every missed call is wasted ad spend`);
  } else if (voicemailConfirmed && reviews >= 400) {
    parts.push(`With ${reviews} Google reviews their phone rings all day — we called and it went to voicemail. They're losing jobs every time that happens`);
  } else if (voicemailConfirmed && reviews >= 200) {
    parts.push(`${reviews} Google reviews — we called and it went to voicemail. They're losing jobs every time that happens`);
  } else if (voicemailConfirmed) {
    parts.push(`Growing business with no voice AI — we called and it went to voicemail. One missed call costs thousands`);
  } else if (noAnswerConfirmed && reviews >= 400) {
    parts.push(`With ${reviews} Google reviews their phone rings constantly — we called and nobody picked up`);
  } else if (noAnswerConfirmed && reviews >= 200) {
    parts.push(`${reviews} Google reviews — we called and nobody picked up. One missed call costs thousands`);
  } else if (noAnswerConfirmed) {
    parts.push(`Growing business with no voice AI — we called and nobody picked up. One missed call costs thousands`);
  } else if (adLabel && reviews >= 400) {
    parts.push(`Very busy — ${reviews} Google reviews and running ${adLabel}. High call volume makes missed calls almost certain`);
  } else if (adLabel && reviews >= 200) {
    parts.push(`Running ${adLabel} with ${reviews} Google reviews — steady call volume means missed calls are costing them`);
  } else if (adLabel) {
    parts.push(`Running ${adLabel} for inbound leads — no voice AI detected, missed calls are likely`);
  } else if (reviews >= 400) {
    parts.push(`Very busy — ${reviews} Google reviews means constant inbound volume. No voice AI detected, missed calls are likely`);
  } else if (reviews >= 200) {
    parts.push(`${reviews} Google reviews — busy local business, no voice AI detected`);
  } else if (reviews > 0) {
    parts.push(`Growing business with no voice AI, one missed call costs thousands`);
  }

  // Phone pain — real customer words from public reviews
  if (phonePain >= 2) {
    parts.push(`${phonePain} customers left Google reviews complaining they couldn't reach this business by phone`);
  } else if (phonePain === 1) {
    parts.push(`A customer left a Google review complaining they couldn't reach this business by phone`);
  }
  if (phonePain > 0 && lead.painQuote) {
    const q = lead.painQuote;
    parts.push(q.length > 120 ? `"${q.slice(0, 120)}..."` : `"${q}"`);
  }

  // Tier 2 tools — they know calls matter, haven't solved missed calls yet
  if (tier2.length > 0) {
    const readable = tier2.map(t => TIER2_DISPLAY_NAMES[t] || t).join(' and ');
    parts.push(`Already using ${readable} — they know calls matter, haven't solved missed calls yet`);
  }

  // Owner — always last
  const hasOwner = lead.ownerName && lead.ownerName !== 'not_found' && lead.ownerName !== '';
  if (hasOwner) parts.push(`Owner: ${lead.ownerName}`);

  if (parts.length === 0) parts.push('Passed initial screening — no public pain signals found yet');
  return parts.join('. ') + '.';
}

function extractDomain(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
}

function baseDomain(hostname) {
  const parts = String(hostname || '').toLowerCase().split('.').filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join('.') : String(hostname || '').toLowerCase();
}

function isConsumerMailbox(hostname) {
  return /^(gmail\.com|googlemail\.com|yahoo\.com|hotmail\.com|outlook\.com|live\.com|icloud\.com|me\.com|aol\.com|proton\.me|protonmail\.com)$/i.test(hostname);
}

function isValidEmailCandidate(email, siteDomain) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!/^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/i.test(normalized)) return false;
  const [local, host] = normalized.split('@');
  if (!local || !host) return false;
  if (/example\.com|domain\.com|email\.com|test\.com/i.test(host)) return false;
  if (/\.(png|jpe?g|gif|svg|webp|ico|css|js|woff2?|ttf)$/i.test(host)) return false;
  if (/^(user|username|name|yourname|email|test|sample)$/i.test(local)) return false;
  if (/logo|sprite|icon|banner|header|footer/i.test(local)) return false;
  const siteBase = baseDomain(siteDomain);
  const hostBase = baseDomain(host);
  if (!isConsumerMailbox(host) && hostBase !== siteBase) return false;
  return true;
}

function extractEmails(text, siteDomain) {
  const found = new Set();

  // Standard email pattern
  for (const m of (text.match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g) || []))
    found.add(m.trim());

  // mailto: links — most reliable source on contact pages
  for (const m of (text.match(/href=["']mailto:([^"'?\s]+)/gi) || []))
    found.add(m.replace(/href=["']mailto:/i, '').trim());

  // Obfuscated patterns: name [at] domain [dot] com / name (at) domain (dot) com
  for (const m of (text.match(/[a-zA-Z0-9._%+\-]+\s*[\[(]at[\])\s]\s*[a-zA-Z0-9.\-]+\s*[\[(]dot[\])\s]\s*[a-zA-Z]{2,}/gi) || [])) {
    const decoded = m.replace(/\s*[\[(]at[\])\s]\s*/i, '@').replace(/\s*[\[(]dot[\])\s]\s*/gi, '.').replace(/\s/g, '');
    found.add(decoded);
  }

  return [...found]
    .map(e => e.trim().toLowerCase())
    .filter(e => isValidEmailCandidate(e, siteDomain));
}

function calcScore(rating, reviews, pain) {
  let s = 0;
  if (rating >= 4.5 && reviews >= 100) s += 3;
  else if (rating >= 4.0 && reviews >= 50) s += 2;
  else if (rating >= 3.5 && reviews >= 15) s += 1;
  if (pain) {
    if (pain.tier === 'high') s += 3;
    else if (pain.tier === 'med') s += 2;
    else s += 1;
  }
  return s;
}

function buildQualificationReason(lead) {
  const parts = [];
  const reviews = Number(lead.reviewCount || 0);
  const rating = Number(lead.rating || 0);

  if (reviews > 0) parts.push(`${reviews} Google reviews`);
  if (rating > 0) parts.push(`${rating.toFixed(1)} rating`);
  if (lead.website) parts.push('working website present');
  if (lead.phone) parts.push('phone number present');

  const aiFlags = [...(lead.hardSignals || []), ...(lead.tier1Flags || [])];
  if (aiFlags.length === 0) {
    parts.push('no strong AI chat or voice automation detected');
  }

  if (lead.painTier && lead.painQuote) {
    parts.push(`review signal suggests ${lead.painTier} communication or service friction`);
  }

  if ((lead.tier2Flags || []).length > 0) {
    parts.push(`legacy/weak automation signal: ${(lead.tier2Flags || []).join('; ')}`);
  }

  return parts.join(', ') || 'qualified by Grove HVAC opportunity filters';
}

// ─── Phone normalization ──────────────────────────────────────────────────────

function normalizePhone(raw) {
  if (!raw) return '';
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return digits ? `+${digits}` : '';
}

// ─── Probe qualification reason ───────────────────────────────────────────────

function buildProbeQualificationReason(lead) {
  const probe = lead.voiceProbe || {};
  if (probe.status === 'skipped_no_phone') return 'no phone number on record';
  if (probe.status === 'skipped_no_config') return 'probe skipped — Twilio not configured';
  if (probe.status === 'skipped_budget') return 'probe skipped — daily budget reached';
  if (probe.call_type === 'no_answer' || probe.status === 'timeout') return 'no answer on probe — phone pain confirmed';
  if (probe.call_type === 'voicemail' || probe.call_type === 'human_voicemail') return 'voicemail — no live answering service';
  if (probe.call_type === 'live_answer' || probe.call_type === 'human_live') return 'live human answered — disqualified';
  if (probe.call_type === 'answering_service') return 'human answering service detected — replacement opportunity';
  if (probe.call_type === 'inconclusive') return `probe inconclusive (${probe.reason || 'unclear'}) — retry eligible`;
  return `probe status: ${probe.status || 'unknown'}`;
}

// ─── DB dedup gate ─────────────────────────────────────────────────────────────

function dedupGateDB({ leads, clientId }) {
  if (!clientId) return { passed: leads, dedupRejected: [] };

  const passed = [];
  const dedupRejected = [];

  for (const lead of leads) {
    const phone = normalizePhone(lead.phone);

    if (phone) {
      // Already pushed to GHL
      const inGHL = db.prepare(
        'SELECT 1 FROM ghl_contacts WHERE client_id = ? AND normalized_phone = ?'
      ).get(clientId, phone);
      if (inGHL) {
        dedupRejected.push({ ...lead, reason: 'already_in_ghl_contacts' });
        continue;
      }

      // Permanently excluded (exhausted retries or invalid number)
      const permExcluded = db.prepare(`
        SELECT 1 FROM voice_probe_attempts
        WHERE client_id = ? AND phone = ? AND status IN ('exhausted', 'invalid')
      `).get(clientId, lead.phone || '');
      if (permExcluded) {
        dedupRejected.push({ ...lead, reason: 'probe_exhausted_or_invalid' });
        continue;
      }

      // Has a definitive result in last 30 days (no_answer is definitive — phone pain confirmed)
      const definitiveProbe = db.prepare(`
        SELECT 1 FROM voice_probe_attempts
        WHERE client_id = ? AND phone = ?
        AND date(started_at) > date('now', '-30 days')
        AND call_type IN ('no_answer', 'live_answer', 'voicemail', 'human_voicemail', 'human_live', 'answering_service', 'ai_detected')
      `).get(clientId, lead.phone || '');
      if (definitiveProbe) {
        dedupRejected.push({ ...lead, reason: 'already_probed_definitive_result' });
        continue;
      }

      // Inconclusive retries — allow up to 3 attempts, then auto-exhaust
      const inconclusiveCount = db.prepare(`
        SELECT COUNT(*) as cnt FROM voice_probe_attempts
        WHERE client_id = ? AND phone = ?
        AND date(started_at) > date('now', '-30 days')
        AND (call_type = 'inconclusive' OR status IN ('timeout', 'error'))
      `).get(clientId, lead.phone || '')?.cnt || 0;
      if (inconclusiveCount >= 3) {
        db.prepare(`
          UPDATE voice_probe_attempts SET status = 'exhausted'
          WHERE client_id = ? AND phone = ? AND status NOT IN ('exhausted', 'invalid')
        `).run(clientId, lead.phone || '');
        dedupRejected.push({ ...lead, reason: 'probe_exhausted_after_3_inconclusive' });
        continue;
      }

      // Operator rejected in review queue
      const opRejected = db.prepare(
        "SELECT 1 FROM lead_review_items WHERE client_id = ? AND status = 'rejected' AND phone = ?"
      ).get(clientId, lead.phone || '');
      if (opRejected) {
        dedupRejected.push({ ...lead, reason: 'operator_rejected' });
        continue;
      }

      // Pending in review queue (already queued, don't duplicate)
      const pending = db.prepare(
        "SELECT 1 FROM lead_review_items WHERE client_id = ? AND status = 'pending' AND phone = ?"
      ).get(clientId, lead.phone || '');
      if (pending) {
        dedupRejected.push({ ...lead, reason: 'already_pending_review' });
        continue;
      }
    }

    passed.push(lead);
  }

  return { passed, dedupRejected };
}

// ─── City / criteria helpers ──────────────────────────────────────────────────

/**
 * Reads Linda's MEMORY.md and returns the next unprocessed city, or null.
 */
// Canadian province → top cities by population
const CANADA_PROVINCE_CITIES = {
  ON: ['Toronto','Ottawa','Mississauga','Brampton','Hamilton','London','Markham','Vaughan'],
  BC: ['Vancouver','Surrey','Burnaby','Richmond','Kelowna','Abbotsford','Coquitlam','Langley'],
  QC: ['Montreal','Quebec City','Laval','Gatineau','Longueuil','Sherbrooke','Saguenay','Lévis'],
  AB: ['Calgary','Edmonton','Red Deer','Lethbridge','St. Albert','Medicine Hat','Grande Prairie','Airdrie'],
  MB: ['Winnipeg','Brandon','Steinbach','Thompson','Portage la Prairie'],
  SK: ['Saskatoon','Regina','Prince Albert','Moose Jaw','Swift Current'],
  NS: ['Halifax','Dartmouth','Sydney','Truro','New Glasgow'],
  NB: ['Moncton','Saint John','Fredericton','Miramichi','Edmundston'],
  NL: ['St. John\'s','Mount Pearl','Corner Brook','Conception Bay South','Grand Falls-Windsor'],
  PE: ['Charlottetown','Summerside','Stratford','Cornwall','Montague'],
  NT: ['Yellowknife','Hay River','Inuvik','Fort Smith','Behchokǫ̀'],
  YT: ['Whitehorse','Dawson City','Watson Lake','Haines Junction','Carmacks'],
  NU: ['Iqaluit','Rankin Inlet','Arviat','Baker Lake','Cambridge Bay'],
};

const CANADA_PROVINCE_NAME_TO_ABBR = {
  ontario:'ON', 'british columbia':'BC', quebec:'QC', alberta:'AB',
  manitoba:'MB', saskatchewan:'SK', 'nova scotia':'NS', 'new brunswick':'NB',
  'newfoundland and labrador':'NL', 'newfoundland':'NL', 'prince edward island':'PE',
  'northwest territories':'NT', yukon:'YT', nunavut:'NU',
};

// Static fallback city list per state (top cities by population, used when Tavily is unavailable)
const STATE_CITIES = {
  AL:['Birmingham','Montgomery','Huntsville','Mobile','Tuscaloosa'],
  AK:['Anchorage','Fairbanks','Juneau','Sitka','Ketchikan'],
  AZ:['Phoenix','Tucson','Mesa','Chandler','Scottsdale'],
  AR:['Little Rock','Fort Smith','Fayetteville','Springdale','Jonesboro'],
  CA:['Los Angeles','San Diego','San Jose','San Francisco','Fresno','Sacramento','Long Beach','Oakland'],
  CO:['Denver','Colorado Springs','Aurora','Fort Collins','Lakewood'],
  CT:['Bridgeport','New Haven','Hartford','Stamford','Waterbury'],
  DE:['Wilmington','Dover','Newark','Middletown','Smyrna'],
  FL:['Jacksonville','Miami','Tampa','Orlando','St. Petersburg'],
  GA:['Atlanta','Augusta','Columbus','Macon','Savannah'],
  HI:['Honolulu','Pearl City','Hilo','Kailua','Waipahu'],
  ID:['Boise','Meridian','Nampa','Idaho Falls','Pocatello'],
  IL:['Chicago','Aurora','Naperville','Joliet','Rockford'],
  IN:['Indianapolis','Fort Wayne','Evansville','South Bend','Carmel'],
  IA:['Des Moines','Cedar Rapids','Davenport','Sioux City','Iowa City'],
  KS:['Wichita','Overland Park','Kansas City','Olathe','Topeka'],
  KY:['Louisville','Lexington','Bowling Green','Owensboro','Covington'],
  LA:['New Orleans','Baton Rouge','Shreveport','Metairie','Lafayette'],
  ME:['Portland','Lewiston','Bangor','South Portland','Auburn'],
  MD:['Baltimore','Columbia','Germantown','Silver Spring','Waldorf'],
  MA:['Boston','Worcester','Springfield','Lowell','Cambridge'],
  MI:['Detroit','Grand Rapids','Warren','Sterling Heights','Lansing'],
  MN:['Minneapolis','Saint Paul','Rochester','Duluth','Bloomington'],
  MS:['Jackson','Gulfport','Southaven','Hattiesburg','Biloxi'],
  MO:['Kansas City','Saint Louis','Springfield','Columbia','Independence'],
  MT:['Billings','Missoula','Great Falls','Bozeman','Butte'],
  NE:['Omaha','Lincoln','Bellevue','Grand Island','Kearney'],
  NV:['Las Vegas','Henderson','Reno','North Las Vegas','Sparks'],
  NH:['Manchester','Nashua','Concord','Derry','Dover'],
  NJ:['Newark','Jersey City','Paterson','Elizabeth','Edison'],
  NM:['Albuquerque','Las Cruces','Rio Rancho','Santa Fe','Roswell'],
  NY:['New York City','Buffalo','Rochester','Yonkers','Syracuse'],
  NC:['Charlotte','Raleigh','Greensboro','Durham','Winston-Salem'],
  ND:['Fargo','Bismarck','Grand Forks','Minot','West Fargo'],
  OH:['Columbus','Cleveland','Cincinnati','Toledo','Akron'],
  OK:['Oklahoma City','Tulsa','Norman','Broken Arrow','Lawton'],
  OR:['Portland','Salem','Eugene','Gresham','Hillsboro'],
  PA:['Philadelphia','Pittsburgh','Allentown','Erie','Reading'],
  RI:['Providence','Cranston','Warwick','Pawtucket','East Providence'],
  SC:['Columbia','Charleston','North Charleston','Mount Pleasant','Rock Hill'],
  SD:['Sioux Falls','Rapid City','Aberdeen','Brookings','Watertown'],
  TN:['Memphis','Nashville','Knoxville','Chattanooga','Clarksville'],
  TX:['Houston','San Antonio','Dallas','Austin','Fort Worth','El Paso','Arlington','Corpus Christi'],
  UT:['Salt Lake City','West Valley City','Provo','West Jordan','Orem'],
  VT:['Burlington','South Burlington','Rutland','Barre','Montpelier'],
  VA:['Virginia Beach','Norfolk','Chesapeake','Richmond','Newport News'],
  WA:['Seattle','Spokane','Tacoma','Vancouver','Bellevue'],
  WV:['Charleston','Huntington','Morgantown','Parkersburg','Wheeling'],
  WI:['Milwaukee','Madison','Green Bay','Kenosha','Racine'],
  WY:['Cheyenne','Casper','Laramie','Gillette','Rock Springs'],
};

// Full state name → abbreviation map (covers how the onboarding UI stores Target States)
const STATE_NAME_TO_ABBR = {
  alabama:'AL', alaska:'AK', arizona:'AZ', arkansas:'AR', california:'CA',
  colorado:'CO', connecticut:'CT', delaware:'DE', florida:'FL', georgia:'GA',
  hawaii:'HI', idaho:'ID', illinois:'IL', indiana:'IN', iowa:'IA',
  kansas:'KS', kentucky:'KY', louisiana:'LA', maine:'ME', maryland:'MD',
  massachusetts:'MA', michigan:'MI', minnesota:'MN', mississippi:'MS', missouri:'MO',
  montana:'MT', nebraska:'NE', nevada:'NV', 'new hampshire':'NH', 'new jersey':'NJ',
  'new mexico':'NM', 'new york':'NY', 'north carolina':'NC', 'north dakota':'ND',
  ohio:'OH', oklahoma:'OK', oregon:'OR', pennsylvania:'PA', 'rhode island':'RI',
  'south carolina':'SC', 'south dakota':'SD', tennessee:'TN', texas:'TX', utah:'UT',
  vermont:'VT', virginia:'VA', washington:'WA', 'west virginia':'WV',
  wisconsin:'WI', wyoming:'WY',
};

/**
 * Given a block of text from the Target States MEMORY.md section,
 * returns an array of state abbreviations (deduped, valid, in input order).
 * Handles "TX, FL", "Texas, Florida", or mixed "Texas, FL, Georgia".
 * Tokenizes by comma first so each token is resolved independently — preserving the order the user typed.
 */
function resolveStateAbbreviations(text) {
  const found = [];
  const seen = new Set();

  const tokens = text.split(/[,;]+/).map(t => t.trim()).filter(Boolean);
  for (const token of tokens) {
    // Try 2-letter abbreviation — check US states and Canadian provinces
    const abbrMatch = token.match(/^([A-Z]{2})$/);
    if (abbrMatch) {
      const abbr = abbrMatch[1];
      if ((STATE_CITIES[abbr] || CANADA_PROVINCE_CITIES[abbr]) && !seen.has(abbr)) {
        found.push(abbr);
        seen.add(abbr);
      }
      continue;
    }
    // Try full name — check US states then Canadian provinces
    const abbr = STATE_NAME_TO_ABBR[token.toLowerCase()] || CANADA_PROVINCE_NAME_TO_ABBR[token.toLowerCase()];
    if (abbr && !seen.has(abbr)) { found.push(abbr); seen.add(abbr); }
  }

  return found;
}

function pickNextCity({ workspacePath }) {
  const memPath = path.join(resolveWorkspacePath(workspacePath), 'agents', 'lead-gen-agent', 'MEMORY.md');
  if (!fs.existsSync(memPath)) return null;
  const content = fs.readFileSync(memPath, 'utf8');

  // Parse Cities Searched section for already-done cities
  const searchedMatch = content.match(/##\s*Cities Searched[\s\S]*?(?=##|$)/i);
  const searchedSection = searchedMatch ? searchedMatch[0] : '';
  const searchedCities = new Set();
  for (const line of searchedSection.split('\n')) {
    const cols = line.split('|').map(s => s.trim()).filter(Boolean);
    if (cols.length >= 2 && cols[0].toLowerCase() !== 'city') {
      searchedCities.add(`${cols[0].toLowerCase()}|${cols[1].toLowerCase()}`);
    }
  }

  // Parse City Queue section
  const queueMatch = content.match(/##\s*City Queue[\s\S]*?(?=##|$)/i);
  if (queueMatch) {
    const queueSection = queueMatch[0];
    for (const line of queueSection.split('\n')) {
      const cols = line.split('|').map(s => s.trim()).filter(Boolean);
      if (cols.length < 2) continue;
      const city = cols[0];
      const state = cols[1];
      if (!city || city.toLowerCase() === 'city') continue;
      if (line.includes('✓') || line.toLowerCase().includes('done') || line.toLowerCase().includes('searched')) continue;
      const key = `${city.toLowerCase()}|${state.toLowerCase()}`;
      if (!searchedCities.has(key)) {
        return { city, state };
      }
    }
  }

  // Queue exhausted or empty — check Target States for a state to build a queue from
  const statesMatch = content.match(/##\s*Target States[\s\S]*?(?=##|$)/i);
  if (statesMatch) {
    const statesText = statesMatch[0]
      .split('\n')
      .filter(line => { const t = line.trim(); return t && !t.startsWith('#') && !t.startsWith('_') && t !== '---'; })
      .join(', ');
    const resolvedAbbrs = resolveStateAbbreviations(statesText);
    for (const stateAbbr of resolvedAbbrs) {
      const cities = STATE_CITIES[stateAbbr] || CANADA_PROVINCE_CITIES[stateAbbr] || [];
      const firstUnused = cities.find(c => !searchedCities.has(`${c.toLowerCase()}|${stateAbbr.toLowerCase()}`));
      if (firstUnused) {
        return { city: firstUnused, state: stateAbbr, queueNeedsBuild: true, allStateCities: cities };
      }
    }
  }

  // All configured states exhausted (or none set) — Linda picks the next US state automatically.
  // Ordered by population so highest-density markets come first.
  const STATE_PRIORITY = [
    'CA','TX','FL','NY','PA','IL','OH','GA','NC','MI',
    'NJ','VA','WA','AZ','TN','MA','IN','MO','MD','CO',
    'WI','MN','SC','AL','LA','KY','OR','OK','CT','UT',
    'IA','NV','AR','MS','KS','NM','NE','ID','WV','HI',
    'NH','ME','RI','MT','DE','SD','ND','AK','VT','WY',
  ];
  for (const stateAbbr of STATE_PRIORITY) {
    const cities = STATE_CITIES[stateAbbr] || [];
    const firstUnused = cities.find(c => !searchedCities.has(`${c.toLowerCase()}|${stateAbbr.toLowerCase()}`));
    if (firstUnused) {
      // Write this state into MEMORY.md Target States so it's logged permanently.
      // Guard against duplicate writes when multiple niches both hit this fallback on the same night.
      const alreadyListed = new RegExp(`##\\s*Target States[\\s\\S]*?\\b${stateAbbr}\\b`, 'i').test(content);
      if (!alreadyListed) {
        const newContent = content.match(/##\s*Target States/i)
          ? content.replace(
              /(##\s*Target States[\s\S]*?)(##|$)/i,
              (_, block, next) => block.trimEnd() + `\n${stateAbbr}\n\n` + next
            )
          : content + `\n\n## Target States\n\n_(Linda auto-selected — ordered by population)_\n\n${stateAbbr}\n`;
        fs.writeFileSync(memPath, newContent, 'utf8');
      }
      return { city: firstUnused, state: stateAbbr, queueNeedsBuild: true, allStateCities: cities };
    }
  }

  return null;
}

/**
 * Writes a full city list for a state into Linda's MEMORY.md City Queue section.
 */
function writeCityQueueToMemory({ workspacePath, state, cities }) {
  const memPath = path.join(resolveWorkspacePath(workspacePath), 'agents', 'lead-gen-agent', 'MEMORY.md');
  if (!fs.existsSync(memPath)) return;
  let content = fs.readFileSync(memPath, 'utf8');

  const tableHeader = `| City | State | Status |\n|------|-------|--------|\n`;
  const rows = cities.map(c => `| ${c} | ${state} | pending |`).join('\n');
  const newQueueBlock = `## City Queue\n\n${tableHeader}${rows}\n`;

  if (content.match(/##\s*City Queue/i)) {
    content = content.replace(/##\s*City Queue[\s\S]*?(?=##|$)/i, newQueueBlock + '\n');
  } else {
    content += `\n\n${newQueueBlock}`;
  }
  atomicWriteFile(memPath, content);
}

/**
 * Reads Lead Criteria Override from MEMORY.md and parses numeric thresholds.
 */
function parseCriteria(workspacePath) {
  const defaults = { minReviews: 15, minRating: 3.5, minScore: 3, blacklist: [] };
  const memPath = path.join(resolveWorkspacePath(workspacePath), 'agents', 'lead-gen-agent', 'MEMORY.md');
  if (!fs.existsSync(memPath)) return defaults;
  const content = fs.readFileSync(memPath, 'utf8');
  const section = content.match(/##\s*Lead Criteria Override[\s\S]*?(?=##|$)/i);
  if (!section) return defaults;

  const text = section[0];
  const minReviewsMatch = text.match(/min.*?reviews?[^\d]*(\d+)/i);
  const minRatingMatch  = text.match(/min.*?rating[^\d]*([\d.]+)/i);
  const minScoreMatch   = text.match(/min.*?score[^\d]*(\d+)/i);
  const blacklistMatch  = text.match(/blacklist[^:]*:[^\n]*([^\n]+)/i);

  return {
    minReviews: minReviewsMatch ? parseInt(minReviewsMatch[1])   : defaults.minReviews,
    minRating:  minRatingMatch  ? parseFloat(minRatingMatch[1])  : defaults.minRating,
    minScore:   minScoreMatch   ? parseInt(minScoreMatch[1])     : defaults.minScore,
    blacklist:  blacklistMatch
      ? blacklistMatch[1].split(/[,;]/).map(s => s.trim()).filter(Boolean)
      : defaults.blacklist,
  };
}

// ─── Stage 1: buildQueries ────────────────────────────────────────────────────

function buildQueries({ niche, city, state }) {
  const base = `${niche} ${city} ${state}`;
  return [
    base,
    `${niche} near ${city} ${state}`,
    `best ${niche} ${city} ${state}`,
    `${niche} services ${city}`,
  ];
}

// ─── Stage 2: scrapeSource ────────────────────────────────────────────────────

async function scrapeViaApify({ query, maxResults, apifyToken, country = 'us', location = '' }) {
  const limit = Math.min(maxResults, 200);

  // Split compound query like "HVAC Toronto ON" into search term + location
  // If a location string is provided separately, use just the niche as search term
  const searchTerm = location ? query.split(' ')[0] : query;
  const locationQuery = location || '';

  const body = {
    searchStringsArray:         [searchTerm],
    maxCrawledPlacesPerSearch:  limit,
    language:                   'en',
    countryCode:                (country || 'us').toLowerCase(),
    includeWebResults:          false,
    scrapeContacts:             false,
    maxReviews:                 75,
  };
  if (locationQuery) body.locationQuery = locationQuery;

  const runResp = await fetch(
    `https://api.apify.com/v2/acts/compass~crawler-google-places/runs?token=${apifyToken}&waitForFinish=180`,
    {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(200000),
    }
  );
  if (!runResp.ok) throw new Error(`Apify run failed: ${runResp.status} ${await runResp.text()}`);
  const run = await runResp.json();
  const datasetId = run.data?.defaultDatasetId;
  if (!datasetId) throw new Error('Apify run returned no datasetId');

  const itemsResp = await fetch(
    `https://api.apify.com/v2/datasets/${datasetId}/items?token=${apifyToken}&format=json&limit=${limit}`,
    { signal: AbortSignal.timeout(30000) }
  );
  if (!itemsResp.ok) throw new Error(`Apify dataset fetch failed: ${itemsResp.status}`);
  const items = await itemsResp.json();

  // Normalize Apify fields to match Outscraper shape the rest of the pipeline expects
  return items.map(p => ({
    name:            p.title        || '',
    phone:           p.phone        || '',
    site:            p.website      || '',
    rating:          p.totalScore   || 0,
    reviews:         p.reviewsCount || 0,
    reviews_data:    (p.reviews || []).map(r => ({ review_text: r.text || '' })),
    business_status: p.businessStatus || 'OPERATIONAL',
    full_address:    p.address      || '',
    categories:      p.categoryName || '',
  }));
}

async function scrapeSource({ query, location, env, maxResults = 100, niche = '', cachedPlaces = null, country = 'us' }) {
  let places;

  if (cachedPlaces) {
    places = cachedPlaces;
  } else if (env.OUTSCRAPER_API_KEY) {
    const limit = Math.min(Math.floor(parseInt(maxResults) || 100), 200);
    const encodedQuery = encodeURIComponent(query);
    const encodedLoc   = encodeURIComponent(location);
    const url = `https://api.app.outscraper.com/maps/search-v3?query=${encodedQuery}&location=${encodedLoc}&limit=${limit}&reviewsLimit=75&language=en&async=false`;

    const resp = await fetch(url, { headers: { 'X-API-KEY': env.OUTSCRAPER_API_KEY } });
    if (!resp.ok) {
      const errText = await resp.text();
      if (env.APIFY_API_TOKEN) {
        console.warn(`[scrapeSource] Outscraper ${resp.status} — falling back to Apify. Error: ${errText}`);
        places = await scrapeViaApify({ query, maxResults, apifyToken: env.APIFY_API_TOKEN, country, location });
      } else {
        throw new Error(`OutScraper error ${resp.status}: ${errText}`);
      }
    } else {
      const data = await resp.json();
      places = [];
      if (data.data) {
        const first = data.data[0];
        places = Array.isArray(first) ? first : data.data;
      }
    }
  } else if (env.APIFY_API_TOKEN) {
    places = await scrapeViaApify({ query, maxResults, apifyToken: env.APIFY_API_TOKEN, country });
  } else {
    throw new Error('No scraper configured — set OUTSCRAPER_API_KEY or APIFY_API_TOKEN');
  }

  const badCategoryRe = NICHE_CATEGORY_POLICY[niche] || DEFAULT_BAD_CATEGORIES;
  const rawLeads = [];
  const hardRejected = [];

  for (const p of places) {
    const name        = p.name || '';
    const phone       = p.phone || p.phone_number || '';
    const website     = p.site || p.website || '';
    const rating      = parseFloat(p.rating) || 0;
    const reviewCount = parseInt(p.reviews) || parseInt(p.reviews_count) || 0;
    const status      = p.business_status || p.status || '';
    const address     = p.full_address || p.address || '';

    // Hard rejection checks — each gets an explicit reason
    if (!website) {
      hardRejected.push({ name, phone, website, address, rating, reviewCount, reason: 'no_website' });
      continue;
    }
    if (BAD_DOMAINS.test(website)) {
      hardRejected.push({ name, phone, website, address, rating, reviewCount, reason: 'directory_site' });
      continue;
    }
    const categoryStr = [p.categories, p.type, p.subtypes].filter(Boolean).join(' ');
    if (categoryStr && badCategoryRe.test(categoryStr)) {
      hardRejected.push({ name, phone, website, address, rating, reviewCount, categories: categoryStr || null, reason: 'wrong_category' });
      continue;
    }
    if (reviewCount < 15) {
      hardRejected.push({ name, phone, website, address, rating, reviewCount, reason: 'too_few_reviews' });
      continue;
    }
    if (rating < 3.5) {
      hardRejected.push({ name, phone, website, address, rating, reviewCount, reason: 'low_rating' });
      continue;
    }
    if (status && status !== 'OPERATIONAL') {
      hardRejected.push({ name, phone, website, address, rating, reviewCount, reason: 'not_operational' });
      continue;
    }
    const nicheBlacklist = NICHE_BUSINESS_BLACKLIST[niche] || null;
    if (nicheBlacklist && nicheBlacklist.test(name)) {
      hardRejected.push({ name, phone, website, address, rating, reviewCount, reason: 'niche_blacklist' });
      continue;
    }
    if (!phone) {
      hardRejected.push({ name, phone, website, address, rating, reviewCount, reason: 'no_phone' });
      continue;
    }

    // Compute pain score from reviews
    const reviewTexts = (p.reviews_data || []).map(r => r.review_text || '').filter(Boolean);
    let bestPain = null;
    let bestQuote = '';
    for (const txt of reviewTexts) {
      const hit = scorePain(txt);
      if (hit && (!bestPain || (hit.tier === 'high' && bestPain.tier !== 'high'))) {
        bestPain = hit;
        bestQuote = txt.slice(0, 120);
      }
    }
    const phonePainCount = countPhonePainReviews(reviewTexts);

    const score = calcScore(rating, reviewCount, bestPain);

    rawLeads.push({
      name,
      phone,
      website,
      domain: extractDomain(website),
      address,
      city: p.city || '',
      state: p.state || p.us_state || '',
      rating,
      reviewCount,
      score,
      hot: bestPain?.tier === 'high' || score >= 6,
      painQuote: bestQuote || null,
      painTier: bestPain?.tier || null,
      phonePainCount,
      placeId: p.place_id || p.google_id || null,
      categories: p.categories || p.type || null,
      gmbEmail: p.email || p.emails_from_website || null,
    });
  }

  return { rawLeads, hardRejected, totalScraped: places.length, sourcePlaces: places };
}

// ─── Stage 3: normalizeAndDedupe ──────────────────────────────────────────────

function normalizeAndDedupe({ rawLeads, workspacePath, city, state }) {
  // Build set of domains seen in prior runs
  const seenDomains = new Set();
  try {
    const runsDir = path.join(resolveWorkspacePath(workspacePath), 'runs');
    if (fs.existsSync(runsDir)) {
      const runDirs = fs.readdirSync(runsDir).filter(d =>
        fs.statSync(path.join(runsDir, d)).isDirectory()
      );
      for (const runDir of runDirs) {
        const normFile = path.join(runsDir, runDir, 'normalized_leads.json');
        if (fs.existsSync(normFile)) {
          try {
            const leads = JSON.parse(fs.readFileSync(normFile, 'utf8'));
            if (Array.isArray(leads)) {
              for (const l of leads) {
                if (l.domain) seenDomains.add(l.domain.toLowerCase());
              }
            }
          } catch {}
        }
      }
    }
  } catch {}

  const normalizedLeads = [];
  const duplicates = [];

  for (const lead of rawLeads) {
    const domain = (lead.domain || '').toLowerCase();
    if (domain && seenDomains.has(domain)) {
      duplicates.push({ ...lead, reason: 'already_seen_in_prior_run' });
    } else {
      if (domain) seenDomains.add(domain); // track within this run too
      normalizedLeads.push({
        ...lead,
        city:  lead.city  || city,
        state: lead.state || state,
      });
    }
  }

  return { normalizedLeads, duplicates };
}

// ─── Stage 4: ruleFilter ──────────────────────────────────────────────────────

function ruleFilter({ normalizedLeads, criteria }) {
  const passed = [];
  const rejected = [];

  for (const lead of normalizedLeads) {
    if (lead.reviewCount < criteria.minReviews) {
      rejected.push({ ...lead, rejectionReason: `too_few_reviews (${lead.reviewCount} < ${criteria.minReviews})` });
      continue;
    }
    if (lead.rating < criteria.minRating) {
      rejected.push({ ...lead, rejectionReason: `low_rating (${lead.rating} < ${criteria.minRating})` });
      continue;
    }
    if (criteria.blacklist && criteria.blacklist.length > 0) {
      const nameL = (lead.name || '').toLowerCase();
      const blacklisted = criteria.blacklist.find(b => nameL.includes(b.toLowerCase()));
      if (blacklisted) {
        rejected.push({ ...lead, rejectionReason: `blacklisted (${blacklisted})` });
        continue;
      }
    }
    passed.push(lead);
  }

  return { passed, rejected };
}

// ─── Internal enrichment helpers ──────────────────────────────────────────────

async function checkAiSignals(website, { htmlFixtures, urlFixtures, browser } = {}) {
  const domain = extractDomain(website);

  const pagesToCheck = [...new Set([
    `https://${domain}/`,
    website,
    `https://${domain}/contact`,
    `https://${domain}/contact-us`,
    `https://${domain}/about`,
    `https://${domain}/about-us`,
    `https://${domain}/services`,
  ])];

  const fixtureHtml  = (htmlFixtures && htmlFixtures[domain]) || null;
  const fixtureUrls  = (urlFixtures  && urlFixtures[domain])  || null;
  const { scanPage } = browser ? require('./browserScanner') : {};

  // Per-page: collect { html, interceptedUrls } from static fetch + optional browser scan.
  // Static always runs first. Browser adds intercepted network URLs on top.
  const pageScans = [];

  for (const url of pagesToCheck) {
    if (fixtureHtml !== null) {
      // Fixture mode — deterministic, no network calls.
      pageScans.push({ url, html: fixtureHtml, interceptedUrls: fixtureUrls || [] });
      continue;
    }

    // Stage A: static HTML fetch (always).
    let staticHtml = '';
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; bot/1.0)' },
        redirect: 'follow',
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) staticHtml = await res.text();
    } catch { /* leave empty */ }

    // Short-circuit: if static HTML already matched a Tier 0 or Tier 1 signal, skip the
    // browser scan for this page — Tier 0 hard-excludes regardless; Tier 1 routes to
    // needs_review regardless. The browser scan is only useful when static finds nothing.
    // Known trade-off: if static matched Tier 1 signal A, any additional Tier 1 signals
    // that only appear in the browser-rendered DOM (e.g., a second GTM-injected vendor)
    // will not be collected for this page. Routing is unaffected; evidence set may be
    // incomplete for multi-vendor pages. Accepted for performance.
    const staticHitsTier0 = staticHtml && AI_HARD_EXCLUDE.some(sig => sig.patterns.some(p => p.test(staticHtml)));
    const staticHitsTier1 = staticHtml && AI_TIER1.some(sig => sig.patterns.some(p => p.test(staticHtml)));

    // Stage B: browser deep scan (when available and static scan didn't already match).
    // Browser-rendered HTML is a superset of static, so we prefer it when successful.
    // Intercepted URLs expose GTM-injected / SPA-loaded / lazy scripts invisible in HTML.
    let html = staticHtml;
    let interceptedUrls = [];
    if (browser && !staticHitsTier0 && !staticHitsTier1) {
      const result = await scanPage(browser, url).catch(() => null);
      if (result && !result.blocked && result.html) {
        html = result.html;
        interceptedUrls = result.allUrls;
      }
    }

    pageScans.push({ url, html, interceptedUrls });
  }

  try {
    const combinedHtml = pageScans.map(p => p.html).join('\n');
    const textTier1Phrases = [
      // AI/automated answering — explicit
      'ai receptionist', 'ai answering', 'ai-powered answering', 'automated answering',
      // Virtual/live answering services — human or AI, business already has phone coverage
      'virtual receptionist', '24/7 answering', '24/7 live answering',
      'live answering service', 'after hours answering', 'after-hours answering',
    ];
    const textHardExclude = textTier1Phrases.filter(s => combinedHtml.toLowerCase().includes(s));

    const hardSignals   = [];
    const tier1Evidence = [];
    const tier2Flags    = [];

    for (const { url, html, interceptedUrls } of pageScans) {
      // Scan HTML piece — sourceType 'html'
      if (html) {
        for (const sig of AI_HARD_EXCLUDE) {
          if (!hardSignals.includes(sig.name) && sig.patterns.find(p => p.test(html))) {
            hardSignals.push(sig.name);
          }
        }
        for (const sig of AI_TIER1) {
          if (!tier1Evidence.some(e => e.tool === sig.name)) {
            const matched = sig.patterns.find(p => p.test(html));
            if (matched) {
              tier1Evidence.push({
                tool:           sig.name,
                tier:           1,
                sourcePage:     url,
                matchedPattern: matched.source,
                sourceType:     'html',
                matchedValue:   (html.match(matched) || [''])[0].slice(0, 200),
              });
            }
          }
        }
      }

      // Scan intercepted network URLs — sourceType 'network'
      if (interceptedUrls.length) {
        const urlCorpus = interceptedUrls.join('\n');
        for (const sig of AI_HARD_EXCLUDE) {
          if (!hardSignals.includes(sig.name) && sig.patterns.find(p => p.test(urlCorpus))) {
            hardSignals.push(sig.name);
          }
        }
        for (const sig of AI_TIER1) {
          if (!tier1Evidence.some(e => e.tool === sig.name)) {
            const matched = sig.patterns.find(p => p.test(urlCorpus));
            if (matched) {
              const matchingUrl = interceptedUrls.find(u => matched.test(u)) || '';
              tier1Evidence.push({
                tool:           sig.name,
                tier:           1,
                sourcePage:     url,
                matchedPattern: matched.source,
                sourceType:     'network',
                matchedValue:   matchingUrl.slice(0, 200),
              });
            }
          }
        }
      }
    }

    // Generic external widget detection — vendor-agnostic.
    // Any request from a non-business, non-infrastructure domain whose path looks like
    // a chat/AI/messaging widget loader is a Tier 1 signal, regardless of vendor name.
    const INFRA_DOMAINS = new Set([
      'google.com', 'googleapis.com', 'gstatic.com', 'googletagmanager.com',
      'facebook.com', 'facebook.net', 'fbcdn.net',
      'jquery.com', 'cloudflare.com', 'cdnjs.com', 'jsdelivr.net', 'unpkg.com',
      'bootstrapcdn.com', 'fontawesome.com', 'fonts.googleapis.com',
      'analytics.google.com', 'doubleclick.net', 'googlesyndication.com',
      'hotjar.com', 'mouseflow.com', 'clarity.ms',
      'youtube.com', 'ytimg.com', 'vimeo.com',
      'stripe.com', 'paypal.com', 'square.com',
      'userway.org',        // accessibility widget — not AI
      'accessibe.com',      // accessibility widget — not AI
      'equalweb.com',       // accessibility widget — not AI
    ]);
    const WIDGET_PATH_RE   = /\/(?:widget|chatbot|livechat|chat-widget|webchat|ai-chat|messenger|bot)(?:\/|\.js|\?|$)/i;
    const WIDGET_DOMAIN_RE = /^(?:chat|messenger|webchat|chatbot|livechat|widget)\./i;

    const allIntercepted = pageScans.flatMap(p => p.interceptedUrls);
    for (const u of allIntercepted) {
      if (tier1Evidence.some(e => e.tool === 'external-chat-widget')) break;
      try {
        const parsed  = new URL(u);
        const host    = parsed.hostname.replace(/^www\./, '');
        const isOwn   = host === domain || host.endsWith(`.${domain}`);
        const isInfra = [...INFRA_DOMAINS].some(d => host === d || host.endsWith(`.${d}`));
        if (isOwn || isInfra) continue;
        if (WIDGET_PATH_RE.test(parsed.pathname) || WIDGET_DOMAIN_RE.test(host)) {
          tier1Evidence.push({
            tool:           'external-chat-widget',
            tier:           1,
            sourcePage:     'network',
            matchedPattern: WIDGET_PATH_RE.test(parsed.pathname) ? WIDGET_PATH_RE.source : WIDGET_DOMAIN_RE.source,
            sourceType:     'network',
            matchedValue:   u.slice(0, 200),
          });
        }
      } catch { /* malformed URL — skip */ }
    }

    // Tier 2: combined HTML + URL corpus (detail not needed, leads stay qualified)
    const combinedUrlCorpus = pageScans.flatMap(p => p.interceptedUrls).join('\n');
    const tier2Corpus = combinedHtml + '\n' + combinedUrlCorpus;
    for (const sig of AI_TIER2) {
      if (sig.patterns.some(p => p.test(tier2Corpus))) tier2Flags.push(sig.name);
    }

    const allHardSignals     = [...new Set([...hardSignals, ...textHardExclude])];
    const hardExcluded       = allHardSignals.length > 0;
    // Hard-excluded leads are dropped before CRM — tier1/tier2 are semantically irrelevant.
    const tier1EvidenceFinal = hardExcluded ? [] : tier1Evidence;
    const tier2FlagsFinal    = hardExcluded ? [] : tier2Flags;

    const combinedForAds = pageScans.map(p => p.html).join('\n');
    return {
      hardExcluded,
      hardSignals:      allHardSignals,
      tier1Flags:       tier1EvidenceFinal.map(e => e.tool),
      tier1Evidence:    tier1EvidenceFinal,
      tier2Flags:       tier2FlagsFinal,
      renderedHtml:     combinedForAds,
      adSpend:          detectAdSpend(combinedForAds),
      websiteModernity: detectWebsiteModernity(combinedForAds),
      locationCount:    detectLocationCount(combinedForAds),
      teamSize:         detectTeamSize(combinedForAds),
    };
  } catch {
    return { hardExcluded: false, hardSignals: [], tier1Flags: [], tier1Evidence: [], tier2Flags: [], renderedHtml: '', adSpend: { googleAds: false, facebookPixel: false }, websiteModernity: 0, locationCount: 0, teamSize: 0 };
  }
}

// Email priority tiers — higher index = higher priority.
// Only hard-reject addresses that are provably undeliverable or automated.
// Department emails (service@, contact@, info@) are kept as last-resort for small businesses
// where these are often the owner's actual inbox.
const TRASH_EMAIL_PREFIXES = new Set([
  'noreply', 'no-reply', 'donotreply', 'do-not-reply',
  'postmaster', 'webmaster', 'newsletter', 'mailer-daemon', 'bounce',
]);

function isTrashEmail(email) {
  const local = email.split('@')[0].toLowerCase();
  return TRASH_EMAIL_PREFIXES.has(local);
}

// Priority: personal name > consumer mailbox (Gmail/Yahoo) > owner/manager title > hello/sales > everything else.
// Trash emails are filtered before this runs and never returned.
const EMAIL_PRIORITY = [
  { tier: 5, type: 'personal', pattern: /^[a-z]+[._][a-z]+$/i },                                        // firstname.lastname or firstname_lastname
  { tier: 4, type: 'personal', pattern: /.+@(gmail|yahoo|hotmail|outlook|icloud|me|live|proton)\./i },   // consumer mailbox = owner's personal inbox
  { tier: 3, type: 'personal', pattern: /^(owner|founder|ceo|president|director|manager|operator)@/i }, // explicit title
  { tier: 2, type: 'direct',   pattern: /^(hello|hi|sales|dispatch|book|booking|schedule|team)@/i },    // operational but reachable
  { tier: 1, type: 'personal', pattern: /^[a-z]{2,}@/i },                                               // single-word local — often first name
  { tier: 0, type: 'department', pattern: /^(info|service|services|contact|support|admin|office|billing|accounting|staff|feedback)@/i }, // department inbox — last resort for small businesses
];

function pickBestEmail(emails) {
  // Strip trash and no-reply addresses — never use these for cold outreach
  const candidates = emails.filter(e => !isTrashEmail(e));
  if (!candidates.length) return null;

  let best = null;
  let bestTier = 0;
  for (const email of candidates) {
    for (const { tier, type, pattern } of EMAIL_PRIORITY) {
      if (tier > bestTier && pattern.test(email)) {
        best = { email, emailType: type };
        bestTier = tier;
      }
    }
  }
  // If no pattern matched, take the first non-trash candidate
  if (!best) best = { email: candidates[0], emailType: 'direct' };
  return best;
}

// Anymail Finder — Decision Maker search. Charges 1 credit only if a verified email is found.
async function findViaAnymailFinder(domain, apiKey) {
  try {
    const res = await fetch('https://api.anymailfinder.com/v5.0/search/decision-maker.json', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-KEY': apiKey },
      body:    JSON.stringify({ domain, decision_maker_category: 'ceo' }),
      signal:  AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const email = data?.result?.email || null;
    if (!email || !data?.result?.emailVerified || isTrashEmail(email)) return null;
    return {
      email,
      emailType:  'personal',
      ownerName:  data.result.personFullName || '',
      source:     'anymail-finder',
    };
  } catch {
    return null;
  }
}

async function findOwnerEmail({ website, businessName, city, state, env, gmbEmail, renderedHtml, useEnricher = true, browser = null }) {
  const domain = extractDomain(website);

  // gpt-koda: Try Anymail first because failed searches do not spend credits,
  // and a verified decision-maker email is more valuable than a generic site email.
  const apiKey = env?.ANYMAIL_FINDER_API_KEY || process.env.ANYMAIL_FINDER_API_KEY;
  if (useEnricher && apiKey) {
    const enriched = await findViaAnymailFinder(domain, apiKey);
    if (enriched) return enriched;
  }

  // Step 2: Mine emails from Puppeteer-rendered HTML already collected during AI scan.
  // This gives us JS-rendered content (contact widgets, dynamic forms) at zero extra cost.
  const allEmails = [];
  if (renderedHtml) {
    const found = extractEmails(renderedHtml, domain);
    for (const e of found) {
      if (!allEmails.includes(e)) allEmails.push(e);
    }
  }

  // Step 3: Static fetch of contact pages — fast, works for most normal sites.
  const pagesToFetch = renderedHtml
    ? ['/contact', '/contact-us', '/about', '/about-us', '/team']
    : ['/contact', '/contact-us', '/about', '/about-us', '/team', ''];

  for (const page of pagesToFetch) {
    try {
      const r = await fetch(`https://${domain}${page}`, {
        signal: AbortSignal.timeout(8000),
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' },
      });
      if (r.ok) {
        const found = extractEmails(await r.text(), domain);
        for (const e of found) {
          if (!allEmails.includes(e)) allEmails.push(e);
        }
      }
    } catch {}
  }

  // Step 4: Puppeteer — only if static fetches found nothing.
  // Handles JS-rendered sites where content is built at runtime.
  if (allEmails.length === 0 && browser) {
    const { scanPage } = require('./browserScanner');
    for (const page of pagesToFetch) {
      try {
        const result = await scanPage(browser, `https://${domain}${page}`, 15000).catch(() => null);
        if (result && !result.blocked && result.html) {
          const found = extractEmails(result.html, domain);
          for (const e of found) {
            if (!allEmails.includes(e)) allEmails.push(e);
          }
        }
      } catch {}
      if (allEmails.length > 0) break; // found one — stop scanning
    }
  }

  if (allEmails.length > 0) {
    const picked = pickBestEmail(allEmails);
    if (picked) return { ...picked, ownerName: '', source: renderedHtml ? 'website-rendered' : 'website-page' };
  }

  // Step 5: Scan JS bundles — for SPA sites (React/Vue/Hostinger) where all content
  // is a string inside the compiled JS bundle, never appearing in rendered HTML.
  try {
    const homeHtml = await fetch(`https://${domain}/`, {
      signal: AbortSignal.timeout(8000),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' },
    }).then(r => r.ok ? r.text() : '').catch(() => '');

    const scriptSrcs = [...homeHtml.matchAll(/src=["']([^"']+\.js[^"']*?)["']/gi)]
      .map(m => m[1])
      .filter(s => !s.includes('analytics') && !s.includes('gtm') && !s.includes('google'))
      .slice(0, 3); // only check main bundles, not every third-party script

    for (const src of scriptSrcs) {
      const bundleUrl = src.startsWith('http') ? src : `https://${domain}${src.startsWith('/') ? '' : '/'}${src}`;
      try {
        const bundleText = await fetch(bundleUrl, { signal: AbortSignal.timeout(10000) })
          .then(r => r.ok ? r.text() : '').catch(() => '');
        if (bundleText) {
          const found = extractEmails(bundleText, domain);
          for (const e of found) {
            if (!allEmails.includes(e)) allEmails.push(e);
          }
        }
      } catch {}
    }
  } catch {}

  if (allEmails.length > 0) {
    const picked = pickBestEmail(allEmails);
    if (picked) return { ...picked, ownerName: '', source: 'js-bundle' };
  }

  // GMB email — only if it's not a trash address
  if (gmbEmail && isValidEmailCandidate(gmbEmail, domain) && !isTrashEmail(gmbEmail)) {
    return { email: gmbEmail, emailType: 'direct', ownerName: '', source: 'gmb' };
  }

  return { email: null, emailType: 'not_found', ownerName: '', source: 'none' };
}

// ─── Stage 5: scanAiSignals ───────────────────────────────────────────────────
// AI detection only — email scraping happens after qualify so we don't
// fetch emails for leads that are about to be rejected.

async function scanAiSignals({ passed, signalFixtures, urlFixtures, browser }) {
  const scanned = [];
  for (const lead of passed) {
    let hardExcluded  = false;
    let hardSignals   = [];
    let tier1Flags    = [];
    let tier1Evidence = [];
    let tier2Flags       = [];
    let renderedHtml     = '';
    let adSpend          = { googleAds: false, facebookPixel: false };
    let websiteModernity = 0;
    let locationCount    = 0;
    let teamSize         = 0;

    try {
      const aiResult = await checkAiSignals(lead.website, {
        htmlFixtures: signalFixtures || null,
        urlFixtures:  urlFixtures   || null,
        browser:      browser       || null,
      });
      hardExcluded     = aiResult.hardExcluded;
      hardSignals      = aiResult.hardSignals;
      tier1Flags       = aiResult.tier1Flags;
      tier1Evidence    = aiResult.tier1Evidence;
      tier2Flags       = aiResult.tier2Flags;
      renderedHtml     = aiResult.renderedHtml || '';
      adSpend          = aiResult.adSpend || adSpend;
      websiteModernity = aiResult.websiteModernity || 0;
      locationCount    = aiResult.locationCount    || 0;
      teamSize         = aiResult.teamSize         || 0;
    } catch {}

    scanned.push({ ...lead, hardExcluded, hardSignals, tier1Flags, tier1Evidence, tier2Flags, renderedHtml, adSpend, websiteModernity, locationCount, teamSize });
  }
  return scanned;
}

// ─── Stage 7: enrichEmails ────────────────────────────────────────────────────
// Email scraping runs only on qualified leads — no wasted fetches on rejects.

async function enrichEmails({ qualified, env, browser = null }) {
  const enriched   = [];
  const noContact  = [];

  for (const lead of qualified) {
    let email       = null;
    let emailType   = null;
    let ownerName   = null;
    let emailSource = null;

    try {
      const emailResult = await findOwnerEmail({
        website:      lead.website,
        businessName: lead.name,
        city:         lead.city,
        state:        lead.state,
        env,
        gmbEmail:     lead.gmbEmail || null,
        renderedHtml: lead.renderedHtml || '',
        browser,
      });
      email       = emailResult.email;
      emailType   = emailResult.emailType;
      ownerName   = emailResult.ownerName;
      emailSource = emailResult.source;
    } catch {}

    const hasEmail = email && emailType !== 'not_found';
    const fullLead = { ...lead, email: hasEmail ? email : null, emailType: hasEmail ? emailType : 'not_found', ownerName, emailSource };
    const iScore   = scoreIntent(fullLead);
    // All leads get scored — score/grade/whyThisLead must appear regardless of email
    enriched.push({
      ...fullLead,
      intentScore: iScore,
      intentGrade: intentGradeLabel(iScore),
      whyThisLead: buildWhyThisLead(fullLead),
    });
  }
  return { enriched, noContact };
}

// ─── Stage 6: qualify (deterministic, tiered) ────────────────────────────────
// Tier 0 (hard exclude)  → aiDisqualified  — confirmed voice AI competitor
// Tier 1 (strong signal) → needsReview     — human reviews before CRM push
// Tier 2 (weak signal)   → qualified       — auto-push with flags persisted
// No signal              → qualified

function qualify(enrichedLeads) {
  const qualified      = [];
  const aiDisqualified = [];
  const needsReview    = [];

  for (const lead of enrichedLeads) {
    if (lead.hardExcluded) {
      aiDisqualified.push({
        ...lead,
        qualifies:  false,
        aiReason:   'voice_ai_already_detected',
        aiSignals:  lead.hardSignals,
      });
    } else if ((lead.tier1Flags || []).length > 0) {
      needsReview.push({
        ...lead,
        qualifies:      false,
        reviewTier:     1,
        reviewReason:   'strong_ai_or_automation_signal',
        reviewSignals:  lead.tier1Flags,
        reviewEvidence: lead.tier1Evidence || [],
      });
    } else {
      // tier2Flags stay in qualified — already persisted on the lead object
      // gpt-koda: Single low-cost reason field for GHL automation; no AI copy generation here.
      qualified.push({ ...lead, qualification_reason: buildQualificationReason(lead) });
    }
  }

  return { qualified, aiDisqualified, needsReview };
}

// ─── Stage 7: pushToGHL ───────────────────────────────────────────────────────

async function ghlFetch(url, options) {
  const resp = await fetch(url, options);
  if (resp.status !== 429) return resp;
  await new Promise(r => setTimeout(r, 2000));
  return fetch(url, { ...options, signal: AbortSignal.timeout(15000) });
}

async function pushGHLNote({ apiKey, contactId, lead }) {
  const lines = ['Grove Lead Intelligence'];
  if (lead.city || lead.state) lines.push(`Location: ${[lead.city, lead.state].filter(Boolean).join(', ')}`);
  if (lead.rating || lead.reviewCount) lines.push(`Rating: ${lead.rating ? `${lead.rating} ★` : '—'} (${lead.reviewCount || 0} reviews)`);
  if (lead.intentScore != null) lines.push(`Score: ${lead.intentScore} / Grade: ${lead.intentGrade || '—'}`);
  if (lead.whyThisLead) lines.push(`\nWhy this lead:\n${lead.whyThisLead}`);
  if (lines.length <= 1) return; // nothing useful to post
  try {
    await ghlFetch(`https://rest.gohighlevel.com/v1/contacts/${contactId}/notes/`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: lines.join('\n') }),
      signal: AbortSignal.timeout(10000),
    });
  } catch {}
}

async function searchGHLContact({ apiKey, locationId, email, phone }) {
  const query = email || phone;
  if (!query) return { contact: null, searchFailed: false };
  try {
    // Use the same endpoint pattern as the working ghl_search_contact tool (onboard.js:1144)
    const url = `https://rest.gohighlevel.com/v1/contacts/?locationId=${encodeURIComponent(locationId)}&query=${encodeURIComponent(query)}`;
    const resp = await fetch(url, {
      headers: { 'Authorization': `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) {
      console.warn(`[leadPipeline] GHL search failed HTTP ${resp.status} — will attempt create`);
      return { contact: null, searchFailed: true, searchError: `HTTP ${resp.status}` };
    }
    const data = await resp.json();
    const contacts = data?.contacts || [];
    return { contact: contacts.length > 0 ? contacts[0] : null, searchFailed: false };
  } catch (err) {
    console.warn(`[leadPipeline] GHL search error — will attempt create: ${err.message}`);
    return { contact: null, searchFailed: true, searchError: err.message };
  }
}

async function carrierLookup({ phone, env }) {
  const sid   = env.TWILIO_ACCOUNT_SID   || process.env.TWILIO_ACCOUNT_SID;
  const token = env.TWILIO_AUTH_TOKEN     || process.env.TWILIO_AUTH_TOKEN;
  if (!sid || !token || !phone) return 'unknown';
  const raw = phone.replace(/\D/g, '');
  const e164 = raw.length === 10 ? `+1${raw}` : raw.length === 11 && raw.startsWith('1') ? `+${raw}` : phone;
  try {
    // Lookup v2 — accurate VoIP/mobile/landline detection
    const resp = await fetch(`https://lookups.twilio.com/v2/PhoneNumbers/${encodeURIComponent(e164)}?Fields=line_type_intelligence`, {
      headers: { 'Authorization': `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) return 'unknown';
    const data = await resp.json();
    const lineType = data?.line_type_intelligence?.type || 'unknown';
    // v2 returns 'mobile', 'landline', 'voip', 'nonFixedVoip', 'tollFree', 'unknown'
    return lineType === 'mobile' ? 'mobile' : lineType === 'unknown' ? 'unknown' : 'landline';
  } catch { return 'unknown'; }
}

async function carrierLookupBatch({ phones, env }) {
  const results = [];
  const batchSize = 10;
  for (let i = 0; i < phones.length; i += batchSize) {
    const batch = phones.slice(i, i + batchSize);
    const batchResults = await Promise.all(batch.map(phone => carrierLookup({ phone, env })));
    results.push(...batchResults);
  }
  return results;
}

// ─── Market run cache + global probe cache ────────────────────────────────────

function buildMarketKey(city, niche) {
  const utcDate = new Date().toISOString().slice(0, 10);
  const c = (city  || '').toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
  const n = (niche || '').toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
  return `${c}-${n}-${utcDate}`;
}

// Atomically claim ownership of a market run for tonight.
// Returns { isOwner, status, qualifiedLeads }.
// BEGIN IMMEDIATE acquires a write lock upfront so no other writer can slip between
// the stale-row DELETE and the ownership INSERT.
function acquireMarketRun(marketKey) {
  const myId = uuidv4();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`
      DELETE FROM market_run_cache
      WHERE market_key = ? AND status = 'pending' AND created_at < datetime('now', '-15 minutes')
    `).run(marketKey);
    db.prepare(`INSERT OR IGNORE INTO market_run_cache (id, market_key, status) VALUES (?, ?, 'pending')`).run(myId, marketKey);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  const row = db.prepare(`SELECT id, status, qualified_leads_json FROM market_run_cache WHERE market_key = ?`).get(marketKey);
  const isOwner = row.id === myId;
  const qualifiedLeads = row.status === 'complete' ? JSON.parse(row.qualified_leads_json || '[]') : null;
  return { isOwner, status: row.status, qualifiedLeads };
}

// Poll until another client's market run completes (or timeout).
async function waitForMarketRun(marketKey, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 10000));
    const row = db.prepare(`SELECT status, qualified_leads_json FROM market_run_cache WHERE market_key = ?`).get(marketKey);
    if (row?.status === 'complete') return JSON.parse(row.qualified_leads_json || '[]');
  }
  return null; // timed out — caller should run full pipeline
}

// Mark a market run as complete and store pre-cap qualified leads for fan-out.
function completeMarketRun(marketKey, qualifiedLeads) {
  db.prepare(`
    UPDATE market_run_cache
    SET status = 'complete', qualified_leads_json = ?, completed_at = datetime('now')
    WHERE market_key = ?
  `).run(JSON.stringify(qualifiedLeads), marketKey);
}

// Check if a phone was probed recently (global, cross-client).
function getGlobalProbeResult(phone) {
  const ttlDays = Math.max(1, parseInt(process.env.PROBE_CACHE_TTL_DAYS || '7', 10) || 7);
  return db.prepare(`
    SELECT call_type, answered_by FROM global_probe_results
    WHERE phone = ? AND probed_at > datetime('now', ? || ' days')
  `).get(phone, `-${ttlDays}`);
}

// Upsert a probe result into the global cache.
function writeGlobalProbeResult(phone, callType, answeredBy) {
  db.prepare(`
    INSERT INTO global_probe_results (phone, call_type, answered_by, probed_at)
    VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(phone) DO UPDATE SET
      call_type   = excluded.call_type,
      answered_by = excluded.answered_by,
      probed_at   = excluded.probed_at
  `).run(phone, callType, answeredBy || null);
}

// Write a per-client voice_probe_attempts row for a probe result reused from the global cache.
// No Twilio call is made; cost = 0. Keeps per-client history and dedup correct.
function writeBookkeepingProbeRow(clientId, runId, lead, callType, answeredBy) {
  try {
    db.prepare(`
      INSERT INTO voice_probe_attempts
        (id, client_id, run_id, business_name, phone, status, call_type, confidence, reason, cost_usd, started_at, completed_at)
      VALUES (?, ?, ?, ?, ?, 'completed', ?, 'high', ?, 0, datetime('now'), datetime('now'))
    `).run(
      uuidv4(), clientId, runId || '', lead.name || '', lead.phone || '',
      callType, `cached:${answeredBy || callType}`
    );
  } catch (e) {
    // Best-effort audit trail — not pipeline-critical.
    // Failure modes: FK violation if clientId is invalid; disk I/O errors.
    console.warn('[writeBookkeepingProbeRow] insert failed (non-critical):', e.message);
  }
}

function countDailyPushed(clientId) {
  return db.prepare(`
    SELECT COUNT(*) as cnt FROM ghl_contacts
    WHERE client_id = ? AND date(created_at) = date('now')
  `).get(clientId)?.cnt || 0;
}

async function pushToGHL({ qualified, env, runId, clientId = null, limit = null, runDate = null }) {
  const apiKey    = env.GHL_API_KEY;
  const locationId = env.GHL_LOCATION_ID || '';
  const pushLog   = [];
  const runTag    = runId ? `grove-run-${runId}` : 'grove-run-unknown';

  let pushedCount = 0;
  for (const lead of qualified) {
    if (limit !== null && pushedCount >= limit) {
      pushLog.push({ ...lead, ghlStatus: 'skipped', ghlReason: 'quota_reached' });
      continue;
    }
    if (!apiKey) {
      pushLog.push({ ...lead, ghlStatus: 'skipped', ghlReason: 'no_api_key' });
      continue;
    }

    const nameParts = (lead.ownerName || lead.name || '').trim().split(/\s+/);
    const firstName = nameParts[0] || lead.name || '';
    const lastName  = nameParts.slice(1).join(' ') || '';

    const rawPhone = (lead.phone || '').replace(/\D/g, '');
    const phone = rawPhone.length === 10 ? `+1${rawPhone}` : rawPhone.length === 11 && rawPhone.startsWith('1') ? `+${rawPhone}` : lead.phone || '';

    const probeCallType = lead.voiceProbe?.call_type || '';
    const leadTags = ['grove-lead', runTag];
    if (lead.outreachType)                     leadTags.push(lead.outreachType);
    if (probeCallType === 'answering_service') leadTags.push('answering-service-detected');
    if (probeCallType === 'no_answer')         leadTags.push('no-answer-confirmed');
    if (probeCallType === 'human_voicemail')   leadTags.push('voicemail-no-live-answer');
    if (probeCallType === 'ivr_menu')          leadTags.push('ivr-menu-detected');

    const contactBody = {
      firstName,
      lastName,
      email:       lead.email     || '',
      phone,
      companyName: lead.name      || '',
      locationId,
      tags: leadTags,
      ...(lead.website ? { website: lead.website } : {}),
      ...(lead.city    ? { city:    lead.city    } : {}),
      ...(lead.state   ? { state:   lead.state   } : {}),
    };

    try {
      // Idempotency: search for existing contact before creating
      const { contact: existing, searchFailed, searchError } = await searchGHLContact({ apiKey, locationId, email: lead.email, phone: lead.phone });

      if (existing) {
        // Update existing contact (merge tags, update fields)
        const updateResp = await ghlFetch(`https://rest.gohighlevel.com/v1/contacts/${existing.id}`, {
          method:  'PUT',
          headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...contactBody,
            tags: [...new Set([...(existing.tags || []), ...leadTags])],
          }),
          signal: AbortSignal.timeout(15000),
        });
        if (updateResp.ok) {
          if (clientId) {
            try {
              db.prepare(`INSERT OR IGNORE INTO ghl_contacts (id, client_id, normalized_phone, business_name, ghl_contact_id, run_date) VALUES (?, ?, ?, ?, ?, ?)`)
                .run(uuidv4(), clientId, normalizePhone(lead.phone), lead.name || '', existing.id, runDate);
            } catch {}
          }
          pushLog.push({ ...lead, ghlStatus: 'updated', ghlContactId: existing.id });
          pushedCount++;
        } else {
          const errText = await updateResp.text();
          pushLog.push({ ...lead, ghlStatus: 'failed', ghlReason: `update HTTP ${updateResp.status}: ${errText.slice(0, 200)}` });
        }
      } else {
        // Create new contact (also used when search failed — logged, not silent)
        const createResp = await ghlFetch('https://rest.gohighlevel.com/v1/contacts/', {
          method:  'POST',
          headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(contactBody),
          signal: AbortSignal.timeout(15000),
        });
        if (createResp.ok) {
          const data = await createResp.json();
          const ghlContactId = data?.contact?.id || null;
          if (clientId) {
            try {
              db.prepare(`INSERT OR IGNORE INTO ghl_contacts (id, client_id, normalized_phone, business_name, ghl_contact_id, run_date) VALUES (?, ?, ?, ?, ?, ?)`)
                .run(uuidv4(), clientId, normalizePhone(lead.phone), lead.name || '', ghlContactId, runDate);
            } catch {}
          }
          if (ghlContactId) await pushGHLNote({ apiKey, contactId: ghlContactId, lead });
          pushLog.push({
            ...lead,
            ghlStatus: 'success',
            ghlContactId,
            ...(searchFailed ? { ghlSearchWarning: `search failed (${searchError}) — created without dedup check` } : {}),
          });
          pushedCount++;
        } else {
          const errText = await createResp.text();
          pushLog.push({ ...lead, ghlStatus: 'failed', ghlReason: `create HTTP ${createResp.status}: ${errText.slice(0, 200)}` });
        }
      }
    } catch (err) {
      pushLog.push({ ...lead, ghlStatus: 'failed', ghlReason: err.message });
    }
  }

  return pushLog;
}

// ─── Stage 8: persistArtifacts ────────────────────────────────────────────────

function leadsToCSV(leads) {
  const DISPLAY_HEADERS = ['Business Name', 'Website', 'Phone', 'Email', 'Owner', 'City', 'State', 'Rating', 'Reviews', 'Score', 'Grade', 'Tag', 'Why This Lead'];
  const FIELD_MAP = ['name', 'website', 'phone', 'email', 'ownerName', 'city', 'state', 'rating', 'reviewCount', 'intentScore', 'intentGrade', '_tag', 'whyThisLead'];
  const escape = v => {
    const s = v == null ? '' : String(v);
    if (s.includes(',') || s.includes('"') || s.includes('\n')) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const getTag = l => l.outreachType || (l.lineType === 'mobile' ? 'mobile-scan' : 'website-scan') || '';
  const sorted = [...leads].sort((a, b) => Number(b.intentScore || 0) - Number(a.intentScore || 0));
  const rows = [DISPLAY_HEADERS.join(',')];
  for (const l of sorted) {
    rows.push(FIELD_MAP.map(f => escape(f === '_tag' ? getTag(l) : l[f])).join(','));
  }
  return rows.join('\n');
}

function needsReviewToCSV(leads) {
  const headers = ['name', 'phone', 'website', 'email', 'emailType', 'ownerName', 'city', 'state',
                   'rating', 'reviewCount', 'score', 'reviewReason', 'reviewTier', 'reviewSignals',
                   'reviewEvidence', 'tier2Flags', 'categories', 'your_verdict', 'notes'];
  const escape = v => {
    const s = String(v == null ? '' : Array.isArray(v) ? v.join('; ') : typeof v === 'object' ? JSON.stringify(v) : v);
    if (s.includes(',') || s.includes('"') || s.includes('\n')) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const rows = [headers.join(',')];
  for (const l of leads) {
    const row = {
      ...l,
      reviewEvidence: (l.reviewEvidence || [])
        .map(e => `${e.tool}@${e.sourcePage}(${e.matchedPattern})`)
        .join('; '),
    };
    rows.push(headers.map(h => escape(row[h])).join(','));
  }
  return rows.join('\n');
}

async function persistArtifacts({ runData, workspacePath, city, state, date }) {
  const resolvedBase = resolveWorkspacePath(workspacePath);
  const citySlug     = city.replace(/\s+/g, '-');
  const runSlug      = `${citySlug}-${state}-${date}`;
  const runDir       = path.join(resolvedBase, 'runs', runSlug);

  fs.mkdirSync(runDir, { recursive: true });

  const {
    rawLeads,
    hardRejected,
    duplicates,
    normalizedLeads,
    enrichedLeads,
    ruleRejected,
    qualified,
    aiDisqualified,
    needsReview,
    pushLog,
    metrics,
    sourcePlaces,
  } = runData;

  const allRejected = [
    ...(hardRejected      || []),
    ...(duplicates        || []),
    ...(ruleRejected      || []),
    ...(aiDisqualified    || []),
  ];

  // 9 JSON artifact files: source_results (truly raw), then pipeline stages
  atomicWriteFile(path.join(runDir, 'source_results.json'),     JSON.stringify(sourcePlaces     || [], null, 2));
  atomicWriteFile(path.join(runDir, 'raw_leads.json'),          JSON.stringify(rawLeads         || [], null, 2));
  atomicWriteFile(path.join(runDir, 'normalized_leads.json'),   JSON.stringify(normalizedLeads  || [], null, 2));
  atomicWriteFile(path.join(runDir, 'enriched_leads.json'),     JSON.stringify(enrichedLeads    || [], null, 2));
  atomicWriteFile(path.join(runDir, 'rejected_leads.json'),     JSON.stringify(allRejected,           null, 2));
  atomicWriteFile(path.join(runDir, 'qualified_leads.json'),    JSON.stringify(qualified        || [], null, 2));
  atomicWriteFile(path.join(runDir, 'needs_review_leads.json'), JSON.stringify(needsReview      || [], null, 2));
  atomicWriteFile(path.join(runDir, 'needs_review_leads.csv'),  needsReviewToCSV(needsReview    || []));
  atomicWriteFile(path.join(runDir, 'crm_push_log.json'),       JSON.stringify(pushLog          || [], null, 2));
  atomicWriteFile(path.join(runDir, 'run_metrics.json'),        JSON.stringify(metrics          || {}, null, 2));

  // Legacy CSV + JSON (hot leads first, sorted by score desc)
  const legacyDir  = path.join(resolvedBase, 'memory', 'leads');
  fs.mkdirSync(legacyDir, { recursive: true });
  const sortedLeads = [...(qualified || [])].sort((a, b) => {
    if (b.hot !== a.hot) return b.hot ? 1 : -1;
    return (b.score || 0) - (a.score || 0);
  });
  atomicWriteFile(path.join(legacyDir, `${citySlug}-${state}-${date}.csv`),  leadsToCSV(sortedLeads));
  atomicWriteFile(path.join(legacyDir, `${citySlug}-${state}-${date}.json`), JSON.stringify(sortedLeads, null, 2));

  // Update Linda's MEMORY.md
  const memPath = path.join(resolvedBase, 'agents', 'lead-gen-agent', 'MEMORY.md');
  if (fs.existsSync(memPath)) {
    let memContent = fs.readFileSync(memPath, 'utf8');

    // Append row to Cities Searched table
    const citySearchedRow = `| ${city} | ${state} | ${date} | ${qualified?.length || 0} | ${(qualified || []).filter(l => l.hot).length} |`;
    if (memContent.includes('## Cities Searched')) {
      // Find end of table and append
      memContent = memContent.replace(
        /(##\s*Cities Searched[\s\S]*?)(\n##|\n*$)/i,
        (match, section, suffix) => `${section.trimEnd()}\n${citySearchedRow}\n${suffix}`
      );
    } else {
      memContent += `\n\n## Cities Searched\n| City | State | Date | Qualified | Hot Leads |\n|------|-------|------|-----------|----------|\n${citySearchedRow}\n`;
    }

    // Append to Daily Activity Log
    const activityRow = `| ${date} | ${city}, ${state} | ${metrics?.raw_scraped || 0} scraped → ${qualified?.length || 0} qualified | ${pushLog?.filter(l => l.ghlStatus === 'success').length || 0} pushed to CRM |`;
    if (memContent.includes('## Daily Activity Log')) {
      memContent = memContent.replace(
        /(##\s*Daily Activity Log[\s\S]*?)(\n##|\n*$)/i,
        (match, section, suffix) => `${section.trimEnd()}\n${activityRow}\n${suffix}`
      );
    } else {
      memContent += `\n\n## Daily Activity Log\n| Date | City | Summary | CRM |\n|------|------|---------|-----|\n${activityRow}\n`;
    }

    // Add hot leads to Hot Leads Archive
    const hotLeads = (qualified || []).filter(l => l.hot);
    if (hotLeads.length > 0) {
      const hotRows = hotLeads
        .map(l => `| ${l.name} | ${l.email || 'N/A'} | ${l.score} | ${l.painQuote ? l.painQuote.slice(0, 60) : ''} |`)
        .join('\n');
      if (memContent.includes('## Hot Leads Archive')) {
        memContent = memContent.replace(
          /(##\s*Hot Leads Archive[\s\S]*?)(\n##|\n*$)/i,
          (match, section, suffix) => `${section.trimEnd()}\n${hotRows}\n${suffix}`
        );
      } else {
        memContent += `\n\n## Hot Leads Archive\n| Name | Email | Score | Pain Quote |\n|------|-------|-------|------------|\n${hotRows}\n`;
      }
    }

    // Update CRM Push Log totals
    const crmPushed  = pushLog?.filter(l => l.ghlStatus === 'success').length  || 0;
    const crmFailed  = pushLog?.filter(l => l.ghlStatus === 'failed').length   || 0;
    const crmSkipped = pushLog?.filter(l => l.ghlStatus === 'skipped').length  || 0;
    const crmLogRow  = `| ${date} | ${city}, ${state} | ${crmPushed} | ${crmFailed} | ${crmSkipped} |`;
    if (memContent.includes('## CRM Push Log')) {
      memContent = memContent.replace(
        /(##\s*CRM Push Log[\s\S]*?)(\n##|\n*$)/i,
        (match, section, suffix) => `${section.trimEnd()}\n${crmLogRow}\n${suffix}`
      );
    } else {
      memContent += `\n\n## CRM Push Log\n| Date | City | Pushed | Failed | Skipped |\n|------|------|--------|--------|--------|\n${crmLogRow}\n`;
    }

    // Mark city as done in City Queue
    memContent = memContent.replace(
      new RegExp(`(\\|\\s*${city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\|[^\\n]+)`, 'i'),
      (match) => match.includes('✓') ? match : `${match.trimEnd()} ✓`
    );

    atomicWriteFile(memPath, memContent);
  }
}

// ─── Stage 9: buildMetrics ────────────────────────────────────────────────────

function buildMetrics(runData) {
  const {
    hardRejected,
    duplicates,
    normalizedLeads,
    ruleRejected,
    enrichedLeads,
    qualified,
    aiDisqualified,
    voiceAiDisqualified,
    needsReview,
    pushLog,
  } = runData;

  const totalScraped       = runData.totalScraped || 0;
  const afterDedup         = (normalizedLeads    || []).length;
  const passedRuleFilter   = (enrichedLeads      || []).length;
  const passedQual         = (qualified          || []).length;
  const pushedToCrm        = (pushLog            || []).filter(l => l.ghlStatus === 'success').length;
  const rejectedHard       = (hardRejected       || []).length;
  const rejectedDedup      = (duplicates         || []).length;
  const rejectedRuleFilter = (ruleRejected       || []).length;
  const rejectedAiDetected      = (aiDisqualified      || []).length;
  const rejectedVoiceAiProbe    = (voiceAiDisqualified || []).length;
  const crmPushFailed      = (pushLog            || []).filter(l => l.ghlStatus === 'failed').length;

  // Rule rejection breakdown by reason prefix
  const rejectedRuleFilterByReason = {};
  for (const lead of (ruleRejected || [])) {
    const reason = (lead.rejectionReason || lead.reason || 'unknown').split(' ')[0];
    rejectedRuleFilterByReason[reason] = (rejectedRuleFilterByReason[reason] || 0) + 1;
  }

  // Needs-review breakdown by signal
  const needsReviewBySignal = {};
  for (const lead of (needsReview || [])) {
    for (const sig of (lead.reviewSignals || [])) {
      needsReviewBySignal[sig] = (needsReviewBySignal[sig] || 0) + 1;
    }
  }

  return {
    raw_scraped:                   totalScraped,
    after_dedup:                   afterDedup,
    passed_rule_filter:            passedRuleFilter,
    qualified:                     passedQual,
    needs_review:                  (needsReview || []).length,
    needs_review_by_signal:        needsReviewBySignal,
    pushed_to_crm:                 pushedToCrm,
    updated_in_crm:                (pushLog || []).filter(l => l.ghlStatus === 'updated').length,
    rejected_hard_filter:          rejectedHard,
    rejected_dedup:                rejectedDedup,
    rejected_rule_filter:          rejectedRuleFilter,
    rejected_rule_filter_by_reason: rejectedRuleFilterByReason,
    rejected_ai_detected:          rejectedAiDetected,
    rejected_voice_ai_probe:       rejectedVoiceAiProbe,
    crm_push_failed:               crmPushFailed,
  };
}

// ─── Stage 9 (cont.): buildReport ────────────────────────────────────────────

function buildReport(runData) {
  const { city, state, date, metrics, qualified, needsReview, pushLog, reviewRun } = runData;
  const m = metrics || {};
  const hotLeads = (qualified || []).filter(l => l.hot);

  let report = `LEAD GEN COMPLETE — ${city}, ${state}\n${date}\n\n`;
  report += `FUNNEL\n`;
  report += `Scraped: ${m.raw_scraped || 0} → Hard filtered: ${m.rejected_hard_filter || 0} → After dedup: ${m.after_dedup || 0} → Rule filtered: ${m.passed_rule_filter || 0} → Qualified: ${m.qualified || 0} → Pushed to CRM: ${m.pushed_to_crm || 0}\n\n`;
  if (reviewRun) {
    report += `OPERATOR REVIEW\n`;
    report += `${reviewRun.totalLeads || 0} leads are waiting in /operator before GHL push.\n`;
    report += `Review run: ${reviewRun.id}\n\n`;
  }
  report += `REJECTIONS\n`;
  report += `Hard filter: ${m.rejected_hard_filter || 0} · Dedup: ${m.rejected_dedup || 0} · Rules: ${m.rejected_rule_filter || 0} · Voice AI detected: ${m.rejected_ai_detected || 0}\n`;

  if ((needsReview || []).length > 0) {
    const bySignal = m.needs_review_by_signal || {};
    const sigSummary = Object.entries(bySignal).map(([k, v]) => `${k}:${v}`).join(', ');
    report += `\nNEEDS REVIEW (${(needsReview || []).length}) — strong AI/automation signal detected\n`;
    if (sigSummary) report += `Signals: ${sigSummary}\n`;
    for (const l of (needsReview || [])) {
      report += `  ${l.name} | ${l.email || 'no email'} | Signals: ${(l.reviewSignals || []).join(', ')}\n`;
    }
  }

  if (hotLeads.length > 0) {
    report += `\nHOT LEADS (${hotLeads.length})\n`;
    for (const l of hotLeads) {
      report += `  ${l.name} — ${l.ownerName || 'owner unknown'} | ${l.email || 'no email'} | Score: ${l.score}\n`;
      if (l.painQuote) report += `  Signal: ${l.painQuote.slice(0, 80)}\n`;
    }
  }

  if ((qualified || []).length > 0) {
    report += `\nALL QUALIFIED (${qualified.length})\n`;
    for (const l of qualified) {
      report += `  ${l.name} | ${l.email || 'no email'} | Score: ${l.score} | CRM: ${(pushLog || []).find(p => p.name === l.name)?.ghlStatus || 'n/a'}\n`;
    }
  }

  const runSlug = `${city.replace(/\s+/g, '-')}-${state}-${date}`;
  report += `\nRun artifacts: runs/${runSlug}/\n`;
  return report;
}

// ─── Main entry point ─────────────────────────────────────────────────────────

async function runLeadPipeline({ workspacePath, env, clientId, runId, niche, city: cityOverride = null, state: stateOverride = null, cachedSourcePath = null, maxResults = 100, signalFixtures = null, urlFixtures = null, requireOperatorApproval = false, quotaRemaining = null, _runDate = null, country = 'us' }) {
  if (!niche) throw new Error('[leadPipeline] niche is required — set NICHE in client template_vars or env');

  const date = new Date().toISOString().slice(0, 10);

  // Resolve city — use scheduler override if provided, otherwise pick from MEMORY.md queue.
  let city, state;
  if (cityOverride && stateOverride) {
    city = cityOverride;
    state = stateOverride;
  } else {
    const cityResult = pickNextCity({ workspacePath });
    if (!cityResult) {
      return { report: `LEAD GEN SKIPPED — No target states or unprocessed cities configured. Add states in Linda's chat.\n`, pushLog: [] };
    }
    ({ city, state } = cityResult);
    if (cityResult.queueNeedsBuild && cityResult.allStateCities) {
      writeCityQueueToMemory({ workspacePath, state, cities: cityResult.allStateCities });
    }
  }

  const criteria = parseCriteria(workspacePath);
  const queries  = buildQueries({ niche, city, state });
  const query    = queries[0];
  const countryLabel = (country || 'us').toLowerCase() === 'ca' ? 'Canada' : 'USA';
  const location = `${city}, ${state}, ${countryLabel}`;

  const runData = { city, state, date, niche, _runDate: _runDate || date };
  let currentStage = 'scrapeSource';

  try {
    // Market cache — one scrape/probe/enrich per city+niche per night regardless of how many
    // clients target the same market. Fan-out happens at push time with per-client quota.
    // Kept inside the try block so SQLite errors during acquisition trigger artifact persist.
    const marketKey = buildMarketKey(city, niche);
    const marketAcq = acquireMarketRun(marketKey);
    let iAmOwner = marketAcq.isOwner;
    let qualifiedFromCache = marketAcq.qualifiedLeads;

    if (!iAmOwner && marketAcq.status === 'pending') {
      console.log(`[leadPipeline] market ${marketKey} is being run by another client — waiting up to 3 minutes`);
      qualifiedFromCache = await waitForMarketRun(marketKey);
      if (!qualifiedFromCache) {
        console.log(`[leadPipeline] market ${marketKey} wait timed out — running full pipeline`);
        iAmOwner = true;
      }
    }
    const usingMarketCache = !!qualifiedFromCache;

    let qualified;

    if (usingMarketCache) {
      // Cache hit — write per-client bookkeeping probe rows, then skip straight to push
      currentStage = 'marketCacheHit';
      for (const lead of qualifiedFromCache) {
        if (lead.outreachType === 'probe-verified' && lead.voiceProbe?.call_type) {
          writeBookkeepingProbeRow(clientId, runId, lead, lead.voiceProbe.call_type, lead.voiceProbe.answeredBy);
        }
      }
      qualified = qualifiedFromCache;
      runData.rawLeads = []; runData.totalScraped = 0; runData.normalizedLeads = [];
      runData.duplicates = []; runData.voiceAiDisqualified = []; runData.needsReview = [];
      runData.noContact = []; runData.ruleRejected = [];
    } else {
      // Full pipeline — stages 2–7

      // Stage 2: Scrape (or replay from cached source_results.json if cachedSourcePath provided)
      currentStage = 'scrapeSource';
      const cachedPlaces = cachedSourcePath ? JSON.parse(fs.readFileSync(cachedSourcePath, 'utf8')) : null;
      const { rawLeads, hardRejected, totalScraped, sourcePlaces } = await scrapeSource({
        query,
        location,
        env,
        maxResults,
        niche,
        cachedPlaces,
        country,
      });
      runData.rawLeads      = rawLeads;
      runData.hardRejected  = hardRejected;
      runData.totalScraped  = totalScraped;
      runData.sourcePlaces  = sourcePlaces;
      console.log(`[pipeline:scrape] ${city}, ${state} — scraped ${totalScraped}, hard-filtered ${hardRejected.length}, raw leads ${rawLeads.length}`);

      // Stage 3: Normalize & dedupe (domain-based, cross-run)
      currentStage = 'normalizeAndDedupe';
      const { normalizedLeads, duplicates } = normalizeAndDedupe({
        rawLeads,
        workspacePath,
        city,
        state,
      });
      runData.normalizedLeads = normalizedLeads;
      runData.duplicates      = duplicates;
      console.log(`[pipeline:dedup] after domain dedup: ${normalizedLeads.length} unique (${duplicates.length} dupes)`);

      // Stage 4: Rule filter (min reviews, min rating, blacklist)
      currentStage = 'ruleFilter';
      const { passed: rulePassed, rejected: ruleRejected } = ruleFilter({
        normalizedLeads,
        criteria,
      });
      runData.ruleRejected  = ruleRejected;
      runData.enrichedLeads = rulePassed;
      console.log(`[pipeline:rules] rule filter: ${rulePassed.length} passed, ${ruleRejected.length} rejected`);
      for (const r of ruleRejected) console.log(`[pipeline:rules]   REJECTED "${r.name}" — ${r._rejectReason || 'unknown reason'}`);

      // Stage 5: DB dedup gate — skip leads already in GHL, recently probed, or operator-rejected
      currentStage = 'dedupGateDB';
      const { passed: dedupPassed, dedupRejected } = dedupGateDB({ leads: rulePassed, clientId });
      runData.duplicates = [...(runData.duplicates || []), ...dedupRejected];
      runData.aiDisqualified = [];
      console.log(`[pipeline:db-dedup] db gate: ${dedupPassed.length} passed, ${dedupRejected.length} already known`);

      // Stage 6: Carrier lookup → split landline (voice probe) vs cell phone (website AI scan)
      currentStage = 'voiceProbe';
      const twilioReady = (env.TWILIO_ACCOUNT_SID || process.env.TWILIO_ACCOUNT_SID)
        && (env.TWILIO_AUTH_TOKEN   || process.env.TWILIO_AUTH_TOKEN)
        && (env.TWILIO_PHONE_NUMBER || process.env.TWILIO_PHONE_NUMBER);

      let preEnrichLeads = dedupPassed;
      let voiceAiDisqualified = [];

      if (twilioReady) {
        // 6a: Carrier lookup — classify every lead as landline or mobile (batched, 10 at a time)
        const lineTypes = await carrierLookupBatch({ phones: dedupPassed.map(l => l.phone), env });
        const landlineLeads = [];
        const cellPhoneLeads = [];
        for (let i = 0; i < dedupPassed.length; i++) {
          const lead = { ...dedupPassed[i], lineType: lineTypes[i] };
          if (lineTypes[i] === 'mobile') cellPhoneLeads.push(lead);
          else landlineLeads.push(lead);
          console.log(`[pipeline:carrier] "${lead.name}" — ${lineTypes[i]}`);
        }

        // 6b: Voice probe — check global probe cache first, Twilio only for cache misses
        const { probeAndClassifyBatch } = require('./voiceProbe');
        const probeTimeoutMs = parseInt(env.VOICE_PROBE_TIMEOUT_MS || process.env.VOICE_PROBE_TIMEOUT_MS || '120000', 10);
        const needsLiveProbe = [];
        const probeResults = [];

        for (const lead of landlineLeads) {
          const cached = getGlobalProbeResult(lead.phone);
          if (cached) {
            writeBookkeepingProbeRow(clientId, runId, lead, cached.call_type, cached.answered_by);
            probeResults.push({
              leadKey: `${lead.phone || ''}|${lead.name || ''}`,
              status: 'completed', hasVoiceAi: false, call_type: cached.call_type,
              confidence: 'high', reason: `global-cache:${cached.answered_by || cached.call_type}`,
            });
          } else {
            needsLiveProbe.push(lead);
          }
        }

        const liveProbeResults = needsLiveProbe.length > 0
          ? await probeAndClassifyBatch({
              clientId, runId, leads: needsLiveProbe,
              env: { ...env, PLATFORM_BASE_URL: env.PLATFORM_BASE_URL || process.env.PLATFORM_BASE_URL },
              concurrency: 5, timeoutMs: probeTimeoutMs,
            })
          : [];

        // Write live probe results to global cache (skip inconclusive — not reliable enough)
        for (let i = 0; i < needsLiveProbe.length; i++) {
          const r = liveProbeResults[i];
          if (r.call_type && r.call_type !== 'inconclusive') {
            writeGlobalProbeResult(needsLiveProbe[i].phone, r.call_type, r.answeredBy || null);
          }
        }
        probeResults.push(...liveProbeResults);
        console.log(`[pipeline:probe] voice probe done — ${needsLiveProbe.length} live, ${landlineLeads.length - needsLiveProbe.length} cached`);

        const byKey = new Map(probeResults.map(r => [r.leadKey, r]));
        const probePassed = [];
        for (const lead of landlineLeads) {
          const key = `${lead.phone || ''}|${lead.name || ''}`;
          const r = byKey.get(key) || { status: 'unknown', call_type: null };
          if (r.call_type === 'live_answer') {
            voiceAiDisqualified.push({ ...lead, voiceProbe: r });
            console.log(`[pipeline:probe]   DISQUALIFIED "${lead.name}" — live_answer (has Voice AI)`);
          } else {
            probePassed.push({ ...lead, voiceProbe: r, outreachType: 'probe-verified' });
            console.log(`[pipeline:probe]   PASSED "${lead.name}" — ${r.call_type || 'unknown'}`);
          }
        }

        // 6c: Website AI scan — cell phone leads only (Puppeteer, reuse one browser)
        // Skip gracefully if Chrome isn't available on this deployment (Railway default container).
        const cellPassed = [];
        if (cellPhoneLeads.length > 0) {
          const { createBrowser, closeBrowser } = require('./browserScanner');
          let browser = null;
          let browserUnavailable = false;
          try {
            browser = await createBrowser();
          } catch (browserErr) {
            console.warn('[leadPipeline] Browser unavailable — skipping website AI scan:', browserErr.message.split('\n')[0]);
            browserUnavailable = true;
          }

          if (browserUnavailable) {
            for (const lead of cellPhoneLeads) {
              cellPassed.push({ ...lead, outreachType: 'manual-outreach' });
            }
          } else {
            try {
              for (const lead of cellPhoneLeads) {
                if (!lead.website) {
                  cellPassed.push({ ...lead, outreachType: 'manual-outreach' });
                  continue;
                }
                const aiResult = await checkAiSignals(lead.website, { htmlFixtures: signalFixtures || null, urlFixtures: urlFixtures || null, browser }).catch(() => ({ hardExcluded: false }));
                if (aiResult.hardExcluded) {
                  voiceAiDisqualified.push({ ...lead, cellScan: aiResult });
                } else {
                  cellPassed.push({
                    ...lead,
                    cellScan:         aiResult,
                    outreachType:     'manual-outreach',
                    renderedHtml:     aiResult.renderedHtml     || '',
                    hardSignals:      aiResult.hardSignals,
                    tier1Flags:       aiResult.tier1Flags,
                    tier1Evidence:    aiResult.tier1Evidence,
                    tier2Flags:       aiResult.tier2Flags,
                    adSpend:          aiResult.adSpend,
                    websiteModernity: aiResult.websiteModernity,
                    locationCount:    aiResult.locationCount,
                    teamSize:         aiResult.teamSize,
                  });
                }
              }
            } finally {
              if (browser) await closeBrowser(browser);
            }
          }
        }

        preEnrichLeads = [...probePassed, ...cellPassed];
        console.log(`[pipeline:probe] after probe+scan: ${preEnrichLeads.length} entering qualify (${probePassed.length} landline-passed, ${cellPassed.length} mobile)`);
      }

      runData.voiceAiDisqualified = voiceAiDisqualified;

      // Stage 5/6: AI signal scan + qualify — all paths (non-Twilio: all dedupPassed leads;
      // Twilio: probed landlines + mobile leads already scanned for hard exclusion).
      currentStage = 'scanAiSignals';
      let _aiScanBrowser = null;
      let _scannedLeads = preEnrichLeads;
      try {
        const { createBrowser } = require('./browserScanner');
        try { _aiScanBrowser = await createBrowser(); } catch {}
        _scannedLeads = await scanAiSignals({
          passed:         preEnrichLeads,
          signalFixtures: signalFixtures || null,
          urlFixtures:    urlFixtures    || null,
          browser:        _aiScanBrowser,
        });
      } catch (err) {
        console.warn('[leadPipeline] scanAiSignals error — proceeding without full AI scan:', err.message);
      }
      // Browser stays open — reused for email enrichment below, closed after enrichEmails

      currentStage = 'qualify';
      const { qualified: scanQualified, aiDisqualified: scanAiDisq, needsReview: scanNeedsReview } = qualify(_scannedLeads);
      runData.voiceAiDisqualified = [...(runData.voiceAiDisqualified || []), ...scanAiDisq];
      runData.needsReview = scanNeedsReview;
      preEnrichLeads = scanQualified;
      console.log(`[pipeline:qualify] qualified ${scanQualified.length}, needs-review ${scanNeedsReview.length}, AI-disqualified ${scanAiDisq.length}`);
      for (const l of scanQualified)   console.log(`[pipeline:qualify]   QUALIFIED "${l.name}" score=${l.score}`);
      for (const l of scanNeedsReview) console.log(`[pipeline:qualify]   NEEDS-REVIEW "${l.name}" signals=${(l.hardSignals||[]).join(',')}`);
      for (const l of scanAiDisq)      console.log(`[pipeline:qualify]   AI-DISQUALIFIED "${l.name}"`);

      // Stage 7: Enrich emails — browser passed in so Puppeteer handles JS-rendered contact pages
      currentStage = 'enrichEmails';
      const { enriched: enrichedAfterEmail, noContact } = await enrichEmails({ qualified: preEnrichLeads, env, browser: _aiScanBrowser });
      // Done with browser — close it now
      if (_aiScanBrowser) {
        try { const { closeBrowser } = require('./browserScanner'); await closeBrowser(_aiScanBrowser); } catch {}
        _aiScanBrowser = null;
      }
      runData.noContact    = noContact;
      runData.ruleRejected = [...(runData.ruleRejected || []), ...noContact];
      console.log(`[pipeline:enrich] email enrich: ${enrichedAfterEmail.length} got email, ${noContact.length} no contact found`);
      for (const l of enrichedAfterEmail) console.log(`[pipeline:enrich]   EMAIL "${l.name}" → ${l.email}`);

      qualified = enrichedAfterEmail.map(lead => ({
        ...lead,
        qualification_reason: buildProbeQualificationReason(lead),
      }));

      // Write pre-cap qualified leads to market cache for fan-out to other clients tonight
      if (iAmOwner) completeMarketRun(marketKey, qualified);
    }

    runData.qualified = qualified;

    // Stage 8: Push to GHL or hold for operator approval
    currentStage = requireOperatorApproval ? 'queueForOperatorReview' : 'pushToGHL';
    if (requireOperatorApproval) {
      const { createLeadReviewRun } = require('./leadReviewQueue');
      const reviewRun = createLeadReviewRun({ clientId, agentId: 'lead-gen-agent', pipelineRunId: runId, runData });
      runData.reviewRun = reviewRun;
      runData.pushLog = qualified.map(lead => ({
        ...lead,
        ghlStatus: 'pending_operator_approval',
        ghlReason: reviewRun ? `lead_review_run:${reviewRun.id}` : 'review_queue_unavailable',
      }));
    } else {
      const pushLog = await pushToGHL({ qualified, env, runId, clientId, limit: quotaRemaining, runDate: runData._runDate });
      runData._pushLog = pushLog;
      runData.pushLog = pushLog;
    }

    // Stage 9: Persist artifacts
    currentStage = 'persistArtifacts';
    const metrics = buildMetrics(runData);
    runData.metrics = metrics;
    await persistArtifacts({ runData, workspacePath, city, state, date });

    // Stage 10: Build report
    currentStage = 'buildReport';
    return { report: buildReport(runData), pushLog: runData._pushLog || [] };

  } catch (err) {
    try {
      const metrics = buildMetrics(runData);
      runData.metrics = metrics;
      await persistArtifacts({ runData, workspacePath, city, state, date });
    } catch {}

    throw new Error(`[leadPipeline] Stage "${currentStage}" failed: ${err.message}`);
  }
}

// ─── Exports ──────────────────────────────────────────────────────────────────

function countDailyPushedForDate(clientId, runDate) {
  return db.prepare(`
    SELECT COUNT(*) as cnt FROM ghl_contacts
    WHERE client_id = ? AND run_date = ?
  `).get(clientId, runDate)?.cnt || 0;
}

function clientRunDate(timezone) {
  // Stamp the calendar date in the client's timezone at run start
  try {
    return new Date().toLocaleDateString('en-CA', { timeZone: timezone || 'America/New_York' });
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

// ─── Lead Queue Helpers ────────────────────────────────────────────────────────

const QUEUE_STALE_DAYS = 14;

function countQueuePending(clientId, niche) {
  const threshold = new Date(Date.now() - QUEUE_STALE_DAYS * 86400000).toISOString();
  return db.prepare(
    `SELECT COUNT(*) AS cnt FROM lead_queue WHERE client_id = ? AND niche = ? AND probe_status = 'pending' AND scraped_at > ?`
  ).get(clientId, niche, threshold)?.cnt || 0;
}

function insertLeadsToQueue(clientId, niche, city, state, leads, batchId) {
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO lead_queue (id, client_id, niche, city, state, business_name, phone, website, scrape_batch_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  let inserted = 0;
  for (const lead of leads) {
    if (!lead.phone) continue;
    try {
      stmt.run(uuidv4(), clientId, niche, city, state, lead.name || '', lead.phone, lead.website || '', batchId);
      inserted++;
    } catch {}
  }
  return inserted;
}

function markQueueItems(ids, status) {
  if (!ids.length) return;
  const ph = ids.map(() => '?').join(',');
  db.prepare(`UPDATE lead_queue SET probe_status = ?, probed_at = datetime('now') WHERE id IN (${ph})`)
    .run(status, ...ids);
}

function markQueueItemsWithRetry(ids) {
  if (!ids.length) return;
  const ph = ids.map(() => '?').join(',');
  db.prepare(`
    UPDATE lead_queue
    SET retry_count = retry_count + 1,
        probe_status = CASE WHEN retry_count >= 3 THEN 'abandoned' ELSE 'probe_failed' END
    WHERE id IN (${ph})
  `).run(...ids);
}

function markQueueItemsGhlFailed(ids) {
  if (!ids.length) return;
  const ph = ids.map(() => '?').join(',');
  db.prepare(`
    UPDATE lead_queue
    SET probe_status = CASE WHEN retry_count >= 2 THEN 'abandoned' ELSE 'ghl_failed' END,
        retry_count  = retry_count + 1
    WHERE id IN (${ph})
  `).run(...ids);
}

async function retryGhlFailed({ clientId, niche, env, runId, runDate }) {
  const threshold = new Date(Date.now() - QUEUE_STALE_DAYS * 86400000).toISOString();
  const rows = db.prepare(`
    SELECT * FROM lead_queue
    WHERE client_id = ? AND niche = ? AND probe_status = 'ghl_failed'
      AND retry_count < 3 AND scraped_at > ?
    ORDER BY scraped_at ASC
    LIMIT 100
  `).all(clientId, niche, threshold);
  if (!rows.length) return 0;

  const leads = rows.map(r => ({
    name: r.business_name, phone: r.phone, website: r.website,
    city: r.city, state: r.state, _queueId: r.id,
  }));
  const { enriched } = await enrichEmails({ qualified: leads, env });
  const qualified = enriched.map(l => ({ ...l, qualification_reason: 'ghl_retry' }));
  const pushLog = await pushToGHL({ qualified, env, runId, clientId, limit: null, runDate });

  const successIds = pushLog.filter(l => ['success', 'updated'].includes(l.ghlStatus)).map(l => l._queueId).filter(Boolean);
  const failedIds  = pushLog.filter(l => l.ghlStatus === 'failed').map(l => l._queueId).filter(Boolean);
  if (successIds.length) markQueueItems(successIds, 'probed');
  if (failedIds.length)  markQueueItemsGhlFailed(failedIds);

  return successIds.length;
}

function cleanupLeadQueue() {
  try {
    db.prepare(`DELETE FROM lead_queue WHERE probe_status = 'probed'     AND probed_at  < datetime('now', '-30 days')`).run();
    db.prepare(`DELETE FROM lead_queue WHERE probe_status = 'abandoned'`).run();
    db.prepare(`DELETE FROM lead_queue WHERE probe_status = 'pending'    AND scraped_at < datetime('now', '-14 days')`).run();
    db.prepare(`DELETE FROM lead_queue WHERE probe_status = 'ghl_failed'   AND scraped_at < datetime('now', '-14 days')`).run();
    db.prepare(`DELETE FROM lead_queue WHERE probe_status = 'probe_failed' AND scraped_at < datetime('now', '-14 days')`).run();
  } catch (err) {
    console.warn('[queue] cleanup error:', err.message);
  }
}

function markCityScraped(workspacePath, city, state) {
  const memPath = path.join(resolveWorkspacePath(workspacePath), 'agents', 'lead-gen-agent', 'MEMORY.md');
  if (!fs.existsSync(memPath)) return;
  const date = new Date().toISOString().slice(0, 10);
  const row = `| ${city} | ${state} | ${date} | — | — |`;
  let content = fs.readFileSync(memPath, 'utf8');
  if (content.includes('## Cities Searched')) {
    content = content.replace(
      /(##\s*Cities Searched[\s\S]*?)(\n##|\n*$)/i,
      (match, section, suffix) => `${section.trimEnd()}\n${row}\n${suffix}`
    );
  } else {
    content += `\n\n## Cities Searched\n| City | State | Date | Qualified | Hot Leads |\n|------|-------|------|-----------|----------|\n${row}\n`;
  }
  fs.writeFileSync(memPath, content, 'utf8');
}

// NOTE: This function intentionally skips `scanAiSignals` / `qualify` stages for throughput.
// Leads queued here are AI-filtered only by Twilio voice probe (landlines) or not at all
// (mobiles). A business with a Synthflow/VAPI widget can pass through if it has a mobile number.
// `runLeadPipeline` runs `scanAiSignals` + `qualify` for all leads; `scrapeAndEnqueue` does not.
// Fixing this gap requires redesign of scrapeAndEnqueue to run the full website scan per lead.
async function scrapeAndEnqueue({ workspacePath, env, clientId, niche, batchId, maxResults = 150, country = 'us' }) {
  const cityResult = pickNextCity({ workspacePath });
  if (!cityResult) return 0;

  const { city, state, queueNeedsBuild, allStateCities } = cityResult;
  if (queueNeedsBuild && allStateCities) writeCityQueueToMemory({ workspacePath, state, cities: allStateCities });

  const criteria = parseCriteria(workspacePath);
  const queries  = buildQueries({ niche, city, state });
  const countryLabel = (country || 'us').toLowerCase() === 'ca' ? 'Canada' : 'USA';
  const location = `${city}, ${state}, ${countryLabel}`;

  const { rawLeads } = await scrapeSource({ query: queries[0], location, env, maxResults, niche, cachedPlaces: null, country });
  const { normalizedLeads } = normalizeAndDedupe({ rawLeads, workspacePath, city, state });
  const { passed: rulePassed } = ruleFilter({ normalizedLeads, criteria });
  const { passed: dedupPassed } = dedupGateDB({ leads: rulePassed, clientId });

  // Advance city pointer regardless of dedup result — city has been searched
  markCityScraped(workspacePath, city, state);

  if (!dedupPassed.length) {
    console.log(`[queue] scrapeAndEnqueue: ${city}, ${state} → 0 new leads after dedup`);
    return 0;
  }

  const inserted = insertLeadsToQueue(clientId, niche, city, state, dedupPassed, batchId);
  console.log(`[queue] scrapeAndEnqueue: inserted ${inserted} leads from ${city}, ${state} (batch ${batchId})`);
  return inserted;
}

async function drainQueueForNiche({ clientId, niche, quota, env, workspacePath, runId, runDate }) {
  // Retry leads that failed GHL push on previous nights before running the main drain.
  try {
    await retryGhlFailed({ clientId, niche, env, runId, runDate });
  } catch (err) {
    console.error(`[queue] retryGhlFailed error (non-fatal):`, err.message);
  }

  const threshold = new Date(Date.now() - QUEUE_STALE_DAYS * 86400000).toISOString();
  const pullLimit = quota * 4; // pull extra to cover probe rejects and no-email leads

  const queueRows = db.prepare(`
    SELECT * FROM lead_queue
    WHERE client_id = ? AND niche = ? AND probe_status IN ('pending', 'probe_failed') AND scraped_at > ?
    ORDER BY scraped_at ASC
    LIMIT ?
  `).all(clientId, niche, threshold, pullLimit);

  if (!queueRows.length) return { pushed: 0, pushLog: [] };

  const leads = queueRows.map(row => ({
    name: row.business_name,
    phone: row.phone,
    website: row.website,
    city: row.city,
    state: row.state,
    _queueId: row.id,
  }));

  // Re-run dedup gate — things may have been pushed since this batch was queued
  const { passed: dedupPassed, dedupRejected } = dedupGateDB({ leads, clientId });
  const dupIds = dedupRejected.map(l => l._queueId).filter(Boolean);
  if (dupIds.length) markQueueItems(dupIds, 'probed');

  if (!dedupPassed.length) return { pushed: 0, pushLog: [] };

  let preEnrichLeads = dedupPassed;
  const probeFailedIds = [];
  const probedIds = [];

  const twilioReady = (env.TWILIO_ACCOUNT_SID || process.env.TWILIO_ACCOUNT_SID)
    && (env.TWILIO_AUTH_TOKEN   || process.env.TWILIO_AUTH_TOKEN)
    && (env.TWILIO_PHONE_NUMBER || process.env.TWILIO_PHONE_NUMBER);

  if (twilioReady) {
    const { probeAndClassifyBatch } = require('./voiceProbe');
    const timeoutMs = parseInt(env.VOICE_PROBE_TIMEOUT_MS || process.env.VOICE_PROBE_TIMEOUT_MS || '120000', 10);

    let probeResults;
    try {
      probeResults = await probeAndClassifyBatch({
        clientId, runId, leads: dedupPassed,
        env: { ...env, PLATFORM_BASE_URL: env.PLATFORM_BASE_URL || process.env.PLATFORM_BASE_URL },
        concurrency: 5, timeoutMs,
      });
    } catch (err) {
      console.error('[queue] probeAndClassifyBatch failed:', err.message);
      markQueueItemsWithRetry(dedupPassed.map(l => l._queueId).filter(Boolean));
      return { pushed: 0, pushLog: [] };
    }

    const byKey = new Map(probeResults.map(r => [r.leadKey, r]));
    const kept = [];
    for (const lead of dedupPassed) {
      const key = `${lead.phone || ''}|${lead.name || ''}`;
      const r = byKey.get(key) || { status: 'unknown', call_type: null };
      if (r.error) {
        if (lead._queueId) probeFailedIds.push(lead._queueId);
      } else {
        if (lead._queueId) probedIds.push(lead._queueId);
        if (r.call_type !== 'live_answer') kept.push({ ...lead, voiceProbe: r });
      }
    }
    preEnrichLeads = kept;
  }

  if (probedIds.length) markQueueItems(probedIds, 'probed');
  if (probeFailedIds.length) markQueueItemsWithRetry(probeFailedIds);

  // When Twilio is not configured all dedupPassed leads flow through without a probe.
  // Mark them probed now so they are not re-pulled as pending on the next run.
  if (!twilioReady) {
    const allIds = dedupPassed.map(l => l._queueId).filter(Boolean);
    if (allIds.length) markQueueItems(allIds, 'probed');
  }

  const { enriched } = await enrichEmails({ qualified: preEnrichLeads, env });
  const qualified = enriched.map(lead => ({ ...lead, qualification_reason: buildProbeQualificationReason(lead) }));
  const pushLog = await pushToGHL({ qualified, env, runId, clientId, limit: quota, runDate });

  // Downgrade probe-marked leads whose GHL push failed so they are retried next night.
  const ghlFailedIds = pushLog.filter(l => l.ghlStatus === 'failed').map(l => l._queueId).filter(Boolean);
  if (ghlFailedIds.length) markQueueItemsGhlFailed(ghlFailedIds);

  return {
    pushed: pushLog.filter(l => l.ghlStatus !== 'failed').length,
    pushLog,
  };
}

// ─── Nightly Quota Runner (queue-based) ────────────────────────────────────────

async function runNightlyQuota({ workspacePath, env, clientId, niche, dailyQuota, timezone, country = 'us' }) {
  const quota = dailyQuota || 50;
  const MAX_SCRAPE_ITERATIONS = 15;
  const FAILURE_THRESHOLD = 0.8;

  const runDate = clientRunDate(timezone || 'America/New_York');

  // Check stale lock before spending anything on a canary call.
  const clientRow = db.prepare('SELECT quota_running FROM clients WHERE id = ?').get(clientId);
  if (clientRow?.quota_running) {
    console.warn(`[quota] Run already in progress for client ${clientId} — skipping`);
    return 'Quota run skipped — previous run still active';
  }

  // Canary check: verify Twilio calling works before the run starts.
  // Rotates to a backup number if the primary fails. Skipped if TWILIO_CANARY_NUMBER is not set.
  const { runCanaryCheck } = require('./voiceProbe');
  const canary = await runCanaryCheck({ env });
  if (!canary.ok) {
    const msg = `Nightly run halted — Twilio calling issue detected. ${canary.error} Please check your Twilio account or add a backup number.`;
    try {
      db.prepare(`INSERT INTO run_events (id, client_id, agent_id, run_id, event_type, message) VALUES (?, ?, 'lead-gen-agent', ?, 'canary_failed', ?)`)
        .run(require('uuid').v4(), clientId, require('uuid').v4(), msg);
    } catch {}
    return msg;
  }
  if (canary.activeNumber) env = { ...env, TWILIO_PHONE_NUMBER: canary.activeNumber };

  db.prepare('UPDATE clients SET quota_running = 1 WHERE id = ?').run(clientId);

  let totalPushed = countDailyPushedForDate(clientId, runDate);
  let scrapeIterations = 0;
  const runSummaries = [];

  console.log(`[quota] Starting nightly run — quota: ${quota}, date: ${runDate}, already pushed: ${totalPushed}`);

  try {
    while (totalPushed < quota && scrapeIterations < MAX_SCRAPE_ITERATIONS) {
      const quotaRemaining = quota - totalPushed;
      const runId = uuidv4();

      // Top up queue if it doesn't have enough pending leads
      const pending = countQueuePending(clientId, niche);
      if (pending < quotaRemaining) {
        const batchId = uuidv4();
        let enqueued = 0;
        try {
          enqueued = await scrapeAndEnqueue({ workspacePath, env, clientId, niche, batchId, maxResults: 150, country });
        } catch (err) {
          console.error(`[quota] scrapeAndEnqueue failed:`, err.message);
        }
        scrapeIterations++;

        if (enqueued === 0 && pending === 0) {
          const exhaustMsg = `Niche "${niche}" exhausted — scraper returned 0 new leads and queue is empty`;
          console.warn(`[quota] ${exhaustMsg}`);
          try {
            db.prepare(`INSERT INTO run_events (id, client_id, agent_id, run_id, event_type, message) VALUES (?, ?, 'lead-gen-agent', ?, 'niche_exhausted', ?)`)
              .run(uuidv4(), clientId, runId, exhaustMsg);
          } catch {}
          runSummaries.push(exhaustMsg);
          break;
        }
      }

      // Drain queue up to quotaRemaining
      let pushLog = [];
      try {
        const result = await drainQueueForNiche({ clientId, niche, quota: quotaRemaining, env, workspacePath, runId, runDate });
        pushLog = result.pushLog;
      } catch (err) {
        console.error(`[quota] drainQueueForNiche failed:`, err.message);
        runSummaries.push(`Drain error: ${err.message}`);
        scrapeIterations++;
        continue;
      }

      // GHL failure threshold
      if (pushLog.length > 0) {
        const failCount = pushLog.filter(l => l.ghlStatus === 'failed').length;
        if (failCount / pushLog.length > FAILURE_THRESHOLD) {
          const alertMsg = `GHL failure rate ${Math.round(failCount / pushLog.length * 100)}% — halting quota run`;
          console.error(`[quota] ${alertMsg}`);
          try {
            db.prepare(`INSERT INTO run_events (id, client_id, agent_id, run_id, event_type, message) VALUES (?, ?, 'lead-gen-agent', ?, 'quota_ghl_failure', ?)`)
              .run(uuidv4(), clientId, runId, alertMsg);
          } catch {}
          runSummaries.push(`Halted: ${alertMsg}`);
          break;
        }
      }

      const newTotal = countDailyPushedForDate(clientId, runDate);
      const pushedThisRun = newTotal - totalPushed;
      totalPushed = newTotal;
      runSummaries.push(`Queue drain: +${pushedThisRun} leads (total: ${totalPushed}/${quota})`);
      console.log(`[quota] After drain: ${totalPushed}/${quota} leads pushed`);

      // If drain yielded nothing, force a new scrape next iteration
      if (pushedThisRun === 0) scrapeIterations++;
    }
  } finally {
    db.prepare('UPDATE clients SET quota_running = 0 WHERE id = ?').run(clientId);
    cleanupLeadQueue();
  }

  const auditMsg = totalPushed >= quota
    ? `Quota met: ${totalPushed}/${quota} leads delivered`
    : `Quota partial: ${totalPushed}/${quota} leads`;
  try {
    db.prepare(`INSERT INTO run_events (id, client_id, agent_id, run_id, event_type, message) VALUES (?, ?, 'lead-gen-agent', ?, 'quota_run_complete', ?)`)
      .run(uuidv4(), clientId, uuidv4(), auditMsg);
  } catch {}

  return `${auditMsg}\n\n${runSummaries.join('\n')}`;
}

module.exports = {
  runLeadPipeline,
  runNightlyQuota,
  countDailyPushed,
  buildMetrics,
  buildReport,
  checkAiSignals,
  pushToGHL,
  __testExports: {
    checkAiSignals,
    AI_TIER1,
    // gpt-koda: exported for enrichment-order regression tests only.
    findOwnerEmail,
    pickBestEmail,
    isTrashEmail,
    buildQualificationReason,
    buildProbeQualificationReason,
    normalizePhone,
    scoreIntent,
    intentGradeLabel,
    buildWhyThisLead,
    countPhonePainReviews,
    detectAdSpend,
    detectWebsiteModernity,
    detectLocationCount,
    detectTeamSize,
  },
};
