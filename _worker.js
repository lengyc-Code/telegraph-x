/*!
MIT License

Copyright (c) 2026 lengyc
Copyright (c) 2024 0-RTT

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

const PROJECT_NAME = 'telegraph-x';

// 文件类型统一用于上传检查、文件选择、响应头和图库预览。文件头检查不代替完整解码。
const MEDIA_TYPES = new Map([
  ['jpg',  { mime: 'image/jpeg', matches: s => s.startsWith('\xff\xd8\xff') }],
  ['png',  { mime: 'image/png', matches: s => s.startsWith('\x89PNG\r\n\x1a\n') }],
  ['gif',  { mime: 'image/gif', matches: s => /^GIF8[79]a/.test(s) }],
  ['webp', { mime: 'image/webp', matches: s => s.startsWith('RIFF') && s.slice(8, 12) === 'WEBP' }],
  ['bmp',  { mime: 'image/bmp', matches: s => s.startsWith('BM') }],
  ['svg',  { mime: 'image/svg+xml', matches: isSvgHeader }],
  ['mp4',  { mime: 'video/mp4', matches: s => s.slice(4, 8) === 'ftyp' }],
  ['avi',  { mime: 'video/x-msvideo', matches: s => s.startsWith('RIFF') && s.slice(8, 12) === 'AVI ' }],
  ['mov',  { mime: 'video/quicktime', matches: s => ['ftyp', 'moov', 'wide', 'mdat', 'free'].includes(s.slice(4, 8)) }],
  ['webm', { mime: 'video/webm', matches: s => s.startsWith('\x1a\x45\xdf\xa3') && s.includes('webm') }]
]);
MEDIA_TYPES.set('jpeg', MEDIA_TYPES.get('jpg'));

const CACHE_CONFIG = {
  HTML: 3600,
  IMAGE: 86400,
  API: 300
};

const MB = 1024 * 1024;
const MAX_UPLOAD_MB = 20;
// 为数据库写入和全局清理预留调用次数，一页可在单次请求中删除。
const PAGE_SIZE = 48;

function isSvgHeader(header) {
  let text = header.replace(/^\xef\xbb\xbf/, '').trimStart();
  // 逐个消费 XML 声明和注释，避免重复匹配同一段注释。
  while (text) {
    const prefix = /^(?:<\?xml[^>]*\?>|<!--[\s\S]*?-->|<!DOCTYPE svg[^>]*>)/i.exec(text);
    if (!prefix) break;
    text = text.slice(prefix[0].length).trimStart();
  }
  return /^<svg(?:[\s>]|\/>)/i.test(text);
}

function mediaHost(value) {
  const host = String(value ?? '').trim();
  if (!host || /[\\/?#@\s]/.test(host)) return null;
  try {
    return new URL('https://' + host).host;
  } catch {
    return null;
  }
}

function extractConfig(env) {
  const size = Number(env.MAX_SIZE_MB);
  return {
    domain: mediaHost(env.DOMAIN),
    database: env.DATABASE,
    uploadUsername: env.UPLOAD_USERNAME,
    uploadPassword: env.UPLOAD_PASSWORD,
    zoneId: env.CF_ZONE_ID,
    purgeToken: env.CF_PURGE_TOKEN,
    username: env.USERNAME,
    password: env.PASSWORD,
    adminPath: env.ADMIN_PATH || 'admin',
    enableAuth: !['', 'false', '0'].includes(String(env.ENABLE_AUTH ?? '').trim().toLowerCase()),
    tgBotToken: env.TG_BOT_TOKEN,
    tgChatId: env.TG_CHAT_ID,
    maxSize: (Number.isInteger(size) && size > 0 ? Math.min(size, MAX_UPLOAD_MB) : MAX_UPLOAD_MB) * MB
  };
}

function createCachedResponse(body, contentType, cacheMaxAge) {
  return new Response(body, {
    headers: {
      'Content-Type': contentType,
      'Cache-Control': `public, max-age=${cacheMaxAge}`,
      'CDN-Cache-Control': `public, max-age=${cacheMaxAge}`
    }
  });
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store'
    }
  });
}

function unauthorizedResponse() {
  return new Response('Unauthorized', {
    status: 401,
    headers: { 'WWW-Authenticate': `Basic realm="${PROJECT_NAME}", charset="UTF-8"` }
  });
}

function getFileExtension(url) {
  try {
    const pathname = new URL(url, 'https://x').pathname;
    const dot = pathname.lastIndexOf('.');
    return dot > 0 ? pathname.slice(dot + 1).toLowerCase() : '';
  } catch {
    return '';
  }
}

function getContentType(extension) {
  return MEDIA_TYPES.get(extension)?.mime || 'application/octet-stream';
}

function escapeHtml(text) {
  const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(text).replace(/[&<>"']/g, m => map[m]);
}

function authenticate(request, username, password) {
  if (!username || !password) return false;
  const authHeader = request.headers.get('Authorization');
  if (!authHeader || !authHeader.startsWith('Basic ')) return false;
  try {
    const bytes = Uint8Array.from(atob(authHeader.slice(6)), c => c.charCodeAt(0));
    const credentials = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const separator = credentials.indexOf(':');
    return separator > 0 && credentials.slice(0, separator) === username
      && credentials.slice(separator + 1) === password;
  } catch {
    return false;
  }
}

function canUpload(request, config) {
  return !config.enableAuth || authenticate(request, config.username, config.password)
    || authenticate(request, config.uploadUsername, config.uploadPassword);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function writeCache(key, response, database) {
  await caches.default.put(key, response);
  if (!database) return;
  // 下载途中可能已删除该文件。仅在写入完成后核对映射，命中时不查库。
  let exists;
  try {
    const path = new URL(key.url).pathname;
    exists = await database.prepare('SELECT 1 FROM media WHERE path = ?').bind(path).first();
  } finally {
    if (!exists) await caches.default.delete(key);
  }
}

function cacheResponse(ctx, key, response, database) {
  ctx.waitUntil(writeCache(key, response.clone(), database).catch(() => {
    console.warn('缓存写入或核对失败', key.url);
  }));
  return response;
}

async function readCache(key) {
  try {
    return await caches.default.match(key);
  } catch {
    console.warn('缓存读取失败', key.url);
  }
}

// 分块传输可能没有 Content-Length。限制解析器实际接收的字节，超限时立即停止读取。
async function readPayload(request, method, limit) {
  if (Number(request.headers.get('Content-Length')) > limit) return { tooLarge: true };
  if (!request.body) return {};
  const reader = request.body.getReader();
  let size = 0;
  const stream = new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) return controller.close();
      size += value.byteLength;
      if (size > limit) {
        controller.error(new RangeError('请求体过大'));
        return reader.cancel();
      }
      controller.enqueue(value);
    },
    cancel(reason) { return reader.cancel(reason); }
  });
  const body = new Response(stream, { headers: request.headers });
  try {
    return { value: await body[method]() };
  } catch {
    return { tooLarge: size > limit };
  }
}

export default {
  async fetch(request, env, ctx) {
    try {
      const urlObj = new URL(request.url);
      const pathname = urlObj.pathname.replace(/\/+$/, '') || '/';
      const config = extractConfig(env);
      const write = pathname === '/upload' || pathname === '/delete-images';
      if (write ? request.method !== 'POST' : !['GET', 'HEAD'].includes(request.method)) {
        return new Response('Method Not Allowed', {
          status: 405, headers: { Allow: write ? 'POST' : 'GET, HEAD' }
        });
      }

      switch (pathname) {
        case '/':
          return await handleRootRequest(request, config, ctx);
        case `/${config.adminPath}`:
          return await handleAdminRequest(request, config);
        case '/upload':
          return await handleUploadRequest(request, config);
        case '/bing-images':
          return await handleBingImagesRequest(urlObj.origin, ctx);
        case '/delete-images':
          return await handleDeleteImagesRequest(request, config);
        default:
          if (!/^\/[^/]+\.[a-z0-9]+$/i.test(urlObj.pathname) || !MEDIA_TYPES.has(getFileExtension(request.url))) {
            return new Response('资源不存在', { status: 404 });
          }
          return await handleImageRequest(request, config, ctx);
      }
    } catch (err) {
      console.error('Unhandled error:', err && err.stack || err);
      return jsonResponse({ error: 'Internal Server Error' }, 500);
    }
  }
};

async function fetchMediaData(database, limit, offset) {
  const result = await database.prepare('SELECT path, created_at FROM media ORDER BY created_at DESC, path DESC LIMIT ? OFFSET ?')
    .bind(limit, offset).all();
  return result.results;
}

async function telegramRequest(config, method, options = {}) {
  const attempts = method.startsWith('getFile?') ? 3 : 1;
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${config.tgBotToken}/${method}`, {
        ...options,
        signal: AbortSignal.timeout(attempts > 1 ? 8000 : 100000)
      });
      const data = await response.json().catch(() => null);
      if (response.ok && data?.ok && data.result) return { result: data.result };
      const status = data?.error_code || response.status;
      if (status === 429) {
        const seconds = Number(data?.parameters?.retry_after) || 1;
        if (i + 1 < attempts && seconds <= 3 && seconds > 0) {
          await sleep(seconds * 1000);
          continue;
        }
        const error = jsonResponse({ error: '请求频繁，请稍后重试' }, 429);
        error.headers.set('Retry-After', String(Math.max(1, Math.ceil(seconds))));
        return { error };
      }
      if (status >= 400 && status < 500) break;
    } catch {
      // 只重试读取，避免记录带有令牌的上游 URL。
    }
    if (i + 1 < attempts) await sleep(250 * 2 ** i);
  }
  return { error: jsonResponse({ error: 'Telegram 服务请求失败' }, 502) };
}

async function handleUploadRequest(request, config) {
  if (!canUpload(request, config)) {
    return unauthorizedResponse();
  }
  if (!config.domain || typeof config.database?.prepare !== 'function' || !config.tgBotToken || !config.tgChatId) {
    return jsonResponse({ error: '上传配置不完整，请检查域名、数据库和 Telegram 配置' }, 500);
  }

  // multipart 边界和文件名也计入请求长度，解析后仍需验证实际文件大小。
  const tooLarge = () => jsonResponse({ error: `文件大小超过${config.maxSize / MB}MB限制` }, 413);
  const form = await readPayload(request, 'formData', config.maxSize + 64 * 1024);
  if (form.tooLarge) return tooLarge();
  if (!form.value) return jsonResponse({ error: '无法解析上传表单' }, 400);
  const file = form.value.get('file');
  if (!file || typeof file === 'string' || !file.size) return jsonResponse({ error: '缺少文件或文件为空' }, 400);
  if (file.size > config.maxSize) return tooLarge();

  try {
    const originalName = file.name || '';
    const dotIndex = originalName.lastIndexOf('.');
    const ext = dotIndex > 0 ? originalName.slice(dotIndex + 1).toLowerCase() : '';
    const type = MEDIA_TYPES.get(ext);
    if (!type) return jsonResponse({ error: '不支持的文件类型: ' + (ext || '未知') }, 415);
    const header = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
    if (!type.matches(String.fromCharCode(...header))) {
      return jsonResponse({ error: '文件内容与扩展名不符' }, 415);
    }
    const uploadFormData = new FormData();
    uploadFormData.append('chat_id', config.tgChatId);
    uploadFormData.append('document', file, file.name);
    uploadFormData.append('disable_content_type_detection', 'true');

    // sendDocument 可能已创建消息，超时后不能盲目重发。
    const response = await telegramRequest(config, 'sendDocument', { method: 'POST', body: uploadFormData });
    if (response.error) return response.error;
    const result = response.result;
    const fileId = result.document?.file_id || result.video?.file_id || result.animation?.file_id || result.sticker?.file_id;
    if (!fileId) return jsonResponse({ error: 'Telegram 未返回文件 ID' }, 502);

    const timestamp = Date.now();
    const path = `/${timestamp}-${crypto.randomUUID()}.${ext}`;
    await config.database.prepare(
      'INSERT INTO media (path, file_id, message_id, file_size, mime_type, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(path, fileId, result.message_id ?? null, file.size, type.mime, timestamp).run();
    return jsonResponse({ data: `https://${config.domain}${path}` });
  } catch (error) {
    console.error('上传记录写入失败', error.name);
    return jsonResponse({ error: '保存上传记录失败' }, 500);
  }
}

// 仅支持单段。多段或不符合规范的 Range 按普通 GET 处理。
function parseRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(size) || size <= 0) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return { start, end, size };
}

function unsatisfiable(size) {
  return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
}

// 只接受与文件元数据和请求区间相符的响应，并取得实际应返回的长度。
function mediaLength(response, range, size) {
  if (!response.body) return null;
  const contentRange = response.headers.get('Content-Range');
  if (response.status === 200 && !contentRange) return size;
  if (response.status !== 206 || !range) return null;
  const part = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(contentRange);
  if (!part) return null;
  const [start, end, total] = part.slice(1).map(Number);
  if (total !== size || start !== range.start || end < start || end > range.end) return null;
  return end - start + 1;
}

// 上游忽略 Range 时逐块跳过前缀，读完所需字节即停止下载。
function partialResponse(response, range) {
  const { start, end, size } = range;
  const reader = response.body.getReader();
  let offset = 0;
  const body = new ReadableStream({
    async pull(controller) {
      while (offset <= end) {
        const { value, done } = await reader.read();
        if (done) throw new Error('文件流提前结束');
        const previous = offset;
        offset += value.byteLength;
        if (offset <= start) continue;
        controller.enqueue(value.subarray(Math.max(0, start - previous), end + 1 - previous));
        if (offset > end) {
          controller.close();
          await reader.cancel();
        }
        return;
      }
    },
    cancel(reason) { return reader.cancel(reason); }
  });
  const headers = new Headers(response.headers);
  headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
  // Workers 会忽略手填的 Content-Length，固定长度流让运行时生成正确的响应头。
  const length = end - start + 1;
  headers.set('Content-Length', String(length));
  return new Response(body.pipeThrough(new FixedLengthStream(length)), { status: 206, headers });
}

function clientMedia(response) {
  const result = new Response(response.body, response);
  result.headers.set('Cache-Control', 'public, max-age=0, must-revalidate');
  result.headers.delete('Cache-Tag');
  result.headers.delete('CDN-Cache-Control');
  return result;
}

async function handleImageRequest(request, config, ctx) {
  if (!config.domain) return jsonResponse({ error: '请检查 DOMAIN 配置' }, 500);
  const url = new URL(request.url);
  const ext = getFileExtension(url.pathname);
  const requestedUrl = `https://${config.domain}${url.pathname}`;
  const cacheKey = new Request(requestedUrl);
  const rangeHeader = request.headers.get('Range');
  const range = /^bytes=(?:\d+-\d*|-\d+)$/i.test(rangeHeader) ? rangeHeader : null;

  // HEAD 直接核对映射，避免历史记录恢复已删除的链接。
  if (request.method === 'GET') {
    const matchKey = range ? new Request(cacheKey, { headers: { Range: range } }) : cacheKey;
    const cached = await readCache(matchKey);
    if (cached) {
      const part = range && cached.status === 200 && parseRange(range, Number(cached.headers.get('Content-Length')));
      if (part && part.start > part.end) {
        cached.body?.cancel().catch(() => {});
        return unsatisfiable(part.size);
      }
      return clientMedia(part ? partialResponse(cached, part) : cached);
    }
  }
  const result = await config.database.prepare('SELECT file_id, file_size, mime_type FROM media WHERE path = ?')
    .bind(url.pathname).first();
  if (!result) return new Response(null, { status: 404 });
  if (request.method === 'HEAD') {
    return new Response(null, { headers: {
      'Content-Type': result.mime_type,
      'Content-Length': String(result.file_size),
      'Cache-Control': 'no-store',
      'Accept-Ranges': 'bytes'
    } });
  }

  const knownRange = parseRange(range, result.file_size);
  if (knownRange && knownRange.start > knownRange.end) return unsatisfiable(result.file_size);
  const info = await telegramRequest(config, 'getFile?file_id=' + encodeURIComponent(result.file_id));
  if (info.error) return info.error;
  const filePath = info.result.file_path;
  if (!filePath) return new Response('获取文件路径失败', { status: 502 });
  let response;
  try {
    response = await fetch(`https://api.telegram.org/file/bot${config.tgBotToken}/${filePath}`, {
      headers: range ? { Range: range } : {},
      signal: AbortSignal.timeout(100000)
    });
  } catch {
    return new Response('文件服务暂时不可用', { status: 502 });
  }
  const length = mediaLength(response, knownRange, result.file_size);
  const declared = response.headers.get('Content-Length');
  if (!length || (declared !== null && Number(declared) !== length)) {
    response.body?.cancel().catch(() => {});
    if (response.status === 416 && range) return unsatisfiable(result.file_size);
    return new Response('获取文件内容失败', { status: 502 });
  }

  const headers = new Headers({
    'Content-Type': result.mime_type,
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes'
  });
  for (const name of ['Content-Length', 'Content-Range', 'Last-Modified', 'ETag']) {
    if (response.headers.has(name)) headers.set(name, response.headers.get(name));
  }
  if (ext === 'svg') {
    headers.set('Content-Disposition', 'attachment');
    headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
  } else {
    headers.set('Content-Disposition', 'inline');
  }

  // 未声明长度的完整响应也要保持定长，才能对缓存命中的视频进行分段读取。
  const body = declared === null && !(knownRange && response.status === 200)
    ? response.body.pipeThrough(new FixedLengthStream(length))
    : response.body;
  headers.set('Content-Length', String(length));
  const media = new Response(body, { status: response.status, headers });
  if (media.status === 206) return clientMedia(media);
  if (knownRange) return clientMedia(partialResponse(media, knownRange));

  const ttl = config.zoneId && config.purgeToken ? CACHE_CONFIG.IMAGE : 300;
  media.headers.set('Cache-Control', `public, max-age=${ttl}`);
  media.headers.set('Cache-Tag', mediaTag(requestedUrl));
  return clientMedia(cacheResponse(ctx, cacheKey, media, config.database));
}

function mediaTag(url) {
  return 'media-' + encodeURIComponent(new URL(url).pathname);
}

async function purgeMedia(urls, config) {
  const local = await Promise.allSettled(urls.map(url => caches.default.delete(new Request(url))));
  if (local.some(item => item.status === 'rejected')) console.warn('部分本地缓存清理失败');
  if (!config.zoneId || !config.purgeToken) {
    return '未配置全局清理，其他节点可能在缓存过期前继续提供文件。';
  }
  try {
    const response = await fetch(`https://api.cloudflare.com/client/v4/zones/${config.zoneId}/purge_cache`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + config.purgeToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tags: urls.map(mediaTag) }),
      signal: AbortSignal.timeout(10000)
    });
    if (response.ok && (await response.json()).success) return;
  } catch {}
  console.warn('全局缓存清理未确认');
  return '全局缓存清理未确认，请检查 Cloudflare 配置并重试清理。';
}

async function handleDeleteImagesRequest(request, config) {
  if (!authenticate(request, config.username, config.password)) {
    return unauthorizedResponse();
  }
  if (!config.domain) return jsonResponse({ error: '请检查 DOMAIN 配置' }, 500);

  const { value: keys, tooLarge } = await readPayload(request, 'json', 64 * 1024);
  if (tooLarge) return jsonResponse({ error: '删除请求过大' }, 413);
  if (!Array.isArray(keys) || !keys.length || keys.length > PAGE_SIZE) {
    return jsonResponse({ error: `每次需选择 1 至 ${PAGE_SIZE} 项` }, 400);
  }
  const keysToDelete = [...new Set(keys)];
  if (!keysToDelete.every(url => {
    if (typeof url !== 'string' || !url.startsWith(`https://${config.domain}/`)) return false;
    const parsed = new URL(url);
    return parsed.origin + parsed.pathname === url && MEDIA_TYPES.has(getFileExtension(url));
  })) {
    return jsonResponse({ error: '包含无效的文件地址' }, 400);
  }
  try {
    const placeholders = keysToDelete.map(() => '?').join(',');
    const result = await config.database.prepare(`DELETE FROM media WHERE path IN (${placeholders})`)
      .bind(...keysToDelete.map(url => new URL(url).pathname)).run();
    const deleted = result.meta.changes;
    const warning = await purgeMedia(keysToDelete, config);
    return jsonResponse({
      deleted, warning, message: deleted ? `已删除 ${deleted} 项` : '未找到要删除的项'
    }, deleted ? 200 : 404);
  } catch (error) {
    console.error('删除失败:', error);
    return jsonResponse({ error: '删除失败' }, 500);
  }
}

async function handleBingImagesRequest(origin, ctx) {
  const cacheKey = new Request(origin + '/bing-images');
  const cachedResponse = await readCache(cacheKey);
  if (cachedResponse) return cachedResponse;

  const res = await fetch('https://cn.bing.com/HPImageArchive.aspx?format=js&idx=0&n=5', {
    signal: AbortSignal.timeout(6000)
  });
  if (!res.ok) {
    return new Response('请求 Bing API 失败', { status: res.status });
  }

  const bingData = await res.json();
  const images = bingData.images.map(image => ({
    url: `https://cn.bing.com${image.url}`
  }));

  const response = createCachedResponse(
    JSON.stringify({ status: true, message: '操作成功', data: images }),
    'application/json',
    CACHE_CONFIG.API
  );
  return cacheResponse(ctx, cacheKey, response);
}

// 两个页面共用的浏览器脚本。保留单文件部署，无需打包工具。
const LINK_HELPERS = String.raw`
    function deletionChannel() {
      try {
        return new BroadcastChannel('${PROJECT_NAME}-deleted');
      } catch {
        return null;
      }
    }

    function formatLinks(urls, format) {
      return urls.map(url => {
        if (format === 'markdown') return '![image](' + url + ')';
        if (format === 'bbcode') return '[img]' + url + '[/img]';
        return url;
      }).join('\n\n');
    }

    async function copyToClipboard(text) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;top:0;opacity:0';
        document.body.appendChild(ta);
        try {
          ta.select();
          return document.execCommand('copy');
        } catch {
          return false;
        } finally {
          ta.remove();
        }
      }
    }
`;

async function handleRootRequest(request, config, ctx) {
  if (!canUpload(request, config)) {
    return unauthorizedResponse();
  }

  const urlObj = new URL(request.url);
  const cacheKey = new Request(`${urlObj.origin}/?limit=${config.maxSize}&host=${encodeURIComponent(config.domain)}`);
  const cached = !config.enableAuth && await readCache(cacheKey);
  if (cached) return cached;

  const response = createCachedResponse(`
<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="description" content="${PROJECT_NAME} 是基于 Cloudflare Workers 和 Telegram 的图床，支持批量上传图片和视频，复制直链、Markdown 或 BBCode。">
<meta name="keywords" content="${PROJECT_NAME},图床,图片上传,视频托管,Cloudflare Workers,Telegram">
<title>${PROJECT_NAME} 图床 · 图片与视频上传</title>
<link rel="icon" href="data:,">
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    justify-content: center;
    align-items: center;
    padding: 20px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    position: relative;
  }
  [hidden] { display: none !important; }

  .background {
    position: fixed;
    top: 0; left: 0;
    width: 100%; height: 100%;
    background-size: cover;
    background-position: center;
    z-index: -1;
    transition: opacity 1s ease-in-out;
    opacity: 1;
  }

  .card {
    background: rgba(255, 255, 255, 0.92);
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
    border: none;
    border-radius: 16px;
    box-shadow: 0 8px 32px rgba(0, 0, 0, 0.12);
    padding: 30px;
    width: 100%;
    max-width: 480px;
    text-align: center;
    position: relative;
  }

  .card-header {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-bottom: 20px;
  }
  .title {
    margin-right: auto;
    font-size: 28px;
    font-weight: 700;
    background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
    -webkit-background-clip: text;
    background-clip: text;
    -webkit-text-fill-color: transparent;
    letter-spacing: 0.5px;
  }

  .compression-switch {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 0;
    color: #565f79;
    font-size: 14px;
    white-space: nowrap;
    cursor: pointer;
  }
  .compression-switch input {
    appearance: none;
    width: 36px;
    height: 20px;
    margin: 0;
    padding: 3px;
    border-radius: 10px;
    background: #8992a6;
    cursor: pointer;
  }
  .compression-switch input::before {
    content: '';
    display: block;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: #fff;
  }
  .compression-switch input:checked { background: #667eea; }
  .compression-switch input:checked::before { transform: translateX(16px); }
  .compression-switch input:focus-visible { outline: 2px solid #667eea; outline-offset: 2px; }
  @media (prefers-reduced-motion: no-preference) {
    .compression-switch input { transition: background-color 0.2s ease; }
    .compression-switch input::before { transition: transform 0.2s ease; }
  }
  @media (forced-colors: active) {
    .compression-switch input { appearance: auto; }
    .compression-switch input::before { content: none; }
  }

  .icon-btn {
    background: none;
    border: none;
    color: rgba(102, 126, 234, 0.5);
    cursor: pointer;
    padding: 4px;
    transition: all 0.3s ease;
    display: flex;
    align-items: center;
  }
  .icon-btn:hover { color: #667eea; transform: scale(1.1); }
  .icon-btn:focus-visible { outline: 2px solid #667eea; outline-offset: 2px; border-radius: 6px; }
  .icon-btn svg { width: 22px; height: 22px; display: block; }

  .upload-area {
    display: block;
    position: relative;
    border: 2px dashed #667eea;
    border-radius: 12px;
    background: rgba(102, 126, 234, 0.05);
    padding: 30px 20px;
    cursor: pointer;
    transition: all 0.3s ease;
    text-align: center;
  }
  .upload-area:hover {
    border-color: #764ba2;
    background: rgba(102, 126, 234, 0.1);
  }
  .upload-area.dragover {
    border-color: #764ba2;
    background: rgba(102, 126, 234, 0.18);
    transform: scale(1.01);
  }
  .upload-area:focus-within {
    outline: 2px solid #667eea;
    outline-offset: 2px;
  }
  .upload-area svg.upload-icon {
    width: 40px; height: 40px;
    color: #667eea;
    margin-bottom: 10px;
  }
  .upload-text { color: #667eea; font-size: 15px; font-weight: 500; }
  .upload-sub { color: #999; font-size: 12px; margin-top: 6px; }

  .upload-area input[type="file"] {
    position: absolute;
    width: 1px; height: 1px;
    padding: 0; margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    border: 0;
  }

  .upload-hint {
    color: #999;
    font-size: 14px;
    margin-top: 15px;
    line-height: 1.6;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
  }
  .upload-hint svg { width: 16px; height: 16px; color: #667eea; flex-shrink: 0; }

  .form-group { margin-top: 20px; }

  .btn {
    display: inline-block;
    padding: 8px 16px;
    border: none;
    border-radius: 8px;
    font-size: 14px;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.3s ease;
    font-family: inherit;
    margin: 0 4px;
  }
  .btn:focus-visible { outline: 2px solid #667eea; outline-offset: 2px; }
  .btn-light { background: #f0f2f8; color: #555; }
  .btn-light:hover { background: #e0e4f0; transform: translateY(-2px); }

  .link-textarea {
    width: 100%;
    padding: 10px 12px;
    border: 1px solid #e4e8f0;
    border-radius: 8px;
    font-size: 13px;
    font-family: inherit;
    resize: none;
    max-height: 200px;
    overflow-y: hidden;
    outline: none;
    transition: border-color 0.2s;
    color: #333;
    background: #fff;
  }
  .link-textarea:focus { border-color: #667eea; }

  .upload-progress { display: none; margin-top: 15px; text-align: center; }
  .upload-progress.show { display: block; }
  .progress-text { font-size: 14px; font-weight: 500; color: #667eea; letter-spacing: 0.5px; }

  .task-list { display: grid; gap: 10px; margin-top: 12px; text-align: left; }
  .task {
    display: grid;
    grid-template-columns: 44px minmax(0, 1fr) auto;
    gap: 10px;
    align-items: center;
    padding: 10px;
    border-radius: 12px;
    background: #f2f4fc;
    font-size: 13px;
  }
  .task-preview { display: grid; place-items: center; height: 44px; border-radius: 8px; color: #5969b7; background: #e3e7fb; overflow: hidden; }
  .task-preview img { width: 44px; height: 44px; object-fit: cover; }
  .task-name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .task-state { color: #52597a; font-size: 12px; overflow-wrap: anywhere; }
  .task.failed .task-state { color: #ad2937; }
  .task progress { display: block; width: 100%; height: 6px; accent-color: #667eea; }
  .task-actions { display: grid; gap: 3px; }
  .task-actions button, .history-actions button { color: #41569c; background: none; border: 0; cursor: pointer; padding: 5px; }
  .history-actions { display: flex; justify-content: space-between; align-items: center; }
  .cache-item { width: 100%; border: 0; text-align: left; }
  .upload-options { display: flex; align-items: center; justify-content: center; margin-top: 12px; font-size: 13px; color: #565f79; gap: 6px; }
  .upload-options input { accent-color: #667eea; }

  .cache-content {
    margin-top: 20px;
    max-height: 250px;
    overflow-y: auto;
    border-radius: 8px;
  }
  .cache-item {
    display: block;
    cursor: pointer;
    border-radius: 8px;
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.08);
    transition: all 0.3s ease;
    text-align: left;
    padding: 12px 15px;
    margin-bottom: 8px;
    background: #fff;
    border: 1px solid rgba(102, 126, 234, 0.1);
    font-size: 13px;
    color: #555;
    word-break: break-all;
  }
  .cache-item:hover {
    background: rgba(102, 126, 234, 0.05);
    border-color: rgba(102, 126, 234, 0.3);
    transform: translateX(5px);
  }
  .cache-empty {
    text-align: center;
    color: #999;
    padding: 20px;
    font-size: 14px;
  }

  .project-link {
    font-size: 14px;
    text-align: center;
    margin-top: 15px;
    margin-bottom: 0;
    color: #999;
    line-height: 1.6;
  }
  .project-link a { color: #667eea; text-decoration: none; transition: color 0.3s ease; }
  .project-link a:hover { color: #764ba2; text-decoration: underline; }

  .toast-container {
    position: fixed;
    top: 20px;
    right: 20px;
    z-index: 9999;
    display: flex;
    flex-direction: column;
    gap: 10px;
    pointer-events: none;
  }
  .toast {
    background: rgba(50, 50, 50, 0.95);
    color: #fff;
    padding: 12px 20px;
    border-radius: 8px;
    font-size: 14px;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.15);
    opacity: 0;
    transform: translateX(20px);
    transition: opacity 0.3s ease, transform 0.3s ease;
    max-width: 320px;
    word-break: break-word;
    line-height: 1.5;
  }
  .toast-show { opacity: 1; transform: translateX(0); }
  .toast-success { background: linear-gradient(135deg, #52c41a 0%, #389e0d 100%); }
  .toast-error   { background: linear-gradient(135deg, #ff4d4f 0%, #d9363e 100%); }
  .toast-info    { background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); }
  .toast-warning { background: linear-gradient(135deg, #faad14 0%, #d48806 100%); }

  @media (max-width: 768px) {
    .card { padding: 20px; border-radius: 12px; }
    .title { font-size: 24px; }
    .icon-btn svg { width: 20px; height: 20px; }
    .toast-container { top: 10px; right: 10px; left: 10px; }
    .toast { max-width: none; }
  }
  @media (max-width: 420px) {
    body { padding: 12px; }
    .card-header { gap: 8px; }
    .title { font-size: 5.5vw; letter-spacing: normal; }
  }
</style>
</head>
<body>
  <div class="background" id="bg1"></div>
  <div class="background" id="bg2" style="opacity: 0;"></div>

  <div class="card">
    <div class="card-header">
      <div class="title">${PROJECT_NAME} 图床</div>
      <label class="compression-switch" title="上传前压缩图片">
        压缩
        <input type="checkbox" role="switch" id="enableCompression" checked>
      </label>
      <button type="button" class="icon-btn" id="viewCacheBtn" title="查看历史记录" aria-label="查看历史记录">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="10"/>
          <polyline points="12 6 12 12 16 14"/>
        </svg>
      </button>
    </div>

    <label class="upload-area" id="uploadArea">
      <svg class="upload-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
        <polyline points="17 8 12 3 7 8"/>
        <line x1="12" y1="3" x2="12" y2="15"/>
      </svg>
      <div class="upload-text">点击选择文件 / 拖拽到此处</div>
      <div class="upload-sub">支持多文件 · Ctrl+V 粘贴</div>
      <input type="file" id="fileInput" accept="${Array.from(MEDIA_TYPES.keys(), ext => '.' + ext).join(',')}" multiple aria-label="选择要上传的文件">
    </label>

    <div class="upload-hint">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="10"/>
        <line x1="12" y1="16" x2="12" y2="12"/>
        <line x1="12" y1="8" x2="12.01" y2="8"/>
      </svg>
      <span>单文件上限 ${config.maxSize / MB} MB · 最多同时处理 4 个文件</span>
    </div>
    <label class="upload-options"><input type="checkbox" id="forceUpload">重新上传，跳过历史记录</label>

    <div class="form-group" id="formatButtons" hidden>
      <button type="button" class="btn btn-light" data-format="url">URL</button>
      <button type="button" class="btn btn-light" data-format="bbcode">BBCode</button>
      <button type="button" class="btn btn-light" data-format="markdown">Markdown</button>
    </div>

    <div class="form-group" id="linkGroup" hidden>
      <textarea class="link-textarea" id="fileLink" readonly placeholder="上传成功后的链接会显示在这里"></textarea>
    </div>

    <div class="upload-progress" id="uploadProgress">
      <div class="progress-text" id="progressText">上传中... 0%</div>
    </div>

    <div class="task-list" id="taskList"></div>
    <div class="cache-content" id="cacheContent" hidden></div>

    <p class="project-link">
      由 <a href="https://github.com/lengyc-Code/telegraph-x" target="_blank" rel="noopener noreferrer">lengyc</a> 维护
      · <a href="https://opensource.org/license/mit" target="_blank" rel="noopener noreferrer">MIT 许可证</a>
    </p>
  </div>

  <div class="toast-container" id="toastContainer" role="status" aria-live="polite"></div>

  <script>
  (function () {
    'use strict';

    let historyLink;
    let historyRequest;
    const tasks = new Set();
    let currentFormat = 'url';
    let compressionTail = Promise.resolve();
    let isCacheVisible = false;
    const maxSize = ${config.maxSize};
    const mediaOrigin = ${JSON.stringify('https://' + config.domain)};
    const extensions = ${JSON.stringify([...MEDIA_TYPES.keys()])};
    let uploadCache = readHistory();
    const pending = new Map();
    const queue = [];
    let active = 0;

    function showToast(message, type, duration) {
      type = type || 'info';
      duration = duration === undefined ? 2500 : duration;
      const container = document.getElementById('toastContainer');
      const el = document.createElement('div');
      el.className = 'toast toast-' + type;
      el.textContent = message;
      container.appendChild(el);
      requestAnimationFrame(function () { el.classList.add('toast-show'); });

      let timer = null;
      let closed = false;
      function close() {
        if (closed) return;
        closed = true;
        if (timer) clearTimeout(timer);
        el.classList.remove('toast-show');
        setTimeout(function () { el.remove(); }, 300);
      }
      if (duration > 0) timer = setTimeout(close, duration);
      return { close: close };
    }

    async function fetchBingImages() {
      try {
        const res = await fetch('/bing-images');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        return (data.data || []).map(function (i) { return i.url; });
      } catch (e) {
        console.error('获取Bing背景图片失败:', e);
        return [];
      }
    }

    async function setBackgroundImages() {
      const images = await fetchBingImages();
      if (images.length === 0) return;
      const bg1 = document.getElementById('bg1');
      const bg2 = document.getElementById('bg2');
      bg1.style.backgroundImage = 'url(' + images[0] + ')';
      bg1.style.opacity = 1;
      bg2.style.opacity = 0;
      let index = 0;
      let currentBg = bg1;
      let nextBg = bg2;
      setInterval(function () {
        index = (index + 1) % images.length;
        nextBg.style.backgroundImage = 'url(' + images[index] + ')';
        nextBg.style.opacity = 0;
        setTimeout(function () {
          nextBg.style.opacity = 1;
          currentBg.style.opacity = 0;
        }, 50);
        setTimeout(function () {
          const tmp = currentBg;
          currentBg = nextBg;
          nextBg = tmp;
        }, 1000);
      }, 5000);
    }

    function readHistory() {
      const records = new Map();
      try {
        const saved = JSON.parse(localStorage.getItem('uploadCache') || '[]');
        if (Array.isArray(saved)) {
          for (const item of saved.slice(-200)) {
            if (typeof item?.hash !== 'string' || typeof item.url !== 'string') continue;
            try {
              const url = new URL(item.url);
              if (url.origin === mediaOrigin && url.pathname.indexOf('/', 1) < 0
                && extensions.includes(url.pathname.split('.').pop().toLowerCase())) records.set(item.hash, item);
            } catch {}
          }
        }
      } catch {
        console.warn('历史记录不可用');
      }
      return records;
    }

    function persistHistory() {
      while (uploadCache.size > 200) uploadCache.delete(uploadCache.keys().next().value);
      try {
        localStorage.setItem('uploadCache', JSON.stringify(Array.from(uploadCache.values())));
      } catch {
        console.warn('本地缓存写入失败');
      }
      if (isCacheVisible) renderCacheContent();
    }

    function resetHistorySelection() {
      historyRequest?.abort();
      historyRequest = null;
      historyLink = null;
      updateFileLinkDisplay();
    }

    function forgetLinks(urls) {
      const invalid = new Set(urls);
      const previousSize = uploadCache.size;
      for (const [key, item] of uploadCache) {
        if (invalid.has(item.url)) uploadCache.delete(key);
      }
      for (const task of tasks) {
        if (invalid.has(task.url)) removeTask(task);
      }
      if (invalid.has(historyLink)) resetHistorySelection();
      if (uploadCache.size !== previousSize) persistHistory();
    }

    deletionChannel()?.addEventListener('message', event => {
      if (Array.isArray(event.data)) forgetLinks(event.data);
    });

    window.addEventListener('storage', event => {
      if (event.key !== 'uploadCache' && event.key !== null) return;
      uploadCache = readHistory();
      if (historyLink && !Array.from(uploadCache.values()).some(item => item.url === historyLink)) {
        resetHistorySelection();
      }
      if (isCacheVisible) renderCacheContent();
    });

    async function uploadKey(file, compress) {
      const bytes = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      const digest = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
      return digest + ':' + file.name.split('.').pop().toLowerCase() + ':' + (compress ? 'jpeg-75' : 'original');
    }

    async function cachedLink(key, signal) {
      const item = uploadCache.get(key);
      if (!item) return;
      // 通过当前 Worker 核对路径，以便在上传页与文件域名不同时也能复用。
      const response = await fetch(new URL(item.url).pathname, { method: 'HEAD', cache: 'no-store', signal });
      if (response.ok) return uploadCache.get(key)?.url === item.url ? item.url : undefined;
      if (response.status !== 404) throw new Error('暂时无法核对历史记录，请稍后重试');
      forgetLinks([item.url]);
    }

    function selectedLinks() {
      return [...new Set(Array.from(tasks, task => task.url).filter(Boolean))];
    }

    function displayLinks(urls) {
      const ta = document.getElementById('fileLink');
      ta.value = formatLinks(urls, currentFormat);
      if (!urls.length) return hideButtonsAndTextarea();
      document.getElementById('formatButtons').hidden = false;
      document.getElementById('linkGroup').hidden = false;
      adjustTextareaHeight(ta);
    }

    function updateFileLinkDisplay() {
      displayLinks(historyLink && isCacheVisible ? [historyLink] : selectedLinks());
    }

    function hideButtonsAndTextarea() {
      document.getElementById('formatButtons').hidden = true;
      document.getElementById('linkGroup').hidden = true;
    }

    function adjustTextareaHeight(textarea) {
      textarea.style.height = '1px';
      const h = Math.min(textarea.scrollHeight, 200);
      textarea.style.height = h + 'px';
      textarea.style.overflowY = textarea.scrollHeight > 200 ? 'auto' : 'hidden';
    }

    ${LINK_HELPERS}
    function canCompressPng(header) {
      if (header.byteLength < 33 || ![0, 2].includes(header[25])) return false;
      const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
      // 按 PNG 块长度跳过元数据。注释里的 IDAT 字样不代表像素数据开始。
      for (let offset = 8; offset + 8 <= header.byteLength;) {
        const type = String.fromCharCode(...header.subarray(offset + 4, offset + 8));
        if (type === 'acTL' || type === 'tRNS') return false;
        if (type === 'IDAT') return true;
        offset += 12 + view.getUint32(offset);
      }
      return false;
    }

    async function compressImage(file) {
      if (!window.createImageBitmap) return file;
      // 保留 PNG 中的透明度、调色板和动画。无法确认时保留原文件。
      if (file.type === 'image/png') {
        const header = new Uint8Array(await file.slice(0, 65536).arrayBuffer());
        if (!canCompressPng(header)) return file;
      }
      const bitmap = await createImageBitmap(file);
      const canvas = document.createElement('canvas');
      try {
        const scale = Math.min(1, 4096 / Math.max(bitmap.width, bitmap.height));
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.75));
        if (!blob || blob.size >= file.size) return file;
        const name = file.name.replace(/\\.[^.]+$/, '') || 'image';
        return new File([blob], name + '.jpg', { type: 'image/jpeg' });
      } finally {
        bitmap.close();
        canvas.width = canvas.height = 0;
      }
    }

    function sendFile(file, report, signal) {
      const form = new FormData();
      form.append('file', file, file.name);
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        const abort = () => xhr.abort();
        signal.addEventListener('abort', abort);
        xhr.onloadend = () => signal.removeEventListener('abort', abort);
        xhr.upload.onprogress = event => {
          if (!event.lengthComputable) return;
          const percent = Math.floor(100 * event.loaded / event.total);
          report(percent === 100 ? '服务器处理中' : '上传中 ' + percent + '%', percent);
        };
        xhr.onload = () => {
          let result;
          try { result = JSON.parse(xhr.responseText); } catch {}
          if (xhr.status >= 200 && xhr.status < 300 && result?.data) resolve(result.data);
          else reject(new Error(result?.error || '上传失败 HTTP ' + xhr.status));
        };
        xhr.onabort = () => reject(signal.reason);
        xhr.onerror = () => reject(new Error('网络错误，请检查网络连接'));
        xhr.ontimeout = () => reject(new Error('上传超时，请重试'));
        xhr.open('POST', '/upload');
        xhr.timeout = 120000;
        xhr.send(form);
      });
    }

    function removeTask(task) {
      tasks.delete(task);
      if (task.previewURL) URL.revokeObjectURL(task.previewURL);
      task.row.remove();
      updateFileLinkDisplay();
    }

    function finishTask(task, message, retryable) {
      task.state.textContent = message;
      task.progress.hidden = true;
      task.row.classList.toggle('failed', retryable);
      task.retry.hidden = !retryable;
      task.action.textContent = '移除';
      task.controller = null;
    }

    async function transfer({ file, compress, force }, key, job) {
      const signal = job.controller.signal;
      function report(message, percent = 0) {
        for (const row of job.rows) {
          row.state.textContent = message;
          row.progress.value = percent;
        }
      }
      const cached = !force && await cachedLink(key, signal);
      signal.throwIfAborted();
      if (cached) return { url: cached, payload: file, reused: true };
      let payload = file;
      if (compress) {
        report('等待压缩');
        const work = compressionTail.then(() => {
          signal.throwIfAborted();
          report('正在压缩');
          return compressImage(file);
        });
        compressionTail = work.then(() => {}, () => {});
        payload = await work;
      }
      signal.throwIfAborted();
      report('准备上传');
      const url = await sendFile(payload, report, signal);
      const timestamp = new Date().toLocaleString('zh-CN', { hour12: false });
      uploadCache.delete(key);
      uploadCache.set(key, { hash: key, url, fileName: file.name, timestamp });
      persistHistory();
      return { url, payload };
    }

    // 同一上传可以对应多个任务行。只有最后一行取消时才中止实际请求。
    async function sharedUpload(task, key) {
      const id = task.force ? key + ':force' : key;
      let job = pending.get(id);
      if (!job) {
        job = { controller: new AbortController(), rows: new Set([task]) };
        pending.set(id, job);
        job.result = transfer(task, key, job);
      } else {
        job.rows.add(task);
        task.state.textContent = '等待相同文件';
      }
      const signal = task.controller.signal;
      let onAbort;
      const cancelled = new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        return await Promise.race([job.result, cancelled]);
      } finally {
        signal.removeEventListener('abort', onAbort);
        job.rows.delete(task);
        if (!job.rows.size) {
          pending.delete(id);
          if (signal.aborted) job.controller.abort();
        }
      }
    }

    async function uploadFile(task) {
      const { file, compress, controller } = task;
      const signal = controller.signal;
      if (!file.name.includes('.') || !extensions.includes(file.name.split('.').pop().toLowerCase())) {
        throw new Error('不支持的文件格式');
      }
      if (!file.size || file.size > maxSize) throw new Error('文件为空或超过 ' + maxSize / 1048576 + ' MB');
      task.state.textContent = '正在检查文件';
      const key = await uploadKey(file, compress);
      signal.throwIfAborted();
      const { url, payload, reused } = await sharedUpload(task, key);
      task.url = url;
      task.file = null;
      if (payload.type.startsWith('image/') && payload.type !== 'image/svg+xml') {
        const img = document.createElement('img');
        img.alt = '';
        img.loading = 'lazy';
        img.src = task.previewURL = URL.createObjectURL(payload);
        task.preview.replaceChildren(img);
      }
      finishTask(task, reused ? '已复用历史链接' : '上传成功', false);
      updateFileLinkDisplay();
    }

    function drainQueue() {
      while (active < 4 && queue.length) {
        const task = queue.shift();
        active++;
        uploadFile(task).catch(err => {
          finishTask(task, task.controller?.signal.aborted ? '已取消' : err.message, true);
        }).finally(() => {
          active--;
          drainQueue();
        });
      }
      document.getElementById('uploadProgress').classList.toggle('show', active > 0);
      document.getElementById('progressText').textContent = '处理中 ' + active + ' 个，等待 ' + queue.length + ' 个';
    }

    function enqueue(task) {
      if (historyLink || historyRequest) resetHistorySelection();
      task.controller = new AbortController();
      task.state.textContent = '排队中';
      task.row.classList.remove('failed');
      task.progress.hidden = false;
      task.progress.value = 0;
      task.retry.hidden = true;
      task.action.textContent = '取消';
      queue.push(task);
      drainQueue();
    }

    function handleFiles(files) {
      const enableCompression = document.getElementById('enableCompression').checked;
      for (const file of files) {
        const row = document.createElement('div');
        row.className = 'task';
        row.innerHTML = '<div class="task-preview"></div>' +
          '<div><div class="task-name"></div><span class="task-state"></span><progress max="100" value="0"></progress></div>' +
          '<div class="task-actions"><button type="button" hidden>重试</button><button type="button">取消</button></div>';
        const [retry, action] = row.querySelectorAll('button');
        const task = {
          row, retry, action, file,
          compress: enableCompression && ['image/jpeg', 'image/png', 'image/bmp'].includes(file.type),
          force: document.getElementById('forceUpload').checked,
          preview: row.querySelector('.task-preview'),
          state: row.querySelector('.task-state'),
          progress: row.querySelector('progress')
        };
        task.preview.textContent = file.name.split('.').pop().slice(0, 4).toUpperCase();
        row.querySelector('.task-name').textContent = file.name;
        task.progress.setAttribute('aria-label', file.name);
        retry.onclick = () => enqueue(task);
        action.onclick = () => {
          if (!task.controller) return removeTask(task);
          task.controller.abort();
          task.state.textContent = '正在取消';
          const index = queue.indexOf(task);
          if (index !== -1) {
            queue.splice(index, 1);
            finishTask(task, '已取消', true);
            drainQueue();
          }
        };
        tasks.add(task);
        document.getElementById('taskList').appendChild(row);
        enqueue(task);
      }
    }

    const fileInput = document.getElementById('fileInput');
    fileInput.addEventListener('change', function () {
      const files = Array.from(fileInput.files || []);
      fileInput.value = '';
      if (files.length > 0) handleFiles(files);
    });

    const uploadArea = document.getElementById('uploadArea');
    const card = document.querySelector('.card');

    ['dragenter', 'dragover'].forEach(function (evt) {
      card.addEventListener(evt, function (e) {
        e.preventDefault();
        e.stopPropagation();
        uploadArea.classList.add('dragover');
      });
    });

    ['dragleave', 'drop'].forEach(function (evt) {
      card.addEventListener(evt, function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (evt === 'dragleave' && e.relatedTarget && card.contains(e.relatedTarget)) return;
        uploadArea.classList.remove('dragover');
      });
    });

    card.addEventListener('drop', function (e) {
      const files = e.dataTransfer && e.dataTransfer.files;
      if (files && files.length > 0) handleFiles(Array.from(files));
    });

    document.addEventListener('paste', function (event) {
      const clipboardData = event.clipboardData;
      if (!clipboardData || !clipboardData.items) return;
      const files = [];
      for (let i = 0; i < clipboardData.items.length; i++) {
        const item = clipboardData.items[i];
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length > 0) {
        event.preventDefault();
        handleFiles(files);
      }
    });

    document.querySelectorAll('#formatButtons .btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        currentFormat = btn.dataset.format;
        updateFileLinkDisplay();
        const formatted = document.getElementById('fileLink').value;
        if (!formatted) return;
        copyToClipboard(formatted).then(ok => showToast(ok ? '已复制' : '复制失败', ok ? 'success' : 'error'));
      });
    });

    document.getElementById('viewCacheBtn').addEventListener('click', function () {
      isCacheVisible = !isCacheVisible;
      document.getElementById('cacheContent').hidden = !isCacheVisible;
      resetHistorySelection();
      if (isCacheVisible) renderCacheContent();
    });

    function renderCacheContent() {
      const content = document.getElementById('cacheContent');
      content.replaceChildren();
      if (!uploadCache.size) {
        content.textContent = '暂无记录';
        return;
      }
      const actions = document.createElement('div');
      actions.className = 'history-actions';
      actions.textContent = '本地记录 ' + uploadCache.size + ' 条';
      const clear = document.createElement('button');
      clear.textContent = '清空本地记录';
      clear.onclick = () => {
        if (!confirm('清空本机历史记录？已上传的文件将保留。')) return;
        uploadCache.clear();
        resetHistorySelection();
        persistHistory();
      };
      actions.appendChild(clear);
      content.appendChild(actions);
      for (const item of Array.from(uploadCache.values()).reverse()) {
        const button = document.createElement('button');
        button.className = 'cache-item';
        button.textContent = item.timestamp + ' - ' + item.fileName;
        button.onclick = async () => {
          resetHistorySelection();
          const request = historyRequest = new AbortController();
          try {
            const url = await cachedLink(item.hash, request.signal);
            if (request.signal.aborted) return;
            if (!url) return showToast('链接已失效', 'warning');
            historyLink = url;
            updateFileLinkDisplay();
          } catch (err) {
            if (!request.signal.aborted) showToast('暂时无法核对链接', 'error');
          } finally {
            if (historyRequest === request) historyRequest = null;
          }
        };
        content.appendChild(button);
      }
    }

    setBackgroundImages();
  })();
  </script>
</body>
</html>
  `, 'text/html;charset=UTF-8', CACHE_CONFIG.HTML);

  if (config.enableAuth) {
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.delete('CDN-Cache-Control');
    return response;
  }
  return cacheResponse(ctx, cacheKey, response);
}

async function handleAdminRequest(request, config) {
  if (!authenticate(request, config.username, config.password)) {
    return unauthorizedResponse();
  }
  if (!config.domain) return jsonResponse({ error: '请检查 DOMAIN 配置' }, 500);
  const url = new URL(request.url);
  const requestedPage = Number(url.searchParams.get('page'));
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  return generateAdminPage(config, page);
}

async function generateAdminPage(config, page) {
  const pageSize = PAGE_SIZE;
  const totalCount = await config.database.prepare('SELECT COUNT(*) as count FROM media').first();
  const totalPages = Math.ceil(totalCount.count / pageSize);
  page = Math.min(page, totalPages || 1);
  const mediaData = await fetchMediaData(config.database, pageSize, (page - 1) * pageSize);
  const timeFormat = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium'
  });
  const mediaHtml = mediaData.map(({ path, created_at }) => {
    const url = `https://${config.domain}${path}`;
    const fileExtension = getFileExtension(url);
    const timeText = timeFormat.format(created_at);
    const mediaType = escapeHtml(fileExtension);
    const escapedUrl = escapeHtml(url);
    const mime = getContentType(fileExtension);
    const isImage = mime.startsWith('image/') && fileExtension !== 'svg';
    const isVideo = mime.startsWith('video/');
    const isSupported = isImage || isVideo;
    const backgroundStyle = isSupported ? '' : `style="font-size: 50px; display: flex; justify-content: center; align-items: center;"`;
    const icon = isSupported ? '' : '📁';
    return `
    <div class="media-container" data-key="${escapedUrl}" onclick="toggleImageSelection(this)" ${backgroundStyle}>
      <div class="skeleton"></div>
      <button type="button" class="media-type" aria-label="选择媒体">${mediaType}</button>
      ${isVideo ? `
        <video class="gallery-video" preload="metadata" controls onclick="event.stopPropagation()">
          <source data-src="${escapedUrl}" type="${mime}">
          您的浏览器不支持视频标签。
        </video>
      ` : `
        ${isImage ? `<img class="gallery-image lazy" data-src="${escapedUrl}" alt="Image">` : icon}
      `}
      <div class="upload-time">上传时间: ${escapeHtml(timeText)}</div>
    </div>
    `;
  }).join('');

  const html = `
  <!DOCTYPE html>
  <html>
  <head>
    <title>图库管理 · ${PROJECT_NAME}</title>
    <link rel="icon" href="data:,">
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <style>
      * { box-sizing: border-box; }
      body { font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; background: linear-gradient(135deg, #f5f7fa 0%, #e4e8f0 100%); min-height: 100vh; margin: 0; padding: 20px; }
      .page-title { font-size: 32px; font-weight: 700; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); -webkit-background-clip: text; -webkit-text-fill-color: transparent; background-clip: text; text-align: center; margin-bottom: 20px; letter-spacing: 0.5px; }
      .header { position: sticky; top: 10px; background: rgba(255, 255, 255, 0.85); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); z-index: 1000; display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px; padding: 15px 20px; box-shadow: 0 4px 20px rgba(102, 126, 234, 0.15); border-radius: 16px; border: 1px solid rgba(255, 255, 255, 0.6); flex-wrap: wrap; }
      .header-left { flex: 1; display: flex; gap: 15px; align-items: center; color: #555; font-weight: 500; }
      .header-right { display: flex; gap: 10px; justify-content: flex-end; flex: 1; flex-wrap: wrap; }
      .gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 16px; }
      .media-container { position: relative; overflow: hidden; border-radius: 16px; background: rgba(255, 255, 255, 0.9); backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px); box-shadow: 0 4px 15px rgba(0, 0, 0, 0.08); border: 1px solid rgba(255, 255, 255, 0.6); aspect-ratio: 1 / 1; transition: all 0.3s ease; cursor: pointer; }
      .media-container:hover { transform: translateY(-4px); box-shadow: 0 8px 25px rgba(102, 126, 234, 0.2); border-color: rgba(102, 126, 234, 0.3); }
      .media-container.selected { border: 2px solid #667eea; background: rgba(102, 126, 234, 0.1); box-shadow: 0 0 20px rgba(102, 126, 234, 0.3); }
      .media-type { border: 0; cursor: pointer; position: absolute; top: 10px; left: 10px; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; padding: 4px 10px; border-radius: 20px; font-size: 12px; font-weight: 500; z-index: 10; text-transform: uppercase; letter-spacing: 0.5px; }
      .upload-time { position: absolute; bottom: 10px; left: 10px; right: 10px; background: rgba(255, 255, 255, 0.9); backdrop-filter: blur(4px); padding: 8px 10px; border-radius: 8px; color: #555; font-size: 12px; z-index: 10; display: none; }
      .gallery-image, .gallery-video { width: 100%; height: 100%; object-fit: contain; transition: opacity 0.4s ease; opacity: 0; }
      .gallery-image.loaded, .gallery-video.loaded { opacity: 1; }
      .skeleton { position: absolute; top: 0; left: 0; width: 100%; height: 100%; background: linear-gradient(90deg, #f0f0f0 25%, #e0e0e0 50%, #f0f0f0 75%); background-size: 200% 100%; animation: shimmer 1.5s infinite; border-radius: 16px; }
      @keyframes shimmer { 0% { background-position: -200% 0; } 100% { background-position: 200% 0; } }
      .skeleton.hidden { display: none; }
      .footer { margin-top: 30px; text-align: center; font-size: 16px; color: #999; padding: 20px; background: rgba(255, 255, 255, 0.6); border-radius: 12px; backdrop-filter: blur(8px); }
      .delete-button, .copy-button { background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; border: none; border-radius: 10px; padding: 10px 20px; cursor: pointer; transition: all 0.3s ease; width: auto; font-weight: 500; box-shadow: 0 4px 15px rgba(102, 126, 234, 0.3); }
      .delete-button:hover, .copy-button:hover { transform: translateY(-2px); box-shadow: 0 6px 20px rgba(102, 126, 234, 0.4); }
      .delete-button:active, .copy-button:active { transform: translateY(0); }
      [hidden], .hidden { display: none !important; }
      .dropdown { position: relative; display: inline-block; }
      .dropdown-content { display: none; position: absolute; background: rgba(255, 255, 255, 0.95); backdrop-filter: blur(12px); min-width: 140px; box-shadow: 0 8px 25px rgba(0, 0, 0, 0.15); z-index: 1001; border-radius: 12px; border: 1px solid rgba(255, 255, 255, 0.6); overflow: hidden; right: 0; }
      .dropdown-content button { color: #333; padding: 12px 16px; text-decoration: none; display: block; background: none; border: none; width: 100%; text-align: left; font-size: 14px; transition: all 0.2s ease; cursor: pointer; }
      .dropdown-content button:hover { background: linear-gradient(135deg, rgba(102, 126, 234, 0.1) 0%, rgba(118, 75, 162, 0.1) 100%); color: #667eea; }
      .dropdown:hover .dropdown-content, .dropdown:focus-within .dropdown-content { display: block; }
      .pagination { display: flex; justify-content: center; align-items: center; gap: 12px; margin: 25px 0; flex-wrap: wrap; padding: 15px; background: rgba(255, 255, 255, 0.6); border-radius: 16px; backdrop-filter: blur(8px); }
      .pagination button { background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; border: none; border-radius: 10px; padding: 10px 24px; cursor: pointer; transition: all 0.3s ease; font-weight: 500; box-shadow: 0 4px 15px rgba(102, 126, 234, 0.3); }
      .pagination button:hover:not(:disabled) { transform: translateY(-2px); box-shadow: 0 6px 20px rgba(102, 126, 234, 0.4); }
      .pagination button:disabled { background: linear-gradient(135deg, #ccc 0%, #aaa 100%); cursor: not-allowed; box-shadow: none; }
      .pagination .page-info { color: #555; font-weight: 500; padding: 0 15px; }
      .empty-state { text-align: center; padding: 80px 20px; color: #999; font-size: 18px; background: rgba(255, 255, 255, 0.6); border-radius: 16px; backdrop-filter: blur(8px); }
      .empty-state i { font-size: 72px; margin-bottom: 20px; display: block; opacity: 0.4; }
      @media (max-width: 768px) {
        body { padding: 15px; }
        .page-title { font-size: 24px; margin-bottom: 15px; }
        .header { top: 5px; padding: 12px 15px; border-radius: 12px; }
        .header-left, .header-right { flex: 1 1 100%; justify-content: flex-start; }
        .header-left { font-size: 14px; }
        .header-right { margin-top: 10px; }
        .gallery { grid-template-columns: repeat(2, 1fr); gap: 12px; }
        .media-container { border-radius: 12px; }
        .delete-button, .copy-button { padding: 8px 16px; font-size: 14px; min-height: 44px; border-radius: 8px; }
        .pagination { padding: 12px; border-radius: 12px; }
        .pagination button { padding: 8px 16px; font-size: 14px; }
        .pagination .page-info { font-size: 14px; }
      }
    </style>
    <script>
    const selectedKeys = new Set();
    let deleting = false;

    function setSelection(container, selected) {
      const key = container.dataset.key;
      container.querySelector('.media-type').setAttribute('aria-pressed', String(selected));
      container.classList.toggle('selected', selected);
      container.querySelector('.upload-time').style.display = selected ? 'block' : 'none';
      if (selected) selectedKeys.add(key);
      else selectedKeys.delete(key);
    }

    function toggleImageSelection(container) {
      if (deleting) return;
      setSelection(container, !selectedKeys.has(container.dataset.key));
      updateDeleteButton();
    }

    function updateDeleteButton() {
      document.getElementById('selected-count').textContent = selectedKeys.size;
      document.querySelector('.dropdown').hidden = !selectedKeys.size;
      document.getElementById('delete-button').disabled = deleting || !selectedKeys.size;
      document.getElementById('select-all-button').textContent =
        selectedKeys.size && selectedKeys.size === document.querySelectorAll('.media-container').length ? '取消全选' : '全选';
    }

    async function deleteSelectedImages() {
      if (deleting || !selectedKeys.size || !confirm('确定从图库删除选中的媒体链接吗？')) return;
      const keysToDelete = Array.from(selectedKeys);
      deleting = true;
      updateDeleteButton();
      try {
        const response = await fetch('/delete-images', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(keysToDelete)
        });
        const result = await response.json();
        if (!response.ok && response.status !== 404) throw new Error(result.error || '删除失败');
        if (typeof result.deleted === 'number') {
          // 删除提交后立即同步同源的上传页。本地存储不可用时仍应正常刷新图库。
          try {
            const saved = JSON.parse(localStorage.getItem('uploadCache') || '[]');
            const remaining = saved.filter(item => !selectedKeys.has(item?.url));
            if (remaining.length !== saved.length) localStorage.setItem('uploadCache', JSON.stringify(remaining));
          } catch {}
          const channel = deletionChannel();
          channel?.postMessage(keysToDelete);
          channel?.close();
        }
        if (result.warning || result.message) alert([result.message, result.warning].filter(Boolean).join('\\n'));
        // 由服务端按实际总数修正页码并补齐当前页。
        window.location.reload();
      } catch (err) {
        deleting = false;
        updateDeleteButton();
        alert('删除失败: ' + err.message);
      }
    }

    ${LINK_HELPERS}
    async function copyFormattedLinks(format) {
      const ok = await copyToClipboard(formatLinks(Array.from(selectedKeys), format));
      alert(ok ? '复制成功' : '复制失败');
    }

    function selectAllImages() {
      if (deleting) return;
      const containers = document.querySelectorAll('.media-container');
      const select = selectedKeys.size !== containers.length;
      containers.forEach(container => setSelection(container, select));
      updateDeleteButton();
    }

    document.addEventListener('DOMContentLoaded', () => {
      const mediaContainers = document.querySelectorAll('.media-container[data-key]');
      const options = { root: null, rootMargin: '100px', threshold: 0.01 };

      const mediaObserver = new IntersectionObserver((entries, observer) => {
        entries.forEach(entry => {
          if (entry.isIntersecting) {
            const container = entry.target;
            const skeleton = container.querySelector('.skeleton');
            const video = container.querySelector('video');
            if (video) {
              const source = video.querySelector('source');
              if (source && source.dataset.src) {
                const showVideo = () => {
                  video.classList.add('loaded');
                  skeleton.classList.add('hidden');
                };
                video.onloadedmetadata = showVideo;
                video.onerror = showVideo;
                video.src = source.dataset.src;
              }
            } else {
              const img = container.querySelector('img');
              if (img && img.dataset.src && !img.src) {
                img.src = img.dataset.src;
                img.onload = () => { img.classList.add('loaded'); if (skeleton) skeleton.classList.add('hidden'); };
                img.onerror = () => { if (skeleton) skeleton.classList.add('hidden'); };
              } else if (!img) {
                if (skeleton) skeleton.classList.add('hidden');
              }
            }
            observer.unobserve(container);
          }
        });
      }, options);

      mediaContainers.forEach(container => mediaObserver.observe(container));
    });
  </script>
  </head>
  <body>
    <h1 class="page-title">图库管理</h1>
    <div class="header">
      <div class="header-left">
        <span>媒体文件 ${totalCount.count} 个</span>
        <span>已选中: <span id="selected-count">0</span>个</span>
      </div>
      <div class="header-right">
        <div class="dropdown" hidden>
          <button class="copy-button">复制</button>
          <div class="dropdown-content">
            <button onclick="copyFormattedLinks('url')">URL</button>
            <button onclick="copyFormattedLinks('bbcode')">BBCode</button>
            <button onclick="copyFormattedLinks('markdown')">Markdown</button>
          </div>
        </div>
        <button id="select-all-button" class="delete-button" onclick="selectAllImages()">全选</button>
        <button id="delete-button" disabled class="delete-button" onclick="deleteSelectedImages()">删除</button>
      </div>
    </div>
    <div class="gallery">
      ${mediaData.length === 0 ? '<div class="empty-state"><i>📁</i><div>暂无媒体文件</div></div>' : mediaHtml}
    </div>
    ${mediaData.length > 0 ? `
    <div class="pagination">
      <button onclick="goToPage(${page - 1})" ${page <= 1 ? 'disabled' : ''}>上一页</button>
      <span class="page-info">第 ${page} / ${totalPages} 页 (共 ${totalCount.count} 个)</span>
      <button onclick="goToPage(${page + 1})" ${page >= totalPages ? 'disabled' : ''}>下一页</button>
    </div>
    ` : ''}
    <div class="footer">到底啦</div>
    <script>
      function goToPage(pageNum) {
        const url = new URL(window.location.href);
        url.searchParams.set('page', pageNum);
        window.location.href = url.toString();
      }
    </script>
  </body>
  </html>
  `;
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' } });
}
