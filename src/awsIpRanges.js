const https = require("https");

let cachedEC2Ranges = null;
let cachedLightsailRanges = null;
let lastFetched = null;
const CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours

function fetchAWSIpRanges() {
  return new Promise((resolve, reject) => {
    https.get("https://ip-ranges.amazonaws.com/ip-ranges.json", (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        try {
          const json = JSON.parse(data);
          const ec2 = json.prefixes.filter((p) => p.service === "EC2" && p.ip_prefix);
          const lightsail = json.prefixes.filter((p) => p.service === "LIGHTSAIL" && p.ip_prefix);
          console.log(`[AWSIpRanges] Loaded ${ec2.length} EC2 + ${lightsail.length} Lightsail IP ranges`);
          resolve({ ec2, lightsail });
        } catch (err) {
          reject(err);
        }
      });
    }).on("error", reject);
  });
}

async function ensureLoaded() {
  const now = Date.now();
  if (!cachedEC2Ranges || now - lastFetched > CACHE_TTL) {
    const { ec2, lightsail } = await fetchAWSIpRanges();
    cachedEC2Ranges = ec2;
    cachedLightsailRanges = lightsail;
    lastFetched = now;
  }
}

function ipToNum(ip) {
  return ip.split(".").reduce((acc, octet) => (acc << 8) + parseInt(octet), 0) >>> 0;
}

function cidrContainsIp(cidr, ipNum) {
  const [base, bits] = cidr.split("/");
  const mask = bits === "32" ? 0xffffffff : ~((1 << (32 - parseInt(bits))) - 1) >>> 0;
  const baseNum = ipToNum(base) & mask;
  return (ipNum & mask) === baseNum;
}

function findRegionInRanges(ranges, ipNum) {
  for (const entry of ranges) {
    if (cidrContainsIp(entry.ip_prefix, ipNum)) {
      return entry.region;
    }
  }
  return null;
}

/**
 * Find which AWS region owns a given EC2 public IP.
 */
async function findRegionForIP(ip) {
  await ensureLoaded();
  return findRegionInRanges(cachedEC2Ranges, ipToNum(ip));
}

/**
 * Find which AWS region owns a given Lightsail public IP.
 * Falls back to EC2 ranges if not found in Lightsail ranges.
 */
async function findRegionForLightsailIP(ip) {
  await ensureLoaded();
  const ipNum = ipToNum(ip);
  return findRegionInRanges(cachedLightsailRanges, ipNum)
      || findRegionInRanges(cachedEC2Ranges, ipNum);
}

// Pre-fetch on startup
ensureLoaded().catch((err) =>
  console.warn("[AWSIpRanges] Failed to pre-fetch:", err.message)
);

// Refresh every 24h in background
setInterval(() => {
  fetchAWSIpRanges()
    .then(({ ec2, lightsail }) => {
      cachedEC2Ranges = ec2;
      cachedLightsailRanges = lightsail;
      lastFetched = Date.now();
    })
    .catch((err) => console.warn("[AWSIpRanges] Refresh failed:", err.message));
}, CACHE_TTL);

module.exports = { findRegionForIP, findRegionForLightsailIP };