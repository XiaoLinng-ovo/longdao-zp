# 渠道登录配置入库

API 的登录传输模式、并发数、执行器地址和 Token、CLI 路径和账号资料根目录、渠道 keyring 和活动密钥 ID，可以按部署实例加密保存在 `public.system_settings`。使用现有设置表，不需要新增迁移。已有的渠道管理、BOSS 启停和岗位发布开关不变，导入命令也不会开启它们。

1. 在目标 API 的启动环境设定 `CHANNEL_LOGIN_CONFIG_INSTANCE`，例如 `prod-linux` 或 `desktop-01`。在同一个数据库里，不同部署实例用不同名字；同一部署的 API 副本可以共用名称。名字只允许小写英数字、短横线和下划线，最长 48 个字符。
2. 在构建好的 API 环境中保留原先完整的渠道配置和已有 keyring，运行 `node scripts/import-channel-login-config.mjs` 预览。使用本机 `.env` 时加 `--env-file=.env`。确认输出的数据库和实例是目标，然后在命令末尾加 `--apply` 写入。导入会替换该实例的完整配置，更新时要保留仍能解密历史登录资料的旧密钥。内容整份加密，审计只记录变更，不记录配置值。
3. 用同一环境运行 `node scripts/check-channel-runtime.mjs`，确认来源为 `postgresql`，并检查 `ready`、`issues` 和相关开关。然后重启 API 使配置生效。可从 API 启动环境移除已入库的旧渠道变量；保留受控备份供回退或更新。选定实例后，如果配置缺失或解密失败，API 不会偷偷回退到旧环境。

Docker 可在构建新镜像后通过 `docker compose run --rm --no-deps api node scripts/import-channel-login-config.mjs` 预览，同一命令加 `--apply` 写入，再从相同环境运行 Doctor。旧的 Compose 覆盖文件中用于导入的文件挂载是 API 专用；切换后如移除覆盖文件，应把实例名保留在 API 的运行配置中。私有执行器本身仍通过自己的安全环境或秘密文件获得服务端 Token，不从数据库取值。

数据库连接、实例名、`AI_CONFIG_ENCRYPTION_KEY`、生产 HTTPS 来源白名单和执行器自身的 Docker、网络、代理配置仍在部署环境。不要轮换或丢失加密主密钥，也不要将生产数据库或密钥分发到用户电脑。CLI 模式下，BOSS Cookie 与浏览器账号资料继续留在扫码人的电脑，账户隔离不变。配置入库不会安装 CLI 或执行器，也不会让公网网页在访客电脑弹窗。

回退时移除 `CHANNEL_LOGIN_CONFIG_INSTANCE`，恢复原渠道变量或秘密文件并重启 API；数据库中已保存的配置和账户资料不需要删除。
