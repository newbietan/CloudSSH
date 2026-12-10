import type { UserDBDO } from '../../../src/worker/user-db';

export async function provisionFixtureUser(object: UserDBDO, githubId: number, username: string): Promise<number> {
  const local = githubId === -1;
  const route = local ? 'local-admin-user' : 'oauth-user';
  const response = await object.fetch(new Request(`http://internal/internal/${route}`, {
    method: 'POST', body: local ? undefined : JSON.stringify({ github_id: githubId, username, avatar_url: null }),
  }));
  if (!response.ok) throw new Error(`UserDB fixture provisioning returned ${response.status}`);
  return (await response.json<{ id: number }>()).id;
}
