'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { test } = require('node:test');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

test('a CA must be a small regular file, so a swapped-in device, FIFO or huge file cannot hang or exhaust the host', async () => {
  const { readCa } = await import('../src/private-ca.ts');
  const dir = mkdtempSync(join(tmpdir(), 'db-client-ca-test-'));
  try {
    writeFileSync(join(dir, 'ca.pem'), 'PEM');
    assert.equal((await readCa(join(dir, 'ca.pem'))).contents.toString(), 'PEM');
    writeFileSync(join(dir, 'big.pem'), Buffer.alloc(1024 * 1024 + 1));
    await assert.rejects(readCa(join(dir, 'big.pem')), /regular file of at most 1 MiB/);
    writeFileSync(join(dir, 'limit.pem'), Buffer.alloc(1024 * 1024, 7));
    assert.equal((await readCa(join(dir, 'limit.pem'))).contents.length, 1024 * 1024);
    // procfs files report size 0 and can read on for gigabytes, so an empty size is refused too.
    writeFileSync(join(dir, 'empty.pem'), '');
    await assert.rejects(readCa(join(dir, 'empty.pem')), /non-empty regular file/);
    if (process.platform !== 'win32') {
      symlinkSync('/dev/zero', join(dir, 'zero.pem'));
      await assert.rejects(readCa(join(dir, 'zero.pem')), /regular file/);
      execFileSync('mkfifo', [join(dir, 'fifo.pem')]);
      await assert.rejects(readCa(join(dir, 'fifo.pem')), /regular file/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
