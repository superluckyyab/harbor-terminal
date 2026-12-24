export function copyHostValue(value) {
  if (typeof value !== 'string') return '';
  let host = value.trim();
  const at = host.lastIndexOf('@');
  if (at >= 0) host = host.slice(at + 1);
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end > 0) return host.slice(1, end);
  }
  const firstColon = host.indexOf(':');
  if (firstColon > 0 && firstColon === host.lastIndexOf(':')
    && /^\d+$/.test(host.slice(firstColon + 1))) {
    host = host.slice(0, firstColon);
  }
  return host;
}

export function outlineCommandsForExport(entries) {
  return Array.isArray(entries)
    ? entries.filter((entry) => entry?.kind === 'command').map((entry) => entry.label) : [];
}
