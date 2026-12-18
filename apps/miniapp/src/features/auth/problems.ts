/**
 * Turning an API refusal into what a form shows (docs/WEB-APP-SPEC.md 5.1:
 * "errors under the field they belong to"). Field messages from INVALID_INPUT
 * go under their own field; anything the form has no field for, and every
 * other refusal (RATE_LIMITED, NOT_READY, LOGIN_FAILED, CODE_INVALID ...), is
 * shown once, above the button, in the server's own sentence.
 */
import type { ApiErrorCode } from '@raffwin/shared'
import { ApiError } from '@/api/errors'

export interface Problem {
  /** The API's code, or null for something that was not an API answer at all */
  code: ApiErrorCode | null
  /** Messages for the fields this form shows, keyed by the API's field name */
  fields: Record<string, string>
  /** The sentence for the whole form, or null when everything went under a field */
  message: string | null
}

export const NO_PROBLEM: Problem = { code: null, fields: {}, message: null }

/**
 * Sorts an error into field messages and one form message. `formFields` are
 * the API field names this form has an input for (e.g. identifier, password);
 * a field message for anything else joins the form message, so nothing the
 * server said is ever dropped.
 */
export function readProblem(error: unknown, formFields: readonly string[] = []): Problem {
  if (!(error instanceof ApiError)) {
    // Not an API answer: a bug in this screen. Say so plainly and leave a trace for whoever looks next.
    console.error('[auth] unexpected failure', error)
    return { code: null, fields: {}, message: 'Something went wrong on this screen. Reload the page and try again.' }
  }
  const fields: Record<string, string> = {}
  const leftover: string[] = []
  for (const [name, text] of Object.entries(error.fields ?? {})) {
    if (formFields.includes(name)) fields[name] = text
    else leftover.push(text)
  }
  const placed = Object.keys(fields).length > 0
  let message: string | null = leftover.length > 0 ? leftover.join(' ') : null
  // INVALID_INPUT whose every part went under a field needs no extra sentence; any other refusal always says itself
  if (!message && !(error.code === 'INVALID_INPUT' && placed)) message = error.message
  return { code: error.code, fields, message }
}
