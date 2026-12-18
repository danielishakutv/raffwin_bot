/**
 * pino options for the API process. The redact list (spec 8.1.16) keeps
 * every credential the web app handles out of the logs: the refresh cookie
 * (request Cookie and response Set-Cookie), passwords, one-time codes,
 * recovery codes, TOTP codes, claim tokens, Telegram signed data and the
 * Paystack signature header. A provider key never reaches a log line because
 * ProviderError messages are written without one (lib/channels.ts).
 */
import type { LoggerOptions } from 'pino'
import type { Config } from '../config'

export const REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-paystack-signature"]',
  'res.headers["set-cookie"]',
  'req.body.initData',
  'req.body.refreshToken',
  'req.body.contactProof',
  'req.body.password',
  'req.body.currentPassword',
  'req.body.newPassword',
  'req.body.masterPassword',
  'req.body.code',
  'req.body.totp',
  'req.body.recoveryCode',
  'req.body.token',
  'req.body.secrets',
  'req.query.token',
  // Spec 8.1.16: the same names one level down in any logged object (a body, a provider call, an error's details)
  '*.password',
  '*.newPassword',
  '*.master',
  '*.code',
  '*.token',
  '*.apiKey',
  '*.api_key',
  '*.secretKey',
]

export function loggerOptions(config: Pick<Config, 'LOG_LEVEL' | 'NODE_ENV'>): LoggerOptions {
  return {
    level: config.LOG_LEVEL,
    base: { service: 'raffwin-api', env: config.NODE_ENV },
    redact: { paths: [...REDACT_PATHS], censor: '[redacted]' },
    ...(config.NODE_ENV === 'development' ? { transport: { target: 'pino-pretty' } } : {}),
  }
}
