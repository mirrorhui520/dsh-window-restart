# Changelog

## 0.1.0 — 2026-12-13

首个公开版本，从私有名称 `dsh-desktop-tools` 更名为 `dsh-window-restart`。

### 功能

- 标题栏「编辑」右侧新增「更多」菜单。
- 「重启」：通过计划任务绕开宿主 Job Object，真正结束 Electron 主进程后由 Explorer 重新拉起，不是刷新页面。
- 「记住窗口大小与位置」：常驻采样进程每 400ms 记录主窗口矩形，启动时恢复；最小化、最大化、托盘隐藏都正确处理。
- 菜单支持点击外部、`Esc`、再次点击按钮收起。
- 声明 `dsh.bundle.platforms: ["win32"]`，非 Windows 宿主直接拒绝加载。
- 不声明 `engines.dsh` 与 DSH peer 依赖，不限制 DSH 版本号范围。

### 修复

- 「更多」按钮文字与原生「应用」「编辑」相差 1px：删除多余的 `line-height` 声明。
- 点标题栏空白处菜单不收起：宿主整条标题栏是 `-webkit-app-region: drag`，渲染进程收不到鼠标事件；改为菜单打开期间铺一层透明 `no-drag` 遮罩。

### 数据迁移

- 自动读取旧目录 `%USERPROFILE%\.dsh\dsh-desktop-tools\` 中的 `settings.json` 与 `window.json`，升级不丢设置和窗口位置。
