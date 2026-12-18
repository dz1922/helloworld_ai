#!/usr/bin/env node
// shots.mjs: open pages of a local relay in headless Chromium, over the DevTools protocol with no dependencies, and
// save a full-page PNG of each in light and dark, at desktop and phone width. It fails when a page requests anything
// from another origin, logs an error (a CSP violation or a failed request is one, so a 404 page fails too), or throws.
//
//   node shots.mjs <base url> <out dir> <name>=<path> ...
//
// The browser is $HWV_CHROME, else the newest Playwright Chromium under ~/.cache/ms-playwright. With neither, it
// exits 3; `node shots.mjs --probe` only says which, by exiting 0 or 3. A page is ready when its <main> holds
// something other than the loading line.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [base, outDir, ...pages] = process.argv.slice(2);
if (base === '--probe') process.exit(findChrome() ? 0 : 3);
if (!base || !outDir || pages.length === 0 || pages.some((p) => !/^[\w-]+=\//.test(p))) {
  console.error('usage: node shots.mjs <base url> <out dir> <name>=<path> ...');
  process.exit(2);
}
const VIEWS = [
  { name: 'desktop-light', width: 1280, height: 860, scale: 1, mobile: false, scheme: 'light' },
  { name: 'desktop-dark', width: 1280, height: 860, scale: 1, mobile: false, scheme: 'dark' },
  { name: 'phone-light', width: 390, height: 844, scale: 2, mobile: true, scheme: 'light' },
  { name: 'phone-dark', width: 390, height: 844, scale: 2, mobile: true, scheme: 'dark' },
];

function findChrome() {
  if (process.env.HWV_CHROME) return process.env.HWV_CHROME;
  const cache = path.join(os.homedir(), '.cache', 'ms-playwright');
  const candidates = [];
  for (const dir of fs.existsSync(cache) ? fs.readdirSync(cache) : []) {
    const [, kind, rev] = dir.match(/^(chromium_headless_shell|chromium)-(\d+)$/) ?? [];
    if (!kind) continue;
    for (const bin of ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell', 'chrome-linux64/chrome', 'chrome-linux/chrome']) {
      const file = path.join(cache, dir, bin);
      if (fs.existsSync(file)) candidates.push({ file, rank: Number(rev) * 2 + (kind === 'chromium_headless_shell' ? 1 : 0) });
    }
  }
  return candidates.sort((a, b) => b.rank - a.rank)[0]?.file;
}

const chrome = findChrome();
if (!chrome) {
  console.error('shots: no Chromium found; set HWV_CHROME or install one with Playwright');
  process.exit(3);
}
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hwv-chrome-'));
const browser = spawn(chrome, [
  '--headless', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
  '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--disable-extensions', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
const cleanup = () => {
  browser.kill('SIGKILL');
  fs.rmSync(profile, { recursive: true, force: true });
};
process.on('exit', cleanup);

const wsUrl = await new Promise((resolve, reject) => {
  let err = '';
  const timer = setTimeout(() => reject(new Error(`Chromium did not start:\n${err}`)), 15000);
  browser.stderr.on('data', (chunk) => {
    err += chunk;
    const found = err.match(/DevTools listening on (ws:\/\/\S+)/);
    if (found) {
      clearTimeout(timer);
      resolve(found[1]);
    }
  });
  browser.on('exit', (code) => reject(new Error(`Chromium exited with ${code}:\n${err}`)));
});

// A minimal DevTools client: send(method, params, session) resolves with the result; on(method, fn) hears events.
const ws = new WebSocket(wsUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});
let nextId = 0;
const pending = new Map();
const listeners = [];
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id !== undefined) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
    else resolve(msg.result);
  } else {
    for (const fn of listeners) fn(msg);
  }
};
const send = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const origin = new URL(base).origin;
const problems = [];
const saved = [];
const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const s = (method, params) => send(method, params, sessionId);
let current = '';
listeners.push((msg) => {
  if (msg.sessionId !== sessionId) return;
  const p = msg.params;
  if (msg.method === 'Network.requestWillBeSent') {
    const url = p.request.url;
    if (!url.startsWith('data:') && new URL(url).origin !== origin) problems.push(`${current}: requested ${url}`);
  } else if (msg.method === 'Runtime.exceptionThrown') {
    problems.push(`${current}: threw ${p.exceptionDetails.exception?.description ?? p.exceptionDetails.text}`);
  } else if (msg.method === 'Runtime.consoleAPICalled' && p.type === 'error') {
    problems.push(`${current}: console.error ${p.args.map((a) => a.value ?? a.description).join(' ')}`);
  } else if (msg.method === 'Log.entryAdded' && p.entry.level === 'error' && !/favicon/.test(p.entry.url ?? '')) {
    problems.push(`${current}: ${p.entry.source} ${p.entry.text}`);
  }
});
await Promise.all(['Page.enable', 'Network.enable', 'Runtime.enable', 'Log.enable'].map((m) => s(m)));
fs.mkdirSync(outDir, { recursive: true });

for (const view of VIEWS) {
  await s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: view.scheme }] });
  for (const page of pages) {
    const [name, route] = page.split(/=(.*)/s);
    current = `${name} ${view.name}`;
    await s('Emulation.setDeviceMetricsOverride', {
      width: view.width, height: view.height, deviceScaleFactor: view.scale, mobile: view.mobile,
    });
    await s('Page.navigate', { url: new URL(route, base).href });
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      await sleep(100);
      const { result } = await s('Runtime.evaluate', {
        expression: "document.readyState === 'complete' && !!document.querySelector('main > :not(.loading)')",
        returnByValue: true,
      });
      ready = result.value === true;
    }
    if (!ready) problems.push(`${current}: never finished loading`);
    await sleep(500); // past the entrance of the loaded content
    const { cssContentSize } = await s('Page.getLayoutMetrics');
    const height = Math.min(Math.ceil(cssContentSize.height), 6000);
    await s('Emulation.setDeviceMetricsOverride', {
      width: view.width, height: Math.max(height, view.height), deviceScaleFactor: view.scale, mobile: view.mobile,
    });
    await sleep(150);
    const { data } = await s('Page.captureScreenshot', { format: 'png' });
    const file = path.join(outDir, `${name}-${view.name}.png`);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    saved.push(file);
  }
}
ws.close();
for (const file of saved) console.log(file);
for (const problem of problems) console.error(`shots: ${problem}`);
console.log(`${saved.length} screenshots, ${problems.length} problems`);
process.exit(problems.length ? 1 : 0);
