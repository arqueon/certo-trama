import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const nodemailerProvider = require('@strapi/provider-email-nodemailer');

const PEM_CERT_BEGIN = '-----BEGIN CERTIFICATE-----';
const PEM_CERT_BLOCK = /-----BEGIN CERTIFICATE-----[\r\n]+[\s\S]*?-----END CERTIFICATE-----/g;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export interface StrapiEnv {
  (key: string, defaultValue?: unknown): unknown;
  bool: (key: string, defaultValue?: boolean) => boolean;
}

export interface SmtpTlsLogger {
  warn?: (message: string) => void;
  error?: (message: string) => void;
}

export interface LoadedSmtpTlsCa {
  ca: string;
  certificates: X509Certificate[];
}

export type ConfigureSmtpTlsResult =
  | { status: 'unchanged' }
  | { status: 'skipped'; reason: string }
  | { status: 'configured'; certificates: number }
  | { status: 'disabled'; error: string };

function readTrimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readEnvString(env: StrapiEnv, key: string): string {
  return readTrimmed(env(key, ''));
}

/**
 * Pure, filesystem-free SMTP TLS config built during config/plugins.ts load.
 * Never reads SMTP_TLS_CA_FILE from disk so `strapi build`, `console`, type
 * generation, and migrations cannot fail when the runtime file is absent.
 *
 * When SMTP_TLS_CA_FILE is set, `tls.ca` is initialized to `[]` (fail-closed:
 * rejects all certificates, including system roots and NODE_EXTRA_CA_CERTS)
 * until bootstrap() loads and validates the PEM or disables email delivery.
 */
export function buildBaseSmtpTlsConfig(env: StrapiEnv): {
  requireTLS: boolean;
  tls?: { ca?: string[]; servername?: string };
} {
  const caFile = readEnvString(env, 'SMTP_TLS_CA_FILE');
  const servername = readEnvString(env, 'SMTP_TLS_SERVERNAME');
  const secure = env.bool('SMTP_SECURE', false);
  const hasTlsPin = Boolean(caFile || servername);
  const requireTLS = env.bool('SMTP_REQUIRE_TLS', false) || (!secure && hasTlsPin);

  if (!hasTlsPin) {
    return { requireTLS };
  }

  const tls: { ca?: string[]; servername?: string } = {};
  if (caFile) {
    tls.ca = [];
  }
  if (servername) {
    tls.servername = servername;
  }

  return { requireTLS, tls };
}

/**
 * Reads and validates all PEM X.509 certificate blocks from `caFile`.
 * Throws a clear error naming SMTP_TLS_CA_FILE and the path (never file
 * contents). Logs non-fatal warnings/errors for certificates expiring within
 * 30 days or already expired.
 */
export function loadAndValidateSmtpTlsCa(
  caFile: string,
  logger?: SmtpTlsLogger,
  nowMs: number = Date.now(),
): LoadedSmtpTlsCa {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(caFile);
  } catch (err: any) {
    const code = err?.code ? ` (${err.code})` : '';
    throw new Error(`SMTP_TLS_CA_FILE cannot be read: "${caFile}"${code}`);
  }
  if (!stat.isFile()) {
    throw new Error(`SMTP_TLS_CA_FILE must point to a regular file: "${caFile}"`);
  }

  let content: string;
  try {
    content = fs.readFileSync(caFile, 'utf8');
  } catch (err: any) {
    const code = err?.code ? ` (${err.code})` : '';
    throw new Error(`SMTP_TLS_CA_FILE cannot be read: "${caFile}"${code}`);
  }

  const beginCount = content.split(PEM_CERT_BEGIN).length - 1;
  const blocks = content.match(PEM_CERT_BLOCK) ?? [];
  if (beginCount === 0 || blocks.length === 0) {
    throw new Error(`SMTP_TLS_CA_FILE contains no PEM certificate: "${caFile}"`);
  }
  if (blocks.length !== beginCount) {
    throw new Error(`SMTP_TLS_CA_FILE contains a truncated PEM certificate block: "${caFile}"`);
  }

  const certificates: X509Certificate[] = [];
  for (let i = 0; i < blocks.length; i++) {
    let cert: X509Certificate;
    try {
      cert = new X509Certificate(blocks[i]);
    } catch {
      throw new Error(`SMTP_TLS_CA_FILE contains an invalid X.509 certificate (block ${i + 1}): "${caFile}"`);
    }
    certificates.push(cert);

    const validToMs = Date.parse(cert.validTo);
    const subjectLabel = cert.subject ? cert.subject.replace(/\s+/g, ' ') : 'unknown';
    if (Number.isFinite(validToMs)) {
      if (validToMs <= nowMs) {
        logger?.error?.(
          `[smtp-tls] SMTP_TLS_CA_FILE "${caFile}" certificate ${i + 1} (${subjectLabel}) is EXPIRED (validTo: ${cert.validTo}). Rotate the certificate and restart the backend.`,
        );
      } else if (validToMs - nowMs < THIRTY_DAYS_MS) {
        const daysLeft = Math.max(0, Math.ceil((validToMs - nowMs) / (24 * 60 * 60 * 1000)));
        logger?.warn?.(
          `[smtp-tls] SMTP_TLS_CA_FILE "${caFile}" certificate ${i + 1} (${subjectLabel}) expires in ${daysLeft} day(s) (validTo: ${cert.validTo}). Rotate it before expiration and restart the backend.`,
        );
      }
    }
  }

  return {
    ca: blocks.join('\n'),
    certificates,
  };
}

export function createDisabledEmailProvider(reason: string) {
  return {
    async send() {
      throw new Error(`${reason}. Email delivery is disabled (fail-closed).`);
    },
  };
}

/**
 * Runtime hook called from src/index.ts bootstrap().
 * Loads and validates SMTP_TLS_CA_FILE after Strapi's email plugin has booted:
 * - If valid, re-initializes the nodemailer provider with the pinned PEM and
 *   optional SMTP_TLS_SERVERNAME, forcing requireTLS whenever SMTP_SECURE is false.
 * - If missing or invalid, logs a loud error naming the variable and path and
 *   replaces the email provider with a fail-closed stub so issuance,
 *   verification, and revocation continue running while no email leaves in
 *   plaintext or using default system CAs.
 */
export function configureSmtpTls(
  strapi: any,
  envSource: Record<string, string | undefined> = process.env,
  nowMs: number = Date.now(),
): ConfigureSmtpTlsResult {
  const caFile = readTrimmed(envSource.SMTP_TLS_CA_FILE);
  if (!caFile) {
    return { status: 'unchanged' };
  }

  const servername = readTrimmed(envSource.SMTP_TLS_SERVERNAME);
  const emailConfig = strapi.config.get('plugin::email') ?? {};
  const providerName = String(emailConfig.provider ?? '').toLowerCase();
  const emailPlugin = strapi.plugin('email');

  if (providerName !== 'nodemailer') {
    strapi.log?.warn?.(
      `[smtp-tls] SMTP_TLS_CA_FILE ("${caFile}") is ignored because email provider is "${providerName || 'unknown'}", not "nodemailer".`,
    );
    return { status: 'skipped', reason: `Unsupported email provider: ${providerName}` };
  }

  try {
    const { ca, certificates } = loadAndValidateSmtpTlsCa(caFile, strapi.log, nowMs);
    const baseOptions = emailConfig.providerOptions ?? {};
    const secure = Boolean(baseOptions.secure);
    const tls: { ca: string; servername?: string } = { ca };
    if (servername) {
      tls.servername = servername;
    }

    emailPlugin.provider = nodemailerProvider.init(
      {
        ...baseOptions,
        requireTLS: Boolean(baseOptions.requireTLS) || !secure,
        ignoreTLS: false,
        tls,
      },
      emailConfig.settings ?? {},
    );

    return { status: 'configured', certificates: certificates.length };
  } catch (err: any) {
    const reason = err instanceof Error ? err.message : String(err);
    strapi.log?.error?.(
      `[smtp-tls] ERROR: ${reason}. Email delivery is DISABLED (fail-closed: no plaintext, no default CAs) until SMTP_TLS_CA_FILE is fixed and the backend is restarted. Credential issuance, verification, and revocation remain available.`,
    );
    emailPlugin.provider = createDisabledEmailProvider(reason);
    return { status: 'disabled', error: reason };
  }
}
