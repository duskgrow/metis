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
