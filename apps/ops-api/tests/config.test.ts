import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const REQUIRED = {
  CURITY_ISSUER: 'https://curity.localtest.me/oauth/v2/oauth-anonymous',
  CURITY_JWKS_URI: 'https://curity.localtest.me/oauth/v2/oauth-anonymous/jwks',
};

describe('loadConfig (ops-api)', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env = { ...saved };
    Object.assign(process.env, REQUIRED);
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it('applies ops-api defaults', () => {
    const cfg = loadConfig();
    expect(cfg.port).toBe(8083);
    expect(cfg.expectedAudience).toBe('ops-api');
    expect(cfg.requiredScopes).toEqual(['ops:write']);
    expect(cfg.requiredAcr).toBe('mfa');
    expect(cfg.targetNamespace).toBe('prod');
    // OAuth Actor Profile §8.2: only the outermost actor is authorized.
    expect(cfg.actorPolicy).toEqual({
      allowedActors: [
        { iss: 'https://oidc-discovery.demo.curity.local', sub: 'spiffe://demo.curity.local/ns/mcp/sa/mcp-ops' },
      ],
      trustedActorIssuers: ['https://oidc-discovery.demo.curity.local'],
    });
  });

  it('throws when a required env var is missing', () => {
    delete process.env.CURITY_ISSUER;
    expect(() => loadConfig()).toThrow(/CURITY_ISSUER/);
  });

});
