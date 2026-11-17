import { createHash } from 'node:crypto';
import { mkdirSync, openSync, closeSync, readFileSync, writeSync, fsyncSync, ftruncateSync, existsSync, unlinkSync } from 'node:fs';
import { resolve, join } from 'node:path';

const uuid = value => typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function writeAll(fd, bytes) {
  let offset = 0;
  while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
}
function syncDirectory(directory) {
  let fd;
  try { fd = openSync(directory, 'r'); fsyncSync(fd); }
  catch (error) {
    // Windows does not expose POSIX directory fsync through Node. All data
    // files and the append-only journal are still explicitly flushed.
    if (process.platform !== 'win32' || !['EISDIR','EINVAL','EPERM','EACCES','EBADF'].includes(error.code)) throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}

export class StateStore {
  constructor({ role, size, blockBits, directory }) {
    this.role = role; this.size = size; this.blockBits = blockBits;
    this.bytes = size * blockBits / 8;
    this.directory = resolve(directory || process.env.DUORAM_DATA_DIR || join('data', role));
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.lockPath = join(this.directory, 'process.lock');
    this.acquireLock();
    this.pending = new Map(); this.decisions = new Map(); this.committed = new Set();
    this.live = null; this.published = null; this.sequence = 0; this.previous = '';
    try {
      this.journalPath = join(this.directory, 'commit-journal.log');
      const journal = existsSync(this.journalPath) ? readFileSync(this.journalPath) : Buffer.alloc(0);
      const last = journal.lastIndexOf(10) + 1;
      for (const line of journal.subarray(0, last).toString('utf8').split('\n').filter(Boolean)) {
        const { record, checksum } = JSON.parse(line);
        if (hash(JSON.stringify(record)) !== checksum || record.sequence !== this.sequence + 1 || record.previous !== this.previous) throw new Error('Corrupt persistence journal');
        this.apply(record); this.sequence = record.sequence; this.previous = checksum;
      }
      this.fd = openSync(this.journalPath, 'a+', 0o600);
      if (last !== journal.length) { ftruncateSync(this.fd, last); fsyncSync(this.fd); }
      syncDirectory(this.directory);
      if (this.liveRef) this.live = this.loadSnapshot(this.liveRef);
      if (this.publishedRef) this.published = this.loadSnapshot(this.publishedRef);
      for (const entry of this.pending.values()) this.loadSnapshot(entry.ref);
      process.once('exit', () => this.close());
    } catch (error) { this.close(); throw error; }
  }
  acquireLock() {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(this.lockPath, 'wx', 0o600);
        try { writeAll(fd, Buffer.from(JSON.stringify({ pid: process.pid }))); fsyncSync(fd); } finally { closeSync(fd); }
        this.ownsLock = true; return;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let pid;
        try { pid = JSON.parse(readFileSync(this.lockPath, 'utf8')).pid; } catch { throw new Error('Invalid persistence lock; inspect the data directory'); }
        if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Invalid persistence lock PID');
        let dead = false;
        try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') dead = true; else throw e; }
        if (!dead) throw new Error('Data directory is already locked by process ' + pid);
        unlinkSync(this.lockPath);
      }
    }
    throw new Error('Cannot acquire persistence lock');
  }
  close() {
    if (this.fd !== undefined) { closeSync(this.fd); this.fd = undefined; }
    if (this.ownsLock) { this.ownsLock = false; try { unlinkSync(this.lockPath); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  }
  apply(record) {
    if (record.type === 'initialize') this.liveRef = record.ref;
    else if (record.type === 'prepare') this.pending.set(record.kind, record);
    else if (record.type === 'decision') this.decisions.set(record.kind + ':' + record.id, record.outcome);
    else if (record.type === 'commit') {
      if (record.kind === 'live') this.liveRef = record.ref; else this.publishedRef = record.ref;
      this.pending.delete(record.kind); this.committed.add(record.kind + ':' + record.id);
    } else if (record.type === 'abort') this.pending.delete(record.kind);
    else throw new Error('Unknown persistence journal record');
  }
  append(entry) {
    const record = { ...entry, sequence: this.sequence + 1, previous: this.previous };
    const checksum = hash(JSON.stringify(record));
    writeAll(this.fd, Buffer.from(JSON.stringify({ record, checksum }) + '\n'));
    fsyncSync(this.fd);
    this.apply(record); this.sequence = record.sequence; this.previous = checksum;
  }
  writeSnapshot(kind, metadata, arrays) {
    const header = Buffer.from(JSON.stringify({ format: 1, role: this.role, kind, size: this.size, blockBits: this.blockBits, ...metadata }));
    const length = Buffer.alloc(4); length.writeUInt32BE(header.length);
    const data = Buffer.concat([length, header, ...arrays.map(array => Buffer.from(array))]);
    const filename = kind + '-' + metadata.transactionId + '.bin', path = join(this.directory, filename);
    if (existsSync(path)) {
      if (hash(readFileSync(path)) !== hash(data)) throw new Error('Persistence transaction identifier reused');
    } else {
      const fd = openSync(path, 'wx', 0o600);
      try { writeAll(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
      syncDirectory(this.directory);
    }
    return { filename, checksum: hash(data) };
  }
  loadSnapshot(ref) {
    if (!ref || !/^(live|published)-[0-9a-f-]{36}\.bin$/i.test(ref.filename)) throw new Error('Invalid snapshot reference');
    const bytes = readFileSync(join(this.directory, ref.filename));
    if (hash(bytes) !== ref.checksum || bytes.length < 4) throw new Error('Corrupt persisted snapshot');
    const headerLength = bytes.readUInt32BE(0);
    if (headerLength > 8192 || headerLength + 4 > bytes.length) throw new Error('Invalid snapshot header');
    const metadata = JSON.parse(bytes.subarray(4, 4 + headerLength).toString('utf8'));
    if (metadata.format !== 1 || metadata.role !== this.role || metadata.size !== this.size || metadata.blockBits !== this.blockBits ||
        !uuid(metadata.databaseId) || !uuid(metadata.transactionId) || !Number.isSafeInteger(metadata.version) || metadata.version < 0) throw new Error('Persisted database dimensions or identity mismatch');
    const count = metadata.kind === 'published' ? 1 : this.role === 'helper' ? 2 : 3;
    if (!['live','published'].includes(metadata.kind) || (this.role === 'helper' && metadata.kind === 'published') ||
        bytes.length !== 4 + headerLength + count * this.bytes) throw new Error('Invalid persisted array lengths');
    const arrays = Array.from({ length: count }, (_, i) => bytes.subarray(4 + headerLength + i * this.bytes, 4 + headerLength + (i + 1) * this.bytes));
    if (this.live && metadata.databaseId !== this.live.metadata.databaseId) throw new Error('Snapshot database identity mismatch');
    return { metadata, arrays };
  }
  initialize(databaseId) {
    if (!uuid(databaseId)) throw new Error('Invalid database identifier');
    if (this.live) {
      if (this.live.metadata.databaseId !== databaseId) throw new Error('Different persistent database already exists');
      return;
    }
    const arrays = Array.from({ length: this.role === 'helper' ? 2 : 3 }, () => Buffer.alloc(this.bytes));
    const ref = this.writeSnapshot('live', { databaseId, transactionId: databaseId, version: 0 }, arrays);
    this.append({ type: 'initialize', ref });
    this.live = this.loadSnapshot(ref);
  }
  prepare(kind, id, arrays, extra = {}) {
    if (!this.live || !uuid(id) || !['live','published'].includes(kind)) throw new Error('Invalid persistent preparation');
    if (this.committed.has(kind + ':' + id)) throw new Error('Transaction already committed');
    const existing = this.pending.get(kind);
    if (existing && existing.id !== id) throw new Error('Another persistent transaction is pending');
    const count = kind === 'published' ? 1 : this.role === 'helper' ? 2 : 3;
    if (arrays.length !== count || arrays.some(array => !(array instanceof Uint8Array) || array.length !== this.bytes)) throw new Error('Invalid persistent arrays');
    const metadata = { ...extra, databaseId: this.live.metadata.databaseId, transactionId: id,
      version: this.live.metadata.version + (kind === 'live' ? 1 : 0) };
    const ref = this.writeSnapshot(kind, metadata, arrays);
    if (existing) {
      if (existing.ref.checksum !== ref.checksum) throw new Error('Persistent preparation mismatch');
      return;
    }
    this.append({ type: 'prepare', kind, id, baseVersion: this.live.metadata.version, version: metadata.version, ref });
  }
  decide(kind, id, outcome) {
    if (this.role !== 'a' || !['commit','abort'].includes(outcome)) throw new Error('Only A decides persistent transactions');
    const previous = this.decisions.get(kind + ':' + id);
    if (previous) { if (previous !== outcome) throw new Error('Conflicting durable decision'); return; }
    if (outcome === 'commit' && this.pending.get(kind)?.id !== id) throw new Error('Commit without prepared state');
    this.append({ type: 'decision', kind, id, outcome });
  }
  resolve(kind, id, outcome) {
    if (this.committed.has(kind + ':' + id)) {
      if (outcome !== 'commit') throw new Error('Cannot abort a committed transaction');
      return;
    }
    const entry = this.pending.get(kind);
    if (!entry) {
      if (outcome === 'commit') throw new Error('Committed transaction has no durable prepared state');
      return;
    }
    if (entry.id !== id) throw new Error('Recovery transaction mismatch');
    if (outcome === 'abort') { this.append({ type: 'abort', kind, id }); return; }
    if (outcome !== 'commit' || entry.baseVersion !== this.live.metadata.version) throw new Error('Persistent commit version mismatch');
    const snapshot = this.loadSnapshot(entry.ref);
    this.append({ type: 'commit', kind, id, ref: entry.ref });
    if (kind === 'live') this.live = snapshot; else this.published = snapshot;
  }
  status() {
    return { role: this.role, initialized: Boolean(this.live), databaseId: this.live?.metadata.databaseId || null,
      version: this.live?.metadata.version ?? null, transactionId: this.live?.metadata.transactionId || null,
      publication: this.published ? { id: this.published.metadata.transactionId, version: this.published.metadata.version, digest: hash(this.published.arrays[0]) } : null,
      pending: [...this.pending.values()].map(({kind,id,baseVersion,version}) => ({kind,id,baseVersion,version})) };
  }
  publication() {
    if (!this.published) return null;
    const m = this.published.metadata, data = Buffer.from(this.published.arrays[0]);
    return { publicationId: m.transactionId, createdAt: m.createdAt, version: m.version, digest: hash(data), data };
  }
}
