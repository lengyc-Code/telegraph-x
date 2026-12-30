# telegraph-x

用一个 Cloudflare Worker 托管图片和视频。首页支持批量上传和复制链接，可选直链、Markdown 或 BBCode 格式。上传页和管理页都在 [`_worker.js`](./_worker.js) 中，无需构建前端。

文件保存在 Telegram 频道或群组中。Cloudflare D1 数据库记录访问路径和 Telegram 文件 ID，Cloudflare 边缘节点缓存完整文件。

> **默认允许匿名上传。** 个人使用建议设置 `ENABLE_AUTH=true`。即使开启登录验证，持有文件链接的人仍能直接访问文件。图库删除只撤销链接并尝试清理缓存，Telegram 原消息会保留。

[快速部署](#快速部署) · [配置说明](#配置说明) · [上传与管理](#上传与管理) · [常见问题](#常见问题) · [本地测试](#本地测试)

## 快速部署

**首次部署**时，用 [BotFather](https://t.me/BotFather) 创建 Telegram 机器人并保存令牌。将机器人加入目标频道或群组，授予发送文件的权限，记下聊天 ID。然后选择[控制台](#使用-cloudflare-控制台)或[命令行](#使用-wrangler-命令行)部署。两种示例都开启了登录验证。

**已有部署**可以沿用原来的 Worker 名称、域名、D1 数据库和机器人。项目更名无需迁移数据。下文的 `telegraph-x` 和 `telegraph-x-media` 是新建资源时的示例名称。

### 使用 Cloudflare 控制台

1. 创建 D1 数据库 `telegraph-x-media`，在数据库的 Console 执行 [`schema.sql`](./schema.sql) 中的两条语句，创建 `media` 表和排序索引。
2. 创建 Worker `telegraph-x`，添加 D1 绑定，选择刚建好的数据库。绑定名必须是 `DATABASE`。
3. 按[配置说明](#配置说明)填写域名、聊天 ID 和管理员用户名。将机器人令牌和密码保存为 Secret，并设置 `ENABLE_AUTH=true`。
4. 用 [`_worker.js`](./_worker.js) 的全部内容替换默认脚本，按 ES 模块部署。完成后[验证部署](#验证部署)。

### 使用 Wrangler 命令行

在项目根目录运行 Cloudflare 的命令行工具 Wrangler，登录并创建数据库。记下输出中的数据库 ID。

```sh
npx wrangler login
npx wrangler d1 create telegraph-x-media
```

在根目录创建 `wrangler.jsonc`，替换数据库 ID、[账户子域名](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)和聊天 ID。若已绑定自定义域名，将 `DOMAIN` 设为该域名。

```json
{
  "name": "telegraph-x",
  "main": "_worker.js",
  "compatibility_date": "2025-10-01",
  "d1_databases": [
    {
      "binding": "DATABASE",
      "database_name": "telegraph-x-media",
      "database_id": "<数据库 ID>"
    }
  ],
  "vars": {
    "DOMAIN": "telegraph-x.<账户子域名>.workers.dev",
    "TG_CHAT_ID": "<聊天 ID>",
    "USERNAME": "admin",
    "ENABLE_AUTH": true
  }
}
```

在根目录创建 `.env.production`，填入自己的令牌和密码。该文件已被 [`.gitignore`](./.gitignore) 忽略，请勿提交或分享。

```dotenv
TG_BOT_TOKEN=<机器人令牌>
PASSWORD=<管理员密码>
```

先[初始化线上 D1](https://developers.cloudflare.com/d1/cli-commands/#d1-execute)，再将[密钥与代码一起部署](https://developers.cloudflare.com/workers/configuration/secrets/#upload-secrets-alongside-code)。

```sh
npx wrangler d1 execute telegraph-x-media --remote --file=./schema.sql
npx wrangler deploy --secrets-file .env.production
```

### 验证部署

1. 打开首页 `/`，用管理员账号登录，上传一张小图。确认目标频道或群组收到了文件。
2. 复制返回的链接，在未登录的浏览器窗口打开，确认域名正确且图片可见。
3. 打开 `/admin`，选中并删除测试图片。对原链接执行 `curl -I "文件完整链接"`，应返回 `404`。这条命令通过 `HEAD` 请求直接检查数据库记录，即使[缓存尚未过期](#缓存与删除)也能验证删除结果。

## 配置说明

先完成以下六项配置。Secret 是 Cloudflare 用来保存密码、令牌等敏感值的加密变量。

| 配置项 | 设置位置 | 填写说明 |
| --- | --- | --- |
| `DATABASE` | D1 绑定 | 选择已初始化的数据库，绑定名固定为 `DATABASE` |
| `DOMAIN` | 变量 | 对外提供文件的主机名，如 `media.example.com`，不含 `https://`、路径或末尾斜杠 |
| `TG_CHAT_ID` | 变量 | 目标频道或群组的聊天 ID，保留开头的负号 |
| `TG_BOT_TOKEN` | Secret | 机器人令牌 |
| `USERNAME` | 变量 | 管理员用户名，不能含冒号 |
| `PASSWORD` | Secret | 管理员密码 |

管理员可以上传、进入图库和删除链接。无论是否开启上传验证，图库和删除接口都只接受管理员凭据。以下设置均可选。

| 配置项 | 默认值 | 作用 |
| --- | --- | --- |
| `ENABLE_AUTH` | `false` | 控制首页和上传接口的登录验证。未设置、空字符串、`false`、`0` 均关闭，其余值开启 |
| `UPLOAD_USERNAME`、`UPLOAD_PASSWORD` | 未设置 | 开启验证后可配对设置独立上传账号。使用与管理员不同的凭据，将密码保存为 Secret |
| `ADMIN_PATH` | `admin` | 管理路径，不带首尾斜杠。避开 `upload`、`delete-images`、`bing-images` 和文件路径 |
| `MAX_SIZE_MB` | `20` | 单文件上限，填写 1 到 20 的整数。超出范围或无效时按 20 MB 处理 |
| `CF_ZONE_ID`、`CF_PURGE_TOKEN` | 未设置 | 同时设置以启用全局缓存清理。填写自有域名所在的 Cloudflare 区域 ID，将具有该区域 Cache Purge 权限的令牌保存为 Secret |

## 上传与管理

- **上传**　点击选择、拖放或粘贴文件。不同批次合计最多同时处理 4 个文件，链接按选择顺序排列并去重。Bing 背景加载失败不影响上传。
- **取消与重试**　每个任务可单独取消、重试或移除。相同内容、扩展名和上传设置的并发任务共享一次请求，取消最后一项才会中止请求。Telegram 可能已经收到文件。
- **历史记录**　浏览器最多保存 200 条记录。选择或复用历史链接前，页面先检查链接是否有效，自动移除已删除的链接。勾选「重新上传，跳过历史记录」可获取新链接。清空历史或移除任务只影响本地。
- **图库**　管理员可预览、全选当前页、批量复制或删除。每页 48 条，时间按上海时区显示。支持跨标签页通信的浏览器会把删除结果同步到同站点的上传页。

### 文件格式与压缩

首页在压缩前检查原文件大小。受 [Telegram 云端 Bot API 下载限制](https://core.telegram.org/bots/api#file)影响，单文件最大 20 MB。服务端核对扩展名和文件头，不做完整解码。

| 格式 | 首页默认处理 |
| --- | --- |
| JPG、JPEG、BMP | 尝试转为 JPEG，最长边 4096 像素，质量 0.75，仅在体积变小时采用 |
| PNG | 仅对能确认无透明度、无动画且未使用调色板的图片尝试上述压缩 |
| GIF、WebP、SVG | 保留原格式。SVG 以附件下载 |
| MP4、AVI、MOV、WebM | 保留原格式，支持单段 `Range` 请求，方便拖动播放进度 |

首页右上角的「压缩」开关默认开启。需要保留原始文件、分辨率或元数据时，请在选择文件前关闭该开关。

### 上传接口

向 `POST /upload` 发送 `multipart/form-data` 表单，每次使用 `file` 字段提交一个文件。开启验证时使用 HTTP Basic 认证，以下命令会提示输入密码。请替换账号、文件路径和域名。允许匿名上传时可省略 `-u admin`。

```sh
curl -u admin -F "file=@./photo.jpg" https://media.example.com/upload
```

上传成功后，从 JSON 响应的 `data` 字段读取完整链接。直接调用接口会跳过首页的压缩和历史复用。

```json
{"data":"https://media.example.com/1700000000000-550e8400-e29b-41d4-a716-446655440000.jpg"}
```

### 缓存与删除

`GET` 命中缓存时直接返回文件。Worker 只缓存完整响应，写入后再次检查 D1，避免在下载过程中被删除的文件重新进入缓存。浏览器每次复用文件都需要重新验证。

删除时，Worker 先撤销 D1 记录，再清理[当前数据中心的缓存](https://developers.cloudflare.com/workers/runtime-apis/cache/#delete)。其他节点的处理取决于 `CF_ZONE_ID` 和 `CF_PURGE_TOKEN`。

| 全局清理配置 | 边缘缓存时长 | 其他节点的处理 |
| --- | --- | --- |
| 未配置或只设置一项 | 5 分钟 | 可能继续提供文件直到缓存过期 |
| 两项均已设置 | 24 小时 | Worker 向 Cloudflare 提交[按标签清理](https://developers.cloudflare.com/cache/how-to/purge-cache/purge-by-tags/)请求 |

若管理页提示全局清理未确认，请检查区域、令牌权限和配额。清理失败不会恢复已删除的记录。旧的无标签缓存需单独清理或等待过期。

视频请求单段字节范围时，若上游返回完整文件，Worker 会截取所需部分。多段请求按完整文件处理。请避免用整站缓存规则覆盖登录、上传和管理接口的响应头。

## 常见问题

| 现象 | 检查方法 |
| --- | --- |
| 不知道如何获取 `TG_CHAT_ID` | 在群里向新机器人发一条命令，或在频道发一条新消息。调用 [getUpdates](https://core.telegram.org/bots/api#getupdates)，从对应更新中读取 `message.chat.id` 或 `channel_post.chat.id` |
| `401` 或反复提示登录 | 检查用户名和密码是否成对设置。上传账号无法进入图库或删除链接 |
| 上传返回 `413` 或 `415` | `413` 表示超过大小限制。`415` 表示格式不受支持，或文件内容与扩展名不匹配 |
| 提示上传配置不完整或保存记录失败 | 检查 `DOMAIN`、机器人配置、D1 绑定和线上建表结果。只执行 `--local` 不会初始化线上数据库 |
| Telegram 返回 `429` 或请求失败 | 遇到限流时按 `Retry-After` 指定的秒数等待。持续失败时检查令牌、聊天 ID 和发文件权限 |
| 上传成功但链接打不开 | 核对 `DOMAIN` 是否指向此 Worker。D1 只保存路径，改域名后，已分享的旧链接仍需原域名可用 |

## 本地测试

使用 Node.js 22.14 或更新版本，在项目根目录运行以下命令。测试使用内存 SQLite 和模拟接口，无需真实令牌或线上数据库。

```sh
node --check _worker.js
node --test
```

Node.js 22 可能输出 SQLite 实验性功能提示。缓存故障用例会主动模拟一次写入失败，以测试汇总结果为准。

使用 Wrangler 调试时，本地和线上数据库相互独立。运行以下命令初始化本地 D1。

```sh
npx wrangler d1 execute telegraph-x-media --local --file=./schema.sql
```

`media` 表保存带前导斜杠的路径 `path`、Telegram 文件和消息标识 `file_id`、`message_id`、字节数 `file_size`、媒体类型 `mime_type` 和毫秒时间戳 `created_at`。重复执行建表脚本会保留现有记录，不会修改已有表的字段。

## 维护者与许可

telegraph-x 由 [lengyc](https://github.com/lengyc-Code/telegraph-x) 维护，采用 [MIT 许可证](./LICENSE)。

允许商用、修改和闭源再分发。分发软件副本或其中的实质性部分时，请保留原作者和修改者的版权声明及 MIT 许可声明。
