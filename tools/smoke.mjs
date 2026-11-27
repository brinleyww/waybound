// Headless browser smoke test over the Chrome DevTools Protocol. Zero dependencies: uses the installed
// Chrome or Edge, Node's built-in fetch and WebSocket (Node 22+).
//
//   node tools/smoke.mjs [cdpPort] [options]
//
//   --port <n>          remote debugging port (default 9333; the first bare number also sets it)
//   --serve <n>         start tools/serve.mjs on this port for the run (0 = any free port)
//   --url <url>         page to open instead (default: the served root, or http://127.0.0.1:8080/)
//   --path <p>          path below the served root (default "/")
//   --query <qs>        query string appended to the url, e.g. "size=64&seed=3"
//   --wait <ms>         settle time after the load event (default 1500)
//   --wait-for <expr>   poll this JS expression until truthy (up to --timeout) before evaluating
//   --eval <expr>       evaluate in the page (promises are awaited); result is JSON in "eval.value"
//   --script <file>     run a JS file in the page as the body of an async function (await allowed;
//                       `return value;` puts the value in "eval.value")
//   --screenshot <png>  save a PNG of the viewport
//   --size <WxH>        viewport (default 1280x720)
//   --timeout <ms>      overall limit (default 60000)
//   --browser <exe>     browser executable (default: CHROME_PATH, then Chrome, then Edge)
//   --allow-errors      exit 0 even when console errors / exceptions were seen
//   --cpu-throttle <n>  slow the page's CPU down n times (4 is roughly an old laptop, 6 a weak tablet)
//   --gpu <backend>     ANGLE backend instead of the platform default, e.g. "swiftshader" for a
//                       software renderer (the worst case the low quality tier has to survive)
//
// Frame-time check under load (see tools/perf-probe.js):
//   node tools/smoke.mjs 9333 --serve 0 --query "autostart=1&size=large&probeVehicles=200" \
//     --wait-for "window.__game.ready" --script tools/perf-probe.js --cpu-throttle 4 --timeout 180000
//
// Prints one JSON object: { ok, url, title, errors[], warnings[], logs[], failedRequests[], eval, screenshot,
// loadMs, totalMs, browser }. Exit code 0 when ok, 1 otherwise, 2 on usage/launch problems.
// The browser is always killed and its throwaway profile removed.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './serve.mjs';

function parseArgs(argv) {
  const o = { port: 9333, serve: null, url: null, path: '/', query: '', wait: 1500, waitFor: null, eval: null, script: null, screenshot: null, size: '1280x720', timeout: 60000, browser: null, allowErrors: false, cpuThrottle: 1, gpu: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error('missing value for ' + a); return argv[++i]; };
    if (/^\d+$/.test(a)) o.port = Number(a);
    else if (a === '--port') o.port = Number(next());
    else if (a === '--serve') o.serve = Number(next());
    else if (a === '--url') o.url = next();
    else if (a === '--path') o.path = next();
    else if (a === '--query') o.query = next().replace(/^\?/, '');
    else if (a === '--wait') o.wait = Number(next());
    else if (a === '--wait-for') o.waitFor = next();
    else if (a === '--eval') o.eval = next();
    else if (a === '--script') o.script = next();
    else if (a === '--screenshot') o.screenshot = next();
    else if (a === '--size') o.size = next();
    else if (a === '--timeout') o.timeout = Number(next());
    else if (a === '--browser') o.browser = next();
    else if (a === '--allow-errors') o.allowErrors = true;
    else if (a === '--cpu-throttle') o.cpuThrottle = Math.max(1, Number(next()) || 1);
    else if (a === '--gpu') o.gpu = next();
    else throw new Error('unknown argument ' + a);
  }
  return o;
}

function findBrowser(explicit) {
  const env = process.env;
  const candidates = [
    explicit, env.CHROME_PATH,
    env.PROGRAMFILES && path.join(env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe'),
    env['PROGRAMFILES(X86)'] && path.join(env['PROGRAMFILES(X86)'], 'Google/Chrome/Application/chrome.exe'),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
    env['PROGRAMFILES(X86)'] && path.join(env['PROGRAMFILES(X86)'], 'Microsoft/Edge/Application/msedge.exe'),
    env.PROGRAMFILES && path.join(env.PROGRAMFILES, 'Microsoft/Edge/Application/msedge.exe'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge',
  ];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill('SIGKILL');
  } catch { /* already gone */ }
}

async function removeDir(dir) {
  for (let i = 0; i < 10; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch { await sleep(200); }
  }
}

/** Minimal CDP client on one target. */
function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    const handlers = new Map();
    ws.addEventListener('error', () => reject(new Error('CDP socket error')));
    ws.addEventListener('close', () => { for (const p of pending.values()) p.reject(new Error('CDP socket closed')); pending.clear(); });
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      if (msg.id !== undefined) {
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
      } else if (msg.method) {
        const list = handlers.get(msg.method);
        if (list) for (const fn of list) fn(msg.params);
      }
    });
    ws.addEventListener('open', () => resolve({
      send(method, params = {}) {
        const id = nextId++;
        return new Promise((res, rej) => { pending.set(id, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id, method, params })); });
      },
      on(method, fn) { if (!handlers.has(method)) handlers.set(method, []); handlers.get(method).push(fn); },
      close() { try { ws.close(); } catch { /* ignore */ } },
    }));
  });
}

function describeArg(a) {
  if (a.value !== undefined) return typeof a.value === 'string' ? a.value : JSON.stringify(a.value);
  return a.description || a.unserializableValue || a.type;
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) {
    console.error(String(e.message) + '\nsee the header of tools/smoke.mjs for usage');
    process.exit(2);
  }
  const started = Date.now();
  const result = { ok: false, url: '', title: '', errors: [], warnings: [], logs: [], failedRequests: [], eval: null, screenshot: null, loadMs: 0, totalMs: 0, browser: '' };
  let server = null, child = null, cdp = null, profile = null;
  let exitCode = 1;
  const deadline = started + opts.timeout;
  const guard = setTimeout(() => {
    result.errors.push('smoke: timed out after ' + opts.timeout + ' ms');
    finish().then(() => process.exit(1));
  }, opts.timeout + 5000);

  let finished = false;
  async function finish() {
    if (finished) return;
    finished = true;
    result.totalMs = Date.now() - started;
    if (cdp) cdp.close();
    killTree(child);
    if (server) await server.close().catch(() => {});
    if (profile) await removeDir(profile);
    clearTimeout(guard);
    console.log(JSON.stringify(result, null, 2));
  }

  try {
    const exe = findBrowser(opts.browser);
    if (!exe) { result.errors.push('smoke: no Chrome or Edge found (set CHROME_PATH or pass --browser)'); exitCode = 2; return; }
    result.browser = exe;

    let base = opts.url;
    if (opts.serve !== null) { server = await startServer(opts.serve, undefined, { quiet: true }); if (!base) base = server.url; }
    if (!base) base = 'http://127.0.0.1:8080/';
    const u = new URL(opts.url ? base : opts.path.replace(/^\//, ''), base);
    if (opts.query) u.search = opts.query;
    result.url = u.href;

    const [w, h] = opts.size.split('x').map(Number);
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'waybound-smoke-'));
    const args = [
      '--headless=new',
      '--remote-debugging-port=' + opts.port,
      '--user-data-dir=' + profile,
      opts.gpu ? '--use-angle=' + opts.gpu : process.platform === 'win32' ? '--use-angle=d3d11' : '--use-angle=swiftshader',
      '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-component-update',
      '--disable-background-networking', '--disable-sync', '--mute-audio', '--hide-scrollbars',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
      '--window-size=' + w + ',' + h,
      'about:blank',
    ];
    if (process.platform !== 'win32' || opts.gpu === 'swiftshader') args.splice(4, 0, '--enable-unsafe-swiftshader');
    child = spawn(exe, args, { stdio: 'ignore' });
    child.on('error', (e) => result.errors.push('smoke: browser failed to start: ' + e.message));

    // Wait for the debugging endpoint.
    let target = null;
    while (Date.now() < Math.min(deadline, started + 20000)) {
      try {
        const list = await (await fetch('http://127.0.0.1:' + opts.port + '/json/list')).json();
        target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (target) break;
      } catch { /* not up yet */ }
      if (child.exitCode !== null) break;
      await sleep(150);
    }
    if (!target) { result.errors.push('smoke: could not reach the browser on port ' + opts.port + ' (port in use?)'); exitCode = 2; return; }

    cdp = await connect(target.webSocketDebuggerUrl);
    cdp.on('Runtime.exceptionThrown', (p) => {
      const d = p.exceptionDetails;
      const text = (d.exception && (d.exception.description || d.exception.value)) || d.text;
      result.errors.push('exception: ' + text + (d.url ? ' @ ' + d.url + ':' + d.lineNumber : ''));
    });
    cdp.on('Runtime.consoleAPICalled', (p) => {
      const text = p.args.map(describeArg).join(' ');
      if (p.type === 'error' || p.type === 'assert') result.errors.push('console.error: ' + text);
      else if (p.type === 'warning') result.warnings.push(text);
      else if (result.logs.length < 200) result.logs.push(text);
    });
    cdp.on('Log.entryAdded', (p) => {
      const e = p.entry;
      if (e.url && e.url.endsWith('/favicon.ico')) return; // browsers probe it on their own
      if (e.level === 'error') result.errors.push('log: ' + e.text + (e.url ? ' @ ' + e.url : ''));
      else if (e.level === 'warning') result.warnings.push(e.text);
    });
    const requests = new Map();
    cdp.on('Network.requestWillBeSent', (p) => requests.set(p.requestId, p.request.url));
    cdp.on('Network.responseReceived', (p) => { if (p.response.status >= 400 && !p.response.url.endsWith('/favicon.ico')) result.failedRequests.push(p.response.status + ' ' + p.response.url); });
    cdp.on('Network.loadingFailed', (p) => { if (!p.canceled) result.failedRequests.push((p.errorText || 'failed') + ' ' + (requests.get(p.requestId) || '')); });
    let loaded = false;
    cdp.on('Page.loadEventFired', () => { loaded = true; });

    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Network.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    if (opts.cpuThrottle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: opts.cpuThrottle });

    const navStart = Date.now();
    const nav = await cdp.send('Page.navigate', { url: u.href });
    if (nav.errorText) { result.errors.push('navigate: ' + nav.errorText); return; }
    while (!loaded && Date.now() < deadline) await sleep(50);
    result.loadMs = Date.now() - navStart;
    if (!loaded) result.errors.push('smoke: load event did not fire');
    await sleep(opts.wait);

    const evaluate = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (r.exceptionDetails) {
        const d = r.exceptionDetails;
        throw new Error((d.exception && (d.exception.description || String(d.exception.value))) || d.text);
      }
      return r.result.value;
    };

    if (opts.waitFor) {
      let okWait = false;
      while (Date.now() < deadline) {
        try { if (await evaluate('!!(' + opts.waitFor + ')')) { okWait = true; break; } } catch { /* page not ready */ }
        await sleep(100);
      }
      if (!okWait) result.errors.push('smoke: --wait-for never became true: ' + opts.waitFor);
    }

    // A script file runs as the body of an async function: use `return value;` to report a result.
    const NL = String.fromCharCode(10);
    const source = opts.script ? '(async () => {' + NL + fs.readFileSync(opts.script, 'utf8') + NL + '})()' : opts.eval;
    if (source) {
      try { result.eval = { value: await evaluate(source) }; }
      catch (e) { result.eval = { error: String(e.message || e) }; result.errors.push('eval: ' + result.eval.error); }
    }

    try { result.title = await evaluate('document.title'); } catch { /* ignore */ }

    if (opts.screenshot) {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const file = path.resolve(opts.screenshot);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      result.screenshot = file;
    }

    result.ok = result.errors.length === 0 && result.failedRequests.length === 0;
    exitCode = result.ok || opts.allowErrors ? 0 : 1;
  } catch (e) {
    result.errors.push('smoke: ' + String((e && e.stack) || e));
  } finally {
    await finish();
    process.exit(exitCode);
  }
}

main();
