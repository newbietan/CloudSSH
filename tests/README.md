# CloudSSH 测试套件

本目录包含 CloudSSH 的单元测试、协议集成测试、构建回归、浏览器 E2E 与可选的真实 SSH 互操作测试，框架以 Vitest 和 Playwright（含 axe-core）为主。

## 目录结构

```text
tests/
├── build/          # 生产构建、可复现性、内联字体/RDP 产物与禁用原生弹窗回归
├── e2e/            # Playwright Chromium（全量）+ 移动 WebKit（9 个移动端/WebKit 专测 spec）与 axe 无障碍检查
├── fixtures/       # RDP NLA 公开测试消息与可选 pyspnego CredSSP 参考脚本
├── interop/        # 真实 SSH 互操作（本机 OpenSSH + 独立 Go 网关，见 tests/interop/README.md）
├── ssh/            # 纯 TypeScript SSH-2.0 / SFTP v3 协议、算法、主机证书、用户证书与公开测试密钥夹具
├── worker/         # Worker 路由、安全/SSRF、认证、UserDB、跳板/隧道、分享、SFTP、Agent、MCP、RDP 与 PWA 测试
├── *.test.ts       # 前端与共享 Schema 单元测试（i18n、主题、凭据库、片段、SFTP、终端、Agent/MCP/RDP 纯逻辑与工作流策略）
├── tsconfig.worker.json    # workers-types 环境测试类型检查配置
├── tsconfig.frontend.json  # DOM 环境测试类型检查配置
└── README.md
```

- `tests/ssh/fixtures/` 中的私钥与加密夹具（口令 `cloudssh-fixture-passphrase`）仅用于公开协议测试，绝不可用于真实服务器或账号。
- `tests/fixtures/rdp-nla-server-nego.hex` 为[固定 FreeRDP 版本的公开 `TEST_NTLM_CHALLENGE`](https://github.com/FreeRDP/FreeRDP/blob/65bcca1913a28cbdd7eb913599f692bd2b707991/winpr/libwinpr/sspi/test/TestSspiNTLM.c) 封装的测试消息，不是真实 Windows 抓包；`rdp-native-input.spec.ts` 默认在内存 TLS 对端校验协商、TLS 1.3 `psk_key_exchange_modes` 与固定挑战绑定字节数（489 字节）。

## 测试编写与维护规范

**目标是全、精、简：用尽量少的重复代码和数据，准确守住所有重要行为。** 不以新增文件数、用例数或覆盖率增长作为完成标准。适用于日常开发、缺陷修复和每次版本迭代。

### 先复用，再合并，最后才新增

动手前先用模块名、接口路径、消息类型、错误码或用户操作搜索 `tests/`。读已有断言和数据，明确「现有测试漏掉了哪种错误」，再按下表处理。**禁止按 Issue、版本或开发任务复制一套近似测试。**

| 已有情况 | 优先做法 |
| --- | --- |
| 相同条件下已验证同一结果和副作用 | 直接运行已有用例；缺少关键断言就在原处补齐 |
| 流程和断言相同，仅输入、边界值或预期不同 | 扩充已有参数表（如 Vitest `it.each`），给每行可识别的场景名，保留独立失败报告 |
| 多处重复初始化、造数据或模拟依赖 | 先找已有夹具和辅助函数；确有共用部分再提取，默认数据最小化，差异由用例显式传入 |
| 同一功能存在不同的失败原因或不同层级的风险 | 共享准备步骤，保留独立断言和用例；不要拼成一个相互依赖的长流程 |
| 现有测试集确实无法承载 | 优先在对应模块内增加场景；仅在职责、运行环境或隔离要求不同且无法复用时另建文件或工具，并说明原因 |

复用入口：浏览器用 [fixtures.ts](e2e/fixtures.ts)、[api-mocks.ts](e2e/api-mocks.ts) 和 [helpers.ts](e2e/helpers.ts)；Worker 用 [现有夹具](worker/fixtures/)；协议数据优先查 [SSH 夹具](ssh/fixtures/) 与 [共享样本](fixtures/)。复用创建方法，不共享会被用例修改的实例。

**例：** [智能路由单测](local-ssh.test.ts)已用一张参数表覆盖首次连接、冷却、历史样本不足、队列忙和预算受限。新增一种调度限制时，若预期仍是「有组件线索且权限待询问时点击同步触发回环检测」，只加一行数据。[浏览器测试](e2e/smart-routing.spec.ts)验证真实按钮点击、同步回环探测、回退站内指引对话框以及重新启用恢复，守住的是交互行为，应保留，但不必再跑一遍全部调度组合。

### 全：按行为和风险补齐

- 新功能和行为变更同步更新对应测试。根据风险选择正常、空值、临界值及越界、权限拒绝、重试和恢复场景，避免无意义的全排列。新增协议状态、WebSocket 控制消息或安全边界时，应同步补充错误、取消、超时与畸形输入测试，而非仅覆盖成功路径。
- 修复缺陷先用最小反例复现，确认失败原因正是该缺陷，再验证修复。已有用例能复现就直接复用。无法自动复现时记录限制、人工复现步骤和预期结果。
- 纯逻辑和数据组合优先用单测；模块协作、状态流转和持久化用集成测试；关键用户路径用 E2E。模拟权限、协议或网络通过，不等于真实浏览器、设备或服务器已验收。

### 精：让失败指向具体问题

- 用例名写清条件、动作和预期。断言返回值、状态变化、可见反馈或外部调用等可观察行为。拒绝路径还应断言没有越权写入、拨号或重试。不要只检查「未抛异常」、源码包含某个字符串或 Mock 返回了预设值。
- 只替换被测范围外的依赖，不替换本次要验证的分支。期望值来自协议、产品约定或独立样本，不调用被测实现生成预期。静态检查适合守护构建、配置等明确约束，不能替代运行时行为验证。
- 测试失败先查原因。只有约定确实变化时才更新预期或快照，并说明依据。禁止通过删断言、扩大容差、无理由跳过或增加重试掩盖缺陷。

### 简：保持独立、快速、可维护

- 每个用例可单独、乱序和重复运行。按需创建数据，结束后恢复时钟、全局对象与 Mock，释放连接、监听器和临时资源。等待可观察条件或使用可控时钟，不靠固定休眠碰运气。
- 数据集只保留能区分行为的代表样本。边界优先取临界点和相邻值；真实故障样本先脱敏、缩减并标明用途。禁止提交真实凭据、令牌、用户数据或未脱敏的生产抓包。

### 每次版本迭代必做的维护清单

每个版本（含补丁版本）在发布提交前完成一次。日常随改随测，版本复核覆盖自上次发布以来的全部变更，不只看最后一次提交。

- [ ] **盘点现有测试集**：对照版本变更、故障反馈和已退役功能，检查相关模块、跨层用例及共享数据的引用，找出重复、失效和漏测场景。
- [ ] **合并与清理**：合并等价场景，删除已无适用行为或已被完整替代的用例，清理未使用的夹具、Mock 和数据文件。删除前指出由哪条用例接替或哪项约定已退役，并核对动态加载和脚本引用。历史缺陷、安全拒绝、迁移和旧版兼容仍有独立价值时必须保留。
- [ ] **更新与补全数据集**：校正字段、协议版本、默认值、错误码和预期；把新增边界、异常及脱敏回归样本补进原数据集。去除等价数据，不用新格式覆盖仍需验证的旧格式。
- [ ] **验证与记录**：先跑受影响的测试和共享夹具的使用方，再执行 `pnpm run verify`；按影响补充互操作或真机验收。维护改动与发布版本提交分开。发布 PR 简述「复核范围｜合并或移除及覆盖去向｜更新或补全的数据｜验证结果与未验证项」。确无须调整时写明范围和依据，不为完成清单强行增删。

## 运行命令

```bash
# 运行全部 Vitest 单元与集成测试（默认跳过进程级 interop）
pnpm test

# 运行指定测试文件
pnpm test tests/ssh/auth-keyboard-interactive.test.ts

# 生成覆盖率报告（输出到 coverage/）
pnpm run test:coverage

# 监听模式
pnpm run test:watch

# 安装浏览器并运行 Chromium / 移动 WebKit E2E 与 axe 无障碍检查
pnpm exec playwright install chromium webkit
pnpm run test:e2e

# 显式运行真实 SSH 互操作（需 macOS/Linux、OpenSSH sshd/ssh-keygen 与 Go ≥1.24）
pnpm run test:interop

# 完整本地质量门禁：typecheck + test + build:frontend + test:e2e（不含进程级 interop）
pnpm run verify
```

> **测试类型检查**：`pnpm run typecheck` 的 worker 阶段依次执行 `tsc --noEmit`（`src`）、`tsc -p tests/tsconfig.worker.json`（`tests/worker|ssh|build|interop`，`workers-types` 环境）与 `tsc -p tests/tsconfig.frontend.json`（根目录 `*.test.ts` 与 `tests/e2e`，DOM 环境）。拆分为两套测试 tsconfig 是因为 `@cloudflare/workers-types` 声明的部分 DOM 接口与标准 DOM lib 存在合并冲突。

## E2E 网络隔离约定

- 所有 `tests/e2e/*.spec.ts` 必须从 `./fixtures` 导入 `test` / `expect`，不得直接导入原始 `@playwright/test`；`tests/e2e-fixtures.test.ts` 静态守护全部 spec。
- 自动 fixture 为每个浏览器 context 安装基础只读 GET Mock：`/api/config`、`/api/auth/me`（默认 401 匿名）、`/api/user/theme`、`/api/user/mobile-shortcuts` 与 `/api/version`；默认禁用 Service Worker 以免绕过路由拦截。
- 业务接口及所有写操作（POST/PUT/DELETE）必须在交互前显式 Mock 并核对方法、路径与载荷；页面级 `page.route()` 优先于 context 默认值，未处理的方法应调用 `route.fallback()`。
- 未声明的 `/api/*` 请求会被中止并记录，测试清理阶段强制失败并附脱敏路径列表 `unmocked-api-requests`（不记录查询值、正文或凭据）。手工创建的独立 context 需显式调用 `installApiMocks()`。
- Playwright 始终启动独立的 `--mode e2e --strictPort` Vite（默认 `127.0.0.1:4173`，本地可用 `CLOUDSSH_E2E_PORT` 指定端口，不自动漂移、不复用常规 dev server）。漏到开发服务器的 `/api` 请求返回带标记的 **501 JSON** 而非 SPA HTML，防止 `route.continue()` 绕过守卫。
- **PWA 回归**：`tests/worker/pwa.test.ts` 校验内联资产字节、清单/SW 作用域、旧 `/api/mobile/*` HTTP 410 与 `v5 → v6` 迁移（修改 PWA 资源后需先 `pnpm run build:frontend`）；`tests/e2e/pwa.spec.ts` 在独立回环端口启用真实 Service Worker 验证断网重试与分享片段保留。

## E2E 浏览器矩阵与 CI 档位

`playwright.config.ts` 包含两个项目：
- `chromium`（Desktop Chrome）：运行全部 `tests/e2e/*.spec.ts`。
- `webkit-mobile`（iPhone 13）：运行 9 个移动端、触控、输入法与 PWA 专测 spec（`ios-ime`、`mobile-selection`、`mobile-sftp`、`mobile-terminal`、`mobile-terminal-actions`、`mobile-user-space`、`pwa`、`terminal-focus-report`、`terminal-touch-scroll`）。

CI 策略与报告：
- `deploy.yml` 对 `test` push、目标为 `test` 的 PR 及 `test` 手动执行默认运行全量验证（含 `CloudSSH Local` Go 检查及 `node tests/local-ssh.mjs [--webkit]` 回环联调；`test` push 另上传六平台 ZIP 与构建测试版连接器预览），仅 `test` push 部署 `cloudssh-test`。`main` push 核对当前 Git tree 与最近 30 条全量成功的 `test` push 一致后不重跑浏览器测试，依次调用 `rdp-connector.yml`（`verify-connector`）、运行 `scripts/ci-release-components.mjs`（`release-components` 按内容滚动更新固定 Release `cloudssh-local` 与 `rdp-connector-v3`），再在 `deploy-production` 校验 `CLOUDSSH_LOCAL_PUBLISHED_BUILD` 一致后部署生产，最后由 `sync-released-test` 以 `--force-with-lease` 对齐 `test`。PR 与手动运行绝不注入 Cloudflare Secrets。
- **仅 `test` 分支 push** 可通过助手临时缩小当次浏览器验证范围（不读仓库变量、不具备生产放行资格）：

| 推送命令 | 浏览器验证 |
| --- | --- |
| `git push origin test` | 默认完整运行 `chromium` 与 `webkit-mobile` |
| `bash scripts/push-test.sh --e2e=chromium` | 仅运行完整 `chromium` |
| `bash scripts/push-test.sh --e2e=skip` | 跳过浏览器安装与 E2E（仍运行 typecheck、单测、构建与测试部署） |

- CI 默认 2 个 worker、最多 2 次重试、首次重试保留 trace 与失败截图；E2E 执行后（无论成败，且在注入部署密钥前）上传 `playwright-report-<run-id>-<attempt>`（含 HTML 报告与 `test-results/results.json`，保留 7 天），可用 `pnpm exec playwright show-report <解压目录>/playwright-report` 查看。排查并发问题可用 `CI=true pnpm exec playwright test --workers=1`。

## 显式互操作与专项对照测试

### RDP CredSSP 独立对照

维护者可在 macOS/Linux 的临时 Python 虚拟环境中显式启用 [`pyspnego`](https://github.com/jborean93/pyspnego/tree/v0.12.4) 作为独立 CredSSP v6 接收端（常规构建与测试不安装 Python 依赖）：

```sh
ref_dir=$(mktemp -d)
python3.11 -m venv "$ref_dir/venv"
"$ref_dir/venv/bin/python" -m pip install --only-binary=:all: 'pyspnego==0.12.4'
CLOUDSSH_TEST_CREDSSP_PYTHON="$ref_dir/venv/bin/python" pnpm exec playwright test \
  --project=chromium --grep 'independent CredSSP binding' tests/e2e/rdp-native-input.spec.ts
```

`tests/fixtures/rdp-credssp-reference.py` 仅经有界进程管道和 TLS MemoryBIO 接受固定假账号（不监听 TCP、不连接 Windows、不解密委托凭据），验证随包 FreeRDP WASM 在 TLS 1.2/1.3 双向绑定后到达 `MCS_CREATE_RESPONSE` 及错密码拒绝。

### WebRTC RDP 连接器回环互操作

```bash
pnpm run build:frontend && node scripts/test-rdp-peer.mjs # 可附加 --webkit / --native / --tunnel / --blocked-ice
```

在回环连接真实浏览器、workerd（`RdpAuthorityDO` + `UserDBDO`）与 Pion，验证专用 ZIP 注入、零 Secret 自动绑定、首次证书指纹、2 MiB 流控、续租/解绑、ICE 阻塞预登录回退及线路延迟指标。发送队列限速对照可在 `tools/rdp-peer` 下运行：

```bash
cd tools/rdp-peer
CLOUDSSH_RDP_LATENCY_TEST=1 GOWORK=off go test -mod=readonly -run '^TestLimitedDesktopInteraction$' -count=3 -v
```

### CloudSSH Local 本机回环联调

```bash
pnpm run build:frontend && node scripts/build-local.mjs --web && node tests/local-ssh.mjs --webkit
```

需 macOS/Linux、`sshd` 和 `ssh-keygen`，且回环端口 `37629` 空闲。联调脚本（配合 `tests/local-embed.mjs`、`tests/local-saved.mjs`）仅启动临时测试进程和回环 OpenSSH，验证免配对嵌入、三种认证方式保存提示、首次无弹窗 TOFU 登记与变更拦截、编辑弹窗宽窄布局、Shell 保持与 SFTP 读写；不注册登录项，也不修改系统 SSH 配置。详见 [docs/local-ssh.md](../docs/local-ssh.md)。

### 真实 SSH 互操作

`pnpm run test:interop` 在 macOS/Linux 启动仅监听 `127.0.0.1` 随机端口的本机 OpenSSH（临时配置/临时授权文件，不修改系统配置）与独立 Go SSH 网关，覆盖裸钥/主机证书、PTY/Shell、exec、SFTP、none/password/OTP 与公钥后 password 二次认证。详见 [tests/interop/README.md](./interop/README.md) 与 [docs/ssh-compatibility.md](../docs/ssh-compatibility.md)。

## 当前覆盖范围

- **SSH / SFTP 协议栈（`tests/ssh/`）**：算法协商、密码/`none`/私钥/OpenSSH 用户证书认证、Ed25519/ECDSA/RSA-SHA2 裸主机密钥与主机证书验签、AES-GCM/CTR、HMAC、Packet、KEX 与 SFTP v3 编解码。
- **Worker 与安全边界（`tests/worker/`）**：Turnstile HMAC、Origin/CSRF、端口策略、DoH DNS 防重绑定 SSRF、单管理员密码预拉伸与 GitHub 绑定、CF Access 原生准入与身份隔离、SSH 凭据库、主机密钥 `key_type` 优先与条件补写、跳板链与 `DirectTcpipStream`、Cloudflare Tunnel 16KiB 载体分帧、一次性分享与设备绑定恢复/审计清理、终端 4MiB ACK 背压、SFTP 续传/ZIP 流式打包/有界递归删除、PWA 与版本检查。
- **Agent 与外部 MCP（`tests/worker/` + `tests/agent-*.test.ts` + `tests/mcp-*.test.ts`）**：Responses API 流式续接、前缀缓存与 `mainCache` 统计、服务商预设、上下文压缩与摘要降级、危险命令 `confirmationId` 守卫、4MiB exec 捕获、短线 `agent_sync` 恢复、浏览器草稿按账号隔离、UserDBDO Alarm 记忆提炼；官方 MCP SDK Client 端到端协议、Access 机器准入、单密钥加密回读与轮换、逐服务器权限与删机级联清理、无头 SFTP `0600` 原子创建与 `exec` 失败诊断。
- **内置 Windows RDP（`tests/worker/rdp-*.test.ts` + `tests/build/rdp-*.test.ts` + `tests/e2e/rdp-*.spec.ts`）**：随包 FreeRDP 资产摘要/大小与 GPL/Apache 署名、连接器归档与安装校验、加密登录封装、设备 CRUD/票据/租约、双栈 DoH 校验、中继 RTT 与绑定回程采样、证书信任与原地换信、原生 WASM 握手/TLS 1.3 扩展与输入、虚拟通道（剪贴板/共享盘/快捷键/音频）。
- **本地设备与组件发布（`tests/local-*.test.ts` + `tests/worker/local-*.test.ts` + `tests/build/local-build-id.test.ts` + `tests/build/ci-release-components.test.ts` + `tests/e2e/local-ssh.spec.ts`）**：回环平台能力检测与桥接、浏览器 IndexedDB 独立密钥设备库与旧版迁移、离线 SSH 引擎与本地 Agent 执行通道、组件内容标识计算与官方排序、固定双 Release 校验/暂存切换/故障恢复，以及站内下载与预览链接策略。
- **前端、构建与策略（`tests/*.test.ts` + `tests/build/` + `tests/e2e/`）**：三语 i18n 词条与 `{var}` 占位符对齐、Theme V4 与编辑器预设同步、本地字体字节与构建阻断、可复现单 HTML 构建与无原生弹窗、工作流 owner 守卫、服务器到期/自动续期（`server-expiry-schema.test.ts` / `expiry-store.test.ts` / `server-expiry.spec.ts`）、多标签 AI 助手审批（`agent-tabs.spec.ts`）、服务器弹窗/分页/凭据库/片段/多标签/SFTP 选择与在线编辑/移动端选区与 IME/首屏防闪烁及 axe 无障碍检查。

## 当前限制

- 浏览器自动化覆盖 Chromium 与移动 WebKit，Firefox 尚未纳入质量门禁。
- IME、触摸手柄、软键盘、原生长按菜单与 PWA 安装启动在 Playwright 中依赖合成事件或设备模拟，不能替代真实 iOS Safari / Android Chrome 真机验收（见 [docs/mobile-ux.md](../docs/mobile-ux.md)）。
- 浏览器 E2E 使用 Mock API；真实目标兼容依赖 `test:interop`、`scripts/test-rdp-peer.mjs` 及实机验收（尚未在自动化中覆盖 Dropbear、Windows OpenSSH 及真实 Cloudflare 边缘网络链路）。
