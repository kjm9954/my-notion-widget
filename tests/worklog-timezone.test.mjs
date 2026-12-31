// 업무일지 위젯의 하루가 기기 시간대와 상관없이 서버(worker.js rollWorklogState)와 같은지 검증한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { rollWorklogState } from '../worker.js';

const FILES = ['Worklog/worklog.html', 'cream-olive-garden/Worklog/worklog-cream-olive-garden.html'];
const ZONES = ['Asia/Seoul', 'UTC', 'America/Los_Angeles', 'Pacific/Auckland', 'Asia/Kolkata'];
const HOUR = 3600000;

for (const file of FILES) {
  test(`${file}: 어느 시간대에서도 서버와 같은 업무일을 쓴다`, async t => {
    const html = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    const pick = name => html.match(new RegExp(`      function ${name}\\([\\s\\S]*?\\n      }`))[0];
    const hour = html.match(/const DAY_ROLLOVER_HOUR = \d+;/)[0];
    const dayOf = new Function(`${hour}\n${pick('localDateKey')}\n${pick('todayDate')}\nreturn time => localDateKey(todayDate(time));`)();
    const original = process.env.TZ;
    t.after(() => { if (original === undefined) delete process.env.TZ; else process.env.TZ = original; });
    for (const zone of ZONES) {
      process.env.TZ = zone;
      // 서머타임이 바뀌는 날까지 들어가도록 1년을 5시간 간격으로, 오전 6시 앞뒤는 1초 단위로 본다
      for (let time = Date.parse('2026-01-01T00:00:00Z'); time < Date.parse('2027-01-01T00:00:00Z'); time += 5 * HOUR) {
        assert.equal(dayOf(time), rollWorklogState({}, time).state.lastRollDay, `${zone} ${new Date(time).toISOString()}`);
      }
      assert.equal(dayOf(Date.parse('2026-10-14T05:59:59+09:00')), '2026-10-13', zone);
      assert.equal(dayOf(Date.parse('2026-10-14T06:00:00+09:00')), '2026-10-14', zone);
    }
  });
}
