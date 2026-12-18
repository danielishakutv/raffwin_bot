/**
 * The "phone or email" field on the server: the shared parser (one rule for
 * the app and the API), turned into an INVALID_INPUT that names the field.
 */
import { parseIdentifier, validateIdentifier, type Identifier } from '@raffwin/shared'
import { HttpError } from './http-error'

export type { Identifier }

/** The identifier, normalised (E.164 phone, lower-case email); INVALID_INPUT on `field` otherwise */
export function requireIdentifier(raw: string, field = 'identifier'): Identifier {
  const parsed = parseIdentifier(raw)
  if (parsed) return parsed
  const message = validateIdentifier(raw) ?? 'Enter your phone number or email'
  throw new HttpError('INVALID_INPUT', message, { [field]: message })
}

/** The users / admin_users column an identifier is looked up in */
export function identifierColumn(id: Identifier): 'phone' | 'email' {
  return id.kind
}
