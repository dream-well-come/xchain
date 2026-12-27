// Custom builds opt in to one exact HTTPS origin. Never accept a match pattern.
export function communityOrigin(args) {
  if (!args.length) return null;
  if (args.length !== 2 || args[0] !== '--community' || typeof args[1] !== 'string')
    throw Error('Usage: node scripts/build-wallet.mjs [--community https://market.example.org]');
  const raw = args[1];
  const url = new URL(raw);
  const labels = url.hostname.split('.');
  if (url.protocol !== 'https:' || ![url.origin, url.origin + '/'].includes(raw) ||
      url.port || labels.length < 2 || url.hostname.length > 253 ||
      !labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      !/^[a-z]/.test(labels.at(-1)))
    throw Error('请提供明确的小写 HTTPS 域名，不含端口、路径、凭据、通配符或其他参数');
  return url.origin;
}
