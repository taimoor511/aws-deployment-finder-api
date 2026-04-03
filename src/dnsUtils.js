const dns            = require("dns").promises;
const { isCloudflareIP } = require("./cloudflare");

function stripToHostname(input) {
  try {
    const withProto = input.includes("://") ? input : `https://${input}`;
    return new URL(withProto).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return input.trim().toLowerCase().replace(/^www\./, "").replace(/\/$/, "");
  }
}

function isIPv4(input) {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(input.trim());
}

async function resolveWithRetry(hostname, retries = 3, delayMs = 300) {
  let lastAddrs = [];

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const addrs = await dns.resolve4(hostname);
      if (addrs?.length > 0) {
        lastAddrs = addrs;
        for (const ip of addrs) {
          if (await isCloudflareIP(ip)) {
            console.log(`[DNS] attempt=${attempt} "${hostname}" -> ${ip} (Cloudflare)`);
            return { ip, isCloudflare: true };
          }
        }
        console.log(`[DNS] attempt=${attempt} "${hostname}" -> ${addrs[0]}`);
        return { ip: addrs[0], isCloudflare: false };
      }
    } catch (err) {
      console.warn(`[DNS] attempt=${attempt} "${hostname}" failed: ${err.message}`);
    }
    if (attempt < retries) await sleep(delayMs);
  }

  if (lastAddrs.length > 0) return { ip: lastAddrs[0], isCloudflare: true };
  return null;
}

async function resolveCnameWithRetry(hostname, validator, retries = 3, delayMs = 300) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const cnames = await dns.resolveCname(hostname);
      for (const cname of cnames) {
        if (validator(cname)) {
          console.log(`[DNS] attempt=${attempt} CNAME: "${hostname}" -> "${cname}"`);
          return cname.toLowerCase();
        }
        try {
          const nested = await dns.resolveCname(cname);
          for (const n of nested) {
            if (validator(n)) {
              console.log(`[DNS] nested CNAME: "${hostname}" -> "${n}"`);
              return n.toLowerCase();
            }
          }
        } catch (_) {}
      }
    } catch (err) {
      console.warn(`[DNS] attempt=${attempt} CNAME failed for "${hostname}": ${err.message}`);
    }
    if (attempt < retries) await sleep(delayMs);
  }

  // Fallback: reverse DNS on A record
  try {
    const addrs = await dns.resolve4(hostname);
    for (const ip of addrs) {
      try {
        const hosts = await dns.reverse(ip);
        for (const h of hosts) {
          if (validator(h)) {
            console.log(`[DNS] reverse DNS fallback: ${ip} -> "${h}"`);
            return h.toLowerCase();
          }
        }
      } catch (_) {}
    }
  } catch (_) {}

  return null;
}

function cloudflareResponse(hostname, ip) {
  return {
    cloudflareProxy: true,
    resolvedIp: ip,
    message: `${hostname} is behind Cloudflare proxy. Real server IP is hidden. Search by the origin server IP directly.`,
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = { stripToHostname, isIPv4, resolveWithRetry, resolveCnameWithRetry, cloudflareResponse };