export const TOOLBOX = "音视频工具箱";
export const ttsLanguages = {
  Chinese:"中文", English:"英文", Japanese:"日语", Korean:"韩语", French:"法语",
  German:"德语", Spanish:"西班牙语", Italian:"意大利语", Portuguese:"葡萄牙语", Russian:"俄语", Auto:"自动",
};
export const TOOLS = [
  { id: "download", name: "视频下载", icon: "download", action: "开始下载" },
  {
    id: "extract_audio",
    name: "视频提取音频",
    icon: "audio",
    action: "提取音频",
    accept: "video/*,.mkv,.webm,.mov",
  },
  {
    id: "livephoto",
    name: "视频转Live",
    icon: "live",
    action: "生成 Live Photo",
    accept: "video/*,.mkv,.webm,.mov",
  },
  {
    id: "transcribe",
    name: "音频转文字",
    icon: "transcribe",
    action: "开始识别",
    accept: "audio/*,video/*,.mkv,.flac",
  },
  { id: "tts", name: "本地配音", icon: "voice", action: "生成配音" },
];
export const TOOL_MAP = Object.fromEntries(
  [
    ...TOOLS,
    {
      id: "voice_create",
      name: "新建音色",
      icon: "voice",
      action: "训练音色",
      accept: "audio/*,.flac",
    },
    {
      id: "voice_append",
      name: "追加训练",
      icon: "voice",
      action: "追加训练",
      accept: "audio/*,.flac",
    },
  ].map((t) => [t.id, t]),
);
export const ACTIVE = new Set(["queued", "running"]);
export const STATUS = {
  draft: "待开始",
  queued: "排队中",
  running: "处理中",
  completed: "已完成",
  failed: "未完成",
  cancelled: "已取消",
  interrupted: "已中断",
};
export const KIND = {
  video: "视频",
  audio: "音频",
  livephoto: "Live Photo",
  text: "文本",
};
export const freshFilters = () => ({
  query: "",
  kind: "",
  format: "",
  from: "",
  to: "",
  minSize: "",
  maxSize: "",
});
export function formatSize(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}
export function formatDuration(value) {
  if (!Number.isFinite(Number(value)) || Number(value) < 0) return "时长未知";
  const n = Math.round(Number(value));
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
}
export function formatDate(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime())
    ? "—"
    : new Intl.DateTimeFormat("zh-CN", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(d);
}
export function assetFormat(asset) {
  return String(
    asset.format || asset.name?.split(".").pop() || "",
  ).toLowerCase();
}
export function filterAssets(assets, filters) {
  const start = filters.from
    ? new Date(`${filters.from}T00:00:00`).getTime()
    : null;
  // Advance the local calendar, not 24 hours, so DST transition days stay inclusive.
  const end = filters.to ? new Date(`${filters.to}T00:00:00`) : null;
  if (end) end.setDate(end.getDate() + 1);
  const query = filters.query.trim().toLocaleLowerCase();
  return assets.filter((a) => {
    const at = new Date(a.created_at).getTime(),
      size = Number(a.size || 0);
    return (
      (!query || String(a.name).toLocaleLowerCase().includes(query)) &&
      (!filters.kind || a.kind === filters.kind) &&
      (!filters.format || assetFormat(a) === filters.format) &&
      (start === null || at >= start) &&
      (!end || at < end.getTime()) &&
      (filters.minSize === "" || size >= Number(filters.minSize) * 1024 ** 2) &&
      (filters.maxSize === "" || size <= Number(filters.maxSize) * 1024 ** 2)
    );
  });
}
export function filterError(f) {
  if (f.from && f.to && f.from > f.to) return "结束日期不能早于开始日期。";
  if (
    f.minSize !== "" &&
    f.maxSize !== "" &&
    Number(f.minSize) > Number(f.maxSize)
  )
    return "最大大小不能小于最小大小。";
  return "";
}
export function progressText(progress = {}) {
  if (!progress || typeof progress !== "object") return "";
  const parts = [];
  if (Number.isFinite(progress.downloaded_bytes))
    parts.push(
      formatSize(progress.downloaded_bytes) +
        (Number.isFinite(progress.total_bytes)
          ? ` / ${progress.total_estimated ? "约 " : ""}${formatSize(progress.total_bytes)}`
          : ""),
    );
  if (Number.isFinite(progress.speed_bps) && progress.speed_bps > 0)
    parts.push(`${formatSize(progress.speed_bps)}/s`);
  if (
    Number.isFinite(progress.percent) &&
    !(
      progress.phase === "downloading" && !Number.isFinite(progress.total_bytes)
    )
  )
    parts.push(`${Math.min(100, Math.max(0, progress.percent)).toFixed(0)}%`);
  return parts.join(" · ");
}
export function defaults(tool, settings = {}) {
  const common = {
    download: {
      url: "",
      connection: settings.connection || "auto",
      llm_enabled: settings.llm_enabled !== false,
      quality: "best",
      format: "mp4",
    },
    transcribe: { language: "auto", format: "txt" },
    tts: { text: "", voice_id: "", language: "Chinese" },
    extract_audio: { format: "mp3" },
    livephoto: {},
    voice_create: { name: "", reference_text: "" },
    voice_append: { voice_id: "", reference_text: "" },
  };
  return { ...common[tool] };
}
export function validateFlow(tool, params, inputs) {
  const actual =
    tool === "tts" &&
    ["voice_create", "voice_append"].includes(params.voice_action)
      ? params.voice_action
      : tool;
  if (actual === "download" && !String(params.url || "").trim())
    return "粘贴一个视频链接后再开始。";
  if (actual !== "download" && actual !== "tts" && !inputs.length)
    return "先选择要处理的文件。";
  if (actual === "tts" && !String(params.text || "").trim())
    return "输入要生成的配音文字。";
  if (actual === "voice_create" && !String(params.name || "").trim())
    return "为新音色取一个名称。";
  if (actual === "voice_append" && !params.voice_id)
    return "选择要追加训练的音色。";
  if (
    actual === "livephoto" &&
    inputs.some(
      (file) =>
        file.duration == null ||
        !Number.isFinite(Number(file.duration)) ||
        Number(file.duration) > 10,
    )
  )
    return "Live Photo 需要时长明确且不超过 10 秒的视频，请移除不符合的文件。";
  return "";
}
// Read the submitted record, independently of the current draft and workspace settings.
export function submittedFields(flow, voices = []) {
  const p = flow.params || {};
  const action = flow.tool === "tts" ? p.voice_action || "tts" : flow.tool;
  const language = { zh: "中文", en: "英文", auto: "自动识别", ...ttsLanguages };
  const quality = { best: "原始最佳", "1080": "优先 1080p", "720": "优先 720p", "480": "优先 480p" };
  const connection = { auto: "自动选择", direct: "直接连接", proxy: "使用代理" };
  const voiceName = flow.input_display?.voice_name || voices.find(v => v.id === p.voice_id)?.name
    || p.voice_id?.replace(/^builtin:/, "") || "默认音色";
  const fmt = p.format?.toUpperCase();
  const route = flow.input_display?.connection ?? p.connection;
  const llm = flow.input_display?.llm_enabled ?? p.llm_enabled;
  const tts = p.tts_options;
  const fields = {
    download: [
      ["视频链接", p.url], flow.input_display?.spec_label ? ["下载规格", flow.input_display.spec_label] :
        ["画质", quality[p.quality] || p.quality], ["保存格式", fmt],
      ["连接方式", connection[route] || route], ["模型辅助", typeof llm === "boolean" ? (llm ? "开启" : "关闭") : null],
    ],
    tts: [["配音文字", p.text], ["音色", voiceName], ["语言", language[p.language] || p.language],
      ["模型", flow.input_display?.model], ["朗读风格", p.instruct],
      ["语速", tts && `${tts.speed}×`],
      ["采样设置", tts && `温度 ${tts.temperature} · Top-K ${tts.top_k} · Top-P ${tts.top_p} · 重复惩罚 ${tts.repetition_penalty} · 种子 ${tts.seed}`],
      ["长文分段", tts && `每段最多 ${tts.segment_chars} 字，生成上限 ${tts.max_tokens} 个音频 token`]],
    transcribe: [["识别语言", language[p.language] || p.language], ["输出格式", fmt]],
    extract_audio: [["音频格式", fmt]],
    voice_create: [["音色名称", p.name], ["材料备注", p.reference_text]],
    voice_append: [["追加训练到", voiceName], ["材料备注", p.reference_text]],
  };
  return (fields[action] || []).filter(([, value]) => value != null && value !== "");
}
export function fileUrl(session, id, part, sourceFlow) {
  const q = new URLSearchParams({ session, id });
  if (part) q.set("part", part);
  if (sourceFlow) q.set("source_flow", sourceFlow);
  return "/av-toolbox/api/file?" + q;
}
export async function request(route, session, data, options = {}) {
  const q = new URLSearchParams(options.query || {});
  if (session) q.set("session", session);
  const url = "/av-toolbox/api/" + route + (q.size ? "?" + q : "");
  const raw = options.raw;
  const signal =
    options.signal ||
    (raw || ["save", "photos"].includes(route)
      ? undefined
      : AbortSignal.timeout(25000));
  const response = await fetch(url, {
    method: data === undefined && !raw ? "GET" : "POST",
    headers: raw
      ? { "Content-Type": raw.type || "application/octet-stream" }
      : data === undefined
        ? undefined
        : { "Content-Type": "application/json" },
    body: raw || (data === undefined ? undefined : JSON.stringify(data)),
    signal,
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok)
    throw Object.assign(
      new Error(result.error || `暂时无法完成操作（${response.status}）`),
      { status: response.status },
    );
  return result;
}
export function createStore(initial) {
  let state = initial;
  const listeners = new Set();
  return {
    snapshot: () => state,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    set: (patch) => {
      state = {
        ...state,
        ...(typeof patch === "function" ? patch(state) : patch),
      };
      listeners.forEach((fn) => fn());
    },
  };
}
const sessions = new Map();
export function sessionStore(id) {
  if (sessions.has(id)) return sessions.get(id);
  const store = createStore({
    flows: [],
    assets: [],
    voices: [],
    settings: {},
    routes: [],
    loaded: false,
    error: "",
  });
  let refreshPromise,
    refs = 0,
    timer;
  store.refresh = () =>
    refreshPromise ||
    (refreshPromise = request("state", id)
      .then((data) => {
        store.set({ ...data, loaded: true, error: "" });
        return data;
      })
      .catch((error) => {
        store.set({ error: error.message });
        throw error;
      })
      .finally(() => {
        refreshPromise = null;
      }));
  // A poll that started before a write can still contain the previous page selection.
  store.refreshAfterWrite = async () => {
    if (refreshPromise) await refreshPromise.catch(() => {});
    return store.refresh();
  };
  store.retain = () => {
    refs++;
    void store.refresh().catch(() => {});
    if (!timer)
      timer = setInterval(() => {
        if (document.visibilityState !== "hidden")
          void store.refresh().catch(() => {});
      }, 1500);
    return () => {
      if (--refs === 0) {
        clearInterval(timer);
        timer = null;
      }
    };
  };
  store.mergeFlow = (flow) =>
    store.set((s) => ({
      flows: [flow, ...s.flows.filter((f) => f.id !== flow.id)].sort((a, b) =>
        String(a.created_at).localeCompare(String(b.created_at)),
      ),
    }));
  sessions.set(id, store);
  return store;
}
const drafts = new Map();
export function draftStore(session, flow, settings) {
  const key = session + "/" + flow.id;
  if (drafts.has(key)) return drafts.get(key);
  const store = createStore({
    params: { ...defaults(flow.tool, settings), ...flow.params },
    inputs: flow.inputs || [],
    dirty: false,
    saving: false,
    error: "",
    revision: 0,
  });
  let timer, pending;
  store.edit = (patch) => {
    store.set((s) => ({
      ...patch,
      dirty: true,
      error: "",
      revision: s.revision + 1,
    }));
    clearTimeout(timer);
    timer = setTimeout(() => store.flush().catch(() => {}), 350);
  };
  store.flush = async () => {
    clearTimeout(timer);
    if (pending) {
      await pending;
      if (store.snapshot().dirty) return store.flush();
      return;
    }
    const draft = store.snapshot();
    if (!draft.dirty) return;
    store.set({ saving: true, error: "" });
    pending = request("draft", session, {
      id: flow.id,
      params: draft.params,
      inputs: draft.inputs.map((i) => i.id),
    })
      .then(({ flow: saved }) => {
        if (saved) sessionStore(session).mergeFlow(saved);
        if (store.snapshot().revision === draft.revision)
          store.set({ dirty: false });
      })
      .catch((error) => {
        store.set({ error: error.message });
        throw error;
      })
      .finally(() => {
        pending = null;
        store.set({ saving: false });
      });
    await pending;
    if (store.snapshot().dirty) return store.flush();
  };
  store.adopt = (saved) => {
    if (!store.snapshot().dirty && !store.snapshot().saving)
      store.set({
        params: { ...defaults(saved.tool, settings), ...saved.params },
        inputs: saved.inputs || [],
      });
  };
  drafts.set(key, store);
  return store;
}
export function needsFlush(session) {
  return [...drafts].some(
    ([key, draft]) =>
      key.startsWith(session + "/") &&
      (draft.snapshot().dirty || draft.snapshot().saving),
  );
}
export async function flushSession(session) {
  for (const [key, draft] of drafts)
    if (key.startsWith(session + "/")) await draft.flush();
}
