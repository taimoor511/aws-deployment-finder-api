/**
 * Parse AWS accounts from AWS_ACCOUNTS env variable.
 * Format: [{"name":"quecko","accessKeyId":"xxx","secretAccessKey":"xxx"}]
 */
function getAccounts() {
  const raw = process.env.AWS_ACCOUNTS;
  if (!raw) throw new Error("AWS_ACCOUNTS is not set in .env");

  let accounts;
  try {
    accounts = JSON.parse(raw);
  } catch {
    throw new Error("AWS_ACCOUNTS must be valid JSON");
  }

  if (!Array.isArray(accounts) || accounts.length === 0) {
    throw new Error("AWS_ACCOUNTS must be a non-empty JSON array");
  }

  return accounts;
}

/**
 * Build AWS credentials object from an account entry.
 */
function getCredentials(account) {
  return {
    accessKeyId:     account.accessKeyId,
    secretAccessKey: account.secretAccessKey,
    ...(account.sessionToken ? { sessionToken: account.sessionToken } : {}),
  };
}

/**
 * Standard AWS error codes that mean "no access" — silently skip these regions.
 */
function isAccessError(err) {
  return (
    err.name === "UnauthorizedException"       ||
    err.name === "AccessDeniedException"        ||
    err.name === "UnrecognizedClientException"  ||
    err.name === "AuthFailure"                  ||
    err.name === "InvalidClientTokenId"         ||
    err.$metadata?.httpStatusCode === 401       ||
    err.$metadata?.httpStatusCode === 403
  );
}

module.exports = { getAccounts, getCredentials, isAccessError };