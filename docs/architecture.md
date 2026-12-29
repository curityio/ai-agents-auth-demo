# Architecture

This document describes the **as-built** system: an end-to-end demonstration of
authentication and authorization for AI agents running on Kubernetes. It is the
canonical reference for *what exists and how the pieces fit together*. For
module-level implementation detail see [`design.md`](design.md); to run the
system see the [README](../README.md).

---

## 1. What the system is

A DevOps/SRE **copilot**: a user asks an AI agent to investigate and remediate
an incident. The agent reads observability data and — for privileged actions —
delegates to a specialist agent that restarts workloads. Every hop is
authenticated and authorized, and the user's identity plus the full chain of
acting agents is provable at the resource that finally touches the cluster.

The demo's thesis: **three independent identity planes, enforced together.**

| Plane | Question it answers | Mechanism |
|---|---|---|
| **Human** | *On whose behalf?* | Curity OIDC user token → propagated as `sub` through every exchange |
| **Workload** | *Which software is acting?* | SPIFFE JWT-SVID per pod → presented as the `actor_token`; recorded in the nested `act` chain |
| **Assurance** | *How strongly did the human authenticate?* | `acr` claim (RFC 9470 step-up); privileged actions require `acr=mfa` |

These ride on top of Istio Ambient **mTLS** (transport identity) and Kubernetes
**RBAC** (what the final actor may touch). No single mechanism is trusted alone.

---

## 2. Component responsibilities

| Component | Namespace | Port | Responsibility |
|---|---|---|---|
| **web** | `web` | 3000 | Next.js BFF. OIDC login (Auth.js + Curity), httpOnly session cookie, forwards the user token to the copilot. The access token never reaches the browser. Also serves the demo's visibility endpoints (`/api/obo-chain`, `/api/spiffe-identities`, `/api/tools`, and the `AUTH_DEBUG`-gated `/api/tokens`), which proxy the agents' debug routes with the session's token — see `design.md` §2 *Visibility surfaces*. |
| **agent-copilot** | `agents` | 8081 | Front-line AI agent (Vercel AI SDK) and a spec-shaped **MCP client**. Validates the user token. For a read it learns the MCP front door's authorization server, token endpoint and scope from the server itself (unauthenticated probe → 401 `resource_metadata` → RFC 9728 → RFC 8414; only the URL `https://mcp-gateway.localtest.me/inspect/mcp` and the RFC 8693 `audience` are configured) and exchanges for a hop-scoped `aud=mcp-gateway` token; for a privileged action it exchanges for an `agent-specialist` token (over A2A). Every model call is also a governed hop: it exchanges for `aud=llm-gateway`/`scope=llm:invoke` and drives its tool-calling loop against agentgateway's `/llm` route — never the LLM provider directly. |
| **agent-specialist** | `agents` | 8082 | Privileged **LLM agent** (Vercel AI SDK). Exposes an A2A endpoint that takes a natural-language remediation goal. Discovers each route's authorization server the same way the copilot does, then acquires **two** `aud=mcp-gateway` tokens — `ops:write` first (the role + scope gate), then `inspect:read` — and reaches both MCP servers **through the agentgateway** (`/ops/mcp` + `/inspect/mcp`), running a tool-using LLM loop to inspect, act, and verify (`get_deployment` to read; `restart_deployment`/`set_deployment_image`/`scale_deployment` to write). All authz gates fire **outside** the LLM loop: the `ops:write` exchange (role + scope gate) and the `acr=mfa` step-up pre-check both run **before** the model is ever invoked. Its RFC 9470 challenge is built from what discovery learned about the ops route (the PRM's `acr_values_supported`, the selected scope, the PRM URL), not from configuration. Like the copilot, its model calls are exchanged to `aud=llm-gateway`/`scope=llm:invoke` and routed through agentgateway's `/llm` route. |
| **mcp-inspect** | `mcp` | 8080 | MCP server (Streamable HTTP, revision 2026-07-28 only), read tier. Validates the OBO token, then exchanges it again to call `inspect-api`. Thin client — holds no data and no cluster credentials. |
| **mcp-ops** | `mcp` | 8080 | MCP server (same transport + revision as above), privileged tier. Validates the OBO token (incl. step-up), then exchanges it to call `ops-api`. Thin client. |
| **inspect-api** | `apis` | 8084 | Resource server backing the read tier. Validates the token (Actor Profile: conforming `act`, outermost actor `mcp-inspect`; the copilot-direct and specialist-remediating chains beneath it are audit context), then reads pods/logs and deployment state from the `prod` namespace via its own narrowly-scoped Kubernetes RBAC (`get,list` on pods and deployments). |
| **ops-api** | `apis` | 8083 | Resource server backing the privileged tier. Validates the token (Actor Profile: conforming `act`, outermost actor `mcp-ops` + step-up), then `patch`es deployments in `prod` via its own RBAC. |
| **Curity Identity Server** | `curity` | 8443 | The **sole** token issuer. OIDC for the user; RFC 8693 token exchange for every agent/MCP hop; hosts the SPIFFE-aware token-exchange procedure. |
| **SPIRE** (server/agent/CSI) | `spire*` | — | Issues and rotates SPIFFE JWT-SVIDs (5-minute TTL) to every workload via a `spiffe-helper` sidecar. |
| **Istio Ambient** (ztunnel/cni/istiod) | `istio-system` | — | Transparent ztunnel L4 mTLS for all in-mesh traffic. |
| **Istio edge gateway** | `istio-ingress` | 80/443 | Terminates TLS for `app`/`curity`/`grafana`, the two agents' CIMD hosts (`copilot`/`specialist`), the two MCP hosts (`mcp-ops`/`mcp-inspect`, so their RFC 9728 metadata is browsable) and `mcp-gateway` (the MCP front door, which the agents call by that public name); the single ingress into the cluster. |
| **agentgateway** (+ co-located `exchange-shim`) | `mcp` | 8080 | The MCP front door for BOTH MCP servers, **and** the LLM egress gateway. Three path-scoped routes on one listener: `/inspect/mcp` → mcp-inspect, `/ops/mcp` → mcp-ops, `/llm` → the configured LLM provider. For MCP: answers unauthenticated calls with a 401 naming its per-route RFC 9728 document (`resource`, `scopes_supported`; the ops route adds `acr_values_supported`) — the document the agents discover the authorization server from — validates the caller's `aud=mcp-gateway` JWT, applies **coarse per-tier scope authz** (per-route `ops:write`/`inspect:read`) and filters `tools/list` by that tier scope. Its MCP-layer policy does *not* split ops tools by role (that would hide the tool from `tools/list`); two HTTP-layer `authorization` rules instead deny `set_deployment_image` without the `sre` role (keyed on `mcp.tool.name`) and any explicit namespace other than `prod` (`mcp.tool.arguments.namespace`), both parsed from the tools/call body, with mcp-ops remaining the authoritative role check. For each tool-call it drives an `extAuthz` call to the co-located `exchange-shim` (`:8090`, same pod), which performs the RFC 8693 OBO exchange using the gateway's SPIFFE JWT-SVID as the `actor_token` and swaps the narrowed downstream token onto the request. Inserts one `act` position (`…/ns/mcp/sa/agentgateway`). Applies the OAuth Actor Profile's structural and outermost-actor checks to its own inbound tokens as deny-only rules (first line, fails open); step-up stays in the resource-server middleware. For `/llm`: validates a separate `aud=llm-gateway` JWT, requires `llm:invoke`, and injects the **only** upstream LLM provider API key in the system (`backendAuth.key`) — no shim and no further nesting (the provider is outside the trust domain, so there is no downstream workload); the inbound `act` must still conform and name one of the two agents. The provider block is generated from `.demo.env`; see `llm-providers.md`. |
| **OTel Collector → Tempo → Grafana** | `telemetry` | — | Distributed tracing. Identity attributes ride on the spans so the whole OBO chain is visible in one trace. |
| **prod** sample workloads | `prod` | — | Two sample deployments, `order-service` and `checkout-service` (busybox), that the copilot observes and the specialist restarts, scales or re-images. |

> **Naming: one workload, two OAuth roles.** The gateway appears under two names on
> purpose, and they answer different questions. **`agentgateway`** is the *workload* —
> one pod, one Kubernetes ServiceAccount, and therefore one SPIFFE ID
> (`spiffe://demo.curity.local/ns/mcp/sa/agentgateway`, derived mechanically from the
> SA by SPIRE). That is the name you see in every `act` chain, because `act` records
> which *workload* acted. **`mcp-gateway`** and **`llm-gateway`** are *audiences* —
> the two OAuth roles that single workload plays (MCP front door, LLM egress). That is
> why a token can read `aud=mcp-gateway` while the chain reads
> `act: … ▸ agentgateway`: same box, different question. The split is deliberate —
> workload identity is attested by SPIRE from pod attributes, whereas the OAuth role is
> asserted by Curity from configured policy, and the demo's whole argument is that these
> are two independent facts stapled together at each hop. Renaming the SPIFFE ID to
> `mcp-gateway` would be wrong, not merely churn: it would deny that the same workload
> also fronts `llm-gateway`.

The two MCP servers (`mcp-inspect`, `mcp-ops`) are **thin clients**: they
authenticate the caller and re-exchange the token to a backend resource server
(`inspect-api`, `ops-api`). The backend servers live in their own `apis` namespace —
separate from the thin clients in `mcp` — and are the only components holding
Kubernetes API credentials, each bound to a minimal RBAC Role in the `prod`
namespace.

---

## 3. Deployment topology

<img src="architecture-animated.svg" alt="System topology: browser → istio-ingress → web (BFF) → agent-copilot, fanning out via MCP to mcp-inspect/inspect-api (read path) and via A2A to agent-specialist → mcp-ops/ops-api (privileged path), with SPIRE issuing JWT-SVIDs and Curity performing RFC 8693 token exchange at every hop." width="100%">

<sub>The read path (lilac) and the privileged path (amber). Each namespace's JWT-SVID drops from SPIRE as the request reaches it, and each hop exchanges its token at Curity. The chart below is the precise version: the agents reach agentgateway by its public name through the edge gateway, the shim's exchange differs per route, and the LLM provider sits outside the cluster.</sub>

<details>
<summary>Show static diagram</summary>

<a href="architecture.svg"><img src="architecture.svg" alt="System topology: browser → istio-ingress → web (BFF) → agent-copilot, fanning out via MCP to mcp-inspect/inspect-api (read path) and via A2A to agent-specialist → mcp-ops/ops-api (privileged path), with SPIRE issuing JWT-SVIDs and Curity performing RFC 8693 token exchange at every hop." width="100%"></a>

</details>

```mermaid
flowchart TB
  subgraph browser["Browser"]
    U["Alice / Carol / Bob"]
  end

  subgraph ingress_ns["istio-ingress namespace"]
    GW["Istio edge gateway<br/>(TLS termination)"]
  end

  subgraph web_ns["web namespace (ambient)"]
    W["web — Next.js BFF"]
  end

  subgraph agents_ns["agents namespace (ambient)"]
    A1["agent-copilot"]
    A2["agent-specialist"]
  end

  subgraph mcp_ns["mcp namespace (ambient)"]
    GWY["agentgateway<br/>(JWT + per-tier scope authz)<br/>+ exchange-shim (OBO)<br/>+ /llm egress (provider key-inject)"]
    M1["mcp-inspect"]
    M2["mcp-ops"]
  end

  subgraph apis_ns["apis namespace (ambient)"]
    B1["inspect-api"]
    B2["ops-api"]
  end

  subgraph prod_ns["prod namespace"]
    V["sample deployments"]
  end

  subgraph curity_ns["curity namespace"]
    C["Curity Identity Server"]
  end

  subgraph spire_ns["spire namespaces"]
    S["SPIRE server + agent"]
  end

  subgraph external["External (HTTPS egress)"]
    LLM["LLM provider<br/>(openai / anthropic / gemini / azure)"]
  end

  U -- "OIDC code+PKCE / https" --> GW
  GW --> W
  W -- "user token (Bearer)" --> A1
  A1 -- "A2A (OBO token)" --> A2
  A1 -- "MCP via mcp-gateway.localtest.me<br/>(aud=mcp-gateway)" --> GW
  A2 -- "MCP via mcp-gateway.localtest.me<br/>(aud=mcp-gateway)" --> GW
  GW -- "/inspect/mcp, /ops/mcp" --> GWY
  A1 -- "LLM (aud=llm-gateway)" --> GWY
  A2 -- "LLM (aud=llm-gateway)" --> GWY
  GWY -- "/inspect/mcp<br/>(shim OBO → inspect:read)" --> M1
  GWY -- "/ops/mcp<br/>(shim OBO → ops:write)" --> M2
  GWY -- "/llm<br/>(backendAuth.key → provider key)" --> LLM
  M1 -- "Bearer (re-exchanged)" --> B1
  M2 -- "Bearer (re-exchanged)" --> B2
  B1 -- "list pods / logs (RBAC)" --> V
  B2 -- "patch deployment (RBAC)" --> V
  W -- "OIDC code+PKCE login" --> C
  A1 & A2 -- "RFC 8414 metadata + RFC 8693 exchange" --> C
  M1 & M2 -- "RFC 8693 exchange" --> C
  B1 & B2 & A1 & A2 & M1 & M2 -. "JWT-SVID (sidecar)" .- S
```

The arrows above are the request/OBO flow. The edge gateway also terminates TLS
for the `curity`, `copilot`/`specialist` (CIMD) and `mcp-gateway` hosts. For
Curity and the agents that is purely so their discovery/`.well-known` documents are
reachable over a trusted TLS cert. The origin MCP servers have no edge host at all:
only agentgateway (and the BFF's `/spiffe-id` fetch) may connect to them
(`k8s/istio/mcp-l4-authz.yaml`). For `mcp-gateway.localtest.me` it is more: the agents CALL the MCP front door
by that name, because they are spec-shaped MCP clients that discover the
authorization server from the gateway's own RFC 9728 document, and RFC 9728 has
the client check that the document's `resource` equals the URL it uses. The
agent→gateway hop therefore enters through the edge; the gateway→MCP→API hops stay
in-mesh over ztunnel mTLS.

**LLM calls.** Both agents drive their tool-calling loops against an **LLM
provider**, but neither calls it directly. Each exchanges the user's access token
(subject) + its SPIFFE JWT-SVID (actor) for a token scoped `aud=llm-gateway`,
`scope=llm:invoke`, and calls **agentgateway's** OpenAI-compatible `/llm` route
with that token as the bearer. The gateway validates the JWT, checks
`llm:invoke`, and injects the real provider API key upstream
(`backendAuth.key`) — it is the **only** place that credential lives; the
egress from the cluster happens at the gateway, not the agent pods. Which
provider answers is generated from `.demo.env` into the gateway's config
(`openai` / `anthropic` / `gemini` / `azure`) and changes nothing above — see
[`llm-providers.md`](llm-providers.md).
This is a single RFC 8693 exchange with **no `exchange-shim` hop and no
`act`-chain enforcement**: the provider sits outside the Curity/SPIFFE trust domain, so
there is no downstream workload identity to nest — it's a one-hop credential
swap, not a delegation chain. `agent-copilot` uses it for the read/observe path;
`agent-specialist` for the privileged inspect→act→verify loop.

**Mesh membership.** `web`, `agents`, `mcp`, and `apis` are enrolled in the Istio
Ambient dataplane (ztunnel L4 mTLS). `curity`, `spire*`, and `telemetry`
stay **out of mesh** by design: Curity
terminates external TLS and must keep a stable discovery URL; SPIRE and the
telemetry stack are infrastructure, not demo workloads.

**Trust domain.** All workload identities live under
`spiffe://demo.curity.local`, with IDs of the form
`spiffe://demo.curity.local/ns/<namespace>/sa/<serviceaccount>`.

---

## 4. The two delegation chains

Every agent/MCP hop performs an **RFC 8693 token exchange** against Curity,
presenting its SPIFFE JWT-SVID as the `actor_token`. Curity narrows the scope
and audience and nests the calling workload into the token's `act` claim. The
result is a per-hop token that (a) is only valid at the next audience, (b)
carries only the scopes that audience accepts, and (c) records the entire chain
of acting workloads.

The caller authenticates to Curity differently per tier. The two **agents** are
**CIMD ephemeral clients** (Client ID Metadata Documents): their `client_id` is a
self-hosted HTTPS URL Curity dereferences for a metadata document + JWKS, and they
authenticate with an asymmetric **`private_key_jwt`** assertion — no shared client
secret. The **MCP servers** remain static `client_secret_basic` clients. Either way,
the `actor_token` (SPIFFE JWT-SVID) and the `act`-chain enforcement are identical.

**On the MCP hops, *where* to exchange is discovered, not configured.** Both
agents are spec-shaped MCP clients (MCP 2026-07-28, *Authorization*): the only
static per-server inputs are the server URL and the RFC 8693 `audience`. The
authorization server, its token endpoint and the scope to request all come from
the server. An unauthenticated probe answers 401 with `resource_metadata`; the
RFC 9728 document there must name the exact URL the agent calls as its `resource`
and lists `authorization_servers`; that server's RFC 8414 metadata must echo its
issuer, advertise `client_id_metadata_document_supported` (the agents can register
no other way) and expose an HTTPS `token_endpoint`; the scope is the challenge's
`scope` if present, else the PRM's `scopes_supported` (agentgateway's challenge
carries none, so it is the latter). The discovered server must equal the Curity
issuer the agent already trusts, or discovery fails closed — a compromised front
door cannot redirect the user's delegated token elsewhere. A failure to *learn* the
authorization server surfaces as `502 mcp_unavailable`; a refusal *by* it as `403`.
The non-MCP hops (A2A delegation, LLM egress) have no server to discover from, so
they use the configured issuer — but still read the token endpoint from its RFC
8414 metadata rather than from configuration. Module detail: `design.md` §2 *How
an agent learns where to get its MCP token*.

### 4.1 Read path (inspect)

```mermaid
sequenceDiagram
    participant U as Alice
    participant W as web (BFF)
    participant A1 as agent-copilot
    participant Cu as Curity
    participant GW as agentgateway (+shim)
    participant M1 as mcp-inspect
    participant B1 as inspect-api
    participant K as K8s API (prod)

    U->>W: login (OIDC) + "what's failing?"
    W->>A1: Bearer user-token (aud: agent-copilot)
    A1->>GW: POST /inspect/mcp (no token)
    GW-->>A1: 401 WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/inspect/mcp"
    A1->>GW: GET that RFC 9728 document
    GW-->>A1: resource=https://mcp-gateway.localtest.me/inspect/mcp,<br/>authorization_servers=[Curity], scopes_supported=[inspect:read]
    A1->>Cu: GET /.well-known/oauth-authorization-server/… (RFC 8414)
    Cu-->>A1: issuer echo, token_endpoint, client_id_metadata_document_supported=true
    Note over A1: AS must equal the trusted issuer,<br/>scope = inspect:read (from scopes_supported)
    A1->>Cu: exchange at the discovered token_endpoint<br/>(subject=user, actor=copilot-SVID, aud=mcp-gateway, scope=inspect:read)
    Cu-->>A1: token aud=mcp-gateway, act=[copilot]
    Note over A1,Cu: one more exchange → aud=llm-gateway, scope=llm:invoke (a leaf, for the model calls)
    A1->>GW: MCP tools/list, then tools/call (list_pods) /inspect/mcp + Bearer
    Note over GW: validate aud=mcp-gateway + inspect:read tier authz<br/>shim: exchange(subject=that token, actor=gateway-SVID,<br/>aud=mcp-inspect, scope=inspect:read)
    Cu-->>GW: token aud=mcp-inspect, act=[gateway, copilot]
    GW->>M1: MCP tools/call (narrowed token)
    M1->>Cu: exchange(subject=that token, actor=obs-mcp-SVID,<br/>aud=inspect-api, scope=inspect:read)
    Cu-->>M1: token aud=inspect-api, act=[obs-mcp, gateway, copilot]
    M1->>B1: GET /pods + Bearer
    B1->>K: list pods / read logs (RBAC: get,list)
    K-->>B1: pod data
    B1-->>M1: pods
    M1-->>GW: tool result
    GW-->>A1: tool result
    A1-->>W: answer
    W-->>U: answer
```

### 4.2 Privileged path (LLM remediation) — A2A + step-up

The copilot forwards the user's natural-language goal (e.g. *"roll order-service
back to v1.4 and restart it"*) to the specialist over A2A. The specialist is an
**LLM agent**: it acquires *both* an `ops:write` write token and an `inspect:read`
read token up front, opens both MCP toolsets, and lets the model plan across
tiers — read current state, apply a write, re-read to verify. Crucially, the
authz gates run **before** the LLM: the write-token exchange (role + scope) and
the deterministic `acr=mfa` step-up pre-check both fire first, so an
unauthorized or un-stepped-up request is rejected without ever invoking the model.

```mermaid
sequenceDiagram
    participant U as Alice (sre)
    participant A1 as agent-copilot
    participant Cu as Curity
    participant A2 as agent-specialist
    participant GW as agentgateway (+shim)
    participant M1 as mcp-inspect
    participant M2 as mcp-ops
    participant B1 as inspect-api
    participant B2 as ops-api
    participant K as K8s API (prod)

    A1->>Cu: exchange at the token_endpoint from Curity's RFC 8414 metadata<br/>(subject=user, actor=copilot-SVID, aud=agent-specialist, scope=inspect:read ops:write llm:invoke)
    Note over Cu: role gate — ops:write requires role sre OR oncall
    Cu-->>A1: token aud=agent-specialist, act=[copilot]
    A1->>A2: A2A task (NL goal) + Bearer
    Note over A2: BEFORE the LLM runs —
    A2->>GW: discover /ops/mcp — probe → 401 → RFC 9728 PRM<br/>(scopes_supported=[ops:write], acr_values_supported=[mfa]) → RFC 8414 at Curity
    A2->>Cu: exchange → aud=mcp-gateway, scope=ops:write (role gate + ACR TIA)
    Cu-->>A2: write token aud=mcp-gateway, act=[specialist, copilot]
    Note over A2: deterministic acr=mfa pre-check → 401 step-up here if not MFA, LLM never runs<br/>(challenge built from the discovered PRM: acr_values_supported, scope, PRM URL)
    A2->>GW: discover /inspect/mcp (same chain, scopes_supported=[inspect:read])
    A2->>Cu: exchange → aud=mcp-gateway, scope=inspect:read (no MFA needed)
    Cu-->>A2: read token aud=mcp-gateway, act=[specialist, copilot]
    Note over A2: opens both MCP toolsets via the gateway (one token each),<br/>generateText(stopWhen isStepCount 8) plans inspect→act→verify
    A2->>GW: MCP get_deployment /inspect/mcp (aud=mcp-gateway)
    Note over GW: inspect:read tier authz + shim OBO<br/>exchange → aud=mcp-inspect, act +gateway
    GW->>M1: MCP get_deployment (narrowed token)
    M1->>B1: GET /deployments (re-exchanged)
    B1->>K: get deployment (RBAC get,list)
    K-->>B1: image / replicas / rollout status
    B1-->>M1: deployment
    M1-->>GW: tool result
    GW-->>A2: tool result (current image)
    A2->>GW: MCP set_deployment_image / restart_deployment /ops/mcp (aud=mcp-gateway)
    Note over GW: ops:write tier gate (lists ALL ops tools) + HTTP-layer rules:<br/>set_deployment_image needs role sre (mcp.tool.name), namespace must be prod (mcp.tool.arguments.namespace)<br/>then shim OBO exchange → aud=mcp-ops, act +gateway
    GW->>M2: MCP set_deployment_image / restart_deployment (narrowed token)
    Note over M2: enforces scope + act-chain + acr=mfa<br/>set_deployment_image requires role sre (the authoritative check)
    M2->>Cu: exchange → aud=ops-api, scope=ops:write
    Cu-->>M2: token act=[ops-mcp, gateway, specialist, copilot]
    M2->>B2: POST /set-image then POST /restart (re-exchanged)
    B2->>K: patch deployment (RBAC patch)
    K-->>B2: ok
    B2-->>M2: ok
    M2-->>GW: tool result
    GW-->>A2: tool result
    A2->>GW: MCP get_deployment — verify rollout (/inspect/mcp)
    GW->>M1: MCP get_deployment (narrowed token)
    M1-->>GW: updated state
    GW-->>A2: updated state
    A2-->>A1: summary of what changed
```

If Alice (`[sre]`) authenticated with password only, the specialist's
deterministic pre-check (or `mcp-ops`) returns **401
`insufficient_user_authentication`** with `acr_values=mfa`; the web app drives
an MFA step-up at Curity, and the retried request carries `acr=mfa`. If
**Bob** (`[developer]`, no `ops:write` role) attempts the same, Curity's procedure
denies the very first exchange with `access_denied` — strong authentication (he
can MFA) is not the same as authorization (he lacks the role). The `ops:write`
role gate accepts `sre` **or** `oncall`; that gate makes
`restart_deployment`/`scale_deployment` available to any `ops:write` caller
(`oncall` or `sre`). The finer `set_deployment_image` = `sre`-only split is
enforced twice: by an HTTP-layer `authorization` rule at the gateway (keyed on the
`Mcp-Name` header, so the tool stays *listed*) and, authoritatively, at `mcp-ops`
— the gateway rule fails open when the `roles` claim is absent. So **Carol**
(`[oncall]`, after the same step-up) can restart or scale, and *sees*
`set_deployment_image` in `tools/list` (mcp-ops publishes the required roles in
the tool's `_meta`, so the UI can say "listed, not callable"), but the call is
refused with a 403 that the specialist relays as a factual denial rather than a
guess about who lacked permission.

---

## 5. Trust relationships

| Relying party | Trusts | Verifies via |
|---|---|---|
| Browser | Istio edge gateway TLS | mkcert local CA |
| web / agents / MCP / APIs | Curity-issued JWTs | Curity JWKS (signature, `iss`, `aud`, `exp`, scope) |
| Curity (token exchange) | SPIFFE JWT-SVIDs as `actor_token` | **SPIRE's JWKS fetched at runtime** from the SPIRE OIDC Discovery Provider, verified inside the procedure (refetched on an unknown `kid`, so key rotation self-heals) |
| Curity (client auth) | the two agents' published signing keys | each agent's self-hosted **CIMD** metadata doc + JWKS, fetched over the mkcert-trusted gateway, used to verify the `private_key_jwt` assertion |
| Curity | the user | OIDC login (HTML form + TOTP) |
| the two agents (as MCP clients) | the authorization server an MCP server names in its RFC 9728 document | only if it equals the Curity issuer the agent already trusts (`allowedAuthorizationServers`), is HTTPS, echoes its issuer in RFC 8414 metadata and advertises CIMD support — otherwise discovery fails closed and no token is sent anywhere |
| Each resource server | the OBO actor chain | OAuth Actor Profile: conforming `act` (`iss` + `sub` on every hop, depth ≤ 4) and an allow-listed **outermost** actor `(act.iss, act.sub)`; inner actors are audit context only (`docs/actor-profile.md`) |
| ztunnel (Ambient) | peer workloads | Istio mTLS (istiod-issued certs — a distinct trust domain from SPIRE, but the same shared root) |
| exchange-shim (for agentgateway) | that a DPoP-bound `aud=mcp-gateway` token is presented by the key it is bound to | RFC 9449 proof verified against the token's `cnf.jkt`: method, the route's static public URL, `ath`, `iat` window, `jti` replay — enforced only for bound tokens, before the exchange cache |
| ztunnel at `mcp-inspect`/`mcp-ops` (Istio ambient L4) | the caller's **mesh** identity | `AuthorizationPolicy` with a workload `selector` allowing only `cluster.local/ns/mcp/sa/agentgateway` and `cluster.local/ns/web/sa/web` (`k8s/istio/mcp-l4-authz.yaml`) — identity only, no token or path conditions, because ztunnel cannot evaluate L7 |
| `apis-waypoint` (Istio ambient L7, in front of `inspect-api`/`ops-api`) | the calling MCP server's **mesh** identity + the Curity JWT | `RequestAuthentication` (Curity JWKS) + per-Service `AuthorizationPolicy` pinning `source.principals` to `cluster.local/ns/mcp/sa/mcp-inspect` / `mcp-ops` and the token's audience + scope (`k8s/istio/apis-l7-authz.yaml`) — the one place an mTLS identity, not a JWT claim, is an authz input |
| inspect-api / ops-api | their own right to touch the cluster | Kubernetes RBAC — a Role/RoleBinding in `prod` bound to their `apis`-namespace ServiceAccounts |
| agentgateway (`/llm`) | the caller is a Curity-authorized human-on-behalf-of request | `aud=llm-gateway` JWT + `llm:invoke` scope + an outermost actor that is one of the two agents (Actor Profile deny rules); no downstream exchange, since the request terminates at the LLM provider |
| LLM provider | the request came from agentgateway | a static API key (`backendAuth.key`) injected only at the gateway; the agents never possess it |

**Two identity systems at different layers, one shared root of trust.** Istio
Ambient's mTLS uses istiod-issued workload certs for *transport* identity
(trust domain `cluster.local`); SPIRE issues JWT-SVIDs used as *application-layer*
`actor_token`s in the OAuth exchange (trust domain `demo.curity.local`). The two
trust domains are deliberately separate — but both CAs are **intermediates signed
by one cluster root**: istiod via the Istio plug-in CA (`cacerts`), SPIRE via its
`disk` UpstreamAuthority. So every X.509 in the cluster — transport certs and
X.509-SVIDs alike — chains to a single root, while the layers stay cleanly apart.

> *Why a shared root rather than SPIRE issuing Istio's certs directly?* In Istio
> **Ambient**, ztunnel obtains workload certs from istiod; consuming SPIRE-issued
> certs directly is a Solo.io enterprise feature, not upstream OSS. The shared-root
> pattern is the OSS-reachable way to get one trust anchor across both planes.

---

## 6. Security boundaries

The system fails closed at multiple independent gates. Each resource server runs
the same middleware shape (`apps/{mcp-ops,ops-api,…}/src/auth-middleware.ts`):

| Gate | Read tier (`mcp-inspect` → `inspect-api`) | Privileged tier (`mcp-ops` → `ops-api`) |
|---|---|---|
| **Bearer present** | ✅ | ✅ |
| **JWT valid** (sig/iss/aud/exp) | ✅ aud `mcp-inspect` / `inspect-api` | ✅ aud `mcp-ops` / `ops-api` |
| **Required scope** | `inspect:read` | `ops:write` |
| **Conforming `act`** (Actor Profile §8.1: `iss`+`sub` per hop, depth ≤ 4) | ✅ else 401 `invalid_token` | ✅ else 401 `invalid_token` |
| **Outermost actor** (§8.2) | `agentgateway` (mcp-inspect) / `mcp-inspect` (inspect-api) | `agentgateway` (mcp-ops) / `mcp-ops` (ops-api) — else 403 `actor_unauthorized` |
| **RFC 9470 step-up** (`acr=mfa`) | — (read is unprivileged) | ✅ at **both** hops (defense in depth) |
| **Role gate** (`sre`/`oncall` for `ops:write`) | — | ✅ Curity gates `ops:write` on `sre` OR `oncall` at exchange time; the finer `set_deployment_image` = `sre`-only split is denied first by the gateway's HTTP-layer `authorization` rule (`Mcp-Name`, fails open without a `roles` claim) and authoritatively at **mcp-ops** |
| **Kubernetes RBAC** | `get`/`list` pods + pods/log **and** `get`/`list` deployments in `prod` | `patch` deployments in `prod` |

Boundary properties worth calling out:

- **MCP front door (agentgateway + exchange-shim).** Before any request reaches the
  `mcp-ops`/`mcp-inspect` pods, the standalone **agentgateway** in the `mcp`
  namespace (`k8s/workloads/agentgateway-config.yaml`) validates the caller's
  `aud=mcp-gateway` JWT (keys fetched live from Curity's in-cluster JWKS URL) and
  does **coarse tier authorization** — the `/ops/mcp` route requires `ops:write`,
  the `/inspect/mcp` route requires `inspect:read` — filtering `tools/list` by
  that tier scope and denying calls that fall outside the caller's scope/identity.
  Its MCP-layer policy deliberately does **not** split ops tools by role: it lists
  *all* ops tools (`restart_deployment`/`scale_deployment`/`set_deployment_image`)
  for any `ops:write` caller, because agentgateway couples `tools/list` visibility
  to that policy, and hiding `set_deployment_image` from an `oncall` caller would
  make the specialist LLM loop silently rather than surface a denial. The role
  split runs instead in the HTTP-layer `authorization` policy, which takes no part
  in `tools/list`: `set_deployment_image` is denied without the `sre` role (keyed
  on `mcp.tool.name`) and any explicit namespace other than `prod` is refused
  (`mcp.tool.arguments.namespace`) — both parsed from the tools/call body by the
  gateway itself, not read from client headers. That rule fails open if the `roles` claim is
  missing, so `mcp-ops` remains the authoritative check; and a gateway denial is a
  bare 403, which the agents' toolset adapter turns back into a factual tool result
  so the model relays a refusal instead of inventing one. The gateway also serves
  the RFC 9728 document each route's 401 points to — the document the agents
  discover the authorization server from. It is
  path-routed — `/inspect/mcp` → mcp-inspect, `/ops/mcp` → mcp-ops —
  because agentgateway (verified on v1.4.1, re-checked on v1.5.0) does not expose `mcp.tool.target` in its `extAuthz`
  CEL scope, so per-backend audience narrowing can't be done on a single federated
  endpoint. For each tool-call the gateway drives an `extAuthz` call to the
  co-located **exchange-shim** (`apps/exchange-shim`, same pod), which performs the
  RFC 8693 OBO exchange — presenting the gateway's SPIFFE JWT-SVID as `actor_token`,
  the caller's token as subject, and a **server-derived** per-backend audience/scope
  (from an allow-list, never caller-supplied) — and hands back the narrowed token the
  gateway swaps onto the request. This inserts one `act` position
  (`…/ns/mcp/sa/agentgateway`). It checks its inbound `act` against the OAuth
  Actor Profile with deny-only CEL rules (conforming hops, depth ≤ 4, allow-listed
  outermost actor) but does **not** enforce step-up — that stays in the
  resource-server middleware below, because the gateway's generic deny cannot carry
  the RFC 9470 `WWW-Authenticate` challenge (nor the profile's 401/`actor_unauthorized`
  distinction — its refusals are a bare 403). The step-up 401 still originates at
  mcp-ops/ops-api and passes back through the gateway.
- **apis-tier waypoint (caller-identity pinning).** `inspect-api` and `ops-api` opt
  into an Istio ambient waypoint (`istio.io/use-waypoint: apis-waypoint`,
  `k8s/istio/apis-l7-authz.yaml`). It validates the Curity JWT and does a coarse
  default-deny: each API accepts only connections whose **mTLS peer identity** is
  the one MCP server that fronts it, presenting a token with that API's audience
  and scope. The app only ever sees the Bearer token, never the mTLS peer, so this
  is enforceable only at the waypoint — it adds proof-of-possession of the *acting
  workload*, not of the token. The `act`
  chain and step-up stay in the app middleware for the same reason as at the MCP
  front door. This is why the Kubernetes Gateway API CRDs are still installed:
  this waypoint is their only remaining consumer.
- **mcp-tier L4 caller pinning.** One tier up, the same idea without a waypoint:
  ztunnel lets only agentgateway (and the BFF, for `GET /spiffe-id`) connect to
  `mcp-inspect`/`mcp-ops` (`k8s/istio/mcp-l4-authz.yaml`). A stolen
  `aud=mcp-inspect` token would otherwise pass the middleware from any pod,
  because the `act` chain it checks is inside the token. L4 can't tell paths
  apart, so the BFF may reach every path, but it never holds a token with those
  audiences.
- **Sender-constrained tokens on the agent → gateway hop (DPoP).** That hop
  enters through the edge, so mesh identity cannot tell the agents apart from
  anything else that reaches it. Instead each agent binds its `aud=mcp-gateway`
  token to an ephemeral key (RFC 9449; Curity stamps `cnf.jkt`) and proves
  possession on every request. agentgateway has no DPoP support, so the
  co-located exchange-shim verifies the proofs during the extAuthz callout. A
  bound token leaked from logs, traces or the debug routes is refused without
  the key. Unbound tokens still pass as Bearer, which keeps MCP Inspector working.
- **Authorization-server pinning at the MCP client.** The agents *discover* the
  authorization server from the front door's RFC 9728 document, but will only
  exchange with the Curity issuer they already trust: a document naming any other
  server, a non-https server, or a non-https `resource_metadata` URL fails closed.
  Discovery is what makes the client spec-shaped; the pin is what stops a
  compromised front door from redirecting the user's delegated token to a foreign
  server that merely advertises CIMD support.
- **Can't-learn is not won't-issue.** A failure to discover the authorization
  server (`discovery_failed`, `resource_mismatch`, `cimd_unsupported`,
  `scope_unavailable`) is answered as `502 mcp_unavailable`; a refusal by Curity as
  `403` carrying its error code. The two are never collapsed, so an outage cannot
  read as a denial, nor a denial as an outage.
- **LLM egress gateway (agentgateway `/llm`).** The LLM provider sits outside the
  Curity/SPIFFE trust domain, so there is no downstream workload to nest into an
  `act` chain — this route is a single upstream credential swap, not a
  delegation hop. Each agent exchanges the user token (subject) + its SPIFFE
  SVID (actor) once for `aud=llm-gateway`/`scope=llm:invoke`; agentgateway
  validates that JWT and `llm:invoke` before the request ever leaves the cluster,
  and is the only place the real provider API key lives (`backendAuth.key`) — the
  agents never hold it. This boundary is identical whichever provider is
  configured; only the fragment supplying `backendAuth`/`backends` changes.
- **Audience confinement.** Each exchanged token names exactly one audience.
  A token minted for `mcp-inspect` is rejected by `mcp-ops` and vice-versa,
  so a leaked read-tier token cannot drive a write.
- **Scope-by-audience caps.** Curity's procedure keys allowed scopes *by
  audience*, so `agent-copilot` cannot obtain `ops:write` for the read-only
  `mcp-inspect` audience even though it legitimately needs `ops:write`
  when forwarding to `agent-specialist`.
- **Chain integrity.** Each resource server authorizes only its immediate
  (outermost) actor, so a mid-chain token presented directly to a deeper server
  fails with `actor_unauthorized`. The shape of the chain beneath is guaranteed
  where it is minted: Curity's `allowedActor` + `may_act` gates refuse any
  exchange by an unexpected workload, and Curity preserves inbound actor objects
  verbatim (OAuth Actor Profile §5).
- **Least-privilege blast radius.** Only `inspect-api`/`ops-api` hold cluster
  credentials, scoped to one namespace and a handful of verbs. Compromising a
  thin MCP server yields no standing cluster access.
---

## 7. Telemetry (tracing)

Every service is OpenTelemetry-instrumented and exports OTLP to a Collector,
which forwards to Tempo; Grafana reads Tempo via TraceQL. A single user request
becomes **one distributed trace** spanning all hops, with two identity layers
stamped onto the spans.

```mermaid
flowchart LR
  subgraph apps["instrumented services"]
    W["web (@vercel/otel)"]
    A["agent-copilot / agent-specialist"]
    M["MCP servers + inspect-api / ops-api"]
    GW["agentgateway (native OTLP)"]
    SH["exchange-shim (OBO sidecar)"]
  end
  subgraph tel_ns["telemetry namespace (out of mesh)"]
    COL["OTel Collector"]
    T["Tempo"]
    G["Grafana"]
  end
  W -- "OTLP/HTTP :4318" --> COL
  A -- "OTLP/HTTP :4318" --> COL
  M -- "OTLP/HTTP :4318" --> COL
  SH -- "OTLP/HTTP :4318" --> COL
  GW -- "OTLP/gRPC :4317" --> COL
  COL -- "OTLP/gRPC :4317" --> T
  G -- "TraceQL" --> T
  P["presenter"] -- "https://grafana.localtest.me" --> G
```

| Layer | Attribute kind | Attributes | Source |
|---|---|---|---|
| **Human** | span attributes | `auth.sub`, `auth.scope`, `auth.acr`, `auth.aud`, `auth.roles`, `auth.act[]`, `auth.may_act` | `decorateSpanWithIdentity()` in `packages/auth-curity`, stamped at JWT validation; `auth.act[]` grows along the chain (who DID act), `auth.may_act` names the one workload the token permits to act next (absent on terminal audiences) |
| **Workload** | resource attribute | `spiffe.id` | `packages/otel-bootstrap`, read from the SVID file at SDK init |
| **Exchange** | span (`auth.token_exchange`) | `auth.exchange.audience`, `…scope`, `…client_id`, `…issued_scope`, `…token_endpoint` (plus `server.address` / `url.path`) | `exchangeToken()` in `packages/auth-curity` |
| **Gateway** | span attributes | `mcp.method.name`, `mcp.target`, `gen_ai.tool.name`, `gen_ai.usage.*`, `route`, `http.path`, `url.full`, `endpoint` (upstream, HTTP backends only) | agentgateway's native OTLP tracing (`config.tracing`) |
| **MCP** | span attributes | `mcp.tool`, `mcp.resource_metadata_url` | the MCP `POST /` handler |

The seven plain-Node services (both agents, both MCP servers, both backend APIs,
and the gateway's `exchange-shim` sidecar) load `@ai-agents-demo/otel-bootstrap`
via `node --import`; `apps/web` (Next standalone, CommonJS) uses `@vercel/otel`.
`agentgateway` itself exports natively (`config.tracing`), so the MCP/LLM front
door is a first-class hop rather than a gap between the agent and its backend.
MCP authorization discovery has no span of its own; it appears as the agent's
outbound HTTP client spans — `POST /inspect/mcp` answering 401,
`GET /.well-known/oauth-protected-resource/…`,
`GET /.well-known/oauth-authorization-server/…` — immediately before the
`auth.token_exchange` span they lead to (the demo pins the discovery cache to
zero so every question shows them).
The `net`/`dns`/`fs` auto-instrumentations are switched **off**
(`packages/otel-bootstrap/src/instrumentation-config.ts`): `tcp.connect` /
`tls.connect` were a third of a read-path waterfall and say nothing about
delegation. Connection failures still surface on the enclosing HTTP span.
Trace context propagates on the wire as W3C `traceparent` (plus W3C baggage) and
nothing else, so the spans stitch into a single trace. That is deliberate: a
second format (B3 used to ride along) is a header agentgateway forwards without
rewriting, and it made the MCP servers parent to the caller instead of the
gateway (see *Reading the waterfall* below). On agentgateway v1.4.x the
`extAuthz` callout got no context on its own, so each extAuthz block forwards
`traceparent` explicitly — that value is already the *gateway's own* span. From
v1.5.0 the gateway injects its own `ExtAuthz` client span into the callout, which
supersedes the forwarded value; the explicit header is kept and is harmless.

Every `/chat` response also carries the request's `traceId` (`activeTraceId()`
in `packages/auth-curity`, which reports nothing rather than 32 zeros when no
span is active), and the web UI's Result card deep-links it into Grafana Explore
on the Tempo datasource — the one-click route from an answer to its trace.

> **Reading the waterfall.** Each gateway server span (`tools/call`,
> `tools/list`, `POST /llm/*`) has CLIENT children for what the gateway did on
> the caller's behalf — `ExtAuthz` (the shim's OBO exchange) and the upstream call
> (`tools/call inspect_list_pods`, `POST <LLM host>`) — and the MCP server span
> (`mcp-inspect` / `mcp-ops`) nests under that upstream call. It did not always:
> agentgateway v1.4.x forwarded the caller's `traceparent` on `mcp:` backends
> ([agentgateway#2904](https://github.com/agentgateway/agentgateway/issues/2904),
> fixed in v1.5.0), and after that fix our own B3 headers — forwarded unrewritten —
> kept the MCP servers parented to the caller until B3 was dropped. A red gateway
> span is a request the gateway refused; the first one in every trace is the
> deliberate unauthenticated discovery probe (RFC 9728), not a failure.

### 7.1 The OBO log (the log-plane view)

Traces are the analytic view; they need Grafana, and Tempo drops them after 30
minutes. Alongside them every service prints a human-readable block to stdout
for each of the five events in a delegation hop — inbound receipt (`RECEIVE`),
authorization-server discovery (`DISCOVER`, on the agents' MCP hops), token
exchange (`EXCHANGE`), call to the next hop (`CALL`), and **refusal** (`DENY`):

```
┌─ 2026-08-07T08:35:28.051Z INFO [agent-specialist] DENY → mcp-gateway
│  trace          : d5d000011850a56765d35750020540ff ▸ b30f1eceff0ab5f4
│  client_id      : https://specialist.localtest.me/.well-known/oauth-client
│  subject (sub)  : alice
│  subject act    : agent-copilot
│  actor (spiffe) : spiffe://demo.curity.local/ns/agents/sa/agent-specialist
│  scope req      : ops:write
│  error          : invalid_scope
│  reason         : invalid_scope no scope intersects subject + policy …
└─
```

The renderer is `packages/auth-curity/src/obo-log.ts`; `OBO_LOG=off` silences
it. Two properties make it useful rather than decorative:

- **It is joined to the trace plane by `trace`,** taken from the active span at
  emission. The same trace id appears in agentgateway's native request log
  (`trace.id=… span.id=… jwt.sub=alice`) and in Tempo, so a log line found by
  `kubectl logs` leads directly to the trace, and vice versa. The span id
  additionally distinguishes *which* unit of work emitted the line — the
  `EXCHANGE` blocks carry their own `auth.token_exchange` span id, distinct from
  the enclosing request. Because trace ids are constant across a whole trace,
  this correlation never depended on how the spans parent.
- **Refusals are logged, not just grants** (`DENY`). This is the plane where the
  authorization story is easiest to read live, and a chain that simply *stopped*
  would be indistinguishable from a crash. See §7.2.

A missing `trace` field is itself diagnostic: it means no active span, i.e. the
service is not instrumented — the failure mode of the ESM/OTel patching hazard
recorded in `CLAUDE.md` fact #28.

> The blocks are multi-line for terminal readability, so a log *collector* would
> split each `│` into its own record. Nothing ships these off-cluster today; if
> that changes, add an opt-in single-line JSON mode rather than flattening the
> default.

### 7.2 What a denial looks like

The pre-MFA half of a privileged request is the most instructive thing in the
logs, and it spans three blocks in one trace:

| When | Service | Block | What it shows |
|---|---|---|---|
| `…27.984` | `agent-copilot` | `EXCHANGE → agent-specialist` | `scope req: inspect:read ops:write llm:invoke` → `scope issued: inspect:read llm:invoke`. Curity narrows `ops:write` away **silently and successfully** — the copilot is *allowed to ask*, so this is not an error. |
| `…28.051` | `agent-specialist` | `DENY → mcp-gateway` | The same refusal, now fatal: the specialist actually needs `ops:write`, so Curity answers `invalid_scope`. This is the authorization server's verdict. |
| `…28.057` | `agent-specialist` | `DENY → mcp-ops (step-up required, RFC 9470)` | The agent's *response* to that verdict: `acr: html-form`, `acr required: mfa`. This is what becomes the browser's MFA prompt. |

The two `DENY` blocks 6ms apart are deliberate, not duplication: one is Curity
refusing, the other is the agent converting that refusal into a challenge.
Which component made which decision is the point.

Both are emitted from a **single exit per component** — `exchangeToken`'s
`catch`, and a wrapper around `runRemediation` — because a step-up has five
possible origins and a failed exchange six. Logging at each `throw`/`return`
site instead is what let the original gap exist: the refusal path simply
produced no output.

---

## 8. Standards used

| RFC / spec | Where it shows up |
|---|---|
| **OIDC / OAuth 2.0** | Curity issues the user token (code + PKCE) |
| **RFC 8693** token exchange | every agent/MCP hop, nested `act` per §4.1; also the single-hop LLM egress exchange (`aud=llm-gateway`), which does **not** nest `act` — the LLM provider has no downstream workload identity |
| **CIMD** (Client ID Metadata Documents draft) + **RFC 7523** `private_key_jwt` | the two agents authenticate as ephemeral clients — `client_id` is a self-hosted metadata URL, auth is an asymmetric signed assertion |
| **SPIFFE / SPIRE** | per-workload JWT-SVID, presented as `actor_token` |
| **RFC 9449** DPoP | the agents' `aud=mcp-gateway` tokens are bound to an ephemeral key (`cnf.jkt`, via Curity's `use_dpop_nonce` flow) and presented with per-request proofs; verified by the exchange-shim |
| **RFC 9470** step-up | `acr=mfa` required for `ops:write`; `WWW-Authenticate: insufficient_user_authentication` |
| **RFC 8414** authorization-server metadata | the agents read Curity's `token_endpoint` and `client_id_metadata_document_supported` from `/.well-known/oauth-authorization-server/oauth/v2/oauth-anonymous`; nothing about the token endpoint is configured |
| **RFC 9728** protected-resource metadata | MCP/API `.well-known/oauth-protected-resource`, served by the origin servers AND by agentgateway per route (the gateway's carries `scopes_supported`, plus `acr_values_supported` on the ops route); advertised in every 401 (`resource_metadata`) and in step-up challenges; the agents discover the AS from it and check `resource` against the URL they call |
| **MCP authorization (2026-07-28)** | servers: 401/403 challenges with `resource_metadata` + `scope`, RFC 6750 codes; clients: discovery chain, scope-selection order, CIMD gating; agentgateway's `authorization` rules read the parsed tools/call body (`mcp.tool.*`), not the revision's `Mcp-Name` / `Mcp-Param-Namespace` headers. Deviations: RFC 8707 `resource` deferred (Curity), grant is RFC 8693 not authorization-code, step-up is RFC 9470 |

---

## See also

- [`design.md`](design.md) — module-level implementation reference.
- [`README.md`](../README.md) — prerequisites, quick start, troubleshooting.
- [`curity-seed.md`](curity-seed.md) — offline Curity setup checklist.
