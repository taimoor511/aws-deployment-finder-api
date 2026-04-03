const {
  AmplifyClient,
  ListAppsCommand,
  ListBranchesCommand,
  ListDomainAssociationsCommand,
} = require("@aws-sdk/client-amplify");
const { getAccounts, getCredentials, isAccessError } = require("./accounts");
const { AMPLIFY_REGIONS } = require("./regions");

const normalizeGitUrl = (url) => url.trim().toLowerCase().replace(/\.git$/, "").replace(/\/$/, "");
const stripDomain     = (url) => url.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/$/, "");
const detectQueryType = (q)   => q.trim().toLowerCase().includes("github.com") ? "github" : "domain";

/**
 * Search for Amplify apps by GitHub URL or custom domain.
 */
async function searchAmplify(query) {
  const accounts  = getAccounts();
  const queryType = detectQueryType(query);
  const normalized = queryType === "github" ? normalizeGitUrl(query) : stripDomain(query);

  console.log(`[Amplify] type=${queryType} query="${normalized}"`);
  console.log(`[Amplify] Scanning ${accounts.length} account(s) x ${AMPLIFY_REGIONS.length} region(s)...`);

  const tasks = accounts.flatMap((account) =>
    AMPLIFY_REGIONS.map((region) => ({ account, region }))
  );

  const results = await Promise.allSettled(
    tasks.map(({ account, region }) => scanRegion(account, region, normalized, queryType))
  );

  const matches = results
    .filter((r) => r.status === "fulfilled")
    .flatMap((r) => r.value);

  if (matches.length === 0) {
    return [{ found: false, message: `No Amplify app found for: ${query}` }];
  }

  console.log(`[Amplify] Found ${matches.length} deployment(s).`);
  return matches;
}

async function scanRegion(account, region, normalized, queryType) {
  const client = new AmplifyClient({ region, credentials: getCredentials(account) });

  let apps;
  try {
    const t0 = Date.now();
    apps = await listAllApps(client);
    console.log(`[Amplify] ${account.name}/${region}: ${apps.length} apps in ${Date.now() - t0}ms`);
  } catch (err) {
    if (isAccessError(err)) return [];
    throw err;
  }

  if (apps.length === 0) return [];

  // GitHub search: filter by repo first — no extra API calls for non-matching apps
  if (queryType === "github") {
    const matched = apps.filter((app) => normalizeGitUrl(app.repository || "") === normalized);
    const results = await Promise.all(matched.map((app) => fetchAppDetails(client, account, region, app, {})));
    return results.flat();
  }

  // Domain search: fetch branches + domains in parallel for ALL apps concurrently
  // then filter — avoids sequential await chains
  const appResults = await Promise.all(
    apps.map(async (app) => {
      // Quick pre-check using data already in the app object (no API call)
      const defaultDomain = stripDomain(app.defaultDomain || "");
      const quickMatch =
        (defaultDomain && (normalizedQuery_includes(normalized, defaultDomain) || defaultDomain.includes(normalized)));

      // Fetch branches + domains in parallel regardless (needed for full match check)
      const [branches, { branchMap, rootDomains }] = await Promise.all([
        listAllBranches(client, app.appId).catch(() => []),
        getDomainAssociations(client, app.appId),
      ]);

      if (!matchByDomain(app, branches, rootDomains, normalized)) return [];
      console.log(`[Amplify] Match: appId=${app.appId} region=${region}`);
      return fetchAppDetails(client, account, region, app, branchMap, branches);
    })
  );

  return appResults.flat();
}

function normalizedQuery_includes(normalized, defaultDomain) {
  return normalized.includes(defaultDomain);
}

function fetchAppDetails(client, account, region, app, branchMap, branches) {
  if (!branches) branches = [];
  if (branches.length === 0) {
    return [{
      accountName: account.name,
      region,
      appId:       app.appId,
      appName:     app.name,
      githubUrl:   app.repository || null,
      branch:      null,
      domain:      app.defaultDomain ? `https://${app.defaultDomain}` : null,
      consoleUrl:  `https://${region}.console.aws.amazon.com/amplify/apps/${app.appId}/overview`,
    }];
  }

  return branches.map((branch) => ({
    accountName: account.name,
    region,
    appId:       app.appId,
    appName:     app.name,
    githubUrl:   app.repository || null,
    branch:      branch.branchName,
    domain:      branchMap[branch.branchName] || (app.defaultDomain ? `https://${branch.branchName}.${app.defaultDomain}` : null),
    consoleUrl:  `https://${region}.console.aws.amazon.com/amplify/apps/${app.appId}/overview`,
  }));
}

function matchByDomain(app, branches, rootDomains, normalized) {
  const defaultDomain = stripDomain(app.defaultDomain || "");
  if (defaultDomain && (normalized.includes(defaultDomain) || defaultDomain.includes(normalized))) return true;

  for (const branch of branches) {
    if (stripDomain(`${branch.branchName}.${app.defaultDomain}`) === normalized) return true;
  }

  for (const cd of rootDomains) {
    if (cd === normalized || normalized.endsWith(`.${cd}`) || cd.endsWith(`.${normalized}`)) return true;
  }

  return false;
}

// ── AWS API helpers ──────────────────────────────────────────────────────────

async function listAllApps(client) {
  const apps = [];
  let nextToken;
  do {
    const res = await client.send(new ListAppsCommand({ nextToken, maxResults: 100 }));
    apps.push(...(res.apps || []));
    nextToken = res.nextToken;
  } while (nextToken);
  return apps;
}

async function listAllBranches(client, appId) {
  const branches = [];
  let nextToken;
  do {
    const res = await client.send(new ListBranchesCommand({ appId, nextToken, maxResults: 50 }));
    branches.push(...(res.branches || []));
    nextToken = res.nextToken;
  } while (nextToken);
  return branches;
}

async function getDomainAssociations(client, appId) {
  const branchMap   = {};
  const rootDomains = [];
  try {
    let nextToken;
    do {
      const res = await client.send(new ListDomainAssociationsCommand({ appId, nextToken, maxResults: 50 }));
      for (const da of res.domainAssociations || []) {
        const root = stripDomain(da.domainName || "");
        if (root) rootDomains.push(root);
        for (const sub of da.subDomains || []) {
          const branchName = sub.subDomainSetting?.branchName;
          const prefix     = sub.subDomainSetting?.prefix;
          if (!branchName) continue;
          if (prefix === "" || prefix === undefined) {
            branchMap[branchName] = `https://${root}`;
          } else if (!branchMap[branchName]) {
            branchMap[branchName] = `https://${prefix}.${root}`;
          }
        }
      }
      nextToken = res.nextToken;
    } while (nextToken);
  } catch (_) {}
  return { branchMap, rootDomains };
}

module.exports = { searchAmplify };