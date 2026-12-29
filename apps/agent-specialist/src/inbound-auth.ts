import {
  CurityAuthError,
  decorateSpanWithIdentity,
  demoWorkloadActor,
  evaluateDelegatedToken,
  SPIRE_ACTOR_NAMESPACE,
  verifyJwt,
  type ActorPolicy,
} from '@ai-agents-demo/auth-curity';
import type { Config } from './config.js';

/**
 * OAuth Actor Profile §8.2 for the A2A endpoint: the only party that may delegate a
 * remediation to the specialist is the copilot. The inbound `aud=agent-specialist`
 * token's OUTERMOST actor must therefore be agent-copilot; anything beneath it would
 * be prior-actor context (today there is nothing beneath it).
 */
export const A2A_ACTOR_POLICY: ActorPolicy = {
  allowedActors: [demoWorkloadActor('agents', 'agent-copilot')],
  trustedActorIssuers: [SPIRE_ACTOR_NAMESPACE],
};

/**
 * Verify the A2A caller's bearer: signature, iss, aud (Curity), then evaluate it as a
 * delegated request (docs/actor-profile.md §8.1). Errors carry the OAuth code only —
 * actor detail goes to the log, never to the caller (§8.1).
 */
export async function verifyA2aBearer(
  cfg: Pick<Config, 'curityIssuer' | 'curityJwksUri' | 'expectedAudience'>,
  bearer: string,
): Promise<{ sub: string }> {
  let verified;
  try {
    verified = await verifyJwt(bearer, {
      issuer: cfg.curityIssuer,
      audience: cfg.expectedAudience,
      jwksUri: cfg.curityJwksUri,
    });
  } catch (e) {
    // Surface the OAuth error code to the JSON-RPC layer.
    if (e instanceof CurityAuthError) throw new Error(`${e.code}: ${e.message}`);
    throw e;
  }
  decorateSpanWithIdentity(verified);
  const delegation = evaluateDelegatedToken(verified.payload, A2A_ACTOR_POLICY);
  if (!delegation.ok) {
    console.warn(
      JSON.stringify({
        msg: 'delegation rejected',
        service: 'agent-specialist',
        error: delegation.error,
        reason: delegation.reason,
      }),
    );
    throw new Error(delegation.error);
  }
  return { sub: String(verified.payload.sub ?? 'unknown') };
}
