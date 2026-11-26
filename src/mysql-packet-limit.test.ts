import { test } from 'node:test';
import assert from 'node:assert/strict';
import { limitMySqlPackets } from './mysql-packet-limit.ts';

const limit = 16 * 1024 * 1024;

function packet(payloadLength: number, sequenceId = 0) {
  const p = Buffer.alloc(4 + payloadLength);
  p.writeUIntLE(payloadLength, 0, 3);
  p[3] = sequenceId;
  return p;
}

function guarded(compress = false) {
  const fed: Buffer[] = [];
  const conn = {
    config: { compress },
    packetParser: { execute: (chunk: Buffer) => { fed.push(chunk); }, hasPendingData: () => fed.length > 0 },
    stream: { destroyed: false, error: undefined as Error | undefined, destroy(e: Error) { this.destroyed = true; this.error = e; } },
  };
  limitMySqlPackets(conn);
  const feed = (...chunks: Buffer[]) => chunks.forEach(c => conn.packetParser.execute(c));
  const bytes = () => Buffer.concat(fed).length;
  return { conn, fed, feed, bytes };
}

const wireLimit = /^A MySQL packet exceeds the 16 MiB wire limit\. The SQL session was closed\.$/;

test('normal traffic passes through unchanged, including several packets per chunk and split headers', () => {
  const { conn, fed, feed } = guarded();
  const stream = Buffer.concat([packet(5, 1), packet(0, 2), packet(300, 3), packet(0xffffff - 1, 4)]);
  const chunks = [stream.subarray(0, 2), stream.subarray(2, 11), stream.subarray(11, 12), stream.subarray(12)];
  feed(...chunks);
  assert.equal(conn.stream.destroyed, false);
  assert.deepEqual(fed, chunks);
  assert.equal(conn.packetParser.hasPendingData(), true);
});

test('a packet one byte over 16 MiB closes the session before the excess reaches the parser', () => {
  const { conn, fed, feed } = guarded();
  // A physical payload tops out at 0xFFFFFF, one byte under 16 MiB, so an oversized packet always has a continuation.
  const ok = packet(3);
  const big = Buffer.alloc(4);
  big.writeUIntLE(0xffffff, 0, 3);
  feed(Buffer.concat([ok, big]));
  assert.equal(conn.stream.destroyed, false, 'a full-size first part is within the limit');
  const next = Buffer.alloc(4);
  next.writeUIntLE(2, 0, 3);
  next[3] = 1;
  feed(Buffer.alloc(0xffffff), next);
  assert.equal(conn.stream.destroyed, true);
  assert.match(conn.stream.error!.message, wireLimit);
  assert.equal(fed.at(-1)!.length, 0xffffff, 'the continuation header is withheld');
  feed(Buffer.alloc(2));
  assert.equal(fed.at(-1)!.length, 0xffffff, 'nothing is parsed after closing');
});

test('an oversized packet built from 0xFFFFFF continuations is refused at the header that crosses the limit', () => {
  const { conn, fed, feed } = guarded();
  const first = packet(0xffffff, 0);
  const second = packet(0xffffff, 1);
  // Each physical payload is below 16 MiB, but together they exceed it.
  feed(Buffer.concat([packet(1, 9), first]), second.subarray(0, 4));
  assert.equal(conn.stream.destroyed, true);
  assert.match(conn.stream.error!.message, wireLimit);
  assert.equal(Buffer.concat(fed).length, 5 + first.length);
});

test('a header split across chunks is still checked', () => {
  for (const split of [1, 2, 3]) {
    const { conn, fed, feed } = guarded();
    const header = packet(0, 0);
    header.writeUIntLE(0xffffff, 0, 3);
    const continuation = packet(0, 1);
    continuation.writeUIntLE(2, 0, 3);
    feed(header, Buffer.alloc(0xffffff), continuation.subarray(0, split));
    assert.equal(conn.stream.destroyed, false);
    feed(continuation.subarray(split));
    assert.equal(conn.stream.destroyed, true);
    assert.equal(Buffer.concat(fed).length, 4 + 0xffffff + split);
  }
});

test('a logical packet of exactly 16 MiB is allowed and the count resets for the next packet', () => {
  const { conn, bytes, feed } = guarded();
  const atLimit = Buffer.concat([packet(0xffffff, 0), packet(limit - 0xffffff, 1)]);
  feed(atLimit, packet(0xffffff, 2), packet(0, 3), packet(10, 4));
  assert.equal(conn.stream.destroyed, false);
  assert.equal(bytes(), atLimit.length + 4 + 0xffffff + 4 + 14);
});

test('compressed connections are refused', () => {
  assert.throws(() => guarded(true), /Compressed MySQL connections are not supported/);
});
