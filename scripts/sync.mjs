// Bounty Hunters: pulls live clan data from Supercell's official API and saves data/clan.json
import { writeFileSync, mkdirSync } from "node:fs";

const PORTAL = process.env.COC_PORTAL || "https://developer.clashofclans.com/api";
const API = process.env.COC_API || "https://api.clashofclans.com/v1";
const CLAN = (process.env.CLAN_TAG || "#2PRGQJPYJ").toUpperCase();
const EMAIL = process.env.COC_EMAIL, PASSWORD = process.env.COC_PASSWORD;
const KEY_NAME = "bounty-hunters-site", MAX_KEYS = 10;
if (!EMAIL || !PASSWORD) { console.error("COC_EMAIL and COC_PASSWORD secrets are missing."); process.exit(1); }

const jar = new Map();
const cookies = () => [...jar].map(([k, v]) => k + "=" + v).join("; ");
async function portal(path, body) {
  const r = await fetch(PORTAL + path, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookies() }, body: JSON.stringify(body) });
  for (const c of r.headers.getSetCookie?.() || []) { const [kv] = c.split(";"); const i = kv.indexOf("="); jar.set(kv.slice(0, i).trim(), kv.slice(i + 1)); }
  let j = {}; try { j = await r.json(); } catch {}
  return { status: r.status, j };
}
const isIp = s => /^(\d{1,3}\.){3}\d{1,3}$/.test(s) || /^[0-9a-f:]+$/i.test(s) && s.includes(":");
async function myIp(login) {
  for (const f of ["ip", "ipAddress", "clientIp"]) if (login[f] && isIp(String(login[f]))) return String(login[f]);
  for (const w of ["auth", "developer", "session"]) for (const f of ["ip", "ipAddress", "prevLoginIp"]) { const v = login[w]?.[f]; if (v && isIp(String(v))) return String(v); }
  for (const u of ["https://checkip.amazonaws.com", "https://icanhazip.com", "https://api.ipify.org"]) {
    try { const t = (await (await fetch(u, { signal: AbortSignal.timeout(5000) })).text()).trim(); if (isIp(t)) return t; } catch {}
  }
  throw new Error("Could not work out this server's IP address.");
}

async function getKey() {
  const login = await portal("/login", { email: EMAIL, password: PASSWORD });
  if (login.status !== 200 || (login.j.status?.message && login.j.status.message !== "ok")) throw new Error("Developer login failed (HTTP " + login.status + "). Check the COC_EMAIL and COC_PASSWORD secrets.");
  const ip = await myIp(login.j);
  console.log("Server IP:", ip.replace(/\d+$/, "x"));
  const list = (await portal("/apikey/list", {})).j.keys || [];
  const ours = list.filter(k => k.name === KEY_NAME);
  const good = ours.find(k => (k.cidrRanges || []).some(c => c === ip || c === ip + "/32"));
  for (const k of ours) if (k !== good) await portal("/apikey/revoke", { id: k.id });
  if (good) return good.key;
  let used = list.length - ours.filter(k => k !== good).length;
  if (used >= MAX_KEYS) throw new Error("The developer account already has " + used + " keys of its own. Delete some at developer.clashofclans.com.");
  const c = await portal("/apikey/create", { name: KEY_NAME, description: "Bounty Hunters clan site sync", cidrRanges: [ip], scopes: ["clash"] });
  if (!c.j.key?.key) throw new Error("Could not create an API key: " + (c.j.status?.message || "HTTP " + c.status));
  return c.j.key.key;
}

let KEY = "";
async function coc(path) {
  for (let t = 0; t < 3; t++) {
    const r = await fetch(API + path, { headers: { Authorization: "Bearer " + KEY, Accept: "application/json" } });
    if (r.ok) return r.json();
    if (r.status === 429 || r.status >= 500) { await new Promise(s => setTimeout(s, 2000 * (t + 1))); continue; }
    throw new Error(path.split("?")[0] + " -> HTTP " + r.status + " " + (await r.text()).slice(0, 160));
  }
  throw new Error(path + " failed after retries");
}
const enc = t => "%23" + t.replace("#", "");
const ROLE = { leader: "Leader", coLeader: "Co-Leader", admin: "Elder", member: "Member" };
const HERO = { "Barbarian King": "king", "Archer Queen": "queen", "Minion Prince": "prince", "Grand Warden": "warden", "Royal Champion": "champion", "Dragon Duke": "duke" };

KEY = await getKey();
console.log("::add-mask::" + KEY);
const clan = await coc("/clans/" + enc(CLAN));
const players = [];
for (const m of clan.memberList || []) {
  let p = {};
  try { p = await coc("/players/" + enc(m.tag)); } catch (e) { console.warn("Skipped", m.tag, e.message); }
  const heroes = {};
  for (const h of p.heroes || []) if (HERO[h.name] && (!h.village || h.village === "home")) heroes[HERO[h.name]] = h.level;
  players.push({
    tag: m.tag, name: m.name, role: ROLE[m.role] || "Member", th: p.townHallLevel || 0,
    trophies: m.trophies ?? p.trophies ?? 0, donated: m.donations ?? 0, received: m.donationsReceived ?? 0,
    league: (p.leagueTier || m.leagueTier || p.league || m.league || {}).name || "", heroes
  });
}
let war = null;
try { const w = await coc("/clans/" + enc(CLAN) + "/currentwar"); if (w.state && w.state !== "notInWar") war = { state: w.state, teamSize: w.teamSize, opponent: w.opponent?.name || "", endTime: w.endTime || "" }; } catch {}
mkdirSync("data", { recursive: true });
writeFileSync("data/clan.json", JSON.stringify({ updated: new Date().toISOString(), clan: { name: clan.name, tag: clan.tag, level: clan.clanLevel, members: clan.members }, war, players }, null, 1));
console.log("Saved " + players.length + " members.");
