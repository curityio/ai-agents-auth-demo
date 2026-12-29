import type { Request, Response, NextFunction } from 'express';
import {
  CurityAuthError,
  verifyJwt,
  decorateSpanWithIdentity,
  evaluateDelegatedToken,
  delegationFailureResponse,
  type VerifiedJwt,
} from '@ai-agents-demo/auth-curity';
import type { Config } from './config.js';

export type AuthedRequest = Request & { caller?: VerifiedJwt };

export function authMiddleware(cfg: Config) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const authz = req.header('authorization');
    if (!authz || !authz.toLowerCase().startsWith('bearer ')) {
      res
        .status(401)
        .set('www-authenticate', `Bearer realm="${cfg.expectedAudience}"`)
        .json({ error: 'invalid_token', error_description: 'missing Bearer token' });
      return;
    }
    const token = authz.slice('bearer '.length).trim();
    try {
      const verified = await verifyJwt(token, {
        issuer: cfg.curityIssuer,
        audience: cfg.expectedAudience,
        jwksUri: cfg.curityJwksUri,
      });
      decorateSpanWithIdentity(verified);

      // 1. Delegation (OAuth Actor Profile §8.1/§8.2, docs/actor-profile.md): `act`
      //    required and conforming (iss + sub on every hop, depth limit) → else 401
      //    invalid_token; the OUTERMOST actor (iss, sub) must be mcp-inspect → else 403
      //    actor_unauthorized. Both read paths (copilot direct, specialist remediating)
      //    end in mcp-inspect; what lies beneath it is prior-actor context — audit only.
      const delegation = evaluateDelegatedToken(verified.payload, cfg.actorPolicy);
      if (!delegation.ok) {
        console.warn(JSON.stringify({ msg: 'delegation rejected', service: 'inspect-api', error: delegation.error, reason: delegation.reason }));
        const r = delegationFailureResponse(delegation, { realm: cfg.expectedAudience });
        res.status(r.status).set('www-authenticate', r.challenge).json(r.body);
        return;
      }

      // 2. Required scope — the SUBJECT's authority (§8.2's other half).
      const missing = cfg.requiredScopes.filter((s) => !verified.scopes.has(s));
      if (missing.length > 0) {
        res
          .status(403)
          .set('www-authenticate', `Bearer error="insufficient_scope", scope="${missing.join(' ')}"`)
          .json({ error: 'insufficient_scope', missing_scopes: missing });
        return;
      }

      // No acr gate — the read path is unprivileged (matches mcp-inspect).
      (req as AuthedRequest).caller = verified;
      next();
    } catch (e: unknown) {
      if (e instanceof CurityAuthError) {
        res
          .status(401)
          .set('www-authenticate', `Bearer error="${e.code}", error_description="${e.message}"`)
          .json({ error: e.code, error_description: e.message });
        return;
      }
      console.error('[inspect-api/auth-middleware] unexpected error', e);
      res.status(500).json({ error: 'server_error' });
    }
  };
}
