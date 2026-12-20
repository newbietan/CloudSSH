# 本机直连 · CloudSSH Local

**在运行浏览器的电脑上安装一次，不要在目标服务器上安装。** 电脑必须能直接访问目标 SSH 端口（例如处于同一局域网或已连上单位 VPN）。如果人在外网且没有到目标的路由，请使用 Cloudflare Tunnel 或跳板机。

> Install on the computer running your browser, **not** on the SSH server. Extract the matching GitHub Actions artifact, verify its SHA-256 against the build log, then run the install command below as your desktop user. Open `http://127.0.0.1:37629/`, enter the single-use pairing code there only, and independently check the SSH host fingerprint. Use `pair` to replace the browser, `status` to check the service and `uninstall` to remove it. No cloud fallback.

## 下载安装

1. 在服务器列表或连接页选择 **本机直连**，选操作系统及处理器。测试站链接指向同一次 `test` 推送的 GitHub Actions 产物，需要登录 GitHub。无直链或产物过期时，打开[近期成功的 test 构建](https://github.com/newbietan/CloudSSH/actions/workflows/deploy.yml?query=branch%3Atest+is%3Asuccess)，在 **Artifacts** 下载匹配的 `cloudssh-local-系统-架构`。测试产物保留最多 90 天，不是签名发行版。
2. 解压，在解压目录打开终端。核对仓库 `newbietan/CloudSSH`、提交、成功状态和 **Test CloudSSH Local security and build offline workspace** 步骤打印的该平台 SHA-256。包内 `SHA256SUMS` 便于检测文件损坏，不能代替独立来源认证。测试二进制未做 Apple 公证或 Windows Authenticode 签名；若系统或组织策略阻止运行，请从审核过的源代码构建，不要关闭系统保护。
3. 以当前桌面用户执行，**不用 sudo，不以管理员身份运行**。安装会复制程序到用户主目录下的 `.cloudssh-local`，注册用户登录启动项并立即启动。保留解压目录，供升级或卸载时使用。

| 平台 | 选择 | 登录项 |
| --- | --- | --- |
| macOS | Apple 芯片 `darwin-arm64`，Intel `darwin-amd64` | `~/Library/LaunchAgents/io.github.newbietan.cloudssh-local.plist`，需图形登录会话 |
| Windows | 常见 PC `windows-amd64`，ARM 设备 `windows-arm64` | 当前用户的 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` → `CloudSSH Local` |
| Linux | x86-64 `linux-amd64`，ARM64 `linux-arm64` | `systemctl --user` 的 `cloudssh-local.service`，需可用的 systemd 用户会话 |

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

4. 复制终端显示的配对码，点网页的 **打开 CloudSSH Local**，或直接访问 [http://127.0.0.1:37629/](http://127.0.0.1:37629/)。**只在这个确切的回环地址输入配对码**，不要在云端站点、聊天或工单中提交。码有效 5 分钟、成功后即废弃。允许浏览器使用本机站点的 IndexedDB。每次安装只绑定一个浏览器配置文件，多个标签可共用；新配对会撤销此前授权并关闭原有会话。
5. 输入私有 IP（IPv4 `10/8`、`172.16/12`、`192.168/16` 或 IPv6 ULA `fc00::/7`）、端口和用户名。使用密码、私钥或服务器明确允许的免认证方式。**首次登录前从管理员或服务器控制台独立核对指纹**。更换网络后相同 IP 可能对应另一台机器，不要直接接受指纹变更。

以后可收藏本机页面，登录系统后无需再启动程序或打开云站。支持多标签终端、交互认证和 SFTP（含编辑、上传下载）。本机工作区与云账户隔离，不会导入云端服务器、凭据库或已知指纹；不支持云端 Agent、分享、MCP、跳板、签发 CA 证书或云端会话恢复。关闭标签会结束该标签的 SSH 会话，后台常驻的是本机组件而非 SSH 会话。

## 维护和排障

在原解压目录运行以下命令（Windows 改用 `.\cloudssh-local.exe`）：

```sh
./cloudssh-local status     # 确认服务响应
./cloudssh-local pair       # 获取新的 5 分钟配对码，不用重复安装
./cloudssh-local uninstall  # 移除登录项、停止服务并删除本机程序和配对数据
```

- 更新：下载并核验新版，在新解压目录重新执行 `install`。升级会断开会话，请先保存工作。无静默自动更新。卸载后如需彻底清除记录，另外删除浏览器中 `http://127.0.0.1:37629` 的站点数据及下载包。
- 无法打开：检查 `status`、操作系统的登录项、自有安全策略及端口占用。若浏览器自动升级为 HTTPS，请确认地址是上述 HTTP 回环地址。不要给回环服务配置反向代理、端口映射或对外监听。不支持多用户同时抢占这个端口。
- 无法配对：检查站点存储、准确的地址和有效期；隐私浏览或清除站点数据会丢失配对。更换浏览器后请重新配对。
- 无法连接：仅接受私有 IP 字面量，拒绝域名、回环、链路本地、公网地址及项目限制的服务端口。只支持 SSH，不是通用代理。最多 8 个并发连接。先确认路由、防火墙、端口和 SSH 服务。任何错误均不会自动改用 Cloudflare。

## 安全边界

云站只提供安装指引和 `noopener noreferrer` 本机入口。组件只监听 IPv4 回环，提供自包含页面和同源 WebSocket；禁止嵌入、跨源控制、外部脚本、URL 中的凭据和任意目标参数。配对后服务保存浏览器公钥，私钥不可导出；每次连接都用新随机挑战绑定 IP 和端口，验签后才拨号。组件检查 SSH 标识、限制帧大小和读写窗口。SSH 的密钥交换、用户认证、终端和 SFTP 均在本机浏览器执行，组件不接收 SSH 登录明文。最近连接的主机、端口、用户名和已知指纹存入本机浏览器；应用不保存密码或 SSH 私钥。

这不是对恶意本机软件的隔离。具有本机用户权限、浏览器调试权限或高权限扩展的攻击者，以及被篡改的安装包，都可能控制该用户的会话。只在可信电脑和浏览器使用。端口异常被占用、组件未运行却出现登录页、主机指纹不符时，应停止输入并排查。

## 从源代码构建和验收

在仓库根目录使用项目要求的 Node.js / pnpm 与 Go 1.24+（CI 用 Go 1.26）：

```sh
pnpm install --frozen-lockfile
node scripts/build-local.mjs darwin-arm64  # 或上述任一目标；省略目标时构建六套
# 产物：dist/local/cloudssh-local-<平台>-<架构>/
(cd tools/cloudssh-local && go vet ./... && go test -race ./...)
node scripts/build-local.mjs --web
pnpm exec playwright install chromium webkit
node tests/local-ssh.mjs --webkit
```

最后一项需 macOS/Linux、`sshd` 和 `ssh-keygen`，且回环端口 37629 空闲。仅启动测试进程，生成临时 OpenSSH 密钥，测试版本将固定目标映射到临时回环 sshd，不注册登录项、不修改系统 SSH 配置。检查配对、刷新、主机指纹、Shell 与 SFTP 文件读取。发布前还需在各桌面系统实测登录启动、重启、重新配对及卸载。
