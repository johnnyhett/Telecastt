'use strict';

/**
 * tls.js — HTTPS-by-default for the LAN.
 *
 * Browsers only expose screen capture, the async clipboard and PWA install in a
 * *secure context*. On a LAN there is no public certificate, so Telecastt runs
 * its own tiny certificate authority:
 *
 *   1. A **local root CA** is generated once and persisted. Each device trusts it
 *      once (see scripts/Trust-TelecasttCA.ps1 or the /ca.crt download).
 *   2. A short-lived **leaf certificate** for this machine is signed by that CA,
 *      covering localhost, the hostname and every current LAN IPv4 address.
 *      When the LAN addresses change, the leaf is re-issued automatically —
 *      the CA (and therefore every device's trust) stays the same.
 *
 * The CA private key never leaves this machine; only `ca.crt` is ever served.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const forge = require('node-forge');

const CA_VALID_YEARS = 10;
const LEAF_VALID_DAYS = 397; // stays under browser leaf-lifetime caps
const RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000;

function defaultCertDir() {
  if (process.env.TELECASTT_CERT_DIR) return process.env.TELECASTT_CERT_DIR;
  const base = process.env.APPDATA || path.join(os.homedir(), '.config');
  return path.join(base, 'Telecastt', 'certs');
}

/** Every name/address this machine can be reached at on the LAN. */
function localHosts() {
  const names = new Set(['localhost', '127.0.0.1', '::1']);
  const hostname = os.hostname();
  if (hostname) {
    names.add(hostname.toLowerCase());
    names.add(`${hostname.toLowerCase()}.local`);
  }
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const iface of ifaces || []) {
      if (iface.family === 'IPv4' && !iface.internal) names.add(iface.address);
    }
  }
  return [...names].sort();
}

const isIp = (h) => /^[\d.]+$/.test(h) || h.includes(':');

function serial() {
  // Positive 16-byte serial (leading nibble cleared so DER never reads negative).
  const hex = forge.util.bytesToHex(forge.random.getBytesSync(16));
  return `0${hex.slice(1)}`;
}

function createCa(now) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serial();
  cert.validity.notBefore = new Date(now - 60_000);
  cert.validity.notAfter = new Date(now);
  cert.validity.notAfter.setFullYear(cert.validity.notAfter.getFullYear() + CA_VALID_YEARS);
  const attrs = [
    { name: 'commonName', value: `Telecastt Local CA (${os.hostname()})` },
    { name: 'organizationName', value: 'Telecastt' },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, pathLenConstraint: 0, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { cert, key: keys.privateKey };
}

function createLeaf(ca, hosts, now) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serial();
  cert.validity.notBefore = new Date(now - 60_000);
  cert.validity.notAfter = new Date(now + LEAF_VALID_DAYS * 24 * 60 * 60 * 1000);
  cert.setSubject([{ name: 'commonName', value: hosts.includes('localhost') ? 'localhost' : hosts[0] }]);
  cert.setIssuer(ca.cert.subject.attributes);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    {
      name: 'subjectAltName',
      altNames: hosts.map((h) => (isIp(h) ? { type: 7, ip: h } : { type: 2, value: h })),
    },
    { name: 'authorityKeyIdentifier', keyIdentifier: ca.cert.generateSubjectKeyIdentifier().getBytes() },
  ]);
  cert.sign(ca.key, forge.md.sha256.create());
  return { cert, key: keys.privateKey };
}

function writePrivate(file, contents) {
  fs.writeFileSync(file, contents, { mode: 0o600 });
}

function leafCoversHosts(certPem, hosts) {
  const cert = forge.pki.certificateFromPem(certPem);
  const san = cert.getExtension('subjectAltName');
  const covered = new Set((san ? san.altNames : []).map((a) => a.ip || a.value));
  return hosts.every((h) => covered.has(h));
}

/**
 * Ensure a CA + a leaf covering `hosts` exist in `dir`, creating or renewing
 * as needed. Returns PEM strings plus the file paths.
 */
function ensureCertificates({ dir = defaultCertDir(), hosts = localHosts(), now = Date.now() } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const files = {
    caCert: path.join(dir, 'ca.crt'),
    caKey: path.join(dir, 'ca.key'),
    cert: path.join(dir, 'server.crt'),
    key: path.join(dir, 'server.key'),
  };

  let ca;
  let caCreated = false;
  if (fs.existsSync(files.caCert) && fs.existsSync(files.caKey)) {
    const cert = forge.pki.certificateFromPem(fs.readFileSync(files.caCert, 'utf8'));
    if (cert.validity.notAfter.getTime() - now > RENEW_BEFORE_MS) {
      ca = { cert, key: forge.pki.privateKeyFromPem(fs.readFileSync(files.caKey, 'utf8')) };
    }
  }
  if (!ca) {
    ca = createCa(now);
    caCreated = true;
    fs.writeFileSync(files.caCert, forge.pki.certificateToPem(ca.cert));
    writePrivate(files.caKey, forge.pki.privateKeyToPem(ca.key));
  }

  let leafIssued = false;
  const leafOk = !caCreated
    && fs.existsSync(files.cert) && fs.existsSync(files.key)
    && (() => {
      const pem = fs.readFileSync(files.cert, 'utf8');
      const leaf = forge.pki.certificateFromPem(pem);
      return leaf.validity.notAfter.getTime() - now > RENEW_BEFORE_MS
        && ca.cert.verify(leaf)
        && leafCoversHosts(pem, hosts);
    })();
  if (!leafOk) {
    const leaf = createLeaf(ca, hosts, now);
    fs.writeFileSync(files.cert, forge.pki.certificateToPem(leaf.cert));
    writePrivate(files.key, forge.pki.privateKeyToPem(leaf.key));
    leafIssued = true;
  }

  return {
    dir,
    files,
    hosts,
    caCreated,
    leafIssued,
    ca: fs.readFileSync(files.caCert, 'utf8'),
    cert: fs.readFileSync(files.cert, 'utf8'),
    key: fs.readFileSync(files.key, 'utf8'),
  };
}

/** SHA-256 fingerprint of a PEM certificate, colon-separated (for display). */
function fingerprint(pem) {
  const der = forge.asn1.toDer(forge.pki.certificateToAsn1(forge.pki.certificateFromPem(pem))).getBytes();
  const md = forge.md.sha256.create();
  md.update(der);
  return md.digest().toHex().toUpperCase().match(/.{2}/g).join(':');
}

module.exports = { ensureCertificates, localHosts, defaultCertDir, fingerprint };
