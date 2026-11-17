import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';
import { BLOCK_BITS, DEFAULT_DB_SIZE, PREPROCESSING_CAPACITY, SLOT_BIT_OPTIONS, DATABASE_BIT_EXPONENTS, createBlockFormat, blockToHex } from '../shared/block-format.js';

const A = import.meta.env.VITE_DUORAM_SERVER_A || 'http://127.0.0.1:4101';
const B = import.meta.env.VITE_DUORAM_SERVER_B || 'http://127.0.0.1:4102';
const CONTROL = import.meta.env.VITE_DUORAM_CONTROL_URL;
const CONTROL_TOKEN = import.meta.env.VITE_DUORAM_CONTROL_TOKEN;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

function endpointTransportError(endpoint) {
  try {
    const url = new URL(endpoint);
    if (url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) return null;
    return 'Remote server endpoints must use HTTPS.';
  } catch {
    return 'Server endpoint URL is invalid.';
  }
}

async function request(url, method = 'GET', payload, resultToken) {
  const response = await fetch(url, {
    method,
    headers: {
      ...(payload ? { 'content-type': 'application/json' } : {}),
      ...(resultToken ? { 'x-duoram-result-token': resultToken } : {}),
    },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const data = await response.json();
  if (response.status === 202) return { pending: true };
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  if (data.error) throw new Error(data.error);
  return data;
}

function xorShareBits(index, width) {
  const random = crypto.getRandomValues(new Uint8Array(width));
  const share0 = Array.from(random, byte => byte & 1);
  const share1 = share0.map((bit, position) => bit ^ ((index >>> position) & 1));
  return [share0, share1];
}

function shareBlock(block) {
  const a = crypto.getRandomValues(new Uint8Array(block.length));
  return [blockToHex(a), blockToHex(block.map((byte, i) => byte ^ a[i]))];
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function requestConfiguration(method = 'GET', payload) {
  if (!CONTROL || !CONTROL_TOKEN || endpointTransportError(CONTROL)) throw new Error('Start npm run demo to enable size controls');
  const response = await fetch(`${CONTROL}/api/demo/config`, {
    method,
    headers: { 'content-type': 'application/json', 'x-duoram-control-token': CONTROL_TOKEN },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Configuration request failed');
  return data;
}

function App() {
  const [index, setIndex] = useState('0');
  const [value, setValue] = useState('');
  const [databaseSize, setDatabaseSize] = useState(DEFAULT_DB_SIZE);
  const [domainBits, setDomainBits] = useState(Math.log2(DEFAULT_DB_SIZE));
  const [enabled, setEnabled] = useState(false);
  const [status, setStatus] = useState('Checking servers…');
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [preprocessingMode, setPreprocessingMode] = useState('dealer');
  const [canSwitch, setCanSwitch] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [databaseOverview, setDatabaseOverview] = useState(null);
  const [preprocessingQueue, setPreprocessingQueue] = useState(null);
  const [slotBits, setSlotBits] = useState(BLOCK_BITS);
  const [draftDatabaseExponent, setDraftDatabaseExponent] = useState(20);
  const [draftSlotBits, setDraftSlotBits] = useState(BLOCK_BITS);
  const [controlAvailable, setControlAvailable] = useState(false);
  const [configurationError, setConfigurationError] = useState(null);
  const [resetting, setResetting] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [publication, setPublication] = useState(null);
  const [publicationSource, setPublicationSource] = useState(null);
  const [publishError, setPublishError] = useState(null);
  const resettingRef = useRef(false), statusGeneration = useRef(0);
  const { blockBytes, maxTextBytes, encodeTextBlock, decodeTextBlock, blockFromHex } = createBlockFormat(slotBits);

  useEffect(() => {
    let active = true;
    if (CONTROL) requestConfiguration().then(config => {
      if (!active) return;
      setControlAvailable(true);
      setDraftDatabaseExponent(Math.log2(config.databaseBits));
      setDraftSlotBits(config.slotBits);
    }).catch(error => { if (active) setConfigurationError(error.message); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    setIndex('0'); setValue(''); setResult(null);
    setPublication(null); setPublishError(null);
  }, [slotBits, databaseSize]);

  useEffect(() => {
    const transportError = endpointTransportError(A) || endpointTransportError(B);
    if (transportError) {
      setEnabled(false);
      setStatus(transportError);
      return;
    }
    let active = true;
    let timer;
    function refresh() {
      if (resettingRef.current) { timer = setTimeout(refresh, 2000); return; }
      const generation = statusGeneration.current;
      Promise.all([request(`${A}/api/status`), request(`${B}/api/status`)])
      .then(([a, b]) => {
        if (!active || generation !== statusGeneration.current) return;
        const paired = a.role === 'a' && b.role === 'b' && a.size === b.size && a.domainBits === b.domainBits && SLOT_BIT_OPTIONS.includes(a.blockBits) && a.blockBits === b.blockBits && a.blockBytes === a.blockBits / 8 && b.blockBytes === a.blockBytes;
        const ready = paired && a.operationsEnabled && b.operationsEnabled;
        setDatabaseSize(a.size);
        setDomainBits(a.domainBits);
        if (paired) setSlotBits(a.blockBits);
        if (ready) setPublicationSource(a.storage?.databaseId || null);
        setDatabaseOverview(paired ? { slots: a.size, slotBits: a.blockBits, totalBits: a.size * a.blockBits } : null);
        setPreprocessingQueue(paired ? {
          ready: Math.min(a.preprocessing?.ready || 0, b.preprocessing?.ready || 0),
          capacity: Math.min(a.preprocessing?.capacity || PREPROCESSING_CAPACITY, b.preprocessing?.capacity || PREPROCESSING_CAPACITY),
          pending: Boolean(a.preprocessing?.pending || b.preprocessing?.pending),
        } : null);
        setPreprocessingMode(a.preprocessing?.mode || 'dealer');
        setCanSwitch(ready);
        setEnabled(ready && a.preprocessing?.ready > 0);
        setStatus(!paired ? 'Configure one server A endpoint and one server B endpoint with matching database sizes' :
          ready ? (a.preprocessing?.error || `Both servers ready · ${a.size.toLocaleString()} blocks of ${a.blockBits} bits · ${a.preprocessing?.ready ? 'Next access prepared' : 'Preparing next access'}`) :
            a.restartRequired || b.restartRequired ? (a.recoveryError || 'Restart both database servers and the helper together') :
            a.recovering || b.recovering ? 'Recovering persistent database state...' : 'Protocol validation gate is closed');
      })
      .catch(() => { if (active && generation === statusGeneration.current) { setEnabled(false); setCanSwitch(false); setDatabaseOverview(null); setPreprocessingQueue(null); setStatus('Start both backend servers to connect'); } })
      .finally(() => { if (active) timer = setTimeout(refresh, 2000); });
    }
    refresh();
    return () => { active = false; clearTimeout(timer); };
  }, []);

  async function applyConfiguration() {
    setResetting(true); resettingRef.current = true; statusGeneration.current++;
    setEnabled(false); setCanSwitch(false); setDatabaseOverview(null); setPreprocessingQueue(null);
    setResult(null); setConfigurationError(null); setStatus('Restarting all three parties...');
    setPublication(null); setPublishError(null);
    try {
      const config = await requestConfiguration('POST', {
        databaseBits: 2 ** draftDatabaseExponent, slotBits: draftSlotBits, preprocessingMode,
      });
      setDatabaseSize(config.slots); setDomainBits(Math.log2(config.slots)); setSlotBits(config.slotBits);
      setIndex('0'); setValue(''); setStatus('Database reset. Preparing fresh random DPFs...');
    } catch (error) {
      setConfigurationError(error.message);
      setStatus('Configuration change failed; checking server status...');
    } finally {
      resettingRef.current = false; setResetting(false);
    }
  }

  function decodePublication(snapshot) {
    const format = createBlockFormat(snapshot.blockBits);
    if (!Number.isInteger(snapshot.size) || snapshot.size < 2 || snapshot.size > 16384 ||
        snapshot.encoding !== 'hex' || typeof snapshot.database !== 'string' ||
        snapshot.database.length !== snapshot.size * format.blockBytes * 2 || !/^[0-9a-f]+$/.test(snapshot.database)) {
      throw new Error('Invalid published database response');
    }
    const posts = Array.from({ length: snapshot.size }, (_, index) => {
      const start = index * format.blockBytes * 2;
      try {
        const block = format.blockFromHex(snapshot.database.slice(start, start + format.blockBytes * 2));
        return { index, ...format.decodeTextBlock(block) };
      } catch {
        return { index, error: 'Cannot decode this slot' };
      }
    });
    return { publicationId: snapshot.publicationId, size: snapshot.size, version: snapshot.version,
      posts, postCount: posts.filter(post => post.occupied).length };
  }

  useEffect(() => {
    if (!publicationSource) return;
    let active = true;
    setPublication(null); setPublishError(null);
    fetch(A + '/api/published').then(async response => {
      if (response.status === 404) return null;
      const snapshot = await response.json();
      if (!response.ok) throw new Error(snapshot.error || 'Cannot load saved publication');
      return decodePublication(snapshot);
    }).then(saved => { if (active && saved) setPublication(current => current || saved); })
      .catch(error => { if (active) setPublishError(error.message); });
    return () => { active = false; };
  }, [publicationSource]);

  async function publish() {
    setPublishing(true); setPublishError(null);
    try {
      const snapshot = await request(`${A}/api/publish`, 'POST', {});
      setPublication(decodePublication(snapshot));
    } catch (error) {
      setPublishError(error.message);
    } finally { setPublishing(false); }
  }

  async function switchPreprocessing() {
    setSwitching(true);
    setEnabled(false);
    setResult(null);
    setPreprocessingQueue(null);
    try {
      const next = preprocessingMode === 'dealer' ? 'ot' : 'dealer';
      const response = await request(`${A}/api/preprocessing/mode`, 'POST', { mode: next });
      setPreprocessingMode(response.mode);
    } catch (error) {
      setResult({ error: error.message });
    } finally {
      setSwitching(false);
    }
  }

  async function readServerShare(sessionId, resultToken) {
    const until = Date.now() + 120_000;
    while (Date.now() < until) {
      const response = await request(`${B}/api/result/${sessionId}`, 'GET', undefined, resultToken);
      if (!response.pending) return response;
      await pause(250);
    }
    throw new Error('Timed out waiting for the second server result');
  }

  async function run(operation) {
    setResult(null);
    const requestedIndex = Number(index);
    const requestedValue = value;
    if (!Number.isInteger(requestedIndex) || requestedIndex < 0 || requestedIndex >= databaseSize) {
      setResult({ error: `Enter an index from 0 to ${databaseSize - 1}.` });
      return;
    }
    let encoded;
    if (operation === 'insert') {
      try { encoded = encodeTextBlock(requestedValue); }
      catch (error) { setResult({ error: error.message }); return; }
    }

    setBusy(true);
    try {
      const sessionId = crypto.randomUUID();
      const resultToken = Array.from(crypto.getRandomValues(new Uint8Array(32)),
        byte => byte.toString(16).padStart(2, '0')).join('');
      const [indexShareA, indexShareB] = xorShareBits(requestedIndex, domainBits);
      const [valueShareA, valueShareB] = shareBlock(encoded || new Uint8Array(blockBytes));
      await request(`${B}/api/share`, 'POST', { sessionId, indexShareBits: indexShareB, valueShare: valueShareB, resultToken });
      const data = await request(`${A}/api/${operation}`, 'POST', {
        sessionId,
        indexShareBits: indexShareA,
        ...(operation === 'insert' ? { valueShare: valueShareA } : {}),
      });
      if (operation === 'access') {
        const secondShare = await readServerShare(sessionId, resultToken);
        if ((data.validityShare ^ secondShare.validityShare) !== 1) {
          throw new Error('The shared index is outside the database.');
        }
        const first = blockFromHex(data.share), second = blockFromHex(secondShare.share);
        const decoded = decodeTextBlock(first.map((byte, i) => byte ^ second[i]));
        setResult({ operation: 'Read', index: requestedIndex, value: decoded.text, empty: !decoded.occupied });
      } else {
        const secondShare = await readServerShare(sessionId, resultToken);
        if ((data.validityShare ^ secondShare.validityShare) !== 1) {
          throw new Error('The shared index is outside the database.');
        }
        if ((data.acceptedShare ^ secondShare.acceptedShare) !== 1) {
          throw new Error('This slot is already occupied. Its original text was preserved.');
        }
        setResult({ operation: 'Write', index: requestedIndex, value: requestedValue, empty: false });
        setValue('');
      }
    } catch (error) {
      setResult({ error: error.message });
    } finally {
      setBusy(false);
    }
  }

  return <main className="shell">
    <header><div className="eyebrow">DUORAM · THREE PARTY BLINDED READS</div><h1>Oblivious text store</h1><p className="intro">Read or post ASCII text at a private index. Each slot accepts one post; its contents cannot be replaced.</p></header>
    <section className="card">
      <div className="status"><span className={enabled ? 'dot online' : 'dot'} />{status}</div>
      <dl className="database-overview" aria-label="Database size and prepared DPF queue">
        <div>
          <dt>Database size</dt>
          <dd>{databaseOverview ? `${databaseOverview.totalBits.toLocaleString()} bits` : '--'}</dd>
          <small>Logical XOR-shared database</small>
        </div>
        <div>
          <dt>Number of slots</dt>
          <dd>{databaseOverview ? databaseOverview.slots.toLocaleString() : '--'}</dd>
          <small>One post per slot</small>
        </div>
        <div>
          <dt>Slot size</dt>
          <dd>{databaseOverview ? `${databaseOverview.slotBits.toLocaleString()} bits` : '--'}</dd>
          <small>Includes text and metadata</small>
        </div>
        <div>
          <dt>Prepared DPF queue</dt>
          <dd aria-live="polite">{preprocessingQueue ? `${preprocessingQueue.ready} / ${preprocessingQueue.capacity} ready sets` : '--'}</dd>
          <small>{preprocessingQueue ? `${preprocessingQueue.ready * 3} random DPFs${preprocessingQueue.pending ? ' / preparing next set' : ''}` : 'Waiting for server status'}</small>
        </div>
      </dl>
      <p className="queue-note">One prepared set serves one access and contains 3 random DPFs. Counts update with server status.</p>
      <div className="configuration-panel">
        <h2>Database configuration</h2>
        <div className="configuration-fields">
          <label>Database size (bits)
            <select value={draftDatabaseExponent} disabled={!controlAvailable || busy || switching || resetting || publishing} onChange={event => setDraftDatabaseExponent(Number(event.target.value))}>
              {DATABASE_BIT_EXPONENTS.map(exponent => <option key={exponent} value={exponent}>2^{exponent} = {(2 ** exponent).toLocaleString()} bits</option>)}
            </select>
          </label>
          <label>Slot size (bits)
            <select value={draftSlotBits} disabled={!controlAvailable || busy || switching || resetting || publishing} onChange={event => setDraftSlotBits(Number(event.target.value))}>
              {SLOT_BIT_OPTIONS.map(bits => <option key={bits} value={bits}>{bits.toLocaleString()} bits</option>)}
            </select>
          </label>
        </div>
        <p className="configuration-preview">Selected sizes: {((2 ** draftDatabaseExponent) / draftSlotBits).toLocaleString()} slots, up to {draftSlotBits / 8 - 2} ASCII characters per post.</p>
        <button className="secondary" disabled={!controlAvailable || busy || switching || resetting || publishing} onClick={applyConfiguration}>{resetting ? 'Restarting all parties...' : 'Apply sizes and restart'}</button>
        <p className="note">Applying sizes starts a new empty dataset for every client and restarts A, B and the helper. Normal restarts preserve saved posts. Slots = database bits / slot bits.</p>
        {!CONTROL && <p className="note">Start with npm run demo to enable size controls.</p>}
        {configurationError && <p className="configuration-error" role="alert">{configurationError}</p>}
      </div>
      <div className="preprocessing-mode">
        <button className="secondary" aria-pressed={preprocessingMode === 'ot'} disabled={!canSwitch || busy || switching || resetting || publishing} onClick={switchPreprocessing}>
          {switching ? 'Switching DPF preprocessing...' : `DPF preprocessing: ${preprocessingMode === 'dealer' ? 'Third-party triples' : 'OT based triples'}`}
        </button>
        <p className="note">Click to use {preprocessingMode === 'dealer' ? 'OT based triples' : 'third-party triples'} for DPF generation and the write-once check. The helper participates in blinded reads in both modes. Switching applies to all clients and preserves stored values.</p>
      </div>
      <label>Database index <span>0–{(databaseSize - 1).toLocaleString()}</span><input type="number" min="0" max={databaseSize - 1} value={index} onChange={event => setIndex(event.target.value)} /></label>
      <label>Post text <span>{value.length}/{maxTextBytes} ASCII characters</span><textarea rows="4" maxLength={maxTextBytes} value={value} onChange={event => setValue(event.target.value)} placeholder="Write a short post..." /></label>
      <div className="actions"><button disabled={!enabled || busy || switching || resetting || publishing} onClick={() => run('access')}>{busy ? 'Working…' : 'Read text'}</button><button className="secondary" disabled={!enabled || busy || switching || resetting || publishing} onClick={() => run('insert')}>Write once</button></div>
      {result && <div className={`result ${result.error ? 'error' : ''}`}>{result.error || <><strong>{result.operation} complete</strong><div className="post-result">Slot {result.index}: {result.empty ? 'empty (never written)' : <pre className="post-text">{result.value || '(empty string)'}</pre>}</div></>}</div>}
    </section>
    <section className="card publication-card" aria-labelledby="publication-title">
      <div className="publication-header">
        <h2 id="publication-title">Published posts</h2>
        <button disabled={!canSwitch || busy || switching || resetting || publishing} onClick={publish}>{publishing ? 'Publishing...' : 'Publish'}</button>
      </div>
      <p className="note">Publish shares all current posts with both servers and displays a snapshot here. Reads and writes continue on the XOR-shared database. Publish again to include later posts. The last published snapshot is saved and restored after restart.</p>
      {publishError && <p className="configuration-error" role="alert">{publishError}</p>}
      {publication ? <>
        <p className="publication-summary" aria-live="polite">{publication.postCount.toLocaleString()} posts across {publication.size.toLocaleString()} indices. Snapshot version {publication.version}.</p>
        <div className="published-scroll" tabIndex={0} role="region" aria-label="All published indices and posts">
          <table className="published-table">
            <thead><tr><th scope="col">Index</th><th scope="col">Post</th></tr></thead>
            <tbody>{publication.posts.map(post => <tr key={post.index}>
              <th scope="row">{post.index}</th>
              <td>{post.error ? <span className="configuration-error">{post.error}</span> : post.occupied ?
                (post.text.length ? <pre className="published-text">{post.text}</pre> : <span className="empty-slot">(empty string)</span>) :
                <span className="empty-slot">Empty slot</span>}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </> : <p className="publication-placeholder">Click Publish to view every index and its post.</p>}
    </section>
  </main>;
}

createRoot(document.getElementById('root')).render(<App />);
