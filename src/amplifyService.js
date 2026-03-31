const {
    AmplifyClient,
    ListAppsCommand,
    ListBranchesCommand,
    ListDomainAssociationsCommand,
  } = require("@aws-sdk/client-amplify");
  const { AMPLIFY_REGIONS } = require("./regions");
  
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
  
  function normalizeGitUrl(url) {
    return url.trim().toLowerCase().replace(/\.git$/, "").replace(/\/$/, "");
  }
  
  function stripDomain(url) {
    return url
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "")
      .replace(/\/$/, "");
  }
  
  function detectQueryType(query) {
    return query.trim().toLowerCase().includes("github.com") ? "github" : "domain";
  }
  
  async function listAllApps(client) {
    const apps = [];
    let nextToken;
    do {
      const cmd = new ListAppsCommand({ nextToken, maxResults: 100 });
      const response = await client.send(cmd);
      if (response.apps) apps.push(...response.apps);
      nextToken = response.nextToken;
    } while (nextToken);
    return apps;
  }
  
  async function listAllBranches(client, appId) {
    const branches = [];
    let nextToken;
    do {
      const cmd = new ListBranchesCommand({ appId, nextToken, maxResults: 50 });
      const response = await client.send(cmd);
      if (response.branches) branches.push(...response.branches);
      nextToken = response.nextToken;
    } while (nextToken);
    return branches;
  }
  
  /**
   * Fetch domain associations and return a map of:
   * branchName → custom domain URL (root domain preferred over subdomain)
   * Also returns a list of all root domains for matching.
   *
   * Example return:
   * {
   *   branchMap: { "prod": "https://cashcasino.gg", "dev": "https://dev.cashcasino.gg" },
   *   rootDomains: ["cashcasino.gg"]
   * }
   */
  async function getDomainAssociations(client, appId) {
    const branchMap = {};
    const rootDomains = [];
  
    try {
      let nextToken;
      do {
        const cmd = new ListDomainAssociationsCommand({ appId, nextToken, maxResults: 50 });
        const response = await client.send(cmd);
  
        for (const da of response.domainAssociations || []) {
          const root = stripDomain(da.domainName || "");
          if (root) rootDomains.push(root);
  
          for (const sub of da.subDomains || []) {
            const branchName = sub.subDomainSetting?.branchName;
            const prefix = sub.subDomainSetting?.prefix; // "" means root domain maps to this branch
  
            if (!branchName) continue;
  
            if (prefix === "" || prefix === undefined) {
              // Root domain e.g. cashcasino.gg → prod branch
              branchMap[branchName] = `https://${root}`;
            } else {
              // Subdomain e.g. dev.cashcasino.gg → dev branch
              // Only set if no root mapping exists yet for this branch
              if (!branchMap[branchName]) {
                branchMap[branchName] = `https://${prefix}.${root}`;
              }
            }
          }
        }
        nextToken = response.nextToken;
      } while (nextToken);
    } catch (_) {
      // No custom domains or no permission — silently skip
    }
  
    return { branchMap, rootDomains };
  }
  
  async function searchAmplifyApps(query) {
    const accounts = getAccounts();
    const queryType = detectQueryType(query);
    const normalizedQuery =
      queryType === "github" ? normalizeGitUrl(query) : stripDomain(query);
  
    console.log(`Search type: ${queryType} | query: "${normalizedQuery}"`);
  
    const tasks = [];
    for (const account of accounts) {
      for (const region of AMPLIFY_REGIONS) {
        tasks.push({ account, region });
      }
    }
  
    console.log(
      `Scanning ${accounts.length} account(s) x ${AMPLIFY_REGIONS.length} region(s) = ${tasks.length} combinations...`
    );
  
    const scanResults = await Promise.allSettled(
      tasks.map(({ account, region }) =>
        scanRegion(account, region, normalizedQuery, queryType)
      )
    );
  
    const matches = [];
    let errorCount = 0;
  
    for (const result of scanResults) {
      if (result.status === "fulfilled" && result.value.length > 0) {
        matches.push(...result.value);
      } else if (result.status === "rejected") {
        errorCount++;
      }
    }
  
    if (errorCount > 0) {
      console.warn(`${errorCount} region(s) returned errors (access denied or unavailable).`);
    }
  
    console.log(`Found ${matches.length} matching deployment(s).`);
    return matches;
  }
  
  async function scanRegion(account, region, normalizedQuery, queryType) {
    const client = new AmplifyClient({
      region,
      credentials: {
        accessKeyId: account.accessKeyId,
        secretAccessKey: account.secretAccessKey,
      },
    });
  
    let apps;
    try {
      apps = await listAllApps(client);
    } catch (err) {
      if (
        err.name === "UnauthorizedException" ||
        err.name === "AccessDeniedException" ||
        err.name === "UnrecognizedClientException" ||
        err.$metadata?.httpStatusCode === 403 ||
        err.$metadata?.httpStatusCode === 401
      ) {
        return [];
      }
      throw err;
    }
  
    const matches = [];
  
    for (const app of apps) {
      let branches = [];
      try {
        branches = await listAllBranches(client, app.appId);
      } catch (err) {
        console.error(
          `[branches ERROR] appId=${app.appId} account=${account.name} region=${region} | ${err.name}: ${err.message}`
        );
      }
  
      // Fetch real custom domain associations for every app
      const { branchMap, rootDomains } = await getDomainAssociations(client, app.appId);
  
      if (queryType === "github") {
        if (normalizeGitUrl(app.repository || "") !== normalizedQuery) continue;
      } else {
        const matched = matchByDomain(app, branches, rootDomains, normalizedQuery);
        if (!matched) continue;
      }
  
      console.log(`[match] appId=${app.appId} region=${region} branches=${branches.length} customDomains=${rootDomains.join(",") || "none"}`);
  
      if (branches.length > 0) {
        for (const branch of branches) {
          // Prefer custom domain for this branch, fall back to amplifyapp.com domain
          const customDomain = branchMap[branch.branchName] || null;
          const amplifyDomain = buildDomain(app, branch);
  
          matches.push({
            accountName: account.name,
            region,
            appId: app.appId,
            appName: app.name,
            githubUrl: app.repository || null,
            branch: branch.branchName,
            domain: customDomain || amplifyDomain,
            consoleUrl: `https://${region}.console.aws.amazon.com/amplify/apps/${app.appId}/overview`,
          });
        }
      } else {
        matches.push({
          accountName: account.name,
          region,
          appId: app.appId,
          appName: app.name,
          githubUrl: app.repository || null,
          branch: null,
          domain: app.defaultDomain ? `https://${app.defaultDomain}` : null,
          consoleUrl: `https://${region}.console.aws.amazon.com/amplify/apps/${app.appId}/overview`,
        });
      }
    }
  
    return matches;
  }
  
  /**
   * Match by domain — checks:
   * 1. app.defaultDomain          e.g. "dmxq5rdf2uzcj.amplifyapp.com"
   * 2. branch domains             e.g. "prod.dmxq5rdf2uzcj.amplifyapp.com"
   * 3. rootDomains[]              e.g. "cashcasino.gg", "gems.vip"
   */
  function matchByDomain(app, branches, rootDomains, normalizedQuery) {
    // 1. App default domain
    const defaultDomain = stripDomain(app.defaultDomain || "");
    if (defaultDomain && normalizedQuery.includes(defaultDomain)) return true;
    if (defaultDomain && defaultDomain.includes(normalizedQuery)) return true;
  
    // 2. Branch-specific amplifyapp.com domains
    for (const branch of branches) {
      const branchDomain = `${branch.branchName}.${app.defaultDomain}`;
      if (stripDomain(branchDomain) === normalizedQuery) return true;
    }
  
    // 3. Custom root domains + subdomains
    for (const cd of rootDomains) {
      if (
        cd === normalizedQuery ||                      // cashcasino.gg == cashcasino.gg
        normalizedQuery.endsWith(`.${cd}`) ||          // launch.cashcasino.gg ends with .cashcasino.gg
        cd.endsWith(`.${normalizedQuery}`)             // www.cashcasino.gg ends with .cashcasino.gg
      ) {
        return true;
      }
    }
  
    return false;
  }
  
  function buildDomain(app, branch) {
    if (!app.defaultDomain) return null;
    return `https://${branch.branchName}.${app.defaultDomain}`;
  }
  
  module.exports = { searchAmplifyApps };
