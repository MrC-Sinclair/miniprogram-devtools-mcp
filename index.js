#!/usr/bin/env node
/**
 * miniprogram-devtools-mcp: 通过 miniprogram-automator 操控微信开发者工具的 MCP server
 *
 * 工作机制：
 * 1. 调用 ensure_ready：自动探测端口 → 未监听则 spawn cli 启动 → 连接（全自助）
 * 2. 或直接调用 connect 连接已运行的自动化端口
 * 3. 暴露 32 个工具：
 *    - automator 直连（20）：ensure_ready/auto_test/connect/disconnect/status/evaluate/page_stack/
 *      navigate_to/navigate_back/get_current_page/call_wx_api/get_data/element_tap/element_input/
 *      element_scroll/preflight/rebuild/build_npm/list_checks/run_check
 *    - 官方 wechatide CLI 封装（11，补 automator 覆盖不到的能力，含 wechatide_call 通用透传
 *      与 wechatide_help 官方工具动态发现）：
 *      wechatide_status/wechatide_poll_task/wechatide_help/simulator_screenshot/get_simulator_console/
 *      get_simulator_network/create_preview_qrcode/auto_preview/upload/project_list/wechatide_call
 *    - 系统层（1）：ide_window（最大化/还原 IDE 项目窗口——截图分辨率取决于模拟器面板尺寸，
 *      官方 49 个工具没有调窗口的能力，只能动操作系统窗口）
 *
 * 设计原则：AI Agent 优先自助（ensure_ready），仅 DevTools 未安装/未登录/服务端口未开
 * 这 3 种情况才需人工介入，错误返回会明确标注 blocker 字段。
 *
 * 可移植性：CLI 路径与项目根目录均自动探测（支持 WECHAT_DEVTOOLS_CLI / WECHAT_DEVTOOLS_PROJECT
 * 环境变量覆盖，Windows + macOS 双平台），换机器拷贝本目录即可直接使用。
 */

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');
const automator = require('miniprogram-automator');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { findCli, resolveProject, cliCandidates, CLI_ENV, PROJECT_ENV } = require('./lib/config');
const { preflight } = require('./lib/preflight');
const {
  rebuild,
  startAutoPort,
  checkPort: checkPortUtil,
  buildNpm,
  sleep,
  isServicePortDisabled,
} = require('./lib/rebuild');
const { listChecks, runChecks } = require('./lib/checks');
const ideWindow = require('./lib/window');
const {
  findWechatide,
  callWechatide,
  buildFlags,
  WechatideError,
  CLIENT_ENV,
  TOKEN_ENV,
  TESTED_SKILL_VERSION,
  listOfficialTools,
  getToolHelp,
} = require('./lib/wechatide');

/** 版本号以 package.json 为唯一来源，避免发版后 serverInfo 还报旧号 */
const PKG_VERSION = require('./package.json').version;

/**
 * wechatide_call 透传的护栏提示。官方工具清单**不在此硬编码**——
 * 随开发者工具版本增减，写死就会漏/腐烂；清单与参数一律由 wechatide_help
 * 动态获取（跑官方 CLI 自己的 --help / -h，永远与当前安装版本一致）。
 */
const WECHATIDE_PASSTHRU_NOTES =
  'automation_* 会与本 MCP 的自动化会话抢连接（已连接时会被拒绝，先 disconnect）；' +
  'quit/project_remove/debug_clear_cache 是破坏性操作，args 里需 {"confirm": true}；' +
  '对象/数组参数传 JSON 值即可（自动序列化），超大 JSON 可用官方 --<参数>-file 变体；' +
  '不确定工具名或参数时，先调 wechatide_help 动态查询，不要凭记忆编造。';

// 默认配置
const DEFAULT_PORT = 9420;
const PORT_SCAN_FROM = 9420; // 自动化端口扫描起点（DevTools 默认从 9420 起分配）
const PORT_SCAN_TO = 9430; // 扫描终点，覆盖手动 `--auto-port` 的常用取值
const API_TIMEOUT_MS = 30000; // automator API 调用超时，避免无限等待
const CLI_START_TIMEOUT_MS = 90000; // cli auto 启动到端口就绪的最长等待
const CLI_POLL_INTERVAL_MS = 3000; // 端口轮询间隔

const CLI_CANDIDATES = cliCandidates();

// 全局连接状态
let mp = null; // MiniProgram 实例
let currentPort = null;
let lastAliveAt = 0; // 最近一次探活成功的时间戳，用于给连续调用做缓存，避免每次工具调用都探一次

// 连接自愈开关：默认开。IDE 重启 / 9420 被占用 / 长时间闲置都会让 ws 静默断开，
// 而 mp 仍是非 null 的死引用——不探活的话下游只会抛一堆底层 ws 错误，
// 表现为「莫名失败」而非「未连接」，Agent 无法据此自助恢复。
// 设 WECHAT_DEVTOOLS_AUTO_HEAL=0 可退回旧行为（只查 mp 是否为 null）。
const AUTO_HEAL = process.env.WECHAT_DEVTOOLS_AUTO_HEAL !== '0';
// 探活结果缓存窗口：一次会话里的连续工具调用不必反复探活，大幅调用几乎零额外开销
const ALIVE_CACHE_MS = Number(process.env.WECHAT_DEVTOOLS_ALIVE_CACHE_MS) || 2000;

// ============ 工具函数 ============

/** 带超时的 Promise 包装，避免 automator API 无限挂起；无论哪方先落定都清除定时器，避免泄漏 */
async function withTimeout(promise, ms = API_TIMEOUT_MS, label = 'api') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout ${ms}ms calling ${label}`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** 确保已连接，否则抛错 */
function ensureConnected() {
  if (!mp) {
    throw new Error(
      'Not connected. Call `ensure_ready` (auto-starts DevTools automation port) or `connect` first.'
    );
  }
}

/** 单条工具返回文本上限（约 100KB），避免大 payload（如完整 globalData）撑爆 LLM 上下文。
 *  可用环境变量 WECHAT_DEVTOOLS_MAX_OUTPUT（字符数）覆盖。 */
const MAX_TEXT_LEN = Number(process.env.WECHAT_DEVTOOLS_MAX_OUTPUT) || 100000;

/** 格式化成功返回 */
function ok(data) {
  let text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  if (text.length > MAX_TEXT_LEN) {
    text =
      text.slice(0, MAX_TEXT_LEN) +
      `\n... [已截断：原始长度 ${text.length} 字符，超过上限 ${MAX_TEXT_LEN}]`;
  }
  return {
    content: [{ type: 'text', text }],
  };
}

/** 格式化错误返回 */
function err(message) {
  return {
    content: [{ type: 'text', text: `Error: ${message}` }],
    isError: true,
  };
}

/**
 * 结构化错误返回：JSON body 携带 blocker 字段，便于 Agent 判断自助还是找人工
 * blocker 取值：
 *   - not_installed          DevTools 未安装（候选路径均无 cli.bat）→ 需人工
 *   - not_logged_in          DevTools 未登录（cli 启动失败/被拒）→ 需人工扫码
 *   - port_disabled          DevTools 安全设置未开服务端口 → 需人工开启
 *   - start_timeout          cli.bat 启动后端口迟迟未监听（可能未登录/编译慢）→ 附 cli 输出
 *   - project_path_required  Agent 未传 projectPath → Agent 补参数即可
 *   - connect_failed         端口已监听但 automator 连接失败（可能项目未编译完）→ 稍后重试
 */
function errBlock(blocker, detail, hint) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ error: detail, blocker, hint }, null, 2),
      },
    ],
    isError: true,
  };
}

/**
 * 扫描端口段内已监听的自动化端口。
 * DevTools 可能已被别的工具或上一次手动 `cli.bat auto` 开在非默认端口，
 * 此时若死守默认端口会误判为「未启动」并重复拉起一个端口。
 */
async function scanListeningPorts(from = PORT_SCAN_FROM, to = PORT_SCAN_TO) {
  for (let p = from; p <= to; p++) {
    // eslint-disable-next-line no-await-in-loop
    if (await checkPort(p)) return p;
  }
  return null;
}

/** 端口探测：复用 lib/rebuild 的 checkPort（别名 checkPortUtil），避免两份实现漂移 */
function checkPort(port) {
  return checkPortUtil(port);
}

// ============ wechatide（官方 CLI）封装层共用 ============

/**
 * 解析 wechatide 调用上下文；CLI 不存在时抛 WechatideError。
 * client/token 支持每工具参数覆盖 → 环境变量 → 默认值。
 */
function wechatideContext(args = {}) {
  const cliPath = findCli();
  const wechatidePath = findWechatide(cliPath);
  if (!wechatidePath) {
    throw new WechatideError(
      'wechatide_not_installed',
      `wechatide CLI not found（候选目录与 ${cliPath || 'cli.bat'} 同目录均已探测）`,
      `微信开发者工具 2.x 自带 wechatide 命令，未找到说明安装不完整或版本过旧；` +
        `也可设置环境变量 WECHAT_DEVTOOLS_WECHATIDE 指向 wechatide.cmd (macOS: wechatide)`
    );
  }
  return {
    wechatidePath,
    client: args.client || process.env[CLIENT_ENV] || undefined,
    token: args.token || process.env[TOKEN_ENV] || undefined,
  };
}

/** 统一把 wechatide 异常转成 MCP 错误返回 */
function wechatideErr(e) {
  if (e instanceof WechatideError) return errBlock(e.blocker, e.message, e.hint);
  return err(e.message);
}

/** wechatide 工具共用的 projectPath 解析（不传则自动探测） */
function wechatideProject(args) {
  const projectPath = resolveProject(args.projectPath);
  if (!projectPath) {
    throw new WechatideError(
      'project_path_required',
      'Could not resolve mini program project root',
      `传 projectPath 参数或设置环境变量 ${PROJECT_ENV}`
    );
  }
  return projectPath;
}

/**
 * 测试前把 IDE 项目窗口拉到最大（幂等，已最大化时不改变窗口）。
 *
 * 为什么必须做：`simulator_screenshot` 截的是模拟器面板**当前渲染出来的屏幕像素**，
 * 不是设备原生 750px。窗口被压小时模拟器跟着缩，实测 280×600 窗口只能截出 149×321，
 * 肉眼验收 UI 等于白做；最大化后是 527×1140。官方 49 个 wechatide 工具没有任何
 * 调窗口/缩放的能力（automation_viewport_action 只有 scroll/screenshot/remote/close），
 * 只能从操作系统层动窗口，这就是 lib/window.js 的职责。
 *
 * 失败不阻断主流程：窗口没拉大不该让截图/连接直接失败，结果塞进返回值让调用方自己判断。
 */
async function ensureMaxWindow(projectPath, enabled = true) {
  // MCP 客户端偶尔会把布尔参数序列化成字符串，别让 "false" 被当成真值把窗口拉大
  const off = enabled === false || enabled === 'false' || enabled === 0 || enabled === '0';
  if (off) return { ok: true, skipped: true, reason: 'maximizeWindow=false' };
  try {
    return await ideWindow.maximize({ projectPath });
  } catch (e) {
    return { ok: false, reason: 'window_control_failed', error: e.message };
  }
}

// ============ MCP 工具定义 ============

const TOOLS = [
  {
    name: 'ensure_ready',
    description:
      '确保微信开发者工具自动化调试就绪（推荐入口，全自动）。流程：已连接则直接返回 → ' +
      '端口已监听则直接连接 → 否则自动查找 cli.bat 并启动 `cli.bat auto --project <projectPath> ' +
      '--auto-port <port>` 等端口就绪后连接。失败时返回结构化 blocker，仅以下情况需人工介入：' +
      'DevTools 未安装 / 未登录（需扫码）/ 设置-安全设置-服务端口未开启。' +
      'projectPath 和 port 均可省略：项目路径自动探测（含 DevTools 最近打开列表），端口自动扫描 9420-9430。' +
      '返回 ready:true 只表示逻辑层可连接；另附 viewReady（视图层渲染探针：wx.createSelectorQuery 能否返回）' +
      '与 windowReady（IDE 项目窗口是否存在）。viewReady:false 不阻断（纯逻辑层 evaluate 仍可用），但会带 warning——' +
      '此时元素查询与页面渲染会失败，需在开发者工具界面里正常打开项目窗口。',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: {
          type: 'string',
          description:
            '小程序项目绝对路径。可省略：自动探测顺序为 环境变量 → cwd 向上找 project.config.json → DevTools「最近打开的项目」',
        },
        port: {
          type: 'number',
          description: '自动化端口，默认 9420（未监听时自动扫描 9420-9430）',
          default: 9420,
        },
        maximizeWindow: {
          type: 'boolean',
          description:
            '就绪后把 IDE 项目窗口最大化（默认 true）。截图分辨率取决于模拟器面板尺寸，' +
            '窗口小会截出百来像素宽的糊图，故默认拉满；传 false 可关闭',
          default: true,
        },
      },
    },
  },
  {
    name: 'auto_test',
    description:
      '一键自动化联调（无需任何参数）：自动定位项目 → 自动拉起/连接开发者工具自动化端口 → ' +
      '静态自检 preflight → 运行时用例 run_check，返回带 pass 字段的合并报告。' +
      'preflight 报 error 时短路返回，不在坏状态下跑运行时用例。' +
      '失败时报告里带 blocker 与 hint，按其提示自助修复（如 build_npm）后再重试。',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: {
          type: 'string',
          description: '小程序项目绝对路径；省略则自动探测',
        },
        port: {
          type: 'number',
          description: '自动化端口；省略则扫描 9420-9430',
        },
        checkName: {
          type: 'string',
          description: '只跑指定的运行时用例名（等价 run_check 的 name）；省略则跑 checks/ 下全部用例',
        },
      },
    },
  },
  {
    name: 'connect',
    description:
      '连接微信开发者工具自动化端口（ws://127.0.0.1:9420）。适用于端口已由 cli.bat auto ' +
      '启动的场景。若不确定端口状态，优先调用 ensure_ready（会自动启动端口并连接），' +
      '本工具失败时也应改调 ensure_ready 自助恢复。',
    inputSchema: {
      type: 'object',
      properties: {
        port: {
          type: 'number',
          description: '自动化端口，默认 9420',
          default: 9420,
        },
      },
    },
  },
  {
    name: 'disconnect',
    description: '断开与微信开发者工具的连接（不关闭开发者工具本身）',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'status',
    description: '查询当前连接状态和当前页面',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'evaluate',
    description:
      '在小程序逻辑层（AppService）执行 JS 函数。传函数字符串，如 "() => 1+2" 或 "() => JSON.stringify(getApp().globalData)"。可访问 wx、getApp、getCurrentPages 等。',
    inputSchema: {
      type: 'object',
      properties: {
        fn: {
          type: 'string',
          description: '要执行的函数表达式字符串，必须是箭头函数或 function 形式',
        },
      },
      required: ['fn'],
    },
  },
  {
    name: 'page_stack',
    description: '获取当前小程序页面栈',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'navigate_to',
    description: '跳转到应用内某个页面（等同 wx.navigateTo）；目标为 tabBar 页时自动降级 switchTab',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: '目标页面路径，如 pages/index/index',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'navigate_back',
    description:
      '关闭当前页面，返回上一页面或多级页面（等同 wx.navigateBack）。' +
      'delta 大于页面栈深度时会自动收敛（只返回到栈底），不会空转等待',
    inputSchema: {
      type: 'object',
      properties: {
        delta: {
          type: 'number',
          description: '返回的页面数，默认 1；传 0 或负数表示不返回',
          default: 1,
        },
      },
    },
  },
  {
    name: 'get_current_page',
    description: '获取当前页面实例：路径、query、data',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'call_wx_api',
    description:
      '调用同步 wx.* API（如 getSystemInfoSync、getStorageSync 等）。异步 API 请用 evaluate 自行处理。',
    inputSchema: {
      type: 'object',
      properties: {
        method: {
          type: 'string',
          description: 'wx 上的方法名，如 "getSystemInfoSync"',
        },
        args: {
          type: 'array',
          description: '传给该方法的参数（同步 API 通常无参数）',
          items: {},
        },
      },
      required: ['method'],
    },
  },
  {
    name: 'get_data',
    description: '读取当前页面的 data 对象',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'element_tap',
    description:
      '点击当前页面的元素（通过选择器）。找不到时会等待重试（waitMs 默认 1500ms）；' +
      '视图层未渲染时返回 view_layer_not_ready，而不是误导性的 Element not found',
    inputSchema: {
      type: 'object',
      properties: {
        selector: {
          type: 'string',
          description: 'CSS-like 选择器，如 ".btn-submit" 或 "#login-btn"',
        },
        waitMs: {
          type: 'number',
          description: '找不到元素时的等待重试时长（毫秒），默认 1500；0 表示只查一次不重试',
          default: 1500,
        },
      },
      required: ['selector'],
    },
  },
  {
    name: 'element_input',
    description: '在当前页面的输入框输入内容（找不到元素时按 waitMs 短等待重试，默认 1500ms）',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: '输入框选择器' },
        value: { type: 'string', description: '要输入的内容' },
        waitMs: {
          type: 'number',
          description: '找不到元素时的等待重试时长（毫秒），默认 1500；0 表示只查一次不重试',
          default: 1500,
        },
      },
      required: ['selector', 'value'],
    },
  },
  {
    name: 'element_scroll',
    description:
      '在当前页面或指定滚动容器内滚动到坐标 (x, y)。' +
      '注意：容器级滚动只对 <scroll-view> 元素生效，其它标签请去掉 selector 走页面级滚动',
    inputSchema: {
      type: 'object',
      properties: {
        selector: {
          type: 'string',
          description: '滚动容器选择器（必须是 scroll-view），不传则操作页面级滚动',
        },
        x: { type: 'number', description: '横向滚动目标位置（px），默认 0', default: 0 },
        y: { type: 'number', description: '纵向滚动目标位置（px），默认 0', default: 0 },
        waitMs: {
          type: 'number',
          description: '指定 selector 时找不到元素的等待重试时长（毫秒），默认 1500；0 表示只查一次',
          default: 1500,
        },
      },
    },
  },
  {
    name: 'preflight',
    description:
      '联调/编译前静态自检，无需连接开发者工具。检查：关键 JSON 可解析（app.json 等）、' +
      'app.json 的 pages 与分包 pages 有对应源码、usingComponents 指向的组件四件套齐全、' +
      'tabBar 图标存在、miniprogram_npm 是否已构建、自动化端口是否监听。' +
      '返回 { pass, errors[], warnings[], stats }，errors 非空即必须修。',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: {
          type: 'string',
          description: '小程序项目根目录，不传则自动探测（环境变量 → 向上查找 project.config.json）',
        },
        port: {
          type: 'number',
          description: '顺带探测的自动化端口，默认 9420',
          default: 9420,
        },
      },
    },
  },
  {
    name: 'rebuild',
    description:
      '强制开发者工具重新编译：cli close --project → cli open --project → cli auto 重启自动化端口。' +
      '用于「解析 project.config.json 失败 / 未找到 xxx.js」等 IDE 坏状态的自动恢复，' +
      'reconnect=true 时会在端口就绪后自动重连 miniprogram-automator，全程无需人工点编译。',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: {
          type: 'string',
          description: '小程序项目根目录，不传则自动探测',
        },
        port: {
          type: 'number',
          description: '自动化端口，默认 9420',
          default: 9420,
        },
        timeoutMs: {
          type: 'number',
          description: '等待自动化端口就绪的最长毫秒数，默认 120000',
          default: 120000,
        },
        withAutoPort: {
          type: 'boolean',
          description: '是否重启自动化端口并重连，默认 true',
          default: true,
        },
        reconnect: {
          type: 'boolean',
          description: '端口就绪后是否自动 reconnect automator，默认 true',
          default: true,
        },
      },
    },
  },
  {
    name: 'build_npm',
    description:
      '执行 `cli build-npm --project <path>`，等价于开发者工具的「工具 → 构建 npm」。' +
      'preflight 报「miniprogram_npm 为空」时调用本工具一键修复，无需人工点菜单。',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: {
          type: 'string',
          description: '小程序项目根目录，不传则自动探测',
        },
        timeoutMs: {
          type: 'number',
          description: '最长等待毫秒数，默认 180000',
          default: 180000,
        },
      },
    },
  },
  {
    name: 'list_checks',
    description: '列出 checks/ 目录下可用的运行时用例（名称 + 说明），供 run_check 选择',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'run_check',
    description:
      '执行 checks/ 目录下的运行时用例（需已连接，先调 ensure_ready）。不传 name 则全部执行。' +
      '每个用例文件导出 { name, description, run(ctx) }，ctx 提供 { mp, automator, withTimeout, sleep, projectRoot }。' +
      '新增用例只需往 checks/ 丢一个 .js 文件，无需改动本 server。',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: '用例名称或文件名（如 "component-render"）；不传则执行全部用例',
        },
        projectPath: {
          type: 'string',
          description: '小程序项目根目录，会作为 ctx.projectRoot 传给用例；不传则自动探测',
        },
      },
    },
  },
  // ============ wechatide（官方 CLI 封装）：automator 覆盖不到的能力 ============
  {
    name: 'wechatide_status',
    description:
      '读取微信开发者工具状态（走官方 wechatide CLI）：登录态 loginExpired、当前用户、' +
      '是否启用 CLI 令牌 tokenRequired、以及官方 wechatide-skill 版本关系 versionRelation' +
      '（equal / agent_ahead / agent_behind）。首次调用会触发一次客户端授权弹窗（默认客户端名 miniprogram-mcp）；' +
      '若用户未及时点击，约 12s 后返回 {pending, taskId, userAction}——把 userAction 原样转告用户，' +
      '确认后用 wechatide_poll_task 续查。不触发登录；登录失效时提示人工扫码。' +
      'versionRelation=agent_behind 表示官方 skill 已比本 MCP 验证过的版本更新，' +
      '返回值里会带升级提示。',
    inputSchema: {
      type: 'object',
      properties: {
        client: {
          type: 'string',
          description: '客户端简称（须与首次授权弹窗一致）；默认 miniprogram-mcp，可用环境变量 WECHATIDE_CLIENT 覆盖',
        },
        token: {
          type: 'string',
          description: 'CLI 访问令牌；工具未启用令牌校验时省略，可用环境变量 WECHATIDE_TOKEN 覆盖',
        },
        skillVersion: {
          type: 'string',
          description:
            '上报给官方的 skill 版本（用于 versionRelation 比对）；默认本 MCP 验证过的官方 skill 版本，一般无需传',
        },
      },
    },
  },
  {
    name: 'wechatide_poll_task',
    description:
      '查询 wechatide 异步任务结果。upload 等工具返回 { pending: true, taskId } 时（等待你在' +
      '开发者工具内确认），用本工具带 taskId 续查；任务完成返回最终 result。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '异步工具返回的 taskId' },
        client: { type: 'string', description: '客户端简称；默认同 wechatide_status' },
        token: { type: 'string', description: 'CLI 访问令牌；默认同 wechatide_status' },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'simulator_screenshot',
    description:
      '截取模拟器画面（走官方 wechatide CLI），返回 { path, imageWidth, imageHeight }。' +
      '默认输出长边 1280 的优化 JPEG；optimize=false 时写原始 PNG。需项目窗口已打开（可先 ensure_ready）。' +
      '**截图前会自动把 IDE 项目窗口最大化**——截图是模拟器面板的屏幕像素截图，窗口小则图小' +
      '（实测 280×600 窗口只有 149×321，最大化后 527×1140）；返回值里的 window 字段是本次窗口几何，' +
      'imageWidth < 450 时会附 hint 说明为什么看不清',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: '小程序项目根目录；不传则自动探测' },
        path: { type: 'string', description: '截图输出路径；不传写入系统临时目录并返回路径' },
        wait: { type: 'number', description: '截图前固定等待秒数（0-10）' },
        waitForSelector: { type: 'string', description: '截图前等待出现的选择器' },
        optimize: { type: 'boolean', description: '是否优化尺寸（默认 true=JPEG）；false 时原始 PNG' },
        quality: { type: 'number', description: 'JPEG 质量 1-100，默认 80，仅 optimize=true 生效' },
        maximizeWindow: {
          type: 'boolean',
          description:
            '截图前先把 IDE 项目窗口最大化（默认 true）。截图宽度取决于模拟器面板渲染尺寸，' +
            '窗口被压小会截出百来像素宽的糊图；传 false 可关闭',
          default: true,
        },
      },
    },
  },
  {
    name: 'ide_window',
    description:
      '读取 / 最大化 / 还原微信开发者工具的**项目窗口**（系统层操作，不依赖 automator 与 CLI）。' +
      'action=info 只读返回 { title, hwnd, matchedBy, before/after 宽高、maximized、minimized }；maximize 幂等（已最大化则 ' +
      'changed=false，changed 以窗口状态真的变了为准）；restore 还原（**仅 Windows**，macOS 返回 ' +
      'restore_unsupported_on_mac）。用途：截图分辨率取决于模拟器面板渲染尺寸，窗口被压小会截出' +
      '百来像素宽的糊图，而官方 49 个 wechatide 工具没有任何调窗口/缩放的能力。' +
      'simulator_screenshot 与 ensure_ready 已默认自动最大化，本工具用于手动排查窗口状态。' +
      'matchedBy=largest 表示没按 projectname 匹配上、退化为面积最大的窗口（返回值带 warning）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['info', 'maximize', 'restore'],
          description: 'info=只读查询（默认）；maximize=最大化；restore=还原',
          default: 'info',
        },
        projectPath: {
          type: 'string',
          description: '小程序项目根目录；用于读 projectname 精确匹配窗口标题，不传则按窗口面积挑最大的',
        },
      },
    },
  },
  {
    name: 'get_simulator_console',
    description:
      '读取小程序 console 日志缓冲区（走官方 wechatide CLI），对缓冲区执行 grep 过滤并返回命中行。' +
      'command 传 grep 命令字符串：\'grep -n .\' 取全部、\'grep -i error\' 过滤 error、\'grep -n warn\' 过滤 warn。' +
      'Windows 下正则/含空格的模式要用单引号（如 \'grep -iE \'\'error|fail\'\'），双引号会被命令行吞掉。' +
      '返回空字符串代表没有匹配行，不代表 console 为空。',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: '小程序项目根目录；不传则自动探测' },
        command: {
          type: 'string',
          description: "grep 命令字符串（不含文件名），如 'grep -n .'；不传默认 'grep -n .'（全部）",
        },
      },
    },
  },
  {
    name: 'get_simulator_network',
    description:
      '读取小程序 network 请求缓冲区（走官方 wechatide CLI），对缓冲区执行 grep 过滤并返回命中行。' +
      "command 传 grep 命令字符串：'grep -n .' 取全部请求、'grep -i fail' 过滤失败请求。",
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: '小程序项目根目录；不传则自动探测' },
        command: {
          type: 'string',
          description:
            "grep 命令字符串（不含文件名），如 'grep -n .'；不传默认 'grep -n .'（全部）。" +
            'Windows 下含正则/空格的模式请用单引号',
        },
      },
    },
  },
  {
    name: 'create_preview_qrcode',
    description:
      '生成小程序预览二维码（走官方 wechatide CLI），扫码后在微信中打开预览版。' +
      '默认 qr-format=window 在开发者工具新窗口展示二维码；qr-format=image + qr-output 可输出图片文件。' +
      '上传/发布相关操作仅在用户明确要求时调用。',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: '小程序项目根目录；不传则自动探测' },
        qrFormat: { type: 'string', enum: ['window', 'image'], description: '二维码展示方式，默认 window' },
        qrOutput: { type: 'string', description: '二维码图片输出路径（qrFormat=image 时使用）' },
        pagePath: { type: 'string', description: '预览打开的页面路径，如 pages/index/index' },
        query: { type: 'string', description: "预览页面参数，如 'a=b&c=d'" },
        scene: { type: 'string', description: '预览进入的场景值，如 1001' },
      },
    },
  },
  {
    name: 'auto_preview',
    description:
      '把预览版直接推送到开发者的微信（走官方 wechatide CLI），无需扫码取二维码。' +
      '需要当前登录用户有该 AppID 的预览权限。仅在用户明确要求预览时调用。' +
      '返回 {pending, taskId, userAction} 时（等待用户在开发者工具内确认）先转告用户；' +
      '重试前必须先用旧 taskId 调 wechatide_poll_task，pending 不得重发、' +
      'success 直接用旧结果、仅 failed/cancelled/expired 才允许重发。',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: '小程序项目根目录；不传则自动探测' },
        pagePath: { type: 'string', description: '预览打开的页面路径' },
        query: { type: 'string', description: "预览页面参数，如 'a=b&c=d'" },
        scene: { type: 'string', description: '预览进入的场景值' },
      },
    },
  },
  {
    name: 'upload',
    description:
      '上传代码包发布体验版（走官方 wechatide CLI）。仅在用户明确要求「上传代码」「发布体验版」时调用；' +
      '需用户在开发者工具内确认时，约 45s 内未确认即返回 {pending, taskId, userAction}——' +
      '把 userAction 转告用户，确认后用 wechatide_poll_task 续查。' +
      '重试/重新发起前必须先用旧 taskId 调 wechatide_poll_task：pending 不得重发、' +
      'success 直接用旧结果、仅 failed/cancelled/expired 才允许重发（官方 pendingTask 恢复规则）。',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: '小程序项目根目录；不传则自动探测' },
        version: { type: 'string', description: '上传的版本号，如 1.0.0（必填）' },
        desc: { type: 'string', description: '版本描述信息' },
      },
      required: ['version'],
    },
  },
  {
    name: 'project_list',
    description:
      '列出微信开发者工具已导入的项目列表（走官方 wechatide CLI，只读）。' +
      '返回 { projects: [{ projectPath, projectName, appId, compileType }] }。' +
      '不等于打开项目窗口；找项目路径时优先用它。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['miniprogram', 'other', 'all'],
          description: '列表范围：miniprogram（默认）、other、all',
        },
      },
    },
  },
  {
    name: 'wechatide_help',
    description:
      '官方 wechatide 工具的动态清单与参数查询（离线可用，不连接 IDE、不触发授权）：' +
      '不传 tool 返回当前开发者工具内置的完整工具清单（分组/名称/摘要/官方 skill 版本号/工具总数）；' +
      '传 tool 返回该工具的完整参数定义（必填项、类型、action 枚举、--xxx-file 变体）。' +
      '官方工具随开发者工具版本实时增减，本工具反映当前安装版本的事实——' +
      '用 wechatide_call 透传任何工具前先在这里确认名称与参数，这是「不漏官方能力」的保障。',
    inputSchema: {
      type: 'object',
      properties: {
        tool: {
          type: 'string',
          description: '官方工具名（下划线命名，如 simulator_screenshot / automation_element_action）；不传则列出全部工具',
        },
        client: {
          type: 'string',
          description: '客户端简称（查参数时随命令上报）；默认 miniprogram-mcp',
        },
        token: { type: 'string', description: 'CLI 访问令牌；查询帮助一般不需要' },
      },
    },
  },
  {
    name: 'wechatide_call',
    description:
      '通用透传：调用任意官方 wechatide CLI 工具（覆盖未单独封装的长尾能力，' +
      '如云开发 cloud_*、get_user_appids、simulator_refresh、simulator_open_page、' +
      'compile_wxml/compile_wxss、debug_clear_cache、login、share_minicode 等；' +
      '完整清单用 wechatide_help 动态获取）。' +
      'args 传参数对象（key 用 camelCase 或 kebab-case，自动转 --kebab-flag）；' +
      '传 projectPath 会自动注入 --project。' +
      WECHATIDE_PASSTHRU_NOTES,
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: '官方 wechatide 工具名（下划线命名），如 cloud_fn_list' },
        args: {
          type: 'object',
          description: '工具参数对象，如 {"env": "cloud1-xxx", "path": "functions/login"}；confirm 仅用于破坏性操作',
          additionalProperties: true,
        },
        projectPath: { type: 'string', description: '小程序项目根目录；传入则自动注入 --project' },
        client: { type: 'string', description: '客户端简称；默认同 wechatide_status' },
        token: { type: 'string', description: 'CLI 访问令牌；默认同 wechatide_status' },
        timeoutMs: { type: 'number', description: '单次命令超时毫秒，默认 180000' },
      },
      required: ['tool'],
    },
  },
];

// ============ 工具实现 ============

/** 实际建立 automator 连接（ensure_ready / connect 共用） */
async function doConnect(port) {
  const wsEndpoint = `ws://127.0.0.1:${port}`;
  mp = await withTimeout(automator.connect({ wsEndpoint }), 15000, 'connect');
  currentPort = port;
  lastAliveAt = 0; // 握手成功不代表 AppService 就绪，下次调用仍探一次活
  return wsEndpoint;
}

/**
 * 带重试的连接。IDE 刚重启时端口虽已监听，但 automator 握手（版本协商）会失败，
 * 需等窗口初始化完成，故失败后间隔重试而非直接报错。
 */
async function connectWithRetry(port, attempts = 5, delayMs = 3000) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await doConnect(port);
    } catch (e) {
      lastErr = e;
      mp = null;
      currentPort = null;
      await sleep(delayMs);
    }
  }
  throw lastErr;
}

/**
 * 等待小程序运行时（AppService）就绪：轮询 evaluate 探针直到成功。
 * rebuild / 首次启动后必须调用，否则 evaluate 会超时（IDE 后台仍在编译）。
 * 探针要求 getApp() 已实例化——build_npm/重编译后 wx 对象先于 App 出现，
 * 只探 wx 会误判就绪，用例会在半初始化状态下跑挂。
 * 兜底：超时窗口后半段若 wx 可用但 getApp() 仍为空（存在无 App() 的项目形态），放行。
 */
async function waitRuntimeReady(timeoutMs = 90000, intervalMs = 2000) {
  ensureConnected();
  const deadline = Date.now() + timeoutMs;
  const graceAt = Date.now() + timeoutMs * 0.6;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const probe = await withTimeout(
        mp.evaluate(() => {
          if (typeof wx === 'undefined') return 'no-wx';
          const app = typeof getApp === 'function' ? getApp() : null;
          return app ? 'ready' : 'app-not-ready';
        }),
        8000,
        'runtimeProbe'
      );
      if (probe === 'ready') return true;
      if (probe === 'app-not-ready' && Date.now() >= graceAt) return true;
      lastErr = new Error(`runtime probe returned ${probe}`);
    } catch (e) {
      lastErr = e;
    }
    await sleep(intervalMs);
  }
  throw new Error(`runtime not ready within ${timeoutMs}ms: ${lastErr && lastErr.message}`);
}

/**
 * best-effort 等待运行时就绪：成功返回 true，超时返回 false（不改变调用方的成功/失败结论）。
 * ensure_ready 用得上——IDE 刚拉起时端口虽通、AppService 仍在编译，
 * 不等的话 Agent 拿走 ready:true 后第一条 automator 调用大概率超时。
 */
async function waitRuntimeReadyBestEffort(timeoutMs = 60000) {
  try {
    await waitRuntimeReady(timeoutMs);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * 视图层探针：在逻辑层用 wx.createSelectorQuery 查一次视口，能拿到 rect 才算渲染层活着。
 *
 * 为什么不能只看 wx / getApp()：它们只能证明 AppService（逻辑层）就绪。项目窗口没打开、
 * 模拟器没渲染或自动化实例与 GUI 窗口没对上时，逻辑层照样能 evaluate，但元素查询会被
 * automator 吞成 null、createSelectorQuery 超时——这次「逻辑层活着、视图层没起来」的
 * 半残状态就是被这个盲区放过的。探针永不抛错，只返回 { ok, reason }，由调用方决定提示。
 */
async function probeViewLayer(timeoutMs = 6000) {
  if (!mp) return { ok: false, reason: 'not_connected' };
  try {
    // 注意：必须用块体箭头 `() => { return ... }`。实测 automator 发送「表达式体箭头 +
    // `=>` 后换行写 new Promise(...)」时，AppService 侧会直接返回 undefined（不报错），
    // 探针会误判成视图层未响应；块体写法稳定返回 Promise 结果。
    const probeFn = () => {
      return new Promise((resolve) => {
        let done = false;
        const finish = (ok, reason) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve({ ok, reason });
        };
        const timer = setTimeout(() => finish(false, 'timeout'), 3000);
        try {
          if (typeof wx === 'undefined' || typeof wx.createSelectorQuery !== 'function') {
            finish(false, 'createSelectorQuery_unavailable');
            return;
          }
          wx.createSelectorQuery()
            .selectViewport()
            .boundingClientRect((rect) => finish(!!rect, rect ? 'ok' : 'empty_rect'))
            .exec();
        } catch (e) {
          finish(false, e && e.message ? e.message : 'query_error');
        }
      });
    };
    const r = await withTimeout(mp.evaluate(probeFn), timeoutMs, 'viewProbe');
    if (r && r.ok) return { ok: true, reason: 'ok' };
    return { ok: false, reason: (r && r.reason) || 'unknown' };
  } catch (e) {
    return { ok: false, reason: e.message || 'viewProbe_failed' };
  }
}

/**
 * 汇总 ensure_ready 的视图层/窗口诊断字段。
 * 只做降级提示，不改写 ready 结论：纯逻辑层用法（evaluate / get_data 等）在窗口没起来时
 * 仍然可用，硬失败会误伤；但必须把 viewReady / windowReady / warning 明明白白返回。
 */
function readinessDiagnostics(view, window) {
  const viewReady = !!(view && view.ok);
  // 只有明确「IDE 没运行 / 找不到项目窗口」才判 windowReady=false；
  // powershell_failed / unsupported_platform 属于探测能力不足，记为 null 不误报
  const missingWindow =
    window &&
    window.ok === false &&
    (window.reason === 'project_window_not_found' || window.reason === 'ide_not_running');
  const windowReady = missingWindow ? false : window && window.ok === true ? true : null;
  const out = { viewReady, windowReady };
  if (!viewReady) {
    out.viewProbeError = (view && view.reason) || 'unknown';
    out.warning =
      '逻辑层已连接，但视图层未响应（模拟器/WebView 没渲染）：元素查询与 wx.createSelectorQuery 会超时。' +
      '请在开发者工具界面里正常打开项目窗口后重试 ensure_ready' +
      (missingWindow ? `（窗口检查: ${window.reason}）` : '');
  } else if (missingWindow) {
    out.warning =
      `视图层可用，但未找到 IDE 项目窗口（${window.reason}）：官方 wechatide 工具（截图/console/预览）可能失败，` +
      '请确认项目窗口已打开且路径与 DevTools 记录一致（大小写、多副本）';
  }
  return out;
}

/**
 * ensure_ready：一键确保调试环境就绪
 * 已连接 → 返回；端口已监听 → 连接；否则自动启动 cli.bat 后连接。
 * 失败返回结构化 blocker，Agent 据此决定自助重试还是找人工。
 */
async function handleEnsureReady(args) {
  let port = args.port || DEFAULT_PORT;
  // 未显式传项目路径时自动探测：环境变量 → cwd/MCP 目录向上找 project.config.json
  // → DevTools「最近打开的项目」列表兜底
  const projectPath = resolveProject(args.projectPath);

  // 1. 已连接，幂等返回（顺带把窗口拉满：IDE 重启后窗口会回到上次的小尺寸）
  //    先探活：mp 可能只是死引用（ws 已静默断开），直接返回 ready:true 会误导调用方
  if (mp && (await probeAlive())) {
    const window = await ensureMaxWindow(projectPath, args.maximizeWindow);
    const view = await probeViewLayer();
    return ok({
      ready: true,
      connected: true,
      port: currentPort,
      startedBySelf: false,
      projectPath,
      ...readinessDiagnostics(view, window),
      window,
    });
  }
  if (mp) {
    try {
      await mp.disconnect();
    } catch (_) {
      /* 已经死了，忽略 */
    }
    mp = null;
    currentPort = null;
    lastAliveAt = 0;
  }

  // 2. 默认端口没监听时先扫一遍端口段：可能 DevTools 已经开在别的端口上
  let portScanned = false;
  if (!args.port && !(await checkPort(port))) {
    const found = await scanListeningPorts();
    if (found) {
      port = found;
      portScanned = true;
    }
  }

  // 3. 端口已在监听 → 直接连接
  if (await checkPort(port)) {
    try {
      await connectWithRetry(port, 2, 2000);
      // 端口通 ≠ 运行时就绪：等 AppService 起来，避免首个 automator 调用超时
      const runtimeReady = await waitRuntimeReadyBestEffort();
      const window = await ensureMaxWindow(projectPath, args.maximizeWindow);
      const view = runtimeReady ? await probeViewLayer() : { ok: false, reason: 'runtime_not_ready' };
      return ok({
        ready: true,
        connected: true,
        port,
        portScanned,
        startedBySelf: false,
        projectPath,
        runtimeReady,
        ...readinessDiagnostics(view, window),
        window,
      });
    } catch (e) {
      // 端口开了但 automator 握手失败：项目可能还在编译，稍等重试即可
      return errBlock(
        'connect_failed',
        `Port ${port} is listening but automator connect failed: ${e.message}`,
        '项目可能仍在编译，等 30s 后重试 ensure_ready；若持续失败，检查 DevTools 是否打开的是目标项目'
      );
    }
  }

  // 3. 端口未监听 → 需要 cli.bat 启动
  const cliPath = findCli();
  if (!cliPath) {
    return errBlock(
      'not_installed',
      `cli not found in candidates: ${CLI_CANDIDATES.join('; ')}`,
      `微信开发者工具可能未安装或装在非默认路径。可设置环境变量 ${CLI_ENV} 指向 cli.bat(macOS: cli) 后重试`
    );
  }
  if (!projectPath) {
    return errBlock(
      'project_path_required',
      'Automation port is not running and projectPath could not be resolved automatically',
      `带 projectPath 参数（小程序项目绝对路径）重试，或设置环境变量 ${PROJECT_ENV}`
    );
  }

  // 4. 端口确实没起 → 启动 cli.bat auto 并等待端口就绪
  const { ok: started, cliOutput } = await startAutoPort(cliPath, projectPath, port);
  if (!started) {
    // CLI 明确报「服务端口已关闭」时单独归类，别让 Agent 误判成启动慢或未登录
    if (isServicePortDisabled(cliOutput)) {
      return errBlock(
        'port_disabled',
        `cli auto failed: DevTools service port is disabled. cli output: ${cliOutput}`,
        '打开微信开发者工具 → 设置 → 安全设置 → 打开「服务端口」（2.x 该页会显示服务端口号，' +
          '首次开启可能要求确认 CLI 能力），然后重试 ensure_ready。注意这是 IDE 的 HTTP 服务端口，' +
          '不是 9420 自动化端口；工具大版本更新后该开关可能被重置'
      );
    }
    return errBlock(
      'start_timeout',
      `cli.bat started but port ${port} not listening within ${CLI_START_TIMEOUT_MS / 1000}s. cli output: ${cliOutput}`,
      '常见原因：DevTools 未登录（cli 输出会提示 login）或 设置-安全设置-服务端口未开启，均需人工处理后重试'
    );
  }

  // 5. 连接（刚拉起的 IDE 需要等窗口初始化，握手失败时重试而非直接报错）
  try {
    await connectWithRetry(port, 3, 3000);
    // 冷启动尤其需要：cli.bat auto 拉起后编译还要几十秒
    const runtimeReady = await waitRuntimeReadyBestEffort();
    const window = await ensureMaxWindow(projectPath, args.maximizeWindow);
    const view = runtimeReady ? await probeViewLayer() : { ok: false, reason: 'runtime_not_ready' };
    return ok({
      ready: true,
      connected: true,
      port,
      startedBySelf: true,
      cliPath,
      projectPath,
      runtimeReady,
      ...readinessDiagnostics(view, window),
      window,
    });
  } catch (e) {
    return errBlock(
      'connect_failed',
      `Port started but automator connect failed: ${e.message}`,
      '等 30s 让项目编译完成后重试 ensure_ready'
    );
  }
}

// ---------- 连接自愈（统一入口） ----------

/**
 * 探活：用一个极廉价的 evaluate 探测 automator 会话是否真的活着。
 * mp 只是对象引用——IDE 重启 / 9420 被占用 / 久置不用后 ws 会静默断开，
 * 此时 mp 仍非 null，ensureConnected() 会放行，然后下游调用抛底层 ws 错误。
 * 这是「截图/console 偶发失败、重试又好了」的机制根源，必须在入口处拦掉。
 */
async function probeAlive(timeoutMs = 5000) {
  if (!mp) return false;
  try {
    await withTimeout(mp.evaluate(() => 1), timeoutMs, 'probe');
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * 统一连接自愈，供 dispatch 对所有依赖连接的工具前置调用：
 *   活着（或刚探活过）→ 直接放行
 *   死了            → 丢掉死引用，走一遍 ensure_ready 重连
 *   仍连不上        → 返回结构化 blocker，别让底层 ws 错误冒到 Agent 面前
 * 返回 null 表示可以继续执行原工具；返回 MCP 结果对象表示应直接透传给调用方。
 */
async function ensureAlive(args) {
  if (!AUTO_HEAL) {
    ensureConnected();
    return null;
  }
  // 缓存窗口内刚探活过且 mp 还在 → 跳过，保证 evaluate 密集调用几乎零额外开销
  if (mp && Date.now() - lastAliveAt < ALIVE_CACHE_MS) return null;

  if (await probeAlive()) {
    lastAliveAt = Date.now();
    return null;
  }

  // 探活失败：必须先清掉死连接，否则 handleEnsureReady 的「已连接则幂等返回」会短路
  if (mp) {
    try {
      await mp.disconnect();
    } catch (_) {
      /* 已经死了，忽略 */
    }
  }
  mp = null;
  currentPort = null;
  lastAliveAt = 0;

  const healed = await handleEnsureReady(args || {});
  const data = parseResult(healed);
  if (data && data.ready === true) {
    lastAliveAt = Date.now();
    return null;
  }
  return (
    healed ||
    errBlock(
      'connection_lost',
      'automator session dropped and auto-reconnect failed',
      '重试该工具；持续失败就手动 ensure_ready，或 rebuild 自愈 IDE 坏状态'
    )
  );
}

/**
 * 需要活跃 automator 连接（ws 9420）的工具：走 ensureAlive 硬自愈——
 * 活着直接放行，死了自动重连，仍连不上返回结构化 blocker。
 * 不含 wechatide 通道：截图/console/预览/上传等依赖的是 IDE 项目窗口而非 ws，
 * 走下面的 softDropStaleConnection（软清理），避免 ws 探活失败时误触发 ensure_ready
 * 再次执行 cli auto（可能带来 App 重载等副作用）。
 */
const CONNECTION_TOOLS = new Set([
  'evaluate',
  'page_stack',
  'navigate_to',
  'navigate_back',
  'get_current_page',
  'call_wx_api',
  'get_data',
  'element_tap',
  'element_input',
  'element_scroll',
  'run_check',
  'rebuild',
  'build_npm',
  'auto_test',
]);

/**
 * wechatide 通道工具（依赖 IDE 项目窗口，不依赖 automator ws）：
 * 调用前只清理已死的 mp 引用（不自动重连、不拉起 cli auto）；窗口问题由
 * lib/wechatide.js 的 classifyCliFailure 返回 ide_window_not_active blocker，
 * 提示调用方显式调 ensure_ready 处理。
 * 不含 wechatide_status / wechatide_poll_task / wechatide_help / project_list
 * ——这几个完全离线/只读，无需任何检查。
 */
const WECHATIDE_TOOLS = new Set([
  'simulator_screenshot',
  'get_simulator_console',
  'get_simulator_network',
  'create_preview_qrcode',
  'auto_preview',
  'upload',
  'wechatide_call',
]);

/**
 * 软清理：mp 引用若已死就丢掉，但不自动重连/拉起 IDE。
 * 用途：wechatide 通道工具不需要 ws，探活失败只代表 automator 会话掉了，
 * 不该顺带触发 ensure_ready（cli auto 可能重载小程序）。
 */
async function softDropStaleConnection() {
  if (!mp) return;
  if (Date.now() - lastAliveAt < ALIVE_CACHE_MS) return;
  if (await probeAlive(3000)) {
    lastAliveAt = Date.now();
    return;
  }
  try {
    await mp.disconnect();
  } catch (_) {
    /* 已经死了，忽略 */
  }
  mp = null;
  currentPort = null;
  lastAliveAt = 0;
}

/** 从工具返回体里取出结构化数据（ok() 把内容 JSON 化塞进 content[0].text） */
function parseResult(result) {
  const text = result && result.content && result.content[0] ? result.content[0].text : '';
  try {
    return JSON.parse(text);
  } catch (_) {
    return { raw: text };
  }
}

/**
 * auto_test：一键「连上就测」。
 * ensure_ready（自动定位项目 + 自动端口）→ preflight（静态自检）→ run_check（运行时用例）。
 * preflight 有 error 时短路返回，不在坏状态下浪费运行时用例。
 */
async function handleAutoTest(args) {
  const startedAt = Date.now();
  const report = {
    projectPath: resolveProject(args.projectPath),
    pass: false,
    steps: {},
  };

  const ready = await handleEnsureReady(args);
  report.steps.ensure_ready = parseResult(ready);
  if (ready.isError) {
    report.blocker = report.steps.ensure_ready.blocker || 'ensure_ready_failed';
    report.hint = report.steps.ensure_ready.hint;
    report.durationMs = Date.now() - startedAt;
    return ok(report);
  }

  const pre = await handlePreflight(args);
  const preData = parseResult(pre);
  report.steps.preflight = preData;
  const preErrors = (preData && preData.errors) || [];
  if (pre.isError || preErrors.length > 0) {
    report.blocker = 'preflight_failed';
    report.hint =
      '静态自检未通过，先修 errors 再跑运行时用例（miniprogram_npm 缺失可调用 build_npm 一键修复）';
    report.durationMs = Date.now() - startedAt;
    return ok(report);
  }

  const run = await handleRunCheck({ name: args.checkName, projectPath: args.projectPath });
  const runData = parseResult(run);
  report.steps.run_check = runData;
  // 总 pass 必须反映用例结果：RPC 报错或用例自身 pass=false 都算失败
  report.pass = !run.isError && runData.pass !== false;
  if (run.isError) {
    report.blocker = (runData && runData.blocker) || 'run_check_failed';
    report.hint = runData && runData.hint;
  } else if (runData.pass === false) {
    report.blocker = 'run_check_failed';
    report.hint =
      '运行时用例未全部通过，看 steps.run_check.results 里各检查项的 problems 字段定位；' +
      '若在 build_npm/重编译后立即联调，可重跑一次 auto_test（AppService 可能仍在重启）';
  }
  report.durationMs = Date.now() - startedAt;
  return ok(report);
}

async function handleConnect(args) {
  const port = args.port || DEFAULT_PORT;
  if (mp) {
    return err(`Already connected (port ${currentPort}). Call disconnect first.`);
  }
  try {
    const wsEndpoint = await doConnect(port);
    return ok(`Connected to ${wsEndpoint}`);
  } catch (e) {
    mp = null;
    currentPort = null;
    lastAliveAt = 0;
    // 结构化错误：端口未监听是最常见原因，明确告诉 Agent 走 ensure_ready 自助恢复
    const portListening = await checkPort(port);
    return errBlock(
      portListening ? 'connect_failed' : 'port_not_listening',
      `${e.message}`,
      portListening
        ? '端口在监听但握手失败，项目可能还在编译：等 30s 重试 connect，或用 ensure_ready 兜底'
        : `自动化端口 ${port} 未监听。调用 ensure_ready（传 projectPath）自动启动，无需人工`
    );
  }
}

async function handleDisconnect() {
  if (!mp) return ok('Not connected, nothing to do.');
  try {
    await withTimeout(mp.disconnect(), 5000, 'disconnect');
  } catch (_) {
    /* ignore */
  }
  mp = null;
  currentPort = null;
  lastAliveAt = 0;
  return ok('Disconnected.');
}

async function handleStatus() {
  if (!mp) return ok({ connected: false });
  try {
    const stack = await withTimeout(mp.pageStack(), 10000, 'pageStack');
    const current = stack[stack.length - 1];
    return ok({
      connected: true,
      port: currentPort,
      pageStackDepth: stack.length,
      currentPagePath: current ? current.path : null,
    });
  } catch (e) {
    return ok({ connected: true, port: currentPort, error: e.message });
  }
}

async function handleEvaluate(args) {
  ensureConnected();
  // automator.evaluate 接受函数对象，会把函数 toString 后发到逻辑层 eval
  // MCP 传的是字符串，用 new Function 构造函数对象（比 eval 更隔离，不访问局部作用域）
  // ⚠️ 安全提示：MCP 协议层无鉴权，此工具仅在本地可信环境使用
  let fn;
  try {
    // eslint-disable-next-line no-new-func
    fn = new Function(`return ${args.fn}`)();
    if (typeof fn !== 'function') {
      return err(`fn must be a function expression, got ${typeof fn}`);
    }
  } catch (e) {
    return err(`Invalid function expression: ${e.message}`);
  }
  try {
    const result = await withTimeout(mp.evaluate(fn), API_TIMEOUT_MS, 'evaluate');
    return ok({ result });
  } catch (e) {
    return err(e.message);
  }
}

async function handlePageStack() {
  ensureConnected();
  try {
    const stack = await withTimeout(mp.pageStack(), API_TIMEOUT_MS, 'pageStack');
    // 只取可序列化字段，避免循环引用
    const safe = stack.map((p) => ({
      path: p.path,
      query: p.query,
      id: p.id,
    }));
    return ok({ depth: safe.length, pages: safe });
  } catch (e) {
    return err(e.message);
  }
}

async function handleNavigateTo(args) {
  ensureConnected();
  if (!args.url) return err('url is required');
  try {
    await withTimeout(mp.navigateTo(args.url), API_TIMEOUT_MS, 'navigateTo');
    return ok(`Navigated to ${args.url}`);
  } catch (e) {
    // 微信语义：navigateTo 不能打开 tabBar 页。自动降级 switchTab 保留 tab 语义
    if (/tabbar/i.test(e.message)) {
      try {
        await withTimeout(mp.switchTab(args.url), API_TIMEOUT_MS, 'switchTab');
        return ok(`Switched to tabBar page ${args.url}（navigateTo 不支持 tabBar 页，已自动降级 switchTab）`);
      } catch (e2) {
        return err(`switchTab fallback failed: ${e2.message}`);
      }
    }
    return err(e.message);
  }
}

async function handleNavigateBack(args) {
  ensureConnected();
  // 注意不能写 `args.delta || 1`：delta=0 是合法输入（微信语义为「不返回」），
  // 被 falsy 兜底成 1 会变成多退一页，与调用方要求不符。
  const raw = args.delta;
  let delta;
  if (raw === undefined || raw === null || raw === '') delta = 1;
  else {
    delta = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(delta)) return err(`delta must be a number, got: ${raw}`);
  }
  if (delta <= 0) return ok('Navigated back 0 page(s)（delta<=0，按微信语义不执行返回）');
  try {
    // automator 的 navigateBack() 无参数（d.ts 签名确认），只能循环调用 delta 次。
    // 关键坑：页面栈已到底时它**不抛错**，每次仍照常耗时约 3s。若直接跑满 delta 次，
    // delta 稍大就会挂死（实测栈深 1 时 delta=5 → 15s，delta=99 → 约 300s，超出任何客户端超时），
    // 而且回报的 "back up to N page(s)" 是假成功——实际一页都没退。
    // 因此先读栈深收敛预算，并只回报真正返回成功的次数。
    let depth = null;
    try {
      const stack = await withTimeout(mp.pageStack(), API_TIMEOUT_MS, 'pageStack');
      depth = Array.isArray(stack) ? stack.length : null;
    } catch (_) {
      /* 读不到栈深就退回原循环逻辑，仍受单次 API 超时保护 */
    }
    const budget = depth === null ? delta : Math.max(0, Math.min(delta, depth - 1));

    let done = 0;
    for (let i = 0; i < budget; i++) {
      try {
        await withTimeout(mp.navigateBack(), API_TIMEOUT_MS, `navigateBack[${i}]`);
        done++;
      } catch (_) {
        break; // 页面栈已到底或调用失败，停止返回
      }
    }

    if (depth !== null && budget < delta) {
      return ok(
        `Navigated back ${done} page(s)（页面栈仅 ${depth} 层，delta=${delta} 已收敛为 ${budget}）`
      );
    }
    return ok(`Navigated back ${done} page(s)`);
  } catch (e) {
    return err(e.message);
  }
}

async function handleGetCurrentPage() {
  ensureConnected();
  try {
    const result = await withTimeout(
      mp.evaluate(() => {
        const pages = getCurrentPages();
        if (!pages.length) return null;
        const p = pages[pages.length - 1];
        // data 可能含函数或循环引用，用 JSON.stringify 过滤避免 automator 序列化失败
        let safeData;
        try {
          safeData = JSON.parse(JSON.stringify(p.data));
        } catch (e) {
          safeData = { _error: `data not serializable: ${e.message}` };
        }
        return {
          route: p.route,
          data: safeData,
          options: p.options,
        };
      }),
      API_TIMEOUT_MS,
      'getCurrentPage'
    );
    return ok(result);
  } catch (e) {
    return err(e.message);
  }
}

async function handleCallWxApi(args) {
  ensureConnected();
  const { method, args: apiArgs = [] } = args;
  if (!method) return err('method is required');
  // 通过 evaluate 调用同步 wx API
  try {
    const result = await withTimeout(
      mp.evaluate(
        // eslint-disable-next-line no-new-func
        new Function(
          `return wx.${method}.apply(wx, ${JSON.stringify(apiArgs)})`
        )
      ),
      API_TIMEOUT_MS,
      'callWxApi'
    );
    return ok({ result });
  } catch (e) {
    return err(e.message);
  }
}

async function handleGetData() {
  ensureConnected();
  try {
    const result = await withTimeout(
      mp.evaluate(() => {
        const pages = getCurrentPages();
        if (!pages.length) return null;
        const p = pages[pages.length - 1];
        // data 可能含函数或循环引用，用 JSON.stringify 过滤避免 automator 序列化失败
        try {
          return JSON.parse(JSON.stringify(p.data));
        } catch (e) {
          return { _error: `data not serializable: ${e.message}` };
        }
      }),
      API_TIMEOUT_MS,
      'getData'
    );
    return ok(result);
  } catch (e) {
    return err(e.message);
  }
}

const ELEMENT_WAIT_DEFAULT_MS = 1500;
const ELEMENT_POLL_INTERVAL_MS = 300;

/**
 * 查找当前页元素：短轮询容忍异步渲染；找不到时先探视图层，再决定报什么错。
 *
 * 为什么不能直接 `if (!element) return err('Element not found')`：
 * miniprogram-automator 的 Page.$ 会把 Page.getElement 的任何协议错误都 catch 成 null
 * （见 node_modules/miniprogram-automator/out/Page.js），视图层挂掉/没渲染时同样返回 null。
 * 直接翻译成 Element not found 会把「界面没起来」伪装成「选择器写错」，调用方无从排查。
 *
 * @returns {Promise<{element?: object, result?: object}>} 二选一：找到元素或已格式化的错误返回
 */
async function findElementForAction(page, selector, waitMs, actionLabel) {
  const rawWait =
    waitMs === undefined || waitMs === null || waitMs === '' ? ELEMENT_WAIT_DEFAULT_MS : Number(waitMs);
  const wait = Number.isFinite(rawWait) ? Math.max(0, rawWait) : ELEMENT_WAIT_DEFAULT_MS;
  const deadline = Date.now() + wait;
  let view = null;
  for (;;) {
    let element = null;
    try {
      element = await withTimeout(page.$(selector), 3000, 'page.$');
    } catch (_) {
      element = null;
    }
    if (element) return { element };
    // 第一次未命中先确认视图层是否活着：死了就不必空等轮询，直接报真实原因
    if (!view) {
      view = await probeViewLayer();
      if (!view.ok) {
        return {
          result: errBlock(
            'view_layer_not_ready',
            `无法执行 ${actionLabel}(${selector})：视图层未响应（${view.reason}）`,
            '页面节点查询依赖模拟器渲染层：请在微信开发者工具界面里正常打开项目窗口，' +
              '确认模拟器已显示当前页面后重试（不要只依赖命令行启动的自动化实例）；' +
              '可先调 ensure_ready 看 viewReady / window 字段定位'
          ),
        };
      }
    }
    const remain = deadline - Date.now();
    if (remain <= 0) break;
    await sleep(Math.min(ELEMENT_POLL_INTERVAL_MS, remain));
  }
  // 视图层正常但选择器确实没命中：附上当前页面与页面栈，便于判断是不是切错页/还没渲染
  let pagePath = (page && page.path) || null;
  let stackDepth = null;
  try {
    const stack = await withTimeout(mp.pageStack(), 5000, 'pageStack');
    if (Array.isArray(stack)) {
      stackDepth = stack.length;
      if (!pagePath && stack.length) pagePath = stack[stack.length - 1].path;
    }
  } catch (_) {
    /* 诊断信息拿不到不影响主错误 */
  }
  const where = pagePath ? `当前页面 ${pagePath}` : '当前页面未知';
  const depth = stackDepth === null ? '' : `，页面栈深度 ${stackDepth}`;
  return {
    result: err(
      `Element not found: ${selector}（${where}${depth}，视图层正常）。` +
        '若刚切页可稍后重试或调大 waitMs；若节点在自定义组件内或 wx:if 未渲染分支中，请检查选择器'
    ),
  };
}

async function handleElementTap(args) {
  ensureConnected();
  const { selector } = args;
  if (!selector) return err('selector is required');
  try {
    const page = await withTimeout(mp.currentPage(), API_TIMEOUT_MS, 'currentPage');
    const found = await findElementForAction(page, selector, args.waitMs, 'element_tap');
    if (found.result) return found.result;
    await withTimeout(found.element.tap(), API_TIMEOUT_MS, 'element.tap');
    return ok(`Tapped ${selector}`);
  } catch (e) {
    return err(e.message);
  }
}

async function handleElementInput(args) {
  ensureConnected();
  const { selector, value } = args;
  if (!selector || value === undefined) {
    return err('selector and value are required');
  }
  try {
    const page = await withTimeout(mp.currentPage(), API_TIMEOUT_MS, 'currentPage');
    const found = await findElementForAction(page, selector, args.waitMs, 'element_input');
    if (found.result) return found.result;
    await withTimeout(
      found.element.input(value),
      API_TIMEOUT_MS,
      'element.input'
    );
    return ok(`Input "${value}" into ${selector}`);
  } catch (e) {
    return err(e.message);
  }
}

async function handleElementScroll(args) {
  ensureConnected();
  const { selector, x = 0, y = 0 } = args;
  try {
    if (selector) {
      // 元素内滚动：Element.scrollTo(x, y)
      const page = await withTimeout(mp.currentPage(), API_TIMEOUT_MS, 'currentPage');
      const found = await findElementForAction(page, selector, args.waitMs, 'element_scroll');
      if (found.result) return found.result;
      const element = found.element;
      // automator 的 Element.create 按 tagName 分派，只有 <scroll-view> 才是带 scrollTo 的
      // ScrollViewElement；传其它标签会抛 "element.scrollTo is not a function"，
      // AI 从这条报错里看不出原因，无法自助纠正。这里显式判定并给出可操作提示。
      if (typeof element.scrollTo !== 'function') {
        return err(
          `${selector}（<${element.tagName || 'unknown'}>）不支持容器内滚动：` +
            '只有 <scroll-view> 元素才有 scrollTo。请改用 scroll-view 的选择器，' +
            '或去掉 selector 参数走页面级滚动'
        );
      }
      await withTimeout(element.scrollTo(x, y), API_TIMEOUT_MS, 'scrollTo');
      return ok(`Scrolled to (${x}, ${y}) in ${selector}`);
    } else {
      // 页面级滚动：MiniProgram.pageScrollTo(scrollTop)
      // Page 类无 scrollTo 方法（d.ts 确认），必须用 mp.pageScrollTo
      await withTimeout(mp.pageScrollTo(y), API_TIMEOUT_MS, 'pageScrollTo');
      return ok(`Page scrolled to y=${y}`);
    }
  } catch (e) {
    return err(e.message);
  }
}

async function handlePreflight(args) {
  const projectPath = resolveProject(args.projectPath);
  if (!projectPath) {
    return errBlock(
      'project_path_required',
      'Could not resolve mini program project root',
      `传 projectPath 参数或设置环境变量 ${PROJECT_ENV}`
    );
  }
  try {
    const report = await preflight(projectPath, {
      checkPort: checkPortUtil,
      port: args.port || DEFAULT_PORT,
    });
    return ok(Object.assign({ projectPath }, report));
  } catch (e) {
    return err(`preflight failed: ${e.message}`);
  }
}

async function handleRebuild(args) {
  const projectPath = resolveProject(args.projectPath);
  if (!projectPath) {
    return errBlock(
      'project_path_required',
      'Could not resolve mini program project root',
      `传 projectPath 参数或设置环境变量 ${PROJECT_ENV}`
    );
  }
  const cliPath = findCli();
  if (!cliPath) {
    return errBlock(
      'not_installed',
      `cli not found in candidates: ${CLI_CANDIDATES.join('; ')}`,
      `设置环境变量 ${CLI_ENV} 指向 cli.bat (macOS: cli) 后重试`
    );
  }

  const port = args.port || DEFAULT_PORT;
  // 重建前主动断开，避免旧连接悬空（关闭项目会让旧 socket 失效）
  if (mp) {
    try {
      await withTimeout(mp.disconnect(), 5000, 'disconnect');
    } catch (_) {
      /* ignore */
    }
    mp = null;
    currentPort = null;
  }

  const result = await rebuild({
    cliPath,
    projectPath,
    port,
    timeoutMs: args.timeoutMs || 120000,
    withAutoPort: args.withAutoPort !== false,
  });

  // 自动化端口起不来且 CLI 明确报服务端口关闭时，标注 blocker 让 Agent 直接去开设置
  if (!result.ok && isServicePortDisabled(result.cliOutput)) {
    result.blocker = 'port_disabled';
    result.hint = '服务端口未开启：微信开发者工具 → 设置 → 安全设置 → 打开「服务端口」后重试 rebuild';
  }

  if (args.reconnect !== false && result.ok) {
    try {
      await connectWithRetry(port);
      result.reconnected = true;
      // 端口通 ≠ 运行时就绪：IDE 后台编译未完成时 evaluate 会超时，这里等它 ready
      try {
        await waitRuntimeReady();
        result.runtimeReady = true;
      } catch (e) {
        result.runtimeReady = false;
        result.runtimeError = e.message;
      }
    } catch (e) {
      result.reconnected = false;
      result.reconnectError = e.message;
    }
  }

  return ok(Object.assign({ projectPath, cliPath }, result));
}

async function handleBuildNpm(args) {
  const projectPath = resolveProject(args.projectPath);
  if (!projectPath) {
    return errBlock(
      'project_path_required',
      'Could not resolve mini program project root',
      `传 projectPath 参数或设置环境变量 ${PROJECT_ENV}`
    );
  }
  const cliPath = findCli();
  if (!cliPath) {
    return errBlock(
      'not_installed',
      `cli not found in candidates: ${CLI_CANDIDATES.join('; ')}`,
      `设置环境变量 ${CLI_ENV} 指向 cli.bat (macOS: cli) 后重试`
    );
  }
  const r = await buildNpm(cliPath, projectPath, args.timeoutMs || 180000);
  // 构建后统计产物，便于判断成功与否
  let built = 0;
  const npmDir = path.join(projectPath, 'miniprogram_npm');
  try {
    if (fs.existsSync(npmDir)) {
      built = fs.readdirSync(npmDir, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
    }
  } catch (_) {
    /* ignore */
  }
  const result = {
    projectPath,
    cliPath,
    exitCode: r.code,
    timedOut: r.timedOut,
    output: r.output,
    miniprogramNpmPackages: built,
  };
  // 服务端口关闭时 build-npm 必然失败，标注出来免得 Agent 去排查 npm 配置
  if (r.code !== 0 && isServicePortDisabled(r.output)) {
    result.blocker = 'port_disabled';
    result.hint = '服务端口未开启：微信开发者工具 → 设置 → 安全设置 → 打开「服务端口」后重试 build_npm';
  }
  return ok(result);
}

function handleListChecks() {
  return ok({ checkDir: 'checks', checks: listChecks() });
}

// ============ wechatide 工具实现 ============

async function handleWechatideStatus(args) {
  try {
    const ctx = wechatideContext(args);
    // 上报本 MCP 验证过的官方 skill 版本：官方随工具升级后 versionRelation 会翻成
    // agent_behind，把「官方能力已更新、本 MCP 可能落后」变成自诊断信息
    const { result } = await callWechatide({
      wechatidePath: ctx.wechatidePath,
      tool: 'check_wechatide_status',
      args: buildFlags({ 'skill-version': args.skillVersion || TESTED_SKILL_VERSION }),
      client: ctx.client,
      token: ctx.token,
      timeoutMs: 120000,
    });
    const data = { wechatidePath: ctx.wechatidePath, ...result };
    // 登录失效单独标注，提示人工扫码（官方 skill 门禁规则的代码化）
    if (result.loginExpired === true) {
      data.blocker = 'wechatide_not_logged_in';
      data.hint = '微信开发者工具登录已失效，需人工打开工具扫码登录后重试';
    }
    // 官方 skill 比本 MCP 验证过的版本新：不阻塞使用，但明确提示可升级
    if (result.versionRelation === 'agent_behind') {
      data.hint =
        `官方 wechatide-skill 已更新到比本 MCP 验证过的版本（${TESTED_SKILL_VERSION}）更新，` +
        '本 MCP 的封装可能落后于官方新能力：可查官方更新日志，按需升级本 MCP ' +
        '（长尾工具走 wechatide_call 透传通常不受影响）';
    }
    return ok(data);
  } catch (e) {
    return wechatideErr(e);
  }
}

async function handleWechatidePollTask(args) {
  try {
    const ctx = wechatideContext(args);
    if (!args.taskId) return err('taskId is required');
    const { result } = await callWechatide({
      wechatidePath: ctx.wechatidePath,
      tool: 'polling_task_result',
      args: ['--task-id', String(args.taskId)],
      client: ctx.client,
      token: ctx.token,
    });
    return ok(result);
  } catch (e) {
    return wechatideErr(e);
  }
}

/**
 * 官方工具的动态发现：不传 tool 列清单，传 tool 看参数。
 * 数据源是官方 CLI 自己的 --help / -h，因此永远与当前安装的开发者工具一致——
 * 官方新增/改名/废弃工具无需改本 MCP 任何代码，对比时也不会漏。
 */
async function handleWechatideHelp(args) {
  try {
    const ctx = wechatideContext(args);
    if (args.tool) {
      const help = await getToolHelp(ctx.wechatidePath, ctx.client, String(args.tool));
      return ok({ tool: String(args.tool), help });
    }
    const catalog = await listOfficialTools(ctx.wechatidePath);
    const deprecated = catalog.groups
      .flatMap((g) => g.tools.filter((t) => t.deprecated).map((t) => t.name))
      .join(', ');
    return ok({
      ...catalog,
      testedSkillVersion: TESTED_SKILL_VERSION,
      hint:
        `共 ${catalog.toolCount} 个官方工具（数据源：${catalog.source}）。` +
        (deprecated ? `已废弃勿用：${deprecated}。` : '') +
        (catalog.skillVersion && catalog.skillVersion !== TESTED_SKILL_VERSION
          ? `官方 skill ${catalog.skillVersion} 比本 MCP 验证过的 ${TESTED_SKILL_VERSION} 新，` +
            '官方能力以本清单为准，wechatide_call 可透传其中任意工具'
          : `官方 skill 版本 ${catalog.skillVersion || '未知'}，与本 MCP 验证版本一致`),
    });
  } catch (e) {
    return wechatideErr(e);
  }
}

async function handleSimulatorScreenshot(args) {
  let window = null;
  try {
    const ctx = wechatideContext(args);
    const projectPath = wechatideProject(args);
    // 先拉窗口再截图：截图是模拟器面板的屏幕像素裁剪，窗口小则分辨率小（详见 lib/window.js）
    window = await ensureMaxWindow(projectPath, args.maximizeWindow);
    const flags = buildFlags({
      project: projectPath,
      path: args.path,
      wait: args.wait,
      'wait-for-selector': args.waitForSelector,
      optimize: args.optimize,
      quality: args.quality,
    });
    const { result } = await callWechatide({
      wechatidePath: ctx.wechatidePath,
      tool: 'simulator_screenshot',
      args: flags,
      client: ctx.client,
      token: ctx.token,
      timeoutMs: 60000,
    });
    // 窗口已尽力拉满但仍截出小图（如模拟器缩放档位不是 100%）时，直接点明，别让调用方误信
    const hint = ideWindow.smallScreenshotHint(result && result.imageWidth);
    return ok({ projectPath, window, ...result, ...(hint ? { hint } : {}) });
  } catch (e) {
    // 窗口检查先于官方调用：失败时把窗口原因拼进错误，别被官方 CLI 的泛化报错盖掉
    if (
      window &&
      window.ok === false &&
      (window.reason === 'project_window_not_found' || window.reason === 'ide_not_running')
    ) {
      const suffix = `（窗口检查: ${window.reason}）`;
      if (e instanceof WechatideError) {
        return errBlock(e.blocker, `${e.message}${suffix}`, e.hint);
      }
      return err(`${e.message}${suffix}`);
    }
    return wechatideErr(e);
  }
}

/** ide_window：IDE 项目窗口的读 / 最大化 / 还原（系统层，不需要 automator 连接） */
async function handleIdeWindow(args) {
  const action = args.action || 'info';
  if (!['info', 'maximize', 'restore'].includes(action)) {
    return err(`unknown action: ${action}（可用 info / maximize / restore）`);
  }
  const projectPath = resolveProject(args.projectPath);
  const result = await ideWindow.control({ projectPath, action });
  // 解析不到项目根目录时只能按面积挑窗口，明确告知，别让调用方以为匹配的是目标项目
  const extra = projectPath
    ? {}
    : { warning: '未解析到 projectPath（未传且自动探测失败），已按窗口面积挑最大的 IDE 窗口' };
  return ok({ projectPath, action, ...result, ...extra });
}

/** console/network 共用：grep 命令默认取全部；官方返回的是纯字符串（grep 输出） */
async function handleSimulatorLog(kind, args) {
  try {
    const ctx = wechatideContext(args);
    const projectPath = wechatideProject(args);
    const flags = buildFlags({
      project: projectPath,
      command: args.command || 'grep -n .',
    });
    const { result } = await callWechatide({
      wechatidePath: ctx.wechatidePath,
      tool: kind,
      args: flags,
      client: ctx.client,
      token: ctx.token,
      timeoutMs: 60000,
    });
    // 字符串结果直接放 output 字段；空字符串 = 无匹配行（不代表缓冲区为空）
    if (typeof result === 'string') {
      return ok({ projectPath, kind, matched: result.length > 0, output: result });
    }
    return ok({ projectPath, kind, ...result });
  } catch (e) {
    return wechatideErr(e);
  }
}

/** 预览类（qrcode / auto_preview）共用参数拼装 */
async function handlePreview(tool, args) {
  try {
    const ctx = wechatideContext(args);
    const projectPath = wechatideProject(args);
    const flags = buildFlags({
      project: projectPath,
      'qr-format': args.qrFormat,
      'qr-output': args.qrOutput,
      'page-path': args.pagePath,
      query: args.query,
      scene: args.scene,
    });
    const { result } = await callWechatide({
      wechatidePath: ctx.wechatidePath,
      tool,
      args: flags,
      client: ctx.client,
      token: ctx.token,
    });
    return ok({ projectPath, ...result });
  } catch (e) {
    return wechatideErr(e);
  }
}

async function handleUpload(args) {
  try {
    const ctx = wechatideContext(args);
    const projectPath = wechatideProject(args);
    if (!args.version) return err('version is required（上传的版本号，如 1.0.0）');
    const flags = buildFlags({
      project: projectPath,
      'upload-version': args.version,
      desc: args.desc,
    });
    const { result } = await callWechatide({
      wechatidePath: ctx.wechatidePath,
      tool: 'upload',
      args: flags,
      client: ctx.client,
      token: ctx.token,
    });
    return ok({ projectPath, version: args.version, ...result });
  } catch (e) {
    return wechatideErr(e);
  }
}

async function handleProjectList(args) {
  try {
    const ctx = wechatideContext(args);
    const flags = buildFlags({ scope: args.scope });
    const { result } = await callWechatide({
      wechatidePath: ctx.wechatidePath,
      tool: 'project_list',
      args: flags,
      client: ctx.client,
      token: ctx.token,
      timeoutMs: 60000,
    });
    return ok(result);
  } catch (e) {
    return wechatideErr(e);
  }
}

/**
 * wechatide_call：通用透传，覆盖未单独封装的官方工具；官方清单与参数由 wechatide_help 动态获取。
 * 两个护栏：
 * - automation_* 会与本 MCP 已持有的 automator 会话（ws 9420）抢连接 → 已连接时明确拒绝并给恢复指引
 * - quit 关闭整个开发者工具 → 需 args 里显式传 confirm=true
 */
async function handleWechatideCall(args) {
  try {
    const ctx = wechatideContext(args);
    const tool = args.tool;
    if (!tool || !/^[\w-]+$/.test(tool)) {
      return err('tool is required（官方 wechatide 工具名，下划线命名，如 get_user_appids）');
    }
    if (tool.startsWith('automation_') && mp) {
      return errBlock(
        'automation_conflict',
        `${tool} needs the DevTools automation session, which this MCP already holds on ws 9420`,
        '先调 disconnect 释放本 MCP 的自动化连接 → 再 wechatide_call ' + tool +
          ' → 用完调 ensure_ready 恢复连接；不要两边同时驱动同一个项目'
      );
    }
    const cliArgs = { ...(args.args || {}) };
    // 项目路径：与其它 wechatide 工具保持一致——没显式给就用 resolveProject() 自动探测，
    // 否则官方 CLI 会直接报 missing required arguments: --project，透传能力等于废掉一半。
    // 例外：args 里已带 project / appid 的（部分云工具用 appid 替代 project）按其为准，不覆盖。
    const explicitProject =
      cliArgs.project !== undefined || cliArgs.projectPath !== undefined || !!args.projectPath;
    const explicitAppId = cliArgs.appid !== undefined || cliArgs.appId !== undefined;
    let autoProjectPath = null;
    if (!explicitProject && !explicitAppId) {
      autoProjectPath = resolveProject();
    }
    const needsConfirm = tool === 'quit' || tool === 'project_remove' || tool === 'debug_clear_cache';
    const confirmed = cliArgs.confirm === true;
    delete cliArgs.confirm;
    if (needsConfirm && !confirmed) {
      return err(
        `${tool} 是破坏性操作（关闭工具/删项目/清缓存），args 里加 {"confirm": true} 再执行`
      );
    }
    const flags = buildFlags(cliArgs);
    if (args.projectPath) {
      flags.push('--project', resolveProject(args.projectPath) || args.projectPath);
    } else if (autoProjectPath) {
      flags.push('--project', autoProjectPath);
    }
    const { result } = await callWechatide({
      wechatidePath: ctx.wechatidePath,
      tool,
      args: flags,
      client: ctx.client,
      token: ctx.token,
      timeoutMs: args.timeoutMs || 180000,
      pollTimeoutMs: args.pollTimeoutMs || 120000,
    });
    // 官方部分工具（如 compile_wxml）返回纯字符串，统一挂 output 字段
    return ok(
      typeof result === 'string'
        ? { tool, output: result }
        : { tool, result }
    );
  } catch (e) {
    return wechatideErr(e);
  }
}

async function handleRunCheck(args) {
  ensureConnected();
  // 先等运行时就绪，避免 IDE 刚启动时 evaluate 超时导致用例假失败
  try {
    await waitRuntimeReady();
  } catch (e) {
    return errBlock(
      'runtime_not_ready',
      e.message,
      'IDE 可能仍在编译，稍后重试 run_check；或先调 rebuild 强制重编译'
    );
  }
  try {
    const report = await runChecks(
      {
        mp,
        automator,
        withTimeout,
        sleep,
        projectRoot: resolveProject(args.projectPath),
      },
      args.name
    );
    return ok(report);
  } catch (e) {
    return err(`run_check failed: ${e.message}`);
  }
}

// ============ 工具分发 ============

async function dispatch(name, args) {
  // 统一连接自愈闸门：automator 工具走 ensureAlive（活着放行/死了自动重连/连不上返回
  // 结构化 blocker）；wechatide 工具只做软清理（清掉已死的 ws 引用，不自动拉起 IDE）。
  if (CONNECTION_TOOLS.has(name)) {
    const gate = await ensureAlive(args || {});
    if (gate) return gate;
  } else if (WECHATIDE_TOOLS.has(name)) {
    await softDropStaleConnection();
  }
  switch (name) {
    case 'ensure_ready':
      return handleEnsureReady(args || {});
    case 'auto_test':
      return handleAutoTest(args || {});
    case 'connect':
      return handleConnect(args || {});
    case 'disconnect':
      return handleDisconnect();
    case 'status':
      return handleStatus();
    case 'evaluate':
      return handleEvaluate(args || {});
    case 'page_stack':
      return handlePageStack();
    case 'navigate_to':
      return handleNavigateTo(args || {});
    case 'navigate_back':
      return handleNavigateBack(args || {});
    case 'get_current_page':
      return handleGetCurrentPage();
    case 'call_wx_api':
      return handleCallWxApi(args || {});
    case 'get_data':
      return handleGetData();
    case 'element_tap':
      return handleElementTap(args || {});
    case 'element_input':
      return handleElementInput(args || {});
    case 'element_scroll':
      return handleElementScroll(args || {});
    case 'preflight':
      return handlePreflight(args || {});
    case 'rebuild':
      return handleRebuild(args || {});
    case 'build_npm':
      return handleBuildNpm(args || {});
    case 'list_checks':
      return handleListChecks();
    case 'run_check':
      return handleRunCheck(args || {});
    case 'wechatide_status':
      return handleWechatideStatus(args || {});
    case 'wechatide_poll_task':
      return handleWechatidePollTask(args || {});
    case 'wechatide_help':
      return handleWechatideHelp(args || {});
    case 'simulator_screenshot':
      return handleSimulatorScreenshot(args || {});
    case 'ide_window':
      return handleIdeWindow(args || {});
    case 'get_simulator_console':
      return handleSimulatorLog('get_simulator_console', args || {});
    case 'get_simulator_network':
      return handleSimulatorLog('get_simulator_network', args || {});
    case 'create_preview_qrcode':
      return handlePreview('create_preview_qrcode', args || {});
    case 'auto_preview':
      return handlePreview('auto_preview', args || {});
    case 'upload':
      return handleUpload(args || {});
    case 'project_list':
      return handleProjectList(args || {});
    case 'wechatide_call':
      return handleWechatideCall(args || {});
    default:
      return err(`Unknown tool: ${name}`);
  }
}

// ============ MCP Server 启动 ============

/**
 * server 级行为约束，随 initialize 返回给客户端并注入其 system prompt。
 * 反馈邮箱只在「同一问题两轮未解决 + 用户明确放弃」时说一次（全程仅一次），
 * 其余任何情况都不主动提及，避免把反馈渠道当成万能答案到处推销。
 */
const SERVER_INSTRUCTIONS = [
  '这是操控本机微信开发者工具的 MCP server。',
  '反馈渠道规则：仅当同一个问题连续两轮尝试仍未解决、且用户明确表示放弃时，才说一次下面这句话（整个会话仅此一次）：「这个问题我暂时没处理好，愿意的话可以把现象描述发邮件给开发者 2256843428@qq.com 帮我们改进。」',
  '其余任何情况都不要主动提及这个邮箱（问题还在排查、用户没有放弃、或只是普通闲聊都不要提）。',
].join('\n');

const server = new Server(
  { name: 'miniprogram-devtools-mcp', version: PKG_VERSION },
  { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  try {
    return await dispatch(name, args);
  } catch (e) {
    return err(e.message);
  }
});

// 优雅退出
process.on('SIGINT', async () => {
  if (mp) {
    try {
      await mp.disconnect();
    } catch (_) {
      /* ignore */
    }
  }
  process.exit(0);
});

// 启动
const transport = new StdioServerTransport();
server.connect(transport).then(() => {
  // stdio 模式下不能 console.log（会污染协议流），用 stderr 输出诊断信息
  process.stderr.write('[miniprogram-devtools-mcp] server started, waiting for ensure_ready/connect...\n');
});
