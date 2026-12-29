import { demoWorkloadActor, SPIRE_ACTOR_NAMESPACE, type ActorPolicy } from '@ai-agents-demo/auth-curity';

export interface Config {
  port: number;
  curityIssuer: string;
  curityJwksUri: string;
  expectedAudience: string;
  requiredScopes: string[];
  /** RFC 9728 document URL, advertised in `WWW-Authenticate` on scope challenges. */
  resourceMetadataUrl: string;
  /**
   * OAuth Actor Profile §8.2: the actor policy. Only the OUTERMOST actor is a
   * principal — `agentgateway`, which fronts every MCP call.
   */
  actorPolicy: ActorPolicy;
  // mcp-inspect is also a confidential client (exchange to inspect-api).
  curityTokenEndpoint: string;
  clientId: string;
  clientSecret: string;
  inspectApiBaseUrl: string;
  inspectApiAudience: string;
  inspectApiScope: string;
  targetNamespace: string;
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

export function loadConfig(): Config {
  return {
    port: Number(process.env.PORT ?? 8080),
    curityIssuer: required('CURITY_ISSUER'),
    curityJwksUri: required('CURITY_JWKS_URI'),
    expectedAudience: process.env.EXPECTED_AUDIENCE ?? 'mcp-inspect',
    requiredScopes: (process.env.REQUIRED_SCOPES ?? 'inspect:read').split(/\s+/).filter(Boolean),
    // The agentgateway route's RFC 9728 document: this server has no public host
    // of its own, so its 401 challenges point where a client can actually go.
    resourceMetadataUrl:
      process.env.RESOURCE_METADATA_URL ??
      'https://mcp-gateway.localtest.me/.well-known/oauth-protected-resource/inspect/mcp',
    // The outermost actor calling mcp-inspect is the agentgateway — all agent
    // traffic is fronted by it. The agent(s) beneath it (copilot, or specialist ▸
    // copilot) are prior-actor context, audit only (Actor Profile §3.6.1, §8.2).
    actorPolicy: {
      allowedActors: [demoWorkloadActor('mcp', 'agentgateway')],
      trustedActorIssuers: [SPIRE_ACTOR_NAMESPACE],
    },
    curityTokenEndpoint: required('CURITY_TOKEN_ENDPOINT'),
    clientId: process.env.CURITY_CLIENT_ID ?? 'mcp-inspect',
    clientSecret: required('CURITY_CLIENT_SECRET'),
    inspectApiBaseUrl: required('INSPECT_API_URL'),
    inspectApiAudience: process.env.INSPECT_API_AUDIENCE ?? 'inspect-api',
    inspectApiScope: process.env.INSPECT_API_SCOPE ?? 'inspect:read',
    targetNamespace: process.env.TARGET_NAMESPACE ?? 'prod',
  };
}
