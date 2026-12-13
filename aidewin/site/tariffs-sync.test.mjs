import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { DEFAULT_NUMBERS } from '../../overlay/msb-updates/src/jobs/numbers.mjs';

const read = (name) => YAML.parse(fs.readFileSync(fileURLToPath(new URL('../content/' + name, import.meta.url)), 'utf8'));

test('tariffs.yaml on the site matches the Portal defaults', () => {
  const site = read('tariffs.yaml');
  const plans = Array.isArray(site.plans) ? site.plans : Object.entries(site.plans || site).map(([id, plan]) => ({ id, ...plan }));
  const portal = DEFAULT_NUMBERS.tariffs;
  for (const plan of plans) {
    const mine = portal[plan.id];
    assert.ok(mine, 'Портал не знает тариф ' + plan.id);
    for (const key of ['price_month', 'bots_max', 'file_max_mb']) {
      if (key in plan) assert.deepEqual(plan[key] ?? null, mine[key] ?? null, plan.id + '.' + key);
    }
  }
  assert.deepEqual(plans.map((plan) => plan.id).sort(), Object.keys(portal).sort());
});

test('payments.live is a boolean and documented next to TBANK_SANDBOX', () => {
  const text = fs.readFileSync(fileURLToPath(new URL('../content/site.yaml', import.meta.url)), 'utf8');
  assert.equal(typeof YAML.parse(text).payments.live, 'boolean');
  assert.match(text, /TBANK_SANDBOX/);
});
