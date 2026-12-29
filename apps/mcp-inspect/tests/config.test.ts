import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const REQUIRED = {
  CURITY_ISSUER: 'https://curity.localtest.me/oauth/v2/oauth-anonymous',
  CURITY_JWKS_URI: 'https://curity.localtest.me/oauth/v2/oauth-anonymous/jwks',
  CURITY_TOKEN_ENDPOINT: 'https://curity.localtest.me/oauth/v2/oauth-token',
  CURITY_CLIENT_SECRET: 'test',
  INSPECT_API_URL: 'http://inspect-api.apis.svc.cluster.local:8084',
};

describe('loadConfig (mcp-inspect)', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env = { ...saved };
    Object.assign(process.env, REQUIRED);
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it('applies mcp-inspect defaults', () => {
    const cfg = loadConfig();
    expect(cfg.port).toBe(8080);
    expect(cfg.expectedAudience).toBe('mcp-inspect');
    expect(cfg.requiredScopes).toEqual(['inspect:read']);
  });

  it('authorizes only the agentgateway as the outermost actor (Actor Profile §8.2)', () => {
    const cfg = loadConfig();
    expect(cfg.actorPolicy).toEqual({
      allowedActors: [
        { iss: 'https://oidc-discovery.demo.curity.local', sub: 'spiffe://demo.curity.local/ns/mcp/sa/agentgateway' },
      ],
      trustedActorIssuers: ['https://oidc-discovery.demo.curity.local'],
    });
  });
});
