require("dotenv").config();
const express = require("express");
const jwt     = require("jsonwebtoken");

const { searchAmplify }   = require("./amplifyService");
const { searchEC2 }       = require("./ec2Service");
const { searchALB }       = require("./albService");
const { searchLightsail } = require("./lightsailService");

const app = express();
app.use(express.json());

// ── CORS ──────────────────────────────────────────────────────────────────────
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin",  process.env.ALLOWED_ORIGIN || "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// ── CONFIG ────────────────────────────────────────────────────────────────────
const PORT       = process.env.PORT       || 3000;
const PASSWORD   = process.env.PASSWORD;
const JWT_SECRET = process.env.JWT_SECRET || "change-me";

if (!PASSWORD) { console.error("ERROR: PASSWORD not set in .env"); process.exit(1); }

// ── AUTH ──────────────────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  const header = req.headers["authorization"];
  if (!header?.startsWith("Bearer ")) {
    return res.status(401).json({ success: false, error: "Unauthorized — no token" });
  }
  try {
    jwt.verify(header.split(" ")[1], JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ success: false, error: "Unauthorized — invalid or expired token" });
  }
}

// ── HELPERS ───────────────────────────────────────────────────────────────────
function requireQuery(req, res) {
  const { query } = req.query;
  if (!query) {
    res.status(400).json({ success: false, error: "Missing required query param: query" });
    return null;
  }
  return query.trim();
}

async function handle(res, fn) {
  try {
    const results = await fn();
    return res.json({ success: true, total: results.length, results });
  } catch (err) {
    console.error("Search error:", err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
}

// ── PUBLIC ────────────────────────────────────────────────────────────────────
app.get("/health", (_req, res) => res.json({ status: "ok" }));

app.post("/login", (req, res) => {
  const { password } = req.body;
  if (!password)           return res.status(400).json({ success: false, error: "Password required" });
  if (password !== PASSWORD) return res.status(401).json({ success: false, error: "Incorrect password" });
  const token = jwt.sign({ authenticated: true }, JWT_SECRET, { expiresIn: "8h" });
  return res.json({ success: true, token, expiresIn: "8h" });
});

// ── PROTECTED ─────────────────────────────────────────────────────────────────

// Amplify: GitHub URL or custom domain
app.get("/amplifysearch", requireAuth, (req, res) => {
  const query = requireQuery(req, res);
  if (!query) return;
  return handle(res, () => searchAmplify(query));
});

// EC2: public IPv4 or domain
app.get("/ec2search", requireAuth, (req, res) => {
  const query = requireQuery(req, res);
  if (!query) return;
  return handle(res, () => searchEC2(query));
});

// ALB: ALB DNS or custom domain
app.get("/albsearch", requireAuth, (req, res) => {
  const query = requireQuery(req, res);
  if (!query) return;
  return handle(res, () => searchALB(query));
});

// Lightsail: public IPv4 or domain
app.get("/lightsailsearch", requireAuth, (req, res) => {
  const query = requireQuery(req, res);
  if (!query) return;
  return handle(res, () => searchLightsail(query));
});

app.listen(PORT, () => {
  console.log(`Deployment Finder API → http://localhost:${PORT}`);
  console.log(`Amplify:   GET /amplifysearch?query=...`);
  console.log(`EC2:       GET /ec2search?query=...`);
  console.log(`ALB:       GET /albsearch?query=...`);
  console.log(`Lightsail: GET /lightsailsearch?query=...`);
});