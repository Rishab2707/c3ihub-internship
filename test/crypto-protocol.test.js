import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { beginOtSetup, answerOtSetupOffer, answerOtSetupPublicB, finishOtSetup } from '../server/crypto/ot-setup.js';
import { startAndRound, answerAndRound, finishInitiatedAndRound, finishRespondedAndRound } from '../server/crypto/secure-and-session.js';
import { generateDuoramDpfShare, evaluateDuoramDpfShare, evaluateDuoramDpfAt, evaluateDuoramDpfValues } from '../server/crypto/duoram-dpf.js';
import { BLOCK_BYTES } from '../shared/block-format.js';
import { shiftDpfEvaluation } from '../server/crypto/operation.js';
import { generateOtTriplePool, createTripleAndCallback } from '../server/crypto/multiplication-triples.js';

function setupContexts() {
  const sessionId = randomUUID();
  const a = beginOtSetup(sessionId), b = beginOtSetup(sessionId);
  const aa = answerOtSetupOffer(a.state, b.offer, sessionId), bb = answerOtSetupOffer(b.state, a.offer, sessionId);
  const aaa = answerOtSetupPublicB(aa.state, bb.publicB), bbb = answerOtSetupPublicB(bb.state, aa.publicB);
  return [finishOtSetup(aaa.state, bbb.ciphertexts), finishOtSetup(bbb.state, aaa.ciphertexts)];
}

function pairedAndCallbacks(context0, context1) {
  const counters = [0, 0], pending = new Map();
  return [0, 1].map(party => (x, y) => new Promise((resolve, reject) => {
    const round = counters[party]++;
    const item = pending.get(round) || {};
    item[party] = { x, y, resolve, reject };
    pending.set(round, item);
    if (!item[0] || !item[1]) return;
    pending.delete(round);
    try {
      const r0 = startAndRound(item[0].x, item[0].y, context0.receiverSeedPairs, context0.senderContext);
      const r1 = startAndRound(item[1].x, item[1].y, context1.receiverSeedPairs, context1.senderContext);
      // Sending both OT alternatives would reveal the input share: m0 XOR
      // m1 equals x. Only the receiver's masked extension request may cross.
      assert.deepEqual(Object.keys(r0.request), ['receiver']);
      assert.deepEqual(Object.keys(r1.request), ['receiver']);
      const response = answerAndRound(r1.state, r0.request);
      const initiated = finishInitiatedAndRound(r0.state, response);
      const shares = [initiated.share, finishRespondedAndRound(r1.state, initiated.finalReply)];
      item[0].resolve(shares[0]); item[1].resolve(shares[1]);
    } catch (error) { item[0].reject(error); item[1].reject(error); }
  }));
}

function pairedControlCallbacks() {
  const counters = [0, 0], pending = new Map();
  return [0, 1].map(party => (level, left, right, wordShare) => new Promise((resolve, reject) => {
    const round = counters[party]++, item = pending.get(round) || {};
    item[party] = { level, left, right, wordShare, resolve, reject };
    pending.set(round, item);
    if (!item[0] || !item[1]) return;
    pending.delete(round);
    if (item[0].level !== item[1].level) {
      const error = new Error('DPF control exchange level mismatch');
      item[0].reject(error); item[1].reject(error); return;
    }
    item[0].resolve({ left: item[1].left, right: item[1].right, wordShare: item[1].wordShare });
    item[1].resolve({ left: item[0].left, right: item[0].right, wordShare: item[0].wordShare });
  }));
}

test('OT-backed DPF generation, evaluation, shifting and deferred updates work over 1024 leaves with 1024-bit outputs', { timeout: 600_000 }, async () => {
  const [context0, context1] = setupContexts();
  const [ot0, ot1] = pairedAndCallbacks(context0, context1);
  let otBatches = 0;
  const pools = await Promise.all([
    generateOtTriplePool(10 * 128, (a, b) => { otBatches++; return ot0(a, b); }),
    generateOtTriplePool(10 * 128, ot1),
  ]);
  const openings = new Map();
  const callbacks = [0, 1].map(party => createTripleAndCallback({ party, pool: pools[party],
    exchangeOpenings: (round, shares) => new Promise(resolve => {
      assert.deepEqual(Object.keys(shares), ['dShare', 'eShare']);
      const entry = openings.get(round) || [];
      entry[party] = { shares, resolve };
      openings.set(round, entry);
      if (entry[0] && entry[1]) {
        openings.delete(round);
        entry[0].resolve(entry[1].shares); entry[1].resolve(entry[0].shares);
      }
    }) }));
  const [and0, and1] = callbacks;
  const [exchange0, exchange1] = pairedControlCallbacks();
  const target = 1023, domainBits = 10;
  const indexShare0 = Array.from(randomBytes(domainBits), byte => byte & 1);
  const indexShare1 = indexShare0.map((share, bit) => share ^ ((target >> bit) & 1));
  const cached = [];
  const [key0, key1] = await Promise.all([
    generateDuoramDpfShare({ indexShareBits: indexShare0, domainBits, party: 0, andShares: and0, exchangeControlShares: exchange0, onEvaluation: evaluation => { cached[0] = evaluation; } }),
    generateDuoramDpfShare({ indexShareBits: indexShare1, domainBits, party: 1, andShares: and1, exchangeControlShares: exchange1, onEvaluation: evaluation => { cached[1] = evaluation; } }),
  ]);
  const vector0 = evaluateDuoramDpfShare(key0), vector1 = evaluateDuoramDpfShare(key1);
  assert.equal(otBatches, 1, 'DPF operands must consume pre-generated triples instead of fresh OTs');
  for (const pool of pools) assert.equal(pool.remaining, 0);
  await assert.rejects(and0(Array(128).fill(0), Array(128).fill(0)), /triples exhausted/);
  for (const key of [key0, key1]) {
    assert.equal(key.version, 5);
    assert.equal(key.prg, 'aes128-fixed-key-davies-meyer-v1');
    assert.throws(() => evaluateDuoramDpfAt({ ...key, version: 4 }, 0), /Malformed/);
    assert.equal(key.corrections.length, domainBits);
    assert.equal(Object.hasOwn(key, 'flagShare'), false);
    assert.ok(JSON.stringify(key).length < 2_000, 'DPF key should store logarithmic correction words, not the domain vector');
    for (const index of [0, target, 123, 2 ** domainBits - 1]) {
      const encodedKey = JSON.parse(JSON.stringify(key));
      assert.equal(evaluateDuoramDpfAt(encodedKey, index), (key.party === 0 ? vector0 : vector1)[index]);
    }
  }
  for (let i = 0; i < 2 ** domainBits; i++) assert.equal(vector0[i] ^ vector1[i], Number(i === target));
  // Check the reference's deferred value correction in this same DPF check.
  const values0 = evaluateDuoramDpfValues(key0), values1 = evaluateDuoramDpfValues(key1);
  for (const [party, evaluated] of [values0, values1].entries()) {
    assert.deepEqual(cached[party].flags, evaluated.flags);
    assert.deepEqual(cached[party].finalCorrectionShare, evaluated.finalCorrectionShare);
    assert.ok(Buffer.concat(cached[party].values).equals(Buffer.concat(evaluated.values)), 'Retained generation leaves must match independent DPF evaluation');
  }
  const shiftedTarget = 512;
  const shifted0 = shiftDpfEvaluation(values0, target ^ shiftedTarget);
  const shifted1 = shiftDpfEvaluation(values1, target ^ shiftedTarget);
  const requestedDelta = randomBytes(BLOCK_BYTES);
  const finalWord = Buffer.from(values0.finalCorrectionShare);
  for (let byte = 0; byte < BLOCK_BYTES; byte++) finalWord[byte] ^= values1.finalCorrectionShare[byte] ^ requestedDelta[byte];
  for (let index = 0; index < 2 ** domainBits; index++) {
    assert.equal(shifted0.flags[index] ^ shifted1.flags[index], Number(index === shiftedTarget));
    for (let byte = 0; byte < BLOCK_BYTES; byte++) {
      const delta = values0.values[index][byte] ^ values1.values[index][byte] ^
        (-(values0.flags[index] ^ values1.flags[index]) & finalWord[byte]);
      assert.equal(delta, index === target ? requestedDelta[byte] : 0);
      const shiftedDelta = shifted0.values[index][byte] ^ shifted1.values[index][byte] ^
        (-(shifted0.flags[index] ^ shifted1.flags[index]) & finalWord[byte]);
      assert.equal(shiftedDelta, index === shiftedTarget ? requestedDelta[byte] : 0);
    }
  }
});
