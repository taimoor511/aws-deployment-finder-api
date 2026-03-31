const https = require("https");

let cachedRanges = [];
let lastFetched = null;
const CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Fetch Cloudflare IPv4 ranges from official source.
 */
function fetchCloudflareRanges() {
  return new Promise((resolve) => {
    https.get("https://www.cloudflare.com/ips-v4/", (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        const ranges = data.trim().split("\n").filter(Boolean);
        console.log(`[Cloudflare] Loaded ${ranges.length} IP ranges`);
        resolve(ranges);
      });
    }).on("error", () => {
      console.warn("[Cloudflare] Failed to fetch IP ranges — using fallback hardcoded list");
      resolve(FALLBACK_RANGES);
    });
  });
}

/**
 * Fallback in case the fetch fails.
 * Source: https://www.cloudflare.com/ips-v4/ (last updated 2025)
 */
const FALLBACK_RANGES = [
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "108.162.192.0/18",
  "131.0.72.0/22",
  "141.101.64.0/18",
  "162.158.0.0/15",
  "172.64.0.0/13",
  "173.245.48.0/20",
  "188.114.96.0/20",
  "190.93.240.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
];

/**
 * Get cached ranges, refreshing if older than 24 hours.
 */
async function getCloudflareRanges() {
  const now = Date.now();
  if (!lastFetched || now - lastFetched > CACHE_TTL) {
    cachedRanges = await fetchCloudflareRanges();
    lastFetched = now;
  }
  return cachedRanges;
}

/**
 * Convert CIDR to numeric range for comparison.
 */
function cidrToRange(cidr) {
  const [base, bits] = cidr.split("/");
  const mask = ~((1 << (32 - parseInt(bits))) - 1) >>> 0;
  const baseNum = ipToNum(base);
  return { start: baseNum & mask, end: (baseNum & mask) + ~mask };
}

function ipToNum(ip) {
  return ip.split(".").reduce((acc, octet) => (acc << 8) + parseInt(octet), 0) >>> 0;
}

/**
 * Check if a given IP is a Cloudflare IP.
 * Returns true if it belongs to any Cloudflare CIDR range.
 */
async function isCloudflareIP(ip) {
  const ranges = await getCloudflareRanges();
  const ipNum = ipToNum(ip);
  return ranges.some((cidr) => {
    const { start, end } = cidrToRange(cidr);
    return ipNum >= start && ipNum <= end;
  });
}

// Pre-fetch on module load so first request is fast
getCloudflareRanges();

// Refresh every 24 hours in background
setInterval(() => {
  fetchCloudflareRanges().then((ranges) => {
    cachedRanges = ranges;
    lastFetched = Date.now();
  });
}, CACHE_TTL);

module.exports = { isCloudflareIP };
