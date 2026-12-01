# CloudSSH for iPhone：设备绑定与云同步

CloudSSH App 本机档案不依赖云端。首次需要云端同步时，先在 CloudSSH 网页登录现有账号，再给手机绑定一次。绑定授予访问**该实例、该账号**云端数据的权限，不是实例管理员权限，也不会取得别人的数据、Cloudflare 环境 Secrets、加密根密钥或浏览器会话。无需在 App 另设账号、重新输密码，或逐台批准使用保存的连接凭据。

## 试用

1. 用隔离 Cloudflare 测试实例部署此开发树及 `v5` Durable Object SQLite 迁移。GitHub 或管理员密码登录沿用原部署设置。**不用新增 Cloudflare 变量。** `MOBILE_AUTH` 已在生产和 `test` 配置绑定；测试实例不会读取生产数据库。不要关闭站点 Access 或 HTTPS 校验来测试。
2. 在 Xcode 使用原 Bundle ID 和签名覆盖安装 `CloudSSH-Mobile/iOS/CloudSSHMobile.xcodeproj`。网页进入「移动设备 → 绑定设备」，手机进入「云服务器」，用相机或相册识别二维码。只有 iOS/iPadOS 网页显示「在本机打开 CloudSSH」；若正在同一台已安装 App 的设备上浏览，可点它跳过扫码。桌面端始终用二维码，即使窗口很窄。
3. 在 App 确认实例地址。把 App 显示的六位数字输入网页并确认；返回 App 后自动读取云档案。另一部手机独立生成二维码。已经绑定的手机不能为他人签发新绑定；普通 Web 登出不等于设备解绑。
4. 试用 SSH：从已在网页核对指纹、手机网络可达的密码（含空密码）或 `none` 直连档案发起连接，测试 Shell 和 SFTP 下载/导出。手机直接连接服务器，不经 Worker 转发。长按 SSH 卡片可编辑名称/标签；另一个设备或网页先修改时，拒绝旧版本覆盖。Windows 档案和云端命令片段可查看；此版本**不能在 iPhone 打开 Windows 桌面**。同步发生在打开云服务器、回到前台及主动刷新时，不在后台常驻。
5. 在网页解除第一部手机，刷新应立即被拒绝，第二部不受影响。App 内解除或清空数据先删除本机授权；离线时网页可能保留旧设备记录。验证删除 App 后重装需要重新扫码；iOS 的「卸载 App」（保留数据）不等于「删除 App」。解绑不删除独立本机档案、不撤回导出的文件/已交付的密码，也不由 Worker 强行终止已建手机直连 TCP。

可选设 `MOBILE_API_ENABLED=false` 暂停所有移动入口，不改现有 Web 功能；这不是取消已有绑定。站点级 Cloudflare Access 首版不支持，原有边缘策略保持不变。

## 协议与资源边界

- 网页管理端用已有 Cookie、当前账号和严格同源写请求。二维码仅含规范 HTTPS Origin 和 256 位一次性码，有效期 3 分钟。QR 在前端本地绘制，不向外部服务传配对码。扫码证明持有 P-256 私钥，锁定本次请求的一个设备候选；网页提交手机屏幕显示的六位数字后，DO 原子注册。旧浏览器登录 Demo 的记录不能升级为绑定。
- App 不持有可单独使用的 Bearer 或 Web Cookie。每个请求签名绑定 Origin、HTTP 方法、路径和查询、设备 ID、时间、随机 nonce 与原始请求体 SHA-256；DO 独立核对当前账号/设备/凭据代际并原子消费 nonce。撤销删除设备记录与待用凭据请求；异步数据/密封结果送出前再核对。解绑不会撤销在解绑前已经提交的修改；GitHub allowlist、管理员密码代际和部署模式仍有效。
- iPhone 使用 Secure Enclave 非导出密钥；Keychain 内的绑定记录还受不参与备份、随 App 数据删除的安装密钥保护。App 不把云凭据写入本机档案，也不持久化已读云目录；本机选存的 SSH 密码在独立设备钥匙串中，不能被一个云解绑删除。设备离线、删除 App 等情况没有可靠的服务端系统通知；旧记录仅保留在管理列表，重装不能继续使用，可手动删除。
- `GET /api/mobile/v1/me`、`GET /servers` 每页至多 40 条 SSH，`PUT /servers/:id` 仅更新名称与标签并用 `editRevision` 防止覆盖。`GET /data/…` 是独立白名单：RDP 档案、命令片段、主题、快捷键、主机指纹、AI 配置摘要、工作历程/知识、MCP 元数据/活动、分享及审计。它不把设备签名接入 Web 登录中间件，不转发任意内部路由，不批量读取连接密码或私钥；本人工作记忆沿用网页可见范围，可能含用户保存在知识项中的内容。iPhone 界面当前只覆盖 SSH/Windows 目录、SSH 名称/标签编辑、片段查看和支持的 SSH 直连。
- SSH 的 `/grants/challenge` 与 `/grants/redeem` 单目标、短时、单用。已核验的直连 RDP 的 `/rdp/:id/connection` 也有绑定当前修订的加密登录合同，不签发 Worker 桌面票据。两者由本人 UserDBDO 按临时 P-256 公钥使用 HKDF-SHA-256/AES-GCM 封装；清单只有元数据。目标、修订或指纹不符即拒绝。RDP 合同测试通过不等于本机 RDP 引擎已接通，私钥、跳板和 Tunnel 等也还有独立的实现及验收。

## Cloudflare Access 后续路线

| 路线 | 用户与部署成本 | 建议 |
| --- | --- | --- |
| [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/) | 管理员为现有 Self-hosted Access 应用启用并精确登记原生回调；首次通过原 IdP（常能复用系统浏览器会话），令牌有效时 App 在后台刷新。不要求用户提供 Service Token。 | 通用 Access 下一阶段首选。验证 `ctx.access` 对该入口的账号和应用 `aud`、刷新/改策略、扫码及 `401` 行为。边缘 `Authorization: Bearer` 与 CloudSSH 设备签名使用不同字段，必须核对同一账号，不能互相代替。不能保证管理员要求重新认证时仍然零交互。 |
| [已托管的 Cloudflare One Client](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/client-sessions/) | 企业手机已入网且有合适的 Gateway/Access 会话策略时，可复用既有设备准入；不为普通用户新增 VPN 安装或注册。 | 只支持在原生 `URLSession` 和受保护 API 实证已通过的拓扑。安装 WARP 本身不会绕过 Self-hosted HTTP Access 的令牌检查。 |
| [管理员预配每设备 mTLS](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/mutual-tls-authentication/) | 企业 MDM 可以下发单设备证书，用户不用手填；要承担 CA、证书轮换/撤销及计划费用（Access mTLS 不在免费计划）。 | 只适合已有设备管理的部署；证书只过边缘，仍要 CloudSSH 账号绑定。不打包或共享长期 Service Token，不添加 Bypass。 |

## 本地回归

- `node scripts/test-mobile-demo.mjs` 通过隔离 HTTPS Workerd 与真实 SQLite DO 验证两部设备、实际档案、同步冲突、加密凭据、旧请求重放和逐设备撤销。不加载项目本地 secrets，不部署。
- `pnpm exec vitest run tests/worker/mobile-{demo,auth-proof,discovery}.test.ts` 验证 GitHub 账号数据库隔离、错误/过期/撤销路径、RDP 凭据合同和签名。
- `pnpm exec playwright test tests/e2e/mobile-devices.spec.ts` 验证网页二维渲染、核对及管理；`swift run MobileChecks` 验证跨端签名/加密、安装密钥防重装复用、原生 SSH/SFTP 回环。相机权限、同机回跳和实际 iPhone 的 Secure Enclave/重装需真机验收。
