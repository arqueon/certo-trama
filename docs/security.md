# Security

This describes Certo's *actual current* security posture — what's
implemented today. Gaps are called
out explicitly rather than glossed over; see
[known-issues-and-dev-notes.md](./known-issues-and-dev-notes.md) for the
full, itemized list this doc draws from.

## Authentication

Strapi's bundled `users-permissions` plugin: local email/password only, JWT
tokens (`JWT_SECRET`, 7-day expiry — `src/backend/config/plugins.ts`). The
Strapi admin panel (`/admin`) has its own, separate JWT
(`ADMIN_JWT_SECRET`).

**Not implemented**: OAuth2/OIDC, LDAP, SCIM — all. No 2FA.

## Authorization

Five role permission-sets are seeded on every server start by
`bootstrap/permissions-setup.ts`'s `setupPermissions()` (see
[backend.md](./backend.md#permission-bootstrapping)), though only three
roles actually exist out of the box:

| Role | Can | Exists by default? |
|---|---|---|
| `public` | Read achievements/profiles/credentials, verify/validate a credential | Yes |
| `authenticated` | Full CRUD on credentials/achievements/profiles, custom endpoints (`me`, `myIssuedCredentials`, etc.). With `AUTHENTICATED_ROLE_MODE=holder`: only read/export own credentials and verify, enforced on every start | Yes |
| `issuer` | Issue/revoke/import/export credentials, manage achievements | No — an admin must create it in the admin panel |
| `reviewer` | Read/verify everything, no create/update/delete | No — same as issuer |
| `viewer` | Read-only (narrower than reviewer — no evidence) | No — same as issuer |

`setupRolePermissions()` looks up each role by `type` and no-ops (with a log
message) if it doesn't exist yet — the `reviewer`/`viewer` permission lists
are inert until someone actually creates those roles via
**Settings → Users & Permissions → Roles** in the admin panel, exactly like
`issuer` already was before this doc was written.

## Authorization

Five role permission-sets are seeded on every server start by
`bootstrap/permissions-setup.ts`'s `setupPermissions()` (see
[backend.md](./backend.md#permission-bootstrapping)), though only three
roles actually exist out of the box:

| Role | Can | Exists by default? |
|---|---|---|
| `public` | Read achievements/profiles/credentials, verify/validate a credential | Yes |
| `authenticated` | Full CRUD on credentials/achievements/profiles, custom endpoints (`me`, `myIssuedCredentials`, etc.). With `AUTHENTICATED_ROLE_MODE=holder`: only read/export own credentials and verify, enforced on every start | Yes |
| `issuer` | Issue/revoke/import/export credentials, manage achievements | No — an admin must create it in the admin panel |
| `reviewer` | Read/verify everything, no create/update/delete | No — same as issuer |
| `viewer` | Read-only (narrower than reviewer — no evidence) | No — same as issuer |

`setupRolePermissions()` looks up each role by `type` and no-ops (with a log
message) if it doesn't exist yet — the `reviewer`/`viewer` permission lists
are inert until someone actually creates those roles via
**Settings → Users & Permissions → Roles** in the admin panel, exactly like
`issuer` already was before this doc was written.

**Known caveat, don't assume the above is fully enforced**: several
controller actions bypass this permission system directly in code rather
than going through role/permission checks (e.g. `credential.issue`
disables the auth check explicitly; `achievement.create` bypasses
permission checks by calling `entityService` directly) — see
[known-issues-and-dev-notes.md](./known-issues-and-dev-notes.md) item 5.
These three actions (`credential.issue`, `credential.revoke`,
`achievement.create`) now write an `audit-log-entry` row (action, entity,
real caller's user ID, metadata) — viewable via the admin panel's content
manager, no REST endpoint — so at least *who* did them is recoverable after
the fact, even though the permission bypass itself isn't fixed. Audit
logging doesn't yet cover every mutating action, only these three.
Multi-tenancy and richer RBAC roles beyond Reviewer/Viewer remain
future work.

### Limiting the profiles a user can act with

A service user (for example the account of an external console that issues
credentials) can be limited to an explicit list of profiles. Set
`PROFILE_ALLOWLIST` in the backend environment to a JSON object that maps a
username (or numeric user id) to the profile ids that user may use:

```
PROFILE_ALLOWLIST='{"service-user":[3,7]}'
```

A listed user can create or change achievements, issue, batch-issue, revoke,
renew and rotate keys only with those profiles, on top of the usual owner
rule; any other profile answers `403` and writes an `audit-log-entry` with
action `profile.use_denied`. Users that are not listed are not affected, and
without the variable nothing changes. A value that is not valid JSON, or whose
lists are not positive integers, refuses every profile for everyone until it
is fixed (fail closed). The variable is read when the process starts, so
restart the backend after changing it. A single-profile instance needs no
configuration; a multi-organization instance should list, for the service
user, the profiles of its organizations (those with a `didSlug`, decision 0005)
and not the platform profile unless that user must sign with the platform DID.

## Credential signing & verification

Each issuer profile has its own Ed25519 keypair, generated automatically on
first use (`api::profile.issuer-keys`). The private key is encrypted at
rest (AES-256-GCM, keyed by `SHA-256(ENCRYPTION_KEY)` —
`src/backend/src/utils/key-encryption.ts`) in a content type
(`issuer-key`) that has **no REST routes at all**, so it's unreachable
except from server-side code; signing uses a non-extractable WebCrypto key.

New credentials carry a W3C **`DataIntegrityProof` with the
`eddsa-rdfc-2022` cryptosuite**, issued by the platform's `did:web`, whose DID
document lists every active and retired public key. Older credentials and CLR
envelopes keep a compact **JWS** (`EdDSA`) proof. Verifying a credential of
this instance checks the real signature against those keys, plus that the
stored row matches the signed payload — see
[open-badges.md](./open-badges.md#signing) and
[open-badges.md](./open-badges.md#verification).

Credentials of **other issuers** are verified on the server with
`@digitalcredentials/verifier-core` 2.0.0-beta.1 (`eddsa-rdfc-2022`,
`ecdsa-sd-2023` derived proofs, `ecdsa-rdfc-2019`, `Ed25519Signature2020`;
`did:key` and `did:web`; Bitstring status lists) — see
[open-badges.md](./open-badges.md#verification-of-other-issuers-credentials).
JWS proofs of other issuers are still checked with `jose` against their
declared HTTPS or `did:web` verification method.

## Outbound requests (SSRF)

Verifying someone else's credential means fetching URLs the credential chose.
That verification is switched by `EXTERNAL_VERIFICATION_ENABLED` (**off by
default**, see [open-badges.md](open-badges.md#verification-of-other-issuers-credentials)):
while it is off, none of the reads below happen for another issuer's
credential and the answer is `external_verification_disabled`.
All of those reads go through `utils/external-verification/safe-fetch.ts`:

- **`https:` on port 443 only**, no credentials in the URL; `localhost`,
  `*.localhost`, `*.local`, `*.internal`, `*.home.arpa`, `*.lan` and
  single-label names are refused.
- **Addresses are checked after DNS resolution**: every answer must be public
  unicast. Private, loopback, link-local (including the cloud metadata address
  `169.254.169.254`), CGNAT, multicast, reserved, unspecified, unique-local,
  site-local, NAT64 (including `64:ff9b:1::/48`), 6to4, Teredo and
  documentation addresses are refused, whether written as a literal or
  returned by DNS; IPv6 must be global unicast (`2000::/3`), and an
  IPv4-mapped address is judged as the IPv4 address it carries. The connection is
  **pinned to the address that was checked**, so a second DNS answer
  (rebinding) is never used.
- **Redirects** are followed by hand, at most three, and every hop is checked
  the same way before it is requested.
- **Limits:** 8 s for the whole request including DNS and redirects, 1 MiB
  body (also enforced while streaming; bodies that are not used are closed,
  not drained), HTTP 200 and JSON only. The deadline starts before waiting for
  a free slot: at most 8 such requests run at once per process and 64 wait.
  A verified credential may read at most 6 distinct remote documents. Status
  lists must inflate to at most 2 MiB. (A DNS lookup that outlives the
  deadline is abandoned, not cancelled: Node cannot cancel `dns.lookup`.)
- **Closed list of JSON-LD contexts.** Contexts come only from the copies
  bundled with `@digitalcredentials/security-document-loader` (VC 1.1/2.0,
  Data Integrity, Multikey, DID, Ed25519 2020, Bitstring Status List, Open
  Badges 3.0.x). An unknown context fails verification; it is never
  downloaded. Besides `did:web` documents, the only remote documents a
  verification may read are the status lists its credential declares. JSON
  schemas and registries named in a credential are not fetched.
- **Cache:** remote documents are kept five minutes (at most 256 and 8 MiB),
  so one credential cannot make the server repeat a fetch; a revocation can
  take that long to show. Remote DID documents and status lists may only use
  contexts of the closed list too.

This covers `did:web` resolution (`utils/did-web.ts`), status lists
(`utils/data-integrity.ts` and verifier-core), and the HTTPS verification
methods of JWS proofs (`open-badge.ts`, without redirects). For those legacy
JWS proofs the key must sit under the issuer's own identifier (same DID, same
HTTPS origin or `did:web` host, or for this instance the profile the issuer
URL names); two issuers sharing one HTTPS origin cannot be told apart there. Wallet DID resolution
(`utils/wallet-presentation.ts`) has its own equivalent filter. Webhook and
chat-alert URLs are configured inside the instance, not taken from
credentials, and are not covered by this filter.

## Secrets inventory

All of these live in `src/backend/.env` (see `.env.example` for the full
list) and **must be regenerated for any real deployment** — the repo's
`.env.example`/`.env`/`docker-compose.yml` values are committed dev
defaults, not secrets:

| Var | Protects |
|---|---|
| `JWT_SECRET` | Frontend/API user session tokens (`users-permissions`) |
| `ADMIN_JWT_SECRET` | Strapi admin panel sessions |
| `APP_KEYS` | Strapi session/cookie signing |
| `API_TOKEN_SALT` | Strapi API token hashing |
| `TRANSFER_TOKEN_SALT` | Strapi data-transfer token hashing |
| `ENCRYPTION_KEY` | Per-issuer private signing keys at rest (see above) |

The old single shared `ED25519_PRIVATE_KEY_PKCS8` var (and the committed
`ed25519-private.pem`/`ed25519-public.pem` files at the repo root) are
leftover from before per-issuer keys existed and are no longer read by any
code path — see
[known-issues-and-dev-notes.md](./known-issues-and-dev-notes.md) item 3.

## Transport security (HTTPS)

Not configured by the application itself — Certo expects to run behind a
reverse proxy or PaaS that terminates TLS. The actual deployed topology
today (Netlify + Strapi Cloud, per
[architecture.md](./architecture.md#deployment-topology)) handles this at
the platform level. Self-hosting via the repo's Docker Compose setup does
**not** set up HTTPS — that's left to whatever's put in front of it

## GDPR, backups, audit logs

**Backups and a basic audit log now exist; GDPR-specific tooling still
doesn't.**

- **Audit log**: `api::audit-log-entry.audit-log`'s `record()` is called at
  credential issuance/revocation and achievement creation - see
  [known-issues-and-dev-notes.md](./known-issues-and-dev-notes.md) item 5.
  For issuing, renewing and revoking it is written after the action and does
  not block it: if it fails, the server log keeps who did what.
  It's not comprehensive (not every mutating action is recorded) and there's
  no admin-panel UI beyond the raw content-manager view of the entries.
- **Backup/restore**: `npm run backup`/`npm run restore` (DB-native -
  `pg_dump`/`pg_restore` for Postgres, file copy for sqlite - plus
  `public/uploads`) - see [self-hosting.md](./self-hosting.md#backup--restore).
  No automated/scheduled backups; this is a manual operator tool, not a
  managed backup service.
- **Data export/deletion (GDPR)**: still no purpose-built deletion tooling.
  There is now a self-service *export* path
  (`GET /api/profiles/me/export`, see
  [self-hosting.md](./self-hosting.md#take-your-own-data-with-you)) that
  covers data portability, but nothing analogous for right-to-erasure -
  deleting a profile/account still means manual DB access.

## Reporting a vulnerability

There is currently no `SECURITY.md` or disclosed process for reporting
vulnerabilities privately. Until one exists, open an issue on the
[GitHub repo](https://github.com/Schroedinger-Hat/certo) — being mindful
that issues are public, so avoid posting exploit details for unfixed
issues there.
