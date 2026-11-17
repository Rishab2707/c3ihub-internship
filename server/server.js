import http from 'node:http';
import { StateStore } from './state-store.js';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { answerInitiatorRound, completeResponderRound } from './crypto/and-round-store.js';
import { exchangeDpfControl } from './crypto/dpf-control-store.js';
import { setupInThread, stopSetupThread, runInitiatorSetupInThread } from './crypto/ot-setup-thread.js';
import { runSharedBlockOperation } from './crypto/operation.js';
import { beginPreprocessing, generatePreprocessedDpf, consumePreprocessing } from './crypto/preprocessing.js';
import { requestHelper } from './crypto/dealer-client.js';
import { exchangeRead } from './crypto/read-round-store.js';
import { BLOCK_BYTES, BLOCK_BITS, MAX_TEXT_BYTES, DEFAULT_DB_SIZE, ZERO_BLOCK_HEX, isBlockHex, PREPROCESSING_CAPACITY } from './crypto/block-config.js';

const role = process.argv[2];
if (!['a', 'b'].includes(role)) throw new Error('Start as: node server/server.js a|b');
const portA = Number(process.env.DUORAM_PORT_A || 4101);
const portB = Number(process.env.DUORAM_PORT_B || 4102);
if (!Number.isInteger(portA) || !Number.isInteger(portB) || portA < 1 || portA > 65_535 || portB < 1 || portB > 65_535 || portA === portB) {
  throw new Error('DUORAM_PORT_A and DUORAM_PORT_B must be distinct TCP ports');
}
const ownPort = role === 'a' ? portA : portB;
const peerPort = role === 'a' ? portB : portA;
const listenHost = process.env.DUORAM_HOST || '127.0.0.1';
const defaultPeerScheme = process.env.DUORAM_TLS_KEY_PATH ? 'https' : 'http';
const peerUrl = new URL(process.env.DUORAM_PEER_URL || `${defaultPeerScheme}://127.0.0.1:${peerPort}`);
const SIZE = Number(process.env.DB_SIZE || DEFAULT_DB_SIZE);
if (!Number.isSafeInteger(SIZE) || SIZE < 2 || SIZE > 16384 || (SIZE & (SIZE - 1)) !== 0) throw new Error('DB_SIZE must be a power of two from 2 to 16384');
const DOMAIN_BITS = Math.max(1, Math.ceil(Math.log2(SIZE)));
const PROTOCOL_WIRE_VERSION = 'duoram-three-party-blinded-aes-block-v17';
let preprocessingMode = process.env.DUORAM_PREPROCESSING_MODE || 'dealer';
if (!['dealer', 'ot'].includes(preprocessingMode)) throw new Error('DUORAM_PREPROCESSING_MODE must be dealer or ot');
const INSTANCE_ID = randomUUID();
let peerInstanceId = null;
const PEER_TOKEN = process.env.DUORAM_PEER_TOKEN || '';
const PEER_TOKEN_VALID = /^[0-9a-f]{64}$/i.test(PEER_TOKEN);
const allowedOriginConfig = process.env.DUORAM_ALLOWED_ORIGINS;
const ALLOWED_ORIGINS = new Set(allowedOriginConfig === undefined
  ? ['http://localhost:5173', 'http://127.0.0.1:5173']
  : allowedOriginConfig.split(',').map(origin => origin.trim()).filter(Boolean));
const tlsPaths = [process.env.DUORAM_TLS_KEY_PATH, process.env.DUORAM_TLS_CERT_PATH, process.env.DUORAM_TLS_CA_PATH];
const hasAnyTlsPath = tlsPaths.some(Boolean);
if (hasAnyTlsPath && tlsPaths.some(value => !value)) {
  throw new Error('DUORAM_TLS_KEY_PATH, DUORAM_TLS_CERT_PATH, and DUORAM_TLS_CA_PATH must be configured together');
}
const tlsOptions = hasAnyTlsPath ? {
  key: readFileSync(tlsPaths[0]),
  cert: readFileSync(tlsPaths[1]),
  ca: readFileSync(tlsPaths[2]),
} : null;
if (!['http:', 'https:'].includes(peerUrl.protocol)) throw new Error('DUORAM_PEER_URL must use HTTP or HTTPS');
if (tlsOptions && peerUrl.protocol !== 'https:') throw new Error('DUORAM_PEER_URL must use HTTPS when TLS certificates are configured');
const securePeerTransport = Boolean(tlsOptions && peerUrl.protocol === 'https:');
const loopbackHosts = ['127.0.0.1', '::1', 'localhost'];
if (!loopbackHosts.includes(listenHost) && !tlsOptions) {
  throw new Error('TLS certificates are required when DUORAM_HOST is not loopback');
}
const PROTOCOL_VALIDATED = false;
const testOnlyLocalOverride = process.env.NODE_ENV === 'test' &&
  process.env.DUORAM_TEST_ENABLE_ORAM === '1' &&
  loopbackHosts.includes(listenHost) && loopbackHosts.includes(peerUrl.hostname) &&
  (peerUrl.protocol === 'http:' || securePeerTransport);
// Explicit opt-in for remote research deployments; this does not mark the
// protocol validated. Both server-to-server channels must use verified TLS.
const researchMode = process.env.DUORAM_RESEARCH_MODE === '1';
if (researchMode) {
  const helperUrl = new URL(process.env.DUORAM_DEALER_URL || 'http://127.0.0.1:4103');
  if (!securePeerTransport || helperUrl.protocol !== 'https:') throw new Error('Research deployment requires HTTPS for peers and helper');
  if (!PEER_TOKEN_VALID || !/^[0-9a-f]{64}$/i.test(process.env[role === 'a' ? 'DUORAM_DEALER_TOKEN_A' : 'DUORAM_DEALER_TOKEN_B'] || '')) {
    throw new Error('Research deployment requires the peer token and this party\'s private helper token');
  }
}
const ENABLED = (PROTOCOL_VALIDATED || testOnlyLocalOverride || researchMode) &&
  process.env.ENABLE_ONLINE_ORAM === '1' && PEER_TOKEN_VALID &&
  (securePeerTransport || testOnlyLocalOverride);
let protocolFault = false;
let recoveryReady = false, recoveryError = null;

function operationsEnabled() {
  return ENABLED && !protocolFault && recoveryReady;
}

function closeRuntimeGate(error) {
  protocolFault = true;
  console.error(`Server ${role.toUpperCase()} stopped secure operations; restart all three servers together: ${error.message}`);
}

const store = new StateStore({ role, size: SIZE, blockBits: BLOCK_BITS });
// Arrays are restored before recovery enables any MPC access.
const databaseShare = new Uint8Array(SIZE * BLOCK_BYTES);
// Explicit publication is a separate plaintext snapshot. MPC reads/writes
// continue to use databaseShare, blindShare and peerBlindedShare exclusively.
let publishedSnapshot = null;
// Public-zero initial state: blinded copies and helper blinds start at zero.
const blindShare = new Uint8Array(SIZE * BLOCK_BYTES);
const peerBlindedShare = new Uint8Array(SIZE * BLOCK_BYTES);
let blindVersion = 0, helperInstanceId = null;
restoreLocalState();
const clientInputs = new Map();
const backgroundOperations = new Map();
const operationResults = new Map();
const resultAuthorizations = new Map();
const stagedDatabaseShares = new Map();
const committedDatabaseUpdates = new Map();
const seenSessions = new Map();
const MAX_BACKGROUND_OPERATIONS = 128;
const MAX_SEEN_SESSIONS = 4096;
const SESSION_TOMBSTONE_TTL_MS = 10 * 60_000;
const COMPLETED_OPERATION_TTL_MS = 5 * 60_000;
let operationTail = Promise.resolve();
let queuedOperations = 0;
let initiatorOtContexts = null;
let initiatorOtSetupPromise = null;
let responderOtContexts = null;
const preparedItems = [];
let refillPromise = null, preprocessingPaused = false;
let preparationPromise = null;
let preprocessingError = null;
const responderPreprocessing = new Map();
const seenPreprocessing = new Map();

function json(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-duoram-instance': INSTANCE_ID,
  });
  res.end(JSON.stringify(value));
}

function applyBrowserCors(req, res) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (!ALLOWED_ORIGINS.has(origin)) return false;
  res.setHeader('access-control-allow-origin', origin);
  res.setHeader('access-control-allow-headers', 'content-type, x-duoram-result-token');
  res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
  res.setHeader('vary', 'Origin');
  return true;
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 64_000_000) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')); }
      catch (error) { reject(error); }
    });
    req.on('error', reject);
  });
}

function isPeerRequest(req) {
  if (!PEER_TOKEN_VALID) return false;
  const supplied = Buffer.from(req.headers['x-duoram-peer-token'] || '');
  const expected = Buffer.from(PEER_TOKEN);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function validSessionId(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function requirePeerInstance(instanceId) {
  if (!validSessionId(instanceId) || (peerInstanceId !== null && peerInstanceId !== instanceId)) {
    const error = new Error('Peer process changed or its lifetime identifier is missing; restart both servers together');
    closeRuntimeGate(error);
    throw error;
  }
  peerInstanceId = instanceId;
}

function validBits(bits, length) {
  return Array.isArray(bits) && bits.length === length && bits.every(bit => bit === 0 || bit === 1);
}

async function sendPeer(path, payload) {
  if (!PEER_TOKEN) throw new Error('DUORAM_PEER_TOKEN must be configured for MPC traffic');
  if (!path.startsWith('/internal/')) throw new Error('Peer requests must target internal routes');
  const target = new URL(path, peerUrl);
  const body = Buffer.from(JSON.stringify(payload));
  const transport = target.protocol === 'https:' ? https : http;
  const response = await new Promise((resolve, reject) => {
    const request = transport.request(target, {
      agent: false,
      method: 'POST',
      ca: target.protocol === 'https:' ? tlsOptions?.ca : undefined,
      headers: {
        'content-type': 'application/json',
        'content-length': body.length,
        'x-duoram-peer-token': PEER_TOKEN,
        'x-duoram-peer-instance': INSTANCE_ID,
      },
    }, incoming => {
      const chunks = [];
      let size = 0;
      incoming.on('error', reject);
      incoming.on('aborted', () => reject(new Error('Peer response was interrupted')));
      incoming.on('data', chunk => {
        size += chunk.length;
        if (size > 64_000_000) {
          request.destroy(new Error('Peer response is too large'));
          return;
        }
        chunks.push(chunk);
      });
      incoming.on('end', () => {
        try {
          resolve({ status: incoming.statusCode, instanceId: incoming.headers['x-duoram-instance'], data: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') });
        } catch (error) { reject(error); }
      });
    });
    request.setTimeout(path.startsWith('/internal/mpc/setup/') ? 300_000 : 120_000,
      () => request.destroy(new Error('Peer request timed out')));
    request.on('error', error => reject(new Error(`Peer request ${target.pathname} failed: ${error.message}`)));
    request.end(body);
  });
  requirePeerInstance(response.instanceId);
  if (response.status < 200 || response.status >= 300) {
    const error = new Error(response.data.error || `Peer returned HTTP ${response.status}`);
    error.status = response.status;
    if (response.data.restartRequired === true) closeRuntimeGate(error);
    throw error;
  }
  return response.data;
}

function rememberResult(sessionId, result) {
  if (operationResults.size >= 128) {
    const oldest = operationResults.keys().next().value;
    operationResults.delete(oldest);
    resultAuthorizations.delete(oldest);
  }
  operationResults.set(sessionId, result);
  const authorization = resultAuthorizations.get(sessionId);
  if (authorization) authorization.expiresAt = Date.now() + COMPLETED_OPERATION_TTL_MS;
  seenSessions.set(sessionId, Date.now() + SESSION_TOMBSTONE_TTL_MS);
  const timer = setTimeout(() => {
    if (operationResults.get(sessionId) === result) {
      operationResults.delete(sessionId);
      resultAuthorizations.delete(sessionId);
    }
  }, 5 * 60_000);
  timer.unref?.();
}

async function runPartyOperation(sessionId, operation, indexShareBits, valueShare, preprocessing) {
  return runSharedBlockOperation({
    party: role === 'a' ? 0 : 1,
    sessionId,
    operation,
    indexShareBits,
    valueShare,
    databaseShare,
    blindShare, peerBlindedShare, blindVersion,
    preprocessing,
    peerRequest: sendPeer,
    helperRequest: sendHelper,
  });
}

async function sendHelper(path, payload) {
  const result = await requestHelper(path, payload, role === 'a' ? 0 : 1, INSTANCE_ID);
  if (helperInstanceId !== null && result.dealerInstance !== helperInstanceId) {
    const error = new Error('Helper lifetime changed; restart all three servers');
    closeRuntimeGate(error); throw error;
  }
  helperInstanceId = result.dealerInstance;
  return result;
}

function restoreLocalState() {
  if (store.live) {
    databaseShare.set(store.live.arrays[0]); blindShare.set(store.live.arrays[1]); peerBlindedShare.set(store.live.arrays[2]);
    blindVersion = store.live.metadata.version;
  }
  publishedSnapshot = store.publication();
}
function stageLocalState(id, result) {
  store.prepare('live', id, [result.updatedDatabaseShare, result.updatedBlindShare, result.updatedPeerBlindedShare],
    { receipt: { ok: true, validityShare: result.validityShare, acceptedShare: result.acceptedShare } });
  delete result.updatedDatabaseShare; delete result.updatedBlindShare; delete result.updatedPeerBlindedShare;
}
function commitLocalState(id) {
  store.resolve('live', id, 'commit'); restoreLocalState();
}

function decodeDatabaseShare(encoded) {
  if (typeof encoded !== 'string' || encoded.length !== SIZE * BLOCK_BYTES * 2 || !/^[0-9a-f]+$/.test(encoded)) {
    throw new Error('Invalid publication database share');
  }
  return Buffer.from(encoded, 'hex');
}

function reconstructPublication(metadata, ownShare, peerShare) {
  const data = Buffer.from(ownShare);
  for (let i = 0; i < data.length; i++) data[i] ^= peerShare[i];
  return { ...metadata, data, digest: createHash('sha256').update(data).digest('hex') };
}

function publicationResponse(snapshot) {
  return { publicationId: snapshot.publicationId, createdAt: snapshot.createdAt, version: snapshot.version,
    size: SIZE, blockBits: BLOCK_BITS, databaseBits: SIZE * BLOCK_BITS,
    encoding: 'hex', digest: snapshot.digest, database: snapshot.data.toString('hex') };
}

async function publishDatabase() {
  const ownShare = Buffer.from(databaseShare);
  const metadata = { publicationId: randomUUID(), createdAt: new Date().toISOString(), version: blindVersion };
  try {
    const peer = await sendPeer('/internal/publish/exchange', {
      ...metadata, protocolVersion: PROTOCOL_WIRE_VERSION, databaseSize: SIZE, blockBits: BLOCK_BITS,
      databaseId: store.live.metadata.databaseId, databaseShare: ownShare.toString('hex'),
    });
    if (peer.publicationId !== metadata.publicationId || peer.version !== metadata.version ||
        peer.databaseSize !== SIZE || peer.blockBits !== BLOCK_BITS) throw new Error('Publication response mismatch');
    const snapshot = reconstructPublication(metadata, ownShare, decodeDatabaseShare(peer.databaseShare));
    if (snapshot.digest !== peer.digest) throw new Error('Reconstructed publication digests disagree');
    store.prepare('published', metadata.publicationId, [snapshot.data], { createdAt: metadata.createdAt });
    store.decide('published', metadata.publicationId, 'commit');
    await sendPeer('/internal/publish/commit', { publicationId: metadata.publicationId });
    store.resolve('published', metadata.publicationId, 'commit');
    publishedSnapshot = store.publication();
    return publicationResponse(publishedSnapshot);
  } catch (error) { closeRuntimeGate(error); throw error; }
}

async function getInitiatorOtContexts() {
  if (initiatorOtContexts) return initiatorOtContexts;
  if (!initiatorOtSetupPromise) {
    const setupSessionId = randomUUID();
    initiatorOtSetupPromise = runInitiatorSetupInThread(setupSessionId, sendPeer)
      .then(contexts => {
        initiatorOtContexts = contexts;
        return contexts;
      })
      .catch(error => {
        initiatorOtSetupPromise = null;
        throw error;
      });
  }
  return initiatorOtSetupPromise;
}

async function runCoordinatorOperation(sessionId, operation, indexShareBits, valueShare) {
  // Check the paired database lifetime before starting or reusing OT state.
  const peer = await sendPeer('/internal/peer/check', {
    protocolVersion: PROTOCOL_WIRE_VERSION, databaseSize: SIZE, blockBits: BLOCK_BITS, domainBits: DOMAIN_BITS, databaseId: store.live?.metadata.databaseId,
  });
  if (peer.role !== 'b') throw new Error('Coordinator must be paired with server B');
  const preprocessing = await takePreprocessing();
  try {
    await sendPeer('/internal/op/run', {
      sessionId,
      operation,
      protocolVersion: PROTOCOL_WIRE_VERSION,
      databaseSize: SIZE,
      databaseId: store.live.metadata.databaseId,
      blockBits: BLOCK_BITS,
      domainBits: DOMAIN_BITS,
      preprocessingId: preprocessing.id,
    });
  } catch (error) {
    // A burned its item before this request. If B rejected the operation
    // before reserving it, discard B's orphaned pool item as well.
    await sendPeer('/internal/preprocess/abort', { preprocessingId: preprocessing.id }).catch(() => {});
    // A 409 means party B lost its matching client input or OT setup. Do not
    // reuse the now-stale initiator extension state on the next client request.
    if (error.status === 409) {
      initiatorOtContexts = null;
      initiatorOtSetupPromise = null;
    }
    throw error;
  }
  let result;
  try {
    result = await runPartyOperation(sessionId, operation, indexShareBits, valueShare, preprocessing);
    await sendPeer('/internal/op/wait', { sessionId });
  } catch (error) { closeRuntimeGate(error); throw error; }
  if (operation === 'insert') {
    try {
      stageLocalState(sessionId, result);
      if (testOnlyLocalOverride && process.env.DUORAM_TEST_CRASH_POINT === 'after-prepare') process.exit(91);
      store.decide('live', sessionId, 'commit');
      // The peer endpoint is idempotent, so retry an ambiguous transport failure
      // before applying A's staged share.
      let commitError;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await sendHelper('/internal/commit', { id: sessionId });
          await sendPeer('/internal/op/commit', { sessionId });
          commitError = null;
          break;
        } catch (error) {
          commitError = error;
          if (error.status && error.status < 500) break;
          if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 200 * (2 ** attempt)));
        }
      }
      if (commitError) {
        // B may already have committed despite a lost response. Continuing
        // would evaluate subsequent accesses against inconsistent XOR shares.
        closeRuntimeGate(commitError);
        throw commitError;
      }
      commitLocalState(sessionId);
    } catch (error) { closeRuntimeGate(error); throw error; }
  }
  if (operationsEnabled()) refillPreprocessing();
  return result;
}

async function prepareOneItem() {
  if (preparedItems.length >= PREPROCESSING_CAPACITY) return preparedItems[0];
  if (!preparationPromise) {
    let startedId;
    preparationPromise = (async () => {
      const peer = await sendPeer('/internal/peer/check', {
        protocolVersion: PROTOCOL_WIRE_VERSION, databaseSize: SIZE, blockBits: BLOCK_BITS, domainBits: DOMAIN_BITS, databaseId: store.live?.metadata.databaseId,
      });
      if (peer.role !== 'b') throw new Error('Preprocessing requires server B');
      const contexts = preprocessingMode === 'ot' ? await getInitiatorOtContexts() : null;
      const item = beginPreprocessing(randomUUID(), 0, DOMAIN_BITS, contexts, preprocessingMode);
      startedId = item.id;
      await sendPeer('/internal/preprocess/start', {
        preprocessingId: item.id, mode: item.mode,
      });
      await generatePreprocessedDpf(item, contexts, sendPeer, sendHelper, SIZE);
      const completed = await sendPeer('/internal/preprocess/wait', { preprocessingId: item.id });
      if (completed.mode !== item.mode || completed.helperInstance !== item.helperInstance) {
        throw new Error('Preprocessing source changed during generation');
      }
      preparedItems.push(item);
      preprocessingError = null;
      return item;
    })().catch(async error => {
      if (startedId && operationsEnabled()) {
        await sendPeer('/internal/preprocess/abort', { preprocessingId: startedId }).catch(() => {});
        await sendHelper('/internal/discard', { id: startedId }).catch(() => {});
      }
      preprocessingError = 'Preprocessing failed; retry the operation or restart both servers';
      throw error;
    }).finally(() => { preparationPromise = null; });
  }
  return preparationPromise;
}

async function ensurePreprocessing() {
  return preparedItems[0] || prepareOneItem();
}

// Only one generation task runs at a time. Accesses consume available items
// immediately while this worker fills the remaining queue in the background.
function refillPreprocessing() {
  if (refillPromise || preprocessingPaused || !operationsEnabled()) return;
  refillPromise = (async () => {
    while (!preprocessingPaused && operationsEnabled() && preparedItems.length < PREPROCESSING_CAPACITY) {
      await prepareOneItem();
      await new Promise(resolve => setImmediate(resolve));
    }
  })().catch(() => {}).finally(() => { refillPromise = null; });
}

async function takePreprocessing() {
  await ensurePreprocessing();
  return consumePreprocessing(preparedItems.shift());
}

async function discardPreparedItems() {
  const items = preparedItems.splice(0);
  for (const item of items) item.writePool?.discard();
  if (!items.length) return;
  const preprocessingIds = items.map(item => item.id);
  await sendPeer('/internal/preprocess/abort', { preprocessingIds });
  await sendHelper('/internal/discard', { id: randomUUID(), preprocessingIds });
}

async function enqueueClientOperation(res, operation) {
  if (queuedOperations >= MAX_BACKGROUND_OPERATIONS) {
    return json(res, 503, { error: 'Too many queued operations' });
  }
  queuedOperations++;
  const run = operationTail.then(operation);
  operationTail = run.catch(() => {});
  try {
    await run;
  } finally {
    queuedOperations--;
  }
}

const requestHandler = async (req, res) => {
  if (!applyBrowserCors(req, res)) return json(res, 403, { error: 'Browser origin is not allowed' });
  if (req.method === 'OPTIONS') return json(res, 204, {});
  try {
    if (req.method === 'GET' && req.url === '/api/status') {
      return json(res, 200, {
        role,
        size: SIZE,
        blockBytes: BLOCK_BYTES,
        blockBits: BLOCK_BITS,
        maxTextBytes: MAX_TEXT_BYTES,
        domainBits: DOMAIN_BITS,
        ready: true,
        secureOram: false,
        protocolValidated: PROTOCOL_VALIDATED,
        researchMode,
        operationsEnabled: operationsEnabled(),
        recovering: ENABLED && !recoveryReady && !protocolFault,
        recoveryError,
        storage: store.status(),
        restartRequired: protocolFault,
        securePeerTransport,
        protocol: 'three-party DUORAM blinded read and blind refresh; research prototype',
        blindVersion,
        preprocessing: {
          mode: preprocessingMode,
          capacity: PREPROCESSING_CAPACITY,
          tripleProtocol: 'Du-Atallah',
          ready: role === 'a' ? preparedItems.length : [...responderPreprocessing.values()].filter(entry => entry.complete).length,
          pending: role === 'a' ? Boolean(preparationPromise) : [...responderPreprocessing.values()].some(entry => !entry.complete),
          error: role === 'a' ? preprocessingError : null,
        },
      });
    }

    if (req.method === 'POST' && req.url === '/api/publish') {
      if (role !== 'a' || !operationsEnabled()) return json(res, 501, { error: 'Publishing requires enabled server A' });
      await parseBody(req);
      // Same queue as reads/writes: neither share can change during exchange.
      return await enqueueClientOperation(res, async () => {
        if (!operationsEnabled()) return json(res, 503, { error: 'Restart the servers' });
        return json(res, 200, await publishDatabase());
      });
    }

    if (req.method === 'GET' && req.url === '/api/published') {
      if (!ENABLED) return json(res, 501, { error: 'Publishing is disabled' });
      if (!publishedSnapshot) return json(res, 404, { error: 'No database has been published yet' });
      return json(res, 200, publicationResponse(publishedSnapshot));
    }

    if (req.method === 'POST' && req.url === '/api/preprocessing/mode') {
      if (role !== 'a' || !operationsEnabled()) return json(res, 501, { error: 'Mode changes require enabled server A' });
      const { mode } = await parseBody(req);
      if (!['dealer', 'ot'].includes(mode)) return json(res, 400, { error: 'Choose dealer or ot' });
      // A mode is global to all clients. Serialize with reads/writes and finish
      // outstanding preparation before discarding old-mode items on both peers.
      return enqueueClientOperation(res, async () => {
        if (!operationsEnabled()) return json(res, 503, { error: 'Restart the servers' });
        preprocessingPaused = true;
        try {
          if (refillPromise) await refillPromise;
          if (preparationPromise) await preparationPromise.catch(() => {});
          if (mode !== preprocessingMode) {
            await discardPreparedItems();
            await sendPeer('/internal/preprocess/mode', { mode });
            preprocessingMode = mode;
          }
          preprocessingError = null;
          return json(res, 200, { mode: preprocessingMode });
        } finally {
          preprocessingPaused = false;
          refillPreprocessing();
        }
      });
    }

    if (req.method === 'POST' && req.url === '/api/share') {
      if (role !== 'b' || !operationsEnabled()) return json(res, 501, { error: 'Secure operations are disabled' });
      const { sessionId, indexShareBits, valueShare = ZERO_BLOCK_HEX, resultToken } = await parseBody(req);
      if (!validSessionId(sessionId) || !validBits(indexShareBits, DOMAIN_BITS) || !isBlockHex(valueShare) ||
          typeof resultToken !== 'string' || !/^[0-9a-f]{64}$/i.test(resultToken)) {
        return json(res, 400, { error: 'Invalid client shares' });
      }
      const now = Date.now();
      for (const [key, input] of clientInputs) if (now - input.createdAt > 5 * 60_000) {
        clientInputs.delete(key);
        resultAuthorizations.delete(key);
      }
      for (const [key, authorization] of resultAuthorizations) if (now >= authorization.expiresAt) resultAuthorizations.delete(key);
      for (const [key, expiresAt] of seenSessions) if (now >= expiresAt) seenSessions.delete(key);
      for (const [key, expiresAt] of committedDatabaseUpdates) if (now >= expiresAt) committedDatabaseUpdates.delete(key);
      if (store.committed.has('live:' + sessionId)) return json(res, 409, { error: 'Persistent transaction already exists' });
      if (clientInputs.size >= 128 || clientInputs.has(sessionId) || backgroundOperations.has(sessionId) ||
          operationResults.has(sessionId) || seenSessions.has(sessionId)) {
        return json(res, 409, { error: 'Session already exists or capacity reached' });
      }
      if (seenSessions.size >= MAX_SEEN_SESSIONS || resultAuthorizations.size >= MAX_SEEN_SESSIONS) return json(res, 503, { error: 'Too many recent sessions' });
      seenSessions.set(sessionId, now + SESSION_TOMBSTONE_TTL_MS);
      clientInputs.set(sessionId, { indexShareBits, valueShare, createdAt: now });
      // This capability is sent only on the browser-to-B connection. Session
      // IDs are public to A and cannot authorize reading B's private output.
      resultAuthorizations.set(sessionId, {
        digest: createHash('sha256').update(Buffer.from(resultToken, 'hex')).digest(),
        expiresAt: now + COMPLETED_OPERATION_TTL_MS,
      });
      return json(res, 202, { accepted: true });
    }

    if (req.method === 'POST' && req.url === '/api/access') {
      if (role !== 'a' || !operationsEnabled()) return json(res, 501, { error: 'Secure operations are disabled' });
      const { sessionId, indexShareBits } = await parseBody(req);
      if (!validSessionId(sessionId) || !validBits(indexShareBits, DOMAIN_BITS)) return json(res, 400, { error: 'Invalid client shares' });
      return await enqueueClientOperation(res, async () => {
        if (!operationsEnabled()) return json(res, 501, { error: 'Secure operations are disabled' });
        const result = await runCoordinatorOperation(sessionId, 'access', indexShareBits, ZERO_BLOCK_HEX);
        json(res, 200, { sessionId, share: result.share, validityShare: result.validityShare });
      });
    }

    if (req.method === 'POST' && req.url === '/api/insert') {
      if (role !== 'a' || !operationsEnabled()) return json(res, 501, { error: 'Secure operations are disabled' });
      const { sessionId, indexShareBits, valueShare } = await parseBody(req);
      if (!validSessionId(sessionId) || !validBits(indexShareBits, DOMAIN_BITS) || !isBlockHex(valueShare)) {
        return json(res, 400, { error: 'Invalid client shares' });
      }
      return await enqueueClientOperation(res, async () => {
        if (!operationsEnabled()) return json(res, 501, { error: 'Secure operations are disabled' });
        const result = await runCoordinatorOperation(sessionId, 'insert', indexShareBits, valueShare);
        json(res, 200, { sessionId, ok: true, validityShare: result.validityShare, acceptedShare: result.acceptedShare });
      });
    }

    if (req.method === 'GET' && role === 'b' && req.url.startsWith('/api/result/')) {
      if (!operationsEnabled()) return json(res, 501, { error: 'Secure operations are disabled' });
      const sessionId = req.url.slice('/api/result/'.length);
      if (!validSessionId(sessionId)) return json(res, 400, { error: 'Invalid session id' });
      const resultToken = req.headers['x-duoram-result-token'];
      const authorization = resultAuthorizations.get(sessionId);
      if (!authorization || Date.now() >= authorization.expiresAt || typeof resultToken !== 'string' ||
          !/^[0-9a-f]{64}$/i.test(resultToken) || !timingSafeEqual(authorization.digest,
            createHash('sha256').update(Buffer.from(resultToken, 'hex')).digest())) {
        return json(res, 403, { error: 'Result authorization required' });
      }
      if (operationResults.has(sessionId)) {
        const result = operationResults.get(sessionId);
        operationResults.delete(sessionId);
        resultAuthorizations.delete(sessionId);
        return json(res, 200, result);
      }
      if (backgroundOperations.has(sessionId)) return json(res, 202, { pending: true });
      return json(res, 404, { error: 'Result not found' });
    }

    if (req.method === 'POST' && req.url.startsWith('/internal/')) {
      if (!isPeerRequest(req)) return json(res, 404, { error: 'Not found' });
      const storageRoute = ['/internal/storage/status','/internal/storage/initialize','/internal/storage/resolve','/internal/storage/ready'].includes(req.url);
      if (!ENABLED || protocolFault || (!recoveryReady && !storageRoute)) return json(res, 501, { error: 'Recovery or secure-operation gate is closed', restartRequired: protocolFault });
      requirePeerInstance(req.headers['x-duoram-peer-instance']);
      const body = await parseBody(req);

      if (role === 'b' && storageRoute) {
        if (body.protocolVersion !== PROTOCOL_WIRE_VERSION || body.databaseSize !== SIZE || body.blockBits !== BLOCK_BITS) return json(res, 409, { error: 'Storage configuration mismatch' });
        if (req.url === '/internal/storage/status') return json(res, 200, store.status());
        if (recoveryReady) return json(res, 409, { error: 'Restart all parties before recovery' });
        if (req.url === '/internal/storage/initialize') {
          store.initialize(body.databaseId); restoreLocalState(); return json(res, 200, store.status());
        }
        if (body.databaseId !== store.live?.metadata.databaseId) return json(res, 409, { error: 'Storage database identity mismatch' });
        if (req.url === '/internal/storage/resolve') {
          store.resolve(body.kind, body.transactionId, body.outcome); restoreLocalState(); return json(res, 200, store.status());
        }
        if (store.pending.size || body.version !== blindVersion || body.transactionId !== store.live.metadata.transactionId) return json(res, 409, { error: 'Recovery is incomplete' });
        const helper = await sendHelper('/internal/storage/ready', storageConfiguration({ ...body, id: randomUUID() }));
        if (!helper.ready) throw new Error('Helper is not ready');
        recoveryReady = true;
        return json(res, 200, { ...store.status(), helperInstance: helper.dealerInstance });
      }

      if (role === 'b' && req.url === '/internal/publish/commit') {
        try { store.resolve('published', body.publicationId, 'commit'); }
        catch (error) { closeRuntimeGate(error); throw error; }
        publishedSnapshot = store.publication();
        return json(res, 200, { committed: true });
      }

      if (role === 'b' && req.url === '/internal/publish/exchange') {
        if (body.protocolVersion !== PROTOCOL_WIRE_VERSION || body.databaseSize !== SIZE || body.blockBits !== BLOCK_BITS ||
            body.version !== blindVersion || body.databaseId !== store.live.metadata.databaseId || !validSessionId(body.publicationId) ||
            typeof body.createdAt !== 'string' || !Number.isFinite(Date.parse(body.createdAt)) || stagedDatabaseShares.size !== 0) {
          return json(res, 409, { error: 'Publication state or configuration mismatch' });
        }
        const ownShare = Buffer.from(databaseShare);
        const snapshot = reconstructPublication({ publicationId: body.publicationId, createdAt: body.createdAt, version: body.version },
          ownShare, decodeDatabaseShare(body.databaseShare));
        store.prepare('published', body.publicationId, [snapshot.data], { createdAt: body.createdAt });
        return json(res, 200, { publicationId: snapshot.publicationId, version: snapshot.version,
          databaseSize: SIZE, blockBits: BLOCK_BITS, digest: snapshot.digest, databaseShare: ownShare.toString('hex') });
      }

      if (role === 'b' && req.url === '/internal/peer/check') {
        if (body.protocolVersion !== PROTOCOL_WIRE_VERSION || body.databaseSize !== SIZE || body.blockBits !== BLOCK_BITS || body.domainBits !== DOMAIN_BITS || body.databaseId !== store.live?.metadata.databaseId) {
          return json(res, 400, { error: 'Peer protocol configuration mismatch' });
        }
        return json(res, 200, { role, protocolVersion: PROTOCOL_WIRE_VERSION });
      }

      if (role === 'b' && req.url === '/internal/mpc/setup/start') {
        return json(res, 200, await setupInThread('responder/start', body));
      }
      if (role === 'b' && req.url === '/internal/mpc/setup/respond') {
        return json(res, 200, await setupInThread('responder/respond', body));
      }
      if (role === 'b' && req.url === '/internal/mpc/setup/finish') {
        responderOtContexts = await setupInThread('responder/finish', body);
        await stopSetupThread();
        return json(res, 200, { ok: true });
      }
      if (role === 'b' && req.url === '/internal/mpc/and') {
        return json(res, 200, await answerInitiatorRound(body.sessionId, body.roundId, body.request));
      }
      if (role === 'b' && req.url === '/internal/mpc/and/finish') {
        completeResponderRound(body.sessionId, body.roundId, body.finalReply);
        return json(res, 200, { ok: true });
      }
      if (role === 'b' && req.url === '/internal/mpc/triples/open') {
        if (!validSessionId(body.sessionId) || !Number.isInteger(body.roundId) || body.roundId < 0 ||
            body.roundId >= DOMAIN_BITS || !validBits(body.dShare, 128) || !validBits(body.eShare, 128)) {
          return json(res, 400, { error: 'Invalid masked triple opening' });
        }
        return json(res, 200, await exchangeRead(body.sessionId, `triple:${body.roundId}`,
          { dShare: body.dShare, eShare: body.eShare }));
      }
      if (role === 'b' && req.url === '/internal/mpc/dpf/control') {
        return json(res, 200, await exchangeDpfControl(body.sessionId, body.level, body.left, body.right, body.wordShare));
      }
      if (role === 'b' && req.url === '/internal/preprocess/start') {
        const id = body.preprocessingId;
        const now = Date.now();
        for (const [key, expires] of seenPreprocessing) if (expires <= now) seenPreprocessing.delete(key);
        if (!['dealer', 'ot'].includes(body.mode) || !validSessionId(id) || (body.mode === 'ot' && !responderOtContexts) || responderPreprocessing.size >= PREPROCESSING_CAPACITY + 1 ||
            responderPreprocessing.has(id) || seenPreprocessing.has(id) || seenPreprocessing.size >= MAX_SEEN_SESSIONS) {
          return json(res, 409, { error: 'Preprocessing unavailable or identifier already used' });
        }
        seenPreprocessing.set(id, now + SESSION_TOMBSTONE_TTL_MS);
        preprocessingMode = body.mode;
        const item = beginPreprocessing(id, 1, DOMAIN_BITS, responderOtContexts, body.mode);
        const entry = { item, complete: false };
        entry.timer = setTimeout(() => { responderPreprocessing.delete(id); }, SESSION_TOMBSTONE_TTL_MS);
        entry.timer.unref?.();
        responderPreprocessing.set(id, entry);
        entry.task = generatePreprocessedDpf(item, responderOtContexts, sendPeer, sendHelper, SIZE).catch(error => {
          entry.error = error;
        });
        return json(res, 200, { started: true });
      }
      if (role === 'b' && req.url === '/internal/preprocess/wait') {
        const entry = responderPreprocessing.get(body.preprocessingId);
        if (!entry) return json(res, 409, { error: 'Unknown preprocessing item' });
        await entry.task;
        if (entry.error || !entry.item.helperInstance) throw new Error('Preprocessing failed');
        entry.complete = true;
        // A completed, bounded pool item may wait indefinitely for a client.
        clearTimeout(entry.timer);
        return json(res, 200, { ready: true, mode: entry.item.mode, helperInstance: entry.item.helperInstance });
      }
      if (role === 'b' && req.url === '/internal/preprocess/mode') {
        if (!['dealer', 'ot'].includes(body.mode) || responderPreprocessing.size !== 0) {
          return json(res, 409, { error: 'Discard existing preprocessing before switching mode' });
        }
        preprocessingMode = body.mode;
        return json(res, 200, { mode: preprocessingMode });
      }
      if (role === 'b' && req.url === '/internal/preprocess/abort') {
        const ids = body.preprocessingIds || [body.preprocessingId];
        if (!Array.isArray(ids) || ids.length > PREPROCESSING_CAPACITY || !ids.every(validSessionId)) return json(res, 400, { error: 'Invalid preprocessing identifiers' });
        for (const id of ids) {
          const entry = responderPreprocessing.get(id);
          if (entry) { clearTimeout(entry.timer); entry.item.writePool?.discard(); }
          responderPreprocessing.delete(id);
        }
        return json(res, 200, { discarded: true });
      }
      if (role === 'b' && req.url === '/internal/read/exchange') {
        return json(res, 200, await exchangeRead(body.sessionId, body.phase, body.contribution));
      }
      if (role === 'b' && req.url === '/internal/op/run') {
        if (!ENABLED || !validSessionId(body.sessionId) || !['access', 'insert'].includes(body.operation)) return json(res, 400, { error: 'Invalid operation request' });
        if (body.protocolVersion !== PROTOCOL_WIRE_VERSION || body.databaseSize !== SIZE || body.blockBits !== BLOCK_BITS || body.domainBits !== DOMAIN_BITS || body.databaseId !== store.live?.metadata.databaseId) {
          clientInputs.delete(body.sessionId);
          return json(res, 400, { error: 'Peer protocol configuration mismatch' });
        }
        if (backgroundOperations.size >= MAX_BACKGROUND_OPERATIONS) return json(res, 503, { error: 'Too many active operations' });
        const input = clientInputs.get(body.sessionId);
        const preprocessingEntry = responderPreprocessing.get(body.preprocessingId);
        if (!input || Date.now() - input.createdAt > 5 * 60_000 || backgroundOperations.has(body.sessionId)) {
          clientInputs.delete(body.sessionId);
          return json(res, 409, { error: 'Operation inputs are unavailable' });
        }
        if (!preprocessingEntry?.complete) return json(res, 409, { error: 'Fresh completed preprocessing is unavailable' });
        const preprocessing = consumePreprocessing(preprocessingEntry.item);
        responderPreprocessing.delete(body.preprocessingId);
        clearTimeout(preprocessingEntry.timer);
        clientInputs.delete(body.sessionId);
        const task = runPartyOperation(body.sessionId, body.operation, input.indexShareBits, input.valueShare, preprocessing)
          .then(result => {
            if (body.operation === 'insert') {
              stageLocalState(body.sessionId, result);
              if (stagedDatabaseShares.size >= MAX_BACKGROUND_OPERATIONS) throw new Error('Too many staged database updates');
              const staged = {
                result: { ok: true, validityShare: result.validityShare, acceptedShare: result.acceptedShare },
                cleanupTimer: null,
              };
              staged.cleanupTimer = setTimeout(() => {
                if (stagedDatabaseShares.get(body.sessionId) === staged) stagedDatabaseShares.delete(body.sessionId);
              }, COMPLETED_OPERATION_TTL_MS);
              staged.cleanupTimer.unref?.();
              stagedDatabaseShares.set(body.sessionId, staged);
            } else {
              rememberResult(body.sessionId, { share: result.share, validityShare: result.validityShare });
            }
            return { complete: true };
          })
          .catch(error => {
            closeRuntimeGate(error);
            console.error(`MPC operation ${body.sessionId} failed:`, error.message);
            rememberResult(body.sessionId, { error: 'Secure operation failed' });
            return { error: 'Secure operation failed' };
          });
        const operationEntry = { task, cleanupTimer: null };
        backgroundOperations.set(body.sessionId, operationEntry);
        task.then(() => {
          operationEntry.cleanupTimer = setTimeout(() => {
            if (backgroundOperations.get(body.sessionId) === operationEntry) backgroundOperations.delete(body.sessionId);
          }, COMPLETED_OPERATION_TTL_MS);
          operationEntry.cleanupTimer.unref?.();
        });
        return json(res, 202, { started: true });
      }
      if (role === 'b' && req.url === '/internal/op/wait') {
        const operationEntry = backgroundOperations.get(body.sessionId);
        if (!operationEntry) return json(res, 409, { error: 'Operation is not running' });
        const result = await operationEntry.task;
        backgroundOperations.delete(body.sessionId);
        if (operationEntry.cleanupTimer) clearTimeout(operationEntry.cleanupTimer);
        if (result?.error) throw new Error(result.error);
        return json(res, 200, { complete: true });
      }
      if (role === 'b' && req.url === '/internal/op/commit') {
        if (!validSessionId(body.sessionId)) return json(res, 400, { error: 'Invalid session id' });
        const now = Date.now();
        for (const [key, expiresAt] of committedDatabaseUpdates) if (now >= expiresAt) committedDatabaseUpdates.delete(key);
        if (store.committed.has('live:' + body.sessionId) || committedDatabaseUpdates.has(body.sessionId)) return json(res, 200, { committed: true });
        const staged = stagedDatabaseShares.get(body.sessionId);
        if (!staged) return json(res, 409, { error: 'No staged database update' });
        try { commitLocalState(body.sessionId); } catch (error) { closeRuntimeGate(error); throw error; }
        clearTimeout(staged.cleanupTimer);
        stagedDatabaseShares.delete(body.sessionId);
        committedDatabaseUpdates.set(body.sessionId, now + COMPLETED_OPERATION_TTL_MS);
        rememberResult(body.sessionId, staged.result);
        return json(res, 200, { committed: true });
      }
      return json(res, 404, { error: 'Not found' });
    }

    return json(res, 404, { error: 'Not found' });
  } catch (error) {
    console.error(`Server ${role} request ${req.method} ${req.url} failed: ${error.message}`);
    if (!res.headersSent) json(res, 503, { error: error.message || 'Operation failed', restartRequired: protocolFault });
  }
};

function storageConfiguration(extra = {}) {
  return { protocolVersion: PROTOCOL_WIRE_VERSION, databaseSize: SIZE, blockBits: BLOCK_BITS, ...extra };
}

async function recoverStorage() {
  const peerStatus = () => sendPeer('/internal/storage/status', storageConfiguration());
  const helperStatus = () => sendHelper('/internal/storage/status', storageConfiguration({ id: randomUUID() }));
  let b = await peerStatus(), h = await helperStatus();
  let a = store.status();
  if (!a.initialized) {
    if (b.initialized || h.initialized) throw new Error('A state is missing while another party has data; restore matching backups');
    store.initialize(randomUUID()); restoreLocalState(); a = store.status();
  }
  const databaseId = a.databaseId;
  for (const state of [b, h]) {
    if (state.initialized && state.databaseId !== databaseId) throw new Error('Persistent database identities disagree');
    if (!state.initialized && (a.version !== 0 || a.transactionId !== databaseId || a.pending.length)) throw new Error('A participant state is missing; restore matching backups');
  }
  if (!b.initialized) b = await sendPeer('/internal/storage/initialize', storageConfiguration({ databaseId }));
  if (!h.initialized) h = await sendHelper('/internal/storage/initialize', storageConfiguration({ id: randomUUID(), databaseId }));
  const pending = new Map();
  for (const state of [store.status(), b, h]) for (const tx of state.pending) {
    const key = tx.kind + ':' + tx.id;
    if ([...pending.values()].some(other => other.kind === tx.kind && other.id !== tx.id)) throw new Error('Parties have different pending transactions');
    pending.set(key, tx);
  }
  for (const tx of pending.values()) {
    let outcome = store.decisions.get(tx.kind + ':' + tx.id);
    if (!outcome) { store.decide(tx.kind, tx.id, 'abort'); outcome = 'abort'; }
    const body = storageConfiguration({ databaseId, kind: tx.kind, transactionId: tx.id, outcome });
    await sendPeer('/internal/storage/resolve', body);
    if (tx.kind === 'live') await sendHelper('/internal/storage/resolve', { ...body, id: randomUUID() });
    store.resolve(tx.kind, tx.id, outcome); restoreLocalState();
  }
  a = store.status(); b = await peerStatus(); h = await helperStatus();
  for (const state of [b, h]) {
    if (!state.initialized || state.databaseId !== a.databaseId || state.version !== a.version ||
        state.transactionId !== a.transactionId || state.pending.length) throw new Error('Persistent participant versions disagree');
  }
  if (JSON.stringify(a.publication) !== JSON.stringify(b.publication)) throw new Error('Persisted publications disagree');
  const ready = storageConfiguration({ databaseId, version: a.version, transactionId: a.transactionId });
  const helper = await sendHelper('/internal/storage/ready', { ...ready, id: randomUUID() });
  const peer = await sendPeer('/internal/storage/ready', ready);
  const finalHelper = await helperStatus();
  if (!finalHelper.ready || peer.helperInstance !== helper.dealerInstance) throw new Error('Helper recovery readiness mismatch');
  recoveryReady = true; recoveryError = null;
}

const server = tlsOptions ? https.createServer(tlsOptions, requestHandler) : http.createServer(requestHandler);

server.listen(ownPort, listenHost, () => {
  const scheme = tlsOptions ? 'https' : 'http';
  console.log(`Server ${role.toUpperCase()} listening on ${scheme}://${listenHost}:${ownPort}; secure operations ${ENABLED ? 'enabled by explicit gate' : 'disabled'}`);
  if (role === 'a' && ENABLED) {
    // Allow B to bind, prepare the first item, then fill the ready queue.
    void (async () => {
      for (let attempt = 0; attempt < 40 && !protocolFault; attempt++) {
        try { await recoverStorage(); await ensurePreprocessing(); refillPreprocessing(); return; }
        catch (error) {
          recoveryError = error.message;
          if (!error.message.includes('ECONNREFUSED')) { closeRuntimeGate(error); return; }
          if (attempt < 39) await new Promise(resolve => setTimeout(resolve, 250));
        }
      }
      if (!recoveryReady && !protocolFault) closeRuntimeGate(new Error(recoveryError || 'Recovery startup timed out'));
    })();
  }
});





