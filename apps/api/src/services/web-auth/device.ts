/** The device label of a session (spec 1.6: "Signed-in devices"), kept apart so services/auth.ts can use it without a cycle */

/**
 * "Chrome on Android" from a User-Agent, or null when it says nothing useful.
 * Order matters: Edge, Opera and Samsung Internet also claim to be Chrome, and
 * Chrome claims to be Safari.
 */
export function deviceLabel(userAgent: string | null): string | null {
  if (!userAgent) return null
  const ua = userAgent
  const browser = /EdgA?\/|EdgiOS\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /SamsungBrowser\//.test(ua)
        ? 'Samsung Internet'
        : /FxiOS\/|Firefox\//.test(ua)
          ? 'Firefox'
          : /CriOS\/|Chrome\//.test(ua)
            ? 'Chrome'
            : /Safari\//.test(ua) && /Version\//.test(ua)
              ? 'Safari'
              : null
  const os = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Mac OS X|Macintosh/.test(ua)
            ? 'Mac'
            : /CrOS/.test(ua)
              ? 'Chromebook'
              : /Linux/.test(ua)
                ? 'Linux'
                : null
  if (browser && os) return `${browser} on ${os}`
  return browser ?? (os ? `A browser on ${os}` : null)
}
