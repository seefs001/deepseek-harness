# Fork Changelog

本文件记录当前 fork 相对上游 `@deepseek-ai/dsh-root` `0.2.3-alpha.3` 所做的全部本体改动、涉及文件清单、插件兼容性约束与上游同步注意事项。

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
- 未修改任何持久化格式、Wire 协议字段或现有测试文件。

## 涉及文件清单（24 个）

| 模块 | 文件 |
|---|---|
| 启动配置编辑 | [packages/boot/config-editor/src/index.ts](packages/boot/config-editor/src/index.ts) |
| 会话控制器 | [packages/api/session-controller/src/commands.ts](packages/api/session-controller/src/commands.ts) |
| 布局与抽屉 | [packages/client/ui-layout/src/client/AppFrame.tsx](packages/client/ui-layout/src/client/AppFrame.tsx), [AppFrame.module.css](packages/client/ui-layout/src/client/AppFrame.module.css), [service.ts](packages/client/ui-layout/src/client/service.ts), [index.ts](packages/client/ui-layout/src/client/index.ts) |
| 侧边栏 | [packages/client/ui-sidebar/src/client/SidebarRoot.tsx](packages/client/ui-sidebar/src/client/SidebarRoot.tsx) |
| 工作区列表 | [packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx](packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx), [WorkspaceBrowser.module.css](packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.module.css), [Rows.tsx](packages/client/ui-workspace/src/client/rows/Rows.tsx), [Rows.module.css](packages/client/ui-workspace/src/client/rows/Rows.module.css), [tree.ts](packages/client/ui-workspace/src/client/tree.ts) |
| 对话骨架 | [packages/client/ui-conversation/src/client/skeleton/ConversationMainPanel.tsx](packages/client/ui-conversation/src/client/skeleton/ConversationMainPanel.tsx), [ConversationHeader.tsx](packages/client/ui-conversation/src/client/skeleton/ConversationHeader.tsx), [DefaultConversationViews.tsx](packages/client/ui-conversation/src/client/skeleton/DefaultConversationViews.tsx), [ConversationContent.tsx](packages/client/ui-conversation/src/client/skeleton/ConversationContent.tsx), [control-row-layout.ts](packages/client/ui-conversation/src/client/skeleton/control-row-layout.ts) |
| 对话流与子代理 | [packages/client/ui-chat/src/client/chat/ChatView.tsx](packages/client/ui-chat/src/client/chat/ChatView.tsx), [ChatView.module.css](packages/client/ui-chat/src/client/chat/ChatView.module.css), [packages/client/ui-subagent/src/client/sidebar-chat/index.tsx](packages/client/ui-subagent/src/client/sidebar-chat/index.tsx) |
| 基础原语与主题 | [packages/client/ui-primitives/src/client/AnimatedRows.tsx](packages/client/ui-primitives/src/client/AnimatedRows.tsx), [useModalLayer.ts](packages/client/ui-primitives/src/client/useModalLayer.ts), [packages/client/ui-theme/src/styles/design-platform.css](packages/client/ui-theme/src/styles/design-platform.css), [gradient-shadow-text.css](packages/client/ui-theme/src/styles/gradient-shadow-text.css) |

## 上游同步说明

- 同步上游变更时优先使用 `git rebase`（开启 `rerere.enabled`），若上游已合入同类性能优化（如 selector 收窄或移动端降级），直接舍弃对应 fork 补丁并更新本文件。
- 每次同步后至少运行受影响包的 `vitest`、`oxlint`、`tsc -b tsconfig.client.json` 与 `tsc --noEmit -p packages/api/session-controller/tsconfig.host.json`。
