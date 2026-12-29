/**
 * Resource-server processing of delegated tokens per the OAuth Actor Profile for
 * Delegation (draft-ietf-oauth-actor-profile; condensed in docs/actor-profile.md).
 *
 * The rules every resource server in the demo shares, owned once here:
 *
 *  - A delegated token MUST carry `act`; every VISIBLE actor object MUST carry a
 *    StringOrURI `sub` and `iss` (§3.4); the chain MUST NOT exceed the local depth
 *    limit (§3.6.1). Any of these failing is `401 invalid_token` (§8.1.1).
 *  - The token issuer must be trusted to assert the outermost actor's namespace
 *    (§3.6.1 step 2 / §8.1 step 1) — also `invalid_token`.
 *  - A top-level `cnf` this RS cannot validate is NOT downgraded to bearer (§3.7).
 *  - **Only the subject and the OUTERMOST actor `(act.iss, act.sub)` are principals
 *    in the authorization decision** (§8.2). Inner actors are prior-actor context:
 *    returned for audit, never matched. Failing the actor check is
 *    `403 actor_unauthorized` — never `insufficient_scope` (§8.1.1).
 *
 * The subject's own authority (scope, roles, acr) stays with each RS's middleware.
 */

/** Local maximum on visible `act` objects (§3.6.1). The deepest chain the demo mints. */
export const DEFAULT_MAX_ACT_DEPTH = 4;

/**
 * Namespace of every workload actor: SPIRE's JWT-SVID issuer, which the Curity
 * exchange procedure copies into `act.iss` (§5.2 rule 2). Pinned in
 * k8s/spire/values.yaml (`global.spire.jwtIssuer`).
 */
export const SPIRE_ACTOR_NAMESPACE = 'https://oidc-discovery.demo.curity.local';

/** The canonical actor identifier (§3.2): the `(act.iss, act.sub)` pair. */
export interface ActorId {
  iss: string;
  sub: string;
}

/** One visible hop, outermost first. */
export interface ActorHop extends ActorId {
  subProfile?: string;
}

export interface ActorPolicy {
  /** Outermost actors permitted to exercise the subject's authority here (§8.2). */
  allowedActors: ActorId[];
  /** Actor namespaces the token issuer is trusted to assert (§3.6.1). */
  trustedActorIssuers: string[];
  /** Defaults to {@link DEFAULT_MAX_ACT_DEPTH}. */
  maxDepth?: number;
  /**
   * `cnf` confirmation members this RS can validate. Default: none — every RS that
   * uses this helper is a bearer-only endpoint, so a bound token fails (§3.7).
   */
  supportedCnfMethods?: string[];
}

export type DelegationVerdict =
  | {
      ok: true;
      /** The current actor — the only actor principal (§8.2). */
      outermost: ActorHop;
      /** Every visible hop outermost → innermost. Prior actors are audit-only. */
      chain: ActorHop[];
    }
  | {
      ok: false;
      status: 401 | 403;
      error: 'invalid_token' | 'actor_unauthorized';
      /** Server-side detail for logs/spans. MUST NOT be sent outside the trust domain (§8.1). */
      reason: string;
    };

/** RFC 7519 StringOrURI: non-empty; a value containing ':' must be a URI. */
export function isStringOrUri(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0) return false;
  return !v.includes(':') || /^[A-Za-z][A-Za-z0-9+.-]*:\S+$/.test(v);
}

/**
 * Parse a nested `act` claim into its visible hops, outermost first, checking the
 * structural rules that apply to EVERY hop (§3.4, §3.6.1). Never authorizes.
 */
export function parseActorChain(
  act: unknown,
  maxDepth: number = DEFAULT_MAX_ACT_DEPTH,
): { ok: true; chain: ActorHop[] } | { ok: false; reason: string } {
  const chain: ActorHop[] = [];
  let node: unknown = act;
  while (node !== undefined && node !== null) {
    if (typeof node !== 'object' || Array.isArray(node)) {
      return { ok: false, reason: `act at depth ${chain.length + 1} is not an object` };
    }
    if (chain.length + 1 > maxDepth) {
      return { ok: false, reason: `act chain exceeds the maximum depth of ${maxDepth}` };
    }
    const o = node as Record<string, unknown>;
    if (!isStringOrUri(o.sub)) {
      return { ok: false, reason: `act at depth ${chain.length + 1} has no valid sub` };
    }
    if (!isStringOrUri(o.iss)) {
      return {
        ok: false,
        reason: `act at depth ${chain.length + 1} has no valid iss (not actor-profile conformant)`,
      };
    }
    if (o.sub_profile !== undefined && typeof o.sub_profile !== 'string') {
      return { ok: false, reason: `act at depth ${chain.length + 1} has a non-string sub_profile` };
    }
    chain.push({
      iss: o.iss,
      sub: o.sub,
      ...(typeof o.sub_profile === 'string' ? { subProfile: o.sub_profile } : {}),
    });
    node = o.act;
  }
  return { ok: true, chain };
}

/**
 * Evaluate a verified JWT access-token payload as a delegated request (§8.1) and
 * authorize its outermost actor (§8.2). Call AFTER signature/iss/aud/exp checks.
 * Every RS here has a delegated-access requirement, so a token without `act` fails.
 */
export function evaluateDelegatedToken(
  payload: Record<string, unknown>,
  policy: ActorPolicy,
): DelegationVerdict {
  const invalid = (reason: string): DelegationVerdict => ({
    ok: false,
    status: 401,
    error: 'invalid_token',
    reason,
  });

  // §3.7 / §8.1.1: a confirmation method this RS cannot validate fails validation.
  const cnf = payload.cnf;
  if (cnf !== undefined && cnf !== null) {
    const supported = policy.supportedCnfMethods ?? [];
    const methods = typeof cnf === 'object' ? Object.keys(cnf as object) : [];
    if (!methods.some((m) => supported.includes(m))) {
      return invalid(`token is sender-constrained (cnf: ${methods.join(',') || '?'}) and this resource cannot validate it`);
    }
  }

  if (payload.act === undefined || payload.act === null) {
    return invalid('act required: this resource accepts delegated access only');
  }
  const parsed = parseActorChain(payload.act, policy.maxDepth ?? DEFAULT_MAX_ACT_DEPTH);
  if (!parsed.ok) return invalid(parsed.reason);
  const outermost = parsed.chain[0]!;

  // §3.2: an actor identical to the token's own (iss, sub) is no delegation at all.
  if (outermost.iss === payload.iss && outermost.sub === payload.sub) {
    return invalid('act names the subject itself; no delegation is represented');
  }
  if (!policy.trustedActorIssuers.includes(outermost.iss)) {
    return invalid(`token issuer is not trusted to assert actors in namespace ${outermost.iss}`);
  }

  // §8.2: may THIS actor exercise the subject's authority here? Exact (iss, sub)
  // match — identifiers are only equivalent through configured rules (§3.5).
  const allowed = policy.allowedActors.some(
    (a) => a.iss === outermost.iss && a.sub === outermost.sub,
  );
  if (!allowed) {
    return {
      ok: false,
      status: 403,
      error: 'actor_unauthorized',
      reason: `actor ${outermost.sub} (${outermost.iss}) may not act here`,
    };
  }
  return { ok: true, outermost, chain: parsed.chain };
}

/** SPIFFE ID of a demo workload, as the actor id the exchange procedure stamps. */
export function demoWorkloadActor(ns: string, sa: string): ActorId {
  return { iss: SPIRE_ACTOR_NAMESPACE, sub: `spiffe://demo.curity.local/ns/${ns}/sa/${sa}` };
}

/**
 * The `WWW-Authenticate` value + JSON body for a failed verdict. Per §8.1 the RS
 * MUST NOT expose actor-specific detail beyond the error code, so neither carries
 * the reason (log it instead). Extra challenge params (realm, resource_metadata)
 * are appended verbatim.
 */
export function delegationFailureResponse(
  verdict: Extract<DelegationVerdict, { ok: false }>,
  challengeParams: Record<string, string | undefined> = {},
): { status: 401 | 403; challenge: string; body: { error: string } } {
  const params: Record<string, string | undefined> = { ...challengeParams, error: verdict.error };
  const parts = Object.entries(params)
    .filter((kv): kv is [string, string] => typeof kv[1] === 'string')
    .map(([k, v]) => `${k}="${v.replace(/"/g, "'")}"`);
  return {
    status: verdict.status,
    challenge: `Bearer ${parts.join(', ')}`,
    body: { error: verdict.error },
  };
}
