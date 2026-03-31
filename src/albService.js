const {
  ElasticLoadBalancingV2Client,
  DescribeLoadBalancersCommand,
  DescribeTargetGroupsCommand,
} = require("@aws-sdk/client-elastic-load-balancing-v2");
const {
  ECSClient,
  ListServicesCommand,
  DescribeServicesCommand,
  ListClustersCommand,
} = require("@aws-sdk/client-ecs");
const { AMPLIFY_REGIONS } = require("./regions");
const { resolveWithRetry } = require("./dnsUtils");
const dns = require("dns").promises;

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

function stripToHostname(input) {
  try {
    const withProto = input.includes("://") ? input : `https://${input}`;
    return new URL(withProto).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return input.trim().toLowerCase().replace(/^www\./, "").replace(/\/$/, "");
  }
}

function isAlbDns(hostname) {
  return hostname.endsWith(".elb.amazonaws.com");
}

function extractRegionFromAlbDns(albDns) {
  const parts = albDns.replace(".elb.amazonaws.com", "").split(".");
  if (parts.length >= 2) return parts[parts.length - 1];
  return null;
}

/**
 * Resolve a custom domain to its ALB DNS via CNAME chain.
 * Retries up to 3 times with 300ms delay — CNAME lookups can be flaky.
 * Also tries resolving as an A record and checking the reverse DNS.
 */
async function resolveToAlbDns(hostname, retries = 3, delayMs = 300) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      // 1. Try direct CNAME lookup
      const cnames = await dns.resolveCname(hostname);
      for (const cname of cnames) {
        const c = cname.toLowerCase();
        if (isAlbDns(c)) {
          console.log(`[ALB] attempt=${attempt} CNAME resolved: ${hostname} → ${c}`);
          return c;
        }
        // One level deeper
        try {
          const nested = await dns.resolveCname(cname);
          for (const n of nested) {
            if (isAlbDns(n.toLowerCase())) {
              console.log(`[ALB] attempt=${attempt} nested CNAME: ${hostname} → ${n.toLowerCase()}`);
              return n.toLowerCase();
            }
          }
        } catch (_) {}
      }
    } catch (err) {
      console.warn(`[ALB] attempt=${attempt} CNAME lookup failed for "${hostname}": ${err.message}`);
    }

    if (attempt < retries) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  // 2. Fallback: try resolving A record and reverse-lookup for ALB pattern
  try {
    const addrs = await dns.resolve4(hostname);
    for (const ip of addrs) {
      try {
        const hostnames = await dns.reverse(ip);
        for (const h of hostnames) {
          if (isAlbDns(h.toLowerCase())) {
            console.log(`[ALB] reverse DNS fallback: ${ip} → ${h.toLowerCase()}`);
            return h.toLowerCase();
          }
        }
      } catch (_) {}
    }
  } catch (_) {}

  return null;
}

/**
 * Find ECS cluster+service that uses a given target group ARN.
 * Logs every step so failures are visible in terminal.
 */
async function findECSService(ecsClient, targetGroupArn, region) {
  // 1. List all clusters
  let clusterArns = [];
  try {
    let nextToken;
    do {
      const res = await ecsClient.send(new ListClustersCommand({ nextToken }));
      clusterArns.push(...(res.clusterArns || []));
      nextToken = res.nextToken;
    } while (nextToken);
    console.log(`[ECS] region=${region} found ${clusterArns.length} cluster(s): ${clusterArns.map(a => a.split("/").pop()).join(", ")}`);
  } catch (err) {
    console.error(`[ECS] ListClusters failed region=${region} | ${err.name}: ${err.message}`);
    return null;
  }

  // 2. For each cluster, list and describe services
  for (const clusterArn of clusterArns) {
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
      console.log(`[ECS] cluster=${clusterName} found ${serviceArns.length} service(s)`);
    } catch (err) {
      console.error(`[ECS] ListServices failed cluster=${clusterName} | ${err.name}: ${err.message}`);
      continue;
    }

    if (serviceArns.length === 0) continue;

    // Describe in batches of 10
    for (let i = 0; i < serviceArns.length; i += 10) {
      const batch = serviceArns.slice(i, i + 10);
      try {
        const desc = await ecsClient.send(
          new DescribeServicesCommand({ cluster: clusterArn, services: batch })
        );
        for (const svc of desc.services || []) {
          const lbs = svc.loadBalancers || [];
          console.log(`[ECS] service=${svc.serviceName} has ${lbs.length} LB attachment(s)`);
          for (const lb of lbs) {
            console.log(`[ECS]   → targetGroupArn: ${lb.targetGroupArn}`);
          }
          const match = lbs.find((lb) => lb.targetGroupArn === targetGroupArn);
          if (match) {
            console.log(`[ECS] ✓ Match found! cluster=${clusterName} service=${svc.serviceName}`);
            return {
              clusterName,
              clusterArn,
              serviceName: svc.serviceName,
              serviceArn: svc.serviceArn,
            };
          }
        }
      } catch (err) {
        console.error(`[ECS] DescribeServices failed cluster=${clusterName} | ${err.name}: ${err.message}`);
      }
    }
  }

  console.log(`[ECS] No service found matching targetGroupArn: ${targetGroupArn}`);
  return null;
}

async function searchALB(query) {
  const accounts = getAccounts();
  const hostname = stripToHostname(query);

  console.log(`[ALB] Input hostname: "${hostname}"`);

  let albDns = null;
  let resolvedFrom = null;

  if (isAlbDns(hostname)) {
    albDns = hostname;
    resolvedFrom = "direct";
  } else {
    console.log(`[ALB] Resolving CNAME for "${hostname}"...`);
    albDns = await resolveToAlbDns(hostname);
    resolvedFrom = hostname;
    if (albDns) {
      console.log(`[ALB] Resolved to: "${albDns}"`);
    } else {
      // CNAME didn't resolve to ALB — check if it's behind Cloudflare
      const resolved = await resolveWithRetry(hostname);
      if (resolved && resolved.isCloudflare) {
        return [{
          cloudflareProxy: true,
          resolvedIp: resolved.ip,
          message: `${hostname} is behind Cloudflare proxy. Real server IP is hidden. Search by the origin server IP directly.`,
        }];
      }
    }
  }

  // If domain was provided but DNS failed completely — return error
  if (!isAlbDns(hostname) && !albDns) {
    throw new Error(`Could not resolve "${hostname}" — domain may not exist or has no CNAME to an ALB`);
  }

  let regionsToSearch = AMPLIFY_REGIONS;
  if (albDns) {
    const detectedRegion = extractRegionFromAlbDns(albDns);
    if (detectedRegion && AMPLIFY_REGIONS.includes(detectedRegion)) {
      regionsToSearch = [detectedRegion];
      console.log(`[ALB] Region from DNS: ${detectedRegion}`);
    }
  }

  const tasks = [];
  for (const account of accounts) {
    for (const region of regionsToSearch) {
      tasks.push({ account, region });
    }
  }

  const scanResults = await Promise.allSettled(
    tasks.map(({ account, region }) => scanALBRegion(account, region, albDns, hostname))
  );

  const matches = [];
  for (const result of scanResults) {
    if (result.status === "fulfilled" && result.value) {
      matches.push({ ...result.value, resolvedFrom });
    }
  }

  console.log(`[ALB] Found ${matches.length} result(s).`);
  return matches;
}

async function scanALBRegion(account, region, albDns, originalHostname) {
  const credentials = {
    accessKeyId: account.accessKeyId,
    secretAccessKey: account.secretAccessKey,
  };

  const elbClient = new ElasticLoadBalancingV2Client({ region, credentials });
  const ecsClient = new ECSClient({ region, credentials });

  try {
    const response = await elbClient.send(new DescribeLoadBalancersCommand({}));
    let lbs = response.LoadBalancers || [];

    if (albDns) {
      lbs = lbs.filter((lb) => lb.DNSName?.toLowerCase() === albDns.toLowerCase());
    } else {
      lbs = lbs.filter((lb) =>
        lb.DNSName?.toLowerCase().includes(originalHostname.split(".")[0])
      );
    }

    if (lbs.length === 0) return null;

    const lb = lbs[0];
    console.log(`[ALB] Found LB: ${lb.LoadBalancerName} (${lb.LoadBalancerArn})`);

    // Get target groups for this LB
    let ecsInfo = null;
    try {
      const tgRes = await elbClient.send(
        new DescribeTargetGroupsCommand({ LoadBalancerArn: lb.LoadBalancerArn })
      );
      const targetGroups = tgRes.TargetGroups || [];
      console.log(`[ALB] Found ${targetGroups.length} target group(s):`);
      targetGroups.forEach(tg => console.log(`  → ${tg.TargetGroupArn}`));

      for (const tg of targetGroups) {
        ecsInfo = await findECSService(ecsClient, tg.TargetGroupArn, region);
        if (ecsInfo) break;
      }
    } catch (err) {
      console.error(`[ALB] DescribeTargetGroups failed | ${err.name}: ${err.message}`);
    }

    const lbConsoleUrl = `https://${region}.console.aws.amazon.com/ec2/home?region=${region}#LoadBalancers:search=${lb.LoadBalancerName}`;
    const ecsConsoleUrl = ecsInfo
      ? `https://${region}.console.aws.amazon.com/ecs/v2/clusters/${ecsInfo.clusterName}/services?region=${region}`
      : null;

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
        ecsConsoleUrl,
      } : {}),
      lbConsoleUrl,
    };
  } catch (err) {
    if (
      err.name === "UnauthorizedException" ||
      err.name === "AccessDeniedException" ||
      err.name === "UnrecognizedClientException" ||
      err.$metadata?.httpStatusCode === 403 ||
      err.$metadata?.httpStatusCode === 401
    ) {
      return null;
    }
    throw err;
  }
}

module.exports = { searchALB };
