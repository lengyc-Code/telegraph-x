# Telegraph图床

基于 Cloudflare Worker 和 Telegram Bot API 的图床 / 视频床 / 文件床服务

## 功能特点

### 核心功能
- 🔐 可选的访客验证功能（Basic Auth）
- 🗜️ 可选的图片压缩功能（默认开启，支持前端切换）
- 📦 可选的文件大小限制（默认 20MB，可通过环境变量配置）
- 📁 支持图片、视频等常见媒体格式上传（白名单校验，防止存储型 XSS）
- 📤 支持多文件上传、拖拽上传和粘贴上传（Ctrl+V）
- 🔄 哈希校验避免重复上传
- 🚀 多文件并发上传（默认 4 路并发）

### 管理功能
- 📋 支持查看本地历史记录
- 🖼️ 图库管理界面，支持批量操作
- 🗑️ 支持批量删除文件（同步删除数据库记录和 CDN 缓存）
- ⏰ 显示文件上传时间
- 📋 支持多种格式复制链接（URL、BBCode、Markdown）

### 界面与交互
- 🪟 **苹果液态玻璃（Liquid Glass）视觉风格**
  - 卡片、按钮、下拉菜单、分页器、输入框全部使用 `backdrop-filter` 毛玻璃
  - 多层 `inset box-shadow` 模拟玻璃边缘高光与折射
  - 卡片支持鼠标跟随镜面高光（pointermove 实时更新 `--mx / --my`）
  - 卡片入场动画：`cubic-bezier(0.22, 1, 0.36, 1)` 缓动
- 🔔 **右上角玻璃 Toast 通知**
  - 淡入淡出（opacity + translateY + scale），约 320–420ms 缓动
  - 提示文案精简（如"上传成功"/"上传失败"/"复制成功"/"命中缓存"）
  - 支持 `success` / `error` / `warning` / `info` 四种状态，用彩色小圆点区分
  - 多条通知在右上角自动堆叠
- 🪟 **玻璃确认框**：删除等危险操作使用玻璃风格弹窗替代原生 `confirm()`
- 📱 响应式设计，移动端 Toast 自动撑满左右两侧

### 性能优化
- ⚡ Cloudflare Cache API 缓存支持
- 🎨 懒加载和骨架屏优化
- 🌅 Bing 每日壁纸背景（自动轮播）
- 🔁 获取文件路径自动重试（最多 3 次，带退避）
- 🪶 **首页与管理页均零外部依赖**（无 jQuery / Bootstrap / FontAwesome / toastr / 任何 CDN 资源）

### 存储方式
- 📡 基于 Telegram Bot API 的文件存储
- 💾 使用 Cloudflare D1 数据库存储文件映射关系
- 🎯 通过 fileId 实现文件访问

## 部署

> ⚠️ 虽然项目使用了 Worker 的缓存 API，但仍建议配置好 **边缘 TTL** 并开启 **访客验证**，防止被刷导致扣费。

### 环境变量

在 Cloudflare Workers 中配置以下变量:

| 变量名 | 说明 | 必填 | 示例 |
|--------|------|------|------|
| DOMAIN | 自定义域名 | 是 | example.workers.dev |
| DATABASE | D1 数据库绑定变量名称 | 是 | DATABASE |
| TG_BOT_TOKEN | Telegram Bot Token | 是 | 123456789:ABCdefGHIjklMNOpqrsTUVwxyz |
| TG_CHAT_ID | Telegram 频道/群组 ID | 是 | -100xxxxxxxxxx |
| USERNAME | 管理员用户名 | 是 | admin |
| PASSWORD | 管理员密码 | 是 | password123 |
| ADMIN_PATH | 管理后台路径 | 是 | admin |
| ENABLE_AUTH | 访客验证（`true` 开启，不设置或 `false` 关闭） | 否 | false |
| MAX_SIZE_MB | 单文件最大支持大小（单位：MB，默认 20） | 否 | 20 |

### 绑定说明

- **D1 数据库**：绑定变量名需与 `DATABASE` 环境变量一致

### 数据库结构

需要一张 `media` 表:

```sql
CREATE TABLE media (
    url TEXT PRIMARY KEY,
    fileId TEXT NOT NULL
);
