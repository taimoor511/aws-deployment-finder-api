const { LightsailClient, GetInstancesCommand } = require("@aws-sdk/client-lightsail");
const { resolveWithRetry } = require("./dnsUtils");

function getAccounts() {
  const raw = process.env.AWS_ACCOUNTS;
  if (!raw) throw new Error("AWS_ACCOUNTS is not set in .env");
  try {
    const accounts = JSON.parse(raw);
    if (!Array.isArray(accounts) || accounts.length === 0) {
      throw new Error("AWS_ACCOUNTS must be a non-empty JSON array");
    }
    return accounts;
  } catch (err) {
    throw new Error(`Failed to parse AWS_ACCOUNTS: ${err.message}`);
  }
}

/**
 * Lightsail is available in these regions.
 * Fewer than EC2 — Lightsail has its own region list.
 */
const LIGHTSAIL_REGIONS = [
  "us-east-1",
  "us-east-2",
  "us-west-2",
  "eu-west-1",
  "eu-west-2",
  "eu-west-3",
  "eu-central-1",
  "eu-north-1",
  "ap-south-1",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-northeast-1",
  "ap-northeast-2",
  "ca-central-1",
  "sa-east-1",
  "il-central-1"
];

function isIPv4(input) {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(input.trim());
}

function stripToHostname(input) {
  try {
    const withProto = input.includes("://") ? input : `https://${input}`;
    return new URL(withProto).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return input.trim().toLowerCase().replace(/\/$/, "");
  }
}

/**
 * Main search — accepts public IPv4, domain, or subdomain.
 */
async function searchLightsail(query) {
  const accounts = getAccounts();

  let publicIp = null;
  let resolvedFrom = null;

  if (isIPv4(query.trim())) {
    publicIp = query.trim();
    console.log(`[Lightsail] Direct IP: ${publicIp}`);
  } else {
    const hostname = stripToHostname(query);
    console.log(`[Lightsail] Resolving DNS for "${hostname}"...`);
    const resolved = await resolveWithRetry(hostname);
    resolvedFrom = hostname;

    if (!resolved) {
      throw new Error(`Could not resolve "${hostname}" to an IP address`);
    }
    if (resolved.isCloudflare) {
      return [{
        cloudflareProxy: true,
        resolvedIp: resolved.ip,
        message: `${hostname} is behind Cloudflare proxy. Real server IP is hidden. Search by the origin server IP directly.`,
      }];
    }
    publicIp = resolved.ip;
    console.log(`[Lightsail] Resolved to IP: ${publicIp}`);
  }

  // Build tasks: all accounts x all Lightsail regions
  const tasks = [];
  for (const account of accounts) {
    for (const region of LIGHTSAIL_REGIONS) {
      tasks.push({ account, region });
    }
  }

  console.log(
    `[Lightsail] Scanning ${accounts.length} account(s) x ${LIGHTSAIL_REGIONS.length} region(s) for IP: ${publicIp}`
  );

  const scanResults = await Promise.allSettled(
    tasks.map(({ account, region }) => scanLightsailRegion(account, region, publicIp))
  );

  const matches = [];
  for (const result of scanResults) {
    if (result.status === "fulfilled" && result.value) {
      matches.push({
        ...result.value,
        ...(resolvedFrom ? { resolvedFrom, resolvedIp: publicIp } : {}),
      });
    }
  }

  console.log(`[Lightsail] Found ${matches.length} matching instance(s).`);
  return matches;
}

async function scanLightsailRegion(account, region, publicIp) {
  const client = new LightsailClient({
    region,
    credentials: {
      accessKeyId: account.accessKeyId,
      secretAccessKey: account.secretAccessKey,
    },
  });

  try {
    // GetInstances returns all instances — paginate via pageToken
    let instances = [];
    let pageToken;
    do {
      const cmd = new GetInstancesCommand({ pageToken });
      const response = await client.send(cmd);
      instances.push(...(response.instances || []));
      pageToken = response.nextPageToken;
    } while (pageToken);

    // Find instance matching the public IP
    const match = instances.find((i) => i.publicIpAddress === publicIp);
    if (!match) return null;

    console.log(`[Lightsail] ✓ Found instance "${match.name}" in ${account.name}/${region}`);

    return {
      accountName:   account.name,
      region,
      instanceName:  match.name,
      publicIp:      match.publicIpAddress,
      privateIp:     match.privateIpAddress,
      state:         match.state?.name,
      bundleId:      match.bundleId,       // e.g. "nano_2_0" — the instance plan
      blueprintName: match.blueprintName,  // e.g. "WordPress", "Ubuntu"
      createdAt:     match.createdAt,
      consoleUrl:    `https://lightsail.aws.amazon.com/ls/webapp/${region}/instances/${encodeURIComponent(match.name)}/connect`,
    };
  } catch (err) {
    if (
      err.name === "UnauthorizedException" ||
      err.name === "AccessDeniedException" ||
      err.name === "UnrecognizedClientException" ||
      err.name === "NotFoundException" ||
      err.$metadata?.httpStatusCode === 403 ||
      err.$metadata?.httpStatusCode === 401
    ) {
      return null; // silently skip
    }
    throw err;
  }
}

module.exports = { searchLightsail };
