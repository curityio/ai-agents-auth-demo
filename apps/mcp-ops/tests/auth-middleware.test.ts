import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

vi.mock('@ai-agents-demo/auth-curity', async () => {
  const actual = await vi.importActual<typeof import('@ai-agents-demo/auth-curity')>(
    '@ai-agents-demo/auth-curity',
  );
  return {
    ...actual,
    verifyJwt: vi.fn(),
  };
});

import {
  verifyJwt,
  CurityAuthError,
  demoWorkloadActor,
  SPIRE_ACTOR_NAMESPACE,
} from '@ai-agents-demo/auth-curity';
import { authMiddleware } from '../src/auth-middleware.js';
import type { Config } from '../src/config.js';

const cfg: Config = {
  port: 8080,
  curityIssuer: 'https://curity.localtest.me/oauth/v2/oauth-anonymous',
  curityJwksUri: 'https://curity.localtest.me/oauth/v2/oauth-anonymous/jwks',
  expectedAudience: 'mcp-ops',
  requiredScopes: ['ops:write'],
  actorPolicy: {
    allowedActors: [demoWorkloadActor('mcp', 'agentgateway')],
    trustedActorIssuers: [SPIRE_ACTOR_NAMESPACE],
  },
  targetNamespace: 'prod',
  toolRequiredRoles: { set_deployment_image: ['sre'] },
  requiredAcr: 'mfa',
  resourceMetadataUrl: 'https://mcp-ops.localtest.me/.well-known/oauth-protected-resource',
  curityTokenEndpoint: 'https://curity.localtest.me/oauth/v2/oauth-token',
  clientId: 'mcp-ops',
  clientSecret: 'test-secret',
  opsApiUrl: 'http://ops-api.apis.svc.cluster.local:8083/restart',
  opsApiAudience: 'ops-api',
  opsApiScope: 'ops:write',
};

const GATEWAY = 'spiffe://demo.curity.local/ns/mcp/sa/agentgateway';
const SPECIALIST = 'spiffe://demo.curity.local/ns/agents/sa/agent-specialist';
const COPILOT = 'spiffe://demo.curity.local/ns/agents/sa/agent-copilot';
const STRANGER = 'spiffe://demo.curity.local/ns/agents/sa/agent-rogue';
/** Actor-profile-conformant hop (§3.4: sub + iss). */
const hop = (sub: string, act?: unknown) => ({ sub, iss: SPIRE_ACTOR_NAMESPACE, ...(act ? { act } : {}) });
/** The chain mcp-ops receives: agentgateway ▸ agent-specialist ▸ agent-copilot. */
const CHAIN = hop(GATEWAY, hop(SPECIALIST, hop(COPILOT)));

function mockRes() {
  const res = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    set(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
      return this;
    },
    json(b: unknown) {
      this.body = b;
      return this;
    },
  };
  return res as unknown as Response & typeof res;
}

function mockReq(authz?: string): Request {
  return {
    header(name: string) {
      return name.toLowerCase() === 'authorization' ? authz : undefined;
    },
  } as unknown as Request;
}

function parseChallenge(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header || !/^bearer\s/i.test(header)) return out;
  for (const m of header.slice('bearer '.length).matchAll(/(\w+)="([^"]*)"/g)) {
    out[m[1]!.toLowerCase()] = m[2]!;
  }
  return out;
}

describe('authMiddleware', () => {
  // Braces matter: `mockReset()` returns the mock, and vitest treats a function
  // returned from a beforeEach hook as an after-test cleanup — it would then CALL
  // verifyJwt() after every test, which with a rejecting mock fails the test.
  beforeEach(() => {
    vi.mocked(verifyJwt).mockReset();
  });

  it('401 when bearer header missing', async () => {
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(cfg)(mockReq(undefined), res, next);
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ error: 'invalid_token' });
    expect(next).not.toHaveBeenCalled();
  });

  it('401 when verifyJwt throws CurityAuthError', async () => {
    vi.mocked(verifyJwt).mockRejectedValueOnce(
      new CurityAuthError('Token expired', 'expired_token'),
    );
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(cfg)(mockReq('Bearer x'), res, next);
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ error: 'expired_token' });
    expect(next).not.toHaveBeenCalled();
  });

  it('403 insufficient_scope when ops:write missing', async () => {
    vi.mocked(verifyJwt).mockResolvedValueOnce({
      payload: { act: CHAIN },
      protectedHeader: { alg: 'RS256' },
      scopes: new Set(['inspect:read']),
    });
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(cfg)(mockReq('Bearer x'), res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ error: 'insufficient_scope' });
    expect(next).not.toHaveBeenCalled();
  });

  const run = async (payload: Record<string, unknown>) => {
    vi.mocked(verifyJwt).mockResolvedValueOnce({
      payload,
      protectedHeader: { alg: 'RS256' },
      scopes: new Set(['ops:write']),
    });
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(cfg)(mockReq('Bearer x'), res, next);
    return { res, next };
  };

  // OAuth Actor Profile §8.1/§8.2 (docs/actor-profile.md).
  it('401 invalid_token when the act claim is absent (delegated access only)', async () => {
    const { res, next } = await run({ acr: 'mfa' });
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ error: 'invalid_token' });
    expect(parseChallenge(res.headers['www-authenticate']).resource_metadata).toBe(cfg.resourceMetadataUrl);
    expect(next).not.toHaveBeenCalled();
  });

  it('401 invalid_token for an RFC 8693-only act (no iss)', async () => {
    const { res } = await run({ act: { sub: GATEWAY, act: { sub: SPECIALIST } }, acr: 'mfa' });
    expect(res.statusCode).toBe(401);
    expect(parseChallenge(res.headers['www-authenticate']).error).toBe('invalid_token');
  });

  it('403 actor_unauthorized when the outermost actor is not agentgateway (gateway bypassed)', async () => {
    const { res } = await run({ act: hop(SPECIALIST, hop(COPILOT)), acr: 'mfa' });
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'actor_unauthorized' });
  });

  it('403 actor_unauthorized for an unknown outermost actor — and no actor id in the response', async () => {
    const { res } = await run({ act: hop(STRANGER, hop(COPILOT)), acr: 'mfa' });
    expect(res.statusCode).toBe(403);
    expect(JSON.stringify(res.body) + res.headers['www-authenticate']).not.toContain('rogue');
  });

  it('inner actors are prior-actor context: an unexpected INNER actor does not decide access here', async () => {
    const { next } = await run({ act: hop(GATEWAY, hop(STRANGER, hop(COPILOT))), acr: 'mfa' });
    expect(next).toHaveBeenCalledOnce();
  });

  it('calls next() on the canonical chain', async () => {
    vi.mocked(verifyJwt).mockResolvedValueOnce({
      payload: {
        act: CHAIN,
        acr: 'mfa',
      },
      protectedHeader: { alg: 'RS256' },
      scopes: new Set(['ops:write']),
    });
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(cfg)(mockReq('Bearer abc'), res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(0);
  });

  // The MCP SDK reads credentials only from `req.auth`, never from headers, so
  // this hand-off IS the authentication seam. `roles` must ride along too: the
  // per-request server factory has no access to the express request, and the
  // set_deployment_image gate reads it from here.
  it('publishes the validated bearer and roles as AuthInfo on req.auth', async () => {
    vi.mocked(verifyJwt).mockResolvedValueOnce({
      payload: {
        sub: 'alice',
        client_id: 'agentgateway',
        roles: ['sre'],
        act: CHAIN,
        acr: 'mfa',
      },
      protectedHeader: { alg: 'RS256' },
      scopes: new Set(['ops:write']),
    });
    const req = mockReq('Bearer abc') as Request & { auth?: unknown };
    await authMiddleware(cfg)(req, mockRes(), vi.fn());
    expect(req.auth).toEqual({
      token: 'abc',
      clientId: 'agentgateway',
      scopes: ['ops:write'],
      extra: { sub: 'alice', roles: ['sre'] },
    });
  });

  // Curity emits `roles` as an array on some hops and a space-delimited string
  // on others; the gate must see the same list either way.
  it('normalises a space-delimited roles claim', async () => {
    vi.mocked(verifyJwt).mockResolvedValueOnce({
      payload: {
        sub: 'carol',
        roles: 'oncall sre',
        act: CHAIN,
        acr: 'mfa',
      },
      protectedHeader: { alg: 'RS256' },
      scopes: new Set(['ops:write']),
    });
    const req = mockReq('Bearer abc') as Request & { auth?: { extra?: { roles?: string[] } } };
    await authMiddleware(cfg)(req, mockRes(), vi.fn());
    expect(req.auth?.extra?.roles).toEqual(['oncall', 'sre']);
  });

  it('401 insufficient_user_authentication when acr is not mfa', async () => {
    vi.mocked(verifyJwt).mockResolvedValueOnce({
      payload: {
        act: CHAIN,
        acr: 'password',
      },
      protectedHeader: { alg: 'RS256' },
      scopes: new Set(['ops:write']),
    });
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(cfg)(mockReq('Bearer abc'), res, next);
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ error: 'insufficient_user_authentication' });
    expect(res.headers['www-authenticate']).toContain('acr_values="mfa"');
    expect(res.headers['www-authenticate']).toContain('resource_metadata=');
    expect(res.headers['www-authenticate']).toContain('resource_metadata="https://mcp-ops.localtest.me');
    expect(next).not.toHaveBeenCalled();
  });

  it('401 insufficient_user_authentication when acr claim is absent', async () => {
    vi.mocked(verifyJwt).mockResolvedValueOnce({
      payload: { act: CHAIN },
      protectedHeader: { alg: 'RS256' },
      scopes: new Set(['ops:write']),
    });
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(cfg)(mockReq('Bearer abc'), res, next);
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ error: 'insufficient_user_authentication' });
    expect(res.headers['www-authenticate']).toContain('acr_values="mfa"');
    expect(res.headers['www-authenticate']).toContain('resource_metadata=');
    expect(res.headers['www-authenticate']).toContain('resource_metadata="https://mcp-ops.localtest.me');
    expect(next).not.toHaveBeenCalled();
  });

  it('401 without a bearer advertises resource_metadata and the required scope', async () => {
    const res = mockRes();
    await authMiddleware(cfg)(mockReq(undefined), res, vi.fn());
    const c = parseChallenge(res.headers['www-authenticate']);
    expect(c.realm).toBe('mcp-ops');
    expect(c.scope).toBe('ops:write');
    expect(c.resource_metadata).toBe(cfg.resourceMetadataUrl);
    expect(c.error).toBeUndefined();
  });

  it('401 on a verification failure is invalid_token with the Curity code in the description', async () => {
    vi.mocked(verifyJwt).mockRejectedValueOnce(new CurityAuthError('Token expired', 'expired_token'));
    const res = mockRes();
    await authMiddleware(cfg)(mockReq('Bearer x'), res, vi.fn());
    const c = parseChallenge(res.headers['www-authenticate']);
    expect(c.error).toBe('invalid_token');
    expect(c.error_description).toBe('expired_token: Token expired');
    expect(c.resource_metadata).toBe(cfg.resourceMetadataUrl);
    expect(res.body).toMatchObject({ error: 'expired_token' });
  });

  it('escapes quotes in error_description so the challenge stays parseable', async () => {
    vi.mocked(verifyJwt).mockRejectedValueOnce(new CurityAuthError('unknown "kid" in header', 'invalid_token'));
    const res = mockRes();
    await authMiddleware(cfg)(mockReq('Bearer x'), res, vi.fn());
    const c = parseChallenge(res.headers['www-authenticate']);
    expect(c.error_description).toBe("invalid_token: unknown 'kid' in header");
  });

  it('the RFC 9470 challenge is unchanged (still insufficient_user_authentication + acr_values)', async () => {
    vi.mocked(verifyJwt).mockResolvedValueOnce({
      payload: {
        sub: 'alice',
        acr: 'html-form',
        act: CHAIN,
      },
      protectedHeader: {},
      scopes: new Set(['ops:write']),
    } as never);
    const res = mockRes();
    await authMiddleware(cfg)(mockReq('Bearer x'), res, vi.fn());
    const c = parseChallenge(res.headers['www-authenticate']);
    expect(res.statusCode).toBe(401);
    expect(c.error).toBe('insufficient_user_authentication');
    expect(c.acr_values).toBe('mfa');
    expect(c.resource_metadata).toBe(cfg.resourceMetadataUrl);
  });
});
