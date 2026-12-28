<div align="center">
  <img src="./logo.svg" alt="CloudSSH" width="480">
  <p>在浏览器中使用 SSH 终端、SFTP 文件管理与内置 Windows 远程桌面，基于 Cloudflare Workers 边缘运行，无需自建中转服务器。</p>
  <p><b>极致轻量 · 开箱即用 · 多主题终端与远程桌面</b></p>
  <p>
    <a href="https://github.com/newbietan/CloudSSH/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/newbietan/CloudSSH?style=flat&logo=github"></a>
    <a href="https://afdian.com/a/newbietan" target="_blank"><img alt="Afdian" src="https://img.shields.io/badge/Afdian-爱发电-946ce6?style=flat&logo=afdian&logoColor=white"></a>
    <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/License-Apache%202.0-blue.svg"></a>
    <img alt="Cloudflare" src="https://img.shields.io/badge/Cloudflare-F38020?style=flat&logo=cloudflare&logoColor=white">
    <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?style=flat&logo=typescript&logoColor=white">
    <img alt="Vite" src="https://img.shields.io/badge/Vite-646CFF?style=flat&logo=vite&logoColor=white">
  </p>
  <p>
    <a href="#highlights">核心优势</a> ·
    <a href="#features">功能特性</a> ·
    <a href="#quick-start">快速部署</a> ·
    <a href="#usage-guide">使用指南</a> ·
    <a href="#architecture">架构设计</a> ·
    <a href="CHANGELOG.md">更新日志</a> ·
    <a href="#contributors">贡献者</a> ·
    <a href="#sponsor">赞助支持</a> ·
    <a href="#special-thanks">特别感谢</a> ·
    <a href="#license">开源协议</a>
  </p>
  <p>
    <a href="README.md">简体中文</a> |
    <a href="README_en.md">English</a>
  </p>
</div>

> [!TIP]
> **CloudSSH** 利用 Cloudflare Workers 的 TCP Sockets、WebSocket 与 Durable Objects 能力在边缘节点处理连接与会话，打开浏览器即可访问 Linux/Unix（SSH + SFTP）与 Windows 远程桌面（RDP）。

## 效果演示

> 无需安装任何桌面客户端，随时随地通过浏览器以安全可控的方式连接与管理你的服务器。

<div align="center">
  <a href="https://www.bilibili.com/video/BV1UgMt6UEdF" target="_blank" title="点击播放视频">
    <img src="https://i1.hdslb.com/bfs/archive/28a55cf05e4b5608e7ee0345b043e7ea97c81ed7.jpg" alt="CloudSSH 演示视频" width="720" />
    <br/>
    <img src="https://img.shields.io/badge/%E2%96%B6_%E7%82%B9%E5%87%BB%E6%92%AD%E6%94%BE%E8%A7%86%E9%A2%91-00A1D6?style=for-the-badge&logo=bilibili&logoColor=white" alt="播放" />
  </a>
  <p><sub>视频时长 19:48 · 演示 CloudSSH 核心使用流程</sub></p>
</div>

## 目录

<details>
<summary><b>点击展开完整目录</b></summary>

- [核心优势](#highlights)
- [功能特性](#features)
- [架构设计](#architecture)
- [快速部署](#quick-start)
  - [通过 GitHub 绑定自动部署](#推荐通过-github-绑定自动部署)
  - [自动同步上游版本](#sync-upstream)
  - [可配置环境变量](#可配置环境变量)
  - [登录与安全验证（Access / 管理员密码 / Turnstile / GitHub OAuth）](#登录与安全验证配置按需任选)
- [使用指南](#usage-guide)
  - [Windows 远程桌面](#windows-rdp)
  - [通过 Cloudflare 隧道连接内网服务器](#通过-cloudflare-隧道连接内网服务器)
  - [使用 SSH 跳板服务器](#使用-ssh-跳板服务器)
  - [使用一次性 SSH 分享](#使用一次性-ssh-分享)
  - [配置服务器到期与自动续期提醒](#expiry-reminders)
  - [配置目标服务器使用 Cloudflare SSH CA](#配置目标服务器使用-cloudflare-ssh-ca)
  - [配置 AI 运维助手（Responses API）](#配置-ai-运维助手responses-api)
- [开发说明](#development)
- [贡献者](#contributors)
- [赞助支持](#sponsor)
- [特别感谢](#special-thanks)
- [开源协议](#license)

</details>

<a id="highlights"></a>

## 核心优势

### 极致 Serverless

- **无需自建网关**：全部运行在 Cloudflare Worker 与使用 SQLite 的 Durable Objects 上；实际额度和费用取决于 Cloudflare 套餐。
- **边缘就近接入**：支持 Cloudflare 全球边缘节点与直连服务器按地理位置智能调度，降低跨区连接延迟。

### 开箱即用

- **一键部署**：Fork 仓库后在 Cloudflare Dashboard 绑定 GitHub 即可自动构建与部署，无需本地环境。
- **单包极简交付**：前端与自托管字体/图标全部内联至 Worker；FreeRDP WASM 与桌面资产按需加载，不影响普通 SSH 页面首屏体积。

### 安全可靠

- **端到端分段加密**：浏览器 ↔ Worker 走 HTTPS/WSS；Worker ↔ SSH 服务器走自研纯 TypeScript SSH-2.0 协议栈（Curve25519-SHA256 / ECDH-NISTP256 密钥交换、AES-256-GCM/CTR、HMAC-SHA2）。
- **严格主机验签与 TOFU**：支持 Ed25519、ECDSA P-256/P-384/P-521、RSA-SHA2 与 OpenSSH 主机证书校验；仍采用公钥 TOFU 模型，不自动信任证书内嵌 CA，证书续签保持指纹稳定，实际公钥变化须人工确认。
- **浏览器本地解锁与 MFA**：支持在浏览器内解锁 OpenSSH bcrypt/AES-CTR 与 PKCS#8 PBES2 加密私钥（口令不上传、不持久化，解锁密钥仅用于 Worker 签名；匿名导入默认不保存解锁材料），并支持公钥认证后的密码第二因素与多轮 OTP 交互认证；边界说明见 [SSH 兼容说明](docs/ssh-compatibility.md)。
- **多层边界防护**：保留 IPv4/IPv6 与 DNS 防重绑定 SSRF 防护、Worker 内存限流、同源 Origin 校验、Turnstile 人机验证与用户级空闲超时；账户凭据在各用户独立 SQLite 中以 AES-256-GCM 加密保存。
- **凭据访问最小化**：Worker 中转的 SSH 使用一次性票据，不向浏览器回传已保存的密码或私钥。公网智能路由直连时，私钥仍在云端签名；密码认证由 Worker 完成并在新一轮 SSH 换钥（rekey）后才将新传输密钥交接给隔离的本机 SSH 引擎，浏览器与本机组件均不接触已保存密码明文。Windows 远程桌面仅在用户显式点击打开桌面时下发经一次性临时公钥封装的加密登录凭据供 FreeRDP 使用，设备列表绝不返回明文密码。

<a id="features"></a>

## 功能特性

<details>
<summary><b>点击展开查看完整功能特性清单（SSH 协议栈、SFTP、RDP、AI 助手与 MCP 等）</b></summary>

### SSH 协议与连接管理

- **自研 TypeScript SSH-2.0 协议栈**：零外部 SSH 库依赖，基于 Web Crypto API 实现传输、加密与通道多路复用；兼容 `SSH_MSG_NEWKEYS` 同 TCP 分包合并及 Dropbear 等轻量服务端。
- **多种认证方式与凭据库**：支持密码（含显式空密码）、RFC 4252 §5.2 `none` 无认证、RFC 4256 多轮 `keyboard-interactive`、Ed25519 / ECDSA P-256/P-384/P-521 / RSA-SHA2 私钥、OpenSSH 用户证书，以及 Access 模式下的 Cloudflare 原生短期 SSH CA 证书；内置账户级 **SSH 凭据库**，可集中管理与轮换多机复用的密码/私钥（含指纹校验、引用计数与删除保护）。
- **多跳 SSH 跳板机**：登录用户可将已保存服务器串联为最多 3 级 `direct-tcpip` 跳板链，无需远端安装 `nc`/`socat`；每一跳独立完成认证并按完整路径隔离 TOFU 指纹。
- **[本地设备与公网 SSH 智能路由（CloudSSH Local）](docs/local-ssh.md)**：在浏览器所在的 macOS、Windows 或 Linux 电脑安装一次，随用户登录启动，多个 CloudSSH 站点可共用且无需配对；安装与更新直达[官方 Release](https://github.com/newbietan/CloudSSH/releases/tag/cloudssh-local)（六平台 ZIP 与 `SHA256SUMS`，无需登录 GitHub）。
  - **局域网直连**：登录后从「添加服务器 → 本地设备」直连私有 IP 的 SSH/SFTP，会话不经 Cloudflare，首次验签自动记录主机指纹，指纹变更拦截核对；匿名页不提供局域网入口，勾选「保存设备」后使用独立不可导出 AES-256-GCM 密钥在浏览器加密保存，登录后可通过用户空间「显示本地设备」开关统一管理。
  - **公网 SSH 自动选路**：在本机独立 `/site-trust` 页面逐站确认信任后，自动对已固定指纹的普通公网 SSH/SFTP 服务器进行**本地直连 vs Worker 中转**双路径延迟择优（70% 中位 + 20% EWMA + 10% P90，优先降低终端交互延迟）；支持切换 VPN / 本机网络路径后自动重评、首轮极显著优势快速试用直连、终端状态栏展示「本地直连 / Worker 中转」及合计 RTT；权限足够或浏览器直通时静默启用，受阻时优先触发原生授权并提供站内指引与一键恢复，未安装或拒绝时静默走 Worker，同时完整保留统一标签、SFTP 与云端 AI Agent 记忆。
- **Cloudflare 隧道直连内网**：通过 Cloudflare Tunnel（`cloudflared`）WebSocket Carrier 直连无公网 IP、无开放端口的内网主机，可选配 Zero Trust Service Token（Client ID / Client Secret），无缝复用 SSH、SFTP 与 AI Agent。
- **一次性 SSH 分享**：所有者可为已保存 SSH 服务器签发限领一次的临时链接（不含明文凭据），支持接收方终端/SFTP 使用、设备绑定断线 60 秒内恢复、所有者随时撤销及终端输出/SFTP 审计。
- **智能区域调度与网络状态**：支持 IPv4/IPv6 双栈、直连保存时通过第三方 IPinfo 推断并持久化 DO 区域（`locationHint`，可手动覆盖，跳板下游不外发主机信息）、浏览器 ↔ Worker 与 Worker ↔ SSH 双段延迟显示，以及自动识别已保存服务器操作系统图标。

### 终端、文件管理与移动端

- **高性能终端与交互**：集成 xterm.js（WebGL 加速与未确认输出背压闸门）、`Ctrl/Cmd+Shift+F` 检索、`Cmd/Ctrl+Shift+K` 清屏、一键导出完整 `.txt` 日志、远端 OSC 52 前台复制与鼠标选区自动复制、IP 视觉掩码与一键复制完整地址。
- **单页多标签会话**：同一页面可打开多个相互隔离的 SSH/SFTP 标签页，支持双击内联重命名、右键菜单（克隆/关闭其他/关闭当前）以及从服务器列表按 `Esc` 或按钮一键返回终端。
- **SFTP 图形化文件管理与在线编辑**：基于 SFTP v3 与终端并行运行，支持面包屑路径导航、双向多维排序（目录置顶）、单选/`Cmd+点击`/`Shift` 连选/全选、批量下载与**文件夹/混合多选流式 ZIP 打包下载**、递归删除、软链接按需解析、新建空白文件、文件与文件夹混合拖放上传（保留层级和空目录）、断线断点续传；内置 CodeMirror 在线编辑器（≤2MB 文本，UTF-8 可保存 / GB18030 只读，保留 BOM 与换行符，保存前检测远端变更冲突并支持自动换行切换）。
- **原生 `trzsz` 文件传输**：支持 `trz` / `tsz` 命令与文件拖拽直传（兼容 `tmux` 会话）。
- **触屏与移动端精细操作**：适配软键盘与安全区、快捷组合键栏、独立「选择」触摸手柄与边缘滚动、本地持久化 12–18px/自动字号、手动粘贴弹窗（≤65,536 字符）、主动切换/离开传输中断确认，以及移动端后台切回 WebSocket 心跳与重连恢复；详见 [移动端交互说明](docs/mobile-ux.md)。
- **安装到主屏幕（PWA）**：iPhone / iPad 在 Safari 选择「共享 → 添加到主屏幕」，Android 在 Chrome 选择「安装 CloudSSH」。直接使用本站网页账号，无需签名和设备配对，连接需要网络；详见 [移动端安装与交互说明](docs/mobile-ux.md#安装到主屏幕pwa)。

### 界面、主题与本地化

- **Theme V4 与液态玻璃交互**：内置 Standard Dark、Standard Light、Cyberpunk 与 Liquid Glass 四款主题，终端抽屉采用悬浮液态分段切换器与物理弹簧滑块；支持渐进动画降级（`prefers-reduced-motion`）与无障碍焦点环。
- **多套自定义主题与编辑器**：支持在前端管理最多 20 套自定义主题（已登录用户跨设备云同步，匿名用户保存于浏览器本地），配套 [GitHub Pages 可视化主题编辑器](https://newbietan.github.io/CloudSSH/theme-editor/) 实时预览与导出 JSON。
- **自托管字体、多语言与响应式**：随包分发 Material Symbols Outlined 与 JetBrains Mono 字体/图标，不再依赖 Google Fonts（详见 [字体本地化说明](docs/local-fonts.md)）；内置简体中文、繁體中文与英文切换；已保存 SSH 与 Windows 卡片统一标签筛选、搜索、排序与分页（桌面/平板每页 6 张、手机 3 张），匿名连接勾选「保存设备」后通过每条记录独立的不可导出 AES-256-GCM 密钥在浏览器 IndexedDB 加密保存（兼容迁移旧版最多 5 条明确加密的记录，不导入普通历史）。
- **服务器到期与自动续期提醒**：同时覆盖已保存的 Linux（SSH）与 Windows Server（RDP）服务器，支持设置到期日及按月/按季/按年自动续期（按账单锚定日顺延并处理月末日期）；临近 1 天到期/自动续费或已过期时在卡片与顶部汇总栏高亮提醒，支持一键筛选与按到期时间排序；可选配置账户级 **Telegram Bot** 或 **飞书/Lark 官方自定义机器人**，由 `UserDBDO` Alarm 按当地时区 09:00 主动推送汇总通知（凭据经 AES-256-GCM 加密保存，消息仅含服务器名称与到期日）。

### Windows 远程桌面（内置）

- **全内置、多线路直连与备用中继**：HTTPS 登录后即可添加与打开 Windows Server，无需额外开关；支持 **连接器（WebRTC 直连）**、**公网 IPv4/IPv6/DDNS + 端口（默认 3389）** 与 **Cloudflare Tunnel** 三种线路，登录前直连失败时按配置静默回落至公网或隧道中继。
- **协议兼容与安全确认**：随包 FreeRDP 3.33.1 WASM 强制启用 TLS + NLA，内置 Windows Server 2025（TLS 1.3 `psk_key_exchange_modes`）与 NTLMv2 客户端响应兼容修正；首次连接核对叶证书 SHA-256 指纹，指纹变更时支持原地「更新指纹并连接」，无需删设备或重绑连接器。
- **原生虚拟通道、画质控制与诊断**：WebRTC 与中继双线均支持 FreeRDP 原生**双向文本/图片剪贴板**（含暂停开关与手动收发面板）、**`\\tsclient\CloudSSH` 虚拟共享盘文件传输**（单文件 128 MiB / 总暂存 256 MiB）、**远程音频播放/静音**与系统快捷键菜单（`Ctrl+Alt+Del`、`Win`、`Alt+Tab` 等）；内置工具栏延迟详情（WebRTC RTT / 通道峰值 / 浏览器待读取 / Windows 上报 RDP RTT）、整画布缩放全屏与动态分辨率（DISP），以及首帧前阶段和绑定诊断；详见 [RDP 配置与限制](docs/rdp.md) 与 [Windows 连接器指南](docs/rdp-peer.md)。

### 命令片段、AI 运维助手与外部 MCP

- **抽屉式命令片段库**：滑出式抽屉面板不遮挡终端，支持分类胶囊筛选、模糊搜索、`{{var}}` 参数占位符替换、一键复制或填入/执行（每账户最多 100 条隔离存储，匿名自动降级本地）。
- **内置 AI 运维助手与记忆**：通过 BYOK 接入标准无状态 Responses API（`store:false`，支持内置服务商预设如 OpenCode Go），具备**稳定提示词前缀缓存与实时缓存命中率统计**、10 个运维工具（危险操作独立确认）、终端选区附件、自动上下文摘要与预算、已保存配置/知识/完整凭据直接复用，以及由 UserDBDO Alarm 后台提炼的可读工作历程；详见 [上下文与记忆说明](docs/agent-context-memory.md)。
- **外部 AI 助手（MCP）**：支持为 Claude Code、Cursor 等客户端生成账户唯一长期配置（支持手动密钥轮换，旧 Key 立即失效）、按服务器粒度独立授权（`read` / `write` / `exec` / `context`）、Access Service Token 组合配置与按日分组的操作日志；详见 [MCP 接入说明](docs/mcp.md)。

</details>

<a id="architecture"></a>

## 架构设计

### 系统架构

```mermaid
flowchart TB
    subgraph "浏览器客户端"
        UI["前端 UI<br/>TypeScript + xterm.js"]
        SFTP["SFTP 文件管理器"]
        Agent["AI 智能助手"]
        Trzsz["trzsz 文件传输"]
        SmartRoute["智能路由选路器<br/>质量评估 + 路径感知"]
        LocalFrame["回环隔离帧<br/>本地表单 / 极简 /route 帧 + 离线 SSH 引擎"]
        RDP["FreeRDP / WASM（按需加载）"]
    end

    subgraph "本机可选组件（桌面端）"
        LocalDaemon["CloudSSH Local<br/>127.0.0.1:37629<br/>逐站信任 / 本地路径标记 / TCP 中继"]
    end

    subgraph "Cloudflare Edge Network"
        Worker["Worker<br/>路由 + API + 出口标记 + 密码换钥"]
        SSH_DO["SSHSessionDO<br/>SSH 会话 + 本地 Agent 编排"]
        User_DO["UserDBDO<br/>用户 / 凭据 / 记忆 / 路由签票与限流 / 到期提醒"]
        Share_DO["SSHShareDO<br/>分享凭证 + 会话审计"]
        MCP_DO["MCPExecutionDO<br/>无头 SSH/SFTP"]
        RdpAuth_DO["RdpAuthorityDO<br/>RDP 设备签名权威"]
        AgentCore["AgentCore<br/>AI 控制循环 + 上下文管理"]
    end

    subgraph "目标服务器"
        SSH["公网 SSH 服务器<br/>（OpenSSH / Dropbear）"]
        LanSSH["局域网 SSH 服务器<br/>（私有 IPv4 / IPv6 ULA）"]
        Windows["Windows 远程桌面（NLA）"]
    end

    UI <-->|"WebSocket<br/>终端 I/O"| Worker
    SFTP <-->|"WebSocket<br/>SFTP 数据"| Worker
    Agent <-->|"WebSocket<br/>Agent / /api/agent/local"| Worker
    Trzsz <-->|"trzsz 协议"| UI
    SmartRoute <-->|"测速 / 签票 / 密码换钥交接"| Worker
    SmartRoute <-->|"MessageChannel<br/>单次 permit 调度"| LocalFrame
    UI <-->|"MessageChannel<br/>统一标签桥接"| LocalFrame
    LocalFrame <-->|"回环 WS / 挑战授权"| LocalDaemon
    LocalDaemon <-->|"直连 TCP（可选择优）"| SSH
    LocalDaemon <-->|"局域网直连（不经云端）"| LanSSH

    Worker <-->|"WebSocket"| SSH_DO
    Worker <-->|"Internal API"| User_DO
    Worker <-->|"领取 / 撤销 / 查看审计"| Share_DO
    Worker <-->|"设备签发与校验"| RdpAuth_DO
    SSH_DO -->|"生命周期 / SFTP / 终端输出"| Share_DO
    SSH_DO <-->|"TCP / 跳板链 / Tunnel"| SSH
    Client["外部 MCP 客户端"] <-->|"HTTPS /mcp"| Worker
    Worker <--> MCP_DO
    MCP_DO <-->|"SSH"| SSH
    RDP <-->|"授权 / 信令，失败时中继"| Worker
    Worker <-->|"备用中继：TCP 或 Tunnel"| Windows
    RDP <-->|"WebRTC 直连"| Connector["Windows 常驻连接器"]
    Connector <-->|"本机 RDP"| Windows
    Connector <-->|"待机 / 信令"| Worker
    SSH_DO <-->|"Exec Channel"| AgentCore
    AgentCore <-->|"Work Logs & Knowledge"| User_DO
    AgentCore <-->|"LLM API"| External["外部 LLM 服务"]
    User_DO <-->|"Alarm 后台记忆提炼"| External
```

<a id="quick-start"></a>

## 快速部署

### 前置要求

- 一个 Cloudflare 账号。
- 支持出站 TCP Sockets 与 SQLite Durable Objects 的 Workers 部署环境；免费和付费套餐配额参见 [Workers 限制](https://developers.cloudflare.com/workers/platform/limits/) 与 [Durable Objects 计费](https://developers.cloudflare.com/durable-objects/platform/pricing/)。

### 推荐：通过 GitHub 绑定自动部署

<div align="center">
  <a href="https://dash.cloudflare.com/?url=https://github.com/newbietan/CloudSSH">
    <img src="https://img.shields.io/badge/Deploy_to_Cloudflare-FF6633?style=for-the-badge&logo=cloudflare&logoColor=white" alt="Deploy to Cloudflare">
  </a>
  <p>点击按钮跳转至 Cloudflare 控制台，授权 GitHub 后即可自动完成部署</p>
</div>

1. **Fork 本仓库** 到你的 GitHub 账号。
2. **创建 Worker 应用**：登录 Cloudflare，进入 Workers & Pages，点击创建应用并绑定你的 GitHub 仓库。
3. **填写构建命令**：将 Build command 设为 `pnpm run build:frontend`，保存并部署。
4. **访问与域名**：部署后可通过 `https://cloudssh.<你的子域>.workers.dev` 访问，也可在 Worker 的 **Settings → Domains & Routes** 绑定自定义域名。

若需按路径过滤 Cloudflare Git 自动构建，请在 Worker 的 **Settings → Build → Build watch paths** 中配置，参见 [官方文档](https://developers.cloudflare.com/workers/ci-cd/builds/build-watch-paths/)（与 GitHub Actions 的 `paths-ignore` 互相独立）。

#### 版本更新提示

应用会在后台检查官方 `main` 分支的最新稳定版本；有新版时在页面显示可忽略的小提示，点击可查看更新日志，升级由部署者自行同步仓库并重新部署，不会自动刷新或中断会话。

<a id="sync-upstream"></a>

#### 可选：自动同步上游最新版本

Fork 仓库可使用内置的 `Sync upstream` 工作流同步官方 `main` 分支更新并触发 Cloudflare Git 自动构建。**手动同步无需配置变量；定时同步默认关闭**，开启后每天北京时间 04:20 检查一次：

1. 确认 Cloudflare Worker 连接到你自己的 Fork、Production branch 为 `main` 且开启自动构建。
2. 在 Fork 仓库的 **Actions** 启用工作流（旧 Fork 可先点一次 GitHub 的 **Sync fork** 获取工作流）。
3. **按需同步**：运行 **Actions → Sync upstream → Run workflow**（选择 `main`）。
4. **开启定时同步（可选）**：在 **Settings → Secrets and variables → Actions → Variables** 新增仓库变量 `AUTO_SYNC_UPSTREAM=true`（删除或设为 `false` 即关闭）。若上游工作流本身发生变更，请手动在 GitHub 执行一次 **Sync fork**。

#### 可配置环境变量

只需按需配置用到的选项。一次性分享与 Windows 远程桌面均为内置功能，SSH 主机密钥签名验证不可关闭。

<details>
<summary><b>展开 Worker 环境变量与旧版升级说明</b></summary>

默认值以 [wrangler.toml](wrangler.toml) 为准；两项并列表示**生产 / 测试**，「—」表示未配置。

| 变量 | 默认值 | 用途与配置时机 |
| --- | --- | --- |
| `IDLE_TIMEOUT` | `30m` | 无操作空闲超时；支持 `30m`、`1h` 或秒数，`0` 禁用（被动输出不刷新空闲）。 |
| `REQUIRE_AUTH` | `false` / `true` | 设为 `true` 后禁止匿名 SSH（GitHub / 管理员密码 / Access 登录后可用；分享走独立凭证）。 |
| `GITHUB_CLIENT_ID` | — | GitHub OAuth 应用公开 ID（仅 GitHub 登录模式需要）。 |
| `GITHUB_CLIENT_SECRET` | — | GitHub OAuth 密钥，须存为 **Secret**。 |
| `BASE_URL` | 当前请求 origin | 需要固定 OAuth 回调域名时填写站点根地址，如 `https://ssh.example.com`。 |
| `GITHUB_ALLOWED_USER_IDS` | — | 逗号分隔的 GitHub 数字用户 ID 白名单；未设不限制，设为空或非法格式时拒绝全部 GitHub 登录。 |
| `ADMIN_PASSWORD_HASH` | — | 单管理员密码校验值（**Secret**），可通过 `#password-setup` 或 `pnpm run hash-password` 生成；优先级最高。 |
| `CF_ACCESS` | 运行时识别 | 设为 `true` 强制启用 Access 模式（不能代替边缘策略，缺少原生身份时拒绝网页登录）。 |
| `TURNSTILE_SITEKEY` | — | Cloudflare Turnstile 公开 Site Key（须与密钥成对配置）。 |
| `TURNSTILE_SECRET` | — | Cloudflare Turnstile 服务端 **Secret**。 |
| `DEBUG_MODE` | `false` / `true` | 排障时开启额外诊断日志（含浏览器控制台 `[CloudSSH route]` 匿名选路日志）；生产日常建议关闭。 |

敏感凭据请在 **Settings → Variables and Secrets** 中存为 **Secret**，防止被部署覆盖；Durable Object 绑定与迁移已包含在 `wrangler.toml`，无须手动添加环境变量。

**从旧版升级**：
- `REQUIRE_GITHUB_AUTH` 已更名为 `REQUIRE_AUTH`；原先要求强制登录的生产实例请在升级前将 `REQUIRE_AUTH` 设为 `"true"`。
- `ENABLE_RDP`、`MAX_CONNECTIONS`、`ENABLE_SSH_SHARING`、`STRICT_HOST_KEY_VERIFY`、`CF_ACCESS_TEAM_NAME`、`MOBILE_API_ENABLED` 与 `RDP_P2P_SECRET` 均已移除；旧配置不再关闭分享/RDP、跳过主机验签或启用原生预览接口，SSH CA 团队名改为界面手填（已保存配置不变）。

</details>

#### 登录与安全验证配置（按需任选）

未绑定管理员 GitHub 账户时，多模式同时配置的优先级：**`ADMIN_PASSWORD_HASH`（单管理员密码） > `CF_ACCESS` / 原生身份（Cloudflare Access） > `GitHub OAuth` > 匿名模式**。

##### 可选：启用 Cloudflare Zero Trust Access 登录

无需 GitHub OAuth 或固定密码，直接复用 Cloudflare Access 邮箱 / IdP 登录：

1. 在 Worker 的 **Access** 面板或 **Zero Trust → Access → Applications**（Self-hosted）配置策略，确保覆盖首页、`/api/*` 与 WebSocket 路径，并保护或停用其余公开入口（如 `workers.dev`）。
2. 添加允许访问的邮箱或团队域名规则。CloudSSH 直接从运行时 `ctx.access.getIdentity()` 读取已验证身份并按邮箱隔离数据，退出时跳转 `/cdn-cgi/access/logout`。
3. 如已通过 Worker 面板可用且 WebSocket 正常则无须迁移；若页面可打开但 SSH 返回 403，请排查生效策略、WebSocket 域名/路径与 Origin（`CF_ACCESS=true` 仅做模式门控，不能替代边缘 Access 策略）。

##### 可选：启用单管理员密码登录

适合个人私有实例，全站仅一个本地管理员账户，密码预拉伸全程在浏览器内完成：

1. **生成哈希**：打开站点认证页底部的「**管理员密码登录设置**」（若已配 GitHub 登录则访问 `https://你的域名/#password-setup`），输入 ≥10 位密码生成并复制哈希串。
2. **保存为 Secret**：在 Worker 设置中添加 **Secret** `ADMIN_PASSWORD_HASH`，填入生成的哈希并保存。
3. **登录与轮换**：刷新后使用「管理员登录」。未绑定时保留独立本地管理员，删除变量恢复原先可用的其他模式；绑定后删除变量只停用密码入口，不恢复本地管理员。每次轮换或重新启用请生成新哈希，避免复用旧哈希导致旧密码会话重新有效。

**可选：绑定或换绑 GitHub**。先配置下文的 OAuth App（使用同一个 HTTPS 域名与 `/api/auth/callback`），再用管理员密码进入用户空间的「管理员 GitHub 账户」。无需手填数字 ID 或添加额外变量。重新验证密码、在 GitHub 授权、核对将绑定的账号后，再明确确认。

- **首次绑定不可撤销**：删除独立本地管理员及其站内数据，不迁移、不合并。绑定后，管理员密码和该 GitHub 账户登录同一用户，使用该账户原有数据；仅该 GitHub 账户可以通过这套单管理员入口登录。若配置了 GitHub 白名单，绑定目标仍须在其中。
- **换绑只改登录映射**：旧、新 GitHub 账户的数据都留在各自账户；换绑后重新登录，旧网页会话和绑定前的待用连接票据不再可用。不承诺强制中断已建立的终端或清除独立审计保留记录。
- 首次绑定和换绑需要 GitHub 在线；绑定完成后，密码登录不请求 GitHub。此流程不与 Cloudflare Access 混用。

##### 可选：配置 Turnstile 人机验证

在 [Cloudflare Dashboard](https://dash.cloudflare.com/) 的 Turnstile 页面创建 Widget，将得到的 `TURNSTILE_SITEKEY` 与 `TURNSTILE_SECRET`（建议存为 Secret）加入 Worker 变量并重新部署即可。

##### 可选：配置 GitHub OAuth 登录与服务器管理

1. 在 GitHub **Settings → Developer settings → OAuth Apps → [New OAuth App](https://github.com/settings/applications/new)** 创建应用，回调地址填 `https://你的域名/api/auth/callback`。
2. 在 Worker 中配置 `GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET`（Secret），按需设置 `BASE_URL`；可选配合 `GITHUB_ALLOWED_USER_IDS`（通过 `curl -s https://api.github.com/users/<用户名> | jq '.id'` 获取数字 ID）与 `REQUIRE_AUTH=true` 构成私有白名单实例。

| 配置组合 | GitHub 登录 | 匿名 SSH |
| --- | --- | --- |
| 两项都不配置 | 所有 GitHub 用户 | 允许 |
| 仅配置 `GITHUB_ALLOWED_USER_IDS` | 仅白名单用户 | 允许 |
| 仅配置 `REQUIRE_AUTH=true` | 所有 GitHub 用户 | 禁止 |
| 两项同时配置 | 仅白名单用户 | 禁止（私有实例模式） |

<a id="usage-guide"></a>

## 使用指南

<a id="windows-rdp"></a>

### Windows 远程桌面

内置功能，支持 **Windows Server 2025 / 2022 / Windows 11**（需开启 RDP 与 NLA），仅已登录用户可通过 HTTPS 使用（不开放匿名与一次性分享）：

1. **添加设备**：选择「添加服务器 → Windows Server」。默认「**连接器**」模式无需公网 IP 或入站端口；如需备用中继或直接中继，可配置公网 IPv4 / IPv6 / 域名（含 DDNS）+ TCP 端口（默认 `3389`）或 Cloudflare Tunnel 域名，并填写 Windows 用户名（默认 `Administrator`）、密码及可选域。
2. **绑定连接器（推荐）**：在设备页面点击「下载并绑定此设备」，将[专用安装包](docs/rdp-peer.md)传到目标 Windows 完整解压并运行安装器，服务上线即自动绑定，无需绑定码或 Worker Secret。
3. **打开桌面、虚拟通道与证书确认**：默认优先 WebRTC 直连，登录前失败时静默切至已配置的备用中继。首次连接请核对 Windows 证书 SHA-256 指纹；若日后计划内换证，核对新指纹后点击「更新指纹并连接」即可，无需删除设备或重绑连接器。工具栏提供「返回」（仅断开桌面不注销 Windows）、双向文本/图片剪贴板、`\\tsclient\CloudSSH` 共享盘文件传输、远程音频静音、系统快捷键菜单、全屏缩放/动态分辨率（DISP）以及延迟与首帧前诊断。详见 [RDP 配置与限制](docs/rdp.md) 与 [连接器指南](docs/rdp-peer.md)。

### 通过 Cloudflare 隧道连接内网服务器

无需公网 IP 或开放端口即可连接 NAS、局域网或私有开发机：

1. 在内网主机运行 `cloudflared`，将公开域名指向本地 SSH 服务（如 `service: ssh://localhost:22`）。
2. 在 CloudSSH 新建或编辑服务器时将网络连接切到「**Cloudflare 隧道**」，填写隧道域名，建议手动选择就近区域以避免跨洋三角路由；如域名启用了 Zero Trust Access 策略，可补充 Service Token 的 Client ID 与 Client Secret。
3. 从服务器卡片连接后，终端、SFTP 与 AI Agent 共用该隧道连接（状态栏 `CF-*` 为边缘数据中心标识，不代表隧道握手耗时）。

### 使用 SSH 跳板服务器

登录用户可将已保存服务器设为跳板机（不限登录方式）：

1. 先保存可被 Cloudflare 直接访问的最外层跳板机 A，再保存目标内网服务器 B 并在「跳板服务器」中选择 A（支持最多 3 级串联，例如 C → A → B）。
2. 所有跳必须在同一账户内且无环路，被引用的跳板不可直接删除。SSRF 检查、DO 区域定位与第三方 IPinfo 推断仅针对最外层入口执行，下游内网地址不会外发；每一跳均独立完成认证并按完整路线隔离 TOFU 指纹。

### 使用一次性 SSH 分享

1. 所有者先正常连接一次目标服务器及全部跳板节点以完成主机指纹验证，再在服务器卡片点击「分享」，设置领取窗口、会话时长及审计保留天数（默认 90 天）。
2. 创建后立即复制链接发送给接收者（页面关闭后不再保存明文凭证）。链接限领一次；绑定设备的浏览器断网约 60 秒内可恢复同一会话，过期或被撤销后立即终止终端与 SFTP。

> [!WARNING]
> 分享链接持有者可使用所有者保存的凭据操作 Shell 与 SFTP，请按临时密码妥善传递。遇到指纹变动或 `keyboard-interactive`/MFA 挑战时会中止；审计保存服务端返回的 PTY 输出（不含原始击键，不可视为目标机强审计），单次审计上限为 5 MiB 或 5,000 条事件，写满或写入失败时将关闭会话。

<a id="expiry-reminders"></a>

### 配置服务器到期与自动续期提醒

已登录用户可为保存的 **Linux（SSH）** 与 **Windows Server（RDP）** 服务器统一管理到期日期与续费提醒：

1. **设置到期日与自动续期**：在添加或编辑服务器表单底部可选填写到期日，并可开启「**是否自动续期**」选择 **按月 / 按季 / 按年** 周期（到期后按账单锚定日自动顺延并兼容月末日期）。剩余 ≤1 天到期/自动续费或已过期时，服务器卡片与列表顶部横幅自动高亮提示，支持点击「查看」快速筛选以及按到期时间排序。
2. **可选配置外部推送**：点击用户空间右上角提醒图标，按需启用 **Telegram Bot**（Bot Token + Chat ID）或 **飞书/Lark 官方自定义机器人**（仅支持 `open.feishu.cn` / `open.larksuite.com` 域名，支持可选 HMAC-SHA256 签名密钥）并可发送测试推送。系统自动匹配当前浏览器时区，于目标日当地 **09:00** 由 `UserDBDO` Alarm 合并推送汇总消息；所有推送凭据以 AES-256-GCM 加密保存，推送正文仅包含服务器名称与到期日，不含 IP、用户名与密码。

### 配置目标服务器使用 Cloudflare SSH CA

仅在使用 **Cloudflare Access** 登录 CloudSSH 时可见：浏览器在内存生成临时 ECDSA P-256 密钥，由保护本站的 Access 应用签发短期证书，实现免静态私钥登录（不支持作为跳板机凭据或创建分享）。以 Linux OpenSSH 为例（先替换 `<UNIX_USER>` 和 `<EMAIL_PREFIX>`）：

1. **获取公钥**：在 [Zero Trust](https://one.dash.cloudflare.com/) → **Access controls → Service credentials → SSH → Add a certificate** 中选择保护 **CloudSSH 站点**的 Access 应用（勿选 Infrastructure 模式），复制整行 **CA public key**；注意将 Access 规则限制为受信任邮箱。
2. **信任 CA**：保留当前 SSH 会话并备份原配置，用 `sudoedit /etc/ssh/cloudflare_ca.pub` 追加公钥（`root:root`、`644`，勿清空原有 CA），在 `/etc/ssh/sshd_config` 全局区域（首个 `Match` 前）配置：

   ```text
   PubkeyAuthentication yes
   TrustedUserCAKeys /etc/ssh/cloudflare_ca.pub
   ```

3. **映射用户名（若用户名与邮箱 `@` 前缀不同）**：在 `/etc/ssh/sshd_config` **末尾**添加：

   ```text
   Match User <UNIX_USER>
       AuthorizedPrincipalsFile /etc/ssh/auth_principals/%u
   ```

   ```bash
   sudo install -d -o root -g root -m 755 /etc/ssh/auth_principals
   sudoedit /etc/ssh/auth_principals/<UNIX_USER> # 每行填写 <EMAIL_PREFIX>（非完整邮箱），保留原行
   sudo chown root:root /etc/ssh/auth_principals/<UNIX_USER> && sudo chmod 644 /etc/ssh/auth_principals/<UNIX_USER>
   ```

4. **校验后重载**：先运行 `sudo sshd -t` 与 `sudo sshd -T -C user=<UNIX_USER> | grep -Ei 'pubkeyauthentication|trustedusercakeys|authorizedprincipalsfile|authorizedprincipalscommand'` 核对生效值，再执行 `sudo systemctl reload ssh`（RHEL/CentOS 为 `sshd`），确认新连接成功前保留旧会话。CloudSSH 中用户名填 `<UNIX_USER>`、团队标识填 Zero Trust 团队名（不含 `.cloudflareaccess.com`）。

<details>
<summary><b>发给 AI 助手的 OpenSSH CA 配置提示词</b></summary>

```text
请帮我在 Linux OpenSSH 上配置 Cloudflare SSH CA，让一个已有 Unix 用户登录。先索取：Unix 用户名、Access 邮箱前缀、保护 CloudSSH 站点的 Access 应用的 CA 公钥整行（不要使用 SSH with Access for Infrastructure 的 CA）。不要索取 CA 私钥、JWT 或 Service Token。

保留当前连接；检查现有 sshd_config、Include、Match 和 sshd -T 的有效值，备份要修改的已有文件。不要创建用户、改变端口、关闭现有登录方式，或覆盖原 CA/授权行。已有 TrustedUserCAKeys 时复用其文件并追加公钥，否则使用 /etc/ssh/cloudflare_ca.pub（root:root、644），在第一个 Match 前配置 PubkeyAuthentication yes 和 TrustedUserCAKeys。

用户名与邮箱前缀不同时，复用原 principal 策略，或在主配置末尾添加 Match User <UNIX_USER> 及 AuthorizedPrincipalsFile /etc/ssh/auth_principals/%u。授权文件每行一个允许的邮箱前缀，保留原授权；目录 755、文件 644，均 root:root。用户名已匹配且没有其他限制则不必映射。不要把 Match 块插到后面仍有全局指令的位置。

先 sshd -t，再 sshd -T -C user=<UNIX_USER> 核对生效值；不通过就停止并恢复本次修改。确认后才用 sshd -t && systemctl reload ssh（RHEL/CentOS 用 sshd 服务）重载。验证新连接成功前保留原连接。提醒我 Access 规则须限制受信任邮箱，同名前缀不同域名不能仅凭 principal 区分。最后说明 CloudSSH 中应填的用户名、团队标识及常见排错步骤。
```

</details>

### 配置 AI 运维助手（Responses API）

- 在 AI 设置填写支持标准 `/responses`、流式事件与函数工具调用的 HTTPS 根地址（如 `https://api.openai.com/v1`）、模型名称与 API Key；仅提供传统 `/v1/chat/completions` 的接口不可用。
- 更换接口地址须重新输入密钥；请求均携带 `store:false`（服务端实际留存策略仍取决于模型服务商）。详细上下文摘要与记忆机制见 [docs/agent-context-memory.md](docs/agent-context-memory.md)。

<a id="development"></a>

## 开发说明

### 项目结构

```text
CloudSSH/
├── src/                      # 后端共享模块与 Worker 源码
│   ├── local/                # 独立构建进 CloudSSH Local 的离线 SSH/SFTP/Agent-exec Web Worker
│   ├── ssh/                  # 纯 TypeScript SSH-2.0 与 SFTP v3 协议栈
│   ├── worker/               # Worker 入口、5 个 Durable Objects、Agent、MCP 与 RDP 中继/资产
│   │   ├── agent/            # Responses 客户端、工具调度、安全护栏与记忆提炼
│   │   └── rdp-client/       # FreeRDP WASM 客户端与适配脚本
│   └── *-schema.ts           # 前后端共享配置与校验边界
├── frontend/                 # 独立前端工作区 (TypeScript + Vite + Tailwind + xterm.js + CodeMirror 6)
│   └── src/                  # 终端、SFTP、RDP 工作区、本地设备面板、主题引擎、片段/MCP 管理与三语 i18n
├── tools/
│   ├── cloudssh-local/       # 本地设备回环组件（Go，独立构建并自动更新固定 Release）
│   └── rdp-peer/             # Windows 常驻 WebRTC 连接器（Go，独立构建并自动更新固定 Release）
├── docs/                     # 专题文档与 GitHub Pages 主题编辑器静态资源
├── scripts/                  # 构建、内联、字体裁剪、本地组件/FreeRDP/连接器打包与发布核验脚本
├── tests/                    # Vitest 单元/集成、Playwright E2E + axe，以及 tests/interop/ Go 测试工具
├── .github/workflows/        # CI/CD（deploy / github-pages / ssh-interop / rdp-connector / sync-upstream）
└── wrangler.toml             # Cloudflare Worker 与 Durable Objects 部署配置
```

### 本地开发

<details>
<summary><b>点击展开本地开发指南（依赖安装、常用命令、CI 与分支规范）</b></summary>

1. **克隆并安装依赖**（CI 固定使用 Node.js 22 与 `pnpm@11.8.0`）：

   ```bash
   git clone https://github.com/<你的用户名>/CloudSSH.git
   cd CloudSSH
   pnpm install --frozen-lockfile
   ```

2. **本地启动**：运行 `pnpm run dev`（构建并内联前端后启动 `http://localhost:8787`）；如需前端热更新，另开终端运行 `pnpm --dir frontend run dev` 即可将 `/api` 代理到 Wrangler。部署线上环境前执行 `pnpm exec wrangler login`。

| 命令 | 说明 |
| --- | --- |
| `pnpm run dev` | 构建前端 + 启动本地 Wrangler |
| `pnpm run build:frontend` | 构建并内联前端至 `src/worker/html.ts`（勿手改生成文件） |
| `pnpm run typecheck` | 运行 Worker 与前端 TypeScript 类型检查 |
| `pnpm test` | 运行 Vitest 单元与集成测试 |
| `pnpm run test:e2e` | 运行 Chromium / 移动 WebKit E2E 与无障碍检查（首次需 `pnpm exec playwright install chromium webkit`） |
| `pnpm run test:interop` | 可选的本机 OpenSSH 与 Go 网关互操作测试（见 [tests/interop/README.md](tests/interop/README.md)） |
| `pnpm run verify` | 完整本地门禁：类型检查 + 单元测试 + 前端构建 + 浏览器 E2E |
| `pnpm run deploy:test` | 构建并部署到隔离的 `cloudssh-test` 环境 |

#### 分支与 CI 工作流规范

- **禁止创建特性分支**：所有开发与文档修改均直接提交到 `test` 分支（`main` 为受保护的生产分支）。
- **官方 CI 策略**：`test` 分支 push 默认运行全量门禁（含 CloudSSH Local 回环联调与六平台产物构建）并部署测试环境；`main` 核对树内容与某次全量 `test` push 完全一致后不重跑浏览器测试，先验证 Windows 连接器并在组件内容变更时滚动更新固定的 `cloudssh-local` 与 `rdp-connector-v3` 两个 Release，再校验已发布组件构建标识并部署生产，成功后自动将未产生新提交的 `test` 对齐到 `main`。PR 与手动运行不注入部署 Secrets；Fork 仓库使用 Cloudflare Git 集成即可自动部署，不运行官方仓库专属 CI。

</details>

<a id="contributors"></a>

## 贡献者

感谢以下贡献者对 CloudSSH 的代码、兼容性和用户体验所做的贡献：

| 贡献者                                                    | 主要贡献                                                                                                                 |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| [TanXin (@newbietan)](https://github.com/newbietan)       | 项目发起与持续维护；Cloudflare Serverless、SSH/SFTP、AI Agent、安全体系、主题系统及工程化建设                            |
| [David xu (@xqdoo00o)](https://github.com/xqdoo00o)       | Dropbear 兼容、trzsz 文件传输迁移、PTY 尺寸处理，以及会话退出与重连交互优化                                              |
| [vonl1 (@vonl1)](https://github.com/vonl1)                | 终端选区自动复制、兼容 Vim 的右键粘贴体验、服务器 IPv4/IPv6 掩码与完整地址快捷复制，以及服务器操作系统自动识别与品牌图标 |
| [Leon Xu (@xuthuslei)](https://github.com/xuthuslei)      | 提供 `SSH_MSG_NEWKEYS` 同批报文解析修复（[PR #88](https://github.com/newbietan/CloudSSH/pull/88)）与跳板认证时序修复（[PR #109](https://github.com/newbietan/CloudSSH/pull/109)） |
| [DAVID TB (@tbdavid2019)](https://github.com/tbdavid2019) | 贡献繁体中文（台灣）界面与本地化词典，扩展前端语言切换与主题编辑器繁中支持（#147）                                       |
| [Zhao Hailong (@GrothKeiran)](https://github.com/GrothKeiran) | 主站与主题编辑器的字体/图标本地化、图标子集裁剪脚本与清单、许可证及单 HTML 构建适配（[#188](https://github.com/newbietan/CloudSSH/pull/188)） |
| [vtrois white (@vtroisWhite)](https://github.com/vtroisWhite) | 为 AI 模型列表与 Responses 请求补充默认 `User-Agent`，修复前置网关因缺少 UA 拦截返回 403 的兼容性问题（[PR #243](https://github.com/newbietan/CloudSSH/pull/243)） |

以上名单记录通过 Pull Request 贡献的用户，贡献说明依据 PR 与实际采纳的改动整理。同一贡献者在历史中可能使用过不同的 Git 作者名称或邮箱。完整提交记录请参阅 [GitHub Contributors](https://github.com/newbietan/CloudSSH/graphs/contributors)。欢迎通过 Issue 和 Pull Request 参与项目建设。

### 社区致谢

同时感谢所有通过 Issue 报告问题、提出建议、参与讨论以及帮助测试和反馈的朋友。你们的支持持续推动 CloudSSH 改善兼容性、稳定性与使用体验。

<a id="sponsor"></a>

## 赞助支持

如果 CloudSSH 对你的日常工作或学习有所帮助，欢迎通过爱发电赞助支持本项目。你的每一份支持都是项目持续维护与功能迭代的重要动力！

- **爱发电主页**：[https://afdian.com/a/newbietan](https://afdian.com/a/newbietan)

<a href="https://afdian.com/a/newbietan" target="_blank">
  <img src="https://pic1.afdiancdn.com/static/img/welcome/button-sponsorme.png" alt="在爱发电赞助我" width="200">
</a>

<a id="special-thanks"></a>

## 特别感谢

### 开源项目

- [FreeRDP](https://github.com/FreeRDP/FreeRDP) — CloudSSH 将 FreeRDP 的 SDL 客户端编译为 WebAssembly，作为浏览器端 Windows 远程桌面的核心，负责 RDP 协议通信、TLS/NLA 和桌面画面处理。感谢 FreeRDP 社区的开发与维护。

### 赞助者

特别感谢以下朋友通过打赏支持 CloudSSH 的持续维护与开发，你们的鼓励是项目不断前进的动力！

- <a href="https://github.com/shunia"><img src="https://github.com/shunia.png?size=80" width="40" height="40" alt="shunia" align="middle" /></a> [shunia](https://github.com/shunia) — 感谢你通过爱发电打赏支持本项目。

<a id="license"></a>

## 开源协议

本项目基于 [Apache License 2.0](LICENSE) 协议开源。

**原作者与署名要求**：CloudSSH 由 [TanXin (@newbietan)](https://github.com/newbietan) 发起并完成核心架构设计，目前仍由原作者持续维护。任何基于本项目的二次修改、衍生开发或再发布，均须保留 [LICENSE](LICENSE) 与 [NOTICE](NOTICE) 中的许可证、版权和归属声明，并明确注明原作者及原项目链接。

商业使用、修改与再分发均以 [Apache License 2.0](LICENSE) 的条款为准；上述署名要求用于保留原项目来源和作者归属，不限制该许可证授予的其他权利。

欢迎提交 Issue 和 Pull Request 共建社区。如果这个项目对你有帮助，恳求大家给本项目点个 ⭐ Star 支持一下，非常感谢！

## Star History

<a href="https://www.star-history.com/?repos=newbietan%2FCloudSSH&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=newbietan/CloudSSH&type=date&theme=dark&legend=top-left&sealed_token=W6EXioqdcb2BEJNCLBVZIvRGDUYCaxki-xY1FfDVex2S8hS-ABAc84mDRxLIx0wQLFCd3Wh_p-t4bD4yT_iPkhi0_7Aciixag0Vj0_Qsqv3Wh_pbiD6Ykw" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=newbietan/CloudSSH&type=date&legend=top-left&sealed_token=W6EXioqdcb2BEJNCLBVZIvRGDUYCaxki-xY1FfDVex2S8hS-ABAc84mDRxLIx0wQLFCd3Wh_p-t4bD4yT_iPkhi0_7Aciixag0Vj0_Qsqv3Wh_pbiD6Ykw" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=newbietan/CloudSSH&type=date&legend=top-left&sealed_token=W6EXioqdcb2BEJNCLBVZIvRGDUYCaxki-xY1FfDVex2S8hS-ABAc84mDRxLIx0wQLFCd3Wh_p-t4bD4yT_iPkhi0_7Aciixag0Vj0_Qsqv3Wh_pbiD6Ykw" />
 </picture>
</a>
