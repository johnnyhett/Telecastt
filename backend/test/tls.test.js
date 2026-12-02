'use strict';

/**
 * Tests for the local CA (lib/tls.js). Verifies the chain with Node's own
 * X509 implementation rather than node-forge, so we test what a TLS stack sees.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const tls = require('../lib/tls');

console.log('--- STARTING TLS TEST SUITE ---');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telecastt-tls-'));
const hosts = ['localhost', '127.0.0.1', '::1', '192.168.1.20', 'mypc.local'];

try {
  // 1. First run creates a CA and a leaf signed by it, covering every host.
  const first = tls.ensureCertificates({ dir, hosts });
  assert(first.caCreated && first.leafIssued, 'first run must create CA and leaf');
  const ca = new crypto.X509Certificate(first.ca);
  const leaf = new crypto.X509Certificate(first.cert);
  assert(ca.ca, 'CA must have basicConstraints cA=true');
  assert(!leaf.ca, 'leaf must not be a CA');
  assert(leaf.checkIssued(ca), 'leaf must be issued by the CA');
  assert(leaf.verify(ca.publicKey), 'leaf signature must verify against the CA key');
  for (const h of ['localhost', 'mypc.local']) assert(leaf.checkHost(h), `leaf must cover ${h}`);
  for (const ip of ['127.0.0.1', '::1', '192.168.1.20']) assert(leaf.checkIP(ip), `leaf must cover ${ip}`);
  assert(!leaf.checkIP('10.0.0.9'), 'leaf must not cover unlisted IPs');
  assert(crypto.createPrivateKey(first.key), 'leaf key must parse');
  console.log('OK  Test 1: CA + leaf created, chain and SANs valid');

  // 2. Second run with the same hosts reuses everything.
  const second = tls.ensureCertificates({ dir, hosts });
  assert(!second.caCreated && !second.leafIssued, 'second run must reuse CA and leaf');
  assert.strictEqual(second.cert, first.cert, 'leaf must be unchanged');
  console.log('OK  Test 2: certificates reused when nothing changed');

  // 3. A new LAN address re-issues the leaf but keeps the CA (device trust survives).
  const moved = tls.ensureCertificates({ dir, hosts: [...hosts, '10.0.0.9'] });
  assert(!moved.caCreated && moved.leafIssued, 'new host must re-issue only the leaf');
  assert.strictEqual(moved.ca, first.ca, 'CA must be unchanged');
  const movedLeaf = new crypto.X509Certificate(moved.cert);
  assert(movedLeaf.checkIP('10.0.0.9') && movedLeaf.checkIssued(ca), 'new leaf covers new IP under same CA');
  console.log('OK  Test 3: leaf re-issued on address change, CA kept');

  // 4. A leaf near expiry is renewed.
  const later = Date.now() + 380 * 24 * 60 * 60 * 1000;
  const renewed = tls.ensureCertificates({ dir, hosts: [...hosts, '10.0.0.9'], now: later });
  assert(renewed.leafIssued && !renewed.caCreated, 'near-expiry leaf must be renewed');
  console.log('OK  Test 4: near-expiry leaf renewed');

  // 5. Fingerprint matches Node's own computation.
  assert.strictEqual(tls.fingerprint(first.ca), ca.fingerprint256, 'fingerprint must match X509 sha256');
  console.log('OK  Test 5: fingerprint matches');

  // 6. localHosts always includes loopback names.
  const local = tls.localHosts();
  for (const h of ['localhost', '127.0.0.1', '::1']) assert(local.includes(h), `localHosts must include ${h}`);
  console.log('OK  Test 6: localHosts includes loopback');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('--- ALL TLS TESTS PASSED ---');
