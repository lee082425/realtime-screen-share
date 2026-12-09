import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import forge from 'node-forge';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const certDir = path.join(__dirname, '..', 'certs');
const publicDir = path.join(__dirname, '..', 'public');
const paths = {
  caKey: path.join(certDir, 'ca-key.pem'),
  caCert: path.join(certDir, 'ca-cert.pem'),
  serverKey: path.join(certDir, 'key.pem'),
  serverCert: path.join(certDir, 'cert.pem'),
  publicCa: path.join(publicDir, 'screen-share-ca.crt'),
};

function localIPv4() {
  const addresses = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const item of entries ?? []) {
      if (item.family === 'IPv4' && !item.internal) addresses.push(item.address);
    }
  }
  return [...new Set(addresses)];
}

function serial() {
  return `01${Date.now().toString(16)}${forge.util.bytesToHex(forge.random.getBytesSync(8))}`;
}

function certExtensions({ ca, ips }) {
  const extensions = [
    {
      name: 'basicConstraints',
      cA: ca,
      critical: true,
    },
    {
      name: 'keyUsage',
      digitalSignature: !ca,
      keyEncipherment: !ca,
      keyCertSign: ca,
      cRLSign: ca,
      critical: true,
    },
  ];
  if (!ca) {
    extensions.push({ name: 'extKeyUsage', serverAuth: true });
    extensions.push({
      name: 'subjectAltName',
      altNames: [
        { type: 2, value: 'localhost' },
        { type: 7, ip: '127.0.0.1' },
        { type: 7, ip: '::1' },
        ...ips.map((ip) => ({ type: 7, ip })),
      ],
    });
  }
  return extensions;
}

export function createCaCertificate({ force = false } = {}) {
  fs.mkdirSync(certDir, { recursive: true });
  if (!force && fs.existsSync(paths.caCert) && fs.existsSync(paths.serverCert)) {
    return { created: false, ...paths, ips: localIPv4() };
  }

  const caKeys = forge.pki.rsa.generateKeyPair(2048);
  const caCert = forge.pki.createCertificate();
  caCert.publicKey = caKeys.publicKey;
  caCert.serialNumber = serial();
  caCert.validity.notBefore = new Date(Date.now() - 24 * 3600 * 1000);
  caCert.validity.notAfter = new Date(Date.now() + 10 * 365 * 24 * 3600 * 1000);
  const caSubject = [{ name: 'commonName', value: 'Screen Share Local CA' }];
  caCert.setSubject(caSubject);
  caCert.setIssuer(caSubject);
  caCert.setExtensions(certExtensions({ ca: true, ips: [] }));
  caCert.sign(caKeys.privateKey, forge.md.sha256.create());

  const serverKeys = forge.pki.rsa.generateKeyPair(2048);
  const serverCert = forge.pki.createCertificate();
  serverCert.publicKey = serverKeys.publicKey;
  serverCert.serialNumber = serial();
  serverCert.validity.notBefore = new Date(Date.now() - 24 * 3600 * 1000);
  serverCert.validity.notAfter = new Date(Date.now() + 3 * 365 * 24 * 3600 * 1000);
  serverCert.setSubject([{ name: 'commonName', value: 'screen-share.local' }]);
  serverCert.setIssuer(caCert.subject.attributes);
  serverCert.setExtensions(certExtensions({ ca: false, ips: localIPv4() }));
  serverCert.sign(caKeys.privateKey, forge.md.sha256.create());

  fs.writeFileSync(paths.caKey, forge.pki.privateKeyToPem(caKeys.privateKey), { mode: 0o600 });
  fs.writeFileSync(paths.caCert, forge.pki.certificateToPem(caCert));
  fs.writeFileSync(paths.publicCa, forge.pki.certificateToPem(caCert));
  fs.writeFileSync(paths.serverKey, forge.pki.privateKeyToPem(serverKeys.privateKey), { mode: 0o600 });
  fs.writeFileSync(
    paths.serverCert,
    forge.pki.certificateToPem(serverCert) + forge.pki.certificateToPem(caCert)
  );

  return { created: true, ...paths, ips: localIPv4() };
}

export function reissueServerCertificate() {
  if (!fs.existsSync(paths.caKey) || !fs.existsSync(paths.caCert)) {
    throw new Error('Local CA does not exist');
  }

  const caKey = forge.pki.privateKeyFromPem(fs.readFileSync(paths.caKey, 'utf8'));
  const caCert = forge.pki.certificateFromPem(fs.readFileSync(paths.caCert, 'utf8'));
  const serverKeys = forge.pki.rsa.generateKeyPair(2048);
  const serverCert = forge.pki.createCertificate();
  serverCert.publicKey = serverKeys.publicKey;
  serverCert.serialNumber = serial();
  serverCert.validity.notBefore = new Date(Date.now() - 24 * 3600 * 1000);
  serverCert.validity.notAfter = new Date(Date.now() + 3 * 365 * 24 * 3600 * 1000);
  serverCert.setSubject([{ name: 'commonName', value: 'screen-share.local' }]);
  serverCert.setIssuer(caCert.subject.attributes);
  serverCert.setExtensions(certExtensions({ ca: false, ips: localIPv4() }));
  serverCert.sign(caKey, forge.md.sha256.create());

  fs.writeFileSync(paths.serverKey, forge.pki.privateKeyToPem(serverKeys.privateKey), { mode: 0o600 });
  fs.writeFileSync(
    paths.serverCert,
    forge.pki.certificateToPem(serverCert) + forge.pki.certificateToPem(caCert)
  );
  return { serverCert: paths.serverCert, ips: localIPv4() };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const result = process.argv.includes('--reissue-server')
    ? reissueServerCertificate()
    : createCaCertificate({ force: process.argv.includes('--force') });
  console.log(JSON.stringify({
    created: result.created,
    caCert: result.caCert,
    publicCa: result.publicCa,
    serverCert: result.serverCert,
    ips: result.ips,
  }, null, 2));
}
