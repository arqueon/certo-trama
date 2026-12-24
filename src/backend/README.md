# Certo Backend

This is a Strapi TypeScript backend for the Certo application, a digital certificate platform built on the Open Badges 3.0 standard.

## Features

- Full Open Badges 3.0 implementation
- Verifiable Credentials support
- Certificate issuance and verification
- User profiles and credential management
- RESTful API for credential operations
- TypeScript support
- Custom controllers and services
- Admin panel customization

## API Endpoints

### Credentials

- `GET /api/credentials` - Get all credentials (authenticated)
- `GET /api/credentials/:id` - Get a specific credential
- `POST /api/credentials` - Create a new credential (authenticated)
- `PUT /api/credentials/:id` - Update a credential (authenticated)
- `DELETE /api/credentials/:id` - Delete a credential (authenticated)
- `POST /api/credentials/issue` - Issue a new credential
- `GET /api/credentials/:id/verify` - Verify a credential's authenticity
- `POST /api/credentials/validate` - Validate an external credential
- `GET /api/credentials/:id/export` - Export a credential in Open Badge format
- `POST /api/credentials/import` - Import a credential
- `POST /api/credentials/:id/revoke` - Revoke a credential
- `GET /api/credentials/:id/certificate` - Get a credential's certificate image

### Profiles

- `GET /api/profiles/me` - Get the current user's profile
- `GET /api/profiles/:id` - Get a specific profile
- `GET /api/profiles/:id/issued-credentials` - Get credentials issued by a profile
- `GET /api/profiles/:id/received-credentials` - Get credentials received by a profile
- `PUT /api/profiles/:id` - Update a profile

### Achievements

- `GET /api/achievements` - Get all achievements (public, paginated, max 50 per page)
- `GET /api/achievements/:id` - Get a specific achievement (public)
- `GET /api/achievements/creator/:creatorId` - Get achievements by creator ID (public, ordered by `id:asc`, paginated with `meta.pagination`, max 50 per page)
- `GET /api/achievements/:id/credentials` - Get public credentials for an achievement (public, ordered by `id:asc`, paginated with `meta.pagination`, max 50 per page)
- `POST /api/achievements` - Create a new achievement
- `PUT /api/achievements/:id` - Update an achievement
- `DELETE /api/achievements/:id` - Delete an achievement

### Public Read Query Limits

Public content-API read routes (`GET /api/achievements`, `GET /api/achievements/:id`, `GET /api/evidences`, `GET /api/evidences/:id`, `GET /api/endorsements`, `GET /api/endorsements/:id`, plus `/api/achievements/creator/:creatorId` and `/api/achievements/:id/credentials`) enforce an explicit query allowlist and page-size cap (`src/utils/public-query.ts`):

- **Pagination:** default `25` on collection routes (`50` on `/creator/:creatorId` and `/:id/credentials`), clamped silently to a maximum of **`50`** per page (reflected in `meta.pagination`). Non-positive (`<= 0`, e.g. `limit=-1`) or malformed pagination values return `400`.
- **Populate:** `populate=*` expands to a flat depth-1 allowlist (media scalars, allowed components, and public profile fields on `creator`/`endorser`). Nested media/component populates (such as `image.related`), polymorphic `on` fragments, `populate=deep`, and depth > 2 return `400`.
- **Fields / Filters / Sort:** restricted to public scalar fields, allowed component fields, and public identity fields on `creator`/`endorser`. JSON columns (`tags` on achievements; `type` and `claim` on endorsements) remain readable via `fields` and responses, but return `400` in `filters`/`sort` on both SQLite and PostgreSQL (avoiding engine-specific PostgreSQL `jsonb` `500` errors; no consumer filters by them). Disallowed fields/relations return `400`.
- **Ignored parameters:** `locale`, `publicationState`, and unknown top-level query keys are ignored without error and are not forwarded to the database query.

### Revocation

- `GET /credentials/:credentialId/status` - Check if a credential has been revoked

## Getting Started

### Prerequisites

- Node.js >= 18.0.0
- npm >= 6.0.0
- PostgreSQL (recommended for production)

### Installation

1. Navigate to the backend directory:
   ```
   cd src/backend
   ```

2. Install dependencies:
   ```
   npm install
   ```

3. Start the development server:
   ```
   npm run develop
   ```

4. Access the admin panel at: http://localhost:1337/admin

### Sample Data & Permissions (Development)

When running in development mode, the application automatically:
1. **Seeds the database** with sample data on first startup
2. **Configures permissions** for authenticated and public roles

**Default login credentials (same for admin panel and frontend):**
- Email: `admin@certo.com`
- Password: `certo`

**Sample data includes:**
- A Strapi admin user (for the admin panel at `/admin`)
- An API user (for frontend authentication)
- A profile (configured as both Issuer and Recipient)
- A sample achievement ("Welcome to Certo")
- A sample credential/badge awarded to the admin user

**Permissions automatically configured:**
- Authenticated users can access all profile, achievement, credential, evidence, and endorsement endpoints
- Public users can read profiles, achievements, credentials, and verify badges

The seed data and permissions are only created if the admin user doesn't already exist. To reset and reseed:
1. Stop the application
2. Delete the database (or remove Docker volumes with `docker-compose down -v`)
3. Restart the application

> Note: Seeding is disabled in production (`NODE_ENV=production`).

### Environment Variables

The application uses various environment variables for configuration. 
In a production environment, make sure to set:

- `HOST` - Host name (default: 0.0.0.0)
- `PORT` - Port to run on (default: 1337)
- `APP_KEYS` - Secret keys for the app
- `API_TOKEN_SALT` - Salt for API tokens
- `ADMIN_JWT_SECRET` - JWT secret for admin
- `JWT_SECRET` - JWT secret for API
- `DATABASE_CLIENT` - Database client (default: sqlite, recommend postgres for production)
- `DATABASE_URL` - Database connection URL (for postgres/mysql)
- `FRONTEND_URL` - URL to the frontend application (for email links)
- `EMAIL_PROVIDER` - Email provider configuration (for sending certificate notifications)
- `ED25519_PRIVATE_KEY_PKCS8` - Ed25519 private key in PKCS8 format (base64 encoded) for signing credentials

#### Generating an Ed25519 Key Pair

The application requires an Ed25519 private key to sign verifiable credentials. To generate one:

```bash
node -e "
const { generateKeyPairSync } = require('crypto');
const { privateKey } = generateKeyPairSync('ed25519');
const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'pem' });
console.log(Buffer.from(pkcs8).toString('base64'));
"
```

Set the output as the `ED25519_PRIVATE_KEY_PKCS8` environment variable.

> **Note:** The docker-compose.yml includes a development key by default. **Never use the default key in production!**

## Working with Open Badges 3.0

The backend implements the [Open Badges 3.0 specification](https://www.imsglobal.org/spec/ob/v3p0/) and [W3C Verifiable Credentials Data Model](https://www.w3.org/TR/vc-data-model/).

Key components:

- **Credential Service**: Handles credential lifecycle (issuance, verification, revocation)
- **OpenBadge Service**: Transforms internal data to Open Badge 3.0 format
- **Verification Service**: Validates the authenticity of credentials
- **Revocation Service**: Manages credential revocation status

## Permissions Setup

Strapi uses a role-based permission system. For Certo, you'll need to configure:

1. Public routes (credential verification, public badge viewing)
2. Authenticated routes (user credential management)
3. Admin routes (achievement and issuer management)

See `permissions-fix.md` for detailed instructions on setting up the correct permissions.

## Development

### Custom API Creation

To create a new API:

```bash
npx strapi generate
```

Select "api" from the menu and follow the interactive prompts.

### Adding a Custom Controller Method

Create a custom controller method by extending the core controller:

```typescript
export default factories.createCoreController('api::yourmodel.yourmodel', ({ strapi }) => ({
  async customMethod(ctx) {
    // Your custom logic
  },
}))
```

## Deployment

To build the Strapi application for production:

```bash
npm run build
```

To start the production server:

```bash
npm run start
```

## License

This project is licensed under the GNU Affero General Public License v3.0. See the LICENSE file for details.

## Resources

- [Open Badges 3.0 Specification](https://www.imsglobal.org/spec/ob/v3p0/)
- [Verifiable Credentials Data Model](https://www.w3.org/TR/vc-data-model/)
- [Strapi Documentation](https://docs.strapi.io)
- [TypeScript Documentation](https://www.typescriptlang.org/docs/)
