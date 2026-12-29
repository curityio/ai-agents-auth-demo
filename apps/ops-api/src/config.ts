import { demoWorkloadActor, SPIRE_ACTOR_NAMESPACE, type ActorPolicy } from '@ai-agents-demo/auth-curity';

export interface Config {
  port: number;
  curityIssuer: string;
  curityJwksUri: string;
  expectedAudience: string;
  requiredScopes: string[];
  /**
   * OAuth Actor Profile §8.2: the actor policy. Only the OUTERMOST actor is a
   * principal — `mcp-ops`, the one workload that exchanges to ops-api. The rest of
   * the chain (agentgateway ▸ agent-specialist ▸ agent-copilot) is prior-actor
   * context: logged, never matched (§3.6.1).
   */
  actorPolicy: ActorPolicy;
  /** Target namespace for restart actions. RBAC further enforces this. */
  targetNamespace: string;
  /** RFC 9470: minimum `acr` the leaf token must carry (defense in depth — mcp-ops checks first). */
  requiredAcr: string;
  /** RFC 9728 doc URL echoed in a step-up challenge. */
  resourceMetadataUrl: string;
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

export function loadConfig(): Config {
  return {
    port: Number(process.env.PORT ?? 8083),
    curityIssuer: required('CURITY_ISSUER'),
    curityJwksUri: required('CURITY_JWKS_URI'),
    expectedAudience: process.env.EXPECTED_AUDIENCE ?? 'ops-api',
    requiredScopes: (process.env.REQUIRED_SCOPES ?? 'ops:write').split(/\s+/).filter(Boolean),
    actorPolicy: {
      allowedActors: [demoWorkloadActor('mcp', 'mcp-ops')],
      trustedActorIssuers: [SPIRE_ACTOR_NAMESPACE],
    },
    targetNamespace: process.env.TARGET_NAMESPACE ?? 'prod',
    requiredAcr: process.env.REQUIRED_ACR ?? 'mfa',
    resourceMetadataUrl:
      process.env.RESOURCE_METADATA_URL ??
      'https://ops-api.localtest.me/.well-known/oauth-protected-resource',
  };
}
