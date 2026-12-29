/*
 * Authorization-code token procedure — emits the standard OIDC `acr` claim.
 *
 * Curity rejects a custom claim DEFINITION named `acr` (it's reserved), but a
 * token procedure may write `accessTokenData.acr` directly. We read the
 * authentication-context class the login produced (`context.contextAttributes().acr`,
 * populated by the `add-roles` transformation procedure) and project it onto the
 * issued access token so it propagates through the RFC 8693 exchange chain and
 * resource servers can enforce RFC 9470 step-up (`acr === 'mfa'`).
 *
 * @param {se.curity.identityserver.procedures.context.OpenIdConnectAuthorizationCodeTokenProcedureContext} context
 */
function result(context) {
  var delegationData = context.getDefaultDelegationData();
  var issuedDelegation = context.delegationIssuer.issue(delegationData);

  var accessTokenData = context.getDefaultAccessTokenData();
  accessTokenData.acr = context.contextAttributes().acr;
  // Narrow the access token's audience to just the resource it targets
  // (agent-copilot). The web client's <audience> list also carries
  // `web` so the ID token's `aud` includes the client_id (OIDC + Auth.js
  // require this) — but the access token doesn't need `web`, so we drop it
  // here. Overriding accessTokenData.aud leaves idTokenData.aud untouched.
  accessTokenData.aud = ['agent-copilot'];
  // RFC 8693 §4.4 `may_act` — the first link of the delegation chain. This token
  // is presented to agent-copilot, whose exchange presents the copilot workload's
  // SPIFFE JWT-SVID as actor_token, so the copilot is the only party permitted to
  // act for the user here. The exchange procedure enforces this and re-stamps a
  // narrowed `may_act` on each onward hop (see token-exchange.js CLIENT_POLICY).
  // Like `acr`, this is set directly on the token data rather than declared as a
  // custom claim.
  //
  // `iss` names the namespace of the SPIFFE ID (SPIRE's JWT issuer, the same value
  // the exchange procedure writes as act.iss). Without it the Actor Profile (§5.3)
  // reads the canonical identifier as (THIS token's iss, sub) — Curity's namespace,
  // not SPIRE's — which can never match the copilot's actor object.
  //
  // This token carries NO `act`: the web BFF is an OAuth client, not an actor, and
  // the Actor Profile (§3.6) forbids inferring delegation from client identity.
  accessTokenData.may_act = {
    sub: 'spiffe://demo.curity.local/ns/agents/sa/agent-copilot',
    iss: 'https://oidc-discovery.demo.curity.local'
  };
  // Actor Profile §3.4 / draft-mora-oauth-entity-profiles: classify the SUBJECT.
  // Every subject of this flow is a human who just authenticated, so the issuer can
  // assert it authoritatively. The exchange procedure carries it forward unchanged.
  accessTokenData.sub_profile = 'user';
  var issuedAccessToken = context.accessTokenIssuer.issue(accessTokenData, issuedDelegation);

  var refreshTokenData = context.getDefaultRefreshTokenData();
  var issuedRefreshToken = context.refreshTokenIssuer.issue(refreshTokenData, issuedDelegation);

  var responseData = {
    access_token: issuedAccessToken,
    scope: accessTokenData.scope,
    refresh_token: issuedRefreshToken,
    token_type: 'bearer',
    expires_in: secondsUntil(accessTokenData.exp)
  };

  var idTokenData = context.getDefaultIdTokenData();
  if (idTokenData) {
    var idTokenIssuer = context.idTokenIssuer;
    idTokenData.at_hash = idTokenIssuer.atHash(issuedAccessToken);

    responseData.id_token = idTokenIssuer.issue(idTokenData, issuedDelegation);
  }

  return responseData;
}
