const crypto = require('crypto');

const TWILIO_API_BASE = 'https://api.twilio.com/2010-04-01';

async function createCall({ accountSid, authToken, from, to, twimlUrl, timeout = 20, machineDetection, asyncAmdStatusCallback, statusCallback, statusCallbackEvent }) {
  const url = `${TWILIO_API_BASE}/Accounts/${accountSid}/Calls.json`;
  const credentials = Buffer.from(`${accountSid}:${authToken}`).toString('base64');

  const params = new URLSearchParams({
    To: to,
    From: from,
    Url: twimlUrl,
    Timeout: String(timeout),
  });
  if (machineDetection)        params.set('MachineDetection',       machineDetection);
  if (asyncAmdStatusCallback) {
    params.set('AsyncAmd',               'true');         // required to enable async AMD mode
    params.set('AsyncAmdStatusCallback', asyncAmdStatusCallback);
  }
  if (statusCallback)          params.set('StatusCallback',         statusCallback);
  if (statusCallbackEvent)     params.set('StatusCallbackEvent',    statusCallbackEvent);

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params.toString(),
  });

  const data = await response.json();
  if (!response.ok) {
    throw new Error(`Twilio createCall failed (${response.status}): ${data.message || JSON.stringify(data)}`);
  }
  return data; // { sid, status, ... }
}

// Twilio HMAC-SHA1 webhook signature verification
// https://www.twilio.com/docs/usage/webhooks/webhooks-security
function verifySignature({ authToken, url, params, signature }) {
  if (!signature) return false;
  const sortedKeys = Object.keys(params || {}).sort();
  const str = url + sortedKeys.map(k => `${k}${params[k]}`).join('');
  const expected = crypto.createHmac('sha1', authToken).update(str, 'utf8').digest('base64');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  } catch {
    return false;
  }
}

async function createCanaryCall({ accountSid, authToken, from, to }) {
  const url = `${TWILIO_API_BASE}/Accounts/${accountSid}/Calls.json`;
  const credentials = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
  const params = new URLSearchParams({
    To:    to,
    From:  from,
    Twiml: '<Response><Hangup/></Response>',
  });
  const response = await fetch(url, {
    method:  'POST',
    headers: { Authorization: `Basic ${credentials}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body:    params.toString(),
    signal:  AbortSignal.timeout(10000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`Twilio canary failed (${response.status}): ${data.message || JSON.stringify(data)}`);
  return data;
}

module.exports = { createCall, createCanaryCall, verifySignature };
