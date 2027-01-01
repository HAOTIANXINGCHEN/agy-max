import test from 'node:test';
import assert from 'node:assert/strict';
import { formatProbeReport, probeBundleSource, probeLiveAntigravity } from '../lib/compat-probe.mjs';

const HEALTHY_BUNDLE = `(function(){'use strict';
var l0={background:"#FFFFFF",foreground:"#0A0A0C",primary:"#2F75C3"},d0={background:"#070708",foreground:"#FFFFFF",primary:"#2F71E3"};
function s(a,b,c="cmi"){return a.map((d,f)=>{f=d.id||\`\${c}-\${f}\`;d.onClick&&b.set(f,d.onClick);var g={id:f,label:d.nativeLabel??d.label,type:"normal"};return g})}
function t(h,k,u,l,b){var p=V_(l,K_[l])?Rad(b,l):b??{};hbd(h,k,u,p);}
var x={className:"text-muted-foreground truncate min-w-0"},y={z:1,dataTestId:"worked-for-collapsible",defaultExpanded:!1,isActive:a};
async function lc(a,b,c,d){let h={};h.signal=AbortSignal.timeout(d);let k=await c(a,h);if(!k.ok)return console.warn(\`[i18n] Failed to fetch catalog for locale \${b}\`),null;}
var O={CascadeConfigSchema:{}};
function cd(s,v){return v}
function wsd(checkpointConfig=void 0){var x=cd(O.CascadeConfigSchema,checkpointConfig);return{lookupCustomModelInfo:1,customModelInfoOverride:1,x}}
function mCd(){return{getStepRendererConfig:1,hasBeenCollapsed:1,leadingSteps:1}}
function ATd(a,{onRenameClick:b,onRestoreClick:c,onCreateGroup:d}){return[a,b,c,d]}
function Ac(){var o=Object.create(null);o.$typeName=1;return[o.members,'oneof']}
}).call(this);`;

test('probeBundleSource reports pass on a complete Antigravity bundle and highlights 18 decoupled UI primitives', () => {
  const report = probeBundleSource(HEALTHY_BUNDLE, { sourceLabel: 'fixture/main.js' });
  assert.equal(report.ok, true);
  assert.equal(report.status, 'pass');
  assert.equal(report.bindings.uiDecoupledCount, 18);
  assert.deepEqual(report.missingCore, []);
  assert.equal(report.patches.iifeUnwrapped, true);
  assert.equal(report.patches.darkPresetPatched, true);
  assert.equal(report.patches.menuPatched, true);
  assert.equal(report.patches.i18nTimeoutPatched, true);
  const text = formatProbeReport(report);
  assert.match(text, /\[agy-max check:compat\] PASS/);
  assert.match(text, /18\/18 decoupled/);
});

test('probeBundleSource detects degraded hooks and resolves them via compatRules overlay', () => {
  const mutated = HEALTHY_BUNDLE.replace('onCreateGroup:', 'onCreateGroupV250:');
  const before = probeBundleSource(mutated);
  assert.equal(before.status, 'degraded');
  assert.deepEqual(before.missingCore, ['menu']);

  const after = probeBundleSource(mutated, {
    compatRules: {
      bindings: { menu: { includes: ['onRenameClick:', 'onRestoreClick:', 'onCreateGroupV250:'] } }
    }
  });
  assert.equal(after.status, 'pass');
  assert.deepEqual(after.missingCore, []);
  assert.equal(after.bindings.core.find(x => x.key === 'menu').via, 'compat-rule');
});

test('probeLiveAntigravity reads bundle and live window state via injected CDP hooks', async () => {
  const report = await probeLiveAntigravity({
    origin: 'http://127.0.0.1:50786',
    fetchBundle: async () => ({ status: 200, source: HEALTHY_BUNDLE })
  });
  assert.equal(report.ok, true);
  assert.equal(report.origin, 'http://127.0.0.1:50786');
});

test('runtime project schemas supplement only a healthy connected renderer', async t => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'agy-live-probe-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '5012');
  for (const compatError of ['', 'stale client']) {
    const report = await probeLiveAntigravity({
      portFile, fetchTargets: async () => [{ type:'page', url:'http://127.0.0.1:5100/', webSocketDebuggerUrl:'ws://localhost:5012' }],
      fetchBundle: async () => ({ status:200,source:HEALTHY_BUNDLE }),
      connect: async () => ({ send:async () => ({ result: { value: { compatError, unwrapped:true, projectSchemas:['projectSchema'] } } }) })
    });
    assert.equal(report.missingOptional.includes('projectSchema'), Boolean(compatError));
    assert.ok(report.missingOptional.includes('projectResourceSchema'));
    assert.equal(report.bindings.optional.filter(p => p.matched).length, report.summary.optionalMatched);
  }
});

test('check-compat CLI flushes full piped --json output without truncation and sets exit codes cleanly', async t => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { fileURLToPath } = await import('node:url');

  const dir = mkdtempSync(join(tmpdir(), 'agy-check-compat-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/check-compat.mjs', import.meta.url));
  const bundlePath = join(dir, 'main.js');
  // Pad bundle so stdout JSON and probe run realistically through a pipe.
  writeFileSync(bundlePath, `${HEALTHY_BUNDLE}\n// ${'x'.repeat(32768)}\n`);

  const okRun = spawnSync(process.execPath, [script, '--bundle', bundlePath, '--json'], { encoding: 'utf8' });
  assert.equal(okRun.status, 0, okRun.stderr);
  const parsed = JSON.parse(okRun.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.status, 'pass');
  assert.equal(parsed.bindings.uiDecoupledCount, 18);

  const strictRun = spawnSync(process.execPath, [script, '--bundle', bundlePath, '--json', '--strict'], { encoding: 'utf8' });
  assert.equal(strictRun.status, 1);
  assert.equal(JSON.parse(strictRun.stdout).ok, true);

  const badRulesPath = join(dir, 'bad-rules.json');
  writeFileSync(badRulesPath, '{invalid');
  const errRun = spawnSync(process.execPath, [script, '--bundle', bundlePath, '--rules', badRulesPath, '--json'], { encoding: 'utf8' });
  assert.equal(errRun.status, 2);
  const errJson = JSON.parse(errRun.stdout);
  assert.equal(errJson.ok, false);
  assert.equal(errJson.status, 'error');

  const helpRun = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
  assert.equal(helpRun.status, 0);
  assert.match(helpRun.stdout, /Usage: npm run check:compat/);
});

test('check-compat CLI exits promptly after flushing JSON even when live CDP WebSocket never ACKs close', async t => {
  const { createServer } = await import('node:http');
  const { createHash } = await import('node:crypto');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');

  const srv = createServer((req, res) => {
    if (req.url === '/json/list') {
      const port = srv.address().port;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ type: 'page', url: `http://127.0.0.1:${port}/`, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/cdp` }]));
      return;
    }
    if (req.url === '/main.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end(HEALTHY_BUNDLE);
      return;
    }
    res.writeHead(404).end();
  });
  const upgraded = new Set();
  srv.on('upgrade', (req, socket) => {
    upgraded.add(socket);
    socket.once('close', () => upgraded.delete(socket));
    // The CLI exits without a close ACK. Windows may reset this upgraded socket.
    socket.on('error', error => assert.equal(error.code, 'ECONNRESET'));
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', buf => {
      if ((buf[0] & 0x0f) !== 0x1) return; // Intentionally never ACK close frames (opcode 0x8).
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { len = buf.readUInt16BE(2); off = 4; }
      const mask = buf.subarray(off, off + 4);
      const payload = Buffer.alloc(len);
      for (let i = 0; i < len; i++) payload[i] = buf[off + 4 + i] ^ mask[i % 4];
      const msg = JSON.parse(payload.toString('utf8'));
      const resp = Buffer.from(JSON.stringify({ id: msg.id, result: { result: { value: { clientVersion: '2.42.0', unwrapped: true } } } }));
      socket.write(Buffer.concat([Buffer.from([0x81, resp.length]), resp]));
    });
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const dir = mkdtempSync(join(tmpdir(), 'agy-compat-ws-'));
  t.after(async () => {
    for (const socket of upgraded) socket.destroy();
    await new Promise(resolve => srv.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const portFile = join(dir, 'DevToolsActivePort');
  writeFileSync(portFile, `${srv.address().port}\n/devtools/browser/test\n`);
  const script = fileURLToPath(new URL('../scripts/check-compat.mjs', import.meta.url));
  const outcome = await new Promise(resolve => {
    const child = spawn(process.execPath, [script, '--port-file', portFile, '--json']);
    let out = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    const guard = setTimeout(() => { child.kill('SIGKILL'); resolve({ timedOut: true, out }); }, 3000);
    child.on('close', code => { clearTimeout(guard); resolve({ timedOut: false, code, out }); });
  });
  assert.equal(outcome.timedOut, false);
  assert.equal(outcome.code, 0);
  const parsed = JSON.parse(outcome.out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.liveWindow.clientVersion, '2.42.0');
});
