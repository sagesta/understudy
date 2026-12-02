'use strict';
const http = require('node:http');
const path = require('node:path');
const { isIP } = require('node:net');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execute = promisify(execFile);
const SERVICE_PORTS = [47616, 47617]; // The second is used only if the audio listener occupies the first.
const RESOURCE = '/.well-known/understudy-recorder/v1';
const SERVICE = 'Understudy Recorder Pairing v1';
const header = 'x-understudy-recorder';
const hostLiteral = ip => isIP(ip) === 6 ? '[' + ip + ']' : ip;
const nameOf = peer => String(peer.DNSName || peer.HostName || '').replace(/\.$/, '').replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 180);

function tailIP(ip) {
  if (typeof ip !== 'string' || ip.includes('%')) return '';
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 100 && b >= 64 && b < 128 ? ip : '';
  }
  if (isIP(ip) === 6) {
    const normal = new URL('http://[' + ip + ']').hostname.slice(1, -1);
    if (normal.startsWith('fd7a:115c:a1e0:')) return normal;
  }
  return '';
}
function problem(message, retryable = false) { return Object.assign(new Error(message), { retryable }); }
async function tailscaleStatus() {
  const bin = process.platform === 'win32' ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe') : 'tailscale';
  try {
    const result = await execute(bin, ['status', '--json'], { windowsHide: true, timeout: 4000, maxBuffer: 8 * 1024 * 1024 });
    return JSON.parse(result.stdout);
  } catch (e) {
    if (e.code === 'ENOENT') throw problem('Tailscale is not installed. Install and sign in to Tailscale on both PCs.');
    throw problem('Could not read Tailscale status (' + (e.killed ? 'timeout' : Number.isInteger(e.code) ? 'exit ' + e.code : 'command failed') + '). Check that Tailscale is running.', true);
  }
}
async function members(readStatus) {
  const doc = await readStatus();
  if (doc?.BackendState !== 'Running') throw problem('Tailscale is ' +
    (['Stopped', 'NeedsLogin', 'NeedsMachineAuth', 'Starting'].includes(doc?.BackendState) ? doc.BackendState : 'offline') + '. Connect both PCs to Tailscale.', true);
  const ips = node => Array.isArray(node?.TailscaleIPs) ? [...new Set(node.TailscaleIPs.map(tailIP).filter(Boolean))] : [];
  const self = ips(doc.Self);
  const owner = doc.Self?.UserID;
  const peers = Object.values(doc.Peer || {}).filter(p => p && p.Online && !p.Expired)
    .map(p => ({ name: nameOf(p), addresses: ips(p).filter(a => !self.includes(a)),
      sameOwner: Number.isSafeInteger(owner) && owner > 0 && p.UserID === owner && !p.Tags?.length && !doc.Self?.Tags?.length }))
    .filter(p => p.addresses.length);
  return { self, peers };
}

// The recorder never supplies its own identity. The main PC resolves the TCP source
// against its local Tailscale daemon before it asks the owner to share a credential.
async function openPairingHost({ host, port, token, approve, readStatus = tailscaleStatus,
  approvalMs = 60000, createServer = http.createServer }) {
  host = tailIP(host);
  if (!host || !Number.isInteger(port) || port < 1024 || port > 65535) throw problem('Pairing needs a Tailscale address and a valid audio port.');
  const servicePort = port === SERVICE_PORTS[0] ? SERVICE_PORTS[1] : SERVICE_PORTS[0];
  const blocked = new Map();
  let active = null, nextPrompt = 0, closed = false;
  const server = createServer({ maxHeaderSize: 4096 }, async (req, res) => {
    res.on('error', () => {});
    const reply = (code, data) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Connection': 'close' });
      res.end(JSON.stringify(data));
    };
    const address = tailIP(req.socket.remoteAddress);
    if (!address || req.url !== RESOURCE || req.headers[header] !== '1' || req.headers.origin !== undefined ||
      req.headers['sec-fetch-site'] !== undefined || req.headers.host !== hostLiteral(host) + ':' + servicePort ||
      req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) return reply(404, {});
    if (req.method === 'GET') return reply(200, { service: SERVICE });
    if (req.method !== 'POST') return reply(405, {});
    if (active) return reply(409, { error: 'busy' });
    const now = Date.now();
    for (const [ip, until] of blocked) if (until <= now) blocked.delete(ip);
    if (blocked.has(address)) return reply(403, { error: 'declined' });
    if (now < nextPrompt) return reply(409, { error: 'busy' });

    const prompt = active = new AbortController();
    const timeout = setTimeout(() => prompt.abort(), approvalMs);
    timeout.unref();
    res.on('close', () => prompt.abort());
    try {
      const { self, peers } = await members(readStatus);
      const peer = peers.find(peer => peer.addresses.includes(address));
      if (!self.includes(host) || !peer) return reply(403, { error: 'identity' });
      if (prompt.signal.aborted || closed) return reply(408, { error: 'expired' });
      nextPrompt = Date.now() + 5000;
      // A cancelled dialog or a recorder that vanishes cannot immediately prompt again.
      blocked.set(address, Date.now() + 300000);
      let stopWaiting;
      const aborted = new Promise(resolve => { stopWaiting = () => resolve(false); });
      prompt.signal.addEventListener('abort', stopWaiting, { once: true });
      const approved = await Promise.race([aborted, approve({ name: peer.name || address, address }, prompt.signal)]);
      prompt.signal.removeEventListener('abort', stopWaiting);
      if (prompt.signal.aborted || closed) return reply(408, { error: 'expired' });
      if (approved !== true) return reply(403, { error: 'declined' });
      blocked.delete(address);
      reply(200, { service: SERVICE, port, token: token() });
    } catch { reply(503, { error: 'unavailable' }); }
    finally { clearTimeout(timeout); active = null; }
  });
  server.maxConnections = 12;
  server.headersTimeout = server.requestTimeout = 10000;
  server.setTimeout(approvalMs + 5000, socket => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(servicePort, host, () => { server.removeListener('error', reject); resolve(); });
  });
  return { async close() {
    closed = true;
    active?.abort();
    const done = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await done;
  } };
}

function request(address, port, method, signal) {
  const deadline = AbortSignal.timeout(method === 'GET' ? 1200 : 70000);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: address, port, method, path: RESOURCE, agent: false, signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: { [header]: '1', Connection: 'close' } }, res => {
      let size = 0, chunks = [];
      res.on('error', reject);
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 2048) { req.destroy(new Error('Unexpected pairing response.')); return; }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try { resolve({ code: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }); }
        catch { reject(new Error('Unexpected pairing response.')); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function discoverAndPair({ onStatus = () => {}, signal, choosePeer, readStatus = tailscaleStatus, exchange = request } = {}) {
  signal?.throwIfAborted();
  onStatus('Looking for Understudy on your Tailscale network…');
  const { self, peers } = await members(readStatus);
  if (!self.length) throw problem('This PC has no Tailscale address. Connect it to Tailscale.', true);
  if (!peers.length) throw problem('Tailscale reports no other online PCs. Check that the main PC is connected.', true);
  // Only query the versioned Understudy endpoint on IPs from the local tailnet.
  const available = [];
  const failures = new Set();
  let next = 0;
  const find = async () => {
    while (next < peers.length) {
      signal?.throwIfAborted();
      const peer = peers[next++];
      const probes = peer.addresses.slice(0, 2).flatMap(address => SERVICE_PORTS.map(async port => {
        const { code, body } = await exchange(address, port, 'GET', signal);
        if (code !== 200 || body?.service !== SERVICE) throw Object.assign(new Error(), { code: 'UNRECOGNISED_SERVICE' });
        return { name: peer.name || address, address, port, sameOwner: peer.sameOwner };
      }));
      try { available.push(await Promise.any(probes)); }
      catch (err) {
        signal?.throwIfAborted();
        for (const error of err.errors || []) {
          const code = error?.name === 'AbortError' ? 'ETIMEDOUT' : error?.code;
          if (typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code)) failures.add(code);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(peers.length, 4) }, find));
  signal?.throwIfAborted();
  if (!available.length) {
    const details = [...failures].sort().slice(0, 3).join(', ');
    throw problem('No main PC answered' + (details ? ' (' + details + ')' : '') +
      '. Open Understudy on the main PC and enable Other PC with its Tailscale address.', true);
  }
  let selected = available[0];
  if (available.length > 1 || !selected.sameOwner) {
    if (!choosePeer) throw problem('Choose the main PC to pair with.');
    const address = await choosePeer(available.map(({ name, address }) => ({ name, address })));
    selected = available.find(p => p.address === address);
    if (!selected) throw problem('Pairing cancelled.');
  }
  signal?.throwIfAborted();
  onStatus('Waiting for approval on ' + selected.name + ' (' + selected.address + ').');
  let result;
  try { result = await exchange(selected.address, selected.port, 'POST', signal); }
  catch (e) {
    signal?.throwIfAborted();
    throw problem('Pairing connection failed (' + (e.name === 'AbortError' ? 'timeout' : /^[A-Z0-9_]{1,40}$/.test(e.code || '') ? e.code : 'connection closed') + '). Try again.', true);
  }
  signal?.throwIfAborted();
  if (result.code === 403) throw problem(result.body?.error === 'identity' ? 'The main PC could not verify this PC in Tailscale.' : 'The main PC declined pairing. You can try again in five minutes.');
  if (result.code === 408) throw problem('Approval on the main PC timed out. Try pairing again.');
  if (result.code === 409) throw problem('The main PC is handling another pairing request. Try again shortly.', true);
  if (result.code === 503) throw problem('The main PC could not verify or complete pairing. Check Tailscale and Windows encryption there.', true);
  const { service, port, token } = result.body || {};
  if (result.code !== 200 || service !== SERVICE || !Number.isInteger(port) || port < 1024 || port > 65535 ||
    typeof token !== 'string' || !/^[\w-]{16,200}$/.test(token)) throw problem('The main PC returned an invalid pairing response.');
  return { url: 'ws://' + hostLiteral(selected.address) + ':' + port, token };
}
module.exports = { openPairingHost, discoverAndPair };
