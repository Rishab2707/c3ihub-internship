import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, existsSync, readFileSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { DEFAULT_DB_SIZE, BLOCK_BITS, PREPROCESSING_CAPACITY, SLOT_BIT_OPTIONS, DATABASE_BIT_EXPONENTS, createBlockFormat } from '../shared/block-format.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const portA = Number(process.env.DUORAM_PORT_A || 4101);
const portB = Number(process.env.DUORAM_PORT_B || 4102);
const dealerPort = Number(process.env.DUORAM_PORT_DEALER || 4103);
const controlPort = Number(process.env.DUORAM_PORT_CONTROL || 4104);
const clientPort = Number(process.env.DUORAM_PORT_CLIENT || 5173);
const ports = [portA, portB, dealerPort, controlPort, clientPort];
if (!ports.every(port => Number.isInteger(port) && port > 0 && port <= 65535) || new Set(ports).size !== ports.length) throw new Error('Choose distinct valid demo ports');
const controlToken = process.env.DUORAM_CONTROL_TOKEN || randomBytes(32).toString('hex');
if (!/^[0-9a-f]{64}$/i.test(controlToken)) throw new Error('DUORAM_CONTROL_TOKEN must be a 256-bit hex token');
const origins = new Set([`http://127.0.0.1:${clientPort}`, `http://localhost:${clientPort}`]);
const children = new Set(), expectedStops = new WeakSet();
let backendChildren = [], stopping = false, restarting = false, ready = false;
let configuration = {
  databaseBits: Number(process.env.DB_SIZE || DEFAULT_DB_SIZE) * Number(process.env.SLOT_BITS || BLOCK_BITS),
  slotBits: Number(process.env.SLOT_BITS || BLOCK_BITS),
  preprocessingMode: process.env.DUORAM_PREPROCESSING_MODE || 'dealer',
};

function validateConfiguration(input) {
  if (!DATABASE_BIT_EXPONENTS.some(exponent => 2 ** exponent === input.databaseBits)) throw new Error('Choose a database size from 2^14 to 2^20 bits');
  if (!SLOT_BIT_OPTIONS.includes(input.slotBits)) throw new Error('Choose a slot size of 256, 512, 1024 or 2048 bits');
  if (!['dealer', 'ot'].includes(input.preprocessingMode)) throw new Error('Choose dealer or ot preprocessing');
  createBlockFormat(input.slotBits);
  return { databaseBits: input.databaseBits, slotBits: input.slotBits, preprocessingMode: input.preprocessingMode };
}
configuration = validateConfiguration(configuration);
const dataRoot = resolve(process.env.DUORAM_DEMO_DATA_DIR || join(root, 'data', 'demo'));
mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
const manifestPath = join(dataRoot, 'active.json');
let generation = randomUUID();
if (existsSync(manifestPath)) {
  const saved = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (saved.format !== 1 || !/^[0-9a-f-]{36}$/i.test(saved.generation)) throw new Error('Invalid demo dataset manifest');
  const restored = validateConfiguration(saved.configuration);
  if ((process.env.DB_SIZE && Number(process.env.DB_SIZE) !== restored.databaseBits / restored.slotBits) ||
      (process.env.SLOT_BITS && Number(process.env.SLOT_BITS) !== restored.slotBits)) {
    throw new Error('Saved dimensions differ from the environment. Restart without dimension overrides and use Apply sizes and restart to create an empty dataset.');
  }
  configuration = restored; generation = saved.generation;
} else saveManifest(configuration, generation);

function saveManifest(config, id) {
  const temporary = join(dataRoot, 'active-' + randomUUID() + '.tmp');
  const fd = openSync(temporary, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify({ format: 1, generation: id, configuration: config }) + '\n'); fsyncSync(fd); }
  finally { closeSync(fd); }
  renameSync(temporary, manifestPath);
  if (process.platform !== 'win32') {
    const directoryFd = openSync(dataRoot, 'r');
    try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
  }
}

function launch(args, env) {
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: 'inherit', windowsHide: true });
  children.add(child);
  child.on('error', error => { console.error(error.message); if (!stopping && !expectedStops.has(child)) stop(1); });
  child.on('exit', code => {
    children.delete(child);
    if (!stopping && !expectedStops.has(child)) {
      console.error('A demo process exited unexpectedly; restart npm run demo.');
      stop(code || 1);
    }
  });
  return child;
}

async function stopBackends() {
  const previous = backendChildren; backendChildren = [];
  for (const child of previous) expectedStops.add(child);
  await Promise.all(previous.map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, 'close');
    child.kill();
    await closed;
  }));
}

async function waitForListener(url, child) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (stopping || child.exitCode !== null || child.signalCode !== null) throw new Error('Backend did not start');
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      await response.arrayBuffer();
      return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Backend startup timed out');
}

async function startBackends(config, dataset) {
  const dealerTokens = [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')];
  const common = {
    ...process.env,
    NODE_ENV: 'test', DUORAM_TEST_ENABLE_ORAM: '1', ENABLE_ONLINE_ORAM: '1',
    DB_SIZE: String(config.databaseBits / config.slotBits), SLOT_BITS: String(config.slotBits),
    DUORAM_PREPROCESSING_MODE: config.preprocessingMode,
    DUORAM_HOST: '127.0.0.1', DUORAM_PEER_TOKEN: randomBytes(32).toString('hex'),
    DUORAM_PORT_A: String(portA), DUORAM_PORT_B: String(portB),
    DUORAM_PORT_DEALER: String(dealerPort), DUORAM_DEALER_URL: `http://127.0.0.1:${dealerPort}`,
    DUORAM_DEALER_TOKEN_A: '', DUORAM_DEALER_TOKEN_B: '',
    DUORAM_TLS_KEY_PATH: '', DUORAM_TLS_CERT_PATH: '', DUORAM_TLS_CA_PATH: '',
    DUORAM_ALLOWED_ORIGINS: [...origins].join(','),
    // The per-browser reset capability belongs only to this supervisor/Vite.
    DUORAM_CONTROL_TOKEN: '',
  };
  const helper = launch(['server/dealer.js'], { ...common, DUORAM_DATA_DIR: join(dataRoot, dataset, 'helper'), DUORAM_DEALER_TOKEN_A: dealerTokens[0], DUORAM_DEALER_TOKEN_B: dealerTokens[1] });
  backendChildren.push(helper);
  await waitForListener(`http://127.0.0.1:${dealerPort}/`, helper);
  for (const role of ['b', 'a']) {
    const child = launch(['server/server.js', role], {
      ...common, DUORAM_DATA_DIR: join(dataRoot, dataset, role), DUORAM_PEER_URL: `http://127.0.0.1:${role === 'a' ? portB : portA}`,
      [role === 'a' ? 'DUORAM_DEALER_TOKEN_A' : 'DUORAM_DEALER_TOKEN_B']: dealerTokens[role === 'a' ? 0 : 1],
    });
    backendChildren.push(child);
    await waitForListener(`http://127.0.0.1:${role === 'a' ? portA : portB}/api/status`, child);
  }
  const deadline = Date.now() + 480_000;
  while (Date.now() < deadline) {
    const state = await (await fetch('http://127.0.0.1:' + portA + '/api/status')).json();
    if (state.restartRequired) throw new Error(state.recoveryError || 'Backend recovery failed');
    if (state.operationsEnabled) { ready = true; return; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Backend recovery timed out');
}

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}
const control = createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (!origins.has(origin)) return json(res, 403, { error: 'Demo browser origin required' });
  res.setHeader('access-control-allow-origin', origin);
  res.setHeader('vary', 'Origin');
  res.setHeader('access-control-allow-headers', 'content-type, x-duoram-control-token');
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return json(res, 204, {});
  const supplied = Buffer.from(req.headers['x-duoram-control-token'] || '');
  const expected = Buffer.from(controlToken);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return json(res, 403, { error: 'Demo control token required' });
  if (req.url !== '/api/demo/config') return json(res, 404, { error: 'Not found' });
  if (req.method === 'GET') return json(res, 200, { ...configuration, slots: configuration.databaseBits / configuration.slotBits, queueCapacity: PREPROCESSING_CAPACITY, restarting, ready });
  if (req.method !== 'POST') return json(res, 405, { error: 'Use GET or POST' });
  if (restarting || !ready) return json(res, 409, { error: 'The demo is already starting or restarting' });
  try {
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 2048) return json(res, 413, { error: 'Configuration request too large' });
    }
    const next = validateConfiguration(JSON.parse(raw));
    // Recheck after reading the body: concurrent reset requests may arrive.
    if (restarting || !ready) return json(res, 409, { error: 'The demo is already restarting' });
    restarting = true; ready = false;
    try {
      await stopBackends();
      const nextGeneration = randomUUID();
      await startBackends(next, nextGeneration);
      saveManifest(next, nextGeneration);
      configuration = next; generation = nextGeneration;
      return json(res, 200, { ...configuration, slots: next.databaseBits / next.slotBits, queueCapacity: PREPROCESSING_CAPACITY, ready: true });
    } catch (error) {
      ready = false;
      await stopBackends();
      return json(res, 503, { error: `Restart failed: ${error.message}. Restart npm run demo.` });
    } finally { restarting = false; }
  } catch (error) { return json(res, 400, { error: error.message || 'Invalid configuration' }); }
});

function stop(code) {
  if (stopping) return;
  stopping = true; ready = false; process.exitCode = code;
  control.closeAllConnections(); control.close();
  for (const child of children) {
    expectedStops.add(child);
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
  if (process.connected) process.disconnect();
}

control.on('error', error => { console.error(error.message); stop(1); });
control.listen(controlPort, '127.0.0.1', async () => {
  try {
    await startBackends(configuration, generation);
    launch(['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(clientPort), '--strictPort'], {
      ...process.env, NODE_ENV: 'development',
      VITE_DUORAM_SERVER_A: `http://127.0.0.1:${portA}`, VITE_DUORAM_SERVER_B: `http://127.0.0.1:${portB}`,
      VITE_DUORAM_CONTROL_URL: `http://127.0.0.1:${controlPort}`,
      VITE_DUORAM_CONTROL_TOKEN: controlToken,
    });
    console.log(`Open http://127.0.0.1:${clientPort}. Normal restarts restore data. Applying sizes starts a new empty dataset.`);
  } catch (error) { console.error(error.message); stop(1); }
});
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
if (process.send) {
  process.on('message', message => { if (message?.type === 'shutdown') stop(0); });
  process.on('disconnect', () => stop(0));
}
