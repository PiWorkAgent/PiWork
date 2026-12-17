# @weiqun789/plugin-sdk

PiWork 插件的后端运行时 —— 握手、能力调用、面板路由、错误上报，一个包全包了。

一个 PiWork 插件的后端是被宿主 fork 出来的 Node 进程。没有这个 SDK 时，每个插件都得自己实现同一套管道：`ready` 握手、能力调用的请求/响应配对、消息泵、超时、面板路由——而且各份拷贝会各自漂移。这个 SDK 把这些全部收走，插件只声明自己**做什么**：

```ts
import { plugin } from '@pi/plugin-sdk';

plugin({
  async onRequest(panelId, method, params) {
    // 面板发来的请求，返回值就是答复；throw 就是以错误答复
  },
  async onTool(name, args, ctx, call) {
    // agent 调用了本插件的工具，返回字符串或 ToolResult
    return `done: ${name}`;
  },
});
```

在模块顶层调用 `plugin()` 即可——宿主 fork 的就是插件的入口文件，随 import 启动就是插件的启动方式。

## 安装

插件里以别名 `@pi/plugin-sdk` 安装（构建时会被打进 `dist/main.mjs`，不增加运行时依赖）：

```json
{
  "dependencies": {
    "@pi/plugin-sdk": "npm:@weiqun789/plugin-sdk@^0.3.0"
  }
}
```

## Handlers

| Handler | 触发时机 |
| --- | --- |
| `onInit(ctx)` | 宿主发来 `init`，一次；此后 `ctx` 才可用 |
| `onRequest(panelId, method, params, ctx, meta)` | 面板请求且在等答复；返回值即答复，throw 即拒绝 |
| `onEvent(panelId, event, data, ctx, meta)` | 面板事件，fire-and-forget |
| `onPanelMounted(panelId, params, ctx, meta)` | 面板挂载完成，**首帧绘制在这里推**（`onInit` 时面板还不存在） |
| `onPanelActivated(panelId, params, ctx, meta)` | 用户切到该标签页；多实例面板靠它跟踪"当前"对象 |
| `onTabOpened(tab, ctx)` | 逻辑标签出现（协议 14；即使 view 还没挂载/处于休眠也会收到） |
| `onTabActivated(tab, ctx)` / `onTabDeactivated(tab, ctx)` | 逻辑标签获得/失去焦点；切换会话不是关闭 |
| `onTabUpdated(tab, ctx)` | 标签标题/资源/参数/identity 变化 |
| `onTabClosed(info, ctx)` | 标签**最终关闭**（协议 14，由宿主登记簿保证送达；`info.reason` 说明原因） |
| `onTabSync(tabs, ctx)` | 后端启动/重连时一次性推送当前所有仍打开的标签，用于对账 |
| `onTabDescribe(panelId, tabId, level, ctx)` | 宿主按需读取标签状态/详情（`level: 'summary' | 'detail'`） |
| `onTool(name, args, ctx, call)` | agent 调用本插件的工具；`call.sessionId` / `call.workspaceId` 用于按会话解析目标 |
| `onCommand(name, args, ctx)` | 插件贡献的斜杠命令被执行 |
| `onContextRequest(providerId, message, ctx)` | 消息发送前宿主请求注入上下文，返回文本 |
| `onHostEvent(event, data, ctx)` | 宿主事件：`session.changed`、`agent.turnEnd` 等 |
| `onCardEvent(toolName, eventId, kind, payload, ctx)` | 用户与工具返回的声明式卡片交互 |
| `onMessageAction(messageId, eventId, kind, payload, ctx, meta)` | 用户与 `ctx.messages.post` 发出的消息内卡片交互 |

## PluginContext

```ts
interface PluginContext {
  readonly pluginId: string;   // 插件 id
  readonly dataDir: string;    // 本插件私有目录，启动前已创建

  // 调用宿主能力（storage / notify / network / panel / …），默认 30s 超时
  call<T>(method, params?, { timeoutMs }?): Promise<T>;

  // 向本插件的面板推事件。没有面板在听时返回 false——这是正常状态不是错误
  send(panelId, event, data?, tabId?): boolean;

  // 探测面板是否还活着（ping-pong，默认 1.5s）
  panelAlive(panelId, timeoutMs?): Promise<boolean>;

  openPanel(panelId, { focus }?): Promise<unknown>;
  setBadge(panelId, badge): Promise<void>;

  // 协议 14：发布某个标签的模型可见摘要状态（宿主限长、按 revision 覆盖）
  setTabState({ panelId?, tabId, summary?, fields?, resource?, dirty?, revision? }): Promise<{ ok, revision? }>;
  // 列出本插件当前仍打开的逻辑标签
  listTabs(panelId?): Promise<TabInfo[]>;

  // 往会话时间线发消息。持久化、随会话回放，但默认不进模型上下文
  messages: {
    post({ sessionId, card?, text?, status?, files?, agentVisible? });
    update({ sessionId, messageId, ... });   // 追加新修订
    remove({ sessionId, messageId });        // 追加墓碑
  };

  log: { info(message); warn(message); error(message) };
}
```

`messages.post` 的消息默认只进转录不进模型；需要模型看到时传 `agentVisible: true`。`sessionId` 必填——后端进程是全局的，"当前会话"必须显式指名，从 `meta.sessionId` 或 `call.sessionId` 拿。

## 设计原则：每个失败都是响的

- handler 抛错 → 以 `ok:false` 和错误消息答复，不吞
- `onRequest` 返回 `undefined` → 明确报错（多半是忘了 `return`）
- 未注册的工具 / 命令 / 事件 → 报错并列出已有的，不让面板干等
- 面板挂载了但没有 `onPanelMounted` → 警告"面板将是一片空白"

静默失败——一个点了没反应也不报告的按钮——正是这个 SDK 要让它不可能发生的东西。

## 文档

完整的插件开发规范（manifest 字段、面板 API、发布流程）见 [PiWork-Plugin-Docs](https://github.com/PiWorkAgent/PiWork-Plugin-Docs/blob/main/docs/plugin-dev-guide.md)，也可以在 PiWork 客户端的「插件开发文档」面板里阅读。写新插件时可以从任意官方插件仓库（如 [PiWork-Plugin-Tasks](https://github.com/PiWorkAgent/PiWork-Plugin-Tasks)）复制一份作为起点。
