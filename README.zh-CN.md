# Agent Harness Bisect

[English](README.md)

Agent Harness Bisect 用于找出导致智能体运行环境（Agent Harness）启动失败的单个插件或插件组合。它会反复启动宿主，比较不同插件组合的表现，测量启动开销，并保存可复现的故障记录。终端（TUI）、桌面图形界面（GUI）和无界面（Headless）宿主共用一套命令。

- **通用适配器**：提供一个能按指定插件列表启动宿主、反馈启动结果的命令即可接入，不需要安装 Pi。
- **Pi 原生集成**：内置扩展发现、交互菜单和可撤销的配置修复，无需额外适配器。

包名和主命令现为 `agent-harness-bisect`。原有脚本仍可使用 `pi-extension-bisect`，Pi 中的 `/extension-bisect` 也保留为 `/agent-harness-bisect` 的别名。

## 快速开始

需要 Node.js 22.19 或更新版本。可从 [GitHub Releases](https://github.com/fallicewyeah/Agent-Harness-Bisect/releases) 下载 `.tgz` 安装包，在下载目录执行：

```sh
npm install -g ./agent-harness-bisect-0.2.0.tgz
agent-harness-bisect --help
```

也可以在源码目录直接运行：

```sh
npm ci
node bin/agent-harness-bisect.js --help
```

### 不安装宿主也能试用

在源码目录运行自带的[无界面示例](examples/headless/adapter.json)：

```sh
node bin/agent-harness-bisect.js run --harness-adapter ./examples/headless/adapter.json
```

[示例脚本](examples/headless/probe.mjs)读取两个 JSON 插件。它们单独启动都正常，一起启动时却重复注册了 `review` 命令。预期结果为 `isolated`，并同时列出 `review.json` 和 `toolkit.json`。示例只演示适配器协议，不会检查你已安装的插件。

### 诊断自己的项目

如需在任意项目直接使用短命令，可在源码目录执行 `npm install -g .`。不全局安装时，将下文的 `agent-harness-bisect` 换成 `node /源码目录/bin/agent-harness-bisect.js`。

在**可信项目**中，先[配置适配器](#接入宿主)或使用 [Pi 原生集成](#pi-原生集成)。先核对识别到的宿主和插件，再启动诊断：

```sh
agent-harness-bisect list
agent-harness-bisect run
```

可用 `--cwd /项目目录` 指定其他项目。CLI 按以下优先级查找适配器：

1. 命令行指定的 `--harness-adapter /路径/adapter.json`
2. 环境变量 `AGENT_HARNESS_ADAPTER`
3. 项目目录下的 `.agent-harness.json`
4. 项目目录下的 `.agent-harness/extension-bisect.json`
5. 用户目录下的 `~/.agent-harness/extension-bisect.json`

找不到适配器时，CLI 会尝试查找已安装的 Pi。使用 `--pi-root /路径/pi-coding-agent` 可跳过适配器查找，直接指定 Pi。适配器会执行命令，诊断前请检查它的启动命令、脚本和插件路径。临时配置目录**不是安全沙箱**。

## 常用命令

| CLI 操作 | 用途 |
| --- | --- |
| `list` | 查看当前宿主、插件 ID 和缺失的路径。 |
| `run [ids...]` | 找出能复现启动故障的插件或插件组合。 |
| `profile [ids...]` | 比较空白环境、单个插件和完整插件集的启动耗时中位数。 |
| `check [ids...]` | 检测单个插件及完整组合能否启动。Pi 还会检查声明的 Pi 和 Node 版本范围。 |
| `replay <repro.json>` | 重放故障，提示宿主版本或插件入口文件的变化。 |

```sh
agent-harness-bisect run --match "duplicate command" --repeats 2
agent-harness-bisect profile --repeats 3 --timeout-ms 30000
agent-harness-bisect check --harness-adapter ./adapter.json -e ./plugins/a -e ./plugins/b
agent-harness-bisect replay ./reports/example/repro.json
```

用 `list` 返回的 ID 限定检测范围。通用模式下，多个 `-e` 路径会在本次运行中**替换**适配器的 `plugins` 列表。默认每次探测超时为 20 秒，最多探测 120 次。`--workspace project` 表示使用实际项目目录，而非临时工作目录。

## 接入宿主

适配器描述的是**一次启动探测**。例如，在项目的 `scripts/` 和 `plugins/` 目录旁创建 `.agent-harness.json`：

```json
{
  "schemaVersion": 1,
  "name": "my-agent-harness",
  "version": "1.0.0",
  "uiMode": "gui",
  "protocol": "jsonl",
  "profileMode": "isolated",
  "command": "node",
  "args": ["./scripts/harness-probe.mjs"],
  "plugins": ["./plugins/a", "./plugins/b"],
  "successCodes": [0]
}
```

请替换示例路径，并为目标宿主提供 `scripts/harness-probe.mjs`。脚本从适配器所在目录启动。它必须关闭宿主默认的插件自动加载机制，**只加载** `AGENT_HARNESS_PLUGINS_JSON` 中指定的插件。收到空数组 `[]` 时不加载任何插件，用于测量基线。等待初始化完成后，报告错误、关闭宿主并退出。

`uiMode` 表示被测宿主的类型，并不会改变诊断工具的界面。TUI 脚本可通过 RPC 或伪终端操作宿主，GUI 脚本可通过 IPC 或日志判断是否就绪，无界面脚本可直接调用启动检查命令。仅设置 `gui` 不会自动控制桌面应用。

### 脚本输入

| 环境变量 | 内容 |
| --- | --- |
| `AGENT_HARNESS_PROBE` | 探测期间为 `1` |
| `AGENT_HARNESS_PLUGINS_JSON` | 本次应加载的插件绝对路径，按顺序组成 JSON 数组 |
| `AGENT_HARNESS_PROJECT_CWD` | 被诊断的项目目录 |
| `AGENT_HARNESS_WORKSPACE` | `scratch`（默认）或 `project` |
| `AGENT_HARNESS_WORKSPACE_DIR` | 启动目标宿主时应使用的工作目录 |
| `AGENT_HARNESS_PROFILE_DIR` | 本次探测的临时配置目录 |
| `AGENT_HARNESS_UI_MODE` | `tui`、`gui` 或 `headless`（默认） |

默认的 `profileMode: "isolated"` 会把常用 HOME、XDG 和 AppData 路径重定向到临时配置目录。只有宿主确实需要现有用户配置时，才使用 `"inherit"`。两种模式都使用精简的环境变量，进程仍拥有当前用户的操作系统权限。

### 脚本输出

- **`exit-code`**（默认）：成功时使用 `successCodes` 中的退出码（默认 `[0]`），失败时使用其他退出码，并将稳定的错误信息写入标准错误流。
- **`jsonl`**：每行向标准输出写一条以换行符结尾的 JSON 记录。成功须恰好发送一次 `ready`，不含 `issue` 或 `error`，并以成功码退出。`warning` 不会导致失败。协议也接受 `progress` 和 `log`。若以成功码退出却未报告 `ready`，结果为 `inconclusive`（无法判定）。非结构化日志请写入标准错误流。

以下示例中，宿主已启动，但上报了插件错误：

```jsonl
{"type":"ready","startupMs":420}
{"type":"warning","message":"Optional integration unavailable"}
{"type":"issue","kind":"plugin-load","message":"Plugin failed to initialize","path":"/path/to/plugin"}
```

### 接入前端

CLI 的输出格式与探测脚本的协议相互独立。桌面、终端或 CI 客户端可以用 `--json` 获取单个结果，也可用以下命令持续接收进度：

```sh
agent-harness-bisect run --jsonl
```

前端依次读取 `progress` 记录，最后读取包含 `data` 的 `result`；命令出错时则收到包含 `message` 的 `error`。可发送 SIGINT 或 SIGTERM 取消正在运行的诊断。

## 如何解读结果

`run` 先检查空白基线和完整插件集，再测试子集和补集，始终匹配选定的错误。`isolated` 表示已反复验证：在缩小后的组合中，移除任意一个成员都会使该错误消失。探测次数允许时，还会测试从原始集合中移除相关插件的效果。**这些试验不会执行禁用操作。**

`baseline-failed` 表示不加载任何插件时宿主也会启动失败。`not-reproduced` 表示当前测试环境中未复现故障。资源缺失、结果不稳定、取消及次数耗尽均有独立状态。

`profile` 用单插件启动耗时中位数减去空白基线中位数。适配器可在 `ready` 中提供 `startupMs`，否则耗时包含脚本的整个运行过程。Pi 则测量到 RPC 就绪为止。系统负载和文件缓存可能影响结果。通用适配器的版本兼容性元数据为 `unknown`，应查看 `check` 的实际启动结果。

### 报告与复现

每次诊断在 `<agent-dir>/extension-bisect/reports/` 下生成 `report.json`。通用适配器的基础目录默认为 `~/.agent-harness`，Pi 默认为其配置目录。可用 `--out DIR` 指定报告目录。找到可复现组合后，`repro.json` 会保存插件加载顺序和目标错误。

复现使用**本机文件**和当前选中的宿主。请指定原来的适配器或 Pi 安装。分享报告前请检查本地路径和错误摘要。更名前保存的复现文件和 Pi 恢复记录仍可读取。

## Pi 原生集成

可以从 GitHub 直接安装：

```sh
pi install git:github.com/fallicewyeah/Agent-Harness-Bisect
```

也可在源码目录执行 `pi install .` 持久安装，或用 `pi -e .` 临时加载。进入 Pi 后输入 `/agent-harness-bisect` 打开菜单，也可以输入 `/agent-harness-bisect run` 直接诊断。Pi 内的斜杠命令只诊断 Pi，接入其他宿主请使用独立 CLI。

Pi 无法正常启动时，可在外部使用 CLI，或执行 `pi --offline -ne -e .` 单独加载诊断扩展。原生探测使用临时模型配置，通过 RPC `get_state` 检查扩展加载、注册冲突、会话初始化、资源发现及关闭阶段，不覆盖纯终端交互或模型调用工具后的行为。

用 `--agent-dir` 指定 Pi 配置目录，用 `--only -e ./plugin.ts` 仅检查指定扩展，用 `--no-mcp` 排除 Pi 内置 MCP 扩展。`--trust-project` 和 `--ignore-project` 仅控制 **Pi 项目资源发现**，不影响适配器选择。Pi 交互模式遵循当前会话的项目信任设置。

### 修复与撤销（仅 Pi）

定位成功后，可在 Pi 结果界面按 **D** 选择要禁用的扩展。以下 CLI 命令默认只预览；确认方案后再加 `--yes` 执行：

```sh
agent-harness-bisect disable <id>
agent-harness-bisect rollback <id> 1.2.3
agent-harness-bisect undo /path/to/repair.json
```

Pi 的资源解析器会验证禁用单个入口不会改变其他已解析资源。修复时会锁定配置、检查并发修改，并在 `<agent-dir>/extension-bisect/repairs/` 下保存恢复记录。版本回退仅支持由 Pi 管理的 npm 包；恢复时需确保仓库或缓存仍提供原版本。应用或撤销修复后请重启 Pi。

## 开发与测试

```sh
npm ci
npm test
npm pack --dry-run
```

测试覆盖插件冲突、启动计时、命令别名、无界面示例、模拟 GUI 适配器，以及真实 Pi RPC 和配置恢复。若无法自动找到 Pi，可通过 `PI_BISECT_PI_ROOT` 指定已安装的 Pi 包目录来运行集成测试。

[MIT 许可证](LICENSE) · [更新日志](CHANGELOG.md)
