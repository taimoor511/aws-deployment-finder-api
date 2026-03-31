require("dotenv").config();
const express = require("express");
const jwt     = require("jsonwebtoken");
const { searchAmplifyApps } = require("./amplifyService");
const { searchEC2ByIP }     = require("./ec2Service");
const { searchALB }         = require("./albService");
const { searchLightsail }   = require("./lightsailService");

const app = express();
app.use(express.json());

// ── CORS ──────────────────────────────────────────────────────────────────────
app.use((req, res, next) => {
  const allowedOrigin = process.env.ALLOWED_ORIGIN;
  res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// ── CONFIG ────────────────────────────────────────────────────────────────────
const PORT       = process.env.PORT;
const PASSWORD   = process.env.PASSWORD;
const JWT_SECRET = process.env.JWT_SECRET;

if (!PASSWORD) {
  console.error("ERROR: PASSWORD is not set in .env — exiting.");
  process.exit(1);
}

// ── AUTH MIDDLEWARE ───────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  const authHeader = req.headers["authorization"];
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ success: false, error: "Unauthorized — no token provided" });
  }
  const token = authHeader.split(" ")[1];
  try {
    jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ success: false, error: "Unauthorized — invalid or expired token" });
  }
}

// ── PUBLIC ROUTES ─────────────────────────────────────────────────────────────

app.get("/health", (_req, res) => res.json({ status: "ok" }));

/**
 * POST /login
 * Body: { "password": "..." }
 * Returns JWT valid for 8 hours
 */
app.post("/login", (req, res) => {
  const { password } = req.body;
  if (!password) {
    return res.status(400).json({ success: false, error: "Password is required" });
  }
  if (password !== PASSWORD) {
    return res.status(401).json({ success: false, error: "Incorrect password" });
  }
  const token = jwt.sign({ authenticated: true }, JWT_SECRET, { expiresIn: "8h" });
  return res.json({ success: true, token, expiresIn: "8h" });
});

// ── PROTECTED ROUTES ──────────────────────────────────────────────────────────

/**
 * GET /amplifysearch?query=<github_url_or_domain>
 */
app.get("/amplifysearch", requireAuth, async (req, res) => {
  const { query } = req.query;
  if (!query) {
    return res.status(400).json({ success: false, error: "Missing required query param: query" });
  }
  try {
    const results = await searchAmplifyApps(query);
    return res.json({ success: true, query, total: results.length, results });
  } catch (err) {
    console.error("Amplify search error:", err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /ec2search?query=<public_ipv4_or_domain>
 *
 * Accepts:
 *   - Public IPv4 address:  54.123.45.67
 *   - Domain or subdomain:  api.cashcasino.gg
 *   - Full URL:             https://api.cashcasino.gg
 *
 * If a domain is provided, it is resolved via DNS to an IP first.
 */
app.get("/ec2search", requireAuth, async (req, res) => {
  const { query } = req.query;
  if (!query) {
    return res.status(400).json({
      success: false,
      error: "Missing required query param: query",
      examples: [
        "/ec2search?query=54.123.45.67",
        "/ec2search?query=api.cashcasino.gg",
        "/ec2search?query=https://api.cashcasino.gg",
      ],
    });
  }
  try {
    const results = await searchEC2ByIP(query.trim());
    return res.json({ success: true, query: query.trim(), total: results.length, results });
  } catch (err) {
    console.error("EC2 search error:", err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /albsearch?query=<domain_or_alb_dns>
 */
app.get("/albsearch", requireAuth, async (req, res) => {
  const { query } = req.query;
  if (!query) {
    return res.status(400).json({ success: false, error: "Missing required query param: query" });
  }
  try {
    const results = await searchALB(query.trim());
    return res.json({ success: true, query: query.trim(), total: results.length, results });
  } catch (err) {
    console.error("ALB search error:", err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});
/**
 * GET /lightsailsearch?query=<domain_subdomain_or_ip>
 *
 * Examples:
 *   /lightsailsearch?query=https://blog.gems.vip
 *   /lightsailsearch?query=blog.gems.vip
 *   /lightsailsearch?query=54.123.45.67
 */
app.get("/lightsailsearch", requireAuth, async (req, res) => {
  const { query } = req.query;
  if (!query) {
    return res.status(400).json({
      success: false,
      error: "Missing required query param: query",
      examples: [
        "/lightsailsearch?query=https://blog.gems.vip",
        "/lightsailsearch?query=blog.gems.vip",
        "/lightsailsearch?query=54.123.45.67",
      ],
    });
  }
  try {
    const results = await searchLightsail(query.trim());
    return res.json({ success: true, query: query.trim(), total: results.length, results });
  } catch (err) {
    console.error("Lightsail search error:", err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});
app.listen(PORT, () => {
  console.log(`Deployment Finder API running on http://localhost:${PORT}`);
});
