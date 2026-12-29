import { describe, it, expect } from 'vitest';
import { buildResourceMetadata } from '../src/protected-resource-metadata.js';

describe('buildResourceMetadata', () => {
  it('publishes resource, authorization_servers, scopes and required acr', () => {
    const doc = buildResourceMetadata({
      resource: 'https://mcp-ops.localtest.me',
      authorizationServer: 'https://curity.localtest.me/oauth/v2/oauth-anonymous',
      scopesSupported: ['ops:write'],
      acrValuesSupported: ['mfa'],
    });
    expect(doc.resource).toBe('https://mcp-ops.localtest.me');
    expect(doc.authorization_servers).toContain('https://curity.localtest.me/oauth/v2/oauth-anonymous');
    expect(doc.scopes_supported).toContain('ops:write');
    expect(doc.acr_values_supported).toContain('mfa');
    expect(doc.bearer_methods_supported).toEqual(['header']);
    // OAuth Actor Profile §10.2: delegated access requires a conforming `act`.
    expect(doc.actor_profile_required).toBe(true);
  });

  it('omits acr_values_supported when acrValuesSupported is not provided', () => {
    const doc = buildResourceMetadata({
      resource: 'https://mcp-inspect.localtest.me',
      authorizationServer: 'https://curity.localtest.me/oauth/v2/oauth-anonymous',
      scopesSupported: ['inspect:read'],
    });
    expect(doc.resource).toBe('https://mcp-inspect.localtest.me');
    expect(doc.authorization_servers).toContain('https://curity.localtest.me/oauth/v2/oauth-anonymous');
    expect(doc.scopes_supported).toContain('inspect:read');
    expect('acr_values_supported' in doc).toBe(false);
  });
});
