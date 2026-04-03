const {
  ElasticLoadBalancingV2Client,
  DescribeLoadBalancersCommand,
  DescribeTargetGroupsCommand,
} = require("@aws-sdk/client-elastic-load-balancing-v2");
const { ECSClient, ListClustersCommand, ListServicesCommand, DescribeServicesCommand } = require("@aws-sdk/client-ecs");
const { getAccounts, getCredentials, isAccessError } = require("./accounts");
const { AMPLIFY_REGIONS } = require("./regions");
const { stripToHostname, resolveWithRetry, resolveCnameWithRetry, cloudflareResponse } = require("./dnsUtils");

const isAlbDns = (h) => h.toLowerCase().endsWith(".elb.amazonaws.com");

function extractRegionFromAlbDns(albDns) {
  const parts = albDns.replace(".elb.amazonaws.com", "").split(".");
  return parts.length >= 2 ? parts[parts.length - 1] : null;
}

/**
 * Search for an ALB by custom domain or ALB DNS name.
 * Also traces to ECS cluster/service via target group ARN.
 */
async function searchALB(query) {
  const accounts = getAccounts();
  const hostname = stripToHostname(query);

  console.log(`[ALB] Input: "${hostname}"`);

  const { albDns, resolvedFrom, earlyReturn } = await resolveAlbDns(hostname);
  if (earlyReturn) return earlyReturn;

  const regionsToSearch = getRegionsToSearch(albDns);

  const tasks = accounts.flatMap((account) =>
    regionsToSearch.map((region) => ({ account, region }))
  );

  console.log(`[ALB] Scanning ${accounts.length} account(s) x ${regionsToSearch.length} region(s)`);

  const results = await Promise.allSettled(
    tasks.map(({ account, region }) => scanRegion(account, region, albDns, hostname))
  );

  const matches = results
    .filter((r) => r.status === "fulfilled" && r.value)
    .map((r) => ({ ...r.value, resolvedFrom }));

  if (matches.length === 0) {
    return [{ found: false, message: `No ALB found for: ${query}` }];
  }

  console.log(`[ALB] Found ${matches.length} result(s).`);
  return matches;
}

async function resolveAlbDns(hostname) {
  // Already an ALB DNS
  if (isAlbDns(hostname)) {
    return { albDns: hostname, resolvedFrom: "direct", earlyReturn: null };
  }

  // Try CNAME resolution
  console.log(`[ALB] Resolving CNAME for "${hostname}"...`);
  const albDns = await resolveCnameWithRetry(hostname, isAlbDns);

  if (albDns) {
    console.log(`[ALB] Resolved to: "${albDns}"`);
    return { albDns, resolvedFrom: hostname, earlyReturn: null };
  }

  // CNAME failed — check if Cloudflare proxy is the reason
  const resolved = await resolveWithRetry(hostname);
  if (resolved?.isCloudflare) {
    return { albDns: null, resolvedFrom: hostname, earlyReturn: [cloudflareResponse(hostname, resolved.ip)] };
  }

  // Domain genuinely doesn't exist or has no ALB CNAME
  return {
    albDns: null,
    resolvedFrom: hostname,
    earlyReturn: [{ found: false, message: `Could not resolve "${hostname}" to an ALB DNS. Domain may not exist or is not pointing to an ALB.` }],
  };
}

function getRegionsToSearch(albDns) {
  if (!albDns) return AMPLIFY_REGIONS;
  const region = extractRegionFromAlbDns(albDns);
  if (region && AMPLIFY_REGIONS.includes(region)) {
    console.log(`[ALB] Region from DNS: ${region}`);
    return [region];
  }
  // Handle regions not in our list (e.g. il-central-1)
  if (region) return [region];
  return AMPLIFY_REGIONS;
}

async function scanRegion(account, region, albDns, originalHostname) {
  const credentials = getCredentials(account);
  const elbClient = new ElasticLoadBalancingV2Client({ region, credentials });
  const ecsClient = new ECSClient({ region, credentials });

  try {
    const response = await elbClient.send(new DescribeLoadBalancersCommand({}));
    const allLBs = response.LoadBalancers || [];

    // Match by exact DNS name or partial hostname
    const lbs = albDns
      ? allLBs.filter((lb) => lb.DNSName?.toLowerCase() === albDns.toLowerCase())
      : allLBs.filter((lb) => lb.DNSName?.toLowerCase().includes(originalHostname.split(".")[0]));

    if (lbs.length === 0) return null;

    const lb = lbs[0];
    console.log(`[ALB] Found: ${lb.LoadBalancerName} (${lb.LoadBalancerArn})`);

    const ecsInfo = await findECSService(elbClient, ecsClient, lb.LoadBalancerArn, region);

    return {
      accountName:      account.name,
      region,
      loadBalancerName: lb.LoadBalancerName,
      dnsName:          lb.DNSName,
      type:             lb.Type,
      scheme:           lb.Scheme,
      state:            lb.State?.Code,
      ...(ecsInfo ? {
        ecsCluster:    ecsInfo.clusterName,
        ecsService:    ecsInfo.serviceName,
        ecsConsoleUrl: `https://${region}.console.aws.amazon.com/ecs/v2/clusters/${ecsInfo.clusterName}/services?region=${region}`,
      } : {}),
      lbConsoleUrl: `https://${region}.console.aws.amazon.com/ec2/home?region=${region}#LoadBalancers:search=${lb.LoadBalancerName}`,
    };
  } catch (err) {
    if (isAccessError(err)) return null;
    throw err;
  }
}

async function findECSService(elbClient, ecsClient, lbArn, region) {
  // Get target groups for this LB
  let targetGroups = [];
  try {
    const tgRes = await elbClient.send(new DescribeTargetGroupsCommand({ LoadBalancerArn: lbArn }));
    targetGroups = tgRes.TargetGroups || [];
    console.log(`[ECS] region=${region} found ${targetGroups.length} target group(s)`);
  } catch (err) {
    console.error(`[ECS] DescribeTargetGroups failed: ${err.message}`);
    return null;
  }

  if (targetGroups.length === 0) return null;

  // List all clusters
  let clusterArns = [];
  try {
    let nextToken;
    do {
      const res = await ecsClient.send(new ListClustersCommand({ nextToken }));
      clusterArns.push(...(res.clusterArns || []));
      nextToken = res.nextToken;
    } while (nextToken);
    console.log(`[ECS] region=${region} found ${clusterArns.length} cluster(s)`);
  } catch (err) {
    console.error(`[ECS] ListClusters failed: ${err.message}`);
    return null;
  }

  const tgArns = new Set(targetGroups.map((tg) => tg.TargetGroupArn));

  // Scan all clusters in parallel
  const clusterResults = await Promise.all(
    clusterArns.map((clusterArn) => scanCluster(ecsClient, clusterArn, tgArns))
  );

  return clusterResults.find(Boolean) || null;
}

async function scanCluster(ecsClient, clusterArn, tgArns) {
  const clusterName = clusterArn.split("/").pop();

  let serviceArns = [];
  try {
    let svcToken;
    do {
      const res = await ecsClient.send(
        new ListServicesCommand({ cluster: clusterArn, nextToken: svcToken, maxResults: 100 })
      );
      serviceArns.push(...(res.serviceArns || []));
      svcToken = res.nextToken;
    } while (svcToken);
  } catch {
    return null;
  }

  if (serviceArns.length === 0) return null;

  // Describe in batches of 10
  for (let i = 0; i < serviceArns.length; i += 10) {
    const batch = serviceArns.slice(i, i + 10);
    try {
      const desc = await ecsClient.send(
        new DescribeServicesCommand({ cluster: clusterArn, services: batch })
      );
      for (const svc of desc.services || []) {
        const match = (svc.loadBalancers || []).find((lb) => tgArns.has(lb.targetGroupArn));
        if (match) {
          console.log(`[ECS] Match: cluster=${clusterName} service=${svc.serviceName}`);
          return { clusterName, clusterArn, serviceName: svc.serviceName };
        }
      }
    } catch (_) {}
  }

  return null;
}

module.exports = { searchALB };