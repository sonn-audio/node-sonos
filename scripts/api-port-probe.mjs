// Checks that a player sharing its address with others is reached on its own API port.
//
// Run: node scripts/api-port-probe.mjs   (after `npm run build`; needs openssl)

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { findPlayerApiPort, SonosClient } = createRequire(import.meta.url)('../dist/index.js');

const dir = mkdtempSync(join(tmpdir(), 'sonos-api-port-'));
execFileSync(
  'openssl',
  ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=sonos',
    '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')],
  { stdio: 'ignore' },
);
const tls = { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) };
rmSync(dir, { recursive: true });

const asked = [];
const serve = async (playerId) => {
  const server = createServer(tls, (req, res) => {
    asked.push(playerId);
    // No websocket behind it: the client gets no further than asking who this is.
    res.end(JSON.stringify({ playerId, householdId: 'H', websocketUrl: 'wss://127.0.0.1:1/' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
};

const zones = await Promise.all(['ZONE1', 'ZONE2', 'ZONE3'].map(serve));
const ports = zones.map((zone) => zone.port);
try {
  assert.equal(await findPlayerApiPort('127.0.0.1', 'ZONE2', { ports }), ports[1]);
  assert.equal(await findPlayerApiPort('127.0.0.1', 'ZONE3', { ports: [1, ...ports] }), ports[2]);
  assert.equal(await findPlayerApiPort('127.0.0.1', 'ELSEWHERE', { ports }), null);

  asked.length = 0;
  const quiet = { ...console, warn() {}, debug() {}, error() {} };
  const client = new SonosClient('127.0.0.1', { port: ports[1], logger: quiet });
  await client.connect().catch(() => undefined);
  assert.deepEqual(asked, ['ZONE2'], 'the client asks its own port');
  assert.equal(client.playerId, 'ZONE2');
  console.log('ok');
} finally {
  zones.forEach(({ server }) => server.close());
}
process.exit(0);
