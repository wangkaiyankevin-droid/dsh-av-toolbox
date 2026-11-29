import { realpathSync } from 'node:fs';
import { actions } from './library.mjs';
const supported = [...actions, 'assets', 'settings'];
export function sameWorkspace(path, workspace) {
  if (!path) return false;
  if (path === workspace) return true;
  try {
    return realpathSync(path) === realpathSync(workspace);
  } catch {
    return false;
  }
}
export function activity(owns) {
  const parse = (value) => value;
  return {
    key: 'avToolActivity',
    stateVersion: 1,
    stateSchema: { parse },
    init: (h) => (owns(h.cwd) ? { turn: 0, seq: 0, active: null, pending: {}, last: null } : null),
    apply(state, { type, data, time, seq }) {
      if (!state) return state;
      if (type === 'turn/start') return { ...state, turn: data.turn, seq, active: null };
      const manual = type.startsWith('command/'),
        id = manual ? data.commandId : (data.callId ?? data.message?.source?.callId);
      if (
        (type === 'command/run' && data.name === 'av-tool') ||
        (type === 'tool/call' && data.name === 'av_open_tool')
      ) {
        const key = String(data.args ?? data.rawInput ?? data.input ?? '')
          .trim()
          .split(/\s+/)[0];
        return {
          ...state,
          seq,
          active: null,
          pending: { ...state.pending, [id]: { seq, tool: supported.includes(key) ? key : null } },
        };
      }
      if ((type !== 'command/done' && type !== 'tool/result') || !state.pending[id]) return state;
      const pending = { ...state.pending },
        position = pending[id];
      delete pending[id];
      if (position.seq < state.seq) return { ...state, pending };
      let flowId,
        tool = position.tool;
      if (manual && data.kind === 'success' && data.text?.startsWith('av-form:'))
        flowId = data.text.slice(8);
      if (!manual && !data.message?.isError)
        try {
          const result = JSON.parse(data.message.content.find((b) => b.type === 'text').text);
          flowId = result.flowId;
          tool = result.tool;
        } catch {}
      if (!flowId) return { ...state, pending };
      return { ...state, pending, active: flowId, last: { tool: tool || 'download', at: time } };
    },
    wire: { view: (s) => s?.last ?? null, viewSchema: { parse } },
  };
}
export function nativeConversation(ctx, lib, workspace) {
  const owns = (a) => sameWorkspace(a?.session?.header?.cwd, workspace),
    commands = new Map(),
    disposers = [];
  function install({ agent }) {
    if (!owns(agent) || commands.has(agent)) return;
    const registration = agent.ctx.inject(['commands'], (scope) =>
      scope.commands.register({
        name: 'av-tool',
        description: '打开音视频工具箱的操作表单',
        handler: ({ agent: target, rawInput, commandId }) => {
          if (!owns(target)) throw Error('请在音视频工具箱中操作。');
          const [, tool, tail] = /^(\S+)(?:\s+([\s\S]+))?$/.exec(rawInput.trim()) || [];
          const options = tail?.startsWith('{') ? JSON.parse(tail) : {assetId:tail};
          const f = lib.openConversation(target.session.id, tool, options, commandId);
          return { kind: 'success', text: 'av-form:' + f.id };
        },
      }),
    );
    commands.set(agent, registration);
  }
  function register(name, description, properties, required, fn) {
    return ctx.get('tools').register(
      {
        name,
        description,
        parameters: { type: 'object', properties, required, additionalProperties: false },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, v) => [{ type: 'text', text: JSON.stringify(v) }],
        },
        execute(args, { agent, signal }) {
          if (!owns(agent)) throw Error('请在音视频工具箱中操作。');
          signal.throwIfAborted();
          return fn(args, agent.session.id);
        },
      },
      { when: ({ agent }) => owns(agent) },
    );
  }
  function dispose() {
    for (const reg of commands.values()) reg.dispose();
    commands.clear();
    for (const fn of disposers.reverse()) fn();
  }
  try {
    disposers.push(
      ctx
        .get('systemPrompt')
        .context({
          name: 'av-toolbox:tools',
          order: 600,
          interpolate: false,
          text: ({ agent, scope }) =>
            owns(agent ?? scope)
              ? '在本对话中，用户要求下载视频、从视频提取音频、视频转Live、音频转文字或本地配音时，调用 av_open_tool 打开对应表单。将用户提供的网址或分享口令填入 url，配音原文填入 text。下载、转录、配音、训练与相册导入均由用户在表单确认。用户要管理音色时打开本地配音 tts。资产中心选 assets，工具箱设置选 settings。用户询问任务进度时用 av_task_status。'
              : '',
        }),
    );
    disposers.push(
      register(
        'av_open_tool',
        '打开当前轮的音视频工具表单。可以预填网址或需要朗读的文字。',
        {
          tool: { type: 'string', enum: supported, description: 'download 视频下载，extract_audio 视频提取音频，livephoto 视频转Live，transcribe 音频转文字，tts 本地配音，assets 资产中心，settings 工具箱设置' },
          url: { type: 'string' },
          text: { type: 'string' },
          assetId: { type: 'string' },
        },
        ['tool'],
        (args, session) => {
          const f = lib.openConversation(session, args.tool, {assetId:args.assetId, params:args});
          return { flowId: f.id, tool: f.tool };
        },
      ),
    );
    disposers.push(
      register(
        'av_task_status',
        '查询本会话的任务进度和已生成文件。',
        { id: { type: 'string' } },
        [],
        ({ id }, session) => {
          const flows = id
            ? [lib.flow(session, id)]
            : lib
                .list('flow')
                .filter((f) => f.session === session)
                .slice(0, 20);
          return {
            tasks: flows.map((f) => ({
              id: f.id,
              tool: f.tool,
              status: f.status,
              message: f.message,
              progress: f.progress,
              assets: f.assetIds.map((id) => lib.get('asset', id)?.name).filter(Boolean),
            })),
          };
        },
      ),
    );
    disposers.push(
      ctx.on('agent/created', install),
      ctx.on('agent/disposed', ({ agent }) => {
        commands.get(agent)?.dispose();
        commands.delete(agent);
      }),
    );
    for (const agent of ctx.get('agents').list()) install({ agent });
  } catch (e) {
    dispose();
    throw e;
  }
  return dispose;
}
