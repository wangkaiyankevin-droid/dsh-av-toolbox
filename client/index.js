window.__ModuleLoader__.load({
  id: "dsh-av-toolbox",
  factory(require) {
    const React = require("react");
    const {
      createElement: h,
      Fragment,
      useEffect,
      useLayoutEffect,
      useRef,
      useState,
      useSyncExternalStore,
    } = React;
    const primitives = require("@deepseek-ai/dsh-client-ui-primitives");
    const title = "音视频工具箱",
      entry = "av-toolbox-entry",
      manualKind = "av-toolbox-form",
      turnKind = "av-toolbox-turn";
    const toolNames = {
      download: "视频下载",
      extract_audio: "视频提取音频",
      livephoto: "视频转Live",
      transcribe: "音频转文字",
      tts: "本地配音",
      voice_create: "新建音色",
      voice_append: "追加训练",
      assets: "资产中心",
      settings: "工具箱设置",
    };
    let bootstrap, ui, model, modules;
    function metadata() {
      return (
        bootstrap ||
        (bootstrap = fetch("/av-toolbox/api/bootstrap", {
          signal: AbortSignal.timeout(10000),
        })
          .then(async (r) => {
            if (!r.ok) throw Error("工具箱服务暂时不可用。");
            const data = await r.json();
            if (!data.workspace) throw Error("未找到工具箱工作区。");
            return data;
          })
          .catch((e) => {
            bootstrap = null;
            throw e;
          }))
      );
    }
    const ownedPath = (info, path) =>
      Boolean(
        info &&
        path &&
        [info.workspace, ...(info.workspace_paths || [])].includes(path),
      );
    return {
      inject: [
        "slots",
        "layout",
        "uiWorkspace",
        "workspaces",
        "sessions",
        "uiConversation",
        "remote",
        "remote.commands",
      ],
      apply(ctx) {
        const { slots, layout, uiWorkspace, workspaces, sessions } = ctx;
        let disposed = false;
        let resolvingSession;
        const opening = new Map();
        const recentCommands = new Map();
        // DSH's blank-session summary otherwise hides command-only conversations.
        function syncActivity(info) {
          const list = sessions.list.getSnapshot();
          let byId;
          for (const id of list.ids) {
            const row = list.byId[id];
            if (!ownedPath(info, row?.cwd) || row.projectionValues?.sessionListMetadata?.blank === false) continue;
            const activity = row.projectionValues?.avToolActivity || recentCommands.get(id);
            if (!activity || !row.blank) continue;
            byId ??= { ...list.byId };
            byId[id] = { ...row, blank: false, title: row.title || title, displayTitle: row.title || title,
              updatedAt: Math.max(row.updatedAt || 0, activity.at || 0) };
          }
          if (byId) sessions.list.set({ ...list, byId });
        }
        ctx.effect(() => {
          let stop;
          metadata().then(info => {
            if (disposed) return;
            stop = sessions.list.subscribe(() => syncActivity(info));
            syncActivity(info);
          }).catch(() => {});
          return () => { stop?.(); recentCommands.clear(); };
        }, "av-toolbox: conversation activity");
        async function ensureWorkspace() {
          const info = await metadata();
          if (sessions.list.getSnapshot().phase !== "ready")
            await sessions.refresh();
          const current = uiWorkspace.selection.getSnapshot().sessionId,
            byId = sessions.list.getSnapshot().byId;
          if (current && ownedPath(info, byId[current]?.cwd)) {
            return current;
          }
          const all = workspaces.list.getSnapshot();
          const workspace =
            all.items.find((w) => ownedPath(info, w.path)) ||
            (await workspaces.create({ path: info.workspace }));
          const latest = workspaces.list.getSnapshot(),
            archive = new Set(latest.archivedSessionIds || []);
          const recent = workspace.sessionIds
            .filter((id) => !archive.has(id))
            .sort((a, b) => (byId[b]?.updatedAt || 0) - (byId[a]?.updatedAt || 0))[0];
          const id =
            recent ||
            (await uiWorkspace.connectWorkspace(workspace.workspaceId, {
              agentPreset: "standard",
            }));
          if (disposed) throw Error("工具箱已关闭。");
          return id;
        }
        async function loadUI() {
          if (!modules)
            modules = Promise.all([
              import("/av-toolbox/ui.js?v=1.4.2"),
              import("/av-toolbox/model.js?v=1.4.2"),
            ])
              .then(([views, logic]) => {
                model = logic;
                ui = views.createUI(React, primitives, {
                  isSelected: (sessionId) =>
                    uiWorkspace.selection.getSnapshot().sessionId === sessionId,
                  openTool,
                });
                return ui;
              })
              .catch((e) => {
                modules = null;
                throw e;
              });
          return modules;
        }
        async function openTool(sessionId, tool, assetId, params, sourceId) {
          if (opening.has(sessionId)) return opening.get(sessionId);
          const operation = (async () => {
            await loadUI();
            await model.flushSession(sessionId);
            if (disposed || uiWorkspace.selection.getSnapshot().sessionId !== sessionId)
              throw Error("请返回原对话后重试。");
            const options = { assetId, params, sourceId };
            const suffix = assetId || params || sourceId ? " " + JSON.stringify(options) : "";
            const reply = await ctx.remote.commands.execute(sessionId, "/av-tool " + tool + suffix, []);
            const result = reply.value?.result;
            if (!reply.ok || result?.kind !== "success" || !result.text?.startsWith("av-form:"))
              throw Error(result?.text || "暂时无法打开工具，请重试。");
            recentCommands.set(sessionId, { tool, at: Date.now() });
            syncActivity(await metadata());
            const store = model.sessionStore(sessionId);
            store.set({ overlay: "" });
            await store.refreshAfterWrite();
          })().finally(() => opening.delete(sessionId));
          opening.set(sessionId, operation);
          return operation;
        }
        function useOwned(sessionId) {
          const [info, setInfo] = useState(null),
            { byId } = useSyncExternalStore(
              sessions.list.subscribe,
              sessions.list.getSnapshot,
            );
          useEffect(() => {
            let active = true;
            metadata()
              .then((value) => {
                if (active) setInfo(value);
              })
              .catch(() => {});
            return () => {
              active = false;
            };
          }, []);
          return ownedPath(info, byId[sessionId]?.cwd);
        }
        function UI({ name, ...props }) {
          const [ready, setReady] = useState(() => Boolean(ui)),
            [error, setError] = useState("");
          useEffect(() => {
            let active = true;
            loadUI()
              .then(() => {
                if (active) setReady(true);
              })
              .catch((e) => {
                if (active) setError(e.message);
              });
            return () => {
              active = false;
            };
          }, []);
          if (error)
            return h(
              "p",
              { className: "av-root av-error", role: "alert" },
              error,
            );
          return ready ? h(ui[name], props) : null;
        }
        function OwnedUI({ sessionId, name, ...props }) {
          return useOwned(sessionId)
            ? h(UI, { name, sessionId, ...props })
            : null;
        }
        function Entry() {
          const [error, setError] = useState(""), [attempt, retry] = useState(0);
          useEffect(() => {
            let active = true;
            setError("");
            resolvingSession ??= ensureWorkspace().finally(() => { resolvingSession = null; });
            resolvingSession.then(id => {
              if (active && !disposed && layout.panelInfo.getSnapshot().activePanelId === entry)
                return uiWorkspace.openSession(id);
            }).catch(e => { if (active) setError(e.message); });
            return () => { active = false; };
          }, [attempt]);
          return error ? h("div", {className: "av-root av-entry"},
            h("p", {role: "alert"}, error),
            h("button", {type: "button", className: "av-button", onClick: () => retry(n => n + 1)},
              h("svg", {width:16, height:16, viewBox:"0 0 24 24", fill:"none", stroke:"currentColor", strokeWidth:1.7, "aria-hidden":true, "data-av-icon":"retry"},
                h("path",{d:"M20 10a8 8 0 1 0-1 7M20 4v6h-6"})),
              h("span", {className:"av-action-label"}, "重试"),
              h("svg", {width:12, height:12, viewBox:"0 0 24 24", fill:"none", stroke:"currentColor", strokeWidth:1.7, "aria-hidden":true, "data-av-icon":"chevron"},
                h("path",{d:"m9 5 7 7-7 7"})))) : null;
        }
        function ChatIcon({ size = 16 }) {
          return h("svg", { width:size, height:size, viewBox:"0 0 24 24", fill:"none",
            stroke:"currentColor", strokeWidth:1.7, strokeLinejoin:"round", "aria-hidden":true },
            h("path",{d:"M4 4h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H9l-5 4v-4H3V5a1 1 0 0 1 1-1z"}),
            h("path",{d:"m10 8 5 3-5 3z"}));
        }
        ctx.effect(() => {
          const css = document.createElement("link");
          css.rel = "stylesheet";
          css.href = "/av-toolbox/client.css?v=1.4.2";
          document.head.append(css);
          return () => {
            disposed = true;
            css.remove();
          };
        }, "av-toolbox: native component styles");
        ctx.effect(function* () {
          yield slots.inject("main", () =>
            slots.register({ name: "main", key: entry }, Entry),
          );
          yield slots.inject("sidebar.panellist", () =>
            slots.register(
              {
                name: "sidebar.panellist",
                id: entry,
                label: () => title,
                order: 9.2,
              },
              ChatIcon,
            ),
          );
          yield slots.inject("conversation.input.dock", () =>
            slots.register(
              {
                name: "conversation.input.dock",
                id: "av-toolbox-dock",
                order: 22,
                inject: (sessionId) => ({ sessionId }),
              },
              (props) => h(OwnedUI, { ...props, name: "Dock" }),
            ),
          );
          const command = {
            target: "chat",
            match(event) {
              if (event.type === "command/run" && event.data.name === "av-tool")
                return { id: event.data.commandId, role: "start" };
              if (event.type === "command/done")
                return { id: event.data.commandId, role: "update" };
              return null;
            },
            start: (_, { event }) => ({
              tool: String(event.data.args || "")
                .trim()
                .split(/\s+/)[0],
            }),
            update: ({ state }, { event }) => ({
              ...state,
              ...(event.data.kind === "success" &&
              event.data.text?.startsWith("av-form:")
                ? { flowId: event.data.text.slice(8) }
                : {}),
            }),
          };
          ctx.uiConversation.events.register({
            ...command,
            kind: "av-toolbox-request",
            buildViewNode({ key, id, start, state }) {
              if (!state.flowId) return null;
              const { seq, time } = start.event;
              return {
                key,
                id,
                kind: "user",
                target: "chat",
                anchorSeq: seq - 0.1,
                location: { kind: "session" },
                visibility: "visible",
                data: {
                  kind: "user",
                  messageId: id,
                  seq,
                  time,
                  source: { kind: "user" },
                  content: [
                    {
                      type: "text",
                      text: "打开" + (toolNames[state.tool] || title) + "。",
                    },
                  ],
                },
              };
            },
          });
          ctx.uiConversation.events.register({
            ...command,
            kind: manualKind,
            buildViewNode({ key, id, start, state }) {
              if (!state.flowId) return null;
              return {
                key,
                id,
                kind: manualKind,
                target: "chat",
                anchorSeq: start.event.seq,
                location: { kind: "session" },
                visibility: "visible",
                data: state,
              };
            },
          });
          yield slots.inject("conversation.chat.node", () =>
            slots.register(
              {
                name: "conversation.chat.node",
                key: manualKind,
                inject: (sessionId) => ({ sessionId }),
              },
              ({ sessionId, node }) =>
                h(OwnedUI, { name: "ChatTask", sessionId, tool: node.data.tool, flowId: node.data.flowId }),
            ),
          );
          yield slots.inject("conversation.chat.commandview", () =>
            slots.register(
              { name: "conversation.chat.commandview", key: "av-tool" },
              ({ node }) =>
                node.outcome?.kind === "error"
                  ? h(
                      "p",
                      { className: "av-root av-error", role: "alert" },
                      node.outcome.text,
                    )
                  : null,
            ),
          );
          ctx.uiConversation.events.register({
            kind: turnKind,
            match(event) {
              if (event.type === "turn/start")
                return { id: String(event.data.turn), role: "start" };
              if (
                (event.type === "tool/call" &&
                  event.data.name === "av_open_tool") ||
                (event.type === "tool/result" && event.surfaceOp === "append")
              )
                return { id: String(event.data.turn), role: "update" };
              return null;
            },
            start: (_, { event }) => ({
              turn: event.data.turn,
              calls: [],
              forms: [],
            }),
            update({ state }, { event }) {
              if (event.type === "tool/call")
                return { ...state, calls: [...state.calls, event.data.callId] };
              const message = event.data.message;
              if (
                message.isError ||
                !state.calls.includes(message.source?.callId)
              )
                return state;
              try {
                const form = JSON.parse(
                  message.content.find((block) => block.type === "text").text,
                );
                if (!form.flowId) return state;
                return {
                  ...state,
                  forms: [
                    ...state.forms.filter((f) => f.flowId !== form.flowId),
                    form,
                  ],
                };
              } catch {
                return state;
              }
            },
            buildLocationData({ state }, scope, previous) {
              if (scope !== "turn" || !state.forms?.length) return null;
              return previous?.value === state.forms
                ? previous
                : {
                    kind: "turn",
                    turn: state.turn,
                    key: turnKind,
                    value: state.forms,
                  };
            },
          });
          yield slots.inject("conversation.chat.turnTail", () =>
            slots.register(
              {
                name: "conversation.chat.turnTail",
                id: turnKind,
                order: 25,
                inject: (sessionId) => ({ sessionId }),
              },
              ({ sessionId, turn }) =>
                h(
                  Fragment,
                  null,
                  ...(turn.data.get(turnKind) || []).map((form) =>
                    h(OwnedUI, { name: "ChatTask", key: form.flowId, sessionId, tool: form.tool, flowId: form.flowId }),
                  ),
                ),
            ),
          );
        }, "av-toolbox: native workspace navigation and conversation flows");
      },
    };
  },
});
