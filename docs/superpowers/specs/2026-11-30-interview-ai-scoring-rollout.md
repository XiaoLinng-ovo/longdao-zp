# 面试评分优化验收与发布说明

本轮仅本地修改和临时数据库验收，未连接线上发起评分、迁移或部署。

## 本地验收

为降低 Windows 内存峰值，以下步骤串行执行。数据库命令显式指定工具目录，脚本自行创建随机隔离实例和数据库，结束后关闭实例；不读取业务连接作为 fallback。

	npm --prefix apps/api run build
	npm --prefix web run typecheck
	node --test --test-concurrency=1 packages/enterprise-ai/billing.test.js packages/enterprise-ai/execution.test.js
	node --test --test-concurrency=1 apps/api/dist/src/interviews/interview-summary.test.js apps/api/dist/src/interviews/interview-summary-repository.test.js apps/api/dist/src/interviews/interview-transcript-postprocess-repository.test.js apps/api/dist/src/interviews/interview-transcript-postprocess-service.test.js apps/api/dist/src/interviews/live-audio-transcription-repository.test.js
	npm --prefix web run test -- src/modules/interviews/components/InterviewSummaryRecovery.test.ts src/modules/interviews/components/InterviewSummaryPanel.test.ts src/modules/interviews/utils/interview-result.test.ts src/modules/interviews/pages/InterviewListPage.test.ts
	node scripts/test-interview-summary-recovery-isolated.mjs D:/software/pgsql/bin

结构契约由全部真实迁移创建的独立库生成，包含 public 和新企业 schema；不是在业务数据库上采样生成。

## 前一轮实际结果（0117）

2026-11-30 本机串行复验未再次出现内存不足。最终 API build、Web typecheck 和 Web production build 均通过；评分/整理/音频队列相关 118 项、通道与计费 18 项、前端状态及补跑管理相关 50 项全部通过。

独立 PostgreSQL 17.11 验收通过 13 组检查：已有企业从 0115 升级至 0117、8 worker 并发串行领取、FIFO 退避与检查点、失联接管与旧 claim 防写、恢复耗尽及繁忙预算、历史单场幂等重评、uncertain 审计保留和 settled 重放、批次预览/确认/暂停/版本冲突/审计、低优先级让位、实时预分析让位最终任务、计量待核对跳过、有界缓存与预分析旧 claim 防写、新企业字段继承及租户后台隔离。测试完成后隔离实例已关闭；未在业务数据库执行迁移。

浏览器合成夹具在 1440x900 和 390x844 通过预览、确认、暂停、继续，页面脚本错误为零、无横向溢出。截图在 tmp/summary-recovery-ui；仅验证真实 Vue 组件和本地模拟接口，不代表完整生产链路已验收。

没有调用真实收费模型，没有进行线上浏览器端到端验收，也未实测线上延迟。120 段用例的 24 次到 14 次为合成测试调用数，不是耗时承诺。旧版计费综合集成测试存在已退役额度业务断言，本轮只修复其两个阻碍编译的类型访问，未宣称该旧套件通过。

## 发布顺序

1. 确认目标部署、代码版本、数据库及企业 schema，备份数据与当前应用；本地数据库不能替代线上证据。
2. 暂停旧版总结及转写后处理 worker，并等待在途请求结束。不能让使用旧租约策略的 worker 与新 worker 混跑。
3. 通过项目既有迁移入口应用 0116、0117、0118，同时发布匹配的结构契约；先检查所有既有企业字段、触发器和新企业初始化。
4. 发布新 API、后台 worker 和前端。先用单企业合成/授权测试面试灰度，再扩大；不要在发布脚本中自动重评历史记录。
5. 验收连续三场排队、通道繁忙、503/429/断线、worker 重启、转写修订、旧结果保留和页面状态同步。
6. 收集脱敏的 session/revision/claim、调用阶段、错误码与调用数。耗时可以用于后台性能分析，不展示评分已用时。

## 历史失败处理

逐场打开已结束面试，在授权范围内点击重新评分。若已有 pending/generating 任务，重复请求保持同一 revision，不再创建任务。新 revision 保留旧报告及原始证据，重试失败的转写和整理任务，不改变人工面试结论。

reserved 计费任务、原始音频缺失、密钥失效、旧版整理结果仅有 true 或证据不足，都不能靠无限重试解决。先核对原始错误和执行结果；不得批量更改计费状态、清空证据或绕过校验。批量入口已在面试中心实现：企业管理员先预览，再确认补跑，支持暂停/继续；每批最多 100 场，每次只提交一场。reserved/uncertain 待核对记录跳过，不自动更改计量记录。

## 后续阶段开关与使用

- 应用迁移 0117：在所有已有企业 session 增加优先级、独立预分类缓存和调度字段；新企业沿用已有克隆初始化。public 新增批次控制表，所有接口按企业约束。
- INTERVIEW_SUMMARY_PREANALYSIS 默认关闭，灰度时设为 on。最终队列非空时不再发出预分类请求，已发出的请求最多等待该轮有界超时；关闭后不影响结束后的完整评分。
- INTERVIEW_SUMMARY_RECOVERY_POLL=off 停止批次后续提交。后台默认只观察已由管理员确认的批次，部署本身不创建批次。
- 企业 owner/admin：面试中心 -> 历史评分补跑 -> 预览失败清单 -> 核对场次与费用提醒 -> 确认补跑。暂停不取消已提交的一场，重新评分不修改人工结论。
- 缓存最多 128 块/场，输入指纹不一致或解析无效即重算。转写整理改变了来源 ID 时，可能没有缓存收益，不能承诺固定缩短比例。
- 本地浏览器检查使用合成接口夹具，不是线上联调或真实模型测速；agent-browser CLI 在本机不可用，采用项目已有 Playwright 及 Windows Chromium 启动封装。临时服务和浏览器验收结束后关闭。

## 回退

先暂停并排空新 worker，再回退应用。新增列和审计记录保留，不删除检查点或改写报告；恢复旧 worker 前必须核对旧版失联阈值与在途执行，禁止混跑。若版本兼容检查拒绝旧应用，按项目数据库恢复流程处理，不伪造迁移签名。

## 后续阶段

面试中增量预分析必须独立灰度，绑定稳定转写块、角色和上下文指纹，只作临时结果；结束后仍核对最终转写并补差。稳定块后台预分类及管理员历史批次管理已完成本地实现。预分类必须显式设置 INTERVIEW_SUMMARY_PREANALYSIS=on 才启用；没有发布到生产，也没有创建线上历史补跑批次。此为 0117 阶段状态；0118 的增量实现与实际验收见下文，仍不承诺结束后立即出分。

## 0118 增量发布

迁移新增阶段预算、诊断时间戳、最近场次索引及批次筛选快照；已有企业与新企业均须验证。匹配的结构契约必须随应用发布，不修改旧迁移签名。

新增开关在 deploy/runtime.production.env.example 中均为 off：

- INTERVIEW_SUMMARY_PREANALYSIS：允许后台处理稳定块。
- INTERVIEW_SUMMARY_EVIDENCE_PREANALYSIS：在稳定分类之外生成临时证据评价，并允许终稿读取通过校验的缓存。
- INTERVIEW_SUMMARY_COMPACT_EVALUATION：终稿四次评价尝试合并为一次；输出校验失败才回退。
- INTERVIEW_SUMMARY_OPTIMIZATION_ORGS：获准企业 UUID，逗号分隔；空值不启用任何优化，* 仅在全量发布获批后使用。

API 和 Worker 使用同一运行配置。更新环境后须按既有 Compose 流程重建对应容器；先暂停领取并排空旧在途请求，不能依赖 35 秒容器停止等待覆盖数分钟模型请求，也不能混跑新旧 worker。停止历史批次投递和停止最终评分是不同开关，确认在途状态再发布。

### 真实验证顺序

1. 全部新开关关闭，备份并验证恢复后发布匹配的迁移、契约、API、Worker、Web。验证 health/ready、登录、企业隔离、连续三场排队、断线恢复和历史单场重评。
2. 取得获准测试企业、真实面试和人工复核人；先各完成一场短、中、长面试做功能检查。保留原人工结论，收集部署版本、模型、场次脱敏编号、录音覆盖及错误。
3. 同一模型与业务分布建立旧路径基线。先仅给白名单企业开启综合评价，再单独开启稳定分类预分析，最后开启证据预评价。每步独立比较，不能同时改模型、提示和开关后把收益全归因于某一项。
4. 每个阶段按短/中/长各收集至少 10 个基线和 10 个优化样本；每组优化样本至少包含一场后续更正/否认案例。10 场只能作早期筛查，不足以证明生产可靠性，扩大后继续累计。
5. 建议人工扩容门槛：成功率不低于基线且不低于 98%，已完成报告全部经人工确认引用可靠、质量可接受，后续反证无遗漏，P95 结束到出报告延迟至少下降 20%。该门槛需业务方确认；语音覆盖不足、角色错误、模型理解错误须单独归因。
6. 采样同时看计费记录、总调用量和总 token/供应商成本。预分析可能提高总调用量，不能仅用结束后的请求数证明总成本下降。
7. 逐企业扩大白名单；任何质量/成功率回退先关闭证据预分析和综合评价，保留新增数据结构和审计，不删除候选人证据。原串行队列与持久重试继续运行。

### 脱敏验收记录

使用 scripts/evaluate-interview-summary-rollout.mjs 读取本地 JSON，只输出分组统计和人工扩容建议，不发请求、不连接业务库、不自动开关。真实标记为申报信息，仍需复核原始记录，脚本无法证明样本真实性。

输入顶层：realInterviews=true、environment=staging 或 production、deployedRevision=部署版本、samples=脱敏样本数组。每条必须含 id（仅字母数字下划线连字符）、mode（baseline/optimized）、durationMinutes、success、hasCorrection。成功样本还须含 endToReadyMs、qualityAccepted、evidenceGrounded；含更正的成功样本须有 correctionHandled。不得放姓名、转写、录音地址、令牌或 API Key。endToReadyMs 来自后端或独立采集，不在评分页面增加计时。

    node scripts/evaluate-interview-summary-rollout.mjs <脱敏真实验收记录.json>
    node --test scripts/evaluate-interview-summary-rollout.test.mjs
    node scripts/benchmark-interview-summary-optimization.mjs

最后一条仅运行离线模拟模型，输出结束后调用数与总调用数，不是实际模型性能报告。

### 0118 本地最终验证结果

2026-11-30 串行验证通过，未再次出现 Windows 内存或页面文件不足：

- API build、Web typecheck、Web production build 均通过。
- 评分/整理/音频相关 127 项、计费和执行许可 18 项、真实验收门禁工具 2 项，共 147 项 Node 测试通过；前端相关 51 项通过。
- PostgreSQL 17.11 隔离检查 15 组通过，包含跨 claim 预算、崩溃保守计次、繁忙返还、256 键容量边界、成功预分析不因缓存淘汰重开预算、旧 claim 拒绝、时间/失败筛选快照及配置失效暂停。
- 结构契约由完整迁移至 0118 的独立数据库重新生成，public 151 个对象、company 50 个对象；生成产物与交付契约逐字节一致。
- 真实 Vue 组件配合模拟接口，在 1440x900、390x844 通过日期/原因筛选、预览、确认、暂停、继续；页面脚本错误为零、无横向溢出。临时服务和浏览器均已关闭。
- git diff --check 通过；仅有仓库已有 CRLF 转换提示。

以下是离线模拟请求数，不是线上模型或真实评分质量结果。全部新开关开启，假定稳定来源能精确命中缓存：

| 合成 turn 数 | 原路径结束后调用 | 面试中预分析调用 | 新路径结束后调用 | 新路径总调用 |
| --- | --- | --- | --- | --- |
| 8 | 5 | 0 | 2 | 2 |
| 60 | 9 | 8 | 2 | 10 |
| 180 | 19 | 28 | 2 | 30 |

中长样本总调用量增加，不能宣称整体更省费用；实际 token 数、模型速度、校正版 ID 变化和回退比例都可能改变收益。下一步必须用获准真实样本验证，尤其不能用模拟评分相同证明真实质量不下降。

### 当前未完成的线上工作

尚未执行远端部署、业务库迁移、真实模型调用或真实短中长面试验收。仓库内的 deploy-api.mjs 使用当前环境迁移并启动服务，不是远端发布工具，不能直接针对未知 .env 执行。需要确认生产服务器/发布目录、实际部署方式、数据库备份恢复记录及获准的真实测试企业和账号；不在聊天中传送私钥或完整密钥文件。
