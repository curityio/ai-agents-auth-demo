import { demoWorkloadActor, SPIRE_ACTOR_NAMESPACE, type ActorPolicy } from '@ai-agents-demo/auth-curity';

export interface Config {
  port: number;
  curityIssuer: string;
  curityJwksUri: string;
  expectedAudience: string;
  requiredScopes: string[];
  /**
   * OAuth Actor Profile §8.2: the actor policy. Only the OUTERMOST actor is a
   * principal — `mcp-inspect`, the one workload that exchanges to inspect-api, on
   * both read paths (copilot direct, or the specialist while remediating). The rest
   * of the chain is prior-actor context: logged, never matched (§3.6.1).
   */
  actorPolicy: ActorPolicy;
  /** Default namespace for list/logs. RBAC further enforces this. */
  targetNamespace: string;
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

export function loadConfig(): Config {
  return {
    port: Number(process.env.PORT ?? 8084),
    curityIssuer: required('CURITY_ISSUER'),
    curityJwksUri: required('CURITY_JWKS_URI'),
    expectedAudience: process.env.EXPECTED_AUDIENCE ?? 'inspect-api',
    requiredScopes: (process.env.REQUIRED_SCOPES ?? 'inspect:read').split(/\s+/).filter(Boolean),
    actorPolicy: {
      allowedActors: [demoWorkloadActor('mcp', 'mcp-inspect')],
      trustedActorIssuers: [SPIRE_ACTOR_NAMESPACE],
    },
    targetNamespace: process.env.TARGET_NAMESPACE ?? 'prod',
  };
}
