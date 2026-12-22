import { describe, expect, it } from 'vitest';
import { buildMcpClientConfig, normalizeMcpAccessCredentials } from '../frontend/src/mcp-client-config';
import { McpGrantDraft } from '../frontend/src/mcp-config-draft';
import type { McpGrant } from '../src/mcp-schema';

describe('browser-only MCP client configuration', () => {
  it('produces Bearer header and optional Access headers without mutating inputs or escaping JSON values', () => {
    expect(buildMcpClientConfig('https://cloudssh.example', 'personal')).toEqual({
      mcpServers: {
        cloudssh: {
          type: 'http',
          url: 'https://cloudssh.example/mcp',
          headers: { Authorization: 'Bearer personal' },
        },
      },
    });

    const input = { clientId: ' client.access ', clientSecret: ' secret"<>&\\ ' };
    const config = buildMcpClientConfig('https://cloudssh.example', 'personal', input);
    expect(config.mcpServers.cloudssh.headers).toEqual({
      Authorization: 'Bearer personal',
      'CF-Access-Client-Id': 'client.access',
      'CF-Access-Client-Secret': 'secret"<>&\\',
    });
    expect(input).toEqual({ clientId: ' client.access ', clientSecret: ' secret"<>&\\ ' });
  });

  it.each([
    { clientId: '', clientSecret: 'secret' },
    { clientId: 'client', clientSecret: '' },
    { clientId: 'a b', clientSecret: 'secret' },
    { clientId: 'a\r\nb', clientSecret: 'secret' },
    { clientId: 'client', clientSecret: 'a\nb' },
    { clientId: '非ASCII', clientSecret: 'secret' },
    { clientId: 'a'.repeat(513), clientSecret: 'secret' },
    { clientId: 'client', clientSecret: 'a'.repeat(4097) },
  ])('rejects incomplete or invalid Access header values: %j', (input) => {
    expect(() => normalizeMcpAccessCredentials(input)).toThrow('invalid_access_credentials');
  });
});

describe('MCP saved permission baseline', () => {
  it('normalizes ordering without mutating saved grants or leaking writable snapshots', () => {
    const saved: McpGrant[] = [
      { serverId: 3, scopes: ['exec', 'read'] },
      { serverId: 1, scopes: ['context'] },
    ];
    const before = JSON.stringify(saved);
    const draft = new McpGrantDraft([1, 3], saved);
    const grants = draft.grants();
    expect(grants).toEqual([
      { serverId: 1, scopes: ['context'] },
      { serverId: 3, scopes: ['read', 'exec'] },
    ]);
    grants[0].scopes.pop();
    draft.setScope(3, 'read', false);
    draft.setScope(3, 'read', true);
    expect(draft.scopes(1)).toEqual(['context']);
    expect(draft.changedCount).toBe(0);
    expect(JSON.stringify(saved)).toBe(before);
  });

  it('does not resurrect a removed server on late edits or older save responses', () => {
    const saved: McpGrant[] = [
      { serverId: 1, scopes: ['read'] },
      { serverId: 3, scopes: ['exec'] },
    ];
    const draft = new McpGrantDraft([1, 3], saved);
    draft.setScope(3, 'write', true);
    draft.removeServer(1);
    draft.setScope(1, 'exec', true);
    expect(draft.grants()).toEqual([{ serverId: 3, scopes: ['write', 'exec'] }]);
    expect(draft.changedCount).toBe(1);
    expect(draft.authorizedCount).toBe(1);
    draft.reset(saved);
    expect(draft.grants()).toEqual([saved[1]]);
    expect(draft.wasAuthorized(1)).toBe(false);
  });

  it('counts servers rather than checkbox clicks and keeps saved membership stable during edits', () => {
    const draft = new McpGrantDraft([1, 3], [{ serverId: 3, scopes: ['read'] }]);
    draft.setScope(3, 'read', false);
    draft.setScope(1, 'read', true);
    draft.setScope(1, 'write', true);
    expect(draft.grants()).toEqual([{ serverId: 1, scopes: ['read', 'write'] }]);
    expect(draft.wasAuthorized(3)).toBe(true);
    expect(draft.wasAuthorized(1)).toBe(false);
    expect(draft.authorizedCount).toBe(1);
    expect(draft.changedCount).toBe(2);
    draft.setScope(1, 'write', false);
    draft.setScope(1, 'read', false);
    expect(draft.changedCount).toBe(1);
    expect(draft.grants()).toEqual([]);
    draft.reset([{ serverId: 1, scopes: ['context'] }]);
    expect(draft.wasAuthorized(3)).toBe(false);
    expect(draft.wasAuthorized(1)).toBe(true);
    expect(draft.scopes(1)).toEqual(['context']);
    expect(draft.changedCount).toBe(0);
  });
});
