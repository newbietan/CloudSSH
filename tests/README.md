# CloudSSH 测试套件

本目录包含 CloudSSH 的单元测试、协议集成测试、构建回归和浏览器 E2E。测试框架以 Vitest 和 Playwright 为主。

## 网页 App 回归

- `pnpm exec vitest run tests/worker/pwa.test.ts` 校验内联产物和源文件字节、图标尺寸、启动 URL、Service Worker 请求范围、旧客户端 HTTP 410 和 v5 → v6 迁移。修改 PWA 资源后先运行 `pnpm run build:frontend`。
- `pnpm exec playwright test tests/e2e/pwa.spec.ts tests/e2e/mobile-user-space.spec.ts` 覆盖安装引导、独立模式、前后台切换和身份复核。Chromium 和移动 WebKit 的离线用例用独立的回环端口提供 Worker 构建产物，断开首页连接后验证重试和分享链接恢复。仅该用例启用真实 Service Worker，复用初始化 GET 白名单和带标记的 501 兜底。系统安装和启动图标需要在真实设备验收。

## 目录结构

```text
tests/
├── build/                         # 生产构建、可复现性和原生弹窗回归
├── e2e/                           # Chromium 浏览器交互与 axe 无障碍检查
├── interop/                       # 真实 SSH 互操作（OpenSSH + 独立 Go 网关，含 Go 工作区与依赖锁）
├── ssh/                           # SSH 算法、认证、加密、KEX、Packet 与测试密钥夹具
├── worker/                        # Worker 路由、安全、DNS、UserDB、标签与 Cloudflare 隧道测试
├── agent-code-actions.test.ts # Agent 代码块语言归一化与单行 Shell 命令识别
├── agent-response-policy.test.ts # 三语安全诊断白名单与模型 Token 预算边界
├── agent-session-draft.test.ts # Agent 草稿用户命名空间、旧格式清理与退出清理
├── agent-terminal-selection.test.ts # 终端选区附件和非授权安全边界
├── api-errors.test.ts          # API 错误信息边界与状态码
├── app-bootstrap.test.ts      # 首屏配置/身份并行读取、失败关闭与共享超时清理
├── auth-challenge-dialog.test.ts # RFC 4256 认证挑战对话框交互
├── clipboard.test.ts              # Clipboard API 与旧版复制回退
├── editor-content.test.ts         # 在线编辑内容解码、BOM/换行符与嗅探
├── frontend-ux.test.ts            # 前端纯函数逻辑回归（OS 图标/列表排序过滤/字号/端口/网络质量）
├── host-display.test.ts           # IPv4/IPv6 掩码与完整地址复制
├── i18n.test.ts                   # 多语言词条和语言解析（zh-CN / zh-TW / en-US）
├── known-hosts.test.ts            # 已知主机指纹 TOFU 信任与变更流程
├── mobile-input.test.ts           # iOS IME diff 与一次性修饰键帮助函数
├── server-memory-schema.test.ts   # 统一服务器记忆（工作历程/知识实体）校验与持久化格式
├── sftp-dialogs.test.ts           # SFTP 新建/重命名/删除弹窗与名称校验
├── sftp-helpers.test.ts           # SFTP 面包屑解析、多维排序与格式化
├── sftp-panel.test.ts             # SFTP 面包屑与路径状态回归
├── sftp-selection.test.ts         # SFTP 单选、多选、连选和全选模型
├── sftp-transfer.test.ts          # SFTP 传输控制器与异步原语
├── share-session.test.ts          # 分享会话确认/领取幂等与页面状态
├── snippet-local-store.test.ts    # 匿名命令片段 localStorage 存储与限额
├── snippet-manager.test.ts        # 命令片段搜索过滤与一键复制交互
├── snippet-schema.test.ts         # 片段名称/命令/数量校验与规范化
├── snippet-variables.test.ts      # 命令片段 {{var}} 参数占位符提取与替换
├── terminal-shortcuts.test.ts     # 终端快捷键（Cmd+F 搜索、Cmd+K 清屏）
├── terminal-size.test.ts          # 终端尺寸归一化与范围越界校验
├── terminal-status.test.ts        # SSH 状态事件翻译
├── terminal-text.test.ts          # 终端文本处理
├── version-notice.test.ts         # 版本语义比较、缓存有效期与损坏数据降级
├── theme.test.ts                  # 内置/自定义主题
└── README.md
```

`tests/ssh/fixtures/` 中的私钥只用于公开的协议测试，不得用于生产服务器或真实账号。RDP 的 `tests/fixtures/rdp-nla-server-nego.hex` 是[固定 FreeRDP 版本的公开 `TEST_NTLM_CHALLENGE`](https://github.com/FreeRDP/FreeRDP/blob/65bcca1913a28cbdd7eb913599f692bd2b707991/winpr/libwinpr/sspi/test/TestSspiNTLM.c) 封装的测试消息，不是 Windows 抓包。`rdp-native-input.spec.ts` 的默认测试仅在内存 TLS 对端使用它与合成登录，固定公开挑战的绑定请求只计字节数（旧产物 497、修正后 489），不解析认证令牌。字节数不能替代独立认证验证。

### RDP CredSSP 独立对照

维护者可在 macOS/Linux 的单独 Python 虚拟环境中，显式启用 [`pyspnego`](https://github.com/jborean93/pyspnego/tree/v0.12.4) 作为独立 CredSSP v6 接收端。默认构建、部署、测试不装 Python 包。已安装 Chromium 的项目中运行：

```sh
ref_dir=$(mktemp -d)
python3.11 -m venv "$ref_dir/venv"
"$ref_dir/venv/bin/python" -m pip install --only-binary=:all: 'pyspnego==0.12.4'
CLOUDSSH_TEST_CREDSSP_PYTHON="$ref_dir/venv/bin/python" pnpm exec playwright test \
  --project=chromium --grep 'independent CredSSP binding' tests/e2e/rdp-native-input.spec.ts
```

`tests/fixtures/rdp-credssp-reference.py` 只经有界进程管道和 TLS MemoryBIO 接受固定假账号；RDP 不监听 TCP，不连接 Windows，不收集令牌或回显异常。测试仍用随包 WASM 和已保存的测试证书指纹。TLS 1.2/1.3 由测试接收端选择，互验后客户端须到达 `MCS_CREATE_RESPONSE`；另测错密码被拒绝。参考端在给出绑定回复／拒绝后即退出，不读取或解密随后的委托凭据。这里不验证 Windows 会话/桌面或真实中继，结束后可删除上述临时环境。
Go 工作区（`go.work` / `go.work.sum`）与网关模块统一位于 `tests/interop/`，用途与运行方式见 [互操作测试说明](./interop/README.md)。

## 运行命令

```bash
# 运行全部 Vitest 单元与集成测试
pnpm test

# 运行指定测试文件
pnpm test tests/ssh/auth.test.ts

# 生成覆盖率报告（输出到 coverage/）
pnpm run test:coverage

# 监听模式
pnpm test --watch

# 安装并运行 Chromium / WebKit E2E 与 axe 无障碍检查
pnpm exec playwright install chromium webkit
pnpm run test:e2e

# 显式运行真实 SSH 互操作（需 macOS/Linux、OpenSSH 和 Go ≥1.24）
pnpm run test:interop

# 类型检查、测试、可复现构建和 E2E 完整门禁（不启用进程级互操作测试）
pnpm run verify
```

> **测试类型检查**：`pnpm run typecheck` 的 worker 阶段会依次执行
> `tsc --noEmit`（src）、`tsc -p tests/tsconfig.worker.json`（tests/worker|ssh|build|interop，
> workers-types 环境）与 `tsc -p tests/tsconfig.frontend.json`（tests 根目录 *.test.ts + e2e，
> DOM 环境）。两个测试配置分开的原因：`@cloudflare/workers-types` 声明的基础 DOM 接口
> （如 Element.append）与 DOM lib 合并冲突，不能在同一项目里同时加载。

## E2E 网络隔离约定

- 所有 `tests/e2e/*.spec.ts` 必须从 `./fixtures` 导入 `test` / `expect`，不得直接使用原始 Playwright `test`。`tests/e2e-fixtures.test.ts` 会扫描新旧 spec，防止漏接自动守卫。
- 自动 fixture 在每个浏览器 context 上安装基础 GET Mock：`/api/config`、`/api/auth/me`（默认匿名）、`/api/user/theme`（空主题库）、`/api/user/mobile-shortcuts` 和 `/api/version`（无更新）。不再依赖手动调用 helper；popup/同 context 新页面同样受保护，默认禁用 Service Worker 以免绕过路由。
- 业务接口与所有 PUT/POST/DELETE 必须在触发交互前显式 Mock，并核对请求方法、路径/参数、载荷和结果。页面级 `page.route()` 优先于 context 默认值；不处理的方法应 `route.fallback()`，不能统一返回成功。
- 未声明的 API 会被中止并记录。即使应用 `catch` 后继续运行，fixture 清理阶段仍令测试失败，报告中附 `unmocked-api-requests`，只记录方法和路径，不记录查询值/正文/凭据。手工创建独立 context 时应调用 `installApiMocks()` 并在关闭后检查其守卫。
- Playwright 始终启动全新 `--mode e2e --strictPort` Vite，不复用普通开发服务器；默认 4173 被占用时明确失败，不自动换端口。可显式设置 `CLOUDSSH_E2E_PORT=44173 pnpm run test:e2e` 选择同一回环测试源（仅本地测试，不是部署变量）。E2E 不运行 8787 后端；漏到服务器的 `/api` 请求返回带标记的 **501 JSON**，而不是 SPA 的 **200 HTML**，页面 `route.continue()` 的绕过也会被守卫识别。普通开发仍保留 Worker 代理。
- E2E 验证不能只查控制台是否有 `ECONNREFUSED`：须确认测试退出码、守卫检查和完整 stdout/stderr。常规耗时比较须保持机器、浏览器项目、worker 数和重试设置一致；评估并发变更时仅改变 worker 数，并分别保留报告。

## 首屏加载与强制登录回归

- `app-bootstrap.test.ts` 验证配置和身份请求并行、仅 401 代表未登录、无效配置/身份拒绝、失败取消另一请求、10s 请求/正文超时，以及重试重新读取而非沿用旧策略。
- `e2e/app-bootstrap.spec.ts` 在 Chromium 和 WebKit 移动端覆盖脚本尚未加载的初始 HTML、两个接口的不同完成顺序与刷新；通过 MutationObserver 确认强制登录期间从未创建匿名连接表单，而非仅验证最终截图。
- 浏览器测试还覆盖已登录页面、HTTP/网络/JSON 失败、超时与迟到响应、单次重试、三语/主题/减少动态、分享认领绕过加载和配置失败时仍可使用的密码设置路由。使用受控 Promise 和浏览器时钟，不以机器相关毫秒数作为闪烁门禁。

## E2E CI 并发与报告

- `deploy.yml` 的 `test` push、目标为 `test` 的 PR 及 `test` 手动执行默认完整验证；只有 push 部署测试环境。`main` PR / push / 手动执行先核对当前 Git tree（PR 的待合并树）与本仓库最近 30 条成功 `test` push；仅在同一尝试的全量验证和测试部署成功时放行，成功 Summary 链接相应的运行尝试。同仓库 `test → main` PR 还可等待同一头提交的有效 `test` push（待合并树须一致；含排队最多 60 分钟，未找到运行只等 90 秒）；失败或缩减档位不会放行。`main` push 和手动核验不等待运行结束。已成功运行的步骤详情若暂未同步，只按 2/4/8/12 秒退避重读同一运行尝试；明确失败或跳过不重读，证据最终不齐不放行。只有通过核验的 `main` push 会构建及部署生产，不安装浏览器、不重跑测试。PR 和手动验证不注入 Cloudflare Secrets，不使用 `pull_request_target`。
- `main` push 的生产部署成功后，独立的 `Align test with deployed main` 在最多 3 分钟内核对已合并的同仓库发布 PR、证明的 test SHA、两份 Git tree 与远端分支，仅用原生 `GITHUB_TOKEN` 和绑定原 SHA 的租约对齐 `test`。已对齐则不写；若有新开发提交、分支删除或无法确认来源，不会无条件强推。同步不是测试或生产部署凭据，也不会触发新的 GitHub Actions push 工作流。`ci-sync-released-test.test.ts` 用本地裸仓库和浅克隆覆盖 Squash、重跑与读写间的抢先提交/删除，`workflow-policy.test.ts` 守护 job 权限和触发范围。
- **仅 `test` 分支的 push** 可在推送命令附带浏览器档位，不需要配置仓库变量。先提交改动，从运行 Summary 确认实际档位：

  | 推送命令 | 浏览器验证 |
  | --- | --- |
  | `git push origin test` | 默认完整运行 Chromium 和移动 WebKit。 |
  | `bash scripts/push-test.sh --e2e=chromium` | 只跑完整 Chromium 项目。 |
  | `bash scripts/push-test.sh --e2e=skip` | 跳过浏览器安装、E2E 和报告。 |

  脚本仅在干净且有待推送文件变更的 `test` 分支附加一条空提交，不改写实际提交、不强推。CI 只识别推送顶端严格匹配且不修改文件的标记；后续普通提交恢复全量，同一次 CI 的重跑保留原档位。类型检查、全量单测、前端构建和测试部署均不跳过，但缩减档位不具备生产放行资格；SSH 互操作仍按变更触发。文档专用推送仍按原 paths-ignore 跳过部署，文档改动可随下一次正常候选一起完成验证。若发布门禁找不到记录，重跑同一内容原本全量的 `test` push，或按普通 push 验证新的发布候选；重跑缩减版不会变成全量。旧 `CLOUDSSH_TEST_E2E` 已不读取。
- RDP 普通构建复用随代码提交的 FreeRDP JS/WASM/许可证；`rdp-assets.test.ts` 验证摘要和大小，`rdp-store.test.ts` 检查账户、票据与租约，`rdp-devices.spec.ts` 检查用户空间 CRUD。双线路、Access 与弱网真机验收见 [RDP 说明](../docs/rdp.md)。
- 快速检查先于浏览器安装。Worker CI 仅取消同 PR 的过期验证，不中断部署；`test` 验证/部署、发布 PR 核验、`main` push 或手动核验、生产构建/部署的 job 上限分别为 30/65/5/10 分钟。互操作 CI 允许取消旧运行，Pages 发布串行执行。
- CI 默认使用 **2 个 worker**，本地默认并发仍由 Playwright 决定。所选浏览器项目保留全部用例、最多 2 次重试、首次重试 trace 和失败截图，不启用全程 trace 或录像。
- CI 生成 `playwright-report/index.html` 与 `test-results/results.json`。`deploy.yml` 在 E2E 实际执行成功或失败后、部署密钥注入前，将 `playwright-report/` 与 `test-results/` 一并上传，保留 **7 天**；取消或 E2E 未执行时不上传。报告名包含 run ID 与运行尝试编号，避免重跑时覆盖或 PR ref 的斜杠导致非法名称；启动失败且尚无文件时只警告，但原测试失败仍阻止部署。
- 在 Actions 对应运行的 **Artifacts** 中下载 `playwright-report-<run-id>-<attempt>`。解压后运行 `pnpm exec playwright show-report <解压目录>/playwright-report` 查看每条用例、耗时、重试和附件；JSON 中的 `stats` / `suites` 可用于汇总与分文件分析。报告包含测试页面及模拟数据，请勿在 E2E 中使用真实凭据。
- E2E 不设置 `continue-on-error`；上传报告成功不代表测试成功。任一门禁失败仍阻断对应部署。`test` 沿用验证任务内构建的产物；`main` 核验后从同一 Git tree 重新构建，两者均不在注入部署 Secrets 后构建。

```bash
# 单 worker 对照 / 排查并发问题（也可将 CI 配置回退为 1）
CI=true pnpm exec playwright test --workers=1

# 两 worker 验证；每次运行会重建报告，比较前请先另存上一份
CI=true pnpm exec playwright test --workers=2
```

基线参考：v2.10.3 的 457 项浏览器用例（456 通过、1 跳过），单 worker 的 [main CI](https://github.com/newbietan/CloudSSH/actions/runs/42570709206) 为 17 分 06 秒，[test CI](https://github.com/newbietan/CloudSSH/actions/runs/42570913350) 为 16 分 46 秒；这不是其他机器的固定时长。两 worker 应在同类 runner、相同浏览器版本与用例范围下观察多轮耗时、重试/偶发失败及 OOM。收益不足或出现新增竞态时回退单 worker，保留报告能力；不要降低完整门禁的覆盖或把失败当作跳过。

## 个人 MCP 接入回归

- `tests/worker/mcp.test.ts`：真实官方 MCP Client 初始化/列工具/调用、唯一配置的AES-GCM回读、幂等并发生成、永久稳定令牌、旧摘要迁移、逐服务器授权/清空权限、认证模式与请求/活动预算。通过真实 Worker 入口验证 Access 机器准入：用户资料缺失/异常/悬挂不阻断 MCP，也不触发身份查询；错误 Token、无原生上下文、伪造头和非法 aud 仍拒绝。
- `tests/worker/cf-access.test.ts`：区分原生准入与浏览器身份，只有精确 `/mcp` 跳过资料读取；配置管理/凭据导出/CA 签发仍要求有效邮箱，缺失/异常不回退 GitHub，请求克隆/重新初始化不继承旧准入。
- `tests/worker/mcp-auth-diagnostics.test.ts`：固定认证拒绝原因码、DEBUG 默认关闭、每 isolate 每60秒20条日志上限及时间回退，不记录凭据/身份/上游正文，429预算响应不误报为凭据失效。
- `mcp-execution.test.ts`：严格验签与无头连接、配置变化重建、短连接复用、并发拒绝、取消、撤销复查、隧道重定向/解析地址防护和 Alarm 清理。
- `mcp-context.test.ts` / `mcp-ssh-channels.test.ts`：标签页显式共享的所有者/路由/服务器隔离、到期/断线失效、不刷新空闲，以及独立 subsystem 与 exec 超时清理。
- `mcp-sftp.test.ts`：UTF-8 字节边界、二进制拒绝、目录预算、临时文件创建时显式 0600、哈希冲突与原子替换；真实 Streams 模拟 INIT 写入失败，检查版本等待无未处理拒绝、流锁和计时器清理。`ssh/sftp-protocol.test.ts` 验证 OPEN 权限属性的报文字节与省略权限时的兼容性。
- `tests/e2e/mcp.spec.ts` / `mcp-access.spec.ts`：Chromium / WebKit 移动端三语界面、唯一配置生成/重复复制/保存逐服务器权限、显式共享/停止、匿名隐藏和axe；Access精简引导与加密保存后的显式回读、明文不进浏览器存储、关闭/模式切换清理，四主题共享Agent/MCP组件的标题/输入/页脚尺寸与材料一致性、无改动/恢复/保存/复制/失败的按钮状态及默认折叠日志；三语与 320/375/380/381/390/520px 下的 Agent 返回按钮检查单行文字/极窄屏箭头、完整无障碍名称、触摸目标、标题栏不溢出及原关闭行为。
- `mcp-config-draft.test.ts`：授权集合顺序不构成修改，逐服务器变化/撤销授权/恢复原值比较，不改变原始基线。
- `tests/worker/mcp-management.test.ts`：元数据与显式POST导出分离、权限更新失效旧连接池、无DELETE/旧令牌接口、所有者鉴权。
- `mcp-client-config.test.ts`：普通模式只生成 Bearer，Access 添加独立的两个请求头，凭据格式/大小边界和固定 SVG 几何；`agent-responses.spec.ts` 覆盖助手 SVG 与完成/取消/恢复状态切换。
- 显式 `CLOUDSSH_SSHD_INTEROP=1 pnpm exec vitest run tests/interop/sshd.test.ts` 还验证真实 OpenSSH 上的无 Shell exec、独立 SFTP 创建/读取/原子替换；不改系统 SSH 配置。

详见 [MCP 接入和限制](../docs/mcp.md)。协议测试不等同于所有 Claude Code/Cursor 版本的实机验证；Access 边缘准入与实际 Cloudflare 部署需单独验证。

## 当前覆盖范围

### SSH 协议

- 算法协商列表与兼容性
- 密码认证
- Ed25519、ECDSA P-256/P-384/P-521、RSA-SHA2 私钥认证
- OpenSSH 私钥解析、DER/SSH 签名转换
- AES-GCM/CTR、HMAC、Packet、KEX 辅助和二进制工具

### Worker 与安全边界

- Turnstile 验证 token 的结构、过期时间和 HMAC
- Origin 检查、端口范围、连接令牌和错误信息边界
- IPv4/IPv6 保留地址、DoH 解析与 DNS rebinding 防护
- Agent 危险命令拦截、确认规则和 SSRF URL 校验
- 主机密钥信任：首见指纹确认、更换指纹阻断与路由作用域隔离
- `ssh/host-key.test.ts`：Ed25519/RSA-SHA2/ECDSA 主机证书（含真实 ssh-keygen 公共夹具）、Ed25519/RSA-SHA2/ECDSA CA 签名、裸主机密钥签名、算法绑定、证书续签稳定指纹、生命周期及有界畸形报文；证书 CA 签名完整性不等于信任该 CA。
- `worker/host-certificate-session.test.ts`：证书 KEX → NEWKEYS → none 认证、完整证书交换哈希、错误签名失败关闭、首见/已知/变更指纹、分享禁止替换、重协商续签/换钥及异步关闭边界；`e2e/none-auth.spec.ts` 验证算法/主机密钥错误不触发自动重连。
- #234：`worker/host-certificate-session.test.ts` 覆盖原 RSA 与新增 Ed25519 共存、rekey 与真实换钥；`worker/known-hosts.test.ts` 覆盖 SQLite 旧记录迁移、条件补写与逐跳票据；`e2e/connection-recovery.spec.ts` 验证用户主动重试前后均不覆盖原指纹。
- `worker/password-factor.test.ts`：公钥后 password 的 partial_success、空响应、挑战/会话绑定、超时/取消/关闭清理和分享/中间跳板门控。
- `private-key-unlock.test.ts` 与 `e2e/private-key-import.spec.ts`：真实 ssh-keygen/openssl 加密私钥解锁、签名、错误口令及 KDF/DER 预算；匿名不持久化、保存需独立同意、关闭编辑器后的迟到解锁结果不提交。公共加密夹具口令为 `cloudssh-fixture-passphrase`，不能用于真实账户。
- 键盘交互认证、OS 检测、跳板链、SFTP 上传冲突、分享会话策略
- UserDB 服务器标签/片段迁移、规范化、序列化、更新与隔离
- AI 模型代理安全：同 Base URL 强绑定免密拉取、跨地址凭据外带拦截（Credential Exfiltration）、CSRF Origin 防护与敏感 Token 脱敏
- Responses Agent：HTTP/SSE 跨 chunk 与 CRLF、`store:false`、原生输出项与 reasoning 续接、call_id 配对、参数校验，以及停止/替换/重置/历史编辑。
- `worker/agent/context.test.ts` / `worker/agent-checkpoint-recovery.test.ts`：早期对话摘要、近期完整工具交互、摘要失败续接、预算不足保留原历史及长任务继续执行。没有独立执行账本或证据包测试。
- `worker/agent/memory.test.ts` / `worker/agent-core-response.test.ts`：可读自然语言工作历程、普通会话提交、完整长密钥保存，以及后续部署请求直接收到保存的原值。
- `worker/agent/memory-provider.test.ts`：读取记忆、单一路径提交会话及基本存储错误/超时处理。
- `worker/server-memory-store.test.ts`：使用 Node 内置 `node:sqlite` 验证完整凭据的加密读写、日志合并、版本冲突、事务回滚和任务清理，不新增生产依赖。
- `worker/agent/memory-alarm.test.ts`：真实 UserDBDO + SQLite，覆盖手动记忆 CRUD 与归属检查、服务器删除清理，以及无浏览器/SSH 时重建恢复、读取当前 AI 配置、最多三次后台重试、耗尽删除和重复 Alarm 不追加重复日志。替代原先重复模拟 SQL 行为的记忆路由夹具。
- `worker/agent/responses-compat.test.ts` / `worker/agent/ai-config-budgets.test.ts`：标准续接、可选参数兼容、基本 HTTP 重试、配置与预算；`e2e/agent-responses.spec.ts` 保留简短错误、上下文提示、记忆面板与预算设置交互。协议测试使用模拟数据，不代替真实服务商实测。

### 前端与构建

- 服务器搜索、标签筛选、配置一键克隆（Duplicate Server）和响应式分页（桌面 6 / 平板 6 / 移动 3）
- 终端多标签：双击内联重命名（空值还原）、右键上下文菜单（重命名/克隆会话/关闭其他/关闭）与 document click 防泄漏
- 终端快捷键适配：macOS `Cmd+F` 搜索、`Cmd+K` / `Ctrl+Shift+K` 清屏且不干扰 Shell 原生 `Ctrl+K`
- 命令片段库：实时模糊搜索、一键复制到剪贴板与 `{{var}}` 动态参数占位符弹窗录入
- SFTP 生产力：路径面包屑分级导航、表头多维排序（文件名/大小/时间）、新建 0 字节文件与 CodeMirror 在线编辑联动
- SFTP 单选、Cmd/Ctrl 多选、Shift 连选和全选
- Agent 终端选区附件、问题组合、快捷诊断 Prompt 气泡（Chips）和非授权安全边界
- 终端选区自动复制、指针取消和旧版复制回退
- i18n、Theme V4 主题（Liquid Glass 液态玻璃外观预设、背景/效果/版式、对比度与 schema）、终端状态/文本、已知主机与片段本地存储
- 终端与用户空间液态分段切换器（Liquid Segmented Controls）：双边异步物理弹簧引擎、液态透镜滑块拉伸与泊位、桌面专属分段条与移动端菜单平行入口互斥联动
- AI 配置与模型选择：自定义 Combobox 下拉组件（全量展开、即时过滤、一键清空、多主题自适应）、免密拉取联动与敏感凭证即时清理
- 构建可复现性、xterm 生产构建兼容和原生弹窗禁用
- `workflow-policy.test.ts`：源码级检查所有非同步工作流的每个 job 均有维护者仓库 owner 限制（在分配 runner 前跳过 Fork CI），并保留 Fork 的免变量手动同步与显式开启的定时同步

### WebRTC RDP 连接器（显式运行）

`pnpm run build:frontend && node scripts/test-rdp-peer.mjs`（可加 `--webkit` / `--native` / `--tunnel` / `--blocked-ice`）在回环连接真实浏览器、workerd 签名 DO/UserDBDO 和 Pion。覆盖专用 ZIP 可解压且 EXE 不变、零 Secret 自动绑定、第一次证书指纹、2 MiB 流控、换浏览器/进程重启、续租/编辑撤销、凭据响应没有明文和故障回退换密钥只启动一次客户端，以及所选线路延迟标签。实测浏览器 ICE，另给一个通道 pong 加 750ms 以验证峰值仍可查但不冒充线路 RTT；不推断公网提速。`rdp-peer-latency.test.ts` 验证已选 pair、STUN 新鲜度与迟到统计，`rdp-devices.spec.ts` 验证单行工具栏与无重排详情；`--tunnel` 验证 RTC 初始化不支持时使用已保存的隧道中继（默认公网 TCP；均不对外拨号）。`--blocked-ice` 保留真实 SDP 信令，将候选指向不响应的回环 UDP，覆盖 ICE `checking` 直到应用截止和一次性回退；`--native` 检查随包 FreeRDP 首个协商包。TCP 对端不是真实 Windows；独立 Windows CI 另跑 DPAPI/ACL 与 LocalService SCM 测试。依赖和真机步骤见 [连接器说明](../docs/rdp-peer.md)。

发送队列对照（不需真实 Windows，不改本机网络规则）：

```bash
cd tools/rdp-peer
CLOUDSSH_RDP_LATENCY_TEST=1 GOWORK=off go test -mod=readonly -run '^TestLimitedDesktopInteraction$' -count=3 -v
```

Pion 走本机限速 UDP，测试 4 Mbit/s / 70 ms 和 40 Mbit/s / 28 ms 两组配置。在 2 MiB 连续输出期间插入模拟按键，验证字节完整、顺序不变，比较回显耗时、按键到达连接器时的 SCTP 待发送与未确认字节，以及传输总耗时。旧策略保留整窗，新策略限制读入队列；不以真实 Windows、画面绘制或任意公网承诺解读这些数字。默认 Go/CI 运行软上限的确定性用例，耗时对照显式开启。

### 真实 SSH 互操作（显式运行）

`pnpm run test:interop` 在 macOS/Linux 上启动 loopback-only OpenSSH 和独立 Go SSH 网关，
需要本机 `sshd`/`ssh-keygen` 和 Go ≥1.24；不会修改系统 SSH 配置、用户密码或授权文件。
OpenSSH 覆盖七种裸钥/证书协商、PTY/Shell、exec 与 SFTP；Go 网关覆盖 none/password/OTP/
公钥后 password 及错误响应。默认 `pnpm test` 跳过这些进程级用例，独立运行失败必须按失败处理。
`ssh-interop.yml` 仅在仓库所有者为 `newbietan` 时提供 Ubuntu/macOS CI，其他所有者的 Fork 跳过；本地验证不代表已在远端运行通过。
详细边界见 [SSH 兼容说明](../docs/ssh-compatibility.md)。

### 浏览器 E2E

- API 隔离守卫（`api-isolation.spec.ts`，Chromium + WebKit）：保留一次真实应用启动；其余请求探针用同源空白文档，不重载应用，也不替换 API 守卫或 Vite 501 兜底。覆盖基础 JSON Mock、同 context 多页面、用例覆盖、未知 API/未声明写操作失败、查询值脱敏、`route.continue()` 绕过。
- 版本提示布局（`version-notice.spec.ts`）：每种语言独立启动，在无更新/有更新两种状态下逐一测量 320/390/614px。无数据、相同版本、旧版本的页面断言复用这些启动；预发布和畸形元数据仍独立验证。匿名表单五位端口同理，在同一页面切换并测量四种主题，不裁掉组合。
- 主题云端同步（`theme-sync.spec.ts` / `theme-styles.spec.ts`）：GET 多主题库与 activeId 恢复、PUT 载荷和云端状态、带 id 的 DELETE 与本地回退；GET 503/网络错误保留本地选择、PUT/DELETE 失败返回 false，不将本地成功等同于云端成功。
- 主题背景合成（`theme-background.spec.ts`，Chromium + WebKit 移动端）：保留 Liquid Glass 原有玻璃材质、光晕与 35s 往返轨迹；关键帧仅含 `transform`，六个时刻与旧背景逐帧截图对照（允许轻微栅格采样误差）；覆盖高 DPR 末端、滚动/缩放、主题切换、自定义遮罩/噪点、系统减少动态与 `motion=none`。此处断言渲染/视觉契约，不以易受机器负载影响的 GPU 百分比作为 CI 门禁。
- 本地字体（`local-fonts.spec.ts`，Chromium + WebKit 移动端）：开发页、实际 Worker 内联 HTML 与 Pages 编辑器相对路径，全部图标连字、字重与 FILL 图形变化、无 Google Fonts 请求、Worker 无独立字体请求。`build/font-assets.test.ts` 验证缺失/外链/独立字体产物会阻断构建，生产构建测试保护定向强制内联策略。
- 匿名连接表单 axe 检查
- 服务器弹窗的基本对话框语义、初始焦点和 Escape 关闭
- 共用弹窗（`modal-themes.spec.ts`，Chromium + WebKit）：实际打开服务器、AI 设置、MCP 和 Windows 安装窗，逐主题比较面板材质、边框圆角、标题和遮罩，并附赛博朋克截图。`rdp-devices.spec.ts` 验证安装须知默认折叠、测试包警示、等待与上线状态、取消及确认解绑。
- 服务器表单布局（`server-modal-layout.spec.ts`，Chromium + WebKit）：四个内置主题 × 三种语言的桌面双栏与常见高度免滚动；密码/私钥/none/Cloudflare CA、隧道与展开 Service Token、320/390/768px 窄屏、短窗口固定操作栏与重开滚动复位、自定义最大字号回退；端口为五位数字时预留原生数字控件空间，新增/编辑仍以数字保存且保留 1–65535/整数/必填校验；匿名连接页共用端口布局。
- 服务器标签筛选、分页与配置快速克隆
- 多标签操作：双击内联重命名、空值与失焦恢复、右键菜单项与外部点击关闭
- Agent 终端选区附件与快捷诊断 Prompt 气泡点击填入
- Responses 前端任务生命周期：正文结束继续运行、run_end 才结束、requestId 隔离过期帧、中文/繁中/英文错误与留存提示
- Agent 短线恢复（`agent-recovery.spec.ts`，Chromium + WebKit；`worker/agent-session-sync.test.ts`）：真实 WebSocket close → session_resumed → 状态同步保留原面板；离线期间任务完成且工具只执行一次；重复恢复的文本去重、旧同步响应隔离、待确认操作人工恢复、暂停 Auto 倒计时、状态未知时仍能停止、换号销毁旧面板及全新 Shell 不接管原任务。
- Agent 草稿账号隔离（`agent-session-draft.test.ts` / `e2e/agent-responses.spec.ts`）：稳定 GitHub ID + 服务器 ID 命名空间、本地管理员、缺失身份禁用、同浏览器换号同局部 ID 不串号、原账号恢复、过期/归属不匹配拒绝、旧无用户草稿删除，以及真实前端退出链路清理与迟到消息不重建。
- 终端选区复制与焦点恢复
- 认证挑战对话框、移动端后台连接恢复与分享会话领取
- IME 回归（`ios-ime.spec.ts` / `agent-responses.spec.ts`，Chromium + WebKit）：终端通过真实 xterm `onData` → Shell 就绪门控 → trzsz → 模拟 socket 验证拼音不泄漏、最终中文只发送一次、确认 Enter 不执行及下一次 Enter 立即可用；覆盖提交后紧接标点、Agent 主输入框/内联编辑的 composition/isComposing/229 保护、Shift+Enter、失焦恢复及文本对话框
- SFTP 覆盖确认、路径面包屑、表头排序、新建文件、主题样式与 UI 回归
- SFTP 列表选择（`sftp-list-selection.spec.ts`，Chromium + WebKit）：嵌套点击、Ctrl/Cmd、Shift、右键多选保持、排序/刷新后双击目标与高亮、全选/Escape、空目录与销毁重建；2000 项目录检查固定父容器监听与差量 ARIA 写入，附带非门禁计时证据。
- 终端抽屉分段切换器（`terminal-drawer.spec.ts`，Chromium + WebKit）：桌面端胶囊轮廓与可辨识边缘、双边异步物理弹簧滑块位移、PC 隐藏移动端更多操作按钮、三大抽屉宽度统一、匿名隐藏 Agent 与登录同步解锁；四主题下 Agent 内嵌 SVG 与标签中心对齐、无溢出，并保持悬停缩放。
- 移动端终端交互与用户空间：紧凑顶栏与菜单入口、视口与软键盘动态适配、单指滑动历史、字号响应式断点、移动端抽屉平行入口与 AI 设置弹窗无横向溢出；`mobile-terminal`、`mobile-user-space`、`terminal-clipboard` 同时纳入 WebKit，桌面右键场景显式使用非触摸上下文，文本缩放属性仅在引擎支持时断言。
- `terminal-remote-copy` 在 Chromium / 移动 WebKit 以 WebSocket 输出验证 OSC 52 分帧、第一次直接写入、权限拒绝后重试、无本地操作的输出与切标签/断线隔离；同样覆盖 SGR 鼠标释放、键盘焦点恢复和四个内置主题的重试按钮对比度。模拟剪贴板权限不替代真机验收。
- 视口与认证聚焦时序（`mobile-terminal.spec.ts` / `auth-challenge.spec.ts`）：视口测试使用受控时钟和页面已有的单一控制器/真实标签，逐帧发送键盘动画尺寸，不用固定真实等待推断初始化完成。`browser-timing.ts` 可暂缓 rAF 而继续推进计时器，覆盖旧 fit 立即取消、首帧前键盘变化、旋转基线重置和迟到聚焦不抢验证码/取消按钮；保留双引擎用例与原 CI 重试/失败门禁。
- 移动端精细操作（`mobile-selection.spec.ts`、`mobile-sftp.spec.ts`、`mobile-terminal-actions.spec.ts`，Chromium + WebKit）：首列/宽字符选区、端点偏移与命中、跨屏本地滚动及取消、字号本机偏好/行数与列数变化；SFTP显式打开/非连续多选/批量删除、传输离开取消与过期批准；工具栏在四主题、三语和320/390px下比较滚动按钮隐藏前后的左侧截图，覆盖普通/多选状态不透字；每个主题×宽度×语言组合独立运行，保留30s单例预算、真实触摸与逐像素断言，避免Linux WebKit较慢的渲染等待在单例中累计三套场景，工具栏截图附件直接使用已核对的视口矩形而不重复滚动/稳定性等待；移动标签菜单与克隆独立令牌；手动粘贴的长度限制、换行/bracketed paste/trzsz、Shell-ready、切标签和旧socket隔离。`terminal-font-preference.test.ts` 覆盖纯策略、存储异常与范围限制。原生菜单/手柄触感与真实软键盘仍需真机验收，见 [移动端交互说明](../docs/mobile-ux.md)。
- 移动阅读空间与材质（`mobile-glass.spec.ts`、`mcp.spec.ts`、`agent-responses.spec.ts`，Chromium + WebKit）：手机/平板隐藏四个普通建议但保留任务恢复、桌面建议可用；三语短屏更多菜单MCP紧邻Agent，主题/字号与其他行不压缩重叠，入口仍可打开。玻璃主题覆盖16类表面的320/390/900px与桌面往返、其他主题隔离，以及用户菜单、服务器表单、终端菜单、MCP、确认、SFTP、Agent真实截图；终端菜单正文区在隐藏底层终端前后须逐像素一致（不比较圆角/装饰边缘）。
- tmux 触摸滚轮（`terminal-touch-scroll.spec.ts`，Chromium + WebKit）：VT200/drag/any 与 SGR/旧式二进制/像素编码、双向滚动、原始面板坐标、Ctrl 状态保留、Shell/连接门控、选区优先、取消/模式切换/断连清理与报文数量上限
- 终端焦点报告（`terminal-focus-report.spec.ts`，Chromium + WebKit）：真实 Ctrl/Alt 按钮与焦点切换、DECSET 1004、Ctrl+B/方向键、bracketed paste、Shell/连接门控及 iOS IME 回退/去重
- UI 与样式回归：Liquid Glass 下 AI 模型下拉面板与设置面板滚动能力（overflow 简写防回归）、窄视口弹窗横向溢出消除、主题化滚动条兜底与 .no-scrollbar 样式
- AI 模型下拉选择（Combobox 展开、选项切换、清空、免密拉取与浅色/暗色主题自适应切换）

### SFTP 列表有限优化的测量

运行 `CI=true pnpm exec playwright test sftp-list-selection.spec.ts --workers=1`，在报告附件 `sftp-list-work` 查看工作量和计时。计时前还原计数插桩；只断言工作量，不用毫秒阈值阻断 CI。

以 `7296477` 为基线，本次 Apple M2 的 2000 项目录对照：

| 项目 | 优化前 | 优化后 |
| --- | --- | --- |
| 目录事件监听 | 每次渲染注册 6000 个 | 每面板固定 3 个，刷新不再注册 |
| 首次单选 / 换选 / 重复点击的 ARIA 写入 | 2000 / 2000 / 2000 | 1 / 2 / 0 |
| Chromium 同步渲染中位数 / 点击均值 | 14.9ms / 0.70ms | 13.1ms / 0.039ms |
| WebKit 移动项目同步渲染中位数 / 点击均值 | 33ms / 0.52ms | 30ms / 0.06ms |

这些是一次本机同步 JS 调用对照，不代表完整帧耗时、端到端延迟或其他设备的固定收益。列表仍完整渲染，未引入虚拟列表，未改变排序、选择算法、样式或上传/下载协议。

## 当前限制

- Playwright 的完整界面与无障碍回归主要运行 Chromium；API 隔离守卫、认证挑战、iOS 输入法、Agent Responses 交互、移动端后台连接恢复、SFTP 面板操作、终端触摸滚轮和焦点报告另在 WebKit 设备项目中执行。Firefox 尚未纳入当前质量门禁。
- IME 测试通过合成 composition/键盘事件验证已知时序，WebKit 设备模拟不等于 iOS/macOS 原生拼音输入法实测；发布前仍需苹果设备人工验证选词、回车、空格与连续标点。
- 浏览器 E2E 仍以 mock API 验证前端行为；真实 OpenSSH/SFTP 和 Go 网关由显式 `test:interop` 单独覆盖。尚未实测 Dropbear、Windows OpenSSH 和 Cloudflare 真机链路。
- SSHSessionDO、SSH 会话状态机、SFTP 数据流和 AgentCore 等运行态模块的覆盖率仍偏低。
- 新增协议状态、WebSocket 消息或安全边界时，应优先补充运行时错误、取消、超时和畸形输入测试，而不仅验证成功路径。
