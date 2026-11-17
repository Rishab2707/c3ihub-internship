import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { componentId } from '../server/crypto/preprocessing.js';
import { BLOCK_BYTES, BLOCK_BITS, ZERO_BLOCK_HEX, isBlockHex, encodeTextBlock, decodeTextBlock } from '../shared/block-format.js';

async function reservePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function waitForStatus(baseUrl, child, fetchRequest = fetch) {
  const deadline = Date.now() + 15_000;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Server exited before becoming ready (code ${child.exitCode})`);
    try {
      const response = await fetchRequest(`${baseUrl}/api/status`);
      if (response.ok) { const state = await response.json(); if (!state.recovering) return state; }
    } catch (error) { lastError = error; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Server did not become ready: ${lastError?.message || 'timeout'}`);
}

test('both server processes keep public ORAM routes fail-closed', async t => {
  const [portA, portB] = await Promise.all([reservePort(), reservePort()]);
  assert.notEqual(portA, portB);
  const token = randomBytes(32).toString('hex');
  const stateDirectory = mkdtempSync(join(resolve(process.cwd()), '.test-state-'));
  t.after(() => {
    if (dirname(resolve(stateDirectory)) !== resolve(process.cwd()) || !basename(stateDirectory).startsWith('.test-state-')) throw new Error('Unsafe fixture path');
    rmSync(stateDirectory, { recursive: true, force: true });
  });
  const children = ['a', 'b'].map(role => spawn(process.execPath, ['server/server.js', role], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DUORAM_DATA_DIR: join(stateDirectory, role),
      NODE_ENV: 'production',
      DUORAM_TEST_ENABLE_ORAM: '0',
      ENABLE_ONLINE_ORAM: '0',
      DB_SIZE: '16',
      DUORAM_PEER_TOKEN: token,
      DUORAM_PORT_A: String(portA),
      DUORAM_PORT_B: String(portB),
      DUORAM_PEER_URL: `http://127.0.0.1:${role === 'a' ? portB : portA}`,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  }));
  const errors = children.map(() => '');
  children.forEach((child, index) => child.stderr.setEncoding('utf8').on('data', chunk => { errors[index] += chunk; }));
  t.after(async () => {
    for (const child of children) if (child.exitCode === null) child.kill();
    await Promise.all(children.map(child => child.exitCode !== null ? Promise.resolve() : once(child, 'close')));
  });

  const [statusA, statusB] = await Promise.all([
    waitForStatus(`http://127.0.0.1:${portA}`, children[0]),
    waitForStatus(`http://127.0.0.1:${portB}`, children[1]),
  ]);
  for (const [status, role] of [[statusA, 'a'], [statusB, 'b']]) {
    assert.equal(status.role, role);
    assert.equal(status.size, 16);
    assert.equal(status.secureOram, false);
    assert.equal(status.operationsEnabled, false);
    assert.equal(status.securePeerTransport, false);
  }

  const sessionId = 'b1aa1eb1-750f-49bf-a0bc-cbaf219dc77e';
  const responseA = await fetch(`http://127.0.0.1:${portA}/api/access`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, indexShareBits: [0, 0, 0, 0] }),
  });
  const responseB = await fetch(`http://127.0.0.1:${portB}/api/share`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, indexShareBits: [0, 0, 0, 0], valueShare: ZERO_BLOCK_HEX }),
  });
  const internalResponse = await fetch(`http://127.0.0.1:${portB}/internal/mpc/setup/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-duoram-peer-token': token },
    body: JSON.stringify({ sessionId }),
  });
  assert.equal(responseA.status, 501, errors[0]);
  assert.equal(responseB.status, 501, errors[1]);
  assert.equal(internalResponse.status, 501, errors[1]);
  for (const base of [`http://127.0.0.1:${portA}`, `http://127.0.0.1:${portB}`]) {
    assert.equal((await fetch(`${base}/api/publish`, { method: 'POST' })).status, 501);
    assert.equal((await fetch(`${base}/api/published`)).status, 501);
  }
});

test('blinded three-party reads/writes preserve state across DPF triple modes with compact online messages', { timeout: 900_000 }, async t => {
  const [portA, portB, clientPort, dealerPort] = await Promise.all([reservePort(), reservePort(), reservePort(), reservePort()]);
  assert.notEqual(portA, portB);
  const clientBase = `http://127.0.0.1:${clientPort}`;
  const token = randomBytes(32).toString('hex');
  const dealerTokens = [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')];
  const workspace = resolve(process.cwd());
  const tlsDirectory = mkdtempSync(join(workspace, '.test-tls-'));
  t.after(() => {
    const resolvedDirectory = resolve(tlsDirectory);
    if (dirname(resolvedDirectory) !== workspace || !basename(resolvedDirectory).startsWith('.test-tls-')) {
      throw new Error('Refusing to remove a TLS fixture outside the workspace');
    }
    rmSync(resolvedDirectory, { recursive: true, force: true });
  });
  const keyPath = join(tlsDirectory, 'key.pem');
  const certPath = join(tlsDirectory, 'cert.pem');
  const configPath = join(tlsDirectory, 'openssl.cnf');
  writeFileSync(configPath, '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=extensions\n[dn]\nCN=localhost\n[extensions]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyEncipherment,keyCertSign\nextendedKeyUsage=serverAuth\n');
  execFileSync(process.env.DUORAM_TEST_OPENSSL || 'openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-config', configPath, '-keyout', keyPath, '-out', certPath,
  ], { stdio: 'ignore' });
  const tlsOptions = { key: readFileSync(keyPath), cert: readFileSync(certPath), ca: readFileSync(certPath) };
  // Native HTTPS client with certificate and hostname verification enabled.
  // Keep the fetch-shaped interface used by the existing integration flow.
  const fetch = (url, options = {}) => new Promise((resolveResponse, reject) => {
    const request = httpsRequest(url, {
      method: options.method || 'GET', headers: options.headers,
      ca: options.ca ?? tlsOptions.ca, agent: false,
    }, incoming => {
      const chunks = [];
      incoming.on('data', chunk => chunks.push(chunk));
      incoming.on('error', reject);
      incoming.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolveResponse({
          status: incoming.statusCode,
          ok: incoming.statusCode >= 200 && incoming.statusCode < 300,
          headers: { get: name => incoming.headers[name.toLowerCase()] },
          text: async () => text,
          json: async () => JSON.parse(text),
        });
      });
    });
    request.on('error', reject);
    request.setTimeout(480_000, () => request.destroy(new Error('HTTPS integration request timed out')));
    request.end(options.body);
  });
  let hideCommitAcknowledgement = false;
  const onlineSessions = new Set();
  const consumedPreprocessingIds = new Set();
  let onlineAndMessages = 0;
  let onlineOffsetExchanges = 0;
  let onlineResponseExchanges = 0;
  let forbiddenReadMessages = 0;
  let reusedPreprocessingIds = 0;
  const tripleOtBatches = new Map();
  const tripleOpenings = new Map();
  const preprocessingModes = new Map();
  let invalidTripleMessages = 0;
  const proxy = createHttpsServer(tlsOptions, async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const incomingBody = Buffer.concat(chunks);
      const payload = JSON.parse(incomingBody.toString('utf8') || '{}');
      if (req.url === '/internal/preprocess/start') {
        preprocessingModes.set(payload.preprocessingId, payload.mode);
        for (let c = 0; c < 4; c++) preprocessingModes.set(componentId(payload.preprocessingId, c), payload.mode);
      }
      if (req.url === '/internal/op/run') {
        onlineSessions.add(payload.sessionId);
        if (consumedPreprocessingIds.has(payload.preprocessingId)) reusedPreprocessingIds++;
        consumedPreprocessingIds.add(payload.preprocessingId);
      }
      if (req.url === '/internal/mpc/and' && onlineSessions.has(payload.sessionId)) onlineAndMessages++;
      if (req.url === '/internal/mpc/and') {
        tripleOtBatches.set(payload.sessionId, (tripleOtBatches.get(payload.sessionId) || 0) + 1);
        if (payload.roundId !== 0 || ![10 * 128, BLOCK_BITS].includes(payload.request?.receiver?.count)) invalidTripleMessages++;
      }
      if (req.url === '/internal/mpc/triples/open') {
        tripleOpenings.set(payload.sessionId, (tripleOpenings.get(payload.sessionId) || 0) + 1);
        if ((preprocessingModes.get(payload.sessionId) === 'ot' && tripleOtBatches.get(payload.sessionId) !== 1) || consumedPreprocessingIds.has(payload.sessionId) ||
            Object.keys(payload).sort().join(',') !== 'dShare,eShare,roundId,sessionId' ||
            payload.dShare.length !== 128 || payload.eShare.length !== 128) invalidTripleMessages++;
      }
      if (req.url === '/internal/read/exchange') {
        if (payload.phase === 'offset') {
          onlineOffsetExchanges++;
          if (Object.keys(payload.contribution).join(',') !== 'offset') forbiddenReadMessages++;
        } else if (payload.phase === 'update') {
          onlineResponseExchanges++;
          if (Object.keys(payload.contribution).join(',') !== 'correctionShares' ||
              payload.contribution.correctionShares.length !== 3 || incomingBody.length > 1200) forbiddenReadMessages++;
        } else if (payload.phase === 'write-gate') {
          if (payload.contribution.dShare?.length !== BLOCK_BITS || payload.contribution.eShare?.length !== BLOCK_BITS) forbiddenReadMessages++;
        } else forbiddenReadMessages++;
      }
      const upstream = await fetch(`https://127.0.0.1:${portB}${req.url}`, {
        method: req.method,
        headers: {
          'content-type': 'application/json', 'x-duoram-peer-token': token,
          'x-duoram-peer-instance': req.headers['x-duoram-peer-instance'],
        },
        body: incomingBody,
      });
      const body = await upstream.text();
      const responseHeaders = {
        'content-type': 'application/json',
        'x-duoram-instance': upstream.headers.get('x-duoram-instance'),
      };
      // B actually commits; A sees only failed acknowledgements, including
      // its retries. This exercises uncertainty about the database state.
      if (hideCommitAcknowledgement && req.url === '/internal/op/commit') {
        res.writeHead(503, responseHeaders);
        res.end(JSON.stringify({ error: 'Commit acknowledgement unavailable' }));
      } else {
        res.writeHead(upstream.status, responseHeaders);
        res.end(body);
      }
    } catch (error) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const proxyPort = proxy.address().port;
  t.after(() => new Promise(resolve => {
    proxy.close(resolve);
    proxy.closeAllConnections();
  }));
  let helperReadMessages = 0, helperUpdateMessages = 0, invalidHelperMessages = 0;
  const helperTripleRequests = new Map();
  const helperProxy = createHttpsServer(tlsOptions, async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const incoming = Buffer.concat(chunks);
      const payload = JSON.parse(incoming.toString());
      if (req.url === '/internal/triples') helperTripleRequests.set(payload.id, (helperTripleRequests.get(payload.id) || 0) + 1);
      if (req.url === '/internal/read') {
        helperReadMessages++;
        if (incoming.length > 512 || Object.keys(payload).sort().join(',') !== 'id,instanceId,operation,party,preprocessingId,shift,version') invalidHelperMessages++;
      }
      if (req.url === '/internal/stage-update') {
        helperUpdateMessages++;
        if (incoming.length > 1200 || Object.keys(payload).sort().join(',') !== 'finalBlinds,id,instanceId,party' || payload.finalBlinds.length !== 2) invalidHelperMessages++;
      }
      const upstream = await fetch(`https://127.0.0.1:${dealerPort}${req.url}`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-duoram-dealer-token': req.headers['x-duoram-dealer-token'] },
        body: incoming,
      });
      const response = await upstream.text();
      if (req.url === '/internal/read' && (Buffer.byteLength(response) > 700 || !isBlockHex(JSON.parse(response).gamma))) invalidHelperMessages++;
      res.writeHead(upstream.status, { 'content-type': 'application/json' }); res.end(response);
    } catch (error) { res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: error.message })); }
  });
  helperProxy.listen(0, '127.0.0.1'); await once(helperProxy, 'listening');
  const helperProxyPort = helperProxy.address().port;
  t.after(() => new Promise(resolve => { helperProxy.close(resolve); helperProxy.closeAllConnections(); }));
  const launchServer = (role, extra = {}) => spawn(process.execPath, ['server/server.js', role], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DUORAM_DATA_DIR: join(tlsDirectory, role),
      NODE_ENV: 'test',
      DUORAM_TEST_ENABLE_ORAM: '1',
      ENABLE_ONLINE_ORAM: '1',
      DB_SIZE: '1024', SLOT_BITS: '1024',
      DUORAM_PEER_TOKEN: token,
      DUORAM_PORT_A: String(portA),
      DUORAM_PORT_B: String(portB),
      DUORAM_PREPROCESSING_MODE: 'dealer',
      DUORAM_DEALER_URL: `https://127.0.0.1:${helperProxyPort}`,
      DUORAM_DEALER_TOKEN_A: role === 'a' ? dealerTokens[0] : '',
      DUORAM_DEALER_TOKEN_B: role === 'b' ? dealerTokens[1] : '',
      DUORAM_PEER_URL: `https://127.0.0.1:${role === 'a' ? proxyPort : portA}`,
      DUORAM_TLS_KEY_PATH: keyPath,
      DUORAM_TLS_CERT_PATH: certPath,
      DUORAM_TLS_CA_PATH: certPath,
      DUORAM_HOST: '127.0.0.1',
      DUORAM_ALLOWED_ORIGINS: clientBase,
      ...extra,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const children = ['a', 'b'].map(launchServer);
  const launchHelper = () => spawn(process.execPath, ['server/dealer.js'], {
    cwd: process.cwd(), env: { ...process.env,
      DUORAM_DATA_DIR: join(tlsDirectory, 'helper'), DB_SIZE: '1024', SLOT_BITS: '1024',
      DUORAM_HOST: '127.0.0.1', DUORAM_PORT_DEALER: String(dealerPort),
      DUORAM_DEALER_TOKEN_A: dealerTokens[0], DUORAM_DEALER_TOKEN_B: dealerTokens[1],
      DUORAM_TLS_KEY_PATH: keyPath, DUORAM_TLS_CERT_PATH: certPath, DUORAM_TLS_CA_PATH: certPath,
    }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  const errors = children.map(() => '');
  children.forEach((child, index) => child.stderr.setEncoding('utf8').on('data', chunk => { errors[index] += chunk; }));
  let dealer = launchHelper();
  let helperErrors = '';
  dealer.stderr.setEncoding('utf8').on('data', chunk => { helperErrors += chunk; });
  t.after(async () => {
    if (dealer.exitCode === null) { dealer.kill(); await once(dealer, 'close'); }
    for (const child of children) if (child.exitCode === null) child.kill();
    await Promise.all(children.map(child => child.exitCode !== null ? Promise.resolve() : once(child, 'close')));
  });

  const baseA = `https://127.0.0.1:${portA}`;
  const baseB = `https://127.0.0.1:${portB}`;
  const [statusA, statusB] = await Promise.all([
    waitForStatus(baseA, children[0], fetch),
    waitForStatus(baseB, children[1], fetch),
  ]);
  assert.equal(statusA.operationsEnabled, true, errors[0]);
  assert.equal(statusB.operationsEnabled, true, errors[1]);
  assert.equal(statusA.preprocessing.mode, 'dealer');
  assert.equal(statusA.securePeerTransport, true);
  assert.equal(statusB.securePeerTransport, true);
  await assert.rejects(fetch(`${baseA}/api/status`, { ca: Buffer.alloc(0) }),
    error => ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'].includes(error.code));

  // Confirm the first random query is prepared before any browser inputs.
  const preparationDeadline = Date.now() + 480_000;
  let offlineReady = false;
  while (Date.now() < preparationDeadline) {
    const current = await (await fetch(`${baseA}/api/status`)).json();
    if (current.preprocessing.ready >= 1) { offlineReady = true; break; }
    assert.equal(current.restartRequired, false, errors[0]);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.equal(offlineReady, true, `Offline preparation did not finish\n${errors.join('\n')}`);
  console.log('Offline query prepared before client inputs; checking concurrent reads and replacements.');

  const resultTokens = new Map();
  async function post(base, path, payload) {
    if (base === baseB && path === '/api/share') {
      const resultToken = randomBytes(32).toString('hex');
      resultTokens.set(payload.sessionId, resultToken);
      payload = { ...payload, resultToken };
    }
    if (base === baseA) assert.equal(Object.hasOwn(payload, 'resultToken'), false);
    let response;
    try {
      response = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (error) {
      throw new Error(`${error.message}\nA exit=${children[0].exitCode}, B exit=${children[1].exitCode}\nServer A stderr: ${errors[0]}\nServer B stderr: ${errors[1]}`);
    }
    const result = await response.json();
    assert.ok(response.ok, `${result.error || `HTTP ${response.status}`}\nA exit=${children[0].exitCode}, B exit=${children[1].exitCode}\nServer A stderr: ${errors[0]}\nServer B stderr: ${errors[1]}`);
    return result;
  }

  async function resultFromB(sessionId) {
    // A sees sessionId but must not be able to retrieve B's output share.
    assert.equal((await fetch(`${baseB}/api/result/${sessionId}`)).status, 403);
    assert.equal((await fetch(`${baseB}/api/result/${sessionId}`, {
      headers: { 'x-duoram-result-token': randomBytes(32).toString('hex') },
    })).status, 403);
    const otherToken = Array.from(resultTokens).find(([id]) => id !== sessionId)?.[1];
    if (otherToken) assert.equal((await fetch(`${baseB}/api/result/${sessionId}`, {
      headers: { 'x-duoram-result-token': otherToken },
    })).status, 403);
    const preflight = await fetch(`${baseB}/api/result/${sessionId}`, {
      method: 'OPTIONS', headers: { origin: clientBase,
        'access-control-request-method': 'GET', 'access-control-request-headers': 'x-duoram-result-token' },
    });
    assert.equal(preflight.status, 204);
    assert.ok(preflight.headers.get('access-control-allow-headers').includes('x-duoram-result-token'));
    const response = await fetch(`${baseB}/api/result/${sessionId}`, {
      headers: { origin: clientBase, 'x-duoram-result-token': resultTokens.get(sessionId) },
    });
    assert.equal(response.headers.get('access-control-allow-origin'), clientBase);
    const result = await response.json();
    assert.ok(response.ok, result.error || `HTTP ${response.status}`);
    return result;
  }

  assert.equal(statusA.size, 1024);
  assert.equal(statusB.size, 1024);
  const domainBits = 10;
  function makeIndexShares(index) {
    const shareA = Array.from(randomBytes(domainBits), byte => byte & 1);
    return { shareA, shareB: shareA.map((bit, position) => bit ^ ((index >> position) & 1)) };
  }
  async function writeClient(index, value, expectedAccepted = 1, expectedValidity = 1) {
    const sessionId = randomUUID();
    const { shareA, shareB } = makeIndexShares(index);
    const encoded = encodeTextBlock(value);
    const random = randomBytes(BLOCK_BYTES);
    const valueShareA = random.toString('hex');
    const valueShareB = Buffer.from(encoded.map((byte, i) => byte ^ random[i])).toString('hex');
    await post(baseB, '/api/share', { sessionId, indexShareBits: shareB, valueShare: valueShareB });
    const resultA = await post(baseA, '/api/insert', { sessionId, indexShareBits: shareA, valueShare: valueShareA });
    const resultB = await resultFromB(sessionId);
    assert.equal(resultA.ok, true);
    assert.equal(resultB.ok, true);
    assert.equal(resultA.validityShare ^ resultB.validityShare, expectedValidity);
    const accepted = resultA.acceptedShare ^ resultB.acceptedShare;
    if (expectedAccepted !== null) assert.equal(accepted, expectedAccepted);
    return accepted;
  }
  async function readClient(index, expected, expectedValidity = 1) {
    const sessionId = randomUUID();
    const { shareA, shareB } = makeIndexShares(index);
    await post(baseB, '/api/share', { sessionId, indexShareBits: shareB });
    const resultA = await post(baseA, '/api/access', { sessionId, indexShareBits: shareA });
    const resultB = await resultFromB(sessionId);
    assert.equal(resultA.validityShare ^ resultB.validityShare, expectedValidity);
    assert.ok(isBlockHex(resultA.share) && isBlockHex(resultB.share));
    const a = Buffer.from(resultA.share, 'hex'), b = Buffer.from(resultB.share, 'hex');
    const decoded = decodeTextBlock(a.map((byte, i) => byte ^ b[i]));
    assert.deepEqual(decoded, expected === null ? { occupied: false, text: '' } : { occupied: true, text: expected });
  }

  function publishedSlot(snapshot, index) {
    assert.equal(snapshot.size, 1024);
    assert.equal(snapshot.blockBits, BLOCK_BITS);
    assert.equal(snapshot.encoding, 'hex');
    assert.equal(snapshot.database.length, snapshot.size * BLOCK_BYTES * 2);
    const data = Buffer.from(snapshot.database, 'hex');
    assert.equal(createHash('sha256').update(data).digest('hex'), snapshot.digest);
    return decodeTextBlock(data.subarray(index * BLOCK_BYTES, (index + 1) * BLOCK_BYTES));
  }
  async function publishedFrom(base) {
    const response = await fetch(`${base}/api/published`, { headers: { origin: clientBase } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), clientBase);
    return response.json();
  }

  for (const base of [baseA, baseB]) assert.equal((await fetch(`${base}/api/published`)).status, 404,
    'No plaintext snapshot should exist before explicit publication');
  assert.equal((await fetch(`${baseB}/internal/publish/exchange`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: '{}' })).status, 404,
    'The database-share exchange must require peer authentication');

  assert.throws(() => encodeTextBlock('x'.repeat(127)), /ASCII/);
  assert.throws(() => encodeTextBlock('\u00e9'), /ASCII/);
  await Promise.all([writeClient(5, 'First post'), writeClient(1023, 'x'.repeat(126))]);
  const firstPublication = await post(baseA, '/api/publish', {});
  assert.deepEqual(await publishedFrom(baseA), firstPublication);
  assert.deepEqual(await publishedFrom(baseB), firstPublication);
  assert.deepEqual(publishedSlot(firstPublication, 5), { occupied: true, text: 'First post' });
  assert.deepEqual(publishedSlot(firstPublication, 1023), { occupied: true, text: 'x'.repeat(126) });
  assert.deepEqual(publishedSlot(firstPublication, 512), { occupied: false, text: '' });
  assert.equal((await post(baseA, '/api/preprocessing/mode', { mode: 'ot' })).mode, 'ot');
  await Promise.all([readClient(5, 'First post'), readClient(1023, 'x'.repeat(126))]);
  await Promise.all([writeClient(5, 'Must not replace', 0), writeClient(512, '')]);
  assert.equal((await post(baseA, '/api/preprocessing/mode', { mode: 'dealer' })).mode, 'dealer');
  await Promise.all([readClient(5, 'First post'), readClient(1023, 'x'.repeat(126)), readClient(512, ''), readClient(6, null)]);
  const race = await Promise.all([writeClient(7, 'Client one', null), writeClient(7, 'Client two', null)]);
  assert.equal(race[0] + race[1], 1, 'Exactly one concurrent writer wins');
  await readClient(7, race[0] ? 'Client one' : 'Client two');
  // The reads/writes above must still use MPC shares, never the published copy.
  for (const base of [baseA, baseB]) assert.deepEqual(await publishedFrom(base), firstPublication,
    'Live updates must not mutate the separate published snapshot');
  const nextPublication = await post(baseA, '/api/publish', {});
  assert.notEqual(nextPublication.publicationId, firstPublication.publicationId);
  assert.ok(nextPublication.version > firstPublication.version);
  assert.notEqual(nextPublication.digest, firstPublication.digest);
  assert.deepEqual(publishedSlot(nextPublication, 512), { occupied: true, text: '' });
  assert.deepEqual(publishedSlot(nextPublication, 7), { occupied: true, text: race[0] ? 'Client one' : 'Client two' });
  assert.deepEqual(publishedSlot(nextPublication, 6), { occupied: false, text: '' });
  for (const base of [baseA, baseB]) assert.deepEqual(await publishedFrom(base), nextPublication);
  assert.equal(onlineAndMessages, 0, 'Read and read-modify-update must not fall back to full-domain online MPC');
  assert.equal(onlineOffsetExchanges, 13);
  assert.equal(onlineResponseExchanges, 6, 'Only writes exchange three compact value corrections; reads send no array response');
  assert.equal(forbiddenReadMessages, 0);
  assert.equal(reusedPreprocessingIds, 0, 'Every access must consume a fresh offline item');
  assert.equal(invalidTripleMessages, 0);
  assert.equal(helperReadMessages, 26, 'Every access receives one cancellation bit per party');
  assert.equal(helperUpdateMessages, 12, 'Each write stages two compact blind corrections from both parties');
  assert.equal(invalidHelperMessages, 0, 'Online helper messages must contain no index shares, database arrays or DPF keys');
  for (const id of consumedPreprocessingIds) {
    for (let c = 0; c < 3; c++) {
      const cid = componentId(id, c);
      assert.equal(tripleOtBatches.get(cid) || 0, preprocessingModes.get(id) === 'ot' ? 1 : 0,
        'Only OT mode generates triples through an OT batch');
      assert.equal(helperTripleRequests.get(cid) || 0, preprocessingModes.get(id) === 'dealer' ? 2 : 0,
        'OT DPF generation never requests helper triples');
      assert.equal(tripleOpenings.get(cid), 10, 'Consume 128 triples per level for each of three DPF components');
    }
  }
  assert.equal([...consumedPreprocessingIds].filter(id => preprocessingModes.get(id) === 'dealer').length, 9);
  assert.equal([...consumedPreprocessingIds].filter(id => preprocessingModes.get(id) === 'ot').length, 4);
  console.log('Read/write checks completed; checking commit failure and peer restart handling.');

  hideCommitAcknowledgement = true;
  const sessionId = randomUUID();
  const { shareA, shareB } = makeIndexShares(8);
  const interruptedBlock = encodeTextBlock('Recovered commit');
  const interruptedMask = randomBytes(BLOCK_BYTES);
  const interruptedValueB = Buffer.from(interruptedBlock.map((byte, i) => byte ^ interruptedMask[i])).toString('hex');
  await post(baseB, '/api/share', { sessionId, indexShareBits: shareB, valueShare: interruptedValueB });
  const failedWrite = await fetch(`${baseA}/api/insert`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, indexShareBits: shareA, valueShare: interruptedMask.toString('hex') }),
  });
  assert.equal(failedWrite.status, 503);
  const haltedStatus = await (await fetch(`${baseA}/api/status`)).json();
  assert.equal(haltedStatus.operationsEnabled, false);
  assert.equal(haltedStatus.restartRequired, true);
  const haltedRead = await fetch(`${baseA}/api/access`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: randomUUID(), indexShareBits: shareA }),
  });
  assert.equal(haltedRead.status, 501);

  // Restarting only A must still reject the old peers' process lifetime.
  const oldA = children[0];
  oldA.kill();
  await once(oldA, 'close');
  children[0] = launchServer('a');
  children[0].stderr.setEncoding('utf8').on('data', chunk => { errors[0] += chunk; });
  await waitForStatus(baseA, children[0], fetch);
  const restartedSession = randomUUID();
  // Startup preprocessing may already detect the changed peer lifetime.
  const rejectedRead = await fetch(`${baseA}/api/access`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: restartedSession, indexShareBits: shareA }),
  });
  assert.ok([501, 503].includes(rejectedRead.status));
  for (const base of [baseA, baseB]) {
    const state = await (await fetch(`${base}/api/status`)).json();
    assert.equal(state.operationsEnabled, false);
    assert.equal(state.restartRequired, true);
  }

  async function stopGroup() {
    await Promise.all([...children, dealer].map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = once(child, 'close'); child.kill(); await closed;
    }));
  }
  async function restartGroup(extraA = {}) {
    await stopGroup();
    hideCommitAcknowledgement = false;
    dealer = launchHelper();
    dealer.stderr.setEncoding('utf8').on('data', chunk => { helperErrors += chunk; });
    for (let i = 0; i < 2; i++) {
      children[i] = launchServer(i === 0 ? 'a' : 'b', i === 0 ? extraA : {});
      children[i].stderr.setEncoding('utf8').on('data', chunk => { errors[i] += chunk; });
    }
    const states = await Promise.all([waitForStatus(baseA, children[0], fetch), waitForStatus(baseB, children[1], fetch)]);
    for (const state of states) assert.equal(state.operationsEnabled, true, errors.join('\n') + helperErrors);
    assert.equal(states[0].storage.databaseId, statusA.storage.databaseId);
  }

  // B/helper committed, but A died before applying its recorded commit.
  // A must replay that decision, restore all blinds and keep publication separate.
  await restartGroup();
  await readClient(8, 'Recovered commit');
  await readClient(5, 'First post');
  for (const base of [baseA, baseB]) assert.deepEqual(await publishedFrom(base), nextPublication);
  await writeClient(9, 'After recovery');
  await readClient(9, 'After recovery');
  const recoveredPublication = await post(baseA, '/api/publish', {});
  assert.deepEqual(publishedSlot(recoveredPublication, 8), { occupied: true, text: 'Recovered commit' });
  assert.deepEqual(publishedSlot(recoveredPublication, 9), { occupied: true, text: 'After recovery' });

  // Crash after all durable prepares, before A records a commit decision.
  // Recovery aborts this write, preserving all earlier committed posts.
  await restartGroup({ DUORAM_TEST_CRASH_POINT: 'after-prepare' });
  for (const base of [baseA, baseB]) assert.deepEqual(await publishedFrom(base), recoveredPublication);
  await assert.rejects(writeClient(10, 'Must abort'));
  if (children[0].exitCode === null) await once(children[0], 'close');
  assert.equal(children[0].exitCode, 91);
  await restartGroup();
  await readClient(10, null);
  await readClient(8, 'Recovered commit');
  await writeClient(10, 'After abort');
  await readClient(10, 'After abort');
  for (const base of [baseA, baseB]) assert.deepEqual(await publishedFrom(base), recoveredPublication);
  console.log('Persistent shares, blind recovery, publication restore, commit replay and prepare abort verified.');

});
