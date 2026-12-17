# BOSS 本机登录

## 运行方式

Windows 或 macOS 用户在自己的交互式桌面运行本机 Web、API 和仓库内的 `boss-agent-cli`，然后从本机 Web 登录优渥并打开「招聘渠道」。独立浏览器由同一台电脑上的 API 启动，不需要 Docker 登录执行器。不要从远程服务器、Windows 后台服务或另一位同事的隧道启动该模式。

| 设备 | 可运行的流程 |
| --- | --- |
| Windows | 使用仓库内 CLI 的 `.venv/Scripts/boss.exe`，以桌面用户运行 API。目录建议放在该用户的 `%LOCALAPPDATA%` 下，并检查 Windows ACL。 |
| macOS | 使用目标架构的 Python 和 CLI，入口为 `.venv/bin/boss`。在登录中的桌面会话运行 API，账号目录建议放在 `~/Library/Application Support/SmartRecruit/` 下，权限设为 `0700`。需在目标 Mac 验收。 |
| iOS / Android | 手机可用 BOSS App 扫描桌面窗口的二维码。手机网页不能启动这套桌面 API/CLI，也不会取得桌面上的 BOSS 登录资料。手机网页发起或接管已配对电脑的授权不是当前功能。 |

## 桌面试点配置

1. 按项目常规步骤配置本机 API 的 PostgreSQL、认证及运行密钥。使用试点数据库，应用迁移至 `0132` 或更新版本，启用渠道连接管理和 BOSS 渠道。只测试登录时不需要启用岗位发布或消息。不要把生产数据库连接串、角色或密钥分发到用户电脑。
2. 在 `boss-agent-cli` 目录执行 `uv sync --all-extras` 和 `uv run patchright install chromium`。使用与仓库版本配套的依赖。预先创建私有、可写的长期数据根目录，只允许执行账户和获授权管理员访问；不使用仓库、临时目录或云盘同步目录。
3. 在用户自己的环境中配置以下值。两个 BOSS 路径都必须是实际绝对路径，不展开 `~` 或 `%LOCALAPPDATA%`；Windows、macOS 路径示例见 `.env.example`。密钥使用独立的持久 keyring，不随每次启动重新生成。

```dotenv
HOST=127.0.0.1
PORT=3100
WEB_HOST=127.0.0.1
WEB_PORT=5180
WEB_API_TARGET=http://127.0.0.1:3100
CHANNEL_DESKTOP_TRANSPORT=boss-cli
```

在源码根目录构建并检查：

```sh
pnpm --filter @smartrecruit-pro/api build:production
pnpm --filter smartrecruit-pro-web build
node --env-file=.env scripts/check-channel-runtime.mjs
```

要把配置留在 PostgreSQL，先给这台电脑的 API 设置独立的 `CHANNEL_LOGIN_CONFIG_INSTANCE`（例如 `desktop-01`），保留原渠道密钥，在同一套本机环境执行 `node --env-file=.env scripts/import-channel-login-config.mjs` 预检，加 `--apply` 才会写入。再运行 Doctor，确认 `configurationSource=postgresql` 和 `ready=true`，然后重启 API。技术细节与回退见 [渠道登录数据库配置](channel-login-postgres-config.md)。

在同一个桌面用户的两个终端分别运行 `node --env-file=.env apps/api/dist/src/index.js` 与 `node --env-file=.env scripts/serve-web-production.mjs`，用该电脑访问 `http://127.0.0.1:5180`。两个监听都只绑定回环；不要将本机端转发给公网，也不要公开浏览器调试端口。

## 保存、复用与验收

- 登录后核验 BOSS 招聘者和公司身份。API 自动保存核验结果，不依赖登录网页继续轮询。账号目录按企业、优渥用户、渠道和连接隔离；数据库保存加密的账号引用和绑定，不接收 CLI 的 Cookie 或整个浏览器目录。
- 同一台电脑、同一连接、同一数据根目录与密钥下，重启后先验证旧登录态。BOSS 会话失效、撤销或要求复验时仍须重新授权；换电脑不复制登录资料。取消只丢弃待保存的临时资料，不覆盖已绑定账号的资料。
- 用本人测试账号验收：点击登录只在本机打开独立窗口；扫码后切到后台，返回仍显示已保存；重启本机 API 后从同一连接重开，有效登录态不再扫码；换另一个测试用户验证看不到也不能复用前一个账号。分别在 Windows 和 macOS 做真实验收。
- 若需手机通过公网网页发起桌面登录，需要新增设备注册、用户确认配对、撤销与短时授权。桌面连接器应主动连接云端，云端只传递绑定到用户、企业和设备的授权请求及结果，不上传登录资料或公开本机 API。
