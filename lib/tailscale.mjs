// Tailscale Serve/Funnel integration for the fixed-domain phone entry.
//
// Tailscale terminates HTTPS on this node and proxies to DSH Pocket's loopback
// listener. Serve is tailnet-only; Funnel is the explicit public-internet mode.
// Neither changes DSH's bind address. We only create/remove the exact mapping
// we own, and refuse to overwrite an unrelated Serve/Funnel configuration.

import { spawn } from 'node:child_process';

const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const DEFAULT_TIMEOUT_MS = 15000;

export function normalizeTailscaleHostname(value) {
  return String(value ?? '').trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#\s]/)[0].replace(/:\d+$/, '').replace(/\.+$/, '');
}

function tailscaleBinCandidates(env = process.env, platform = process.platform) {
  const out = [];
  if (env.DSH_POCKET_TAILSCALE_BIN) out.push(env.DSH_POCKET_TAILSCALE_BIN);
  if (platform === 'win32') {
    if (env.ProgramFiles) out.push(`${env.ProgramFiles}\\Tailscale\\tailscale.exe`);
    if (env['ProgramFiles(x86)']) out.push(`${env['ProgramFiles(x86)']}\\Tailscale\\tailscale.exe`);
    out.push('tailscale.exe', 'tailscale');
  } else {
    out.push('tailscale');
  }
  return [...new Set(out)];
}

function runOnce(bin, args, { spawnImpl = spawn, timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env });
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try { child.kill?.(); } catch { /* ignore */ }
      finish(reject, new Error('Tailscale 命令超时 | tailscale command timed out'));
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    child.on?.('error', (err) => finish(reject, err));
    child.on?.('close', (code, signal) => finish(resolve, { code: code ?? -1, signal, stdout, stderr }));
  });
}

/**
 * Run a Tailscale CLI command. `run` is injectable for tests; production uses
 * spawn without a shell and tries the platform's normal install locations.
 */
export async function execTailscale(args, opts = {}) {
  if (typeof opts.run === 'function') return opts.run(args, opts);
  const candidates = opts.bin ? [opts.bin] : tailscaleBinCandidates(opts.env, opts.platform);
  let missing = null;
  for (const bin of candidates) {
    let res;
    try {
      res = await runOnce(bin, args, opts);
    } catch (err) {
      if (err?.code === 'ENOENT') { missing = err; continue; }
      throw err;
    }
    if (res.code !== 0) {
      const detail = `${res.stderr || ''}\n${res.stdout || ''}`.trim().replace(/\s+/g, ' ').slice(0, 300);
      throw new Error(`Tailscale 命令执行失败：${detail || `exit ${res.code}`} | Tailscale command failed: ${detail || `exit ${res.code}`}`);
    }
    return res;
  }
  const err = new Error('未找到 Tailscale CLI，请安装 Tailscale 并确认 tailscale 命令可用 | Tailscale CLI not found — install Tailscale and make sure the tailscale command is available');
  err.code = missing?.code ?? 'ENOENT';
  throw err;
}

export function parseTailscaleStatus(raw) {
  let j;
  try {
    j = typeof raw === 'string' ? JSON.parse(raw.replace(/^\uFEFF/, '')) : raw;
  } catch {
    throw new Error('无法读取 Tailscale 状态 | could not read Tailscale status');
  }
  const state = j?.BackendState ?? '';
  if (state && state !== 'Running') {
    throw new Error(`Tailscale 未连接（${state}），请先打开 Tailscale 并登录 | Tailscale is not connected (${state}) — open Tailscale and sign in first`);
  }
  const self = j?.Self ?? {};
  const hostname = normalizeTailscaleHostname(self.DNSName);
  if (!hostname || !HOSTNAME_RE.test(hostname)) {
    throw new Error('Tailscale 尚未分配 MagicDNS 域名，请在 Tailscale 管理后台启用 MagicDNS | Tailscale has not assigned a MagicDNS name — enable MagicDNS in the Tailscale admin console');
  }
  if (self.Online === false) {
    throw new Error('此设备当前在 Tailscale 中显示为离线 | this device is offline in Tailscale');
  }
  return { hostname, state: state || 'Running', online: self.Online !== false };
}

/**
 * Compare Serve's JSON config with the single mapping Pocket uses. `funnel`
 * reports whether that exact mapping is published through Funnel. Anything
 * else is a conflict, so enabling or disabling Pocket never clobbers another
 * Serve/Funnel handler on the same node.
 */
export function inspectTailscaleServe(raw, { hostname, port, servePort = 443 }) {
  let cfg;
  try {
    cfg = typeof raw === 'string' ? (raw.trim() ? JSON.parse(raw) : {}) : (raw ?? {});
  } catch {
    throw new Error('无法读取 Tailscale Serve 配置 | could not read Tailscale Serve configuration');
  }
  const host = normalizeTailscaleHostname(hostname);
  const target = `http://127.0.0.1:${port}`;
  const web = cfg.Web && typeof cfg.Web === 'object' ? Object.entries(cfg.Web) : [];
  const tcp = cfg.TCP && typeof cfg.TCP === 'object' ? Object.entries(cfg.TCP) : [];
  let funnel = false;
  if (cfg.AllowFunnel !== undefined && cfg.AllowFunnel !== null) {
    if (typeof cfg.AllowFunnel !== 'object' || Array.isArray(cfg.AllowFunnel)) return { state: 'conflict', target, funnel: false };
    for (const [key, allowed] of Object.entries(cfg.AllowFunnel)) {
      if (!allowed) continue;
      if (String(key).toLowerCase() !== `${host}:${servePort}`) return { state: 'conflict', target, funnel: false };
      funnel = true;
    }
  }
  if (!web.length && !tcp.length) return { state: funnel ? 'conflict' : 'empty', target, funnel };
  if (web.length !== 1) return { state: 'conflict', target };
  const [key, entry] = web[0];
  if (String(key).toLowerCase() !== `${host}:${servePort}`) return { state: 'conflict', target };
  const handlers = entry?.Handlers && typeof entry.Handlers === 'object' ? Object.entries(entry.Handlers) : [];
  if (handlers.length !== 1 || handlers[0][0] !== '/') return { state: 'conflict', target };
  if (String(handlers[0][1]?.Proxy ?? '').trim().replace(/\/+$/, '') !== target) return { state: 'conflict', target };
  if (tcp.length !== 1 || tcp[0][0] !== String(servePort) || tcp[0][1]?.HTTPS !== true) return { state: 'conflict', target };
  return { state: 'ours', target, funnel };
}

async function readServeConfig(opts) {
  const res = await execTailscale(['serve', 'status', '--json'], opts);
  return inspectTailscaleServe(res.stdout, opts);
}

/**
 * Create (or adopt) the single HTTPS mapping for Pocket. `funnel: false`
 * creates a tailnet-only Serve mapping; `funnel: true` explicitly publishes it
 * on the internet through Tailscale Funnel. Switching visibility rewrites only
 * this exact Pocket-owned mapping. Returns the same `{ url, kill }` contract
 * as the Cloudflare tunnels.
 */
export async function startTailscaleTunnel({ hostname, port, servePort = 443, funnel = false, ...opts } = {}) {
  const host = normalizeTailscaleHostname(hostname);
  if (!host || !HOSTNAME_RE.test(host)) {
    throw new Error('请先填写此设备的 Tailscale 域名（例如 my-pc.tailxxxx.ts.net） | set this device\'s Tailscale hostname first (for example my-pc.tailxxxx.ts.net)');
  }
  if (typeof funnel !== 'boolean') {
    throw new Error('Tailscale Funnel 开关必须是布尔值 | Tailscale Funnel flag must be a boolean');
  }
  const self = parseTailscaleStatus((await execTailscale(['status', '--json'], opts)).stdout);
  if (self.hostname !== host) {
    throw new Error(`Tailscale 域名不匹配：当前设备是 ${self.hostname}，设置里是 ${host} | Tailscale hostname mismatch: this device is ${self.hostname}, configured is ${host}`);
  }
  const binding = { hostname: host, port, servePort };
  const before = await readServeConfig({ ...opts, ...binding });
  if (before.state === 'conflict') {
    throw new Error('Tailscale Serve/Funnel 端口已有其他映射，Pocket 不会覆盖它；请先在终端运行 tailscale serve status 检查 | Tailscale Serve/Funnel already has a different mapping on this port; Pocket will not overwrite it — run tailscale serve status to inspect it');
  }
  if (before.state === 'empty' || before.funnel !== funnel) {
    const command = funnel ? 'funnel' : 'serve';
    await execTailscale([command, '--bg', '--yes', `--https=${servePort}`, before.target], opts);
    const after = await readServeConfig({ ...opts, ...binding });
    if (after.state !== 'ours' || after.funnel !== funnel) {
      if (funnel) {
        throw new Error('Tailscale Funnel 未生效，请确认 tailnet 已允许 Funnel 并启用 MagicDNS + HTTPS Certificates | Tailscale Funnel did not take effect — make sure Funnel is allowed for the tailnet and MagicDNS + HTTPS Certificates are enabled');
      }
      throw new Error('Tailscale Serve 未生效，请确认 tailnet 已启用 HTTPS 证书（MagicDNS + HTTPS Certificates） | Tailscale Serve did not take effect — make sure HTTPS Certificates are enabled for the tailnet (MagicDNS + HTTPS Certificates)');
    }
  }
  let removed = false;
  return {
    url: `https://${host}`,
    managedBy: 'tailscale',
    funnel,
    kill: async () => {
      if (removed) return false;
      const removedMapping = await stopTailscaleServe(binding, opts);
      removed = true;
      return removedMapping;
    },
  };
}

/**
 * Remove only our exact mapping, whether it is currently private (Serve) or
 * public (Funnel). An empty config or a mapping changed to another target or
 * host is left untouched.
 */
export async function stopTailscaleServe(binding, opts = {}) {
  const { hostname, port, servePort = 443 } = binding ?? {};
  const current = await readServeConfig({ ...opts, hostname, port, servePort });
  if (current.state !== 'ours') return false;
  await execTailscale(['serve', `--https=${servePort}`, 'off'], opts);
  const after = await readServeConfig({ ...opts, hostname, port, servePort });
  if (after.state === 'ours') {
    throw new Error('Tailscale Serve 映射仍在运行，请在终端运行 tailscale serve --https=' + servePort + ' off 手动关闭 | Tailscale Serve mapping is still active — run tailscale serve --https=' + servePort + ' off manually');
  }
  return true;
}
