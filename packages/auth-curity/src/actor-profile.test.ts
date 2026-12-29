import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_ACT_DEPTH,
  SPIRE_ACTOR_NAMESPACE as NS,
  delegationFailureResponse,
  demoWorkloadActor,
  evaluateDelegatedToken,
  isStringOrUri,
  parseActorChain,
} from './actor-profile.js';

const CURITY = 'https://curity.localtest.me/oauth/v2/oauth-anonymous';
const COPILOT = demoWorkloadActor('agents', 'agent-copilot');
const SPECIALIST = demoWorkloadActor('agents', 'agent-specialist');
const GATEWAY = demoWorkloadActor('mcp', 'agentgateway');
const MCP_OPS = demoWorkloadActor('mcp', 'mcp-ops');

const hop = (a: { iss: string; sub: string }, act?: unknown, extra: Record<string, unknown> = {}) => ({
  sub: a.sub,
  iss: a.iss,
  ...extra,
  ...(act ? { act } : {}),
});
/** The chain ops-api receives: mcp-ops ▸ agentgateway ▸ specialist ▸ copilot. */
const OPS_API_ACT = hop(MCP_OPS, hop(GATEWAY, hop(SPECIALIST, hop(COPILOT))));
const policy = { allowedActors: [MCP_OPS], trustedActorIssuers: [NS] };
const token = (extra: Record<string, unknown>) => ({ iss: CURITY, sub: 'alice', ...extra });

describe('isStringOrUri', () => {
  it('accepts plain strings and URIs, rejects empty / colon-without-scheme', () => {
    expect(isStringOrUri('alice')).toBe(true);
    expect(isStringOrUri('spiffe://demo.curity.local/ns/a/sa/b')).toBe(true);
    expect(isStringOrUri('')).toBe(false);
    expect(isStringOrUri('not a uri: x')).toBe(false);
    expect(isStringOrUri(42)).toBe(false);
  });
});

describe('parseActorChain', () => {
  it('returns every visible hop outermost first', () => {
    const r = parseActorChain(OPS_API_ACT);
    expect(r).toEqual({ ok: true, chain: [MCP_OPS, GATEWAY, SPECIALIST, COPILOT] });
  });
  it('requires iss on EVERY hop, inner ones included (§3.4)', () => {
    const r = parseActorChain(hop(MCP_OPS, { sub: COPILOT.sub }));
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/depth 2 has no valid iss/) });
  });
  it(`enforces the depth limit (default ${DEFAULT_MAX_ACT_DEPTH})`, () => {
    expect(parseActorChain(hop(COPILOT, OPS_API_ACT))).toMatchObject({ ok: false });
    expect(parseActorChain(OPS_API_ACT, 3)).toMatchObject({ ok: false });
  });
  it('keeps sub_profile for audit', () => {
    expect(parseActorChain(hop(COPILOT, undefined, { sub_profile: 'ai_agent' }))).toEqual({
      ok: true,
      chain: [{ ...COPILOT, subProfile: 'ai_agent' }],
    });
  });
});

describe('evaluateDelegatedToken (§8.1, §8.2)', () => {
  it('accepts a conforming chain whose OUTERMOST actor is allowed, returning the chain for audit', () => {
    const v = evaluateDelegatedToken(token({ act: OPS_API_ACT }), policy);
    expect(v).toEqual({ ok: true, outermost: MCP_OPS, chain: [MCP_OPS, GATEWAY, SPECIALIST, COPILOT] });
  });

  it('inner actors are prior-actor context: a different inner chain does not change the decision', () => {
    const otherInner = hop(MCP_OPS, hop({ iss: 'https://as.example', sub: 'someone-else' }));
    expect(evaluateDelegatedToken(token({ act: otherInner }), policy)).toMatchObject({ ok: true });
  });

  it('401 invalid_token without act (delegated-access requirement)', () => {
    expect(evaluateDelegatedToken(token({}), policy)).toMatchObject({ ok: false, status: 401, error: 'invalid_token' });
  });

  it('401 invalid_token for an RFC 8693-only act (no iss)', () => {
    expect(evaluateDelegatedToken(token({ act: { sub: MCP_OPS.sub } }), policy)).toMatchObject({
      status: 401,
      error: 'invalid_token',
    });
  });

  it('401 invalid_token for an over-deep chain', () => {
    expect(evaluateDelegatedToken(token({ act: hop(MCP_OPS, OPS_API_ACT) }), policy)).toMatchObject({ status: 401 });
  });

  it('401 invalid_token when the issuer is not trusted for the actor namespace', () => {
    const act = { sub: MCP_OPS.sub, iss: 'https://elsewhere.example' };
    expect(evaluateDelegatedToken(token({ act }), policy)).toMatchObject({ status: 401, error: 'invalid_token' });
  });

  it('401 invalid_token when act names the subject itself (§3.2: no delegation)', () => {
    const v = evaluateDelegatedToken({ iss: NS, sub: MCP_OPS.sub, act: hop(MCP_OPS) }, policy);
    expect(v).toMatchObject({ status: 401, error: 'invalid_token' });
  });

  it('403 actor_unauthorized when the outermost actor is not allowed (never insufficient_scope)', () => {
    const v = evaluateDelegatedToken(token({ act: hop(SPECIALIST, hop(COPILOT)) }), policy);
    expect(v).toMatchObject({ ok: false, status: 403, error: 'actor_unauthorized' });
  });

  it('403 when the sub matches but the namespace differs — identifiers are not reconciled by string similarity (§3.5)', () => {
    const lookalike = { sub: MCP_OPS.sub, iss: 'https://other.example' };
    const v = evaluateDelegatedToken(token({ act: lookalike }), {
      ...policy,
      trustedActorIssuers: [NS, 'https://other.example'],
    });
    expect(v).toMatchObject({ status: 403, error: 'actor_unauthorized' });
  });

  it('401 for a sender-constrained token this RS cannot validate — never downgraded to bearer (§3.7)', () => {
    const v = evaluateDelegatedToken(token({ act: OPS_API_ACT, cnf: { jkt: 'abc' } }), policy);
    expect(v).toMatchObject({ status: 401, error: 'invalid_token' });
    expect(
      evaluateDelegatedToken(token({ act: OPS_API_ACT, cnf: { jkt: 'abc' } }), { ...policy, supportedCnfMethods: ['jkt'] }),
    ).toMatchObject({ ok: true });
  });
});

describe('delegationFailureResponse', () => {
  it('carries the error code only — no actor detail in the challenge or body (§8.1)', () => {
    const r = delegationFailureResponse(
      { ok: false, status: 403, error: 'actor_unauthorized', reason: 'actor spiffe://x may not act here' },
      { realm: 'ops-api', resource_metadata: undefined },
    );
    expect(r).toEqual({
      status: 403,
      challenge: 'Bearer realm="ops-api", error="actor_unauthorized"',
      body: { error: 'actor_unauthorized' },
    });
  });
});
