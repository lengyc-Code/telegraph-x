import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import worker from '../_worker.js';

const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const origin = 'https://media.test';
const path = '/1700000000000-sample.mp4';
const admin = { Authorization: 'Basic ' + btoa('admin:a:b') };

// 仅模拟 D1 的返回结构，SQL 全部交给内存 SQLite 执行。
function fixture(t, overrides = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  const cache = new Map();
  const writes = [];
  // Node 没有 Workers 的定长流，用 TransformStream 验证字节数并保留背压。
  const originalFixedLengthStream = globalThis.FixedLengthStream;
  globalThis.FixedLengthStream = class extends TransformStream {
    constructor(length) {
      let written = 0;
      super({
        transform(chunk, controller) { written += chunk.byteLength; controller.enqueue(chunk); },
        flush() { assert.equal(written, length); }
      });
    }
  };
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  const calls = [];
  const env = {
    DOMAIN: 'media.test', USERNAME: 'admin', PASSWORD: 'a:b',
    TG_CHAT_ID: 'local', TG_BOT_TOKEN: 'test',
    DATABASE: {
      prepare(sql) {
        const statement = db.prepare(sql);
        let params = [];
        return {
          bind(...values) { params = values; return this; },
          async run() { return { success: true, meta: statement.run(...params) }; },
          async first() { return statement.get(...params) || null; },
          async all() { return { results: statement.all(...params) }; }
        };
      }
    },
    ...overrides
  };
  globalThis.caches = { default: {
    async match(key) {
      const item = cache.get(key.url);
      return item && new Response(item.bytes, { headers: item.headers });
    },
    async put(key, response) {
      cache.set(key.url, { bytes: await response.arrayBuffer(), headers: response.headers });
    },
    async delete(key) { return cache.delete(key.url); }
  } };
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith('/sendDocument')) {
      return Response.json({ ok: true, result: { message_id: 11, document: { file_id: 'sample' } } });
    }
    if (url.includes('/getFile?')) {
      return Response.json({ ok: true, result: { file_path: 'video.mp4', file_size: 10 } });
    }
    if (url.endsWith('/video.mp4')) {
      return new Response('0123456789', { headers: { 'Content-Length': '10' } });
    }
    if (url.endsWith('/purge_cache')) return Response.json({ success: true });
    throw new Error('测试不允许外部请求');
  };
  t.after(async () => {
    await Promise.all(writes);
    globalThis.fetch = originalFetch;
    if (originalFixedLengthStream) globalThis.FixedLengthStream = originalFixedLengthStream;
    else delete globalThis.FixedLengthStream;
    if (originalCaches) globalThis.caches = originalCaches;
    else delete globalThis.caches;
    db.close();
  });
  const ctx = { waitUntil: promise => writes.push(promise) };
  const request = (route, init) => worker.fetch(new Request(origin + route, init), env, ctx);
  const upload = (file, headers) => {
    const body = new FormData();
    if (file) body.set('file', file);
    return request('/upload', { method: 'POST', body, headers });
  };
  const seed = (key = path, timestamp = 1700000000000) => db.prepare(
    'INSERT INTO media(path, file_id, file_size, mime_type, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(key, 'sample', 10, key.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg', timestamp);
  const remove = (urls, headers = admin) => request('/delete-images', {
    method: 'POST', headers, body: JSON.stringify(urls)
  });
  return { env, db, request, upload, seed, remove, cache, calls, writes };
}

test('重复初始化保留数据，图库按时间倒序并用路径稳定排列同一毫秒的文件', async t => {
  const { db, request, seed } = fixture(t);
  seed('/z.jpg', 1700000000000);
  seed('/a.jpg', 1700000000001);
  seed('/b.jpg', 1700000000001);
  db.exec(schema);
  const html = await (await request('/admin', { headers: admin })).text();
  const paths = Array.from(html.matchAll(/data-key="([^"]+)"/g), m => new URL(m[1]).pathname);
  assert.deepEqual(paths, ['/b.jpg', '/a.jpg', '/z.jpg']);
});

test('独立上传凭据不能访问管理和删除接口，管理员密码允许冒号', async t => {
  const { request, upload, remove } = fixture(t, {
    ENABLE_AUTH: 'true', UPLOAD_USERNAME: 'guest', UPLOAD_PASSWORD: 'pass'
  });
  const guest = { Authorization: 'Basic ' + btoa('guest:pass') };
  assert.equal((await request('/')).status, 401);
  assert.equal((await upload()).status, 401);
  const home = await request('/', { headers: guest });
  assert.equal(home.status, 200);
  assert.match(home.headers.get('Cache-Control'), /no-store/);
  assert.equal((await upload(new File(['GIF89a...'], 'item.gif'), guest)).status, 200);
  assert.equal((await request('/admin', { headers: guest })).status, 401);
  assert.equal((await remove([origin + path], guest)).status, 401);
  assert.equal((await request('/admin', { headers: admin })).status, 200);
});

test('布尔值和字符串均能正确启用验证，不完整的配置不会发送文件', async t => {
  const { env, request, upload, calls } = fixture(t);
  for (const value of [true, ' TRUE ', '1']) {
    env.ENABLE_AUTH = value;
    assert.equal((await request('/')).status, 401);
    assert.equal((await upload()).status, 401);
  }
  env.ENABLE_AUTH = false;
  for (const value of [undefined, 'https://bad.test', 'host/path']) {
    env.DOMAIN = value;
    assert.equal((await upload(new File(['GIF89a...'], 'sample.gif'))).status, 500);
  }
  env.DOMAIN = 'media.test';
  env.DATABASE = 'DATABASE';
  assert.equal((await upload(new File(['GIF89a...'], 'sample.gif'))).status, 500);
  assert.equal(calls.length, 0);
});

test('无长度的分块上传在超限时停止读取，过大的删除请求也会被拒绝', async t => {
  const { request, calls } = fixture(t, { MAX_SIZE_MB: '1' });
  let cancelled = false;
  let chunks = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (++chunks > 40) controller.close();
      else controller.enqueue(new Uint8Array(64 * 1024));
    },
    cancel() { cancelled = true; }
  });
  const res = await request('/upload', {
    method: 'POST', body, duplex: 'half',
    headers: { 'Content-Type': 'multipart/form-data; boundary=example' }
  });
  assert.equal(res.status, 413);
  assert.ok(cancelled && chunks < 40);
  const deletion = await request('/delete-images', { method: 'POST', headers: admin, body: ' '.repeat(65537) });
  assert.equal(deletion.status, 413);
  assert.equal(calls.length, 0);
});

test('无效文件和超限请求在调用 Telegram 前终止', async t => {
  const { env, upload, calls } = fixture(t, { MAX_SIZE_MB: '1' });
  assert.equal((await upload()).status, 400);
  assert.equal((await upload(new File(['not an image'], 'sample.jpg'))).status, 415);
  assert.equal((await upload(new File([new Uint8Array(1024 * 1024 + 1)], 'big.jpg'))).status, 413);
  for (const value of ['invalid', '50', '-1']) {
    env.MAX_SIZE_MB = value;
    assert.equal((await upload(null, { 'Content-Length': String(21 * 1024 * 1024) })).status, 413);
  }
  assert.equal(calls.length, 0);
});

test('上传记录保存元数据，更换域名后 HEAD 和图库仍可使用', async t => {
  const { db, env, upload, calls, request } = fixture(t);
  const file = new File(['GIF89a...'], 'test.gif', { type: 'image/gif' });
  const { data } = await (await upload(file)).json();
  const row = db.prepare('SELECT * FROM media').get();
  assert.equal(row.path, new URL(data).pathname);
  assert.equal(row.file_size, file.size);
  assert.equal(row.mime_type, file.type);
  assert.equal(row.message_id, 11);
  assert.equal(row.file_id, 'sample');
  assert.ok(row.created_at > 0);
  env.DOMAIN = 'new.test';
  const head = await request(row.path, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Length'), String(file.size));
  assert.equal(calls.length, 1);
  const html = await (await request('/admin?page=abc', { headers: admin })).text();
  assert.ok(html.includes('https://new.test' + row.path));
});

test('删除最后一页后回到有效页，重复删除返回 404', async t => {
  const { seed, remove, request } = fixture(t);
  for (let i = 0; i < 48; i++) seed('/z' + i + '.jpg');
  seed();
  const page = async () => (await request('/admin?page=2', { headers: admin })).text();
  assert.match(await page(), /第 2 \/ 2 页/);
  const result = await remove([origin + path, origin + path]);
  assert.equal((await result.json()).deleted, 1);
  assert.match(await page(), /第 1 \/ 1 页/);
  assert.equal((await remove([origin + path])).status, 404);
  assert.equal((await request(path, { method: 'HEAD' })).status, 404);
  assert.equal((await remove([null])).status, 400);
});

test('只缓存完整文件，删除时发送与缓存匹配的标签', async t => {
  const { request, seed, writes, cache, calls, remove } = fixture(t, { CF_ZONE_ID: 'zone', CF_PURGE_TOKEN: 'test' });
  seed();
  const res = await request(path + '?download=1');
  assert.equal(await res.text(), '0123456789');
  assert.match(res.headers.get('Cache-Control'), /must-revalidate/);
  await Promise.all(writes);
  const tag = cache.get(origin + path).headers.get('Cache-Tag');
  assert.ok(tag);
  assert.equal(await (await request(path)).text(), '0123456789');
  assert.equal(calls.length, 2);
  const deletion = await remove([origin + path]);
  assert.equal(deletion.status, 200);
  assert.equal(cache.size, 0);
  assert.deepEqual(JSON.parse(calls.at(-1).options.body), { tags: [tag] });
});

test('缓存写入挂起或失败时仍立即返回文件', { timeout: 2000 }, async t => {
  const { request, seed, writes } = fixture(t);
  seed();
  const { promise, reject } = Promise.withResolvers();
  caches.default.put = () => promise;
  const result = await request(path);
  assert.equal(result.status, 200);
  reject(new Error('模拟写入失败'));
  await Promise.all(writes);
  assert.equal(await result.text(), '0123456789');
});

test('下载尚在写缓存时删除文件，写入完成后链接不能重新可用', async t => {
  const { request, seed, remove, cache, writes } = fixture(t);
  seed();
  const gate = Promise.withResolvers();
  const put = caches.default.put;
  caches.default.put = async (key, response) => {
    await gate.promise;
    await put(key, response);
  };
  try {
    assert.equal(await (await request(path)).text(), '0123456789');
    assert.equal((await remove([origin + path])).status, 200);
  } finally {
    gate.resolve();
  }
  await Promise.all(writes);
  assert.equal(cache.size, 0);
  assert.equal((await request(path)).status, 404);
  assert.equal((await request(path, { method: 'HEAD' })).status, 404);
});

test('错误的分段和不完整的响应不写入缓存，越界请求不访问 Telegram', async t => {
  const { request, seed, calls, writes } = fixture(t);
  seed();
  const range = Range => request(path, { headers: { Range } });
  assert.equal((await range('bytes=10-')).status, 416);
  assert.equal(calls.length, 0);
  const mock = globalThis.fetch;
  let options = { status: 206, headers: { 'Content-Range': 'bytes 2-4/10' } };
  globalThis.fetch = async url => url.endsWith('.mp4') ? new Response('234', options) : mock(url);
  assert.equal((await range('bytes=6-8')).status, 502);
  assert.equal((await request(path)).status, 502);
  options = { headers: { 'Content-Length': '3' } };
  assert.equal((await request(path)).status, 502);
  assert.equal(writes.length, 0);
});

test('完整回源未声明长度时，缓存仍能提供正确的后缀区间', async t => {
  const { request, seed, writes } = fixture(t);
  seed();
  const mock = globalThis.fetch;
  globalThis.fetch = async url => url.endsWith('.mp4') ? new Response('0123456789') : mock(url);
  const res = await request(path);
  assert.equal(await res.text(), '0123456789');
  await Promise.all(writes);
  const part = await request(path, { headers: { Range: 'bytes=-3' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('Content-Range'), 'bytes 7-9/10');
  assert.equal(await part.text(), '789');
});

test('缓存命中与未命中均支持单段、后缀、开放结尾和越界请求', async t => {
  const { request, seed, writes, calls } = fixture(t);
  seed();
  const range = Range => request(path, { headers: { Range } });
  for (const cached of [false, true]) {
    if (cached) {
      await (await request(path)).text();
      await Promise.all(writes);
    }
    const count = calls.length;
    for (const [header, expected] of [['bytes=2-5', '2345'], ['bytes=-2', '89'], ['bytes=8-', '89']]) {
      const res = await range(header);
      assert.equal(res.status, 206);
      assert.equal(await res.text(), expected);
      assert.equal(res.headers.get('Content-Length'), String(expected.length));
    }
    assert.equal((await range('bytes=10-')).status, 416);
    assert.equal(writes.length, Number(cached));
    if (cached) assert.equal(calls.length, count);
  }
  assert.equal(calls[1].options.headers.Range, 'bytes=2-5');
});

test('上游已返回 206 时原样保留分段，禁止写入完整缓存', async t => {
  const { request, seed, writes } = fixture(t);
  seed();
  const mock = globalThis.fetch;
  globalThis.fetch = async url => url.endsWith('.mp4')
    ? new Response('45', { status: 206, headers: { 'Content-Range': 'bytes 4-5/10' } })
    : mock(url);
  const res = await request(path, { headers: { Range: 'bytes=4-5' } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('Content-Range'), 'bytes 4-5/10');
  assert.equal(await res.text(), '45');
  assert.equal(writes.length, 0);
});

test('上游限流保留等待时间，读取短暂失败可重试，上传不重复发送', async t => {
  const { request, seed, upload } = fixture(t);
  seed();
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({ parameters: { retry_after: 30 } }, { status: 429 });
  };
  const res = await request(path);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('Retry-After'), '30');
  assert.equal(calls, 1);
  globalThis.fetch = async () => { calls++; return new Response(null, { status: 503 }); };
  assert.equal((await request(path)).status, 502);
  assert.equal(calls, 4);
  assert.equal((await upload(new File(['GIF89a...'], 'test.gif'))).status, 502);
  assert.equal(calls, 5);
});
