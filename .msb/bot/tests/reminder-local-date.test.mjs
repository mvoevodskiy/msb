/** A fake Telegram turn exercises the owner-local date in the actual confirmation. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadState, saveState } from '../src/state.mjs';
import { marker, reminderFixture } from './helpers/reminder-registration-fixture.mjs';

const cases = [
  // Berlin: crossing the spring and autumn offset changes near midnight.
  ['Europe/Berlin', '2026-03-28T22:30Z', '2026-03-29T08:00Z', 'завтра в 10:00'],
  ['Europe/Berlin', '2026-10-24T22:15Z', '2026-10-26T08:00Z', 'завтра в 09:00'],
  // In New York, 24 elapsed hours would incorrectly make Monday "tomorrow" on Saturday night.
  ['America/New_York', '2026-03-08T04:30Z', '2026-03-09T12:00Z', '9 марта в 08:00'],
  ['Asia/Bangkok', '2026-12-31T16:30Z', '2027-01-01T02:00Z', 'завтра в 09:00'],
];
for (const [zone, now, target, expected] of cases) {
  test('confirmation names the owner-local date: ' + zone + ' at ' + now, async t => {
    const when = new Date(target).toISOString();
    const f = await reminderFixture(t, { output: marker({
      trigger: { kind: 'once', at: when }, task: { kind: 'reminder', text: 'Проверить план' },
    }) });
    await saveState({ ...(await loadState()).state, timezone: zone });
    f.setTime(Date.parse(now));
    await f.request('Напомни проверить план');
    assert.ok((await f.final()).includes(expected), expected);
    assert.deepEqual((await f.records())[0].trigger, { kind: 'once', at: when });
  });
}
