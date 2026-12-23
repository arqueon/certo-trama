// Real Strapi 5 HTTP test server for achievement-creator-http.test.ts.
// Runs in a child process so Strapi's module loader and background intervals
// stay isolated from Jest. Uses a temporary SQLite DB and an ephemeral port.
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomBytes } = require('node:crypto')

const backendDir = path.resolve(__dirname, '../../../../..')
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'certo-ach-creator-http-'))

Object.assign(process.env, {
  NODE_ENV: 'production',
  ENV_PATH: path.join(tmpDir, 'absent'),
  DATABASE_CLIENT: 'sqlite',
  DATABASE_FILENAME: path.relative(backendDir, path.join(tmpDir, 'test.db')),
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
// If Jest dies abruptly (e.g. SIGKILL), the IPC channel disconnects: exit cleanly.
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
  const ownerUser = await userService.add({
    username: 'duenio_emisor',
    email: 'duenio-privado@example.test',
    password: 'OwnerPassword123!',
    provider: 'local',
    confirmed: true,
    blocked: false,
    role: authRole.id,
  })
  const serviceUser = await userService.add({
    username: 'svc_emision',
    email: 'servicio-privado@example.test',
    password: 'ServicePassword123!',
    provider: 'local',
    confirmed: true,
    blocked: false,
    role: serviceRole.id,
  })

  const logo = await app.entityService.create('plugin::upload.file', {
    data: {
      name: 'logo-emisor.png',
      hash: 'logo_emisor_http_test',
      folderPath: '/',
      ext: '.png',
      mime: 'image/png',
      size: 1,
      url: '/uploads/logo-emisor.png',
      provider: 'local',
    },
  })

  const hasDidSlug = Boolean(app.contentType('api::profile.profile')?.attributes?.didSlug)

  const issuer = await app.entityService.create('api::profile.profile', {
    data: {
      name: 'Organizacion Publica HTTP',
      email: 'correo-emisor-privado@example.test',
      telephone: '+52 33 9999 8888',
      url: 'https://emisor.example.test',
      description: 'Perfil emisor de prueba HTTP',
      did: 'did:web:emisor.example.test',
      profileType: 'Issuer',
      owner: ownerUser.id,
      image: logo.id,
      publicKey: [
        {
          identifier: 'key-http-1',
          type: 'Ed25519VerificationKey2020',
          controller: 'did:web:emisor.example.test',
          publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'PUBLIC_X_ONLY', d: 'SECRET_JWK_D_MATERIAL' },
        },
      ],
      publishedAt: new Date(),
    },
  })

  const issuer2 = await app.entityService.create('api::profile.profile', {
    data: {
      name: 'Segunda Organizacion HTTP',
      email: 'correo-emisor-b-privado@example.test',
      telephone: '+52 33 7777 6666',
      url: 'https://emisor-b.example.test',
      description: 'Segundo perfil emisor de prueba HTTP',
      did: 'did:web:emisor-b.example.test',
      ...(hasDidSlug ? { didSlug: 'org-b' } : {}),
      profileType: 'Issuer',
      owner: ownerUser.id,
      publishedAt: new Date(),
    },
  })

  // Also generate real encrypted issuer keypair on this profile to verify keys never leak.
  await app.service('api::profile.issuer-keys').getOrCreateKeyPair(issuer.id)

  const badgeImage = await app.entityService.create('plugin::upload.file', {
    data: {
      name: 'insignia.png',
      hash: 'insignia_http_test',
      folderPath: '/',
      ext: '.png',
      mime: 'image/png',
      size: 1,
      url: '/uploads/insignia.png',
      provider: 'local',
    },
  })

  const achievementA = await app.entityService.create('api::achievement.achievement', {
    data: {
      name: 'Logro HTTP A',
      description: 'Descripcion A',
      achievementId: 'logro-http-a',
      creator: issuer.id,
      image: badgeImage.id,
      metadata0023: { internalTag: 'INTERNAL_0023_MARKER' },
      publishedAt: new Date(),
    },
  })

  const achievementB = await app.entityService.create('api::achievement.achievement', {
    data: {
      name: 'Logro HTTP B',
      description: 'Descripcion B',
      achievementId: 'logro-http-b',
      creator: issuer2.id,
      publishedAt: new Date(),
    },
  })

  const achievementSinCreador = await app.entityService.create('api::achievement.achievement', {
    data: {
      name: 'Logro Sin Creador',
      description: 'Descripcion sin creador',
      achievementId: 'logro-http-sin-creador',
      publishedAt: new Date(),
    },
  })

  const recipient = await app.entityService.create('api::profile.profile', {
    data: {
      name: 'Titular Privado',
      email: 'titular-privado@example.test',
      profileType: 'Recipient',
      publishedAt: new Date(),
    },
  })

  await app.entityService.create('api::credential.credential', {
    data: {
      credentialId: 'urn:uuid:00000000-0000-4000-8000-000000000001',
      name: 'Credencial Privada',
      description: 'No debe filtrarse por achievements',
      issuanceDate: new Date(),
      achievement: achievementA.id,
      issuer: issuer.id,
      recipient: recipient.id,
      revoked: false,
      publicLinkActive: false,
      publishedAt: new Date(),
    },
  })

  // Login over real HTTP to get the real service JWT.
  const loginRes = await fetch(`${baseUrl}/api/auth/local`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: 'svc_emision', password: 'ServicePassword123!' }),
  })
  const loginJson = await loginRes.json()
  if (!loginRes.ok || !loginJson.jwt) {
    throw new Error(`Service login failed: ${loginRes.status} ${JSON.stringify(loginJson)}`)
  }

  // Record SQL statements executed by Strapi so the test can verify both
  // batched loading (no N+1) and that narrowCreatorPopulate prevents nested
  // creator joins from querying private/extra tables.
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
    serviceJwt: loginJson.jwt,
    issuer: {
      id: issuer.id,
      name: issuer.name,
      url: issuer.url,
      description: issuer.description,
      did: issuer.did,
      ...(hasDidSlug ? { didSlug: null } : {}),
    },
    issuer2: {
      id: issuer2.id,
      name: issuer2.name,
      url: issuer2.url,
      description: issuer2.description,
      did: issuer2.did,
      ...(hasDidSlug ? { didSlug: 'org-b' } : {}),
    },
    achievements: {
      a: { id: achievementA.id, documentId: achievementA.documentId },
      b: { id: achievementB.id, documentId: achievementB.documentId },
      sinCreador: { id: achievementSinCreador.id, documentId: achievementSinCreador.documentId },
    },
    secrets: [
      'correo-emisor-privado@example.test',
      'correo-emisor-b-privado@example.test',
      'duenio-privado@example.test',
      'servicio-privado@example.test',
      'titular-privado@example.test',
      '+52 33 9999 8888',
      '+52 33 7777 6666',
      'SECRET_JWK_D_MATERIAL',
      'PUBLIC_X_ONLY',
      'key-http-1',
      'INTERNAL_0023_MARKER',
    ],
  })
}

main().catch((err) => {
  if (typeof process.send === 'function' && process.connected) {
    process.send({ type: 'error', message: err?.stack || String(err) })
  } else {
    console.error(err)
  }
  void shutdown(1)
})
