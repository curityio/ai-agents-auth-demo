# Design

Module-level technical reference for the implementation. Read
[`architecture.md`](architecture.md) first for the system overview; this
document covers *how each module is built*, its interfaces, and the decisions
behind it.

The repository is a pnpm + Turborepo monorepo. Two trees matter:

- **`apps/`** — deployable services (each has a `Dockerfile`).
- **`packages/`** — shared `@ai-agents-demo/*` libraries consumed by the apps.

```
apps/        web  agent-copilot  agent-specialist
             mcp-inspect  mcp-ops  inspect-api  ops-api  exchange-shim
packages/    auth-curity  spiffe  otel-bootstrap  a2a-helpers  agent-runtime
k8s/         curity  spire  istio  telemetry
             workloads (incl. agentgateway)  prod  kind
scripts/     bootstrap + smoke-test shell scripts
```

---

## 1. Shared packages

### `@ai-agents-demo/auth-curity`

The single owner of every "what Curity expects" rule. Nothing else in the repo
re-implements issuer/audience/JWKS logic.

| File | Exports | Responsibility |
|---|---|---|
| `verify.ts` | `verifyJwt(token, {issuer, audience, jwksUri})` → `VerifiedJwt` | Validates signature against cached JWKS, `iss`, `aud`, `exp` (with clock skew); returns the payload plus a parsed `scopes` Set. Surfaces the standard OIDC `acr` claim. |
| `oidc.ts` | `getOidcConfig(issuer)` | Fetches/normalizes the OIDC discovery document. |
| `exchange.ts` | `exchangeToken(params)` → `ExchangeTokenResult` | Performs the RFC 8693 call (see §3.1). Wraps it in an `auth.token_exchange` span. Client auth is a discriminated `clientAuth` — `basic` or `private_key_jwt`. |
| `cimd.ts` | `createCimdIdentity({privateKeyPkcs8Pem, clientId})` → `CimdIdentity` | For the ephemeral agents: derives the public JWK + `kid` (RFC 7638 thumbprint) from the PKCS8 key; produces the `metadataDocument()` + `jwks()` the agent self-hosts. |
| `identity-span.ts` | `buildIdentityAttributes()`, `decorateSpanWithIdentity()` | Pure builder + active-span stamp for the `auth.*` span attributes, including the flattened `act[]` chain. |
| `errors.ts` | `CurityAuthError`, `CurityAuthErrorCode` | Typed error with an OAuth-style `code`; maps Curity's wire errors (incl. its `access_denied`→`invalid_request` sanitization) back to clean codes. |
| `exchange-span.ts` | `buildExchangeAttributes()` | Pure builder for the `auth.exchange.*` attributes on the `auth.token_exchange` span (requested vs issued scope, audience, client, token endpoint split into `server.address`/`url.path`). Never records the tokens themselves. |
| `obo-log.ts` | `oboLog()`, `formatOboLog()`, `summarizeJwt()`, `activeTraceId()`, `flattenAct()` | The OBO log plane (`architecture.md` §7.1): renders the `RECEIVE`/`DISCOVER`/`EXCHANGE`/`CALL`/`DENY` blocks every service prints (`DISCOVER` on the agents' MCP hops only), stamped with the time and the active span's trace/span id. `formatOboLog` is pure (time and trace are parameters); `activeTraceId` is what the copilot puts on `/chat` responses for the Grafana deep link. `OBO_LOG=off` silences it. |

### `@ai-agents-demo/spiffe`

Reads SPIFFE JWT-SVIDs that the `spiffe-helper` sidecar materializes to disk.

| File | Exports | Responsibility |
|---|---|---|
| `svid-source.ts` | `SpiffeJwtSvidSource({audiences:[{audience, filePath}]})`, `.getSvid(aud)` | Reads + caches the compact JWT-SVID for a given audience; re-reads on rotation (5-min TTL). Used to obtain the `actor_token`. |
| `read-spiffe-id.ts` | `readSpiffeId(file)` | Synchronous `sub` extractor used by `otel-bootstrap` to set the `spiffe.id` resource attribute at SDK init. |

### `@ai-agents-demo/otel-bootstrap`

Boot-time OpenTelemetry wiring for the plain-Node services. Loaded via
`node --import @ai-agents-demo/otel-bootstrap`.

| File | Responsibility |
|---|---|
| `telemetry.ts` | NodeSDK + HTTP/fetch auto-instrumentation + OTLP/proto exporter + W3C tracecontext + baggage propagator — W3C only, on purpose (no B3: CLAUDE.md fact #29). |
| `resource.ts` | Builds the OTel `Resource`: `service.name`, `service.namespace`, and `spiffe.id` (read from the SVID file). |
| `instrumentation-config.ts` | Disables the `net`/`dns`/`fs` auto-instrumentations (connect-level noise) and attaches the span-naming hooks below to `http` and `undici`. |
| `span-names.ts` | `requestHook`s that rename auto-instrumented spans to `METHOD /path` in both directions (host stays in `server.address`), query dropped. The conventions' bare `POST` made every hop in a waterfall read alike; every path here is fixed, so the cardinality warning behind that convention does not apply. |

### `@ai-agents-demo/a2a-helpers`

Thin wrapper around agent-to-agent communication so the SDK shape is owned in
one place.

| File | Responsibility |
|---|---|
| `server.ts` | `createBearerUserBuilder()` / `bearerFromContext()` — verifies the inbound Bearer at the Express boundary of the `@a2a-js/sdk` server and exposes it to the executor as the A2A user. |
| `client.ts` | `createBearerAuthHandler()` — attaches the forwarded Bearer token to the `@a2a-js/sdk` client the copilot uses to call the specialist. |
| `step-up-error.ts` | Structured carrier for an RFC 9470 challenge so a downstream 401 survives the A2A boundary (the SDK otherwise swallows executor throws) — the challenge is **message-encoded**. |

### `@ai-agents-demo/agent-runtime`

Shared LLM-agent plumbing consumed by **both** agents, so the model-provider
wiring, the MCP→tool adapter and the MCP client's authorization discovery live in
one place. `agent-copilot` reaches it through thin wrappers (its `llm.ts` and
`mcp-client.ts`); `agent-specialist` imports it directly.

| File | Exports | Responsibility |
|---|---|---|
| `llm.ts` | `buildLlm(cfg, opts?)` | Builds a single OpenAI-compatible Vercel AI SDK model pointed at agentgateway's `/llm` route; requires a per-request `opts.accessToken`. There is exactly ONE path — no per-agent provider choice and no direct-to-vendor mode. Which vendor answers `/llm` is a gateway-side config choice (§3.6, [`docs/llm-providers.md`](llm-providers.md)), not something the agent selects. |
| `mcp-toolset.ts` | `openMcpToolset({url, authProvider, …})` → `McpToolset`, `mcpInputSchema`, `requiredRolesOf`, `MCP_TOOL_META_REQUIRED_ROLES` | Connects to an MCP server over Streamable HTTP through the SDK's `authProvider` seam (per-request bearer from `token()`, one re-acquire via `onUnauthorized()` on 401; revision pinned to 2026-07-28, `cachePartition` = token `sub`), passes each MCP tool's advertised JSON Schema through verbatim as the AI SDK's `inputSchema`, and exposes them as a Vercel AI SDK `ToolSet`. Also exposes the raw `tools/list` entries as `listed` (name, description, `_meta`) — the AI SDK tool object has nowhere to carry `_meta`, which is where mcp-ops publishes a tool's required roles (`io.curity.demo/required-roles`, read by `requiredRolesOf`). A gateway HTTP 403 on `tools/call` is converted into a factual `{error:'forbidden', tool}` result rather than a thrown transport error (§3.7.1). `.close()` tears the connection down. An optional `fetchImpl` lets the caller intercept responses (e.g. the specialist's step-up interceptor). |
| `mcp-oauth-client.ts` | `discoverMcpAuthorization(serverUrl, opts?)` → `McpAuthDiscovery`, `createMcpAuthProvider({serverUrl, service, exchange})` → `McpAuthProvider`, `isDiscoveryFailure`, `wellKnownPrmUrls` | The MCP 2026-07-28 client side of authorization: unauthenticated probe → `WWW-Authenticate` → RFC 9728 PRM (resource must equal the server URL) → RFC 8414/OIDC AS metadata (issuer echo, CIMD flag, HTTPS token endpoint) → scope selection (challenge, else `scopes_supported`, else refuse). Fail-closed with typed `CurityAuthError` codes; cached per server for `ttlMs` (default 10 min, demo 0 via `MCP_DISCOVERY_TTL_SECONDS`); one `DISCOVER` log per run. The provider's `acquire()` calls the agent-supplied `exchange` (the unchanged RFC 8693 helper); `onUnauthorized()` forces re-discovery and exchanges once more; an RFC 9470 challenge is never retried. |
| `authorization-server.ts` | `resolveAuthorizationServer(issuer, opts?)` → `{issuer, tokenEndpoint, metadata}` | RFC 8414/OIDC discovery for hops with no MCP server to discover from (LLM egress, A2A delegation): the issuer is configured, the token endpoint is read from metadata. Same validations and cache as the MCP path. |

---

## 2. Applications

### Tiers

```
web (BFF)  →  agent-copilot  ─┬─ MCP ─→ agentgateway ─→ mcp-inspect ─→ inspect-api ─→ K8s
                              └─ A2A ─→ agent-specialist ─→ agentgateway ─┬─→ mcp-ops ─→ ops-api ─→ K8s
                                                                          └─→ mcp-inspect ─→ inspect-api ─→ K8s

agent-copilot / agent-specialist ─ LLM ─→ agentgateway (/llm) ─→ the configured LLM provider
```

`agentgateway` (ns `mcp`) is the MCP front door for both MCP servers — the agents
target `aud=mcp-gateway`, pick a path (`/inspect/mcp`, `/ops/mcp`) and
discover everything else from that route's RFC 9728 document (see *discovery*
below); its
co-located `exchange-shim` sidecar performs the per-backend OBO exchange (§2, §3.5).
It is also the **LLM egress gateway**: both agents exchange for
`aud=llm-gateway`/`scope=llm:invoke` and call its OpenAI-compatible `/llm` route,
which holds the only upstream LLM credential in the system (§3.6). Which vendor
sits behind that route — OpenAI, Anthropic, Gemini, or Azure OpenAI — is a
gateway-config choice made via `.demo.env`, not a property of either agent; see
[`docs/llm-providers.md`](llm-providers.md).

| App | Stack | Inbound | Outbound | Auth role |
|---|---|---|---|---|
| **web** | Next.js App Router, Auth.js | Browser (session cookie) | `agent-copilot` (Bearer user token) | BFF; OIDC client `web`. Not a token-exchange actor (it forwards the user token unchanged), though it carries a SPIFFE sidecar so the identities panel can show its SVID. Also hosts the demo's visibility panels and the BFF routes that feed them (see *Visibility surfaces* below). |
| **agent-copilot** | Express + Vercel AI SDK (via `@ai-agents-demo/agent-runtime`) | Bearer user token | `agentgateway` (`aud=mcp-gateway`, `aud=llm-gateway`), `agent-specialist` | Validates user token; **CIMD ephemeral exchange client** (`private_key_jwt`; self-hosts its metadata + JWKS) and a spec-shaped **MCP client**: it discovers the authorization server, token endpoint and scope from the agentgateway's `/inspect/mcp` route (401 → RFC 9728 → RFC 8414, see *discovery* below) and exchanges for `aud=mcp-gateway`. Routes any privileged write goal (restart/image-update/scale) to the specialist over A2A, forwarding the user's NL goal verbatim. Also exchanges a token to `aud=llm-gateway`/`scope=llm:invoke` (single exchange, no shim/act-chain) and drives its tool-calling loop against agentgateway's `/llm` route rather than any vendor directly — it has no model or provider to configure (§3.6). |
| **agent-specialist** | Express + Vercel AI SDK (via `@ai-agents-demo/agent-runtime`) + A2A server | A2A + Bearer | `agentgateway` (`aud=mcp-gateway`, `aud=llm-gateway`) | Privileged **LLM agent**. Validates the OBO token; **CIMD ephemeral exchange client** (`private_key_jwt`). Discovers each gateway route the same way, then acquires **two** `aud=mcp-gateway` tokens — `ops:write` first (where the role gate and ACR TIA fire), then `inspect:read` — and reaches both MCP servers **through the agentgateway** (paths `/ops/mcp` + `/inspect/mcp`), opens one toolset per token, and runs a tool-using LLM loop. Core orchestration is a testable `runRemediation` (deps injected); the A2A adapter wraps it. All authz gates are **outside** the LLM loop, and its RFC 9470 challenge is built from the discovered ops-route PRM — see §2 below. Like the copilot, its model calls are exchanged to `aud=llm-gateway`/`scope=llm:invoke` and routed through agentgateway's `/llm` route (§3.6). |
| **agentgateway** | agentgateway v1.5.0 (OSS, pinned) + co-located `exchange-shim` sidecar | Bearer (`aud=mcp-gateway`) on `/inspect/mcp` \| `/ops/mcp`; Bearer (`aud=llm-gateway`) on `/llm` | `mcp-inspect`, `mcp-ops`, the configured LLM provider | MCP front door **and** LLM egress gateway. For MCP: serves each route's RFC 9728 document and a 401 `resource_metadata` challenge (what the agents discover from), validates the caller's JWT, applies **coarse per-tier scope authz** (per-route `ops:write`/`inspect:read`) + `tools/list` filtering, runs two HTTP-layer `authorization` rules (`set_deployment_image` needs `sre`, namespace must be `prod` — §3.7.1), and for each tool-call calls the shim (`extAuthz`) for the per-backend OBO exchange, then swaps the narrowed token onto the request. Inserts one `act` position (`…/ns/mcp/sa/agentgateway`). Its MCP-layer policy does *not* split ops tools by role (mcp-ops is the authoritative role check), and it enforces neither the `act` chain nor step-up. For `/llm`: validates `aud=llm-gateway` + `llm:invoke`, then injects the configured provider's API key upstream — no shim, no `act`-chain (§3.6, [`docs/llm-providers.md`](llm-providers.md)). |
| **exchange-shim** | Node/TypeScript (Express); `@ai-agents-demo/auth-curity` + `@ai-agents-demo/spiffe` | `extAuthz` from agentgateway (`:8090`, same pod) | Curity token endpoint | Performs the RFC 8693 exchange: reads the gateway's rotating SPIFFE JWT-SVID (`/run/spiffe/curity-actor.jwt`) as `actor_token`, subject = the caller's `aud=mcp-gateway` token, audience/scope derived **server-side** from an audience→scope allow-list (never caller-supplied). Returns a token-endpoint-shaped JSON body. Exists because agentgateway's CEL cannot read the rotating SVID file. |
| **mcp-inspect** | Express + MCP Streamable HTTP (SDK v2, revision 2026-07-28 only — §3.7) | Bearer OBO token (from the gateway) | `inspect-api` | Validate → re-exchange → forward. Thin client. Tools: `list_pods`, `get_pod_logs`, `get_deployment` (read). |
| **mcp-ops** | Express + MCP Streamable HTTP (SDK v2, revision 2026-07-28 only — §3.7) | Bearer OBO token (from the gateway) | `ops-api` | Validate (+step-up) → re-exchange → forward. Thin client. Tools: `restart_deployment`, `set_deployment_image`, `scale_deployment` (write). Is the authoritative enforcer of the fine-grained role split (the gateway's `Mcp-Name` rule is a first line that fails open without a `roles` claim), from a per-tool role matrix (`Config.toolRequiredRoles`, env `TOOL_REQUIRED_ROLES`; default `restart_deployment`/`scale_deployment` → `sre` or `oncall`, `set_deployment_image` → `sre`): denies a call whose `roles` hold none of the tool's required roles, returning a legible role-denial before the ops-api hop, and publishes the same matrix in every tool's `tools/list` `_meta`. |
| **inspect-api** | Express + `@kubernetes/client-node` | Bearer | K8s API (`prod`) | Resource server; `GET /pods`, `GET /pods/:name/logs`, `GET /deployments/:name` (image/replicas/rollout status). RBAC `get,list` on pods and deployments. Accepts **two** actor chains (see §2 middleware). |
| **ops-api** | Express + `@kubernetes/client-node` | Bearer | K8s API (`prod`) | Resource server; `POST /restart`, `POST /set-image` (strategic-merge patch; container name == deployment name), `POST /scale` — each patches a deployment. |

### Resource-server middleware

`mcp-{inspect,ops}` and `{inspect,ops}-api` share one middleware shape
(`src/auth-middleware.ts`). In order, each request must pass:

1. **Bearer present** → else 401 `invalid_token`.
2. **`verifyJwt`** (sig/iss/aud/exp) → decorate the active span with identity.
3. **Required scope** (`inspect:read` or `ops:write`) → else 403 `insufficient_scope`,
   with `scope` **and** `resource_metadata` on the challenge (MCP 2026-07-28 asks for
   the latter "for consistency with 401 responses").
4. **Delegation, per the OAuth Actor Profile** ([`actor-profile.md`](actor-profile.md))
   — `evaluateDelegatedToken()` in `packages/auth-curity/src/actor-profile.ts`:
   - `act` present, and every visible hop an object with a string `sub` **and**
     `iss` (the namespace of `sub`), at most 4 deep → else **401 `invalid_token`**
     (§8.1). An RFC 8693-only `act` (no `iss`) is non-conforming.
   - The **outermost** actor's canonical id `(act.iss, act.sub)` must be in the
     server's `actorPolicy.allowedActors`, under a trusted `act.iss` → else **403
     `actor_unauthorized`** (§8.2). The error body names no actor; the detail goes
     to the log only.
   - **Inner actors are prior-actor context** (§3.6.1): logged and traced, never an
     authorization input. The paths that may produce a token are enforced where they
     are created — Curity's `allowedActor` + `may_act` gates at each exchange.
   (Run before the scope check: §9 ranks token validity above authorization.)
5. **Required scope** — see step 3 (the middleware checks delegation first).
6. **(Privileged tier only) RFC 9470 step-up** — `acr === 'mfa'` → else 401
   `insufficient_user_authentication` with `acr_values=mfa` + `resource_metadata`.

> **Note — step-up is ours, not MCP's.** MCP's authorization chapter (through
> `2026-07-28`) defines step-up purely in terms of *scopes*: a 403
> `insufficient_scope` challenge and a client-side scope union. It has no notion of
> authentication strength. Step 6 is RFC 9470 layered on top, and the
> `acr_values_supported` field our RFC 9728 documents advertise is likewise
> non-standard — it is borrowed from OpenID Provider metadata, which RFC 9728 does
> not define for protected resources. Both are deliberate demo-local extensions: an
> off-the-shelf MCP client will honour the 403/`scope` path but will not know what to
> do with `acr_values`. See `apps/mcp-*/src/protected-resource-metadata.ts`.

Authorized **outermost** actor per service (everything beneath it is prior-actor
context; all actor ids are SPIFFE IDs under `act.iss =
https://oidc-discovery.demo.curity.local`, the SPIRE JWT-SVID issuer):

| Service | Outermost actor | Typical full chain (audit only) |
|---|---|---|
| agentgateway `/inspect/mcp`, `/llm` | `agent-copilot` or `agent-specialist` | `[copilot]` / `[specialist, copilot]` |
| agentgateway `/ops/mcp` | `agent-specialist` | `[specialist, copilot]` |
| `agent-specialist` (A2A) | `agent-copilot` | `[copilot]` |
| `mcp-inspect` | `agentgateway` | `[agentgateway, copilot]` or `[agentgateway, specialist, copilot]` |
| `inspect-api` | `mcp-inspect` | `[mcp-inspect, agentgateway, …]` |
| `mcp-ops` | `agentgateway` | `[agentgateway, specialist, copilot]` |
| `ops-api` | `mcp-ops` | `[mcp-ops, agentgateway, specialist, copilot]` |

The gateway rows are deny-only CEL `authorization` rules (fail open, bare 403); the
rest are `evaluateDelegatedToken`. Both MCP servers' RFC 9728 documents, and the
gateway's, advertise `actor_profile_required: true` (§10.2).

### The specialist's remediation loop (`runRemediation`)

`agent-specialist`'s orchestration core (`src/executor.ts`) is a single testable
function, `runRemediation`, with all I/O injected as deps (the two MCP auth providers, LLM
token acquisition, MCP toolset opening, the LLM call, the step-up-intercepting
fetch). The A2A adapter
(`buildExecutor`) wires the real deps and publishes the result onto the event
bus. **Every authorization gate sits outside the LLM loop**, in this fixed order:

1. **Empty-goal guard** — reject before any token exchange or MCP connection.
2. **Discover the WRITE route, then acquire the write token** — the ops auth
   provider runs discovery against `/ops/mcp` (mints nothing), then exchanges for
   `ops:write` at the discovered token endpoint. This is where the **role gate**
   (`sre` or `oncall`), the **scope gate** and the ACR TIA fire; an unauthorized
   caller is denied here, before the model runs. An `invalid_scope` is reshaped
   into a step-up challenge.
3. **Deterministic `acr=mfa` pre-check** — if the inbound token isn't MFA-backed,
   return an RFC 9470 step-up challenge **before the LLM is ever invoked**. The
   challenge (`stepUpFromDiscovery`) is built from what discovery learned: the ops
   route's PRM `acr_values_supported[0]` (config `REQUIRED_ACR` only as a
   fallback), the scope selected for it, and the PRM URL.
4. **READ token + open both toolsets** — the obs auth provider discovers
   `/inspect/mcp` and exchanges for `inspect:read` (no MFA), then *both* MCP
   toolsets are opened with their providers; a partial-open failure still closes
   whatever connected.
5. **Run the LLM** — `generateText` (`stopWhen: [isStepCount(8), stopEarly]`) over the merged toolset
   (`get_deployment` read + `restart_deployment`/`set_deployment_image`/
   `scale_deployment` write). The system prompt (`system-prompt.ts`) directs an
   inspect→act→verify loop. The specialist holds **two tokens** for the whole run.
6. **Mid-flight step-up, out-of-band** — a 401 from `mcp-ops`/`ops-api` during the
   loop is turned into a `StepUpRequiredError` by `buildStepUpInterceptingFetch`,
   which both throws *and* records it on a per-run `StepUpSink`. The sink is what
   carries the challenge out: since ai@5 a throw from inside a tool's `execute`
   does not propagate — the SDK converts it to a `tool-error` content part and the
   loop continues, so `generateText` resolves with prose the model invented about
   the failure. `runRemediation` therefore checks the sink on **both** exits (before
   reporting `ok`, and in the `catch` before reporting `specialist_failure`), and
   passes `stopEarly` into `stopWhen` so the loop halts on the first challenge
   instead of retrying into the same 401.

### How an agent learns where to get its MCP token (discovery)

Both agents are MCP clients in the sense of the 2026-07-28 authorization chapter:
they start with the server URL, the RFC 8693 `audience` and their CIMD identity
and learn everything else from the server. `createMcpAuthProvider` runs, once per
request and before the toolset is opened:

1. `POST <serverUrl>` with no token → `401`, `WWW-Authenticate: Bearer resource_metadata="…"`.
   Anything but 401 is `discovery_failed`.
2. `GET resource_metadata` (else `/.well-known/oauth-protected-resource<path>`, then the
   root) → the PRM. `resource` must equal the server URL → else `resource_mismatch`.
3. `GET` RFC 8414 metadata for `authorization_servers[0]` (SDK helper, path-insertion
   form first, issuer echo enforced). `client_id_metadata_document_supported` must be
   `true` → else `cimd_unsupported`. `token_endpoint` must be HTTPS.
4. Scope = the challenge's `scope`, else `scopes_supported` → else `scope_unavailable`.
   agentgateway's challenge names only `resource_metadata`, so against the front
   door the scope always comes from the PRM (`inspect:read` / `ops:write` per route).
5. `exchange({tokenEndpoint, scope})` — the agent's unchanged `obtainXToken`, i.e.
   `exchangeToken` with the configured `audience` and the SVID as actor.

The result is cached per server URL for `MCP_DISCOVERY_TTL_SECONDS`. The code
default is ten minutes, a sane production value; **the demo manifests set `0`** so
every question re-runs the chain (including the RFC 8414 fetch) and its trace and
`DISCOVER` log block show it — with ten minutes, the identity panel's *Check
tools* probe warmed the cache and the first question showed no discovery at all.
Within one provider instance (one per request), `acquire()` reuses the result
`discover()` already produced, so an agent that needs the PRM first (the
specialist, for its step-up challenge) does not run the chain twice. The SDK
transport then attaches
`token()` to every request; on a 401 it calls `onUnauthorized()`, which re-runs
steps 2–5 with the cache bypassed and the received challenge as step 1, and
retries once. An `insufficient_user_authentication` challenge is never exchanged
or retried (the specialist's intercepting fetch normally converts it first).

Trust boundary. The PRM names the authorization server, but the client decides
which AS it will send the user's delegated token to: both agents pass
`allowedAuthorizationServers: [cfg.curityIssuer]`, and a PRM naming anything else
(or a non-https AS, or a non-https `resource_metadata` URL in the challenge) fails
closed as `discovery_failed`. Without this a compromised or misconfigured MCP
server could redirect the RFC 8693 exchange — subject token included — to a
foreign AS that merely advertises CIMD support. The MCP spec explicitly allows a
client to hold pre-configured AS knowledge; this is that knowledge, enforced.
A forced re-acquire (the transport saw a 401) also carries `forced: true` into the
agent's exchange helper, which the copilot maps to `bypassCache` so the retry
mints a fresh token rather than re-sending the cached one that just failed.

What is not discovered, and why: the RFC 8693 `audience` (RFC 8707 `resource` is
not yet accepted by Curity; the logical name is its stand-in), and the grant (the
agents hold a delegated user token; the spec's authorization-code flow needs a
browser they do not have). The MCP spec's own scope-based step-up (403
`insufficient_scope` → scope union) is not exercised because the demo's step-up is
RFC 9470 — see the note under *Resource-server middleware*.

### Visibility surfaces (debug routes + web panels)

The web UI's identity panels are fed by debug routes on the workloads, proxied by
the BFF so the browser never holds a token. They mint real tokens for display
only; gate them behind a flag before any production use.

| Route | Auth | Returns |
|---|---|---|
| `GET /spiffe-id` — every workload (agentgateway's is served by its `exchange-shim` through a no-auth gateway route) | none | the pod's decoded JWT-SVID claims (`sub`, `aud`, `iss`, `iat`, `exp`, `ttl_seconds`) — never the raw JWT |
| `GET /last-token` — copilot, specialist, both MCP servers | Bearer for that hop's audience | `{ chain: ChainHop[] }`: this hop's inbound token plus the tokens it minted, decoded; `?raw=1` adds the raw JWT (only the BFF's `/api/tokens` asks) |
| `GET /tools` — copilot, specialist | Bearer | the per-tier `tools/list` verdict for the caller (`ok` + tools with `requiredRoles`/`callable`, `step-up`, `denied`, or `error`) |
| BFF `GET /api/spiffe-identities?flow=read\|privileged` | session | the SVIDs of exactly the workloads in that flow, in chain order (`web → agent-copilot → [agent-specialist →] agentgateway → mcp-inspect [→ mcp-ops]`). The route has no "no flow" answer — it is the panel that decides whether to call it: the flow comes from the answer on screen (`svidFlowToShow`), and before any answer the panel says *No flow yet* rather than defaulting to the read chain |
| BFF `GET /api/obo-chain`, `GET /api/tools` | session | proxies of the copilot's `/last-token` and `/tools`; a 401 upstream is surfaced as `session_expired` |
| BFF `GET /api/tokens` | session + `AUTH_DEBUG=true` | the copilot's `/last-token?raw=1`, for the `/tokens` page (404 when the flag is off) |

**The OBO chain walk.** The copilot's `/last-token` returns hop 0 (the inbound
user token), then walks downstream: it calls the next service's `/last-token`
*with the token it minted for that service*, and each service contributes its own
rows the same way, so the chain reaches `inspect-api`/`ops-api`. Five rules keep it
truthful, each learned from a bug:

- **Slots are process-global; the `jti` gate scopes them to this session.** Each
  exchange helper records its last minted token in a slot. `selectDownstreamBranch`
  shows a branch only if that slot was minted from the *current* inbound token
  (matched on `sub` + `jti`), and shows one branch — observe XOR privileged —
  whichever is newer. Without the `jti` gate a previous login's exchange for the
  same user leaked into a fresh session.
- **Probes are not flows.** `/tools` reuses the same exchange helpers as a real
  request, so they take `recordLastExchange: false`; otherwise pressing *Check
  tools* made the chain show a specialist branch that never ran.
- **MCP rows come from the tool call, not the walk.** The `/last-token` request
  itself travels through agentgateway and the shim mints a fresh token for it
  (unless its 60 s exchange cache still holds the tool call's, see §3.5). The
  MCP servers therefore build their two rows (inbound token, downstream token) from
  the slot captured during the last real tool call, and contribute nothing before
  one has run.
- **Expired tokens do not truncate the chain.** The walk authenticates with the
  exchanged token; once it expires the next hop answers 401. The copilot's
  `createDownstreamChainFetcher` keeps the last successful result per exact bearer
  and serves it on a later refusal, so the "tokens are short-lived" beat does not
  look like a bug. Auth on the routes is unchanged.
- **The `aud=llm-gateway` exchange is a leaf, not a hop.** Each agent records its
  LLM exchange and emits it (`agent-* → agentgateway (/llm)`) directly under the
  token it was minted from, with a `note` the ledger renders as a leaf badge. It is
  shown only for the flow it was minted in — the copilot's on the read path (after
  that request's `mcp-gateway` exchange), the specialist's after its `ops:write`
  exchange — so a run refused before it reached the model shows none.

**The web panels** (`apps/web`) keep every rule in pure view models under
`src/lib/` — `token-view.ts` builds the ledger (a row's parent is found by
`act`-chain prefix, not list position, so the specialist's `ops:write` branch
diffs against its real origin), plus `tool-view.ts`, `svid-view.ts`,
`trace-view.ts`, `chat-rules.ts` and `session-view.ts` — with the React
components in `src/components/`. Panels never open by themselves and only
already-open panels refresh after an answer. The Ask card's *Asking as …* line
and the header pill read `session.asking` (`sub`/`roles`/`acr`, decoded
server-side in the Auth.js session callback) and `session.tokenExpiresAt`; the
browser never sees the token. The copilot's `/chat` response carries `traceId`,
which the Result card deep-links into Grafana Explore (`trace-link.ts`;
`NEXT_PUBLIC_GRAFANA_URL` overrides the host).

---

## 3. Internal workflows

### 3.1 RFC 8693 token exchange (`exchangeToken`)

Each agent/MCP client `POST`s to Curity's token endpoint — on the agents read
from RFC 8414 metadata (reached via the MCP server's PRM on MCP hops, via
`CURITY_ISSUER` on the A2A and LLM hops), on the MCP servers configured as
`CURITY_TOKEN_ENDPOINT` — with:

```
grant_type            = urn:ietf:params:oauth:grant-type:token-exchange
subject_token         = <inbound Curity token>          subject_token_type=...:access_token
actor_token           = <this workload's SPIFFE JWT-SVID>  actor_token_type=...:jwt
audience              = <single target audience>
scope                 = <requested scopes>
requested_token_type  = ...:access_token
```

Client authentication is a discriminated `clientAuth` parameter
(`packages/auth-curity/src/exchange.ts`):

- **`private_key_jwt`** (the two agents — CIMD ephemeral clients): a short-lived
  assertion (`iss`=`sub`=`client_id` URL, `aud`=token endpoint, 60 s, unique `jti`)
  is signed with the agent's RSA key and sent as `client_assertion`. The public key
  is published at the agent's self-hosted JWKS; `createCimdIdentity` (`cimd.ts`)
  derives both the JWK and the assertion `kid` (RFC 7638 thumbprint) from the one
  PKCS8 key, so there is no public/private drift.
- **`basic`** (default — the MCP servers): `client_secret_basic` as before.

Errors are normalized to `CurityAuthError` codes. Notably, a procedure-thrown
`access_denied` is sanitized by Curity to `invalid_request` with the original
code prefixed into the description; `exchange.ts` reclassifies it back so the
role-gate denial surfaces as a clean `access_denied` rather than a generic 502.

### 3.2 The Curity token-exchange procedure

`k8s/curity/procedures/token-exchange.js` is the policy brain. Together with the
authorization-code procedure `authorization-code.js` (which stamps the standard
`acr` claim onto the login token — see §7), both are embedded as Base64 into the
Curity configmap by `scripts/embed-curity-procedures.sh` (`make curity-procedures`).
On each exchange the token-exchange procedure runs its checks cheapest and most
caller-attributable first — nothing touches the network or a signature until the
request has passed policy:

1. **Checks the inputs:** `subject_token` (Curity-issued, already introspected),
   `actor_token` present, and **exactly one** `audience` (read from
   `context.getRequestedAudiences()`; RFC 8693 allows several, the demo issues to one).
2. **Looks up a per-client policy** (`CLIENT_POLICY`) keyed by client ID
   (`context.getClient().getId()` — for the ephemeral agents this is their
   `client_id` URL), with an `allowedActor` (the exact SPIFFE ID the client may
   present, spelled with the same `SPIFFE_*` constants the `mayAct` map uses so the
   two gates cannot drift) and a `perAudience` map.
3. **Confines audience + scope:** the requested audience must be in `perAudience`;
   the issued scope is `requested ∩ subject ∩ policy(audience)`. **Scopes are
   keyed by audience** so a client can't pull a privileged scope under an
   unprivileged audience. **Role gate:** if `ops:write` is among the scopes this
   *audience could grant* (`requested ∩ policy(audience)`) and the subject lacks role
   `sre` **or** `oncall`, refuse with a real `error=access_denied` (HTTP 403, via
   `exceptionFactory.forbiddenException`). The gate deliberately ignores whether the
   subject token *holds* `ops:write`: the acr TIA (§3.2.1) strips it from a
   password-only login, and narrowing on the subject would hand a role-less user a
   read-only token that turns into an RFC 9470 step-up prompt downstream — a prompt
   he can never satisfy. (Fine-grained per-tool role splitting —
   `set_deployment_image` for `sre` only — is applied by the gateway's HTTP-layer
   `authorization` rule and, authoritatively, at **mcp-ops**; see §3.5 and §3.7.1.)
4. **Initializes the context** (`getInitializedContext`) with the narrowed
   audience + scope. This is where Curity's own checks and the Token Issuance
   Authorizers run.
5. **Verifies the `actor_token`** (SPIFFE JWT-SVID) with **jose4j** against
   **SPIRE's JWKS fetched at runtime** from the SPIRE OIDC Discovery Provider through
   the `http-client-spiffe` facility (`fetchJwks()`), so TLS validates against the
   server-truststore's `shared-root-ca` entry (the provider's SVID chains to the
   demo's shared root; hostname verification is off on that client because the SAN
   is the external name). The resolver is cached per worker thread and refetched on
   an unknown `kid` **at most once per 30 s** (`JWKS_REFETCH_MIN_INTERVAL_MS`), so a
   fresh cluster or SPIRE key rotation needs no snapshot while a forged `kid` cannot
   make Curity hit SPIRE per request. Requires
   `aud = https://curity.localtest.me/oauth/v2/oauth-token`; a provider outage is a
   `server_error`, not an invalid actor. jose4j's own message goes to the Curity log
   via `logger.warn`, the client sees a generic description. (Curity's built-in
   `getPresentedActorToken()` expects a server-issued actor, so the raw form param
   is read directly; only the *initialized* context exposes web-service clients,
   which is why this step follows step 4.)
6. **Matches the actor twice:** against the client's `allowedActor` (server config
   keyed by the *requesting client*), then against the subject token's **`may_act`**
   (RFC 8693 §4.4 — a grant carried in the token and keyed by the *subject*). Both
   must agree, so a config mistake alone cannot widen delegation. Terminal audiences
   (`llm-gateway`, `inspect-api`, `ops-api`) carry no `may_act` — nothing exchanges
   those onward — and an absent claim means unconstrained, so tokens minted before
   the claim existed still work out their lifetime. The login token's `may_act`
   (naming `agent-copilot`) is stamped by `authorization-code.js`.
7. **Issues the token:** nests `act` (if the subject token already carries one,
   `{sub: thisActor, act: priorChain}`; innermost = oldest), stamps a **narrowed**
   `may_act` naming whoever legitimately presents the token next
   (`perAudience.mayAct`; `act` = who **did** act, `may_act` = who **may** act next),
   and propagates `acr` and `roles` so step-up and the role gate work at every hop.
   Surfaced in OBO logs via `summarizeJwt().mayAct`.

The policy is pinned on the host by `scripts/test-token-exchange-procedure.mjs`
(`make test-scripts`), which loads the real file into a `node:vm` sandbox with the
Nashorn globals stubbed; signature verification itself is exercised only by the
live smoke scripts. Error-code plumbing worth knowing: Curity's 2-arg
`badRequestException(code, msg)` never carries an OAuth code to the wire (the code
is mapped through the SDK's `ErrorCode` enum and, on a miss, *prefixed* into
`error_description`), so `invalid_scope`/`invalid_client` still arrive as
`error=invalid_request` with the code in the description and `exchange.ts` keys on
that prefix; `forbiddenException` is the one way on 11.4.x to emit a true
`access_denied`. 11.5.0 adds an exact-code overload that would carry RFC 8693's
`invalid_target` verbatim.

The per-client policy as configured:

| Client (`CLIENT_POLICY` key) | Audience → scopes | Allowed actor SPIFFE ID |
|---|---|---|
| `https://copilot.localtest.me/.well-known/oauth-client` | `mcp-gateway`→`inspect:read`; `agent-specialist`→`inspect:read ops:write llm:invoke`; `llm-gateway`→`llm:invoke` | `…/ns/agents/sa/agent-copilot` |
| `https://specialist.localtest.me/.well-known/oauth-client` | `mcp-gateway`→`inspect:read ops:write`; `llm-gateway`→`llm:invoke` | `…/ns/agents/sa/agent-specialist` |
| `agentgateway` | `mcp-inspect`→`inspect:read`; `mcp-ops`→`ops:write` | `…/ns/mcp/sa/agentgateway` |
| `mcp-ops` | `ops-api`→`ops:write` | `…/ns/mcp/sa/mcp-ops` |
| `mcp-inspect` | `inspect-api`→`inspect:read` | `…/ns/mcp/sa/mcp-inspect` |

### 3.2.1 Token Issuance Authorizer: `ops:write` requires `acr=mfa`

The procedure above is *code* that runs per exchange. A **Token Issuance Authorizer
(TIA)** is *configuration* that runs per requested scope, on every grant, and decides
whether Curity may release that scope at all — `Allow`, `Deny`, `RequireUserConsent`,
or `SetScopeTimeToLive`. One is configured:

| TIA | Type | Bound to | Effect |
|---|---|---|---|
| `require-mfa-for-privileged` | `acr-token-issuance-authorizer` (`required-acr: mfa`) | the `ops:write` scope | Curity refuses to mint `ops:write` unless the delegation's authentication context class is `mfa` |

Why it matters: before this binding, "no `ops:write` without MFA" was upheld by the
**client** — `apps/web/src/auth.ts` logs in with `openid inspect:read llm:invoke` and only
`chat.tsx`'s step-up re-auth adds `ops:write`, bundled with `acr_values=mfa` — plus the
`acr` checks at `mcp-ops`/`ops-api`. A hand-crafted authorize request could still obtain
the privileged scope at `acr=html-form`. The TIA makes it an **issuance invariant**:
the token cannot exist. `scripts/smoke-stepup.sh` `[2/4]` asserts exactly that by
driving a password-only login that *asks* for `ops:write` and checking it is withheld.

**Step-up UX — TOTP as a second factor, not a standalone login.** The re-auth
requests `acr_values=mfa` with `prompt=consent` (no `login`). `totp-authn` carries
`previous-authenticator=html-auth`, so Curity satisfies the prerequisite from the
user's existing password SSO session and renders the OTP page directly
(`TOTPAuthenticateRequestHandler.get()` skips the username page whenever the
`AuthenticatedState` is already populated). Anything that hides that SSO session —
`prompt=login`, a client-level `force-authn`, `max_age` — reintroduces a password
step in front of the TOTP. The TOTP factor's own SSO lifetime is 1 s, so it can never
be satisfied silently and every privileged action still costs a code.

Three properties worth knowing:

- **It applies to every grant**, including each RFC 8693 hop
  (`GrantType.OAUTH_TOKEN_EXCHANGE`), not just the login — so the gate cannot be
  stepped around by exchanging into a different audience.
- **Denial is per scope, not per request.** A request for `openid inspect:read llm:invoke
  ops:write` returns 200 with the first three; only when *every* requested scope is
  denied does Curity answer `access_denied`. The demo's step-up UX is unaffected either
  way: the specialist's `ops:write` hop requests that scope alone, so it still fails
  loudly, and `runRemediation` already maps the resulting refusal to an RFC 9470
  challenge (`apps/agent-specialist/src/executor.ts`).
- **The resource-server check stays.** `mcp-ops`/`ops-api` still verify `acr === 'mfa'`
  (`requiredAcr` in their `config.ts`). That is deliberate defence in depth — the RS must
  not trust that issuance was gated — and it remains covered by
  `apps/mcp-ops/tests/auth-middleware.test.ts`.

The plugin ships with the Identity Server (11.4.0 bundles `acr`, `authzen`,
`client-type`, `composite`, `grant-type`, and `script` TIAs) and needs no new license
entitlement: `token-issuance-authorization` is granted to Basic/Standard/Enterprise
editions by the license feature upgrader.

### 3.3 SVID delivery

A `spiffe-helper` (v0.11.0) sidecar in every workload pod fetches a JWT-SVID for
audience `https://curity.localtest.me/oauth/v2/oauth-token` and writes it to
`/run/spiffe/curity-actor.jwt` (5-min TTL, shared memory `emptyDir`). The sidecar
runs as UID 1000 to match the `node` user so the app can read its own SVID
(the helper writes mode 0600 with no override knob in this version).

### 3.4 Identity tracing

After `verifyJwt`, every service calls `decorateSpanWithIdentity(verified)`,
stamping `auth.sub/scope/acr/aud/roles/act[]` onto the active HTTP span.
`spiffe.id` is a resource attribute (same for all of a service's spans).
`exchangeToken` opens an `auth.token_exchange` child span recording the
requested vs issued scope — making scope narrowing visible in the trace — plus
the authorization server it called (`auth.exchange.token_endpoint`, split into
`server.address` / `url.path` so TraceQL can filter on them). The endpoint is on
the span itself so it can be read without expanding the child HTTP span. The
subject and actor tokens are deliberately **not** recorded: they are credentials
and spans leave the process. Attributes are built by the pure
`buildExchangeAttributes` (`exchange-span.ts`), mirroring `buildIdentityAttributes`.

### 3.5 The agentgateway + exchange-shim (MCP front door)

`agentgateway` (`k8s/workloads/agentgateway-config.yaml`, ns `mcp`, Service
`agentgateway.mcp.svc.cluster.local:8080`) is the single MCP front door for both
MCP servers, and the protected resource the agents discover their authorization
server from.

- **One audience, one gateway.** Both agents target a single Curity audience,
  **`mcp-gateway`**, rather than the MCP servers directly. (The gateway's own Curity
  client is `agentgateway`, confidential `client_secret_basic`, named after the
  workload; `mcp-gateway` names the resource it fronts.) The gateway validates that JWT (issuer
  `https://curity.localtest.me/oauth/v2/oauth-anonymous`; JWKS fetched from the
  in-cluster plain-HTTP URL `http://curity.curity.svc.cluster.local:8443/oauth/v2/oauth-anonymous/jwks`).
- **Path-routed, not federated.** ONE listener (`:8080`) exposes TWO path-scoped
  routes — `/inspect/mcp` → mcp-inspect and `/ops/mcp` → mcp-ops. It is
  path-routed (not a single federated `/mcp`) because agentgateway (pinned at
  **v1.5.0**; verified on v1.4.1 and re-checked in the v1.5.0 source) does not expose `mcp.tool.target` inside its
  `extAuthz` CEL scope, so
  per-backend audience narrowing can't be done on one federated endpoint. Callers
  pick the path.
- **It is the discoverable protected resource.** `mcpAuthentication` answers an
  unauthenticated call with `401 WWW-Authenticate: Bearer resource_metadata="https://mcp-gateway.localtest.me/.well-known/oauth-protected-resource/<route>"`
  (no `scope`), and serves that RFC 9728 document from the route's
  `resourceMetadata` block: `resource` (the public route URL — RFC 9728 has the
  client check it against the URL it called, which is why the agents address the
  gateway by its edge name rather than the Service name), `scopes_supported`
  (`inspect:read` / `ops:write`), `bearer_methods_supported`, `mcp_protocol_version:
  2026-07-28` (overriding the informational `2025-06-18` the gateway otherwise
  hard-codes) and, on the ops route, the demo-local `acr_values_supported: [mfa]`
  the specialist's step-up challenge is built from. agentgateway serves the
  well-known path only after routing, so each route carries a second
  `exact: /.well-known/oauth-protected-resource/<path>` match — without it the 401
  points at a URL that answers 404. `make smoke-mcp-discovery` walks the chain
  without a token; `make test-scripts` pins the config.
- **Coarse tier authorization in the MCP-layer policy; the role split in the
  HTTP-layer one.** `mcpAuthorization` filters `tools/list` and gates calls by the
  **tier scope** of the route: `/ops/mcp` requires `ops:write`, `/inspect/mcp`
  requires `inspect:read`. It lists *all* ops tools
  (`restart_deployment`/`scale_deployment`/`set_deployment_image`) for any
  `ops:write` caller and deliberately does **not** split them by role there,
  because agentgateway couples `tools/list` visibility to that policy: a tool it
  won't let you call is also *hidden*, so gating `set_deployment_image` here would
  hide it from an `oncall` caller and the specialist LLM (never seeing the tool)
  would loop silently instead of surfacing a denial. The `set_deployment_image` =
  `sre`-only split lives instead in the `authorization` policy (HTTP layer, keyed
  on `Mcp-Name`, no part in `tools/list` — §3.7.1), which fails open without a
  `roles` claim, and authoritatively at **mcp-ops**
  (`Config.toolRequiredRoles['set_deployment_image']`, default `['sre']`; see §2
  mcp-ops), which checks the caller's `roles` claim before the ops-api hop and
  returns a legible role-denial the specialist relays. Demo users: alice=`[sre]`
  (password-only → step-up demo), bob=`[developer]` (denied `ops:write` at the
  Curity exchange), carol=`[oncall]` (steps up like everyone; can restart/scale,
  and *sees* `set_deployment_image` in `tools/list` but the call is refused with a
  403).
- **extAuthz → exchange-shim = the OBO hop.** For each tool-call the gateway makes
  an `extAuthz` call to the co-located **`exchange-shim`** (`apps/exchange-shim`,
  `:8090`, same pod). The shim performs the RFC 8693 exchange — reading the gateway's
  rotating SPIFFE JWT-SVID from `/run/spiffe/curity-actor.jwt` (spiffe-helper
  sidecar) as the `actor_token`, the caller's `aud=mcp-gateway` token as the subject,
  and a per-backend audience/scope derived **server-side** from an audience→scope
  allow-list (never caller-supplied) — reusing `@ai-agents-demo/auth-curity`
  `exchangeToken` + `@ai-agents-demo/spiffe`. It returns a token-endpoint-shaped JSON
  body; the gateway swaps the returned narrowed token onto the request and forwards
  to the origin MCP server. The shim remembers a granted exchange for 60 s per
  (SHA-256 of the caller token, audience) — `exchange-cache.ts`,
  `EXCHANGE_CACHE_TTL_SECONDS` — because Streamable HTTP turns one question into
  three gateway requests (`server/discover`, `tools/list`, `tools/call`) and extAuthz
  runs on each; the exchanged token is a pure function of those inputs, so reuse is
  the same decision, and a refused exchange is never cached. **The shim exists
  because agentgateway's CEL cannot read the rotating SVID file**, so the exchange
  is done in a co-located sidecar. It is
  also the reason there is an open upstream request to let `oauthTokenExchange`
  source an actor token from a file
  ([agentgateway#2905](https://github.com/agentgateway/agentgateway/issues/2905));
  until then the sidecar stands in.
- **The shim serves over Express, and that is load-bearing for telemetry.**
  `@opentelemetry/instrumentation-http` patches the **CJS** `http` module, which
  Express reaches through a `require` hooked synchronously at SDK start. A bare ESM
  `import { createServer } from 'node:http'` instead races the ESM hook registration
  and frequently loses, leaving the server unpatched — and the failure is silent and
  misleading: client spans keep working (undici uses diagnostics_channel, not module
  patching), but with no server span nothing calls `propagation.extract`, so the
  shim's `auth.token_exchange` span roots its own orphan trace instead of joining the
  caller's. See CLAUDE.md fact #28 for the one-command diagnosis.
- **`act`-chain position.** The exchange nests the gateway's SPIFFE ID
  (`spiffe://demo.curity.local/ns/mcp/sa/agentgateway`) as one new `act` position, so
  every downstream chain grows by it (see the actor-chain table in §2).
- **What it does NOT do.** It does not enforce
  `acr`/step-up (RFC 9470) or match the nested `act` chain — those stay in the
  resource-server middleware. The RFC 9470 step-up 401 still originates at
  mcp-ops/ops-api and passes back through the gateway. Source identity at the gateway
  is the JWT audience (`aud=mcp-gateway`), not mTLS SPIFFE identity.

### 3.6 LLM egress via agentgateway (`/llm`)

Both agents route every LLM call through agentgateway's OpenAI-compatible `/llm`
route (`/llm/chat/completions`) instead of calling a vendor directly. Which
vendor answers that route is a gateway-side config choice — OpenAI, Anthropic,
Gemini, or Azure OpenAI, selected via `.demo.env` and `make configure-llm` — not
something either agent knows about. Full mechanics of switching provider,
including the two measured traps (an Anthropic auth-header rewrite that only
fires when left implicit, and the v1.4.1 eight-provider-key ceiling on
standalone YAML) live in [`docs/llm-providers.md`](llm-providers.md); this
section covers only what's invariant across providers.

- **One exchange, no shim, no `act`-chain.** Each agent exchanges the user's
  access token (subject) + its SPIFFE JWT-SVID (actor) for `aud=llm-gateway`,
  `scope=llm:invoke` — a single RFC 8693 call, the same shape as any other hop.
  Unlike the MCP routes, there is **no `extAuthz`/`exchange-shim` call and no
  `act`-chain match** on `/llm`: the LLM vendor sits outside the Curity/SPIFFE
  trust domain, so there is no downstream workload identity to nest into `act`
  — it's a one-hop credential swap (a user-authorized JWT in, a vendor API key
  out), not a delegation chain. This is unchanged regardless of which vendor is
  configured.
- **Gateway route config** (`k8s/workloads/agentgateway-config.yaml`): `jwtAuth`
  validates `aud=llm-gateway` (same issuer/JWKS as the MCP routes — issuer
  `https://curity.localtest.me/oauth/v2/oauth-anonymous`, JWKS from the
  in-cluster plain-HTTP `.../oauth-anonymous/jwks`); an `authorization` rule
  (`'"llm:invoke" in (jwt.scope.split(" "))'`) gates the scope. Both sit
  **outside** the generated provider region (`# BEGIN_LLM_PROVIDER` /
  `# END_LLM_PROVIDER` sentinels), so this authorization posture cannot vary
  with the provider. Inside the sentinels, `backendAuth.key` and the `backends:`
  `ai:` block are supplied by whichever fragment in
  `k8s/workloads/llm-providers/` matches `LLM_PROVIDER` — see
  [`docs/llm-providers.md`](llm-providers.md) §2 and §5 for the per-provider
  shapes, including the azure fragment's `resourceType: openAI` (lowercase-o)
  and explicit `api-key` header.
- **The provider block is generated, not hand-edited.**
  `scripts/render-gateway-config.sh` reads `.demo.env`, selects the fragment,
  substitutes `__LLM_MODEL__` (and, for azure, `__AZURE_RESOURCE_NAME__` derived
  from `AZURE_OPENAI_ENDPOINT`), and splices it into
  `.gen/agentgateway-config.yaml` (gitignored). Editing the tracked
  `agentgateway-config.yaml`'s `llm` route between the sentinels has no effect —
  `make apply` and `make configure-llm` both re-render over it. `make apply`
  always renders; `make configure-llm` additionally updates the ConfigMap and
  restarts the gateway, which is the re-run path after a `.demo.env` edit.
- **The gateway holds the only upstream LLM key**, as `LLM_API_KEY` in the
  `agentgateway-llm` Secret (ns `mcp`), seeded out-of-band by
  `make seed-llm-secret`. The agents hold no vendor key at all
  (`make smoke-llm` asserts it is absent from both agent pods).
- **The gateway pins `model:`, so the agents send no model.** Every provider
  fragment sets `model:` in its `ai:` backend, which agentgateway documents as
  overriding whatever the client requests. `buildLlm` therefore has **no**
  `LLM_PROVIDER`/`LLM_MODEL` to read and no per-vendor branch — it is a single
  `createOpenAICompatible` call sending the constant model name
  `model-pinned-at-gateway` (`packages/agent-runtime/src/llm.ts`). A
  direct-to-vendor mode existed once (`anthropic`/`ollama` branches calling out
  directly) and was deleted, not fixed: it bypassed the `llm:invoke` scope check
  and put a static vendor key back in the agent's environment.
- **`buildLlm`** (`packages/agent-runtime/src/llm.ts`): `buildLlm(cfg, {
  accessToken })` builds an OpenAI-compatible client (`@ai-sdk/openai-compatible`
  — NOT `@ai-sdk/openai`, whose provider function defaults to the Responses API
  since ai@5 and would POST `/llm/responses`) with `baseURL` pointed at the
  `/llm` route and `apiKey` set to the exchanged `aud=llm-gateway` JWT — sent as
  the OpenAI `Authorization: Bearer`, which the gateway validates and swaps for
  the configured vendor's API key upstream.
- **`obtainLlmToken`** (per-app `apps/agent-{copilot,specialist}/src/llm-token.ts`;
  cached for `TOKEN_EXCHANGE_CACHE_TTL_SECONDS` keyed on sub/scope/audience/acr;
  the token endpoint comes from `CURITY_ISSUER`'s RFC 8414 metadata via
  `resolveAuthorizationServer`, never from config): `agent-copilot` obtains the
  token per-request in `server.ts` after the MCP exchange and **before** opening
  the MCP toolset, so a token failure returns `502 llm_unavailable` without leaking
  a toolset connection. `agent-specialist` threads the token through its `runLlm`
  dependency (`accessToken`) — obtained inside `runRemediation`, within the same
  try/finally that closes the MCP toolsets.
  Both build the model per-request (no client cached across requests).
- **Curity.** New `llm:invoke` scope; both agents' `perAudience` policy in
  `token-exchange.js` gained `'llm-gateway': { scopes: ['llm:invoke'] }` (see the
  policy table in §3.2). There is **no new Curity client** for this hop —
  `llm-gateway` is just an audience the gateway validates; since the route does
  no re-exchange, it needs no client secret or shim.

#### `llm:invoke` is a user-delegated scope — it must be granted at every hop that narrows it

`llm:invoke` originates in the **user's** access token (the LLM call is
on-behalf-of the user) and is then narrowed down the delegation chain by RFC 8693
exchanges. Curity's exchange procedure computes `requested ∩ subject ∩ policy` at
each hop (`token-exchange.js`), so the scope drops out of the chain the moment any
one link omits it. Granting it end-to-end touches **eight** places — miss one and
the exchange fails with `invalid_scope: no scope intersects subject + policy` (or,
if the *client* isn't allowed to request it, Curity's `No valid scope was
requested`). The full grant map:

| # | Where | Purpose |
|---|-------|---------|
| 1 | `configmap.yaml` global `<scopes>` | the scope exists at all |
| 2 | `token-exchange.js` `perAudience` `llm-gateway → llm:invoke` (both agents) | an agent may narrow to it for `aud=llm-gateway` |
| 3 | `configmap.yaml` **web** client `<scope>llm:invoke` | the user's login token *may* carry it |
| 4 | `configmap.yaml` **`<ephemeral-client>`** `<scope>llm:invoke` | the agents (CIMD clients) may *request* it in an exchange |
| 5 | `apps/web/src/auth.ts` login `scope` | the user token *does* carry it after login |
| 6 | `apps/web/src/app/chat.tsx` step-up re-auth `scope` | the **post-MFA** token keeps it (the step-up scope string *overrides* the login default — omitting it silently strips `llm:invoke` on the privileged path) |
| 7 | `token-exchange.js` `perAudience` `agent-specialist → …llm:invoke` (copilot) | the copilot→specialist **delegation** token carries it |
| 8 | copilot `SPECIALIST_SCOPE` (`agent-copilot.yaml` env + `config.ts` default) | the copilot *requests* it in the A2A delegation exchange |

  Rows 1–5 cover the copilot's direct `/llm` calls (read flow); 6–8 additionally
  cover the specialist's `/llm` calls during a privileged remediation (restart
  flow), because the specialist's *subject* token is the `aud=agent-specialist`
  token the copilot mints for it.

- **External DNS egress for the gateway.** The `/llm` backend is a public host —
  whichever provider is configured — so agentgateway must resolve an external
  name — unlike every other backend (all in-cluster `*.svc.cluster.local`).
  agentgateway's Rust (hickory) resolver inherits the pod's `resolv.conf`
  (`ndots:5`, cluster search domains) and, with defaults, fails on an external
  host with `503 "backends required DNS resolution which failed"
  (NoHealthyBackend)` where glibc/Node succeed. Two causes, both fixed via the
  config schema's top-level `config.dns` block
  (`k8s/workloads/agentgateway-config.yaml`, applied regardless of provider): the
  measured case, Azure OpenAI's host, has **no AAAA record** (`ENODATA`) so
  `lookupFamily: V4Only` drops the IPv6 lookup, and its A answer is a CNAME chain
  + several records that overflows the 512-byte UDP limit so `edns0: true` lets
  CoreDNS return it whole (without EDNS the truncated response is not
  recovered). In-cluster backends are unaffected (single small A records). These
  two knobs were measured against Azure specifically; Anthropic, the other
  provider driven end to end ([`docs/llm-providers.md`](llm-providers.md) §3),
  works with them unchanged. They are conservative defaults for any external
  host and unlikely to hurt OpenAI or Gemini, but have not been re-measured
  against them.

### 3.7 MCP protocol revision (2026-07-28) and era negotiation

The MCP servers and clients run the **v2 SDK** —
`@modelcontextprotocol/server`, `/client` and `/node`, which replaced the single
`@modelcontextprotocol/sdk` package. The wire protocol is revision **2026-07-28**,
whose relevant change here is that it **removes sessions**: no `initialize`
handshake, no `Mcp-Session-Id`, and a per-request `_meta` envelope instead. A
client opens with a `server/discover` probe and every subsequent request carries
`MCP-Protocol-Version`, `Mcp-Method` and — on `tools/call` — `Mcp-Name: <tool>`.

**Serving.** Each MCP server builds one `createMcpHandler(factory, { legacy:
'reject' })` and mounts it through `toNodeHandler`. The factory runs **once per
HTTP request** and is handed the caller's `AuthInfo`, which is where the
per-request `subject_token` comes from — nothing is shared between requests, so a
token can never outlive the exchange it was minted for.

**Authentication seam.** The SDK deliberately never reads credentials from
headers; it takes them as pass-through `AuthInfo` on `req.auth`. `authMiddleware`
therefore publishes the validated bearer (and, for mcp-ops, the caller's `roles`,
which the `set_deployment_image` gate needs) there after its own checks pass. The
authorization model is unchanged by the migration — scope, `act`-chain and step-up
are all still enforced in the middleware, ahead of any MCP dispatch.

**No 2025 fallback — and the absence is load-bearing.** Servers reject 2025-era
callers and clients pin `versionNegotiation: { mode: { pin: '2026-07-28' } }`. This
is not housekeeping: a 2025 hop carries **no `Mcp-Name` header**, and the gateway's
per-tool authorization rules key on exactly that header. A silent downgrade would
therefore not merely lose features, it would open an authorization gap — the tool
name the gateway is meant to gate on would simply cease to exist, while every call
kept succeeding. Pinning converts that into a loud connect failure.

During the migration both sides *did* run permissive (`legacy: 'stateless'` +
`mode: 'auto'`), because agentgateway sat in the middle and its support was
unverified; a gateway that only spoke 2025 had to degrade the hop rather than break
it. Once v1.4.1 was confirmed to negotiate 2026-07-28 on both tiers, the permissive
setting became pure downside and was removed. The lesson worth keeping: *a
compatibility fallback that silently disables an authorization input is a
vulnerability, not a courtesy.*

`make smoke-mcp-protocol` (`scripts/smoke-mcp-protocol.sh`) is the only check that
observes the revision negotiated *end to end*, through the gateway, with the real
v2 client — it hard-fails on anything but 2026-07-28 and re-checks tier filtering
and cross-tier denial. Because the servers' own support is pinned by
`apps/mcp-*/tests/mcp-http.test.ts`, a mismatch there indicts the gateway rather
than the origin. Note this also binds **external** clients: MCP Inspector
(`make mcp-inspector-read`/`mcp-inspector-write`) must speak 2026-07-28 or it is refused at
connect.

### 3.7.1 Gateway-side authorization unlocked by the new revision

Two rules run *at the front door*. They live in agentgateway's `authorization`
policy, key on the tools/call **body** — which the gateway parses before route
policies run (v1.6.0+) — and are covered by `make smoke-gateway-authz`.

| Rule | Keyed on | Downstream check that remains |
|---|---|---|
| `set_deployment_image` requires role `sre` | `mcp.tool.name` | mcp-ops `toolRoleDenial` (authoritative) |
| namespace must be `prod` | `mcp.tool.arguments.namespace` | ops-api/inspect-api Kubernetes RBAC, two hops later |

**Why `authorization` and not `mcpAuthorization`.** The MCP-layer policy couples
call-denial to `tools/list` visibility — a tool the gateway will not let you call
is also hidden from listing. Gating `set_deployment_image` there would make it
invisible to an `oncall` caller, and the specialist's LLM, never seeing the tool,
would loop silently rather than relay a denial. `authorization` is the HTTP-layer
policy and takes no part in `tools/list`, so the call is refused while the tool
stays visible — the distinction that made this possible at all.

**The body is the input, not a header.** Until agentgateway v1.5.0 the `mcp`
CEL context was unavailable to route-level policies, so both rules read the
client-sent `Mcp-Name` and `Mcp-Param-Namespace` (SEP-2243) headers — values a
caller could set to disagree with the body. Since the v1.7.0 pin the gateway
parses the JSON-RPC body itself, the tools no longer declare `x-mcp-header`, and
the smoke suite sends deliberately lying headers to prove they are ignored.

**Two honest limits.** The role rule cannot evaluate true when the `roles` claim
is absent, so it *fails open* — mcp-ops's `toolRoleDenial` remains the
authoritative check, and the gateway rule is a first line rather than the only
one. And for route-level policies `extAuthz` runs *before* `authorization`
(measured on v1.4.1), so a denied tool-call still performs the OBO exchange: the
privileged token is minted and then discarded unused. The deny stops the request
reaching mcp-ops; it is not a way to avoid minting the token.

**Buying back the legible denial.** Enforcing at the edge costs something the
downstream check gave for free. agentgateway answers with a bare HTTP 403 and
cannot put a message in the body, so the denial arrives at the client as a
*transport* error rather than an MCP tool result. Left to propagate, the AI SDK
reports only "tool call failed" and the model fills the gap — the observed answer
was *"I do not have permissions… run kubectl yourself"*, which is both vague and
wrong about who lacked permission (the user, not the agent), and which coaches the
user around the control that just fired. Restoring legibility took two changes, and
both were necessary:

1. `openMcpToolset` catches a 403 and returns a factual
   `{ error: 'forbidden', tool }` result instead of throwing.
2. The specialist's system prompt requires it to name the refused tool, attribute
   the refusal to the user's authorization, and never offer a bypass route.

(1) alone did not work: the model ignored guidance embedded in the tool payload.
That failure is worth keeping in mind rather than working around — **tool output is
untrusted data**, and a system that obeys imperatives smuggled through it is the
prompt-injection weakness this architecture exists to argue against. Behavioural
policy belongs in the system prompt; tool results carry facts. The result carol
(`oncall`) now sees: *"The set_deployment_image tool was refused with a 403
authorization error. You are not authorized to update the image of the
order-service deployment in the prod namespace. No changes were made."*

**Response caching.** Revision 2026-07-28 adds cacheable results (`ttlMs` /
`cacheScope`). It is inert here: the client default TTL is `0`, so nothing is served
from cache unless a server sends an explicit hint, and `tools/call` is never
cacheable at all. `tools/list` *is* cacheable and *is* identity-dependent in this
topology (the gateway filters it per tier), so `openMcpToolset` sets
`cachePartition` to the token's `sub` — belt-and-braces, to keep the identity
boundary correct if a shared cache store or a server-side hint is ever introduced.

---

## 4. Configuration model

Configuration is **all environment variables** (12-factor); each service has a
`config.ts` that reads + defaults them. There is no config file baked into images.

Representative variables (see `k8s/workloads/*.yaml` for the authoritative set):

| Variable | Used by | Meaning |
|---|---|---|
| `CURITY_ISSUER` | all | OIDC issuer (`…/oauth/v2/oauth-anonymous`) |
| `CURITY_JWKS_URI` | all validators | JWKS endpoint for verification |
| `EXPECTED_AUDIENCE` | all validators | the audience this server accepts |
| `REQUIRED_SCOPES` | resource servers | scope gate |
| `REQUIRED_ACR` | `mcp-ops`, `ops-api` | step-up requirement (`mfa`) |
| `<DOWNSTREAM>_URL` / `_AUDIENCE` | exchange clients | the next hop's address and RFC 8693 exchange audience. **For MCP hops that is all:** the authorization server, token endpoint and scope are discovered (`mcp-oauth-client.ts`), and the MCP servers' URL is the agentgateway's PUBLIC name (`https://mcp-gateway.localtest.me/<tier>/mcp`) because RFC 9728 requires the PRM `resource` to equal the URL the client calls. `_SCOPE` survives only on the non-MCP hops (`SPECIALIST_SCOPE`, `LLM_GATEWAY_SCOPE`). |
| `MCP_DISCOVERY_TTL_SECONDS` | the two agents | reuse window for MCP authorization discovery (401 → RFC 9728 → RFC 8414). Code default 600; the manifests set `0` so every question shows the chain in the trace and OBO log. |
| `TOKEN_EXCHANGE_CACHE_TTL_SECONDS` | the two agents | reuse window for the agents' RFC 8693 exchange caches (MCP, LLM, A2A tokens). Code default 60; the manifests set `0` so every question shows its exchanges. |
| `CURITY_CLIENT_ID` + `CURITY_AGENT_PRIVATE_KEY_PEM` | the two agents | CIMD client_id URL + RSA key for `private_key_jwt` |
| `CURITY_CLIENT_ID` + `CURITY_CLIENT_SECRET` | agentgateway (shim) + the MCP servers | `client_secret_basic` credentials |
| `LLM_GATEWAY_URL` / `_AUDIENCE` / `_SCOPE` | the two agents | agentgateway's `/llm` route + the `aud=llm-gateway`/`scope=llm:invoke` exchange. The agents have no `LLM_PROVIDER`/`LLM_MODEL` — the gateway pins the model and the vendor is a gateway-side choice ([`docs/llm-providers.md`](llm-providers.md)) — and hold no vendor credential. |
| `LLM_API_KEY` (+ `AZURE_OPENAI_ENDPOINT` for azure) | `.demo.env`, consumed by `make seed-llm-secret` / `render-gateway-config.sh` | the one upstream LLM credential in the system, seeded into `agentgateway-llm` (ns `mcp`) — never present on the agent pods |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME`, `SPIFFE_SVID_PATH` | all | tracing + workload-identity attribute |

**Secrets are never inline in workload manifests.** `kubectl apply` is idempotent
by desired state, so re-applying a Deployment that embeds a Secret would clobber
real values. All credentials are seeded out-of-band via `make seed-*`
(see the [README](../README.md)) — including the configured LLM provider's API key,
which lives solely in the `agentgateway-llm` Secret (`make seed-llm-secret`,
folded into `make seed-secrets`; see [`docs/llm-providers.md`](llm-providers.md)).

---

## 5. Deployment model

- **Images.** Eight app images built from a shared monorepo build context (the
  `Dockerfile`s `COPY` the workspace and `pnpm install` once). `make images`
  builds all eight — the seven services plus `exchange-shim` — and `kind load`s
  them. `.dockerignore` excludes host
  `node_modules` (pnpm host-absolute symlinks otherwise break the container build).
- **Manifests.** Plain YAML under `k8s/workloads/`. Each workload = Deployment +
  Service + ServiceAccount + a `spiffe-helper` sidecar + the SVID/CSI volumes.
  `make apply` applies Curity, the prod namespace, all workloads (including the
  agentgateway), the `ClusterSPIFFEID` CRs, the edge gateway routes, and the
  telemetry config, then runs `make routing`.
- **MCP front door (agentgateway).** `k8s/workloads/agentgateway-config.yaml`
  deploys the standalone **agentgateway** in the `mcp` namespace with its co-located
  `exchange-shim` sidecar — the MCP front door for both MCP servers (see §3.5).
  `mcp-ops`/`mcp-inspect` carry no `istio.io/use-waypoint`; the MCP authz
  path uses neither the Kubernetes Gateway API CRDs nor the `istio-waypoint`
  GatewayClass. Fine-grained `act`-chain + step-up stay in the resource servers.
  The agents reach the gateway by its public edge host (`mcp-gateway.localtest.me`,
  TLS on the Istio gateway) because the RFC 9728 `resource` they verify equals
  that URL.
- **apis-tier waypoint.** The backend resource servers keep the
  Istio-native pattern: `k8s/istio/apis-l7-authz.yaml` (applied by `make apply`)
  deploys an `apis-waypoint` Gateway with a `RequestAuthentication` (Curity JWKS)
  and per-Service `AuthorizationPolicy` rules that pin `inspect-api`/`ops-api` to the
  mTLS principal of the one MCP server that fronts each (`cluster.local/ns/mcp/sa/
  mcp-inspect` / `mcp-ops`) plus the token's audience and scope, with a
  `/healthz` carve-out. `inspect-api.yaml`/`ops-api.yaml` opt in via
  `istio.io/use-waypoint: apis-waypoint`. This is the only remaining consumer of
  the Gateway API CRDs (`make gateway-api-crds`), which is why `make platform`
  still installs them. See `architecture.md` §6. One ordering rule: istiod
  fetches the `RequestAuthentication`'s JWKS exactly once, when it first builds
  the waypoint's filter, and pins a placeholder key if Curity is not yet serving
  it — so `make apply` runs `scripts/jwks-guard.sh wait` before applying this
  file, and `make jwks-check` / `make jwks-heal` detect and repair the pinned
  state (`CLAUDE.md` fact #38).
- **mcp-tier L4 caller pinning.** `k8s/istio/mcp-l4-authz.yaml` (applied by
  `make apply`) lets only `cluster.local/ns/mcp/sa/agentgateway` and
  `cluster.local/ns/web/sa/web` (the BFF's `GET /spiffe-id`) connect to
  `mcp-inspect`/`mcp-ops`. Without it, any workload could replay a stolen
  `aud=mcp-inspect`/`aud=mcp-ops` token, since the `act` chain the middleware
  matches travels inside the token. ztunnel enforces it, so there is no waypoint:
  the policies use a workload `selector` and L4 fields only (an L7 field makes
  ztunnel treat the rule as DENY), and kubelet probes are exempt by design. The
  MCP servers have no edge host for the same reason; their 401 challenges name the
  gateway route's RFC 9728 document.
- **DPoP on the agent → gateway hop.** The agents bind each `aud=mcp-gateway`
  exchange to a per-process ephemeral key (`processDpopKey`, agent-runtime) and
  present the token as `Authorization: DPoP` with a fresh proof
  (`withDpop`, applied inside `openMcpToolset` and on the `/last-token` walks; it
  rewrites only tokens that carry `cnf.jkt`). The four extAuthz routes accept
  either scheme through a CEL token location, forward the proof, method and a
  static per-route `htu` to the shim, and strip `dpop` upstream. The shim
  (`exchange-handler.ts`) verifies the proof for bound tokens before its exchange
  cache and answers a failure with `401 DPoP error="invalid_dpop_proof"`. Proof
  creation and verification live once in `packages/auth-curity/src/dpop.ts`. See
  `CLAUDE.md` fact #39 for the Curity behaviours this depends on.
- **Platform via Helm.** SPIRE (hardened chart, three namespaces), Istio Ambient
  (base/istiod/cni/ztunnel + gateway), Tempo, and Grafana — all driven
  by `make platform`.
- **Post-deploy routing.** `scripts/cluster-routing.sh` patches each app pod with
  a `hostAlias` for `curity.localtest.me` → the **istio-ingress** ClusterIP and
  mounts the mkcert root CA (pods can't reach the public `localtest.me` loopback,
  and must trust the gateway cert to fetch JWKS). It also gives the **Curity** pod
  a hostAlias for `copilot`/`specialist.localtest.me` so Curity can dereference the
  agents' CIMD documents, the **web** pod an alias for
  `mcp-gateway.localtest.me` — on a step-up challenge
  the BFF fetches the RFC 9728 document the challenge names (the gateway's
  ops-route PRM) at its *public* identifier to learn the authorization server — and
  **both agent** pods an alias for `mcp-gateway.localtest.me`, the name they run MCP
  authorization discovery against. Rewriting any of these to an internal name would
  defeat the point of a stable resource identifier.
  `make routing-check` verifies every one of these and fails on drift. Curity trusts those hosts' TLS via the mkcert CA embedded
  in its config server-truststore (`make curity-truststore`, run by `make apply`) —
  not `NODE_EXTRA_CA_CERTS`, which only reaches the Node app pods.

---

## 6. Integration points

| Integration | Mechanism | Refresh trigger |
|---|---|---|
| **SPIRE → Curity** (actor trust) | Procedure fetches SPIRE's JWKS at runtime from the OIDC Discovery Provider | No manual step — keys are fetched per `kid` and refetched on a cache miss, so SPIRE key rotation self-heals. |
| **Procedure → Curity config** | `embed-curity-procedures.sh` Base64-injects the JS into the configmap | `make curity-procedures` (run automatically by `make apply`) |
| **CAs → Curity truststore** | `embed-mkcert-ca.sh` embeds the mkcert root CA (CIMD fetch) AND the shared root CA (`certs/shared-ca/root-cert.pem`, for the SPIRE JWKS fetch), each with its real key `<size>`, into the configmap's `<server-truststore>` — in the rendered copy `.gen/curity-configmap.yaml` only; the tracked configmap keeps the sentinels empty | `make curity-truststore` (run by `make apply`, which applies the rendered copy); machine-specific, re-run after `make certs` / `make gen-ca` |
| **Theme CSS → Curity config** | `embed-curity-theme.sh` Base64-embeds `k8s/curity/theme/{theme,custom}.css` into the configmap's `<themes><default-theme>` (Curity 11's config-native Look & Feel), so the login/consent pages carry the web app's palette | `make curity-theme` (run by `make apply`); pinned by `scripts/test-embed-curity-theme.sh` (`make test-scripts`). Apply to a running Curity via the `idsh load merge` path (§8) — no restart, no HSQLDB wipe |
| **Curity → agent CIMD docs** | Curity dereferences each agent's `client_id` URL (metadata + JWKS) via the `cimd-fetch` http-client over the gateway | per token exchange (no manual refresh) |
| **Agents → gateway PRM → Curity RFC 8414** (MCP authorization discovery) | each agent probes the gateway route (401), fetches its RFC 9728 document and Curity's authorization-server metadata, then exchanges at the discovered `token_endpoint` | per question (`MCP_DISCOVERY_TTL_SECONDS=0` in the manifests; code default 10 min); forced again on any 401 from the transport |
| **Edge gateway → Curity** | re-encrypt upstream with `insecureSkipVerify` (Curity's pod cert is self-signed) | static |

---

## 7. Key implementation decisions

- **Curity is the sole issuer.** Every token — user and exchanged — comes from
  Curity. No component mints its own.
- **SPIFFE as `actor_token`, not as transport.** SPIRE JWT-SVIDs are
  application-layer OAuth credentials; Istio mTLS is the separate transport
  plane. Two identity systems, two layers — but **one shared root CA**: istiod's
  signing cert (Istio plug-in CA `cacerts`) and SPIRE's server CA (disk
  `UpstreamAuthority`) are both intermediates under a single cluster root, so all
  X.509 chains to one anchor. The roots are generated locally and seeded
  out-of-band (`make gen-ca` / `seed-istio-ca` / `seed-spire-ca`); the root key is
  never pushed to the cluster. (Direct SPIRE→ztunnel issuance needs enterprise
  Istio; shared-root is the OSS equivalent.)
- **Thin MCP servers + backend resource servers.** MCP servers hold no cluster
  credentials; only `inspect-api`/`ops-api` do, behind minimal RBAC. This is the
  third OBO hop and keeps the blast radius of a compromised MCP small.
- **Standard `acr` claim, written procedurally.** Curity rejects a custom claim
  *definition* named `acr` (reserved), but a token procedure can set
  `accessTokenData.acr` / `tokenData.acr` directly. The auth-code procedure
  (`acr-passthrough`) sets it at login; the exchange procedure re-emits it on
  every hop — so the standard OIDC claim flows end-to-end with no custom claim.
- **Fetch the SPIRE JWKS at runtime** (rather than embedding a snapshot) — the
  token-exchange procedure runs on Nashorn and reaches the SPIRE OIDC Discovery
  Provider over an in-cluster hop through the `http-client-spiffe` facility
  (truststore-validated TLS against the shared root CA), caches the jose4j
  resolver per worker thread, and refetches on an unknown `kid` at most once per
  30 s. So a fresh cluster or a SPIRE key rotation self-heals with no manual
  snapshot step (the earlier `make spire-jwks-snapshot` tooling is gone).
- **A2A step-up is message-encoded** because the A2A SDK swallows executor
  throws; the structured 401 challenge rides in the task message instead.
- **No external policy engine (OPA/Cedar).** Authorization is expressed in
  Curity claims/procedure + JWT claim checks at each resource server.
- **Curity's pages are themed from config, not template overrides.** Curity 11
  renders every login/consent/redirect page from `main.css` plus
  `curity-theme.css`, a sheet of CSS custom properties, and the configmap's
  `<themes><default-theme>` block can override them (`theme-css-properties`),
  append free CSS (`theme-custom-css`) and set template variables
  (`_configured_body_background=body-dark` switches on the built-in dark variant
  with the white logo). The demo ships the web app's palette that way — no
  Velocity overrides, no volume mounts, one more Base64-embedded source next to
  the procedures. The font deliberately stays Curity's Roboto: the templates'
  CSP pins `font-src 'self'` with no variable to widen it, so matching the app's
  Figtree would mean shipping woff2 files into the pod.

### Descoped / deferred

- **RFC 9396 RAR** — Curity supports `authorization_details` only for Verifiable
  Credential Issuance; the stock authorize endpoint rejects general RAR before a
  token procedure runs. The originally-planned delegated change-ticket beat is
  therefore not implemented.
- **RFC 8705 cert-bound tokens** and **DPoP** — tracked follow-ons; bearer +
  mesh mTLS is the current posture.

---

## 8. Operational considerations

- **Cluster recreation invalidates ClusterIPs** → re-run `make routing`. SPIRE
  key rotation is handled automatically — the procedure refetches SPIRE's JWKS
  on an unknown kid.
- **`kubectl rollout restart deploy/curity` discards the HSQLDB volume** → the
  `seed-users` init container re-creates alice/carol/bob + their TOTP enrolments
  from the `curity-demo-users` Secret with the same secrets; only consent grants
  and sessions are lost ([`curity-seed.md`](curity-seed.md) §Accounts).
- **Tempo retention is 30 minutes** (ephemeral demo storage) — query traces
  within ~25 minutes of driving the demo, or empty TraceQL results will look
  like a broken pipeline when it's just expiry.
- **Health probes are unauthenticated** (`/healthz`, `/api/health`); the
  Collector drops their spans via a `filter/health` processor so they don't
  swamp the trace view.
- **Testing.** Each package/app ships vitest unit tests (`*.test.ts`); the
  end-to-end auth behavior is covered by `make smoke`: routing and JWKS checks,
  the MCP discovery chain at the gateway (`smoke-mcp-discovery`, needs no token),
  OBO, A2A, step-up + role-denial, the LLM egress (`smoke-llm`: a positive
  `aud=llm-gateway` chat completion, a negative denial of an `aud=mcp-gateway`
  caller at the gateway, and an assertion that no LLM key is present on the agent
  pods), the MCP revision negotiated end to end (`smoke-mcp-protocol`) and the
  gateway's role/namespace rules (`smoke-gateway-authz`). `make test-scripts` pins
  the shell-side contracts (gateway-config render, theme embed, user seeding, MCP
  discovery config, JWKS guard). `pnpm turbo run build typecheck test` runs the
  full TypeScript check.

---

## See also

- [`architecture.md`](architecture.md) — system overview, topology, trust model.
- [`README.md`](../README.md) — prerequisites, quick start, troubleshooting.
