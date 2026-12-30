# AGENTS.md
<!--
  维护提醒：当以下文件变更时请同步更新此文档：
  - wrangler.toml (入口、Durable Objects、环境变量、迁移)
  - src/worker/rdp-entry.ts / src/worker/index.ts (Worker 入口、API 路由)
  - scripts/build-html.js (构建与内联流程)
  - package.json / frontend/package.json (版本同步、依赖、脚本命令)
  - src/types.ts (Env 接口、共享类型)
  - biome.json (代码格式与 lint 约定)
-->

## Project Overview

CloudSSH is a serverless Web SSH terminal, SFTP file manager, built-in Windows Remote Desktop (RDP), AI Agent assistant, and external MCP server built on Cloudflare Workers and SQLite Durable Objects.

当前版本：`2.18.1`；根目录与 `frontend/package.json` 版本必须同步，更新说明见 `CHANGELOG.md`。

专题设计、用户说明与真机验收清单已拆分至独立文档，勿在本文件重复展开：
- [docs/local-ssh.md](docs/local-ssh.md)：本地 SSH/SFTP、公网 SSH 智能路由、用户级登录项、跨站复用、浏览器统一凭据库与卡片开关展示
- [docs/ssh-compatibility.md](docs/ssh-compatibility.md)：SSH 主机密钥/证书 TOFU、MFA、浏览器私钥解锁与互操作边界
- [docs/rdp.md](docs/rdp.md) / [docs/rdp-peer.md](docs/rdp-peer.md)：内置 Windows RDP、虚拟通道、FreeRDP WASM 与 WebRTC 常驻连接器
- [docs/agent-context-memory.md](docs/agent-context-memory.md)：Responses Agent 上下文压缩、提示词缓存统计、短线恢复与服务器记忆
- [docs/mcp.md](docs/mcp.md)：外部 AI 助手个人 MCP 配置、Access 准入、权限模型与故障排查
- [docs/mobile-ux.md](docs/mobile-ux.md)：PWA 安装与移动端终端/SFTP/玻璃主题交互
- [docs/local-fonts.md](docs/local-fonts.md)：字体与图标自托管裁剪流程
- [tests/README.md](tests/README.md) / [tests/interop/README.md](tests/interop/README.md)：测试套件、E2E 隔离契约、CI 档位与 SSH 互操作

## Architecture & Key Directories

- **Frontend** (`frontend/`): TypeScript + Vite + xterm.js + CodeMirror 6 + Tailwind CSS（PostCSS 本地构建）
- **Backend** (`src/`): Cloudflare Workers（生产入口 `src/worker/rdp-entry.ts`，`test` CI 预览入口 `src/worker/rdp-preview-entry.ts`，核心路由 `src/worker/index.ts`）+ 5 个 SQLite Durable Objects
- **SSH / SFTP Protocol** (`src/ssh/`): 纯 TypeScript SSH-2.0 与 SFTP v3 实现（无外部 SSH 生产库）
- **Local Component & Smart Routing** (`tools/cloudssh-local/`, `src/local/`, `src/worker/route-*.ts`): 独立构建的 Go 本机回环服务（内嵌离线前端、极简 `/route` 壳与 Web Worker SSH/SFTP 引擎），支撑局域网本地设备与公网 Linux SSH 自动择路直连（服务端密码认证 + SSH 换钥交接）
- **Windows RDP** (`src/worker/rdp-*.ts`, `src/worker/rdp-client/`, `tools/rdp-peer/`): 随包 FreeRDP 3.33.1 WASM、Worker 中继/信令与独立构建的 Go Windows WebRTC 连接器
- **Build Process**: `scripts/build-html.js` 构建前端并将单 bundle JS/CSS 与固定 PWA 资产内联至 `src/worker/html.ts`

```text
src/
├── worker/
│   ├── rdp-entry.ts / rdp-preview-entry.ts  # 生产 / 测试 CI Worker 入口（导出 5 个 DO 与按需 RDP 资产）
│   ├── index.ts              # 核心 HTTP/WS 路由、Origin 校验、限流、认证与各子模块调度
│   ├── durable-object.ts     # SSHSessionDO：WebSocket ↔ TCP/Tunnel/跳板链与会话保活
│   ├── user-db.ts            # UserDBDO：账户 SQLite 分片（服务器/凭据库/片段/主题/RDP/MCP/记忆 Alarm）
│   ├── share-do.ts           # SSHShareDO：一次性分享凭证、设备恢复挑战与只追加审计
│   ├── mcp-execution.ts      # MCPExecutionDO：每个人令牌最多 2 条无头 SSH 短连接池
│   ├── rdp-device-auth.ts    # RdpAuthorityDO：部署级 RDP 设备签名根（自动生成、不导出）
│   ├── ssh-session.ts        # SSH 会话状态机、多通道路由、保活、SFTP 与 Agent 协作
│   ├── sftp-handler.ts       # SFTP v3 传输、断点续传、流式 ZIP 打包（sftp-zip.ts）与有界递归删除
│   ├── sftp-archive-budget.ts / sftp-delete-budget.ts / direct-tcpip-stream.ts / tunnel-stream.ts
│   ├── ssh-interactive-auth.ts / ssh-detached-buffer.ts / terminal-output-guard.ts / idle-timeout.ts
│   ├── auth.ts / admin-binding.ts / admin-binding-state.ts / cf-ssh-ca.ts / dns-check.ts / ip-geo.ts
│   ├── os-detect.ts / server-memory-store.ts / server-tags.ts / share-audit-writer.ts
│   ├── expiry-store.ts / expiry-notify.ts    # 服务器到期/自动续期存储与 Telegram/飞书 Alarm 提醒
│   ├── route-{store,auth,measure,login}.ts  # 公网直连票据、认证、测量与换钥交接
│   ├── pwa.ts / html-cache.ts / version-check.ts
│   ├── mcp.ts / mcp-auth.ts / mcp-tools.ts / mcp-store.ts / mcp-sftp.ts  # 无状态 MCP 与加密配置存储
│   ├── rdp-routes.ts / rdp-store.ts / rdp-relay.ts / rdp-direct-dns.ts / rdp-transport.ts
│   ├── rdp-devices.ts / rdp-peer-rooms.ts / rdp-connect-crypto.ts / rdp-connector-{archive,download}.ts
│   ├── rdp-client/           # 随包 FreeRDP WASM 与隔离运行帧脚本（.rdp-text / .rdp-bin）
│   │   ├── agent/            # core / ai-request-headers / responses-client / responses-provider-presets / responses-errors /
│   │   │                     # context / context-limits / checkpoint / memory / memory-provider / local-agent-session /
│   │   │                     # tools / tool-executor / prompt / safety / ssrf / terminal-context / exec-channel / types
│   │   └── html.ts           # 自动生成，禁止手工修改
│   ├── local/                # engine.ts / route-login.ts（独立构建进 CloudSSH Local 的离线 SSH/SFTP/Agent-exec Web Worker）
│   ├── ssh/                  # transport / packet / kex / kex-curve25519 / kex-ecdh / algorithms / auth / channel /
│   │                         # crypto / der / exec-error / keys / host-key / pkcs / user-cert / sftp / sftp-reader / sftp-types / utils
│   └── *.ts                  # 前后端共享 Schema 与策略（types, version, ai-endpoint, ai-model-policy,
                              # agent-{cache-usage,response-diagnostics,session-state}, credential-schema,
                              # known-hosts-schema, local-protocol, mcp-schema, mobile-shortcuts-schema, os-key, rdp-schema,
                              # route-{auth,handoff,protocol}, server-expiry-schema, server-memory-schema, server-tags,
                              # sftp-{download,drop,upload}-policy, share-resume-schema, snippet-schema, tcp-port-policy,
                              # terminal-output-policy, theme-schema）

frontend/
├── public/                   # manifest.webmanifest / sw.js / pwa/*.png
└── src/
    ├── main.ts / app-bootstrap.ts / pwa.ts / version-notice.ts / api-errors.ts / ui-feedback.ts
    ├── terminal.ts / terminal-{layout,selection,remote-copy,status,output-ack,text}.ts / tab-manager.ts
    ├── mobile-terminal.ts / mobile-input.ts / mobile-shortcuts-manager.ts / manual-paste-dialog.ts
    ├── sftp-panel.ts / sftp-{dialogs,dropped-upload,editor-session,helpers,link-resolver,selection,transfer}.ts
    ├── code-editor.ts / editor-content.ts / sha256-stream.ts
    ├── rdp-{workspace,manager,connector-setup,fullscreen,latency,clipboard,files,shortcuts}.ts
    ├── auth-form.ts / auth-challenge-dialog.ts / admin-github-binding.ts / admin-hash-generator.ts / password-stretch.ts
    ├── private-key-{import,unlock}.ts / cf-ssh-ca.ts / known-hosts.ts / device-identity.ts
    ├── server-list.ts / credential-manager.ts / expiry-{fields,reminders}.ts / share-{manager,session}.ts / snippet-{manager,store,variables}.ts
    ├── mcp-{manager,client-config,config-draft,permission-editor,activity,activity-view}.ts / mcp-manager.css / server-removal.ts
    ├── anonymous-devices.ts / browser-devices.ts / device-{card,fields}.ts
    ├── local-{access,device-form,platform,session,setup,vault}.ts / local-device.css
    ├── smart-routing.ts / route-{access,frame,quality}.ts / site-trust.ts / local-trust-guide.ts
    ├── agent/                # agent-panel / code-actions / local-agent-client / response-errors / session-draft / terminal-selection-context
    ├── ai-config.ts / theme.ts / theme-segmented.ts / drawer-segmented.ts / drawer-swipe.ts / spring.ts
    ├── custom-theme-manager.ts / app-modal.css / modal-ui.ts / assistant-{icons.ts,ui.css} / style.css
    ├── host-display.ts / network-quality.ts / os-icons.ts / port.ts / regions.ts / clipboard.ts
    └── i18n/                 # index.ts + locales/{zh-CN,zh-TW,en-US}.ts

tools/cloudssh-local/         # Go 本机回环服务（site_trust.go 逐站信任、route_{auth,ssh}.go 公网直连与 network*.go 网卡感知），内嵌离线前端、极简 /route 壳（route.html）与 src/local/engine.ts Web Worker
tools/rdp-peer/               # Windows 常驻 WebRTC 连接器（Go，独立打包发布，不进 Worker/前端）
docs/                         # 专题文档 + GitHub Pages（docs/index.html, docs/theme-editor/**）
scripts/                      # build-html / build-local / component-build-id / font-assets / subset-material-symbols /
                              # sync-theme-editor / build-freerdp / package-freerdp / build-rdp-peer / build-rdp-preview /
                              # package-rdp-connector / generate-pwa-icons / hash-password / push-test / test-rdp-peer / CI 脚本
tests/                        # Vitest 单元/SSH/Worker/构建、Playwright Chromium + 移动 WebKit、tests/interop/
```

## Development Commands

根目录已配置 `pnpm-workspace.yaml`，**只需在仓库根目录执行一次** `pnpm install --frozen-lockfile`（会同时安装根目录与 `frontend/` 依赖，无需进入 `frontend/` 单独安装）。

```bash
pnpm install --frozen-lockfile   # 安装根目录与 frontend 工作区依赖
pnpm run dev                     # 构建内联前端并启动本地 Wrangler (http://localhost:8787)
pnpm --dir frontend run dev      # 可选：前端 Vite 热更新（代理 /api 到 localhost:8787）
pnpm run build:frontend          # 构建并内联前端至 src/worker/html.ts（部署前必需）
node scripts/build-local.mjs     # 另行生成六套本地设备包至 dist/local；--web 仅生成离线资源和构建标识
node scripts/build-local.mjs --print-build  # 只在内存构建并输出组件内容标识与可选排序信息，无需 Go
node tests/local-ssh.mjs --webkit # 构建离线 UI 后，临时 OpenSSH + Chromium/WebKit 本机联调
pnpm run sync:theme-editor       # 同步内置主题与字体到 docs/theme-editor/
pnpm run hash-password           # CLI 生成 ADMIN_PASSWORD_HASH
pnpm run typecheck               # Worker + 双测试 tsconfig + Frontend 全部类型检查
pnpm test                        # Vitest 单元与集成测试（默认跳过进程级 interop）
pnpm run test:coverage           # 覆盖率报告（output: coverage/）
pnpm run test:e2e                # Playwright Chromium + 移动 WebKit E2E 与 axe 无障碍检查
pnpm run test:interop            # 显式运行本机 OpenSSH + Go 网关互操作（需 sshd/ssh-keygen + Go ≥1.24）
pnpm run verify                  # 完整本地质量门禁：typecheck + test + build:frontend + test:e2e
pnpm run deploy                  # 构建前端并部署 production (cloudssh)
pnpm run deploy:test             # 构建前端并部署 test (cloudssh-test)
```

> **供应链策略约束**：`pnpm-workspace.yaml` 已启用 `blockExoticSubdeps` / `minimumReleaseAge: 10080`（7 天）/ `trustPolicy: no-downgrade`。frozen-lockfile 部署不受影响；升级依赖到发布不足 7 天的新版本会被拦截，届时再决定等待或调整策略，勿误判为环境故障。

## Critical Build Process, Fonts & PWA

1. 生产前端**不单独托管**，也不启用 Workers Static Assets（以保留原生 `ctx.access` 上下文与文档隔离）：`scripts/build-html.js` 通过 Vite 构建出**唯一一个 JS 与唯一一个 CSS bundle**，检查 HTML 闭合标签注入后内联为单 HTML 字符串，并连同固定白名单 PWA 资源写入 `src/worker/html.ts`。
2. **`src/worker/html.ts` 为自动生成文件，禁止手工修改**；构建脚本从不自动安装依赖。
3. **自托管字体与图标**：`Material Symbols Outlined` 与 `JetBrains Mono` 存放于 `frontend/src/assets/fonts/`，由 Vite 定向强制内联，构建前经 `scripts/font-assets.js` 校验完整字节、拒绝独立字体产物与外部 `@font-face` URL。新增图标须运行 `scripts/subset-material-symbols.py` 并 `pnpm run sync:theme-editor`，详见 [docs/local-fonts.md](docs/local-fonts.md)。
4. **PWA**：清单 `id`、`start_url`、`scope` 固定为 `/`，绝不从分享片段或回调 URL 派生。`/sw.js` 仅处理同源无查询参数的顶层根路径 GET 导航，断网时展示内嵌重试页（保留 URL fragment），**禁止**将应用 HTML、API 响应、凭据、终端输出或用户数据存入 Cache Storage。更新图标 artwork 时才运行 `node scripts/generate-pwa-icons.mjs`。详见 [docs/mobile-ux.md](docs/mobile-ux.md)。

## Durable Objects

5 个活跃 SQLite Durable Objects（`wrangler.toml` 声明绑定与只追加 migration）：

1. **SSHSessionDO** (`src/worker/durable-object.ts`)：管理浏览器 WebSocket ↔ 出站 TCP/Tunnel/跳板链与 SSH 会话；SSH/SFTP 通过 Hibernation API 接收 WS，但活跃出站 TCP 期间不会休眠。只有 `waiting` 状态的匿名连接可一次性提交配置。`/api/agent/local` 用标准 WebSocket 独立分流，断线后不复用确认或执行状态。
2. **UserDBDO** (`src/worker/user-db.ts`)：按账户路由键分片的 SQLite 存储（用户、SSH 服务器、凭据库、已知主机、命令片段、自定义主题、移动快捷键、AI 配置、服务器记忆与 Alarm 后台提炼、到期提醒配置与 Alarm 推送调度、MCP 单例配置与近期活动、RDP 设备与待机连接器）。仅受信任的账号/建库入口可初始化新分片，未建库分片收到会话/票据查询只读返回 404；会话过期按 SQLite 日期值比较。
3. **SSHShareDO** (`src/worker/share-do.ts`)：单个随机分享能力的单次领取、短时票据、设备绑定断线恢复、到期/撤销与只追加审计日志。
4. **MCPExecutionDO** (`src/worker/mcp-execution.ts`)：每个个人 MCP 密钥对应的无头 SSH 连接池（最多 2 台服务器、每台一次操作、约 60s Alarm 空闲释放，`v3`）。
5. **RdpAuthorityDO** (`src/worker/rdp-device-auth.ts`)：部署级 RDP 设备封装签名根（按需生成、不导出、无需 Secret，`v4`）。

> 原生 iPhone 开发预览已退役：保留 `wrangler.toml` 中的 `v5` 历史与 `v6` 删除 `MobileAuthDO` 迁移。新增 DO 必须追加新且不可复用的 migration tag，不得通过删 Worker 作为常规迁移。

## Environment Variables

默认值见 [wrangler.toml](wrangler.toml)（生产 / `env.test`）；敏感项务必通过 Dashboard **Secret** 或 `pnpm exec wrangler secret set <NAME>` 配置，避免被 `wrangler deploy` 覆盖：

- `IDLE_TIMEOUT`（默认 `30m`）：用户无操作空闲超时（支持 `30m`/`1h`/秒数，`0` 禁用；被动输出、ping、keepalive、ACK、等待确认均不刷新活动）。
- `REQUIRE_AUTH`（默认 `false` / `true`）：设为 `true` 禁止匿名 SSH，要求有效登录（分享走独立能力）。
- `ADMIN_PASSWORD_HASH`（Secret）：单管理员密码校验值（`pbkdf2$sha256$<iter>$<salt>$<verifier>`），优先级最高；可通过站点 `#password-setup` 或 `pnpm run hash-password` 生成；可选绑定/换绑 GitHub 账户。
- `CF_ACCESS`：设为 `true` 强制 Access 模式（仅做模式门控，不能替代边缘 Access 策略）；未设时也会按运行时可信 `ctx.access` 自动识别。
- `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`（Secret）/ `BASE_URL`：GitHub OAuth 与可选固定回调 origin。
- `GITHUB_ALLOWED_USER_IDS`：可选逗号分隔的 GitHub 数字用户 ID 白名单；省略不限，设为空或格式非法时 fail closed。
- `TURNSTILE_SITEKEY` / `TURNSTILE_SECRET`（Secret）：可选人机验证（须成对配置）。
- `DEBUG_MODE`（默认 `false` / `true`）：开启排障诊断（含受限白名单错误码日志），生产日常关闭。仅显式 `true` 时 `/api/config` 附带 `routeDebug: true`；登录后浏览器控制台 `[CloudSSH route]` 仅输出本页临时序号、线路、固定原因、测量统计与退避秒数，严禁地址、账号、指纹、能力、原始异常与持久标识。

## API Routes

| Route | Method | Auth | Description |
| --- | --- | --- | --- |
| `/api/config` | GET | No | 认证模式、Turnstile/GitHub/Access/密码参数、RDP/连接器能力标识（不暴露白名单） |
| `/api/health` / `/api/version` | GET | No | 健康检查 / 官方 `main` 稳定版检查（缓存元数据，失败返回 `latestVersion: null`） |
| `/api/verify` | POST | No | Turnstile 人机校验 |
| `/api/auth/github` / `/api/auth/callback` / `/api/auth/logout` | GET / GET / POST | No | GitHub OAuth 跳转与回调（含 `bind.` 管理员绑定流程）、退出登录 |
| `/api/auth/me` | GET | Yes | 返回当前登录用户信息 |
| `/api/auth/password/login` | POST | No | 单管理员密码登录（Origin + 可选 Turnstile + DO 节流 + 恒时比对） |
| `/api/auth/admin/github[/start]` | GET/POST/DELETE | Yes | 管理员 GitHub 绑定状态查询、重验密码发起、确认或取消 |
| `/api/servers` / `/api/servers/:id` | GET/POST / PUT/DELETE | Yes | 保存服务器 CRUD；删除事务级联清理记忆、MCP 授权与近期活动 |
| `/api/servers/:id/connect` | POST | Yes | 签发一次性 SSH 连接票据（可选显式单次 RSA-SHA2 原指纹验证） |
| `/api/servers/:id/route` | POST | Yes (HTTPS + Same-Origin) | 网络标记复核（`network`，204）、自动测量、拨号、认证封装及释放会话能力 |
| `/api/servers/:id/route-login` | WebSocket | Yes (HTTPS + Same-Origin) | 一次性子协议票据，云端密码认证、换钥与交接 |
| `/api/servers/:id/memory` | GET | Yes | 读取服务器工作历程与知识库 |
| `/api/servers/:id/work-logs[/:logId]` | POST / DELETE | Yes | 手动新增或删除工作历程 |
| `/api/servers/:id/knowledge[/:kId\|/batch]` | POST / DELETE | Yes | 新增、更新、删除或批量删除服务器知识/凭据 |
| `/api/credentials` / `/api/credentials/:id` | GET/POST / PUT/DELETE | Yes | 账户级 SSH 凭据库（仅 `password`/`publickey`，禁止原地改类型，引用中禁止删除） |
| `/api/known-hosts` | GET/POST/PUT/DELETE | Yes | 路由作用域主机指纹与可空 `key_type` 管理 |
| `/api/snippets` / `/api/snippets/:id` | GET/POST / PUT/DELETE | Yes | 账户隔离命令片段（每用户 ≤100 条） |
| `/api/user/theme` / `/api/user/mobile-shortcuts` | GET/PUT/DELETE | Yes | 多套自定义主题库（≤20 套）与移动端快捷键配置 |
| `/api/user/expiry-reminders[/test]` | GET/PUT / POST | Yes | 服务器到期提醒设置（Telegram / 飞书）与限流测试推送 |
| `/api/ai/config` / `/api/ai/models` | GET/PUT / POST | Yes | AI Responses 配置与同 `base_url` 绑定免密拉取模型列表 |
| `/api/servers/:id/shares` | GET/POST | Yes | 列出或签发一次性 SSH 分享 |
| `/api/shares/:id` / `/api/shares/:id/audit` | DELETE / GET,DELETE | Yes | 撤销分享；读取或终态清空分享审计 |
| `/api/share/claim` | POST | No | 原子领取分享能力并返回短时连接票据 |
| `/api/ssh` / `/api/ssh/sftp` / `/api/agent/local` | WebSocket | Conditional / Yes | 同源 SSH 终端、独立 SFTP 附着连接与局域网/公网直连云端 AI Agent 编排通道（含限流） |
| `/api/cf-ssh-ca/sign` | POST | Access + Same-Origin | Cloudflare Zero Trust 原生 SSH CA 证书签发代理 |
| `/mcp` | POST | Personal Bearer (+ Access) | 无状态 Streamable HTTP MCP 端点（GET/DELETE 返回 405） |
| `/api/mcp/config[/credentials\|/rotate]` | GET/POST/PUT / POST | Yes | 账户唯一 MCP 元数据、权限保存、明确复制解密、按 `expectedId` 原子轮换密钥 |
| `/api/mcp/context` / `/api/mcp/activity` | POST / GET | Yes | 单标签页终端输出显式共享与有界近期操作摘要 |
| `/api/rdp/profiles[/:id[/(connect\|trust\|login-identity\|peer-renew\|connector\|connector-setup)]]` | GET/POST/PUT/DELETE | Yes (HTTPS) | RDP 设备 CRUD、加密登录出票、指纹信任/换证、连接器专用 ZIP 与解绑 |
| `/api/rdp/session` / `/api/rdp/peer/session` | WebSocket | Yes (HTTPS) | RDP 中继与浏览器 WebRTC 信令 |
| `/api/rdp/device/(register\|challenge\|standby\|attach)` | POST / WS | Device Cap (+ Access) | Windows 连接器机器注册、待机与对等信令 |
| `/rdp/:id` / `/rdp/:id/client` / `/rdp/assets/*` | GET | Yes (HTTPS) | COOP/COEP 隔离桌面工作区、运行帧与随包 FreeRDP 资产 |
| `/manifest.webmanifest`, `/sw.js`, `/pwa/*.png` | GET/HEAD | Edge policy | 固定 PWA 安装资源 |
| `/api/mobile`, `/api/mobile/*` | Any | No DB lookup | 已退役原生预览路由，固定返回 410 JSON (`no-store`) |

## Core Engineering & Security Invariants

修改对应模块时必须守住以下边界，勿以“简化”或“兼容旧行为”绕过：

### 1. 构建、样式、UI 与安全渲染
- **Tailwind & Biome**：Tailwind 通过 `frontend/postcss.config.cjs` 本地构建，勿引入 CDN；代码格式以 `biome.json`（单引号、`lineWidth: 100`）为准。
- **站内弹窗（`app-modal.css` / `modal-ui.ts`）**：新弹窗优先原生 `<dialog class="app-modal">` + `.app-modal__panel`（内边距用 `.app-modal__inset`，宽度用 `--app-modal-width`），标题与关闭按钮复用 `createModalHeader` 或 `.app-modal__header/.app-modal__title/.app-modal__close`，不私设背景/圆角/遮罩/赛博朋克顶线；RDP 证书弹窗在隔离帧内复用同份 CSS，父框只同步白名单主题变量。编辑已有配置按实际提交语义对比基线（未改禁用保存，留空保留凭据仅在显式替换/清空时标脏）。
- **XSS 与重定向防护**：动态值进 `innerHTML` 必须经 `escapeHtml`、可信 i18n 词条或 DOMPurify 消毒，纯文本用 `textContent`；Agent 流完成仅复制已消毒容器 HTML。所有重定向须显式校验目标来源。
- **CSS 与布局关键守卫**：保留 `.drawer-segmented-btn.hidden { display: none }`（避免同特异性覆盖 Tailwind `.hidden`）；`#terminal-section` 切页仅用纯透明度动画（禁止 `transform`，以免破坏内部 `position: fixed` 抽屉包含块）；应用背景位于与 `#app` 平级的 `.app-background`（仅用 `transform` 合成，支持 `prefers-reduced-motion`）；统一复用 `frontend/src/spring.ts` 与 `drawer-swipe.ts`（手势限于头部）；首屏保持 `#app[hidden][inert]` + `#app-loading` 并行拉取 `/api/config` 与 `/api/auth/me`（10s 超时、失败不降级匿名）。
- **三语同步**：所有面向用户的文案须走 `frontend/src/i18n` 并同步 `zh-CN.ts`、`zh-TW.ts`、`en-US.ts`（`tests/i18n.test.ts` 校验词条与 `{var}` 占位符对齐）。

### 2. 认证、Access 与 CSRF 边界
- **同源校验**：`/api/ssh`、`/api/ssh/sftp` 等 WS 升级强制 `Origin === url.origin`；所有 `/api/` 写请求若显式携带跨源 `Origin` 必须在认证与副作用前返回 403。
- **入口预算与票据**：人机验证、分享领取和密码登录的 JSON 请求体按流限制为 8 KiB；智能路由封装另用 128 KiB。账户管理与服务器记忆响应设 `no-store`，转发升级时保留原 WebSocket。匿名手动 SSH 仅接受白名单连接字段；独立 `?wsUrl=` 仅允许同源 `/api/ssh`。保存服务器的票据须匹配当前登录、账户分片及认证模式。恢复、分享、连接票据不能混用，恢复入口先检查会话名与令牌格式。
- **认证模式优先级**：未绑定管理员 GitHub 时为 `ADMIN_PASSWORD_HASH > CF_ACCESS / ctx.access > GitHub OAuth > Anonymous`。模式间严禁串用会话或一次性票据；密码登录浏览器端 PBKDF2 预拉伸、服务端恒时比对 + `-1` DO 持久化节流，坏哈希 fail closed。管理员 GitHub 绑定（`#228`）首次绑定不可撤销（同事务退休 `-1` 本地数据），换绑 CAS 仅改路由与随机代际。
- **Access 准入与身份分离**：仅当前调用可信 `ctx.access` + 合法 `aud` 才成立原生准入，`CF_ACCESS` 或原始请求头绝不可冒充；仅精确 `/mcp` 与 4 条 RDP 机器路由跳过 `getIdentity()` 用户资料读取，网页/管理/CA 签发仍强制要求有效邮箱。

### 3. SSH 协议、认证、主机信任与 SFTP
- **认证语义**：显式 `authMethod: 'none'`（RFC 4252 §5.2）拒绝后直接正常关闭（1000），绝不回退其他方式；`password` 允许显式空串 `''`（勿按真值判断）；`publickey` 要求非空私钥。RFC 4256 挑战与公钥 `partial_success` 后的 password 第二因素均须绑定随机挑战 ID 与发起 WebSocket，且绝不记录用户名（可能含 bearer 类密钥）或挑战响应。
- **主机密钥与证书 TOFU**：`host-key.ts` 支持 Ed25519、ECDSA P-256/384/521、RSA-SHA2 裸钥与 OpenSSH 主机证书（≤64KiB），始终严格验签、fail closed；使用原始证书算交换哈希 `H`，按底层裸公钥指纹与 `key_type` 优先协商，rekey 换钥立即断开。详见 [docs/ssh-compatibility.md](docs/ssh-compatibility.md)。
- **浏览器私钥解锁与 Cloudflare SSH CA**：`bcrypt-pbkdf` 仅用于浏览器本地解密（严格 KDF/DER 预算，口令不出浏览器，解锁私钥仍进 Worker 签名）；Cloudflare SSH CA 仅在 `cf_access` 模式开放，不支持跳板与分享。
- **跳板链、Tunnel 与 SSRF**：跳板链最多 3 跳且不可成环/删除被引用节点；公网 SSRF 与 DoH DNS 防重绑定（`dns-check.ts`）作用于最外层直连目标与 AI `base_url`；`DirectTcpipStream` 正常 EOF/CLOSE 须先排空缓冲区。Tunnel `TunnelWebSocketStream` 必须在 **SSH 加密后**限制单条 WS 二进制消息 ≤16KiB，出站握手 `redirect: 'manual'`，且禁用自动 IPinfo 推断（跳板下游同样禁止 IPinfo 查询）。
- **解析与取消**：公网域名的 A/AAAA 查询都须成功，允许单栈但至少有一个可用地址；截断、失败或含受限地址时拒绝。预检不能保证后续重解析得到相同地址。客户端离开或分享撤销须取消在途拨号并逆序释放跳板。Tunnel 入站按字节和小帧成本合计限制在 8 MiB。
- **背压与解析有界性**：SSH 前导 ≤64KiB、单行 ≤255B；GCM/CTR 解密错误立即断开并标 `packet_error`（前端不自动重连）。`TerminalOutputGuard` 限制已连接终端未确认输出 ≤4MiB 且 60s 无 ACK 进展时正常关闭（不自动重连）；保活每会话最多 1 个在途探针、按真实出站序号匹配 `81/82/UNIMPLEMENTED`。
- **SFTP 生命周期**：只有已收到 OPEN_CONFIRMATION 的通道可发 CLOSE（远端 ID 0 合法），已取消通道的迟到确认按真实 ID 清理；收到远端 EOF 时即补发 CLOSE，替换 SFTP WebSocket 时先关闭旧通道。目录和编辑读取应回传请求 ID，编辑读取确认文件缩短后再发送实际字节长度；关闭面板不得触发建连。所有上传取消均走串行队列并在清理确认后再启动下一文件；上传在服务端独立限制待写字节和分片数；递归进入子目录前重新 LSTAT，计入删除预算。
- **SFTP**：共享前后端策略（`sftp-upload-policy.ts` / `sftp-download-policy.ts` / `sftp-drop-policy.ts`）；流式 SHA-256 校验与断点续传、下载/上传 500MiB 上限、流式 ZIP 打包与有界递归删除（`SFTPDeleteBudget`）、按需软链接 `STAT`（删除链接本身绝不递归）、混合拖放先扫描后父级优先创建、CodeMirror 在线编辑（≤2MB、冲突检测、UTF-8 可存 / GB18030 只读）。
- **公网 SSH 传输**：桌面 HTTPS 登录后仅对已固定指纹的普通直连目标自动择路；没有本机访问条件或组件时走 Worker。通用 `install` 不接受域名。用户主动进入本地设备表单或安装/更新流程后，首次就绪可在原区域内联引导信任；安装指引刷新仅在本标签短时延续（卡片关闭时须先确认可静默检测，不因此挂载本地设备帧）。已展示或已信任不再提示，保留表单手动入口；默认启动、后台择路和单独恢复卡片偏好不主动展示。浏览器只记提示偏好与短时安装意图，不缓存信任决定或令牌。信任须由用户点击进入不可嵌入的回环 `/site-trust` 顶层页面；一次性请求在 Go 内绑定探测的精确 HTTPS Origin，须在本机显式确认，禁止 URL 指定站点、自动同意、沿用旧版安装绑定或将旧单目标记录扩为整站信任。可单独撤销，升级保留已确认站点，卸载删除。每次测量与拨号都要先检查回环访问条件、通过 HEAD 取得 `smart-route-v3` 和新的一次性 permit，仅交给独立 `/route` 帧；`/route-ssh` 在 DNS 前校验 permit 与签名票据的站点一致，解析后再次检查撤销、过期和公网目标，保留 SSH 标识校验。后台测量只读 SSH 标识，排除跳板、Tunnel、SSH CA、分享和 MCP。点击目标优先，复用同目标在途测量，不跳过限流、不等下一轮。多目标首屏为点击预留 3.2 秒；前端全局 60 秒滑窗最多 10 次（后台至多用到第 8 个名额、后台间隔 ≥6.1 秒、主动间隔 ≥1.1 秒），每台至少间隔 60 秒，保留服务端与组件独立限制。统一自动选路，服务器卡片不提供手动选项，不沿用旧偏好。终端状态栏展示本次线路和两段合计 RTT。仅真实连接或克隆可为首轮、或前一轮本机快速且明显领先的确认轮分阶段限时等待：先等最多 1.2 秒，组件许可有效时可再等 1.5 秒取得本机结果，仅本机快速成功才给慢侧最多 3 秒返回。权限引导与测速排队、预算及结果分离；仅主动点击触发的本机访问确认 HEAD 可等 30 秒，授权过程中不得提前开始中转登录。首次完整配对且本机 ≤150ms、Worker 耗时 ≥本机 3 倍且差值 ≥150ms 时，本次点击即可试用直连（2 分钟内有效，不授予保持期，失败冷却后仍须多轮）；其余明显优势需两轮独立测量，普通优势需三轮。两条线路统一采用 70% 中位数 + 20% 近期指数平均 + 10% P90；高位耗时仍明显低于另一侧中位数时优先，不给抖动重复扣分，不根据 SFTP 吞吐量选路。近 15 分钟两侧各有至少三次有效 SSH RTT 时优先使用实际交互样本，否则只比较成对探测。近似平局保持最近实际线路；保持期内两轮明确反转或真实 SSH 变差可提前退出。仅目标通过校验且实际拨号后耗尽预算的 Worker 超时可作为可靠性证据，禁止把拒绝、缺测或 API 错误算成慢线路。身份或认证失败禁止自动换线。私钥只在云端签名；密码认证由 Worker 完成，必须在新一轮 KEX 双向 NEWKEYS 后才能交接新密钥、序号和未读数据，禁止向浏览器交出密码、认证阶段密钥或可解密密码的认证包。AgentCore、模型、审批与记忆始终在云端，服务器身份只取自已验证的会话能力。
- **本地设备**：匿名页不提供局域网入口、不检测组件、不接入回环会话。局域网功能仅在桌面端登录后选择本地设备或用户空间「显示本地设备」已开启（含刷新恢复）时，对固定回环根地址发起无凭据 HEAD 检测；局域网功能不绑定站点、不人工配对；对 HTTPS 或本机开发来源按短时检测记录和精确 CSP 限制嵌入（`/`、`/devices` 及兼容 `/saved`），展示不代表信任。跨帧仅同步白名单语言、内置主题与布局（含列宽、对话框及会话全屏态），禁止云端传入连接参数、搜索词、标签或凭据。仅本机表单或 `/devices` 卡片用户操作可发起连接，授权接口和 WS 严格同源，临时公钥按单次挑战登记。禁止用 URL 或配置切换本地构建模式；本地 UI 无第三方脚本、不走云端 API，按签名目标限制私有 IP、校验 Host/Origin 与 SSH 标识，本地组件须在 KEX 验签后、认证前按目标 IP 与端口自动登记并回读首个指纹（无需人工弹窗），存储失败或指纹损坏时拒绝登录；已有指纹变化仍须拦截并提示人工核对。连接表单与卡片帧要求 `early-pong`、`device-cards`、`device-edit` 及 `unified-tabs` 能力；用户点击建立的单条本地会话在 KEX 与 TOFU 完成后通过 `MessageChannel` 桥接到父页统一 `TabManager`（凭据、凭据库、`/authorize` 签名与已知主机指纹仍严格留在回环源）；登录用户可在本地标签按需启用云端编排 / 本地执行的 AI Agent（`/api/agent/local` 同源鉴权 WS，API Key 留在服务端，命令在本地 `engine.js` `exec` 通道执行，不写入云端服务器记忆）。本地引擎在 SSHSession 建立前也必须回传有界心跳 ID，不延长拨号超时或替代 SSH 保活。网页构建通过 `scripts/build-local.mjs --print-build` 计算组件内容标识（`scripts/component-build-id.js`：生产 Go 源码、模块依赖与未压缩离线资产，排除站点版本与 Artifact ID），仅在既有 HEAD 读取 `X-CloudSSH-Build` 与可选官方顺序 `X-CloudSSH-Build-Order`。缺能力必须升级，标识缺失或不匹配仅提示可选更新，禁止按哈希排序或引导降级。本地组件安装和更新统一直达官方 GitHub Release `cloudssh-local` 的最新 ZIP；回环响应不可控制下载 URL。生产构建校验 `CLOUDSSH_LOCAL_PUBLISHED_BUILD` 与本地计算的组件内容标识一致并清空预览 ID；test CI 另注入本次构建的 GitHub Artifact 数字 ID 供预览，不将本地引擎或各平台程序打入 Worker。
- **浏览器设备卡片与统一凭据库**：`local-vault.ts` / `local-device-form.ts` / `device-fields.ts` / `device-card.ts` 统一承载局域网（回环源 `cloudssh-local-vault`）与匿名模式（站点源 `cloudssh-anonymous-vault`）的「保存设备」生命周期与服务器卡片展示（右上角标 `本地设备`，无云端管理 ID，不混入云端服务器表）。局域网表单支持名称与标签；匿名页「保存设备」仅展示紧凑「最近连接」列表（填入、直连、编辑、删除），不显示名称与标签输入框，匿名标签页及用户空间未命名匿名卡片使用 `用户名@主机`，匿名编辑和重存凭据保留已有名称与标签。使用每条记录独立的不可导出 AES-256-GCM CryptoKey，绑定站点、目标、用户名、认证方式和 `savedAt`，仅在首次 `shell_ready` 后同事务提交；支持纯元数据版本校验编辑（不解密重写密文）与确认删除，旧版 `localStorage` 仅迁移含 `encryptedCred` 的记录且不导入普通历史，旧版 v1 仅保留重存或删除路径。用户空间本地编辑使用与云端共用的 `server-modal-*` 布局，只含名称标签、主机端口、用户、认证方式及凭据，不显示网络连接方式、凭据库、连接区域、跳板或到期设置；仅匿名连接页可改匿名区域偏好。用户空间移除独立「此浏览器」分组，改为在筛选栏（保留搜索、标签与全套时间/名称排序）提供「显示本地设备」开关（默认关闭，仅 `localStorage.cloudssh_show_local_devices` 为 `true` 时恢复开启，移动端仍禁止回环探测）：站点源匿名卡片参与排序/搜索/标签并可直连，局域网卡片仍在回环 `/devices` 隔离帧内渲染与交互，严禁跨帧传递清单或凭据。禁止存储私钥口令、解锁后的私钥或向表单回填明文。
- **一次性分享**：必须先完成目标及全部跳板指纹验证；禁用 Agent/OS 检测/换信/交互认证/完整重连；仅允许绑定非可导出 P-256 设备公钥的接收端在 60s 宽限期内挑战签名恢复；撤销/到期须同时终止 `detachedSessions`；审计上限 5MiB/5000 条，写满或写失败即停会话，支持终态手动或按保留期自动清理并记录墓碑。挑战 nonce 在同一 SSH 会话的多次断线之间去重。消费后若转发或拨号在建立 `SSHSession` 前失败，须按本次随机会话名幂等收敛终态。正常结束通知须等候审计尾部排空；账户副本不得倒退，终态同步失败只自动补发一次。

- **回环访问**（`frontend/src/local-access.ts`）：本地设备与公网择路共用固定回环无凭据 HEAD（`targetAddressSpace: 'loopback'`）。按支持顺序查询 `loopback-network`、`local-network-access`、`local-network`，不凭旧版合并权限或局域网许可代替回环实测。权限已允许（`granted`），或权限仍为待询问（`prompt`）/ 引擎不支持查询但本页已通过真实回环 HEAD 收到合法 `embed-v1` `204`（`observed`，例如本地设备已就绪或代理/非阻断环境直通）时，静默启用智能路由；权限明确拒绝（`denied`）或无本地组件线索时，直接静默走 Worker，不发回环请求、不弹站内指引、不记永久停用。跨刷新仅保存非敏感的本地组件线索 `cloudssh_local_present`（仅在实测收到支持路由的 `embed-v1` `204` 时写入，探测失败、超时、明确拒绝或停用立即清除，绝不充当权限或信任凭据）。当权限仍待询问且存在本页近期检测或 `cloudssh_local_present` 线索时，仅真实点击合格目标的连接或克隆（校验 `isTrusted` 与瞬时激活）可同步发起一次回环 HEAD（最多等 30 秒，后台、自动重连与合成点击禁止触发）：收到 `204` 与有效 permit 即刻继续原目标测速/直连（即使 Permissions API 仍报告 `prompt`），无 permit 时因未受站点信任走 Worker；若探测失败后权限变为 `denied`（用户拒绝）或 `granted`（组件未运行）或 30 秒超时，静默走 Worker 不弹窗；仅当探测失败且权限仍为待询问（浏览器未弹出或拦截原生询问）时，打开站内 `dialog.app-modal`（`route-access.ts`）引导开启 Edge/Chrome「设备上的应用」或 Firefox「访问此设备」并手动刷新，或点「暂不授权，继续连接」停用。权限变化、失败和退出清理本页实测记录；每次测速与拨号仍独立复核修订、限流、全新 permit 与站点信任。
- **智能路由停用偏好**：仅点击「暂不授权，继续连接」在本站浏览器 `localStorage.cloudssh_smart_routing_disabled` 写入 `true`，同源跨账号、标签页及刷新生效；同时保留 `cloudssh-route-cooldown:<digest>` 轻量同源测速冷却表与服务端 429 `Retry-After` 退避，避免测速中途刷新、切网络或多标签页撞上限流。停用期间跳过智能路由询问、后台测量、采样和新直连；不关闭已连接会话、不改本地设备入口或站点信任。已在「添加服务器 → 本地设备」状态栏（HTTPS 且组件就绪时）提供「重新启用智能路由」恢复入口。关闭对话框、拒绝浏览器权限或探测失败不写入该偏好。
- **网络变化**：仅已信任来源的无凭据 HEAD（有新 permit）可取得本机网卡/路由的站点隔离进程级 HMAC；Worker 以独立账户密钥对站点、身份、边缘出口及接入点计算 HMAC。两者均通过各自的 `X-CloudSSH-Network` 只供本页比对，不互传、不得当作授权或写入诊断。空闲复核只用 HEAD 和 `network`，不拨号、不查目标 DNS；测量/拨号复用既有请求。路径变化清除旧样本、保持和冷却，拒收旧网络的迟到结果与被动采样，不清除测量限流、不迁移或关闭现有会话。
- **本地设备系统图标**：仅已保存的回环设备在 `shell_ready` 后按需从同一 SSH 会话独立执行固定 OS 检测命令。仅白名单 `src/os-key.ts` 中的标识可按站点、设备 ID 与 `savedAt` 回写本地元数据；不携带原始输出、不跨父帧、不使用云端服务器 ID。更换主机或端口清除图标，未知时保留默认图标。

### 4. AI Agent 与外部 MCP
- **Agent（DO 内运行）**：统一使用标准 Responses API + `store:false`，首条 `developer` 项放固定可信指令以支持前缀缓存（400/422 拒绝不降级旧布局），`mainCache` 仅按主模型原始整数报告加权统计；任务上限 175 步、300s 步进 watchdog（等待人工确认时暂停 watchdog 但继续计算 `IDLE_TIMEOUT`）。危险命令确认必须绑定随机 `confirmationId` 与精确命令；`AgentExecChannel` 合计捕获上限 4MiB（头 128KB + 尾 256KB），`write_file(search)` 遇截断必须拒绝覆盖。`POST /api/ai/models` 仅当 `base_url` 与已存一致时允许免密注入。短线恢复仅在 `session_resumed` 时通过 `agent_sync` 同步内存态（≤32K 字符，恢复确认一律人工决定）；浏览器草稿按 `github_id`（本地管理员 `-1`，排除 Access `-2`）+ `serverId` 隔离。服务器记忆唯一后台路径为 UserDBDO Alarm（最多重试 3 次，同事务写记忆与删任务）。详见 [docs/agent-context-memory.md](docs/agent-context-memory.md)。
- **Agent 文件与确认**：写入须同目录临时文件解码、校验字节数与元数据后再替换，不可直接截断目标；普通新文件遵循远端 `umask`，敏感凭据/`.ssh`/`.env` 保持 `0600`；`write_file(search)` 保留纯空白匹配、拒绝空串、保留 BOM 并校验 UTF-8 与提交前 SHA-256。Docker/systemctl 按操作校验结构化参数。历史编辑以服务端接受的轮次为准；Auto 模式在页面后台或同页切换 SSH 标签时均继续倒计时并自动批准（仅暂回服务器列表时暂停）。
- **MCP**：本地设备标签隐藏终端 MCP 入口，切换到已保存的云端 SSH 标签恢复，不影响账户设置或内置 Agent。每账户唯一配置与长期密钥（AES-GCM 可回读，根密钥同库非独立 KMS），`GET` 只返回元数据，`POST /credentials` 明确复制解密，`POST /rotate` 按 `expectedId` 原子轮换并立即拒绝旧 Key；工具列表取并集但派发前逐服务器复查权限；SFTP 临时文件必须在 `OPEN` 时原子指定 `0600`；删除服务器同事务清理记忆、MCP 授权与活动。详见 [docs/mcp.md](docs/mcp.md)。

### 5. 内置 Windows RDP
- SSH 终端通过「＋」打开新标签选择器时，仅展示 SSH 和本地设备，不显示 Windows 卡片、专属标签、到期统计与新增入口。关闭最后一个 SSH 标签后恢复完整列表。
- 仅 HTTPS 已登录账户可用，严禁把 HTTP/WS 控制帧或凭据混入 RDP 字节流；`connect` 票据携带浏览器临时 P-256 公钥，UserDBDO 以 ECDH/HKDF/AES-GCM 封装登录凭据，不降级明文。
- Windows 名称、标签和到期设置不打断已建立的桌面或待安装授权，保存后直接回列表；新建或修改连接配置后，在同一弹窗先查询实时连接器状态，未确认前不得展示下载或打开操作，不以 `revision === 1` 代替新建判定。
- 公网直连走 `rdp-direct-dns.ts` 双栈 DoH 并只拨已校验字面量；WebRTC 连接器优先，仅在启动 FreeRDP 发字节前失败才静默回退备用中继，绝不在证书/登录阶段自动改线。
- 随包 FreeRDP 3.33.1 WASM 已包含 TLS 1.3 `psk_key_exchange_modes` 与 MS-NLMP NTLMv2 修正；原生虚拟通道（剪贴板、`\\tsclient\CloudSSH` 共享盘、音频）共用 1MiB 未确认上行背压窗口（`SOCKFS.sendmsg`/`POLLOUT`）与 `pthreadPoolSize=12`。仅隔离壳 `/rdp/:id` 与已登录首页下发 COOP/COEP，不破坏登录/Turnstile 页面。详见 [docs/rdp.md](docs/rdp.md) 与 [docs/rdp-peer.md](docs/rdp-peer.md)。

### 6. 移动端交互
- 快捷键、iOS `keyCode=229` IME 回退、DECSET 1004 焦点报告与 tmux 触摸滚轮均须走 `TrzszFilter.processTerminalInput` 并受 `shell_ready` 门控；禁止 50/100ms 延迟吞字符。明确触摸选区与桌面自动复制隔离；内置 Liquid Glass 在移动断点使用近实底/实底阅读表面；后台切回需先发 ID 匹配心跳验证连接并在列表可见且无编辑时复核账号。详见 [docs/mobile-ux.md](docs/mobile-ux.md)。

## Testing

详见 [tests/README.md](tests/README.md) 与 [tests/interop/README.md](tests/interop/README.md)。核心约定：
- `pnpm run typecheck` 分三阶段执行：`tsc --noEmit`（`src`）、`tests/tsconfig.worker.json`（workers-types）与 `tests/tsconfig.frontend.json`（DOM），避免 `@cloudflare/workers-types` 与 DOM lib 合并冲突。
- 所有 `tests/e2e/*.spec.ts` 必须从 `./fixtures` 导入 `test` / `expect`（`tests/e2e-fixtures.test.ts` 守护）；未声明 API 请求会被守卫拦截并使测试失败。Playwright 独立启动 `--mode e2e --strictPort` Vite，不复用开发服务。
- `tests/ssh/fixtures/` 中的公开测试私钥绝不可用于真实服务器。

### 测试编写与维护规范

**禁止重复造轮子。先查找并复用现有测试集和数据集，再合并同类场景、补齐缺口，最后才考虑新建测试文件或工具。** 具体规则与迭代清单见 [tests/README.md](tests/README.md#测试编写与维护规范)。

- **全**：按行为和风险覆盖正常、边界、失败及必要的恢复路径。新功能随实现补测试；修复缺陷优先在原测试集中用最小反例复现，确认修复前失败、修复后通过。
- **精**：每个用例都应能说明它防止哪种回归。断言可观察结果及关键副作用，不能 Mock 掉被测逻辑、放宽断言、盲改预期或跳过失败用例来换取通过。
- **简**：相同逻辑仅输入或预期不同，优先扩充已有参数表；复用夹具、构造器与 Mock。不得用用例数量或覆盖率数字代替质量，也不得为减少数量而丢失独立风险覆盖。
- **每次版本迭代必须维护一次现有测试集和数据集**（含补丁版本）：合并重复项，移除失效用例、无用数据及孤立夹具，更新过期样本，补全边界和回归数据。删改前核实独有覆盖，完成后验证并在发布 PR 记录结果。确无变更须说明核查范围和理由，不做凑数改动。

## Git 工作流规范

**禁止创建特性分支（feature branch）。** 所有变更必须直接提交到 `test` 分支，保持仓库分支结构整洁。

```text
test 分支（开发/测试）  ──合并──>  main 分支（生产）
```

### 提交流程

1. 切换到 `test` 分支：`git checkout test`
2. 拉取最新代码：`git pull origin test`
3. 进行开发并本地测试
4. 直接提交到 `test` 分支并推送：`git push origin test`
5. 测试通过后，维护者将 `test` 合并到 `main`

### 提交信息规范

遵循 Conventional Commits 格式，描述使用中文：

```text
<type>: <中文描述>

feat: 添加新功能
fix: 修复某个问题
refactor: 重构某模块
perf: 性能优化
docs: 文档更新
chore: 构建/配置变更
ci: CI/CD 变更
release: 发布 vX.Y.Z <主题>版本（如 `release: 发布 v1.10.2 工作流和文档更新版本`）
```

### 分支用途

| 分支 | 用途 | 可直接推送 |
| --- | --- | --- |
| `test` | 所有开发、测试、PR 合入 | ✅ |
| `main` | 生产环境，仅通过 test 合入 | ❌（保护分支） |

## Deployment & CI Notes

| 环境 | Worker 名称 | 分支 | DO 隔离 |
| --- | --- | --- | --- |
| Production | `cloudssh` | `main` | 独立实例与数据 |
| Test | `cloudssh-test` | `test` | 独立实例与数据 |

- **Owner 守卫**：官方 CI（`deploy.yml` / `github-pages.yml` / `ssh-interop.yml` / `rdp-connector.yml`）每个 job 均限定 `github.repository_owner == 'newbietan'`（勿改用 `github.actor`），由 `tests/workflow-policy.test.ts` 守护；Fork 使用 Cloudflare Git 集成部署，按需使用 `sync-upstream.yml`（定时同步需 `AUTO_SYNC_UPSTREAM=true`）。
- **发布门禁与对齐**：`test` push 运行全量门禁并部署 `cloudssh-test`（仅调试推送可用 `bash scripts/push-test.sh --e2e=chromium|skip`，但缩减档位不具备生产放行资格）；`main` 通过 `scripts/ci-verify-tested-release.mjs` 核对当前 Git tree 与最近 30 条全量成功的 `test` push 一致后放行构建与生产部署，成功后由 `sync-released-test` 以 `--force-with-lease` 对齐 `test`。PR 与手动运行绝不注入部署 Secrets。
- **Pages 与连接器**：`github-pages.yml` 仅在 `main` 的 `docs/index.html` 或 `docs/theme-editor/**` 变更时发布；`rdp-connector.yml` 仅对 `test` 推送直接触发，官方 `main` push 在生产核验后通过 `workflow_call` 调用它构建 Windows x64 包并验证 Windows 服务。生产部署前，独立 `release-components` 作业以 `scripts/ci-release-components.mjs` 校验并发布同树全量测试的六份 Local 原始 ZIP、当前 main 的 RDP ZIP 与各自的 SHA256SUMS，并向 `deploy-production` 传入 `CLOUDSSH_LOCAL_PUBLISHED_BUILD` 供构建比对；只维护 **CloudSSH Local**（`cloudssh-local`）和 **CloudSSH RDP Connector (Windows x64)**（兼容已部署站点的 `rdp-connector-v3`）两个固定 Release，不附版本或日期、不移动标签。只在内容变化时预上传并核验新附件，保留原件直到新附件与发布说明确认成功；失败或重跑时清理暂存并恢复未提交的替换。若 Release 缺失、多余或不可修改须人工核对，禁止自动创建或删除 Release。RDP 仍由站内签发专属 ZIP。PR、手动触发与测试推送不发布，`test` push 另用 `rdp-preview-entry.ts` 提供同提交预览包。
- **自定义域名**：不在 `wrangler.toml` 硬编码，请在 Cloudflare Dashboard → Workers → Settings → Domains & Routes 绑定。

## AI 版本发布与文档维护规范

在辅助人类进行版本升级和发布时，AI 助手必须严格遵守以下规范：

1. **版本信息流转（由人类主导，AI 辅助更新）**：
   - 严禁 AI 助手自主决定或递增版本号。
   - 当需要发布新版本时，根据人类指定的版本号，AI 应在本地修改：
     - `package.json` 中的 `"version": "X.Y.Z"`。
     - `frontend/package.json` 中的 `"version": "X.Y.Z"`（与根目录保持一致）。
     - `CHANGELOG.md` 头部追加最新的更新日志（格式需为 `## [X.Y.Z] - YYYY-MM-DD`）。
   - 必须遵循 [Keep a Changelog](https://keepachangelog.com/) 规范组织内容。
2. **README 导航与贡献者名单维护**：
   - `README.md` 中的 `更新日志` 链接与 `README_en.md` 中的 `Changelog` 跳转超链接必须保持正常。
   - 贡献者名单仅记录通过 PR 贡献的用户，须核对 PR 与实际贡献，中英文同步；不要仅凭 Issue、评论、建议或 Git 作者名新增贡献者。对于 Issue 报告、建议、讨论与测试反馈，应在名单之外统一致谢，不逐个列名或单独点名感谢仅 Issue 反馈者；中英文 README 与发布 PR 保持一致。历史 PR 即使以 Closed 结束，仍可在有实际贡献记录时保留对应作者并引用 PR；Issue 编号可作为变更关联保留，不将其报告者计入名单。
3. **发布流程（从版本指定到上线，按顺序执行）**：
   1. 用户明确指定发布版本号（如 v1.10.1）后，先按[测试编写与维护规范](#测试编写与维护规范)完成本次迭代的测试集与数据集维护、验证（如有改动，单独提交到 `test`），再按第 1 条更新版本文件与 CHANGELOG，并提交推送：
      - 提交信息遵循 `release: 发布 vX.Y.Z <主题>版本` 格式（主题概括本次版本的核心改动，如 `release: 发布 v1.10.2 工作流和文档更新版本`），正文注明本次版本更新要点与验证结果（typecheck / test / verify）。
      - 提交前确认工作区干净或只暂存版本与 CHANGELOG 相关文件，避免混入无关改动（如格式化漂移）。
      - 推送 `test` 分支：`git push origin test`（触发测试环境自动部署）。
   2. 创建 PR 合并 `test` 到 `main`：
      - 标题遵循 `release: 发布 vX.Y.Z <主题>版本` 格式（与提交信息主题一致）。
      - 正文必须说明本次版本的更新内容：包含提交列表、关联 Issue/PR、测试集与数据集维护摘要、验证结果及未验证项。
      - **Issue 默认保持 open**：发布 PR 正文不得使用 `Closes #xxx` / `Fixes #xxx` 等自动关闭关键字，除非用户明确要求关闭；关联 Issue 仅以「关联 Issue：#xxx」形式列出，由用户后续手动关闭（用户可能仍有反馈需要跟进）。
   3. **PR 的审核与合并由用户手动完成**：AI 创建 PR 后应等待用户审核并合并，不得自行合并或使用管理员旁路合并。
   4. 用户合并后，生产部署与远端 `test` 对齐由上述 CI 分开完成；不要再从本地强推。需要更新本地时先 `git fetch origin`。仅在远端已对齐、当前分支是 `test`、工作区干净且本地 HEAD 仍是该发布 PR 原头时，可用 `git reset --keep origin/test` 对齐本地；已对齐则不操作。任何未发布提交或未提交修改都要保留。同步跳过或失败时看该 job 的 Summary/日志，不覆盖新工作，不放宽保护规则，也不因此重新部署生产。
