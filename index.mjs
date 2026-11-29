import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdirSync, realpathSync } from 'node:fs';
import { createJobs } from './jobs.mjs';
import { createLibrary } from './library.mjs';
import { createHandler, paths } from './routes.mjs';
import { createRecovery } from './recovery.mjs';
import { sameWorkspace, nativeConversation, activity } from './conversation.mjs';
export const name = 'dsh-av-toolbox';
export const inject = [
  'webServer',
  'connection',
  'llm',
  'agents',
  'agentDefaultModel',
  'commands',
  'tools',
  'sessions',
  'sessionPersistence',
  'systemPrompt',
  'sessionProjections',
];
export async function apply(ctx) {
  const directory = resolve(
    process.env.AV_TOOLBOX_DATA || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'av-toolbox'),
  );
  const workspacePath = join(directory, '音视频工具箱');
  mkdirSync(workspacePath, { recursive: true, mode: 0o700 });
  const workspace = realpathSync(workspacePath);
  const projection = activity((cwd) => sameWorkspace(cwd, workspace));
  const handle = await ctx.get('sessionProjections').register(projection);
  ctx.effect(() => {
    const lib = createLibrary(directory);
    const recover = createRecovery(
      ctx.get('llm'),
      (id) =>
        ctx.get('agents').get(id)?.model.current() ?? ctx.get('agentDefaultModel').currentSelection(),
    );
    const jobs = createJobs(lib, { recover });
    const handler = createHandler({
      lib,
      jobs,
      workspace,
      workspacePaths: [...new Set([workspace, workspacePath])],
      authorize: (req) => ctx.get('connection').requestRejection(req) === undefined,
      authorizeSession: async (id) => {
        const header =
          ctx.get('sessions').get(id)?.header ?? (await ctx.get('sessionPersistence').stat(id))?.header;
        return sameWorkspace(header?.cwd, workspace);
      },
      currentFlow: async (id) => {
        const session = ctx.get('sessions').get(id);
        let state;
        if (session) state = handle.stateOf(session);
        else {
          const stored = await ctx.get('sessionPersistence').open(id, 'read');
          try {
            state = (await stored.read()).events.reduce(
              projection.apply,
              projection.init(stored.header),
            );
          } finally {
            await stored.close();
          }
        }
        return state?.active ?? null;
      },
    });
    const clean = [];
    try {
      clean.push(nativeConversation(ctx, lib, workspace));
      for (const path of paths)
        clean.push(ctx.get('webServer').register({ kind: 'exact', path, handler }));
    } catch (e) {
      for (const fn of clean.reverse()) fn();
      void jobs.dispose().finally(() => lib.close());
      throw e;
    }
    return async () => {
      for (const fn of clean.reverse()) fn();
      await jobs.dispose();
      lib.close();
    };
  }, 'av-toolbox: workspace and media processing');
}
