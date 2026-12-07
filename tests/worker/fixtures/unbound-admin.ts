import type worker from '../../../src/worker/index';
import type { Env } from '../../../src/types';
import { ADMIN_BINDING_PATH } from '../../../src/worker/admin-binding-state';

/** Legacy-mode suites stub only the control shard read. Account calls keep their original mocks. */
export function withUnboundAdmin(app: typeof worker): typeof worker {
  return {
    ...app,
    fetch(request, env, ctx, assets) {
      const getByName = (name: string) => ({ async fetch(input: Request) {
        const body: unknown = await input.json();
        if (name !== '-1' || new URL(input.url).pathname !== ADMIN_BINDING_PATH ||
            (body as { action?: unknown })?.action !== 'read') throw new Error('Unexpected administrator authority call');
        return Response.json({ binding: null });
      } });
      const db = env.USER_DB;
      const testEnv = { ...env, USER_DB: { ...db, getByName } as unknown as Env['USER_DB'] };
      return app.fetch(request, testEnv, ctx, assets);
    },
  };
}
