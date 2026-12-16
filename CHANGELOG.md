# 更新日志

本项目版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)：`MAJOR.MINOR.PATCH`。

## [Unreleased]

### Changed

- 跟进官方 wechatide-skill v0.3.11 → v0.3.16（开发者工具内置版本）：静态核对本 MCP 封装
  直连的工具名均在、无废弃且必填参数未变（新增 4 个工具走 `wechatide_call` 透传自动覆盖），
  将 `lib/wechatide.js` 的 `TESTED_SKILL_VERSION` 更新为 `0.3.16`，`wechatide_status` 的
  `versionRelation` 恢复 `equal`。未逐个实调上传/预览等需人工确认的工具。
- **wechatide 通道工具改为软清理，不再触发 ws 自动重连**：`simulator_screenshot` /
  `get_simulator_console` / `get_simulator_network` / `create_preview_qrcode` /
  `auto_preview` / `upload` / `wechatide_call` 依赖 IDE 项目窗口而非 automator ws，
  调用前只清理已死的 `mp` 引用（`softDropStaleConnection`），不自动重连、不拉起
  `cli auto`，避免探活失败误触发 App 重载；窗口问题由错误分类返回
  `ide_window_not_active` blocker 提示显式 `ensure_ready`。automator 直连 14 个工具的
  `ensureAlive` 硬自愈保持不变。

### Added

- **`ensure_ready` 视图层探针与窗口诊断（非阻断）**：新增 `probeViewLayer()`，在逻辑层用
  `wx.createSelectorQuery().selectViewport().boundingClientRect()` 探一次视口，返回
  `viewReady` / `viewProbeError`；结合窗口检查返回 `windowReady`。`ready:true` 语义保持
  「逻辑层可连接」不变（纯逻辑层 `evaluate` / `get_data` 用法不被误伤），`viewReady:false`
  或找不到项目窗口时在返回值里附 `warning` 说明原因。同时修复 `ensure_ready` 在 `mp`
  为死引用时直接返回 `ready:true` 的问题：先 `probeAlive`，死了清掉后走重连流程。
- **元素操作短等待 + 真实原因诊断**：`element_tap` / `element_input` / `element_scroll`
  新增可选 `waitMs`（默认 1500ms，0 表示只查一次），异步渲染不再立刻假失败；
  `page.$` 返回 null 时先跑视图层探针——视图层没响应返回结构化 blocker
  `view_layer_not_ready`，视图层正常才报 `Element not found`，并附带当前页面路由与页面栈深度。
- **`simulator_screenshot` 失败保留窗口原因**：先跑的窗口检查若明确返回
  `project_window_not_found` / `ide_not_running`，错误信息会附上该原因，不再被官方 CLI 的
  泛化报错盖掉。
- **自动最大化 IDE 窗口，治「截图分辨率太低」**：`simulator_screenshot` 与 `ensure_ready`
  新增 `maximizeWindow`（默认 `true`），截图/就绪前把项目窗口拉满再动手。根因是
  `simulator_screenshot` 截的是模拟器面板**当前渲染出来的屏幕像素**，不是设备原生 750px——
  IDE 窗口 280×600 时只能截出 149×321（字糊成一团，肉眼验收等于白做），最大化到
  2576×1416 后是 527×1140。官方 49 个 wechatide 工具没有任何调窗口/缩放的能力
  （`automation_viewport_action` 的 action 只有 `pageScrollTo|screenshot|stopAudits|remote|close`），
  所以新增系统层模块 `lib/window.js`：Windows 用 PowerShell + `ShowWindow(SW_MAXIMIZE)`，
  macOS 用 AppleScript 设 `bounds`（未实测；`restore` 在 macOS 上明确返回
  `restore_unsupported_on_mac`，不做假还原）。窗口以 `project.config.json` 的 `projectname`
  匹配标题，同名窗口按面积取最大，匹配不到时按面积挑最大并返回 `matchedBy=largest` + `warning`
  （排除「项目列表」）；`maximize` 幂等，`changed` 以窗口状态真的变了为准而非「是否调用过」；
  窗口最小化时 `GetWindowRect` 返回图标矩形（约 160×28），故 `before/after` 额外带 `minimized`
  标志，且 `maximize` 会顺带取消最小化。失败不阻断主流程，只把结果放进返回值的 `window` 字段。
  截图宽度 < 450px 时额外返回 `hint` 说明为什么看不清（阈值取 450 而非 600：最大化后正常
  就是 527px，若 527 也报警，每张图都带提示等于没有提示）。
  注意 IDE 重启后窗口会回到上次的小尺寸，故每次测试入口都重新拉一次，而非只做一次。
- **新工具 `ide_window`**（第 32 个）：`action=info|maximize|restore` 读/改 IDE 项目窗口几何，
  返回前后宽高与 `maximized`，用于手动排查窗口状态。不需要 automator 连接。

### Fixed

- **e2e 脚本缺本机配置时不再用示例占位符硬跑**：`e2e-all-tools.js` 与
  `e2e-edge-cases.js` 的 `loadE2EConfig()` 只读 `e2e.config.js`（已 gitignore），
  缺失时返回空配置；容器元素/输入框/子包页/tabBar 页/wxml/表单输入等依赖夹具的
  用例自动 SKIP（不再回落到 `e2e.config.example.js` 的 `/pages/your-tab-page/...`
  等占位符，避免未配置者直接跑出一堆假 FAIL/WARN，也避免误把本机真实配置带进分享）。
- **官方 CLI 的 `project window not found` 归入 `ide_window_not_active`**：
  `classifyCliFailure` 新增匹配（含 `project_window_not_found` / 中文「未找到项目窗口」），
  不再落入通用 `wechatide_error`；hint 明确提示用界面正常打开项目、核对 `--project`
  路径大小写/多副本，并可查 `ide_window info` 或 `ensure_ready` 的 `window` 字段。

## [0.5.0] - 2026-10-21

（0.5.0 为首次发布到 npm 的版本；此前 0.1.0–0.4.0 仅存在于本地开发，未上 registry。）

### Changed

- 跟随微信开发者工具 2.02.2609231 RC / wechatide-skill v0.3.11 / miniprogram-automator 0.13.0
  （2026-10-15 发布）验证：`miniprogram-automator` 依赖 `^0.12.1` → `^0.13.0`。
  注意 0.x 的 caret 不会跨 minor，不手动改永远升不上来。API 层全兼容
  （connect / pageStack / navigateTo / navigateBack / currentPage / evaluate /
  callWxMethod / page.\$ / setData / 元素操作均未变）；`disconnect()` 由同步改异步，
  本 MCP 调用点本就全部 await，且顺带修复了旧版 dispose 不等待 ws 关闭的问题。
  0.13.0 新增 `mp.native()`（鸿蒙原生操控）与 `mp.CDP()`（CDP 透传），暂未封装。

### Added

- **连接自愈（统一机制）**：`dispatch()` 新增 `ensureAlive` 闸门，所有依赖连接的工具
  （automator 直连 14 个 + wechatide 需项目窗口的 7 个）调用前先探活，死了自动重连。
  背景：IDE 重启 / 9420 被占用 / 久置不用都会让 ws **静默断开**，而 `mp` 仍是非 null 的
  死引用——旧逻辑只查 `mp` 是否为 null，于是放行，下游抛一堆底层 ws 错误，表现为
  「截图/console 偶发失败、重试又好了」，Agent 无法据此自助恢复。现在这一层在入口处拦掉：
  活着直接放行，死了自动重连，仍连不上才返回 `connection_lost` 结构化 blocker。
  探活结果有 2s 缓存窗口（`WECHAT_DEVTOOLS_ALIVE_CACHE_MS`），连续调用几乎零额外开销；
  `WECHAT_DEVTOOLS_AUTO_HEAL=0` 可退回旧行为（用于测试旧路径）。
  经两类场景实测：主动 `disconnect` 后直接调 `evaluate` / `simulator_screenshot`；
  以及双实例抢 9420 造成 A 静默死亡后直接调用——均自愈成功。

### Changed

- `e2e-all-tools.js` 新增 `E2E_SAFE=1` 安全模式：跳过 `rebuild` / `build_npm`
  （仅有的两个会改项目状态的工具），其余 60+ 项照跑。让「跑一遍验证」变成随时可做、
  不需要人事先批准的动作；要覆盖它们时不设该变量即可。
- `e2e-all-tools.js` 组1 的 `evaluate` / `get_data` / `page_stack` 三条断言随自愈上线改契约：
  由「未连接时应抛 Not connected」改为「未连接时应自动重连并成功」。组1 更名为
  「静态工具 + 自愈契约」。当前安全模式全量结果：PASS 60 / FAIL 1 / WARN 4 / SKIP 5，
  唯一 FAIL 与 4 个 WARN 均源于本机缺少 `e2e.config.js`（回落到 example 的占位符），与本次改动无关。
- `wechatide_status` 新增官方 skill 版本自检：向 `check_wechatide_status` 上报本 MCP
  验证过的官方 skill 版本（`lib/wechatide.js` 的 `TESTED_SKILL_VERSION`，当前 `0.3.11`），
  官方 skill 随工具升级后返回 `versionRelation: agent_behind` 并附升级提示——
  把「开发者工具更新后本 MCP 要不要跟进」变成 MCP 的自诊断信息。新增 `skillVersion` 参数可覆盖。
- 新增 `wechatide_help` 工具（第 31 个）：官方 wechatide 工具的**动态发现**，离线可用
  （不连 IDE、不触发授权）。不传 `tool` 返回当前开发者工具内置的完整工具清单
  （分组/摘要/必填参数/废弃标记/官方 skill 版本）；传 `tool` 返回该工具完整参数定义
  （含 action 枚举）。数据源为官方 skill 目录的 `tools.yaml` 权威定义，
  回落 `wechatide --help` 解析——官方增改废工具实时反映，本 MCP 不再硬编码官方工具清单，
  从机制上保证「对比不漏」。注意 CLI `--help` 不展示 deprecated 工具
  （当前 `project_setting_get` / `project_setting_update` 均已被官方废弃，
  改为直接读写 `project.config.json`），故以 tools.yaml 为准。
- `upload` / `auto_preview` 工具描述补入官方 pendingTask 恢复规则：重发前必须先用旧
  `taskId` 调 `wechatide_poll_task`（pending 不重发 / success 用旧结果 / 仅
  failed·cancelled·expired 才重发）。

### Fixed

- `wechatide_call` 透传的对象/数组参数修复：`buildFlags` 此前用 `String(value)`，
  对象参数会变成 `"[object Object]"`、数组变成 `"a,b"`——命令不报错但语义全丢（静默传错）。
  现按官方 CLI 的 `<json>` 参数约定序列化为 JSON 文本；超大 JSON 可用官方
  `--<参数>-file <path>` 变体（`wechatide_help` 会展示该变体）。
- `wechatide` 通道新增 `wechatide_auth_required` 错误分类：官方 CLI 输出
  `Failed to connect to WechatIDE` / `requires toolCall:auth` 时不再落入通用错误
  让 Agent 原地重试，而是返回定向 blocker 并提示点「同意」授权。
  此前该现象常被 automator 通道误判成 `port_disabled`，引导使用者白改安全设置。
- `wechatide` 通道新增 `task_not_found` 错误分类：官方返回 `ok:false` + `Task not found`
  时不再空转到 deadline，而是一次抛出定向 blocker，提示重新调用原工具而非继续轮询同一个 `taskId`。
- `README.md` 同步补充上述两种报错的排查条目。

## [0.4.0] - 2026-09-18

首个公开发布。30 个工具，双通道设计。

### Added

- **automator 直连（20 个工具）**，通过 `ws://127.0.0.1:9420` 调试小程序：
  - `evaluate` 在逻辑层执行任意 JS 函数
  - `call_wx_api` 调用同步 `wx.*` API
  - 页面栈与导航：`page_stack` / `navigate_to`（目标为 tabBar 页自动降级 `switchTab`）/ `navigate_back` / `get_current_page`
  - 页面数据与元素：`get_data` / `element_tap` / `element_input` / `element_scroll`
  - 自检与自愈：`preflight` 静态自检、`rebuild`（close → open → auto 重编译并自动重连）、`build_npm`
  - 运行时用例体系：`list_checks` / `run_check`，`checks/` 下自动发现，内置通用用例 `smoke-basic`
  - `ensure_ready` 自动拉起自动化端口，`auto_test` 零参数一键联调
- **官方 wechatide CLI 封装（10 个工具）**，补齐 automator 覆盖不到的能力：
  模拟器截图、console / network 日志、预览二维码、预览推送微信、上传体验版、项目列表、状态查询、异步任务轮询，
  以及 **`wechatide_call` 通用透传**——官方 CLI 的长尾工具（云开发、编译诊断、项目管理等）基本都可达。
- **零配置可移植**：项目根目录 / `cli` 路径 / `wechatide` 路径 / 端口全部自动探测，
  含从微信开发者工具的「最近打开项目」记录兜底定位项目；均可用环境变量覆盖。
- **中文 Windows 编码修复**：CLI 输出改为逐行 UTF-8 试探 + GBK 回落，
  解决 GBK 与 UTF-8 混排导致的中文乱码，以及依赖中文文案的错误识别静默失效。

[Unreleased]: https://github.com/MrC-Sinclair/miniprogram-devtools-mcp/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/MrC-Sinclair/miniprogram-devtools-mcp/releases/tag/v0.4.0

> `Unreleased` 与 `0.4.0` 的比较链接需在本仓库打上 `v0.4.0` tag 后才生效：
>
> ```bash
> git tag -a v0.4.0 -m "v0.4.0"
> git push origin v0.4.0
> ```
