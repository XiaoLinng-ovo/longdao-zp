# BOSS publication investigation: 2026-12-11

## Observed execution

- Job: `ccd997ff-b7a5-46e0-8590-b8e624785eb3`, JAVA engineer.
- Execution: `430783e7-6948-4974-b12d-1364bb95f3e6`.
- API logs: received at `2026-12-11T05:06:14.722Z`, intent saved at
  `05:06:14.908Z`, desktop returned unknown at `05:07:09.923Z`,
  unknown persisted at `05:07:09.952Z`. Beijing time is UTC+8.
- Runtime release: `republish-fix-20261211-r2`; desktop image observed:
  `sha256:b6cc2ea2dd0c5504f6fc95e5c0c4c38ccccebbfe836ae7d6a83de7ad830bcdb0`.
- No second publication was submitted during this investigation.
- Current read-only BOSS screenshot showed the All tab, the entered job
  title, no matching autocomplete suggestion, and other job cards still
  present below. This screenshot does not establish that an exhaustive
  filtered job-list query completed. Keep the submission outcome unknown.

## Confirmed implementation gaps

1. `BossFormAccessibility.publish_button` requires one AT-SPI push button
   with `btn-v2 btn-sure-v2` and the exact publish label. Selection alone
   is not evidence that the platform received a page event.
2. `BossAccessibility.click` checks enabled state and the AT-SPI action
   return, but does not prove viewport visibility, lack of occlusion, or
   execution of the platform event handler.
3. Receipt detection only recognizes exact success/review text in showing
   status bars, alerts or dialogs. Inline form validation is not included
   in the result classification. No request/response evidence was retained.
4. `spawnDesktopLoginChild` uses stderr=ignore. New stderr diagnostics
   alone cannot reach the executor host.
5. Containers use --rm and tmpfs /tmp. Private diagnostic files disappear
   when the session container exits unless extracted before cleanup.

These are confirmed observability gaps, not proof of the historical
failure mechanism. The original session cannot be retroactively instrumented.

## Local changes and verification

Added fail-safe stage callbacks around confirmation, readback, readiness,
the single final action and receipt polling. The adapter records selected
action and return value. Private screenshot/platform evidence includes
button bounds/state and limited feedback, while ordinary diagnostic lines
exclude raw platform text. Screenshot failure does not discard platform
feedback. No automatic retry or inferred success was added.

Linux runtime verification used the observed image, a read-only source
mount, --network none and python3 unittest discovery: 162 tests ran,
160 passed and 2 opt-in live container tests skipped. Windows discovery
was unsuitable because GI/Xlib are not installed and the tests require
the tests directory import layout.

The patch is NOT deployed. The running executor still uses the old image.
No database migration or ledger rewrite was performed in this investigation.

## Remaining steps before another authorized submission

1. Wire bounded sanitized diagnostic ingestion at the executor boundary;
   do not forward arbitrary Chromium stderr into normal logs.
2. Provide private evidence extraction before container cleanup with
   owner-only permissions and bounded retention. Verify timeout/crash paths.
3. Package and verify a new pinned desktop image, then replace the
   executor only when its sessions are idle. Do not discard active login state.
4. Resolve the previous submission as far as platform evidence allows.
   Require action-time authorization for any new real publication.
5. On that authorized attempt, correlate before/after screenshots, button
   bounds/state, action invocation/return, platform validation and receipt.
   A true action return without a page response is still an unknown outcome.

## Follow-up execution: isolated real Chromium probes

Executed on December 11 with the pinned runtime image, network disabled,
production seccomp, cap-drop ALL, and a read-only source mount. No BOSS
account or external publication was used. The offline fixture now records
an explicit static marker when its actual browser click handler runs.

| Scenario | Actual result | Page handler | Verdict |
| --- | --- | --- | --- |
| Normal observed form | submitted | Original success fixture | Passed |
| Two matching buttons | needs_attention | Not received | Passed, no click |
| Disabled button | needs_attention | Not received | Passed, no click |
| Handler with no receipt | unknown | Received | Passed, no inferred success |
| Inline validation | unknown | Received | Classification gap reproduced |
| Button and receipt below viewport | unknown, expected submitted | Received | Regression reproduced |

The offscreen button was at x=19,y=1911,width=43,height=25 on a 1280x800
desktop: visible=true, showing=false. AT-SPI selected press (one matching
action out of two) and returned accepted=true. The browser handler ran
and set the success text, but result_marker excludes the offscreen status
region using STATE_SHOWING. The offscreen smoke intentionally exits 1;
do not relabel it as a passing submission test.

For inline validation, private platform evidence captured the section
text indicating that a job category must be selected. Receipt polling
still returned unknown because it only classifies success/review regions.
Both are reproduced mechanisms, not proof of the historical BOSS failure.

The first isolated startup without production seccomp failed before any
form action. Some parallel initial runs encountered a cached about:blank
document; the fixture-only origin check now refreshes its cache and waits
up to five seconds for that transient state, without trusting other URLs.
Subsequent scenario runs above completed.

The full Linux unit suite before these two additional regression tests
ran 162 tests: 160 passed, 2 opt-in integration tests skipped.
The live app task refresh retained unknown. Its original desktop session
is unavailable; docker ps showed no live desktops before these probes.
No deployment, migration, ledger rewrite, or new real submission occurred.
Sanitized host ingestion and private evidence export remain unfinished;
the diagnostics patch must not be represented as production-ready.

## Playwright migration checkpoint

岗位发布流程已切换到 Python Playwright 的 persistent Chromium context。发布按钮通过同源 DOM 语义和结构动态定位，要求唯一、可见、启用，并先用 Playwright actionability trial 检查，再 hover 和二次 trial，最后只执行一次真实 `locator.click()`。没有固定坐标、`force=True`、DOM 脚本点击或私有 BOSS 发布 API。

点击前失败返回 `needs_attention`，点击已发出但没有可见成功/审核回执返回 `unknown`，不会自动重试。离线探针覆盖正常、屏幕外自动滚动、禁用、重复按钮、表单校验和无回执场景；测试只证明本地 fixture 的浏览器行为，不代表本轮已向 BOSS 真实提交。登录和只读岗位检查仍使用旧的 AT-SPI 基础能力。

## Source checkpoint: dynamic pointer submission

The final submit path now resolves a unique publish control through AT-SPI,
reads live screen bounds, checks showing/enabled state and accessible hit
ancestry, then uses XTEST pointer motion and a single press/release. The
target is revalidated after hover. There is no doAction fallback when pointer
support is absent. Accessible hit testing is not a proven replacement for
DOM hit testing of every possible overlay.

An isolated real Chromium normal-form smoke received the actual page click
handler and classified the fixture receipt as submitted. No real BOSS
publication was executed with this new path, and this source checkpoint does
not deploy it. The earlier offscreen receipt and validation classification
gaps remain open pending further testing. Playwright was discussed but not
implemented.

Pre-commit verification on December 11, 2026:

- Linux desktop suite: 173 tests, passed with 2 optional integration skips.
- Related frontend suite: 161 tests across 8 files, all passed.
- Runtime management suite: 20 tests, all passed.
- API TypeScript check: passed.
- Diff whitespace check: passed.
