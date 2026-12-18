/* ----------------------------------------------------------------------------
 * The player password rule (spec 1.4), shared by the forms and the API:
 * 8 to 200 characters, not the sign-in name itself, and not one of the
 * passwords every guessing list starts with.
 *
 * No zod here: the sign-up screen imports this without pulling zod into the
 * first paint. The API applies it through the schemas in web-auth.ts.
 * -------------------------------------------------------------------------- */
import { normalizeNigerianPhone } from './phone'

export const PASSWORD_MIN = 8
export const PASSWORD_MAX = 200

/**
 * The most common passwords that are long enough to pass the length rule
 * (shorter ones are refused for their length already). Lower-case: the check
 * ignores case, so "Password1" is refused with "password1".
 */
const COMMON = [
  // Digits and keyboard walks
  '12345678', '123456789', '1234567890', '12345678910', '123456789a', '1234567890a', '12345678a', 'a12345678', 'a123456789', '123456789q',
  '11111111', '111111111', '1111111111', '00000000', '000000000', '0000000000', '22222222', '33333333', '44444444', '55555555',
  '66666666', '77777777', '88888888', '99999999', '12121212', '11223344', '1122334455', '112233445566', '12341234', '1234512345',
  '123123123', '123321123', '123454321', '12344321', '123456123', '123456654321', '147258369', '135792468', '0123456789', '01234567',
  '87654321', '987654321', '9876543210', '0987654321', '12345679', '1234abcd', 'abcd1234', 'abc12345', 'abcdefgh', 'abcdefg1',
  'a1b2c3d4', '1a2b3c4d', 'qwertyui', 'qwertyuiop', 'qwerty12', 'qwerty123', 'qwerty1234', 'qwerty12345', '1q2w3e4r', '1q2w3e4r5t',
  '1q2w3e4r5t6y', 'q1w2e3r4', 'q1w2e3r4t5', '1qaz2wsx', '1qaz2wsx3edc', 'zaq12wsx', 'qazwsxedc', 'qazwsx123', 'asdfghjk', 'asdfghjkl',
  'asdfasdf', 'asdf1234', '1234qwer', 'qwer1234', 'zxcvbnm1', 'zxcvbnm123', 'zxcvbnm,',
  // "password" in its usual disguises
  'password', 'password1', 'password2', 'password12', 'password123', 'password1234', 'password12345', 'password!', 'password1!', 'passwordpassword',
  'passw0rd', 'p@ssw0rd', 'p@ssword', 'p@ssword1', 'pa$$word', 'pass1234', 'pass12345', 'mypassword', 'mypass123', 'newpassword',
  'changeme', 'changeme1', 'default1', 'secret123', 'letmein1', 'letmein123', 'welcome1', 'welcome12', 'welcome123', 'welcome1234',
  'admin123', 'admin1234', 'administrator', 'testtest', 'test1234', 'testing123', 'guest1234', 'user1234', 'root1234', 'login123',
  'master123', 'internet', 'computer', 'computer1', 'whatever', 'trustno1', 'iloveyou', 'iloveyou1', 'iloveyou2', 'iloveyou12',
  'iloveyou123', 'iloveu123', 'loveyou1', 'lovelove', 'mylove123', 'lovely123', 'sweetheart', 'sunshine', 'sunshine1', 'princess',
  'princess1', 'butterfly', 'chocolate', 'chocolate1', 'strawberry', 'pineapple', 'blackberry', 'cocacola', 'midnight', 'superstar',
  // Names, teams and things people love
  'football', 'football1', 'baseball', 'baseball1', 'basketball', 'liverpool', 'liverpool1', 'chelsea123', 'arsenal123', 'arsenal1',
  'manchester', 'manutd123', 'barcelona', 'realmadrid', 'juventus', 'mercedes', 'maverick', 'corvette', 'hardcore', 'starwars',
  'starwars1', 'superman', 'superman1', 'batman123', 'spiderman', 'ironman123', 'pokemon123', 'naruto123', 'dragonball', 'dragon123',
  'monkey123', 'shadow123', 'killer123', 'michelle', 'jennifer', 'jessica1', 'michael1', 'anthony1', 'william1', 'charlie1',
  'victoria', 'elizabeth', 'benjamin', 'samantha', 'alexander', 'jonathan', 'nicholas', 'danielle', 'patricia', 'emmanuel',
  'emmanuel1', 'blessing', 'blessing1', 'blessed1', 'favour123', 'grace123', 'mercy123', 'jesus123', 'jesuschrist', 'jesusislord',
  'godisgood', 'godisgreat', 'godisable', 'thankgod', 'hallelujah',
  // Phones, apps and this country
  'samsung1', 'samsung123', 'iphone123', 'android1', 'android123', 'google123', 'facebook', 'facebook1', 'instagram', 'whatsapp',
  'whatsapp1', 'telegram', 'telegram1', 'nigeria1', 'nigeria123', 'naija123', 'naija4life', 'lagos123', 'abuja123', 'money123',
  'moneyman', 'million1', 'billionaire', 'success1', 'success123', 'winner123', 'lucky123', 'lucky777', 'jackpot1', 'jackpot123',
  // The obvious ones for this app
  'raffle123', 'raffles123', 'rafflewin', 'rafflewin1', 'rafflewin123', 'raffwin123', 'raffwin1',
] as const

export const COMMON_PASSWORDS: ReadonlySet<string> = new Set<string>(COMMON)

/** Every way a person might type their own sign-in name as a password */
function identifierForms(identifier: string): string[] {
  const raw = identifier.trim().toLowerCase()
  if (!raw) return []
  const forms = new Set<string>([raw, raw.replace(/\s+/g, '')])
  const phone = normalizeNigerianPhone(raw)
  if (phone) {
    const national = phone.slice(4)
    for (const f of [phone, phone.slice(1), `0${national}`, national]) forms.add(f)
  } else if (raw.includes('@')) {
    // The part before the @ on its own is as guessable as the whole address
    forms.add(raw.slice(0, raw.indexOf('@')))
  }
  return [...forms]
}

/**
 * The message to show under the password field, or null when the password is
 * acceptable. `identifier` is the phone or email the account signs in with.
 */
export function validatePassword(password: string, identifier?: string | null): string | null {
  const p = password.trim()
  if (p.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters`
  if (p.length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters`
  const lower = p.toLowerCase()
  if (COMMON_PASSWORDS.has(lower)) return 'That password is too easy to guess. Choose another one'
  if (identifier && identifierForms(identifier).includes(lower.replace(/\s+/g, ''))) {
    return 'Your password cannot be your phone number or email'
  }
  return null
}
