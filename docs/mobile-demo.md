# 从 iPhone 开发预览版迁移到 CloudSSH 网页 App

CloudSSH 现在通过浏览器提供移动端。设备上的图标打开你部署的 HTTPS 首页，登录后使用与桌面网页相同的账号和服务器。无需 Xcode、签名、扫码或单独的移动端账号。

## 安装与使用

1. 打开自己实例的 HTTPS 首页。在 iPhone、iPad 或 Android 上，登录页和已登录用户的「更多」菜单提供「安装 CloudSSH」。电脑端不显示这个入口；已在独立窗口中打开时也会隐藏。
2. **iPhone / iPad** 在 Safari 点「共享」→「添加到主屏幕」。如果系统提供「作为网页 App 打开」，请开启后点「添加」。找不到入口时可在共享菜单底部编辑操作。详见 [Apple 指南](https://support.apple.com/zh-cn/guide/iphone/iphea86e5236/ios)。
3. **Android** 在 Chrome 点「安装 CloudSSH」，按系统提示确认。若浏览器未提供安装弹窗，在浏览器菜单中选择「添加到主屏幕」或「安装应用」。支持安装的桌面浏览器可从地址栏的安装图标安装。
4. 从新图标打开 CloudSSH。首次使用可能需要重新登录。即使安装时打开了其他页面，应用清单中的启动地址始终为本站根路径。每个自托管域名独立安装和登录。

终端、SFTP 和远程桌面需要联网。移动系统可能暂停或回收后台页面，长时间任务建议在服务器上使用 tmux 等会话管理工具。移动网页和独立窗口从后台返回列表时会复核当前身份并刷新服务器资料。正在编辑或使用终端时不会为此重载页面。更多触控操作见[移动端交互说明](mobile-ux.md)。

## 旧版用户升级前

- 核实需要保留的服务器已保存到网页账号。仅存在原生 App 中的档案、钥匙串内容和下载文件不会自动迁入网页，请在移除旧 App 前自行核对和保留。
- 旧版手机可以直接连接服务器。网页版使用部署的 Worker 发起 SSH 连接，只有手机本地网络能到达的地址可能无法使用。请先在网页验证常用线路。
- 如果希望提前撤销设备，在旧版本网页的「移动设备」里解除绑定。旧版的全局停用开关同时关闭查看和撤销入口，不能用它清除旧绑定。升级后原生客户端无法继续访问云端。
- 撤销授权不能终止已建立的手机直连，也无法收回已交付的凭据。若设备遗失或凭据已泄露，请另行终止有关会话并轮换凭据。

## 维护者升级说明

请提前告知试用者并留出迁移时间。旧版仍在运行时可先在现有边缘策略中暂停新配对请求，保留设备查看与撤销。升级采用完整切换，部署新 Worker 后没有继续配对或同步的兼容期。

- 保留 `wrangler.toml` 中的 `v5` 历史，追加 `v6` 删除原生开发预览专用的 `MobileAuthDO`。该迁移会永久删除该类的配对和授权数据。回退前端不能恢复这些记录。不要删除整个 Worker。账号、云服务器、网页快捷键、Windows 连接器和分享设备身份独立保留。参见 [Cloudflare 的删除迁移说明](https://developers.cloudflare.com/durable-objects/reference/durable-object-class-migrations-legacy/#delete-migration)。
- 原有 `MOBILE_API_ENABLED` 已失效，部署无需新增环境变量。旧客户端请求 `/api/mobile/*` 返回 HTTP 410。网页快捷键仍使用 `/api/user/mobile-shortcuts`。
- 保持整个域名的 HTTPS 和既有 Cloudflare Access 策略。无需为清单、图标和 Service Worker 设置登录绕过。反向代理必须原样转发 `/manifest.webmanifest`、`/sw.js`、`/pwa/*.png`，不能把它们重写到首页。
- 正常构建使用仓库中的 PNG。更新图形时才需安装 Playwright Chromium 并运行 `node scripts/generate-pwa-icons.mjs`，随后运行 `pnpm run build:frontend`。无需单独托管静态站点。
- 离线页保存在 Service Worker 脚本内。它只在无查询参数的首页导航发生网络错误时显示重试按钮。登录重定向、HTTP 错误和页面隔离头原样保留。Service Worker 不缓存网页、API、服务器列表或终端输出。安装功能不改变现有网页的本地偏好、可选凭据记忆及站点数据策略。

## English

Open the HTTPS home page of your own deployment. On iPhone or iPad, use Safari’s **Share → Add to Home Screen**, enable **Open as Web App** if offered, and tap **Add**. On Android, use **Install CloudSSH** or Chrome’s **Add to Home screen** menu. You may need to sign in again. The offline page can retry a failed launch. Remote sessions need a connection and the OS can suspend background pages.

Before upgrading, check that the web account contains all required hosts. Save any local-only profiles and files from the native preview separately. Verify network reachability through the Worker, especially for hosts previously reachable only from the phone. Revoke any devices early in the old web interface if needed. Previously delivered credentials and established direct connections are outside the scope of revocation.

Announce the change before deployment. Migration `v6` permanently removes the preview’s device registrations while preserving user accounts, server profiles, mobile keyboard shortcuts and Windows connector registrations. Old native routes return HTTP 410. Keep the existing Access policy and forward the manifest, service worker and PNG paths to the Worker.
