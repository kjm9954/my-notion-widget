import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import widget from '../layout-entry.mjs';

function crons(path) {
  const toml = readFileSync(new URL(path, import.meta.url), 'utf8');
  const section = toml.split(/^\[triggers\]\s*$/m)[1]?.split(/^\[/m)[0];
  return JSON.parse(section.match(/^crons\s*=\s*(\[[^\n]*\])/m)[1]);
}

test('repeat scheduling is explicitly disabled, but the existing handler still runs', async () => {
  assert.deepEqual(crons('../wrangler.toml'), []);
  let reads = 0;
  const work = [];
  const DB = { prepare(sql) {
    assert.match(sql, /SELECT .* FROM schedule_items WHERE status = 'active'/);
    return { async all() { reads++; return { results: [] }; } };
  } };
  await widget.scheduled({ scheduledTime: Date.UTC(2026, 11, 7) }, { DB }, { waitUntil(p) { work.push(p); } });
  await Promise.all(work);
  assert.equal(reads, 1);
});

test('search triggers cover exactly the requested Seoul minutes, including midnight and week boundaries', () => {
  const expressions = crons('../notion-search-worker/wrangler.toml');
  assert.deepEqual(expressions, ['*/30 0-11 * * MON-FRI', '0 1-13/2 * * SAT,SUN']);
  const dow = ['SUN','MON','TUE','WED','THU','FRI','SAT'];
  const schedules = expressions.map(expr => {
    const [minute,hours,,,days] = expr.split(' ');
    const [range,step='1'] = hours.split('/');
    const [lo,hi] = range.split('-').map(Number);
    const [first,last] = days.split('-');
    const active = last ? dow.slice(dow.indexOf(first), dow.indexOf(last)+1) : days.split(',');
    return utc => active.includes(dow[utc.getUTCDay()]) && utc.getUTCHours() >= lo && utc.getUTCHours() <= hi &&
      (utc.getUTCHours()-lo) % Number(step) === 0 &&
      (minute.startsWith('*/') ? utc.getUTCMinutes() % Number(minute.slice(2)) === 0 : utc.getUTCMinutes() === Number(minute));
  });
  const seoul = new Intl.DateTimeFormat('en-GB', {timeZone:'Asia/Seoul',weekday:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const counts = [0,0,0,0,0,0,0];
  // Start at Monday 00:00 KST (still Sunday UTC); finish at Sunday 23:59 KST.
  for (let i=0; i<7*1440; i++) {
    const utc = new Date(Date.UTC(2026, 11, 6, 15) + i*60000);
    const {weekday,hour,minute} = Object.fromEntries(seoul.formatToParts(utc).map(p=>[p.type,p.value]));
    const weekend = weekday === 'Sat' || weekday === 'Sun';
    const expected = weekend ? +hour>=10 && +hour<=22 && +hour%2===0 && +minute===0 :
        +hour>=9 && +hour<=20 && (+minute===0 || +minute===30);
    const n = schedules.filter(matches=>matches(utc)).length;
    assert.equal(n, Number(expected), utc.toISOString());
    counts[Math.floor(i/1440)] += n;
  }
  assert.deepEqual(counts, [24,24,24,24,24,7,7]);
});
