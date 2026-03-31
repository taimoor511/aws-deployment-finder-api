const dns = require("dns").promises;
const { isCloudflareIP } = require("./cloudflare");

/**
 * Resolve a hostname to IPv4 with retries.
 * Returns { ip, isCloudflare } or null if unresolvable.
 */
async function resolveWithRetry(hostname, retries = 3, delayMs = 300) {
  let lastError = null;
  let lastAddrs = [];

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const addrs = await dns.resolve4(hostname);
      if (addrs && addrs.length > 0) {
        lastAddrs = addrs;
        // Check ALL returned IPs — if ANY is Cloudflare, flag it
        for (const ip of addrs) {
          const cf = await isCloudflareIP(ip);
          if (cf) {
            console.log(`[DNS] attempt=${attempt} "${hostname}" → ${ip} (Cloudflare)`);
            return { ip, isCloudflare: true };
          }
        }
        // None are Cloudflare — return first real IP
        console.log(`[DNS] attempt=${attempt} "${hostname}" → ${addrs[0]}`);
        return { ip: addrs[0], isCloudflare: false };
      }
    } catch (err) {
      lastError = err;
      console.warn(`[DNS] attempt=${attempt} "${hostname}" failed: ${err.message}`);
    }

    if (attempt < retries) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  // If we got addresses on some attempt but they were all Cloudflare,
  // lastAddrs will be set — treat as Cloudflare
  if (lastAddrs.length > 0) {
    console.warn(`[DNS] All resolved IPs for "${hostname}" were Cloudflare`);
    return { ip: lastAddrs[0], isCloudflare: true };
  }

  console.warn(`[DNS] Could not resolve "${hostname}" after ${retries} attempts`);
  return null;
}

module.exports = { resolveWithRetry };
