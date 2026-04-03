const { EC2Client, DescribeInstancesCommand } = require("@aws-sdk/client-ec2");
const { getAccounts, getCredentials, isAccessError } = require("./accounts");
const { AMPLIFY_REGIONS } = require("./regions");
const { isIPv4, stripToHostname, resolveWithRetry, cloudflareResponse } = require("./dnsUtils");
const { findRegionForIP } = require("./awsIpRanges");

/**
 * Search for an EC2 instance by public IPv4 or domain/subdomain.
 * - Resolves domain to IP via DNS if needed
 * - Detects Cloudflare proxy
 * - Uses AWS IP ranges to pinpoint region (avoids scanning all regions)
 */
async function searchEC2(query) {
  const accounts = getAccounts();
  const { publicIp, resolvedFrom, earlyReturn } = await resolveInput(query);
  if (earlyReturn) return earlyReturn;

  const regionsToSearch = await detectRegions(publicIp);

  const tasks = accounts.flatMap((account) =>
    regionsToSearch.map((region) => ({ account, region }))
  );

  console.log(`[EC2] Scanning ${accounts.length} account(s) x ${regionsToSearch.length} region(s) for IP: ${publicIp}`);

  const results = await Promise.allSettled(
    tasks.map(({ account, region }) => scanRegion(account, region, publicIp))
  );

  const matches = results
    .filter((r) => r.status === "fulfilled" && r.value)
    .map((r) => ({
      ...r.value,
      ...(resolvedFrom ? { resolvedFrom, resolvedIp: publicIp } : {}),
    }));

  if (matches.length === 0) {
    return [{ found: false, message: `No EC2 instance found with IP: ${publicIp}` }];
  }

  console.log(`[EC2] Found ${matches.length} instance(s).`);
  return matches;
}

async function resolveInput(query) {
  if (isIPv4(query.trim())) {
    console.log(`[EC2] Direct IP: ${query.trim()}`);
    return { publicIp: query.trim(), resolvedFrom: null, earlyReturn: null };
  }

  const hostname = stripToHostname(query);
  console.log(`[EC2] Resolving DNS for "${hostname}"...`);
  const resolved = await resolveWithRetry(hostname);

  if (!resolved) {
    return {
      publicIp: null,
      resolvedFrom: hostname,
      earlyReturn: [{ found: false, message: `Could not resolve "${hostname}" to an IP address.` }],
    };
  }

  if (resolved.isCloudflare) {
    return { publicIp: null, resolvedFrom: hostname, earlyReturn: [cloudflareResponse(hostname, resolved.ip)] };
  }

  console.log(`[EC2] Resolved to IP: ${resolved.ip}`);
  return { publicIp: resolved.ip, resolvedFrom: hostname, earlyReturn: null };
}

async function detectRegions(publicIp) {
  const region = await findRegionForIP(publicIp);
  if (region) {
    console.log(`[EC2] IP belongs to region: ${region}`);
    return [region];
  }
  console.log(`[EC2] Region unknown — scanning all regions`);
  return AMPLIFY_REGIONS;
}

async function scanRegion(account, region, publicIp) {
  const client = new EC2Client({ region, credentials: getCredentials(account) });

  try {
    const response = await client.send(new DescribeInstancesCommand({
      Filters: [{ Name: "ip-address", Values: [publicIp] }],
    }));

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
    return null;
  } catch (err) {
    if (isAccessError(err)) return null;
    throw err;
  }
}

function getTag(tags = [], key) {
  return tags.find((t) => t.Key?.toLowerCase() === key.toLowerCase())?.Value || null;
}

function parseTags(tags = []) {
  return Object.fromEntries((tags || []).filter((t) => t.Key && t.Value).map((t) => [t.Key, t.Value]));
}

module.exports = { searchEC2 };