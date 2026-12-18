/**
 * How many reverse-proxy hops to trust when Express works out `req.ip`.
 *
 * Without this, `req.ip` is the socket peer. Behind Vercel that is the
 * platform's own proxy, so every caller shares one address: the per-IP rate
 * limit becomes one global bucket that a single anonymous client can drain,
 * locking the operator out, and audit logs record the proxy, not the caller.
 *
 * Vercel overwrites X-Forwarded-For with the real client address (a client
 * cannot prepend a spoofed hop that survives), so trusting exactly one hop
 * there is safe. Anywhere else the operator opts in with TRUST_PROXY=<hops>,
 * because trusting the header without a proxy in front lets any client pick
 * its own IP and dodge every limit.
 */
export function trustProxyHops(env: NodeJS.ProcessEnv = process.env): number | false {
  const raw = env.TRUST_PROXY?.trim();
  if (raw) {
    if (/^(0|false|no|off)$/i.test(raw)) return false;
    const hops = Number.parseInt(raw, 10);
    if (!Number.isInteger(hops) || hops < 1 || String(hops) !== raw) {
      throw new Error(`TRUST_PROXY must be a positive integer (hops) or false, got: ${raw}`);
    }
    return hops;
  }
  return env.VERCEL === '1' ? 1 : false;
}
