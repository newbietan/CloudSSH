# 本地设备 · CloudSSH Local

**在运行浏览器的电脑上安装一次，不要在目标服务器上安装。** 电脑必须能直接访问目标 SSH 端口（例如处于同一局域网或已连上单位 VPN）。如果人在外网且没有到目标的路由，请使用 Cloudflare Tunnel 或跳板机。

> Install once on the desktop running your browser, **not** on the SSH server. Verify and extract the matching build, run `install` without a site argument, then select **Add Server → Local Devices**. Compatible deployments share the same local service without pairing. Use only trusted sites, check the SSH host fingerprint before signing in, and use `uninstall` to remove the login item and app.

## 下载安装

1. 在桌面端打开 **添加服务器 → Linux → 网络连接 → 本地设备**（匿名模式在连接页选择 **本地设备**），允许浏览器的本地网络访问请求。首次安装时选择操作系统及处理器。iOS、iPadOS 和 Android 没有对应的组件，默认隐藏入口。测试站链接指向同一次 `test` 推送的 GitHub Actions 产物，需要登录 GitHub。无直链或产物过期时，打开[近期成功的 test 构建](https://github.com/newbietan/CloudSSH/actions/workflows/deploy.yml?query=branch%3Atest+is%3Asuccess)，在 **Artifacts** 下载匹配的 `cloudssh-local-系统-架构`。测试产物保留最多 90 天，不是签名发行版。
2. 解压，在解压目录打开终端。核对仓库 `newbietan/CloudSSH`、提交、成功状态和 **Test CloudSSH Local security and build offline workspace** 步骤打印的该平台 SHA-256。包内 `SHA256SUMS` 便于检测文件损坏，不能代替独立来源认证。测试二进制未做 Apple 公证或 Windows Authenticode 签名；若系统或组织策略阻止运行，请从审核过的源代码构建，不要关闭系统保护。
3. 以当前桌面用户执行，**不用 sudo，不以管理员身份运行**。安装会复制程序到用户主目录下的 `.cloudssh-local`，注册用户登录启动项并立即启动。保留解压目录，供升级或卸载时使用。

| 平台 | 选择 | 登录项 |
| --- | --- | --- |
| macOS | Apple 芯片 `darwin-arm64`，Intel `darwin-amd64` | `~/Library/LaunchAgents/io.github.newbietan.cloudssh-local.plist`，需图形登录会话 |
| Windows | 常见 PC `windows-amd64`，ARM 设备 `windows-arm64` | 当前用户的 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` → `CloudSSH Local` |
| Linux | x86-64 `linux-amd64`，ARM64 `linux-arm64` | `systemctl --user` 的 `cloudssh-local.service`，需可用的 systemd 用户会话 |

安装命令不接受站点地址。多个兼容的 CloudSSH 部署可以共用一份组件，不需要配对码或切换绑定。浏览器可能按站点分别请求本地网络访问权限。

macOS / Linux（先确认摘要与该次构建日志相符）：

```sh
shasum -a 256 ./cloudssh-local  # Linux 也可用 sha256sum ./cloudssh-local
chmod +x ./cloudssh-local
./cloudssh-local install
```

Windows PowerShell：

```powershell
Get-FileHash .\cloudssh-local.exe -Algorithm SHA256
.\cloudssh-local.exe install
```

4. 返回 **本地设备**，点击 **重新检测**。浏览器能访问组件时，直接显示本机连接表单，无需另行注册浏览器。
5. 输入私有 IP（IPv4 `10/8`、`172.16/12`、`192.168/16` 或 IPv6 ULA `fc00::/7`）、端口和用户名。使用密码、私钥或服务器明确允许的免认证方式。**首次登录前从管理员或服务器控制台独立核对指纹**。浏览器记下指纹后，连接同一 IP 和端口会自动核验，一致就不再询问。更换网络或 DHCP 重新分配地址后，同一 IP 可能对应另一台机器，不要直接接受指纹变更。

关闭添加服务器面板也会关闭其中的会话。支持多标签终端、交互认证和 SFTP（含编辑、上传下载）。本机工作区与云账户隔离，不会导入云端服务器、凭据库或已知指纹；不支持云端 Agent、分享、MCP、跳板、签发 CA 证书或云端会话恢复。关闭标签会结束该标签的 SSH 会话，后台常驻的是本机组件而非 SSH 会话。

## 浏览器保存与展示

- 默认不保存密码、私钥或普通连接历史。本地设备与匿名页共用同一套连接表单与 **记住设备** 保存逻辑：可选的**服务器名称**与**标签**输入框常驻显示，即使不勾选记住凭据也会在切换认证方式或本次终端标签页中保留所填名称与标签；勾选 **记住设备** 后会在同一标签中提示共用浏览器的风险，并将提交按钮切换为 **保存设备并连接**。首次成功进入 SSH Shell 才会写入；拒绝指纹、取消或认证失败不会创建或替换旧记录。免认证设备可以只保存连接信息。
- 浏览器自动为每条记录生成不可导出的 AES-256-GCM 加密密钥，无需另设口令。已保存的本地设备与匿名设备统一复用服务器卡片样式展示（同排高度与按钮尺寸与其他服务器卡片保持一致），并在右上角标注 **本地设备** 角标；**添加服务器 → 本地设备** 面板专注新建连接，不再重复展示已保存卡片；进入本地终端会话后自动隐藏外层弹窗标题栏，与公网终端页保持一致。原本带口令的 SSH 私钥只保存原始加密文件，每次使用仍需输入**私钥自身的口令**，不保存口令或解锁后的私钥。
- 点击卡片名称可以只填入连接信息，不回填凭据明文；点击 **连接** 直接发起登录；点击 **编辑** 支持修改名称、标签、主机地址、端口、用户名、认证方式（密码 / 私钥 / 免认证）与登录凭据（匿名页还可修改区域偏好）：默认不回填原密码或原私钥，留空即保留原凭据，支持勾选「设为空密码」或选择新私钥文件；仅修改名称、标签或区域时不解密或重写已存密文与密钥，修改连接目标、认证方式或凭据时同事务以新 AES-256-GCM 密钥重新封装，若与已有记录目标冲突会先弹窗确认替换；点击 **删除** 经二次确认后同事务删除密文与浏览器密钥（不清除主机指纹）。
- 用户空间不再单独展示「此浏览器」只读分组，而是在服务器筛选栏保留原有搜索、标签与多维时间/名称排序的同时，新增 **显示本地设备** 开关（默认关闭）。打开开关后：同源匿名保存的设备卡片与云端服务器卡片同网格展示并参与搜索、标签和排序；桌面端同时按需探测并嵌入回环 `/devices` 隔离卡片帧展示局域网设备（关闭开关不探测组件，移动系统隐藏局域网入口）。历史版本在匿名页勾选记住凭据的记录会自动迁移到浏览器加密库，未勾选保存的普通最近历史不再导入。
- **同一浏览器配置文件、同一站点下的其他人也能使用已保存的凭据连接。** 退出云账号不会清除它们。请只在个人设备上保存，另行备份原始私钥。不同站点虽然能共用组件，但不会共用已保存的本机凭据。浏览器的存储分区、隐私窗口和清理站点数据会影响可用性；卸载组件不会自动清理浏览器数据。

## 维护和排障

在原解压目录运行以下命令（Windows 改用 `.\cloudssh-local.exe`）：

```sh
./cloudssh-local status     # 确认服务响应
./cloudssh-local uninstall  # 移除登录项、停止服务并删除本机程序
```

- 升级：若显示「请更新本地组件」，先结束现有会话，下载并核验新版，在解压目录重新执行无参数的 `install` 即可原地升级。
- **约每 12 秒重连**：部分旧组件在准备 SSH 连接时丢失首次心跳，即使已经登录也会提示「原连接已失去响应」。请升级本地组件并刷新页面，仅更新网页无法修复旧组件内置的 SSH 引擎。若仍有掉线，再检查局域网路由、VPN 分流和服务器日志。
- **需重新保存**：旧版由独立口令保护的凭据无法自动迁移。选择设备，重新输入登录密码或导入原私钥，勾选保存并连接。确认替换后仍需 SSH 登录成功才会覆盖旧记录。浏览器密钥丢失或损坏时也需要重新提供原凭据，不会自动改用空密码或未加密存储。
- 未检测到：检查 `status`、系统登录项、端口占用、浏览器本地网络权限和安全策略。支持 HTTPS 部署和本机开发来源（HTTP localhost 或 127.0.0.1）。部分浏览器会阻止 HTTPS 页面访问 HTTP 回环或拒绝嵌入，建议使用支持本地网络访问的桌面 Chromium。不要关闭浏览器保护或给回环服务配置端口映射、反向代理或对外监听。
- 无法连接：仅接受私有 IP 字面量，拒绝域名、回环、链路本地、公网地址及项目限制的服务端口。只支持 SSH，不是通用代理。最多 8 个并发连接。先确认路由、防火墙、端口和 SSH 服务。任何错误均不会自动改用 Cloudflare。

## 安全边界

CloudSSH 只在用户选择本地设备或打开用户空间 **显示本地设备** 开关后，才向固定的 `http://127.0.0.1:37629/` 发起无凭据 HEAD 检测。检测不返回账户或连接参数，也不授权 SSH。组件不识别项目或长期绑定域名：短时记录发起检测的来源，以精确 CSP 限制当前表单与卡片帧的祖先链，禁止多层嵌套。**任何符合条件的站点都可能请求展示表单或设备卡片，展示不代表该站点可信。** 只从你信任的站点发起连接，防范伪造或遮盖表单。

云站与内嵌页只同步语言、内置主题和布局，父页面不能通过消息设置目标、读取凭据或操作终端。组件只监听 IPv4 回环，控制接口和 WebSocket 不对跨源网页开放。由本机表单或 `/devices` 卡片帧的用户操作发起连接，每条连接生成临时不可导出的签名私钥，只允许向本机同源接口提交一次与当前随机挑战对应的公钥；验签绑定的 IP 和端口后才拨号。组件检查 SSH 标识、限制帧大小和读写窗口。SSH 密钥交换、用户认证、终端和 SFTP 均在本机浏览器执行，组件不接收 SSH 登录明文。已知指纹存入本机浏览器，可能按顶层站点隔离。表单默认不回填历史目标。

可选凭据保存在各自来源的 IndexedDB（局域网设备在回环来源 `cloudssh-local-vault`，匿名设备在站点来源 `cloudssh-anonymous-vault`）。每次保存凭据都用 Web Crypto 生成新的不可导出 AES-256-GCM `CryptoKey` 和随机 IV，认证版本、来源、IP/主机、端口、用户名、认证方式和记录时间。密钥对象与密文分表、同事务写入或删除；仅修改名称、标签或区域时只更新非敏感元数据并校验版本，不解密或重写密文与密钥；修改主机、端口、用户名、认证方式或凭据时同事务以新密钥与新 IV 重新封装并清理旧键。只有凭据内容加密；不可导出只是浏览器 API 的限制，不等于硬件保护，也不防同源恶意脚本或整个浏览器配置文件被接管。`/devices` 帧内展示局域网设备卡片并在回环来源内完成完整编辑、删除与连接；父页只管理布局与显示偏好，不向回环来源传递搜索词或标签筛选条件，也不接收局域网设备清单。兼容旧站点的只读回环页 `/saved` 仍保留，只读取索引主键，不读取密文、不创建连接表单，CSP 额外禁止网络连接和 Worker。

这不是对恶意本机软件的隔离。具有本机用户权限、浏览器调试权限或高权限扩展的攻击者，以及被篡改的安装包，都可能控制该用户的会话。只在可信电脑和浏览器使用。端口异常被占用、组件未运行却出现登录页、主机指纹不符时，应停止输入并排查。

## 从源代码构建和验收

在仓库根目录使用项目要求的 Node.js / pnpm 与 Go 1.24+（CI 用 Go 1.26）：

```sh
pnpm install --frozen-lockfile
node scripts/build-local.mjs darwin-arm64  # 或上述任一目标；省略目标时构建六套
# 产物：dist/local/cloudssh-local-<平台>-<架构>/
(cd tools/cloudssh-local && go vet ./... && go test -race ./...)
pnpm run build:frontend
node scripts/build-local.mjs --web
pnpm exec playwright install chromium webkit
node tests/local-ssh.mjs --webkit
```

最后一项需 macOS/Linux、`sshd` 和 `ssh-keygen`，且回环端口 37629 空闲。仅启动测试进程，生成临时 OpenSSH 密钥，测试版本将固定目标映射到临时回环 sshd，不注册登录项、不修改系统 SSH 配置。检查本机页面和多个 Chromium HTTPS 站点的免配对连接、刷新、三种认证方式的保存提示、主机指纹首次确认与变更拦截、跨心跳超时窗口的 Shell 保持与 SFTP 文件读写，以及免额外口令连接、原私钥口令校验、隔离清单和删除。登录密码的保存、旧记录替换和密钥丢失流程用独立测试 Worker 模拟，不更改系统账号。发布前还需在各桌面系统实测登录启动、重启、升级及卸载。
