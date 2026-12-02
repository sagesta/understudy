'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const { openPairingHost, discoverAndPair } = require('../src/main/recorder-pairing');

const mainIP = '100.66.0.1', recorderIP = '100.66.0.2';
const service = 'Understudy Recorder Pairing v1';
const fixtureToken = 'local-fixture-for-pairing';
const node = (ip, name, user = 12) => ({ TailscaleIPs: [ip], DNSName: name + '.example.', Online: true, UserID: user });
const main = node(mainIP, 'main'), recorder = node(recorderIP, 'recorder');
const tailnet = (self, ...peers) => async () => ({ BackendState: 'Running', Self: self, Peer: { ...peers } });

async function host(t, opts = {}) {
  let handler;
  const server = new EventEmitter();
  server.listen = (port, ip, ready) => { server.port = port; ready(); };
  server.setTimeout = server.closeAllConnections = () => {};
  server.close = cb => cb();
  const instance = await openPairingHost({ host: mainIP, port: 47615, token: () => fixtureToken,
    readStatus: tailnet(main, recorder), approve: async () => true, ...opts,
    createServer(_, fn) { handler = fn; return server; } });
  t.after(() => instance.close());
  async function send({ method = 'POST', address = recorderIP, url = '/.well-known/understudy-recorder/v1', headers = {} } = {}) {
    const request = { method, url, socket: { remoteAddress: address }, headers: { host: mainIP + ':' + server.port, 'x-understudy-recorder': '1', ...headers } };
    const res = new EventEmitter();
    res.writeHead = code => { res.code = code; };
    res.end = json => { res.body = JSON.parse(json); res.writableEnded = true; res.emit('close'); };
    await handler(request, res);
    return { code: res.code, body: res.body };
  }
  return { send, port: server.port, close: instance.close };
}

test('pairing checks both local Tailscale identities and obtains approval before sharing credentials', async t => {
  const asked = [];
  const h = await host(t, { approve: (peer, signal) => { asked.push(peer); assert.equal(signal.aborted, false); return true; } });
  assert.deepEqual(await h.send({ method: 'GET' }), { code: 200, body: { service } });
  for (const options of [{ address: '10.0.0.2' }, { url: '/anything' }, { headers: { host: 'unrelated.example' } },
    { headers: { origin: 'http://example.com' } }, { headers: { 'sec-fetch-site': 'cross-site' } }, { headers: { 'content-length': 1 } }])
    assert.equal((await h.send(options)).code, 404);
  assert.deepEqual(await h.send({ address: '100.66.0.99' }), { code: 403, body: { error: 'identity' } });
  assert.deepEqual(asked, []);
  assert.deepEqual(await h.send(), { code: 200, body: { service, port: 47615, token: fixtureToken } });
  assert.deepEqual(asked, [{ name: 'recorder.example', address: recorderIP }]);
  const wrongInterface = await host(t, { readStatus: tailnet(node('100.66.0.5', 'other'), recorder) });
  assert.deepEqual(await wrongInterface.send(), { code: 403, body: { error: 'identity' } });
});

test('concurrent requests share one approval slot, a decline suppresses further prompts', async t => {
  const wait = Promise.withResolvers(), started = Promise.withResolvers();
  let calls = 0;
  const h = await host(t, { approve() { calls++; started.resolve(); return wait.promise; },
    token() { assert.fail('declined requests must never read the secret'); } });
  const pending = h.send();
  await started.promise;
  assert.deepEqual(await h.send(), { code: 409, body: { error: 'busy' } });
  wait.resolve(false);
  assert.deepEqual(await pending, { code: 403, body: { error: 'declined' } });
  assert.deepEqual(await h.send(), { code: 403, body: { error: 'declined' } });
  assert.equal(calls, 1);
});

test('closing pairing invalidates late approval, and custom audio ports can occupy the primary service port', async t => {
  const wait = Promise.withResolvers(), started = Promise.withResolvers();
  const h = await host(t, { port: 47616, approve() { started.resolve(); return wait.promise; },
    token() { assert.fail('closed requests must never read the secret'); } });
  assert.equal(h.port, 47617);
  const pending = h.send();
  await started.promise;
  await h.close(); wait.resolve(true);
  assert.equal((await pending).code, 408);
});

test('discovery addresses only online Tailscale peers and obtains the audio port from the approved host', async t => {
  const h = await host(t, { port: 49000 });
  const attempts = [], states = [];
  const readStatus = tailnet(recorder, main, node('192.168.1.1', 'private'), { ...node('100.66.1.1', 'offline'), Online: false },
    { ...node('100.66.2.1', 'expired'), Expired: true }, node(recorderIP, 'self'));
  const result = await discoverAndPair({ readStatus, onStatus: s => states.push(s), async exchange(ip, port, method) {
    attempts.push([ip, port, method]);
    if (port !== h.port) throw new Error();
    return h.send({ method });
  } });
  assert.deepEqual(result, { url: 'ws://' + mainIP + ':49000', token: fixtureToken });
  assert.ok(attempts.every(([ip]) => ip === mainIP));
  assert.equal(attempts.filter(([, , m]) => m === 'POST').length, 1);
  assert.match(states.at(-1), /Waiting for approval on main.example/);
});

test('a shared account or ambiguous hosts require recorder-side selection, cancellation sends no request', async () => {
  const other = node('100.66.3.1', 'other', 99);
  for (const peers of [[other], [main, other]]) {
    const posts = [];
    const exchange = async (ip, port, method) => {
      if (method === 'POST') posts.push(ip);
      return { code: 200, body: { service, port: 47615, token: fixtureToken } };
    };
    const opts = { readStatus: tailnet(recorder, ...peers), exchange };
    await assert.rejects(discoverAndPair(opts), /Choose/);
    await assert.rejects(discoverAndPair({ ...opts, choosePeer: () => null }), /cancelled/);
    assert.deepEqual(posts, []);
    const result = await discoverAndPair({ ...opts, choosePeer: choices => {
      assert.equal(choices.length, peers.length); return choices.find(p => p.name === 'other.example').address;
    } });
    assert.deepEqual(posts, [other.TailscaleIPs[0]]);
    assert.match(result.url, /100\.66\.3\.1/);
  }
});

test('HTTP discovery and approval round trip uses versioned bounded JSON over the selected path', async t => {
  // Keep all traffic on loopback. The simulated tailnet supplies only socket
  // addresses; the actual HTTP client, server, parsing and approval code run.
  let actualPort;
  const instance = await openPairingHost({ host: mainIP, port: 48914, token: () => fixtureToken, approve: async () => true,
    readStatus: tailnet(main, recorder), createServer(options, fn) {
      const server = http.createServer(options, (req, res) => fn({ url: req.url, method: req.method, headers: req.headers,
        socket: { remoteAddress: recorderIP } }, res));
      const listen = server.listen.bind(server);
      server.listen = (_port, _address, cb) => listen(0, '127.0.0.1', () => { actualPort = server.address().port; cb(); });
      return server;
    } });
  t.after(() => instance.close());
  const send = http.request;
  t.mock.method(http, 'request', (opts, cb) => {
    assert.equal(opts.hostname, mainIP);
    return send({ ...opts, hostname: '127.0.0.1', port: actualPort, headers: { ...opts.headers, host: opts.hostname + ':' + opts.port } }, cb);
  });
  const result = await discoverAndPair({ readStatus: tailnet(recorder, main) });
  assert.deepEqual(result, { url: 'ws://' + mainIP + ':48914', token: fixtureToken });
});

test('discovery exposes offline, no-service, refused and invalid responses without persisting a credential', async () => {
  await assert.rejects(discoverAndPair({ readStatus: async () => ({ BackendState: 'NeedsLogin' }) }), /NeedsLogin/);
  const readStatus = tailnet(recorder, main);
  await assert.rejects(discoverAndPair({ readStatus, exchange: async () => ({ code: 404 }) }), e => e.retryable && /No main PC/.test(e.message));
  for (const [response, re] of [[{ code: 403 }, /declined/], [{ code: 408 }, /timed out/], [{ code: 200, body: { service, port: 1, token: 'bad' } }, /invalid/]]) {
    await assert.rejects(discoverAndPair({ readStatus, exchange: async (_, __, method) =>
      method === 'GET' ? { code: 200, body: { service } } : response }), re);
  }
});
