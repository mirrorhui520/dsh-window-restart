# dsh-window-restart

给 DeepSeek Harness 桌面端补上两个它本身没有的能力：一个能**真正退出并重新启动**应用的「更多」菜单，以及**跨重启记住窗口大小与位置**。

Adds a real quit-and-relaunch restart to the DSH desktop caption bar, and remembers the window size and position across restarts.

> 仅支持 Windows，且必须运行在 DeepSeek Harness **桌面端**（Electron 壳）中。详见[适用系统环境](#适用系统环境)。

---

## 这个插件解决什么问题

DSH 桌面端有两个日常使用中的缺口：

1. **没有重启入口。** 原生标题栏只有「应用」和「编辑」两个菜单，想重新启动只能关窗口再从开始菜单打开。页面刷新（`Ctrl+R`）不等于重启——主进程、插件、后台任务都不会重新加载。
2. **窗口尺寸不记忆。** 每次启动都回到默认大小和位置，习惯把窗口摆在屏幕某一侧的用户每次都要重新拖一遍。

这个插件在标题栏「编辑」右侧加一个「更多」按钮，把两件事补上，且**不修改 `app.asar`**——所有代码和数据都在插件目录与用户数据目录里，DSH 升级覆盖 `app.asar` 时不会丢失。

## 功能

### 1. 「更多」菜单

标题栏「编辑」右侧新增「更多」按钮，点击展开菜单：

| 菜单项 | 作用 |
| --- | --- |
| ☑ 记住窗口大小与位置 | 开关窗口记忆。勾选后常驻一个采样进程，取消勾选立即停止 |
| 重启 | 真正结束进程树并重新拉起应用，不是刷新页面 |

菜单打开后，点击菜单以外的任意位置（包括标题栏空白处）、按 `Esc`、再次点击「更多」都会收起。

### 2. 重启

点「重启」后按钮显示「正在重启…」，随后应用退出并在数百毫秒内自动重新出现。

这不是 `location.reload()`，也不是 `app.relaunch()`，而是：

1. Host 把重启请求写入 `%TEMP%\dsh-window-restart-request.json`；
2. 通过**任务计划程序**启动 `wscript.exe bin/restart-launcher.vbs`，由它以隐藏窗口拉起 `bin/restart.ps1`；
3. 脚本等 1.2 秒让 HTTP 响应先送达渲染进程，**先结束 Electron 主进程**；
4. 确认主进程消失后清理由它留下的子进程；
5. 通过 `explorer.exe` 重新启动可执行文件，并在日志里记录启动耗时。

为什么绕这么一大圈，README 末尾的[实现说明](#实现说明为什么绕开宿主-job-object)有完整解释——简言之，Host 及其子进程都在一个 Windows Job Object 里，直接 `spawn` 的助手脚本会跟着一起被杀。

### 3. 窗口大小与位置记忆

`bin/window-keeper.ps1` 常驻，每 400ms 采样主窗口矩形，写入 `window.json`。下次启动时在宿主完成自身布局后应用该矩形，1.2 秒后再重放一次（防止启动序列二次改尺寸）。

- 最大化时记录还原后的矩形，并记住「最大化」状态；
- 窗口收进托盘（`IsWindowVisible` 为假）时跳过采样，不会污染已保存的位置；
- 小于 600×400 的窗口不采样、也不作为恢复目标——启动瞬间的欢迎小窗曾经把 223×145 写成有效状态，这是当时的修复；
- 用 `EnumWindows` 挑「可见 + 有标题 + 面积最大」的顶层窗口，而不是 `Process.MainWindowHandle`（后者在启动瞬间指向欢迎小窗）。

## 适用系统环境

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 操作系统 | **Windows 10 / Windows 11** | 插件声明了 `dsh.bundle.platforms: ["win32"]`，在 macOS 或 Linux 宿主上会被直接拒绝加载，不会出现"装了但没反应" |
| 运行形态 | **DeepSeek Harness 桌面端**（Electron 壳） | 纯浏览器访问 `dsh web` 时按钮不会出现：它贴靠的 `[data-windows-menu]` 是桌面端 preload 注入的，网页端没有这个元素 |
| PowerShell | Windows PowerShell 5.1（系统自带） | 两个脚本用到 `GetWindowPlacement`、`SetWindowPos`、`schtasks`，均为系统组件，**不需要安装 PowerShell 7** |
| 权限 | 普通用户即可 | 计划任务以当前用户身份创建，**不需要管理员权限** |
| 架构 | x64 / arm64 均可 | 插件本身是纯 JS + PowerShell，没有原生模块 |

**不支持的情况**（会静默失效或直接不工作）：

- macOS / Linux：宿主会拒绝加载这个 bundle；
- WSL 中的 DSH：`platforms` 只声明了 `win32`，没有声明 `wsl`；
- 网页版 DSH（浏览器直接打开）：菜单按钮不出现；
- 服务器 / 无桌面会话环境：`EnumWindows` 找不到窗口，窗口记忆不生效。

## 安装

### 方式一：从本地目录安装（开发用）

```bash
# 在 DSH profile 目录下
pnpm add link:<插件目录绝对路径>
```

然后在 profile 的 `package.json` 里把包名加入 `dsh.profile.bundles`，重启 DSH。

### 方式二：插件管理器（推荐）

在 DSH 的插件管理器里添加安装源，二选一：

```
https://github.com/mirrorhui520/dsh-window-restart
```

或本地目录（`link:` 形式），开发时用它更顺手。插件详情页会显示本 README。

两种方式都需要**完全退出并重新打开 DSH 桌面端**才生效——插件列表和标题栏按钮是 Host 启动时装配的，改完 profile 后刷新页面不够。

### 安装后检查

1. 标题栏「编辑」右侧出现「更多」按钮；
2. 点开后再点空白处能收起；
3. 打开开发者工具执行 `fetch('/dsh-window-restart/ping').then(r => r.json())`，应返回 `{ ok: true, version: "3", pid: ..., shellPid: ... }`。

## 使用

### 关闭窗口记忆

菜单里取消勾选「记住窗口大小与位置」，守护进程会立即结束，`window.json` 保留但不再更新。重新勾选即恢复。

设置写在 `%USERPROFILE%\.dsh\dsh-window-restart\settings.json`：

```json
{
  "rememberWindow": false
}
```

字段缺省视为 `true`。

### 数据与日志位置

| 文件 | 内容 |
| --- | --- |
| `%USERPROFILE%\.dsh\dsh-window-restart\settings.json` | 窗口记忆开关 |
| `%USERPROFILE%\.dsh\dsh-window-restart\window.json` | 保存的窗口矩形与最大化状态 |
| `%USERPROFILE%\.dsh\dsh-window-restart\window-keeper.log` | 采样进程日志 |
| `%USERPROFILE%\.dsh\dsh-window-restart\restart.log` | 重启过程日志，含启动耗时 |
| `%TEMP%\dsh-window-restart-request.json` | 一次性重启请求，脚本读取后删除 |

`$DSH_HOME` 环境变量存在时，上述 `.dsh` 目录会被它替代。

### 手动调试重启脚本

不会真的结束任何进程：

```powershell
# 在 %TEMP%\dsh-window-restart-request.json 里写 {"dryRun": true, ...}，然后：
powershell -NoProfile -ExecutionPolicy Bypass -File <插件目录>\bin\restart.ps1
```

`restart.ps1` 也接受显式参数：`-ShellPid`、`-Exe`、`-LogFile`、`-GraceMs`、`-WaitAfterKillMs`、`-WindowTimeoutMs`。显式参数优先于请求文件，所以手动调试不会被残留的 `dryRun` 污染。

## 兼容性说明

**本插件不声明 DSH 版本号范围。** `package.json` 里既没有 `engines.dsh`，也没有 `@deepseek-ai/dsh` 的 `peerDependencies`，所以 DSH 的插件兼容性检查不会因版本号拒绝加载它——任何版本的 DSH 都会尝试运行它。

这是刻意的选择，也意味着**兼容性风险需要你自己判断**。原因如下。

### 插件依赖的非稳定接口

这些接口都不是 DSH 承诺稳定的公共 API，官方重构时可能改变：

| 依赖点 | 位置 | 失效时的表现 | 影响 |
| --- | --- | --- | --- |
| 标题栏宿主元素 `[data-windows-menu]` | `client.js` 的 `menuHost()` | 找不到元素 → 「更多」按钮永久隐藏 | 功能全失效 |
| 整条标题栏是 `-webkit-app-region: drag` | 宿主 `AppFrame.module.css` 的 `.frame::before` | 遮罩方案失效 → 点空白处收不起菜单 | 仅交互瑕疵 |
| `--dsh-windows-titlebar-height` CSS 变量 | 宿主 preload 的 `syncWindowsAppearance()` | 按钮高度错位 | 仅外观 |
| `ctx.webServer.register({ kind, path, handler })` | `index.js` 的 `apply()` | 路由注册失败 → 菜单能开但点了没反应 | 功能失效 |
| `window.__ModuleLoader__.load({ id, factory })` | `client.js` 顶部 | 客户端模块不加载 → 按钮不出现 | 功能全失效 |
| `ctx.effect(fn, label)` | `index.js` | 插件激活失败，日志报错 | 功能全失效 |

### 会怎么坏

**最可能的情况是「静默失效」而不是崩溃**：

- 按钮不出现（DOM 结构变了）；
- 按钮在但点了没反应（路由注册方式变了）；
- 菜单能开但「重启」不生效（`webServer.register` 签名变了）。

这些都不会影响 DSH 其余功能，也不会损坏数据——最坏结果是插件不可用，你把它停用即可。

**不太可能但需要说明的风险**：`restart.ps1` 会结束 Electron 主进程。如果 DSH 未来改变了进程结构（比如主进程改名、启动器变成独立进程），脚本按可执行文件路径查找进程的逻辑可能匹配不到目标，表现为"点了重启但没反应"。脚本里已经做了兜底（45 秒内没等到窗口会补启动一次），但没有在未来的版本上验证过。

### 升级 DSH 后如何自检

按顺序执行，任一步失败就说明该层接口变了：

1. 插件管理器里插件仍在「已启用」列表，且没有 `incompatible-version` 类错误；
2. 标题栏出现「更多」按钮；
3. `fetch('/dsh-window-restart/ping')` 返回 `ok: true`；
4. 勾选窗口记忆 → 拖动窗口 → 关闭重开，位置被记住；
5. 点「重启」→ 应用自动回来。

### 已验证的版本

本插件在 **DSH v0.3.0-rc.1**（桌面端，Windows 11）上完成开发和实测。更早或更晚的版本没有逐一验证。

如果某个版本上插件失效了，请在 [Issues](https://github.com/mirrorhui520/dsh-window-restart/issues) 里附上 DSH 版本号和上述 5 步的自检结果。

## 实现说明

### 为什么「更多」按钮要自绘

Windows 标题栏的「应用」「编辑」不在网页 DOM 里，而是宿主 `lib/preload-app.cjs` 的 `installWindowsMenu()` 注入的 `<div data-windows-menu>` + Shadow DOM，点击通过 `dsh-desktop:windows-menu` 让主进程弹**原生菜单**，且只接受 `application` / `edit` 两个名字。宿主没有提供任何扩展点，所以 `client.js` 自绘一个按钮，读取该 Shadow host 的 `getBoundingClientRect()` 贴在其右边缘——它跟随 `--dsh-windows-menu-start` 变量，侧栏折叠时会自动跟着动。

### 为什么点标题栏空白收不起菜单（已修）

宿主给整条标题栏铺了一条 `-webkit-app-region: drag` 的延伸带。鼠标在 `drag` 区域按下会被交给系统做窗口拖动，**渲染进程收不到任何 DOM 事件**——所以监听 `mousedown` 还是 `pointerdown` 都没用。

修复方法是：菜单打开期间，在标题栏上铺一层透明的 `no-drag` 遮罩（`.dshwr-scrim`）接住这次按下，菜单关闭时立即移除。因为遮罩随菜单同生同灭，菜单没开时标题栏的拖动能力完全不受影响。

### 实现说明：为什么绕开宿主 Job Object

Host 及其直接子进程都跑在 Shell 主进程创建的 Windows Job Object 里（`IsProcessInJob` 实测为 `true`）。早期实现用 `spawn('powershell')` 直接拉起 `restart.ps1`，脚本杀掉主进程的同时也随 job 一起被杀——`restart.log` 每次都停在 `stopping main pid=…`，从来没有出现过 `shell relaunched`，表现就是「点重启后等很久也不启动，要手动开」。

改为 `schtasks /create` + `/run`：任务由 Task Scheduler 服务创建，不在该 job 内（实测运行在 session 1、交互式、当前用户），因此能活过 kill 并完成重启。worker 结束时会 `schtasks /delete` 删掉这条一次性任务；创建或启动失败时退回直接 spawn，至少保证旧进程被清理。

任务入口用 `wscript.exe`（GUI 子系统，本身没有控制台），它再用 `Run …, 0, …` + `-WindowStyle Hidden` 拉起 PowerShell。早先直接把 `powershell.exe` 交给任务会弹出控制台窗口——而重启出的桌面端是它的子进程，关掉那个窗口会把 DSH 一起带走。现在新实例由 `explorer.exe` 创建，与 worker 之间没有父子/控制台/job 关系。

### 为什么先杀主进程

主进程的 `render-process-gone` 在 `reason !== "clean-exit"` 时会写 `crash-*-renderer.log`（`Desktop renderer exited: crashed`），下次启动据此提示异常。先杀主进程后没有人再写这份报告，重启不再弹错误。

## 已知限制

- 重启是「结束进程 + 重新拉起」，不是 `app.relaunch()`：宿主没有把 relaunch 暴露给渲染进程；强制结束意味着未落盘的临时状态不会保留（会话日志本身是持久化的）。
- 采样精度 400ms；拖拽过程中的中间尺寸不会全部落盘，松手后的稳定尺寸会被记录。
- 只处理主窗口；多显示器下按保存的物理像素恢复，显示器被拔掉时窗口可能落在屏幕外（Windows 会自行把窗口拉回可见区域）。
- 菜单文案目前是中文硬编码，不跟随界面语言。

## 卸载与回滚

1. 在插件管理器里停用 `dsh-window-restart`；
2. 停用后 Host 会结束守护进程；如仍有残留，在任务管理器里结束命令行含 `window-keeper.ps1` 的 `powershell.exe`；
3. 删除 `%USERPROFILE%\.dsh\dsh-window-restart\` 可同时清掉设置与保存的窗口位置。

插件不会留下计划任务——每次重启 worker 结束时会自行 `schtasks /delete`。如果因为异常中断留下了 `DshWindowRestart` 任务，手动删除即可：

```powershell
schtasks /delete /tn DshWindowRestart /f
```

## 从旧名字升级

这个插件在 2026-12-13 之前叫 `dsh-desktop-tools`。如果你从这个名字升级上来：

- 旧数据目录 `%USERPROFILE%\.dsh\dsh-desktop-tools\` 会被**自动读取**（设置和窗口矩形都会迁移过来），不需要手动搬；
- 旧目录不会自动删除，确认新版本工作正常后可以手动清理；
- 旧的计划任务名 `DshDesktopToolsRestart` 不会再被创建，如有残留可用 `schtasks /delete /tn DshDesktopToolsRestart /f` 删除。

## 开发

插件是纯 ESM，没有构建步骤：

```
index.js              Host 半部：注册 /dsh-window-restart/* 路由，管理采样进程
client.js             客户端半部：标题栏按钮、菜单、遮罩
cordis.patch.yml      Cordis 补丁：把插件插入 profile
bin/window-keeper.ps1 窗口采样与恢复
bin/restart.ps1       重启 worker
bin/restart-launcher.vbs 无控制台的启动入口
locale/*.json         插件列表里的标题与描述
```

改动后检查语法：

```bash
node --check index.js
node --check client.js
```

## 许可证

[MIT](LICENSE)
