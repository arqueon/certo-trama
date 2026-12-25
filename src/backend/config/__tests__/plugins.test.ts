import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const nodemailerProvider = require('@strapi/provider-email-nodemailer')
import pluginsConfig from '../plugins'
import { configureSmtpTls, loadAndValidateSmtpTlsCa } from '../../src/bootstrap/smtp-tls'

type EnvMap = Record<string, string | undefined>

function makeEnv(values: EnvMap) {
  const env = ((key: string, defaultValue?: unknown) =>
    Object.prototype.hasOwnProperty.call(values, key) ? values[key] : defaultValue) as any
  env.int = (key: string, defaultValue?: number) => {
    const raw = values[key]
    return raw === undefined ? defaultValue : Number.parseInt(raw, 10)
  }
  env.bool = (key: string, defaultValue?: boolean) => {
    const raw = values[key]
    return raw === undefined ? defaultValue : raw === 'true'
  }
  return env
}

function buildEmailConfig(values: EnvMap) {
  return (pluginsConfig as any)({ env: makeEnv(values) }).email.config
}

function makeMockStrapi(emailConfig: any, providerOverride?: any) {
  const logs = { warn: [] as string[], error: [] as string[] }
  const emailPlugin = { provider: providerOverride ?? nodemailerProvider.init(emailConfig.providerOptions, emailConfig.settings) }
  const strapi = {
    config: {
      get: (key: string) => (key === 'plugin::email' ? emailConfig : undefined),
    },
    plugin: (name: string) => (name === 'email' ? emailPlugin : undefined),
    log: {
      warn: (msg: string) => logs.warn.push(msg),
      error: (msg: string) => logs.error.push(msg),
    },
  }
  return { strapi, emailPlugin, logs }
}

interface CertPair {
  certPath: string
  keyPath: string
  cert: Buffer
  key: Buffer
}

function createSelfSignedCert(
  dir: string,
  name: string,
  cn: string,
  options: {
    san?: string
    basicConstraints?: string
    days?: number
    startDate?: string
    endDate?: string
    noExtensions?: boolean
    withoutAki?: boolean
  } = {},
): CertPair {
  const keyPath = path.join(dir, `${name}.key.pem`)
  const certPath = path.join(dir, `${name}.cert.pem`)

  if (options.startDate && options.endDate) {
    const caDir = path.join(dir, `${name}-ca`)
    fs.mkdirSync(caDir, { recursive: true })
    fs.writeFileSync(path.join(caDir, 'index.txt'), '')
    fs.writeFileSync(path.join(caDir, 'serial'), '01\n')
    const cfgPath = path.join(caDir, 'openssl.cnf')
    const extLines: string[] = []
    if (options.san) extLines.push(`subjectAltName=${options.san}`)
    if (options.basicConstraints) extLines.push(`basicConstraints=${options.basicConstraints}`)
    const extSection = extLines.length ? `\n[v3_ext]\n${extLines.join('\n')}\n` : ''
    fs.writeFileSync(
      cfgPath,
      `
[ca]
default_ca = CA_default

[CA_default]
dir = ${caDir}
database = $dir/index.txt
new_certs_dir = $dir
certificate = ${certPath}
serial = $dir/serial
private_key = ${keyPath}
default_md = sha256
policy = policy_any
unique_subject = no
copy_extensions = none

[policy_any]
commonName = supplied
${extSection}`,
    )
    const csrPath = path.join(dir, `${name}.csr`)
    execFileSync('openssl', ['genrsa', '-out', keyPath, '2048'], { stdio: 'ignore' })
    execFileSync('openssl', ['req', '-new', '-key', keyPath, '-subj', `/CN=${cn}`, '-out', csrPath], { stdio: 'ignore' })
    const caArgs = [
      'ca', '-batch', '-selfsign',
      '-config', cfgPath,
      '-startdate', options.startDate,
      '-enddate', options.endDate,
      '-in', csrPath,
      '-out', certPath,
    ]
    if (extLines.length) caArgs.push('-extensions', 'v3_ext')
    execFileSync('openssl', caArgs, { stdio: 'ignore' })
  } else if (options.noExtensions || options.withoutAki) {
    // openssl x509 -req without -extfile creates a v1-style cert with no extensions at all;
    // with -extfile we control the exact extensions (no implicit AKI/SKI across OpenSSL versions).
    const csrPath = path.join(dir, `${name}.csr`)
    execFileSync('openssl', ['genrsa', '-out', keyPath, '2048'], { stdio: 'ignore' })
    execFileSync('openssl', ['req', '-new', '-key', keyPath, '-subj', `/CN=${cn}`, '-out', csrPath], { stdio: 'ignore' })
    const args = ['x509', '-req', '-in', csrPath, '-signkey', keyPath, '-out', certPath, '-days', String(options.days ?? 60)]
    if (options.withoutAki) {
      const extPath = path.join(dir, `${name}.ext`)
      const lines: string[] = []
      if (options.basicConstraints) lines.push(`basicConstraints=${options.basicConstraints}`)
      if (options.san) lines.push(`subjectAltName=${options.san}`)
      fs.writeFileSync(extPath, `${lines.join('\n')}\n`)
      args.push('-extfile', extPath)
    }
    execFileSync('openssl', args, { stdio: 'ignore' })
  } else {
    const args = [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath,
      '-out', certPath,
      '-days', String(options.days ?? 60),
      '-subj', `/CN=${cn}`,
    ]
    if (options.basicConstraints) args.push('-addext', `basicConstraints=${options.basicConstraints}`)
    if (options.san) args.push('-addext', `subjectAltName=${options.san}`)
    execFileSync('openssl', args, { stdio: 'ignore' })
  }

  return {
    certPath,
    keyPath,
    cert: fs.readFileSync(certPath),
    key: fs.readFileSync(keyPath),
  }
}

function createCaSignedServerCert(dir: string, name: string, serverCn: string, san: string) {
  const caKeyPath = path.join(dir, `${name}-ca.key.pem`)
  const caCertPath = path.join(dir, `${name}-ca.cert.pem`)
  const srvKeyPath = path.join(dir, `${name}-srv.key.pem`)
  const srvCsrPath = path.join(dir, `${name}-srv.csr`)
  const srvCertPath = path.join(dir, `${name}-srv.cert.pem`)
  const extPath = path.join(dir, `${name}-srv.ext`)

  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', caKeyPath,
      '-out', caCertPath,
      '-days', '60',
      '-subj', `/CN=${name}-root-ca`,
      '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    ],
    { stdio: 'ignore' },
  )
  execFileSync('openssl', ['genrsa', '-out', srvKeyPath, '2048'], { stdio: 'ignore' })
  execFileSync('openssl', ['req', '-new', '-key', srvKeyPath, '-subj', `/CN=${serverCn}`, '-out', srvCsrPath], { stdio: 'ignore' })
  fs.writeFileSync(extPath, `basicConstraints=CA:FALSE\nsubjectAltName=${san}\n`)
  execFileSync(
    'openssl',
    [
      'x509', '-req',
      '-in', srvCsrPath,
      '-CA', caCertPath,
      '-CAkey', caKeyPath,
      '-CAcreateserial',
      '-out', srvCertPath,
      '-days', '60',
      '-extfile', extPath,
    ],
    { stdio: 'ignore' },
  )

  return {
    caCertPath,
    cert: fs.readFileSync(srvCertPath),
    key: fs.readFileSync(srvKeyPath),
  }
}

interface MockSmtpServer {
  port: number
  received: string[]
  plaintextCommands: string[]
  sawTls: () => boolean
  close: () => Promise<void>
}

async function startMockSmtpServer(opts: {
  starttls?: boolean
  starttlsReply?: string
  implicitTls?: boolean
  cert?: Buffer
  key?: Buffer
}): Promise<MockSmtpServer> {
  const received: string[] = []
  const plaintextCommands: string[] = []
  let usedTls = false
  const sockets = new Set<net.Socket>()

  function attachSmtpProtocol(socket: net.Socket, alreadyTls: boolean) {
    let buffer = ''
    let inData = false
    let dataChunks: string[] = []
    let upgraded = alreadyTls
    if (alreadyTls) usedTls = true

    const write = (line: string) => {
      if (!socket.destroyed) socket.write(`${line}\r\n`)
    }

    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      if (inData) {
        const endIdx = buffer.indexOf('\r\n.\r\n')
        if (endIdx === -1) return
        dataChunks.push(buffer.slice(0, endIdx))
        buffer = buffer.slice(endIdx + 5)
        inData = false
        received.push(dataChunks.join(''))
        dataChunks = []
        write('250 2.0.0 OK')
      }

      let nl: number
      while ((nl = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 2)
        const upper = line.toUpperCase()
        if (!upgraded) {
          plaintextCommands.push(upper.split(' ')[0])
        }

        if (upper.startsWith('EHLO ')) {
          const caps = ['250-mock.local']
          if (!upgraded && opts.starttls) caps.push('250-STARTTLS')
          caps.push('250-AUTH PLAIN LOGIN')
          caps.push('250 OK')
          for (const cap of caps) write(cap)
        } else if (upper.startsWith('HELO ')) {
          write('250 mock.local')
        } else if (upper === 'STARTTLS' && opts.starttls && !upgraded) {
          socket.removeListener('data', onData)
          write('220 2.0.0 Ready to start TLS')
          const tlsSocket = new tls.TLSSocket(socket, {
            isServer: true,
            key: opts.key,
            cert: opts.cert,
          })
          sockets.add(tlsSocket)
          tlsSocket.on('error', () => {
            tlsSocket.destroy()
          })
          tlsSocket.once('close', () => sockets.delete(tlsSocket))
          attachSmtpProtocol(tlsSocket, true)
          return
        } else if (upper === 'STARTTLS') {
          write(opts.starttlsReply ?? '454 4.7.0 TLS not available')
        } else if (upper.startsWith('AUTH PLAIN')) {
          write('235 2.7.0 Authentication successful')
        } else if (upper.startsWith('MAIL FROM:')) {
          write('250 2.1.0 OK')
        } else if (upper.startsWith('RCPT TO:')) {
          write('250 2.1.5 OK')
        } else if (upper === 'DATA') {
          inData = true
          write('354 End data with <CR><LF>.<CR><LF>')
          if (buffer.includes('\r\n.\r\n')) {
            onData(Buffer.alloc(0))
          }
          return
        } else if (upper === 'QUIT') {
          write('221 2.0.0 Bye')
          socket.end()
          return
        } else {
          write('250 OK')
        }
      }
    }

    socket.on('data', onData)
    socket.on('error', () => {
      socket.destroy()
    })
    if (!alreadyTls) {
      write('220 mock.local ESMTP')
    }
  }

  const server = opts.implicitTls
    ? tls.createServer({ key: opts.key, cert: opts.cert }, (tlsSocket) => {
        sockets.add(tlsSocket)
        tlsSocket.once('close', () => sockets.delete(tlsSocket))
        tlsSocket.write('220 mock.local ESMTP\r\n')
        attachSmtpProtocol(tlsSocket, true)
      })
    : net.createServer((socket) => {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
        attachSmtpProtocol(socket, false)
      })

  if (opts.implicitTls) {
    server.on('tlsClientError', () => {
      // Expected on negative TLS verification tests
    })
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as net.AddressInfo

  return {
    port: address.port,
    received,
    plaintextCommands,
    sawTls: () => usedTls,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function sendViaBootstrap(envOverrides: EnvMap) {
  const fullEnv: EnvMap = {
    SMTP_HOST: '127.0.0.1',
    SMTP_USERNAME: 'user',
    SMTP_PASSWORD: 'secret',
    SMTP_FROM: 'sender@example.test',
    SMTP_REPLY_TO: 'sender@example.test',
    ...envOverrides,
  }
  const emailConfig = buildEmailConfig(fullEnv)
  const { strapi, emailPlugin, logs } = makeMockStrapi(emailConfig)
  const outcome = configureSmtpTls(strapi, fullEnv)
  await emailPlugin.provider.send({
    to: 'recipient@example.test',
    subject: 'TLS test',
    text: 'hello over smtp',
  })
  return { outcome, logs }
}

function expectNoPlaintextLeak(server: MockSmtpServer) {
  for (const cmd of ['AUTH', 'MAIL', 'RCPT', 'DATA']) {
    expect(server.plaintextCommands).not.toContain(cmd)
  }
}

describe('config/plugins and bootstrap/smtp-tls', () => {
  let tmpDir: string
  let leafCaFalseSan: CertPair
  let leafSameSubjectNew: CertPair
  let noExtCert: CertPair
  let expiringSoonCert: CertPair
  let expiredSelfSigned: CertPair
  let caSignedA: ReturnType<typeof createCaSignedServerCert>
  let caSignedB: ReturnType<typeof createCaSignedServerCert>

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'certo-smtp-tls-test-'))
    leafCaFalseSan = createSelfSignedCert(tmpDir, 'ss-leaf-a', 'mail.inst.test', {
      basicConstraints: 'critical,CA:FALSE',
      san: 'DNS:mail.inst.test',
      days: 60,
      withoutAki: true,
    })
    leafSameSubjectNew = createSelfSignedCert(tmpDir, 'ss-leaf-b', 'mail.inst.test', {
      basicConstraints: 'critical,CA:FALSE',
      san: 'DNS:mail.inst.test',
      days: 60,
      withoutAki: true,
    })
    noExtCert = createSelfSignedCert(tmpDir, 'ss-noext', 'mail.inst.test', {
      noExtensions: true,
      days: 60,
    })
    expiringSoonCert = createSelfSignedCert(tmpDir, 'ss-soon', 'mail.soon.test', {
      basicConstraints: 'critical,CA:FALSE',
      san: 'DNS:mail.soon.test',
      days: 10,
    })
    expiredSelfSigned = createSelfSignedCert(tmpDir, 'ss-expired', 'expired.internal.test', {
      basicConstraints: 'critical,CA:FALSE',
      san: 'DNS:expired.internal.test',
      startDate: '20200101000000Z',
      endDate: '20200102000000Z',
    })
    caSignedA = createCaSignedServerCert(tmpDir, 'ca-a', 'mail.alpha.test', 'DNS:mail.alpha.test')
    caSignedB = createCaSignedServerCert(tmpDir, 'ca-b', 'mail.beta.test', 'DNS:mail.beta.test')
  })

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('config/plugins.ts (pure, filesystem-free, B1 + R1)', () => {
    it('leaves providerOptions unchanged (no tls property) when TLS vars are unset or blank', () => {
      const unset = buildEmailConfig({})
      expect(unset.providerOptions).not.toHaveProperty('tls')
      expect(unset.providerOptions.secure).toBe(false)
      expect(unset.providerOptions.requireTLS).toBe(false)
      expect(unset.providerOptions.ignoreTLS).toBe(false)

      const blank = buildEmailConfig({ SMTP_TLS_CA_FILE: '   ', SMTP_TLS_SERVERNAME: '' })
      expect(blank.providerOptions).not.toHaveProperty('tls')
      expect(blank.providerOptions.requireTLS).toBe(false)

      const explicitSecure = buildEmailConfig({ SMTP_SECURE: 'true' })
      expect(explicitSecure.providerOptions).not.toHaveProperty('tls')
      expect(explicitSecure.providerOptions.secure).toBe(true)
      expect(explicitSecure.providerOptions.requireTLS).toBe(false)
    })

    it('never reads SMTP_TLS_CA_FILE or throws during config load (B1), sets fail-closed ca:[], and preserves exact tls shape', () => {
      const missing = path.join(tmpDir, 'does-not-exist-during-build.pem')
      const config = buildEmailConfig({
        SMTP_HOST: 'smtp.internal.example',
        SMTP_PORT: '25',
        SMTP_TLS_CA_FILE: missing,
      })
      expect(config.providerOptions.port).toBe(25)
      expect(config.providerOptions.requireTLS).toBe(true)
      expect(config.providerOptions.ignoreTLS).toBe(false)
      // Exact object equality kills mutations adding rejectUnauthorized, minVersion, ciphers, or defaulting servername to SMTP_HOST.
      expect(config.providerOptions.tls).toEqual({ ca: [] })
    })

    it('forces requireTLS=true when either TLS var is set and SMTP_SECURE is not literal "true" (R1)', () => {
      for (const override of [{}, { SMTP_REQUIRE_TLS: 'false' }, { SMTP_REQUIRE_TLS: 'FALSE' }, { SMTP_REQUIRE_TLS: '1' }]) {
        expect(buildEmailConfig({ SMTP_TLS_CA_FILE: leafCaFalseSan.certPath, ...override }).providerOptions.requireTLS).toBe(true)
        expect(buildEmailConfig({ SMTP_TLS_SERVERNAME: 'mail.inst.test', ...override }).providerOptions.requireTLS).toBe(true)
      }

      const withServernameOnly = buildEmailConfig({ SMTP_TLS_SERVERNAME: '  mail.example.org  ' })
      expect(withServernameOnly.providerOptions.tls).toEqual({ servername: 'mail.example.org' })

      const withBoth = buildEmailConfig({
        SMTP_TLS_CA_FILE: `  ${leafCaFalseSan.certPath}  `,
        SMTP_TLS_SERVERNAME: '  mail.inst.test  ',
      })
      expect(withBoth.providerOptions.tls).toEqual({ ca: [], servername: 'mail.inst.test' })

      const implicit = buildEmailConfig({
        SMTP_SECURE: 'true',
        SMTP_TLS_CA_FILE: leafCaFalseSan.certPath,
        SMTP_TLS_SERVERNAME: 'mail.inst.test',
      })
      expect(implicit.providerOptions.secure).toBe(true)
      expect(implicit.providerOptions.requireTLS).toBe(false)
      expect(implicit.providerOptions.tls).toEqual({ ca: [], servername: 'mail.inst.test' })
    })

    it('pre-bootstrap ca:[] fails closed even against a CA trusted via NODE_EXTRA_CA_CERTS', async () => {
      const server = await startMockSmtpServer({ starttls: true, cert: caSignedA.cert, key: caSignedA.key })
      const script = `
        const nodemailer = require('nodemailer');
        nodemailer.createTransport({
          host: '127.0.0.1',
          port: ${server.port},
          secure: false,
          requireTLS: true,
          auth: { user: 'u', pass: 'p' },
          tls: { ca: [], servername: 'mail.alpha.test' }
        }).sendMail({ from: 'a@example.test', to: 'b@example.test', subject: 's', text: 't' })
          .then(() => { console.log('UNSAFE_OK'); process.exit(1); })
          .catch((err) => { console.log('ERR:' + err.message); process.exit(0); });
      `
      try {
        const res = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
          const child = spawn(process.execPath, ['-e', script], {
            cwd: path.resolve(__dirname, '../..'),
            env: { ...process.env, NODE_EXTRA_CA_CERTS: caSignedA.caCertPath },
          })
          let stdout = ''
          child.stdout.on('data', (d) => { stdout += d.toString() })
          child.on('close', (code) => resolve({ code, stdout }))
        })
        expect(res.code).toBe(0)
        expect(res.stdout).toMatch(/unable to verify/i)
        expect(server.received).toHaveLength(0)
      } finally {
        await server.close()
      }
    })
  })

  describe('bootstrap/smtp-tls.ts validation, warnings, and fail-closed behavior', () => {
    it('extracts valid PEM certificates with comments and CRLF, strips private keys, and separates blocks with newline', () => {
      const bundlePath = path.join(tmpDir, 'bundle.pem')
      const crlfCertA = leafCaFalseSan.cert.toString('utf8').replace(/\n/g, '\r\n')
      const keyNoise = fs.readFileSync(leafCaFalseSan.keyPath, 'utf8')
      fs.writeFileSync(
        bundlePath,
        `# Institutional root\r\n${crlfCertA}\r\n# Second cert\n${leafSameSubjectNew.cert.toString('utf8')}\n${keyNoise}`,
      )

      const loaded = loadAndValidateSmtpTlsCa(bundlePath)
      expect(loaded.certificates).toHaveLength(2)
      expect(loaded.ca).not.toContain('PRIVATE KEY')
      // Explicit newline check kills `blocks.join('')` mutation.
      expect(loaded.ca).toContain('-----END CERTIFICATE-----\n-----BEGIN CERTIFICATE-----')
    })

    it('rejects missing, directory, empty, plain-text, key-only, DER, truncated, and corrupted first/second blocks without leaking contents', () => {
      const missing = path.join(tmpDir, 'missing.pem')
      expect(() => loadAndValidateSmtpTlsCa(missing)).toThrow(/SMTP_TLS_CA_FILE cannot be read/)
      expect(() => loadAndValidateSmtpTlsCa(missing)).toThrow(/ENOENT/)
      expect(() => loadAndValidateSmtpTlsCa(tmpDir)).toThrow(/SMTP_TLS_CA_FILE must point to a regular file/)

      const emptyPath = path.join(tmpDir, 'empty.pem')
      const textPath = path.join(tmpDir, 'text.pem')
      const derPath = path.join(tmpDir, 'cert.der')
      const truncatedPath = path.join(tmpDir, 'truncated.pem')
      const corruptedFirstPath = path.join(tmpDir, 'corrupted-1.pem')
      const corruptedSecondPath = path.join(tmpDir, 'corrupted-2.pem')
      fs.writeFileSync(emptyPath, '')
      fs.writeFileSync(textPath, 'NOT-A-CERT-SECRET-MARKER')
      execFileSync('openssl', ['x509', '-in', leafCaFalseSan.certPath, '-outform', 'DER', '-out', derPath], { stdio: 'ignore' })
      fs.writeFileSync(truncatedPath, `${leafCaFalseSan.cert.toString('utf8')}\n-----BEGIN CERTIFICATE-----\nMIIB`)
      fs.writeFileSync(corruptedFirstPath, '-----BEGIN CERTIFICATE-----\nNOTVALIDBASE64DATA\n-----END CERTIFICATE-----\n')
      fs.writeFileSync(
        corruptedSecondPath,
        `${leafCaFalseSan.cert.toString('utf8')}\n-----BEGIN CERTIFICATE-----\nNOTVALIDSECOND\n-----END CERTIFICATE-----\n`,
      )

      for (const badPath of [emptyPath, textPath, leafCaFalseSan.keyPath, derPath]) {
        expect(() => loadAndValidateSmtpTlsCa(badPath)).toThrow(/SMTP_TLS_CA_FILE contains no PEM certificate/)
      }
      expect(() => loadAndValidateSmtpTlsCa(textPath)).not.toThrow(/SECRET-MARKER/)
      expect(() => loadAndValidateSmtpTlsCa(truncatedPath)).toThrow(/truncated PEM certificate block/)
      expect(() => loadAndValidateSmtpTlsCa(corruptedFirstPath)).toThrow(/invalid X\.509 certificate \(block 1\)/)
      // Kills mutation validating only block 1 (`i < 1`).
      expect(() => loadAndValidateSmtpTlsCa(corruptedSecondPath)).toThrow(/invalid X\.509 certificate \(block 2\)/)
    })

    it('logs error for expired cert, warn for cert expiring within 30 days, and nothing for cert valid > 30 days (B2)', () => {
      const logsOk = { warn: [] as string[], error: [] as string[] }
      loadAndValidateSmtpTlsCa(leafCaFalseSan.certPath, {
        warn: (m) => logsOk.warn.push(m),
        error: (m) => logsOk.error.push(m),
      })
      expect(logsOk.warn).toHaveLength(0)
      expect(logsOk.error).toHaveLength(0)

      const logsSoon = { warn: [] as string[], error: [] as string[] }
      loadAndValidateSmtpTlsCa(expiringSoonCert.certPath, {
        warn: (m) => logsSoon.warn.push(m),
        error: (m) => logsSoon.error.push(m),
      })
      expect(logsSoon.error).toHaveLength(0)
      expect(logsSoon.warn.join('\n')).toMatch(/SMTP_TLS_CA_FILE.*expires in \d+ day/i)

      const logsExpired = { warn: [] as string[], error: [] as string[] }
      loadAndValidateSmtpTlsCa(expiredSelfSigned.certPath, {
        warn: (m) => logsExpired.warn.push(m),
        error: (m) => logsExpired.error.push(m),
      })
      expect(logsExpired.error.join('\n')).toMatch(/SMTP_TLS_CA_FILE.*EXPIRED/i)
    })

    it('configureSmtpTls disables email fail-closed without throwing when SMTP_TLS_CA_FILE is invalid (B1)', async () => {
      const missing = path.join(tmpDir, 'runtime-missing.pem')
      const emailConfig = buildEmailConfig({ SMTP_TLS_CA_FILE: missing })
      const { strapi, emailPlugin, logs } = makeMockStrapi(emailConfig)

      const result = configureSmtpTls(strapi, { SMTP_TLS_CA_FILE: missing })
      expect(result.status).toBe('disabled')
      expect(logs.error.join('\n')).toContain('SMTP_TLS_CA_FILE')
      expect(logs.error.join('\n')).toContain(missing)
      expect(logs.error.join('\n')).toMatch(/DISABLED \(fail-closed/i)
      await expect(emailPlugin.provider.send({ to: 'a@example.test' })).rejects.toThrow(/fail-closed/i)
    })

    it('configureSmtpTls passes exact tls object shape to nodemailerProvider.init (no minVersion/ciphers/rejectUnauthorized)', () => {
      const initSpy = jest.spyOn(nodemailerProvider, 'init')
      try {
        const emailConfig = buildEmailConfig({ SMTP_TLS_CA_FILE: leafCaFalseSan.certPath })
        const { strapi } = makeMockStrapi(emailConfig)
        initSpy.mockClear()

        const result = configureSmtpTls(strapi, { SMTP_TLS_CA_FILE: leafCaFalseSan.certPath })
        expect(result).toEqual({ status: 'configured', certificates: 1 })
        expect(initSpy).toHaveBeenCalledTimes(1)
        const [passedOpts] = initSpy.mock.calls[0] as [any, any]
        expect(Object.keys(passedOpts.tls)).toEqual(['ca'])
        expect(passedOpts.requireTLS).toBe(true)
        expect(passedOpts.ignoreTLS).toBe(false)
      } finally {
        initSpy.mockRestore()
      }
    })

    it('configureSmtpTls leaves provider untouched when SMTP_TLS_CA_FILE is unset and warns for non-nodemailer providers', () => {
      const sentinel = { send: jest.fn() }
      const { strapi, emailPlugin } = makeMockStrapi(buildEmailConfig({}), sentinel)
      expect(configureSmtpTls(strapi, {})).toEqual({ status: 'unchanged' })
      expect(emailPlugin.provider).toBe(sentinel)

      const other = makeMockStrapi({ provider: 'sendmail', providerOptions: {}, settings: {} }, sentinel)
      expect(configureSmtpTls(other.strapi, { SMTP_TLS_CA_FILE: leafCaFalseSan.certPath }).status).toBe('skipped')
      expect(other.logs.warn.join('\n')).toMatch(/ignored.*sendmail/i)
      expect(other.emailPlugin.provider).toBe(sentinel)
    })
  })

  describe('live local STARTTLS and TLS verification with nodemailer', () => {
    it('real-world leaf cert (self-signed, CA:FALSE critical, SAN, mismatched host): fails without both vars, succeeds over TLS with both', async () => {
      const server = await startMockSmtpServer({ starttls: true, cert: leafCaFalseSan.cert, key: leafCaFalseSan.key })
      try {
        await expect(sendViaBootstrap({ SMTP_PORT: String(server.port), SMTP_REQUIRE_TLS: 'true' })).rejects.toThrow(
          /self-signed certificate/i,
        )
        await expect(
          sendViaBootstrap({ SMTP_PORT: String(server.port), SMTP_TLS_CA_FILE: leafCaFalseSan.certPath }),
        ).rejects.toThrow(/Hostname\/IP does not match certificate/i)
        await expect(
          sendViaBootstrap({ SMTP_PORT: String(server.port), SMTP_TLS_SERVERNAME: 'mail.inst.test' }),
        ).rejects.toThrow(/self-signed certificate/i)

        // Note: SMTP_REQUIRE_TLS is omitted to prove R1 still forces STARTTLS.
        const { outcome } = await sendViaBootstrap({
          SMTP_PORT: String(server.port),
          SMTP_TLS_CA_FILE: leafCaFalseSan.certPath,
          SMTP_TLS_SERVERNAME: 'mail.inst.test',
        })
        expect(outcome).toEqual({ status: 'configured', certificates: 1 })
        expect(server.sawTls()).toBe(true)
        expectNoPlaintextLeak(server)
        expect(server.received).toHaveLength(1)
      } finally {
        await server.close()
      }
    })

    it('self-signed cert with no extensions (no basicConstraints, CN only) succeeds over TLS with both vars', async () => {
      const server = await startMockSmtpServer({ starttls: true, cert: noExtCert.cert, key: noExtCert.key })
      try {
        await expect(
          sendViaBootstrap({ SMTP_PORT: String(server.port), SMTP_REQUIRE_TLS: 'true' }),
        ).rejects.toThrow(/self-signed certificate/i)

        await sendViaBootstrap({
          SMTP_PORT: String(server.port),
          SMTP_TLS_CA_FILE: noExtCert.certPath,
          SMTP_TLS_SERVERNAME: 'mail.inst.test',
        })
        expect(server.sawTls()).toBe(true)
        expectNoPlaintextLeak(server)
        expect(server.received).toHaveLength(1)
      } finally {
        await server.close()
      }
    })

    it('same-Subject rotation bundle: old-first fails, new-first succeeds (documents B2.3)', async () => {
      const oldFirstPath = path.join(tmpDir, 'rotate-old-first.pem')
      const newFirstPath = path.join(tmpDir, 'rotate-new-first.pem')
      fs.writeFileSync(oldFirstPath, `${leafCaFalseSan.cert.toString('utf8')}\n${leafSameSubjectNew.cert.toString('utf8')}\n`)
      fs.writeFileSync(newFirstPath, `${leafSameSubjectNew.cert.toString('utf8')}\n${leafCaFalseSan.cert.toString('utf8')}\n`)

      const server = await startMockSmtpServer({
        starttls: true,
        cert: leafSameSubjectNew.cert,
        key: leafSameSubjectNew.key,
      })
      try {
        await expect(
          sendViaBootstrap({
            SMTP_PORT: String(server.port),
            SMTP_TLS_CA_FILE: oldFirstPath,
            SMTP_TLS_SERVERNAME: 'mail.inst.test',
          }),
        ).rejects.toThrow(/self-signed certificate/i)
        expect(server.received).toHaveLength(0)

        await sendViaBootstrap({
          SMTP_PORT: String(server.port),
          SMTP_TLS_CA_FILE: newFirstPath,
          SMTP_TLS_SERVERNAME: 'mail.inst.test',
        })
        expect(server.sawTls()).toBe(true)
        expectNoPlaintextLeak(server)
        expect(server.received).toHaveLength(1)
      } finally {
        await server.close()
      }
    })

    it('rejects a certificate different from the pinned one and a wrong SMTP_TLS_SERVERNAME', async () => {
      const server = await startMockSmtpServer({
        starttls: true,
        cert: leafSameSubjectNew.cert,
        key: leafSameSubjectNew.key,
      })
      try {
        await expect(
          sendViaBootstrap({
            SMTP_PORT: String(server.port),
            SMTP_TLS_CA_FILE: leafCaFalseSan.certPath,
            SMTP_TLS_SERVERNAME: 'mail.inst.test',
          }),
        ).rejects.toThrow(/self-signed certificate/i)

        await expect(
          sendViaBootstrap({
            SMTP_PORT: String(server.port),
            SMTP_TLS_CA_FILE: leafSameSubjectNew.certPath,
            SMTP_TLS_SERVERNAME: 'wrong.inst.test',
          }),
        ).rejects.toThrow(/Hostname\/IP does not match certificate/i)
        expect(server.received).toHaveLength(0)
      } finally {
        await server.close()
      }
    })

    it('rejects an expired pinned certificate and logs an error', async () => {
      const server = await startMockSmtpServer({
        starttls: true,
        cert: expiredSelfSigned.cert,
        key: expiredSelfSigned.key,
      })
      try {
        const emailConfig = buildEmailConfig({
          SMTP_HOST: '127.0.0.1',
          SMTP_PORT: String(server.port),
          SMTP_TLS_CA_FILE: expiredSelfSigned.certPath,
          SMTP_TLS_SERVERNAME: 'expired.internal.test',
        })
        const { strapi, emailPlugin, logs } = makeMockStrapi(emailConfig)
        configureSmtpTls(strapi, {
          SMTP_TLS_CA_FILE: expiredSelfSigned.certPath,
          SMTP_TLS_SERVERNAME: 'expired.internal.test',
        })
        expect(logs.error.join('\n')).toMatch(/EXPIRED/i)
        await expect(
          emailPlugin.provider.send({ to: 'r@example.test', subject: 's', text: 't' }),
        ).rejects.toThrow(/certificate has expired/i)
        expect(server.received).toHaveLength(0)
      } finally {
        await server.close()
      }
    })

    it('forces STARTTLS and leaks no plaintext when either TLS var is set, even if SMTP_REQUIRE_TLS is omitted or false (R1)', async () => {
      const server = await startMockSmtpServer({ starttls: false })
      try {
        for (const extra of [
          { SMTP_TLS_CA_FILE: leafCaFalseSan.certPath },
          { SMTP_TLS_SERVERNAME: 'mail.inst.test' },
          { SMTP_TLS_CA_FILE: leafCaFalseSan.certPath, SMTP_REQUIRE_TLS: 'false' },
        ]) {
          await expect(sendViaBootstrap({ SMTP_PORT: String(server.port), ...extra })).rejects.toMatchObject({ code: 'ETLS' })
        }
        expectNoPlaintextLeak(server)
        expect(server.received).toHaveLength(0)
      } finally {
        await server.close()
      }
    })

    it('allows plain SMTP without STARTTLS when both TLS vars and SMTP_REQUIRE_TLS are unset (unchanged behavior)', async () => {
      const server = await startMockSmtpServer({ starttls: false })
      try {
        await sendViaBootstrap({ SMTP_PORT: String(server.port) })
        expect(server.sawTls()).toBe(false)
        expect(server.received).toHaveLength(1)
      } finally {
        await server.close()
      }
    })

    it('replaces Node default CA trust store when SMTP_TLS_CA_FILE is set', async () => {
      const server = await startMockSmtpServer({ starttls: true, cert: caSignedA.cert, key: caSignedA.key })
      const script = `
        const nodemailer = require('nodemailer');
        const fs = require('node:fs');
        const opts = {
          host: '127.0.0.1',
          port: ${server.port},
          secure: false,
          requireTLS: true,
          auth: { user: 'u', pass: 'p' },
          tls: { servername: 'mail.alpha.test' }
        };
        if (process.env.PINNED_CA) {
          opts.tls.ca = fs.readFileSync(process.env.PINNED_CA, 'utf8');
        }
        nodemailer.createTransport(opts).sendMail({
          from: 'a@example.test', to: 'b@example.test', subject: 's', text: 't'
        }).then(() => console.log('OK')).catch(err => {
          console.log('ERR:' + (err.code || '') + ':' + err.message);
          process.exit(1);
        });
      `
      const runChild = (extraEnv: NodeJS.ProcessEnv) =>
        new Promise<{ code: number | null; stdout: string }>((resolve) => {
          const child = spawn(process.execPath, ['-e', script], {
            cwd: path.resolve(__dirname, '../..'),
            env: { ...process.env, ...extraEnv },
          })
          let stdout = ''
          child.stdout.on('data', (d) => { stdout += d.toString() })
          child.on('close', (code) => resolve({ code, stdout }))
        })

      try {
        const ok = await runChild({ NODE_EXTRA_CA_CERTS: caSignedA.caCertPath })
        expect(ok.code).toBe(0)
        expect(ok.stdout.trim()).toBe('OK')

        const fail = await runChild({
          NODE_EXTRA_CA_CERTS: caSignedA.caCertPath,
          PINNED_CA: caSignedB.caCertPath,
        })
        expect(fail.code).not.toBe(0)
        expect(fail.stdout).toMatch(/unable to get local issuer certificate|unable to verify/i)
      } finally {
        await server.close()
      }
    })

    it('works with implicit TLS (SMTP_SECURE=true) and preserves servername', async () => {
      const server = await startMockSmtpServer({
        implicitTls: true,
        cert: leafCaFalseSan.cert,
        key: leafCaFalseSan.key,
      })
      try {
        await sendViaBootstrap({
          SMTP_PORT: String(server.port),
          SMTP_SECURE: 'true',
          SMTP_TLS_CA_FILE: leafCaFalseSan.certPath,
          SMTP_TLS_SERVERNAME: 'mail.inst.test',
        })
        expect(server.sawTls()).toBe(true)
        expect(server.received).toHaveLength(1)
      } finally {
        await server.close()
      }
    })
  })
})
