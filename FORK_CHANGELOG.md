# Fork Changelog

本文件记录当前 fork 相对上游 `@deepseek-ai/dsh-root` `0.2.3-alpha.3` 所做的全部本体改动、涉及文件清单、插件兼容性约束与上游同步注意事项。

## 2026-12-01: 高频热路径极致性能优化

目标是在不改变公开插件契约、持久化格式、Wire 协议与现有测试文件的前提下，用极小局部改动（14 个源码文件，净增 102 行）消除逐 chunk 流式输出、全进程事件派发、长 turn 请求构建、高频 grep、长会话客户端更新与投影缓存读写中的冗余 CPU 与内存分配开销。

### 1. 流式输出、事件派发与 JSON 快照主干

- **收敛 `terminal-bash` 的全局 `internal/dispatch` 监听**：在 [terminal-bash/src/index.ts](packages/terminal/terminal-bash/src/index.ts) 中，将按 Agent 各自注册的常驻 `internal/dispatch` 监听器改为按 `owner.ctx[Context.root]` 共享的单个监听器加 `Map<Session, SandboxModeFenceEntry>` 查表，并在最后一名 owner dispose 时卸载。避免全进程每条非内部事件（包括逐 chunk 的 `agent/assistant-stream`）随活跃 Agent 数量线性倍增派发成本（实测 5 个 Agent 时 50k 次派发由 `143.61 ms` 降至 `38.57 ms`）。
- **取消 `walkJsonValue` 常规键的 `Object.defineProperty` 开销**：在 [util/values/src/index.ts](packages/util/values/src/index.ts) 中仅对 `parent.key === '__proto__'` 保留 `Object.defineProperty`，其余自有键直接赋值，保持原型检查与自有键序不变（实测重建 `lib` 后 20k `text-delta` chunk 由 `10.12 ms` 降至 `4.89 ms`，100 次 500 条工具结果由 `59.49 ms` 降至 `28.40 ms`）。
- **跳过同步事件监听器的 `Promise.resolve().catch()` 分配**：在 [core/agent/src/dispatch.ts](packages/core/agent/src/dispatch.ts) 与 [core/session/src/index.ts](packages/core/session/src/index.ts) 中，仅当监听器返回带函数型 `.then` 的对象时才包装 `Promise.resolve(returned).catch(...)`，消除同步监听每条 chunk 与每次 append 的 Promise、闭包和微任务分配（实测 50k 次派发乘 3 个同步监听由 `3.77 ms` 降至 `0.68 ms`）。
- **扁平流式 chunk 跳过 `deepFreeze` 通用遍历**：在 [llm/src/assistant-stream.ts](packages/llm/llm/src/assistant-stream.ts) 中新增 `freezeTimedChunk`，全原始值字段直接执行 `Object.freeze(chunk)` 与 `Object.freeze({ time, chunk })`，含嵌套对象时回退 `deepFreeze`（实测 30k 次 delta chunk 由 `5.83 ms` 降至 `2.89 ms`）。
- **缓存已冻结工具 schema 的 JSON 序列化串**：在 [core/session/src/request-header.ts](packages/core/session/src/request-header.ts) 的 `sameSchema` 中增加 `a === b` 短路与仅面向 `Object.isFrozen(schema)` 的模块级 `WeakMap<ToolSchema, string>` 缓存，消除 V8 对冻结对象 `JSON.stringify` 走慢路径的重复开销（实测重建 `lib` 后 500 步乘 40 工具由 `34.07 ms` 降至 `7.54 ms`）。

### 2. 高频工具搜索、流式超时与客户端状态更新

- **`grep` 先截断再预览并缓存相邻路径**：在 [search-core.ts](packages/fs/tool-fs-search/src/search-core.ts) 的 `retainGrepMatches` 中先将原始命中推入 `ItemRetainer`，仅对最终保留的至多 250 条执行 `previewLine`；在 [grep.ts](packages/fs/tool-fs-search/src/grep.ts) 中以 `lastRawPath` 与 `lastRelativePath` 缓存同文件连续命中的相对路径计算（实测 50k 命中跨 200 文件由 `83.02 ms` 降至 `2.49 ms`）。
- **避免 `MutableTurnNavigationIndex` 在每次 step 边界全量重建**：在 [chat-snapshot-builder.ts](packages/client/ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts) 中将重建条件由 `structural || input.timeline !== this.timeline` 收窄为 `structural || input.timeline.turnOrder !== this.timeline?.turnOrder`，非结构性 step/turn 边界走既有 `navigation.touch()`（实测 300 轮会话 100 次边界由 `30.62 ms` 降至 `0.00 ms`）。
- **`idleWatchdog` 复用单定时器**：在 [util/timeout/src/index.ts](packages/util/timeout/src/index.ts) 中以单一定时器加 `timer.refresh()` 替代每次 SSE 事件的销毁重建，回调内检查 `outstanding` 保持超时语义不变（实测重建 `lib` 后 10k 次 `next + pulse` 由 `7.45 ms` 降至 `4.81 ms`）。
- **按 `attemptId` 索引瞬态事件，消除 `settleAssistant` 全窗口扫描**：在 [assembler.ts](packages/client/ui-conversation/src/client/conversation/assembler.ts) 中维护 `transientsByAttempt` 映射表，在 `replaceWindow`、`append`、`prepend` 同步维护并在 `settleAssistant` 中 O(本次尝试瞬态数) 取出退役条目。

### 3. 投影缓存、语料读取与网关流式快路径

- **缓存摘要投影视图并消除 `write()` 二次深拷贝**：在 [session-projection-cache/src/index.ts](packages/session/session-projection-cache/src/index.ts) 中，当 `viewRecord` 传入的 `keys === this.ctx.sessionProjections.summaryKeys()` 时通过 `WeakMap<CheckpointRecord, ...>` 缓存并冻结快照，记录替换或注册表变更时自动失效；`write()` 向 `put()` 传递 `alreadyDetached = true`，改用 `isJsonValue(rows)` 校验而不重复执行 `snapshotJsonValue`。
- **去掉 `SessionCorpus.load` 的全日志冗余深拷贝**：在 [corpus.ts](packages/session-query/session-query/src/corpus.ts) 中直接借用已冻结的实时事件数组与冷读新数组，并将 `LogicalSession.events` 类型收敛为 `readonly SessionEvent[]`（实测 20k 条事件单次免拷贝节省 `25.20 ms`）。未将 `listPersisted().find()` 替换为 `persistence.stat()`，因为现有测试 `session-query.spec.ts` 显式断言精确读取路径触发 `list` 取消信号。
- **网关流式写入增加无背压同步快路径**：在 [stream-server.ts](packages/api/gateway/src/stream-server.ts) 的 `pump` 循环中仅在 `this.queuedBytes > this.streamOutboxBytes` 时 `await this.backlogDrained(...)`，无背压时省去逐帧异步调用与微任务跳转。

## 2026-11-29: 桌面端与移动端核心性能优化

目标是在不修改公开插件契约、DOM 挂载标记和现有测试的前提下，消除侧边栏抽屉开合、新建会话、流式输出、输入打字与长对话滚动路径上的主线程卡顿与同步回流。

### 1. 对话流、流式输出与输入响应（桌面端 + 移动端）

- **收窄整份快照订阅，消除流式输出级联重渲染**：将 4 处 `useConversation(s => s)` 与 `useSession(s => s)` 收窄为最小原始值 selector（`hasActiveTargets`、`openState`、`sessionPhase`、`sessionBlankPhase`），并提升静态 slot 对象常量，避免每个流式 token 触发外层框架、顶栏与子代理面板重渲染。
  - [ConversationMainPanel.tsx](packages/client/ui-conversation/src/client/skeleton/ConversationMainPanel.tsx)
  - [ConversationHeader.tsx](packages/client/ui-conversation/src/client/skeleton/ConversationHeader.tsx)
  - [DefaultConversationViews.tsx](packages/client/ui-conversation/src/client/skeleton/DefaultConversationViews.tsx)
  - [sidebar-chat/index.tsx](packages/client/ui-subagent/src/client/sidebar-chat/index.tsx)
- **隔离输入框按键与背景工作区更新**：在 [ConversationContent.tsx](packages/client/ui-conversation/src/client/skeleton/ConversationContent.tsx) 中对 `<Views />`、`<WidthControls />` 和 `<HeroShell />` 使用 `useMemo` 稳定元素引用；将 `useWorkspaces(s => s)` 拆分为仅在 `hero` 或存在 `pendingWorkspaceId` 时生效的原始值 selector，且仅在 `hero` 态求值 `heroWorkspaceRow` 与订阅 `cwd`，消除活跃对话每次按键或流式输出时的无效 slot 调用与 `ChatView` 重协调。
- **隔离滚动、选区与动画尾声对消息流的影响**：在 [ChatView.tsx](packages/client/ui-chat/src/client/chat/ChatView.tsx) 中引入模块级 `EMPTY_STEERING` / `EMPTY_PENDING` 空数组常量并 `useMemo` 缓存 `conversation.chat.flow` 渲染结果，避免滚动切换 `activeTurn`、`followingTail`、划词选区或 800ms `motionTail` 结束时重协调整条消息流。
- **合并测量读取并防抖布局写回**：在 [ConversationContent.tsx](packages/client/ui-conversation/src/client/skeleton/ConversationContent.tsx) 的 `seatResizeRef` `ResizeObserver` 中先批量读取 3 项尺寸再按变化写入 CSS 自定义属性；在 [control-row-layout.ts](packages/client/ui-conversation/src/client/skeleton/control-row-layout.ts) 中于同步 `measure()` 时取消待执行 rAF 并守卫 `data-model-compact` 属性写入。

### 2. 侧边栏、工作区列表与桌面指针交互（桌面端 + 移动端）

- **消除抽屉开合二次同步 Commit 与过渡阻塞**：在 [AppFrame.tsx](packages/client/ui-layout/src/client/AppFrame.tsx) 中以渲染期状态追踪替代 `useLayoutEffect(() => setAnimating(...))`，补充侧边栏 `transform` `transitionend` 收敛，并 memo 化 `rightbar`、`bottom` 与 `onMaskClick`。
- **稳定侧边栏回调并消除桌面高频 `pointermove` 强制回流**：在 [SidebarRoot.tsx](packages/client/ui-sidebar/src/client/SidebarRoot.tsx) 中通过 ref 与 `useCallback` 稳定 `expandSidebar`，memo 化 `workspacesRegion`、`footerActions`、`settingsRegion`，跳过触屏 `pointerType === 'touch'` 追踪，并将 `getBoundingClientRect()` 缓存在 `columnRectRef`（于 `pointerenter` 刷新，于 `pointerleave`、`[width, collapsed, drawer]` 变化及被动 `window` `resize` 时失效）。
- **行级 Memo、空闲拖拽缓存、按需排序与折叠态冻结**：
  - [Rows.tsx](packages/client/ui-workspace/src/client/rows/Rows.tsx)：为 `ProjectRowItem` 与 `SessionNodeItem` 增加字段级、选中态与相对时间桶比较的 `React.memo`。
  - [WorkspaceBrowser.tsx](packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx)：缓存空闲拖拽状态与稳定回调，按当前激活的 `groupBy` 视图延迟排序，对 `SessionTree` 与 `FlatList` 包裹 `React.memo`，并在抽屉折叠态冻结列表快照，仅在脏数据重开时通过 `startTransition` 刷新。
  - [tree.ts](packages/client/ui-workspace/src/client/tree.ts)：优化 `orderByRecency`，消除每次排序产生的 `flatMap` 单元素数组与 `{ id, rank }` 临时对象分配。
- **跳过隐藏/惰性列表的 FLIP 测量与焦点滚动回流**：在 [AnimatedRows.tsx](packages/client/ui-primitives/src/client/AnimatedRows.tsx) 的 `getSnapshotBeforeUpdate` 中跳过 `[inert]` 子树或零面积视口；在 [useModalLayer.ts](packages/client/ui-primitives/src/client/useModalLayer.ts) 中对 `focusWithoutRing` 传入 `{ preventScroll: true }`。

### 3. 移动端与粗指针设备专项优化（`@media (pointer: coarse)` / `isMobileDevice()`）

- **导航时立即收起窄屏抽屉**：在 [service.ts](packages/client/ui-layout/src/client/service.ts) 与 [index.ts](packages/client/ui-layout/src/client/index.ts) 中为 `LayoutController` 增加可选的 `dismissDrawer` 回调，在 `beginNavigation()` 时立即收起已展开的窄屏抽屉，不改变 `activePanelId` 或 `PanelActions` 行为。
- **移动端精简侧边栏行组件树**：在 [Rows.tsx](packages/client/ui-workspace/src/client/rows/Rows.tsx) 中拆分移动端与桌面端行变体，移动端跳过 `HoverCard`、`Tooltip`、`useHoverMarquee`、`MarqueeText`、`useRowDragPreview` 及 HTML5 拖拽事件绑定。
- **抽屉合成层、局部渲染隔离与昂贵特效降级**：
  - [AppFrame.module.css](packages/client/ui-layout/src/client/AppFrame.module.css)：为抽屉侧边栏与遮罩启用 `contain` 与 `will-change`，并在粗指针设备上关闭遮罩 `backdrop-filter`。
  - [WorkspaceBrowser.module.css](packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.module.css) 与 [Rows.module.css](packages/client/ui-workspace/src/client/rows/Rows.module.css)：在抽屉态为列表区域启用 `contain: layout style`，为行元素启用 `content-visibility: auto`、`contain-intrinsic-size: auto 32px` 与 `touch-action: manipulation`。
  - [gradient-shadow-text.css](packages/client/ui-theme/src/styles/gradient-shadow-text.css) 与 [design-platform.css](packages/client/ui-theme/src/styles/design-platform.css)：在 `@media (pointer: coarse)` 下使用 `html body` 与 `html body[data-ds-dark-theme]` 降级菜单 `backdrop-filter`、`--dsw-corner-shape` 与菜单背景填充，同时满足主题样式门禁测试。
  - [ChatView.module.css](packages/client/ui-chat/src/client/chat/ChatView.module.css)：在粗指针设备上为非尾部历史 `.flowItem` 启用 `content-visibility: auto; contain-intrinsic-size: auto 96px` 并关闭折叠 `margin-top` 过渡。

### 4. 新建会话后端路径与配置读取缓存

- **跳过冗余工作区绑定**：在 [commands.ts](packages/api/session-controller/src/commands.ts) 中，当请求的 `sessionId` 已归属目标工作区的 `sessionIds` 时跳过重复 `workspace.attachSession(sessionId)` 调用，减少新建或复用会话时的多余 RPC 与状态广播。
- **缓存 `ConfigEditor.configuration()` 配置快照**：在 [config-editor/src/index.ts](packages/boot/config-editor/src/index.ts) 中按 `cordis.patch.yml` / `package.json` / `cordis.yml` / `compatibility.json` 的 `(mtimeMs, size)` 签名缓存 `loadProfileDirectory`、合成结果与按条目惰性计算的 `inheritedById`，并在 `reconcile()` 时主动失效；仍对返回的 `inherited` / `override` 做 `structuredClone` 隔离，消除插件或设置面调用 `configuration()` 时反复同步扫描全部 bundle 层并多次重算 `composeEntries` 造成的主线程阻塞。

## 插件兼容性约束

以下外部插件依赖的 DOM 结构、属性与服务契约在所有改动中保持不变：

- 保留 `data-sidebar-drawer`、`data-sidebar-collapsed`、`data-sidebar-mask` 后紧邻 `.sidebarCol`、`data-sidebar-list-area`、`data-sidebar-workspace-header`、`data-row-key` 与 `data-shortcut-modal="sidebar"`。
- 保留 `ctx.layout.panelInfo`、`ctx.layout.selectPanel`、`ctx.uiWorkspace.startSession` 与 `ctx.uiWorkspace.openSession` 既有语义。
- `SessionProjectionCache.viewRecord` 仅缓存与 `summaryKeys()` 同引用的摘要快照并冻结顶层结果；`LogicalSession.events` 语义为只读借用，既有公开读取入口仍自行拷贝返回窗口。
- 未修改任何持久化格式、Wire 协议字段或现有测试文件。

## 涉及文件清单（38 个）

| 模块 | 文件 |
|---|---|
| 核心事件与会话 | [packages/core/agent/src/dispatch.ts](packages/core/agent/src/dispatch.ts), [packages/core/session/src/index.ts](packages/core/session/src/index.ts), [packages/core/session/src/request-header.ts](packages/core/session/src/request-header.ts) |
| 流式模型与基础工具 | [packages/llm/llm/src/assistant-stream.ts](packages/llm/llm/src/assistant-stream.ts), [packages/util/values/src/index.ts](packages/util/values/src/index.ts), [packages/util/timeout/src/index.ts](packages/util/timeout/src/index.ts) |
| 终端与文件搜索 | [packages/terminal/terminal-bash/src/index.ts](packages/terminal/terminal-bash/src/index.ts), [packages/fs/tool-fs-search/src/search-core.ts](packages/fs/tool-fs-search/src/search-core.ts), [packages/fs/tool-fs-search/src/grep.ts](packages/fs/tool-fs-search/src/grep.ts) |
| 投影缓存、语料与网关 | [packages/session/session-projection-cache/src/index.ts](packages/session/session-projection-cache/src/index.ts), [packages/session-query/session-query/src/corpus.ts](packages/session-query/session-query/src/corpus.ts), [packages/api/gateway/src/stream-server.ts](packages/api/gateway/src/stream-server.ts) |
| 启动配置编辑 | [packages/boot/config-editor/src/index.ts](packages/boot/config-editor/src/index.ts) |
| 会话控制器 | [packages/api/session-controller/src/commands.ts](packages/api/session-controller/src/commands.ts) |
| 布局与抽屉 | [packages/client/ui-layout/src/client/AppFrame.tsx](packages/client/ui-layout/src/client/AppFrame.tsx), [AppFrame.module.css](packages/client/ui-layout/src/client/AppFrame.module.css), [service.ts](packages/client/ui-layout/src/client/service.ts), [index.ts](packages/client/ui-layout/src/client/index.ts) |
| 侧边栏 | [packages/client/ui-sidebar/src/client/SidebarRoot.tsx](packages/client/ui-sidebar/src/client/SidebarRoot.tsx) |
| 工作区列表 | [packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx](packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx), [WorkspaceBrowser.module.css](packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.module.css), [Rows.tsx](packages/client/ui-workspace/src/client/rows/Rows.tsx), [Rows.module.css](packages/client/ui-workspace/src/client/rows/Rows.module.css), [tree.ts](packages/client/ui-workspace/src/client/tree.ts) |
| 对话骨架与组装 | [packages/client/ui-conversation/src/client/conversation/assembler.ts](packages/client/ui-conversation/src/client/conversation/assembler.ts), [ConversationMainPanel.tsx](packages/client/ui-conversation/src/client/skeleton/ConversationMainPanel.tsx), [ConversationHeader.tsx](packages/client/ui-conversation/src/client/skeleton/ConversationHeader.tsx), [DefaultConversationViews.tsx](packages/client/ui-conversation/src/client/skeleton/DefaultConversationViews.tsx), [ConversationContent.tsx](packages/client/ui-conversation/src/client/skeleton/ConversationContent.tsx), [control-row-layout.ts](packages/client/ui-conversation/src/client/skeleton/control-row-layout.ts) |
| 对话流与子代理 | [packages/client/ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts](packages/client/ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts), [ChatView.tsx](packages/client/ui-chat/src/client/chat/ChatView.tsx), [ChatView.module.css](packages/client/ui-chat/src/client/chat/ChatView.module.css), [packages/client/ui-subagent/src/client/sidebar-chat/index.tsx](packages/client/ui-subagent/src/client/sidebar-chat/index.tsx) |
| 基础原语与主题 | [packages/client/ui-primitives/src/client/AnimatedRows.tsx](packages/client/ui-primitives/src/client/AnimatedRows.tsx), [useModalLayer.ts](packages/client/ui-primitives/src/client/useModalLayer.ts), [packages/client/ui-theme/src/styles/design-platform.css](packages/client/ui-theme/src/styles/design-platform.css), [gradient-shadow-text.css](packages/client/ui-theme/src/styles/gradient-shadow-text.css) |

## 上游同步说明

- 同步上游变更时优先使用 `git rebase`（开启 `rerere.enabled`），若上游已合入同类性能优化（如 selector 收窄、移动端降级或热路径缓存），直接舍弃对应 fork 补丁并更新本文件。
- 每次同步后至少运行受影响包的 `vitest`、`oxlint`、`pnpm run typecheck`、`pnpm run build:artifacts` 与 `pnpm run build:check`。
