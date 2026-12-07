# 飞书听读（Feishu RSS Reader）

把飞书新版文档和知识库文档转换为 RSS，并提供定时更新检查、飞书群机器人 / Webhook 推送、浏览器通知、逐段语音朗读与历史版本阅读。

项目使用 Node.js 内置模块与原生 Web 技术，无第三方运行时依赖。文档正文、版本和配置保存在本地 SQLite，语音朗读由浏览器完成，不需要把正文发送给额外的语音服务。

## 功能

- **飞书文档转 RSS**：支持 `/docx/` 新版文档和 `/wiki/` 知识库链接，提供全量与单篇 Feed。
- **可靠更新检测**：按固定间隔轮询，使用标题与正文 SHA-256 哈希去重；每次变化生成新的 RSS GUID。
- **自动推送**：支持飞书群自定义机器人（含签名）、通用 JSON Webhook 和浏览器通知。
- **自动朗读**：逐段高亮、声音与语速选择、暂停 / 继续、跟随滚动、连续播放下一篇、更新后自动朗读。
- **历史版本**：保存每次正文快照，可在页面或 RSS 中回看。
- **本地存储**：SQLite + WAL；无需外部数据库。
- **安全默认值**：仅监听 `127.0.0.1`，RSS 可选访问密钥，静态资源带 CSP，凭证不进入前端。

## 界面与流程

```mermaid
flowchart LR
    A[飞书 docx / wiki] --> B[Feishu OpenAPI]
    B --> C[定时同步与哈希去重]
    C --> D[(本地 SQLite)]
    D --> E[RSS Feed]
    D --> F[网页阅读与浏览器朗读]
    C --> G[飞书群机器人]
    C --> H[通用 Webhook]
    C --> I[SSE 与浏览器通知]
```

## 快速开始

### 1. 环境要求

- Node.js **22.13 或更高版本**，推荐 Node.js 24。
- 一个飞书企业自建应用。
- 支持 Web Speech API 的浏览器；推荐最新版 Edge 或 Chrome。

### 2. 创建并授权飞书应用

1. 在[飞书开放平台](https://open.feishu.cn/app)创建企业自建应用，获取 App ID 和 App Secret。
2. 开通权限：
   - `docx:document:readonly`：查看新版文档，必需。
   - `wiki:node:read`：查看知识空间节点信息，仅使用知识库链接时需要。
3. 创建并发布应用版本，确保企业管理员已启用应用。
4. 授权具体资源：
   - 普通文档：文档右上角“更多” → “添加文档应用”，授予阅读权限。
   - 知识库：将应用添加为知识空间成员，并确保目标节点可读。

> 仅有 API 权限并不等于能读取所有文档。应用还必须获得目标文档或知识库节点的资源权限。

### 3. 配置

Windows PowerShell：

```powershell
Copy-Item .env.example .env
```

macOS / Linux：

```bash
cp .env.example .env
```

编辑 `.env`，至少填写：

```dotenv
FEISHU_APP_ID=你的自建应用AppID
FEISHU_APP_SECRET=你的自建应用AppSecret
```

不要把 `.env` 提交到 Git。本项目使用当前推荐的 OAuth 接口 `https://accounts.feishu.cn/oauth/v3/token`，并缓存访问凭证；如旧环境需要，可通过 `FEISHU_AUTH_URL` 指定历史接口。

### 4. 启动

```bash
npm start
```

打开 `http://127.0.0.1:3000`，粘贴飞书文档链接并点击“添加”。

开发模式：

```bash
npm run dev
```

## 配置项

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `FEISHU_APP_ID` | 空 | 飞书自建应用 App ID |
| `FEISHU_APP_SECRET` | 空 | 飞书自建应用 App Secret，仅服务端读取 |
| `HOST` | `127.0.0.1` | 监听地址；公开部署时需同时配置访问控制 |
| `PORT` | `3000` | HTTP 端口 |
| `PUBLIC_BASE_URL` | `http://127.0.0.1:3000` | 外部可访问地址，用于 RSS 和推送链接 |
| `POLL_INTERVAL_MINUTES` | `5` | 自动检查间隔，1–1440 分钟；页面可修改并持久化 |
| `FEED_TOKEN` | 空 | RSS 访问密钥；设置后 Feed URL 必须携带 `?key=...` |
| `FEISHU_BOT_WEBHOOK` | 空 | 飞书群自定义机器人 Webhook |
| `FEISHU_BOT_SECRET` | 空 | 飞书群机器人签名密钥，可选 |
| `GENERIC_WEBHOOK_URL` | 空 | 通用 JSON Webhook 地址 |
| `NOTIFY_ON_FIRST_SYNC` | `false` | 首次收录是否推送，默认关闭 |
| `REQUEST_TIMEOUT_MS` | `15000` | 外部请求超时时间 |
| `FEISHU_API_BASE` | `https://open.feishu.cn` | OpenAPI 基础地址，可用于 Lark 或特殊部署 |
| `FEISHU_AUTH_URL` | 当前 OAuth 地址 | 鉴权地址覆盖项 |
| `DATABASE_PATH` | `data/feishu-rss.db` | SQLite 文件位置 |

## RSS 地址

- 全部文档：`http://127.0.0.1:3000/rss.xml`
- 单篇文档：`http://127.0.0.1:3000/rss/<文档内部ID>.xml`

页面提供一键复制。设置 `FEED_TOKEN` 后，复制的地址会自动包含访问密钥。

每次正文或标题变化都会生成一个新版本，并使用新的 GUID，便于 RSS 阅读器把更新识别为未读条目。`pubDate` 表示本项目检测到变化的时间，不一定等于飞书原文的精确编辑时间。

## 自动推送

### 飞书群机器人

在飞书群中添加“自定义机器人”，把 Webhook 地址写入 `FEISHU_BOT_WEBHOOK`。若机器人启用了签名校验，同时填写 `FEISHU_BOT_SECRET`。

### 通用 Webhook

更新时发送 HTTP POST JSON：

```json
{
  "event": "document.updated",
  "detected_at": "2026-12-06T08:00:00.000Z",
  "document": {
    "id": "内部文档ID",
    "title": "文档标题",
    "revision_id": 12,
    "source_url": "https://example.feishu.cn/docx/example",
    "excerpt": "正文摘要"
  },
  "read_url": "http://127.0.0.1:3000/?doc=内部文档ID",
  "rss_url": "http://127.0.0.1:3000/rss/内部文档ID.xml"
}
```

推送失败不会撤销已经保存的文档版本；页面与终端会提示失败。为避免重复打扰，失败通知当前不会自动重试。

### 浏览器通知与自动朗读

页面通过 SSE 接收实时更新。浏览器通知需要用户主动授权。受浏览器自动播放策略影响，首次使用“更新后自动朗读”前，请先手动点击一次“开始朗读”。浏览器或系统没有中文语音包时，需要先在操作系统中安装语音。

## HTTP 接口

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/status` | 服务、调度与推送配置状态 |
| `GET` | `/api/documents` | 文档摘要列表 |
| `POST` | `/api/documents` | 添加并同步 `{ "url": "..." }` |
| `GET` | `/api/documents/:id` | 当前正文与版本列表 |
| `GET` | `/api/documents/:id?version=:versionId` | 指定历史版本 |
| `POST` | `/api/documents/:id/refresh` | 立即检查单篇 |
| `PATCH` | `/api/documents/:id/active` | 暂停或恢复自动检查 |
| `DELETE` | `/api/documents/:id` | 删除本地订阅及历史，不影响飞书原文 |
| `POST` | `/api/sync` | 检查全部启用的订阅 |
| `PUT` | `/api/settings` | 修改轮询间隔 |
| `POST` | `/api/push/test` | 测试已配置的外部推送通道 |
| `GET` | `/api/events` | SSE 实时事件 |

## 测试

```bash
npm test
npm run check
```

测试覆盖 URL 解析、OAuth 与凭证缓存、知识库节点解析、首次收录与更新去重、历史版本、RSS 转义、机器人签名、推送错误和完整 HTTP / SSE 流程。所有外部服务均使用 Mock，不会发送真实消息。

## 部署与安全

- 默认只监听本机。公开部署时，请使用 HTTPS 和反向代理身份认证，并设置高强度 `FEED_TOKEN`。
- `PUBLIC_BASE_URL` 必须是读者和推送接收者实际可访问的地址；仅部署在本机时，其他设备无法打开推送中的链接。
- `.env`、`.secrets/`、`.temp/`、SQLite 数据库和日志均被 `.gitignore` 排除。
- 不把飞书账号密码、App Secret、机器人 Webhook、Cookie 或访问令牌写进源码、Issue、截图或日志。
- 本项目只使用官方 OpenAPI 获取正文，**不使用网页 Cookie 作为服务端抓取凭证**。Cookie 会过期且权限过大，不适合长期自动化。
- 如果凭证或会话疑似泄露，请立即吊销并重新生成，再检查最近的使用记录和仓库历史。

更多安全说明见 [SECURITY.md](SECURITY.md)。

## 当前限制

- 仅支持新版文档 `docx`；旧版文档、表格、多维表格、幻灯片和文件暂未实现。
- 使用 `raw_content` 纯文本接口，不保留图片、复杂表格和原始排版；超大文档受飞书接口自身限制。
- 更新检测采用轮询，不是飞书事件订阅；最短间隔为 1 分钟。
- 外部推送失败会提示，但不会自动重试。
- 默认是单用户本地工具，不内置多用户账号体系。

## 主要官方文档

- [获取文档纯文本内容](https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document/raw_content)
- [获取文档基本信息](https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document/get)
- [获取知识空间节点信息](https://open.feishu.cn/document/server-docs/docs/wiki-v2/space-node/get_node)
- [自建应用获取 tenant_access_token](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/tenant_access_token)

## License

[MIT](LICENSE)

> AI生成
