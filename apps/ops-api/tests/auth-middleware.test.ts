import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

vi.mock('@ai-agents-demo/auth-curity', async () => {
  const actual = await vi.importActual<typeof import('@ai-agents-demo/auth-curity')>(
    '@ai-agents-demo/auth-curity',
  );
  return { ...actual, verifyJwt: vi.fn() };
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
  port: 8083,
  curityIssuer: 'https://curity.localtest.me/oauth/v2/oauth-anonymous',
  curityJwksUri: 'https://curity.localtest.me/oauth/v2/oauth-anonymous/jwks',
  expectedAudience: 'ops-api',
  requiredScopes: ['ops:write'],
  actorPolicy: {
    allowedActors: [demoWorkloadActor('mcp', 'mcp-ops')],
    trustedActorIssuers: [SPIRE_ACTOR_NAMESPACE],
  },
  targetNamespace: 'prod',
  requiredAcr: 'mfa',
  resourceMetadataUrl: 'https://ops-api.localtest.me/.well-known/oauth-protected-resource',
};

const NS = SPIRE_ACTOR_NAMESPACE;
const MCP_OPS = 'spiffe://demo.curity.local/ns/mcp/sa/mcp-ops';
const GATEWAY = 'spiffe://demo.curity.local/ns/mcp/sa/agentgateway';
const SPECIALIST = 'spiffe://demo.curity.local/ns/agents/sa/agent-specialist';
const COPILOT = 'spiffe://demo.curity.local/ns/agents/sa/agent-copilot';

/** Actor-profile-conformant hop (§3.4: sub + iss). */
const hop = (sub: string, act?: unknown) => ({ sub, iss: NS, ...(act ? { act } : {}) });
/** The chain ops-api receives: outer=mcp-ops, then agentgateway, specialist, copilot. */
const FULL_ACT = hop(MCP_OPS, hop(GATEWAY, hop(SPECIALIST, hop(COPILOT))));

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

describe('authMiddleware (ops-api)', () => {
  beforeEach(() => vi.mocked(verifyJwt).mockReset());

  it('401 when bearer missing', async () => {
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(cfg)(mockReq(undefined), res, next);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('403 insufficient_scope when ops:write absent', async () => {
    vi.mocked(verifyJwt).mockResolvedValueOnce({
      payload: { act: FULL_ACT, acr: 'mfa' },
      protectedHeader: { alg: 'RS256' },
      scopes: new Set(['inspect:read']),
    });
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(cfg)(mockReq('Bearer x'), res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ error: 'insufficient_scope' });
  });

  const run = async (payload: Record<string, unknown>, scopes = ['ops:write']) => {
    vi.mocked(verifyJwt).mockResolvedValueOnce({
      payload,
      protectedHeader: { alg: 'RS256' },
      scopes: new Set(scopes),
    });
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(cfg)(mockReq('Bearer x'), res, next);
    return { res, next };
  };

  // OAuth Actor Profile §8.1/§8.2 (docs/actor-profile.md).
  it('401 invalid_token when act is absent (delegated access only)', async () => {
    const { res, next } = await run({ acr: 'mfa' });
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ error: 'invalid_token' });
    expect(next).not.toHaveBeenCalled();
  });

  it('401 invalid_token for an RFC 8693-only act (no iss) — nonconforming actor object', async () => {
    const { res } = await run({ act: { sub: MCP_OPS, act: { sub: SPECIALIST } }, acr: 'mfa' });
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toContain('error="invalid_token"');
  });

  it('401 invalid_token for a chain deeper than the limit', async () => {
    const { res } = await run({ act: hop(MCP_OPS, FULL_ACT), acr: 'mfa' });
    expect(res.statusCode).toBe(401);
  });

  it('403 actor_unauthorized when the OUTERMOST actor is not mcp-ops — no actor detail leaks', async () => {
    const { res } = await run({ act: hop(SPECIALIST, hop(COPILOT)), acr: 'mfa' });
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'actor_unauthorized' });
    expect(res.headers['www-authenticate']).not.toContain('spiffe');
  });

  it('inner actors are prior-actor context: a shorter chain under mcp-ops is NOT rejected here (the AS gates how it was minted)', async () => {
    const { next } = await run({ act: hop(MCP_OPS, hop(COPILOT)), acr: 'mfa' });
    expect(next).toHaveBeenCalledOnce();
  });

  it('401 insufficient_user_authentication when acr is not mfa', async () => {
    vi.mocked(verifyJwt).mockResolvedValueOnce({
      payload: { act: FULL_ACT, acr: 'password' },
      protectedHeader: { alg: 'RS256' },
      scopes: new Set(['ops:write']),
    });
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(cfg)(mockReq('Bearer x'), res, next);
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ error: 'insufficient_user_authentication' });
    expect(res.headers['www-authenticate']).toContain('acr_values="mfa"');
  });

  it('next() on the canonical chain with acr=mfa', async () => {
    vi.mocked(verifyJwt).mockResolvedValueOnce({
      payload: { act: FULL_ACT, acr: 'mfa' },
      protectedHeader: { alg: 'RS256' },
      scopes: new Set(['ops:write']),
    });
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(cfg)(mockReq('Bearer abc'), res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(0);
  });

  it('401 when verifyJwt throws CurityAuthError', async () => {
    vi.mocked(verifyJwt).mockRejectedValueOnce(new CurityAuthError('expired', 'expired_token'));
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(cfg)(mockReq('Bearer x'), res, next);
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ error: 'expired_token' });
  });
});
