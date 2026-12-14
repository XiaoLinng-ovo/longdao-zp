# BOSS 执行核心

这是 [BOSS 独立服务设计](../../docs/boss-fastapi-service-design.md) 的独立执行包：从 [旧 Docker 执行器](../channel-desktop-agent/desktop_agent/) 抽出核心逻辑，增加 Windows 原生 Chromium 验收入口。不需要 Docker、主系统或数据库。真实 BOSS 页面仍需授权账号验收；尚未开放 FastAPI。

当前推荐的 Windows 运行模型是“一个账号别名对应一个固定浏览器环境”：`workbench --account <alias>` 会使用 `%LOCALAPPDATA%\SmartRecruit-Boss\accounts\<alias>\browser-profile`，同一账号同时只能有一个工作进程。正常退出后再次启动继续使用该目录中的 Cookie、Local Storage 和其他受支持的登录数据；不会自动导入旧归档，也不会把不同账号合并到同一 profile。异常退出会留下恢复标记，必须显式加 `--recover`，且仍在运行的浏览器不能被接管。

## 原有能力与提取结果

| 现有 BOSS 能力 | 独立包代码与边界 |
| --- | --- |
| 切换扫码/短信登录，识别登录或人工验证状态；用户明确要求时发送短信、输码后单次尝试登录 | `sms_login.py`、`accessibility.py`。扫码画面以及点击、焦点、粘贴等真实操作由浏览器适配层提供。 |
| 登录会话状态、截图、受限输入、过期、关闭和身份确认 | `session.py`、`protocol.py`。固定会话用途，登录输入需适配器核验当前目标；用户确认的招聘者和公司是人工声明，不替代平台归属验证。 |
| 登录态归档导入/导出 | `profile.py`。仅允许选定的浏览器配置文件，保留归档大小和数量上限，拒绝不兼容的归档路径。恢复须使用新建的空、私有工作目录，失败后放弃整个目录。归档可互读不代表运行中的浏览器登录态可跨系统复用。 |
| 社招、校招、实习、兼职四类职位，填写薪资和类型专用字段，回读平台字段、招聘者和公司 | `publication.py`、`publication_details.py`、`playwright_form.py`、`boss_form.py`。后两者分别保留现有 DOM 表单实现和无障碍表单规则。 |
| 人工确认后单次提交，回执丢失按不确定处理 | `publication.py`。填表不发布；确认前再回读；单实例确认摘要一次性消费。跨会话/跨重启持久防重尚未实现。电话交换助手仅按用户选择处理已有权益，不执行付费。 |
| 按职位名称在「全部」状态列表中只读核对 | `publication_inspection.py`。能返回候选行和状态证据，但同名职位不能证明本次提交成功。 |

旧主系统里的企业权限、连接和账号归属、加密归档、岗位草稿、审批及审计仍留在原处。简历抓取、自动沟通/消息、定时发布和 BOSS 官方 API 不属于此次抽离范围。没有迁移 Docker 数据卷、真实账号资料、Node broker 或 Linux 进程控制；原调用链未切换。

## 接口边界

`ports.py` 提供 `DesktopBackend`、`AccessibleSurface` 以及临时页面节点失效异常 `SurfaceChanged`。适配器负责会话隔离、可信页面及输入目标核验、独占进程的生命周期和 `profile_ready` 的正常关停证明。`DesktopSession.handle()` 暂用旧执行器的内部请求形状；它不是稳定 API，也没有 HTTP 监听。设计文档中的 `/v1` 仍待独立 Windows 验收后实现并冻结。

和旧执行器相比，新包的发布和核对会话拒绝通用输入和截图。诊断默认不开启，启用时必须显式提供私有目录。这些是有意收紧的行为，不做旧接口的无条件替换。

## Windows 本地验收

### 每账号保存与管理

每个本机账号别名定位到 `%LOCALAPPDATA%\SmartRecruit-Boss\accounts\<alias>\browser-profile`。首次登录和后续打开使用相同别名，即可复用该环境内的平台登录资料。账号 A、B 使用各自的目录和进程锁。

在本目录运行账号管理命令。

```powershell
.\.venv\Scripts\python.exe -m boss_service.browser accounts add --account recruiter-a --label '招聘账号A'
.\.venv\Scripts\python.exe -m boss_service.browser accounts add --account recruiter-b --label '招聘账号B'
.\.venv\Scripts\python.exe -m boss_service.browser accounts list
.\.venv\Scripts\python.exe -m boss_service.browser accounts show --account recruiter-a
.\.venv\Scripts\python.exe -m boss_service.browser login --account recruiter-a
.\.venv\Scripts\python.exe -m boss_service.browser accounts disable --account recruiter-a
.\.venv\Scripts\python.exe -m boss_service.browser accounts enable --account recruiter-a
```

`login` 默认打开招聘端 `/web/boss/recommend`，由平台引导登录。临时 profile 在线探测中该入口在观察期内保持可信页面，通用入口则回到了 `about:blank`。如需对照，可用 `--general-entry` 或在工作台输入 `general-login`。`verify` 核验招聘端页面，求职者会话本身不等于具备招聘者权限。

本机索引 `%LOCALAPPDATA%\SmartRecruit-Boss\accounts.sqlite3` 保存 `key`、`label`、`status`、`created_at`、`last_used_at`、`last_ok_at`、`last_error` 和 `fail_count`。`last_ok_at` 表示最近一次招聘端核验成功的时间。再次打开后需用 `verify` 判断当前平台会话。失败只记录规范错误码，核验成功清零失败计数。启用与停用由管理命令执行。

列表的 `worker_state` 为 `not_started`、`idle`、`in_use` 或 `recovery_required`，表示本机租约与恢复标记的快照。启停和浏览器启动共用账号锁，运行中的账号须先从工作台正常退出。异常中断按原有 `--recover` 流程恢复。已有安全别名下的 profile 会加入列表，并保留其目录。账号显示名可通过再次 `accounts add` 更新。

当前账号管理通过 Python 和 CLI 提供，HTTP 接口见设计文档。真实 BOSS 登录、页面持久化后重新核验仍需在线验收。

在本目录配置 Python 环境并安装 Chromium（已有 `.venv` 可跳过新建）：

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e '.[windows]'
.\.venv\Scripts\python.exe -m playwright install chromium
.\.venv\Scripts\python.exe -m boss_service.browser workbench --account recruiter-a
```

工作台不读取系统 Chrome 或之前 Node 诊断窗口的 profile。首次打开时在终端输入 `login`，然后在独立窗口手动登录；也可以用 `boss_service.browser login --account recruiter-a` 启动并立即打开登录入口。已有招聘页不会被 `workbench` 的启动动作覆盖；如果 Chromium 重启后只打开空白页，需再输入 `login`，随后以平台当时的登录状态为准。

| 工作台命令 | 行为 |
| --- | --- |
| `status` / `login` | 查看当前页面状态或打开固定登录入口。`page_blank` 不表示登录成功，此时不能核验、截图或操作职位。 |
| `screenshot` | 仅截取可识别的登录区域，写入账号目录下新的 `login-*.jpg`。可能含有效二维码，验收后删除，不要分享。 |
| `verify` / `bind 招聘者\|公司` | 核验招聘端登录状态并记录本次人工声明。`bind` 不证明平台账号或组织归属，重启后需重新输入。 |
| `prepare .\draft.json` | 先回读招聘者和公司，匹配本次声明才填写；成功只返回 `prepared_only` 和字段快照。没有发布命令。 |
| `inspect 职位名称` | 登录核验且有本次人工声明后，按名称只读核对当前环境的职位；不验证组织归属，同名不能证明某次提交成功。 |
| `exit` / `backup-and-exit` | 正常关闭浏览器并保留固定 profile；后者还要求通过核验和 `bind`，确认浏览器退出后、释放账号锁前，生成 `backup-*.dpapi`。 |

备份只包含允许导出的 profile 文件，并由当前 Windows 用户 DPAPI 加密。工作台不会自动导入备份或旧 `profile.dpapi`，也不把整个运行目录视为加密归档。正常重启后用 `verify` 检查登录态是否仍被平台接受；保留目录不保证平台会话不过期。

生产发布前还需完成账号绑定、跨进程防重与受控出口验收。现有 Playwright 请求拦截不能替代生产网络出口控制。

## 测试

在本目录运行（Python 3.11 及以上）：

```powershell
python -m unittest discover -s tests -q
```

在当前仓库内可以额外启用新旧 mock 差分：

```powershell
$env:BOSS_LEGACY_SOURCE = (Resolve-Path ..\channel-desktop-agent\desktop_agent).Path
python -m unittest discover -s tests -q
Remove-Item Env:BOSS_LEGACY_SOURCE
```

差分比较同一合成输入下的四类职位回读与单次点击、发布回执与异常、短信操作次数、登录帧消费、只读核对、归档双向恢复，以及旧 fixture 的字节一致性。它不启动 Docker、不连接真实 BOSS，也不证明 Windows 浏览器适配或网站当前行为一致。

运行 Windows Chromium 离线验收（可与 `BOSS_LEGACY_SOURCE` 同时启用）：

```powershell
$env:BOSS_WINDOWS_BROWSER_TESTS = '1'
.\.venv\Scripts\python.exe -m unittest discover -s tests -q
Remove-Item Env:BOSS_WINDOWS_BROWSER_TESTS
```

Chromium 用例仅使用本地拦截页面，覆盖固定 profile 重启、模拟 Cookie 和 Local Storage 隔离、登录核验与截图、职位预填和只读核对。另有旧归档格式、模拟提交及跨进程账号锁测试。真实账号和职位页面不在离线测试中。
