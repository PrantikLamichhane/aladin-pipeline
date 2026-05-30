'use strict';

const { v4: uuidv4 } = require('uuid');
const db = require('../db/schema');
const { createCall, createCanaryCall } = require('./twilioClient');

// In-memory map: callSid → { resolve, probeId, clientId, resolved }
const pendingProbes = new Map();

function getTwilioEnv(env) {
  return {
    accountSid:  env.TWILIO_ACCOUNT_SID  || process.env.TWILIO_ACCOUNT_SID,
    authToken:   env.TWILIO_AUTH_TOKEN   || process.env.TWILIO_AUTH_TOKEN,
    fromNumber:  (env.TWILIO_PHONE_NUMBER || process.env.TWILIO_PHONE_NUMBER || '').split(',')[0].trim(),
    baseUrl:     env.PLATFORM_BASE_URL   || process.env.PLATFORM_BASE_URL,
    dailyBudget: parseFloat(env.VOICE_PROBE_DAILY_BUDGET_USD || process.env.VOICE_PROBE_DAILY_BUDGET_USD || '10'),
  };
}

function todaySpend(clientId) {
  return db.prepare(`
    SELECT COALESCE(SUM(cost_usd), 0) as total
    FROM voice_probe_attempts
    WHERE client_id = ? AND date(started_at) = date('now')
  `).get(clientId)?.total || 0;
}

// AMD AnsweredBy → internal call_type
function amdToCallType(answeredBy) {
  if (!answeredBy) return 'inconclusive';
  if (answeredBy === 'human') return 'live_answer';
  if (answeredBy.startsWith('machine')) return 'voicemail';
  return 'inconclusive';
}

async function probeLead({ clientId, runId, lead, env, probeTimeoutMs = 120000 }) {
  const phone = (lead.phone || '').trim();
  if (!phone) {
    return { status: 'skipped_no_phone', hasVoiceAi: false, confidence: 'low', call_type: 'no_answer', reason: 'no phone number' };
  }

  const { accountSid, authToken, fromNumber, baseUrl, dailyBudget } = getTwilioEnv(env);
  if (!accountSid || !authToken || !fromNumber) {
    return { status: 'skipped_no_config', hasVoiceAi: false, confidence: 'low', call_type: 'no_answer', reason: 'Twilio not configured' };
  }

  if (todaySpend(clientId) >= dailyBudget) {
    return { status: 'skipped_budget', hasVoiceAi: false, confidence: 'low', call_type: 'no_answer', reason: `daily budget $${dailyBudget} reached` };
  }

  const probeId = uuidv4();
  db.prepare(`
    INSERT INTO voice_probe_attempts (id, client_id, run_id, business_name, phone, status, started_at)
    VALUES (?, ?, ?, ?, ?, 'dialing', datetime('now'))
  `).run(probeId, clientId, runId || '', lead.name || '', phone);

  const twimlUrl       = `${baseUrl}/api/webhooks/twilio/twiml/probe`;
  const amdCallbackUrl = `${baseUrl}/api/webhooks/twilio/amd-status`;
  const statusUrl      = `${baseUrl}/api/webhooks/twilio/call-status`;

  let callSid;
  try {
    const callResult = await createCall({
      accountSid, authToken, from: fromNumber, to: phone,
      twimlUrl, timeout: 20,
      machineDetection:       'Enable',
      asyncAmdStatusCallback: amdCallbackUrl,
      statusCallback:         statusUrl,
      statusCallbackEvent:    'completed',
    });
    callSid = callResult.sid;
    db.prepare('UPDATE voice_probe_attempts SET twilio_call_sid = ? WHERE id = ?').run(callSid, probeId);
  } catch (err) {
    db.prepare(`UPDATE voice_probe_attempts SET status = 'error', error = ? WHERE id = ?`).run(err.message, probeId);
    return { status: 'error', hasVoiceAi: false, confidence: 'low', call_type: 'no_answer', reason: `call failed: ${err.message}` };
  }

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingProbes.delete(callSid);
      try {
        db.prepare(`UPDATE voice_probe_attempts SET status = 'timeout', call_type = 'no_answer' WHERE id = ?`).run(probeId);
      } catch {}
      resolve({ status: 'timeout', hasVoiceAi: false, confidence: 'low', call_type: 'no_answer', reason: 'no answer — call timed out' });
    }, probeTimeoutMs);

    pendingProbes.set(callSid, {
      resolve: (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      probeId,
      clientId,
      resolved: false,
    });
  });
}

// Called by twilioCallbacks when AMD result or call-status arrives
function resolveProbeAmd(callSid, { callType, answeredBy = null }) {
  const pending = pendingProbes.get(callSid);

  const probeId = pending?.probeId
    || db.prepare('SELECT id FROM voice_probe_attempts WHERE twilio_call_sid = ?').get(callSid)?.id;

  const costUsd = 0.003; // AMD probe is cheaper — no recording or transcription

  try {
    db.prepare(`
      UPDATE voice_probe_attempts
      SET status = 'completed', has_voice_ai = 0, confidence = 'high', call_type = ?,
          reason = ?, cost_usd = ?, completed_at = datetime('now')
      WHERE id = ?
    `).run(callType, answeredBy || callType, costUsd, probeId);
  } catch (err) {
    console.error('[voiceProbe] DB update failed:', err.message);
  }

  if (pending && !pending.resolved) {
    pending.resolved = true;
    pendingProbes.delete(callSid);
    pending.resolve({
      status:     'completed',
      hasVoiceAi: false,
      call_type:  callType,
      confidence: 'high',
      reason:     answeredBy ? `AMD: ${answeredBy}` : callType,
    });
  }
}

async function probeAndClassifyBatch({ clientId, runId, leads, env, concurrency = 5, timeoutMs = 120000 }) {
  if (!leads || leads.length === 0) return [];

  let active = 0;
  const queue = [];

  function acquire() {
    return new Promise(resolve => {
      if (active < concurrency) { active++; resolve(); }
      else queue.push(resolve);
    });
  }

  function release() {
    active--;
    if (queue.length > 0) { active++; queue.shift()(); }
  }

  const leadKey = (lead) => `${lead.phone || ''}|${lead.name || ''}`;

  const probeOne = async (lead) => {
    await acquire();
    await new Promise(r => setTimeout(r, Math.floor(Math.random() * 3000) + 1000));
    try {
      const result = await Promise.race([
        probeLead({ clientId, runId, lead, env, probeTimeoutMs: timeoutMs }),
        new Promise(resolve =>
          setTimeout(() => resolve({ status: 'timeout', hasVoiceAi: false, confidence: 'low', call_type: 'no_answer', reason: 'batch timeout' }), timeoutMs)
        ),
      ]);
      return { leadKey: leadKey(lead), ...result };
    } catch (err) {
      return { leadKey: leadKey(lead), status: 'error', hasVoiceAi: false, confidence: 'low', call_type: 'no_answer', reason: err.message };
    } finally {
      release();
    }
  };

  return Promise.all(leads.map(lead => probeOne(lead)));
}

async function runCanaryCheck({ env }) {
  const canaryNumber = env.TWILIO_CANARY_NUMBER || process.env.TWILIO_CANARY_NUMBER;
  if (!canaryNumber) return { ok: true, reason: 'no canary number configured — skipping' };

  const numbers = (env.TWILIO_PHONE_NUMBER || process.env.TWILIO_PHONE_NUMBER || '')
    .split(',').map(n => n.trim()).filter(Boolean);
  if (!numbers.length) return { ok: true, reason: 'no Twilio number configured — skipping' };

  const { accountSid, authToken } = getTwilioEnv(env);
  if (!accountSid || !authToken) return { ok: true, reason: 'Twilio credentials not configured — skipping' };

  for (const fromNumber of numbers) {
    try {
      await createCanaryCall({ accountSid, authToken, from: fromNumber, to: canaryNumber });
      return { ok: true, activeNumber: fromNumber };
    } catch (err) {
      console.warn(`[canary] number ${fromNumber} failed: ${err.message}`);
    }
  }

  return { ok: false, error: `All ${numbers.length} Twilio number(s) failed canary check` };
}

module.exports = { pendingProbes, probeLead, resolveProbeAmd, amdToCallType, probeAndClassifyBatch, runCanaryCheck };
