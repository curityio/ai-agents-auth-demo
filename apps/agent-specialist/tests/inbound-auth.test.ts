import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@ai-agents-demo/auth-curity', async () => ({
  ...(await vi.importActual<typeof import('@ai-agents-demo/auth-curity')>('@ai-agents-demo/auth-curity')),
  verifyJwt: vi.fn(),
  decorateSpanWithIdentity: () => {},
}));

import { verifyJwt, CurityAuthError } from '@ai-agents-demo/auth-curity';
import { verifyA2aBearer } from '../src/inbound-auth.js';

const cfg = {
  curityIssuer: 'https://curity.localtest.me/oauth/v2/oauth-anonymous',
  curityJwksUri: 'https://curity.localtest.me/oauth/v2/oauth-anonymous/jwks',
  expectedAudience: 'agent-specialist',
};
const NS = 'https://oidc-discovery.demo.curity.local';
const COPILOT = 'spiffe://demo.curity.local/ns/agents/sa/agent-copilot';
const resolve = (payload: Record<string, unknown>) =>
  vi.mocked(verifyJwt).mockResolvedValueOnce({ payload, protectedHeader: { alg: 'RS256' }, scopes: new Set() });

describe('verifyA2aBearer (OAuth Actor Profile §8.1/§8.2)', () => {
  beforeEach(() => {
    vi.mocked(verifyJwt).mockReset();
  });

  it('accepts a token delegated by the copilot', async () => {
    resolve({ sub: 'alice', act: { sub: COPILOT, iss: NS, sub_profile: 'ai_agent' } });
    await expect(verifyA2aBearer(cfg, 'tok')).resolves.toEqual({ sub: 'alice' });
  });

  it('refuses a token with no act — the specialist only acts on delegation', async () => {
    resolve({ sub: 'alice' });
    await expect(verifyA2aBearer(cfg, 'tok')).rejects.toThrow(/^invalid_token$/);
  });

  it('refuses a non-conforming act (no iss)', async () => {
    resolve({ sub: 'alice', act: { sub: COPILOT } });
    await expect(verifyA2aBearer(cfg, 'tok')).rejects.toThrow(/^invalid_token$/);
  });

  it('refuses any outermost actor other than the copilot, without naming it', async () => {
    resolve({ sub: 'alice', act: { sub: 'spiffe://demo.curity.local/ns/mcp/sa/agentgateway', iss: NS } });
    await expect(verifyA2aBearer(cfg, 'tok')).rejects.toThrow(/^actor_unauthorized$/);
  });

  it('surfaces a verification failure with its OAuth code', async () => {
    vi.mocked(verifyJwt).mockRejectedValueOnce(new CurityAuthError('expired', 'expired_token'));
    await expect(verifyA2aBearer(cfg, 'tok')).rejects.toThrow(/^expired_token: expired$/);
  });
});
