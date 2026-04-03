const { LightsailClient, GetInstancesCommand } = require("@aws-sdk/client-lightsail");
const { getAccounts, getCredentials, isAccessError } = require("./accounts");
const { isIPv4, stripToHostname, resolveWithRetry, cloudflareResponse } = require("./dnsUtils");
const { findRegionForLightsailIP } = require("./awsIpRanges");

const LIGHTSAIL_REGIONS = [
  "us-east-1", "us-east-2", "us-west-2",
  "eu-west-1", "eu-west-2", "eu-west-3",
  "eu-central-1", "eu-north-1",
  "ap-south-1", "ap-southeast-1", "ap-southeast-2",
  "ap-northeast-1", "ap-northeast-2",
  "ca-central-1", "sa-east-1",
];

/**
 * Search for a Lightsail instance by public IPv4 or domain/subdomain.
 */
async function searchLightsail(query) {
  const accounts = getAccounts();
  const { publicIp, resolvedFrom, earlyReturn } = await resolveInput(query);
  if (earlyReturn) return earlyReturn;

  const regionsToSearch = await detectRegions(publicIp);

  const tasks = accounts.flatMap((account) =>
    regionsToSearch.map((region) => ({ account, region }))
  );

  console.log(`[Lightsail] Scanning ${accounts.length} account(s) x ${regionsToSearch.length} region(s) for IP: ${publicIp}`);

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
    return [{ found: false, message: `No Lightsail instance found with IP: ${publicIp}` }];
  }

  console.log(`[Lightsail] Found ${matches.length} instance(s).`);
  return matches;
}

async function resolveInput(query) {
  if (isIPv4(query.trim())) {
    console.log(`[Lightsail] Direct IP: ${query.trim()}`);
    return { publicIp: query.trim(), resolvedFrom: null, earlyReturn: null };
  }

  const hostname = stripToHostname(query);
  console.log(`[Lightsail] Resolving DNS for "${hostname}"...`);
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

  console.log(`[Lightsail] Resolved to IP: ${resolved.ip}`);
  return { publicIp: resolved.ip, resolvedFrom: hostname, earlyReturn: null };
}

async function detectRegions(publicIp) {
  const region = await findRegionForLightsailIP(publicIp);
  if (region) {
    console.log(`[Lightsail] IP belongs to region: ${region}`);
    return [region];
  }
  console.log(`[Lightsail] Region unknown — scanning all regions`);
  return LIGHTSAIL_REGIONS;
}

async function scanRegion(account, region, publicIp) {
  const client = new LightsailClient({ region, credentials: getCredentials(account) });

  try {
    let instances = [];
    let pageToken;
    do {
      const response = await client.send(new GetInstancesCommand({ pageToken }));
      instances.push(...(response.instances || []));
      pageToken = response.nextPageToken;
    } while (pageToken);

    const match = instances.find((i) => i.publicIpAddress === publicIp);
    if (!match) return null;

    console.log(`[Lightsail] Found "${match.name}" in ${account.name}/${region}`);
    return {
      accountName:   account.name,
      region,
      instanceName:  match.name,
      publicIp:      match.publicIpAddress,
      privateIp:     match.privateIpAddress,
      state:         match.state?.name,
      bundleId:      match.bundleId,
      blueprintName: match.blueprintName,
      createdAt:     match.createdAt,
      consoleUrl:    `https://lightsail.aws.amazon.com/ls/webapp/${region}/instances/${encodeURIComponent(match.name)}/connect`,
    };
  } catch (err) {
    if (isAccessError(err)) return null;
    throw err;
  }
}

module.exports = { searchLightsail };