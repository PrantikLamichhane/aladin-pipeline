'use strict';

// Abstraction over Puppeteer for AI widget signal detection.
// Renders pages with full JS execution and intercepts all network requests,
// giving us visibility into GTM-injected scripts, SPA-loaded widgets, and
// anything else that only appears after the browser runs.

let puppeteer;
try { puppeteer = require('puppeteer'); } catch { puppeteer = null; }

const BROWSER_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--no-first-run',
  '--no-zygote',
];

// Patterns that indicate the page is serving a bot-challenge instead of real content.
const BLOCK_PATTERNS = [
  /cf-browser-verification/i,
  /just a moment\.\.\./i,
  /attention required/i,
  /ddos-guard/i,
  /enable javascript and cookies/i,
  /checking your browser/i,
];

async function createBrowser() {
  if (!puppeteer) throw new Error('puppeteer not installed');
  const launchOptions = { headless: true, args: BROWSER_ARGS };
  // Allow environments that ship their own Chrome (CI, Docker, server deploys) to
  // point to it via PUPPETEER_EXECUTABLE_PATH instead of the bundled Chromium.
  const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
  if (executablePath) launchOptions.executablePath = executablePath;
  return puppeteer.launch(launchOptions);
}

async function closeBrowser(browser) {
  try { await browser.close(); } catch {}
}

// Loads a URL in a new page, intercepts all network requests, returns:
//   html        — fully rendered document.body.innerHTML
//   allUrls     — deduplicated list of every URL the page requested (scripts, XHR, iframes, etc.)
//   scriptSrcs  — <script src> values from the rendered DOM
//   iframeSrcs  — <iframe src> values from the rendered DOM
//   blocked     — true if a bot-challenge page was detected
async function scanPage(browser, url, timeoutMs = 20000) {
  const page = await browser.newPage();
  const intercepted = new Set();

  try {
    await page.setRequestInterception(true);
    page.on('request', req => {
      intercepted.add(req.url());
      req.continue();
    });

    await page.setUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    );

    try {
      await page.goto(url, { waitUntil: 'networkidle2', timeout: timeoutMs });
    } catch {
      // networkidle2 timeout is common on heavy pages — still get what loaded
    }

    const html = await page.content();
    const blocked = BLOCK_PATTERNS.some(p => p.test(html));

    const scriptSrcs = await page.$$eval('script[src]', els =>
      els.map(e => e.src).filter(Boolean)
    ).catch(() => []);

    const iframeSrcs = await page.$$eval('iframe[src]', els =>
      els.map(e => e.src).filter(s => s && !s.startsWith('about:') && !s.startsWith('javascript:'))
    ).catch(() => []);

    const allUrls = [...new Set([...intercepted, ...scriptSrcs, ...iframeSrcs])];

    return { html, allUrls, scriptSrcs, iframeSrcs, blocked };
  } catch (err) {
    return { html: '', allUrls: [...intercepted], scriptSrcs: [], iframeSrcs: [], blocked: false };
  } finally {
    await page.close().catch(() => {});
  }
}

module.exports = { createBrowser, closeBrowser, scanPage };
