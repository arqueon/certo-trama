// Real Strapi 5 HTTP test server for public-queries-http.test.ts.
// Supports SQLite (default) and PostgreSQL via `TEST_DATABASE_CLIENT=postgres`
// (plus standard DATABASE_HOST/PORT/NAME/USERNAME/PASSWORD env vars).
// Seeds 205 achievements sharing one badge image, 63 public credentials (two
// with NULL `public_link_active`/`public_recipient_name` to cover legacy rows)
// plus 1 private credential, evidences (public, NULL-credential-linked, and
// private), and 55 endorsements.
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomBytes } = require('node:crypto')

const backendDir = path.resolve(__dirname, '../../../../..')
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'certo-public-queries-http-'))
const dbClient = process.env.TEST_DATABASE_CLIENT || 'sqlite'

Object.assign(process.env, {
  NODE_ENV: 'production',
  ENV_PATH: path.join(tmpDir, 'absent'),
  DATABASE_CLIENT: dbClient,
  ...(dbClient === 'sqlite'
    ? { DATABASE_FILENAME: path.relative(backendDir, path.join(tmpDir, 'test.db')) }
    : {
        DATABASE_HOST: process.env.DATABASE_HOST || '127.0.0.1',
        DATABASE_PORT: process.env.DATABASE_PORT || '5432',
        DATABASE_NAME: process.env.DATABASE_NAME || 'certo_test',
        DATABASE_USERNAME: process.env.DATABASE_USERNAME || 'certo',
        DATABASE_PASSWORD: process.env.DATABASE_PASSWORD || '',
        DATABASE_SSL: process.env.DATABASE_SSL || 'false',
      }),
  HOST: '127.0.0.1',
  PORT: '0',
  PUBLIC_URL: 'http://127.0.0.1:0',
  FRONTEND_URL: 'http://127.0.0.1:3000',
  CORS_ALLOWED_ORIGINS: 'http://127.0.0.1:3000',
  APP_KEYS: `${randomBytes(16).toString('hex')},${randomBytes(16).toString('hex')}`,
  API_TOKEN_SALT: randomBytes(16).toString('hex'),
  ADMIN_JWT_SECRET: randomBytes(16).toString('hex'),
  TRANSFER_TOKEN_SALT: randomBytes(16).toString('hex'),
  JWT_SECRET: randomBytes(16).toString('hex'),
  ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  STRAPI_TELEMETRY_DISABLED: 'true',
  XDG_CONFIG_HOME: tmpDir,
  PORTAL_TITULAR_ENABLED: 'false',
  AUTHENTICATED_ROLE_MODE: 'holder',
  ISSUER_SERVICE_ROLE_TYPE: 'servicio_de_emision',
})

fs.mkdirSync(path.join(backendDir, 'public/uploads'), { recursive: true })

const { compileStrapi, createStrapi } = require('@strapi/strapi')

let app
let shuttingDown = false
async function shutdown(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  try {
    if (app) await app.destroy()
  } catch {
    // ignore teardown errors
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  } catch {
    // ignore cleanup errors
  }
  process.exit(code)
}

function sendIpc(payload) {
  if (typeof process.send === 'function' && process.connected) {
    process.send(payload)
  }
}

process.on('SIGTERM', () => void shutdown(0))
process.on('SIGINT', () => void shutdown(0))
process.on('disconnect', () => void shutdown(0))
process.on('message', (msg) => {
  if (msg === 'shutdown') void shutdown(0)
})

async function main() {
  const appContext = await compileStrapi({ appDir: backendDir })
  app = await createStrapi({ ...appContext, autoReload: false, serveAdminPanel: false }).load()
  app.plugin('email').service('email').send = async () => ({})
  await app.server.mount()

  const server = app.server.httpServer
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  let serviceRole = await app.query('plugin::users-permissions.role').findOne({
    where: { type: 'servicio_de_emision' },
  })
  if (!serviceRole) {
    serviceRole = await app.query('plugin::users-permissions.role').create({
      data: { name: 'Servicio de emision', description: 'Service role', type: 'servicio_de_emision' },
    })
  }
  const { setupPermissions } = require(path.join(appContext.distDir, 'src/bootstrap/permissions-setup.js'))
  await setupPermissions(app)

  const authRole = await app.query('plugin::users-permissions.role').findOne({
    where: { type: 'authenticated' },
  })
  const userService = app.plugin('users-permissions').service('user')

  const holderPassword = randomBytes(12).toString('hex')
  const servicePassword = randomBytes(12).toString('hex')

  const holderUser = await userService.add({
    username: 'titular_pq',
    email: 'titular-privado@example.test',
    password: holderPassword,
    provider: 'local',
    confirmed: true,
    blocked: false,
    role: authRole.id,
  })
  await userService.add({
    username: 'svc_pq',
    email: 'servicio-privado@example.test',
    password: servicePassword,
    provider: 'local',
    confirmed: true,
    blocked: false,
    role: serviceRole.id,
  })

  const sharedImage = await app.entityService.create('plugin::upload.file', {
    data: {
      name: 'insignia-compartida.png',
      hash: 'insignia_compartida_pq_test',
      folderPath: '/',
      ext: '.png',
      mime: 'image/png',
      size: 5,
      url: '/uploads/insignia-compartida.png',
      provider: 'local',
    },
  })

  const hasDidSlug = Boolean(app.contentType('api::profile.profile')?.attributes?.didSlug)

  const issuer = await app.entityService.create('api::profile.profile', {
    data: {
      name: 'Organizacion Publica PQ',
      email: 'emisor-privado-pq@example.test',
      telephone: '+52 33 1234 5678',
      url: 'https://emisor-pq.example.test',
      description: 'Perfil emisor ficticio',
      did: 'did:web:emisor-pq.example.test',
      ...(hasDidSlug ? { didSlug: 'org-pq' } : {}),
      profileType: 'Issuer',
      owner: holderUser.id,
      image: sharedImage.id,
      publicKey: [
        {
          identifier: 'key-pq-1',
          type: 'Ed25519VerificationKey2020',
          controller: 'did:web:emisor-pq.example.test',
          publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'PUBLIC_X_PQ', d: 'SECRET_D_PQ' },
        },
      ],
      publishedAt: new Date(),
    },
  })

  const recipient = await app.entityService.create('api::profile.profile', {
    data: {
      name: 'Titular Reservado PQ',
      email: 'titular-privado@example.test',
      profileType: 'Recipient',
      owner: holderUser.id,
      publishedAt: new Date(),
    },
  })

  // 205 achievements sharing one image (verifies H2 multi-page creator listing)
  const achievements = []
  for (let i = 1; i <= 205; i++) {
    const ach = await app.entityService.create('api::achievement.achievement', {
      data: {
        name: `Logro PQ ${String(i).padStart(3, '0')}`,
        description: `Descripcion del logro ${i} para prueba de consultas publicas`,
        achievementId: `logro-pq-${i}`,
        achievementType: 'MicroCredential',
        creator: issuer.id,
        image: sharedImage.id,
        criteria: { narrative: `Criterio ${i}`, url: `https://catalogo.example.test/pq-${i}` },
        skills: [{ skillName: `Habilidad ${i}`, level: 'Intermediate' }],
        alignment: [{ targetName: `Marco ${i}`, targetUrl: `https://marco.example.test/pq-${i}` }],
        tags: ['pq', `g-${i % 3}`],
        metadata0023: { secretTag: 'INTERNAL_0023_PQ' },
        publishedAt: new Date(),
      },
    })
    achievements.push(ach)
  }

  // 63 public credentials on achievement0 (2 with NULL legacy privacy columns
  // for H1, 61 with explicit true for H2 pagination) + 1 private (`false`).
  const publicCredentials = []
  for (let i = 1; i <= 63; i++) {
    const cred = await app.entityService.create('api::credential.credential', {
      data: {
        credentialId: `urn:uuid:22222222-2222-4222-8222-${String(i).padStart(12, '0')}`,
        name: `Credencial Publica PQ ${String(i).padStart(2, '0')}`,
        description: `Publica ${i}`,
        issuanceDate: new Date(),
        achievement: achievements[0].id,
        issuer: issuer.id,
        recipient: recipient.id,
        revoked: false,
        publicLinkActive: true,
        publicRecipientName: true,
        publishedAt: new Date(),
      },
    })
    publicCredentials.push(cred)
  }
  await app.db.connection('credentials')
    .whereIn('id', [publicCredentials[0].id, publicCredentials[1].id])
    .update({ public_link_active: null, public_recipient_name: null })

  // Private credential + evidence (must remain hidden from anonymous callers)
  const privateCred = await app.entityService.create('api::credential.credential', {
    data: {
      credentialId: 'urn:uuid:11111111-1111-4111-8111-111111111111',
      name: 'Credencial Privada PQ',
      description: 'Privada',
      issuanceDate: new Date(),
      achievement: achievements[0].id,
      issuer: issuer.id,
      recipient: recipient.id,
      revoked: false,
      publicLinkActive: false,
      publishedAt: new Date(),
    },
  })

  const privateEvidence = await app.entityService.create('api::evidence.evidence', {
    data: {
      name: 'Evidencia Privada PQ',
      description: 'Solo visible al titular',
      evidenceId: 'evidencia-privada-pq',
      credential: privateCred.id,
      image: sharedImage.id,
      publishedAt: new Date(),
    },
  })

  // Evidence linked to a legacy credential whose privacy flags are NULL (H1)
  const nullCredEvidence = await app.entityService.create('api::evidence.evidence', {
    data: {
      name: 'Evidencia Credencial NULL PQ',
      description: 'Visible por credencial con columnas NULL',
      evidenceId: 'evidencia-cred-null-pq',
      credential: publicCredentials[0].id,
      image: sharedImage.id,
      publishedAt: new Date(),
    },
  })

  // 55 public evidences sharing the same image (> PUBLIC_MAX_PAGE_SIZE=50)
  const publicEvidences = []
  for (let i = 1; i <= 55; i++) {
    const ev = await app.entityService.create('api::evidence.evidence', {
      data: {
        name: `Evidencia Publica PQ ${i}`,
        description: `Evidencia publica ${i}`,
        evidenceId: `evidencia-publica-pq-${i}`,
        image: sharedImage.id,
        publishedAt: new Date(),
      },
    })
    publicEvidences.push(ev)
  }

  // 55 endorsements pointing to issuer (> PUBLIC_MAX_PAGE_SIZE=50)
  const endorsements = []
  for (let i = 1; i <= 55; i++) {
    const end = await app.entityService.create('api::endorsement.endorsement', {
      data: {
        endorsementId: `aval-pq-${i}`,
        name: `Aval PQ ${i}`,
        description: `Aval de prueba ${i}`,
        issuanceDate: new Date(),
        endorser: issuer.id,
        endorsedObject: `https://emisor-pq.example.test/achievements/${achievements[0].id}`,
        claim: { endorsementComment: `Comentario ${i}` },
        publishedAt: new Date(),
      },
    })
    endorsements.push(end)
  }

  const login = async (identifier, password) => {
    const res = await fetch(`${baseUrl}/api/auth/local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier, password }),
    })
    const json = await res.json()
    if (!res.ok || !json.jwt) throw new Error(`Login failed for ${identifier}: ${res.status}`)
    return json.jwt
  }

  const holderJwt = await login('titular_pq', holderPassword)
  const serviceJwt = await login('svc_pq', servicePassword)
  const createdToken = await app.service('admin::api-token').create({
    name: 'pq-full-access',
    description: 'test token',
    type: 'full-access',
    lifespan: null,
  })

  let recordedSql = []
  app.db.connection.on('query', (q) => {
    recordedSql.push(String(q?.sql || '').toLowerCase())
  })
  process.on('message', (msg) => {
    if (msg && msg.type === 'reset-queries') {
      recordedSql = []
      sendIpc({ type: 'queries', id: msg.id, sql: [] })
    } else if (msg && msg.type === 'get-queries') {
      sendIpc({ type: 'queries', id: msg.id, sql: recordedSql })
    }
  })

  sendIpc({
    type: 'ready',
    baseUrl,
    dbClient,
    tokens: {
      holder: holderJwt,
      service: serviceJwt,
      apiToken: createdToken.accessKey,
    },
    issuer: {
      id: issuer.id,
      name: issuer.name,
      url: issuer.url,
      description: issuer.description,
      did: issuer.did,
      ...(hasDidSlug ? { didSlug: 'org-pq' } : {}),
    },
    sharedImageId: sharedImage.id,
    achievement0: { id: achievements[0].id, documentId: achievements[0].documentId },
    publicEvidence0: { id: publicEvidences[0].id, documentId: publicEvidences[0].documentId },
    nullCredEvidence: { id: nullCredEvidence.id, documentId: nullCredEvidence.documentId },
    privateEvidence: { id: privateEvidence.id, documentId: privateEvidence.documentId },
    endorsement0: { id: endorsements[0].id, documentId: endorsements[0].documentId },
    nullCredNames: [publicCredentials[0].name, publicCredentials[1].name],
    secrets: [
      'emisor-privado-pq@example.test',
      'titular-privado@example.test',
      'servicio-privado@example.test',
      '+52 33 1234 5678',
      'SECRET_D_PQ',
      'PUBLIC_X_PQ',
      'key-pq-1',
      'INTERNAL_0023_PQ',
      'Evidencia Privada PQ',
      'Credencial Privada PQ',
    ],
  })
}

main().catch((err) => {
  sendIpc({ type: 'error', message: err?.stack || String(err) })
  void shutdown(1)
})
