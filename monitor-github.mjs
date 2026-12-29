import fs from "node:fs";
import path from "node:path";

const JOURNAL_PATH = path.resolve(process.cwd(), "data", "journal.json");

// Targets in $/oz (1 kg = 32.1507 oz)
const PROFIT_SCALP_5_OZ = 0.16;   // +$5/kg
const PROFIT_SCALP_10_OZ = 0.31;  // +$10/kg
const PROFIT_DAILY_21_OZ = 0.65;  // +$21/kg
const PROFIT_DAILY_29_OZ = 0.90;  // +$29/kg
const PROFIT_WEEKLY_45_OZ = 1.40; // +$45/kg
const PROFIT_WEEKLY_75_OZ = 2.35; // +$75/kg

// Anti-spam cooldowns & minimum entry spacing
const SCALP_COOLDOWN_MS = 15 * 60 * 1000;      // 15 min (faster scalp)
const DAILY_COOLDOWN_MS = 90 * 60 * 1000;      // 90 min
const WEEKLY_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6 hr
const MIN_GAP_SCALP = 0.10;
const MIN_GAP_DAILY = 0.35;
const MIN_GAP_WEEKLY = 0.75;

// Active session window for Fast Scalp (Sulaymaniyah / Asia-Baghdad UTC+3)
// London + NY active liquidity: 08:00 to 23:00 (avoids dead rollover hours)
const SCALP_START_HOUR = 8;
const SCALP_END_HOUR = 23;

// News blackout window (±35 minutes around high-impact USD news)
const NEWS_VETO_MS = 35 * 60 * 1000;
const NEWS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

function getBaghdadNow() {
  return new Date(Date.now() + 3 * 3600 * 1000);
}
function getBaghdadDateStr() {
  return getBaghdadNow().toISOString().slice(0, 10);
}
function getBaghdadTimeStr() {
  return getBaghdadNow().toISOString().slice(11, 16);
}
function getBaghdadHour() {
  return getBaghdadNow().getUTCHours();
}
function getBaghdadMinute() {
  return getBaghdadNow().getUTCMinutes();
}
function getBaghdadDayOfWeek() {
  return getBaghdadNow().getUTCDay(); // 0=Sun, 5=Fri, 6=Sat
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 1. LIVE SPOT & MULTI-TIMEFRAME CANDLES (15m / 1H / 4H / 1D) ----------

async function fetchLiveSilverPrice() {
  const sources = [
    async () => {
      const r = await fetchWithTimeout("https://api.gold-api.com/price/XAG");
      const d = await r.json();
      return d && typeof d.price === "number" && d.price > 10 ? d.price : null;
    },
    async () => {
      const r = await fetchWithTimeout("https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/XAG/USD");
      const d = await r.json();
      const p = d?.[0]?.spreadProfilePrices?.[0];
      if (p && typeof p.bid === "number" && typeof p.ask === "number") {
        return (p.bid + p.ask) / 2;
      }
      return null;
    }
  ];
  for (const fn of sources) {
    try {
      const val = await fn();
      if (val && val > 10) return +val.toFixed(2);
    } catch {}
  }
  return null;
}

async function fetchYahooCandles(interval, range) {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/SI=F?interval=${interval}&range=${range}`;
    const r = await fetchWithTimeout(url, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (!r.ok) return null;
    const d = await r.json();
    const res = d?.chart?.result?.[0];
    const quote = res?.indicators?.quote?.[0];
    const ts = res?.timestamp;
    if (!quote || !ts || ts.length < 20) return null;

    const candles = [];
    for (let i = 0; i < ts.length; i++) {
      const o = quote.open[i], h = quote.high[i], l = quote.low[i], c = quote.close[i];
      if (o == null || h == null || l == null || c == null) continue;
      candles.push({ t: ts[i] * 1000, o: +o, h: +h, l: +l, c: +c });
    }
    return candles.length >= 20 ? candles : null;
  } catch {
    return null;
  }
}

// Shift SI=F futures OHLC onto real XAG/USD spot price to eliminate basis-drift errors!
function alignCandlesToSpot(candles, spot) {
  if (!candles || candles.length === 0 || !spot) return { candles, basis: 0 };
  const lastRawClose = candles[candles.length - 1].c;
  const rawBasis = spot - lastRawClose;
  // Sanity guard: ignore absurd outlier basis (> $2.50/oz)
  const basis = Math.abs(rawBasis) <= 2.50 ? +rawBasis.toFixed(4) : 0;
  if (basis === 0) return { candles, basis: 0 };
  const aligned = candles.map(x => ({
    t: x.t,
    o: +(x.o + basis).toFixed(4),
    h: +(x.h + basis).toFixed(4),
    l: +(x.l + basis).toFixed(4),
    c: +(x.c + basis).toFixed(4)
  }));
  return { candles: aligned, basis };
}

// Resample 1H candles into clean 4H candles (no extra API call needed)
function resampleTo4H(candles1h) {
  if (!candles1h || candles1h.length < 8) return [];
  const buckets = new Map();
  const fourHoursMs = 4 * 60 * 60 * 1000;
  for (const c of candles1h) {
    const bucketKey = Math.floor(c.t / fourHoursMs) * fourHoursMs;
    const prev = buckets.get(bucketKey);
    if (!prev) {
      buckets.set(bucketKey, { t: bucketKey, o: c.o, h: c.h, l: c.l, c: c.c });
    } else {
      prev.h = Math.max(prev.h, c.h);
      prev.l = Math.min(prev.l, c.l);
      prev.c = c.c;
    }
  }
  return Array.from(buckets.values()).sort((a, b) => a.t - b.t);
}

// ---------- 2. HIGH-IMPACT USD NEWS BLACKOUT (FREE, ZERO API KEY) ----------

async function getHighImpactUsdNews(state) {
  const now = Date.now();
  if (state.newsCache && Array.isArray(state.newsCache.events) && (now - (state.newsCache.fetchedAt || 0)) < NEWS_CACHE_TTL_MS) {
    return state.newsCache.events;
  }
  try {
    const r = await fetchWithTimeout("https://nfs.faireconomy.media/ff_calendar_thisweek.json", {
      headers: { "User-Agent": "Mozilla/5.0" }
    });
    if (!r.ok) return state.newsCache?.events || [];
    const data = await r.json();
    if (!Array.isArray(data)) return state.newsCache?.events || [];
    const events = data
      .filter(ev => ev && ev.country === "USD" && (ev.impact === "High" || ev.impact === "Medium") && ev.date)
      .map(ev => ({
        title: String(ev.title || "USD News"),
        impact: String(ev.impact || "Medium"),
        forecast: ev.forecast ? String(ev.forecast) : "-",
        previous: ev.previous ? String(ev.previous) : "-",
        ts: Date.parse(ev.date)
      }))
      .filter(ev => Number.isFinite(ev.ts))
      .sort((a, b) => a.ts - b.ts);
    state.newsCache = { fetchedAt: now, events };
    return events;
  } catch {
    return state.newsCache?.events || [];
  }
}

function checkNewsBlackout(events, nowMs = Date.now()) {
  for (const ev of events || []) {
    if (ev.impact && ev.impact !== "High") continue;
    const diff = ev.ts - nowMs;
    if (Math.abs(diff) <= NEWS_VETO_MS) {
      return { blocked: true, title: ev.title, minsAway: Math.round(diff / 60000) };
    }
  }
  return { blocked: false, title: "", minsAway: 0 };
}

// ---------- 3. CORE INDICATORS: EMA, RSI, ATR, CANDLE PATTERNS ----------

function calcEMA(values, period) {
  if (!values || values.length < period) return null;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

function calcRSI(closes, period = 14) {
  if (!closes || closes.length <= period) return 50;
  let gains = 0, losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  if (losses === 0) return 100;
  const rs = (gains / period) / (losses / period);
  return 100 - 100 / (1 + rs);
}

// Average True Range (ATR) on closed candles only
function calcATR(candles, period = 14) {
  if (!candles || candles.length < period + 2) return null;
  const end = candles.length - 1; // exclude live unclosed bar
  const start = Math.max(1, end - period);
  let sum = 0, count = 0;
  for (let i = start; i < end; i++) {
    const curr = candles[i];
    const prev = candles[i - 1];
    const tr = Math.max(
      curr.h - curr.l,
      Math.abs(curr.h - prev.c),
      Math.abs(curr.l - prev.c)
    );
    sum += tr;
    count++;
  }
  return count > 0 ? +(sum / count).toFixed(4) : null;
}

function inspectCandlePattern(candles) {
  if (!candles || candles.length < 5) {
    return { bullish: false, bearish: false, strongRed: false, strongGreen: false, breakdownDown: false, breakoutUp: false, isGreen: false, isRed: false, nameKu: "داتا بەس نییە" };
  }
  const c = candles[candles.length - 2];  // last CLOSED candle
  const p = candles[candles.length - 3];  // previous closed candle
  const p2 = candles[candles.length - 4]; // 2 closed candles ago

  const body = Math.abs(c.c - c.o);
  const range = Math.max(c.h - c.l, 0.0001);
  const upperWick = c.h - Math.max(c.o, c.c);
  const lowerWick = Math.min(c.o, c.c) - c.l;
  const isGreen = c.c > c.o;
  const isRed = c.c < c.o;

  const isHammer = lowerWick >= body * 1.5 && lowerWick >= range * 0.45 && upperWick <= range * 0.25;
  const isShootingStar = upperWick >= body * 1.5 && upperWick >= range * 0.45 && lowerWick <= range * 0.25;
  const isBullEngulf = isGreen && p.c < p.o && c.c > p.o && c.o <= p.c;
  const isBearEngulf = isRed && p.c > p.o && c.c < p.o && c.o >= p.c;
  const strongGreen = isGreen && body >= range * 0.55;
  const strongRed = isRed && body >= range * 0.55;

  const breakdownDown = strongRed && c.c < Math.min(p.l, p2.l);
  const breakoutUp = strongGreen && c.c > Math.max(p.h, p2.h);

  const greenConfirm = isGreen && c.c > p.c && lowerWick >= upperWick;
  const redConfirm = isRed && c.c < p.c && upperWick >= lowerWick;

  let nameKu = "کاندڵی بێلایان";
  if (breakdownDown) nameKu = "شکاندنی تیژی خوارەوە (Breakdown)";
  else if (breakoutUp) nameKu = "شکاندنی تیژی سەرەوە (Breakout)";
  else if (isHammer) nameKu = "چەکووش / ڕەتکردنەوەی خوارەوە";
  else if (isBullEngulf) nameKu = "قوتدانی کڕیاران (Bull Engulf)";
  else if (isShootingStar) nameKu = "ئەستێرەی دابەزین / ڕەتکردنەوەی سەرەوە";
  else if (isBearEngulf) nameKu = "قوتدانی فرۆشیاران (Bear Engulf)";
  else if (strongGreen) nameKu = "کاندڵی سەوزی بەهێز";
  else if (strongRed) nameKu = "کاندڵی سووری بەهێز";
  else if (greenConfirm) nameKu = "پشتڕاستکردنەوەی سەوز";
  else if (redConfirm) nameKu = "پشتڕاستکردنەوەی سوور";

  return {
    bullish: isHammer || isBullEngulf || breakoutUp || (greenConfirm && !isShootingStar),
    bearish: isShootingStar || isBearEngulf || breakdownDown || (redConfirm && !isHammer),
    strongGreen,
    strongRed,
    breakdownDown,
    breakoutUp,
    isGreen,
    isRed,
    nameKu
  };
}

function explainCandleSimple(pat) {
  if (!pat || pat.nameKu === "داتا بەس نییە") return "هێشتا داتای پێویست لەبەردەستدا نییە.";
  if (pat.breakdownDown) return "کاندڵەکە بە توندی بۆ خوارەوە شکێنراوە؛ فرۆشیاران دەسەڵاتی تەواویان گرتووە.";
  if (pat.breakoutUp) return "کاندڵەکە بە هێزەوە بەرەو سەرەوە شکێنراوە؛ کڕیاران بازاڕ دەبەنە پێشەوە.";
  if (pat.bullish && pat.strongGreen) return "کڕیاران زۆر چالاکن و کاندڵەکە بە سەوزی بەهێز داخراوە — پاڵنانی بەرزبوونەوە هەیە.";
  if (pat.bearish && pat.strongRed) return "فرۆشیاران زاڵن و کاندڵەکە بە سووری بەهێز داخراوە — فشاری دابەزین هەیە.";
  if (pat.bullish) return "لە خوارەوە نرخەکە ڕەتکرایەوە و گەڕایەوە سەرەوە؛ نیشانەی هێمنی بۆ ئەگەری بەرزبوونەوە.";
  if (pat.bearish) return "لە سەرەوە نرخەکە ڕەتکرایەوە و گەڕایەوە خوارەوە؛ نیشانەی هێمنی بۆ ئەگەری دابەزین.";
  return "بازاڕ لەم کاندڵەدا دوودڵ و ئارام بوو؛ باشترە چاوەڕێی داخستنی کاندڵی دواتر بیت.";
}

// Dynamic Swing High / Low detector (replaces ALL hardcoded static zones!)
function findSwingLevels(candles, lookback = 2, maxLevels = 6) {
  if (!candles || candles.length < lookback * 2 + 5) return [];
  const levels = [];
  const end = candles.length - 2; // closed candles only
  for (let i = lookback; i < end - lookback; i++) {
    const h = candles[i].h;
    const l = candles[i].l;
    let isSwingHigh = true, isSwingLow = true;
    for (let j = i - lookback; j <= i + lookback; j++) {
      if (j === i) continue;
      if (candles[j].h >= h) isSwingHigh = false;
      if (candles[j].l <= l) isSwingLow = false;
    }
    if (isSwingHigh) levels.push({ price: +h.toFixed(2), type: "RESISTANCE" });
    if (isSwingLow) levels.push({ price: +l.toFixed(2), type: "SUPPORT" });
  }
  return levels.slice(-maxLevels);
}

// Classic Daily Pivot Points from previous CLOSED daily bar (zero hardcoding!)
function computeDailyPivots(candles1d) {
  if (!candles1d || candles1d.length < 3) return [];
  const prev = candles1d[candles1d.length - 2];
  const pp = (prev.h + prev.l + prev.c) / 3;
  const r1 = 2 * pp - prev.l;
  const s1 = 2 * pp - prev.h;
  return [
    { price: +prev.h.toFixed(2), label: "PDH (لووتکەی دوێنێ)" },
    { price: +prev.l.toFixed(2), label: "PDL (بنکەی دوێنێ)" },
    { price: +pp.toFixed(2), label: "Pivot (ناوەندی دوێنێ)" },
    { price: +r1.toFixed(2), label: "R1 (بەرگری دوێنێ)" },
    { price: +s1.toFixed(2), label: "S1 (پاڵپشتی دوێنێ)" }
  ];
}

// ---------- 4. THREE SEPARATE, SPECIALIZED ENGINES ----------

// ENGINE 1: ⚡️ Fast Scalp ($5–$10/kg) — NO ZONES! Pure Liquidity Sweep / Momentum + Session + ATR
function buildScalpEngine(spot, candles15m, candles1h, hourBaghdad, dayOfWeek, newsBlocked) {
  if (newsBlocked) return { allow: false };
  // Weekend or off-session filter (active London/NY liquidity only: 08:00–23:00 Sulaymaniyah)
  if (dayOfWeek === 0 || dayOfWeek === 6) return { allow: false };
  if (hourBaghdad < SCALP_START_HOUR || hourBaghdad >= SCALP_END_HOUR) return { allow: false };
  if (!candles15m || candles15m.length < 18) return { allow: false };

  const atr15 = calcATR(candles15m, 14) || 0.12;
  // Dead market veto: lowered so normal active 15m movement triggers signals
  if (atr15 < 0.04) return { allow: false };

  const closes15m = candles15m.map(x => x.c);
  const rsi15 = calcRSI(closes15m, 14);
  const ema20_15 = calcEMA(closes15m, 20) || spot;
  const pat15 = inspectCandlePattern(candles15m);
  const lastClosed = candles15m[candles15m.length - 2];

  const closes1h = candles1h ? candles1h.map(x => x.c) : closes15m;
  const ema20_1h = calcEMA(closes1h, 20) || spot;
  const trend1h = spot > ema20_1h ? "BULLISH" : "BEARISH";

  // Prior 6 closed 15m bars (1.5 hours) for faster, closer Liquidity Sweep
  const prior6 = candles15m.slice(-8, -2);
  const priorHigh = Math.max(...prior6.map(c => c.h));
  const priorLow = Math.min(...prior6.map(c => c.l));

  // Setup A: Fast Liquidity Sweep & Rejection (1.5H high/low sweep)
  const sweptLowBuy = lastClosed.l < priorLow && lastClosed.c > priorLow && (pat15.bullish || lastClosed.c > lastClosed.o) && rsi15 <= 52;
  const sweptHighSell = lastClosed.h > priorHigh && lastClosed.c < priorHigh && (pat15.bearish || lastClosed.c < lastClosed.o) && rsi15 >= 48;

  // Setup B: Momentum aligned with 1H trend
  const momSell = (pat15.breakdownDown || (lastClosed.c < lastClosed.o && lastClosed.c < ema20_15)) && trend1h === "BEARISH" && rsi15 > 25 && rsi15 < 58;
  const momBuy = (pat15.breakoutUp || (lastClosed.c > lastClosed.o && lastClosed.c > ema20_15)) && trend1h === "BULLISH" && rsi15 < 75 && rsi15 > 42;

  // Setup C: EMA20 Pullback (close, high-frequency scalp with 1H trend)
  const nearEma15 = Math.abs(lastClosed.c - ema20_15) <= Math.max(0.08, atr15 * 0.8);
  const pbBuy = nearEma15 && trend1h === "BULLISH" && lastClosed.c > lastClosed.o && rsi15 >= 40 && rsi15 <= 65;
  const pbSell = nearEma15 && trend1h === "BEARISH" && lastClosed.c < lastClosed.o && rsi15 >= 35 && rsi15 <= 60;

  let side = null, pct = 0, setupKu = "";
  if (sweptLowBuy) { side = "BUY"; pct = 82; setupKu = "ڕاوکردنی لیکویدیتی خوارەوە (Sweep 1.5H)"; }
  else if (sweptHighSell) { side = "SELL"; pct = 82; setupKu = "ڕاوکردنی لیکویدیتی سەرەوە (Sweep 1.5H)"; }
  else if (momSell) { side = "SELL"; pct = 78; setupKu = "مۆمێنتۆمی خوارەوە (Momentum)"; }
  else if (momBuy) { side = "BUY"; pct = 78; setupKu = "مۆمێنتۆمی سەرەوە (Momentum)"; }
  else if (pbBuy) { side = "BUY"; pct = 75; setupKu = "گەڕانەوەی EMA20 بەرەو سەرەوە"; }
  else if (pbSell) { side = "SELL"; pct = 75; setupKu = "گەڕانەوەی EMA20 بەرەو خوارەوە"; }

  if (!side) return { allow: false };

  // Default to closer +$5/kg target for higher hit rate; use +$10/kg only on strong volatility
  const use10Kg = atr15 >= 0.18;
  const targetOz = use10Kg ? PROFIT_SCALP_10_OZ : PROFIT_SCALP_5_OZ;
  const profitLabel = use10Kg ? "+$10/kg" : "+$5/kg";
  const stopOz = +clamp(atr15 * 1.25, 0.16, 0.28).toFixed(2);

  return {
    allow: true, side, pct, targetOz, stopOz, profitLabel,
    rsi15: Math.round(rsi15), atr15: +atr15.toFixed(2),
    pat15Ku: pat15.nameKu, setupKu,
    note: `بێ زۆنی جێگیر | ${setupKu} | ATR(15m): $${atr15.toFixed(2)}`
  };
}

// ENGINE 2: 📅 Daily ($21–$29/kg) — 4H Trend + 1H Dynamic Pivots/Swings + 15m Trigger
function buildDailyEngine(spot, candles15m, candles1h, candles4h, candles1d, newsBlocked) {
  if (newsBlocked) return { allow: false };
  if (!candles15m || !candles1h || candles4h.length < 10) return { allow: false };

  const atr1h = calcATR(candles1h, 14) || 0.30;
  if (atr1h < 0.12) return { allow: false };

  const closes4h = candles4h.map(x => x.c);
  const ema20_4h = calcEMA(closes4h, 20) || calcEMA(closes4h, Math.min(10, closes4h.length)) || spot;
  const trend4h = spot > ema20_4h ? "BULLISH" : "BEARISH";
  const trendKu = trend4h === "BULLISH" ? "4H بەرەو سەرەوە ↗" : "4H بەرەو خوارەوە ↘";

  const closes15m = candles15m.map(x => x.c);
  const rsi15 = calcRSI(closes15m, 14);
  const pat15 = inspectCandlePattern(candles15m);
  const pat1h = inspectCandlePattern(candles1h);

  // Build DYNAMIC intraday levels (Daily Pivots + 1H Swings — zero hardcoding!)
  const dynamicLevels = [
    ...computeDailyPivots(candles1d),
    ...findSwingLevels(candles1h, 2, 6).map(x => ({ price: x.price, label: x.type === "SUPPORT" ? "پاڵپشتیی 1H (Swing)" : "بەرگریی 1H (Swing)" }))
  ];
  const prox = clamp(atr1h * 0.55, 0.14, 0.30);
  const nearLvl = dynamicLevels.find(lvl => Math.abs(spot - lvl.price) <= prox) || null;

  let buyScore = 0, sellScore = 0;
  if (trend4h === "BULLISH") buyScore += 30;
  if (trend4h === "BEARISH") sellScore += 30;
  if (pat15.bullish) buyScore += 25;
  if (pat15.bearish) sellScore += 25;
  if (pat1h.bullish) buyScore += 20;
  if (pat1h.bearish) sellScore += 20;
  if (nearLvl) {
    if (pat15.bullish || pat1h.bullish) buyScore += 20;
    if (pat15.bearish || pat1h.bearish) sellScore += 20;
  }
  if (pat15.breakoutUp && trend4h === "BULLISH") buyScore += 15;
  if (pat15.breakdownDown && trend4h === "BEARISH") sellScore += 15;

  // Hard vetoes: never chase exhausted RSI or fight 4H trend blindly
  const buyVeto = trend4h === "BEARISH" || rsi15 > 70 || pat15.strongRed;
  const sellVeto = trend4h === "BULLISH" || rsi15 < 30 || pat15.strongGreen;

  let side = null, pct = 0;
  if (!buyVeto && buyScore >= 75 && buyScore > sellScore) { side = "BUY"; pct = Math.min(95, buyScore); }
  else if (!sellVeto && sellScore >= 75 && sellScore > buyScore) { side = "SELL"; pct = Math.min(95, sellScore); }

  if (!side) return { allow: false };

  const use29Kg = atr1h >= 0.32 || Boolean(nearLvl && (pat15.breakoutUp || pat15.breakdownDown));
  const targetOz = use29Kg ? PROFIT_DAILY_29_OZ : PROFIT_DAILY_21_OZ;
  const profitLabel = use29Kg ? "+$29/kg" : "+$21/kg";
  // Enforce healthy ~1:1.5 Risk-to-Reward using ATR(1H)
  const stopOz = +clamp(atr1h * 1.4, 0.35, Math.min(0.60, targetOz / 1.45)).toFixed(2);

  return {
    allow: true, side, pct, targetOz, stopOz, profitLabel,
    trendKu, rsi15: Math.round(rsi15), pat15Ku: pat15.nameKu,
    levelInfo: nearLvl ? `${nearLvl.label} ($${nearLvl.price.toFixed(2)})` : "ڕەوت و پێکهاتەی 4H/1H"
  };
}

// ENGINE 3: 🗓 Weekly Swing ($45–$75/kg) — 1D & 4H ONLY (ZERO 15m noise!)
function buildWeeklyEngine(spot, candles4h, candles1d) {
  if (!candles1d || candles1d.length < 25 || !candles4h || candles4h.length < 15) return { allow: false };

  const atr1d = calcATR(candles1d, 14) || 1.10;
  const closes1d = candles1d.map(x => x.c);
  const ema20_1d = calcEMA(closes1d, 20) || spot;
  const ema50_1d = calcEMA(closes1d, Math.min(50, closes1d.length)) || ema20_1d;
  const rsi1d = calcRSI(closes1d, 14);
  const rsi4h = calcRSI(candles4h.map(x => x.c), 14);

  const pat1d = inspectCandlePattern(candles1d);
  const pat4h = inspectCandlePattern(candles4h);

  // Previous week (last 5 closed trading days before today's live candle)
  const prevWeekBars = candles1d.slice(-6, -1);
  const pwh = Math.max(...prevWeekBars.map(c => c.h));
  const pwl = Math.min(...prevWeekBars.map(c => c.l));

  let trend1d = "NEUTRAL";
  if (spot > ema20_1d && ema20_1d >= ema50_1d) trend1d = "BULLISH";
  else if (spot < ema20_1d && ema20_1d <= ema50_1d) trend1d = "BEARISH";
  const trendKu = trend1d === "BULLISH" ? "1D بەرەو سەرەوە ↗" : trend1d === "BEARISH" ? "1D بەرەو خوارەوە ↘" : "1D ئاسۆیی ↔";

  const nearPwl = Math.abs(spot - pwl) <= atr1d * 0.45;
  const nearPwh = Math.abs(spot - pwh) <= atr1d * 0.45;

  let buyScore = 0, sellScore = 0;
  if (trend1d === "BULLISH") buyScore += 30;
  if (trend1d === "BEARISH") sellScore += 30;
  if (pat4h.bullish) buyScore += 25;
  if (pat4h.bearish) sellScore += 25;
  if (pat1d.bullish) buyScore += 20;
  if (pat1d.bearish) sellScore += 20;
  if (nearPwl || spot > pwh) buyScore += 15;
  if (nearPwh || spot < pwl) sellScore += 15;
  if (rsi4h <= 38) buyScore += 10;
  if (rsi4h >= 62) sellScore += 10;

  // Hard vetoes: never fight 1D trend or enter into extreme daily exhaustion
  const buyVeto = trend1d === "BEARISH" || rsi1d > 72 || pat4h.strongRed;
  const sellVeto = trend1d === "BULLISH" || rsi1d < 28 || pat4h.strongGreen;

  let side = null, pct = 0;
  if (!buyVeto && buyScore >= 75 && buyScore > sellScore) { side = "BUY"; pct = Math.min(95, buyScore); }
  else if (!sellVeto && sellScore >= 75 && sellScore > buyScore) { side = "SELL"; pct = Math.min(95, sellScore); }

  if (!side) return { allow: false };

  const use75Kg = atr1d >= 1.25 && (spot > pwh || spot < pwl);
  const targetOz = use75Kg ? PROFIT_WEEKLY_75_OZ : PROFIT_WEEKLY_45_OZ;
  const profitLabel = use75Kg ? "+$75/kg" : "+$45/kg";
  // Stop based on 1D ATR with clean cap
  const stopOz = +clamp(atr1d * 0.85, 0.85, Math.min(1.40, targetOz / 1.45)).toFixed(2);

  return {
    allow: true, side, pct, targetOz, stopOz, profitLabel,
    trendKu, rsi1d: Math.round(rsi1d), rsi4h: Math.round(rsi4h), pat4hKu: pat4h.nameKu,
    weekBounds: `W1: $${pwl.toFixed(2)} – $${pwh.toFixed(2)}`
  };
}

function isCoolingDown(signals, side, spot, cooldownMs, minGap) {
  const now = Date.now();
  return (signals || []).some(s => {
    if (s.side !== side || s.status === "CANCELLED") return false;
    const tooRecent = s.id && (now - s.id) < cooldownMs;
    const tooClose = Math.abs(s.entry - spot) < minGap && s.status === "PENDING";
    return tooRecent || tooClose;
  });
}

// ---------- 5. STATS, TELEGRAM (WITH REPLY THREADING) & REPORTS ----------

function calcGroupStats(list) {
  const total = list.length;
  const hits = list.filter(s => s.status === "HIT").length;
  const cancelled = list.filter(s => s.status === "CANCELLED").length;
  const pending = total - hits - cancelled;
  const closed = hits + cancelled;
  const winRate = closed > 0 ? Math.round((hits / closed) * 100) : 0;
  return { total, hits, cancelled, pending, closed, winRate };
}

async function sendTelegramAlert(text, replyToMessageId = null) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return null;
  try {
    const payload = { chat_id: chatId, text, parse_mode: "HTML" };
    if (replyToMessageId) {
      payload.reply_to_message_id = replyToMessageId;
      payload.allow_sending_without_reply = true;
    }
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => null);
    return data?.result?.message_id ?? null;
  } catch (err) {
    console.error("Telegram error:", err);
    return null;
  }
}

async function sendTelegramDocument(filename, htmlContent, caption) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  try {
    const form = new FormData();
    form.append("chat_id", chatId);
    form.append("caption", caption);
    form.append("document", new Blob([htmlContent], { type: "text/html;charset=utf-8" }), filename);
    await fetch(`https://api.telegram.org/bot${token}/sendDocument`, { method: "POST", body: form });
  } catch (err) {
    console.error("Telegram document error:", err);
  }
}

function formatResultCell(s) {
  if (s.status === "HIT") return `<span style="color:#15803d;font-weight:bold;">✓ تارگێت پێکرا (لە $${(s.hitPrice || s.target).toFixed(2)} - ${s.hitTime})</span>`;
  if (s.status === "CANCELLED") return `<span style="color:#be123c;font-weight:bold;">✗ هەڵوەشایەوە (لە $${(s.cancelPrice || s.stopPrice || 0).toFixed(2)} - ${s.cancelTime})</span>`;
  return `<span style="color:#b45309;font-weight:bold;">⏳ کراوەیە</span>`;
}

function buildReportHtml(title, meta, rowsArr, summaryStats) {
  const rowsHtml = rowsArr.length === 0
    ? `<tr><td colspan="7" style="text-align:center;padding:16px;color:#64748b;">هیچ پێشنیارێک تۆمار نەکراوە.</td></tr>`
    : rowsArr.map(s => `<tr>
        <td>${s.date || ""}</td>
        <td>${s.group}</td>
        <td>${s.time}</td>
        <td>${s.side === "BUY" ? "کڕین BUY" : "فرۆشتن SELL"} (${s.pct}%)</td>
        <td dir="ltr">$${s.entry.toFixed(2)}</td>
        <td dir="ltr">$${s.target.toFixed(2)} (${s.profitLabel}) / Stop: $${(s.stopPrice || 0).toFixed(2)}</td>
        <td>${formatResultCell(s)}</td>
      </tr>`).join("");

  return `<!DOCTYPE html><html lang="ckb" dir="rtl"><head><meta charset="UTF-8" /><title>${title}</title>
  <style>body{font-family:Tahoma,Arial,sans-serif;padding:24px;color:#0f172a;background:#fff}h1{font-size:20px;margin-bottom:4px}.meta{color:#475569;font-size:13px;margin-bottom:14px}.stats{display:flex;flex-wrap:wrap;gap:10px;margin-bottom:16px}.box{border:1px solid #cbd5e1;border-radius:8px;padding:10px 14px;font-size:13px}table{width:100%;border-collapse:collapse;font-size:12px}th,td{border:1px solid #cbd5e1;padding:7px 9px;text-align:right}th{background:#f1f5f9}.note{margin-top:14px;font-size:11px;color:#64748b}.btn{background:#0f172a;color:#fff;border:none;padding:8px 16px;border-radius:6px;cursor:pointer;margin-bottom:14px}@media print{.btn{display:none}}</style></head>
  <body><button class="btn" onclick="window.print()">داگرتن / چاپکردن وەک PDF</button>
  <h1>${title}</h1>
  <div class="meta">${meta}</div>
  <div class="stats">
    <div class="box"><b>کۆی گشتی:</b> ${summaryStats.total}</div>
    <div class="box" style="color:#15803d;"><b>سەرکەوتوو (✓):</b> ${summaryStats.hits}</div>
    <div class="box" style="color:#be123c;"><b>هەڵوەشاوە (✗):</b> ${summaryStats.cancelled}</div>
    <div class="box"><b>کراوە (⏳):</b> ${summaryStats.pending}</div>
    <div class="box"><b>Win Rate (داخراوەکان):</b> ${summaryStats.winRate}%</div>
  </div>
  <table><thead><tr><th>بەروار</th><th>بەش</th><th>کات</th><th>بڕیار</th><th>داغڵبوون</th><th>تارگێت / هەڵوەشانەوە</th><th>ئەنجام</th></tr></thead><tbody>${rowsHtml}</tbody></table>
  <div class="note">تێبینی: ئەم ڕاپۆرتە ئاماری ڕاستەقینەی سیستەمی V4ـیە و هیچ گەرەنتییەکی قازانجی داهاتوو ناگرێتەوە.</div></body></html>`;
}

// ---------- 6. MAIN 3-MINUTE V4 CYCLE ----------

export async function runMonitorCycle() {
  const today = getBaghdadDateStr();
  const timeStr = getBaghdadTimeStr();
  const hourBaghdad = getBaghdadHour();
  const minBaghdad = getBaghdadMinute();
  const dayOfWeek = getBaghdadDayOfWeek();

  let state = null;
  try {
    if (fs.existsSync(JOURNAL_PATH)) {
      state = JSON.parse(fs.readFileSync(JOURNAL_PATH, "utf-8"));
    }
  } catch {}
  if (!state || !state.date) {
    state = {
      date: today, lastSpot: 41.80, lastChecked: timeStr,
      lastReportDate: "", lastWeeklyReportDate: "",
      scalpSignals: [], dailySignals: [], weeklySignals: [], prevArchive: [],
      newsCache: null
    };
  }
  if (!Array.isArray(state.scalpSignals)) state.scalpSignals = [];
  if (!Array.isArray(state.dailySignals)) state.dailySignals = [];
  if (!Array.isArray(state.weeklySignals)) state.weeklySignals = [];

  if (state.date !== today) {
    const allCount = state.scalpSignals.length + state.dailySignals.length + state.weeklySignals.length;
    if (allCount > 0) {
      state.prevArchive.unshift({
        date: state.date,
        scalpSignals: state.scalpSignals,
        dailySignals: state.dailySignals,
        weeklySignals: state.weeklySignals
      });
      if (state.prevArchive.length > 30) state.prevArchive = state.prevArchive.slice(0, 30);
    }
    state.date = today;
    state.scalpSignals = [];
    state.dailySignals = [];
    state.weeklySignals = [];
  }

  const [spotRaw, raw15m, raw1h, raw1d, usdEvents] = await Promise.all([
    fetchLiveSilverPrice(),
    fetchYahooCandles("15m", "5d"),
    fetchYahooCandles("1h", "1mo"),
    fetchYahooCandles("1d", "6mo"),
    getHighImpactUsdNews(state)
  ]);

  const spot = spotRaw || (raw15m ? +raw15m[raw15m.length - 1].c.toFixed(2) : null);
  if (!spot) return state;

  // Align ALL futures OHLC series onto live XAG/USD spot (fixes basis mismatch!)
  const { candles: candles15m, basis } = alignCandlesToSpot(raw15m, spot);
  const { candles: candles1h } = alignCandlesToSpot(raw1h, spot);
  const { candles: candles1d } = alignCandlesToSpot(raw1d, spot);
  const candles4h = resampleTo4H(candles1h);

  const last15mClose = candles15m && candles15m.length >= 2 ? candles15m[candles15m.length - 2].c : spot;
  const last1hClose = candles1h && candles1h.length >= 2 ? candles1h[candles1h.length - 2].c : spot;
  const last4hClose = candles4h && candles4h.length >= 2 ? candles4h[candles4h.length - 2].c : last1hClose;

  const newsCheck = checkNewsBlackout(usdEvents);

  // Build V4.1 live marketData snapshot for index.html (Dynamic Zones, Simple Candles, Dynamic USD News)
  const pat15Live = inspectCandlePattern(candles15m);
  const pat1hLive = inspectCandlePattern(candles1h);
  const pat4hLive = inspectCandlePattern(candles4h);
  const pat1dLive = inspectCandlePattern(candles1d);

  const ema20_4h_live = candles4h.length >= 10 ? (calcEMA(candles4h.map(x => x.c), 20) || calcEMA(candles4h.map(x => x.c), 10) || spot) : spot;
  const trend4hLive = spot > ema20_4h_live ? "BULLISH" : "BEARISH";
  const ema20_1d_live = candles1d && candles1d.length >= 20 ? (calcEMA(candles1d.map(x => x.c), 20) || spot) : spot;
  const ema50_1d_live = candles1d && candles1d.length >= 30 ? (calcEMA(candles1d.map(x => x.c), Math.min(50, candles1d.length)) || ema20_1d_live) : ema20_1d_live;
  let trend1dLive = "NEUTRAL";
  if (spot > ema20_1d_live && ema20_1d_live >= ema50_1d_live) trend1dLive = "BULLISH";
  else if (spot < ema20_1d_live && ema20_1d_live <= ema50_1d_live) trend1dLive = "BEARISH";

  const atr1hLive = calcATR(candles1h, 14) || 0.30;
  const atr1dLive = calcATR(candles1d, 14) || 1.10;
  const dailyHalf = +clamp(atr1hLive * 0.25, 0.08, 0.18).toFixed(2);
  const weeklyHalf = +clamp(atr1dLive * 0.18, 0.18, 0.40).toFixed(2);
  const toZone = (center, half, label, role) => ({
    price: +center.toFixed(2),
    low: +(center - half).toFixed(2),
    high: +(center + half).toFixed(2),
    label,
    role
  });

  // Cluster overlapping levels into confluent zones and return the BEST 4 (2 Resistance + 2 Support)
  const pickTop4Zones = (rawList, half, spotPrice) => {
    if (!rawList || rawList.length === 0) return [];
    const sorted = [...rawList].sort((a, b) => a.price - b.price);
    const clusters = [];
    for (const item of sorted) {
      const last = clusters[clusters.length - 1];
      if (last && Math.abs(item.price - last.avg) <= half * 1.6) {
        last.items.push(item);
        last.avg = last.items.reduce((s, x) => s + x.price, 0) / last.items.length;
      } else {
        clusters.push({ items: [item], avg: item.price });
      }
    }
    const merged = clusters.map(cl => {
      const primary = cl.items[0];
      const lbl = cl.items.length > 1
        ? `${primary.label} (+${cl.items.length - 1} بەهێزتر)`
        : primary.label;
      return {
        price: +cl.avg.toFixed(2),
        low: +(cl.avg - half).toFixed(2),
        high: +(cl.avg + half).toFixed(2),
        label: lbl,
        role: cl.avg >= spotPrice ? "RESISTANCE" : "SUPPORT",
        strength: cl.items.length
      };
    });
    const res = merged.filter(z => z.price >= spotPrice).sort((a, b) => a.price - b.price);
    const sup = merged.filter(z => z.price < spotPrice).sort((a, b) => b.price - a.price);
    const picked = [...res.slice(0, 2), ...sup.slice(0, 2)];
    if (picked.length < 4) {
      const rest = merged.filter(z => !picked.includes(z)).sort((a, b) => b.strength - a.strength || Math.abs(a.price - spotPrice) - Math.abs(b.price - spotPrice));
      for (const z of rest) {
        if (picked.length >= 4) break;
        picked.push(z);
      }
    }
    return picked.map(({ strength, ...z }) => z).sort((a, b) => b.price - a.price);
  };

  const dailyCandidates = [
    ...computeDailyPivots(candles1d).map(lvl => toZone(lvl.price, dailyHalf, lvl.label, lvl.price >= spot ? "RESISTANCE" : "SUPPORT")),
    ...findSwingLevels(candles1h, 2, 6).map(lvl => toZone(lvl.price, dailyHalf, lvl.type === "SUPPORT" ? "پاڵپشتیی 1H (Swing)" : "بەرگریی 1H (Swing)", lvl.type))
  ];
  const dailyZonesTop4 = pickTop4Zones(dailyCandidates, dailyHalf, spot);

  let weeklyZonesTop4 = [];
  if (candles1d && candles1d.length >= 10) {
    const prevWk = candles1d.slice(-6, -1);
    const pwh = +Math.max(...prevWk.map(c => c.h)).toFixed(2);
    const pwl = +Math.min(...prevWk.map(c => c.l)).toFixed(2);
    const weeklyCandidates = [
      toZone(pwh, weeklyHalf, "PWH (لووتکەی هەفتەی پێشوو)", "RESISTANCE"),
      toZone(pwl, weeklyHalf, "PWL (بنکەی هەفتەی پێشوو)", "SUPPORT"),
      toZone(ema20_1d_live, weeklyHalf, "1D EMA20 (ناوەندی ٢٠ ڕۆژ)", ema20_1d_live >= spot ? "RESISTANCE" : "SUPPORT"),
      toZone(ema50_1d_live, weeklyHalf, "1D EMA50 (ناوەندی ٥٠ ڕۆژ)", ema50_1d_live >= spot ? "RESISTANCE" : "SUPPORT"),
      ...findSwingLevels(candles1d, 2, 4).map(lvl => toZone(lvl.price, weeklyHalf, lvl.type === "SUPPORT" ? "پاڵپشتیی ڕۆژانە (1D Swing)" : "بەرگریی ڕۆژانە (1D Swing)", lvl.type))
    ];
    weeklyZonesTop4 = pickTop4Zones(weeklyCandidates, weeklyHalf, spot);
  }

  const nowMs = Date.now();
  const formattedNews = (usdEvents || [])
    .filter(ev => ev.ts >= nowMs - 6 * 3600 * 1000 && ev.ts <= nowMs + 72 * 3600 * 1000)
    .slice(0, 8)
    .map(ev => {
      const bag = new Date(ev.ts + 3 * 3600 * 1000);
      return {
        title: ev.title,
        impact: ev.impact || "Medium",
        forecast: ev.forecast || "-",
        previous: ev.previous || "-",
        dateStr: bag.toISOString().slice(5, 10),
        timeStr: bag.toISOString().slice(11, 16),
        ts: ev.ts
      };
    });

  state.marketData = {
    updatedAt: `${today} ${timeStr}`,
    basis,
    daily: {
      zones: dailyZonesTop4,
      candles: {
        trendKu: trend4hLive === "BULLISH" ? "بەرەو سەرەوە ↗" : "بەرەو خوارەوە ↘",
        trendCode: trend4hLive,
        rsi15: Math.round(calcRSI((candles15m || []).map(x => x.c), 14)),
        atr1h: +(calcATR(candles1h, 14) || 0).toFixed(2),
        c15m: { nameKu: pat15Live.nameKu, simpleKu: explainCandleSimple(pat15Live), bull: pat15Live.bullish, bear: pat15Live.bearish },
        c1h: { nameKu: pat1hLive.nameKu, simpleKu: explainCandleSimple(pat1hLive), bull: pat1hLive.bullish, bear: pat1hLive.bearish }
      }
    },
    weekly: {
      zones: weeklyZonesTop4,
      candles: {
        trendKu: trend1dLive === "BULLISH" ? "بەرەو سەرەوە ↗" : (trend1dLive === "BEARISH" ? "بەرەو خوارەوە ↘" : "ئاسۆیی ↔"),
        trendCode: trend1dLive,
        rsi1d: Math.round(calcRSI((candles1d || []).map(x => x.c), 14)),
        rsi4h: Math.round(calcRSI((candles4h || []).map(x => x.c), 14)),
        atr1d: +(calcATR(candles1d, 14) || 0).toFixed(2),
        c4h: { nameKu: pat4hLive.nameKu, simpleKu: explainCandleSimple(pat4hLive), bull: pat4hLive.bullish, bear: pat4hLive.bearish },
        c1d: { nameKu: pat1dLive.nameKu, simpleKu: explainCandleSimple(pat1dLive), bull: pat1dLive.bullish, bear: pat1dLive.bearish }
      }
    },
    news: formattedNews
  };

  state.lastSpot = spot;
  state.lastChecked = `${today} ${timeStr} (سلێمانی | V4.1${Math.abs(basis) > 0 ? ` | Basis ${basis >= 0 ? "+" : ""}${basis.toFixed(2)}` : ""}${newsCheck.blocked ? " | هەواڵی USD" : ""})`;
  const pendingAlerts = [];

  // 1. Check ALL open PENDING signals using TIER-APPROPRIATE closed candle for invalidation!
  //    Fast Scalp -> closed 15m | Daily -> closed 1H | Weekly -> closed 4H
  const labelMap = { scalpSignals: "خێرای سلێمانی ($5–$10/kg)", dailySignals: "ڕۆژانە ($21–$29/kg)", weeklySignals: "هەفتانە ($45–$75/kg)" };
  const tfMap = { scalpSignals: "15m", dailySignals: "1H", weeklySignals: "4H" };
  const fallbackStopMap = { scalpSignals: 0.24, dailySignals: 0.45, weeklySignals: 1.00 };

  for (const listName of ["scalpSignals", "dailySignals", "weeklySignals"]) {
    const checkClose = listName === "weeklySignals" ? last4hClose : (listName === "dailySignals" ? last1hClose : last15mClose);

    for (const sig of state[listName]) {
      if (sig.status !== "PENDING") continue;
      if (!sig.stopPrice) {
        const fb = fallbackStopMap[listName];
        sig.stopPrice = sig.side === "BUY" ? +(sig.entry - fb).toFixed(2) : +(sig.entry + fb).toFixed(2);
      }

      const hitBuy = sig.side === "BUY" && spot >= sig.target;
      const hitSell = sig.side === "SELL" && spot <= sig.target;
      const cancelBuy = sig.side === "BUY" && checkClose <= sig.stopPrice;
      const cancelSell = sig.side === "SELL" && checkClose >= sig.stopPrice;

      if (hitBuy || hitSell) {
        sig.status = "HIT";
        sig.hitTime = timeStr;
        sig.hitPrice = spot;
        pendingAlerts.push({
          replyTo: sig.telegramMessageId || null,
          text:
            `✅ <b>تارگێت پێکرا — سەرکەوتوو! (${labelMap[listName]})</b>\n` +
            `• جۆر: <b>${sig.side === "BUY" ? "کڕین BUY" : "فرۆشتن SELL"}</b> (${sig.pct}%)\n` +
            `• داغڵبوون: <b>$${sig.entry.toFixed(2)}</b> → تارگێت: <b>$${sig.target.toFixed(2)}</b> (${sig.profitLabel})\n` +
            `• نرخی پێکان: <b>$${spot.toFixed(2)}</b> (کاتژمێر ${timeStr})`
        });
      } else if (cancelBuy || cancelSell) {
        sig.status = "CANCELLED";
        sig.cancelTime = timeStr;
        sig.cancelPrice = +checkClose.toFixed(2);
        pendingAlerts.push({
          replyTo: sig.telegramMessageId || null,
          text:
            `⚠️ <b>مامەڵەکە هەڵوەشایەوە — پاراستنی سەرمایە (${labelMap[listName]})</b>\n` +
            `• جۆر: <b>${sig.side === "BUY" ? "کڕین BUY" : "فرۆشتن SELL"}</b> لە <b>$${sig.entry.toFixed(2)}</b>\n` +
            `• هۆکار: داخستنی کاندڵی ${tfMap[listName]} لە دژی شیکارییەکە (لە <b>$${checkClose.toFixed(2)}</b>)\n` +
            `• خاڵی هەڵوەشانەوە: <b>$${sig.stopPrice.toFixed(2)}</b> — چاوەڕێی شیکاریی نوێ بکە.`
        });
      }
    }
  }

  // 2. ⚡️ Fast Scalp Engine (NO zones — Sweep/Momentum + Session + ATR + News Veto)
  const scalpDec = buildScalpEngine(spot, candles15m, candles1h, hourBaghdad, dayOfWeek, newsCheck.blocked);
  if (scalpDec.allow && !isCoolingDown(state.scalpSignals, scalpDec.side, spot, SCALP_COOLDOWN_MS, MIN_GAP_SCALP)) {
    const target = scalpDec.side === "BUY" ? +(spot + scalpDec.targetOz).toFixed(2) : +(spot - scalpDec.targetOz).toFixed(2);
    const stopPrice = scalpDec.side === "BUY" ? +(spot - scalpDec.stopOz).toFixed(2) : +(spot + scalpDec.stopOz).toFixed(2);
    const newScalp = {
      id: Date.now(), time: timeStr, side: scalpDec.side, pct: scalpDec.pct,
      entry: spot, target, stopPrice, profitLabel: scalpDec.profitLabel,
      status: "PENDING", hitTime: null, telegramMessageId: null
    };
    state.scalpSignals.unshift(newScalp);
    pendingAlerts.push({
      sigRef: newScalp,
      text:
        `⚡️ <b>مامەڵەی خێرای سلێمانی V4 (${scalpDec.pct}%)</b>\n` +
        `• بڕیار: <b>${scalpDec.side === "BUY" ? "کڕینی خێرا BUY" : "فرۆشتنی خێرا SELL"}</b>\n` +
        `• داغڵبوون: <b>$${spot.toFixed(2)}</b> | تارگێت: <b>$${target.toFixed(2)}</b> (${scalpDec.profitLabel})\n` +
        `• هەڵوەشانەوە (15m): <b>$${stopPrice.toFixed(2)}</b>\n` +
        `• کاندڵ: <b>${scalpDec.pat15Ku}</b> | RSI(15m): <b>${scalpDec.rsi15}</b>\n` +
        `• ${scalpDec.note}`
    });
  }

  // 3. 📅 Daily Engine (4H trend + Dynamic Pivots/Swings + 15m trigger + ATR + News Veto)
  const dailyDec = buildDailyEngine(spot, candles15m, candles1h, candles4h, candles1d, newsCheck.blocked);
  if (dailyDec.allow && !isCoolingDown(state.dailySignals, dailyDec.side, spot, DAILY_COOLDOWN_MS, MIN_GAP_DAILY)) {
    const target = dailyDec.side === "BUY" ? +(spot + dailyDec.targetOz).toFixed(2) : +(spot - dailyDec.targetOz).toFixed(2);
    const stopPrice = dailyDec.side === "BUY" ? +(spot - dailyDec.stopOz).toFixed(2) : +(spot + dailyDec.stopOz).toFixed(2);
    const newDaily = {
      id: Date.now() + 1, time: timeStr, side: dailyDec.side, pct: dailyDec.pct,
      entry: spot, target, stopPrice, profitLabel: dailyDec.profitLabel,
      status: "PENDING", hitTime: null, telegramMessageId: null
    };
    state.dailySignals.unshift(newDaily);
    pendingAlerts.push({
      sigRef: newDaily,
      text:
        `🔔 <b>پێشنیاری زیرەکی ڕۆژانە V4 (${dailyDec.pct}%)</b>\n` +
        `• بڕیار: <b>${dailyDec.side === "BUY" ? "کڕین BUY" : "فرۆشتن SELL"}</b>\n` +
        `• داغڵبوون: <b>$${spot.toFixed(2)}</b> | تارگێت: <b>$${target.toFixed(2)}</b> (${dailyDec.profitLabel})\n` +
        `• هەڵوەشانەوە (1H): <b>$${stopPrice.toFixed(2)}</b>\n` +
        `• ڕەوت: <b>${dailyDec.trendKu}</b> | RSI(15m): <b>${dailyDec.rsi15}</b>\n` +
        `• کاندڵی 15m: <b>${dailyDec.pat15Ku}</b> | ${dailyDec.levelInfo}`
    });
  }

  // 4. 🗓 Weekly Swing Engine (1D & 4H ONLY — ZERO 15m noise!)
  const weeklyDec = buildWeeklyEngine(spot, candles4h, candles1d);
  if (weeklyDec.allow && !isCoolingDown(state.weeklySignals, weeklyDec.side, spot, WEEKLY_COOLDOWN_MS, MIN_GAP_WEEKLY)) {
    const target = weeklyDec.side === "BUY" ? +(spot + weeklyDec.targetOz).toFixed(2) : +(spot - weeklyDec.targetOz).toFixed(2);
    const stopPrice = weeklyDec.side === "BUY" ? +(spot - weeklyDec.stopOz).toFixed(2) : +(spot + weeklyDec.stopOz).toFixed(2);
    const newWeekly = {
      id: Date.now() + 2, time: timeStr, side: weeklyDec.side, pct: weeklyDec.pct,
      entry: spot, target, stopPrice, profitLabel: weeklyDec.profitLabel,
      status: "PENDING", hitTime: null, telegramMessageId: null
    };
    state.weeklySignals.unshift(newWeekly);
    pendingAlerts.push({
      sigRef: newWeekly,
      text:
        `🚨 <b>پێشنیاری زیرەکی هەفتانە V4 (${weeklyDec.pct}%)</b>\n` +
        `• بڕیار: <b>${weeklyDec.side === "BUY" ? "کڕینی هەفتە BUY" : "فرۆشتنی هەفتە SELL"}</b>\n` +
        `• داغڵبوون: <b>$${spot.toFixed(2)}</b> | تارگێت: <b>$${target.toFixed(2)}</b> (${weeklyDec.profitLabel})\n` +
        `• هەڵوەشانەوە (4H): <b>$${stopPrice.toFixed(2)}</b>\n` +
        `• ڕەوت: <b>${weeklyDec.trendKu}</b> | RSI(1D): <b>${weeklyDec.rsi1d}</b> | RSI(4H): <b>${weeklyDec.rsi4h}</b>\n` +
        `• کاندڵی 4H: <b>${weeklyDec.pat4hKu}</b> | ${weeklyDec.weekBounds}`
    });
  }

  // 5. Nightly 11:30 PM Audit-Ready Report
  if (hourBaghdad === 23 && minBaghdad >= 30 && state.lastReportDate !== today) {
    const allRows = [
      ...state.scalpSignals.map(s => ({ ...s, date: today, group: "خێرای سلێمانی" })),
      ...state.dailySignals.map(s => ({ ...s, date: today, group: "ڕۆژانە" })),
      ...state.weeklySignals.map(s => ({ ...s, date: today, group: "هەفتانە" }))
    ];
    const stAll = calcGroupStats(allRows);
    const stS = calcGroupStats(state.scalpSignals);
    const stD = calcGroupStats(state.dailySignals);
    const stW = calcGroupStats(state.weeklySignals);

    await sendTelegramAlert(
      `📊 <b>ڕاپۆرتی کۆتایی ڕۆژ (${today}) — ١١:٣٠ی شەو</b>\n` +
      `• کۆی گشتی: <b>${stAll.total}</b> | ✓ پێکرا: <b>${stAll.hits}</b> | ✗ هەڵوەشایەوە: <b>${stAll.cancelled}</b> | ⏳ کراوە: <b>${stAll.pending}</b>\n` +
      `• <b>Win Rate: ${stAll.winRate}%</b>\n` +
      `• خێرا: ${stS.hits}/${stS.closed} (${stS.winRate}%) | ڕۆژانە: ${stD.hits}/${stD.closed} (${stD.winRate}%) | هەفتانە: ${stW.hits}/${stW.closed} (${stW.winRate}%)`
    );
    const html = buildReportHtml(`ڕاپۆرتی ڕۆژانەی زیو — ${today}`, `بەروار: ${today} | دوایین نرخ: $${spot.toFixed(2)}/oz`, allRows, stAll);
    await sendTelegramDocument(`silver-report-${today}.html`, html, `ڕاپۆرتی ئەمڕۆ (${today}) — ئاماری ڕاستەقینەی V4.`);
    state.lastReportDate = today;
  }

  // 6. Weekly Friday 11:45 PM Audit-Ready Report
  if (dayOfWeek === 5 && hourBaghdad === 23 && minBaghdad >= 45 && state.lastWeeklyReportDate !== today) {
    const days = [
      { date: today, scalpSignals: state.scalpSignals, dailySignals: state.dailySignals, weeklySignals: state.weeklySignals },
      ...(state.prevArchive || []).slice(0, 6)
    ];
    const allRows = [];
    for (const day of days) {
      for (const s of (day.scalpSignals || [])) allRows.push({ ...s, date: day.date, group: "خێرای سلێمانی" });
      for (const s of (day.dailySignals || [])) allRows.push({ ...s, date: day.date, group: "ڕۆژانە" });
      for (const s of (day.weeklySignals || [])) allRows.push({ ...s, date: day.date, group: "هەفتانە" });
    }
    const stAll = calcGroupStats(allRows);
    await sendTelegramAlert(
      `🗓 <b>ڕاپۆرتی کۆتایی هەفتە (${today}) — هەینی ١١:٤٥ی شەو</b>\n` +
      `• کۆی هەفتە: <b>${stAll.total}</b> | ✓ پێکرا: <b>${stAll.hits}</b> | ✗ هەڵوەشایەوە: <b>${stAll.cancelled}</b>\n` +
      `• <b>Win Rateی هەفتە: ${stAll.winRate}%</b>`
    );
    const html = buildReportHtml(`ڕاپۆرتی کۆتایی هەفتەی زیو — ${today}`, `بەروار: ${today} | دوایین نرخ: $${spot.toFixed(2)}/oz`, allRows, stAll);
    await sendTelegramDocument(`silver-weekly-report-${today}.html`, html, `ڕاپۆرتی کۆتایی هەفتە (${today}) — ئامادەیە بۆ PDF.`);
    state.lastWeeklyReportDate = today;
  }

  for (const alert of pendingAlerts) {
    const sentId = await sendTelegramAlert(alert.text, alert.replyTo || null);
    if (alert.sigRef && sentId) {
      alert.sigRef.telegramMessageId = sentId;
    }
  }
  fs.mkdirSync(path.dirname(JOURNAL_PATH), { recursive: true });
  fs.writeFileSync(JOURNAL_PATH, JSON.stringify(state, null, 2), "utf-8");
  return state;
}

runMonitorCycle()
  .then(() => {
    console.log("SilverTarget V4.1 GitHub Actions cycle completed.");
    process.exit(0);
  })
  .catch((err) => {
    console.error("Monitor cycle error:", err);
    process.exit(1);
  });
