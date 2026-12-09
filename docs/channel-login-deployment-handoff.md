# 招聘渠道网页登录执行器部署交接

> **核对日期：2026-12-08。** 已在本机 PostgreSQL 17.11 的独立临时实例完成渠道部署隔离验收，包括实际预检 CLI、认证 RPC、加密保存、登录服务/执行器对象重建及密钥轮换。详细证据与边界见第 9 节。本文是部署操作交接，不代表已在公网执行，也不替代目标服务器验收和生产变更审批。

## 0. 接手人先看

此次交付解决的是“企业用户能添加渠道连接、打开交互登录界面、保存并重新打开浏览器资料”。不需要招聘网站开放 API；账号持有人仍须自行扫码、完成验证和授权。

| 组件 | 是否需要 | 交接要求 |
| --- | --- | --- |
| Web、API | 必需 | 与已批准版本一致；使用根目录 `compose.production.yml` 时，后端来自根 `Dockerfile` 的 `backend` target |
| PostgreSQL | 必需 | 复用现有业务库；先备份并演练恢复，按数据库发布流程核对迁移，不另建空库替换业务库 |
| Worker | 平台原有组件 | 保持现有部署；不是渠道登录 broker，不因新增登录入口另开 Worker |
| Linux 执行节点 | 必需 | Node 22（仓库镜像所用主版本）、Docker Engine、systemd；生产浏览器必须为 Linux 非 root 镜像 |
| desktop-broker | 必需 | 执行节点的 Node 常驻服务；仓库给出 systemd 模板，不是 Compose 中现成的容器服务 |
| Chromium 桌面镜像 | 必需 | 每个会话按需创建容器；使用审查过的不可变 digest |
| 私有 TLS、出网代理 | 必需 | Nginx 提供私有入口；出口代理需运维提供并验证策略，仓库没有一键部署代理的完整编排 |
| Redis、OCR、语音服务 | 非此登录链路新增依赖 | 按原平台功能保留，不为解决登录按钮缺失盲目开启 |

**顺序：**确认版本和备份 -> 建立候选环境并核对迁移 -> 部署执行节点与网络 -> 配置候选 API -> 管理端启用渠道 -> 预检 -> 实际扫码/恢复验收 -> 批准后切换流量。

本文第 5 节 Compose 命令只针对根目录生产方案；不要与旧 `deploy/docker-compose.yml` 或 ModelScope 配置混用。已有部署采用其他编排时，应对照等价配置逐项落实，而不是另外启动第二套业务数据库。

## 1. 目标与边界

目标是开放企业用户为自己的 BOSS 直聘账号创建连接、扫码登录，并将已保存的浏览器资料加密存入 PostgreSQL。登录不是 BOSS 官方 API，也不等于岗位发布已启用。

- 渠道总开关 `runtime.channel_connection_management` 控制用户侧连接管理。
- 后台 BOSS 渠道 `CHANNEL_BOSS_ENABLED` 决定 BOSS 是否出现在用户可选渠道中。
- 登录按钮还要求 API 启动时成功创建登录服务，并且能力接口报告 `loginEnabled=true`。
- 岗位发布由 `runtime.channel_publication_enabled` 单独控制；只需要网页登录时不要为此打开发布。
- 浏览器资料加密密钥不是 PostgreSQL 加密，也不是执行器 Token；三者用途不同，严禁复用。
- 本次只部署登录。不要顺便开放岗位发布、消息、简历抓取、下载或定时操作。

## 2. 正确的生产拓扑

```text
用户浏览器 --HTTPS--> 招聘 Web/API
                         |
                         | 私有 HTTPS + Bearer Token
                         v
              执行节点 Nginx (TLS、来源 IP allowlist)
                         |
                         | loopback HTTP :4010
                         v
              desktop-broker Node 服务 (systemd)
                         |
                         | 本机 Docker CLI / 私有 IPC
                         v
              每个登录会话一个临时 Chromium 容器
                         |
                         | 仅允许指定域名的 HTTPS 出站代理
                         v
                      BOSS 网站

API ---------------- PostgreSQL
 |                      会话资料密文、运行预约和审计记录
 +--不连接执行器宿主机 Docker socket
执行器不连接 PostgreSQL、不持有资料加密密钥
```

生产方案中，**常驻 broker 是专用 Linux 执行节点上的 Node/systemd 服务**，不是仓库 Compose 里的常驻 executor 服务。`apps/channel-desktop-agent/Dockerfile` 构建的是每次登录按需启动的隔离浏览器镜像。仓库的 `compose.channels.yml` 只是 API 的秘密文件挂载 overlay，不会部署 broker 或浏览器容器。

API 与执行节点可分别由 Compose/主机服务运行。执行节点上的 broker 只绑定 `127.0.0.1:4010`，由本机 Nginx 提供私有 TLS 入口；防火墙及 Nginx allowlist 只允许 API 节点访问。不要将 4010、VNC、CDP、浏览器调试端口或 Docker socket 暴露到公网。

## 3. 上线前由负责人准备

1. **发布版本**：选定同一个不可变版本，确认 API、broker 和浏览器镜像来自该版本；记录 Git SHA、API/Web 镜像 digest、构建时间。先在隔离测试库应用迁移并演练恢复。不要在生产直接运行启动即迁移。
2. **数据库备份**：做 PostgreSQL 备份并验证可恢复。备份应包含渠道连接、加密资料、运行预约及审计记录；备份不得放进 Git 或发到聊天工具。
3. **专用 Linux 执行节点**：建议独立于 API/数据库主机。安装受支持的 Node.js、Docker Engine、Nginx 和 systemd。执行器服务账户需要运行 Docker 的权限，该权限实质上等同节点 root；节点必须与业务数据库和 API 秘密隔离。
4. **网络与出口代理**：创建专用 Docker `internal` 网络及运维控制的出站代理。代理只允许经验证确有需要的 BOSS 域名 HTTPS（当前策略基线：`zhipin.com`、`zpstatic.com`、`img.bosszhipin.com`），阻止其他域、回环、RFC1918、链路本地、云 metadata、非 443 CONNECT。还需检查 DNS 重绑定、IPv6 和代理自身的解析/访问策略。不要以“页面打不开”为由放开任意互联网访问。
5. **DNS/TLS/防火墙**：为执行器私有入口准备 API 可解析的内网域名和有效 TLS 证书。只允许 API 节点源 IP 到 Nginx 443；Nginx 反代到本机 `127.0.0.1:4010`。不要关闭证书校验。
6. **BOSS 账号负责人**：安排账号持有人在浏览器中亲自扫码、确认平台身份和授权。自动化测试不代表真实平台认证，账号风控和会话时效由平台决定。

## 4. 秘密材料与配置

由部署负责人使用秘密管理系统或权限受限文件分别生成，禁止把真实值贴到工单、聊天、命令历史或 Git：

- `CHANNEL_DESKTOP_TOKEN`：API 与 broker 共享的高熵 bearer token，至少 32 个非空白字符。可按仓库示例使用 `openssl rand -hex 32`。
- `CHANNEL_CREDENTIAL_KEYS_JSON`：只给 API 的长期资料加密 keyring。格式为 JSON 对象，值是规范 Base64 的 32 字节密钥，例如 `{ "channel-v1": "<base64-32-byte-key>" }`。示例密钥生成：`openssl rand -base64 32`。
- `CHANNEL_CREDENTIAL_KEY_ID`：必须是 keyring 中当前写入密钥的 ID，例如 `channel-v1`。
- `AI_CONFIG_ENCRYPTION_KEY`：平台已有配置加密主密钥，API/Worker 必须沿用原值；渠道设置中的秘密由它解密。它与浏览器资料 keyring 不是同一个密钥。
- `CHANNEL_DESKTOP_ENDPOINT`：API 可访问的执行器 HTTPS origin，例如 `https://executor.internal.example.com`，不带路径、查询、片段和认证信息。
- `CHANNEL_DESKTOP_TRANSPORT=remote`：公网 `NODE_ENV=production` 必须使用 remote。
- `CHANNEL_DESKTOP_TOKEN_FILE`、`CHANNEL_CREDENTIAL_KEYS_JSON_FILE`：容器内秘密文件路径。compose overlay 挂载到 `/run/secrets/channel-executor-token` 和 `/run/secrets/channel-keys.json`；宿主路径由 `CHANNEL_EXECUTOR_TOKEN_PATH`、`CHANNEL_CREDENTIAL_KEYS_PATH` 提供，必须为绝对路径。
- `ALLOWED_ORIGINS`：仅精确的公网 HTTPS origin，例如 `https://zhaopin.longdaoec.com`，不得包含 path 或尾斜线。
- 执行节点环境（参考 `deploy/channel-executor.env.example`）：`NODE_ENV=production`、`CHANNEL_DESKTOP_BIND=127.0.0.1`、`CHANNEL_DESKTOP_PORT=4010`、`CHANNEL_LOGIN_CAPACITY=2`、`CHANNEL_DESKTOP_TOKEN_FILE`、不可变 `CHANNEL_DESKTOP_IMAGE`、`CHANNEL_DESKTOP_NETWORK`、`CHANNEL_DESKTOP_PROXY`。

执行节点只需要 token，不得获得 `CHANNEL_CREDENTIAL_KEYS_JSON`、`AI_CONFIG_ENCRYPTION_KEY`、数据库连接串或 PostgreSQL 凭据。API 不得获得 Docker socket。密钥文件权限按实际 systemd 用户和容器 Node UID 最小授权，禁止 `chmod 777`。API 与执行器不能同时设置同一秘密的行内值和 `_FILE` 变量；单密钥变量和 JSON keyring 也不能同时设置。

keyring 是长期数据密钥：首次部署后必须纳入受控备份和恢复演练。轮换时保留所有仍用于解密旧资料的 key，只新增新 key 并切换 active ID；未完成重加密、恢复验证和审计前禁止删除旧 key。数据库恢复必须使用对应历史 keyring。丢失/更换 key 可能永久无法解密已经保存的登录资料。Token 可按计划轮换，但 API 与 broker 必须协调更新。

### 配置来源不能混淆

| 配置 | 唯一业务来源/注入位置 | 生效方式 |
| --- | --- | --- |
| `runtime.channel_connection_management` | PostgreSQL `public.system_settings`，由管理端保存布尔值 | 后续请求读取；不是创建登录服务的启动条件 |
| `runtime.channel_publication_enabled` | 同上，独立布尔值 | 本次登录交接保持关闭；不靠启用它解决登录问题 |
| `CHANNEL_BOSS_ENABLED` | 管理端“招聘渠道管理”，对应 `platform_runtime:channel_integrations` | 后续渠道能力/操作读取；不要写成普通 `runtime.*` 行 |
| 执行器 endpoint、token、keyring、active ID、容量、来源策略 | API 的受保护基础设施注入；执行器有单独的服务配置 | 修改后重建/重启相应进程 |
| PostgreSQL 连接和各加密主密钥 | 基础设施秘密管理 | 不能从尚未连接/尚未解密的数据库自举 |

应用不读取、写回或回退到业务 `.env`。本文使用的 `deploy/runtime.production.env` 是现有生产 Compose 的外部基础设施注入文件，不承载业务开关；也可由等价的编排/秘密系统注入，但必须一并替换 Compose 的 `env_file` 配置，不能只删除文件。该真实文件不提交 Git。

PostgreSQL 中的浏览器资料和专用设置秘密做应用层加密，不表示数据库全部字段、运行预约、审计或整份备份均为密文。数据库及备份仍包含敏感数据，必须独立控制权限、传输和存储保护。

## 5. 部署步骤

所有命令先在候选环境演练；路径、服务名、Compose 项目名、版本号由运维按实际主机替换。除健康检查外，下面流程不授权直接变更生产库。

### A. 建立并检查候选版本

1. 记录部署仓库、Git SHA、镜像 digest、数据库版本及现存容器。确认线上目标与待发布 GitHub 仓库一致，不能只看 `0.1.0` 这类应用版本号。
2. 在隔离数据库执行现有迁移发布流程。阅读待执行迁移 SQL、检查结果并演练备份恢复；当前仓库总迁移数会继续变化，**不可把历史文档中的“0122-0124”当成完整迁移清单**。确认运行时配置相关迁移（至少检查 0127-0130 是否已应用）和渠道基础迁移状态。得到业务负责人批准后，才按生产维护流程执行批准过的迁移。
3. 构建并测试 `scripts/check-channel-runtime.mjs` 及其依赖 `scripts/lib/channel-runtime-check.mjs`。预检读取数据库开关、BOSS allowlist、remote endpoint 的 bearer health/protocol，并报告配置中的 key ID；不输出 Token、密钥值、cookie、二维码或 profile。它不尝试解密已有 profile，不验证实际页面/出网策略，也不证明平台认证。开关未启用时先检查诊断码；最终零退出码应在第 D 阶段启用后检查，不能在关闭状态下强求通过。
4. 构建并扫描 `apps/channel-desktop-agent/Dockerfile` 生成的浏览器镜像。推送私有镜像仓库并把审查后的 `registry/...@sha256:<digest>` 写入执行节点配置；禁止 `latest` 或可变 tag。生产 preflight 会要求 Linux、非 root 镜像用户、内部网络和代理设置。

### B. 部署执行节点

1. 以专用服务账户建立受限目录（例如 `/etc/smartrecruit`、`/etc/smartrecruit/secrets`），安装只读的 token 文件和 `channel-executor.env`。从 `deploy/channel-executor.env.example` 复制配置，填入实际不可变镜像、网络、代理和秘密文件路径；样例中的 `REPLACE_WITH_REVIEWED_DIGEST` 不能原样使用。
2. 按策略建立 Docker `internal` 网络及出口代理；确认执行容器既不能直连不允许的公网，也不能访问宿主机内网或 metadata。
3. 部署同版本已构建的运行目录到执行节点，至少保留 `apps/api/dist`、`apps/channel-desktop-agent/seccomp-browser.json` 以及模块解析所需的 workspace/依赖布局。不要只复制一个 `desktop-broker.js`。沿用已构建候选运行目录时，不复制 API 的秘密配置到执行节点；WorkingDirectory 必须是项目根目录。
4. 按 `deploy/channel-executor.service` 安装 systemd unit，确认 `ExecStart` 使用预期 Node、发布目录和 `/etc/smartrecruit/channel-executor.env`。启动 broker 前检查 token 文件权限、镜像 digest、网络 `Internal=true`、代理 allowlist。
5. 安装 `deploy/channel-executor-nginx.conf.example` 的等价配置：替换域名、证书和 API 源 IP；限制方法/路径为 `/health` 与 `/v1/rpc`，设置约 6 MiB 请求限制和超时，关闭访问日志（请求含屏幕/登录资料数据）。限制 TLS、上游 loopback 与防火墙，不设置宽泛的 allowlist。
6. 在执行节点本机通过 Nginx HTTPS 地址检查 `/health`：无 bearer 应返回 401；正确 bearer 应返回 `service=smartrecruit-channel-desktop`、`protocol=1`。只记录成功/失败，不记录 token。确认 API 节点能通过 TLS、DNS 和网络策略访问该地址。

执行节点命令（先完成模板替换、镜像构建、网络和出口代理准备；下列命令不创建这些外部资源）：

```bash
# 从与 API 相同版本的源码根目录构建，tag 仅用于构建/推送，运行配置必须用最终 digest。
docker build -f apps/channel-desktop-agent/Dockerfile -t registry.example.com/smartrecruit-desktop-login:RELEASE_ID apps/channel-desktop-agent
docker push registry.example.com/smartrecruit-desktop-login:RELEASE_ID
# 用推送结果的 digest 配置 CHANNEL_DESKTOP_IMAGE，再在执行节点拉取该 digest。
docker pull registry.example.com/smartrecruit-desktop-login@sha256:REPLACE_WITH_REVIEWED_DIGEST
docker network inspect channel-login-isolated --format '{{.Internal}}'
# 上一步必须为 true；还需验证代理策略，不能仅凭网络属性验收。
sudo systemctl daemon-reload
sudo systemctl enable --now channel-executor.service
sudo systemctl is-active channel-executor.service
sudo nginx -t
sudo systemctl reload nginx
```

在运行 systemctl 前，由运维创建 `smartrecruit-executor` 账户、配置 Docker 权限，把替换过的 unit 安装到 `/etc/systemd/system/channel-executor.service`，配置文件安装到 unit 指定位置。Nginx 模板也须安装到主机实际加载目录。不要把占位域名、源 IP、digest 或 `RELEASE_ID` 原样用于生产。

### C. 配置并重启 API

1. 在 API 的受保护运行时配置中设置 `CHANNEL_DESKTOP_TRANSPORT=remote`、`CHANNEL_DESKTOP_ENDPOINT`、`CHANNEL_DESKTOP_TOKEN_FILE`、`CHANNEL_CREDENTIAL_KEY_ID`、`CHANNEL_CREDENTIAL_KEYS_JSON_FILE` 和精确 `ALLOWED_ORIGINS`。
2. 将 `compose.channels.yml` 叠加到**当前实际使用的生产 Compose 文件**，并设置两个绝对宿主路径变量。该文件只给 API 挂载秘密，不启动执行器。先执行 `docker compose ... config` 检查渲染结果；检查时不要把展开后的秘密值复制到日志或工单。
3. 核对 API 容器内两个秘密文件可读且格式有效；不要通过 `docker inspect`、环境转储、shell trace 或支持包输出秘密内容。检查镜像内存在 `apps/channel-desktop-agent/seccomp-browser.json`。
4. 在目标候选 API 上运行预检。开关还关闭时，预期返回对应数据库关闭诊断；执行器、密钥、数据库等其他诊断必须先处理。错误 Token 拒绝、受限出网策略、测试 profile 解密与恢复分别验收，不要把一次 health 成功当作这些检查均完成。不要用实时业务 profile 做破坏性测试。
5. 先从负载均衡摘除一个 API 实例，按发布流程重建/重启该候选 API；登录服务配置在 API 模块初始化时加载，单改文件或数据库不一定能让已运行进程重新初始化。确认健康与 ready 后逐步恢复流量。Worker 除非发布变更明确要求，不要无关重建。

根目录生产 Compose 的统一命令入口（在候选部署目录执行；生产时保持实际项目名、数据卷身份和既有配置，不另起项目）：

```bash
# 先在部署目录准备受保护的基础设施文件及真实秘密文件；这不是业务 .env。
# SMARTRECRUIT_RUNTIME_ENV 控制容器 env_file；--env-file 同时用于 Compose 变量插值。
export SMARTRECRUIT_RUNTIME_ENV=/etc/smartrecruit/runtime.production.env
export CHANNEL_EXECUTOR_TOKEN_PATH=/etc/smartrecruit/secrets/channel-executor-token
export CHANNEL_CREDENTIAL_KEYS_PATH=/etc/smartrecruit/secrets/channel-keys.json
dc() {
  docker compose --env-file "$SMARTRECRUIT_RUNTIME_ENV" \
    -f compose.production.yml -f compose.channels.yml "$@"
}
dc config --quiet
dc build api web
dc run --rm --no-deps api node scripts/migrate-postgres.mjs --status
# 已有业务库：在批准的维护流程中应用待迁移项，不在此直接执行迁移。
dc run --rm --no-deps api node scripts/migrate-postgres.mjs --check
dc run --rm --no-deps api node scripts/check-channel-runtime.mjs
# 上一命令此时可能因渠道开关尚未打开返回 1；按错误码判定，不能忽略其他故障。
dc up -d --no-deps --wait api
dc ps
```

首次全新部署还需按 `deploy/PRODUCTION.md` 启动数据库（仅选择本机容器库时）、Worker、Web 和公网反向代理；上面的增量命令不能代替平台首次部署。现有宿主机数据库不因采用容器 API 就消失；容器中的 `127.0.0.1` 指容器自身，必须填写容器能到达的数据库地址并限制来源，不能照抄 Windows 本机地址或另建库冒充原数据。

### D. 应用开关并验收

1. 系统管理员在平台管理端确认并保存 `runtime.channel_connection_management=true`。
2. 在“招聘渠道管理”确认 **BOSS 直聘已启用**并保存。然后使用实际企业用户登录并选中企业，查询 `GET /api/v1/channel-connections/capabilities`，期望 `data.managementEnabled=true`、`data.providers` 包含 `boss`、`data.loginEnabled=true`。该接口要求认证和企业上下文，仅有系统管理员身份并不足够；不要把 cookie/token 放进验收日志。
3. 业务负责人确认用户侧可以创建 BOSS 连接并看到登录按钮。使用指定的测试账号扫码，用户本人确认账号身份和授权；关闭窗口前保存资料，确认状态是“资料已保存，登录待验证/需在平台登录或验证”，不把“资料保存成功”误称“BOSS 已认证”。
4. 执行器侧确认出现带 `smartrecruit.role=channel-login` 标签、名称为 `smartrecruit-channel-<session UUID>` 的会话容器；确认浏览器退出后容器被清理。
5. 使用测试连接做关闭、重新打开和 API 重启后重开验收。检查数据库只确认密文记录及审计存在，不导出/展示明文 profile。不要试发岗位；发布仍应由独立开关保持关闭。
6. 检验 API 重启期间 capabilities 正确收敛；无效证书、错误 Token、执行器关闭、BOSS 未启用时，页面应显示可行动的错误，而不是伪装成空列表或保存成功。

开启数据库开关后再次运行 `dc run --rm --no-deps api node scripts/check-channel-runtime.mjs`，必须退出码 0、`ready=true`、`issues=[]`。另外确认 `publishingEnabled=false`。输出中的 `platformAuthenticated=false`、`platformPublicationVerified=false` 是明确声明“不做平台认证/发布验证”，不是此次登录基础设施验收失败。

capabilities 的 `loginEnabled` 只表示开关、渠道 allowlist 和已创建的登录服务可用，**不是实时执行器健康探测**。执行器停机或 Token 失效后，这个值仍可能为 true；需要实际打开桌面验证，并据失败状态排查，不能承诺它自动变 false。

## 6. 排障映射

| 现象 | 首查位置 | 不要做的事 |
| --- | --- | --- |
| 页面提示“招聘渠道连接管理尚未启用” | API capabilities 的 `managementEnabled`；PostgreSQL `runtime.channel_connection_management` | 不要去改 AI、Worker 或岗位发布开关 |
| 可以添加连接但没有登录按钮 | capabilities 的 `loginEnabled`；API 启动日志；BOSS allowlist；密钥文件、ID、remote endpoint/token；候选 API 是否重启 | 不要仅看 `CHANNEL_BOSS_ENABLED` 就断言登录服务健康 |
| API 启动成功但登录按钮仍隐藏 | `createConfiguredChannelLogin` 是否返回服务；核对 keyring 是否缺失、endpoint/token 配置是否解析 | 不要生成新 key 覆盖旧 keyring |
| capabilities 有登录按钮，点击后“执行器不可用” | API 到 executor TLS/DNS/防火墙；Nginx 401/5xx；systemd 日志；私有 Docker 网络、镜像 digest、出站代理 | 不要公开 4010、VNC、CDP 或开放任意出网 |
| profile 无法在重启后解密 | API key ID/keyring 与数据库备份版本是否配套 | 不要清理数据库资料或删除旧 key |
| 连接显示已保存但平台要求重新验证 | BOSS 自身会话有效期/账号验证 | 不要将资料已保存视为平台已认证 |

### 预检命令结果

`scripts/check-channel-runtime.mjs` 导入 API 的 `dist`，源码目录须先完成 contracts/API 构建，部署包须包含入口和 helper。退出码 0 表示这次配置/health 检查通过；退出码 1 根据 `issues` 或安全错误信息处理：

| 诊断码 | 含义与处理 |
| --- | --- |
| `CHANNEL_CONNECTION_MANAGEMENT_DISABLED_IN_DATABASE` | PostgreSQL 总开关关闭；由管理端按批准范围启用，不改旧环境变量 |
| `BOSS_PROVIDER_DISABLED_IN_DATABASE` | BOSS 未启用或没有启用值；检查管理端“招聘渠道管理” |
| `CHANNEL_MANAGEMENT_SETTING_UNAVAILABLE` / `CHANNEL_PUBLICATION_SETTING_UNAVAILABLE` | 无法读取所需数据库设置；核对连接目标、迁移和数据类型 |
| `CHANNEL_PROVIDER_SETTINGS_UNAVAILABLE` | 无法读取/解密渠道配置；核对数据库与原 `AI_CONFIG_ENCRYPTION_KEY` |
| `CHANNEL_CREDENTIAL_KEYRING_MISSING` | API 未提供资料加密 keyring；恢复对应长期密钥，不新建覆盖 |
| `CHANNEL_EXECUTOR_CONFIGURATION_INVALID` | transport、endpoint、token、keyring、ID、容量或 HTTPS 来源等配置无效；按第 4 节逐项核对 |
| `CHANNEL_EXECUTOR_AUTH_OR_PROTOCOL_FAILED` | 已收到执行器响应，但状态、服务名或协议不符合要求；核对共享 Token、反代目标和版本 |
| `CHANNEL_EXECUTOR_UNREACHABLE_OR_POLICY_FAILED` | DNS/TLS/连接/超时、响应解析或本地 Docker preflight 失败；检查执行节点和网络，不关闭证书校验 |
| `CHANNEL_PUBLICATION_EXECUTOR_PROTOCOL_UNAVAILABLE` | 数据库已开发布但执行器不支持要求的发布协议；本次仅登录，恢复批准的关闭状态 |
| `CHANNEL_RUNTIME_CHECK_FAILED` | 入口级检查失败；核对数据库连接配置、构建依赖及运行环境，不输出秘密排障 |

日志只保留时间、request ID、错误码、服务名与镜像 SHA。禁止记录 bearer Token、keyring、Cookie、账号密码、二维码、浏览器截图、解密 profile 和请求/响应正文。

## 7. 回滚与停止

- 先停止接收新的登录会话，让用户保存或关闭现有登录窗口；活跃桌面会话不支持无缝迁移。
- 按发布流程回滚 API 与 executor broker 到**兼容同一套 RPC 协议的已知版本**。保留数据库、历史 keyring、token 和迁移记录，不要通过回滚删除数据或逆向破坏性迁移。
- 如果只需关闭入口，可由系统管理员关闭 `runtime.channel_connection_management`，并按发布流程重启 API，使启动时登录服务不可用；确认无活跃会话后再停止 systemd broker。
- 遇到不明会话预约或 broker/容器崩溃，不要手工删容器或直接修改 `channel_login_runtime_claims`。先按 `deploy/CHANNELS.md` 确认对应容器和进程已经停止，再走受控数据库恢复审批流程。系统没有未鉴权强制解锁通道。
- 发生 keyring 泄露时，按安全事件流程限制访问、轮换仍需保留的 key、评估历史资料暴露并验证旧 profile 解密；不能简单删旧 key。

## 8. 变更完成标准

- [ ] 记录仓库、Git SHA、API digest、executor/browser digest 和迁移状态。
- [ ] 预检脚本已适配 PostgreSQL 配置并在候选环境通过。
- [ ] 已完成数据库备份、还原演练、密钥恢复演练和变更审批。
- [ ] API 与 executor TLS、来源限制、bearer 认证、内部容器网络和受限出口均有验证证据。
- [ ] API 与执行器秘密权限最小化；数据库/密钥未出现在日志、工单或 Git。
- [ ] `managementEnabled=true`、BOSS provider 可用、`loginEnabled=true`。
- [ ] 真实测试账号扫码、保存、关闭、重开、API 重启后重开均经账号持有人确认。
- [ ] BOSS 发布开关仍为原批准状态；此次登录部署没有擅自启用发布或消息。
- [ ] 记录结果、未完成项、回滚负责人和执行窗口，通知业务负责人验收。

## 9. 本次核对与复验记录

### 已核对的本机事实

2026-12-08 查到 Windows 服务 `postgresql-x64-17` 为 Running，服务程序位于 `D:\software\pgsql\bin\pg_ctl.exe`，业务数据目录为 `D:\software\pgsql\data`，监听端口为 5432。`initdb --version`、`pg_ctl --version` 均返回 PostgreSQL 17.11。工具未在 PATH 不代表没有安装；先前“本机未安装 PostgreSQL”的说法作废。

本次隔离验收通过显式工具路径创建 `tmp/closure_verify_<随机标识>` 下的独立集群，使用临时随机端口、独立用户和合成数据，结束后停止临时集群。未停止、重建或修改现有 5432 业务实例；测试残留临时目录可能含测试秘密，不应提交或随源码交接。

### 可复现命令

从源码根目录执行，所有测试均针对本候选工作区，不代表 GitHub 或公网服务器已采用这些改动：

```powershell
Get-CimInstance Win32_Service -Filter "Name='postgresql-x64-17'" | Format-List Name,State,PathName
& 'D:\software\pgsql\bin\initdb.exe' --version
& 'D:\software\pgsql\bin\pg_ctl.exe' --version
pnpm --filter @smartrecruit-pro/contracts build
pnpm --filter @smartrecruit-pro/api build:production
node --test scripts/tests/channel-*.test.mjs
node scripts/test-channel-deployment-isolated.mjs 'D:\software\pgsql\bin'
git diff --check
```

隔离测试实际通过的内容：全部迁移在独立库应用；预检 CLI 从 PostgreSQL 读取开关及专用加密渠道配置；未认证 health 返回 401、错误 Token 返回失败；旧开关环境变量不能覆盖数据库；通过私有 HTTP RPC 保存资料密文；重建登录服务/执行器对象后恢复合成资料；密钥轮换后旧资料可读、新保存使用新 key；运行预约正确释放，连接不冒充平台已认证。

打包测试同时检查根 Dockerfile、API 专用 Dockerfile、native release 和根 Dockerfile 构建上下文白名单携带预检 helper。该测试是源码打包规则检查，不是已构建生产镜像的证明。

### 仍须在目标服务器验收

- 本次没有完整构建/启动生产 API 和浏览器镜像，也没有执行真实容器重建验收；隔离测试重建的是登录服务和 broker 对象，不是整台服务器或 API 进程。
- 浏览器子进程使用合成测试驱动，没有实际访问 BOSS、扫码、填表或发布；不能由此承诺真实平台登录成功或账号长期有效。
- TLS、源 IP 限制、Docker 容器隔离、出网代理及公网反代必须在实际服务器验证；合成 RPC 测试使用回环 HTTP，不验证这些生产网络条件。
- 数据库备份/完整还原、历史真实资料解密、容量/故障恢复和真实账号重开须由目标环境负责人执行第 8 节清单并签字。
- 当前代码改动尚不等于已提交、推送或部署；发布负责人须记录实际批准的 Git SHA、工作区是否干净及最终镜像 digest。
