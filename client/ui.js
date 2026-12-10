import {
  TOOLS,
  TOOL_MAP,
  TOOLBOX,
  ttsLanguages,
  ACTIVE,
  STATUS,
  KIND,
  request,
  sessionStore,
  draftStore,
  defaults,
  validateFlow,
  filterAssets,
  filterError,
  freshFilters,
  formatSize,
  formatDate,
  submittedFields,
  formatDuration,
  assetFormat,
  progressText,
  fileUrl,
  flushSession,
  needsFlush,
} from "./model.js?v=1.4.7";

export { flushSession, needsFlush };
export function createUI(React, primitives, services) {
  const {
    createElement: h,
    Fragment,
    useState,
    useEffect,
    useLayoutEffect,
    useRef,
    useId,
    useSyncExternalStore,
  } = React;
  const paths = {
    video: "M3 6h13v12H3zM16 10l5-3v10l-5-3z",
    export: "M14 4h6v6M20 4l-9 9M10 5H4v15h15v-6",
    pin: "m15 3 6 6-3 1-4 4v3l-2 2-7-7 2-2h3l4-4zM9 15l-6 6",
    filter: "M3 5h18l-7 8v6l-4 2v-8z",
    info: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 11v6M12 7h.01",
    photos: "M4 4h16v16H4zM4 16l5-5 5 5 3-3 3 3M16 8h.01",
    upload: "M12 16V3m-5 5 5-5 5 5M4 16v5h16v-5",
    download: "M12 3v12m-4-4 4 4 4-4M4 17v4h16v-4",
    audio:
      "M9 18V5l11-2v13M9 7l11-2M9 18a3 3 0 1 1-3-3 3 3 0 0 1 3 3m11-2a3 3 0 1 1-3-3 3 3 0 0 1 3 3",
    voice: "M3 10v4M7 6v12M12 3v18M17 7v10M21 10v4",
    transcribe: "M4 4h16v16H4zM8 9h8M8 13h8M8 17h5",
    live: "M12 3a9 9 0 1 1-9 9M12 7a5 5 0 1 1-5 5M12 10a2 2 0 1 1-2 2M4 5h.01M7 3.5h.01M3 8h.01",
    folder: "M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10H3z",
    close: "M6 6l12 12M18 6 6 18",
    more: "M5 12h.01M12 12h.01M19 12h.01",
    chevron: "m9 5 7 7-7 7",
    check: "M5 12l4 4L19 6",
    plus: "M12 4v16M4 12h16",
    repeat: "M20 7v5h-5M20 12a8 8 0 1 0-2.3 5.7",
    edit: "m5 16 11-11 3 3-11 11-5 2z",
    trash: "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15",
    save: "M4 3h13l4 4v14H3V3zM8 3v6h8V3M7 21v-8h10v8",
    play: "m8 4 12 8-12 8z",
    pause: "M8 5v14M16 5v14",
    volume: "M3 9h4l5-4v14l-5-4H3zM16 9a5 5 0 0 1 0 6M19 6a9 9 0 0 1 0 12",
    muted: "M3 9h4l5-4v14l-5-4H3zM16 9l6 6m0-6-6 6",
    settings:
      "M9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  };
  function Icon({ name, size = 18 }) {
    return h(
      "svg",
      {
        "data-av-icon": name,
        width: size,
        height: size,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.65,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": true,
      },
      h("path", { d: paths[name] || paths.folder }),
    );
  }
  function fileIcon(asset) {
    return {audio: "audio", livephoto: "live", text: "transcribe", video: "video"}[asset.kind] || "folder";
  }
  function ActionContent({ icon, children, arrow = true }) {
    return h(Fragment, null,
      h(Icon, { name: icon, size: 16 }),
      h("span", { className: "av-action-label" }, children),
      arrow && h(Icon, { name: "chevron", size: 12 }),
    );
  }
  const Button = React.forwardRef(function Button(
    {
      children,
      primary = false,
      quiet = false,
      danger = false,
      arrow = true,
      icon,
      ...props
    },
    ref,
  ) {
    return h(
      "button",
      {
        type: "button",
        ...props,
        ref,
        className: [
          "av-button",
          primary ? "av-primary" : "",
          quiet ? "av-quiet" : "",
          danger ? "av-danger" : "",
          props.className || "",
        ].join(" "),
      },
      h(ActionContent, { icon, arrow }, children),
    );
  });
  function ErrorMessage({ message }) {
    return message
      ? h("p", { className: "av-error", role: "alert" }, message)
      : null;
  }
  function Empty({ title, children }) {
    return h(
      "div",
      { className: "av-empty" },
      h(Icon, { name: "folder", size: 28 }),
      h("p", null, title),
      children,
    );
  }
  function Field({ label, children, hint, action, hideLabel = false }) {
    const id = useId();
    const control = React.cloneElement(children, {
      id,
      "aria-describedby": hint ? id + "-hint" : undefined,
    });
    return h(
      "div",
      { className: "av-field" },
      h("label", { htmlFor: id, className: hideLabel ? "av-sr-only" : undefined }, label),
      hint && h("small", { id: id + "-hint", className: "av-muted" }, hint),
      action ? h("div", { className: "av-field-action" }, control, action) : control,
    );
  }
  function Select({ label, value, onChange, options, action, hideLabel, ...props }) {
    return h(
      Field,
      { label, action, hideLabel },
      h(
        "select",
        {
          value: value ?? "",
          onChange: (e) => onChange(e.target.value),
          ...props,
        },
        options.map(([value, text]) =>
          h("option", { key: value, value }, text),
        ),
      ),
    );
  }
  function Modal({
    title,
    children,
    onClose,
    wide = false,
    compact = false,
    initialFocusRef,
    closeOnOutside = true,
  }) {
    const ref = useRef(null),
      id = useId(),
      closeRef = useRef(onClose);
    closeRef.current = onClose;
    useLayoutEffect(() => {
      const dialog = ref.current;
      const closed = () => {
        dialog.returnValue = "";
        closeRef.current();
      };
      dialog.addEventListener("close", closed);
      initialFocusRef?.current?.setAttribute("autofocus", "");
      dialog.showModal();
      return () => {
        dialog.removeEventListener("close", closed);
        if (dialog.open) dialog.close();
      };
    }, [initialFocusRef]);
    const outside = (e) => {
      const r = ref.current.getBoundingClientRect();
      return (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      );
    };
    const down = useRef(false);
    return h(
      "dialog",
      {
        ref,
        className: "av-root av-modal" + (wide ? " av-modal-wide" : "") + (compact ? " av-modal-compact" : ""),
        "aria-labelledby": id,
        closedby: closeOnOutside ? "any" : "closerequest",
        onPointerDown: (e) => {
          if (!("closedBy" in HTMLDialogElement.prototype) && closeOnOutside)
            down.current = outside(e);
        },
        onPointerUp: (e) => {
          if (
            !("closedBy" in HTMLDialogElement.prototype) &&
            closeOnOutside &&
            down.current &&
            outside(e)
          )
            ref.current.close();
          down.current = false;
        },
      },
      h(
        "header",
        { className: "av-modal-heading" },
        h("h1", { id }, title),
        h(Button, {
          quiet: true,
          icon: "close",
          "aria-label": "关闭" + title,
          onClick: () => ref.current.close(),
        }, "关闭"),
      ),
      children,
    );
  }
  function useData(session) {
    const store = sessionStore(session);
    const data = useSyncExternalStore(store.subscribe, store.snapshot);
    useEffect(() => store.retain(), [store]);
    return [data, store];
  }
  function openNarration(sessionId, params) {
    return services.openTool(sessionId, "tts", undefined, params);
  }
  function ConnectionRoutes({ routes, preferences, onChange, disabled }) {
    const connections = { direct: "直连", proxy: "代理" },
      methods = {
        douyin_player: "抖音官方播放器",
        yt_dlp: "标准下载",
        public_page: "从网页提取",
        direct_media: "媒体直链下载",
      };
    return h(
      "div",
      { className: "av-table-wrap av-route-table" },
      h(
        "table",
        { className: "av-table" },
        h("caption", { className: "av-sr-only" }, "网站自动连接顺序"),
        h(
          "thead",
          null,
          h(
            "tr",
            null,
            ...["网站", "连接尝试顺序", "下载方法"].map((label) =>
              h("th", { key: label, scope: "col" }, label),
            ),
          ),
        ),
        h(
          "tbody",
          null,
          routes.map((route, index) =>
            h(
              "tr",
              { key: route.domain || index },
              h("th", { scope: "row" }, route.domain),
              h(
                "td",
                null,
                h(Select, {
                  label:route.domain + " 的连接尝试顺序", hideLabel:true, disabled,
                  value:preferences[route.domain] || "auto",
                  onChange:value=>onChange(route.domain, value),
                  options:[
                    ["auto", "自动（" + (route.automatic_connection_order || route.connection_order).map(mode=>connections[mode]).join(" → ") + "）"],
                    ["direct", "直连 → 代理"],
                    ["proxy", "代理 → 直连"],
                  ],
                }),
              ),
              h(
                "td",
                null,
                methods[route.preferred_method] ||
                  route.preferred_method ||
                  methods.yt_dlp,
              ),
            ),
          ),
        ),
      ),
    );
  }
  function ExportMenu({ asset, onAction, disabled }) {
    const targets = (asset.targets || []).filter(t => TOOL_MAP[t.tool] && t.tool !== asset.tool);
    return h(ToolMenu, { label: "导出至", icon: "export", accessibleName: `将 ${asset.name} 导出至其他工具`,
      targets, disabled, onAction: tool => onAction(tool, asset) });
  }
  function ToolMenu({ label, icon, accessibleName = label, targets, onAction, disabled = false }) {
    const id = useId(),
      trigger = useRef(null),
      popover = useRef(null),
      group = useRef(null),
      enter = useRef(false),
      hoverTimer = useRef(),
      leaveTimer = useRef();
    const [expanded, setExpanded] = useState(false),
      [fallback, setFallback] = useState(false);
    useLayoutEffect(() => {
      const menu = popover.current,
        button = trigger.current,
        g = group.current;
      if (!menu) return;
      const native = "popover" in HTMLElement.prototype;
      setFallback(!native);
      if (!native) menu.hidden = true;
      const nativeFocus = "focusGroup" in HTMLElement.prototype;
      if (!nativeFocus) {
        g.setAttribute("role", "menu");
        g.querySelectorAll("button").forEach((item) =>
          item.setAttribute("role", "menuitem"),
        );
      }
      const items = () =>
        [...g.querySelectorAll("button")].filter(
          (item) =>
            !item.disabled && item.getAttribute("aria-disabled") !== "true",
        );
      const position = () => {
        if (CSS.supports("position-area: block-end") && native) return;
        const a = button.getBoundingClientRect(),
          r = menu.getBoundingClientRect();
        menu.style.setProperty(
          "--av-menu-left",
          Math.max(8, Math.min(a.left, innerWidth - r.width - 8)) + "px",
        );
        menu.style.setProperty(
          "--av-menu-top",
          (a.bottom + r.height + 8 <= innerHeight
            ? a.bottom + 4
            : Math.max(8, a.top - r.height - 4)) + "px",
        );
      };
      const toggled = (e) => {
        const open = native ? menu.matches(":popover-open") : !menu.hidden;
        setExpanded(open);
        button.setAttribute("aria-expanded", String(open));
        if (open) {
          position();
          if (enter.current) {
            items()[0]?.focus();
            enter.current = false;
          }
        }
      };
      const close = () => {
        if (native) {
          if (menu.matches(":popover-open")) menu.hidePopover();
        } else {
          menu.hidden = true;
          toggled();
        }
      };
      const outside = (e) => {
        if (!menu.contains(e.target) && !button.contains(e.target)) close();
      };
      const key = (e) => {
        clearTimeout(leaveTimer.current);
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          button.focus();
          close();
          return;
        }
        if (e.key === "Tab") {
          button.focus();
          close();
          return;
        }
        if (
          (!nativeFocus && ["ArrowDown", "ArrowUp"].includes(e.key)) ||
          ["Home", "End"].includes(e.key)
        ) {
          const all = items();
          if (!all.length) return;
          const at = all.indexOf(document.activeElement),
            next =
              e.key === "Home"
                ? 0
                : e.key === "End"
                  ? all.length - 1
                  : (at + (e.key === "ArrowUp" ? -1 : 1) + all.length) %
                    all.length;
          e.preventDefault();
          e.stopPropagation();
          all[next].focus();
        }
      };
      const command = (e) => {
        if (e.command === "toggle-popover" && enter.current && !native)
          enter.current = true;
      };
      if (
        native &&
        !(
          typeof ToggleEvent !== "undefined" &&
          "source" in ToggleEvent.prototype
        )
      ) {
        button.style.anchorName = "--av-" + id.replace(/[^a-z0-9]/gi, "");
        menu.style.positionAnchor = button.style.anchorName;
      }
      menu.addEventListener("toggle", toggled);
      menu.addEventListener("keydown", key);
      button.addEventListener("command", command);
      document.addEventListener("pointerdown", outside);
      document.addEventListener("focusin", outside);
      return () => {
        clearTimeout(hoverTimer.current);
        clearTimeout(leaveTimer.current);
        menu.removeEventListener("toggle", toggled);
        menu.removeEventListener("keydown", key);
        button.removeEventListener("command", command);
        document.removeEventListener("pointerdown", outside);
        document.removeEventListener("focusin", outside);
      };
    }, [id, targets.map((t) => t.tool + ":" + t.enabled).join(",")]);
    if (!targets.length) return null;
    const native =
      typeof HTMLElement !== "undefined" && "popover" in HTMLElement.prototype;
    const invokers =
      typeof HTMLButtonElement !== "undefined" &&
      "commandForElement" in HTMLButtonElement.prototype;
    const show = () => {
      const p = popover.current;
      if (!p || disabled) return;
      clearTimeout(leaveTimer.current);
      if (native) {
        if (!p.matches(":popover-open"))
          p.showPopover({ source: trigger.current });
      } else {
        p.hidden = false;
        p.dispatchEvent(new Event("toggle"));
      }
    };
    const hide = () => {
      const p = popover.current;
      if (!p) return;
      if (native) {
        if (p.matches(":popover-open")) p.hidePopover();
      } else {
        p.hidden = true;
        p.dispatchEvent(new Event("toggle"));
      }
    };
    const hover = (event) => {
      clearTimeout(leaveTimer.current);
      if (event.pointerType !== "touch" && matchMedia("(any-hover: hover)").matches) {
        clearTimeout(hoverTimer.current);
        hoverTimer.current = setTimeout(show, 130);
      }
    };
    const leave = (event) => {
      if (event.pointerType === "touch") return;
      clearTimeout(hoverTimer.current);
      clearTimeout(leaveTimer.current);
      // Crossing the gap into either control cancels this timer on pointerenter.
      leaveTimer.current = setTimeout(hide, 80);
    };
    const invokeProps = invokers
      ? { commandfor: id, command: "toggle-popover" }
      : native
        ? { popovertarget: id }
        : {};
    return h(
      "span",
      { className: "av-export-wrap" },
      h(
        Button,
        {
          quiet: true,
          className: "av-export-trigger",
          icon,
          disabled,
          "aria-haspopup": "menu",
          "aria-expanded": expanded,
          "aria-label": accessibleName,
          ...invokeProps,
          // Native button refs are provided directly below through the host React ref prop.
          ref: trigger,
          id: id + "-trigger",
          onPointerEnter: hover,
          onPointerLeave: leave,
          onKeyDown: (e) => {
            clearTimeout(leaveTimer.current);
            if (e.key === "ArrowDown") {
              e.preventDefault();
              if (native && popover.current.matches(":popover-open"))
                group.current.querySelector("button:not([disabled])")?.focus();
              else {
                enter.current = true;
                if (native) trigger.current.click();
                else show();
              }
            } else if (e.key === "Enter" || e.key === " ") enter.current = true;
          },
          onClick: (e) => {
            clearTimeout(hoverTimer.current);
            if (e.detail === 0) enter.current = true;
            if (!native) {
              if (expanded) hide();
              else show();
            }
          },
        },
        label,
      ),
      h(
        "div",
        {
          id,
          ref: popover,
          popover: "auto",
          className:
            "av-root av-export-menu" + (fallback ? " av-menu-fallback" : ""),
          onPointerEnter: () => clearTimeout(leaveTimer.current),
          onPointerLeave: leave,
        },
        h(
          "div",
          {
            ref: group,
            focusgroup: "menu nomemory",
            "aria-labelledby": id + "-trigger",
          },
          targets.map((target) =>
            h(
              "button",
              {
                key: target.tool,
                type: "button",
                disabled: !target.enabled,
                "aria-describedby":
                  !target.enabled && target.reason
                    ? id + "-" + target.tool
                    : undefined,
                onPointerMove: (e) => {
                  if (
                    target.enabled &&
                    e.pointerType === "mouse" &&
                    document.activeElement !== e.currentTarget
                  )
                    e.currentTarget.focus();
                },
                onClick: () => {
                  trigger.current.focus();
                  hide();
                  onAction(target.tool);
                },
              },
              h(
                ActionContent,
                { icon: TOOL_MAP[target.tool].icon },
                TOOL_MAP[target.tool].name,
                !target.enabled &&
                  target.reason &&
                  h("small", { id: id + "-" + target.tool }, target.reason),
              ),
            ),
          ),
        ),
      ),
    );
  }
  function FilePicker({
    inputs,
    onUpload,
    onRemove,
    disabled,
    accept,
    live = false,
  }) {
    const id = useId(),
      input = useRef(null);
    return h(
      "div",
      { className: "av-files" },
      h(
        "label",
        {
          htmlFor: id,
          className: "av-upload" + (disabled ? " av-disabled" : ""),
          onDragOver: (e) => e.preventDefault(),
          onDrop: (e) => {
            e.preventDefault();
            if (!disabled) onUpload([...e.dataTransfer.files]);
          },
        },
        h(ActionContent, { icon: "upload" }, "选择文件或拖到这里"),
        h("input", {
          id,
          ref: input,
          type: "file",
          multiple: true,
          accept,
          disabled,
          onChange: (e) => {
            onUpload([...e.target.files]);
            e.target.value = "";
          },
        }),
      ),
      live &&
        h(
          "p",
          { className: "av-muted" },
          "每个视频不超过 10 秒，可一次选择多个。",
        ),
      inputs.length > 0 &&
        h(
          "ul",
          { className: "av-file-list" },
          inputs.map((file) =>
            h(
              "li",
              { key: file.id },
              h(Icon, {
                name: file.kind === "audio" ? "audio" : "play",
                size: 16,
              }),
              h("span", { className: "av-filename" }, file.name),
              h(
                "small",
                {
                  className:
                    live && (file.duration == null || file.duration > 10)
                      ? "av-error"
                      : "av-muted",
                },
                file.duration == null
                  ? live
                    ? "时长未知"
                    : formatSize(file.size)
                  : formatDuration(file.duration),
              ),
              h(Button, {
                quiet: true,
                icon: "close",
                disabled,
                "aria-label": `移除 ${file.name}`,
                onClick: () => onRemove(file.id),
              }, "移除"),
            ),
          ),
        ),
    );
  }
  function NarrationProgress({ flow, busy, cancel }) {
    const progress = flow.progress || {};
    const deadline = progress.phase === "synthesizing" && progress.eta_seconds > 0
      ? Date.parse(flow.updated_at) + progress.eta_seconds * 1000 : 0;
    const [, tick] = useState(0);
    useEffect(() => {
      if (!deadline || deadline <= Date.now()) return;
      const timer = setInterval(() => {
        tick(n => n + 1);
        if (Date.now() >= deadline) clearInterval(timer);
      }, 1000);
      return () => clearInterval(timer);
    }, [deadline]);
    const seconds = Math.ceil((deadline - Date.now()) / 1000);
    const measured = seconds > 0 && Number.isFinite(progress.percent);
    const message = flow.message || (flow.status === "queued" ? "等待执行" : "正在生成配音");
    return h("div", {className:"av-progress-area"},
      h("div", {className:"av-row av-between"},
        h("p", {className:"av-synthesis-status", role:"status"},
          !measured && h("span", {className:"av-generating", "aria-hidden":true}),
          message),
        h(Button, {quiet:true, icon:"close", disabled:busy, onClick:cancel}, "取消")),
      measured && h(Fragment, null,
        h("progress", {max:100, value:progress.percent, "aria-label":"已完成的配音文字"}),
        h("p", {className:"av-muted av-numeric"},
          `已完成 ${Math.floor(progress.percent)}% · 预计剩余 ${formatDuration(seconds)}`)));
  }

  function AudioPlayer({ sessionId, asset }) {
    const audioRef = useRef(null);
    const [position, setPosition] = useState(0);
    const [mediaDuration, setMediaDuration] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [muted, setMuted] = useState(false);
    const [volume, setVolume] = useState(1);
    const [error, setError] = useState("");
    const duration = Number.isFinite(asset.duration) && asset.duration > 0 ? asset.duration : mediaDuration;
    const time = Math.min(position, duration);
    const endLabel = duration ? formatDuration(Math.floor(duration)) : "–:––";
    const timeLabel = formatDuration(Math.floor(time));
    async function togglePlayback() {
      const audio = audioRef.current;
      if (!audio.paused) return audio.pause();
      try {
        setError("");
        if (audio.ended) audio.currentTime = 0;
        await audio.play();
      } catch (e) {
        if (e.name !== "AbortError") setError("无法播放这份音频，请重新打开文件再试。");
      }
    }
    function seek(e) {
      const audio = audioRef.current;
      const seconds = Number(e.currentTarget.value);
      audio.currentTime = seconds;
      setPosition(seconds);
    }
    return h("div", {className:"av-audio-player", role:"group", "aria-label":`试听 ${asset.name}`},
      h("audio", {ref:audioRef, hidden:true, preload:"metadata", src:fileUrl(sessionId, asset.id),
        onLoadedMetadata:e=>{
          const length=e.currentTarget.duration;
          if (Number.isFinite(length) && length > 0) setMediaDuration(length);
        },
        onTimeUpdate:e=>setPosition(e.currentTarget.currentTime),
        onPlay:()=>setPlaying(true), onPause:()=>setPlaying(false),
        onEnded:()=>{setPlaying(false); setPosition(duration);},
        onVolumeChange:e=>{setMuted(e.currentTarget.muted); setVolume(e.currentTarget.volume);},
        onError:()=>setError("无法读取音频，请检查文件后重试。")}),
      h("div", {className:"av-audio-controls"},
        h(Button, {quiet:true, icon:playing ? "pause" : "play", onClick:togglePlayback}, playing ? "暂停" : "播放"),
        h("span", {className:"av-audio-clock", style:{"--av-clock-width":endLabel.length+"ch"}},
          h("span", null, timeLabel), " / ", h("span", null, endLabel)),
        h("input", {className:"av-audio-seek", type:"range", min:0, max:duration || 1,
          step:"any", value:time, disabled:!duration, "aria-label":"播放进度",
          "aria-valuetext":timeLabel+" / "+endLabel,
          style:{"--av-played":(duration ? time / duration * 100 : 0)+"%"}, onChange:seek,
          onKeyDown:e=>{
            const step = {ArrowRight:1, ArrowUp:1, ArrowLeft:-1, ArrowDown:-1}[e.key];
            if (!step) return;
            e.preventDefault();
            const next=Math.min(duration,Math.max(0,time+step));
            audioRef.current.currentTime=next; setPosition(next);
          }}),
        h("div", {className:"av-audio-volume"},
          h(Button, {quiet:true, icon:muted || volume === 0 ? "muted" : "volume",
            "aria-pressed":muted, onClick:()=>{audioRef.current.muted=!muted;}}, "静音"),
          h("label", {className:"av-volume-slider"}, "音量",
            h("input", {type:"range", min:0, max:1, step:.01, value:muted ? 0 : volume,
              onChange:e=>{const a=audioRef.current; a.muted=false; a.volume=Number(e.target.value);}})))),
      h(ErrorMessage, {message:error}));
  }

  function SubmittedFile({ sessionId, flowId, file }) {
    const [unavailable, setUnavailable] = useState(false);
    const media = { controls: true, preload: "none", "aria-label": file.name, onError: () => setUnavailable(true) };
    const src = fileUrl(sessionId, file.id, undefined, flowId);
    return h(
      "li",
      null,
      h("div", { className: "av-input-filename" }, file.name,
        file.size != null && h("small", { className: "av-muted" }, formatSize(file.size))),
      unavailable
        ? h("small", { className: "av-muted" }, "原文件已不可用")
        : file.kind === "audio" ? h("audio", { ...media, src })
        : file.kind === "video" || file.kind === "livephoto"
          ? h("video", { ...media, preload: "metadata", playsInline: true,
              poster: file.kind === "livephoto" ? src : undefined,
              src: file.kind === "livephoto" ? fileUrl(sessionId, file.id, "video", flowId) : src })
          : null,
    );
  }
  function SubmittedInput({ sessionId, flow, voices }) {
    const fields = submittedFields(flow, voices);
    return h(
      "section", { className: "av-submitted-input", "aria-label": "本次输入" },
      h("h3", null, "本次输入"),
      fields.length > 0 && h("dl", null, fields.map(([label, value]) =>
        h("div", { key: label }, h("dt", null, label), h("dd", null, value)))),
      flow.inputs?.length > 0 && h("ul", { "aria-label": "输入文件" }, flow.inputs.map(file =>
        h(SubmittedFile, { key: file.id, sessionId, flowId: flow.id, file }))),
      !fields.length && !flow.inputs?.length && h("p", { className: "av-muted" }, "这项历史任务没有保存输入记录。"),
    );
  }
  function ChatTask({ sessionId, flowId, tool }) {
    const [data, store] = useData(sessionId);
    useEffect(() => { store.refreshAfterWrite().catch(() => {}); }, [store, flowId]);
    if (tool === "assets" || tool === "settings")
      return h("div", {className:"av-root"}, h(tool === "settings" ? SettingsButton : Button, {
        ...(tool === "settings" ? {sessionId} : {icon:"folder"}),
        onClick: () => store.set({overlay: tool}),
      }, tool === "assets" ? "打开资产中心" : "打开工具箱设置"));
    const flow = data.flows.find(f => f.id === flowId);
    if (!flow) return data.error ? h(ErrorMessage, {message:data.error}) : null;
    return h(FlowBody, { key: flow.id, sessionId, flow, data, store, active: data.current_flow_id === flow.id });
  }
  function FlowBody({ sessionId, flow, data, store, active }) {
    const draft = draftStore(sessionId, flow, data.settings),
      state = useSyncExternalStore(draft.subscribe, draft.snapshot);
    const [busy, setBusy] = useState(false),
      [uploading, setUploading] = useState(false),
      [error, setError] = useState(""),
      [modal, setModal] = useState("");
    useEffect(() => {
      draft.adopt(flow);
    }, [flow.updated_at]);
    const p = state.params,
      files = state.inputs,
      tool = flow.tool,
      actual =
        tool === "tts" && p.voice_action && p.voice_action !== "choose"
          ? p.voice_action
          : tool;
    const definition = TOOL_MAP[actual] || TOOL_MAP[tool],
      running = ACTIVE.has(flow.status),
      formStatus = ["draft", "failed", "interrupted", "cancelled"].includes(
        flow.status,
      );
    const editable = active && formStatus,
      locked = busy || uploading || !editable;
    useEffect(() => {
      if (modal && !editable) setModal("");
    }, [editable, modal]);
    const inspection = useRef(null);
    const [identifying, setIdentifying] = useState(false);
    useEffect(() => () => inspection.current?.abort(), [editable, sessionId, flow.id]);
    const resource = tool === "download" && flow.recognition?.id &&
      flow.recognition.id === p.recognition_id && flow.recognition.url === p.url ? flow.recognition : null;
    const selected = resource?.specs.find(spec => spec.id === p.spec_id && spec.format === p.format);
    const chooseSpec = spec => draft.edit({params:{...draft.snapshot().params, spec_id:spec.id, format:spec.format}});
    const edit = (key, value) => {
      const change = {[key]:value};
      if (tool === "download" && key === "url") {
        inspection.current?.abort();
        Object.assign(change, {recognition_id:"", spec_id:""});
      }
      draft.edit({ params: { ...draft.snapshot().params, ...change } });
      setError("");
    };
    async function identify(e) {
      e.preventDefault();
      if (locked || inspection.current || !p.url?.trim()) return;
      const ctl = new AbortController();
      inspection.current = ctl;
      setIdentifying(true);
      if (p.recognition_id) draft.edit({params:{...p, recognition_id:"", spec_id:""}});
      setError("");
      try {
        await draft.flush();
        ctl.signal.throwIfAborted();
        const {flow:recognized} = await request("identify", sessionId, {id:flow.id, url:p.url}, {signal:ctl.signal});
        ctl.signal.throwIfAborted();
        draft.adopt(recognized);
        store.mergeFlow(recognized);
        await store.refreshAfterWrite();
      } catch (e) {
        if (!ctl.signal.aborted) setError(e.message);
      } finally {
        if (inspection.current === ctl) { inspection.current = null; setIdentifying(false); }
      }
    }
    async function upload(newFiles) {
      if (!newFiles.length || locked) return;
      setUploading(true);
      setError("");
      try {
        for (const file of newFiles) {
          const result = await request("upload", sessionId, undefined, {
            raw: file,
            query: { name: file.name },
          });
          draft.edit({ inputs: [...draft.snapshot().inputs, result.file] });
        }
        await draft.flush();
      } catch (e) {
        setError(e.message);
      } finally {
        setUploading(false);
      }
    }
    async function start(e) {
      e.preventDefault();
      if (locked || identifying || (tool === "download" && !selected)) return;
      const issue = validateFlow(tool, p, files);
      if (issue) {
        setError(issue);
        return;
      }
      setBusy(true);
      setError("");
      try {
        await draft.flush();
        const result = await request("start", sessionId, {
          id: flow.id,
          params: p,
          inputs: files.map((f) => f.id),
        });
        if (result.flow) store.mergeFlow(result.flow);
        await store.refresh();
      } catch (e) {
        setError(e.message);
      } finally {
        setBusy(false);
      }
    }
    async function cancel() {
      setBusy(true);
      try {
        await request("cancel", sessionId, { id: flow.id });
        await store.refresh();
      } catch (e) {
        setError(e.message);
      } finally {
        setBusy(false);
      }
    }
    async function pinText(text) {
      if (locked) return;
      setBusy(true);
      setError("");
      try {
        const result = await request("pin-text", sessionId, { text });
        store.set({ pinned_text: result.pinned_text });
      } catch (e) {
        setError(e.message);
      } finally {
        setBusy(false);
      }
    }
    const trainedVoice = data.voices?.find((v) => v.id === flow.result_voice_id);
    async function newNarration() {
      setBusy(true);
      setError("");
      try {
        if (training) {
          await openNarration(sessionId, trainedVoice ? {voice_id:trainedVoice.id} : undefined);
        } else {
          await services.openTool(sessionId, "tts", undefined, undefined, flow.id);
        }
      } catch (e) {
        setError(e.message);
      } finally {
        setBusy(false);
      }
    }
    const voices = data.voices || [],
      voiceOptions = [
        ["", voices.find(v => v.builtin) ? "默认 · " + voices.find(v => v.builtin).name : "默认音色"],
        ...voices.map((v) => [v.id, v.name + (v.builtin ? " · 系统音色" : "")]),
      ];
    const results = data.assets.filter((a) => flow.assetIds?.includes(a.id));
    const choice = tool === "tts" && p.voice_action === "choose";
    const training = actual.startsWith("voice_");
    return h(
      "article",
      {
        className: "av-root av-card",
        "data-av-flow": flow.id,
        "data-current-task": active,
        "data-tool": tool,
        "data-status": flow.status,
      },
      h(
        "header",
        { className: "av-card-heading" },
        h(
          "div",
          { className: "av-heading-label" },
          h(Icon, { name: definition?.icon }),
          h("h2", null, choice ? "把音频用于配音" : definition?.name),
        ),
        h(
          "span",
          { className: "av-status" },
          tool === "download" && flow.status === "draft"
            ? (identifying ? "识别中" : selected ? "待下载" : "待识别")
            : STATUS[flow.status] || flow.status,
        ),
      ),
      active && choice
        ? h(
            "div",
            { className: "av-choice" },
            h("p", { className: "av-muted" }, "选择这份音频的用途"),
            h(
              "div",
              { className: "av-choice-grid" },
              h(
                Button,
                {
                  disabled: locked,
                  onClick: () => edit("voice_action", "voice_create"),
                  icon: "plus",
                },
                "新建音色",
              ),
              h(
                Button,
                {
                  disabled: locked,
                  onClick: () => edit("voice_action", "voice_append"),
                  icon: "voice",
                },
                "追加到已有音色",
              ),
            ),
          )
        : active && formStatus
          ? h(
              "form",
              { className: "av-form", onSubmit: tool === "download" && !selected ? identify : start },
              h(
                "fieldset",
                { disabled: locked },
                tool === "download"
                  ? h(
                      Fragment,
                      null,
                      h(
                        Field,
                        { label: "视频链接" },
                        h("textarea", {
                          rows: 2,
                          required: true,
                          value: p.url || "",
                          onChange: (e) => edit("url", e.target.value),
                          placeholder: "粘贴视频链接或分享内容",
                          spellCheck: false,
                        }),
                      ),
                      resource && !identifying && h(Fragment, null,
                        h("div", {className:"av-row av-between"},
                          h("strong", null, resource.title),
                          resource.duration > 0 && h("span", {className:"av-muted"}, formatDuration(resource.duration))),
                        h("div", {className:"av-form-grid"},
                          h(Select, {label:"保存格式", value:p.format,
                            onChange:value=>chooseSpec(resource.specs.find(spec=>spec.format===value)),
                            options:[...new Set(resource.specs.map(spec=>spec.format))].map(fmt=>[
                              fmt, fmt === "mp4" ? "视频 · MP4" : "音频 · MP3"])}),
                          h(Select, {label:"下载规格", value:p.spec_id,
                            onChange:value=>chooseSpec(resource.specs.find(spec=>spec.id===value)),
                            options:resource.specs.filter(spec=>spec.format===p.format).map(spec=>[spec.id,spec.label])})),
                        h("small", {className:"av-muted"}, selected?.total_bytes ?
                          (selected.total_estimated ? "预计下载量 " : "下载量 ") + formatSize(selected.total_bytes) :
                          "网站未提供此规格的大小")),
                    )
                  : actual === "tts"
                    ? h(
                        Fragment,
                        null,
                        h(
                          Field,
                          { label: "配音文字" },
                          h("textarea", {
                            rows: 4,
                            required: true,
                            value: p.text || "",
                            onChange: (e) => edit("text", e.target.value),
                            placeholder: "输入想要生成的配音内容",
                          }),
                        ),
                        h(
                          "div",
                          { className: "av-row av-between" },
                          h(
                            "small",
                            { className: "av-muted" },
                            `${String(p.text || "").length} 字`,
                          ),
                          h(
                            "div",
                            { className: "av-row" },
                            data.pinned_text &&
                              h(
                                Button,
                                {
                                  quiet: true,
                                  icon: "pin",
                                  onClick: () => edit("text", data.pinned_text),
                                },
                                "使用置顶文字",
                              ),
                            data.pinned_text === p.text && data.pinned_text
                              ? h(
                                  "span",
                                  { className: "av-muted" },
                                  "这段文字已置顶",
                                )
                              : h(
                                  Button,
                                  {
                                    quiet: true,
                                    disabled: !String(p.text || "").trim(),
                                    icon: "pin",
                                    onClick: () => pinText(p.text),
                                  },
                                  "置顶这段文字",
                                ),
                            data.pinned_text &&
                              h(
                                Button,
                                { quiet: true, icon: "close", onClick: () => pinText("") },
                                "取消置顶",
                              ),
                          ),
                        ),
                        h(
                          "div",
                          { className: "av-form-grid" },
                          h(Select, {
                            label: "音色",
                            action: editable && h(
                              Button,
                              { quiet: true, icon: "voice", onClick: () => setModal("voices") },
                              "音色管理",
                            ),
                            value: p.voice_id,
                            onChange: (value) => edit("voice_id", value),
                            options: voiceOptions,
                          }),
                          h(Select, {
                            label: "语言",
                            value: p.language,
                            onChange: (value) => edit("language", value),
                            options: Object.entries(ttsLanguages),
                          }),
                        ),
                        (!p.voice_id || p.voice_id.startsWith("builtin:")) && h(Field, {label:"朗读风格（可选）"},
                          h("input", {value:p.instruct || "", placeholder:"留空使用音色原本的语气，例如可填「像和朋友聊天一样」",
                            onChange:e=>edit("instruct", e.target.value)})),
                      )
                    : h(
                        Fragment,
                        null,
                        actual === "voice_create" &&
                          h(
                            Field,
                            { label: "音色名称" },
                            h("input", {
                              required: true,
                              maxLength: 80,
                              value: p.name || "",
                              onChange: (e) => edit("name", e.target.value),
                              placeholder: "为这个音色取个名字",
                            }),
                          ),
                        actual === "voice_append" &&
                          h(Select, {
                            label: "追加训练到",
                            value: p.voice_id,
                            onChange: (value) => edit("voice_id", value),
                            options: [
                              ["", "选择音色"],
                              ...voices
                                .filter((v) => !v.builtin)
                                .map((v) => [v.id, v.name]),
                            ],
                            required: true,
                          }),
                        h(FilePicker, {
                          inputs: files,
                          onUpload: upload,
                          onRemove: (id) =>
                            draft.edit({
                              inputs: files.filter((f) => f.id !== id),
                            }),
                          disabled: locked,
                          accept: actual.startsWith("voice_")
                            ? "audio/*,video/*,.mkv,.flac"
                            : definition?.accept,
                          live: actual === "livephoto",
                        }),
                        actual === "transcribe" &&
                          h(
                            "div",
                            { className: "av-form-grid" },
                            h(Select, {
                              label: "识别语言",
                              value: p.language,
                              onChange: (value) => edit("language", value),
                              options: [
                                ["auto", "自动识别"],
                                ["zh", "中文"],
                                ["en", "英文"],
                              ],
                            }),
                            h(Select, {
                              label: "输出格式",
                              value: p.format,
                              onChange: (value) => edit("format", value),
                              options: [
                                ["txt", "纯文本 · TXT"],
                                ["srt", "字幕 · SRT"],
                                ["vtt", "字幕 · VTT"],
                              ],
                            }),
                          ),
                        actual === "extract_audio" &&
                          h(Select, {
                            label: "音频格式",
                            value: p.format,
                            onChange: (value) => edit("format", value),
                            options: ["mp3", "wav", "m4a", "flac"].map((v) => [
                              v,
                              v.toUpperCase(),
                            ]),
                          }),
                        actual.startsWith("voice_") &&
                          h(
                            Field,
                            { label: "材料备注（选填）" },
                            h("input", {
                              value: p.reference_text || "",
                              onChange: (e) =>
                                edit("reference_text", e.target.value),
                              placeholder: "记录这批训练材料的内容",
                            }),
                          ),
                      ),
              ),
              h(ErrorMessage, { message: error || state.error }),
              h(
                "footer",
                { className: "av-form-footer" },
                h(
                  "span",
                  { className: "av-muted" },
                  !editable
                    ? "历史表单 · 只读"
                    : uploading
                      ? "正在读取文件…"
                      : state.saving
                        ? "正在保存…"
                        : state.dirty
                          ? "有未保存的修改"
                          : "草稿已保存",
                ),
                editable && (actual === "download" || (actual === "tts" && !choice)) &&
                  h(SettingsButton, {sessionId, flow, quiet:true, className:"av-form-settings",
                    onClick:()=>setModal("settings")}, "设置"),
                editable && resource && !identifying &&
                  h(Button, {quiet:true, icon:"repeat", disabled:locked, onClick:identify}, "重新识别"),
                editable && h(Button, {
                  type:"submit", primary:true, icon:tool === "download" && !selected ? "info" : definition.icon,
                  disabled:locked || identifying || (tool === "download" && !p.url?.trim()),
                }, identifying ? "正在识别…" : busy ? "正在提交…" :
                  tool === "download" && !selected ? "识别资源" : definition?.action || "开始"),
              ),
            )
          : null,
      (!active || running || flow.status === "completed") &&
        h(SubmittedInput, { sessionId, flow, voices }),
      running && actual === "tts" && h(NarrationProgress, {flow, busy, cancel}),
      running && actual !== "tts" &&
        h(
          "div",
          { className: "av-progress-area" },
          h(
            "div",
            { className: "av-row av-between" },
            h("p", null, flow.message || "正在处理…"),
            h(Button, { quiet: true, icon: "close", disabled: busy, onClick: cancel }, "取消"),
          ),
          !(
            tool === "download" &&
            flow.progress?.phase === "downloading" &&
            !Number.isFinite(flow.progress?.total_bytes)
          ) &&
            h("progress", {
              max: 100,
              value: Number.isFinite(flow.progress?.percent)
                ? flow.progress.percent
                : undefined,
              "aria-label": "任务进度",
            }),
          h(
            "p",
            { className: "av-muted av-numeric" },
            progressText(flow.progress),
          ),
        ),
      !running &&
        flow.status !== "draft" &&
        flow.message &&
        h(
          "p",
          {
            className: flow.status === "completed" ? "av-muted" : "av-error",
            role: flow.status === "completed" ? "status" : "alert",
          },
          flow.message,
        ),
      results.length > 0 &&
        h(ResultFiles, {
          sessionId,
          assets: results,
          onRefresh: () => store.refresh(),
        }),
      flow.status === "completed" &&
        (training || (actual === "tts" && !choice)) &&
        h(
          "div",
          { className: "av-row" },
          h(
            Button,
            {
              primary: true,
              disabled: busy,
              icon: training ? "voice" : "repeat",
              onClick: newNarration,
            },
            training ? (trainedVoice ? "使用这个音色配音" : "选择音色配音") : "再次生成",
          ),
          active && h(ErrorMessage, { message: error }),
        ),
      !active && formStatus && (flow.inputs.length > 0 || Object.keys(flow.params).length > 0) && !tool.startsWith("voice_") &&
        h(Button, { quiet: true, icon: "edit", disabled:busy,
          onClick: () => services.openTool(sessionId, tool, undefined, undefined, flow.id).catch(e=>setError(e.message)) }, "继续填写"),
      !active && h(ErrorMessage, {message:error}),
      modal === "settings" && editable && !choice && (actual === "download" || actual === "tts") &&
        h(SettingsDialog, {sessionId, flow, onClose:()=>setModal("")}),
      modal === "voices" && editable && actual === "tts" && !choice &&
        h(VoiceManager, {
          sessionId,
          flowId: flow.id,
          onUse: (voiceId) => edit("voice_id", voiceId),
          onClose: () => setModal(""),
        }),
    );
  }
  function Preview({ sessionId, asset, onClose }) {
    const [text, setText] = useState(""),
      [error, setError] = useState("");
    useEffect(() => {
      if (asset.kind !== "text") return;
      const abort = new AbortController();
      fetch(fileUrl(sessionId, asset.id), { signal: abort.signal })
        .then((r) => {
          if (!r.ok) throw Error("无法读取文件。");
          return r.text();
        })
        .then((t) => setText(t.slice(0, 150000)))
        .catch((e) => {
          if (e.name !== "AbortError") setError(e.message);
        });
      return () => abort.abort();
    }, [sessionId, asset.id]);
    return h(
      Modal,
      { title: asset.name, onClose, wide: true },
      h(
        "div",
        { className: asset.kind === "audio" ? "av-preview av-preview-audio" : "av-preview" },
        asset.kind === "video"
          ? h("video", {
              controls: true,
              playsInline: true,
              preload: "metadata",
              src: fileUrl(sessionId, asset.id),
              "aria-label": asset.name,
            })
          : asset.kind === "audio"
            ? h(AudioPlayer, {key:asset.id, sessionId, asset})
            : asset.kind === "livephoto"
              ? h(
                  "div",
                  { className: "av-live-preview" },
                  h("img", {
                    src: fileUrl(sessionId, asset.id, "still"),
                    alt: asset.name,
                    width: 640,
                    height: 480,
                  }),
                  h("video", {
                    controls: true,
                    playsInline: true,
                    preload: "metadata",
                    src: fileUrl(sessionId, asset.id, "video"),
                    "aria-label": "播放 Live Photo 动态视频",
                  }),
                )
              : h(
                  "pre",
                  { tabIndex: 0, "aria-label": "文件内容" },
                  text || "正在读取…",
                ),
        h(ErrorMessage, { message: error }),
      ),
      h(
        "footer",
        { className: "av-modal-footer" },
        h("span", { className: "av-muted" }, formatSize(asset.size)),
        h(Button, { icon: "close", onClick: onClose }, "关闭"),
      ),
    );
  }
  function AssetActions({
    sessionId,
    asset,
    onRefresh,
    onPreview,
    onNotice,
    showSaveLabel = false,
    actionArrows = true,
  }) {
    const cancelRef = useRef(null);
    const [dialog, setDialog] = useState(""),
      [name, setName] = useState(asset.name),
      [busy, setBusy] = useState(false),
      [error, setError] = useState("");
    async function run(route, payload) {
      setBusy(true);
      setError("");
      try {
        const result = await request(route, sessionId, payload);
        if (route === "save")
          onNotice(
            result.cancelled ? "已取消保存" : `已保存 ${result.saved} 个文件`,
          );
        if (route === "photos")
          onNotice(
            result.cancelled
              ? "已取消添加"
              : result.added
                ? `已添加 ${result.added} 个 Live Photo`
                : result.already
                  ? "所选 Live Photo 已添加至相册"
                  : "没有需要添加的 Live Photo",
          );
        setDialog("");
        await onRefresh?.();
      } catch (e) {
        setError(e.message);
      } finally {
        setBusy(false);
      }
    }
    return h(
      Fragment,
      null,
      h(
        "div",
        { className: "av-asset-actions" },
        h(ExportMenu, {
          asset,
          disabled: busy,
          onAction: (tool, a) =>
            services
              .openTool(sessionId, tool, a.id)
              .catch((e) => setError(e.message)),
        }),
        h(
          Button,
          {
            quiet: true, arrow: actionArrows,
            icon: "save",
            disabled: busy,
            "aria-label": showSaveLabel ? undefined : `保存 ${asset.name}`,
            title: "保存至本地",
            onClick: () => run("save", { ids: [asset.id] }),
          },
          showSaveLabel ? "保存至本地" : "保存",
        ),
        asset.kind === "livephoto" &&
          h(
            Button,
            { quiet: true, arrow: actionArrows, icon: "photos", disabled: busy, onClick: () => setDialog("photos") },
            "添加至相册",
          ),
        h(Button, {
          quiet: true, arrow: actionArrows,
          icon: "edit",
          disabled: busy,
          "aria-label": `重命名 ${asset.name}`,
          onClick: () => {
            setName(asset.name);
            setError("");
            setDialog("rename");
          },
        }, "重命名"),
        h(Button, {
          quiet: true, arrow: actionArrows,
          icon: "trash",
          disabled: busy,
          "aria-label": `删除 ${asset.name}`,
          onClick: () => {
            setError("");
            setDialog("delete");
          },
        }, "删除"),
      ),
      !dialog && h(ErrorMessage, { message: error }),
      dialog &&
        h(
          Modal,
          {
            title:
              dialog === "rename"
                ? "重命名文件"
                : dialog === "photos"
                  ? "添加至相册"
                  : "删除文件",
            compact: dialog === "delete",
            initialFocusRef: dialog === "delete" ? cancelRef : undefined,
            onClose: () => !busy && setDialog(""),
            closeOnOutside: !busy,
          },
          h(
            "div",
            { className: "av-modal-body" },
            dialog === "rename"
              ? h(
                  Field,
                  { label: "文件名称" },
                  h("input", {
                    value: name,
                    autoFocus: true,
                    onChange: (e) => setName(e.target.value),
                    maxLength: 200,
                  }),
                )
              : h(
                  "p",
                  null,
                  dialog === "photos"
                    ? `将“${asset.name}”添加到 macOS 照片图库。`
                    : `删除“${asset.name}”${asset.kind === "livephoto" ? "及其配对照片与视频" : ""}？`,
                ),
            h(ErrorMessage, { message: error }),
          ),
          h(
            "footer",
            { className: "av-modal-footer av-end" },
            h(
              Button,
              {
                icon: "close",
                ref: cancelRef,
                disabled: busy,
                onClick: () => setDialog(""),
              },
              "取消",
            ),
            h(
              Button,
              {
                icon: dialog === "rename" ? "save" : dialog === "photos" ? "photos" : "trash",
                primary: dialog !== "delete",
                danger: dialog === "delete",
                disabled: busy || (dialog === "rename" && !name.trim()),
                onClick: () =>
                  run(
                    dialog === "rename"
                      ? "rename"
                      : dialog === "photos"
                        ? "photos"
                        : "delete",
                    dialog === "rename"
                      ? { id: asset.id, name: name.trim() }
                      : dialog === "photos"
                        ? { ids: [asset.id] }
                        : { id: asset.id },
                  ),
              },
              busy
                ? "正在处理…"
                : dialog === "rename"
                  ? "保存"
                  : dialog === "photos"
                    ? "添加至相册"
                    : "删除",
            ),
          ),
        ),
    );
  }
  function ResultFiles({ sessionId, assets, onRefresh }) {
    const [preview, setPreview] = useState(null),
      [busy, setBusy] = useState(false),
      [error, setError] = useState(""),
      [notice, setNotice] = useState("");
    async function all(route) {
      setBusy(true);
      setError("");
      try {
        const result = await request(route, sessionId, {
          ids: assets.map((a) => a.id),
        });
        setNotice(
          result.cancelled
            ? "已取消操作"
            : route === "save"
              ? `已保存 ${result.saved} 个文件`
              : result.added
                ? `已添加 ${result.added} 个 Live Photo`
                : result.already
                  ? "所选 Live Photo 已添加至相册"
                  : "没有需要添加的 Live Photo",
        );
        await onRefresh?.();
      } catch (e) {
        setError(e.message);
      } finally {
        setBusy(false);
      }
    }
    return h(
      "section",
      { className: "av-results" },
      h(
        "div",
        { className: "av-row av-between" },
        h("h3", null, `生成文件 · ${assets.length}`),
        assets.length > 1 &&
          h(
            "div",
            { className: "av-row" },
            assets.every((a) => a.kind === "livephoto") &&
              h(
                Button,
                { quiet: true, icon: "photos", disabled: busy, onClick: () => all("photos") },
                "全部添加至相册",
              ),
            h(
              Button,
              { quiet: true, icon: "save", disabled: busy, onClick: () => all("save") },
              "保存全部",
            ),
          ),
      ),
      h(
        "ul",
        { className: "av-result-list" },
        assets.map((asset) =>
          h(
            "li",
            { key: asset.id },
            h(
              "div",
              { className: "av-result-main" },
              h(
                "button",
                {
                  type: "button",
                  className: "av-file-link",
                  onClick: () => setPreview(asset),
                },
                h(ActionContent, { icon: fileIcon(asset) }, asset.name),
              ),
              h("small", { className: "av-muted" }, formatSize(asset.size)),
            ),
            asset.kind === "audio" &&
              h(AudioPlayer, {sessionId, asset}),
            h(AssetActions, {
              sessionId,
              asset,
              onRefresh,
              showSaveLabel: true,
              onNotice: setNotice,
              onPreview: () => setPreview(asset),
            }),
          ),
        ),
      ),
      h(ErrorMessage, { message: error }),
      notice && h("p", { className: "av-notice", role: "status" }, notice),
      preview &&
        h(Preview, {
          sessionId,
          asset: preview,
          onClose: () => setPreview(null),
        }),
    );
  }
  function AssetsPanel({ sessionId, inline = false }) {
    const [data, store] = useData(sessionId),
      [filters, setFilters] = useState(freshFilters),
      [selected, setSelected] = useState(new Set()),
      [preview, setPreview] = useState(null),
      [busy, setBusy] = useState(false),
      [error, setError] = useState(""),
      [notice, setNotice] = useState(""),
      [photos, setPhotos] = useState(false);
    const [rangeOpen, setRangeOpen] = useState(false);
    const [deletion, setDeletion] = useState(null);
    const cancelDelete = useRef(null);
    const rangeId = useId();
    const hasFilters = Object.values(filters).some(Boolean);
    const rangeCount = [filters.from || filters.to, filters.minSize || filters.maxSize].filter(Boolean).length;
    const issue = filterError(filters),
      rows = issue ? [] : filterAssets(data.assets, filters),
      formats = [...new Set(data.assets.map(assetFormat))]
        .filter(Boolean)
        .sort();
    const checked = data.assets.filter((a) => selected.has(a.id)),
      allLive =
        checked.length > 0 && checked.every((a) => a.kind === "livephoto");
    const change = (key, value) => setFilters((f) => ({ ...f, [key]: value }));
    const toggle = (id) =>
      setSelected((s) => {
        const n = new Set(s);
        if (n.has(id)) n.delete(id);
        else n.add(id);
        return n;
      });
    async function deleteSelected() {
      if (!deletion || busy) return;
      setBusy(true);
      setError("");
      setNotice("");
      setDeletion(null);
      const removed = new Set();
      const failures = [];
      for (const asset of deletion.assets) {
        try {
          await request("delete", sessionId, { id: asset.id });
          removed.add(asset.id);
        } catch (e) {
          failures.push(`“${asset.name}”删除失败：${e.message}`);
        }
      }
      setSelected(previous => new Set([...previous].filter(id => !removed.has(id))));
      if (removed.size) setNotice(`已删除 ${removed.size} 个文件`);
      setError(failures.join("\n"));
      await store.refreshAfterWrite().catch(() => {});
      setBusy(false);
    }
    async function bulk(route) {
      if (!checked.length) return;
      setBusy(true);
      setError("");
      try {
        const result = await request(route, sessionId, {
          ids: checked.map((a) => a.id),
        });
        setNotice(
          result.cancelled
            ? "已取消操作"
            : route === "save"
              ? `已保存 ${result.saved} 个文件`
              : result.added
                ? `已添加 ${result.added} 个 Live Photo`
                : result.already
                  ? "所选 Live Photo 已添加至相册"
                  : "没有需要添加的 Live Photo",
        );
        setPhotos(false);
        await store.refresh();
      } catch (e) {
        setError(e.message);
      } finally {
        setBusy(false);
      }
    }
    return h(
      "section",
      {
        className: "av-root av-assets" + (inline ? " av-assets-inline" : ""),
        "aria-label": "资产中心",
      },
      !inline && h("h1", null, "资产中心"),
      h(
        "div",
        { className: "av-asset-toolbar" },
        h(
          "search",
          { className: "av-filter-main", "aria-label": "筛选资产" },
          h(Field, { label: "搜索文件", hideLabel: true },
            h("input", { type: "search", placeholder: "搜索文件名", value: filters.query,
              onChange: e => change("query", e.target.value) })),
          h(Select, { label: "类型", hideLabel: true, value: filters.kind,
            onChange: value => change("kind", value),
            options: [["", "全部类型"], ...Object.entries(KIND)] }),
          h(Select, { label: "格式", hideLabel: true, value: filters.format,
            onChange: value => change("format", value),
            options: [["", "全部格式"], ...formats.map(f => [f, f.toUpperCase()])] }),
          h(Button, { quiet: true, icon: "filter", className: "av-range-toggle",
            "aria-expanded": rangeOpen, "aria-controls": rangeId,
            onClick: () => setRangeOpen(open => !open) },
            rangeCount ? `日期与大小（${rangeCount}）` : "日期与大小"),
          hasFilters && h(Button, { quiet: true, icon: "close",
            onClick: () => setFilters(freshFilters()) }, "清除筛选"),
        ),
        h(
          "div",
          { className: "av-asset-bulk" },
          h("span", { className: "av-muted av-numeric" },
            (hasFilters ? `${rows.length} / ${data.assets.length} 个文件` : `${rows.length} 个文件`) +
            (checked.length ? ` · 已选 ${checked.length}` : "")),
          h(Button, { disabled: busy || !checked.length, icon: "save", onClick: () => bulk("save") }, "保存所选"),
          h(Button, { disabled: busy || !checked.length, icon: "trash",
            onClick: () => setDeletion({
              assets: checked,
              hidden: checked.length - rows.filter(a => selected.has(a.id)).length,
            }) }, "删除"),
          allLive && h(Button, { disabled: busy, icon: "photos", onClick: () => setPhotos(true) }, "添加至相册"),
        ),
      ),
      h(
        "div",
        { id: rangeId, hidden: !rangeOpen, className: "av-filter-range" },
        h(
          Field,
          { label: "开始日期" },
          h("input", {
            type: "date",
            value: filters.from,
            onChange: (e) => change("from", e.target.value),
          }),
        ),
        h(
          Field,
          { label: "结束日期" },
          h("input", {
            type: "date",
            value: filters.to,
            onChange: (e) => change("to", e.target.value),
          }),
        ),
        h(
          Field,
          { label: "最小大小（MB）" },
          h("input", {
            type: "number",
            min: 0,
            step: "any",
            value: filters.minSize,
            onChange: (e) => change("minSize", e.target.value),
          }),
        ),
        h(
          Field,
          { label: "最大大小（MB）" },
          h("input", {
            type: "number",
            min: 0,
            step: "any",
            value: filters.maxSize,
            onChange: (e) => change("maxSize", e.target.value),
          }),
        ),
      ),
      h(ErrorMessage, { message: issue || error || data.error }),
      notice && h("p", { role: "status", className: "av-notice" }, notice),
      rows.length
        ? h(
            "div",
            {
              className: "av-table-wrap",
              tabIndex: 0,
              "aria-label": "资产列表",
            },
            h(
              "table",
              { className: "av-table" },
              h(
                "caption",
                { className: "av-sr-only" },
                "音视频工具箱生成的文件",
              ),
              h(
                "thead",
                null,
                h(
                  "tr",
                  null,
                  h(
                    "th",
                    { scope: "col" },
                    h("input", {
                      type: "checkbox",
                      "aria-label": "选择当前列表全部文件",
                      checked: rows.every((a) => selected.has(a.id)),
                      onChange: (e) => {
                        const checked = e.target.checked;
                        setSelected((s) => {
                          const next = new Set(s);
                          rows.forEach((a) =>
                            checked ? next.add(a.id) : next.delete(a.id),
                          );
                          return next;
                        });
                      },
                    }),
                  ),
                  ...[
                    "文件名称",
                    "类型 / 格式",
                    "大小",
                    "生成时间",
                    "操作",
                  ].map((v) => h("th", { key: v, scope: "col" }, v)),
                ),
              ),
              h(
                "tbody",
                null,
                rows.map((asset) =>
                  h(
                    "tr",
                    { key: asset.id, "data-asset-id": asset.id },
                    h(
                      "td",
                      null,
                      h("input", {
                        type: "checkbox",
                        "aria-label": `选择 ${asset.name}`,
                        checked: selected.has(asset.id),
                        onChange: () => toggle(asset.id),
                      }),
                    ),
                    h(
                      "th",
                      { scope: "row" },
                      h(
                        "button",
                        {
                          className: "av-file-link",
                          type: "button",
                          onClick: () => setPreview(asset),
                        },
                        h(ActionContent, { icon: fileIcon(asset) }, asset.name),
                      ),
                      TOOL_MAP[asset.tool] &&
                        h(
                          "small",
                          { className: "av-muted" },
                          TOOL_MAP[asset.tool].name,
                        ),
                    ),
                    h(
                      "td",
                      null,
                      h("span", null, KIND[asset.kind] || "文件"),
                      h(
                        "small",
                        { className: "av-muted" },
                        assetFormat(asset).toUpperCase(),
                      ),
                    ),
                    h(
                      "td",
                      { className: "av-numeric" },
                      formatSize(asset.size),
                    ),
                    h(
                      "td",
                      null,
                      h(
                        "time",
                        { dateTime: asset.created_at },
                        formatDate(asset.created_at),
                      ),
                    ),
                    h(
                      "td",
                      null,
                      h(AssetActions, {
                        sessionId,
                        asset,
                        actionArrows: false,
                        onRefresh: () => store.refresh(),
                        onNotice: setNotice,
                      }),
                    ),
                  ),
                ),
              ),
            ),
          )
        : h(
            Empty,
            {
              title: data.assets.length
                ? "没有符合筛选条件的文件"
                : "生成的文件会自动保存在这里",
            },
            !data.assets.length &&
              h(
                Button,
                {
                  icon: "download",
                  onClick: () => services.openTool(sessionId, "download"),
                  primary: true,
                },
                "下载视频",
              ),
          ),
      preview &&
        h(Preview, {
          sessionId,
          asset: preview,
          onClose: () => setPreview(null),
        }),
      deletion && h(Modal, {
        title: "删除所选文件", compact: true, initialFocusRef: cancelDelete,
        onClose: () => setDeletion(null),
      },
        h("div", {className: "av-modal-body"},
          h("p", null, `确定删除所选的 ${deletion.assets.length} 个文件？` +
            (deletion.hidden ? `其中 ${deletion.hidden} 个在当前筛选结果之外。` : "") +
            "删除后无法恢复。")),
        h("footer", {className: "av-modal-footer av-end"},
          h(Button, {icon: "close", ref: cancelDelete, disabled: busy, onClick: () => setDeletion(null)}, "取消"),
          h(Button, {icon: "trash", danger: true, disabled: busy, onClick: deleteSelected}, busy ? "正在删除…" : "删除"))),
      photos &&
        h(
          Modal,
          { title: "添加至相册", onClose: () => !busy && setPhotos(false) },
          h(
            "div",
            { className: "av-modal-body" },
            h(
              "p",
              null,
              `将所选 ${checked.length} 个 Live Photo 添加到 macOS 照片图库。`,
            ),
            h(ErrorMessage, { message: error }),
          ),
          h(
            "footer",
            { className: "av-modal-footer av-end" },
            h(
              Button,
              { icon: "close", disabled: busy, onClick: () => setPhotos(false) },
              "取消",
            ),
            h(
              Button,
              { primary: true, icon: "photos", disabled: busy, onClick: () => bulk("photos") },
              busy ? "正在添加…" : "添加至相册",
            ),
          ),
        ),
    );
  }
  function DownloadProbe({ sessionId, params }) {
    const [reading, setReading] = useState(false);
    const [result, setResult] = useState(null);
    async function read() {
      setReading(true);
      setResult(null);
      try {
        setResult(await request("download-settings/probe", sessionId, params));
      } catch (e) {
        setResult({ error: e.message });
      } finally {
        setReading(false);
      }
    }
    const hasLink = Boolean(params.url?.trim());
    return h("section", { "aria-label": "下载前预览" },
      h("div", { className: "av-preview-heading" },
        h("h3", null, "下载前预览"),
        hasLink && h(Button, { icon: "info", disabled: reading, onClick: read },
          reading ? "正在读取…" : "查看标题、时长和大小")),
      !hasLink && h("p", { className: "av-muted" },
        "在视频下载表单中填入链接后，可在这里查看标题、时长和预计大小。"),
      result && h("div", { className: "av-probe", role: "status" },
        result.error ? h(ErrorMessage, { message: result.error }) : h(Fragment, null,
          h("strong", null, result.title || "网站未提供标题"),
          h("span", { className: "av-muted" }, [
            result.extractor || result.site || result.domain,
            result.duration == null ? "时长未知" : "时长 " + formatDuration(result.duration),
          ].filter(Boolean).join(" · ")),
          h("span", { className: "av-muted" }, Number.isFinite(result.total_bytes) && result.total_bytes > 0
            ? (result.total_estimated ? "预计大小 " : "文件大小 ") + formatSize(result.total_bytes)
            : "网站未提供文件大小"))));
  }
  // Keep only the most recent settings intent, bound to its session and task.
  let preparedSettings;
  function matchingSettings(sessionId, tool, flowId) {
    const entry = preparedSettings;
    return entry?.sessionId === sessionId && entry.tool === tool && entry.flowId === flowId &&
      (!entry.sources || entry.expires > Date.now()) ? entry : null;
  }
  function prepareSettings(sessionId, tool, flowId) {
    const existing = matchingSettings(sessionId, tool, flowId);
    if (existing) return existing;
    const entry = {sessionId, tool, flowId};
    const read = (route, query) => request(route, sessionId, undefined, {query})
      .catch(e => ({error:e.message}));
    const store = sessionStore(sessionId);
    entry.pending = Promise.all([
      tool !== "tts" && read("download-settings"),
      tool !== "download" && read("tts-settings", flowId ? {flow:flowId} : {}),
      // Auto-mode website rows and credentials must also be ready on first paint.
      tool !== "tts" && !store.snapshot().loaded && store.refresh().catch(() => {}),
    ]).then(([download, tts]) => {
      entry.sources = {download, tts};
      entry.expires = download?.error || tts?.error ? 0 : Date.now() + 5000;
      return entry.sources;
    });
    preparedSettings = entry;
    return entry;
  }
  function SettingsButton({sessionId, flow, children, ...props}) {
    const prepare = () => prepareSettings(sessionId, flow?.tool, flow?.id);
    return h(Button, {...props, icon:"settings", "aria-haspopup":"dialog",
      onPointerEnter:prepare, onFocus:prepare}, children);
  }
  function SettingsDialog({sessionId, flow, onClose}) {
    const tool = flow?.tool, flowId = flow?.id;
    const [sources, setSources] = useState(() => matchingSettings(sessionId, tool, flowId)?.sources);
    const closeRef = useRef(onClose);
    closeRef.current = onClose;
    useEffect(() => {
      if (sources) return;
      let active = true;
      function cancel(event) {
        if (event.type === "keydown" && event.key !== "Escape") return;
        active = false;
        closeRef.current();
      }
      document.addEventListener("pointerdown", cancel, true);
      document.addEventListener("keydown", cancel, true);
      prepareSettings(sessionId, tool, flowId).pending.then(result => {
        if (active) setSources(result);
      });
      return () => {
        active = false;
        document.removeEventListener("pointerdown", cancel, true);
        document.removeEventListener("keydown", cancel, true);
      };
    }, [sessionId, tool, flowId, sources]);
    return sources ? h(SettingsForm, {sessionId, flow, onClose, ...sources}) : null;
  }
  function SettingsForm({ sessionId, flow, onClose, download, tts }) {
    const showDownload = !flow || flow.tool === "download";
    const showTts = !flow || flow.tool === "tts";
    const [downloadEdits, setDownloadEdits] = useState({});
    const [ttsEdits, setTtsEdits] = useState({});
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const settings = {
      ...download?.settings, ...downloadEdits,
      domain_connections: {...download?.settings?.domain_connections, ...downloadEdits.domain_connections},
    };
    const options = { ...tts?.options, ...ttsEdits };
    const ready = (!showDownload || download) && (!showTts || tts) &&
      (download?.settings || tts?.options);
    function downloadPatch() {
      const patch = { ...downloadEdits };
      if (settings.connection === "direct") delete patch.proxy_url;
      return patch;
    }
    async function save(event) {
      event.preventDefault();
      if (!ready || saving) return;
      setSaving(true);
      setError("");
      try {
        const ttsPatch = Object.fromEntries(Object.entries(ttsEdits).map(([key, value]) =>
          [key, value === "" ? null : Number(value)]));
        let result;
        if (!flow) {
          result = await request("toolbox-settings", sessionId, {download: downloadPatch(), tts: ttsPatch});
        } else if (showDownload) {
          result = await request("download-settings", sessionId, downloadPatch());
        } else {
          await request("tts-settings", sessionId, ttsPatch, {query: {flow: flow.id}});
        }
        preparedSettings = null;
        if (result?.settings) sessionStore(sessionId).set({settings: result.settings});
        onClose();
      } catch (e) {
        setError(e.message);
        setSaving(false);
      }
    }
    function group(tool, source, fields) {
      const { name, icon } = TOOL_MAP[tool];
      return h("section", {className:"av-settings-group av-form", "aria-label":name},
        !flow && h("h2", {className:"av-settings-title"}, h(Icon, {name:icon}), name),
        source.error ? h(ErrorMessage, {message:source.error}) : fields);
    }
    return h(Modal, {title:flow ? TOOL_MAP[flow.tool].name + "设置" : "工具箱设置", onClose, wide:true},
      h("form", {className:"av-settings-form", onSubmit:save},
        h("div", {className:"av-modal-body av-settings-body"},
          showDownload && group("download", download, h(DownloadSettingsFields, {
            sessionId, current:flow, form:settings, busy:saving,
            editDomain:(domain, mode)=>setDownloadEdits(previous=>({
              ...previous, domain_connections:{...previous.domain_connections, [domain]:mode},
            })),
            edit:(key, value)=>setDownloadEdits(previous=>({...previous, [key]:value})),
          })),
          showTts && group("tts", tts, h(TtsSettingsFields, {
            config:tts, values:options, busy:saving,
            edit:(key, value)=>setTtsEdits(previous=>({...previous, [key]:value})),
            reset:()=>setTtsEdits(Object.fromEntries(
              Object.entries(tts.parameters).map(([key, rule])=>[key, rule.default]))),
          }))),
        h("footer", {className:"av-modal-footer av-end"},
          h(ErrorMessage, {message:error}),
          h(Button, {icon:"close", disabled:saving, onClick:onClose}, "取消"),
          h(Button, {icon:"save", primary:true, type:"submit", disabled:!ready || saving},
            saving ? "正在保存…" : "保存设置"))));
  }
  function TtsSettingsFields({ config, values, edit, reset, busy }) {
    function control(key) {
      const rule = config.parameters[key];
      return h(Field, {key, label:rule.label, hint:rule.hint},
        h("input", {type:"number", min:rule.min, max:rule.max, step:rule.step, required:true,
          value:values[key] ?? "", disabled:busy,
          onInvalid:e=>{
            const advanced = e.currentTarget.closest("details");
            if (advanced) advanced.open = true;
          },
          onChange:e=>edit(key, e.target.value)}));
    }
    return h(Fragment, null,
      control("speed"),
      h("div", {className:"av-tts-models"},
        h("h3", null, "本地模型"),
        h("p", null, "预置音色 · " + config.models.custom_voice),
        h("p", null, "自建音色 · " + config.models.base)),
      h("details", {className:"av-tts-advanced"},
        h("summary", {className:"av-disclosure"}, h(ActionContent, {icon:"settings"}, "高级设置")),
        h("div", {className:"av-form-grid"}, Object.keys(config.parameters).filter(k=>k!=="speed").map(control))),
      h("div", {className:"av-row av-between"},
        h("small", {className:"av-muted"}, "保存后，下次生成配音时生效。"),
        h(Button, {icon:"repeat", quiet:true, disabled:busy, onClick:reset}, "恢复配音默认值")));
  }
  function DownloadSettingsFields({ sessionId, current, form, edit, editDomain, busy }) {
    const [data] = useData(sessionId);
    const task = current ? draftStore(sessionId, current, data.settings).snapshot().params : {};
    const connection = form.connection;
    const probeParams = { url:task.url, quality:task.quality, format:task.format, ...form };
    if (task.recognition_id && current?.recognition?.id === task.recognition_id)
      Object.assign(probeParams, {flow_id:current.id, recognition_id:task.recognition_id, spec_id:task.spec_id});
    if (connection === "direct") delete probeParams.proxy_url;
    return h("div", {className:"av-form av-download-settings"},
        h(
          "section",
          { "aria-label": "网络连接" },
          h("h3", null, "网络连接"),
          h(
            "fieldset",
            { className: "av-network-fields", disabled: busy || !form },
            h(Select, {
              label: "连接方式",
              value: connection,
              onChange: (v) => edit("connection", v),
              options: [
                ["auto", "按网站自动选择"],
                ["direct", "始终直连"],
                ["proxy", "始终使用代理"],
              ],
            }),
            connection !== "direct" && h(
              Field,
              { label: "代理地址" },
              h("input", {
                type: "url",
                value: form?.proxy_url || "",
                onChange: (e) => edit("proxy_url", e.target.value),
                placeholder: "留空使用系统代理",
              }),
            ),
          ),
          connection === "auto" && data.routes?.length > 0 &&
            h("details", { className: "av-routes", open: true },
              h("summary", { className: "av-disclosure" },
                h(ActionContent, { icon: "settings" }, "各网站的连接顺序")),
              h(ConnectionRoutes, { routes:data.routes, preferences:form.domain_connections, onChange:editDomain, disabled:busy })),
          connection !== "auto" && h("p", { className: "av-muted" },
            connection === "direct" ? "所有网站均使用直连。" : "所有网站均通过代理下载。"),
        ),
        h(SiteSessions, { sessionId }),
        h(
          "section",
          { "aria-label": "下载失败时" },
          h("h3", null, "下载失败时"),
          h(
            "label",
            { className: "av-check" },
            h("input", {
              type: "checkbox",
              disabled: busy || !form,
              checked: form?.llm_enabled !== false,
              onChange: (e) => edit("llm_enabled", e.target.checked),
            }),
            "允许当前 DSH 模型尝试其他下载方法",
          ),
        ),
        current && form && h(DownloadProbe, { key: JSON.stringify([current.id, probeParams, data.site_sessions]),
          sessionId, params: probeParams }),
    );
  }
  function SiteSessions({ sessionId }) {
    const [data, store] = useData(sessionId),
      [busy, setBusy] = useState(""),
      [error, setError] = useState("");
    const platforms = [
      ["bilibili.com", "Bilibili"],
      ["youtube.com", "YouTube"],
      ["douyin.com", "抖音"],
    ];
    async function importFile(platform, file) {
      if (!file) return;
      setBusy(platform);
      setError("");
      try {
        await request("download-settings/site-session", sessionId, undefined, {
          raw: file,
          query: { platform },
        });
        await store.refresh();
      } catch (e) {
        setError(e.message);
      } finally {
        setBusy("");
      }
    }
    async function remove(platform) {
      setBusy(platform);
      setError("");
      try {
        await request("download-settings/remove-site-session", sessionId, { platform });
        await store.refresh();
      } catch (e) {
        setError(e.message);
      } finally {
        setBusy("");
      }
    }
    return h(
      "details",
      { className: "av-site-sessions" },
      h("summary", { className: "av-disclosure" }, h(ActionContent, { icon: "upload" }, "网站登录凭据")),
      h(
        "p",
        { className: "av-muted" },
        "下载需要登录的视频时，导入对应网站的 cookies.txt。导入或移除后立即生效。",
      ),
      h(
        "ul",
        null,
        platforms.map(([platform, name]) =>
          h(
            "li",
            { key: platform },
            h("span", null, name),
            h(
              "small",
              { className: "av-muted" },
              (data.site_sessions || []).includes(platform)
                ? "已导入"
                : "未导入",
            ),
            h(
              "label",
              { className: "av-button av-cookie-upload" },
              h(ActionContent, { icon: "upload" }, busy === platform ? "正在处理…" : "导入 cookies.txt"),
              h("input", {
                type: "file",
                accept: ".txt",
                disabled: Boolean(busy),
                "aria-label": `导入 ${name} 网站登录凭据`,
                onChange: (e) => {
                  const file = e.target.files[0];
                  e.target.value = "";
                  void importFile(platform, file);
                },
              }),
            ),
            (data.site_sessions || []).includes(platform) &&
              h(
                Button,
                {
                  quiet: true,
                  disabled: Boolean(busy),
                  icon: "close",
                  onClick: () => remove(platform),
                  "aria-label": `移除 ${name} 网站登录凭据`,
                },
                "移除",
              ),
          ),
        ),
      ),
      h(ErrorMessage, { message: error }),
    );
  }
  function VoiceManager({ sessionId, flowId, onUse, onClose }) {
    const [data, store] = useData(sessionId),
      [deleting, setDeleting] = useState(null),
      [busy, setBusy] = useState(false),
      [error, setError] = useState("");
    async function openTraining(action, voice) {
      setBusy(true);
      setError("");
      try {
        await openNarration(sessionId, { voice_action: action, ...(voice ? { voice_id: voice.id } : {}) });
        onClose();
      } catch (e) {
        setError(e.message);
      } finally {
        setBusy(false);
      }
    }
    async function remove() {
      setBusy(true);
      setError("");
      try {
        await request("voice-delete", sessionId, { id: deleting.id }, { query: { flow: flowId } });
        await store.refresh();
        setDeleting(null);
      } catch (e) {
        setError(e.message);
      } finally {
        setBusy(false);
      }
    }
    return h(
      Modal,
      { title: "音色管理", onClose, wide: true },
      h(
        "div",
        { className: "av-modal-body" },
        h(
          "div",
          { className: "av-row av-between" },
          h("p", { className: "av-muted" }, `${data.voices.length} 个音色`),
          h(
            Button,
            {
              primary: true,
              icon: "plus",
              disabled: busy,
              onClick: () => openTraining("voice_create"),
            },
            "新建音色",
          ),
        ),
        data.voices.length
          ? h(
              "ul",
              { className: "av-voice-list" },
              data.voices.map((voice) =>
                h(
                  "li",
                  { key: voice.id },
                  h(
                    "span",
                    { className: "av-voice-avatar" },
                    h(Icon, { name: "voice", size: 22 }),
                  ),
                  h(
                    "div",
                    { className: "av-voice-description" },
                    h("strong", null, voice.name),
                    h(
                      "small",
                      { className: "av-muted" },
                      voice.builtin
                        ? "系统音色"
                        : `${voice.sample_count || 0} 份训练材料${voice.revision ? ` · 第 ${voice.revision} 版` : ""}`,
                    ),
                  ),
                  h(
                    "div",
                    { className: "av-row" },
                    h(
                      Button,
                      {
                        quiet: true,
                        disabled: busy,
                        icon: "check",
                        onClick: () => {
                          onUse(voice.id);
                          onClose();
                        },
                      },
                      "使用",
                    ),
                    !voice.builtin &&
                      h(
                        Button,
                        {
                          quiet: true,
                          disabled: busy,
                          icon: "plus",
                          onClick: () => openTraining("voice_append", voice),
                        },
                        "追加训练",
                      ),
                    voice.deletable &&
                      h(Button, {
                        quiet: true,
                        icon: "trash",
                        disabled: busy,
                        "aria-label": `删除音色 ${voice.name}`,
                        onClick: () => {
                          setError("");
                          setDeleting(voice);
                        },
                      }, "删除"),
                  ),
                ),
              ),
            )
          : h(Empty, { title: "还没有音色" }),
        h(ErrorMessage, { message: error }),
      ),
      deleting &&
        h(
          Modal,
          { title: "删除音色", onClose: () => !busy && setDeleting(null) },
          h(
            "div",
            { className: "av-modal-body" },
            h("p", null, `删除“${deleting.name}”？已生成的配音文件会保留。`),
            h(ErrorMessage, { message: error }),
          ),
          h(
            "footer",
            { className: "av-modal-footer av-end" },
            h(
              Button,
              {
                autoFocus: true,
                disabled: busy,
                icon: "close",
                onClick: () => setDeleting(null),
              },
              "取消",
            ),
            h(
              Button,
              { danger: true, icon: "trash", disabled: busy, onClick: remove },
              busy ? "正在删除…" : "删除音色",
            ),
          ),
        ),
    );
  }
  function LegacyTasks({ sessionId, data, store }) {
    const [expanded, setExpanded] = useState(false);
    const records = data.flows.filter(f => f.page_owned && TOOL_MAP[f.tool] &&
      (f.status !== "draft" || f.inputs.length || Object.keys(f.params).length)).slice().reverse();
    if (!records.length) return null;
    return h("details", {className:"av-legacy-tasks", onToggle:e=>setExpanded(e.currentTarget.open)},
      h("summary", { className: "av-disclosure" }, h(ActionContent, { icon: "folder" }, "旧版工具页任务")),
      expanded && records.map(flow => h(FlowBody, {key:flow.id, sessionId, flow, data, store, active:false})));
  }
  function Dock({ sessionId }) {
    const [data, store] = useData(sessionId);
    useEffect(() => { prepareSettings(sessionId); }, [sessionId]);
    const [opening, setOpening] = useState(false);
    async function choose(tool) {
      setOpening(true);
      setError("");
      try { await services.openTool(sessionId, tool); }
      catch (e) { setError(e.message); }
      finally { setOpening(false); }
    }
    const closeOverlay = () => store.set({overlay:""});
    const [error, setError] = useState(""),
      anchor = useRef(null);
    useEffect(() => {
      let alive = true,
        waiting = false;
      function guard(event) {
        const target = event.target,
          card = target?.closest?.("[data-composer-card]");
        if (
          !card ||
          !anchor.current?.closest("[data-composer-seat]")?.contains(card)
        )
          return;
        const keyboard = event.type === "keydown";
        if (
          keyboard
            ? event.key !== "Enter" ||
              event.shiftKey ||
              event.altKey ||
              event.isComposing ||
              event.keyCode === 229 ||
              !target.closest("[contenteditable=true]") ||
              target.closest("[data-composer-composing]")
            : !target.closest("button[aria-busy]") ||
              target.closest("button")?.querySelector("svg rect")
        )
          return;
        if (!waiting && !needsFlush(sessionId)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (waiting || event.repeat) return;
        waiting = true;
        const editor = card.querySelector("[contenteditable=true]"),
          text = editor?.textContent,
          replay = keyboard ? new KeyboardEvent("keydown", event) : null;
        flushSession(sessionId)
          .then(() => {
            if (
              !alive ||
              !services.isSelected(sessionId) ||
              !target.isConnected ||
              editor?.textContent !== text
            )
              return;
            waiting = false;
            setError("");
            if (keyboard) target.dispatchEvent(replay);
            else target.closest("button")?.click();
          })
          .catch((e) => setError("草稿尚未保存，消息已保留。" + e.message))
          .finally(() => {
            waiting = false;
          });
      }
      document.addEventListener("keydown", guard, true);
      document.addEventListener("click", guard, true);
      return () => {
        alive = false;
        document.removeEventListener("keydown", guard, true);
        document.removeEventListener("click", guard, true);
      };
    }, [sessionId]);
    return h(
      "div",
      { ref: anchor, className: "av-root av-dock" },
      h(
        "div",
        { className: "av-dock-actions", role: "group", "aria-label": "音视频工具" },
        h("div", {className: "av-dock-tools"},
          TOOLS.map(tool => h(Button, {
            key: tool.id, icon: tool.icon, quiet: true, arrow: false,
            disabled: opening, onClick: () => choose(tool.id),
          }, tool.name))),
        h("div", {className: "av-dock-utilities"},
          h(Button, {quiet:true, icon:"folder", "aria-haspopup":"dialog",
            onClick:()=>store.set({overlay:"assets"})}, "资产中心"),
          h(SettingsButton, {sessionId, quiet:true,
            onClick:()=>store.set({overlay:"settings"})}, "设置"))),
      data.overlay === "settings" && h(SettingsDialog, {key:sessionId, sessionId, onClose:closeOverlay}),
      data.overlay === "assets" && h(Modal, {title:"资产中心", onClose:closeOverlay, wide:true},
        h("div", {className:"av-modal-body av-asset-browser",
          style: {"--av-asset-rows": Math.min(6, Math.max(1, data.assets.length))}},
          h(AssetsPanel,{sessionId, inline:true}),
          h(LegacyTasks,{sessionId,data,store}))),
      h(ErrorMessage, { message: error }),
    );
  }
  return {
    Icon,
    ChatTask,
    AssetsPanel,
    Dock,
    ExportMenu,
    Modal,
  };
}
