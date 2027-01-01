const ABSOLUTE_HTTP_URL = /^(https?):\/\/([^/?#]+)(?:[/?#]|$)/i;
const DNS_LABEL = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i;
const IPV6_GROUP = /^[\da-f]{1,4}$/i;

function parseIPv4(host: string): number[] | undefined {
  const parts = host.split('.');
  if (parts.length !== 4 || !parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part))) return undefined;
  const bytes = parts.map(Number);
  return bytes.every((byte) => byte <= 255) ? bytes : undefined;
}

function normalizeIPv6(host: string): string | undefined {
  let address = host;
  if (address.includes('.')) {
    const lastColon = address.lastIndexOf(':');
    const bytes = parseIPv4(address.slice(lastColon + 1));
    if (bytes === undefined || lastColon < 0) return undefined;
    const [a = 0, b = 0, c = 0, d = 0] = bytes;
    address = address.slice(0, lastColon + 1) + ((a << 8) + b).toString(16) + ':' + ((c << 8) + d).toString(16);
  }
  const [left = '', right, extra] = address.split('::');
  if (extra !== undefined) return undefined;
  const first = left === '' ? [] : left.split(':');
  const last = right === undefined || right === '' ? [] : right.split(':');
  const missing = 8 - first.length - last.length;
  if ((right === undefined ? missing !== 0 : missing <= 0) || ![...first, ...last].every((g) => IPV6_GROUP.test(g))) {
    return undefined;
  }
  const groups = [...first, ...Array<string>(missing).fill('0'), ...last];
  return '[' + groups.map((group) => Number.parseInt(group, 16).toString(16)).join(':') + ']';
}

function normalizeHost(host: string): string | undefined {
  if (host.startsWith('[') && host.endsWith(']')) return normalizeIPv6(host.slice(1, -1));
  const labels = host.endsWith('.') ? host.slice(0, -1).split('.') : host.split('.');
  if (host.length > 254 || !labels.every((label) => DNS_LABEL.test(label))) return undefined;
  // 非标准数字主机名有宿主相关的歧义。只有规范 IPv4 才用于合并。
  const last = labels[labels.length - 1];
  if (last !== undefined && /^(?:\d+|0x[\da-f]*)$/i.test(last)) {
    return parseIPv4(host) === undefined ? undefined : host;
  }
  return host.toLowerCase();
}

/** 仅写入可可靠识别的绝对 HTTP 来源，兼容只有 ECMAScript 类型库的微信入口。 */
export function normalizeHttpOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\u0000-\u0020\u007f\\]/u.test(value)) return undefined;
  const [, scheme, authority] = ABSOLUTE_HTTP_URL.exec(value) ?? [];
  if (scheme === undefined || authority === undefined) return undefined;
  const [, host, port] = /^(\[[\da-f:.]+\]|[^:[\]@%]+)(?::(\d+))?$/i.exec(authority) ?? [];
  if (host === undefined) return undefined;
  const normalizedHost = normalizeHost(host);
  const protocol = scheme.toLowerCase();
  const defaultPort = protocol === 'https' ? 443 : 80;
  const effectivePort = port !== undefined ? Number(port) : defaultPort;
  if (normalizedHost === undefined || !Number.isInteger(effectivePort) || effectivePort > 65535) return undefined;
  return protocol + '://' + normalizedHost + (effectivePort === defaultPort ? '' : ':' + effectivePort);
}
