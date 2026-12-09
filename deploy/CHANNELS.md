# 招聘渠道统一部署

本地与公网使用同一套连接 API、登录弹窗、隔离 Chromium 桌面及 PostgreSQL 加密资料。
区别仅为配置和执行器位置，不再以 `NODE_ENV=production` 一概禁止登录。
生产 API 必须使用受认证的私有执行器；不得给 Web/API 容器挂 Docker socket，也不得发布 VNC/CDP。
平台身份仍须用户核对，保存后状态为 `needs_verification`，不冒充平台自动认证。
岗位发布、消息、下载和定时任务不随登录开关启用。

## 配置契约

| 配置 | 本地 | 公网 API |
| --- | --- | --- |
| `runtime.channel_connection_management`（PostgreSQL） | `true` | `true` |
| `runtime.channel_publication_enabled`（PostgreSQL） | 按验收结果启用 | 按验收结果启用 |
| `CHANNEL_DESKTOP_TRANSPORT` | `docker` 或 `remote` | `remote` |
| `CHANNEL_DESKTOP_ENDPOINT` | remote 时填回环 HTTP 或 HTTPS | 私有 HTTPS；原生同主机允许回环 HTTP |
| `CHANNEL_DESKTOP_TOKEN_FILE` | remote 时配置 | 长期秘密文件，与执行器共享 |
| `CHANNEL_CREDENTIAL_KEY_ID` | 当前密钥 ID | 当前密钥 ID |
| `CHANNEL_CREDENTIAL_KEYS_JSON_FILE` | 持久秘密文件 | 持久秘密文件，仅 API 可读 |
| `ALLOWED_ORIGINS` | 本地来源 | 逗号分隔的精确 HTTPS 来源，不带路径或尾部斜线 |

旧 `CHANNEL_CONNECTION_MANAGEMENT`、`CHANNEL_LOGIN_ENABLED`、`CHANNEL_PUBLICATION_ENABLED` 与 `CHANNEL_BROWSER_LOGIN_PILOT` 环境变量均不再控制业务开关；数据库迁移 0128 默认关闭渠道管理和发布，需通过管理员设置显式启用。
密钥、endpoint、token、容量错误导致启动/预检失败，不自动生成替代秘密。
认证 token 与资料加密主密钥必须分别生成，不得复用。

## 长期密钥与恢复

首次安装时，在秘密管理系统或权限受限目录中分别生成认证 token 和 32 字节随机主密钥。
可用 `openssl rand -hex 32` 生成 token，用 `openssl rand -base64 32` 生成主密钥。
密钥文件格式为 JSON 对象：键为密钥 ID，值为规范的 32 字节 Base64。
设置 `CHANNEL_CREDENTIAL_KEY_ID` 选择当前写入密钥；启动只读取，不创建或覆盖文件。
本地也使用这个文件，不能用 45 分钟验收脚本的进程内临时密钥代替。

轮换时保留旧键，加入新键并切换 active ID。旧资料按 envelope 中的 keyId 解密，之后保存使用新键。
确认旧键数据全部迁移并完成备份验收之前，不删除旧键。恢复数据库时必须同步恢复原 keyring。
截图和解密后的 profile 只经过私有 TLS/回环通道，不输出到访问日志；执行器不持有数据库密钥。
同一秘密禁止同时设置行内值与 `_FILE`，单密钥与 JSON keyring 也不能同时配置。

## 本地启动

准备受控数据库并按现有维护流程检查并应用全部待迁移项，先运行 `npm run db:status`；不要把历史文档中的迁移编号当成固定完整清单。
已有业务库须先备份和恢复演练，不用启动命令自动迁移。
构建 `apps/channel-desktop-agent` 镜像、contracts 和 API 后，使用上述长期配置启动现有 API。
`docker` 模式直接使用私有容器 IPC；`remote` 模式可在本机运行同一个执行器，endpoint 为 `http://127.0.0.1:4010`。
执行器入口为 `npm run channel:executor`，它不连接数据库，不启动另一个招聘网站。
运行 `npm run channel:doctor` 验证配置、镜像/执行器认证及协议；成功不等于真实平台已登录。
主站前端仍通过原有同源 `/api` 使用这一套接口，无需更换用户或另开临时测试站。

## 公网部署

1. 通过现有源码包/镜像构建 API、Worker、Web。部署前在测试库验证所有待迁移项及还原，再批准业务库维护。
2. 在专用 Linux 执行节点构建和审核桌面镜像，以不可变 `sha256` ID/digest 配置 `CHANNEL_DESKTOP_IMAGE`。
   执行器账户拥有 Docker 控制权限，等价于该节点管理员权限，必须与业务数据库和应用秘密隔离。
3. 创建专用 `internal` Docker 网络，接入运维控制的出网代理；仅代理可访问公网。
   代理必须只允许平台所需 HTTPS 域名（当前基线为 zhipin.com、zpstatic.com、img.bosszhipin.com），
   拒绝回环、RFC1918、链路本地、云 metadata、非 443 CONNECT 及其他目的地。
   DNS 重绑定、IPv6 和代理域名解析也须在出网防火墙验证。不要因资源加载失败放开整个互联网。
   生产启动会检查不可变镜像、非 root Linux 用户、内部网络和代理配置，但不能代替代理规则的真实验收。
4. 参考 `channel-executor.env.example` 和 `channel-executor.service` 安装执行器。
   从同一份已构建发布目录运行 `node --env-file=/etc/smartrecruit/channel-executor.env apps/api/dist/src/integrations/channels/automation/desktop-broker.js`。
   参考 Nginx 示例提供 TLS，并用防火墙/IP allowlist 仅允许 API 节点访问。4010 只绑定回环。
5. 在 API 配置 keyring、active key ID、私有 endpoint、token 和公网 HTTPS 来源。
   Compose 可叠加根目录 `compose.channels.yml`，用绝对路径变量 `CHANNEL_EXECUTOR_TOKEN_PATH`、`CHANNEL_CREDENTIAL_KEYS_PATH`
   只读挂载两个秘密文件；文件权限必须让容器中的 node 用户可读，而非改成全局可写。
   `CHANNEL_DESKTOP_ENDPOINT` 与 `CHANNEL_CREDENTIAL_KEY_ID` 仍在受保护的 runtime env 中设置。
6. 用同一组 Compose 参数运行 `api node scripts/check-channel-runtime.mjs`；预检通过后再重建启动 API。
   验证未授权请求、跨企业/用户访问被拒、实际扫码、保存、API 重启后的重开及取消清理。

## 容量、重启与故障

数据库预约控制整体并发；每个执行器另有 1 至 8 的上限（默认 2），每连接仍独立容器/桌面/profile。
请求绑定企业、用户、连接、session 和 generation。截图不代表身份认证；不自动重放超时点击。
单会话最长 10 分钟。正常停止确认浏览器进程退出后才导出白名单 profile 并加密入库。
网络或进程终止结果不明时保留预约/容量，不把失败当作已保存，也不因超时直接释放槽位。

已成功保存的 profile 可在 API/执行器重启后用原数据库和 keyring 重新打开；活跃登录画面本身不支持无缝迁移。
维护前应让用户保存或关闭登录窗口，再优雅停止 API，最后停止执行器。
崩溃后检查 Docker 中带 `smartrecruit.role=channel-login` 标签和 `smartrecruit-channel-<session UUID>` 名称的遗留容器。
必须确认对应容器/进程已停止，再按受控数据库维护流程处理 `channel_login_runtime_claims` 的 `recovery_required` 记录。
本版本不自动删除不明预约、不提供未鉴权的强制解锁接口，不承诺无人工干预的故障恢复或千账号容量。

## 验收边界

自动测试覆盖配置分支、长期密钥轮换、私有执行器认证、跨 scope 拒绝、容量、到期清理和保存/重开协议。
可执行 `node scripts/test-channel-deployment-isolated.mjs <PostgreSQL-bin目录>`，在自动创建的专用数据库中
验证 production 配置、真实私有 HTTP RPC、加密入库、API/执行器重建及密钥轮换。
该测试的浏览器子进程为合成测试驱动，不连接业务数据库，不代表真实平台或公网出网策略验收。
真实 BOSS 账号扫码后仍需用户完成身份核对；账号长期有效性取决于平台，不能由离线测试保证。
公网主机 TLS/防火墙/出网代理、真实账号恢复、多节点故障和资源容量须在目标服务器完成上线验收。
