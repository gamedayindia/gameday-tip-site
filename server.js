/**
 * Tip Site — Express server
 *
 * Payment flow:
 *   1. Viewer scans UPI QR → pays on Google Pay / PhonePe / etc.
 *   2. Viewer fills name + message → clicks "Send Alert"
 *   3. Server creates a PENDING tip and returns tipId
 *   4. Viewer's page shows "Waiting for confirmation…" and polls /api/tip-status/:id
 *   5. Streamer sees Google Pay notification on iPhone → opens /admin
 *   6. Streamer taps ✅ Approve → alerts fire instantly, viewer sees success
 *      OR taps ❌ Reject → viewer sees payment-failed message
 */

require('dotenv').config();
const express     = require('express');
const axios       = require('axios');
const path        = require('path');
const fs          = require('fs');
const crypto      = require('crypto');
const { MongoClient } = require('mongodb');

const app = express();

// ─── Env vars ──────────────────────────────────────────────────────────────
const {
  SE_CHANNEL_ID,
  SE_JWT_TOKEN,
  STREAMLABS_ACCESS_TOKEN,
  ADMIN_PASSWORD = 'gameday2024',   // ← change this in Render env vars!
  MONGODB_URI,
  PORT = 3000,
} = process.env;

// ─── Stream config (auto-updated by scraping the public /live page) ────────
const YT_LIVE_URLS = [
  'https://www.youtube.com/@GAMEDAYHINDIGAMING/live',
  'https://www.youtube.com/channel/UCu5LMkQhZdVlfNnoBso-nfg/live',
];
let streamConfig = { ytVideoId: '', checkedAt: 0, status: 'starting', error: '' };

async function fetchLivePage(url) {
  const r = await axios.get(url, {
    timeout: 12000,
    maxRedirects: 5,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9',
      // Skips YouTube's cookie-consent page, which datacenter IPs often get
      'Cookie': 'CONSENT=YES+cb; SOCS=CAI',
    },
  });
  return String(r.data || '');
}

async function pollYoutubeLive() {
  streamConfig.checkedAt = Date.now();
  let lastErr = '';
  for (const url of YT_LIVE_URLS) {
    try {
      const html = await fetchLivePage(url);

      if (/consent\.youtube\.com|before you continue to youtube/i.test(html)) {
        lastErr = 'YouTube returned a consent page';
        continue;
      }

      const isLive = html.includes('"isLive":true') || html.includes('"liveBroadcastContent":"live"');
      if (!isLive) {
        if (streamConfig.ytVideoId) console.log('📴 YouTube stream ended — hiding embed');
        streamConfig.ytVideoId = '';
        streamConfig.status = 'offline';
        streamConfig.error = '';
        return;
      }

      let id = '';
      const canon = html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([^"&]{6,20})"/);
      if (canon) id = canon[1];
      else {
        const jm = html.match(/"videoId":"([a-zA-Z0-9_-]{11})"/);
        if (jm) id = jm[1];
      }
      if (id) {
        if (id !== streamConfig.ytVideoId) console.log(`📺 YouTube live detected: ${id}`);
        streamConfig.ytVideoId = id;
        streamConfig.status = 'live';
        streamConfig.error = '';
        return;
      }
      lastErr = 'Live page found but no video ID in it';
    } catch (err) {
      lastErr = err.message;
    }
  }
  // Every URL failed: keep the last known state, but record why
  streamConfig.status = 'error';
  streamConfig.error = lastErr;
  console.error('⚠️  YouTube live check failed:', lastErr);
}

// Poll immediately on startup, then every 60 seconds
pollYoutubeLive();
setInterval(pollYoutubeLive, 60 * 1000);

// ─── Startup check ─────────────────────────────────────────────────────────
console.log('\n── Tip Site starting up ──────────────────────────────');
console.log(`   StreamElements : ${SE_JWT_TOKEN            ? '✅ configured' : '⬜ not set'}`);
console.log(`   Streamlabs     : ${STREAMLABS_ACCESS_TOKEN ? '✅ configured' : '⬜ not set'}`);
console.log(`   Admin password : ${ADMIN_PASSWORD === 'gameday2024' ? '⚠️  using default — set ADMIN_PASSWORD in env!' : '✅ custom'}`);
console.log('──────────────────────────────────────────────────────\n');

// ─── Tip queue (in-memory) ─────────────────────────────────────────────────
// tipId → { id, name, message, amount, status, timestamp, alertsFired }
// status: 'pending' | 'approved' | 'rejected'
const tipQueue = new Map();

// ─── Donation history ──────────────────────────────────────────────────────
// In-memory cache (fast reads). MongoDB is the source of truth.
// { name, amount, message, timestamp }
const donationHistory = [];
const DONATIONS_FILE  = path.join(__dirname, 'donations.json'); // file fallback

// ─── MongoDB ───────────────────────────────────────────────────────────────
let _db = null; // set once connected

async function connectDB() {
  if (!MONGODB_URI) {
    console.log('⚠️  MONGODB_URI not set — using file fallback');
    loadFromFile();
    return;
  }
  try {
    const client = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
    await client.connect();
    _db = client.db('gameday');
    console.log('✅ MongoDB connected');
    // Load most recent 100 donations into memory
    const saved = await _db.collection('donations')
      .find({}, { projection: { _id: 0 } })
      .sort({ timestamp: -1 })
      .limit(100)
      .toArray();
    donationHistory.push(...saved);
    console.log(`📂 Loaded ${donationHistory.length} donations from MongoDB`);
  } catch (err) {
    console.error('❌ MongoDB failed:', err.message, '— falling back to file');
    loadFromFile();
  }
}

function loadFromFile() {
  try {
    const saved = JSON.parse(fs.readFileSync(DONATIONS_FILE, 'utf8'));
    if (Array.isArray(saved)) donationHistory.push(...saved);
    console.log(`📂 Loaded ${donationHistory.length} donations from file`);
  } catch (_) {
    console.log('📂 No donations file — starting fresh');
  }
}

function saveToFile() {
  try { fs.writeFileSync(DONATIONS_FILE, JSON.stringify(donationHistory)); }
  catch (_) {}
}

// Record a new approved donation — write to Mongo (or file fallback)
async function recordDonation({ name, amount, message, timestamp }) {
  const doc = { name, amount, message, timestamp };
  donationHistory.unshift(doc);
  if (donationHistory.length > 100) donationHistory.pop();

  if (_db) {
    try { await _db.collection('donations').insertOne({ ...doc }); }
    catch (err) { console.error('⚠️  Mongo write error:', err.message); saveToFile(); }
  } else {
    saveToFile();
  }
}

// Keep old saveDonations() name so nothing else breaks
function saveDonations() { saveToFile(); }

// ─── Pre-approved amounts (from iOS Shortcut) ──────────────────────────────
// When a GPay/PhonePe notification fires BEFORE the viewer submits the form,
// we store the payment amount here for 5 minutes.
// When the form is submitted, we auto-approve instantly if the amount matches.
// { amount: number, timestamp: number }
const preApprovedAmounts = [];

function newTipId() {
  return crypto.randomBytes(8).toString('hex');
}

// Auto-clean tips older than 30 minutes
setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, tip] of tipQueue) {
    if (tip.timestamp < cutoff) tipQueue.delete(id);
  }
}, 5 * 60 * 1000);

// ─── Middleware ────────────────────────────────────────────────────────────
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─── Admin auth helper ─────────────────────────────────────────────────────
function requireAdmin(req, res, next) {
  const pw = req.headers['x-admin-password'] || req.query.pw;
  if (pw !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Wrong password' });
  }
  next();
}

// ─── Serve HTML ────────────────────────────────────────────────────────────
app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// helpers used by both GET /admin and the action routes
function escHtml(s) {
  return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
function fmtINR(n) { return '₹' + Number(n).toLocaleString('en-IN'); }
function agoStr(ts) {
  const s = Math.floor((Date.now()-ts)/1000);
  return s<60 ? s+'s ago' : s<3600 ? Math.floor(s/60)+'m ago' : Math.floor(s/3600)+'h ago';
}

function renderAdmin(res, { isAuth, wrongPw = false, msg = '' }) {
  const loginDisplay = isAuth ? 'none'  : 'flex';
  const panelDisplay = isAuth ? 'block' : 'none';
  const pw           = isAuth ? escHtml(ADMIN_PASSWORD) : '';

  let tipsHtml = '';
  let count    = 0;
  if (isAuth) {
    const pending = [...tipQueue.values()]
      .filter(t => t.status === 'pending')
      .sort((a,b) => a.timestamp - b.timestamp);
    count = pending.length;
    if (pending.length === 0) {
      tipsHtml = '<div class="empty"><div class="empty-ico">&#9989;</div><div class="empty-ttl">All clear!</div><p>No pending tips right now.</p></div>';
    } else {
      tipsHtml = pending.map(t =>
        `<div class="tip-card">` +
        `<div class="tip-top"><div><div class="tip-name">${escHtml(t.name)}</div><div class="tip-time">${agoStr(t.timestamp)}</div></div>` +
        `<div class="tip-amt">${fmtINR(t.amount)}</div></div>` +
        (t.message ? `<div class="tip-msg">&ldquo;${escHtml(t.message)}&rdquo;</div>` : '') +
        `<div class="tip-actions">` +
        `<form method="POST" action="/admin/approve/${escHtml(t.id)}?pw=${pw}" style="display:contents">` +
        `<button type="submit" class="tip-btn ok">&#9989; Approve</button></form>` +
        `<form method="POST" action="/admin/reject/${escHtml(t.id)}?pw=${pw}" style="display:contents">` +
        `<button type="submit" class="tip-btn no">&#10060; Reject</button></form>` +
        `</div></div>`
      ).join('');
    }
  }

  let msgBar = '';
  if (msg === 'approved') msgBar = '<div class="msg-bar ok">&#9989; Tip approved — alert fired!</div>';
  if (msg === 'approved0') msgBar = '<div class="msg-bar ok">&#9989; Tip approved (no alert platform configured)</div>';
  if (msg === 'rejected')  msgBar = '<div class="msg-bar no">&#10060; Tip rejected</div>';
  if (msg === 'notfound')  msgBar = '<div class="msg-bar no">&#9888;&#65039; Tip not found (may have expired)</div>';

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>GameDay Admin</title>
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;600;700;800&display=swap" rel="stylesheet">
<style>
:root{--bg:#05070E;--surface:#0D1117;--card:#121820;--border:rgba(255,255,255,.08);--border2:rgba(255,255,255,.12);--red:#FF1A2E;--cyan:#00C8FF;--green:#00E676;--text:#F0F4FF;--text2:#8899BB;--muted:#445566}
*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
body{font-family:'Space Grotesk',system-ui,sans-serif;background:var(--bg);color:var(--text);min-height:100dvh;overflow-x:hidden}
.topbar{position:sticky;top:0;z-index:100;background:rgba(5,7,14,.95);border-bottom:1px solid var(--border);padding:14px 20px;display:flex;align-items:center;justify-content:space-between}
.logo{display:flex;align-items:center;gap:10px;font-size:17px;font-weight:800}
.dot{width:10px;height:10px;border-radius:50%;background:var(--red);box-shadow:0 0 8px var(--red);animation:pulse 2s ease-in-out infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.4}}
.badge{font-size:12px;font-weight:700;background:var(--red);color:#fff;padding:3px 10px;border-radius:20px}
.badge.zero{background:var(--surface);color:var(--muted)}
.msg-bar{padding:12px 20px;font-size:14px;font-weight:700;text-align:center}
.msg-bar.ok{background:rgba(0,230,118,.12);color:var(--green);border-bottom:1px solid rgba(0,230,118,.2)}
.msg-bar.no{background:rgba(255,26,46,.10);color:var(--red);border-bottom:1px solid rgba(255,26,46,.2)}
.login-wrap{display:${loginDisplay};flex-direction:column;align-items:center;justify-content:center;min-height:calc(100dvh - 56px);padding:32px 24px;text-align:center}
.login-icon{width:72px;height:72px;border-radius:20px;background:linear-gradient(135deg,var(--red),#c0001a);display:flex;align-items:center;justify-content:center;margin:0 auto 24px;font-size:32px;box-shadow:0 8px 32px rgba(255,26,46,.35)}
.login-title{font-size:26px;font-weight:800;margin-bottom:8px;background:linear-gradient(90deg,#fff 60%,var(--cyan));-webkit-background-clip:text;-webkit-text-fill-color:transparent}
.login-sub{font-size:14px;color:var(--text2);margin-bottom:28px;line-height:1.6}
.login-form{width:100%;max-width:320px;display:flex;flex-direction:column;gap:12px}
.pw-input{background:var(--surface);border:1.5px solid var(--border2);border-radius:14px;padding:15px 18px;font-size:17px;font-family:inherit;color:var(--text);text-align:center;outline:none;width:100%}
.pw-input:focus{border-color:var(--cyan)}
.unlock-btn{background:var(--red);color:#fff;border:none;border-radius:14px;padding:16px;font-size:16px;font-weight:700;font-family:inherit;cursor:pointer;width:100%}
.unlock-btn:active{opacity:.8}
.login-err{font-size:13px;color:var(--red);min-height:18px;text-align:center}
.panel-wrap{display:${panelDisplay};flex-direction:column}
.sec-header{padding:20px 20px 10px;display:flex;align-items:center;justify-content:space-between}
.sec-title{font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:.08em;color:var(--text2)}
.refresh-link{background:none;border:1.5px solid var(--border2);border-radius:8px;padding:5px 12px;color:var(--text2);font-size:12px;font-family:inherit;text-decoration:none;display:inline-block}
.tips-list{padding:0 16px;display:flex;flex-direction:column;gap:12px}
.tip-card{background:var(--card);border:1.5px solid var(--border2);border-radius:18px;overflow:hidden}
.tip-top{padding:16px 18px 12px;display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.tip-name{font-size:17px;font-weight:800;margin-bottom:3px}
.tip-time{font-size:12px;color:var(--muted)}
.tip-amt{background:rgba(0,200,255,.12);border:1.5px solid rgba(0,200,255,.25);border-radius:10px;padding:6px 14px;font-size:20px;font-weight:800;color:var(--cyan);white-space:nowrap;flex-shrink:0}
.tip-msg{padding:0 18px 12px;font-size:14px;color:var(--text2);font-style:italic}
.tip-actions{display:grid;grid-template-columns:1fr 1fr;border-top:1px solid var(--border)}
.tip-btn{border:none;background:none;padding:16px;font-size:15px;font-weight:700;font-family:inherit;cursor:pointer;width:100%;display:block}
.tip-btn.ok{color:var(--green);border-right:1px solid var(--border)}
.tip-btn.no{color:var(--red)}
.tip-btn:active{opacity:.7}
.empty{text-align:center;padding:60px 24px;color:var(--text2)}
.empty-ico{font-size:48px;margin-bottom:14px}
.empty-ttl{font-size:18px;font-weight:700;color:var(--text);margin-bottom:8px}
.signout{text-align:center;padding:28px 20px 8px}
.signout a{color:var(--muted);font-size:13px;text-decoration:underline}
</style>
</head>
<body>
<div class="topbar">
  <div class="logo"><div class="dot"></div>GameDay Admin</div>
  <div class="badge${count === 0 ? ' zero' : ''}">${count}</div>
</div>

${msgBar}

<div class="login-wrap">
  <div class="login-icon">&#128272;</div>
  <div class="login-title">Admin Access</div>
  <p class="login-sub">Enter your GameDay admin password<br>to manage tip confirmations.</p>
  <form class="login-form" action="/admin" method="GET">
    <input class="pw-input" type="password" name="pw" placeholder="Enter admin password" autocomplete="current-password" autocorrect="off" autocapitalize="none" autofocus>
    <button class="unlock-btn" type="submit">Unlock &#8594;</button>
  </form>
  <div class="login-err">${wrongPw ? '&#10060; Wrong password. Try again.' : ''}</div>
</div>

<div class="panel-wrap">
  <div class="sec-header">
    <span class="sec-title">Pending Tips</span>
    <a class="refresh-link" href="/admin?pw=${pw}">&#8635; Refresh</a>
  </div>
  <div class="tips-list">${tipsHtml}</div>
  <div class="signout"><a href="/admin">Sign out</a></div>
</div>
</body>
</html>`);
}

app.get('/admin', (req, res) => {
  const isAuth  = !!(req.query.pw && req.query.pw === ADMIN_PASSWORD);
  const wrongPw = !!(req.query.pw && !isAuth);
  const msg     = req.query.msg || '';
  renderAdmin(res, { isAuth, wrongPw, msg });
});

// ─── Alert helpers ─────────────────────────────────────────────────────────
async function alertStreamElements({ donorName, amountINR, message }) {
  if (!SE_JWT_TOKEN || !SE_CHANNEL_ID) return false;
  try {
    const seRes = await axios.post(
      `https://api.streamelements.com/kappa/v2/tips/${SE_CHANNEL_ID}`,
      {
        user:     { username: donorName, email: 'tip@gameday.live' },
        amount:   amountINR,
        currency: 'INR',
        message,
        // SE_IMPORTED=false in Render env vars → send as a live (non-imported) tip
        imported: process.env.SE_IMPORTED !== 'false',
      },
      { headers: { 'Authorization': `Bearer ${SE_JWT_TOKEN}` } }
    );
    const d = seRes.data || {};
    console.log(`🔔 StreamElements alert fired — ₹${amountINR} from ${donorName}`);
    console.log(`   SE reply: HTTP ${seRes.status} | id=${d._id || '-'} | status=${d.status || '-'} | approved=${d.approved || '-'} | channel=${d.channel || '-'} | provider=${d.provider || '-'} | imported=${process.env.SE_IMPORTED !== 'false'}`);
    // Diagnostic: ask StreamElements whether it can see the tip + its activity
    try {
      const H = { headers: { 'Authorization': `Bearer ${SE_JWT_TOKEN}` }, timeout: 8000 };
      if (d._id) {
        const one = await axios.get(`https://api.streamelements.com/kappa/v2/tips/${SE_CHANNEL_ID}/${d._id}`, H);
        const t = one.data || {};
        console.log(`   SE check tip: found=${!!t._id} approved=${t.approved} status=${t.status} amount=${t.donation && t.donation.amount} ${t.donation && t.donation.currency}`);
      }
      const act = await axios.get(`https://api.streamelements.com/kappa/v2/activities/${SE_CHANNEL_ID}?limit=5&types=tip`, H);
      const list = Array.isArray(act.data) ? act.data : (act.data && act.data.activities) || [];
      console.log(`   SE activity feed (tips): ${list.length} recent | newest=${list[0] ? (list[0].data && list[0].data.username) + ' ' + (list[0].data && list[0].data.amount) + ' @' + list[0].createdAt : 'none'} | has_this_tip=${list.some(a => a.activityId === d._id || (a.data && a.data.tipId === d._id))}`);
    } catch (e) {
      console.log('   SE check failed:', (e.response && e.response.status) || '', JSON.stringify((e.response && e.response.data) || e.message).slice(0, 200));
    }
    return true;
  } catch (err) {
    console.error('❌ StreamElements error:', err?.response?.data || err.message);
    return false;
  }
}

async function alertStreamlabs({ donorName, amountINR, message }) {
  if (!STREAMLABS_ACCESS_TOKEN) return false;
  try {
    const params = new URLSearchParams({
      name:         donorName,
      message:      message || ' ',
      identifier:   'tip@gameday.live',
      amount:       amountINR.toString(),
      currency:     'INR',
      skip_alert:   'false',
      access_token: STREAMLABS_ACCESS_TOKEN,
    });
    await axios.post(
      'https://streamlabs.com/api/v1.0/donations',
      params.toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );
    console.log(`🔔 Streamlabs alert fired — ₹${amountINR} from ${donorName}`);
    return true;
  } catch (err) {
    console.error('❌ Streamlabs error:', err?.response?.data || err.message);
    return false;
  }
}

// ─── POST /admin/approve/:id  &  POST /admin/reject/:id ───────────────────
// Plain HTML form submissions from the admin panel — no JS needed.
app.post('/admin/approve/:id', async (req, res) => {
  const pw = req.query.pw || req.body?.pw || '';
  if (!pw || pw !== ADMIN_PASSWORD) return res.status(401).send('Unauthorized');
  const tip = tipQueue.get(req.params.id);
  const redirect = `/admin?pw=${encodeURIComponent(ADMIN_PASSWORD)}`;
  if (!tip || tip.status !== 'pending') {
    return res.redirect(redirect + '&msg=notfound');
  }
  tip.status = 'processing';
  const [seFired, slFired] = await Promise.all([
    alertStreamElements({ donorName: tip.name, amountINR: tip.amount, message: tip.message }),
    alertStreamlabs({ donorName: tip.name, amountINR: tip.amount, message: tip.message }),
  ]);
  tip.alertsFired = (seFired ? 1 : 0) + (slFired ? 1 : 0);
  tip.status = 'approved';
  await recordDonation({ name: tip.name, amount: tip.amount, message: tip.message, timestamp: tip.timestamp });
  console.log(`\n✅ Tip approved: ₹${tip.amount} from ${tip.name} — alerts fired: ${tip.alertsFired}`);
  return res.redirect(redirect + (tip.alertsFired > 0 ? '&msg=approved' : '&msg=approved0'));
});

app.post('/admin/reject/:id', (req, res) => {
  const pw = req.query.pw || req.body?.pw || '';
  if (!pw || pw !== ADMIN_PASSWORD) return res.status(401).send('Unauthorized');
  const tip = tipQueue.get(req.params.id);
  const redirect = `/admin?pw=${encodeURIComponent(ADMIN_PASSWORD)}`;
  if (!tip || tip.status !== 'pending') {
    return res.redirect(redirect + '&msg=notfound');
  }
  tip.status = 'rejected';
  console.log(`\n❌ Tip rejected: ₹${tip.amount} from ${tip.name}`);
  return res.redirect(redirect + '&msg=rejected');
});

// ─── POST /confirm-tip ─────────────────────────────────────────────────────
// Viewer submits → creates a PENDING tip, returns tipId for polling.
// Alert does NOT fire here — it fires only when the streamer approves.
app.post('/confirm-tip', (req, res) => {
  const { name, message, amount } = req.body;

  const donorName = (name || 'Anonymous').substring(0, 50).trim();
  const tipMsg    = (message || '').substring(0, 200).trim();
  const amountINR = Number(amount) || 0;

  if (amountINR < 1) {
    return res.status(400).json({ error: 'Invalid amount' });
  }

  const tipId = newTipId();
  tipQueue.set(tipId, {
    id:          tipId,
    name:        donorName,
    message:     tipMsg,
    amount:      amountINR,
    status:      'pending',
    timestamp:   Date.now(),
    alertsFired: 0,
  });

  console.log(`\n⏳ Tip pending: ₹${amountINR} from ${donorName} [${tipId}]`);

  // ── Auto-approve if GPay notification already arrived (pre-approved) ──────
  const now = Date.now();
  const preIdx = preApprovedAmounts.findIndex(
    p => p.amount === amountINR && (now - p.timestamp) < 5 * 60 * 1000
  );
  if (preIdx >= 0) {
    preApprovedAmounts.splice(preIdx, 1);
    const tipRef = tipQueue.get(tipId);
    tipRef.status = 'processing';
    // Fire alerts async — viewer's poll loop will see 'approved' on next tick
    Promise.all([
      alertStreamElements({ donorName, amountINR, message: tipMsg }),
      alertStreamlabs    ({ donorName, amountINR, message: tipMsg }),
    ]).then(([seFired, slFired]) => {
      tipRef.alertsFired = (seFired ? 1 : 0) + (slFired ? 1 : 0);
      tipRef.status = 'approved';
      recordDonation({ name: donorName, amount: amountINR, message: tipMsg, timestamp: tipRef.timestamp });
      console.log(`\n🤖 Auto-approved via pre-auth: ₹${amountINR} from ${donorName}`);
    });
  }

  res.json({ ok: true, tipId, status: 'pending' });
});

// ─── GET /api/tip-status/:id ───────────────────────────────────────────────
// Viewer's page polls this every 3 seconds waiting for approval.
app.get('/api/tip-status/:id', (req, res) => {
  const tip = tipQueue.get(req.params.id);
  if (!tip) return res.status(404).json({ error: 'Tip not found or expired' });
  res.json({
    status:      tip.status,       // 'pending' | 'approved' | 'rejected'
    alertsFired: tip.alertsFired,
  });
});

// ─── GET /api/admin/tips ───────────────────────────────────────────────────
// Admin panel fetches all pending tips.
app.get('/api/admin/tips', requireAdmin, (_req, res) => {
  const pending = [...tipQueue.values()]
    .filter(t => t.status === 'pending')
    .sort((a, b) => a.timestamp - b.timestamp)
    .map(t => ({
      id:        t.id,
      name:      t.name,
      message:   t.message,
      amount:    t.amount,
      timestamp: t.timestamp,
    }));
  res.json({ tips: pending, total: tipQueue.size });
});

// ─── POST /api/admin/approve/:id  (kept for backwards compat / future use) ──
app.post('/api/admin/approve/:id', requireAdmin, async (req, res) => {
  const tip = tipQueue.get(req.params.id);
  if (!tip || tip.status !== 'pending') return res.status(404).json({ error: 'Not found or already processed' });
  tip.status = 'processing';
  const [seFired, slFired] = await Promise.all([
    alertStreamElements({ donorName: tip.name, amountINR: tip.amount, message: tip.message }),
    alertStreamlabs    ({ donorName: tip.name, amountINR: tip.amount, message: tip.message }),
  ]);
  tip.alertsFired = (seFired ? 1 : 0) + (slFired ? 1 : 0);
  tip.status = 'approved';
  await recordDonation({ name: tip.name, amount: tip.amount, message: tip.message, timestamp: tip.timestamp });
  setTimeout(() => tipQueue.delete(tip.id), 5 * 60 * 1000);
  res.json({ ok: true, alertsFired: tip.alertsFired });
});

app.post('/api/admin/reject/:id', requireAdmin, (req, res) => {
  const tip = tipQueue.get(req.params.id);
  if (!tip) return res.status(404).json({ error: 'Tip not found' });
  tip.status = 'rejected';
  setTimeout(() => tipQueue.delete(tip.id), 2 * 60 * 1000);
  res.json({ ok: true });
});

// ─── POST /api/auto-approve ───────────────────────────────────────────────
// Called by the iOS Shortcut on your iPhone when GPay / PhonePe / Paytm
// sends a payment-received notification.
//
// The shortcut POSTs the raw notification text; this endpoint:
//   1. Parses the ₹ amount from the text
//   2. Finds the oldest pending tip with that exact amount
//   3. Fires the stream alerts and marks it approved
//
// If no matching tip is in the queue yet (notification arrived before the
// viewer submitted the form), the amount is queued for 5 minutes and the
// tip is auto-approved the moment the form is submitted.

function extractAmountFromText(text) {
  if (!text) return null;
  // ₹500  |  ₹ 1,000  |  ₹500.00
  let m = text.match(/₹\s*([\d,]+(?:\.\d{1,2})?)/);
  if (!m) m = text.match(/(?:Rs\.?|INR)\s*([\d,]+(?:\.\d{1,2})?)/i);
  if (!m) return null;
  return Math.round(parseFloat(m[1].replace(/,/g, '')));
}

app.post('/api/auto-approve', async (req, res) => {
  const pw = req.query.pw || req.body?.pw || '';
  if (!pw || pw !== ADMIN_PASSWORD) return res.status(401).json({ error: 'Unauthorized' });

  // Amount can come in as ?amount=500 or in the JSON body as { text: "...gpay msg..." }
  let amount = null;
  if (req.query.amount) {
    amount = Math.round(Number(req.query.amount));
  } else if (req.body?.amount) {
    amount = Math.round(Number(req.body.amount));
  } else if (req.body?.text) {
    amount = extractAmountFromText(req.body.text);
  }

  if (!amount || amount < 1) {
    console.log('⚠️  Auto-approve: could not determine amount from:', req.body?.text);
    return res.status(400).json({ error: 'Could not determine amount', received: req.body?.text });
  }

  // Find oldest pending tip matching this amount
  const pending = [...tipQueue.values()]
    .filter(t => t.status === 'pending' && Math.round(t.amount) === amount)
    .sort((a, b) => a.timestamp - b.timestamp);

  if (pending.length > 0) {
    const tip = pending[0];
    tip.status = 'processing';
    const [seFired, slFired] = await Promise.all([
      alertStreamElements({ donorName: tip.name, amountINR: tip.amount, message: tip.message }),
      alertStreamlabs    ({ donorName: tip.name, amountINR: tip.amount, message: tip.message }),
    ]);
    tip.alertsFired = (seFired ? 1 : 0) + (slFired ? 1 : 0);
    tip.status = 'approved';
    await recordDonation({ name: tip.name, amount: tip.amount, message: tip.message, timestamp: tip.timestamp });
    console.log(`\n🤖 Auto-approved ₹${tip.amount} from ${tip.name} — alerts: ${tip.alertsFired}`);
    return res.json({ ok: true, approved: { name: tip.name, amount: tip.amount }, alertsFired: tip.alertsFired });
  }

  // No matching tip yet — GPay notification arrived before the viewer submitted
  // the form. Queue the amount for 5 minutes.
  const cutoff = Date.now() - 5 * 60 * 1000;
  // Remove expired pre-approvals
  for (let i = preApprovedAmounts.length - 1; i >= 0; i--) {
    if (preApprovedAmounts[i].timestamp < cutoff) preApprovedAmounts.splice(i, 1);
  }
  preApprovedAmounts.push({ amount, timestamp: Date.now() });
  console.log(`\n🕐 Pre-approved ₹${amount} — waiting up to 5 min for form submission`);
  return res.json({ ok: true, queued: true, amount, message: 'No pending tip yet — amount queued for 5 minutes' });
});

// ─── GET /api/donations ───────────────────────────────────────────────────
// Public — viewer page polls this for the ticker + leaderboard.
app.get('/api/donations', (_req, res) => {
  // Top donors: sum amounts per unique name, sort desc, top 10
  const totals = {};
  for (const d of donationHistory) {
    const key = d.name.toLowerCase();
    totals[key] = totals[key] || { name: d.name, total: 0 };
    totals[key].total += d.amount;
  }
  const topDonors = Object.values(totals)
    .sort((a, b) => b.total - a.total)
    .slice(0, 10);

  res.json({
    donations: donationHistory.slice(0, 50),  // most recent 50
    topDonors,
  });
});

// ─── GET /api/stream-config ───────────────────────────────────────────────
// Public — viewer page reads the current YouTube video ID.
app.get('/api/stream-config', (_req, res) => {
  res.json(streamConfig);
});

// ─── GET /api/health ──────────────────────────────────────────────────────
app.get('/api/health', (_req, res) => {
  res.json({
    seConfigured: !!(SE_JWT_TOKEN && SE_CHANNEL_ID),
    slConfigured: !!STREAMLABS_ACCESS_TOKEN,
    configured:   !!(( SE_JWT_TOKEN && SE_CHANNEL_ID) || STREAMLABS_ACCESS_TOKEN),
  });
});

// ─── GET /api/banners ──────────────────────────────────────────────────────
app.get('/api/banners', (_req, res) => {
  const bannersDir = path.join(__dirname, 'public', 'banners');
  try {
    const files = fs.readdirSync(bannersDir)
      .filter(f => /\.(jpg|jpeg|png|gif|webp)$/i.test(f))
      .sort()
      .map(f => `/banners/${f}`);
    res.json({ banners: files });
  } catch {
    res.json({ banners: [] });
  }
});

// ─── GET /api/latest-videos ───────────────────────────────────────────────
app.get('/api/latest-videos', async (_req, res) => {
  const CHANNEL_ID = 'UCu5LMkQhZdVlfNnoBso-nfg';
  try {
    const response = await axios.get(
      `https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL_ID}`,
      { timeout: 6000 }
    );
    const xml       = response.data;
    const videoIds  = [...xml.matchAll(/<yt:videoId>(.*?)<\/yt:videoId>/g)].map(m => m[1]);
    const allTitles = [...xml.matchAll(/<title>(.*?)<\/title>/gs)].map(m => m[1].trim());
    const titles    = allTitles.slice(1);
    const videos    = videoIds.slice(0, 5).map((id, i) => ({
      id,
      title:     titles[i] || 'Video',
      thumbnail: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
    }));
    res.json({ videos });
  } catch (err) {
    console.error('RSS fetch error:', err.message);
    res.json({ videos: [] });
  }
});

// ─── Start ─────────────────────────────────────────────────────────────────
connectDB().then(() => {
  app.listen(PORT, () => {
    console.log(`✅ Server running at http://localhost:${PORT}`);
    console.log(`   Admin panel   : http://localhost:${PORT}/admin\n`);
  });
});
