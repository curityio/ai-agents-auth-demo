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
  port: 8084,
  curityIssuer: 'https://curity.localtest.me/oauth/v2/oauth-anonymous',
  curityJwksUri: 'https://curity.localtest.me/oauth/v2/oauth-anonymous/jwks',
  expectedAudience: 'inspect-api',
  requiredScopes: ['inspect:read'],
  actorPolicy: {
    allowedActors: [demoWorkloadActor('mcp', 'mcp-inspect')],
    trustedActorIssuers: [SPIRE_ACTOR_NAMESPACE],
  },
  targetNamespace: 'prod',
};

const NS = SPIRE_ACTOR_NAMESPACE;
const MCP_INSPECT = 'spiffe://demo.curity.local/ns/mcp/sa/mcp-inspect';
const GATEWAY = 'spiffe://demo.curity.local/ns/mcp/sa/agentgateway';
const SPECIALIST = 'spiffe://demo.curity.local/ns/agents/sa/agent-specialist';
const COPILOT = 'spiffe://demo.curity.local/ns/agents/sa/agent-copilot';
/** Actor-profile-conformant hop (§3.4: sub + iss). */
const hop = (sub: string, act?: unknown) => ({ sub, iss: NS, ...(act ? { act } : {}) });
/** Read path A: mcp-inspect ▸ agentgateway ▸ agent-copilot. */
const FULL_ACT = hop(MCP_INSPECT, hop(GATEWAY, hop(COPILOT)));
/** Read path B: mcp-inspect ▸ agentgateway ▸ agent-specialist ▸ agent-copilot. */
const SPECIALIST_ACT = hop(MCP_INSPECT, hop(GATEWAY, hop(SPECIALIST, hop(COPILOT))));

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

describe('authMiddleware (inspect-api)', () => {
  beforeEach(() => vi.mocked(verifyJwt).mockReset());

  it('401 when bearer missing', async () => {
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(cfg)(mockReq(undefined), res, next);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('403 insufficient_scope when inspect:read absent', async () => {
    vi.mocked(verifyJwt).mockResolvedValueOnce({
      payload: { act: FULL_ACT },
      protectedHeader: { alg: 'RS256' },
      scopes: new Set([]),
    });
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(cfg)(mockReq('Bearer x'), res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ error: 'insufficient_scope' });
  });

  const run = async (payload: Record<string, unknown>) => {
    vi.mocked(verifyJwt).mockResolvedValueOnce({
      payload,
      protectedHeader: { alg: 'RS256' },
      scopes: new Set(['inspect:read']),
    });
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(cfg)(mockReq('Bearer x'), res, next);
    return { res, next };
  };

  // OAuth Actor Profile §8.1/§8.2 (docs/actor-profile.md).
  it('401 invalid_token when act is absent', async () => {
    const { res } = await run({});
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ error: 'invalid_token' });
  });

  it('401 invalid_token for an act object without iss (not actor-profile conformant)', async () => {
    const { res } = await run({ act: { sub: MCP_INSPECT, act: { sub: COPILOT } } });
    expect(res.statusCode).toBe(401);
  });

  it('403 actor_unauthorized when mcp-inspect is not the outermost actor', async () => {
    const { res, next } = await run({ act: hop(COPILOT, hop(MCP_INSPECT)) });
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'actor_unauthorized' });
    expect(res.headers['www-authenticate']).toBe('Bearer realm="inspect-api", error="actor_unauthorized"');
    expect(next).not.toHaveBeenCalled();
  });

  it('accepts both read paths — they differ only in prior actors, which are audit-only', async () => {
    expect((await run({ act: SPECIALIST_ACT })).next).toHaveBeenCalledOnce();
  });

  it('next() on the canonical read chain (no acr required)', async () => {
    vi.mocked(verifyJwt).mockResolvedValueOnce({
      payload: { act: FULL_ACT },
      protectedHeader: { alg: 'RS256' },
      scopes: new Set(['inspect:read']),
    });
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(cfg)(mockReq('Bearer abc'), res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(res.statusCode).toBe(0);
  });

  it('401 when verifyJwt throws CurityAuthError', async () => {
    vi.mocked(verifyJwt).mockRejectedValueOnce(new CurityAuthError('bad aud', 'invalid_audience'));
    const res = mockRes();
    const next = vi.fn();
    await authMiddleware(cfg)(mockReq('Bearer x'), res, next);
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ error: 'invalid_audience' });
  });
});
