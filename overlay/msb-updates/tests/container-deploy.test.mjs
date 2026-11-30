import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the hub is supervised by docker, not a user systemd unit', () => {
  const compose = fs.readFileSync(path.join(root, 'deploy/compose.yaml'), 'utf8');
  const deploy = fs.readFileSync(path.join(root, 'deploy/deploy-to-host.sh'), 'utf8');
  assert.match(compose, /restart:\s*unless-stopped/);
  assert.match(compose, /container_name:\s*msb-updates/);
  assert.match(deploy, /-p msb-updates -f deploy\/compose\.yaml up/);
  assert.doesNotMatch(deploy, /remove-orphans/);
  assert.match(deploy, /systemctl --user disable --now msb-updates\.service/);
  assert.doesNotMatch(deploy, /systemctl --user enable/);
  assert.doesNotMatch(deploy, /enable-linger/);
  assert.equal(fs.existsSync(path.join(root, 'deploy/msb-updates.service')), false);
});
