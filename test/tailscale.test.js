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
import { setTunnelMode, tunnelMode, tailscaleFunnel, setTailscaleFunnel } from '../lib/settings.mjs';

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
const withFunnel = (raw, entries = { [`${HOST}:443`]: true }) => JSON.stringify({ ...JSON.parse(raw), AllowFunnel: entries });
async function waitForMarker(file) {
  for (let i = 0; i < 100; i++) {
    try { return await readFile(file, 'utf8'); } catch { await new Promise((r) => setTimeout(r, 10)); }
  }
  throw new Error(`marker was not written: ${file}`);
}

function fakeCli({ serve = '{}', ignoreFunnel = false } = {}) {
  let current = serve;
  const calls = [];
  const run = async (args) => {
    calls.push([...args]);
    if (args[0] === 'status') return { code: 0, stdout: statusJson(), stderr: '' };
    if (args[0] === 'serve' && args[1] === 'status') return { code: 0, stdout: current, stderr: '' };
    if (args.includes('off')) {
      if (args[0] === 'funnel') {
        const parsed = JSON.parse(current);
        delete parsed.AllowFunnel;
        current = JSON.stringify(parsed);
      } else {
        current = '{}';
      }
      return { code: 0, stdout: '', stderr: '' };
    }
    if ((args[0] === 'serve' || args[0] === 'funnel') && args.includes('--bg')) {
      const target = args.at(-1);
      const mapping = ownServe(Number(target.split(':').at(-1)));
      current = args[0] === 'funnel' && !ignoreFunnel ? withFunnel(mapping) : mapping;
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

test('inspectTailscaleServe recognizes only the exact Pocket mapping and reports Funnel visibility', () => {
  const opts = { hostname: HOST, port: 3081 };
  assert.equal(inspectTailscaleServe('{}', opts).state, 'empty');
  const serve = inspectTailscaleServe(ownServe(), opts);
  assert.equal(serve.state, 'ours');
  assert.equal(serve.funnel, false);
  const funnel = inspectTailscaleServe(withFunnel(ownServe()), opts);
  assert.equal(funnel.state, 'ours');
  assert.equal(funnel.funnel, true);
  assert.equal(inspectTailscaleServe(ownServe(3082), opts).state, 'conflict');
  assert.equal(inspectTailscaleServe(ownServe(3081, 'other.tail1234.ts.net'), opts).state, 'conflict');
  assert.equal(inspectTailscaleServe(JSON.stringify({
    TCP: { '443': { HTTPS: true } },
    Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3081' }, '/other': { Proxy: 'http://127.0.0.1:4000' } } } },
  }), opts).state, 'conflict');
  assert.equal(inspectTailscaleServe(withFunnel(ownServe(), { 'other.tail1234.ts.net:443': true }), opts).state, 'conflict');
  assert.equal(inspectTailscaleServe(withFunnel(ownServe(), { [`${HOST}:443`]: true, 'other.tail1234.ts.net:443': true }), opts).state, 'conflict');
  assert.equal(inspectTailscaleServe(withFunnel('{}'), opts).state, 'conflict');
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

test('startTailscaleTunnel explicitly publishes with Funnel and removes the public mapping', async () => {
  const cli = fakeCli();
  const ts = await startTailscaleTunnel({ hostname: HOST, port: 3081, funnel: true, run: cli.run });
  assert.equal(ts.url, `https://${HOST}`);
  assert.equal(ts.managedBy, 'tailscale');
  assert.equal(ts.funnel, true);
  assert.deepEqual(cli.calls.find((c) => c.includes('--bg')), ['funnel', '--bg', '--yes', '--https=443', 'http://127.0.0.1:3081']);
  assert.equal(JSON.parse(cli.serve).AllowFunnel[`${HOST}:443`], true);
  assert.equal(JSON.parse(cli.serve).Web[`${HOST}:443`].Handlers['/'].Proxy, 'http://127.0.0.1:3081');
  assert.equal(await ts.kill(), true);
  assert.equal(cli.serve, '{}');
  assert.deepEqual(cli.calls.filter((c) => c.includes('off')).at(-1), ['serve', '--https=443', 'off']);
  assert.equal(await ts.kill(), false, 'kill is idempotent');

  const adopted = fakeCli({ serve: withFunnel(ownServe()) });
  const again = await startTailscaleTunnel({ hostname: HOST, port: 3081, funnel: true, run: adopted.run });
  assert.equal(again.funnel, true);
  assert.equal(adopted.calls.some((c) => c.includes('--bg')), false, 'existing exact public mapping is adopted without rewrite');
  assert.equal(await again.kill(), true);
  assert.equal(adopted.serve, '{}');
});

test('Tailscale visibility changes rewrite only our mapping; failed Funnel verification fails closed', async () => {
  const promoted = fakeCli({ serve: ownServe() });
  const publicTs = await startTailscaleTunnel({ hostname: HOST, port: 3081, funnel: true, run: promoted.run });
  assert.deepEqual(promoted.calls.find((c) => c.includes('--bg')), ['funnel', '--bg', '--yes', '--https=443', 'http://127.0.0.1:3081']);
  assert.equal(JSON.parse(promoted.serve).AllowFunnel[`${HOST}:443`], true);
  assert.equal(publicTs.funnel, true);
  assert.equal(await publicTs.kill(), true);
  assert.equal(promoted.serve, '{}', 'stopping public access removes both Funnel and Serve');

  const demoted = fakeCli({ serve: withFunnel(ownServe()) });
  const privateTs = await startTailscaleTunnel({ hostname: HOST, port: 3081, funnel: false, run: demoted.run });
  assert.deepEqual(demoted.calls.find((c) => c.includes('--bg')), ['serve', '--bg', '--yes', '--https=443', 'http://127.0.0.1:3081']);
  assert.equal(JSON.parse(demoted.serve).AllowFunnel, undefined);
  assert.equal(privateTs.funnel, false);
  assert.equal(await privateTs.kill(), true);

  const ignored = fakeCli({ ignoreFunnel: true });
  await assert.rejects(
    startTailscaleTunnel({ hostname: HOST, port: 3081, funnel: true, run: ignored.run }),
    /Funnel 未生效/,
  );
  assert.equal(JSON.parse(ignored.serve).AllowFunnel, undefined, 'never reports public access when Tailscale kept it private');
  await assert.rejects(
    startTailscaleTunnel({ hostname: HOST, port: 3081, funnel: 'yes', run: async () => { throw new Error('must not run'); } }),
    /布尔值|boolean/,
  );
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
  const foreignFunnel = fakeCli({ serve: withFunnel(ownServe(58322)) });
  await assert.rejects(startTailscaleTunnel({ hostname: HOST, port: 3081, funnel: true, run: foreignFunnel.run }), /不会覆盖/);
  assert.equal(foreignFunnel.calls.some((c) => c.includes('--bg') || c.includes('off')), false);
  assert.deepEqual(JSON.parse(foreignFunnel.serve), JSON.parse(withFunnel(ownServe(58322))));
  assert.equal(await stopTailscaleServe({ hostname: HOST, port: 3081 }, { run: foreignFunnel.run }), false);
  assert.equal(foreignFunnel.calls.some((c) => c.includes('off')), false);
});

test('settings persist the third tunnel mode and Funnel choice; Tailscale is a fixed credential domain', async () => {
  const prev = process.env.DSH_HOME;
  const dir = await mkdtemp(join(tmpdir(), 'pocket-tailscale-mode-'));
  process.env.DSH_HOME = dir;
  try {
    setTunnelMode('tailscale');
    assert.equal(tunnelMode(), 'tailscale');
    assert.equal(tailscaleFunnel(), false, 'tailnet-only by default');
    assert.equal(setTailscaleFunnel(true), true);
    assert.equal(tailscaleFunnel(), true);
    assert.equal(JSON.parse(await readFile(join(dir, 'dsh-pocket', 'settings.json'), 'utf8')).tailscaleFunnel, true);
    assert.throws(() => setTailscaleFunnel('yes'), /布尔值|boolean/);
    assert.equal(tailscaleFunnel(), true, 'invalid input leaves the stored choice unchanged');
    assert.equal(setTailscaleFunnel(false), false);
    const stored = JSON.parse(await readFile(join(dir, 'dsh-pocket', 'settings.json'), 'utf8'));
    assert.equal(Object.hasOwn(stored, 'tailscaleFunnel'), false, 'private mode removes the public flag');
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
    startTailscaleTunnel: async ({ hostname, port, funnel }) => {
      events.push(`tailscale-started:${hostname}:${port}:${funnel === true ? 'public' : 'private'}`);
      return {
        url: `https://${hostname}`,
        funnel: funnel === true,
        kill: async () => { events.push('tailscale-kill'); await new Promise((r) => setTimeout(r, 15)); },
      };
    },
  };
}

test('service starts public Tailscale Funnel without Cloudflare, preserves PIN, and restores the saved visibility', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pocket-tailscale-service-'));
  const events = [];
  const make = (tag) => createPocketService({
    dshPort: 58322, port: 3081, home,
    getTunnelConfig: () => ({ mode: 'tailscale', hostname: HOST, token: '', funnel: true }),
    onTunnelReady: (mode) => events.push(`${tag}:ready:${mode}`),
    internals: tailscaleInternals(events),
  });
  try {
    const first = make('first');
    assert.equal(await first.startTunnel(), `https://${HOST}`);
    assert.deepEqual(events.filter((e) => e.startsWith('tailscale-started:')), [`tailscale-started:${HOST}:3081:public`]);
    assert.equal(events.some((e) => e.startsWith('quick-started') || e.startsWith('named-started')), false, 'no Cloudflare process is started');
    assert.ok(events.includes('first:ready:tailscale'));
    const status = await first.status();
    assert.equal(status.tunnelRunning, true);
    assert.equal(status.tunnelUrl, `https://${HOST}`);
    assert.equal(status.tunnelQr, `data:qr;https://${HOST}`);
    assert.equal(status.tunnelConfig.mode, 'tailscale');
    assert.equal(status.tunnelConfig.funnel, true);
    assert.equal(status.tunnelState.phase, 'ready');
    assert.match(status.tunnelState.detail, /ready|就绪/);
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
    assert.equal((await second.status()).tunnelConfig.funnel, true);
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
    assert.equal(status.tunnelConfig.funnel, false);
    assert.deepEqual(events.filter((e) => e.startsWith('tailscale-started:')), [`tailscale-started:${HOST}:3181:private`]);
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
