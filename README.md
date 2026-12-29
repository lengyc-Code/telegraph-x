# Telegraph 图床

一个可单文件部署的 Cloudflare Worker。Telegram Bot 保存媒体，D1 保存文件路径和 Telegram 文件 ID，Cloudflare Cache API 缓存完整文件。首页和管理页无需前端构建，首页从 Bing 加载背景，加载失败不影响上传。

## 使用

- 首页支持选择、拖放和粘贴文件。多批次共用 4 个处理名额，每个文件可单独取消、重试或移除。相同内容、扩展名和上传设置的并发任务共用一次请求，取消最后一个关联任务时才停止请求。链接按选择顺序排列并去重，可复制为 URL、Markdown 或 BBCode。
- 单文件原始大小默认上限 20 MB。支持 JPG、JPEG、PNG、GIF、WebP、BMP、SVG、MP4、AVI、MOV 和 WebM。服务端检查扩展名和文件头，不做完整媒体解码。SVG 以附件下载。
- 默认开启压缩。JPEG、BMP 和能确认无透明度、无动画的 PNG 逐张处理，最长边限制为 4096 像素，JPEG 质量为 0.75。仅当转换后体积更小时才上传压缩结果。GIF、WebP、SVG 和视频保持原格式。需要保留原图、分辨率或元数据时请关闭压缩。
- 浏览器最多保留 200 条本地记录。选择历史记录或复用链接前通过 `HEAD` 核对 D1，已删除的链接会移出历史和复制列表。支持标签页通信的浏览器也会同步同一站点管理页的删除操作。勾选“重新上传”可跳过历史记录。清空历史或移除任务不会删除服务器文件。取消只停止本地任务和在途请求，已送达 Telegram 的文件可能仍会保存。
- 管理页默认位于 `/admin`，支持预览、全选、批量复制和批量删除。每页 48 条，时间按上海时区显示。删除会撤销 D1 映射并尝试清理缓存，**不会删除 Telegram 原消息**。
- 文件链接公开可读。`ENABLE_AUTH` 仅控制首页和上传接口，管理和删除始终需要管理员凭据。

## 配置

1. 创建 Telegram Bot，将其加入目标频道或群组并授予发文件所需的权限。准备 Bot Token 和聊天 ID。
2. 创建空的 D1 数据库，绑定到 Worker，绑定名为 `DATABASE`。按下文的[建表说明](#初始化数据库)执行一次 [schema.sql](./schema.sql)。
3. 设置下表中的变量。令牌和密码使用 Cloudflare Secrets 保存，不要写入仓库。
4. 将 [`_worker.js`](./_worker.js) 作为 ES 模块 Worker 部署。设置域名后，用小文件依次检查上传、访问、管理页和删除。

| 变量 | 必填 | 含义 |
| --- | --- | --- |
| `DOMAIN` | 是 | 对外 HTTPS 主机名，如 `media.example.com`，不含协议和路径 |
| `DATABASE` | 是 | 在 Worker 的绑定设置中添加 D1 数据库 |
| `TG_BOT_TOKEN` | 是 | Telegram Bot 令牌 |
| `TG_CHAT_ID` | 是 | 目标频道或群组 ID |
| `USERNAME`、`PASSWORD` | 是 | 管理员账号，允许上传、管理和删除 |
| `ADMIN_PATH` | 否 | 管理路径，默认 `admin`，不带首尾斜杠，避开已有路由 |
| `ENABLE_AUTH` | 否 | 布尔值或字符串 `true` 开启首页和上传验证。未设置、空值、`false` 或 `0` 时关闭，其余值按开启处理 |
| `UPLOAD_USERNAME`、`UPLOAD_PASSWORD` | 否 | 配对设置的独立上传账号。开启验证后可用，不能进入后台。请使用与管理员不同的凭据 |
| `MAX_SIZE_MB` | 否 | 1 至 20 的整数，未配置或无效值按 20 处理 |
| `CF_ZONE_ID`、`CF_PURGE_TOKEN` | 否 | 自有 Cloudflare 域名的区域 ID 和该区域的 Cache Purge 权限令牌，需同时设置 |

使用 Telegram 官方云端 Bot API 时，`getFile` 下载上限为 20 MB，因此项目也限制上传大小。[Telegram 文件说明](https://core.telegram.org/bots/api#file)

### 初始化数据库

在 Cloudflare 控制台打开新建的 D1 数据库，进入 Console 并执行 [schema.sql](./schema.sql) 中的两条 SQL 语句。脚本直接创建 `media` 表和图库排序索引，重复执行不会清空数据。

表中保存路径 `path`、Telegram 文件 ID `file_id` 和消息 ID `message_id`、字节数 `file_size`、媒体类型 `mime_type` 以及毫秒时间戳 `created_at`。路径以 `/` 开头，完整链接由 `DOMAIN` 和路径拼接生成。

也可以使用 Wrangler。在项目根目录创建本地 `wrangler.jsonc`，填入自己的数据库名称和 ID。

```json
{
  "name": "telegraph",
  "main": "_worker.js",
  "compatibility_date": "2025-10-01",
  "d1_databases": [
    {
      "binding": "DATABASE",
      "database_name": "telegraph-media",
      "database_id": "<你的 D1 数据库 ID>"
    }
  ]
}
```

将 `telegraph-media` 替换为实际库名，根据目标环境选择一条命令。两个环境的数据相互独立。

```sh
# 本地 D1
npx wrangler d1 execute telegraph-media --local --file=./schema.sql

# 线上 D1
npx wrangler d1 execute telegraph-media --remote --file=./schema.sql
```

具体参数见 [D1 命令参考](https://developers.cloudflare.com/d1/cli-commands/#d1-execute)。

## 缓存与视频

- 完整文件通过 `ctx.waitUntil()` 在后台写入缓存。写入后额外查询一次 D1，清除下载过程中已被删除的文件。缓存命中的 GET 请求不查库。浏览器每次复用文件前需要重新验证。
- 未配置全局清理时，文件缓存为 5 分钟。删除操作仅能直接清理当前数据中心，其他节点的缓存可能继续可用至过期。
- 设置两项清理变量后，文件缓存为 24 小时。删除时先移除数据库记录，再清理本地缓存并按文件标签向 Cloudflare 提交全局清理请求。接口未确认时管理页会提示，需核对令牌、区域和配额。已删除映射不会因此恢复。升级前的无标签缓存需要单独清理或等待过期。
- 支持单段 `Range` 请求。上游返回完整内容时，Worker 流式截取所需字节。多段请求按完整文件处理。仅完整响应能写入缓存。
- 避免用整站缓存规则覆盖鉴权、上传和后台的响应头。Cloudflare 的 `cache.delete` 仅作用于当前数据中心。[Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) · [按标签清理](https://developers.cloudflare.com/cache/how-to/purge-cache/purge-by-tags/)

## 本地测试

使用 Node.js 22.14 或更新版本。测试使用内存 SQLite 和模拟的 Telegram、Cloudflare 接口，无需真实令牌，也不会读写线上数据库。

```sh
node --check _worker.js
node --test
```

测试覆盖重复上传与取消、历史链接失效、建表与图库排序、权限、分块上传限制、元数据、分页、重复删除、删除与缓存并发写入、分段响应校验和上游重试。Node.js 22 可能打印 SQLite 实验性功能提示，缓存故障用例会主动模拟一次写入失败。
