# 编辑器插件（首方插件）

PiWork 的代码编辑器插件。它通过协议 13 的宿主契约工作：

- `contributes.editors` 认领文本文件；
- `workspace.file.read/write` 读写工作区文件（宿主收口，带 mtime 冲突保护）；
- `onPanelBeforeClose` 在关闭前确认未保存的改动；
- `panel.setTabState` 把脏标签钉住、干净标签交回 LRU；
- `file.changed` 事件让缓冲随 agent 改动重载或提示冲突；
- `contributes.processes` + `subprocess.*` 启动语言服务（TS/Python 随插件打包，
  Rust/Go/Java 用系统 PATH）；
- `changes.*` 读取本次对话的改动与 Git 工作区，并回退 checkpoint。

两个面板：`editor` 是右栏多标签编辑器（CodeMirror + LSP 诊断/hover/补全/
转到定义/重命名）；`changes` 是它的隐藏兄弟面板（不在 `+` 菜单里出现），
从编辑卡片或编辑器头部的「改动」按钮进入。

页面是原生视图里的 CodeMirror 页面，后端进程负责一切文件与宿主交互。

## 构建

```bash
npm install
npm run build          # dist/backend.mjs + ui/index.html + ui/changes.html
```

## 在 PiWork 里开发

在 PiWork 仓库根目录：

```bash
PI_DEV_PLUGINS=/absolute/path/to/templates/editor-plugin pnpm dev:desktop:plugins
```

打开右栏的「代码编辑器」标签，点文件树里的文本文件。

## 随安装包播种

`node apps/desktop/scripts/build-editor-seed.mjs` 把本目录（含运行时
node_modules 里的语言服务）打包到 `apps/desktop/build/editor-plugin-seed`，
electron-builder 把它作为 `editor-plugin` 资源带上。首次启动时复制到用户
插件目录；不覆盖用户已有的副本，用户卸载后不会自动复活。

## 说明

- 正式的 `PiWork-Plugin-Editor` 仓库会从这里拆分；本目录是首方插件的源码。
- toolchain 下载（让 Rust/Go/Java 无需系统安装）尚未实现，缺失的语言服务
  只会显示「LSP 不可用」。
