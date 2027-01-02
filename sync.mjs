// Bounty Hunters: pulls live clan data from Supercell's official API and saves data/clan.json,
// plus an upgrade feed (data/upgrades.json) made by comparing this run with the last one (data/items.json).
import { writeFileSync, readFileSync, mkdirSync } from "node:fs";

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
const isIp = s => /^(\d{1,3}\.){3}\d{1,3}$/.test(s) || (/^[0-9a-f:]+$/i.test(s) && s.includes(":"));
const mask = ip => ip.replace(/\d+$/, "x");

// This server's public IP, as seen from the internet (NOT the portal's "previous login" IP, which is a different machine).
async function myIp() {
  const urls = (process.env.IP_URLS || "https://checkip.amazonaws.com,https://api.ipify.org,https://icanhazip.com").split(",");
  for (const u of urls) {
    try { const t = (await (await fetch(u, { signal: AbortSignal.timeout(5000) })).text()).trim(); if (isIp(t)) return t; } catch {}
  }
  return "";
}

let LOGGED_IN = false;
async function login() {
  if (LOGGED_IN) return;
  const r = await portal("/login", { email: EMAIL, password: PASSWORD });
  if (r.status !== 200 || (r.j.status?.message && r.j.status.message !== "ok")) throw new Error("Developer login failed (HTTP " + r.status + "). Check the COC_EMAIL and COC_PASSWORD secrets.");
  LOGGED_IN = true;
}

// Make sure there is exactly one key of ours, allowed for this IP.
async function getKey(ip) {
  await login();
  const list = (await portal("/apikey/list", {})).j.keys || [];
  const ours = list.filter(k => k.name === KEY_NAME);
  const good = ip && ours.find(k => (k.cidrRanges || []).some(c => c === ip || c === ip + "/32"));
  for (const k of ours) if (k !== good) await portal("/apikey/revoke", { id: k.id });
  if (good) return good.key;
  const used = list.length - ours.filter(k => k !== good).length;
  if (used >= MAX_KEYS) throw new Error("The developer account already has " + used + " keys of its own. Delete some at developer.clashofclans.com.");
  const c = await portal("/apikey/create", { name: KEY_NAME, description: "Bounty Hunters clan site sync", cidrRanges: [ip || "203.0.113.1"], scopes: ["clash"] });
  if (!c.j.key?.key) throw new Error("Could not create an API key: " + (c.j.status?.message || "HTTP " + c.status));
  return c.j.key.key;
}

let KEY = "", healed = 0;
async function coc(path) {
  for (let t = 0; t < 3; t++) {
    const r = await fetch(API + path, { headers: { Authorization: "Bearer " + KEY, Accept: "application/json" } });
    if (r.ok) return r.json();
    const text = await r.text();
    // The key was made for a different IP than the one Supercell sees: read the real IP from the error and re-create the key.
    const m = r.status === 403 && /invalidIp/.test(text) && text.match(/from IP ([0-9a-f.:]+)/i);
    if (m && healed < 2) {
      healed++;
      console.log("Key was for the wrong IP. Re-creating it for", mask(m[1]));
      KEY = await getKey(m[1]);
      console.log("::add-mask::" + KEY);
      t = -1; continue;
    }
    if (r.status === 429 || r.status >= 500) { await new Promise(s => setTimeout(s, 2000 * (t + 1))); continue; }
    throw new Error(path.split("?")[0] + " -> HTTP " + r.status + " " + text.slice(0, 160));
  }
  throw new Error(path + " failed after retries");
}
const enc = t => "%23" + t.replace("#", "");
const ROLE = { leader: "Leader", coLeader: "Co-Leader", admin: "Elder", member: "Member" };
const HERO = { "Barbarian King": "king", "Archer Queen": "queen", "Minion Prince": "prince", "Grand Warden": "warden", "Royal Champion": "champion", "Dragon Duke": "duke" };


// ==DIFF-START==
// What counts as an "item": heroes, hero equipment, troops (incl. siege and pets) and spells, in both villages.
// Super troops are not items (they only copy a normal troop); they are tracked separately as "boosts".
function collectItems(p) {
  const items = {};
  const add = (cat, list) => {
    for (const x of list || []) {
      if (!x || typeof x.level !== "number" || !x.name) continue;
      items[(x.village === "builderBase" ? "bb" : "home") + "|" + cat + "|" + x.name] = x.level;
    }
  };
  add("hero", p.heroes);
  add("equip", p.heroEquipment);
  add("troop", (p.troops || []).filter(t => !t.superTroopIsActive));
  add("spell", p.spells);
  return items;
}
// troops, spells and pets for the "flip card" back side: [name, level, max level]
const PETS = new Set(["L.A.S.S.I", "Electro Owl", "Mighty Yak", "Unicorn", "Frosty", "Diggy", "Poison Lizard", "Phoenix", "Spirit Fox", "Angry Jelly", "Sneezy", "Greedy Raven"]);
function collectUnits(p) {
  const pick = list => (list || []).filter(x => x && x.name && typeof x.level === "number" && (!x.village || x.village === "home"));
  const row = x => [x.name, x.level, x.maxLevel || x.level];
  const SUPER = /^(Super |Sneaky Goblin|Inferno Dragon|Ice Hound|Rocket Balloon|.*Squad$)/;
  const troops = pick(p.troops).filter(x => x.superTroopIsActive === undefined && !SUPER.test(x.name));
  return { t: troops.filter(x => !PETS.has(x.name)).map(row), s: pick(p.spells).map(row), p: troops.filter(x => PETS.has(x.name)).map(row) };
}
const collectBoosts = p => (p.troops || []).filter(t => t.superTroopIsActive && t.name).map(t => t.name).sort();

// Compare one player's last snapshot with the new one. Returns a list of changes.
function diffPlayer(prev, cur, prevBoosts, curBoosts) {
  const ev = [];
  for (const k in cur) {
    const [v, cat, ...rest] = k.split("|");
    const item = rest.join("|");
    if (!(k in prev)) ev.push({ c: cat, v, i: item, k: "new", l: cur[k] });
    else if (cur[k] > prev[k]) ev.push({ c: cat, v, i: item, k: "up", f: prev[k], l: cur[k] });
  }
  for (const b of curBoosts) if (!prevBoosts.includes(b)) ev.push({ c: "boost", v: "home", i: b, k: "boost" });
  // A huge list at once means the data format changed, not real upgrades: treat it as a new baseline.
  return ev.length > 30 ? [] : ev;
}
// ==DIFF-END==
function readJson(path) { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } }
const DAY = 86400000, FEED_DAYS = 21, FEED_MAX = 400;

// ---- activity tracking: the game API has no "last seen", so we note when a player's own stats last changed ----
// Only things a player does themselves count (attacks, donating, war stars, upgrades). Trophies, defences and donations
// RECEIVED are ignored because they change while the player is offline.
function hashStr(t) { let h = 5381; for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0; return h; }
function activityParts(p, m, items) {
  const ach = (p.achievements || []).filter(a => a.name !== "Unbreakable").reduce((n, a) => n + (a.value || 0), 0);
  return [m.donations ?? 0, p.attackWins ?? 0, p.warStars ?? 0, p.expLevel ?? 0, p.builderBaseTrophies ?? p.versusTrophies ?? 0, ach, hashStr(JSON.stringify(items || {}))];
}
function activityChanged(prev, cur) {
  for (let i = 0; i < cur.length; i++) {
    if (i === 0 && cur[0] < prev[0]) continue;      // donations reset at the start of a season
    if (cur[i] !== prev[i]) return true;
  }
  return false;
}

const ip0 = await myIp();
console.log("Server IP:", ip0 ? mask(ip0) : "(unknown, will be read from the first error)");
KEY = await getKey(ip0);
console.log("::add-mask::" + KEY);
const clan = await coc("/clans/" + enc(CLAN));
const players = [], snaps = {}, parts = {}, units = {}, tots = {};
const achv = (p, n) => ((p.achievements || []).find(a => a.name === n) || {}).value || 0;
for (const m of clan.memberList || []) {
  let p = {};
  try { p = await coc("/players/" + enc(m.tag)); } catch (e) { console.warn("Skipped", m.tag, e.message); }
  if (p.tag) units[m.tag] = collectUnits(p);
  if (p.tag) tots[m.tag] = { g: achv(p, "Gold Grab"), e: achv(p, "Elixir Escapade"), d: achv(p, "Heroic Heist"), c: achv(p, "Games Champion") };
  if (p.tag) { snaps[m.tag] = { name: m.name, items: collectItems(p), boosts: collectBoosts(p) }; parts[m.tag] = activityParts(p, m, snaps[m.tag].items); }
  const heroes = {};
  for (const h of p.heroes || []) if (HERO[h.name] && (!h.village || h.village === "home")) heroes[HERO[h.name]] = h.level;
  players.push({
    tag: m.tag, name: m.name, role: ROLE[m.role] || "Member", th: p.townHallLevel || 0,
    aw: p.attackWins ?? 0, bt: p.builderBaseTrophies ?? p.versusTrophies ?? 0,
    trophies: m.trophies ?? p.trophies ?? 0, donated: m.donations ?? 0, received: m.donationsReceived ?? 0,
    league: (p.leagueTier || m.leagueTier || p.league || m.league || {}).name || "", heroes
  });
}
// ---- war: live lineup + attacks used, and a small history so we can count missed attacks ----
function cocTime(t) { const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)/.exec(t || ""); return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : ""; }
let war = null;
try {
  const w = await coc("/clans/" + enc(CLAN) + "/currentwar");
  if (w.state && w.state !== "notInWar") {
    const mem = (w.clan?.members || []).map(x => ({ tag: x.tag, name: x.name, pos: x.mapPosition, a: (x.attacks || []).map(a => [a.stars, Math.round(a.destructionPercentage)]) })).sort((a, b) => a.pos - b.pos);
    war = {
      state: w.state, size: w.teamSize, per: w.attacksPerMember || 2, opp: w.opponent?.name || "",
      prep: cocTime(w.preparationStartTime), start: cocTime(w.startTime), end: cocTime(w.endTime),
      stars: w.clan?.stars ?? 0, ostars: w.opponent?.stars ?? 0, at: new Date().toISOString(), members: mem,
      teamSize: w.teamSize, opponent: w.opponent?.name || "", endTime: w.endTime || ""
    };
  }
} catch {}
mkdirSync("data", { recursive: true });
{
  const wl = readJson("data/warlog.json") || { cur: null, wars: [] };
  if (!Array.isArray(wl.wars)) wl.wars = [];
  const snap = () => ({ key: war.end, end: war.end, opp: war.opp, size: war.size, per: war.per, m: Object.fromEntries(war.members.map(x => [x.tag, x.a.length])) });
  // ok=true only when we saw the war in its "ended" state, so the last attacks are certainly included
  function finalizeWar(c, ok) {
    if (!c) return;
    const i = wl.wars.findIndex(x => x.key === c.key);
    if (i >= 0) { if (ok && !wl.wars[i].ok) wl.wars[i] = { ...c, ok: true }; return; }
    wl.wars.unshift({ ...c, ok });
    wl.wars.length = Math.min(wl.wars.length, 20);
  }
  if (war && war.state === "inWar") { if (wl.cur && wl.cur.key !== war.end) finalizeWar(wl.cur, false); wl.cur = snap(); }
  else if (war && war.state === "warEnded") { if (wl.cur && wl.cur.key !== war.end) finalizeWar(wl.cur, false); finalizeWar(snap(), true); wl.cur = null; }
  else if (wl.cur) { finalizeWar(wl.cur, false); wl.cur = null; }
  writeFileSync("data/warlog.json", JSON.stringify(wl));
  // missed attacks over the last 10 fully-recorded wars (only members who were in the war lineup count)
  const st = {};
  for (const w of wl.wars.filter(x => x.ok).slice(0, 10)) for (const [tag, used] of Object.entries(w.m)) { const o = st[tag] || (st[tag] = { n: 0, a: 0, u: 0 }); o.n++; o.a += w.per; o.u += used; }
  for (const pl of players) { const o = st[pl.tag]; if (o) { pl.wn = o.n; pl.wa = o.a; pl.wm = o.a - o.u; } }
}

// ---- upgrade feed ----
const now = new Date().toISOString();
const prevSnap = readJson("data/items.json");
const prevAct = readJson("data/activity.json") || {};
const act = {};
for (const m of clan.memberList || []) {
  const o = prevAct[m.tag], c = parts[m.tag];
  if (!c) { if (o) act[m.tag] = o; continue; }                                   // fetch failed: keep what we knew
  if (!o || !Array.isArray(o.c)) act[m.tag] = { c, at: now, seen: false };       // first time we see them: baseline
  else if (activityChanged(o.c, c)) act[m.tag] = { c, at: now, seen: true };
  else act[m.tag] = { c, at: o.at, seen: !!o.seen };
}
for (const pl of players) { const a = act[pl.tag]; if (a) { pl.active = a.at; pl.seen = a.seen; } }
writeFileSync("data/activity.json", "{\n" + Object.keys(act).map(t => JSON.stringify(t) + ":" + JSON.stringify(act[t])).join(",\n") + "\n}\n");
const prevFeed = readJson("data/upgrades.json");
const events = [];
if (prevSnap && prevSnap.players) {
  for (const tag in snaps) {
    const old = prevSnap.players[tag];
    if (!old || !old.items || !Object.keys(snaps[tag].items).length) continue;   // new member or failed fetch: baseline only
    for (const e of diffPlayer(old.items, snaps[tag].items, old.boosts || [], snaps[tag].boosts)) events.push({ t: now, tag, n: snaps[tag].name, ...e });
  }
}
// keep the old snapshot for anyone whose data could not be fetched this time
const keep = {};
for (const m of clan.memberList || []) {
  const v = snaps[m.tag] && Object.keys(snaps[m.tag].items).length ? snaps[m.tag] : (prevSnap?.players?.[m.tag] || snaps[m.tag]);
  if (v) keep[m.tag] = v;
}
const cut = Date.now() - FEED_DAYS * DAY;
const feed = events.concat((prevFeed?.events || []).filter(e => Date.parse(e.t) >= cut)).slice(0, FEED_MAX);
writeFileSync("data/upgrades.json", JSON.stringify({ updated: now, events: feed }, null, 0).replace(/\},\{"t"/g, "},\n{\"t\""));
writeFileSync("data/items.json", "{\"updated\":\"" + now + "\",\"players\":{\n" + Object.keys(keep).map(t => JSON.stringify(t) + ":" + JSON.stringify(keep[t])).join(",\n") + "\n}}\n");
console.log("Upgrades found this run: " + events.length + (prevSnap ? "" : " (first run: baseline saved, nothing to compare yet)"));

writeFileSync("data/clan.json", JSON.stringify({ updated: new Date().toISOString(), clan: { name: clan.name, tag: clan.tag, level: clan.clanLevel, members: clan.members }, war, players }, null, 1));
let prevUnits = {};
try { prevUnits = JSON.parse(readFileSync("data/units.json", "utf8")).u || {}; } catch (e) {}
for (const m of clan.memberList || []) if (!units[m.tag] && prevUnits[m.tag]) units[m.tag] = prevUnits[m.tag];   // keep the last good copy if a player failed to load
writeFileSync("data/units.json", JSON.stringify({ updated: new Date().toISOString(), u: units }));
// ---- monthly totals: remember each player's lifetime totals at the start of every month so the site can show this month's gains ----
{
  const ist = new Date(Date.now() + 5.5 * 3600 * 1000), mk = ist.getUTCFullYear() + "-" + String(ist.getUTCMonth() + 1).padStart(2, "0");
  const mo = readJson("data/monthly.json") || { months: {} };
  mo.months = mo.months || {};
  const cur = mo.months[mk] || (mo.months[mk] = { base: {}, cur: {} });
  for (const tag of Object.keys(tots)) {
    if (!cur.base[tag]) cur.base[tag] = tots[tag];
    cur.cur[tag] = tots[tag];
  }
  cur.at = new Date().toISOString();
  for (const k of Object.keys(mo.months).sort().slice(0, -14)) delete mo.months[k];
  writeFileSync("data/monthly.json", JSON.stringify(mo));
}
console.log("Saved " + players.length + " members.");