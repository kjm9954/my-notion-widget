import test from 'node:test';
import assert from 'node:assert/strict';
import { loadReadingLibrary, invalidateReadingLibrary, createReadingBook, updateReadingBook, createReadingQuotes } from '../reading-notion.js';

const LIBRARY = 'reading:notion:library:v2', NESTED = 'reading:notion:nested-quotes:v2';
const rich = text => [{ plain_text: text, text: { content: text } }];
function fixture(t, count = 3) {
  const values = new Map(), metadata = new Map(), writes = [], calls = [], deletes = [];
  const books = Array.from({ length: count }, (_, i) => ({ id: `book-${i}`, created_time: '2026-01-01T00:00:00Z', last_edited_time: '2026-01-01T00:00:00Z', properties: {
    '제목': { type: 'title', title: rich(`책 ${i}`) }, '상태': { type: 'multi_select', multi_select: [{ name: '읽는 중' }] },
  } }));
  const quotes = [], nested = new Map(books.map(b => [b.id, '필사 문장']));
  const originalFetch = globalThis.fetch, originalNow = Date.now; let now = originalNow();
  t.after(() => { globalThis.fetch = originalFetch; Date.now = originalNow; }); Date.now = () => now;
  const makeEnv = () => ({ NOTION_TOKEN: 'test', NOTION_READING_BOOKS_DATA_SOURCE_ID: 'books', NOTION_READING_QUOTES_DATA_SOURCE_ID: 'quotes', KV: {
    async get(key) { return values.has(key) ? JSON.parse(values.get(key)) : null; },
    async getWithMetadata(key) { return { value: values.has(key) ? JSON.parse(values.get(key)) : null, metadata: metadata.get(key) }; },
    async put(key, value, options) { writes.push(key); values.set(key, value); metadata.set(key, options.metadata); },
    async delete(key) { deletes.push(key); values.delete(key); },
  } });
  let env = makeEnv();
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname.slice(3); calls.push(path);
    const list = results => Response.json({ results, has_more: false });
    if (path === '/data_sources/books/query') return list(books);
    if (path === '/data_sources/quotes/query') return list(init.body && JSON.parse(init.body).filter ? [] : quotes);
    if (path === '/pages' && init.method === 'POST') {
      const body = JSON.parse(init.body), page = { id: `new-${books.length + quotes.length}`, created_time: '2026-01-01T00:00:00Z', properties: body.properties };
      (body.parent.data_source_id === 'books' ? books : quotes).push(page); return Response.json(page);
    }
    if (path.startsWith('/pages/')) {
      const book = books.find(b => b.id === path.split('/')[2]);
      if (init.method === 'PATCH') Object.assign(book.properties, JSON.parse(init.body).properties);
      return Response.json(book);
    }
    const id = path.split('/')[2];
    if (path.startsWith('/blocks/book-')) return list([{ id: `db-${id}`, type: 'child_database', child_database: { title: '필사' } }]);
    if (path.startsWith('/blocks/new-')) return list([]);
    if (path.startsWith('/databases/')) return Response.json({ data_sources: [{ id: `ds-${id}` }] });
    if (path.startsWith('/data_sources/ds-')) return list([{ id: `note-${id.slice(6)}`, created_time: '2026-01-01T00:00:00Z', properties: { '이름': { type: 'title', title: rich('필사') } } }]);
    if (path.startsWith('/blocks/note-')) return list([{ type: 'callout', callout: { rich_text: rich(nested.get(id.slice(5)) || '') } }]);
    throw new Error(`Unexpected path ${path}`);
  };
  return { writes, calls, values, metadata, deletes, books, quotes, nested,
    get env() { return env; }, cold() { env = makeEnv(); }, advance(ms = 60_000) { now += ms; },
    load(options = {}) { return loadReadingLibrary(env, options); } };
}

test('library memory first; full nested sweep one put, idle refresh/fresh/cold reload zero writes', async t => {
  const f = fixture(t);
  await f.load(); assert.deepEqual(f.writes, [LIBRARY]);
  assert.equal(f.values.has(NESTED), false, 'never store a partial sweep');
  f.advance(); const complete = await f.load(); assert.equal(complete.quotes.length, 3);
  assert.deepEqual(f.writes, [LIBRARY, NESTED]);
  const before = f.calls.length;
  await f.load(); await f.load(); assert.equal(f.calls.length, before);
  for (let i = 0; i < 6; i++) { f.advance(); await f.load(); }
  await f.load({ fresh: true }); f.cold(); await f.load({ fresh: true });
  assert.deepEqual(f.writes, [LIBRARY, NESTED]);
  for (const meta of f.metadata.values()) assert.match(meta.contentHash, /^[a-f0-9]{64}$/);
  assert.equal(f.deletes.length, 0);
});

test('six-hour nested refresh writes only after completion and only when quotes changed', async t => {
  const f = fixture(t); await f.load(); f.advance(); await f.load(); f.writes.length = 0;
  f.advance(6 * 60 * 60_000); await f.load(); assert.equal(f.writes.length, 0);
  f.advance(); await f.load(); assert.equal(f.writes.length, 0);
  f.nested.set('book-2', '바뀐 필사 문장'); f.advance(6 * 60 * 60_000);
  const partial = await f.load(); assert.ok(!partial.quotes.some(q => q.text === '바뀐 필사 문장'));
  assert.equal(f.writes.length, 0); f.advance();
  const completed = await f.load(); assert.ok(completed.quotes.some(q => q.text === '바뀐 필사 문장'));
  assert.deepEqual(f.writes, [NESTED]);
});

test('create, complete and quote saves invalidate memory without delete and next fresh read includes changes across devices', async t => {
  const f = fixture(t, 1); await f.load(); f.writes.length = 0;
  await updateReadingBook(f.env, 'book-0', { status: 'done', one: '새 한 줄' });
  assert.equal(f.writes.length, 0); assert.equal(f.deletes.length, 0);
  const result = await f.load(); assert.equal(result.books[0].status, 'done');
  assert.ok(result.quotes.some(q => q.text === '새 한 줄'));
  assert.deepEqual(f.writes, [LIBRARY]); f.cold();
  assert.equal((await f.load({ fresh: true })).books[0].status, 'done');
  assert.deepEqual(f.writes, [LIBRARY]);
  await createReadingBook(f.env, { title: '새 기록', status: 'reading' });
  assert.ok((await f.load()).books.some(b => b.title === '새 기록'));
  await createReadingQuotes(f.env, { bookId: 'book-0', quotes: [{ text: '검색할 새 문장', clientId: 'test' }] });
  assert.ok((await f.load()).quotes.some(q => q.text === '검색할 새 문장'));
  assert.equal(f.deletes.length, 0);
});

test('cache without hash metadata does not cause a migration write; failed puts keep live results with cooldown', async t => {
  const f = fixture(t, 1); await f.load(); f.writes.length = 0; f.metadata.clear(); f.cold();
  await f.load({ fresh: true }); assert.equal(f.writes.length, 0);
  let attempts = 0; f.env.KV.put = async () => { attempts++; throw new Error('KV unavailable'); };
  f.books[0].properties['제목'].title = rich('저장은 Notion에 있음');
  await invalidateReadingLibrary(f.env);
  assert.equal((await f.load()).books[0].title, '저장은 Notion에 있음');
  await f.load({ fresh: true }); assert.equal(attempts, 1);
});

test('renewed signed cover URLs are returned fresh without writing unchanged book content', async t => {
  const f = fixture(t, 1);
  f.books[0].cover = { type: 'file', file: { url: 'https://s3.example/cover.png?X-Amz-Signature=old' } };
  await f.load(); f.writes.length = 0;
  f.books[0].cover.file.url = 'https://s3.example/cover.png?X-Amz-Signature=new';
  f.advance(61 * 60_000); f.cold();
  const background = [], result = await f.load({ waitUntil: p => background.push(p) });
  assert.equal(result.books[0].cover, f.books[0].cover.file.url);
  await Promise.all(background);
  assert.deepEqual(f.writes, []);
});
