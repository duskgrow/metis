export type UpstreamUrlValidationResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: string }

const BLOCKED_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.com',
])

function isIpv4In127Range(value: string): boolean {
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value)
  if (!match) return false
  return Number(match[1]) <= 255 && Number(match[2]) <= 255 && Number(match[3]) <= 255
}

/**
 * Return true when `host` resolves strictly to a local loopback interface
 * (`localhost`, `127.0.0.0/8`, `::1`, or IPv4-mapped `::ffff:127.x.y.z`).
 */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (normalized === 'localhost' || normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') {
    return true
  }
  if (isIpv4In127Range(normalized)) return true
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice('::ffff:'.length)
    return isIpv4In127Range(mapped) || /^7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(mapped)
  }
  return false
}

function isBlockedMetadataIp(hostname: string): boolean {
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true
  if (/^::ffff:169\.254\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true
  if (/^::ffff:a9fe:[0-9a-f]{1,4}$/.test(hostname)) return true
  if (/^fd00:0*ec2:(?:0*:)*0*254$/.test(hostname)) return true
  if (/^fe[89ab][0-9a-f]:/.test(hostname)) return true
  return false
}

/**
 * Validate a node's advertised `upstreamUrl` before registering it for Hub proxying.
 * Rejects malformed URLs, non-http/https schemes, and cloud metadata / link-local targets.
 */
export function validateUpstreamUrl(rawUrl: string): UpstreamUrlValidationResult {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return { ok: false, reason: 'empty-url' }
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return { ok: false, reason: 'invalid-url' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'unsupported-scheme' }
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/g, '')
  if (!hostname) {
    return { ok: false, reason: 'missing-host' }
  }
  if (BLOCKED_METADATA_HOSTS.has(hostname) || hostname.endsWith('.metadata.google.internal')) {
    return { ok: false, reason: 'blocked-metadata-host' }
  }
  if (isBlockedMetadataIp(hostname)) {
    return { ok: false, reason: 'blocked-metadata-ip' }
  }
  return { ok: true, url: parsed.href.replace(/\/+$/, '') }
}

/**
 * Fail closed when Hub binds to a non-loopback address without an explicit node secret
 * (unless auth is explicitly disabled for local development).
 */
export function assertHubStartupSecurity(options: {
  readonly host?: string
  readonly nodeSecret?: string
  readonly disableAuth?: boolean
}): void {
  const bindHost = options.host ?? '127.0.0.1'
  if (!isLoopbackHost(bindHost) && !options.disableAuth && !options.nodeSecret?.trim()) {
    throw new Error(
      `metis-hub: refusing to start on non-loopback host "${bindHost}" without a node secret; pass --node-secret or set METIS_HUB_TOKEN`,
    )
  }
}
