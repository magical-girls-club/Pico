# WebUI inventory preservation map

The main design's UI01–UI40 inventory is retained. The source map below identifies the preserved UI surface; this is not a claim that every interaction or visual comparison has been browser-tested. A full desktop/mobile keyboard and visual pass remains an integration acceptance item.

| ID | Preserved surface | Source map |
| --- | --- | --- |
| UI01 | AuthGate, token login, logout | `src/web/AuthGate.tsx`, `src/web/session.ts` |
| UI02 | Welcome and create entry points | `src/web/App.tsx` |
| UI03 | Independent Threads and Projects sections | `src/web/App.tsx`, `src/web/sidebar-order.ts` |
| UI04 | Project expansion and paged Thread lists | `src/web/App.tsx`, `src/web/use-thread-lists.ts` |
| UI05 | Sidebar activity ordering | `src/web/sidebar-order.ts`, `src/web/project-threads.ts` |
| UI06 | Selection and stale-response ownership | `src/web/thread-session-coordinator.ts`, `src/web/use-thread-session.ts` |
| UI07 | Project/Thread creation forms | `src/web/App.tsx` |
| UI08 | Project assignment and workspace attachment | `src/web/App.tsx` |
| UI09 | Thread title and information | `src/web/App.tsx` |
| UI10 | Archive, restore, hide | `src/web/App.tsx` |
| UI11 | Runtime/Executor notices and status | `src/web/executor-status.ts`, `src/web/thread-notices.ts`, `src/web/App.tsx` |
| UI12 | Toolbar and Native Tools panel | `src/web/App.tsx`, `src/web/tools-panel-position.ts` |
| UI13 | Tool visibility controls | `src/web/App.tsx`, `src/web/thread-tool-requests.ts` |
| UI14 | Goal/Todo/Memory/Children panels | `src/web/App.tsx`, `src/web/modal-behavior.ts` |
| UI15 | Pause, Continue, Interrupt | `src/web/App.tsx`, `src/web/thread-controls.ts` |
| UI16 | Executor update/restart prompts | `src/web/App.tsx`, `src/web/executor-status.ts` |
| UI17 | Per-Thread Composer draft and key behavior | `src/web/App.tsx`, `src/web/composer-keys.ts` |
| UI18 | Message submission and retry identity | `src/web/App.tsx`, `src/web/message-retries.ts` |
| UI19 | Slash command menu | `src/web/App.tsx`, `src/web/composer-keys.ts` |
| UI20 | Model selection and More parameters | `src/web/model-selection.tsx`, `src/web/App.tsx` |
| UI21 | Timeline and earlier history | `src/web/conversation-timeline.ts`, `src/web/history-pages.ts` |
| UI22 | Assistant streaming draft | `src/web/assistant-drafts.ts`, `src/web/assistant-drafts-store.ts`, `src/web/model-draft-resume.ts` |
| UI23 | Model attempt selection and Retry | `src/web/model-execution-groups.ts`, `src/web/App.tsx` |
| UI24 | Reasoning summary and tool-call preview | `src/web/reasoning-summary.ts`, `src/web/assistant-drafts-store.ts` |
| UI25 | Tool Card | `src/web/tool-card.tsx`, `src/web/tool-card.css` |
| UI26 | Model input detail | `src/web/App.tsx`, `src/web/model-metrics.tsx` |
| UI27 | Compact, rewind, restore and branches | `src/web/App.tsx`, `src/web/history-branch.ts` |
| UI28 | Markdown and workspace file links | `src/web/markdown.tsx`, `src/web/markdown-autolink-repair.ts` |
| UI29 | Settings navigation | `src/web/settings-navigation.tsx`, `src/web/settings-navigation.css` |
| UI30 | Provider/model catalog settings | `src/web/provider-settings.tsx`, `src/web/model-selection.tsx` |
| UI31 | MCP settings | `src/web/mcp-settings.tsx`, `src/web/mcp-settings.css` |
| UI32 | Plugin settings and pages | `src/web/plugin-web-view.tsx`, `src/web/App.tsx` |
| UI33 | General/context settings | `src/web/App.tsx` |
| UI34 | Appearance and personal background | `src/web/appearance.tsx`, `src/web/background-image-view.tsx` |
| UI35 | Plugin theme fallback | `src/web/appearance.tsx`, `src/compat/plugin-theme.ts` |
| UI36 | Modal/popover and scroll behavior | `src/web/modal-behavior.ts`, `src/web/styles/regions/dialog-content.css` |
| UI37 | Mobile sidebar and Toolbar More | `src/web/styles/responsive.css`, `src/web/App.tsx` |
| UI38 | Developer and plugin UI diagnostics | `src/web/developer-settings.tsx`, `src/web/plugin-ui-diagnostics.ts` |
| UI39 | Usage, TPS, Provider diagnostics | `src/web/model-metrics.tsx`, `src/web/App.tsx`; Usage plugin source is owned by the plugin task |
| UI40 | Plugin UI host, bridge, tree and bounded actions | `src/web/plugin-web-view.tsx`, `src/web/plugin-ui-tree.tsx`, `src/compat/plugin-ui-protocol.ts`, `public/pico-plugin-ui-bridge.js` |


2026-11-03 actual browser checks covered Provider settings, Chat submission, slash command selection, Host startup and approval, completed shell output, model input details, dark theme, and 390×844 toolbar/More layout. Screenshots are under `validation/`. All 64 CSS files match their `data/archive/legacy-20261103T040538Z/reference/src/web` counterparts after trimming trailing blank lines; one original file had an extra empty line at EOF, which was removed without changing any rule. This remains sample-flow validation; OAuth/live QQ/Podman/Windows and the full viewport/input matrix have not been exercised.
