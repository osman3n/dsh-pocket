// Tailscale mode: CLI parsing, non-destructive Serve ownership and service lifecycle.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  normalizeTailscaleHostname,
  parseTailscaleStatus,
  inspectTailscaleServe,
  startTailscaleTunnel,
  stopTailscaleServe,
} from '../lib/tailscale.mjs';
import { createPocketService } from '../lib/service.mjs';
import { setTunnelMode, tunnelMode } from '../lib/settings.mjs';

const HOST = 'demo-host.tail1234.ts.net';
const statusJson = (overrides = {}) => JSON.stringify({
  BackendState: 'Running',
  Self: { DNSName: `${HOST}.`, Online: true, ...overrides.Self },
  ...overrides,
});
const ownServe = (port = 3081, host = HOST) => JSON.stringify({
  TCP: { '443': { HTTPS: true } },
  Web: { [`${host}:443`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } },
});
async function waitForMarker(file) {
  for (let i = 0; i < 100; i++) {
    try { return await readFile(file, 'utf8'); } catch { await new Promise((r) => setTimeout(r, 10)); }
  }
  throw new Error(`marker was not written: ${file}`);
}

function fakeCli({ serve = '{}' } = {}) {
  let current = serve;
  const calls = [];
  const run = async (args) => {
    calls.push([...args]);
    if (args[0] === 'status') return { code: 0, stdout: statusJson(), stderr: '' };
    if (args[0] === 'serve' && args[1] === 'status') return { code: 0, stdout: current, stderr: '' };
    if (args.includes('off')) {
      current = '{}';
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'serve' && args.includes('--bg')) {
      const target = args.at(-1);
      current = ownServe(Number(target.split(':').at(-1)));
      return { code: 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected tailscale args: ${args.join(' ')}`);
  };
  return { run, calls, get serve() { return current; } };
}

test('tailscale hostname normalizes case, scheme, port, path and trailing dots', () => {
  assert.equal(normalizeTailscaleHostname(`HTTPS://${HOST}.:443/path?x=1`), HOST);
  assert.equal(normalizeTailscaleHostname(''), '');
});

test('parseTailscaleStatus requires a running, online node with MagicDNS', () => {
  assert.deepEqual(parseTailscaleStatus(statusJson()), { hostname: HOST, state: 'Running', online: true });
  assert.throws(() => parseTailscaleStatus(statusJson({ BackendState: 'Stopped' })), /Tailscale 未连接/);
  assert.throws(() => parseTailscaleStatus(statusJson({ Self: { DNSName: '', Online: true } })), /MagicDNS/);
  assert.throws(() => parseTailscaleStatus(statusJson({ Self: { DNSName: `${HOST}.`, Online: false } })), /离线/);
  assert.throws(() => parseTailscaleStatus('not json'), /无法读取 Tailscale 状态/);
});

test('inspectTailscaleServe recognizes only the exact Pocket mapping', () => {
  const opts = { hostname: HOST, port: 3081 };
  assert.equal(inspectTailscaleServe('{}', opts).state, 'empty');
  assert.equal(inspectTailscaleServe(ownServe(), opts).state, 'ours');
  assert.equal(inspectTailscaleServe(ownServe(3082), opts).state, 'conflict');
  assert.equal(inspectTailscaleServe(ownServe(3081, 'other.tail1234.ts.net'), opts).state, 'conflict');
  assert.equal(inspectTailscaleServe(JSON.stringify({
    TCP: { '443': { HTTPS: true } },
    Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3081' }, '/other': { Proxy: 'http://127.0.0.1:4000' } } } },
  }), opts).state, 'conflict');
  assert.equal(inspectTailscaleServe(JSON.stringify({
    ...JSON.parse(ownServe()), AllowFunnel: { [`${HOST}:443`]: true },
  }), opts).state, 'conflict');
});

test('startTailscaleTunnel creates, adopts and removes only the exact tailnet-only mapping', async () => {
  const cli = fakeCli();
  const ts = await startTailscaleTunnel({ hostname: HOST, port: 3081, run: cli.run });
  assert.equal(ts.url, `https://${HOST}`);
  assert.equal(ts.managedBy, 'tailscale');
  const create = cli.calls.find((c) => c.includes('--bg'));
  assert.deepEqual(create, ['serve', '--bg', '--yes', '--https=443', 'http://127.0.0.1:3081']);
  assert.equal(JSON.parse(cli.serve).Web[`${HOST}:443`].Handlers['/'].Proxy, 'http://127.0.0.1:3081');
  assert.equal(await ts.kill(), true);
  assert.equal(cli.serve, '{}');
  assert.deepEqual(cli.calls.filter((c) => c.includes('off')).at(-1), ['serve', '--https=443', 'off']);
  assert.equal(await ts.kill(), false, 'kill is idempotent');

  const adopted = fakeCli({ serve: ownServe() });
  const again = await startTailscaleTunnel({ hostname: HOST, port: 3081, run: adopted.run });
  assert.equal(adopted.calls.some((c) => c.includes('--bg')), false, 'existing exact mapping is adopted without rewrite');
  assert.equal(await again.kill(), true);
  assert.equal(adopted.serve, '{}');
});

test('Tailscale mode fails closed for mismatched nodes, missing config and foreign Serve mappings', async () => {
  await assert.rejects(startTailscaleTunnel({ hostname: '', port: 3081, run: async () => { throw new Error('must not run'); } }), /请先填写/);
  const wrongHost = fakeCli();
  await assert.rejects(startTailscaleTunnel({ hostname: 'other.tail1234.ts.net', port: 3081, run: wrongHost.run }), /域名不匹配/);
  assert.equal(wrongHost.calls.some((c) => c.includes('--bg') || c.includes('off')), false);
  const foreign = fakeCli({ serve: ownServe(58322) });
  await assert.rejects(startTailscaleTunnel({ hostname: HOST, port: 3081, run: foreign.run }), /不会覆盖/);
  assert.equal(foreign.calls.some((c) => c.includes('--bg') || c.includes('off')), false);
  assert.deepEqual(JSON.parse(foreign.serve), JSON.parse(ownServe(58322)));
  assert.equal(await stopTailscaleServe({ hostname: HOST, port: 3081 }, { run: foreign.run }), false);
  assert.equal(foreign.calls.some((c) => c.includes('off')), false, 'stop never removes a mapping changed by the user');
});

test('settings persist the third tunnel mode; Tailscale is a fixed credential domain', async () => {
  const prev = process.env.DSH_HOME;
  const dir = await mkdtemp(join(tmpdir(), 'pocket-tailscale-mode-'));
  process.env.DSH_HOME = dir;
  try {
    setTunnelMode('tailscale');
    assert.equal(tunnelMode(), 'tailscale');
    const { credentialKindForHost } = await import('../lib/index.js');
    assert.equal(credentialKindForHost(HOST), 'persistent', 'fixed tailnet domain must not rotate its PIN');
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
    await rm(dir, { recursive: true, force: true });
  }
});

function tailscaleInternals(events) {
  return {
    lanIPv4: () => '192.168.1.50',
    lanCandidates: async () => ['192.168.1.50'],
    encodeQr: async (text) => `data:qr;${text}`,
    createProxy: async ({ port }) => ({ port, close: async () => { events.push('proxy-closed'); } }),
    startTunnel: async () => { events.push('quick-started'); return 'https://random.trycloudflare.com'; },
    startNamedTunnel: async () => { events.push('named-started'); return { url: `https://${HOST}`, kill: () => {} }; },
    startTailscaleTunnel: async ({ hostname, port }) => {
      events.push(`tailscale-started:${hostname}:${port}`);
      return {
        url: `https://${hostname}`,
        kill: async () => { events.push('tailscale-kill'); await new Promise((r) => setTimeout(r, 15)); },
      };
    },
  };
}

test('service starts Tailscale without Cloudflare, preserves PIN, and persists restore intent', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pocket-tailscale-service-'));
  const events = [];
  const make = (tag) => createPocketService({
    dshPort: 58322, port: 3081, home,
    getTunnelConfig: () => ({ mode: 'tailscale', hostname: HOST, token: '' }),
    onTunnelReady: (mode) => events.push(`${tag}:ready:${mode}`),
    internals: tailscaleInternals(events),
  });
  try {
    const first = make('first');
    assert.equal(await first.startTunnel(), `https://${HOST}`);
    assert.deepEqual(events.filter((e) => e.startsWith('tailscale-started:')), [`tailscale-started:${HOST}:3081`]);
    assert.equal(events.some((e) => e.startsWith('quick-started') || e.startsWith('named-started')), false, 'no Cloudflare process is started');
    assert.ok(events.includes('first:ready:tailscale'));
    const status = await first.status();
    assert.equal(status.tunnelRunning, true);
    assert.equal(status.tunnelUrl, `https://${HOST}`);
    assert.equal(status.tunnelQr, `data:qr;https://${HOST}`);
    assert.equal(status.tunnelConfig.mode, 'tailscale');
    assert.equal(status.tunnelState.phase, 'ready');
    const marker = join(home, 'dsh-pocket', 'tunnel-auto.json');
    assert.match(await waitForMarker(marker), /"at"\s*:/);

    await first.dispose();
    assert.ok(events.includes('tailscale-kill'), 'unload removes the Serve mapping');
    assert.match(await readFile(marker, 'utf8'), /"at"\s*:/, 'unload keeps the restore marker');

    const second = make('second');
    await second.restoreTunnelIfNeeded();
    assert.equal(events.filter((e) => e.startsWith('tailscale-started:')).length, 2);
    assert.ok(events.includes('second:ready:tailscale'));
    assert.equal((await second.status()).tunnelUrl, `https://${HOST}`);
    await second.dispose();
    assert.equal(events.filter((e) => e === 'tailscale-kill').length, 2);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('manual stop removes the Tailscale mapping and marker; failure is surfaced', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pocket-tailscale-stop-'));
  const failingHome = await mkdtemp(join(tmpdir(), 'pocket-tailscale-fail-'));
  const events = [];
  try {
    const service = createPocketService({
      dshPort: 58322, port: 3181, home,
      getTunnelConfig: () => ({ mode: 'tailscale', hostname: HOST, token: '' }),
      internals: tailscaleInternals(events),
    });
    await service.startTunnel();
    await service.stopTunnel();
    assert.ok(events.includes('tailscale-kill'));
    const status = await service.status();
    assert.equal(status.tunnelRunning, false);
    assert.equal(status.tunnelUrl, null);
    assert.equal(status.tunnelQr, null);
    assert.equal(status.tunnelState.phase, 'idle');
    await assert.rejects(readFile(join(home, 'dsh-pocket', 'tunnel-auto.json'), 'utf8'), /ENOENT/);
    await service.dispose();

    const failingEvents = [];
    const failing = createPocketService({
      dshPort: 58322, port: 3181, home: failingHome,
      getTunnelConfig: () => ({ mode: 'tailscale', hostname: HOST, token: '' }),
      internals: {
        ...tailscaleInternals(failingEvents),
        startTailscaleTunnel: async () => ({ url: `https://${HOST}`, kill: async () => { throw new Error('serve off failed'); } }),
      },
    });
    await failing.startTunnel();
    await assert.rejects(failing.stopTunnel(), /serve off failed/);
    const failedStatus = await failing.status();
    assert.equal(failedStatus.tunnelRunning, false);
    assert.equal(failedStatus.tunnelState.phase, 'error');
    assert.match(failedStatus.tunnelState.detail, /serve off failed/);
    await failing.dispose();
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(failingHome, { recursive: true, force: true });
  }
});
