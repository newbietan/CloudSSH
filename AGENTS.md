# AGENTS.md
<!-- 
  维护提醒：当以下文件变更时请同步更新此文档：
  - wrangler.toml (Durable Objects、环境变量、路由)
  - src/worker/index.ts (API 路由、入口逻辑)
  - scripts/build-html.js (构建流程)
  - package.json / frontend/package.json (版本同步、依赖、脚本命令)
  - src/types.ts (Env 接口、类型定义)
  - biome.json (代码格式与 lint 约定)
-->

## Project Overview

CloudSSH is a serverless Web SSH terminal built on Cloudflare Workers. Users connect to SSH servers through a browser-based terminal UI with integrated SFTP file management and AI Agent assistant.

当前版本：`2.14.9`；根目录与 `frontend/package.json` 版本必须同步，更新说明见 `CHANGELOG.md`。

## Architecture

- **Frontend** (`frontend/`): TypeScript + Vite + xterm.js + Tailwind CSS（通过 PostCSS 本地构建）
- **Backend** (`src/`): Cloudflare Workers + Durable Objects
- **SSH Protocol**: Pure TypeScript implementation in `src/ssh/` (no external SSH library). Explicit `authMethod/auth_method: 'none'` supports RFC 4252 §5.2 username-only login; it never falls back to password/publickey/keyboard-interactive after rejection (normal close 1000). Password/key remain the defaults: password accepts an explicit empty string (never test it by truthiness), while publickey requires a nonempty key. Switching saved servers to none clears old credentials; switching back requires an explicit matching credential (password may be ''). PUT omitting credential preserves the old value, while an explicit '' sets an empty password. The frontend preserves blank-on-edit semantics unless the user selects “Set an empty password”; new/password-mode-switch forms submit '' when blank. Keyboard-interactive accepts empty responses [''] and zero-prompt responses [] only after user submission; retain challenge ID/socket binding and the existing method fallback policy. None uses the existing auth_method/credential columns without migrations; jump/share/reconnect must preserve this mode. Usernames may be bearer-like secrets: never add them to logs; the UI warns that local history retains them.
- **SFTP Protocol**: SFTP v3 subsystem implementation in `src/ssh/sftp.ts` for file management
- **Build Process**: `scripts/build-html.js` builds frontend and inlines it into `src/worker/html.ts`

## Key Directories

```
src/
├── worker/           # Cloudflare Worker entry and Durable Objects
│   ├── index.ts      # Worker 路由、SSH/SFTP 路由前限流、MCP 请求按需加载
│   ├── mobile-discovery.ts / mobile-api.ts / mobile-data.ts # HTTPS 网页设备管理、原生签名路由与本人数据白名单
│   ├── mobile-authority.ts / mobile-auth-proof.ts # MobileAuthDO、一次性配对、设备密钥、逐请求防重放和撤销
│   ├── mobile-direct-ssh.ts / mobile-envelope.ts # 在所属 UserDB 内封装选中目标的连接凭据，不新增中继
│   ├── html-cache.ts # 仅按 ETag 协商首页缓存、基础安全响应头
│   ├── version-check.ts # 官方 main 版本检查、有界读取与缓存
│   ├── durable-object.ts  # SSHSessionDO - manages SSH sessions
│   ├── share-do.ts    # SSHShareDO - one-time capability lifecycle and share-only audit log
│   ├── ssh-session.ts     # SSH session logic, multi-channel routing, SFTP handling
│   ├── idle-timeout.ts   # 用户无操作空闲超时解析（IDLE_TIMEOUT 环境变量与默认 30 分钟策略）
│   ├── ssh-interactive-auth.ts # RFC 4256 键盘交互认证状态机（挑战/超时/响应组包解耦）
│   ├── ssh-detached-buffer.ts   # 弱网断线保持 128KB 有界缓冲队列与重连补偿
│   ├── terminal-output-guard.ts # 已连接终端 stdout/stderr 的 4MiB 未确认输出闸门与 60s ACK 超时
│   ├── share-audit-writer.ts    # 分享审计事件投递、防抖刷新与关闭留痕
│   ├── direct-tcpip-stream.ts # RFC 4254 direct-tcpip 背压字节流，用于嵌套 SSH 跳板链
│   ├── tunnel-stream.ts       # 出站 Cloudflare 隧道 WebSocket 全双工流适配器
│   ├── sftp-handler.ts    # SFTP ops, bounded upload/resume/checksum, concurrent download, streaming ZIP archive download, recursive deletion
│   ├── sftp-zip.ts        # O(1) 载荷内存流式 ZIP 2.0 写入器（STORE + Bit 3 数据描述符 + UTF-8 + Zip-Slip 防护）
│   ├── sftp-archive-budget.ts # 打包下载整棵树的条目/内存/请求/深度/总字节/时间预算
│   ├── sftp-delete-budget.ts # 整棵删除树的条目/估算内存/请求/深度/时间预算
│   ├── user-db.ts    # UserDBDO - 用户存储与持久化记忆队列 Alarm 消费
│   ├── server-memory-store.ts # 统一记忆存储、基本版本检查与 Alarm 后台重试
│   ├── server-tags.ts # 服务器标签规范化与 SQLite JSON 序列化
│   ├── os-detect.ts  # 远端操作系统输出解析、规范 key 与持久化白名单
│   ├── auth.ts       # 认证模式解析、OAuth、会话与单管理员密码登录
│   ├── admin-binding.ts / admin-binding-state.ts # 管理员 GitHub 绑定/换绑、一次性 OAuth 意图与 -1 UserDB 权威映射
│   ├── mcp.ts / mcp-auth.ts / mcp-tools.ts # 无状态 MCP、个人 Token 入口与工具 schema
│   ├── mcp-execution.ts # MCPExecutionDO：无头 exec/SFTP 与短空闲有界连接池
│   ├── mcp-store.ts / mcp-sftp.ts # Token 摘要、近期活动与有界文本文件操作
│   ├── cf-ssh-ca.ts  # Cloudflare Zero Trust SSH CA 证书签发代理
│   ├── dns-check.ts  # DNS-over-HTTPS 解析 + 统一 IP 块检查（DNS rebinding 防重绑定 SSRF 防护）
│   ├── ip-geo.ts     # 保存直连服务器时 IPinfo 区域推断，映射为 DO locationHint
│   ├── agent/        # AI Agent system
│   │   ├── core.ts       # Responses Agent orchestration, run lifecycle, safe tool execution
│   │   ├── responses-client.ts # 唯一 Responses HTTP/SSE、原生续接、有界能力兼容与严格完成语义
│   │   ├── responses-provider-presets.ts # 按规范 HTTPS 来源及限定路径匹配的内置服务商请求头预设
│   │   ├── responses-errors.ts # 上游错误参数分类与 Retry-After（不保留原始错误正文）
│   │   ├── context.ts    # 普通会话、原生工具配对、历史编辑与近期交互保留
│   │   ├── context-limits.ts # 上下文大小限制与共享 Token 估算
│   │   ├── checkpoint.ts # 标准 Responses 摘要早期对话并保留近期交互
│   │   ├── memory-provider.ts # 读取服务器记忆、提交会话供后台提炼
│   │   ├── memory.ts     # 单次 LLM 提炼自然语言工作历程与可复用知识
│   │   ├── tools.ts      # 10 tool definitions, including read_file, write_file and read-only fetch_web_content
│   │   ├── tool-executor.ts  # Tool dispatch, blocked command rejection, bounded SSRF-safe web reads
│   │   ├── prompt.ts     # System prompt, long-task decomposition and step-by-step verification
│   │   ├── safety.ts     # Two-layer security: blocked patterns + confirmation patterns
│   │   ├── ssrf.ts       # SSRF protection for AI base_url
│   │   ├── terminal-context.ts  # Terminal output ring buffer
│   │   ├── exec-channel.ts  # SSH exec channel lifecycle
│   │   └── types.ts      # Agent type definitions
│   └── html.ts       # Auto-generated - DO NOT EDIT
├── ssh/              # SSH protocol implementation
│   ├── transport.ts  # SSH transport layer
│   ├── packet.ts     # SSH packet parser and builder
│   ├── kex.ts        # Key exchange init and negotiation
│   ├── kex-curve25519.ts  # Curve25519-SHA256 key exchange
│   ├── kex-ecdh.ts   # ECDH-NISTP256 key exchange
│   ├── algorithms.ts # Supported algorithm definitions
│   ├── auth.ts       # Authentication methods (password, RFC 4256 keyboard-interactive, Ed25519/ECDSA/RSA private keys)
│   ├── channel.ts    # SSH channels (session + direct-tcpip + SFTP subsystem + exec)
│   ├── crypto.ts     # AES-GCM/CTR cipher, HMAC implementations
│   ├── keys.ts       # Key derivation per RFC 4253
│   ├── host-key.ts   # 有界主机密钥/Ed25519、RSA-SHA2、ECDSA 证书解析、算法绑定与裸公钥 TOFU 指纹
│   ├── utils.ts      # Binary utilities
│   ├── user-cert.ts  # OpenSSH 用户证书解析、提取、Principals/有效期校验与私钥匹配
│   ├── sftp.ts       # SFTP v3 client implementation
│   ├── sftp-reader.ts # SFTP v3 长度先校验的有界字段游标
│   └── sftp-types.ts # SFTP protocol constants and types
├── version.ts        # 构建版本、稳定版语义比较与更新检测共享常量
├── mcp-schema.ts     # 个人 MCP 权限、预算、Token 输入与有界请求读取
├── known-hosts-schema.ts # 主机指纹与绑定精确路由的一次性 RSA-SHA2 验证输入
├── ai-endpoint.ts    # Responses API 根地址校验与规范化纯函数
├── ai-model-policy.ts # 前后端共享的模型上下文/输出 Token 预算与范围校验
├── agent-response-diagnostics.ts # 调用阶段、参数、错误码与本地请求 UUID 的共享诊断白名单
├── agent-session-state.ts # 同一 SSH 会话内 Agent 短线恢复状态类型、32K 字符上限与前端校验
├── agent-cache-usage.ts # Agent 主任务缓存用量的有界 WebSocket 快照与共享校验
├── server-memory-schema.ts # Unified server memory schema for work logs and knowledge entries
├── share-resume-schema.ts  # One-time share session re-attach challenge and resume token schema
├── sftp-download-policy.ts # Browser/Worker shared SFTP archive download limits, path validation, and zip naming
├── sftp-upload-policy.ts   # Browser/Worker shared bounded upload windows, write concurrency and progress ACK policy
├── terminal-output-policy.ts # Browser/Worker shared terminal output in-flight limit and receipt ACK deadlines
├── theme-schema.ts   # Theme V4 shared validation（外观/背景/效果/版式模块、白名单与读性遮罩下限）
├── snippet-schema.ts # Command snippet shared validation, limits, and normalization (UserDBDO + localStorage)
├── credential-schema.ts # SSH 凭据库共享校验、限额与元数据 DTO（仅 password/publickey，禁止原地改类型）
├── mobile-shortcuts-schema.ts # 移动端终端快捷键共享定义、预设池与 Schema 校验纯函数
└── types.ts          # Shared TypeScript type definitions

frontend/
├── src/
│   ├── main.ts            # Frontend entry point (路由、theme、i18n、事件处理、Esc 快速返回终端)
│   ├── app-bootstrap.ts   # 首屏配置/身份并行读取、10s 超时与失败关闭，确认后一次展示正确页面
│   ├── version-notice.ts  # 非阻塞版本检测、缓存与可忽略的三语页脚提示
│   ├── terminal.ts        # xterm.js terminal setup (search, dynamic RTT latency, log export, 选区->Agent)
│   ├── terminal-layout.ts # 响应式终端字体与本机 12–18px/自动字号偏好
│   ├── terminal-selection.ts # xterm 公开API触摸选区端点、宽字符对齐与有界本地边缘滚动
│   ├── manual-paste-dialog.ts # 剪贴板读取失败时的会话绑定手动粘贴（64Ki字符、临时文本销毁）
│   ├── terminal-remote-copy.ts # OSC 52 剪贴板写入（前台手势、浏览器权限、有界）
│   ├── terminal-status.ts # SSH 状态事件 → i18n 文案翻译与状态栏渲染
│   ├── terminal-output-ack.ts # 当前 WebSocket 代际的累计字节接收确认（16ms 合并，不代表渲染完成）
│   ├── terminal-text.ts   # 终端等宽文本宽度计算（CJK 全角/Emoji 占 2 列）
│   ├── network-quality.ts # 双段延迟阈值与网络质量分级（good/fair/poor）
│   ├── clipboard.ts       # Clipboard API 写入与旧版 execCommand 回退
│   ├── ui-feedback.ts     # 轻量通知/toast 与通用确认/输入对话框
│   ├── app-modal.css / modal-ui.ts # 共用主题弹窗外观与三语标题/关闭控件
│   ├── host-display.ts    # IPv4/IPv6 字面量校验与隐私掩码文本
│   ├── os-icons.ts        # 操作系统品牌图标（内嵌 simple-icons SVG）
│   ├── port.ts            # 端口解析与 1-65535 校验
│   ├── regions.ts         # DO locationHint 区域选项共享数据（Auto + 白名单）
│   ├── theme.ts           # Theme V4 内置主题、UI CSS 变量、外观预设、背景/效果合成与版式缩放
│   ├── theme-segmented.ts # Apple macOS 26 / iOS 26 液态分段主题切换器（双边异步物理弹簧滑块）
│   ├── drawer-segmented.ts # Apple macOS 26 液态抽屉分段切换器（SFTP/自定义命令/Agent 药丸胶囊与双边异步物理弹簧滑块）
│   ├── spring.ts          # 一维物理弹簧引擎（刚度/阻尼/质量 + rAF 积分，供液态分段与微交互复用）
│   ├── drawer-swipe.ts    # 移动端抽屉面板触摸右滑关闭（头部边界、防横纵竞争、速度/位移判定与回弹）
│   ├── auth-challenge-dialog.ts # RFC 4256 multi-round authentication prompt UI
│   ├── mobile-terminal.ts # Mobile viewport, shortcut toolbar, clipboard and landscape controller
│   ├── mobile-shortcuts-manager.ts # 移动端快捷键管理器与可视化配置弹窗（云端同步 + 本地镜像双写）
│   ├── mobile-devices.ts # 网页一次性绑定二维码、六位确认、逐设备管理；本地 qrcode-generator@2.0.4，无第三方二维码服务
│   ├── mobile-input.ts    # Pure iOS IME diff and one-shot modifier helpers
│   ├── known-hosts.ts     # 已验证主机指纹/密钥类型校验、本地/云端条件写入
│   ├── device-identity.ts # 分享会话秒级恢复设备非可导出 ECDSA P-256 身份密钥生成与持久化校验
│   ├── cf-ssh-ca.ts       # 浏览器端 ECDSA P-256 临时密钥对生成与 Cloudflare SSH CA 签发客户端
│   ├── tab-manager.ts     # Tab manager (多会话协调、双击重命名、右键上下文菜单、返回终端联动)
│   ├── sftp-panel.ts      # SFTP file manager UI (多选/批量/面包屑导航/多维排序/新建文件)
│   ├── sftp-editor-session.ts # SFTP 在线编辑协调器（挂载、只读呈现、冲突比对与覆盖上传）
│   ├── sftp-dialogs.ts    # SFTP 交互对话框（新建文件/目录、重命名、删除与名称校验）
│   ├── sftp-transfer.ts   # SFTP 传输控制器与异步同步原语（UploadWaiter / Deferred）
│   ├── sha256-stream.ts   # 上传与续传前缀的常量内存流式 SHA-256
│   ├── sftp-helpers.ts    # SFTP 面包屑解析、多维排序与格式化辅助纯函数
│   ├── sftp-link-resolver.ts # 软链接按需 STAT、请求绑定与取消/超时清理
│   ├── code-editor.ts     # CodeMirror 6 modal wrapper for SFTP online editing (theme-variable highlighting)
│   ├── editor-content.ts  # Online editing pure helpers (binary sniff, UTF-8/GB18030 decode, BOM/EOL round-trip)
│   ├── sftp-selection.ts  # Pure multi-selection state model
│   ├── auth-form.ts       # Auth form & encrypted anonymous credentials storage/autofill + 单管理员密码登录对话框
│   ├── private-key-unlock.ts # 浏览器内 OpenSSH bcrypt/AES-CTR、PKCS#8 PBES2 解锁与 KDF/DER 预算
│   ├── private-key-import.ts # 匿名/服务器编辑共用有界本地文件选择、解锁交互、显式保存同意与临时凭据边界
│   ├── password-stretch.ts # 单管理员密码登录浏览器端 PBKDF2 预拉伸（server relief，原始密码不出浏览器）+ 哈希生成纯函数
│   ├── admin-hash-generator.ts # 管理员密码哈希浏览器内生成器对话框（Dashboard-only 部署无需本地 Node 工具）
│   ├── api-errors.ts      # 统一 API 错误解析与脱敏展示纯函数
│   ├── server-list.ts     # Server UI (tags, search, responsive 6/6/3-card pagination, CRUD/connect/duplicate, 凭据库引用)
│   ├── credential-manager.ts # SSH 凭据库管理弹窗（私钥指纹校验/复制、轮换确认、引用计数与删除拦截）
│   ├── share-manager.ts   # Owner UI for creating, revoking, and auditing one-time shares
│   ├── share-session.ts   # Public one-time share landing and claim flow
│   ├── custom-theme-manager.ts # 多套自定义主题库管理与交互对话框
│   ├── agent/
│   │   ├── agent-panel.ts # AI assistant sidebar (context attachments, streaming, Markdown, confirmations, quick prompt chips)
│   │   ├── code-actions.ts # Agent 代码块语言归一化与 Shell 单行命令可填性判定
│   │   ├── response-errors.ts # 结构化 Responses 错误码本地化映射与安全展示
│   │   ├── session-draft.ts # 浏览器中断草稿的 GitHub ID + serverId 命名空间与退出/旧格式清理
│   │   └── terminal-selection-context.ts # Selection snapshots and untrusted-data prompt boundary
│   ├── snippet-manager.ts # 命令片段库面板（云端/本地双后端、参数占位符录入、搜索/复制、填入/填入并执行、编辑/删除）
│   ├── snippet-variables.ts # 命令片段 {{var}} 参数占位符提取与安全替换纯函数
│   ├── snippet-store.ts   # 片段存储层（RemoteSnippetStore + LocalSnippetStore + 错误映射）
│   ├── mcp-manager.ts / mcp-manager.css # 外部助手 Token 管理、Access 专属接入引导、终端输出共享与近期活动
│   ├── mcp-client-config.ts # 双层认证配置组装，账户凭据加密回读后显式复制
│   ├── assistant-icons.ts # 内置 AI 对话星芒 / 外部 MCP 连接节点的固定 SVG 几何与 DOM 渲染
│   ├── assistant-ui.css # Agent/MCP 共用面板、标题栏、输入、按钮和页脚组件
│   ├── mcp-config-draft.ts # 每个设置窗口独立的完整授权草稿、已保存基线与变更台数
│   ├── mcp-permission-editor.ts # 授权摘要、名称/标签搜索、按已保存权限筛选及桌面表格/手机逐行展开
│   ├── server-removal.ts # 经服务端确认的删除通知，仅在同源同账户打开的设置视图移除关联行
│   ├── ai-config.ts       # AI model configuration modal (Combobox 下拉、免密安全拉取与主题自适应)
│   ├── i18n/
│   │   ├── index.ts        # 语言解析、词条查询（t）与 locale 变更通知
│   │   └── locales/        # zh-CN.ts / en-US.ts 词条字典
│   ├── style.css           # Global styles (CSS variable theme system)
│   └── turnstile.d.ts      # Turnstile type declarations
└── vite.config.ts          # Dev proxy to localhost:8787（+ esbuild minifySyntax 关闭以规避 xterm 6 DECRQM bug）
```

tests/

```
├── README.md            # 测试套件说明（目录结构、运行命令）
├── build/               # 生产构建、可复现性与无原生弹窗回归
├── e2e/                 # Chromium Playwright 交互与 axe 无障碍检查
├── ssh/                 # SSH 算法、认证、KEX、加密、通道与测试密钥夹具
├── worker/              # Worker 路由、安全、DNS 防重绑定、UserDB/标签/片段/跳板/分享策略测试
└── *.test.ts            # 前端源码级回归（i18n、剪贴板、SFTP 选择、主题、终端状态/文本等）
```

## Development Commands

```bash
# Start development (builds frontend + starts wrangler dev)
pnpm run dev

# Deploy production (builds frontend + deploys worker)
pnpm run deploy

# Deploy test environment (builds frontend + deploys to cloudssh-test)
pnpm run deploy:test

# Build frontend only (required before deploy)
pnpm run build:frontend

# Synchronize GitHub Pages theme presets from frontend/src/theme.ts
pnpm run sync:theme-editor

# Run tests
pnpm test

# Generate coverage report (output to coverage/)
pnpm run test:coverage

# Watch mode for tests
pnpm run test:watch

# Run worker + frontend type checks
pnpm run typecheck

# Type-check worker or frontend separately
pnpm run typecheck:worker / pnpm run typecheck:frontend

# Run browser E2E and accessibility tests
pnpm run test:e2e

# Real OpenSSH + Go gateway interoperability (macOS/Linux, sshd/ssh-keygen + Go >=1.24)
pnpm run test:interop

# Run the complete local quality gate
pnpm run verify

# Install frontend dependencies (separate from root)
cd frontend && pnpm install
```

> **供应链策略约束**：`pnpm-workspace.yaml` 已启用 `blockExoticSubdeps` / `minimumReleaseAge: 10080`（7 天）/ `trustPolicy: no-downgrade`。frozen-lockfile 部署不受影响；但未来**升级依赖到刚发布（<7 天）的新版本会安装失败**（`minimumReleaseAge` 拦截），需届时再决定放宽或等待版本成熟，勿把该报错当作环境问题排查。

## Critical Build Process

The frontend is **NOT** served separately in production. The build process:

1. Builds frontend with Vite (`frontend/dist/`)
2. Checks for HTML closing tags that would end the inline elements early, then inlines the CSS and JS into one HTML string
3. Writes to `src/worker/html.ts` as a template literal
4. Worker serves this inlined HTML for all requests

**Important**: `src/worker/html.ts` is auto-generated. Never edit it directly - changes will be overwritten.

字体自托管于 `frontend/src/assets/fonts/`：Vite 仅对两个指定 WOFF2 强制内联，其他资源沿用默认阈值；`scripts/font-assets.js` 在写入 Worker HTML 前校验完整字体字节、拒绝独立字体产物与外部 font-face URL，避免子集增长后静默部署坏字体。Worker HTML 不依赖字体 CDN 或静态路由。`scripts/sync-theme-editor.js` 同步共享字体 CSS、字体及许可证到 `docs/theme-editor/fonts/`。新增图标后须运行 `scripts/subset-material-symbols.py` 并同步编辑器，提交裁剪字体与清单；普通构建不下载字体。`tests/e2e/local-fonts.spec.ts` 在 Chromium/WebKit 移动端覆盖开发页、实际 Worker 内联 HTML 与 Pages 目录资源，并校验连字、字重与 FILL 轴。详细步骤见 `docs/local-fonts.md`。

## Durable Objects

Six Durable Objects handle state:

1. **SSHSessionDO** (`src/worker/durable-object.ts`)
   - Manages WebSocket ↔ TCP socket connections
   - Handles SSH session lifecycle
   - Accepts browser WebSockets through the Hibernation API, but active outbound SSH TCP sockets keep the DO awake and prevent hibernation during a live session

2. **UserDBDO** (`src/worker/user-db.ts`)
   - SQLite-based user and server storage
   - 仅受信任的内部账号和管理员建库入口可以初始化新分片。未建库分片收到会话或连接票据等查询时只读检查并返回 404，避免生成表或 Alarm。
   - 会话过期校验与清理按 SQLite 日期值比较，兼容库中已有的 ISO 时间文本。

3. **SSHShareDO** (`src/worker/share-do.ts`)
   - Owns one random capability's one-time claim, short-lived connection ticket, expiry, and revocation state
   - Stores the append-only lifecycle, SFTP, and terminal-output audit log for that share session

4. **MCPExecutionDO** (`src/worker/mcp-execution.ts`)
   - Each personal token owns an isolated pool of at most two headless SSH connections
   - One operation per server, no unbounded queue; idle connections expire through Alarm after about 60 seconds
   - Bound via `MCP_EXECUTION` in both environments; append-only SQLite migration `v3`

5. **RdpAuthorityDO** (`src/worker/rdp-device-auth.ts`)
   - Owns the deployment-local RDP device-envelope signing root; generated once on demand, never exported or configured as a Secret
   - Bound via `RDP_AUTHORITY` in both environments; append-only SQLite migration `v4`; UserDBDO owns verified device registrations and hibernatable presence

6. **MobileAuthDO** (`src/worker/mobile-authority.ts`)
   - Owns bounded, three-minute QR invitations (only hashes), pairing approval, public device keys and replay windows. No bearer tokens or accounts’ SSH/RDP secrets.
   - Bound via `MOBILE_AUTH` in both environments; append-only SQLite migration `v5`. Same-origin Web owner signs off with phone-displayed code; a paired device only signs native routes, never Web login, and an old browser-login prototype cannot elevate into a binding. Revocation removes that device and all its scopes, including pending SSH credentials.

## Environment Variables

Required for optional features (configured in `wrangler.toml` or Cloudflare Dashboard):

- `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` - GitHub OAuth
- `GITHUB_ALLOWED_USER_IDS` - Optional comma-separated numeric GitHub user ID allowlist; omitted means unrestricted GitHub login
- `REQUIRE_AUTH` - Optional; `true` disables anonymous SSH and requires a valid login regardless of the authentication provider. wrangler.toml `[vars]` 默认下发 `"false"`（`[env.test.vars]` 默认 `"true"`：测试环境部署即要求登录），自定义请改配置文件
- `TURNSTILE_SECRET` / `TURNSTILE_SITEKEY` - Bot verification（默认不部署，用户自行选择加入；经 Git/CLI 部署的实例建议 SECRET 用 Dashboard Secret 类型——Secret 不受 wrangler 部署覆盖）
- `BASE_URL` - OAuth callback URL
- `DEBUG_MODE` - Optional; `true` appends debug info to API responses（wrangler.toml `[vars]` 已声明 `DEBUG_MODE`）
- `MOBILE_API_ENABLED` - Optional off switch. No new variables required: pairing is default for HTTPS GitHub/administrator password deployments with `MOBILE_AUTH`. `false` pauses only mobile routes. Anonymous and site Access modes are not supported; never bypass Access. See [mobile device pairing](docs/mobile-demo.md).
- `IDLE_TIMEOUT` - Optional; user inactivity idle timeout duration (e.g. `30m`, `1h`, `1800`; defaults to `30m`; `0` disables idle timeout)。wrangler.toml `[vars]` 默认下发 `"30m"`，自定义请改配置文件
- `ADMIN_PASSWORD_HASH` - Optional; 单管理员密码登录（`pbkdf2$sha256$<iterations>$<salt>$<verifier>`）。生成方式：部署后站点页脚「管理员密码登录设置」浏览器内生成（主路径，无需本地工具）或 `pnpm run hash-password`。非空即启用密码模式：与 GitHub OAuth 互斥且优先级更高，全实例仅本地管理员一个账号；置空/删除即刻退回 GitHub 模式

> `IDLE_TIMEOUT` 默认 30 分钟。wrangler 以 wrangler.toml 为配置权威：部署会覆盖 Dashboard 同名普通变量，不影响 Secret；`IDLE_TIMEOUT` / `REQUIRE_AUTH` 随 `[vars]` 默认下发。

## API Routes

| Route | Method | Auth | Description |
| ------- | -------- | ------ | ------------- |
| `/api/auth/github` | GET | No | GitHub OAuth redirect |
| `/api/auth/callback` | GET | No | OAuth callback, creates user + session |
| `/api/auth/logout` | POST | No | Logout, clears session |
| `/api/auth/me` | GET | Yes | Returns current user info |
| `/api/auth/password/login` | POST | No | 单管理员密码登录（同源 Origin 校验 + Turnstile 可选 + DO 持久化节流 + 恒时比对）；已绑定则进入 GitHub 用户库 |
| `/api/auth/admin/github[/start]` | GET/POST/DELETE | Yes | HTTPS 管理员绑定状态、重验密码开始、明确确认或取消；复用已有 GitHub 回调 URL，各阶段按会话及绑定代际隔离 |
| `/api/servers` | GET/POST | Yes | List or create saved servers（含 `tags` 与可选 `jump_server_id`） |
| `/api/servers/:id` | PUT/DELETE | Yes | 更新或删除服务器；删除受所有权、跳板和分享门控，事务清理该服务器的记忆、MCP 授权及近期操作 |
| `/api/servers/:id/connect` | POST | Yes | Generate one-time-token, return WebSocket URL；可显式用 RSA-SHA2 验证一跳的旧指纹 |
| `/api/servers/:id/memory` | GET | Yes | Read unified server memory (work logs & context knowledge) |
| `/api/servers/:id/work-logs` | POST | Yes | Create a server work log entry |
| `/api/servers/:id/work-logs/:logId` | DELETE | Yes | Delete a server work log entry |
| `/api/servers/:id/knowledge` | POST | Yes | Create or update a server knowledge/credential entry |
| `/api/servers/:id/knowledge/:kId` | DELETE | Yes | Delete a server knowledge/credential entry |
| `/api/servers/:id/knowledge/batch` | DELETE | Yes | Batch delete server knowledge/credential entries |
| `/api/servers/:id/shares` | GET/POST | Yes | List or create one-time SSH shares for a saved server |
| `/api/shares/:id` | DELETE | Yes | Revoke a share owned by the current user |
| `/api/shares/:id/audit` | GET | Yes | Read the paginated audit log for an owned share |
| `/api/share/claim` | POST | No | Atomically claim a capability token and return a short-lived WebSocket ticket |
| `/api/user/theme` | GET/PUT/DELETE | Yes | 获取/同步用户多套自定义主题库，或删除单个/全部自定义主题 |
| `/api/user/mobile-shortcuts` | GET/PUT/DELETE | Yes | 获取、保存或重置用户移动端终端快捷键配置（行级隔离存储于 UserDBDO） |
| `/api/known-hosts` | GET/POST/PUT/DELETE | Yes | 主机指纹及可空密钥类型；PUT 绑定原指纹，POST 兼容旧客户端 |
| `/api/snippets` | GET/POST | Yes | List or create command snippets (per-user, max 100) |
| `/api/snippets/:id` | PUT/DELETE | Yes | Update or delete a command snippet (ownership scoped by user_id) |
| `/api/ai/config` | GET/PUT | Yes | Get or save AI LLM config |
| `/api/ai/models` | POST | Yes | Proxy model list from user's LLM provider |
| `/api/verify` | POST | No | Turnstile bot verification |
| `/api/ssh` | WebSocket | Conditional | SSH terminal WebSocket connection |
| `/api/ssh/sftp` | WebSocket | Token + Access identity in Access mode | 同源附着现有 SSH 会话，转发前校验会话名称和 UUID 令牌 |
| `/api/health` | GET | No | Health check |
| `/api/version` | GET | No | 官方 main 最新稳定版本（缓存元数据，失败返回 latestVersion: null） |
| `/api/config` | GET | No | Feature flags (turnstile, GitHub auth enabled) |
| `/api/mobile/v1/capabilities` | GET HTTPS | No login | Reports pairing support without identity; unsupported modes/unknown routes are JSON 404. |
| `/api/mobile/v1/owner/pairings[/:id][/approve]`, `/owner/devices[/:id]` | GET/POST/DELETE HTTPS | Existing Web account, strict same-origin writes | Create QR, verify the six digits shown on the phone, list/revoke each paired installation. |
| `/api/mobile/v1/pair/claim`, `/pair/status`, `/device` | POST/GET/DELETE HTTPS | One-time QR/key proof or signed request | Pending claim can only check status or cancel. No extra mobile sign-in or cookies. |
| `/api/mobile/v1/me`, `/servers`, `/data/*` | GET HTTPS | Signed device | Own account only, whitelisted data and no list secrets. `PUT /servers/:id` only changes name/tags with revision compare-and-swap. |
| `/api/mobile/v1/grants/{challenge,redeem}`, `/rdp/:id/connection` | POST HTTPS | Signed device | Automatic on-demand credential envelope for one pinned direct target. No RDP browser ticket or extra user consent. |
| `/api/cf-ssh-ca/sign` | POST | Same-Origin | Cloudflare Zero Trust 原生 SSH CA 证书签发代理 |
| `/mcp` | POST | Personal Bearer Token | 无状态 Streamable HTTP：server_list / ssh_exec / sftp_list / sftp_read / sftp_write / session_output；GET/DELETE 返回 405 |
| `/api/mcp/config` | GET/POST/PUT | Yes | 唯一配置元数据、首次幂等生成或修改逐服务器权限；无到期/撤销 |
| `/api/mcp/config/credentials` | POST | Yes | 所有者明确复制时解密返回当前凭据，普通 GET 不下发 |
| `/api/mcp/config/rotate` | POST | Yes + Same-Origin | 按当前 `expectedId` 原子轮换个人密钥，旧 Key 立即失效 |
| `/api/mcp/context` | POST | Yes | 所有者主动开启/关闭或查询单标签页最近输出共享 |
| `/api/mcp/activity` | GET | Yes | 有界近期活动摘要，不含命令/输出，不是审计 |

## Testing

Tests use Vitest for unit/integration and Playwright + axe for browser E2E:

```bash
pnpm test            # Vitest 单元与集成测试
pnpm run test:coverage  # 覆盖率（输出到 coverage/）
pnpm run test:e2e    # Playwright 浏览器 E2E 与 axe 无障碍检查
pnpm run verify      # typecheck + test + build:frontend + test:e2e 完整门禁
```

- 测试文件位于 `tests/` 目录，`.test.ts` 后缀（详见 Key Directories 中的 `tests/` 结构）。
- `tests/ssh/fixtures/` 中的私钥只用于公开协议测试，绝不可用于真实服务器。
- E2E 首次运行需安装浏览器：`pnpm exec playwright install chromium webkit`。
- Playwright CI 默认 2 个 worker 和完整 Chromium / 移动 WebKit；仅 `test` push 可通过 `bash scripts/push-test.sh --e2e=chromium` 或 `--e2e=skip` 显式缩小当次 E2E 范围，不影响 PR、手动验证或 `main`。所选项目保留全部用例、最多 2 次重试、首次重试 trace 与失败截图。HTML 报告位于 `playwright-report/`，JSON 位于 `test-results/results.json`；E2E 实际执行成功或失败时在部署密钥注入前上传两目录，保留 7 天（取消/未执行时不上传），不通过 `continue-on-error` 放行失败。可用 `CI=true pnpm exec playwright test --workers=1` 对照/回退排查；以同类 runner 的多轮耗时和稳定性评估，不预设提速比例，详见 `tests/README.md`。
- E2E spec 统一从 `tests/e2e/fixtures.ts` 导入 `test` / `expect`。自动 context 级基础 Mock 仅放行初始化 GET；业务接口及写操作须显式按方法 Mock，未声明请求即使被前端 catch 也会使测试失败并附脱敏路径证据。`tests/e2e-fixtures.test.ts` 防止 spec 绕过 fixture（详见 `tests/README.md`）。
- Playwright 使用全新 `--mode e2e --strictPort` Vite（不复用普通开发服务）。默认 4173 不自动漂移；本地可显式用 `CLOUDSSH_E2E_PORT` 指定回环测试源，WebSocket 与重定向夹具须使用同一源。E2E 禁用 Worker 代理和 Service Worker；`frontend/e2e-server.ts` 对漏网 API 返回带标记的 501 JSON，而非 SPA HTML，守卫同时捕获 `route.continue()` 绕过。生产构建与正常开发代理不受影响。
- 新增前端文案必须同时提供 zh-CN/zh-TW/en-US 词条，`i18n.test.ts` 会校验多端词条对齐。

## Git 工作流规范

**禁止创建特性分支（feature branch）。** 所有变更必须直接提交到 `test` 分支，保持仓库分支结构整洁。

```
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

```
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
| ------ | ------ | ----------- |
| `test` | 所有开发、测试、PR 合入 | ✅ |
| `main` | 生产环境，仅通过 test 合入 | ❌（保护分支） |

## Common Pitfalls

1. **Don't edit `src/worker/html.ts`** - It's auto-generated by `scripts/build-html.js`
2. **Frontend has separate dependencies** - Run `pnpm install` in `frontend/` directory
3. **Durable Object migrations** - New DO classes require migration tags in `wrangler.toml`
4. **Local dev proxy** - Frontend dev server proxies `/api` to `localhost:8787` (wrangler)
5. **TypeScript config** - Root `tsconfig.json` excludes `frontend/` (has its own config)
6. **AI Agent runs in DO** - The agent control loop (`agent/core.ts`) executes inside the Durable Object, not the Worker itself, to access the SSH session directly
7. **Agent tool confirmations** - Dangerous commands (rm -rf, shutdown, etc.) require user confirmation via `agent_confirm` WebSocket message before execution. Recognized direct blocked commands (rm -rf /, fork bomb, etc.) are rejected outright without prompting. `eval`, Shell/script interpreters (including piped decoded scripts), `source`/`.` and `$IFS`/`${IFS}` constructions require confirmation rather than attempting expansion. These are best-effort guardrails, NOT a shell sandbox or complete security boundary; do not execute/expand payloads locally to classify them. Preserve detection across shell control boundaries (`;`, `&&`, `||`, pipes, parentheses, and newlines), including combinations without surrounding spaces. Each confirmation binds a fresh random `confirmationId` and the exact command; only a matching ID/command and boolean `approved` may resolve it once. Stale/invalid responses do not refresh user activity. Approval/rejection/abort/stop/reset/supersede/close release the slot and abort listeners; `confirm_closed` clears only the matching frontend dialog. Auto mode retains its intentional 3s approval, but callbacks/buttons must also bind the confirmation ID, not merely equal command text. Old frontends without the ID must refresh; never accept unbound approvals for compatibility.
8. **Agent loop timeouts & Watchdog** - The agent run loop has a step-based timeout of 300 seconds (managed by a watchdog timer in `agent/core.ts` that resets after each LLM response or tool execution). When waiting for user confirmation via `agent_confirm`, the task watchdog is paused, but user `IDLE_TIMEOUT` still applies. Waiting is not active Agent execution and must not refresh inactivity on watchdog ticks; `IDLE_TIMEOUT=0` remains the explicit opt-out, without introducing a hidden short confirmation timeout.
9. **SSH rate limiting** - `/api/ssh` and `/api/ssh/sftp` use a bounded Worker-isolate in-memory limiter before forwarding to the session DO. It skips requests without `CF-Connecting-IP`. The SFTP DO checks the attach token against the live SSH session and the Worker requires a verified identity in Access mode.
10. **Tailwind is built locally** - `frontend/postcss.config.cjs` and `frontend/tailwind.config.cjs` generate Tailwind CSS during Vite builds. Do not reintroduce `cdn.tailwindcss.com`; keep content scan paths and theme variable mappings synchronized when adding frontend source locations or theme tokens.
11. **Builds never install dependencies** - run `pnpm install --frozen-lockfile` before build/deploy. `scripts/build-html.js` requires exactly one JS and one CSS bundle so every production asset is inlined deterministically.
12. **Server list organization** - server tags are stored as normalized JSON in SQLite, filtered client-side, and rendered with responsive pagination（桌面端每页 6 张、平板 6 张、移动端 3 张，三档常量见 `frontend/src/server-list.ts`）。Search/tag changes must reset pagination to page 1.
13. **SFTP selection model** - file selection supports single, Cmd/Ctrl toggle, Shift range and select-all. 列表的 click/dblclick/contextmenu 仅在稳定父容器绑定一次，按当前渲染索引解析嵌套点击目标；按名称缓存行节点与已呈现选区，只对变化行同步 class/ARIA。排序、刷新、空目录须重建/清空索引，销毁须释放缓存，保留既有选择算法和键盘语义。`sftp-list-selection.spec.ts` 在 Chromium/WebKit 覆盖行为与确定性工作量，不以机器相关的毫秒数作为 CI 门禁。Batch download reuses the sequential download queue; batch delete waits for all delete/rmdir results before refreshing.
14. **Agent terminal selection context** - “Ask AI assistant” attaches one immutable selection snapshot per tab and never sends it by itself. New selections replace the pending snapshot; successful sends and session teardown clear it. Preserve the untrusted-data/non-authorization boundary in `terminal-selection-context.ts`.
15. **Region inference privacy** - Saving or changing a Cloudflare-direct server host calls the third-party IPinfo service and persists the inferred locationHint. Servers with `jump_server_id` are downstream nodes: never query their hosts, ignore and clear their own region hints, and infer once if they later become direct Auto entries. Keep the provider name and disclosure synchronized across README/code comments; failures must continue to fall back to Cloudflare's default placement.
16. **Theme editor ownership** - The full visual editor and JSON export live in `docs/theme-editor/index.html` for GitHub Pages and never authenticate against CloudSSH. `scripts/sync-theme-editor.js` keeps its built-in colors, resolved appearance presets, background layers and effect presets aligned with `frontend/src/theme.ts`; the application and Worker share Theme V4 validation through `src/theme-schema.ts` (appearance enums + V3 background/effects/typography modules, all declarative and whitelist-validated). The application supports uploading and managing multiple custom themes (up to 20, each ≤64KB), synchronizing via `/api/user/theme` (GET/PUT/DELETE) for signed-in users, while anonymous themes remain local in `localStorage`. 自定义主题多套管理与分段条常驻：分段控制器默认常驻 5 项（4 个内置 + 1 个 Custom），移除了独立上传按钮；点击 Custom 时若检测到未上传过主题则呼出管理弹窗引导上传，已有主题时直接应用当前活跃主题，已激活状态下再次点击 Custom 按钮唤起管理弹窗（支持多套主题预览切换、新主题拖拽/点击上传、单个主题确认删除）；切换到内置主题时保留已上传的主题库资产，仅在用户主动删除主题时同步删除（支持 `DELETE /api/user/theme?id=xxx`）；当全部自定义主题被删除时自动优雅回退至默认内置主题。V3 effect/background layers are driven by CSS variables and data attributes only — no user CSS/JS is ever evaluated, and background gradients compose exclusively from whitelist-validated color stops.
17. **Mobile terminal input and recovery** - Mobile shortcuts and the iOS keyCode 229 fallback must continue through `TrzszFilter.processTerminalInput`; never send them directly to the WebSocket, and do not permit any terminal input until `shell_ready`. For iOS IME fallback, capture the textarea baseline on `keydown=229` but flush on the corresponding `keyup` regardless of its key code, since Safari commonly reports 32 for Space and 0 for punctuation; during IME composition, suppress fallback baseline capture and diff flushing so in-flight pinyin syllables are not dispatched to the terminal, and reset state on compositionend or blur; xterm `onData` remains authoritative to prevent duplicate input. Track composition on desktop/macOS too: IME confirmation Enter must be blocked through xterm's custom key handler (including its keypress/keyup cycle), without preventing the browser's candidate selection. Agent main/inline inputs, tab renaming and text dialogs use composition state + `isComposing` + Safari's legacy `keyCode=229` guard; retain 229 despite its deprecated status. Do not use 50/100ms post-composition input suppression: it can drop immediate punctuation or intentional Enter. IME E2E uses synthetic events with real xterm/onData/trzsz routing and does not replace native Apple IME device testing. Exact DECSET 1004 focus reports (`ESC[I` / `ESC[O`) emitted by xterm must be sent unchanged through the same Shell-ready/trzsz pipeline without consuming Ctrl/Alt or setting `imePendingHandled`; do not classify arbitrary ESC-prefixed keyboard/paste sequences as reports. Keep the explicit mobile selection mode isolated from desktop mouse auto-copy, map touch drags through xterm's public selection API instead of native long-press selection, and debounce visual viewport refits. Capture the initial viewport height synchronously before the first animation frame; invalidate a pending fit immediately on viewport notification, not only when a delayed frame runs. Fits must not execute with a viewport frame pending or after leaving the terminal; orientation changes still reset the height baseline. Touch scrolling in wheel-capable mouse tracking modes (e.g. tmux) must dispatch bounded wheel events through xterm's negotiated mouse encoding and the existing trzsz path, anchored to the original pane; never hard-code SGR, fall back to arrow keys, consume pending Ctrl/Alt, or bypass Shell-ready gating. Preserve normal-buffer local scrollback and selection-mode priority, and terminate gestures on mode/connection changes. Enable background-return visibility recovery only when the device has touch points and a coarse primary pointer, so desktop tab changes do not emit recovery logs or probes. A mobile background return must validate the WebSocket with a bounded ID-matched heartbeat instead of trusting `readyState`; anonymous reconnects may reuse only the current in-memory config, while saved-server reconnects must request a fresh one-time token from `/api/servers/:id/connect`. Never report a connection as online before the replacement Shell is ready.
18. **Saved-server OS detection** - Run OS detection only for signed-in saved servers without a persisted result, through a separate non-blocking SSH exec channel after Shell readiness. Never persist `unknown`; host or port changes must clear the stored OS, and background metadata updates must not change `updated_at` or server ordering. Keep backend canonical keys synchronized with frontend labels/icon fallbacks.
19. **Keyboard-interactive authentication** - Begin user authentication with the RFC 4252 `none` probe and choose only methods advertised by the server, while retaining the bounded compatibility fallback for servers that omit the list. RFC 4256 challenges are event-driven during the SSH auth state. Challenge dialogs use native autofocus for the first prompt (or Continue for zero prompts); a delayed focus fallback must preserve focus already inside the dialog, including a different prompt or Cancel. Keep method-specific message type 60 disambiguated by the active auth method, use `partial_success` to advance bounded multi-factor stages, and only fall back without partial success when the server no longer offers the configured primary method. Bind browser responses and `auth_challenge_ack` display acknowledgements to one random challenge ID and originating WebSocket, distinguish an undisplayed challenge from an acknowledged but unanswered challenge, never log responses, clear pending challenges on timeout/reconnect/close, require explicit user action before substituting a stored password, and close authentication timeouts normally so older frontends cannot reconnect repeatedly. Treat ordinary server-side credential rejection as an expected close rather than WebSocket error 1011. A configured public key may prompt for an additional password ONLY after server partial_success and an advertised password method; keep method-bound pending challenges so the submitted response becomes RFC 4252 password, never RFC 4256 INFO_RESPONSE. Do not reuse/store a primary password or prompt on ordinary key rejection. Share sessions and intermediate hops with interactive auth disabled must not prompt.
20. **WebSocket origin boundary** - `/api/ssh` (anonymous and one-time-token paths) and `/api/ssh/sftp` are browser-only, same-origin endpoints. Reject WebSocket upgrades when `Origin` is missing or differs from the request URL origin, and keep regression coverage synchronized across all three paths. 所有 `/api/` 写请求（非 GET/HEAD/OPTIONS）若显式携带不同源的 `Origin`，必须在认证与副作用前返回 403；无 Origin 的现有脚本客户端仍兼容，密码登录等既有强制 Origin 路径不放宽。
21. **GitHub access policy** - `GITHUB_ALLOWED_USER_IDS` contains stable numeric GitHub IDs and is rechecked during OAuth callback and every session verification; omitted means unrestricted, while an empty or malformed configured value fails closed. Worker 在请求账户分片前验证 GitHub 会话的 HMAC，重用 `GITHUB_CLIENT_SECRET`。旧无签名会话仅限有效白名单内账号继续校验，开放 GitHub 登录的实例升级后需重新登录。`REQUIRE_AUTH=true` disables anonymous SSH and requires a valid session for direct and one-time-token SSH upgrades, but does not terminate already established WebSockets. Never expose the allowlist through `/api/config`.
22. **SSH jump chains** - Jump hosts are available only to signed-in users through saved-server `jump_server_id` relations. Resolve one immutable outer-to-target chain in UserDBDO, reject cross-user references, cycles, deletion of referenced hops, and more than 3 jump hosts. Apply public-address SSRF checks only to the outermost Cloudflare TCP destination; anonymous clients must never inject `jumpHosts`. Every intermediate SSHSession authenticates without opening a Shell and exposes only RFC 4254 `direct-tcpip`; terminal, SFTP, Agent exec, and OS detection belong to the final session. Preserve nested channel backpressure, close the full chain on any-hop failure, and scope known-host identities by the complete route so equal private addresses behind different bastions do not collide. `DirectTcpipStream` 的远端 EOF/正常 CLOSE 必须先排空已收到但尚未消费的数据，再关闭读取流；远端错误或本地取消才立即丢弃，结束后不再补接收窗口，避免尾包丢失和重复关闭。
23. **SSH host-key TOFU** - Never publish or persist a first-seen/replacement fingerprint before its KEX host-key signature succeeds. A changed fingerprint must close normally without automatic retry, display the old/new values for explicit user confirmation, and replace only the exact route-scoped identity. Saved-server confirmation must update the cloud record before requesting a fresh one-time token; anonymous confirmation may update only the current in-memory config and local record. Cancellation or persistence failure must leave the previous trust record intact. Initial KEX and rekey must negotiate the host-key algorithm and bind both the returned key type and signature algorithm to that selection; failure closes normally without automatic retry. `host-key.ts` supports OpenSSH Ed25519, RSA-SHA2-256/512 and ECDSA P-256/P-384/P-521 host certificates (RSA wire blobs use ssh-rsa-cert-v01, but signatures must match negotiated RSA-SHA2), capped at 64KiB with bounded nested fields/counts. Certificate signatures (Ed25519/RSA-SHA2/ECDSA CA keys), host type, lifetime and critical options are checked; SHA-1 CA signatures, nested CA certificates and nonempty host critical options are rejected. This is raw-public-key TOFU, NOT CA authorization: embedded CA keys are not trusted, and principals are structurally validated but not treated as CA-authorized host identities. Keep the ORIGINAL certificate blob in exchange hash H; verify KEX with the subject key and fingerprint its canonical RAW public-key blob so renewal does not look like a key change. Every session must fail closed on host-key signature errors, for both raw keys and certificates. Rekey pins the initially accepted raw-key fingerprint; a different key terminates the session without mutation or prompting. 收发方向分别在各自的 `NEWKEYS` 边界启用本轮已验证的密钥。普通写入等候交换完成，读循环继续消费在途控制消息，恢复写入前复核通道仍有效。

    **已知类型优先（#234）**：每账户、路由、端口仍只固定一个底层公钥指纹；SQLite 幂等补充可空 `key_type`，本地仍保留旧字符串指纹并将类型与同一指纹绑定。首轮发送 KEXINIT 前按已验签的密钥类型重排，重协商使用本会话已接受的类型。RSA 裸键优先 `rsa-sha2-512/256`，不提升 SHA-1；证书与裸键仍严格验证协商算法和底层指纹。旧记录只在验签且原指纹匹配后条件补写。不同类型不等于换钥，也不能视为首次连接；仅原记录无类型且远端另有 RSA-SHA2 时提供显式一次验证机会，针对精确路由与原指纹、另取保存服务器票据，不更换信任。分享（含跳板）与 MCP 不提供补写或换信。

24. **Command snippets** - 按 `user_id` 行级隔离存于 UserDBDO（名称≤50、命令≤2000、每用户≤100 条），所有 CRUD 均 `WHERE user_id = ?`；匿名用户降级 `localStorage`（`cloudssh_snippets`）。插入默认不自动回车（`insertSnippet` 单行走 `fillInput`、多行走 `xterm paste`），一次性分享会话中隐藏入口。

25. **One-time SSH sharing** - Sharing is always available for signed-in owners of eligible saved SSH servers; links are never created automatically. A link contains only a 256-bit capability, persists only its hash, can be claimed once, and exchanges for a one-minute connection ticket. After ticket consumption, configuration fetch/decode/finalization failures persist `closed` before attempting a sanitized `session.connection_failed` audit and owner metadata notification; the ticket is NEVER restored or replayed. Audit/owner notification are best-effort if those services/storage fail; terminal persistence itself still depends on available DO storage. Recheck revocation/expiry after awaited setup before returning credentials. Creation requires route-scoped verified host fingerprints for the target and every jump hop. Share policy is issued only by SSHShareDO/UserDBDO and must disable Agent, OS detection, host-key mutation, metadata mutation, keyboard-interactive auth, and reconnect while permitting only Terminal and optional SFTP. Record lifecycle, structured SFTP requests/results, and terminal output (not raw keystrokes); stop the session if audit storage fails or reaches 5 MiB/5000 events. Revocation and expiry must close the live SSHSessionDO — including detached sessions held in the 60s re-attach grace window (`detachedSessions`), which are NOT reachable through `this.sessions`. Preserve completed audit metadata if its saved-server record is later deleted.

    **Grace-period re-attach（分享会话秒级恢复）**：全新完整重连仍被禁止，但认领设备在断线宽限期内的无缝 reattach 允许，且必须满足：① claim 时绑定设备公钥（`frontend/src/device-identity.ts` 生成的非可导出 ECDSA P-256 密钥，SPKI base64url 经 ShareDO 持久化，Worker 在匿名/token/resume/SFTP attach/分享转发路径先删除外部 `x-share-device-key`，仅分享路径按 ShareDO 权威值重新设置，缺省绑定时也不继承外部头部；导出前含持久化回读校验——无痕模式等存储不可靠的环境不绑定公钥，此类分享会话不具备断线恢复资格：断线后即时终结并在终端说明原因）；② 恢复请求携带对 `src/share-resume-schema.ts` 规范串的挑战签名，nonce 验签前单次消费防重放；③ 每次成功恢复轮换 resume token（旧 token 降级为“上一代”、仍可容忍一次携旧值重试以覆盖轮换帧丢失，设备签名与 nonce 校验不豁免）；④ 到达 `sessionExpiresAt` 或被撤销时立即终结保持中的会话并拒绝恢复；⑤ 拒绝事件写入 `share.resume_denied` 审计。已知理论边界：原设备持有人实时中继签名不可由客户端方案阻止，靠全程审计追责兜底。`REQUIRE_AUTH=true` 不阻断合法分享接收者的恢复：Worker 删除外部 `x-ssh-share-resume-only` 后，仅在缺少有效登录时设置此受限标志，DO 必须按真实 `sessionPolicy.source === 'share'` 判断并继续执行设备签名/过期校验，不能仅凭会话名称豁免普通会话；Access 身份查询失败仍在 Worker 拒绝。前端分享连接必须走 resume-only 路径（`connectWithWebSocket(..., { resumeOnly: true })`）；重试按指数退避铺满整个断线保持窗口（`SHARE_RESUME_RETRY_WINDOW_MS`，给用户留出切换网络的时间），窗口耗尽或凭据彻底失效时宣告分享结束而非回退完整重连。审计明细默认长期留存：分享者可在终态后整体清空（写入墓碑事件保留追责线索）或由系统在保留期后自动清理——保留期默认 90 天、可在创建分享时自定义（7–365 天）；手动清空会同步取消该排期。清理墓碑事件（`share.audit_purged`/`share.audit_auto_purged`）不进入常规审计列表；SSHShareDO 清理时将留痕（时间与手动/自动方式）同步至所有者 UserDBDO 的 `ssh_shares.audit_purged_at`/`audit_purge_type` 列，管理端在集中的「审计清理记录」折叠区展示全部清理操作，已清理的分享等同删除效果——不再提供查看审计入口。接收者无任何删除能力。**已知边界**：留痕同步（`notifyOwnerAuditPurged`）为尽力而为——部署窗口期旧版 UserDBDO 不认 `/internal/shares/:id/audit-purged` 路由时，清理成功但 `audit_purged_at` 留 NULL，前端会将该分享按“审计仍在”展示（点击为空审计）；审计明细已删不可回滚，仅记录日志，前端展示以 `audit_purged_at` 为准。

26. **DNS rebinding SSRF defense** - Address-string checks (`isBlockedHost` / `validateBaseUrl`) alone can be bypassed by domains resolving to private/reserved IPs. `src/worker/dns-check.ts` resolves hostnames via DNS-over-HTTPS (1.1.1.1) and checks every resolved IP against a unified block list covering IPv6 edge cases; it gates both SSH outbound targets (`durable-object.ts`) and AI `base_url` (`agent/ssrf.ts`). When adding address families or reserved ranges, keep the DoH block list and the string-level checks synchronized.

27. **Biome formatting convention** - `biome.json`（single 引号、`lineWidth: 100`）自 v1.10.0 起是代码格式基准，相关 lint 规则（`noUnusedVariables`/`useConst` 等）应保持通过；CI 质量门禁不执行 Biome，以 `typecheck` + `test` + 可复现构建 + E2E 为准。

28. **Frontend i18n** - 所有面向用户的文案走 `frontend/src/i18n` 的 `t()` / `data-i18n` / `data-i18n-title` / `data-i18n-placeholder` 管线并同步 `locales/zh-CN.ts`、`zh-TW.ts` 与 `en-US.ts`；语言解析支持 URL 参数、localStorage（`cloudssh_locale`）与浏览器语言回退。新增文案时保持多端词条对齐，勿硬编码中文到模板字符串。

29. **CI paths-ignore 作用域** - `deploy.yml` 的 push 触发当前使用 `**/*.md` 与 `**/*.png` 等跨目录模式，因此仅修改根目录或 `tests/` 等子目录 Markdown/图片均不会触发部署。标准 glob 中 `*` 不匹配 `/`，若将来改回 `*.md` 则仅覆盖根目录，不能沿用当前跨目录口径。修改 `deploy.yml` 本身会触发校验运行。PR（目标 test/main）不做 paths-ignore，避免文档 PR 因跳过必需检查而永久 pending；手动触发同样只验证。只有 test/main 的 push 可注入部署 Secrets 并部署，不能凭分支名让 workflow_dispatch 部署。 Cloudflare Git 集成的构建路径过滤独立于 GitHub Actions，须在 Worker 的 Settings → Build → Build watch paths 配置；仓库中的忽略文件不能替代该设置。

30. **Agent exec 输出有界性（弱网 OOM 防线）** - `AgentExecChannel` 对 exec 通道 stdout/stderr 执行有界捕获：合计 4MB 硬上限（`MAX_EXEC_CAPTURE_BYTES`，超限不再续 SSH window 并由会话层关闭通道击杀远端命令，如无界输出的 `docker logs`），保留头 128KB + 尾 256KB 环形视图并附加截断说明，`onData/onExtendedData` 的布尔返回值控制 window 续期，改动时勿恢复无界累积。exec 结果通过 `truncated` 标志标明任何输出缺失，`write_file(search)` 遇到截断快照必须拒绝覆盖，不能把保留头尾或截断提示写回原文件；替换内容通过回调字面返回，避免 `$&`/`$'` 等 JS 替换序列展开。守卫不只此一层：`docker_manage(logs)` 强制 `--tail 200` 且拒绝 `-f/--follow`；工具结果序列化进 LLM 前经 64K 字符中间截断；socket 写带 60s deadline（适配高延迟传输，超时关底层 socket 解挂）；独立于写路径的被动 idle 看门狗（60s 无入站数据即关闭）与终端输入队列 4MB 上限共同限制弱网积压，勿移除任一防线。**已连接终端输出**独立经 `TerminalOutputGuard` 统计当前 WebSocket 发出但未接收确认的 stdout+stderr 字节，总计不得超过 4MiB；超限或有积压且 60s 无有效 ACK 进展时关闭完整 SSH 会话（code 1000，`output_backlog_closed`，不自动重连），不再转发/续 SSH window。Worker 的载体发送队列指标无法确认浏览器已接收数据，因此使用随机代际 ID + 累计字节 `terminal_output_ack`；重复、旧代际、超前/非法 ACK 无效，ACK 不算用户活动。detach 取消该计时器，reattach 轮换代际并把 128KiB 回放计入新连接额度。该限制是传输积压上限，不是会话总输出上限，也不保证 xterm 渲染/文件落盘完成或限制畅通链路的持续输出成本；旧前端无 ACK 时也会触发闸门，升级后须刷新页面。

31. **HTML 渲染与重定向安全** - 静态扫描结果不能代替数据流核查。动态值写入 `innerHTML` 前必须经 `escapeHtml` 转义、来自可信内置 i18n 词条或经 DOMPurify 消毒；纯文本优先使用 `textContent`。Agent 的 Markdown 渲染须保留 DOMPurify，流正文完成时仅可复制已消毒渲染包装内的 HTML；缺少预期包装则使用 `textContent` 回退，不得把原文写入 `innerHTML`。新增或修改 HTML 渲染站点时逐处核查输入来源与转义/消毒，不能因其他站点已验证就推定新站点安全。修改重定向逻辑时须单独核查目标来源与允许范围，不能把工具未报告问题当作重定向安全的证明。

32. **SFTP 在线编辑** - 编辑器走独立 `sftp_edit_read` 消息（`SFTPHandler.editReadFile`）：仅限 ≤2MB 文本（`EDITOR_MAX_FILE_SIZE`，前后端常量须一致），worker 侧空字节嗅探（前 8KB，与 Git 一致）拒绝二进制后才发报文；前端 `editor-content.ts` 负责 UTF-8 严格解码（失败回退 GB18030 只读，浏览器无 GBK 编码器故不提供非 UTF-8 保存）、BOM 剥离/回写与 EOL 归一/还原；保存前以 mtime+size 快照比对做冲突检测（`statRemote`，stat 失败或基线 -1 必须弹确认，不得静默覆盖），保存复用 `enqueueUploadTask(overwriteFirst: true)` 上传覆盖通道（默认上传仍为非覆盖探测，`i18n.test.ts` 源码断言守护该语义）；协调器 `markSaved(content)` 与 CodeMirror 保存回调必须使用实际上传的文本快照更新基线，上传期间的新输入保持 dirty，不得按完成时的当前文本清除未保存状态；编辑读取/保存与普通传输共享单一上传状态机且在分享会话中随 `allowSftp` 门控并纳入 `edit` 审计操作。双击文件智能“打开”（`openEditorForFile` 的 `fallbackToDownload`）：可编辑尝试编辑器，worker 明确判定不可编辑（`sftp_error` 结构化 `code`：`binary`/`too_large`，消息边界白名单化后进入 `shouldFallbackToDownload`）或内容无法解码时自动转下载，且回退下载必须走既有串行下载队列（`queueDownloadFile`）而非裸 `downloadFile`（防并发二进制流串帧）；编辑读取同时只允许一次在途（`editReadActive` 互斥）；超时/权限等错误不触发回退。CodeMirror 6 为单 bundle 内联构建的既有依赖，语法高亮配色全部映射主题变量（`classHighlighter` + style.css），勿替换为 Monaco 或引入 CDN 版本。移动端：≤520px 窄屏近全屏+安全区+加大触摸目标（对齐 auth-challenge-dialog 先例）；触屏/窄屏下编辑器字号提升至 16px 以规避 iOS 对 contenteditable 聚焦时的强制页面缩放，勿回调字号。自动换行默认触屏/窄屏开启、桌面关闭（`pointer: coarse` 或 ≤520px，检测口径与字号规则一致），编辑器页脚开关状态持久化于 localStorage（`cloudssh_editor_wrap`），勿改动默认检测口径。

33. **标签页管理与右键上下文菜单** - 标签页支持双击内联重命名与右键上下文菜单操作（重命名、克隆会话、关闭其他标签页、关闭当前标签页）。重命名提交空字符串或空白字符时，必须重新调用 `renderTabBar()` 恢复原标签文本展示并销毁内联 `<input>`，避免输入框卡死在标签栏；右键菜单的全局 document click 监听器必须以 `capture: true` 模式挂载并在 `hideTabContextMenu()` 中统一步骤式注销，防止菜单项内部的 `stopPropagation` 阻断清理导致监听器在多轮右键操作后泄漏累积，避免失效闭包误关新菜单。已保存服务器克隆会话必须通过 `/api/servers/:id/connect` 申请独立连接令牌开新 Tab，禁止跨 Tab 复用未授权连接。

34. **命令片段占位符与 SFTP 面包屑/新建文件** - 命令片段支持 `{{var}}` 动态参数占位符（由 `snippet-variables.ts` 纯函数解析），仅在检测到有效占位符时拦截执行流并弹出参数录入对话框，输入完成后安全替换并填入终端；无占位符片段保持直填/执行的原生路径。SFTP 面包屑（`parsePathBreadcrumbs`）点击空白处平滑切换为绝对路径文本输入；表头多维排序（`sortSFTPEntries`）采用稳定排序算法，目录严格置顶，大小与时间初次点击默认降序。新建空白文件必须经过既有上传队列原子写入 0 字节内容并执行重名冲突检测，成功后自动唤起 CodeMirror 在线编辑。

35. **AI 模型配置与代理安全（免密拉取与防凭据外带）** - AI 配置弹窗（`frontend/src/ai-config.ts`）使用自定义 Combobox 替代原生 HTML `<datalist>`，彻底根除浏览器默认粗黑倒三角（`::-webkit-calendar-picker-indicator`）及原值前缀过滤导致下拉只显示 1 项的缺陷；支持全量下拉、即时模糊过滤、一键清空重选，文字使用 `text-on-surface`，悬停使用 `hover:bg-surface-variant hover:text-primary`，浮层增加 `!p-0`，完美自适应项目内置主题与外层圆角规范。后端 `POST /api/ai/models` 在未传入 `api_key` 时，仅当请求的 `base_url` 与数据库中已确认绑定的 `base_url` 一致时才允许自动注入已存密钥；若接口地址变更且未提供对应密钥，后端强制拒绝并返回 400（严禁将已存凭证发送至未绑定的第三方地址，杜绝凭据外带 Credential Exfiltration）；入口执行同源 Origin 校验防止 CSRF，异常返回经 `sanitizeAIErrorMessage` 进行敏感 Token/Bearer 脱敏；前端保存成功后立即清空密码输入框，避免明文长期驻留。

36. **用户无操作空闲超时（Inactivity Timeout）** - 为避免挂机会话长时间消耗 Cloudflare Durable Object 的 Duration 每日配额（Free 套餐 13,000 GB-s），`SSHSession` 实现了用户级空闲超时机制，由 `env.IDLE_TIMEOUT` 配置（支持如 `30m`/`1h`，默认 30 分钟，`0` 禁用）。终端键盘输入、窗口 resize、SFTP 操作等真实交互刷新活动时间戳；为保护用户已委托的正在执行/等待模型响应的 Agent 任务，活动执行状态会续期，但等待用户确认不属于活动执行，必须沿用用户空闲超时（确认发起时仅初始化一次等待基线）。前端 WebSocket ping、输出 ACK、SSH keepalive 和远端被动输出（如 `top` 刷屏）不刷新用户活动。超时后服务端主动以 `session_idle_timeout` 关闭连接（code 1000），前端识别该事件并阻止自动重连。

37. **液态分段切换器与抽屉互斥（Liquid Segmented Controls & CSS Hidden 特异性）** - 桌面端终端抽屉（SFTP、自定义命令、AI Agent）整合为液态分段药丸胶囊（`LiquidSegmentedDrawerControl`，`frontend/src/drawer-segmented.ts`），由双边异步物理弹簧引擎驱动；移动端分段条整体隐藏（`.desktop-terminal-action`），由 `#mobile-more-menu` 提供平行的 SFTP / AI Agent 入口，统一通过 `applyDrawerToggle()` 驱动互斥展开与关闭。样式层级规范：由于 `.drawer-segmented-btn` 在 `style.css` 中声明了 `display: inline-flex` 且位于 `@tailwind utilities` 之后，同等特异性 `(0, 1, 0)` 下会覆盖 Tailwind 的 `.hidden`。因此必须保留 `.drawer-segmented-btn.hidden { display: none }`，保证匿名模式下 AI Agent 按钮及一次性分享会话下的自定义命令按钮在视觉上被严格隐藏。控制器层防御：`LiquidSegmentedDrawerControl` 必须检查目标按钮的 `hidden` 状态，对隐藏按钮阻断点击并抑制透镜滑块位移；`main.ts` 中的 `showAuthSection()` 和 `initTerminalTab()` 必须显式维护 `hidden` 状态。抽屉收起的隐含语义：进入连接页（标签栏「+」）、连接新服务器、退出终端视图等导航入口统一经 `main.ts` 的 `closeAllDrawers()` → `TabManager.closeAllDrawers()` 收起 SFTP/Agent 抽屉（两者都是挂在 `document.body` 上的 fixed 覆盖层，不收会盖住服务器列表）；而 `SFTPPanel.hide()` 本身就是「关抽屉即清空队列」，因此在途上传/下载会被中断（远端可能残留半截文件）。这是既定的有意语义，改动该路径时不要假设传输会继续。

38. **Cloudflare 隧道连接（Cloudflare Tunnel WebSocket Carrier & Zero Trust Access）** - 为无公网 IP、无跳板机的内网服务器提供直连能力。底层通过 Cloudflare Tunnel 的 WebSocket Carrier 机制传输原始 SSH 二进制字节流；`src/worker/tunnel-stream.ts`（`TunnelWebSocketStream`）将出站 WebSocket 桥接为 WHATWG Streams，上层 SSH 协议栈完全复用。**载体消息边界**：cloudflared 2026.9.3/2026.10.0 的 TCP-over-WebSocket 路径经 `stream.Pipe` 使用 16KiB 复制缓冲，`websocket.Conn.Read` 读取整个消息后仅 `copy(reader, data)`、不保留超出部分；因此 `TunnelWebSocketStream` 必须在 **SSH 加密后**将每条出站 WebSocket 二进制消息限制为 ≤16KiB，并按原顺序完整发送所有尾片。SSH 通道载荷上限不含包头、padding、MAC/tag，单独缩小该上限不能替代载体分帧；此限制仅属于隧道适配器，不得施加到直连 TCP。**有界上传流水线**：`src/sftp-upload-policy.ts` 为前后端参数的唯一来源；隧道保留 32KiB SFTP 分片，允许 16 个并发写请求（512KiB 在途），浏览器确认窗口从 256KiB 启动、下限 128KiB、上限 2MiB、增量 128KiB，Worker 每确认 32KiB 即发送进度 ACK；进度阈值必须小于等于最小窗口以避免等待死锁。直连保持 128KiB 分片、16 并发（2MiB）、2–8MiB 启动/最大窗口与 256KiB ACK；大载体消息现有 2ms 节奏保留，放宽上传流水线不得绕过 16KiB 加密后消息边界。安全守卫与生命周期：隧道域名必须为合法的标准公开域名（`isValidTunnelHostname`，排除内网 IP 与单级主机名），经 DoH（`dns-check.ts`）严格检验非保留地址；出站握手 `fetch` 必须显式 `redirect: 'manual'`（默认 follow 会跟随 Zero Trust 的 302 到登录页而使 3xx 诊断分支失效，并把 Service Token 转发给重定向目标）；隧道连接不支持跳板机（`jump_server_id` 必须为 null）；隧道连接免除直连 TCP 443 端口拦截；流关闭时显式解绑事件监听器；支持 Cloudflare Zero Trust 的 Service Token（`cf_access_client_id` 与经过 AES-GCM 行级加密的 `cf_access_client_secret`，前端支持一键清除已存密钥）；隧道模式跳过自动 IPinfo 推断以保护私有域名隐私，但允许用户手动指定 DO 区域（Location Hint）以就近调度并消除跨洋三角路由；卡片显示 CF 隧道标识与域名快捷复制；隧道模式下服务器表单隐藏端口字段（域名输入占满整行），卡片仅展示域名不显示端口——连接只看域名，实际 SSH 端口由内网 cloudflared ingress 配置决定，端口字段仅作存储记录（缺省时保存回落 22）。

39. **未绑定时的单管理员密码登录（与 GitHub OAuth 互斥，密码优先）** - 没有管理员 GitHub 映射时，认证模式由环境变量在部署时决定，运行时单一激活：`ADMIN_PASSWORD_HASH` 非空即密码模式（优先级最高，GitHub 配置原地保留但路由 501 禁用，前端入口整体替换为管理员登录）；置空/删除即刻退回 GitHub 模式（GitHub 侧配置与数据零影响）；哈希非空但格式损坏 → fail closed（登录 500、`/api/config` 暴露 `passwordHashInvalid`、前端错误面板），**绝不静默回退**。本地管理员使用哨兵 `github_id = -1`（GitHub ID 恒为正数无碰撞）路由到专属 UserDBDO 实例 `idFromName('-1')`，零数据迁移；首次登录幂等 upsert 唯一用户行，密码模式下 GitHub OAuth 回调被 501 堵死（唯一的建用户入口），单用户排他性由“不存在注册路径”天然保证。会话令牌格式 `-1:<fp8>:<randomHex>`（fp8 = 哈希串 SHA-256 前 8 hex，内嵌密码代际指纹）：换 `ADMIN_PASSWORD_HASH` 即全灭旧会话，`getAuthenticatedUser` 在 Worker 侧校验指纹，无需 DO 清理。**双向模式门**：密码模式拒绝 GitHub 会话/一次性令牌，GitHub/匿名模式拒绝哨兵会话/令牌（`getAuthenticatedUser` + `/api/ssh` token 路径两处，防止模式切换后旧凭据残活）。登录验证采用客户端预拉伸（server relief）：浏览器按 `/api/config` 公开参数（盐/迭代数非机密）在本地跑 PBKDF2（Free 套餐 10ms CPU 上限使服务端高强度 KDF 不可行），Worker 仅做一次 SHA-256 + 恒时比对（`timingSafeEqualBytes` 手写恒时比较，勿改回非常时比较），原始密码永不离开浏览器；哈希生成入口（模式感知）：仅匿名模式（未配置任何登录方式）显示认证页脚「管理员密码登录设置」链接——GitHub 模式（含 `REQUIRE_AUTH` 强制面板）一律隐藏，既有用户升级后界面零变化；`#password-setup` URL 路由全模式可用（`main.ts` init 消费后从地址栏清除，README 引导 GitHub 实例切换与密码轮换）；坏哈希面板保留「重新生成」链接。生成器（`admin-hash-generator.ts`）供 Dashboard-only 部署用户在浏览器内用自定义密码生成，密码同样不出浏览器；另配 `scripts/hash-password.mjs`（本地 CLI）；生成器（`buildAdminPasswordHash`）、登录预拉伸（`stretchAdminPassword`）、服务端 `parseAdminPasswordHash` 与脚本四方口径必须一致（`tests/worker/password-auth.test.ts` 守护，格式 `pbkdf2$sha256$<iterations>$<salt-b64url>$<verifier-b64url>`）。防爆破三道防线：同源 Origin 校验（防跨站登录 CSRF）→ Turnstile（已配置时必验）→ 哨兵 DO 持久化登录节流（5 次连败后指数退避 60s×2^n 封顶 15 分钟，跨 isolate 权威；Worker 恒时比对后的布尔结果通过同一次 DO `attempt` 请求检查锁定并记账，中间不含异步等待，锁定期间即使密码正确也不重置；连败超 15 分钟衰减重置；公网部署建议开启 Turnstile，否则攻击者可持频造成持续锁定骚扰）。密码模式**不改变匿名 SSH 行为**，需强制登录请配合 `REQUIRE_AUTH=true`。模式切换为平行数据宇宙：密码模式期间新建数据留在哨兵 DO，切回 GitHub 不合并（旧 GitHub 数据即刻恢复）。前端：`auth-form.ts` 按 `authMode` 整体替换登录入口（按钮/强制登录面板/坏哈希错误面板三处文案同步），登录对话框复用 `auth-challenge-dialog` 样式类，错误按状态码映射 i18n 不回显后端原文；`server-list.ts` 对本地管理员 `avatar_url` 为 null 渲染首字母回退块，勿直接 `img.src = null`。

    **管理员 GitHub 绑定与换绑（#228）**：用户可跳过绑定；配置现有 OAuth App 后在管理员用户空间重验密码并完成一次性 GitHub OAuth，再同源明确确认。复用 `/api/auth/callback`（`bind.` 独立目的），HTTPS 同部署 Origin、Host-only cookie、5 分钟有界单槽、服务端仅保存状态摘要，绑定浏览器会话、密码哈希和映射代际。OAuth 结果只作为候选，不直接登录、不修改映射；禁止未授权直接指定 GitHub ID、禁止当前相同账号换绑、保留白名单且不与 Access 混用。首次确认在 `-1` UserDB 内同一 SQLite 事务退休本地账户、删除其站内行及本地加密密钥并写映射；不触及 GitHub 库的既有业务数据，不承诺跨 DO 物理清除独立审计留存或强制踢出已建立终端。换绑 CAS 只更新明确授权的新 GitHub 数据库路由和随机代际，不清除旧/新 GitHub 数据。绑定后正数 GitHub ID 为唯一浏览器管理员，密码登录不依赖上游；关闭密码不解绑，重新启用用新盐哈希。OAuth 与密码会话标记来源及映射代际，待用 SSH 票据还绑定发起会话；RDP/手机未完成绑定与待用能力带当前映射边界，并保留已注册设备的独立身份。MCP、RDP、移动设备等沿用账户 GitHub 数据与授权，不以 `hybrid` 新身份重建；旧账号停止在当前单管理员入口被接受。部署级映射不读跨请求缓存，权威失败关闭，不重建 `-1` 或回退匿名。

40. **Responses Agent：个人运维助手，不是审计平台** - 使用标准 `/responses` 与 `store:false`，本地维护普通对话和原生工具调用；不依赖服务商响应链或 `/responses/compact`。保留标准 reasoning 续接字段与 assistant phase，但不展示或写入长期记忆；真实 item ID/call_id 不伪造，工具调用只在完整完成且参数有效后执行。停止/替换任务先清理旧 exec，历史编辑不撤销远端操作。任务上限固定为 175 步，不再根据进度评分反复扩展。

    **上下文**：预算按模型决定，不让用户手填。服务商模型列表里的窗口字段优先，否则用近两年模型前缀，未知模型为 128,000/8,192。服务商只报告小上下文而未报告有效输出上限时，默认输出取 min(8192, 窗口/4)，避免 8K 窗口被输出预算吃空；有效的服务商输出上限仍优先。接近容量时摘要较早对话，保留最近约 16,000 Token 的工具交互；摘要最多 20 秒、1,500 输出 Token。摘要后若仍放不下，继续折叠更早交互并缩短最新工具输出。服务商报上下文超限时，本次任务降一档窗口并再压缩一次。`store:false` 保持本地完整输入；对方不认识该字段就省略，不改成 `store:true`。`context-limits.ts` 的 2.5 bytes/token 只是没有用量时的后备。不保留独立 ExecutionJournal、任务证据包或永久执行事实检查点。

    **同一 SSH 会话短线恢复**：异常断线且可重连时保留并挂起 AgentPanel（SFTP 仍沿用关闭/重建语义）；`session_resumed` 与全新 `shell_ready` 必须显式区分，只有前者可恢复原任务，新 Shell 销毁旧面板并提示，换号/关闭标签同样销毁。恢复后通过当前 WebSocket 的一次 `agent_sync(syncId)` → `agent_frame/state` 获取服务端权威状态，5s 无有效回应显示重试同步/停止入口，不轮询、不刷新用户空闲计时，不将未知 JSON 转成 Shell 输入；匿名/分享不返回 Agent 状态。同步先恢复 `requestId/runId` 再接收旧任务帧，`textId` 防止重复追加回复；Core 只在内存保留当前阶段、工具名、步数、最近结果/错误码、主任务缓存计数及最多 32,000 字符回复，不含配置、工具参数或 reasoning，不建执行日志、不跨新 SSH 会话续跑。等待中的确认按原 `confirmationId`/命令/原因恢复；同步期间禁止批准，恢复的确认一律人工决定，隐藏面板延后展示而不静默拒绝，正常在线 Auto 的 3s 语义不变。停止复用原协议，但界面必须等待服务端结束或状态确认才能恢复发送；busy 错误触发同步而非把前端假置空闲，原新请求不得自动重发。Chromium/WebKit 的 `e2e/agent-recovery.spec.ts` 和 `worker/agent-session-sync.test.ts` 覆盖真实 socket 事件、离线结束、工具不重跑、确认与账号隔离。

    **浏览器中断草稿隔离**：30 分钟草稿仅按稳定 `github_id` + `serverId` 保存（本地管理员为 `-1`），不能用各分片可能相同的 `user.id` 或单独的 `serverId`；身份缺失或匿名时禁止读写。启动删除无法确认归属的旧无用户 key，绝不迁移到当前账号；退出关闭原账号面板并清理其全部服务器草稿，销毁后的迟到帧不得重建草稿。身份从认证响应经 `TabManager` 传入面板，换号时关闭旧标签，保留同账号中断恢复、完成清理与原有 TTL。`tests/agent-session-draft.test.ts` / `e2e/agent-responses.spec.ts` 覆盖命名空间、同浏览器换号、登出和迟到帧。

    **知识与工作历程**：保存的配置、知识和完整凭据直接提供给 Agent，不重复索取；移除关键词召回、来源/时效规则、授权判定和额外脱敏。凭据保留空格/换行/空密码，单值上限 16,384 字符，不静默截断；界面掩码不影响 Agent 使用原值。LLM 从普通会话生成自然语言 workLog 与 knowledge，连续工作可在 30 分钟内合并。不建立机器执行流水或来源审计。沿用现有 AES-GCM 存储；根密钥仍在同一 UserDBDO SQLite 的 `system_config.encryption_secret`，不是独立 Secret/KMS，也不抵御整库或运行时失陷。

    **唯一后台路径**：任务结束后通过 `/internal/servers/:id/agent-memory` 保存会话，由 UserDBDO Alarm 提炼；不维护 SSH 会话内的第二执行队列或在线状态轮询。每次读取当前 AI 配置和记忆 revision，一次生成、最多 25 秒。首次失败后以 2/4/8 秒最多重试三次，耗尽删除；记录尝试次数和下次唤醒时间以跨实例恢复。记忆写入与任务删除同事务，保留基本服务器归属/版本检查；不增加租约、完成回执、epoch 或失败审计。旧凭据及失败任务兼容读取。

    **提示缓存**：主对话只在首个 `developer` 输入项放入可信系统指令，历史及非可信观察维持原角色；摘要与后台记忆保留顶层 `instructions`。HTTP 400/422 明确拒绝首项角色或要求顶层字段时提示不兼容，不换布局重发。诊断用 `detail`/`type` 不能触发可选参数降级，不根据无关文本省略 `store:false`。`mainCache` 仅按主任务有效的原始整数报告加权，区分 0 与缺失，不计摘要或记忆。输入区按当前 `requestId/runId` 和递增调用数接收 `cache_usage`。同一 SSH 会话随 `agent_sync` 恢复，异常统计只隐藏指标，不得阻断任务或待确认操作。新任务清除显示，不轮询、不持久化。压缩可能破坏部分历史缓存。

    **协议与诊断**：仅对明确不支持的可选参数有界兼容，不移除 `store:false`、工具或凭据边界；保留 HTTP 瞬时重试和完整完成语义。Base URL 绑定及同源校验不变。普通错误仅简短本地化展示，详细白名单诊断仍只在 `DEBUG_MODE=true` 时输出网页终端，不输出原始服务商错误。详见 `docs/agent-context-memory.md`。

    **服务商预设**：在同一个 Responses 客户端发包前追加必要请求头，按规范化后的 HTTPS 来源及限定路径匹配，不猜测服务商、不改写 URL、不跟随重定向。OpenCode Go 仅匹配精确来源 `https://opencode.ai` 下 `/inference/go/v<版本号>` 或 `/inference/go/openai/v<版本号>`，版本号为无前导零的正整数；路径匹配只决定请求头，不代表上游支持 Responses；使用 CloudSSH 自身 User-Agent 和随机 `x-opencode-session`。主对话跨轮、工具续接和重试保持标识，重置轮换；摘要和后台记忆每次逻辑请求另用随机 ID，HTTP 重试复用，均不持久化。默认请求、凭据绑定、DNS 校验、提示词和工具策略不变；不提供任意请求头配置或客户端身份仿冒。

41. **SFTP 上传续传、下载上限、校验与目录删除** - 下载保持 500MiB 上限，stat 为 0/未知时也必须按实际读取字节检查；恰好到达上限时最多探测额外 1 字节区分 EOF 与超限，超限报错并关闭句柄，不发送额外数据。前端下载结束/失败/取消统一释放分片和文件名，不能在队列空闲时保留大文件内存。上传按远端已写入大小续传，Worker 按安全整数校验声明和续传偏移、按实际接收字节执行 500MiB 上限、等待已接收分片写完后关闭句柄。失败或取消时保留部分文件；浏览器通过 `sha256-stream.ts` 流式计算完整文件（含续传前缀）哈希，不得恢复整文件内存读取。上传完成后在远端校验工具可用时比对 SHA-256，不可用时不因校验本身阻止成功。直连/隧道窗口与 ACK 必须使用共享策略（见 #38），4 秒 ACK 等待恢复仍受最大窗口限制，不得无限放开。非空目录删除先尝试 `rmdir`，通用 `Failure` 后先 `LSTAT` 确认顶层路径是真实目录，再启动递归遍历；它不是 `ENOTEMPTY` 的确切证明，权限等失败仍应报告。目录句柄必须关闭，跳过 `.` / `..`，拒绝带路径分隔符/NUL 的子条目，符号链接按文件删除而非递归进入。`SFTPDeleteBudget` 整棵树共享上限：50,000 条目、16MiB 累计条目估算内存、100,000 次请求（含预留 CLOSE）、深度 64、5 分钟；每目录最多 10,000 条目与 8MiB 估算内存，READDIR 最多 1024 次、连续 3 次空批次即失败。截断/预算耗尽必须明确报错，不对截断目录做部分删除；此前已完成的兄弟目录/文件删除不会回滚。deadline 传入 OPENDIR/READDIR/REMOVE/RMDIR 请求等待，超时后最多额外 5s 做一次句柄清理；清理失败仍不能保证远端句柄成功释放。UI 列表保留 2000 条上限，计数恰好到上限时再读 EOF 区分完整与截断。

    **SFTP 混合拖放上传（#229）**：文件行仅在 Shift 左键按下时拦截浏览器原生选区，仍由既有 click 委托做范围选择；不全局禁用文本选择。工具栏仍只选文件；拖放同步捕获文件系统条目，不把 `FileList` 的目录占位当普通文件。仅接受已加载的目标目录；批次绑定拖放时的目录与连接代际。预扫描最多 2,000 项、32 层、1MiB 累计 UTF-8 路径、单路径 4096 字节和 20s；先扫描完整计划再写入，保留空目录。不支持读取条目的浏览器仍可用文件选择器。目录按父级先行串行准备，Worker 用 LSTAT 仅合并普通目录，同名文件/软链接导致当前分支跳过；不能对抗并发远端路径替换。目录及取消回应绑定请求 ID，目录超时停止剩余批次，文件取消等到排在 OPEN/END 后的确认，未确认清理则重置 SFTP。按原上传策略处理文件冲突、续传与校验，不自动覆盖；取消或断线不回滚已完成操作或部分文件。

    **SFTP 软链接导航（#186）**：双击、右键打开与编辑入口仅对所打开的软链接按需 `STAT`（跟随链接），目录进入、文件按目标大小沿用编辑/串行下载；不为整份目录列表逐项查询。`SFTPLinkResolver` 最多保留一个 15s 在途请求，使用随机 `requestId` 与原路径绑定，Worker 成功及错误响应均回传有界 ID；带 ID 的迟到响应不得交给编辑器的无 ID 冲突检查。导航、面板隐藏/销毁和连接切换/关闭均取消待决打开。绝对路径直接 `OPENDIR` 并原样返回，保留 `/root/to_dir` 等逻辑路径及返回上级语义；仅初始主目录/相对路径使用 `REALPATH`。目标类型只用于打开，不得改写目录条目的 `type/isDir/isLink`，删除目录链接始终发送 `sftp_delete` 删除链接本身，绝不能据目标类型触发递归删除。

42. **SSH/SFTP 入站解析收敛** - SSH 版本交换的前导数据累计最多 64KiB，标识行含换行最多 255 字节；后续同块 KEX 数据不计入前导预算，超限正常关闭并发出不可自动重试的 `packet_error`。SSH `nextPacket()` 的 `null` 仅表示报文未收齐；GCM/CTR 解密失败必须抛错，由会话层关闭 TCP/WebSocket 并清空解析缓冲，不得在认证失败后继续堆积或分发剩余报文；当前前端将 `packet_error` 视为不可重试错误，避免畸形服务器导致无限自动重连。SFTP v3 使用 `SFTPReader` 在读整数/切片/推进 offset 前校验边界；单报文体 ≤1MiB、接收缓冲 ≤2MiB、NAME 单包 ≤10,000 条且受剩余字节约束、filename/longname 各 ≤16KiB、HANDLE ≤256 字节。STATUS 的消息与语言字段必须完整，扩展属性按 v3 标志有界读取，不支持的版本/标志及不匹配请求的响应失败关闭。协议错误拒绝所有待决请求、清理其计时器/缓冲，并经会话层终止连接；目录枚举另外受 #41 的计数、估算内存和时间预算约束。

43. **前端微交互、弹簧引擎与移动端手势边界** - 统一 Spring 物理弹簧引擎（`frontend/src/spring.ts`）通过 Euler 数值积分求解刚度与阻尼，提供 `snapTo` 与 `settled`，供主题/抽屉液态分段器与各类微交互共享，严禁私自重复实现；抽屉面板移动端触摸右滑关闭（`frontend/src/drawer-swipe.ts`）严格以 `headerSelector` 限定在头部，规避 iOS Safari 屏幕左缘系统返回手势冲突，且与列表纵向滚动明确隔离（纵向位移判定后即刻交还原生滚动），关闭时统一路由原面板的 `hide()`/`close()` 语义，保持在途传输中断（AGENTS.md #37）与清理逻辑；主视图切换过渡（`#terminal-section`）必须保持仅纯透明度淡入，严禁添加带 `transform` 的动画以防破坏其内部 `position: fixed` 抽屉面板的包含块（containing block）基准；所有微动效全量接入 `@media (prefers-reduced-motion: reduce)` 与 `data-ui-motion` 档位收敛；卡片指针聚光灯通过 rAF 节流直接写入 CSS 变量并在粗指针设备上跳过注册；骨架屏必须携带 `aria-busy` 与 `aria-hidden` 无障碍属性；SFTP 列表仅在行数 ≤150 时启用交错入场动画以防大目录并发卡顿。

    **主题背景性能（#185）**：应用背景由 `frontend/index.html` 中与 `#app` 平级的 `.app-background[aria-hidden="true"]` 固定裁剪层承载，渐变位于其 `::before`，不能把该层变成应用/终端的祖先。漂移使用预绘制的约 130% 纹理 + `transform` 合成，保留 35s `ease-in-out` 往返与 30% 视口位移；额外 1px 过扫描仅防高 DPR 末端露边，不增加行程。不要改回逐帧 `background-position`、降低模糊/透明/光晕、限帧或给全站滥加 `will-change`。静态/纯色、自定义背景与原有噪点叠层仍使用同一白名单变量；`motion=none` 和系统减少动态保持原有静止语义。`tests/e2e/theme-background.spec.ts` 在 Chromium / WebKit 移动端校验关键帧、滚动/缩放、主题切换与旧实现六个时刻的截图（允许少量栅格采样误差），不将消除主线程重绘等同于 GPU 零成本。

44. **可选版本更新提示** - 运行版本从根 `package.json` 构建时导入（根/前端版本保持同步），与官方 `main/package.json` 的稳定 SemVer 数值比较，不按字符串或提交数比较，不依赖 GitHub Releases/Tags，也不提示降级或预发布版本。`GET /api/version` 只向固定官方 raw GitHub URL 请求公开版本元数据（不转发用户头部/凭据；必须使用 Workers 支持的 `redirect: 'manual'` 并拒绝 3xx，不得使用会在 Workers 中直接抛错的 `'error'` 模式），读取上限 16KiB、4s 超时，Worker isolate 去重/缓存并使用 Cloudflare fetch 缓存；成功缓存 6h、失败退避 15min，失败只返回 null。前端非阻塞同源读取，5s 超时，localStorage/内存缓存与跨标签页忽略同步；可见页面按缓存到期检查，隐藏/离线不检查，恢复可见/在线时重试。连接页在“连接参数”标题后展示紧凑版本徽标及可忽略的小提示，不再单独占用底部空间；标题区支持三语与窄屏自然换行，不能挤压语言切换或溢出卡片。用户空间/桌面终端仍使用页脚，移动终端放进“更多”菜单，分享认领页不检查；忽略仅针对该新版，下一个新版可再次提示。不弹窗、不自动更新/刷新/跳转、不影响 SSH/SFTP/Agent；更新日志链接为固定官方地址，三语文案随语言切换。

45. **Cloudflare Zero Trust Access 认证模式** - 可通过 Worker Access 面板或 hostname-based Self-hosted 应用配置，须确保实际生效策略保护本站页面、API 和 WebSocket，并保护/关闭其他公开入口。面板入口不能等同于实际策略类型；官方 Worker-level WebSocket 限制与域名/路径优先级须结合具体部署核查，不得断言所有面板配置均不可用，也不要求迁移已验证可用的实例。Worker 入口将原生 Access 准入与浏览器邮箱身份分离：仅当前调用的可信 `ctx.access` 及非空有界 `aud` 可标记准入；`CF_ACCESS` 或任何请求头都不能生成该标记。浏览器路径通过 `ctx.access.getIdentity()` 读取邮箱（4s 有界等待），以 Request 弱映射传递给认证逻辑，不信任原始邮箱/JWT 头；Access 上下文无邮箱或查询失败仍维持 Access 模式并拒绝网页登录，不降级 GitHub。仅精确 `/mcp` 和 RDP 连接器的四条机器路由跳过用户资料查询；MCP 仍必须同时满足原生 Access 准入与个人 MCP Token 数据库校验，RDP 则使用独立设备权威与证明，不能因 Service Token 不提供用户资料而拒绝，也不能把机器准入用于网页登录/管理接口/CA 签发。`CF_ACCESS=true` 只是强制模式门，不能代替边缘策略。路由键保持 `cf-` 加邮箱 SHA-256 前 128 位（35 字符），`github_id=-2` 仅为库内哨兵；不同邮箱不能改写同一库身份。模式优先级：密码 > Access > GitHub/匿名。GitHub OAuth 在 Access/密码模式均禁用；一次性令牌须符合当前模式，并在消费前核对登录者的完整路由键。分享配置从库内所有者邮箱推导路由，无需接收者提供。前端显示邮箱及首字母头像，退出转 `/cdn-cgi/access/logout`。Worker/UserDB 意外异常仅返回通用 JSON 500，不回显或记录异常原文。

46. **OpenSSH 用户证书认证与 Cloudflare 原生 SSH CA** - 支持出示 `*-cert-v01@openssh.com` OpenSSH 用户证书（Ed25519、ECDSA P-256/384/521 与 RSA-SHA2-256/512）完成 SSH 用户认证（RFC 4252 §7 与 PROTOCOL.certkeys）。证书必须为用户类型（`type = 1`），在有效时间范围内，且公钥必须与提供的私钥严格匹配。提供两级体验：① 协议层兼容：在私钥框中可同时附带用户证书（单行文本），或在 API 中分别传递，支持外部已签发证书（如 step-ca、Vault 或手动 CA）；② Cloudflare 原生 SSH CA 自动化：前端本地使用 WebCrypto 瞬时生成 ECDSA P-256 临时公私钥，经同源代理 `/api/cf-ssh-ca/sign` 调用 Cloudflare 官方 `/cdn-cgi/access/cert_sign` 获取短期证书（在 `cf_access` 模式下自动携带已认证的 Access JWT；公网受信任 HTTPS 证书，无私有自签 Root CA 拦截风险），私钥用完即在浏览器内存销毁、不落盘、不持久化；已保存服务器配置支持设置 `cf_ssh_ca_team`，发起连接时自动签发并通过 `ephemeralCredential` 传递，实现零静态密钥维护的 Zero Trust 单点登录。客户端不因登录名不在证书 principals 中而提前拒绝：空 principals 表示任意用户，非空时 sshd 仍可用 AuthorizedPrincipalsFile/Command 映射到不同 Unix 用户（Cloudflare 简单配置的 principal 通常是邮箱前缀）。配置了 `cf_ssh_ca_team` 的服务器不能出现在跳板链的任一跳，也不能在仍被其他服务器引用为跳板时改成该模式；此类服务器同样不能创建一次性分享。连接表单与服务器编辑里的 Cloudflare CA 入口仅在 `authMode === 'cf_access'` 时显示；GitHub、密码和匿名模式默认隐藏。入口隐藏时，编辑已有 CA 服务器且未改认证方式，不得把已存 `cf_ssh_ca_team` 清空。签发代理在后端也要求 Access 模式和已验证邮箱，不能只依赖前端隐藏；连接表单在签发期间禁止重复提交，并在模式代际、主机、端口、用户名或团队变化后丢弃迟到证书。

47. **服务器弹窗响应式布局** - 新增/编辑/克隆共用 `#server-modal`：≥900px 使用最高 64rem 的双栏（名称/标签并排、连接与认证分栏），窄屏单列。只有 `.server-modal-fields` 滚动，标题和保存操作保持可达；每次打开清零字段滚动位置，短窗口与放大字号不能通过裁掉内容来伪造无滚动。主站连接表单与弹窗共用 `.ssh-endpoint-fields`，≥480px 为端口预留 9rem，保留原生数字控件和 1–65535 校验；隧道模式通过 `.ssh-host-field-wide` 让域名占满整行，并继续隐藏端口、移除 required。触屏/≤520px 的弹窗输入字号不低于 16px。布局规则不覆盖主题材质/颜色；可折叠 Service Token 字段的 grid 必须保留 `:not(.hidden)` 门控，不能把隐藏凭据区域意外展开。`server-modal-layout.spec.ts` 覆盖四主题、三语言、桌面/短窗口/窄屏、认证/隧道、五位端口与自定义大字号回退。

48. **首屏初始化与强制登录防闪烁（#192）** - 初始 HTML 使用 `#app[hidden][inert][aria-hidden]` 隔离未决页面，独立 `#app-loading` 展示主题自适应、三语和减少动态友好的加载状态；不能先展示匿名连接表单再替换为登录面板。`app-bootstrap.ts` 同时读取 `/api/config` 与 `/api/auth/me`（同源、no-store），共享 10s deadline 覆盖响应正文，任一失败取消另一请求；仅身份接口 401 表示未登录，网络/HTTP/JSON/必要字段异常均停留错误页并允许手动单次重试，不降级匿名、不缓存认证策略。`ConnectionForm` 直接接收已确认配置，只渲染最终模式，强制登录/坏哈希面板不创建 SSH 凭据输入或读取本地连接历史。分享认领和独立终端路由仍绕过这两次读取并显式解除加载态；`#password-setup` 不受配置失败阻断。`app-bootstrap.test.ts` 与 Chromium/WebKit 的 `e2e/app-bootstrap.spec.ts` 覆盖脚本加载前、慢响应/刷新、已登录、失败/超时/迟到响应、重试、三语和动态偏好。

49. **账户唯一 MCP 配置（#194）** - 每登录账户只生成一份配置，同一时刻仅一把长期有效的个人密钥；允许显式轮换，无名称/天数/多 Token/单独撤销入口。`mcp_configs.user_id` 主键确保唯一，并发生成幂等；旧摘要令牌无法恢复，新验证器不接受，首次生成提示更新客户端并清理账户旧记录。个人令牌与 Access Service Token 沿用账户 AES-GCM 加密回读，根密钥仍在同一 DB（不是独立 KMS）；用户已同意保存完整配置，不再沿用早期“Access不上传/只存摘要”语义。GET `/api/mcp/config` 只返回元数据、不改变绑定；POST首次生成、PUT逐服务器grants，POST `/api/mcp/config/credentials` 仅已登录所有者明确复制时解密，不展示明文预览，旧多 Token 和 DELETE 接口移除。不写浏览器存储/日志；关闭/换号/模式变化清理明文及迟到响应。仅cf_access展示精简的Service Token/Service Auth引导，已保存时折叠；确认勾选不是边缘验证，不能用Bypass，本站与SSH隧道凭据有别。MCP 验证可信原生 Access 准入，不依赖 getIdentity 返回用户资料，仍校验个人令牌/模式/账户与逐服务器权限；无原生上下文或非法 aud 必须拒绝。DEBUG_MODE=true 时仅记录 mcp.auth.denied 的固定原因码（上下文缺失/令牌格式/模式/凭据拒绝/后端查询失败），每 isolate 每60秒最多20条，不包含请求头、令牌、身份、异常正文；对外仍返回统一401，不用诊断放宽认证。read/write/exec/context逐服务器校验，工具列表并集不是全局权限；权限更新后尽力关闭旧执行池，握手后/派发前再检查，旧清理不得删除替代的新连接。令牌在授权修改/凭据变更后保持不变，认证模式/完整路由/allowlist仍校验；密码换代先拒绝旧绑定，所有者显式POST复制/保存可恢复同一令牌，GET不得恢复。每配置120请求/分钟、最多100服务器，两条短连接、每服务器一次操作、60s空闲、命令≤60s/整次≤90s。保留严格TOFU、SSRF、16KiB隧道载体分帧、非PTYexec/独立SFTP与所有输出预算；交互认证/浏览器CA不可无人值守，未知结果不重放，取消不保证回滚或杀尽子进程。SFTP文本≤64KiB、目录≤200条/约64KiB/32批；临时文件必须在OPEN时原子指定0600，不能靠后续chmod关闭初始暴露窗口，保留EXCL与已有普通文件权限恢复；INIT写入与版本等待须同时接住失败，清理不得产生未处理Promise拒绝。覆盖哈希+原子rename，非事务锁，不保证inode元数据。终端上下文仅显式共享且逐服务器授权，30min/断线失效，不输入、不刷新空闲。设置名为「外部AI助手MCP设置」，上下文区为「共享当前终端上下文」，活动区为「MCP操作日志」，三语同步。Agent/MCP 实际共用 assistant-ui.css 的表面、48px标题栏、标题/图标、输入、主色操作和页脚，不能只调主题色。通用图标按钮固定尺寸必须排除带文字的Agent返回按钮，移动端操作组不收缩、标题可截断；≤380px仅隐藏返回文字，保留箭头和完整aria-label，不缩小触摸目标或改动关闭语义。服务器权限首次配置展开、已配置默认折叠；仅展开时挂载桌面权限表或移动逐行披露。搜索/筛选、折叠和断点切换仅影响展示，筛选基于已保存权限（编辑中不移走当前行），提交完整草稿而非可见行，不提供批量授权。已有配置无修改时保存禁用，按服务器/权限集合语义判断并显示变更台数，恢复原值/保存成功重建基线；复制/失败/忙碌状态不能误启用，Access仅填入替换凭据才构成改动，首次生成仍可用。窗口使用主题变量和统一液态材质，近期操作整体默认折叠，展开后按本地日期展示小字号等宽单行日志；列表可滚动，仅展开且可见时刷新。浏览器只合并同日/同服务器/同工具的相邻成功 exec、读取及列目录（结束至下次开始≤60s，不跨筛掉的记录），显示次数/最慢单次耗时；写入及异常逐条，支持按服务器、只看异常、切换未合并的逐条时间。单服务器名称只在日期标题显示；筛选栏空间不足时换行排列控件，「服务器」标签保持完整单行。活动≤100条/约24h，Alarm与记忆共用最早唤醒，不存命令/输出，不作永久审计。固定SVG图标保留三语无障碍及思考状态恢复。详见 `docs/mcp.md`；设置表幂等创建，沿用v3 DO绑定，不新增migration、不删除已有Worker。

    **个人密钥轮换**：仅所有者的严格同源已登录 `POST /api/mcp/config/rotate`，不得用 MCP Bearer 或纯 Access 机器身份调用。单条 SQLite 条件更新同时替换当前代际 `id`、摘要与密文，绑定当前认证代际；重复旧 `expectedId` 或并发密文修改返回 409。权限保存和异步凭据导出不得写回或泄露已轮换的旧代际。新 `/mcp` 请求立即拒绝旧 Key，不等待尽力清理；只关闭由旧 `id` 定名的 MCP 执行池，保留授权、Access 凭据、请求预算与活动记录，不承诺回滚在途操作。轮换只回无密钥的代际元数据，不自动复制、不重置权限草稿；结果丢失后只读取元数据，不自动重发。

    **删除保存服务器**：必须先核对归属、跳板引用与未结束分享，同一 SQLite 事务删除服务器、记忆/待提炼任务、MCP grants 与近期活动。保留账户长期令牌、Access 凭据、其他服务器、主机指纹和已结束分享审计。旧库冷启动清理悬空授权/活动；迟到的操作记录不能重新插入，连接配置异步解密后须复核链上归属。仅作废相关一次性连接票据、尽力关对应 MCP 执行连接，不打断其他服务器或承诺回滚远程操作。前端只按明确成功确认通知同账户设置窗口，删除不影响其他草稿勾选，迟到列表/保存响应不得复活已删除行。

    **MCP exec 诊断**：非 PTY `exec` 区分 SSH 通道打开拒绝/超时、远端拒绝执行请求、执行超时、连接中断和无退出状态。仅有明确证据时返回 `not_executed`；请求可能已送达则保留 `unknown`，不自动重试或回滚。已知非零退出仍返回原退出码，并在近期活动中与未执行、结果未知区分。`mcp_activity.failure_reason` 为可空、幂等补列，只读写白名单原因；界面三语显示，不保存命令、参数、路径或输出，不延长保留期。保持原有授权和连接池策略。

50. **移动端精细操作（#195）** - 选择模式由明确「选择」入口开启，以 xterm 公开选区/缓冲 API 为权威，44px 端点命中区须保留抓取偏移、短选区重叠时按可见端点距离判定；宽字符按 cell width 对齐，不按 JS 字符串长度推算列数。边缘滚动仅普通缓冲区本地历史、最多约18行/秒，松手/取消/resize/关闭/连接切换停止，不发送远端滚轮或方向键，不复制第二份历史。仅选择模式捕获原生菜单，普通状态与手动粘贴保留系统菜单；操作栏复制失败保留选区，AI 附加仍受原权限与显式发送约束。字号为本机 `cloudssh_terminal_font_size`（12–18px或自动12/13/14px），不混入主题或账户配置；字号/列重排清除选区并提示，高度变化只在原行仍匹配时恢复选区。手动粘贴单次≤65,536字符，明确拒绝超限、不静默截断，Enter只换行；文本不持久化，绑定发起WebSocket，切标签/离开终端/断线/重连/销毁均销毁，迟到读取不得发送到新会话，成功仍经 xterm/trzsz/Shell-ready 管线。SFTP 多选复用原选择模型、通用打开复用 `openEntry`（含软链接与串行下载），不在多选中双击打开。「打开／多选」须与右侧独立横向滚动区并排隔离，不能以 sticky 叠放遮盖滚动文字；保留工具按钮不压缩/单行与44px触摸目标。用户主动中断传输经 `runAfterTransferConfirmation`，在批准后复核队列代际与标签/身份；`hide`/`dispose`仍同步强制清理，不能把确认塞入断线与账号切换路径。移动标签菜单复用原操作与独立连接令牌；新spec及既有移动终端/用户空间/剪贴板纳入WebKit，但自动化不替代真机原生菜单/IME/触感验收。详见 `docs/mobile-ux.md`。

    **移动阅读空间与材质**：沿用≤767px或粗指针且≤1180px断点，隐藏Agent四个`data-prompt-key`普通建议及空容器占位，但保留`agent-resume-task-chip`恢复入口，桌面不隐藏。终端更多菜单MCP入口紧邻Agent之后，所有直接子项禁止flex压缩，由整菜单纵向滚动，不能让主题选择或字号行溢出重叠；原匿名/分享权限不变。内置`data-theme="liquid-glass"`只在该移动断点通过body继承覆盖阅读表面变量，并对共用弹窗、菜单和抽屉使用实底；保留页背景、圆角、边缘和阴影，不改根内联调色板、桌面或自定义主题。`mobile-glass.spec.ts`核查16类表面、主题/断点切换、真实场景截图与菜单正文不透出终端文字，不能只靠加大模糊掩盖叠字。

51. **站内弹窗** - 使用 `frontend/src/app-modal.css` 的共用面板、标题、关闭操作及遮罩。新弹窗优先原生 `dialog.app-modal`，使用 `modal-ui.ts` 创建三语标题与关闭按钮，不私设背景、边框、圆角或赛博朋克顶线；宽度、滚动与焦点由业务决定。移动 Liquid Glass 实底、桌面玻璃材质与自定义主题令牌保留。RDP 证书窗复用同一份样式，保持独立同源帧与原证书确认边界。全屏工作区、抽屉和行内确认不套普通弹窗。详见 `docs/ui-modals.md`。编辑已有设置时按实际提交语义对比打开时的基线：未修改或恢复原值时禁用保存，忽略隐藏字段和仅影响展示的操作；采用「留空保留」的凭据只在明确替换或清空时计入改动。不把密码/令牌明文放入比较快照，不阻断新建或独立操作。

## #201 站内 RDP（内置，仅登录用户可用）

- Windows 直连发送等待两个独立条件：WASM 已读累计 ACK 留出的 1MiB 硬额度，以及 Pion `BufferedAmount`（含 SCTP 已入队和未确认）在当前拥塞窗口 + 32KiB、最多 1MiB 的软额度内；每片仍 ≤16KiB，TCP 只额外读一片。由缓冲低水位或已读 ACK 唤醒，安装阈值后复查防丢唤醒；等待仍有 25s 上限，取消即释放。同一个有序可靠通道，不丢字节、不调 SCTP 的拥塞/重传算法或设置画质；直连浏览器在已读增量达 64KiB 或 8ms 回累计 ACK，Worker 中继保留 16ms 进度合并。调度与工具栏读数完全分离，界面继续默认单指标、展开详情。`TestLimitedDesktopInteraction` 仅回环限速验证模拟交互，不能当作公网输入到画面的测量。

- WebRTC 固定使用 Cloudflare 的 STUN `3478/UDP` 与官方备用 `53/UDP`，没有 TURN；备用端口只帮助获得候选，不替代两端对等 UDP。保留约 14s 浏览器与 23s Worker 协商预算、证书和严格的 RDP 前置回退边界。失败预检只在浏览器 Console 输出一次白名单阶段/原因/ICE 状态/时长和候选类型数量；Windows 仅记录固定原因。不输出 SDP、IP、凭据或票据，不上报日志、不弹选路提示。实机 `checking` 后未出现 `failed` 不能单凭此判断代理。
- 常驻 WebRTC 直连（[安装与验证](docs/rdp-peer.md)）：删除手动配对码原型；部署端不读 Secret，`RdpAuthorityDO` 自生成 32 字节签名根。新建 Windows 后显式点击「下载并绑定此设备」已经表示授权；同源 POST `connector-setup` 只把当前设备、修订与源绑定的 15 分钟单次 e3 授权放进专用 ZIP，不存明文、不缓存、不改原 EXE 字节。完整解压后安装器只读取自身同目录固定文件。注册锁定一个 Ed25519 密钥，Windows 服务首次签名单次待机挑战成功才自动提交绑定；已绑定设备不得被下载或重试覆盖。同一密钥只允许恢复丢失结果，旧手动授权不得升级成自动绑定，既有 d2 身份与证书保留；设备身份不等于用户登录。账号/设备/源分离，Access 机器路径仍必须可信原生准入。`RdpDevices` 在 UserDBDO 用 SQLite 注册并用 Hibernation WebSocket 维持待机，精确 ping 自动回应，绝不触发连接或发桌面数据。每次同源「打开桌面」重新出票，绑定传输、设备 ID、修订与浏览器，待机只接收一次性邀请，活动会话 12s 认证续租、设备端独立 35s 截止、保留两小时及用户空闲约束。解绑/删设备/换目标立即关闭并作废；仅改名称/登录保留身份但关闭旧会话。信令有界、SDP 不落盘、不接收二进制，桌面数据/ACK 只走有序 WebRTC 或既有中继。三种线路均可在同一账户设备上配置 WebRTC；公网直连和 Tunnel 是各自的备用路线，由已保存配置确定。只有在启动 FreeRDP、发送 RDP 字节之前直连失败才静默回退，不因证书、登录或已建立会话断线改线。桌面首帧后显示所选路径；WebRTC 线路 RTT 与桌面通道探针分列，普通中继不冒充 ICE 延迟。编辑时「WebRTC直连配置」置于连接栏主机输入框下，在「连接器」模式置于同列说明旁；未保存的新目标不签发安装包。安装引导仅显示当前步骤，将时效、绑定范围和测试校验放入折叠「安装须知」，未签名提示始终在测试下载前可见；绑定成功后不再显示安装说明。「连接器」模式从不经 Worker 拨号，无公网目标；首个会话仍在 CredSSP 前独立核对 Windows 证书。TLS/NLA、ACK、背压与禁止 TURN 不变。Go `tools/rdp-peer/` 的 Windows x64 服务运行于 LocalService，独立 SID/ACL、DPAPI、可卸载，仅拨站点授权的本机回环 RDP 端口（默认 3389），不属于 SSH 工作区。`scripts/test-rdp-peer.mjs` 回环互操作不替代真机。

- 证书确认（#216）：首次信任及明确换信共用有界等待；新客户端用票据控制帧 `certRotation: true` 声明可处理已有指纹的确认，旧客户端的行为不变。上游读 EOF、读异常和写失败走同一有界保持路径，关闭上游但保留浏览器确认与续租。浏览器确认限 85s、中继限 90s；尚未收到 `cert_wait` 时最多保持 5s，重复消息不能延长。只有信任已保存且收到中继 `cert_reconnect`，父工作区才可重连一次；新运行帧必须核对确认后的设备修订与 SHA-256 指纹后才能出票，重连 TLS 叶证书再次变化直接拒绝，不二次换信。禁止 iframe 自行刷新或按字节数、一般断线、租约失效、NLA/FreeRDP 错误猜测重试。租约失效与上游中断分别提示，不记为 Windows 主动关闭。

- 入口、生命周期与验收见 `docs/rdp.md`。Wrangler 的 `rdp-entry.ts` 重导出原 DO，显式导入有界 Data/Text 模块；不添加 `[assets]`，不削弱原生 `ctx.access`。旧 P0 路由返回 404，CI 不读取临时目标或启动 Docker；FreeRDP 由维护者显式重建后随代码提交，普通 SSH 页面不下载 WASM。随包提供客户端资源时，HTTPS 站点公开 RDP 能力，不再读取部署开关；RDP 路由仍须验证登录。
- `rdp_profiles` 独立、每账户授权；仅连接器模式不保存目标主机或端口，中继仅接受公网 IPv4 / 全球可路由 IPv6 / 公网域名 + 可配置 TCP 端口（默认 3389，`src/tcp-port-policy.ts` 的受限端口与 SSH/MCP 共用）或已配置 Tunnel 主机名（域名不拼端口）；Access Service Token 加密且换域不继承。票据仅通过已认证同源 WebSocket 首帧提交，单用、绑定浏览器和修订。不要把 HTTP/WS 控制、密码或目标路由混入 Windows 字节流；新建或编辑时须有完整 Windows 登录，用户名默认 Administrator、域可选，密码按账户 AES-GCM 加密到 rdp_profile_options，与 SSH 一样不是独立 KMS。卡片列表只返回所属账户的展示用户名（不含域、密码或令牌），新写入独立加密显示名，旧记录首次读取按归属/修订回填密文；普通详情 GET 和 relay claim 不下发 Windows 登录明文。同源 POST login-identity 仅回填用户名/域，绝不回传密码。保持同目标/身份时编辑可留空保留密码，修改用户名/域/线路/主机/直连端口则须提交完整新凭据。旧缺凭据行仍列出但不可出票；点「补全配置」先编辑，不在桌面上提供输入或连接按钮。删除设备一并销毁保存的登录信息。仅卡片发起的同源 connect POST 带匹配修订与浏览器一次性 P-256 公钥才随 no-store 票据交付密文。UserDBDO 以临时 ECDH/HKDF-SHA256/AES-GCM 封装，绑定源、设备、修订、线路、票据及双方公钥，异步后复核设备再出票；Worker 白名单校验，混合版本、旧明文响应或解密失败不降级。connect 独立 ABI，普通续租/信任保持兼容；直连回退、证书重连各用新密钥且只打开最终选中线路的封装。私钥不导出、不落盘、不写日志，浏览器解密后仅交给 FreeRDP；这不防能控制浏览器/页面的脚本，也不替代 HTTPS。保持 NLA。WASM 在 TLS 握手后、CredSSP 前读取实际 Windows 叶证书 DER SHA-256；不匹配先阻止登录，同时显示旧/新指纹。仅用户独立核对并明确点击「更新指纹并连接」后，可通过同源 `PUT /api/rdp/profiles/:id/trust` 以账户、档案修订、有效租约及精确 `previousFingerprint` 原子替换。换信推进修订，只保留本次待决握手的租约及已绑定连接器，旧修订/票据失效。未保存的指纹仍走首次确认，不推进修订；旧格式请求不得换信。两种确认均须持久化成功才允许进入 NLA。TOFU 首连仍须用户独立核对；确认过期/关闭或写失败必须拒绝。不允许 CRUD 覆盖指纹，同线路、同主机、同端口编辑保留，换线路、主机或直连端口才重置。清理须有界，确认代表 WASM 已消费而不是已绘制。
- Linux / Windows Server 平分既有「添加服务器」弹窗顶部的可用宽度，默认 Linux；隐藏字段禁用，不参与另一类型的提交。共用服务器卡片网格，不另挂新增入口；仅新增可切换，编辑不转换协议。`rdp_profiles` 不挂接 SSH、SFTP、MCP、Agent、分享或跳板。更新/删除撤销旧票据和租约，定期复核但不承诺强制注销 Windows。Windows 标签复用 SSH 规范化；卡片共用 SSH 主机行与复制：直连显示掩码 IP 或域名及实际端口，只复制完整主机（不含端口），隧道仅显示/复制域名。卡片展示用户名与最近连接，按用户名可搜索。所有卡片先一起排序再分页；SSH SQLite UTC 时间与 RDP Unix 毫秒使用同一时间轴。仅桌面首帧触发一次已协商的 desktop_ready，Worker 按有效租约、归属和修订记服务端时间，不记出票、传输握手、认证失败或取消，不更新设备修订/编辑时间；换目标重置，旧设备不虚构历史。`/rdp/:id` 是隔离的同标签 CloudSSH 主壳，`/rdp/:id/client` 仅允许同源嵌入，沿用主题；不全站加 COEP：仅有客户端资源、HTTPS 首页（可带 lang）并核实当前登录时下发 COOP/COEP，保留原用户空间文档以直接打开/返回；登录、登出、OAuth/Turnstile 与特殊查询入口不使用隔离。含普通/账户变体的首页使用私有重验证、区分 ETag，不能用日期跨变体 304。云端凭据不能因加载书签、前进/返回或刷新而自动取回。初始分辨率取实际可用区域；只有收到 DISP 能力才动态协商，隔离顶层 /rdp/:id 已由 Worker 校验身份及归属，直接启动工作区，不再渲染首页加载卡或重复初始化配置/列表；仍须消费一次性打开意图，刷新、书签与历史恢复不重新出票，同文档返回时先关闭 socket、销毁运行帧，再通过 no-store 的 /api/auth/me 在有界时间内核实 id、完整账户 username 与 github_id；核验期间用模态层阻止访问旧列表，失败或换号进入正常初始化。同账户保留搜索、分页、SSH 标签与原列表，不重读首页配置。单行工具栏含可展开的连接质量及「全屏 / 返回」，首帧就绪说明不单占行，保持错误/证书提示可见。全屏只作用于父层容器，运行帧不获 fullscreen 权限；默认仅本地缩放，切换与系统 Esc 恢复期间固定运行帧 CSS 视口，不因进入全屏重配远端。#213：仅在首帧就绪、协商 DISP 且已进入全屏时显示分辨率选择；明确选择适配全屏（沉降后用工具栏下方 CSS 尺寸）或 720p/1080p 才调整逻辑视口，经现有 SDL/能力与尺寸上限请求 Windows 调整。选项不持久化，退出清掉待定调整并恢复普通窗口同步；不改默认 Worker 路由或借用 SSH 地区 hint。全屏以运行帧内真实 canvas 的逻辑边界为源，父层沿横纵轴分别缩放至工具栏下的全部可用区域；只去掉页面留白，不裁桌面，屏幕比例不同时允许本地拉伸。不能用覆盖裁剪或偷偷更改 iframe 逻辑尺寸来消除底边；退出恢复普通窗口，指针用浏览器原生逆变换映射，不另发输入。普通窗口尺寸稳定后仍按已协商的 DISP 调整。不通过改域/改路由规避安全拦截。`frontend/src/rdp-latency.ts` 的详情是父工具栏内的可键盘/触摸展开层，不改变画布尺寸、焦点默认或全屏逻辑。连接就绪且页面可见时约每 5s 执行一次 ID 匹配探针（直连 DataChannel／中继 WS），不刷新空闲或混入 RDP 流；通道显示最新和 30s 峰值。WebRTC 线路优先使用 `transport.selectedCandidatePairId` 对应的 `currentRoundTripTime`，只在同一有效 pair 的 STUN `responsesReceived` 增长时刷新，不能用 getStats 报告时间戳或未选 pair 推断；无近期线路 RTT 要标为「通道」。路径变化/后台返回清采样基线，迟到读数不恢复历史；仅一个在途 getStats，不阻塞 RDP 字节或探针。接收峰值是浏览器 adapter 已接收减 WASM 已读的采样间内的字节高水位，不是画面绘制或全路径队列；不因读数改 ACK/1MiB 窗口、分辨率或线路，不上报。Windows RTT 仍取 FreeRDP 收到的 MS-RDPBCGR 平均值；缺样显示横线，不伪造输入到画面的时延。新生产链路需独立双线、Access 与弱网真机验收，不沿用 P0 作为发布结论。

- RDP 激活与首帧：两条线路共用同一 FreeRDP 3.33.1 WASM。`/timeout:45000` 同时设置原生连接与激活期限（后者原为 9s）；`-multitransport` 不宣告未编入的 RDP UDP 能力，不改外层 WebRTC。传输就绪后等 TLS 证书 30s、人工确认 85s、指纹匹配或明确保存后等首帧 60s，重复回调不续期。区分原生激活期限和网页无首帧：前者由原生超时分支快照，只有匹配的错误才显示 `ERRCONNECT_ACTIVATION_TIMEOUT`。后者在证书核验后区分网页等待到期、客户端退出/异常与传输关闭/错误，按需读本实例最后的非 INITIAL 状态（仅 NLA 可附子状态）；只在状态迁移时更新单个原子整数，断开清理不能擦除，不保留 RDP/NLA 对象指针、不轮询。只展示白名单，缺失/未知不猜测，不覆盖明确认证、证书、租约或图形错误。`ACTIVE` 仍不等于 SDL 已绘制首帧。核验证书后的收包增量只是独立传输观察，不存内容；禁止逐 PDU DEBUG、推断服务器结果或自动重试。证书、DISP 和收包均不是登录或首帧证明。保持 NLA、TOFU、无自动改线/重试；2025/2022 对照与事件核查见 `docs/rdp.md`。公网 TCP 绑定诊断只在核验证书后、最终 direct 档案走 relay 时采样：在原生 `pubKeyAuth` 写之前/之后标定浏览器最后一个实际发出的加密分片，以相应累积 ACK 和其后的入站字节衡量传输；未观测到完整写边界返回未知，决不能拿协商前的 ACK 当作绑定写确认。第三项只由 `PUB_KEY_AUTH` 中完整解码 `TSRequest` 后置位（错误回复也算，不证明绑定获准）。原生超时时冻结、首帧或结束时清理，只用现有 ACK 与固定状态，不记录报文、改时限或主动重试。写已确认但浏览器无回包时，协商了 `bindingReturn` 的公网 TCP 中继可在同一 WS 登记一次精确发送偏移；只在已有的成功续租时报告回程，最多四次，不进 TCP、不刷新空闲。以实际 TCP `write` 开始前的出站偏移标记每次非空读，保留到首个对应 `ws.send` 成功，不能将旧数据等待窗口后才转发误报为新读。只显示截至原生截止已收到的最近中继采样及标记后秒数，不当作超时时刻的 TCP 快照，未采样不可推断无回复；旧两端、WebRTC/Tunnel 不发新控制。

- RDP 的 WinPR 浏览器客户端按 MS-NLMP §3.3.2 签发 NTLMv2 响应：沿有界 AV 列表到 `MsvAvEOL`（含结束项）再加 `Z(4)`，不能把缓冲区容量或固定截去若干字节当作实际长度。同时随包 LibreSSL 4.3.3 在 `ssl/ssl_tlsext.c` 为非 DTLS 的 TLS 1.3 客户端通告 `psk_key_exchange_modes`（`psk_dhe_ke`，保持 `tlsext_psk_client_needs` 为 0 不启用 PSK 恢复，不强制降级 TLS 1.2），避免 Server 2025 Schannel 在 TLS 1.3 CredSSP 阶段跳过票据或静默超时。两项修正在 `scripts/build-freerdp.sh` 应用；`rdp-native-input.spec.ts` 校验 ClientHello 扩展 `45` 与 `pyspnego` 双向绑定（显式 `CLOUDSSH_TEST_CREDSSP_PYTHON` 启用 TLS 1.2/1.3 到 MCS 即止，禁止记录令牌、读取委托凭据或联网访问 Windows；参考端通过不等于目标机首帧）。

- RDP 端口（#208）：直连用与 SSH 相同的主机／端口布局；Tunnel 禁用隐藏端口并由 cloudflared 配置。旧设备的 `rdp_profile_options` 幂等补列，默认为 3389；编辑省略端口保留原直连端口，不能静默切回 3389。改端口重置凭据继承、TOFU 和最近连接，撤销旧票据/租约。仅以 UserDB claim 的权威端口出站；旧中继不领取非默认端口租约，WASM 的 `/v:127.0.0.1:3389` 只是适配器占位。WebRTC 连接器默认复用已保存的公网直连 `port`，无此端口时用 3389；表单只填一次，留空用 3389，不能推断 NAT 内外端口映射。同一目标保留旧 `connector_port` 的非默认覆盖值（3389 表示自动）；只改变有效本机覆盖端口时重置 TOFU 和最近连接、撤销旧票据/租约，但保留绑定。待机以白名单 `X-RDP-Device-Caps: port-v1` 声明能力（仅特性提示，签名挑战仍是授权），邀请仅向具备能力的设备携带非默认权威端口；旧连接器的非默认端口出票被快速拒绝 `peer_port_unsupported`（有备用线路则静默回退中继，纯连接器模式显示升级提示）。连接器仍仅拨 127.0.0.1 回环，端口经 `isRdpPort` 校验。仅保存的 `direct` 设备且最终出票走 `relay` 时，以同源、同修订档案的规范主机（无端口、裸 IPv6）设置 FreeRDP `/server-name`，构造 CredSSP `TERMSRV/<host>`；DNS 名也用于 TLS SNI，IP 字面量不发 SNI。不把 Tunnel 入口或连接器标签当作 Windows 身份，不探测 PTR 或从证书猜名；保留实际 TLS 指纹与 NLA 门控。已核验证书后首帧前的公网 TCP 中继 EOF/读失败/写失败仅映射为固定本地提示，不回显原始关闭原因、不据此归因。
- RDP 双栈直连与 DDNS：`parseRdpDirectHost` 共享规范域名/字面量，保存稳定主机名，不保存 DNS 结果。不复用 SSH 的宽松查验：`rdp-direct-dns.ts` 在每次拨号并行读取固定 DoH 源的 A/AAAA，预算 2.5s、每响应 ≤12KiB / 64 条；解析失败、截断、无地址或任何非公网记录则拒绝。仅传已验证字面量给 `connect`，至多 3 个、IPv4 与 IPv6 交错尝试，所有失败或取消的 socket 及时清理。仅 TCP 建连前可回退；DNS 改址不改已存目标或 TOFU，任何证书不匹配仍在 CredSSP 前拒绝。私网目标仍走 Tunnel，不能放宽 Worker 直连；真实 IPv6/AAAA-only/双栈首帧须用部署后的 Worker 与授权 Windows 验收。
- RDP 键鼠：打开工作区时不要默认聚焦「返回」。首帧与全屏切换后交还画布焦点，保留明确选择的返回按钮和证书弹窗；RDP 模态期间 SSH 的 Esc 返回快捷键不得改变底层视图。仅在就绪画布上取消右键菜单及前进/后退侧键的浏览器默认行为，不截断 SDL 指针事件、不屏蔽站点导航。FreeRDP 启动前在 MEMFS 写入 `SDL_KeyModMask: ["KMOD_NONE"]` 禁用本地快捷键，不用 JS 改写远端扫描码；更新随包客户端时用 `rdp-native-input.spec.ts` 验证其实际读取路径。
- RDP 虚拟通道增强（剪贴板、共享盘、快捷键与音频）：无需重编 WASM，复用随包 FreeRDP 3.33.1 原生 `cliprdr`、`rdpdr`/`drive`（`/drive:CloudSSH,/cloudssh-share`）与 `rdpsnd`（`/audio-mode:0`），在 WebRTC 与中继两条线路上共用同一条 RDP 字节流。`rdp-socket.rdp-text` 与 `package-freerdp.mjs` 补丁将 1 MiB 未确认上行窗口接入 `SOCKFS.sendmsg`（`EAGAIN`）与 `poll`（`POLLOUT` + `onwritable`），并将 `pthreadPoolSize` 调至 `12`；前端工具栏由 `rdp-clipboard.ts`、`rdp-files.ts`、`rdp-shortcuts.ts` 与 `rdp-workspace.ts` 组成，保留单次剪贴板体积上限（文本 2 MiB / 图片 16 MiB）、共享盘配额（单文件 128 MiB / 总计 256 MiB / `ENOSPC`）、文件名清洗及断线清空内存边界。共享盘在写入和截断时增量计量，仍被打开但已移除的文件在最后一个句柄关闭前继续计入配额。中继 Tunnel 有 `bufferedAmount` 指标时按 1 MiB 发送窗口施加背压，旧运行时仍使用 8 MiB 累计上限。

## SSH 兼容增强边界

- SSH 保活（#211）：每个 SSH 会话最多一个排队或待答探针，在发送锁内取得实际出站 uint32 序号，写入前登记。标准 81/82 和长度恰为 5、被拒序号匹配的 `SSH_MSG_UNIMPLEMENTED` 均可确认本轮 RTT；无关/过期类型 3 不能确认。回复、写失败、超时或关闭只结算一次，写入完成不得复活已确认探针。保留 25s 周期、写成后 10s 等待、3 次失败和独立 60s 无入站保护；保活不是用户活动，不按设备型号放宽超时。

- 远端剪贴板（#204）：xterm OSC 52 仅接受 `c` 目标的非空 UTF-8 文本（最多 64KiB，不含 TAB/CR/LF 之外的终端控制字符）。忽略查询、清空和其他选择目标，不读取或回传本机剪贴板。不另设应用授权：仅前台 Shell 就绪的非分享会话，在一次可信终端操作后的 2.5 秒内受理最多一个有效请求，先用浏览器原生 Clipboard API 写入。没有本地操作的输出不写入、不提示；原生写入失败才显示 30 秒有效的单次「复制」按钮，重试仍失败才报告权限错误。自动路径不回退 execCommand、不读剪贴板。只留一次在途与最新待写，切标签/退出终端/页面失焦/断线丢弃待决文本和手势，不持久化。
- `frontend/package.json` 的 `bcrypt-pbkdf@1.0.2` 仅用于浏览器解锁，不是生产 SSH 协议库。支持 OpenSSH bcrypt + AES-CTR 与 PKCS#8 PBES2/PBKDF2 + AES-CBC；口令不上传、不持久化，解锁私钥仍进入 Worker 签名。匿名导入关闭凭据记忆；保存服务器必须单独同意按既有账号加密存储（非独立 KMS），编辑器代际变化后禁止迟到解锁结果提交。预算与许可见 `docs/ssh-compatibility.md`，不要无界执行用户提供的 KDF 参数。
- Go 工作区与网关统一收纳在 `tests/interop/`（`go.work` / `go.work.sum`、`gateway/go.mod` / `gateway/go.sum` / `gateway/main.go`），仅为测试工具，不参与 Worker/前端产物；不要在根目录重新创建 Go 工作区。用途与目录说明见 `tests/interop/README.md`。`test:interop` 显式启动 loopback-only OpenSSH（仅当前账号及临时授权文件）和独立 Go 网关，不修改系统账号密码/SSH 配置。普通 `verify` 不运行这些进程级测试；`.github/workflows/ssh-interop.yml` 是独立 Ubuntu/macOS CI，不部署、不使用生产 secrets。Go 依赖锁在测试模块 go.mod/go.sum，不能把该网关当生产依赖。

## Deployment Notes

### 双环境部署

项目支持 production 和 test 两个独立环境同时运行在 Cloudflare 上：

| 环境 | Worker 名称 | 分支 | 域名 |
| ------ | ------------ | ------ | ------ |
| Production | `cloudssh` | `main` | `<name>.workers.dev` + 自定义域名 |
| Test | `cloudssh-test` | `test` | `<name>-test.workers.dev` + 自定义域名 |

两个环境的 Durable Objects（SSHSessionDO、UserDBDO、SSHShareDO、MCPExecutionDO、RdpAuthorityDO、MobileAuthDO）数据完全隔离。

### 部署方式

**方式一：Cloudflare Dashboard（推荐）**

1. 构建前端：`pnpm run build:frontend`
2. 进入 Cloudflare Dashboard → Workers
3. 创建/选择 worker（production 用 `cloudssh`，test 用 `cloudssh-test`）
4. 上传构建产物或通过 Git 集成自动部署
5. 在 Settings → Variables 中配置环境变量和 DO 绑定
6. 如需自定义域名，在 Settings → Domains & Routes 中绑定

**方式二：Wrangler CLI**

```bash
pnpm run deploy          # 部署 production
pnpm run deploy:test     # 部署 test 环境
```

**方式三：GitHub Actions（CI/CD）**

官方 CI（`deploy.yml` / `github-pages.yml` / `ssh-interop.yml` / `rdp-connector.yml`）所有 job 均在分配 runner / 展开 matrix 前通过 `github.repository_owner == 'newbietan'` 限定维护者仓库，勿改为 `github.actor` 判断：外部贡献者向官方仓库提交 PR 时仍需正常检查。其他所有者的 Fork 不运行部署、Pages 或互操作 CI；GitHub 可能保留 Skipped 记录，但不执行 runner 任务。Cloudflare 面板 / Git 集成部署独立于这些工作流，无需启用 Actions 或配置 CI 的 Cloudflare Secrets。`tests/workflow-policy.test.ts` 逐个检查非同步工作流的 job 级 owner 限制，新增工作流须沿用该策略。

- `test` 的 push、目标为 `test` 的 PR 与 `test` 手动执行负责完整验证：冻结依赖、类型检查、单元/集成测试、前端构建、Chromium 和移动 WebKit。仅 `test` push 复用已构建产物部署 `cloudssh-test`。
- `main` 的 push、目标为 `main` 的 PR 与 `main` 手动执行只核验发布内容。`scripts/ci-verify-tested-release.mjs` 用只读 GitHub API 核对当前 checkout 的 Git tree（PR 用待合并树，不是 PR 头）与同一仓库最近 30 条成功 `test` push 的记录；只接受对应尝试的全量测试与测试环境部署均成功，允许 Squash SHA 不同但拒绝任何文件差异。同仓库 `test → main` 发布 PR 若尚无证明，且 PR 待合并树与 `test` 头相同，则等待该头的真实 `test` push：允许 90 秒索引延迟，整段等待最多 60 分钟；仍须同一尝试的全量步骤成功才放行。最终 `main` push / 手动核验不等待。无匹配或 API 失败时阻断生产；禁止用 PR、手动或缩减档位记录冒充。PR 和手动运行不注入 Cloudflare Secrets，不用 `pull_request_target` 执行未信任代码。
- 仅 `main` push 且核验通过后冻结安装、构建并部署 `cloudssh`，不下载 Playwright、不重跑测试、不取用其他运行的产物执行部署。部署 Secrets 仅注入 Wrangler 步骤。
- 生产部署成功后，`sync-released-test` 仅对官方 `main` push 运行，最多 3 分钟。只执行已部署的 `main` 代码，用仓库原生 `GITHUB_TOKEN`（独立 job 的 `contents: write` / `pull-requests: read`，无 PAT 或 Cloudflare Secrets）。必须唯一匹配已合并的同仓库 `test → main` PR、部署 SHA、发布证明的确切 test 头和同一 Git tree；写前复核两个远端分支，仅以已验证的原 test SHA 作 `--force-with-lease` 更新 `refs/heads/test`。新提交（即使同树）或删除均不覆盖，不以新租约重试。不触发新的 GitHub Actions push 构建；Cloudflare 独立 Git 集成不受此规则控制。普通开发推送的测试和部署规则不变。
- Worker CI 仅取消同 PR 的过期校验；`test` 验证/部署、发布 PR 核验、`main` push 或手动核验、生产构建/部署的 job 上限分别为 30/65/5/10 分钟。SSH 互操作仍独立执行。
- GitHub Pages（`github-pages.yml`）只在 `main` 的 `docs/index.html` 或 `docs/theme-editor/**` 变更时自动发布；发布包只含这两处，普通文档和 `test` push 不部署。可在 `main` 手动重新发布。Pages 同一目标串行，不取消进行中的部署。上传与部署共用含 `github.run_id` 和 `github.run_attempt` 的产物名；`scripts/ci-wait-pages-artifact.sh` 有界重试只读查询，核对上传 ID、名称、所属 run 和未过期状态后才部署，不自动重试部署写操作。重跑旧 run 不会载入新工作流。
- `rdp-connector.yml` 通过 `scripts/package-rdp-connector.sh` 验证构建哈希并生成 Windows x64 正式 ZIP 与 SHA-256，独立 Windows runner 验证 SCM/ACL/DPAPI，无部署/Secrets 或自动 Release。维护者核对提交和两 job 成功后发布固定 `rdp-connector-v3` 资源；正式包不要求 Authenticode 或时间戳、不标作预览，遵守 Windows 本机策略。正常 `rdp-entry.ts` 只读取固定官方 ZIP，HTTPS 重定向只跟一次至 GitHub 专用下载主机，不转发身份，找不到就 503。仅官方 `test` push 编译同提交的 ZIP 并用 `rdp-preview-entry.ts` 提供标记的测试下载，不从正式入口回退。详见 `docs/rdp-peer.md`。
- Fork 仅按需运行上游 `main` 同步（`sync-upstream.yml`）：手动执行无需变量；定时同步默认关闭，仅 `AUTO_SYNC_UPSTREAM=true` 开启，删除或设为 `false` 即关闭

> **仅 `test` push** 可用 `bash scripts/push-test.sh --e2e=chromium` 或 `--e2e=skip` 调试，不可作为生产验证凭据。助手在干净 `test` 分支附加一次空提交，不改写代码提交；CI 只认顶端严格匹配的单父空提交，不读仓库变量，同一运行的重跑保留原档位。发布候选（包括引入新流水线的第一次发布）用普通 push，等 `Validate test` 全量通过并完成测试部署，再核对发布 PR 的 `Verify tested release`。合并前 `main` 若已变化，应先同步到 `test` 并全量验证最终内容。本地 `deploy` / `deploy:test` 命令不变。

### 自定义域名

`wrangler.toml` 中不硬编码自定义域名（开源项目，每人域名不同）。默认使用 Cloudflare 提供的 `workers.dev` 域名。如需绑定自定义域名：

- 在 Cloudflare Dashboard → Workers → 你的 Worker → Settings → Domains & Routes 中添加
- 或在 `wrangler.toml` 中添加 `[[routes]]` 配置（仅本地使用，勿提交到仓库）

### Secrets 配置

通过 Cloudflare Dashboard 或 wrangler CLI 设置：

- `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` - GitHub OAuth
- `GITHUB_ALLOWED_USER_IDS` - 可选，逗号分隔的 GitHub 数字用户 ID 白名单
- `REQUIRE_AUTH` - 可选，设为 `true` 时禁用匿名 SSH 并要求有效登录（GitHub 或单管理员密码会话均可）；wrangler.toml `[vars]` 已默认下发 `"false"`（`[env.test.vars]` 默认 `"true"`）
- `ADMIN_PASSWORD_HASH` - 可选，单管理员密码登录凭据（务必设为 Secret 类型，用 `pnpm run hash-password` 生成）
- `TURNSTILE_SECRET` / `TURNSTILE_SITEKEY` - Bot 验证（默认不部署，自行选择加入；建议 SECRET 用 Dashboard Secret 类型，不受 wrangler 部署覆盖）
- `BASE_URL` - OAuth 回调地址（需与实际域名一致）

Dashboard: Workers → 你的 Worker → Settings → Variables → Environment Variables
CLI: `npx wrangler secret set <SECRET_NAME>`

### 首次部署与迁移注意

- 新 Durable Object 类必须通过 `wrangler.toml` 中新的、不可复用的 migration tag 部署；已有环境不得通过删除 Worker 作为常规初始化或迁移方式
- 只有确认环境中没有需要保留的数据、且明确要重建整个环境时，才可删除 Worker
- Test 环境 DO 绑定与 production 相同的 class_name，但因 Worker 名称不同，数据完全隔离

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
   1. 用户明确指定发布版本号（如 v1.10.1）后，AI 按第 1 条更新版本文件与 CHANGELOG，并提交推送：
      - 提交信息遵循 `release: 发布 vX.Y.Z <主题>版本` 格式（主题概括本次版本的核心改动，如 `release: 发布 v1.10.2 工作流和文档更新版本`），正文注明本次版本更新要点与验证结果（typecheck / test / verify）。
      - 提交前确认工作区干净或只暂存版本与 CHANGELOG 相关文件，避免混入无关改动（如格式化漂移）。
      - 推送 `test` 分支：`git push origin test`（触发测试环境自动部署）。
   2. 创建 PR 合并 `test` 到 `main`：
      - 标题遵循 `release: 发布 vX.Y.Z <主题>版本` 格式（与提交信息主题一致）。
      - 正文必须说明本次版本的更新内容：包含提交列表、关联 Issue/PR、验证结果。
      - **Issue 默认保持 open**：发布 PR 正文不得使用 `Closes #xxx` / `Fixes #xxx` 等自动关闭关键字，除非用户明确要求关闭；关联 Issue 仅以「关联 Issue：#xxx」形式列出，由用户后续手动关闭（用户可能仍有反馈需要跟进）。
   3. **PR 的审核与合并由用户手动完成**：AI 创建 PR 后应等待用户审核并合并，不得自行合并或使用管理员旁路合并。
   4. 用户合并后，生产部署与远端 `test` 对齐由上述 CI 分开完成；不要再从本地强推。需要更新本地时先 `git fetch origin`。仅在远端已对齐、当前分支是 `test`、工作区干净且本地 HEAD 仍是该发布 PR 原头时，可用 `git reset --keep origin/test` 对齐本地；已对齐则不操作。任何未发布提交或未提交修改都要保留。同步跳过或失败时看该 job 的 Summary/日志，不覆盖新工作，不放宽保护规则，也不因此重新部署生产。
