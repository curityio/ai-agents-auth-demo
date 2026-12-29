# OAuth Actor Profile for Delegation — condensed for this demo

Source: `draft-ietf-oauth-actor-profile-00` (K. McGuinness, 18 Dec 2026), kept as
`actor-profile.txt` in the repo root. This is a **condensed reading** of the parts
this demo uses: RFC 8693 token exchange of **JWT access tokens** with a **workload
identity credential** (SPIFFE JWT-SVID) as `actor_token`, JWT access-token output,
and resource-server validation. Removed: page furniture, Transaction Tokens / TTS,
JWT assertion grants (ID-JAG, `jwt-bearer`/`jwt-dpop` redemption, replay rules),
ID-token and refresh-token subject tokens, JWT client assertions and JWT access
tokens as `actor_token`, token introspection, omission of prior actors,
self-issued grants, companion profiles, IANA, references and the appendix
examples. Section numbers refer to the draft. The last section maps each rule to
the code that implements it.

## Terms (§2)

- **Subject**: top-level `sub`, the principal whose authorization is exercised.
- **Actor**: a party acting for the subject. The **outermost** `act` object is the
  current actor, the one that makes the request. Nested `act` objects are **prior
  actors**, ordered from most recent to earliest.
- **Delegation chain**: the nested `act` objects. A **hop** is one `act` object;
  **depth** is the number of hops.
- **Presenter**: the token's current holder. For a delegated token, this is the
  outermost actor.
- **Presenter rebind**: a token exchange in which a new actor (for example, from
  an `actor_token`) becomes the presenter of the issued token.

## Profile invariants (§3.2)

| Claim | Meaning |
|---|---|
| top-level `sub` | subject whose authorization is exercised |
| outermost `(act.iss, act.sub)` | canonical identifier of the current actor |
| inner `act` objects | prior actors, most recent → earliest |
| `client_id`, `azp` | OAuth client identity (**never** the actor) |
| top-level `cnf` | the current presenter's key binding |

If `(act.iss, act.sub)` identifies the same entity as the token's `(iss, sub)`,
consumers MUST NOT infer delegation.

## Actor object (§3.4)

```
act-object = {
  "sub"           : StringOrURI,   ; REQUIRED: actor identifier
  "iss"           : StringOrURI,   ; REQUIRED: namespace in which act.sub was assigned/asserted
  ? "sub_profile" : string,        ; OPTIONAL: space-delimited entity types, e.g. "ai_agent"
  ? "act"         : act-object,    ; prior actor
  * other members                  ; extension: ignored unless understood, copied unchanged
}
```

- `act.iss` is the **identifier namespace** of `act.sub`. It is NOT the current
  token's issuer, a credential issuer or a hop-provenance marker, although these
  can coincide.
- `sub_profile`: a recipient MUST NOT assume an entity type when the value is
  absent or unrecognized. A top-level `sub_profile` classifies only the top-level `sub`.
- `client_profile` MUST NOT appear in an `act` object. Recipients may ignore or
  reject it, but must never treat it as a classification.
- An `act` object **without `iss` conforms to RFC 8693 but not to this profile.**
  When conformance is required, recipients MUST reject it. An AS MUST NOT add `iss`
  to an inherited actor, MUST NOT drop the inbound `act`, and MUST NOT carry a
  nonconforming chain into a conforming output.

## Identifier reconciliation (§3.5)

Identifiers from different claims or namespaces denote the same entity only when
**configured mapping rules** say so. String similarity does not count. When
equivalence is required but cannot be established, reject.

## Delegation chains (§3.6)

- A token that represents delegation MUST carry a conforming `act`; otherwise the
  issuer MUST omit `act`. Do not infer delegation from `client_id`/`azp` or from
  `sub != client_id`.
- In token exchange, a **new actor** is established only by (a) a validated direct
  actor credential presented as `actor_token`, which names the actor in its
  top-level `sub`, or (b) the authenticated client on the `may_act` path. A grant,
  consent, `may_act` or policy rule can **authorize** an actor, but only after its
  identity has been established.

### Validate the inbound chain (§3.6.1)

1. Validate the carrier token first.
2. Outermost `act.sub` must be present.
3. Local policy must trust the token issuer to assert `(act.iss, act.sub)`.
4. Set and **enforce a local maximum depth** of visible `act` objects. Depth 1 is
   the minimum; multi-hop deployments SHOULD support at least 4. Recipients MUST
   reject an over-limit token.
5. **Inner actors are prior-actor context only.** They are kept for audit and
   are informational (RFC 8693 §4.1). **No AS or RS uses them in an
   access-control decision**, including scope determination. Structural rules
   (depth, actor-object requirements) still apply to every object.
6. Inner objects are endorsed only by the carrier token's signature and MUST NOT
   be treated as independently authenticated.

### Determine the output chain (§3.6.2) — first matching row wins

| Request | Delegation check | Issued `act` |
|---|---|---|
| New actor whose `(iss, sub)` **exactly** equals the inbound outermost actor | MUST confirm the actor may act for `sub` | inbound chain, **unchanged** (no duplicate hop) |
| Any other new actor | MUST confirm the actor may act for `sub` | new outermost object, inbound chain nested beneath |
| No new actor, inbound chain present | SHOULD evaluate | inbound chain, unchanged |
| No new actor, no chain | none | no `act` |

- If the relationship is prohibited or cannot be confirmed → **`actor_unauthorized`**.
- Inherited actor objects and their members are preserved **byte-for-byte**.
- If adding the new actor would exceed the depth limit → `invalid_request`. The AS
  MUST NOT silently truncate.

## Sender constraint (§3.7)

The top-level `cnf` identifies the **current presenter**, which is the outermost
actor. With DPoP, `cnf.jkt` MUST be that actor's key. The AS/RS MUST validate
proof of possession against it. A recipient MUST NOT treat a token carrying a
`cnf` it cannot validate as a bearer token. On presenter rebind, the subject
token's binding is superseded.

## Token exchange processing (§5), subset used here

1. **Validate each input.** On failure → `invalid_request`.
   - *JWT access token `subject_token` (§5.1.2)*: RFC 9068 validation. Local
     policy trusts its issuer for its delegation chain, and the requester may use
     a subject token with that `aud`.
   - *Workload identity credential `actor_token` (§5.2.2)*: validate per its spec.
     Issuer trust check: local policy trusts its issuer for the workload's identity.
2. **Actor-token rules (§5.2)** for every actor-token type:
   1. Its top-level `sub` names the acting party. **If it carries `act` → `invalid_request`.**
   2. The new outermost `act.sub` = its `sub`. `act.iss` = its namespace: for a
      workload identity credential, **its `iss`, or its trust domain when `iss` is absent**.
   3. If the subject token carries a chain, the new actor becomes outermost and
      the presenter.
3. **Presenter (§5.4)**: an `actor_token` means **presenter rebind**. A
   sender-constrained output is bound to the *new* presenter's proven key. The
   subject token's binding requires no proof from the prior presenter.
4. **Scope**: the effective scope MUST NOT exceed the subject token's scope.

### `may_act` (§5.3)

- `may_act` may **satisfy the delegation-authorization check**. It is never itself
  the source of actor identity, and it **MUST NOT be propagated** into an output token.
- Preconditions: the subject-token issuer is trusted to assert it, and its
  canonical identifier matches the derived actor under §3.5.
- **Canonical `may_act` identifier = `(may_act.iss, may_act.sub)` when `may_act.iss`
  is present, else `(subject_token.iss, may_act.sub)`.** If `may_act.iss` is
  present but not a valid StringOrURI, do not use the claim and do not fall back.
- With an `actor_token`, `may_act` MUST NOT override the derived actor. When
  `may_act` is absent or unusable, use another independent delegation basis
  (pre-registered grant, consent, policy rule).

## Issuance (§6.1, §6.2, §6.4)

- Preserve the subject. Do not translate `sub` into another namespace.
- Derive `act` per §3.6.
- `sub_profile`: a carried top-level value classifies only `sub`, and unrecognized
  values are preserved. An issuer that processes classification MUST validate
  inbound values (top level and every inherited actor) for syntax, MUST reject a
  top-level or outermost-actor value its allowed set disallows, and preserves the
  rest.
- `cnf` on a delegated exchange output follows §5.4.
- Issue for every requested audience, or fail with `invalid_target`.
- **Effective scope (§6.2)**: if narrowing leaves no scope → `invalid_scope`.
  Actor-based categorical denial → `actor_unauthorized`.
- **JWT access token output (§6.4)**: RFC 9068 token (incl. `client_id`) carrying a
  conforming `act`.

## Resource server processing (§8.1, §8.1.1, §8.2)

A token that carries `act` is evaluated **as delegated**, and so is any request
subject to a *delegated-access requirement* (then a token without `act` fails).
For a delegated evaluation the RS MUST:

1. Validate the token (and any presenter proof). Verify that the issuer is
   trusted to convey its claims.
2. **Reject a token without `act`. Reject a visible chain exceeding the depth
   limit.** Where conformance is required, apply §3.4 to **every visible actor
   object** (`iss` and `sub` present).
3. Identify the subject and the **outermost actor** `(act.iss, act.sub)`.
4. **Actor authorization (§8.2)**: only `sub` and the outermost actor are
   principals. The RS checks that the subject has authority (scope, roles) **and**
   that the outermost actor may exercise it for the subject. **Inner actors may be
   used for audit only.** For security-sensitive access, enforce the pair on every
   request.

Token checks (§8.1.1): `typ`, signature, `iss`, `aud`, `exp` per RFC 9068. With a
top-level `cnf.jkt`, validate the DPoP proof. A token with no `cnf` is bearer, and
a `cnf` with only unsupported methods fails validation.

| Failure | Response |
|---|---|
| invalid token, **missing required actor info**, **excessive depth**, nonconforming actor object | **401 `invalid_token`** |
| DPoP proof failure | 401 per RFC 9449 |
| failed identifier reconciliation or **actor authorization** | **403 `actor_unauthorized`** (never `insufficient_scope` for actor-policy denials) |

The RS MUST NOT expose actor-specific rejection details beyond the error code
outside its trust domain, including in `error_description`.

## Errors at the AS (§9)

| Code | When |
|---|---|
| `invalid_request` | malformed request; on token exchange, **any input-validation failure** (bad `subject_token`/`actor_token`, nonconforming `act`, depth exceeded, actor token carrying `act`) |
| `invalid_scope` | no effective scope remains (non-actor cause) |
| `actor_unauthorized` | actor policy prohibits the request, rejects the actor type, or cannot confirm the required delegation relationship |
| `invalid_target` | cannot issue for every requested audience, or cannot meet `actor_profile_required` |

Precedence when several checks fail: (1) client authentication / proof errors,
(2) input-validation and other `invalid_request`, (3) `invalid_target`,
`actor_unauthorized`, `invalid_scope`.

## Metadata (§10)

- AS metadata (RFC 8414): `actor_profile_token_exchange` {
  `subject_token_types_supported`, `actor_token_types_supported`,
  `requested_token_types_supported` }. Optional.
- Protected Resource Metadata (RFC 9728): **`actor_profile_required: true`**. Delegated
  access to the resource requires conforming actor information. An AS that knows
  this MUST NOT issue a nonconforming delegated token for that resource
  (`invalid_target`).
- When a delegated request carries `act.sub_profile`, its value SHOULD come from the
  AS's `entity_profiles_supported.actor`, when that metadata is available.

## Security notes used here (§13)

- **Confused deputy (§13.3)**: an RS that evaluates only `sub` when `act` is present
  is exposed. Authorize the `(subject, actor)` pair.
- **Actor identity rotation (§13.10)**: `act.sub` should be a durable identifier,
  never a key thumbprint. SPIFFE IDs qualify.
- **Delegation chain integrity (§13.1)**: inner `act` objects are not re-signed per
  hop. Chain integrity rests on the carrier token's signature and the AS's
  issuance rules.

---

## How this demo implements it

The table below maps each rule to the code that implements it. Known deviations
are at the end.

| Rule | Where |
|---|---|
| `act.iss` on every actor object (§3.4); `act.iss` = SVID `iss` (§5.2 rule 2) | `k8s/curity/procedures/token-exchange.js` `newActorObject()`; SPIRE issuer pinned in `k8s/spire/values.yaml` (`global.spire.jwtIssuer`) |
| `act.sub_profile` (`ai_agent` / `service`) on actors the AS creates; top-level `sub_profile=user` | `token-exchange.js` `ACTOR_SUB_PROFILE`; `authorization-code.js` |
| Inbound chain validation: `iss`+`sub` on every hop, trusted actor namespace, depth ≤ 4, `sub_profile` syntax (§3.6.1, §6.1) | `token-exchange.js` `validateInboundChain()` |
| Actor token carrying `act` → `invalid_request` (§5.2 rule 1); SVID issuer trust check (§5.2.2) | `token-exchange.js` `verifySpiffeSvid()` |
| Output chain table: same actor ⇒ chain unchanged, else nest; depth overflow → `invalid_request` (§3.6.2) | `token-exchange.js` step 7 |
| `may_act` canonical `(iss, sub)`; mismatch → `actor_unauthorized`; never propagated (§5.3) | `token-exchange.js` `mayActCanonical()`; `authorization-code.js` stamps `may_act.iss` |
| RS: `act` required, depth limit, conforming objects, trusted actor namespace, unsupported `cnf` ⇒ 401 `invalid_token`; outermost-actor authorization ⇒ 403 `actor_unauthorized`; inner actors audit-only (§8.1, §8.2) | `packages/auth-curity/src/actor-profile.ts` `evaluateDelegatedToken()`, used by `inspect-api`, `ops-api`, `mcp-inspect`, `mcp-ops`, and `agent-specialist` (`src/inbound-auth.ts`, A2A) |
| Gateway as RS: `act` required/conforming, depth ≤ 4, outermost-actor allow-list per route | `k8s/workloads/agentgateway-config.yaml` `authorization` rules |
| `actor_profile_required: true` in PRM (§10.2) | `agentgateway-config.yaml` (`actorProfileRequired`), `apps/mcp-*/src/protected-resource-metadata.ts` |
| `actor_unauthorized` surfaced to agents | `packages/auth-curity/src/exchange.ts` `ERROR_MAP`, `errors.ts` |

### Known deviations

- **Gateway error shape.** agentgateway's `authorization` policy can only answer a
  bare `403`; §8.1 asks for `401 invalid_token` on a non-conforming `act`. The
  gateway rules are a first line; the MCP servers behind it answer per spec.
- **Precedence residual (§9).** Curity checks scope narrowing before the actor
  SVID's signature (web-service clients only exist on the initialized context), so a
  request with both a forged SVID and a bad scope reports `invalid_scope`. Every
  structural actor-token check (`act` present, decodable) still runs first.
- **AS metadata.** Curity's discovery document cannot be extended with
  `actor_profile_token_exchange` (§10.1) from a token procedure.
- **`typ: at+jwt`.** Not changed — the profile relies on RFC 9068 for access token
  format, which is out of this change's scope.
