# How Strapi Sends Out Credentials

This walks through the actual code path that runs when a credential is issued —
i.e. how "Strapi is working to send out credentials," concretely, file by file.

## Entry point

Frontend calls `POST /api/credentials/issue` (via the Nuxt Nitro proxy route,
see [frontend.md](./frontend.md)) → Strapi's `credential` controller → the
`issue()` method in
`src/backend/src/api/credential/services/credential.ts`.

## Step by step (`credential.ts` service, `issue()`)

1. **Resolve the recipient.** If `recipient.id` is given, look up that
   `profile`. Otherwise find-or-create a `profile` by `recipient.email`
   (`profileType: 'Recipient'`).
2. **Find-or-create a login user for the recipient**
   (`findOrCreateUser(profile)`): checks Strapi's `users-permissions` user table
   by email; if none exists, creates one with a **randomly generated 12-char
   password**, role `authenticated`, `confirmed: true`. This is how a recipient
   who's never signed up ends up able to log into the frontend later — they'd
   need to use "forgot password" since they never see the generated password.
3. **Generate a credential ID**: `urn:uuid:${generateUUID()}` — note this is a
   hand-rolled UUID v4 generator (`Math.random()`-based), not Node's built-in
   `crypto.randomUUID()`.
4. **Sign the payload** (`generateProof(issuerId, credentialPayload)`):
   - Gets (or generates, on first use) the issuer's own Ed25519 keypair via
     `api::profile.issuer-keys`' `getOrCreateKeyPair(issuerId)` — see
     [open-badges.md](./open-badges.md#signing).
   - Signs the credential payload (minus `proof`) as a JWS using `jose`'s
     `SignJWT` with `alg: 'EdDSA'`.
   - Returns a `proof` object: `{ type: 'Ed25519Signature2020', created, verificationMethod: '<baseUrl>/api/profiles/<issuerId>/keys', proofPurpose: 'assertionMethod', jws }`.
   - **This now throws rather than falling back to a fake proof** if key
     generation/signing fails — an unsigned "signed" credential defeats the
     point of signing at all, so issuance fails loudly instead.
5. **Persist** the `credential` row (with `proof: [proof]` attached) via
   `strapi.entityService.create`.
6. **Link back to the recipient's profile** (`receivedCredentials.connect`) and
   **attach any evidence** rows passed in.
7. **Serialize to OBv3 JSON** via
   `strapi.service('api::credential.open-badge').serializeCredential(...)` — see
   [open-badges.md](./open-badges.md) for what that object looks like.
8. **Notify the recipient.** Looks up the `users-permissions` user for
   `recipientEntity.email`, then calls
   `getNotificationProvider(strapi).sendCredentialIssued({ to, achievement, credential, frontendUrl, user })`
   (`src/backend/src/api/credential/services/notification-providers/`) —
   this is a small provider interface, not a direct call into the email
   plugin. The only implementation today, `strapi-email-provider.ts`, does
   what the inline code used to do: builds a template via
   `generateCredentialIssuanceEmail()`
   (`src/backend/src/api/credential/templates/credential-issuance.ts`) and
   calls `strapi.plugins['email'].services.email.send({ to, subject, text, html })`
   — Strapi's built-in email plugin, configured with the `nodemailer`
   provider, is still the actual delivery mechanism; the interface just
   means a different provider (SES/Mailgun/Slack/...) could be swapped in
   later via `strapi.config.get('custom.notificationProvider', ...)`
   without touching `credential.ts`. No alternate providers are implemented
   yet.
9. Returns `{ credential, openBadge, notification: { sent, error } }` to the
   caller — email failures are caught and reported back as `notification.error`
   (a fixed text; the reason is in the server log) rather than failing the
   whole request.

### When issuing fails

A caller that reads an error as "nothing was issued" retries and the person
ends up with two live credentials. `POST /api/credentials/issue` therefore
says what is left (`utils/issuance-outcome.ts`):

| What happened | Status | `error.details` |
|---|---|---|
| It failed before creating the credential | `400` | `{"credentialCreated": false}` |
| The credential exists but was not finished, e.g. it could not be signed | `500` | `{"credentialCreated": true}` |
| The write failed and it may have been committed | `500` | no `credentialCreated` |

- **Retry only when `credentialCreated` is `false`.** Any other answer (another
  `4xx`, a `5xx`, a timeout) has to be checked first. `401`, `403` and `404`
  are decided before anything is created and carry no field.
- Error messages never include the internal reason, which is in the server
  log. Only a rejected request, or a profile that the issuer policy does not
  let sign, explains what was wrong.
- An organization signs with its own profile, so its name, site and image are
  checked before creating the credential. The signing policy queries the
  database: if that fails it is an internal error, not a refusal.
- The server log names the credential, the position in the batch or the
  scheduled item, never the person (`failureReason` removes the values that
  drivers and mail servers quote).
- What the answer claims is read back from the database first: Strapi's
  `entityService` does not fail when the connection is cut during `COMMIT`.
- The webhooks, the email, the channel alerts and the audit entry come after
  the credential is complete. Their failure is logged and the answer is still
  `200`. If the audit entry cannot be written, the log line keeps the
  credential and the user id.
- An unfinished credential is not deleted automatically.
- `POST /api/credentials/:id/renew` follows the same table.
  `POST /api/credentials/batch-issue` answers `200` and puts
  `credentialCreated` in each failed entry of `results`, with the same meaning.
- A scheduled issuance leaves the queue before it is issued, in one conditional
  statement, so neither the next scan nor one running at the same time issues
  it again, and it cannot be cancelled halfway. If the outcome is uncertain, the item stays `failed`
  and its `failureReason` says to check whether the credential exists.

## The email provider now reads from env

`config/plugins.ts`'s `email` config used to hardcode Ethereal (a disposable
test SMTP sink) directly in source, ignoring `env('SMTP_HOST')` etc. — meaning
`docker-compose.yml`'s `SMTP_HOST=mailhog`/`SMTP_PORT=1025` (intended to route
dev email through the Mailhog container) silently had no effect. This is now
fixed: `host`/`port`/`auth.user`/`auth.pass`/`secure`/`requireTLS` and the
`defaultFrom`/`defaultReplyTo` settings all read from
`SMTP_HOST`/`SMTP_PORT`/`SMTP_USERNAME`/`SMTP_PASSWORD`/`SMTP_SECURE`/
`SMTP_REQUIRE_TLS`/`SMTP_FROM`/`SMTP_REPLY_TO` (matching `.env.example`'s
existing names), falling back to the old hardcoded Ethereal values as defaults
if unset. `requireTLS` now defaults to `false` instead of `true`, since
Mailhog doesn't support STARTTLS. See
[known-issues-and-dev-notes.md](./known-issues-and-dev-notes.md) item 7.

Two optional, neutral TLS variables are also supported without disabling TLS
verification (there is no option to skip certificate checks):

- `SMTP_TLS_CA_FILE` — path to a PEM file containing one or more X.509
  certificates (for example, an institutional CA or a pinned self-signed
  certificate). In Node.js `tls.connect`, setting `ca` **replaces** the default
  system/Mozilla root CA store for SMTP connections rather than appending to it,
  so only certificates chained to (or matching) that PEM are trusted.
- `SMTP_TLS_SERVERNAME` — expected server hostname (SNI and certificate CN/SAN
  check) when connecting via an address that does not match the certificate.

**Startup behavior and fail-closed handling:**
`config/plugins.ts` never reads `SMTP_TLS_CA_FILE` from disk, so `strapi build`,
`strapi console`, type generation, database migrations, and `scripts/fresh-install.js`
still work when the runtime PEM path does not exist (for example during image
builds). While `config/plugins.ts` is loaded, `SMTP_TLS_CA_FILE` initializes
`tls.ca` to `[]` (rejects every certificate, including system roots and
`NODE_EXTRA_CA_CERTS`). Then, in `src/index.ts`'s `bootstrap()` hook — right
after `@strapi/email`'s own bootstrap creates the provider — `bootstrap/smtp-tls.ts`
reads and validates every `CERTIFICATE` block with `crypto.X509Certificate`
(discarding non-certificate blocks such as an accidentally appended private key):

- If the file is missing, unreadable, not a regular file, empty, truncated, or
  contains any invalid X.509 block (including a second corrupted block), a loud
  `strapi.log.error` is emitted naming `SMTP_TLS_CA_FILE` and the path (never
  file contents), and the email provider is replaced with a fail-closed stub.
  Credential issuance, verification, and revocation keep running; every email
  send fails immediately without plaintext or default-CA fallback.
- If a certificate is already expired, an `error` is logged with the subject,
  path, and `validTo` date; if it expires within 30 days, a `warn` is logged.

**Interaction with `requireTLS` and `SMTP_SECURE`:**
In the installed `nodemailer` (6.9.1), `providerOptions.tls` is forwarded
verbatim to `tls.connect` on both `STARTTLS` (`secure: false`) and implicit TLS
(`secure: true`, where `resolveHostname` preserves `tls.servername`).
`requireTLS` only forces `STARTTLS` (failing with `ECONNECTION` if `EHLO` fails
or `ETLS` if `STARTTLS` is rejected) and does not alter `tls` options.
Whenever either `SMTP_TLS_CA_FILE` or `SMTP_TLS_SERVERNAME` is set and
`SMTP_SECURE` is not `'true'`, `requireTLS` is **forced to `true`** even if
`SMTP_REQUIRE_TLS` is omitted or false (note also that Strapi's `env.bool` only
treats the exact lowercase literal `'true'` as true; `'TRUE'` and `'1'` are
evaluated as `false`). When both variables are unset or blank, no `tls` key is
added and `requireTLS` keeps reading `SMTP_REQUIRE_TLS` unchanged.

**Certificate rotation and container mounting:**
1. **Restart required:** `SMTP_TLS_CA_FILE` is read once during `bootstrap()`.
   Rotating the certificate requires restarting the backend.
2. **Pinned self-signed renewals break email until rotated:** When a self-signed
   leaf certificate is pinned directly, renewing it on the mail server causes
   `self-signed certificate` failures until the PEM file is updated and the
   backend restarts. Watch startup logs for the 30-day expiration warning and
   expired-certificate error.
3. **Same-`Subject` bundle ordering trap:** Concatenating old and new
   certificates in one PEM file only covers a transition automatically when they
   have distinct `Subject` values (or matching `AKI`/`SKI` extensions in both
   certs). When two self-signed certificates share the same `Subject` without
   matching `AKI`/`SKI` (common on CN renewals), OpenSSL/Node only matches the
   new server certificate if the **new certificate appears first** in the PEM
   file; if the old certificate comes first, verification fails with
   `self-signed certificate`. Always put the new certificate first during a
   rotation.
4. **Switching to a publicly trusted CA:** Remove `SMTP_TLS_CA_FILE` (and
   `SMTP_TLS_SERVERNAME` if the server hostname now matches) and restart, because
   `ca` replaces Node's default CA store rather than appending to it.
5. **Mounting in containers / Kubernetes:** Mount the PEM read-only at runtime
   (for example `- ./certs/smtp-ca.pem:/etc/certo/smtp-ca.pem:ro` in Docker
   Compose, or a `Secret`/`ConfigMap` volume mount in Kubernetes) and point
   `SMTP_TLS_CA_FILE` to that path. Note that
   `helm/certo/templates/backend-deployment.yaml` currently only exposes
   `SMTP_HOST` and `SMTP_PORT`, so Helm users must add the extra env vars and
   volume mount to the chart/values overlay.

## The second, unused email code path was removed

`src/backend/src/api/credential/services/notification.ts` used to define
`sendBadgeIssuedEmail(credential, recipient, achievement)`, a richer email
that embedded the rendered certificate as an inline base64 image. It was
never called anywhere in the codebase (confirmed by search), so the file was
deleted as dead code rather than being wired in — reviving that richer
template is a deliberate design decision better made as part of a future
notification-provider effort, not this cleanup pass.
The real issuance flow continues to use `credential.ts`'s plainer
`templates/credential-issuance.ts` template.

## Certificates

`services/certificate.ts` renders each credential as a **certificate**: an SVG
built from `utils/certificate-template.ts`, exposed at:

- `GET /api/credentials/:id/certificate`
- `GET /verify/:id` (a direct, unauthenticated route — see
  `api/credential/routes/credential-custom.ts`)

This is a rendered visual, **not** Open Badges "baking"
(embedding assertion metadata into image bytes, an OBv2-era technique) — the
verifiable JSON lives separately and is reached via `/verify?id=...` on the
frontend.

## Revocation

`credential.revoke` (controller) flips the credential's slot in its issuer's
`revocation-list` via `revokeCredentialInStatusList`, if it has one, and
**then** `revoked: true` + `revocationReason` on the `credential` row — older credentials issued before status lists existed won't,
in which case `revoked: true` alone is authoritative. `verifyCredential`
checks both. `checkStatusInList` remains a simplified comma-separated-indices
implementation rather than a real StatusList2021 GZIP+base64 bitstring — see
[open-badges.md](./open-badges.md#signing) and
[known-issues-and-dev-notes.md](./known-issues-and-dev-notes.md) item 6.

Every new credential is assigned a slot in its issuer's revocation list at
issuance time (`credential.ts`'s `issue()`, via
`api::revocation-list.revocation-list`'s `reservePlace`; see
[numeros-de-revocacion.md](./numeros-de-revocacion.md)), and the serialized OBv3 credential now includes a
`credentialStatus` (StatusList2021Entry) object pointing at it.

The status list goes first because it is what other verifiers read:

| What failed | Answer | What is left |
|---|---|---|
| The status list | `500`, no details | still valid everywhere |
| The row, after the list was updated | `500` with `error.details.statusListUpdated: true` | other verifiers already reject it, and so does `/verify`, but `revoked` is still `false` |

If the connection is cut, the first answer claims neither thing. Revoking again
is always safe and completes whatever is missing, also for credentials that an
earlier version left with `revoked: true` and an outdated list. `400` is only
for a request that was rejected before writing anything. A failing event or
audit entry is logged and does not change the answer.

## Webhooks

`api::webhook-subscription` (`url`, `events[]`, `secret`, `enabled`) has
**no REST routes at all** — subscriptions are managed via the admin panel's
content manager only, not a public API, for this first pass.
`api::webhook-subscription.dispatch`'s `dispatch(event, payload)` POSTs
`{ event, timestamp, data: payload }` to every enabled subscription whose
`events` list includes `event`, signing the body with
`HMAC-SHA256(subscription.secret)` in an `X-Certo-Signature` header (the
GitHub/Stripe convention) and a 5s timeout via `AbortSignal.timeout`. Uses
Node's global `fetch` — no new HTTP client dependency.

`credential.ts`'s `issue()` dispatches `credential.issued` after creating
the credential; the revoke controller dispatches `credential.revoked`. Other
events lists (`badge.created`, `issuer.created`, `user.created`,
etc.) aren't wired yet. Delivery is fire-and-forget — each subscription's
delivery is independently caught and logged
(`strapi.log.warn`) on failure, so one bad endpoint can't affect others or
fail the request that triggered it. There's no retry queue (would need a
job runner) and no delivery log/history.

## Bootstrap-time permissions

Every server start, `src/index.ts`'s `bootstrap` hook calls
`bootstrap/permissions-setup.ts`'s `setupPermissions()`, which enables broad
public/authenticated (and issuer) Strapi permissions on
`achievement`, `profile`, `credential`, `evidence`, etc. (see
[backend.md](./backend.md#permission-bootstrapping)) — this is why a fresh
Docker Compose install "just works" without manually configuring Strapi's admin
permissions UI, but it also means permission changes made by hand in the admin
panel get partially re-asserted on every restart.
