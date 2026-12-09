# 飞书听读（Feishu RSS Reader）

把飞书新版文档和知识库文档转换为 RSS，并提供定时更新检查、历史版本阅读、真实音频进度控制与跟随朗读。支持两种运行方式：

- **GitHub 托管**：GitHub Issues 接收链接，Actions 抓取正文、生成摘要与 Edge TTS 在线语音，Pages 发布只读阅读台和 RSS。
- **本地 Node.js 服务**：SQLite 保存正文与配置，支持飞书群机器人 / Webhook 推送、SSE 浏览器通知和 sherpa-onnx 离线语音。

两种模式共用同一套前端。本地模式的正文、版本、配置和 WAV 音频保存在本机；托管模式则会在仓库和 Pages 中发布处理后的正文，并使用在线语音服务。

## 功能

- **飞书文档转 RSS**：支持 `/docx/` 新版文档和 `/wiki/` 知识库链接，提供全量与单篇 Feed。
- **可靠更新检测**：按固定间隔轮询，使用标题与正文 SHA-256 哈希去重；每次变化生成新的版本号和 RSS GUID，正文回滚也会保留新历史。
- **正文清洗**：过滤明确的界面文字、水印、营销推广与高密度课程目录，并支持用户自定义字面量或正则规则。
- **自动推送**：支持飞书群自定义机器人（含签名）、通用 JSON Webhook 和浏览器通知。
- **服务端离线朗读**：使用 sherpa-onnx + MeloTTS 生成真实 WAV 音频，支持逐段高亮、暂停 / 继续、停止、语速选择、实际时间进度拖动、章节跳转、跟随滚动、连续播放下一篇与更新后自动朗读。
- **正文与核心要点**：可切换全文或摘要播放；本地模式在本机生成与保存正文、音频和时间轴，托管模式发布静态正文和预生成音频。
- **历史版本**：保存每次正文快照，可在页面或 RSS 中回看。
- **本地存储**：SQLite + WAL；无需外部数据库。
- **安全默认值**：仅监听 `127.0.0.1`，RSS 可选访问密钥，静态资源带 CSP，凭证不进入前端。

## GitHub Pages 托管模式

### 架构与公开边界

```mermaid
flowchart LR
    A[受信任成员提交文档 Issue] --> B[GitHub Actions]
    C[每 15 分钟定时触发] --> B
    D[仓库维护者手动触发] --> B
    B --> E[飞书 OpenAPI]
    E -.可选降级.-> F[浏览器 Cookie 会话]
    B --> G[正文清洗与本地/AI 摘要]
    G --> H[Edge TTS 在线 MP3 + VTT]
    G --> I[(state/hosted.json 文本历史)]
    H --> J[GitHub Pages]
    I --> J
    J --> K[网页阅读与预生成音频]
    J --> L[总 RSS 与单篇 RSS]
```

> **重要：公开仓库和公开 Pages 只适用于允许公开的内容。** `state/hosted.json` 会提交清洗后的正文与摘要；Pages 会公开正文、音频和 RSS，不能通过 `FEED_TOKEN` 保护。Edge TTS 是在线服务，会接收用于合成的正文或摘要。私有、保密或含受限个人信息的文档应使用本地模式或自行增加符合要求的访问控制，不要直接部署到公开 Pages。

### 1. 启用仓库与 Pages

1. 将完整项目推送到 GitHub，默认分支使用 `main`。
2. 打开仓库 **Settings → Pages**，在 **Build and deployment** 中选择 **GitHub Actions**。
3. 保留 `.github/workflows/hosted.yml`，首次可打开 **Actions → hosted → Run workflow** 生成空阅读台。
4. 配置完成后，项目站点地址通常为 `https://<owner>.github.io/<repository>/`。用户主页仓库或自定义域名的地址以 Pages 设置为准，工作流会使用 `configure-pages` 返回的实际地址生成 RSS。

工作流具有 `contents: write`，用于提交 `state/hosted.json`；该路径被 `push.paths-ignore` 排除，不会形成无限触发。正文、处理结果和错误状态均未变化时，不会仅因检查时间产生新的状态提交。语音缓存保存在 Actions Cache，按托管状态哈希保存并复用历史缓存；只有当前最新版本会发布正文和核心要点音频，历史版本保留文本。

### 2. 创建并授权飞书应用

1. 在[飞书开放平台](https://open.feishu.cn/app)创建企业自建应用，获取 App ID 和 App Secret。
2. 开通 `docx:document:readonly`；使用知识库时再开通 `wiki:node:read`。如果启用视觉模型并读取图片，还需 `docs:document.media:download` 或等效素材权限。
3. 创建并发布应用版本，确保管理员已启用应用。
4. 普通文档通过“更多 → 添加文档应用”授权；知识库需要把应用添加为知识空间成员，并确保目标节点可读。

仅开通 API 权限并不代表可以读取所有文档，应用必须同时拥有目标资源的阅读权限。

### 3. 配置 Secrets 和 Variables

在仓库 **Settings → Secrets and variables → Actions** 中配置。

| 类型 | 名称 | 必需性 | 用途 |
| --- | --- | --- | --- |
| Secret | `FEISHU_APP_ID` | 推荐 | 飞书自建应用 App ID |
| Secret | `FEISHU_APP_SECRET` | 推荐 | 飞书自建应用 App Secret |
| Secret | `FEISHU_COOKIES_JSON` | 可选 | 官方接口不可用时的浏览器 Cookie 降级，见下文 |
| Secret | `AI_API_KEY` | 可选 | OpenAI 兼容文本模型密钥 |
| Secret | `VISION_API_KEY` | 可选 | OpenAI 兼容视觉模型密钥 |
| Variable | `AI_BASE_URL` | 可选 | 文本模型兼容地址，例如 `https://example.com/v1` |
| Variable | `AI_MODEL` | 可选 | 文本模型名称；与地址同时填写才启用远程摘要 |
| Variable | `VISION_BASE_URL` | 可选 | 视觉模型兼容地址 |
| Variable | `VISION_MODEL` | 可选 | 视觉模型名称 |
| Variable | `EDGE_TTS_VOICE` | 可选 | 默认 `zh-CN-XiaoxiaoNeural` |
| Variable | `CONTENT_FILTER_RULES` | 可选 | 自定义正文过滤规则，换行分隔 |

未配置 AI 时使用本地提炼，不调用远程模型。配置远程文本或视觉模型后，相应正文或图片会发送给所选服务商，请先确认数据授权范围。GitHub Models 已退役，本项目不依赖其推理 API。

### 4. 提交文档与获取 RSS

- 在阅读台粘贴链接并点击“去提交”，会打开带 `feishu-document` 标签的 Issue 模板。
- 公开 Issue 会公开显示链接。只有作者关联身份为 `OWNER`、`MEMBER` 或 `COLLABORATOR` 时，带 Secrets 的托管任务才会运行。
- 仓库维护者也可以在 Actions 手动运行 `hosted`，可选填写一个文档链接。
- 定时触发默认每 15 分钟一次；GitHub 的定时任务可能延迟。需要调整频率时，修改 `.github/workflows/hosted.yml` 中的 cron，并同步修改页面显示用的 `POLL_INTERVAL_MINUTES`。
- 总 RSS：`https://<owner>.github.io/<repository>/rss.xml`。
- 单篇 RSS：`https://<owner>.github.io/<repository>/rss/<文档ID>.xml`。

前端不包含 GitHub Token，也不会直接调用需要鉴权的 GitHub 写接口。Pages 每 30 秒轮询静态 JSON；更新提醒依赖页面处于打开状态，不等同于服务端即时推送。

### 5. Edge TTS 与缓存

语音使用 [`rany2/edge-tts`](https://github.com/rany2/edge-tts)，无需 Edge 浏览器或 API Key。`requirements-hosted.txt` 固定已实测版本；它是社区封装，可能受在线接口调整、网络限制或限流影响。项目会按“文本 + 音色 + 语速”计算 SHA-256 缓存键，失败最多重试三次。单篇语音失败不会阻断正文、RSS 和其他文档，下次运行会重试。

Pages 仅为最新版本预生成默认音色的音频。浏览器语速通过 HTML5 `playbackRate` 实现，无需为每个速度重复合成。站点最大 1 GB，部署最长 10 分钟，并受 GitHub Pages 当前配额约束；文档和音频较多时应定期清理订阅或改用自托管。

### 6. 可选：上传 Cookie 作为降级凭证

官方 OpenAPI 始终是首选。Cookie 权限较大、会过期，只应在明确需要时配置。上传脚本通过 GitHub CLI 的标准输入写入 Secret，不在命令参数、终端日志或项目文件中保存原始 Cookie。

```bash
npm ci
npx playwright install chromium
gh auth login
npm run cookies:upload
```

脚本会先要求确认目标 `owner/repo`，并输入 `UPLOAD`；随后打开临时浏览器，由你自行登录飞书。登录完成后按 Enter，脚本只提取飞书和 Lark 域的 Cookie，检查 48 KiB Secret 限制并上传。临时浏览器由脚本创建并在结束时关闭；如果通过 `FEISHU_CDP_URL` 接入现有浏览器，脚本不会关闭该浏览器。

Cookie 失效后需要重新运行脚本。怀疑泄露时应立即在飞书中退出相关会话或撤销凭证，并更新 Secret；不要只删除仓库文件。

### 7. 本地模拟托管构建

以下命令使用独立的临时状态和输出目录，不读取真实订阅：

```bash
node scripts/hosted-sync.mjs --state .temp/hosted-empty.json --output .temp/hosted-site --no-tts
```

需要实测在线语音时，在项目 `.temp` 中创建虚拟环境并安装 `requirements-hosted.txt`，再将 `EDGE_TTS_PYTHON` 指向该环境的 Python。只使用合成文本做测试，避免把真实文档误发送到在线服务。

## 本地 Node.js 界面与流程

```mermaid
flowchart LR
    A[飞书 docx / wiki] --> B[Feishu OpenAPI]
    B --> C[定时同步与哈希去重]
    C --> D[(本地 SQLite)]
    D --> E[RSS Feed]
    D --> F[网页阅读]
    D --> J[服务端 MeloTTS]
    J --> K[本地 WAV 与真实时间轴]
    K --> F
    C --> G[飞书群机器人]
    C --> H[通用 Webhook]
    C --> I[SSE 与浏览器通知]
```

## 本地 Node.js 快速开始

### 1. 环境要求

- Node.js **22.13 或更高版本**，推荐 Node.js 24。
- 一个飞书企业自建应用。
- 支持 HTML5 音频的现代浏览器；推荐最新版 Edge 或 Chrome。
- 如需离线朗读，使用受 sherpa-onnx-node 支持的桌面平台，并预留模型与音频缓存所需磁盘空间。

### 2. 创建并授权飞书应用

1. 在[飞书开放平台](https://open.feishu.cn/app)创建企业自建应用，获取 App ID 和 App Secret。
2. 开通权限：
   - `docx:document:readonly`：查看新版文档，必需。
   - `wiki:node:read`：查看知识空间节点信息，仅使用知识库链接时需要。
   - `sheets:spreadsheet:readonly`：查看电子表格，使用 `/sheets/` 链接时需要。
   - `bitable:app:readonly`：查看多维表格，使用 `/base/` 链接时需要。
3. 创建并发布应用版本，确保企业管理员已启用应用。
4. 授权具体资源：
   - 普通文档：文档右上角“更多” → “添加文档应用”，授予阅读权限。
   - 知识库：将应用添加为知识空间成员，并确保目标节点可读。
   - 电子表格：表格右上角“更多” → “添加文档应用”，授予阅读权限。
   - 多维表格：表格右上角“更多” → “添加文档应用”，授予阅读权限。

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

### 4. 安装依赖

```bash
npm install
```

`sherpa-onnx-node` 是语音引擎原生依赖；即使暂不启用 TTS，也应先安装项目依赖。

### 5. 配置服务端离线语音（可选）

默认使用官方 `vits-melo-tts-zh_en` 模型，支持中文、英文和中英混读。压缩包约 159 MiB，下载并解压到 `models/vits-melo-tts-zh_en/`。

Windows PowerShell：

```powershell
New-Item -ItemType Directory -Path models -Force
Invoke-WebRequest -Uri "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-melo-tts-zh_en.tar.bz2" -OutFile "models\vits-melo-tts-zh_en.tar.bz2"
tar -xjf "models\vits-melo-tts-zh_en.tar.bz2" -C models
```

macOS / Linux：

```bash
mkdir -p models
curl -L "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-melo-tts-zh_en.tar.bz2" -o models/vits-melo-tts-zh_en.tar.bz2
tar -xjf models/vits-melo-tts-zh_en.tar.bz2 -C models
```

确认模型目录包含 `model.onnx`、`tokens.txt`、`lexicon.txt`、`date.fst` 和 `number.fst`，然后在 `.env` 中启用：

```dotenv
TTS_ENABLED=true
TTS_AUTO_GENERATE=true
TTS_MODEL_PATH=models/vits-melo-tts-zh_en/model.onnx
TTS_TOKENS_PATH=models/vits-melo-tts-zh_en/tokens.txt
TTS_LEXICON_PATH=models/vits-melo-tts-zh_en/lexicon.txt
TTS_RULE_FSTS=models/vits-melo-tts-zh_en/date.fst,models/vits-melo-tts-zh_en/number.fst
```

`TTS_AUTO_GENERATE=true` 会在收录或更新后预生成正文音频；关闭后则在首次点击播放时生成。长文档首次合成可能需要等待，已生成片段会按内容哈希复用。模型及其组成文件的许可请以官方模型页面和压缩包内许可证为准。

当项目安装在包含中文等非 ASCII 字符的目录时，服务会在原生引擎初始化期间自动使用项目内的相对路径，并在初始化后恢复原工作目录。模型自身及其子目录仍建议使用英文字母、数字等 ASCII 字符；位于项目外的非 ASCII 模型路径可能受原生引擎限制。

### 6. 启动

```bash
npm start
```

打开 `http://127.0.0.1:3000`，粘贴飞书文档链接并点击“添加”。

开发模式：

```bash
npm run dev
```

### 7. Docker Compose 部署（可选）

先按上文准备 `.env`；如需离线朗读，再将模型放到项目根目录的 `models/vits-melo-tts-zh_en/`。模型不会打进镜像，也不会进入 Docker 构建上下文。

```bash
docker compose up --build -d
```

Compose 会将容器监听地址设为 `0.0.0.0`，但宿主机端口默认只绑定 `127.0.0.1:3000`。正文、历史版本、设置和 WAV 缓存保存在 Docker 命名卷 `app-data` 中；模型目录以只读方式挂载。升级时在项目目录重新执行同一命令即可保留数据。

如需让其他设备访问，请同步调整端口绑定和 `PUBLIC_BASE_URL`，并在反向代理中配置 HTTPS 与身份认证。不要把含真实凭证的 `.env` 或本地 `data/`、`models/` 提交到仓库。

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
| `TTS_ENABLED` | 未配置模型时为 `false` | 是否启用服务端离线语音 |
| `TTS_AUTO_GENERATE` | `true` | 收录或更新后是否后台预生成正文音频 |
| `TTS_MODEL_PATH` | 空 | VITS `model.onnx` 路径 |
| `TTS_TOKENS_PATH` | 空 | VITS `tokens.txt` 路径 |
| `TTS_LEXICON_PATH` | 空 | 中文模型 `lexicon.txt` 路径 |
| `TTS_RULE_FSTS` | 空 | 可选规则 FST，多个路径用逗号分隔 |
| `TTS_PROVIDER` | `cpu` | sherpa-onnx 推理提供方 |
| `TTS_NUM_THREADS` | `2` | 推理线程数，范围 1–16 |
| `TTS_DEFAULT_VOICE` | `0` | 默认音色编号；内置模型仅提供编号 0 |
| `TTS_MAX_TEXT_LENGTH` | `500` | 单个合成片段的最大字符数 |
| `AUDIO_DIR` | `data/audio` | 本地 WAV 缓存目录 |

## RSS 地址

- 全部文档：`http://127.0.0.1:3000/rss.xml`
- 单篇文档：`http://127.0.0.1:3000/rss/<文档内部ID>.xml`

页面提供一键复制。设置 `FEED_TOKEN` 后，复制的地址会自动包含访问密钥。

每次正文或标题变化都会生成一个新版本，并使用基于版本号的新 GUID，便于 RSS 阅读器把更新识别为未读条目；即使正文回滚到旧内容，也不会覆盖历史版本。`pubDate` 表示本项目检测到变化的时间，不一定等于飞书原文的精确编辑时间。旧版数据库会在启动时自动迁移；由于 GUID 规则升级，阅读器可能在首次升级时把已有条目重新显示为未读。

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

页面通过 SSE 接收实时更新。浏览器通知需要用户主动授权。受浏览器自动播放策略影响，首次使用“更新后自动朗读”前，请先手动点击一次播放按钮。语音由服务端生成，浏览器无需安装中文语音包；但未下载并配置模型时，播放接口会返回“服务端语音尚未配置”。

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
| `POST` | `/api/documents/:id/audio` | 生成或读取音频清单；支持 `version`、`mode`、`voice`、`rate` |
| `GET` | `/api/audio/<hash>.wav` | 读取本地 WAV，支持 HTTP Range 进度拖动 |
| `GET` | `/api/events` | SSE 实时事件 |

音频清单请求示例：

```json
{
  "mode": "content",
  "voice": "0",
  "rate": 1
}
```

响应包含每个片段的音频 URL、正文段落索引、真实起止时间，以及章节和 `totalDuration`。设置 `FEED_TOKEN` 后，音频地址与 RSS 一样需要携带访问密钥。

## 测试

```bash
npm test
npm run check
```

测试覆盖 URL 解析、OAuth 与凭证缓存、知识库节点解析、首次收录与更新去重、历史版本、RSS 转义、机器人签名、推送错误、音频切分与缓存、WAV 时长、Range 请求和完整 HTTP / SSE 流程，以及托管状态、静态站点、Edge TTS 缓存/重试、Cookie 域名过滤和官方接口降级。外部飞书与推送服务使用 Mock，不会发送真实消息。TTS 单元测试使用 Mock 引擎；真实模型或在线语音合成需按上文另行验收。

## 部署与安全

- 本地服务默认只监听本机。公开部署时，请使用 HTTPS 和反向代理身份认证，并设置高强度 `FEED_TOKEN`。
- `PUBLIC_BASE_URL` 必须是读者和推送接收者实际可访问的地址；仅部署在本机时，其他设备无法打开推送中的链接。
- `.env`、`.secrets/`、`.temp/`、`.cache/`、SQLite 数据库、日志、`data/audio/` 和 `models/` 均被 `.gitignore` 排除。
- 本地默认 TTS 不把播放文本发送给商业语音服务；托管 Edge TTS 会把正文或摘要发送到在线语音服务。配置远程 AI 摘要或视觉模型时，相应正文或图片也会发送到所选服务，请只使用获授权的端点。
- 不把飞书账号密码、App Secret、机器人 Webhook、Cookie 或访问令牌写进源码、Issue、截图或日志。
- 官方 OpenAPI 是首选。Cookie 仅作为托管模式的可选降级凭证，保存在 GitHub Actions Secrets；本地服务不读取网页 Cookie。
- 托管模式的 `state/hosted.json` 包含正文和历史版本，是有意纳入 Git 的公开数据文件。不要提交真实私有文档，也不要把 Pages 当作私有订阅源。
- 如果凭证或会话疑似泄露，请立即吊销并重新生成，再检查最近的使用记录和仓库历史。

更多安全说明见 [SECURITY.md](SECURITY.md)。

## 当前限制

- 仅支持新版文档 `docx`、知识库 `wiki`、电子表格 `sheets` 和多维表格 `base`；旧版文档、幻灯片和文件暂未实现。
- 正文默认通过 `raw_content` 纯文本接口获取；只有配置视觉模型后才额外读取文档块和有限数量的图片，不保留复杂表格和原始排版。
- 当前音频章节由文本标题规则识别，不等同于完整的飞书标题块目录。
- 音频接口会等待整份清单生成；长文档首次合成可能较慢，生成期间请保持服务运行。
- 内置 MeloTTS 模型只有一个中文女声；自定义模型和多引擎音色尚未提供统一界面。少量未收录字符可能被原生模型跳过并记录 OOV 警告。
- 更新检测采用轮询，不是飞书事件订阅；最短间隔为 1 分钟。
- 外部推送失败会提示，但不会自动重试。
- 默认是单用户工具，不内置多用户账号体系。
- 托管模式只保留最近 50 个文本版本，且仅为最新版本发布音频；Pages 不提供私有访问控制或实时服务端推送。
- Cookie 降级只能提取网页可见纯文本，不保留复杂排版，也不能替代官方接口的图片和修订信息。
- 托管定时任务可能延迟，且公开 Issue 会公开链接；只有受信任成员提交才会触发任务。

## 主要官方文档

- [获取文档纯文本内容](https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document/raw_content)
- [获取文档基本信息](https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document/get)
- [获取知识空间节点信息](https://open.feishu.cn/document/server-docs/docs/wiki-v2/space-node/get_node)
- [自建应用获取 tenant_access_token](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/tenant_access_token)
- [sherpa-onnx VITS 预训练模型](https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/vits.html)
- [Edge TTS 项目](https://github.com/rany2/edge-tts)
- [GitHub Pages 使用限制](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits)
- [GitHub Actions 加密机密](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets)

## License

[MIT](LICENSE)

> AI生成
