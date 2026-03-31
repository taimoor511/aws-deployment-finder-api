const { EC2Client, DescribeInstancesCommand } = require("@aws-sdk/client-ec2");
const { AMPLIFY_REGIONS } = require("./regions");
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
 * Detect if input is already an IPv4 address.
 */
function isIPv4(input) {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(input.trim());
}

/**
 * Strip protocol, path, trailing slash — return just the hostname.
 * "https://api.cashcasino.gg/v1/" → "api.cashcasino.gg"
 */
function stripToHostname(input) {
  try {
    const withProto = input.includes("://") ? input : `https://${input}`;
    return new URL(withProto).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return input.trim().toLowerCase().replace(/\/$/, "");
  }
}

/**
 * Main search — accepts public IPv4 or a domain/subdomain.
 */
async function searchEC2ByIP(query) {
  const accounts = getAccounts();

  let publicIp = null;
  let resolvedFrom = null;

  if (isIPv4(query)) {
    publicIp = query.trim();
    console.log(`[EC2] Direct IP provided: ${publicIp}`);
  } else {
    const hostname = stripToHostname(query);
    console.log(`[EC2] Resolving DNS for "${hostname}"...`);
    const resolved = await resolveWithRetry(hostname);
    resolvedFrom = hostname;

    if (!resolved) {
      throw new Error(`Could not resolve domain "${hostname}" to an IP address`);
    }
    if (resolved.isCloudflare) {
      return [{
        cloudflareProxy: true,
        resolvedIp: resolved.ip,
        message: `${hostname} is behind Cloudflare proxy. Real server IP is hidden. Search by the origin server IP directly.`,
      }];
    }
    publicIp = resolved.ip;
    console.log(`[EC2] Resolved to IP: ${publicIp}`);
  }

  const tasks = [];
  for (const account of accounts) {
    for (const region of AMPLIFY_REGIONS) {
      tasks.push({ account, region });
    }
  }

  console.log(
    `[EC2] Scanning ${accounts.length} account(s) x ${AMPLIFY_REGIONS.length} region(s) for IP: ${publicIp}`
  );

  const scanResults = await Promise.allSettled(
    tasks.map(({ account, region }) => scanEC2Region(account, region, publicIp))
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

  console.log(`[EC2] Found ${matches.length} matching instance(s).`);
  return matches;
}

async function scanEC2Region(account, region, publicIp) {
  const client = new EC2Client({
    region,
    credentials: {
      accessKeyId: account.accessKeyId,
      secretAccessKey: account.secretAccessKey,
    },
  });

  try {
    const cmd = new DescribeInstancesCommand({
      Filters: [{ Name: "ip-address", Values: [publicIp] }],
    });
    const response = await client.send(cmd);

    for (const reservation of response.Reservations || []) {
      for (const instance of reservation.Instances || []) {
        return {
          accountName:      account.name,
          region,
          instanceId:       instance.InstanceId,
          instanceName:     getTag(instance.Tags, "Name"),
          instanceType:     instance.InstanceType,
          state:            instance.State?.Name,
          publicIp:         instance.PublicIpAddress,
          privateIp:        instance.PrivateIpAddress,
          publicDns:        instance.PublicDnsName || null,
          availabilityZone: instance.Placement?.AvailabilityZone,
          launchTime:       instance.LaunchTime,
          tags:             parseTags(instance.Tags),
          consoleUrl:       `https://${region}.console.aws.amazon.com/ec2/home?region=${region}#InstanceDetails:instanceId=${instance.InstanceId}`,
        };
      }
    }
  } catch (err) {
    if (
      err.name === "UnauthorizedException" ||
      err.name === "AccessDeniedException" ||
      err.name === "UnrecognizedClientException" ||
      err.name === "AuthFailure" ||
      err.$metadata?.httpStatusCode === 403 ||
      err.$metadata?.httpStatusCode === 401
    ) {
      return null;
    }
    throw err;
  }

  return null;
}

function getTag(tags = [], key) {
  const tag = tags.find((t) => t.Key?.toLowerCase() === key.toLowerCase());
  return tag?.Value || null;
}

function parseTags(tags = []) {
  const obj = {};
  for (const t of tags) {
    if (t.Key && t.Value) obj[t.Key] = t.Value;
  }
  return obj;
}

module.exports = { searchEC2ByIP };
