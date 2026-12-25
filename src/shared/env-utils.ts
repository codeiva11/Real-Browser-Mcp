/**
 * Environment utility functions — shared across the entire project.
 * Kept in shared/ to avoid circular dependencies.
 */

/**
 * Determine headless mode from environment variables.
 * Priority: HEADLESS env var > CI environment detection > Linux no-display detection
 */
export function getHeadlessFromEnv(): boolean {
  const envHeadless = process.env.HEADLESS;

  if (envHeadless !== undefined && envHeadless !== null && envHeadless !== '') {
    const value = envHeadless.toLowerCase().trim();
    return value === 'true' || value === '1' || value === 'yes';
  }

  if (process.env.CI || process.env.GITHUB_ACTIONS || process.env.TRAVIS || process.env.CIRCLECI) {
    return true;
  }

  if (process.platform === 'linux') {
    const hasDisplay = process.env.DISPLAY || process.env.WAYLAND_DISPLAY;
    if (!hasDisplay) {
      return true;
    }
  }

  return false;
}

/**
 * Read a boolean-style environment variable (true/false/1/0/yes/no/on/off).
 * Returns `defaultValue` when the variable is unset or empty.
 */
export function getEnvBool(name: string, defaultValue: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === null || raw === '') return defaultValue;
  const value = raw.toLowerCase().trim();
  if (['true', '1', 'yes', 'on'].includes(value)) return true;
  if (['false', '0', 'no', 'off'].includes(value)) return false;
  return defaultValue;
}

/**
 * Decide whether Chromium needs its sandbox disabled.
 * Chromium's setuid sandbox cannot run in CI, containers, or when Node runs
 * as root, so we only disable it when required — never unconditionally, since
 * the OS-level sandbox is a strong security boundary for untrusted page
 * content.
 *
 * Priority: CHROME_NO_SANDBOX env var > federated CI detection > root detection
 */
export function shouldDisableChromiumSandbox(): boolean {
  const envNoSandbox = process.env.CHROME_NO_SANDBOX;

  if (envNoSandbox !== undefined && envNoSandbox !== null && envNoSandbox !== '') {
    const value = envNoSandbox.toLowerCase().trim();
    return value === 'true' || value === '1' || value === 'yes';
  }

  if (process.env.CI || process.env.GITHUB_ACTIONS || process.env.TRAVIS || process.env.CIRCLECI) {
    return true;
  }

  // Root (UID 0) cannot use the setuid sandbox.
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    return true;
  }

  return false;
}

export interface EnvProxyConfig {
  host: string;
  port: number;
  protocol: string;
  username?: string;
  password?: string;
  bypass?: string;
}

const PROXY_ENV_KEYS = [
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
  'HTTP_PROXY',
  'http_proxy',
] as const;

const DEFAULT_PROXY_PORTS: Record<string, number> = {
  http: 80,
  https: 443,
  socks: 1080,
  socks4: 1080,
  socks5: 1080,
  socks5h: 1080,
};

/**
 * Parse the standard proxy environment variables.
 *
 * Many corporate, CI and sandbox environments can only reach the internet
 * through a proxy named by HTTPS_PROXY / ALL_PROXY / HTTP_PROXY. Chromium
 * does not read those variables by itself, so a browser launched without an
 * explicit proxy config tries a direct connection and fails with
 * ERR_TUNNEL_CONNECTION_FAILED / ERR_CONNECTION_RESET even though every
 * other tool on the machine works. Returning the parsed proxy here lets
 * connect() hand it to Playwright when the caller gave no explicit proxy.
 *
 * Accepts URLs with or without a scheme, e.g.
 *   http://user:pass@proxy.example.com:3128
 *   proxy.example.com:3128
 * NO_PROXY / no_proxy is passed through as Playwright's bypass list.
 * Returns null when no usable proxy variable is set.
 */
export function getProxyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): EnvProxyConfig | null {
  let raw: string | undefined;
  for (const key of PROXY_ENV_KEYS) {
    const value = env[key];
    if (value && value.trim() !== '') {
      raw = value.trim();
      break;
    }
  }
  if (!raw) return null;

  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)
    ? raw
    : `http://${raw}`;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (!parsed.hostname) return null;

  const protocol = parsed.protocol.replace(/:$/, '').toLowerCase();
  const port = parsed.port
    ? Number(parsed.port)
    : DEFAULT_PROXY_PORTS[protocol];
  if (!port || Number.isNaN(port)) return null;

  const config: EnvProxyConfig = {
    host: parsed.hostname,
    port,
    protocol,
  };
  if (parsed.username) {
    config.username = decodeURIComponent(parsed.username);
  }
  if (parsed.password) {
    config.password = decodeURIComponent(parsed.password);
  }
  const bypass = env.NO_PROXY || env.no_proxy;
  if (bypass && bypass.trim() !== '') {
    config.bypass = bypass.trim();
  }
  return config;
}
