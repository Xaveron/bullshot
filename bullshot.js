const { Wallet } = require('ethers');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

// ─── CONFIG (.env) ────────────────────────────────────────────────────────────
function loadEnv(file = path.join(__dirname, '.env')) {
  if (!fs.existsSync(file)) {
    console.error(`[!] ${file} not found. Copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  for (const line of fs.readFileSync(file, 'utf-8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (!m || line.trim().startsWith('#')) continue;
    let val = m[2];
    if (/^(['"]).*\1$/.test(val)) val = val.slice(1, -1);
    if (!(m[1] in process.env)) process.env[m[1]] = val;
  }
}

const list = v => (v || '').split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
const num = (v, def) => (Number.isFinite(Number(v)) && v !== '' ? Number(v) : def);

// "[600,700]" → [600, 700]; a single number "500" → [500, 500]
function range(v, def) {
  const nums = (v || '').replace(/[\[\]\s]/g, '').split(/[,;]/).filter(Boolean).map(Number);
  if (!nums.length || nums.some(n => !Number.isFinite(n) || n < 0)) return def;
  const [a, b = a] = nums;
  return [Math.min(a, b), Math.max(a, b)];
}

// Command-line flags override .env: --mode=5 --accounts=all → RUN_MODE / RUN_ACCOUNTS
for (const a of process.argv.slice(2)) {
  const m = a.match(/^--([a-z][a-z-]*)=(.*)$/i);
  if (m) process.env[`RUN_${m[1].replace(/-/g, '_').toUpperCase()}`] = m[2];
}

loadEnv();

// Timestamps in logs when not in an interactive terminal (server, log files).
// LOG_TIMESTAMPS=1 forces them on, 0 forces them off (pm2 adds its own).
const ts = process.env.LOG_TIMESTAMPS;
if (ts === '1' || (ts !== '0' && !process.stdout.isTTY)) {
  for (const k of ['log', 'error']) {
    const orig = console[k].bind(console);
    console[k] = (...args) => orig(`[${new Date().toLocaleString('sv-SE')}]`, ...args); // local time, YYYY-MM-DD HH:MM:SS
  }
}

const CFG = {
  baseUrl:     process.env.BASE_URL || 'https://gemapi.bullshot.io',
  refCode:     process.env.REF_CODE || '',
  keys:        list(process.env.PRIVATE_KEYS).map(k => (k.startsWith('0x') ? k : `0x${k}`)),
  usernames:   list(process.env.TWITTER_USERNAMES).map(u => u.replace(/^@/, '')),
  // Other socials for one-time quests (+300 GEMS and +0.1x multiplier each), same order as keys
  socials: Object.fromEntries(['facebook', 'instagram', 'tiktok'].map(p =>
    [p, list(process.env[`${p.toUpperCase()}_USERNAMES`]).map(u => u.replace(/^@/, ''))])),
  delay:       range(process.env.DELAY_MS, [3000, 8000]),
  acctDelay:   range(process.env.ACCOUNT_DELAY_MS, [2000, 6000]),
  minDuration: num(process.env.MIN_LOCATION_SECONDS, 600),
  locations:   list(process.env.MINING_LOCATIONS), // manual location priority; empty = auto (most GEMS per energy)
  // quick | standard | deep | auto (auto = most loot per energy; deep gives 2.8x loot for 1.8x energy)
  strategy:    (process.env.MINING_STRATEGY || 'auto').trim().toLowerCase(),
  useSpots:    process.env.MINING_SPOTS !== '0', // dig the richest free vein
  useGear:     process.env.MINING_GEAR !== '0',  // equip the best owned gear on every run
  // Mode 9: resources sold for GEMS, "asset:keep" pairs; "off" = sell nothing
  sell:        (process.env.AUTO_SELL ?? '').trim() || 'iron-ore:100,coal:100,copper-ore:100,sulfur:100,cryo-shard:50,void-dust:50',
  buyGear:     process.env.AUTO_BUY_GEAR !== '0', // mode 9: buy Mine Cart Mk I once (+6% loot every run)
  stakeClaimMin: num(process.env.STAKE_CLAIM_MIN, 1), // claim staking rewards once at least this much accrued
  timeout:     num(process.env.REQUEST_TIMEOUT_MS, 60000),
  retries:     num(process.env.REQUEST_RETRIES, 2),
  // Auto mode (seconds)
  autoExtra:   range(process.env.AUTO_EXTRA_WAIT_SEC, [30, 180]),
  autoIdle:    range(process.env.AUTO_IDLE_WAIT_SEC, [1800, 3600]),
  autoMinWait: num(process.env.AUTO_MIN_WAIT_SEC, 60),
  autoMaxWait: num(process.env.AUTO_MAX_WAIT_SEC, 3600),
  autoCycles:  num(process.env.AUTO_CYCLES, 0), // 0 = infinite
  gemsReserve: num(process.env.AUTO_GEMS_RESERVE, 500), // mode 8: GEMS never spent
  // Sent with every request, the same on any machine the bot runs on
  userAgent:   process.env.USER_AGENT || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  // Non-interactive run (server / pm2): set RUN_MODE to skip the menu
  run: {
    mode:     num(process.env.RUN_MODE, 0),        // 1-9, 0 = ask in the menu
    accounts: (process.env.RUN_ACCOUNTS || 'all').trim(), // all | 3 | 3-
    quests:   (process.env.RUN_QUESTS || 'all').trim(), // all | daily | weekly | oneTime (modes 1, 4)
    upgrades: list(process.env.RUN_UPGRADES),       // miningPower,energyCapacity,miningSpeed (modes 6, 8)
    upgCount: num(process.env.RUN_UPGRADE_COUNT, 1),
    shopItem: (process.env.RUN_SHOP_ITEM || '').trim(), // shop item id (modes 7, 8)
  },
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const rand = (min, max) => min + Math.random() * Math.max(0, max - min);
const randomDelay = () => sleep(rand(...CFG.delay));
const accountDelay = () => sleep(rand(...CFG.acctDelay));

// ─── BULLSHOT API ─────────────────────────────────────────────────────────────
function getHeaders(address, token) {
  return {
    'Content-Type': 'application/json',
    'Origin': 'https://gem.bullshot.io',
    'Referer': 'https://gem.bullshot.io/',
    'User-Agent': CFG.userAgent,
    ...(address ? { 'X-Wallet-Address': address } : {}),
    ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
  };
}

async function api(method, urlPath, body, address, token) {
  for (let attempt = 0; ; attempt++) {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), CFG.timeout);
    try {
      const res = await fetch(`${CFG.baseUrl}${urlPath}`, {
        method,
        headers: getHeaders(address, token),
        signal: ctrl.signal,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      let data;
      try { data = text ? JSON.parse(text) : {}; } catch { data = null; }

      // 429 / 5xx — retry
      if ((res.status === 429 || res.status >= 500) && attempt < CFG.retries) {
        await sleep(3000 * (attempt + 1));
        continue;
      }
      if (data === null) throw new Error(`HTTP ${res.status}, non-JSON: ${text.slice(0, 100)}`);
      if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
      return data;
    } catch (e) {
      const retriable = e.name === 'AbortError' || e.cause?.code;
      if (retriable && attempt < CFG.retries) {
        await sleep(3000 * (attempt + 1));
        continue;
      }
      if (e.name === 'AbortError') throw new Error(`Timeout ${method} ${urlPath}`);
      throw e;
    } finally {
      clearTimeout(to);
    }
  }
}

const asArray = v => {
  if (Array.isArray(v)) return v;
  if (!v || typeof v !== 'object') return [];
  for (const k of ['data', 'positions', 'items', 'results', 'locations']) {
    if (Array.isArray(v[k])) return v[k];
    if (v[k] && typeof v[k] === 'object') {
      const inner = asArray(v[k]);
      if (inner.length) return inner;
    }
  }
  return Object.values(v).find(Array.isArray) || [];
};

// ─── LOGIN ────────────────────────────────────────────────────────────────────
async function login(privateKey) {
  const wallet = new Wallet(privateKey);
  const address = wallet.address;

  const ban = await api('GET', `/api/user/check-ban/${address}`, null, address);
  if (ban.banned || ban.isBanned) throw new Error('wallet is banned');

  const { message } = await api('POST', '/api/auth/nonce', { walletAddress: address }, address);
  const signature = await wallet.signMessage(message);
  const { token, user } = await api('POST', '/api/auth/login', {
    walletAddress: address, message, signature,
    ...(CFG.refCode ? { refCode: CFG.refCode } : {}),
  }, address);

  if (!token) throw new Error('server returned no token');
  return { address, token, user: user || {} };
}

// ─── MINING ───────────────────────────────────────────────────────────────────
// The server's isLocked flag does not reflect the account (Crystal Cavern is locked:true
// at level 7 / power 50), so we check the real requirements: levelRequired and miningPowerRequired.
// Locations the server still rejects are remembered and not tried again.
const rejectedLocs = new Map(); // address → Set(locationId)

// GEMS value of 1 unit of each item, from /trade/rates (resources count toward a run's worth)
async function itemValues(s) {
  if (s.values) return s.values;
  try {
    const r = await api('GET', '/api/trade/rates', null, s.address, s.token);
    s.rates = r.rates || {};
    s.values = r.assetValues || {};
  } catch {
    s.rates = {};
    s.values = {};
  }
  return s.values;
}
const assetId = name => String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// Average GEMS worth of one standard run: GEMS reward + resources at their swap value
function runValue(loc, values) {
  let v = 0;
  for (const [name, r] of Object.entries(loc.rewardRanges || {})) {
    const mid = ((r.min || 0) + (r.max || 0)) / 2;
    v += name === 'GEMS' ? mid : mid * (values[assetId(name)] || 0);
  }
  return v;
}

function strategiesOf(loc) {
  const list = Array.isArray(loc.strategies) && loc.strategies.length ? loc.strategies
    : [{ id: null, energyCost: loc.energyCost, durationSeconds: loc.durationSeconds, rewardMultiplier: 1 }];
  if (CFG.strategy === 'auto') return list;
  const picked = list.filter(x => x.id === CFG.strategy);
  return picked.length ? picked : list;
}

// Best (location, strategy) by loot per energy point. Energy is the real limit
// (1 point per energyRegenSeconds), so this is what maximises GEMS per day.
function bestPlan(locations, level, miningPower, address, values) {
  const rejected = rejectedLocs.get(address) || new Set();
  const ok = locations.filter(l => l.name && l.durationSeconds >= CFG.minDuration
    && !rejected.has(l.id)
    && (l.miningPowerRequired || 0) <= miningPower
    && (level === undefined || (l.levelRequired || 0) <= level));

  const pool = CFG.locations.length
    // Manual override from .env: the first listed location the account qualifies for
    ? [CFG.locations.map(id => ok.find(l => l.id === id)).find(Boolean)].filter(Boolean)
    : ok;

  let best = null;
  for (const loc of pool) {
    const base = runValue(loc, values);
    for (const st of strategiesOf(loc)) {
      const score = (base * (st.rewardMultiplier || 1)) / (st.energyCost || loc.energyCost || 1);
      if (!best || score > best.score) best = { loc, strat: st, score };
    }
  }
  return best;
}

// Why the next tier above `loc` is still closed (for the log), or '' if there is none
function nextTierHint(locations, loc, level, miningPower) {
  const next = locations
    .filter(l => l.name && (l.levelRequired || 0) > (loc?.levelRequired || 0))
    .sort((a, b) => (a.levelRequired || 0) - (b.levelRequired || 0))[0];
  if (!next) return '';
  const need = [];
  if (level !== undefined && (next.levelRequired || 0) > level) need.push(`level ${next.levelRequired} (have ${level})`);
  if ((next.miningPowerRequired || 0) > miningPower) need.push(`power ${next.miningPowerRequired} (have ${miningPower})`);
  return need.length ? `next: ${next.name} needs ${need.join(', ')}` : '';
}

function soonest(positions) {
  return [...positions].sort((a, b) => a.remainingSeconds - b.remainingSeconds)[0];
}

// Gear is kept after a run, one per run. Loot multipliers first.
const GEAR_PRIORITY = ['mine-cart-3', 'mine-cart-2', 'mine-cart-1', 'ore-scanner', 'support-beams', 'miners-headlamp'];
function bestGear(inventory) {
  const owned = inventory.filter(i => (i.quantity ?? 1) > 0 && (i.type === 'gear' || GEAR_PRIORITY.includes(i.assetId)));
  for (const id of GEAR_PRIORITY) if (owned.some(i => i.assetId === id)) return id;
  return owned[0]?.assetId || null;
}

// The richest free vein of a location (veins refresh daily)
async function bestSpot(s, loc) {
  if (!CFG.useSpots || !loc.supportsSpots) return null;
  try {
    const r = await api('GET', `/api/mining/locations/${loc.id}/spots`, null, s.address, s.token);
    return asArray(r.spots || r).filter(x => !x.occupied)
      .sort((a, b) => (b.yieldMult || 1) - (a.yieldMult || 1) || (b.rareMult || 1) - (a.rareMult || 1))[0] || null;
  } catch {
    return null;
  }
}

async function doMining(s, tag) {
  const { address, token } = s;
  s.energyWait = null;

  const active = asArray(await api('GET', '/api/mining/positions', null, address, token))
    .filter(p => p.status === 'active');
  if (active.length) {
    console.log(`${tag} Active positions: ${active.length} | next done in ${fmtWait(soonest(active).remainingSeconds)}`);
  }

  const [locRaw, stats, invRaw, values] = await Promise.all([
    api('GET', '/api/mining/locations', null, address, token),
    api('GET', '/api/mining/stats', null, address, token),
    CFG.useGear ? api('GET', '/api/user/inventory', null, address, token).catch(() => []) : [],
    itemValues(s),
  ]);
  const locations = asArray(locRaw);

  let energy = stats.energy ?? 0;
  let started = 0;
  const level = stats.level ?? s.user.level;
  const power = stats.miningPower ?? s.user.miningPower ?? 0;
  const regen = s.user.energyRegenSeconds || 120;
  let gear = CFG.useGear ? bestGear(asArray(invRaw)) : null;
  let spots = CFG.useSpots;

  const first = bestPlan(locations, level, power, address, values);
  if (first) {
    const hint = CFG.locations.length ? 'manual MINING_LOCATIONS' : nextTierHint(locations, first.loc, level, power);
    console.log(`${tag} Plan: ${first.loc.name} / ${first.strat.id || 'default'} (${first.strat.energyCost} NRG, ${fmtWait(first.strat.durationSeconds)})`
      + ` | gear: ${gear || '-'} | level ${level ?? '?'}, power ${power}${hint ? ` | ${hint}` : ''}`);
  }

  for (;;) {
    // Take the best plan; if there is not enough energy for it, wait instead of
    // spending energy on a worse one
    const plan = bestPlan(locations, level, power, address, values);
    if (!plan) {
      if (!started) console.log(`${tag} No suitable location (level: ${level ?? '?'}, power: ${power})`);
      break;
    }
    const { loc, strat } = plan;
    const cost = strat.energyCost || loc.energyCost;
    if (cost > energy) {
      s.energyWait = (cost - energy) * regen;
      console.log(`${tag} ${loc.name}: needs ${cost} energy, have ${energy} — enough in ${fmtWait(s.energyWait)}`);
      break;
    }

    const spot = spots ? await bestSpot(s, loc) : null;
    const body = {
      locationId: loc.id,
      ...(strat.id ? { strategy: strat.id } : {}),
      ...(spot ? { spotId: spot.id } : {}),
      ...(gear ? { gear } : {}),
    };
    try {
      await api('POST', '/api/mining/positions', body, address, token);
      started++;
      energy -= cost;
      const extra = [spot && `${spot.vein} vein x${spot.yieldMult}`, gear].filter(Boolean).join(', ');
      console.log(`${tag} [⛏ ${started}] ${loc.name} / ${strat.id || 'default'}${extra ? ` (${extra})` : ''} | ${fmtWait(strat.durationSeconds)} | energy left: ${energy}`);
      await randomDelay();
    } catch (e) {
      if (spot || gear) {
        // The server may not accept veins / gear yet — retry plain
        console.log(`${tag} Start with ${[spot && 'vein', gear && 'gear'].filter(Boolean).join(' + ')} failed (${e.message}) — retrying without`);
        if (spot) spots = false;
        else gear = null;
        continue;
      }
      if (/lock|level|power|require/i.test(e.message)) {
        // The server won't allow this location — remember it and try the next one
        if (!rejectedLocs.has(address)) rejectedLocs.set(address, new Set());
        rejectedLocs.get(address).add(loc.id);
        console.log(`${tag} ${loc.name} unavailable: ${e.message} — trying next`);
        continue;
      }
      console.log(`${tag} Mining stopped: ${e.message}`);
      break;
    }
  }

  if (started) console.log(`${tag} Positions started: ${started}`);
}

// ─── CLAIM MINING ─────────────────────────────────────────────────────────────
async function doClaim(s, tag) {
  const { address, token } = s;
  const positions = asArray(await api('GET', '/api/mining/positions', null, address, token));
  const DONE = ['completed', 'complete', 'ready', 'finished', 'done', 'claimable'];
  const GONE = ['claimed', 'expired', 'cancelled', 'canceled'];
  const status = p => String(p.status || '').toLowerCase();
  const timeUp = p => {
    if (typeof p.remainingSeconds === 'number') return p.remainingSeconds <= 0;
    const end = p.endsAt || p.endTime || p.completesAt || p.completedAt || p.endAt;
    return end ? new Date(end).getTime() <= Date.now() : false;
  };
  // Never claim a position that still has time left, whatever its status or flags say
  const claimable = positions.filter(p => !p.claimed && !GONE.includes(status(p))
    && !(typeof p.remainingSeconds === 'number' && p.remainingSeconds > 0)
    && (p.isReady || p.canClaim || p.claimable || DONE.includes(status(p)) || timeUp(p)));

  if (!claimable.length) {
    const active = positions.filter(p => status(p) === 'active');
    if (active.length) {
      const p = soonest(active);
      console.log(`${tag} Still mining: ${p.locationName} | ${p.remainingSeconds}s left`);
    } else {
      const counts = {};
      positions.forEach(p => { counts[status(p) || '?'] = (counts[status(p) || '?'] || 0) + 1; });
      console.log(`${tag} Nothing to claim (positions: ${positions.length}${positions.length ? ', ' + JSON.stringify(counts) : ''})`);
    }
    return 0;
  }

  let total = 0;
  for (const pos of claimable) {
    try {
      const res = await api('POST', `/api/mining/positions/${pos.id}/claim`, null, address, token);
      const gems = res.gemsEarned || 0;
      total += gems;
      const extra = Array.isArray(res.rewards) && res.rewards.length ? ` | ${res.rewards.join(', ')}` : '';
      console.log(`${tag} Claimed: ${pos.locationName} | +${gems} GEMS${extra}`);
    } catch (e) {
      console.log(`${tag} Claim failed: ${e.message}`);
    }
    await sleep(500 + Math.random() * 1000);
  }
  return total;
}

// ─── TASKS ────────────────────────────────────────────────────────────────────
// Every quest raises the mining multiplier (+0.1x per daily, +0.2x per weekly,
// +0.1x permanent per one-time quest), which multiplies all mining GEMS.
const QUEST_PERIODS = { daily: ['daily'], weekly: ['weekly'], oneTime: ['oneTime'], all: ['daily', 'weekly', 'oneTime'] };
const OPEN_STATUSES = ['available', 'in_progress', 'started', 'ready', 'pending'];

// questMode: daily | weekly | oneTime | all. quiet = no log when nothing is left to do
async function doTasks(s, tag, questMode = 'all', quiet = false) {
  const { address, token, user, username } = s;

  if (username && !user.twitterHandle) {
    try {
      const r = await api('POST', '/api/user/link-twitter', { twitterHandle: username }, address, token);
      user.twitterHandle = r.twitterHandle || username;
      console.log(`${tag} [Twitter] Linked: @${user.twitterHandle}`);
    } catch (e) {
      console.log(`${tag} [Twitter] Link failed: ${e.message}`);
    }
    await randomDelay();
  }

  let raw;
  try {
    raw = await api('GET', '/api/quests', null, address, token);
  } catch (e) {
    console.log(`${tag} [Quest] Failed to fetch list: ${e.message}`);
    return false;
  }

  const pool = (QUEST_PERIODS[questMode] || QUEST_PERIODS.all).flatMap(p => asArray(raw[p]));
  // Tweet-verification quests need a real tweet URL — never send fake URLs, do them manually
  const doable = pool.filter(q => OPEN_STATUSES.includes(q.status) && q.actionType !== 'verify_tweet');

  if (!doable.length) {
    if (!quiet) {
      console.log(`${tag} [Quest] Nothing left to do (${questMode})`);
      pool.filter(q => q.status !== 'claimed').forEach(q => console.log(`${tag}   └ ${q.id}: ${q.status}${q.actionType === 'verify_tweet' ? ' (needs a real tweet — do it manually)' : ''}`));
    }
    return true;
  }

  const linked = new Set();
  for (const quest of doable) {
    try {
      // Facebook / Instagram / TikTok quests need the account linked in Miner Center first
      const platform = String(quest.platform || '').toLowerCase();
      if (quest.status === 'available' && CFG.socials[platform] && !linked.has(platform)) {
        const handle = CFG.socials[platform][s.idx];
        if (!handle) {
          if (!quiet) console.log(`${tag} [Quest] Skipping "${quest.title}" — set ${platform.toUpperCase()}_USERNAMES in .env to do it`);
          continue;
        }
        try {
          await api('POST', '/api/user/socials', { platform, handle, signature: null, timestamp: null }, address, token);
          console.log(`${tag} [Social] Linked ${platform}: @${handle}`);
        } catch (e) {
          // Already linked is fine — the quest start below will tell if it is not
          if (!/already/i.test(e.message)) console.log(`${tag} [Social] ${platform}: ${e.message}`);
        }
        linked.add(platform);
        await randomDelay();
      }
      if (quest.status === 'available') {
        const st = await api('POST', '/api/quests/start', { questId: quest.id }, address, token);
        const wait = (st.delaySeconds || st.secondsLeft || quest.delaySeconds || 10) + 2;
        console.log(`${tag} [Quest] Started: ${quest.title} | waiting ${wait}s`);
        await sleep(wait * 1000);
      } else {
        console.log(`${tag} [Quest] Resuming: ${quest.title} (${quest.status})`);
      }

      const c = await api('POST', '/api/quests/claim', { questId: quest.id }, address, token);
      console.log(`${tag} [Quest] Claimed: ${quest.title} | +${c.reward?.gems ?? quest.rewardGems ?? 0} GEMS +${c.reward?.xp ?? quest.rewardXp ?? 0} XP`);
    } catch (e) {
      console.log(`${tag} [Quest] "${quest.title}" error: ${e.message}`);
    }
    await randomDelay();
  }
  return true;
}

// ─── FREE REWARDS ─────────────────────────────────────────────────────────────
// Achievements, referral commission, clan chests and staking rewards — nothing is spent.
async function doExtras(s, tag) {
  const { address, token } = s;
  let gems = 0;

  try {
    const r = await api('GET', '/api/achievements', null, address, token);
    for (const a of asArray(r.achievements || r).filter(x => x.claimable && !x.claimed)) {
      try {
        const c = await api('POST', '/api/achievements/claim', { achievementId: a.id }, address, token);
        const got = c.reward ?? c.gems ?? a.reward ?? 0;
        gems += Number(got) || 0;
        console.log(`${tag} [Achievement] Claimed: ${a.id} | +${got} GEMS`);
      } catch (e) {
        console.log(`${tag} [Achievement] ${a.id}: ${e.message}`);
      }
      await randomDelay();
    }
  } catch (e) {
    console.log(`${tag} [Achievement] Failed to fetch: ${e.message}`);
  }

  try {
    const r = await api('GET', '/api/referral/stats', null, address, token);
    if ((r.pendingGems || 0) > 0) {
      await api('POST', '/api/referral/claim', null, address, token);
      gems += r.pendingGems;
      console.log(`${tag} [Referral] Claimed: +${r.pendingGems} GEMS`);
      await randomDelay();
    }
  } catch (e) {
    console.log(`${tag} [Referral] ${e.message}`);
  }

  try {
    const chests = asArray(await api('GET', '/api/chests', null, address, token))
      .filter(c => !c.opened && !c.openedAt && c.status !== 'opened');
    for (const c of chests) {
      try {
        const r = await api('POST', `/api/chests/${encodeURIComponent(c.id)}/open`, null, address, token);
        console.log(`${tag} [Chest] Opened ${c.tier || c.type || c.id}: ${JSON.stringify(r.rewards || r.reward || r.items || r).slice(0, 150)}`);
      } catch (e) {
        console.log(`${tag} [Chest] ${c.id}: ${e.message}`);
      }
      await randomDelay();
    }
  } catch (e) {
    console.log(`${tag} [Chest] ${e.message}`);
  }

  try {
    const positions = asArray(await api('GET', '/api/staking/positions', null, address, token))
      .filter(p => p.status === 'active' && (p.accruedRewards || 0) >= CFG.stakeClaimMin);
    for (const p of positions) {
      try {
        await api('POST', `/api/staking/positions/${encodeURIComponent(p.id)}/claim`, null, address, token);
        console.log(`${tag} [Staking] Claimed ${p.accruedRewards} from ${p.poolId}`);
      } catch (e) {
        console.log(`${tag} [Staking] ${p.poolId}: ${e.message}`);
      }
      await randomDelay();
    }
  } catch (e) {
    console.log(`${tag} [Staking] ${e.message}`);
  }

  return gems;
}

// ─── SELL RESOURCES ───────────────────────────────────────────────────────────
// Swaps surplus resources to GEMS at the in-game rate, keeping `keep` of each.
function sellPlan() {
  if (/^(off|0|no|none)$/i.test(CFG.sell)) return [];
  return list(CFG.sell).map(x => {
    const [id, keep] = x.split(':');
    return { id, keep: num(keep, 0) };
  });
}

async function doSell(s, tag) {
  const plan = sellPlan();
  if (!plan.length) return 0;
  const { address, token } = s;
  await itemValues(s);
  let inv;
  try {
    inv = asArray(await api('GET', '/api/user/inventory', null, address, token));
  } catch (e) {
    console.log(`${tag} [Sell] Failed to fetch inventory: ${e.message}`);
    return 0;
  }

  let total = 0;
  for (const { id, keep } of plan) {
    const rate = s.rates[`${id}_GEMS`];
    const have = inv.find(i => i.assetId === id)?.quantity || 0;
    const amount = Math.floor(have - keep);
    if (!rate || amount <= 0 || amount * rate < 1) continue;
    try {
      const r = await api('POST', '/api/trade/swap', { fromAssetId: id, toAssetId: 'GEMS', amount }, address, token);
      const got = r.received ?? r.toAmount ?? r.amountOut ?? +(amount * rate).toFixed(2);
      total += Number(got) || 0;
      console.log(`${tag} [Sell] ${amount}x ${id} → +${got} GEMS (kept ${keep})`);
    } catch (e) {
      console.log(`${tag} [Sell] ${id}: ${e.message}`);
    }
    await randomDelay();
  }
  return total;
}

// ─── UPGRADES ─────────────────────────────────────────────────────────────────
// POST /api/upgrades/{id} with no body = one purchase (+increment). Can be repeated with the same id.
// Prices differ per account — take them from that account's GET /api/upgrades.
const UPGRADE_TYPES = [
  { type: 'miningPower',    name: 'Mining Power' },
  { type: 'energyCapacity', name: 'Energy Capacity' },
  { type: 'miningSpeed',    name: 'Mining Speed' },
];

function statsLine(u = {}) {
  return [
    u.miningPower !== undefined && `power: ${u.miningPower}`,
    u.energyCapacity !== undefined && `energyCap: ${u.energyCapacity}`,
    u.miningSpeed !== undefined && `speed: ${u.miningSpeed}`,
    u.energy !== undefined && `energy: ${u.energy}`,
    u.gems !== undefined && `gems: ${u.gems}`,
  ].filter(Boolean).join(' | ');
}

// reserve — GEMS to keep (buy only if at least `reserve` remains afterwards)
async function doUpgrades(s, tag, types, count, reserve = 0) {
  const { address, token } = s;
  const results = [];
  let gems = s.user.gems;

  let upgrades;
  try {
    const raw = await api('GET', '/api/upgrades', null, address, token);
    upgrades = asArray(raw).length ? asArray(raw) : asArray(raw.upgrades || raw.items);
  } catch (e) {
    console.log(`${tag} [Upgrade] Failed to fetch list: ${e.message}`);
    return [{ name: '—', ok: 0, fail: 1, detail: e.message }];
  }

  for (const t of types) {
    const upg = upgrades.find(u => u.type === t);
    if (!upg) {
      console.log(`${tag} [Upgrade] ${t}: not in this account's list (still locked?) — skipping`);
      results.push({ name: t, ok: 0, fail: 0, detail: 'not in list' });
      continue;
    }
    const r = { name: upg.name || upg.id, ok: 0, fail: 0, detail: '' };
    console.log(`${tag} [Upgrade] ${r.name} | +${upg.increment ?? '?'} | price: ${upg.cost ?? '?'} GEMS${gems !== undefined ? ` | balance: ${gems}` : ''}`);

    for (let n = 1; n <= count; n++) {
      if (gems !== undefined && upg.cost !== undefined && gems - upg.cost < reserve) {
        r.detail = `not enough GEMS (${gems}, price ${upg.cost}${reserve ? `, reserve ${reserve}` : ''})`;
        console.log(`${tag} [Upgrade] Stop: ${r.detail}`);
        break;
      }
      try {
        const res = await api('POST', `/api/upgrades/${upg.id}`, null, address, token);
        r.ok++;
        if (res.user?.gems !== undefined) gems = res.user.gems;
        else if (gems !== undefined && upg.cost !== undefined) gems -= upg.cost;
        console.log(`${tag} [Upgrade] Bought ${n}/${count}: ${r.name} | ${statsLine(res.user) || res.message || 'ok'}`);
      } catch (e) {
        r.fail++;
        r.detail = e.message;
        console.log(`${tag} [Upgrade] Failed ${n}/${count}: ${r.name} | ${e.message} — not repeating`);
        break;
      }
      if (n < count) await randomDelay();
    }
    results.push(r);
    await randomDelay();
  }
  s.user.gems = gems;
  return results;
}

// ─── SHOP ─────────────────────────────────────────────────────────────────────
// POST /api/shop/purchase { itemId }. Items and prices may change — the server decides.
// Equipment you already own can't be bought again; Energy Pack is a consumable.
const SHOP_ITEMS = [
  { id: 'rusty-pickaxe',      name: 'Rusty Pickaxe',      effect: '+0 power',  price: 10 },
  { id: 'iron-pickaxe',       name: 'Iron Pickaxe',       effect: '+2 power',  price: 100 },
  { id: 'energy-pack',        name: 'Energy Pack',        effect: '+5 energy, consumable — bad value', price: 1000 },
  { id: 'iron-drill',         name: 'Iron Drill',         effect: '+6 power',  price: 350 },
  { id: 'copper-turbo-drill', name: 'Copper Turbo Drill', effect: '+15 power', price: 1000 },
  { id: 'ruby-laser',         name: 'Ruby Laser',         effect: '+35 power', price: 3500 },
  { id: 'cryo-plasma-drill',  name: 'Cryo Plasma Drill',  effect: '+80 power', price: 10000 },
  { id: 'void-annihilator',   name: 'Void Annihilator',   effect: '+200 power', price: 35000 },
  { id: 'support-beams',      name: 'Support Beams',      effect: 'gear: no cave-in loot loss', price: 2500 },
  { id: 'miners-headlamp',    name: "Miner's Headlamp",   effect: 'gear: +20% rare odds', price: 3500 },
  { id: 'mine-cart-1',        name: 'Mine Cart Mk I',     effect: 'gear: +6% loot every run', price: 4500 },
  { id: 'ore-scanner',        name: 'Ore Scanner',        effect: 'gear: +30% rare, +5% loot', price: 7500 },
];

// ─── PROGRESSION (mode 9) ─────────────────────────────────────────────────────
// Spends GEMS above the reserve only where it pays back in more GEMS:
//  • Mining Power upgrades when the level already allows a better mine but power is short
//  • Mine Cart Mk I once (+6% loot on every run, pays back in about a week)
async function doProgress(s, tag, reserve) {
  const { address, token } = s;
  let bal, locations;
  try {
    [bal, locations] = await Promise.all([
      api('GET', '/api/user/balance', null, address, token),
      api('GET', '/api/mining/locations', null, address, token).then(asArray),
    ]);
  } catch (e) {
    console.log(`${tag} [Progress] ${e.message}`);
    return;
  }
  let gems = bal.gems ?? s.user.gems ?? 0;
  let power = bal.miningPower ?? 0;
  const level = bal.level ?? s.user.level ?? 0;

  // The best mine the level allows but power doesn't
  const target = locations
    .filter(l => (l.levelRequired || 0) <= level && (l.miningPowerRequired || 0) > power)
    .sort((a, b) => (b.miningPowerRequired || 0) - (a.miningPowerRequired || 0))[0];
  if (target) {
    console.log(`${tag} [Progress] ${target.name} needs ${target.miningPowerRequired} power, have ${power} — upgrading Mining Power`);
    for (let n = 0; n < 50 && power < target.miningPowerRequired; n++) {
      let upg;
      try {
        upg = asArray(await api('GET', '/api/upgrades', null, address, token)).find(u => u.type === 'miningPower');
      } catch (e) {
        console.log(`${tag} [Progress] Failed to fetch upgrades: ${e.message}`);
        break;
      }
      if (!upg) break;
      if (gems - upg.cost < reserve) {
        console.log(`${tag} [Progress] Stop: ${Math.floor(gems)} GEMS, next Mining Power costs ${upg.cost} (reserve ${reserve})`);
        break;
      }
      try {
        const res = await api('POST', `/api/upgrades/${upg.id}`, null, address, token);
        power = res.user?.miningPower ?? power + (upg.increment || 10);
        gems = res.user?.gems ?? gems - upg.cost;
        console.log(`${tag} [Progress] Mining Power +${upg.increment} for ${upg.cost} GEMS → power ${power}`);
      } catch (e) {
        console.log(`${tag} [Progress] Mining Power upgrade failed: ${e.message}`);
        break;
      }
      await randomDelay();
    }
  }

  if (CFG.buyGear) {
    try {
      const inv = asArray(await api('GET', '/api/user/inventory', null, address, token));
      const hasCart = inv.some(i => /^mine-cart-/.test(i.assetId) && (i.quantity ?? 1) > 0);
      if (!hasCart) {
        const cart = asArray(await api('GET', '/api/shop/items', null, address, token)).find(i => i.id === 'mine-cart-1');
        if (cart && gems - cart.price >= reserve) {
          await api('POST', '/api/shop/purchase', { itemId: cart.id }, address, token);
          gems -= cart.price;
          console.log(`${tag} [Progress] Bought ${cart.name} for ${cart.price} GEMS (+6% loot on every run)`);
        } else if (cart) {
          console.log(`${tag} [Progress] ${cart.name} later: ${Math.floor(gems)} GEMS, price ${cart.price} + reserve ${reserve}`);
        }
      }
    } catch (e) {
      console.log(`${tag} [Progress] Gear: ${e.message}`);
    }
  }
  s.user.gems = gems;
}

async function doShop(s, tag, item, reserve = 0) {
  const { address, token, user } = s;
  if (user.gems !== undefined && user.gems - item.price < reserve) {
    console.log(`${tag} [Shop] Skipping: ${user.gems} GEMS, price ${item.price}${reserve ? `, reserve ${reserve}` : ''} (${item.name})`);
    return { name: item.name, ok: 0, fail: 1, detail: `not enough GEMS (${user.gems})` };
  }
  try {
    const res = await api('POST', '/api/shop/purchase', { itemId: item.id }, address, token);
    if (res.user?.gems !== undefined) user.gems = res.user.gems;
    else if (user.gems !== undefined) user.gems -= item.price;
    console.log(`${tag} [Shop] Bought: ${res.item?.name || item.name} | ${statsLine(res.user) || res.message || 'ok'}`);
    return { name: item.name, ok: 1, fail: 0, detail: '' };
  } catch (e) {
    const owned = /owned|already/i.test(e.message);
    const locked = owned || /lock|level/i.test(e.message);
    console.log(`${tag} [Shop] ${locked ? 'Unavailable' : 'Error'}: ${item.name} | ${e.message}`);
    return { name: item.name, ok: 0, fail: 1, owned, detail: e.message };
  }
}

// ─── AUTO 24/7 ────────────────────────────────────────────────────────────────
const time = () => new Date().toLocaleTimeString('en-GB');
const dayKey = () => new Date().toISOString().slice(0, 10); // UTC date
const fmtWait = sec => (sec >= 3600 ? `${Math.floor(sec / 3600)}h ${Math.round((sec % 3600) / 60)}m`
  : sec >= 60 ? `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s` : `${Math.round(sec)}s`);

// Seconds until the nearest position finishes (null = no active positions)
async function nextReadySeconds(s) {
  const active = asArray(await api('GET', '/api/mining/positions', null, s.address, s.token))
    .filter(p => p.status === 'active');
  return active.length ? Math.max(0, soonest(active).remainingSeconds) : null;
}

// buy (optional): { upgTypes, upgCount, shopItem, reserve } — purchases every cycle
// full: mode 9 — also sells surplus resources and buys progression (doProgress)
async function autoLoop(indexes, buy = null, full = false) {
  const done = {}; // idx → { daily, weekly, shop } — what's already done
  let totalGems = 0;

  for (let cycle = 1; !CFG.autoCycles || cycle <= CFG.autoCycles; cycle++) {
    console.log(`\n══════ Cycle ${cycle} | ${time()} ══════`);
    let waitSec = CFG.autoMaxWait;

    for (let i = 0; i < indexes.length; i++) {
      const idx = indexes[i];
      const prefix = `[${i + 1}/${indexes.length}]`;
      const st = (done[idx] ||= {});

      let s;
      try {
        s = await login(CFG.keys[idx]); // fresh login every cycle so the token never expires
        s.username = CFG.usernames[idx] || null;
        s.idx = idx;
      } catch (e) {
        console.error(`${prefix} ${time()} Login error (account #${idx + 1}): ${e.message}`);
        waitSec = Math.min(waitSec, rand(...CFG.autoIdle) / 3);
        continue;
      }

      const tag = `${prefix}[${s.address.slice(0, 8)}…]`;
      console.log(`${tag} ${time()} Energy: ${s.user.energy ?? '?'}/${s.user.energyCapacity ?? '?'}`);
      try {
        const claimed = await doClaim(s, tag) + await doExtras(s, tag);
        totalGems += claimed;
        if (s.user.gems !== undefined) s.user.gems += claimed;
        await randomDelay();

        if (full) {
          totalGems += await doSell(s, tag);
          await doProgress(s, tag, CFG.gemsReserve);
        }

        // Buy before mining so new energy / power is used right away
        if (buy?.upgTypes) {
          await doUpgrades(s, tag, buy.upgTypes, buy.upgCount, buy.reserve);
        }
        if (buy?.shopItem && !st.shop) {
          const r = await doShop(s, tag, buy.shopItem, buy.reserve);
          // Equipment is bought once; Energy Pack is a consumable, bought every cycle
          if (buy.shopItem.id !== 'energy-pack' && (r.ok || r.owned)) st.shop = true;
          await randomDelay();
        }

        await doMining(s, tag);

        // All quests every cycle (one cheap request when nothing is left); a full log once a day
        await randomDelay();
        await doTasks(s, tag, 'all', st.daily === dayKey());
        st.daily = dayKey();

        // Wake up when the nearest position finishes or there is energy for the next run
        const ready = await nextReadySeconds(s);
        const next = [ready, s.energyWait].filter(x => x !== null && x !== undefined);
        waitSec = Math.min(waitSec, next.length ? Math.min(...next) : rand(...CFG.autoIdle));
      } catch (e) {
        console.error(`${tag} Error: ${e.message}`);
      }

      if (i < indexes.length - 1) await accountDelay();
    }

    console.log(`\nTotal GEMS claimed this session: ${totalGems}`);
    if (CFG.autoCycles && cycle >= CFG.autoCycles) break;

    const sleepSec = Math.min(CFG.autoMaxWait, Math.max(CFG.autoMinWait, waitSec + rand(...CFG.autoExtra)));
    const wake = new Date(Date.now() + sleepSec * 1000).toLocaleTimeString('en-GB');
    console.log(`💤 Next cycle in ${fmtWait(sleepSec)} (at ${wake}). Press Ctrl+C to stop`);
    await sleep(sleepSec * 1000);
  }
}

// ─── CLI ──────────────────────────────────────────────────────────────────────
// Line queue: answers aren't lost even if input arrives before the question (e.g. via a pipe).
// Created only when the menu is used, so a server run doesn't touch stdin at all.
let rl = null;
const lines = [];
const waiters = [];
function openInput() {
  rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  rl.on('line', l => (waiters.length ? waiters.shift()(l.trim()) : lines.push(l.trim())));
  rl.on('close', () => { while (waiters.length) waiters.shift()(null); });
}
const closeInput = () => rl?.close();
function ask(q) {
  if (!rl) openInput();
  process.stdout.write(q);
  if (lines.length) return Promise.resolve(lines.shift());
  return new Promise(res => waiters.push(a => {
    if (a === null) { console.error('\n[!] Input closed'); process.exit(1); }
    res(a);
  }));
}

async function askChoice(title, options) {
  console.log(`\n${title}`);
  options.forEach((o, i) => console.log(`  ${i + 1}. ${o}`));
  for (;;) {
    const a = Number(await ask(`Choice (1-${options.length}): `));
    if (Number.isInteger(a) && a >= 1 && a <= options.length) return a;
    console.log('[!] Invalid input');
  }
}

async function askIndex(label, max) {
  for (;;) {
    const n = Number(await ask(`${label} (1-${max}): `));
    if (Number.isInteger(n) && n >= 1 && n <= max) return n;
    console.log('[!] Invalid number');
  }
}

const isYes = a => /^(y|yes|да)$/i.test(a);

// ─── MAIN ─────────────────────────────────────────────────────────────────────
async function main() {
  if (!CFG.keys.length) {
    console.error('[!] PRIVATE_KEYS in .env is empty');
    process.exit(1);
  }
  console.log(`Wallets  : ${CFG.keys.length}`);
  console.log(`Usernames: ${CFG.usernames.length}`);
  console.log(`Ref code : ${CFG.refCode || '—'}`);

  if (CFG.run.mode) return runFromConfig();

  const scope = await askChoice('Accounts:', ['One', 'All', 'From N to end']);
  let indexes = CFG.keys.map((_, i) => i);
  if (scope === 1) indexes = [(await askIndex('Account number', CFG.keys.length)) - 1];
  if (scope === 3) indexes = indexes.slice((await askIndex('Start from number', CFG.keys.length)) - 1);

  const mode = await askChoice('Mode:', MODES);
  if (mode === 5) {
    closeInput();
    return autoLoop(indexes);
  }
  if (mode === 9) {
    console.log(`\n⚠️  Max GEMS on ${indexes.length} account(s). Every cycle, on top of mode 5:`);
    console.log(`   Sell    : ${sellPlan().map(x => `${x.id} (keep ${x.keep})`).join(', ') || 'nothing'} (AUTO_SELL)`);
    console.log('   Upgrade : Mining Power, only when your level already opens a better mine');
    console.log(`   Gear    : ${CFG.buyGear ? 'Mine Cart Mk I once (4500 GEMS)' : 'no'} (AUTO_BUY_GEAR)`);
    console.log(`   Reserve : ${CFG.gemsReserve} GEMS are never spent (AUTO_GEMS_RESERVE)`);
    const yes = await ask('Confirm? Type "yes": ');
    closeInput();
    if (!isYes(yes)) return console.log('Cancelled.');
    return autoLoop(indexes, null, true);
  }
  if (mode === 8) {
    const reserve = CFG.gemsReserve;
    const u = await askChoice('Upgrades every cycle:', [...UPGRADE_TYPES.map(t => t.name), 'All of them', "Don't buy"]);
    const upgTypes = u > UPGRADE_TYPES.length + 1 ? null
      : u > UPGRADE_TYPES.length ? UPGRADE_TYPES.map(t => t.type) : [UPGRADE_TYPES[u - 1].type];
    const upgCount = upgTypes ? await askIndex('How many of each per cycle', 50) : 0;
    const it = await askChoice('Shop:', [
      ...SHOP_ITEMS.map(x => `${x.name} (${x.effect}) — ${x.price} GEMS`), "Don't buy"]);
    const shopItem = SHOP_ITEMS[it - 1] || null;

    console.log(`\n⚠️  Auto 24/7 on ${indexes.length} account(s). Every cycle:`);
    console.log(`   Upgrades: ${upgTypes ? `${upgTypes.join(', ')} × ${upgCount}` : 'none'}`);
    console.log(`   Shop    : ${shopItem ? `${shopItem.name} (${shopItem.price} GEMS)${shopItem.id === 'energy-pack' ? ' — every cycle' : ' — once'}` : 'none'}`);
    console.log(`   Reserve : ${reserve} GEMS are never spent (AUTO_GEMS_RESERVE in .env)`);
    const yes = await ask('Confirm? Type "yes": ');
    closeInput();
    if (!isYes(yes)) return console.log('Cancelled.');
    return autoLoop(indexes, (upgTypes || shopItem) ? { upgTypes, upgCount, shopItem, reserve } : null);
  }
  const questMode = [1, 4].includes(mode)
    ? ['all', 'daily', 'weekly', 'oneTime'][(await askChoice('Quests:', ['All (daily + weekly + one-time)', 'Daily', 'Weekly', 'One-time'])) - 1]
    : null;

  let upgTypes = null, upgCount = 1, shopItem = null;
  if (mode === 6) {
    const u = await askChoice('What to upgrade:', [...UPGRADE_TYPES.map(t => t.name), 'All of them']);
    upgTypes = u > UPGRADE_TYPES.length ? UPGRADE_TYPES.map(t => t.type) : [UPGRADE_TYPES[u - 1].type];
    upgCount = await askIndex('How many times to buy each upgrade', 50);
  }
  if (mode === 7) {
    const it = await askChoice('What to buy (1 per account):',
      SHOP_ITEMS.map(x => `${x.name} (${x.effect}) — ${x.price} GEMS`));
    shopItem = SHOP_ITEMS[it - 1];
  }
  if (mode === 6 || mode === 7) {
    const what = mode === 6
      ? `${upgTypes.length} upgrade(s) × ${upgCount} (price differs per account)`
      : `${shopItem.name} for ${shopItem.price} GEMS (up to ${shopItem.price * indexes.length} total)`;
    console.log(`\n⚠️  Will buy on ${indexes.length} account(s): ${what}`);
    const yes = await ask('Confirm? Type "yes": ');
    if (!isYes(yes)) {
      console.log('Cancelled.');
      closeInput();
      return;
    }
  }
  closeInput();
  return runOnce(indexes, mode, { questMode, upgTypes, upgCount, shopItem });
}

const MODES = [
  'Mining + Quests', 'Mining', 'Claim all rewards (mining, achievements, referral, chests, staking)', 'Quests',
  'Auto 24/7 (claim + mining + quests + free rewards in a loop)',
  'Upgrades — spends GEMS', 'Shop — spends GEMS',
  'Auto 24/7 + Upgrades + Shop (5+6+7) — spends GEMS',
  'MAX GEMS — mode 5 + sell surplus ores + Mining Power for next mine + Mine Cart (spends GEMS above reserve)',
];

// Server / pm2 run: everything comes from .env (RUN_*) or --flags, no questions asked.
// Setting RUN_MODE is the confirmation, including for modes that spend GEMS.
function runFromConfig() {
  const r = CFG.run;
  const fail = msg => { console.error(`[!] ${msg}`); process.exit(1); };
  if (!(r.mode >= 1 && r.mode <= MODES.length)) fail(`RUN_MODE must be 1-${MODES.length}, got ${r.mode}`);

  let indexes = CFG.keys.map((_, i) => i);
  const acc = r.accounts.match(/^(\d+)(-)?$/);
  if (acc) {
    const n = Number(acc[1]);
    if (n < 1 || n > CFG.keys.length) fail(`RUN_ACCOUNTS=${r.accounts}: there are ${CFG.keys.length} wallet(s)`);
    indexes = acc[2] ? indexes.slice(n - 1) : [n - 1];
  } else if (r.accounts.toLowerCase() !== 'all') {
    fail(`RUN_ACCOUNTS must be all, N or N-, got "${r.accounts}"`);
  }

  const validTypes = UPGRADE_TYPES.map(t => t.type);
  const bad = r.upgrades.filter(t => !validTypes.includes(t));
  if (bad.length) fail(`RUN_UPGRADES: unknown ${bad.join(', ')} (use ${validTypes.join(', ')})`);
  const upgTypes = r.upgrades.length ? r.upgrades : null;
  const shopItem = r.shopItem ? SHOP_ITEMS.find(x => x.id === r.shopItem) : null;
  if (r.shopItem && !shopItem) fail(`RUN_SHOP_ITEM: unknown "${r.shopItem}" (use ${SHOP_ITEMS.map(x => x.id).join(', ')})`);
  if (r.mode === 6 && !upgTypes) fail('RUN_MODE=6 needs RUN_UPGRADES');
  if (r.mode === 7 && !shopItem) fail('RUN_MODE=7 needs RUN_SHOP_ITEM');

  const questMode = QUEST_PERIODS[r.quests] ? r.quests : 'all';
  console.log(`Non-interactive run: mode ${r.mode} (${MODES[r.mode - 1]}) | accounts: ${r.accounts} (${indexes.length})`);

  if (r.mode === 5) return autoLoop(indexes);
  if (r.mode === 9) return autoLoop(indexes, null, true);
  if (r.mode === 8) {
    console.log(`Buying every cycle — upgrades: ${upgTypes ? `${upgTypes.join(', ')} × ${r.upgCount}` : 'none'} | shop: ${shopItem?.name || 'none'} | reserve: ${CFG.gemsReserve} GEMS`);
    return autoLoop(indexes, (upgTypes || shopItem)
      ? { upgTypes, upgCount: r.upgCount, shopItem, reserve: CFG.gemsReserve } : null);
  }
  return runOnce(indexes, r.mode, { questMode, upgTypes, upgCount: r.upgCount, shopItem });
}

async function runOnce(indexes, mode, { questMode, upgTypes, upgCount, shopItem }) {
  let totalGems = 0;
  const summary = [];
  for (let i = 0; i < indexes.length; i++) {
    const idx = indexes[i];
    const prefix = `[${i + 1}/${indexes.length}]`;

    let s;
    try {
      s = await login(CFG.keys[idx]);
      s.username = CFG.usernames[idx] || null;
      s.idx = idx;
      console.log(`\n${prefix} ${s.address} | Energy: ${s.user.energy ?? '?'}/${s.user.energyCapacity ?? '?'} | Twitter: ${s.user.twitterHandle || '-'}`);
    } catch (e) {
      console.error(`\n${prefix} Login error (account #${idx + 1}): ${e.message}`);
      continue;
    }

    const tag = `${prefix}[${s.address.slice(0, 8)}…]`;
    try {
      if (mode === 1 || mode === 2) await doMining(s, tag);
      if (mode === 1) await randomDelay();
      if (mode === 1 || mode === 4) await doTasks(s, tag, questMode);
      if (mode === 3) totalGems += await doClaim(s, tag) + await doExtras(s, tag);
      if (mode === 6) (await doUpgrades(s, tag, upgTypes, upgCount)).forEach(r => summary.push({ acc: idx + 1, ...r }));
      if (mode === 7) summary.push({ acc: idx + 1, ...(await doShop(s, tag, shopItem)) });
    } catch (e) {
      console.error(`${tag} Error: ${e.message}`);
    }

    if (i < indexes.length - 1) await accountDelay();
  }

  if (mode === 3) console.log(`\nTotal GEMS claimed: ${totalGems}`);
  if (summary.length) {
    console.log(`\n═══ Purchase summary ═══`);
    summary.forEach(r => console.log(`  Account ${r.acc}: ${r.name} — bought ${r.ok}${r.detail ? ` | ${r.detail}` : ''}`));
  }
  console.log('\nDone.');
}

// pm2 / systemd / Ctrl+C: stop cleanly (positions keep mining on the server side)
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { console.log(`\n${sig} received, stopping.`); process.exit(0); });
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
