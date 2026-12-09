// The front end's Monday-start week key must be the viewer's local Monday in every time zone.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';

const DOM = new URL('../../web/threads/dom.js', import.meta.url).href;

function weekKeyIn(tz, iso) {
  const script = `import(${JSON.stringify(DOM)}).then((m) => process.stdout.write(m.weekKey(${JSON.stringify(iso)})))`;
  return execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, TZ: tz } }).toString();
}

test('weekKey is the local Monday east and west of UTC', () => {
  // Wednesday 2026-12-09 12:00 UTC is Wednesday everywhere below; its week starts Monday 2026-12-07.
  for (const tz of ['UTC', 'Asia/Tokyo', 'Pacific/Kiritimati', 'Europe/Madrid', 'America/Los_Angeles', 'Pacific/Pago_Pago']) {
    assert.equal(weekKeyIn(tz, '2026-12-09T12:00:00Z'), '2026-12-07', tz);
  }
  // Late Sunday in Los Angeles is already Monday in Tokyo: each viewer sees their own week.
  assert.equal(weekKeyIn('America/Los_Angeles', '2026-12-07T06:00:00Z'), '2026-11-30');
  assert.equal(weekKeyIn('Asia/Tokyo', '2026-12-07T06:00:00Z'), '2026-12-07');
});
