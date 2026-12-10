import { createHmac } from 'node:crypto';

export function githubSessionCookie(githubId: number, secret = 'secret'): string {
  const token = `${githubId}:${'ab'.repeat(32)}`;
  const signature = createHmac('sha256', secret).update(`cloudssh:github-session:v1\n${token}`).digest('hex');
  return `session=${token}${signature}`;
}
