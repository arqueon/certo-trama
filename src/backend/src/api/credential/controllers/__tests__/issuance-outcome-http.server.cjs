// Real Strapi 5 HTTP server for issuance-outcome-http.test.ts and
// revocation-numbers-http.test.ts. SQLite by
// default, PostgreSQL with `TEST_DATABASE_CLIENT=postgres` plus DATABASE_*.
// The test makes individual steps fail over IPC: `sql` runs statements (used
// to install triggers), `patch` breaks what has no table of its own, and `cut`
// really cuts the connection to PostgreSQL, which goes through a proxy here.
// With OUTCOME_JOIN (what another server answered as `join`) it is a second
// process on the same database.
// As Trama is deployed: two organizations sign with their own DID and the
// platform, with its own profile, signs only endorsements.
'use strict'

const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { randomBytes } = require('node:crypto')

const backendDir = path.resolve(__dirname, '../../../../..')
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'certo-issuance-outcome-'))
const dbClient = process.env.TEST_DATABASE_CLIENT || 'sqlite'
const secret = () => randomBytes(16).toString('hex')

Object.assign(process.env, {
  NODE_ENV: 'production',
  ENV_PATH: path.join(tmpDir, 'absent'),
  DATABASE_CLIENT: dbClient,
  ...(dbClient === 'sqlite'
    ? { DATABASE_FILENAME: path.relative(backendDir, path.join(tmpDir, 'test.db')) }
    : { DATABASE_HOST: process.env.DATABASE_HOST || '127.0.0.1', DATABASE_SSL: process.env.DATABASE_SSL || 'false' }),
  HOST: '127.0.0.1',
  PORT: '0',
  PUBLIC_URL: 'https://certo.example.test',
  FRONTEND_URL: 'https://portal.example.test',
  ISSUER_DID_WEB_HOST: 'certo.example.test',
  ISSUER_PLATFORM_ENDORSEMENTS_ONLY: 'true',
  ISSUER_PROFILE_NAME: 'Example Issuer',
  ISSUER_PROFILE_URL: 'https://issuer.example.test',
  ISSUER_PROFILE_IMAGE: 'https://issuer.example.test/i.png',
  APP_KEYS: `${secret()},${secret()}`,
  API_TOKEN_SALT: secret(),
  ADMIN_JWT_SECRET: secret(),
  TRANSFER_TOKEN_SALT: secret(),
  JWT_SECRET: secret(),
  ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  STRAPI_TELEMETRY_DISABLED: 'true',
  XDG_CONFIG_HOME: tmpDir,
  // Nothing listens there: no copy of this server can send an email.
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: '1',
  RATE_LIMIT_MAX: '100000',
  // Prints every field of each entry, so the test can look for personal data.
  LOG_FORMAT_JSON: 'true',
}, JSON.parse(process.env.OUTCOME_JOIN || '{}'))

fs.mkdirSync(path.join(backendDir, 'public/uploads'), { recursive: true })
const { compileStrapi, createStrapi } = require('@strapi/strapi')

let app
let shuttingDown = false
async function shutdown(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  try { if (app) await app.destroy() } catch { /* teardown only */ }
  fs.rmSync(tmpDir, { recursive: true, force: true })
  process.exit(code)
}
const reply = payload => { if (process.connected) process.send(payload) }
process.on('SIGTERM', () => void shutdown())
process.on('disconnect', () => void shutdown())

// `before`: the statement never reaches the server. `atCommit`: it does, but the
// COMMIT of its transaction does not. `afterCommit`: the server commits and
// the answer is lost on the way back. `afterUpdate`: the same for a single
// UPDATE without a transaction. `skip` lets that many matches through first.
let cut = null
let cuts = 0
function startProxy() {
  const target = { host: process.env.DATABASE_HOST, port: Number(process.env.DATABASE_PORT || 5432) }
  const proxy = net.createServer(client => {
    const server = net.connect(target)
    const drop = () => { client.destroy(); server.destroy() }
    let matched = false
    let committing = false
    client.on('data', chunk => {
      const text = chunk.toString('latin1')
      if (cut && text.includes(cut.statement) && !(cut.skip-- > 0)) {
        matched = true
        if (cut.when === 'before') { cut = null; cuts++; return drop() }
      }
      if (matched && cut?.when === 'afterUpdate') committing = true
      else if (matched && /COMMIT/.test(text)) {
        if (cut?.when === 'atCommit') { cut = null; cuts++; return drop() }
        committing = true
      }
      server.write(chunk)
    })
    server.on('data', chunk => {
      if (committing && /COMMIT|UPDATE/.test(chunk.toString('latin1'))) { cut = null; cuts++; return drop() }
      client.write(chunk)
    })
    for (const socket of [client, server]) { socket.on('error', drop); socket.on('close', drop) }
  })
  return new Promise(resolve => proxy.listen(0, '127.0.0.1', () => {
    proxy.unref()
    Object.assign(process.env, { DATABASE_HOST: '127.0.0.1', DATABASE_PORT: String(proxy.address().port) })
    resolve()
  }))
}

async function main() {
  if (dbClient === 'postgres') await startProxy()
  const context = await compileStrapi({ appDir: backendDir })
  app = await createStrapi({ ...context, autoReload: false, serveAdminPanel: false }).load()

  const broken = new Set()
  const breakable = (name, target, method) => {
    const original = target[method].bind(target)
    target[method] = async (...args) => {
      if (broken.has(name)) throw new Error(`internal detail: ${name} leak@example.test`)
      return original(...args)
    }
  }
  const email = app.plugin('email').service('email')
  email.send = async () => ({})
  const send = email.send
  // What a mail server answers: its own name and the mailbox.
  email.send = async message => {
    if (broken.has('email')) throw Object.assign(new Error(`550 5.1.1 <${message.to}>: Relay access denied on smtp.internal.lan:587`), { responseCode: 550 })
    if (broken.has('slowEmail')) await new Promise(resolve => setTimeout(resolve, 300))
    return send(message)
  }
  breakable('signing', app.service('api::credential.open-badge'), 'serializeCredential')
  breakable('eventBus', app.eventBus, 'publish')
  // Reading the organization of a profile, which is how the signing policy
  // asks the database. Not a rejection: a driver throws plain errors too.
  const query = app.db.query.bind(app.db)
  let policyReads = 0
  app.db.query = uid => {
    const repository = query(uid)
    if (uid !== 'api::profile.profile') return repository
    return Object.assign(Object.create(repository), {
      findOne: async params => {
        const asks = params?.select?.includes('didSlug')
        if (asks && (broken.has('policy') || (broken.has('policyWhenSigning') && ++policyReads > 2))) {
          policyReads = 0
          throw new Error('internal detail: Connection terminated unexpectedly leak@example.test')
        }
        return repository.findOne(params)
      },
    })
  }
  // The write is committed and only then the caller loses the answer.
  app.documents.use(async (ctx, next) => {
    const result = await next()
    if (broken.has('lostAnswer') && ctx.uid === 'api::credential.credential' && ctx.action === 'create') {
      throw new Error('internal detail: connection terminated leak@example.test')
    }
    return result
  })

  await app.server.mount()
  // A test must not reuse a connection just as the server drops it for being idle.
  app.server.httpServer.keepAliveTimeout = 0
  await new Promise(resolve => app.server.httpServer.listen(0, '127.0.0.1', resolve))

  if (process.env.OUTCOME_JOIN) {
    listen()
    return reply({ type: 'ready', baseUrl: `http://127.0.0.1:${app.server.httpServer.address().port}` })
  }

  const role = await app.query('plugin::users-permissions.role').findOne({ where: { type: 'authenticated' } })
  const permission = { action: 'api::credential.credential.batchIssue', role: role.id }
  if (!(await app.query('plugin::users-permissions.permission').findOne({ where: permission }))) {
    await app.query('plugin::users-permissions.permission').create({ data: permission })
  }
  const users = app.plugin('users-permissions').service('user')
  const addUser = name => users.add({ username: name, email: `${name}@example.test`, password: secret(), provider: 'local', confirmed: true, blocked: false, role: role.id })
  const token = user => app.plugin('users-permissions').service('jwt').issue({ id: user.id })
  const issuer = await addUser('issuer')
  const other = await addUser('other')
  const publishedAt = new Date()
  const organization = async (name, didSlug, owner) => {
    const profile = await app.entityService.create('api::profile.profile', {
      data: { name, email: `${name.replace(/ /g, '-')}@example.test`, url: 'https://issuer.example.test', profileType: 'Issuer', didSlug, owner: owner.id, publishedAt },
    })
    const achievement = await app.entityService.create('api::achievement.achievement', {
      data: { name: `Example of ${name}`, description: 'd', achievementId: `example-${profile.id}`, achievementType: 'Badge', creator: profile.id, criteria: { narrative: 'x' }, publishedAt },
    })
    return { profileId: profile.id, achievementId: achievement.id, did: `did:web:certo.example.test${didSlug ? `:org:${didSlug}` : ''}` }
  }
  const mine = await organization('Organization A', 'org-a', issuer)
  const theirs = await organization('Organization B', 'org-b', other)
  const platform = await organization('Platform', null, issuer)

  function listen() {
    process.on('message', async ({ type, id, sql, name, on, data, value }) => {
      if (type === 'shutdown') return shutdown()
      try {
        let result = null
        if (type === 'sql') {
          const raw = await app.db.connection.raw(sql)
          result = raw?.rows ?? raw
        } else if (type === 'patch') {
          broken[on ? 'add' : 'delete'](name)
        } else if (type === 'env') {
          result = process.env[name] ?? null
          if (value === null) delete process.env[name]
          else process.env[name] = value
        } else if (type === 'cut') {
          cut = data
          result = cuts
        } else if (type === 'bit') {
          // From the list as it is published, not from the credential.
          const { statusList, statusListIndex } = await app.entityService.findOne('api::credential.credential', data, { populate: ['statusList'] })
          const lists = app.service('api::revocation-list.revocation-list')
          const list = await app.entityService.findOne('api::revocation-list.revocation-list', statusList.id, { populate: ['issuer'] })
          const published = await lists.serializeCredential(list)
          result = await lists.checkStatusInList({ encodedList: published.credentialSubject.encodedList }, statusListIndex)
        } else if (type === 'lists') {
          // All at once, on the service that owns the lists.
          const lists = app.service('api::revocation-list.revocation-list')
          result = await Promise.all(data.map(args => lists[name](...args)))
        } else if (type === 'mark') {
          process.stdout.write(`${name}\n`)
          process.stderr.write(`${name}\n`)
        } else if (type === 'schedule') {
          result = (await app.entityService.create('api::scheduled-issuance.scheduled-issuance', { data })).id
        }
        reply({ id, result })
      } catch (error) {
        reply({ id, error: error.message })
      }
    })
  }
  listen()

  reply({
    type: 'ready',
    baseUrl: `http://127.0.0.1:${app.server.httpServer.address().port}`,
    tokens: { issuer: token(issuer), other: token(other) },
    issuerUserId: issuer.id,
    ...mine,
    organizations: { mine, theirs, platform },
    join: Object.fromEntries(['DATABASE_FILENAME', 'ENCRYPTION_KEY', 'JWT_SECRET'].filter(name => process.env[name]).map(name => [name, process.env[name]])),
  })
}

main().catch(error => {
  reply({ type: 'error', message: error?.stack || String(error) })
  void shutdown(1)
})
