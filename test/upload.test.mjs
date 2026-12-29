import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import worker from '../_worker.js';

const origin = 'https://media.test';

// 运行首页实际下发的脚本，只模拟交互需要的浏览器接口。请求何时完成由各用例控制。
async function uploadPage() {
  const request = new Request(origin, { headers: { Authorization: 'Basic ' + btoa('user:pw') } });
  const response = await worker.fetch(request, {
    DOMAIN: 'media.test', ENABLE_AUTH: true, USERNAME: 'user', PASSWORD: 'pw'
  });
  const script = (await response.text()).match(/<script>([\s\S]*?)<\/script>/)[1];
  const uploads = [];
  const checks = [];
  const elements = new Map();
  const storage = new Map();

  function element() {
    const children = new Map();
    return {
      style: {}, children: [], classList: { add() {}, remove() {}, toggle() {} },
      addEventListener(name, fn) { this[name] = fn; },
      appendChild(child) { this.children.push(child); },
      replaceChildren() { this.children = []; },
      querySelector(key) {
        if (!children.has(key)) children.set(key, element());
        return children.get(key);
      },
      querySelectorAll() { return [this.retry = {}, this.action = {}]; },
      setAttribute() {}, remove() { this.removed = true; }
    };
  }
  function get(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  }
  class Transfer {
    upload = {};
    open() {}
    send() { uploads.push(this); }
    abort() { this.aborted = true; this.onabort(); this.onloadend(); }
    complete(path) {
      this.status = 200;
      this.responseText = JSON.stringify({ data: origin + path });
      this.onload();
      this.onloadend();
    }
  }
  runInNewContext(script, {
    URL, File, FormData, crypto, AbortController, XMLHttpRequest: Transfer,
    window: { addEventListener() {} },
    document: {
      getElementById: get, createElement: element, querySelector: get,
      querySelectorAll: () => [], addEventListener() {}
    },
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    fetch(path, options) {
      if (path === '/bing-images') return Promise.resolve(Response.json({ data: [] }));
      assert.equal(options.method, 'HEAD');
      const check = Promise.withResolvers();
      checks.push(check);
      return check.promise;
    },
    requestAnimationFrame() {}, setTimeout() {}, console
  });
  function select(...names) {
    const input = get('fileInput');
    input.files = names.map(name => new File([name], name + '.mp4', { type: 'video/mp4' }));
    input.change();
  }
  return { select, get, checks, uploads, rows: get('taskList').children, links: () => get('fileLink').value };
}

async function until(done) {
  for (let n = 0; n < 200; n++) {
    if (done()) return;
    await pause(5);
  }
  assert.fail('等待上传任务的状态变化超时');
}

test('重复文件共享请求，取消一行不会中止另一行，结果按选择顺序显示', async () => {
  const { select, rows, uploads, links } = await uploadPage();
  select('same', 'same');
  await until(() => rows.some(row => row.querySelector('.task-state').textContent === '等待相同文件'));
  assert.equal(uploads.length, 1);
  rows[0].action.onclick();
  select('other');
  await until(() => uploads.length === 2);
  assert.ok(!uploads[0].aborted);
  uploads[1].complete('/second.mp4');
  uploads[0].complete('/first.mp4');
  await until(() => rows.every(row => row.action.textContent === '移除'));
  assert.equal(rows[0].querySelector('.task-state').textContent, '已取消');
  assert.equal(links(), origin + '/first.mp4\n\n' + origin + '/second.mp4');
});

test('已删除的链接不会混入重传结果，已关闭的历史记录不会覆盖新链接', async () => {
  const { select, get, checks, uploads, links } = await uploadPage();
  select('same');
  await until(() => uploads.length === 1);
  uploads[0].complete('/old.mp4');
  await until(() => links() === origin + '/old.mp4');
  get('viewCacheBtn').click();
  const pending = get('cacheContent').children.at(-1).onclick();
  get('viewCacheBtn').click();
  select('same');
  await until(() => checks.length === 2);
  checks[1].resolve(new Response(null, { status: 404 }));
  await until(() => uploads.length === 2);
  uploads[1].complete('/new.mp4');
  await until(() => links() === origin + '/new.mp4');
  checks[0].resolve(new Response(null));
  await pending;
  assert.equal(links(), origin + '/new.mp4');
});
