const {liveSelectionEligible,halfwayPlayed,selectionWinningNow,conditionFootballModel}=require('./lib/liveModel');
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const {safeAuthDiagnostics}=require('./lib/sportyAuthDiagnostics');
const {createBookingRequests}=require('./lib/sportyBookingRequests');
const {createTelegramRunRequests}=require('./lib/telegramRunRequests');

const app = express();
app.set('trust proxy', 1); // Render forwards the real client IP.
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data', 'predictions.json');
const { getFootballMarket, getSportMarket, getLiveSportMarket, validateLiveSelections, getBooking, bookBet, SPORT_CONFIG, direct: sportyDirect } = require('./lib/sportybet');
app.use('/api/sportybet/ticket', require('./lib/publicTicketLookup').createPublicTicketRouter({ getBooking }));
app.use('/mcp', require('./lib/chatgptMcp').createChatgptMcpRouter({ getBooking, bookBet }));
app.use('/mcp-public', require('./lib/chatgptMcp').createChatgptMcpRouter({ getBooking, bookBet, publicAccess: true }));
const { buildCandidates, selectAutoBet, passesRedFlagFilter } = require('./lib/autoPicker');
const { sendTelegramMessage, sendTelegramMessageTo, telegramRequest, sendTelegramAiMessageTo, telegramAiRequest } = require('./lib/telegram');
const { PLANS: TELEGRAM_AI_PLANS, ALL_BET_IDS: TELEGRAM_AI_ALL_BET_IDS, SPECIAL_BET_IDS: TELEGRAM_SPECIAL_BET_IDS, allowedBetIdsForPlan: telegramAiAllowedBetIdsForPlan, getUser: getTelegramAiUser, saveUser: saveTelegramAiUser, getPlan: getTelegramAiPlan, consume: consumeTelegramAiUsage, activatePlan: activateTelegramAiPlan, addExtraTickets: addTelegramAiExtraTickets, hasTicketCredit: telegramAiHasTicketCredit, parseNaturalRequest: parseTelegramAiRequest, planKeyboard: telegramAiPlanKeyboard, ticketLimitKeyboard: telegramAiTicketLimitKeyboard, mainKeyboard: telegramAiMainKeyboard, builderSummary: telegramAiBuilderSummary, builderKeyboard: telegramAiBuilderKeyboard, sportKeyboard: telegramAiSportKeyboard, targetKeyboard: telegramAiTargetKeyboard, probabilityKeyboard: telegramAiProbabilityKeyboard, minOddKeyboard: telegramAiMinOddKeyboard, edgeKeyboard: telegramAiEdgeKeyboard, maxGamesKeyboard: telegramAiMaxGamesKeyboard, marketsKeyboard: telegramAiMarketsKeyboard, analyzerSummary: telegramAiAnalyzerSummary, analyzerKeyboard: telegramAiAnalyzerKeyboard, analyzerAnalysisKeyboard: telegramAiAnalyzerAnalysisKeyboard, analyzerProbKeyboard: telegramAiAnalyzerProbKeyboard, analyzerHorizonKeyboard: telegramAiAnalyzerHorizonKeyboard, resultKeyboard: telegramAiResultKeyboard, plansText: telegramAiPlansText } = require('./lib/telegramAiBot');
const { trackTelegramSlip, evaluateBooking, listTrackedSlips, updateTrackedTicket } = require('./lib/slipTracker');
const { watDateKey } = require('./lib/dailyScheduleGuard');
const { selectTelegramMixedWithSportPriority } = require('./lib/telegramMixedSelector');
const { enrichSportyFixtures, cleanPredictions, STATS_KEY, STATS_FILE } = require('./lib/sportyFootballModel');
const {sportyRequest,withFreshSportyRequest,withPublicSportyRequest,memoSportyRead}=require('./lib/sportyRequest');
const { sanitizeStats } = require('./lib/sportyFootballStats');
const {createPublicCache,validatePublicSelections,marketInputs}=require('./lib/sportyPublicCache');
const {createWatScheduler,createWatSlotJob,watParts}=require('./lib/watScheduler');
const {finalEvent,bookingLegs,matchingLeg,settleSelection}=require('./lib/liveSettlement');
const {PLANS:NEXT12H_PLANS,runNext12hPicks}=require('./lib/telegramNext12h');
const {createTelegramHourlyScheduler}=require('./lib/telegramHourlyScheduler');
const {watHourKey}=require('./lib/telegramQuickCash');
const {selectionKey:sportySelectionKey}=require('./lib/sportyPublicCache');
const {refreshTicketResults,buildPerformanceReport,performanceText,registerTelegramPerformanceRoute}=require('./lib/telegramPerformance');
const { addObservedCode, importSportySocialBatch, buildLeaderboard, readStore: readCopyHubStore, scanXRecent, settlePending: settleCopyHubPending, forgetSportySocial, getPunterProfile } = require('./lib/copyHub');
const bookingRequests=createBookingRequests({getRedis,runInScope:fn=>withFreshSportyRequest(fn,{reset:true})});
console.info('[Runtime memory] startup '+JSON.stringify(require('./lib/runtimeMemory').snapshot()));
const redisConnection=require('./lib/redisConnection').createRedisConnection({createClient:options=>require('redis').createClient(options)});
require('./lib/sportyH2h').configureCache({getRedis});
async function getRedis(){return redisConnection.get();}

function copyHubEnabled() {
  return String(process.env.COPY_HUB_ENABLED || '').toLowerCase() === 'true';
}

function authorizeCopyHub(req) {
  const secret = process.env.COPY_HUB_SECRET || '';
  return !!secret && req.headers['x-copy-hub-secret'] === secret;
}


function authorizeTelegramJob(req) {
  const secret = process.env.TELEGRAM_JOB_SECRET || '';
  return !!secret && req.headers['x-telegram-job-secret'] === secret;
}

function authorizeHandballCollector(req) {
  const secret = process.env.TELEGRAM_JOB_SECRET || '';
  return !!secret && req.headers['x-telegram-job-secret'] === secret;
}

function validFutureKickoff(value) {
  const ms = new Date(value || '').getTime();
  const buffer = Math.max(0, parseInt(process.env.SPORTYBET_KICKOFF_BUFFER_SECONDS || '60', 10))*1000;
  return Number.isFinite(ms) && ms > Date.now() + buffer;
}

function flattenHandballEvents(events, kind='winner') {
  const rows=[];
  for(const e of Array.isArray(events)?events:[]) {
    if(!e?.eventId || !e?.homeTeamName || !e?.awayTeamName || !validFutureKickoff(e?.kickoffTime)) continue;
    const markets=Array.isArray(e.markets)?e.markets:[];
    for(const m of markets) {
      const mid=String(m?.marketId||'');
      const desc=String(m?.marketDesc||'');
      const isWinner = kind==='winner' && (mid==='1' || /1x2|winner/i.test(desc));
      const isTotals = kind==='totals' && (mid==='18' || /total goals|over\/under|total/i.test(desc));
      if(!isWinner && !isTotals) continue;
      for(const o of Array.isArray(m?.outcomes)?m.outcomes:[]) {
        const odds=Number(o?.odds);
        if(!Number.isFinite(odds)||odds<=1) continue;
        rows.push({
          sport:'Handball',
          sportId:String(e.sportId||'sr:sport:6'),
          eventId:String(e.eventId),
          gameId:e.gameId!=null?String(e.gameId):null,
          home:e.homeTeamName,
          away:e.awayTeamName,
          tournament:e.tournament||'',
          kickoffUtc:e.kickoffTime,
          marketId:mid,
          marketDesc:desc,
          specifier:m?.specifier ?? o?.specifier ?? null,
          outcomeId:String(o?.outcomeId||''),
          outcomeDesc:String(o?.outcomeDesc||''),
          odds,
        });
      }
    }
  }
  return rows;
}

async function saveHandballSnapshot(snapshot) {
  handballSnapshotMemory=snapshot;
  const client=await getRedis();
  if(client) await client.set(HANDBALL_SNAPSHOT_REDIS_KEY,JSON.stringify(snapshot),{EX:Math.max(3600,parseInt(process.env.HANDBALL_SNAPSHOT_TTL_SECONDS||'46800',10))});
}

async function loadHandballSnapshot() {
  const client=await getRedis();
  if(client) {
    const raw=await client.get(HANDBALL_SNAPSHOT_REDIS_KEY);
    if(raw) {
      try { return JSON.parse(raw); } catch {}
    }
  }
  return handballSnapshotMemory || {fetchedAt:null,events:[]};
}

async function loadHandballMarket(kind='winner') {
  const snap=await loadHandballSnapshot();
  const rows=flattenHandballEvents(snap?.events||[],kind);
  return {
    sport:'handball',
    market:kind,
    marketLabel:kind==='winner'?'1X2 / Match Winner':'Total Goals',
    fetchedAt:snap?.fetchedAt||null,
    collectorVersion:snap?.collectorVersion||'V4',
    totalReturned:rows.length,
    rows,
  };
}


function flattenVolleyballEvents(events, kind='winner') {
  const rows=[];
  for(const e of Array.isArray(events)?events:[]) {
    if(!e?.eventId || !e?.homeTeamName || !e?.awayTeamName || !validFutureKickoff(e?.kickoffTime)) continue;
    const markets=Array.isArray(e.markets)?e.markets:[];
    for(const m of markets) {
      const mid=String(m?.marketId||'');
      const desc=String(m?.marketDesc||'');
      // Winner includes SportyBet match winner / 1X2-style rows. Volleyball normally has no draw,
      // but groupMarkets handles any 2-way or 3-way market consistently.
      const isWinner = kind==='winner' && (
        mid==='1' || /1x2|match winner|winner|moneyline/i.test(desc)
      );
      // Total Points/Total markets only. Set handicaps are intentionally not enabled yet.
      const isTotals = kind==='totals' && (
        /total points|points total/i.test(desc)
      );
      const isSets = kind==='sets' && (
        /total sets|sets total/i.test(desc)
      );
      if(!isWinner && !isTotals && !isSets) continue;
      for(const o of Array.isArray(m?.outcomes)?m.outcomes:[]) {
        const odds=Number(o?.odds);
        if(!Number.isFinite(odds)||odds<=1) continue;
        rows.push({
          sport:'Volleyball',
          sportId:String(e.sportId||''),
          eventId:String(e.eventId),
          gameId:e.gameId!=null?String(e.gameId):null,
          home:e.homeTeamName,
          away:e.awayTeamName,
          tournament:e.tournament||'',
          kickoffUtc:e.kickoffTime,
          marketId:mid,
          marketDesc:desc,
          specifier:m?.specifier ?? o?.specifier ?? null,
          outcomeId:String(o?.outcomeId||''),
          outcomeDesc:String(o?.outcomeDesc||''),
          odds,
        });
      }
    }
  }
  return rows;
}

async function saveVolleyballSnapshot(snapshot) {
  volleyballSnapshotMemory=snapshot;
  const client=await getRedis();
  if(client) await client.set(
    VOLLEYBALL_SNAPSHOT_REDIS_KEY,
    JSON.stringify(snapshot),
    {EX:Math.max(3600,parseInt(process.env.VOLLEYBALL_SNAPSHOT_TTL_SECONDS||'46800',10))}
  );
}

async function loadVolleyballSnapshot() {
  const client=await getRedis();
  if(client) {
    const raw=await client.get(VOLLEYBALL_SNAPSHOT_REDIS_KEY);
    if(raw) {
      try { return JSON.parse(raw); } catch {}
    }
  }
  return volleyballSnapshotMemory || {fetchedAt:null,events:[]};
}

async function loadVolleyballMarket(kind='winner') {
  const snap=await loadVolleyballSnapshot();
  const rows=flattenVolleyballEvents(snap?.events||[],kind);
  return {
    sport:'volleyball',
    market:kind,
    marketLabel:kind==='winner'?'Match Winner':(kind==='sets'?'Total Sets':'Total Points'),
    fetchedAt:snap?.fetchedAt||null,
    collectorVersion:snap?.collectorVersion||'V3',
    totalReturned:rows.length,
    rows,
  };
}


function flattenTennisEvents(events, kind='winner') {
  const rows=[];
  for(const e of Array.isArray(events)?events:[]) {
    if(!e?.eventId || !e?.homeTeamName || !e?.awayTeamName || !validFutureKickoff(e?.kickoffTime)) continue;
    for(const m of Array.isArray(e.markets)?e.markets:[]) {
      const desc=String(m?.marketDesc||'');
      const mid=String(m?.marketId||'');
      const isWinner = kind==='winner' && /winner|moneyline|match winner|1x2/i.test(desc);
      const isTotals = kind==='totals' && /total games|games total|total/i.test(desc) && !/sets?|handicap/i.test(desc);
      const isHandicap = kind==='handicap' && (/set handicap/i.test(desc) || mid==='188');
      if(!isWinner && !isTotals && !isHandicap) continue;
      for(const o of Array.isArray(m?.outcomes)?m.outcomes:[]) {
        const odds=Number(o?.odds);
        if(!Number.isFinite(odds)||odds<=1) continue;
        rows.push({
          sport:'Tennis',
          sportId:String(e.sportId||''),
          eventId:String(e.eventId),
          gameId:e.gameId!=null?String(e.gameId):null,
          home:e.homeTeamName,
          away:e.awayTeamName,
          tournament:e.tournament||'',
          kickoffUtc:e.kickoffTime,
          marketId:mid,
          marketDesc:desc,
          specifier:m?.specifier ?? o?.specifier ?? null,
          outcomeId:String(o?.outcomeId||''),
          outcomeDesc:String(o?.outcomeDesc||''),
          odds
        });
      }
    }
  }
  return rows;
}

async function saveTennisSnapshot(snapshot) {
  tennisSnapshotMemory=snapshot;
  const client=await getRedis();
  if(client) await client.set(TENNIS_SNAPSHOT_REDIS_KEY,JSON.stringify(snapshot),{
    EX:Math.max(3600,parseInt(process.env.TENNIS_SNAPSHOT_TTL_SECONDS||'46800',10))
  });
}

async function loadTennisSnapshot() {
  const client=await getRedis();
  if(client) {
    const raw=await client.get(TENNIS_SNAPSHOT_REDIS_KEY);
    if(raw) { try{return JSON.parse(raw)}catch{} }
  }
  return tennisSnapshotMemory || {fetchedAt:null,events:[]};
}

async function loadTennisMarket(kind='winner') {
  const snap=await loadTennisSnapshot();
  const rows=flattenTennisEvents(snap?.events||[],kind);
  return {
    sport:'tennis',
    market:kind,
    marketLabel:kind==='winner'?'Match Winner':(kind==='handicap'?'Set Handicap':'Total Games'),
    fetchedAt:snap?.fetchedAt||null,
    collectorVersion:snap?.collectorVersion||'V3',
    totalReturned:rows.length,
    rows
  };
}


const sportyMemoryCache = new (require('./lib/boundedMemoryCache').BoundedMemoryCache)();
const sportyMarketInFlight = new Map();
const bookingMemoryRate = new Map();
const telegramSendMemory = new Map();
const telegramDailyCodesMemory = new Map();
const telegramQuickCashCodesMemory = new Map();
const telegramNext12hCodesMemory = new Map();
let handballSnapshotMemory = null;
const HANDBALL_SNAPSHOT_REDIS_KEY = 'sportybet:handball:v4:snapshot';
let volleyballSnapshotMemory = null;
const VOLLEYBALL_SNAPSHOT_REDIS_KEY = 'sportybet:volleyball:v1:snapshot';
let tennisSnapshotMemory = null;
const TENNIS_SNAPSHOT_REDIS_KEY = 'sportybet:tennis:v1:snapshot';


function telegramDailyCodeVisibleForPlan(planId, label) {
  const plan = String(planId || 'free').toLowerCase();
  if (plan !== 'free') return true;
  const key = String(label || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return key.includes('safe') || key.startsWith('qc') || key.startsWith('live') || key.startsWith('next12h') || key.includes('quickcash');
}


function plot207TelegramHelpText(plan = null) {
  const planName = plan?.name || 'your current plan';
  return [
    '❓ PLOT207 SPORTS BOT — HOW TO USE',
    '',
    `Your plan: ${planName}`,
    '',
    '🏠 MAIN MENU',
    'Use the buttons under every message. You can always type /start to return to the main menu or /help to reopen this guide.',
    '',
    '🎯 AUTO BUILDER',
    'Use this when you want Plot207 to create a new SportyBet ticket for you.',
    '1. Tap 🎯 Auto Builder.',
    '2. Tap 🏟 Sport and choose the sport or sports you want.',
    '3. Tap 🎯 Target and choose your desired combined odds.',
    '4. Set 📈 Min Probability. Higher values mean stricter selections and usually fewer available games.',
    '5. Set 💰 Max Odd/Match if you do not want high individual odds.',
    '6. Set 📊 Min Edge to control how much model advantage is required.',
    '7. Set 🔢 Max Games to limit how many selections can be used.',
    '8. Turn ✅ Today Only on if every selected game must play today in WAT.',
    '9. Tap 🎲 Bet Types to choose the markets the builder may use.',
    '10. Tap 🚀 BUILD TICKET.',
    '',
    '⭐ BEST PICKS / SAFE',
    'Tap ⭐ Best Picks when you want the dedicated SAFE ticket.',
    'SAFE prioritizes Tennis + Volleyball + Ice Hockey + Handball + Basketball, requires at least 90% probability per selected leg, applies red-flag protection, and aims for combined odds between 1.30 and 5.00.',
    'A SAFE pick is still a prediction, not a guaranteed win.',
    '',
    '🎟 TODAY’S CODES',
    'Daily picks are scheduled for 07:00 WAT.',
    'Manual ticket building and sharing remain available.',
    'Results reports continue at 00:10 and 12:10 WAT.',
    '',
    '🔎 ANALYZE CODE',
    'Use this to check an existing SportyBet booking code.',
    '1. Tap 🔎 Analyze Code.',
    '2. Choose the minimum probability you want to KEEP.',
    '3. Choose the fixture search horizon.',
    '4. Tap ⌨️ Enter Code and send the SportyBet booking code.',
    '5. Plot207 shows which selections meet the model threshold.',
    'If unsupported selections are found, use ♻️ Replace Unsupported. Replacements use current SportyBet markets on the same fixture.',
    '',
    '📋 MY ACCOUNT',
    'Shows your current plan, remaining daily ticket/analysis allowance, and other account limits.',
    '',
    '👑 PLANS',
    'Shows Free, Pro and Elite features and lets you start an upgrade request.',
    '',
    '🏆 COPY RANKINGS',
    'Shows tracked Copy Hub rankings when your plan includes access and settled results are available.',
    '',
    '💬 YOU CAN ALSO TYPE REQUESTS',
    'Examples:',
    '• Build football 20x today only',
    '• Build football and basketball 10x, minimum 75%',
    '• Safe ticket',
    '• Analyze ABC123',
    '',
    '📌 QUICK TIPS',
    '• Higher minimum probability = stricter filtering, but fewer candidates.',
    '• Lower maximum odd per match = generally more conservative individual selections.',
    '• Today Only means kickoff must fall on today’s WAT calendar date.',
    '• Live legs must be at least halfway through the match and currently winning for their offered bet type. They are checked again before code generation.',
    '• Booking codes can only be created from markets where valid SportyBet event/market/outcome IDs are available.',
    '• If no ticket is produced, loosen one setting at a time: probability, minimum odds, market selection, target odds, or Today Only.',
    '',
    '⚠️ IMPORTANT',
    'Plot207 probabilities, edges and quality scores are model estimates. They do not guarantee a result. Bet responsibly and only with money you can afford to lose.',
    '',
    'Tap 🏠 Home or type /start when you are ready.'
  ].join('\n');
}

function telegramDailyCodesKey(dateKey) { return `telegram:daily-codes:${dateKey}`; }

async function saveTelegramDailyCodes(redis, dateKey, payload) {
  const safePayload = {
    date: dateKey,
    generatedAt: payload?.generatedAt || new Date().toISOString(),
    codes: Array.isArray(payload?.codes) ? payload.codes.map(x => ({
      generatedAt: x?.generatedAt || payload?.generatedAt || new Date().toISOString(),
      targetOdds: String(x?.targetOdds || ''),
      combinedOdds: Number(x?.combinedOdds || 0),
      shareCode: String(x?.shareCode || ''),
    })).filter(x => x.targetOdds && x.shareCode) : [],
  };
  const previous=telegramDailyCodesMemory.get(dateKey)?.codes||[];
  safePayload.codes=[...new Map([...previous,...safePayload.codes].map(c=>[c.shareCode,c])).values()];
  if(redis){for(const code of safePayload.codes)await redis.hSet(`telegram:all-codes:${dateKey}`,code.shareCode,JSON.stringify(code));}
  telegramDailyCodesMemory.set(dateKey, safePayload);
  return safePayload;
}

async function loadTelegramDailyCodes(redis, dateKey) {
  let snapshot=telegramDailyCodesMemory.get(dateKey)||{date:dateKey,generatedAt:null,codes:[]};
  let quickCash=[...(telegramQuickCashCodesMemory.get(dateKey)?.values()||[])];
  let next12h=[...(telegramNext12hCodesMemory.get(dateKey)?.values()||[])];
  if (redis) {
    try {
      const raw = await redis.get(telegramDailyCodesKey(dateKey));
      if (raw) snapshot=JSON.parse(raw);
    } catch (e) { console.warn('Daily codes Redis read failed:', e.message); }
    try { quickCash=(await redis.hVals(`telegram:quick-cash:codes:${dateKey}`)).map(row=>JSON.parse(row)); }
    catch(e){console.warn('Quick Cash codes Redis read failed:',e.message);}
    try { next12h=(await redis.hVals(`telegram:next12h:codes:${dateKey}`)).map(row=>JSON.parse(row)); }
    catch(e){console.warn('Next 12h codes Redis read failed:',e.message);}
  }
  let history=[];if(redis)history=(await redis.hVals(`telegram:all-codes:${dateKey}`)).map(row=>JSON.parse(row));
  const all=[...history,...(Array.isArray(snapshot.codes)?snapshot.codes:[]),...quickCash,...next12h].filter(c=>c.shareCode);
  return {...snapshot,codes:require('./lib/telegramCodeSession').currentCodes([...new Map(all.map(c=>[c.shareCode,c])).values()])};
}

async function saveTelegramNext12hCode(redis,dateKey,slotKey,plan,booking,combinedOdds) {
  const field=`${slotKey}:${plan.id}`,slot=slotKey.startsWith('manual:')?'MANUAL':slotKey.slice(11)+' WAT';
  const code={targetOdds:`NEXT 12H · ${plan.label} · ${slot}`,planId:plan.id,slotKey,combinedOdds:Number(combinedOdds),
    shareCode:String(booking.shareCode),generatedAt:new Date().toISOString()};
  await saveTelegramDailyCodes(redis,dateKey,{codes:[code]});
  await redis.hSet(`telegram:next12h:codes:${dateKey}`,field,JSON.stringify(code));
  await redis.expire(`telegram:next12h:codes:${dateKey}`,172800);
  if(!telegramNext12hCodesMemory.has(dateKey))telegramNext12hCodesMemory.set(dateKey,new Map());
  telegramNext12hCodesMemory.get(dateKey).set(field,code);
  return code;
}

async function saveTelegramHourlyModelCode(redis,dateKey,slotKey,plan,booking,result,context){
  const code={targetOdds:`${plan.label} · ${slotKey.startsWith('manual:')?'MANUAL':context.slotTime+' WAT'}`,
    planId:plan.id,slotKey,combinedOdds:result.combinedOdds,estimatedWinningProbability:result.estimatedWinningProbability,
    shareCode:String(booking.shareCode),generatedAt:new Date().toISOString()};
  await saveTelegramDailyCodes(redis,dateKey,{codes:[code]});
  const field=`model:${slotKey}:${plan.id}`;
  await redis.hSet(`telegram:quick-cash:codes:${dateKey}`,field,JSON.stringify(code));
  await redis.expire(`telegram:quick-cash:codes:${dateKey}`,172800);
  if(!telegramQuickCashCodesMemory.has(dateKey))telegramQuickCashCodesMemory.set(dateKey,new Map());
  telegramQuickCashCodesMemory.get(dateKey).set(field,code);return code;
}

function telegramDailyCodesText(snapshot, plan) {
  const codes=(Array.isArray(snapshot?.codes)?snapshot.codes:[])
    .filter(c=>!/^MODEL FLOOR · ALL SPORTS 60%/.test(String(c.targetOdds||'')))
    .filter(c=>c.shareCode&&!/^(?:QC|LIVE|3-HOURLY|HOURLY|NEXT\s*12H)\b|safe|^1\.3(?:0|5)?(?:\D|$)/i.test(String(c.targetOdds||'')))
    .filter(c=>! /^(?:2|3|1000 ICE HOCKEY|1000 BASKETBALL|1000 HANDBALL \+ VOLLEYBALL)$/.test(String(c.targetOdds||'')))
    .filter(c=>/^(MODEL FLOOR|3H HOCKEY)/.test(c.targetOdds)||plan?.id!=='free'||telegramDailyCodeVisibleForPlan('free',c.targetOdds))
    .sort((a,b)=>Number(!/safe/i.test(a.targetOdds))-Number(!/safe/i.test(b.targetOdds))||(b.hourKey||'').localeCompare(a.hourKey||''));
  return codes.length?codes.map(c=>`${c.shareCode} · ${Number(c.combinedOdds)>1?Number(c.combinedOdds).toFixed(2)+' odds':'Odds unavailable'}`).join('\n'):
    'No codes available today.';
}

function sanitizeTelegramSlip(items) {
  if (!Array.isArray(items)) return [];
  return items.slice(0, 50).map(x => ({
    sport: String(x?.sport || '').slice(0, 30),
    home: String(x?.home || '').slice(0, 120),
    away: String(x?.away || '').slice(0, 120),
    tournament: String(x?.tournament || '').slice(0, 120),
    marketDesc: String(x?.marketDesc || '').slice(0, 120),
    outcomeDesc: String(x?.outcomeDesc || '').slice(0, 120),
    odds: Number(x?.odds) || null,
    probability: Number(x?.probability) || null,
    impliedProbability: Number(x?.impliedProbability) || null,
    edge: Number(x?.edge) || 0,
    expectedValuePct: Number(x?.expectedValuePct) || 0,
    marketReliability: Number(x?.marketReliability) || null,
    qualityScore: Number(x?.qualityScore) || null,
    edgeType: String(x?.edgeType || '').slice(0, 40),
    fairOdds: Number(x?.fairOdds) || null,
    fullWinProbability: Number(x?.fullWinProbability) || null,
    nonLossProbability: Number(x?.nonLossProbability) || null,
    settlementNote: String(x?.settlementNote || '').slice(0, 100),
    specifier: x?.specifier ? String(x.specifier).slice(0, 120) : null,
  }));
}

async function createTelegramSendToken(payload) {
  const token = crypto.randomBytes(24).toString('hex');
  const key = `telegram:websend:${token}`;
  const client = await getRedis();
  const ttl = 600;
  if (client) {
    await client.set(key, JSON.stringify(payload), { EX: ttl });
  } else {
    telegramSendMemory.set(key, { payload, expiresAt: Date.now() + ttl * 1000 });
  }
  return token;
}

async function consumeTelegramSendToken(token) {
  if (!token) return null;
  const key = `telegram:websend:${String(token)}`;
  const client = await getRedis();
  if (client) {
    const raw = await client.get(key);
    if (!raw) return null;
    await client.del(key);
    return JSON.parse(raw);
  }
  const hit = telegramSendMemory.get(key);
  if (!hit) return null;
  telegramSendMemory.delete(key);
  if (hit.expiresAt < Date.now()) return null;
  return hit.payload;
}

function telegramManualSlipText(payload) {
  const slip = Array.isArray(payload?.slip) ? payload.slip : [];
  const combined = slip.reduce((p, x) => p * (Number(x.odds) || 1), 1);
  const probs = slip.map(x => Number(x.probability)).filter(Number.isFinite);
  const avg = probs.length ? probs.reduce((a,b)=>a+b,0)/probs.length : null;
  const slipProb = probs.length === slip.length && slip.length ? probs.reduce((p,x)=>p*(x/100),1)*100 : null;
  const avgEdge = slip.length ? slip.reduce((a,x)=>a+(Number(x.edge)||0),0)/slip.length : null;
  const avgQuality = slip.map(x=>Number(x.qualityScore)).filter(Number.isFinite);
  const avgQ = avgQuality.length ? avgQuality.reduce((a,b)=>a+b,0)/avgQuality.length : null;
  const lines = [
    '📲 MATCHDAY ODDS DESK — MANUAL SHARE',
    `SportyBet code: ${payload?.shareCode || 'N/A'}`,
    `Combined odds: ${combined.toFixed(2)}`,
    `Selections: ${slip.length}`,
    ...(avg !== null ? [`Average leg probability: ${avg.toFixed(1)}%`] : []),
    ...(slipProb !== null ? [`Estimated slip fair-price probability: ${slipProb.toFixed(3)}%`] : []),
    ...(avgEdge !== null ? [`Average probability edge: ${avgEdge.toFixed(1)} pts`] : []),
    ...(avgQ !== null ? [`Average quality score: ${avgQ.toFixed(1)}/100`] : []),
    '',
  ];
  slip.forEach((x, i) => {
    lines.push(`${i + 1}. [${x.sport || 'Sport'}] ${x.home} vs ${x.away}`);
    lines.push(`   ${x.outcomeDesc || x.marketDesc || 'Selection'} @ ${Number(x.odds || 0).toFixed(2)}${Number.isFinite(Number(x.probability)) ? ` | model/fair ${Number(x.probability).toFixed(1)}%` : ''}${Number.isFinite(Number(x.impliedProbability)) ? ` | implied ${Number(x.impliedProbability).toFixed(1)}%` : ''}${Number.isFinite(Number(x.edge)) ? ` | edge ${Number(x.edge).toFixed(1)}` : ''}${Number.isFinite(Number(x.qualityScore)) ? ` | Q ${Number(x.qualityScore).toFixed(1)}` : ''}`);
    if (x.settlementNote && x.settlementNote !== 'Win/lose market') lines.push(`   Settlement: ${x.settlementNote}${Number.isFinite(Number(x.fullWinProbability)) ? ` | full-win ${Number(x.fullWinProbability).toFixed(1)}%` : ''}${Number.isFinite(Number(x.nonLossProbability)) ? ` | non-loss ${Number(x.nonLossProbability).toFixed(1)}%` : ''}`);
  });
  if (payload?.shareURL) lines.push('', `SportyBet link: ${payload.shareURL}`);
  return lines.join('\n');
}

function filterUpcomingSportyPayload(payload, { nowMs = Date.now(), kickoffBufferSeconds = 60, maxHours = Infinity } = {}) {
  if (!payload || !Array.isArray(payload.rows)) return payload;
  const cutoff = nowMs + Math.max(0, Number(kickoffBufferSeconds) || 0) * 1000;
  let validKickoff = 0, missingOrInvalidKickoff = 0, pastOrStarted = 0;
  const rows = payload.rows.filter(row => {
    if (require('./lib/isSimFixture').product(row)) return false;
    const kickoffMs = Date.parse(row?.kickoffUtc || '');
    // Important: the managed SportyBet market endpoint often omits kickoff time.
    // Missing/invalid kickoff must NOT cause a valid current selection to be discarded.
    // We only remove a row when a valid timestamp explicitly proves it has started/expired.
    if (!Number.isFinite(kickoffMs)) {
      missingOrInvalidKickoff++;
      return true;
    }
    validKickoff++;
    if (kickoffMs <= cutoff) {
      pastOrStarted++;
      return false;
    }
    return kickoffMs <= nowMs + maxHours * 3600000;
  });
  console.log(`[SportyBet filter] raw=${payload.rows.length} validKickoff=${validKickoff} missingKickoffKept=${missingOrInvalidKickoff} pastOrStartedRemoved=${pastOrStarted} returned=${rows.length}`);
  return {
    ...payload,
    rows,
    totalReturned: rows.length,
    staleRowsRemoved: pastOrStarted,
    missingKickoffKept: missingOrInvalidKickoff,
    upcomingFilteredAt: new Date(nowMs).toISOString(),
  };
}

function sportyPayloadAgeSeconds(payload, nowMs = Date.now()) {
  const fetchedMs = Date.parse(payload?.fetchedAt || '');
  return Number.isFinite(fetchedMs) ? Math.max(0, (nowMs - fetchedMs) / 1000) : Infinity;
}

function filterSportyPayloadToHours(payload, hours, nowMs = Date.now()) {
  if (!payload || !Array.isArray(payload.rows)) return payload;
  const upper = nowMs + Math.max(1, Number(hours) || 1) * 3600 * 1000;
  const rows = payload.rows.filter(row => {
    const t = Date.parse(row?.kickoffUtc || '');
    return !Number.isFinite(t) || t <= upper;
  });
  return { ...payload, rows, totalReturned: rows.length };
}

function sportySnapshotKey(sport, kind) {
  const teamGoal = sport === 'football' && ['home_ou05','away_ou05','home_ou45','away_ou45'].includes(kind);
  const v = String(process.env.SPORTYBET_CACHE_VERSION || '9') + (teamGoal ? '-ng-team-v2' : '');
  return `sportybet:snapshot:v${v}:${sport}:${kind}`;
}

// Without Redis the daily refresh runs as a separate process, so the shared
// market snapshots must live on disk to be visible to the web process.
const SPORTY_SNAPSHOT_DIR = path.join(__dirname, 'data', 'sporty-snapshots');
function sportySnapshotFile(key) {
  return path.join(SPORTY_SNAPSHOT_DIR, key.replace(/[^a-zA-Z0-9]+/g, '_') + '.json');
}
function readSportySnapshotFile(key, nowMs) {
  try {
    const file = sportySnapshotFile(key);
    if (!fs.existsSync(file)) return null;
    const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
    const ttl = Math.max(3600, parseInt(process.env.SPORTYBET_DAILY_SNAPSHOT_SECONDS || '93600', 10));
    const savedMs = Date.parse(snapshot?.snapshotSavedAt || '');
    if (Number.isFinite(savedMs) && savedMs + ttl * 1000 <= nowMs) return null;
    return snapshot;
  } catch { return null; }
}
function writeSportySnapshotFile(key, snapshot) {
  try {
    fs.mkdirSync(SPORTY_SNAPSHOT_DIR, { recursive: true });
    fs.writeFileSync(sportySnapshotFile(key), JSON.stringify(snapshot));
  } catch (err) {
    console.warn(`[SportyBet snapshot] could not write file for ${key}: ${err.message}`);
  }
}

async function readSportySnapshot(client, sport, kind, hours, nowMs, kickoffBufferSeconds) {
  const key = sportySnapshotKey(sport, kind);
  let snapshot = null;
  if (client) {
    try { const raw = await client.get(key); if (raw) snapshot = JSON.parse(raw); } catch {}
  } else {
    const hit = sportyMemoryCache.get(key);
    if (hit && hit.expiresAt > nowMs) snapshot = hit.payload;
    if (!snapshot) snapshot = readSportySnapshotFile(key, nowMs);
  }
  if (!snapshot || Number(snapshot.snapshotHours || 0) < Number(hours || 0)) return null;
  const maxAge = Math.max(300, parseInt(process.env.SPORTYBET_DAILY_SNAPSHOT_MAX_AGE_SECONDS || '90000', 10));
  if (sportyPayloadAgeSeconds(snapshot, nowMs) > maxAge) return null;
  let filtered = filterUpcomingSportyPayload(snapshot, { nowMs, kickoffBufferSeconds });
  filtered = filterSportyPayloadToHours(filtered, hours, nowMs);
  return Array.isArray(filtered?.rows) && filtered.rows.length ? filtered : null;
}

async function writeSportySnapshot(client, sport, kind, payload, hours) {
  if (!payload || !Array.isArray(payload.rows) || !payload.rows.length) return;
  const key = sportySnapshotKey(sport, kind);
  const ttl = Math.max(3600, parseInt(process.env.SPORTYBET_DAILY_SNAPSHOT_SECONDS || '93600', 10));
  const snapshot = { ...payload, snapshotHours: Number(hours) || 0, snapshotSavedAt: new Date().toISOString() };
  if (client) await client.set(key, JSON.stringify(snapshot), { EX: ttl }).catch(()=>{});
  else {
    sportyMemoryCache.set(key, { expiresAt: Date.now() + ttl * 1000, payload: snapshot });
    writeSportySnapshotFile(key, snapshot);
  }
}

async function loadSportyBetMarket(kind, sport = 'football', options = {}) {
  const ttlSeconds = Math.max(60, parseInt(process.env.SPORTYBET_CACHE_SECONDS || '43200', 10));
  const normalHours = Math.max(1, parseInt(process.env.SPORTYBET_HOURS || String((parseInt(process.env.DAYS_AHEAD || '4', 10) + 1) * 24), 10));
  const hours = Math.max(1, Math.min(24 * 21, parseInt(options.hours || normalHours, 10)));
  const maxPages = Math.max(1, Math.min(20, parseInt(options.maxPages || process.env.SPORTYBET_MAX_PAGES || '10', 10)));
  const maxCacheAgeSeconds = Number.isFinite(Number(options.maxCacheAgeSeconds))
    ? Math.max(0, Number(options.maxCacheAgeSeconds))
    : null;
  const kickoffBufferSeconds = Math.max(0, Number(options.kickoffBufferSeconds ?? process.env.SPORTYBET_KICKOFF_BUFFER_SECONDS ?? 60) || 0);
  const forceRefresh = options.forceRefresh === true;
  if(sportyRequest()) {
    const fixtureKey=Array.isArray(options.fixtures)?options.fixtures.map(f=>String(f.eventId||f.sportyEventId||'')).join(','):'direct';
    return memoSportyRead(`market|${sport}|${kind}|${hours}|${maxPages}|${fixtureKey}`,async()=>{
      const payload=sport==='football'
        ?await getFootballMarket(kind,{hours,maxPages,fixtures:options.fixtures})
        :await getSportMarket(sport,kind,{hours,maxPages,fixtures:options.fixtures});
      return {...filterUpcomingSportyPayload(payload,{nowMs:Date.now(),kickoffBufferSeconds}),readMode:'direct',source:'SportyBet current board (direct)'};
    });
  }
  // Keep Analyzer's 14/21-day cache completely separate from the normal Auto Builder cache.
  // Versioned cache key: bumping this invalidates stale/empty market caches after parser changes.
  // Team-goal markets changed to the Nigeria full-event endpoint; do not
  // reuse rows (or empty results) cached by the previous .com-only fallback.
  const isTeamGoalKind = sport === 'football' && ['home_ou05','away_ou05','home_ou45','away_ou45'].includes(kind);
  const cacheVersion = String(process.env.SPORTYBET_CACHE_VERSION || '9') + (isTeamGoalKind ? '-ng-team-v2' : '');
  const cacheKey = `sportybet:v${cacheVersion}:${sport}:${kind}:h${hours}:p${maxPages}`;
  const client = await getRedis();
  const nowMs = Date.now();

  // Background jobs can reuse a 21-day Daily Refresh snapshot. User requests
  // already returned through the direct path above.
  if (!forceRefresh) {
    const catalog=await publicCache.read(),data=catalog?.sports?.[sport];
    if(data&&nowMs-Date.parse(data.fetchedAt)<=18*3600000) {
      const inputs=marketInputs(catalog);
      const field=sport==='football'?inputs.footballMarkets[kind]:inputs[sport+({winner:'Winner',totals:'Totals',handicap:'Handicap',sets:'Sets'}[kind]||'')];
      if(field)return filterUpcomingSportyPayload({...field,fetchedAt:data.fetchedAt,readMode:'public-cache',source:catalog.source},{nowMs,kickoffBufferSeconds,maxHours:hours});
    }
    const snapshot = await readSportySnapshot(client, sport, kind, hours, nowMs, kickoffBufferSeconds);
    if (snapshot) {
      console.log(`[SportyBet snapshot] HIT ${sport}/${kind} requested=${hours}h snapshot=${snapshot.snapshotHours}h rows=${snapshot.rows.length}`);
      return snapshot;
    }
  }

  let cached = null;
  if (client) {
    const raw = await client.get(cacheKey);
    if (raw) cached = JSON.parse(raw);
  } else {
    const hit = sportyMemoryCache.get(cacheKey);
    if (hit && hit.expiresAt > nowMs) cached = hit.payload;
  }

  if (!forceRefresh && cached && (maxCacheAgeSeconds == null || sportyPayloadAgeSeconds(cached, nowMs) <= maxCacheAgeSeconds)) {
    const filteredCached = filterUpcomingSportyPayload(cached, { nowMs, kickoffBufferSeconds });
    // Never let an empty cache (or a cache whose fixtures have all kicked off)
    // block discovery of newly-added SportyBet fixtures. Refresh immediately.
    if (Array.isArray(filteredCached?.rows) && filteredCached.rows.length > 0) {
      return filteredCached;
    }
    // A recently fetched empty result is a short negative cache. Serve it quickly
    // until SPORTYBET_EMPTY_CACHE_SECONDS expires instead of hammering the upstream API.
    const age = sportyPayloadAgeSeconds(cached, nowMs);
    const emptyTtl = Math.max(15, Math.min(300, parseInt(process.env.SPORTYBET_EMPTY_CACHE_SECONDS || '60', 10)));
    if (age <= emptyTtl) return filteredCached;
    if (client) await client.del(cacheKey).catch(()=>{});
    else sportyMemoryCache.delete(cacheKey);
  }

  // Background callers can request saved data without starting an upstream read.
  // When cacheOnly is true, never fetch fresh SportyBet market pages here.
  if (options.cacheOnly) {
    console.log(`[SportyBet cache-only] MISS ${sport}/${kind} requested=${hours}h`);
    return { rows: [], cacheOnly: true, fetchedAt: null };
  }

  // Collapse concurrent requests for the same sport/market/window into one upstream call.
  // This is important because the Auto Builder and Analyzer can ask for overlapping markets.
  const inFlightKey = forceRefresh ? `${cacheKey}:force-refresh` : cacheKey;
  let refreshPromise = sportyMarketInFlight.get(inFlightKey);
  if (!refreshPromise) {
    refreshPromise = (async () => {
      const payload = sport === 'football'
        ? await getFootballMarket(kind, { hours, maxPages, fixtures: options.fixtures })
        : await getSportMarket(sport, kind, { hours, maxPages });

      const filteredPayload = filterUpcomingSportyPayload(payload, { nowMs: Date.now(), kickoffBufferSeconds });
      if (Array.isArray(filteredPayload?.rows) && filteredPayload.rows.length > 0) {
        if (client) await client.set(cacheKey, JSON.stringify(payload), { EX: ttlSeconds });
        else sportyMemoryCache.set(cacheKey, { expiresAt: Date.now() + ttlSeconds * 1000, payload });
        await writeSportySnapshot(client, sport, kind, payload, hours);
      } else {
        // Short negative cache: prevents every page click from making another slow SportyBet fetch,
        // while still retrying quickly enough to discover newly-added SportyBet fixtures.
        const emptyTtl = Math.max(15, Math.min(300, parseInt(process.env.SPORTYBET_EMPTY_CACHE_SECONDS || '60', 10)));
        const emptyPayload = { ...(payload || {}), rows: [], fetchedAt: new Date().toISOString() };
        if (client) await client.set(cacheKey, JSON.stringify(emptyPayload), { EX: emptyTtl });
        else sportyMemoryCache.set(cacheKey, { expiresAt: Date.now() + emptyTtl * 1000, payload: emptyPayload });
        console.warn(`[SportyBet] ${sport}/${kind}: 0 upcoming outcomes; retry cache ${emptyTtl}s.`);
      }
      return filteredPayload;
    })();
    sportyMarketInFlight.set(inFlightKey, refreshPromise);
    refreshPromise.finally(() => sportyMarketInFlight.delete(inFlightKey)).catch(()=>{});
  }
  return await refreshPromise;
}

async function allowBookingRequest(req) {
  const maxPerMinute = Math.max(1, parseInt(process.env.SPORTYBET_BOOKINGS_PER_MINUTE || '5', 10));
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const bucket = Math.floor(Date.now() / 60000);
  const key = `sportybet:bookrate:${ip}:${bucket}`;
  let client = null;
  try { client = await getRedis(); } catch { client = null; }

  if (client) {
    try {
      const count = await client.incr(key);
      if (count === 1) await client.expire(key, 70);
      return count <= maxPerMinute;
    } catch { /* Redis rejected the counter. Use the in-process limit. */ }
  }

  const old = bookingMemoryRate.get(key) || 0;
  const next = old + 1;
  bookingMemoryRate.set(key, next);
  if (bookingMemoryRate.size > 1000) {
    for (const k of bookingMemoryRate.keys()) {
      const parts = k.split(':');
      const b = Number(parts[parts.length - 1]);
      if (b < bucket - 1) bookingMemoryRate.delete(k);
    }
  }
  return next <= maxPerMinute;
}

async function loadPredictions() {
  const catalog=await publicCache.read();
  if(catalog)return require('./lib/sportyPublicCache').publicPredictions(catalog);
  const client = await getRedis();
  if (client) {
    const raw = await client.get('predictions:latest');
    if (raw) return cleanPredictions(JSON.parse(raw));
    return { generatedAt: null, matches: [] };
  }
  if (fs.existsSync(DATA_FILE)) {
    return cleanPredictions(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
  }
  return { generatedAt: null, matches: [] };
}

async function currentFootballPredictions(payloads) {
  const rows=(payloads||[]).flatMap(p=>[...(p?.rows||[]),...(p?.probabilityRows||[])]).filter(r=>r.live!==true);
  const matches=await enrichSportyFixtures(rows,{marketRows:rows});
  return {generatedAt:new Date().toISOString(),source:'SportyBet current board (direct)',readMode:'direct',matches};
}


// -----------------------------------------------------------------------------
// Website access-code gate
// -----------------------------------------------------------------------------
// This protects the browser UI without interfering with GitHub/Telegram job APIs.
// Configure WEBSITE_ACCESS_CODE in Render. Do not hard-code the code in public files.
const WEBSITE_ACCESS_COOKIE = 'matchday_access';
const WEBSITE_ACCESS_MAX_AGE_SECONDS = Math.max(
  300,
  parseInt(process.env.WEBSITE_ACCESS_MAX_AGE_SECONDS || String(7 * 24 * 60 * 60), 10) || (7 * 24 * 60 * 60)
);

function websiteAccessCode() {
  return String(process.env.WEBSITE_ACCESS_CODE || '');
}

function websiteAccessToken() {
  const code = websiteAccessCode();
  if (!code) return '';
  const secret = String(process.env.WEBSITE_ACCESS_SESSION_SECRET || code);
  return crypto.createHmac('sha256', secret).update(`matchday-access-v1:${code}`).digest('hex');
}

function parseCookieHeader(header) {
  const out = {};
  String(header || '').split(';').forEach(part => {
    const idx = part.indexOf('=');
    if (idx < 1) return;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!key) return;
    try { out[key] = decodeURIComponent(value); }
    catch { out[key] = value; }
  });
  return out;
}

function safeEqualString(a, b) {
  const aa = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (aa.length !== bb.length) return false;
  return crypto.timingSafeEqual(aa, bb);
}

function hasWebsiteAccess(req) {
  const expected = websiteAccessToken();
  if (!expected) return false;
  const cookies = parseCookieHeader(req.headers.cookie);
  return safeEqualString(cookies[WEBSITE_ACCESS_COOKIE], expected);
}

function accessPage(message = '') {
  const error = message ? `<div class="error">${String(message).replace(/[&<>\"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',"'":'&#39;'}[c]))}</div>` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Matchday Odds Desk — Access</title>
<style>
  *{box-sizing:border-box} body{margin:0;min-height:100vh;display:grid;place-items:center;background:#070b09;color:#f3f7f4;font-family:Inter,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:24px}
  .card{width:min(430px,100%);background:linear-gradient(180deg,#111814,#0c110e);border:1px solid #26352c;border-radius:20px;padding:30px;box-shadow:0 24px 70px rgba(0,0,0,.5)}
  .brand{font-size:12px;letter-spacing:.18em;text-transform:uppercase;color:#58df84;font-weight:800;margin-bottom:10px}.title{font-size:28px;font-weight:850;margin:0 0 8px}.sub{color:#9eaaa2;line-height:1.55;margin:0 0 24px}
  label{display:block;font-size:13px;font-weight:700;margin-bottom:8px;color:#cbd5ce} input{width:100%;border:1px solid #34463a;background:#070a08;color:#fff;border-radius:12px;padding:14px 15px;font-size:17px;outline:none} input:focus{border-color:#36cf6a;box-shadow:0 0 0 3px rgba(54,207,106,.12)}
  button{width:100%;margin-top:14px;border:0;border-radius:12px;padding:14px 16px;font-size:15px;font-weight:850;background:#27c45b;color:#031006;cursor:pointer} button:hover{filter:brightness(1.06)}
  .error{margin:0 0 16px;padding:11px 13px;border:1px solid #6b2929;background:#2a1111;color:#ffb6b6;border-radius:10px;font-size:13px}.foot{margin-top:18px;text-align:center;font-size:11px;color:#68746c}
</style>
</head>
<body><main class="card"><div class="brand">PLOT207 SPORTS</div><h1 class="title">Access required</h1><p class="sub">Enter the website access code to continue to Matchday Odds Desk.</p>${error}<form method="post" action="/access"><label for="code">Access code</label><input id="code" name="code" type="password" autocomplete="current-password" required autofocus><button type="submit">Unlock Website</button></form><div class="foot">Authorized access only</div></main></body></html>`;
}

app.get('/access', (req, res) => {
  if (hasWebsiteAccess(req)) return res.redirect('/');
  res.set('Cache-Control', 'no-store');
  if (!websiteAccessCode()) return res.status(503).send(accessPage('Website access is not configured yet. Set WEBSITE_ACCESS_CODE in Render.'));
  res.status(200).send(accessPage(''));
});

app.post('/access', express.urlencoded({ extended: false, limit: '2kb' }), (req, res) => {
  res.set('Cache-Control', 'no-store');
  const expected = websiteAccessCode();
  if (!expected) return res.status(503).send(accessPage('Website access is not configured yet. Set WEBSITE_ACCESS_CODE in Render.'));
  const supplied = String(req.body?.code || '');
  if (!safeEqualString(supplied, expected)) return res.status(401).send(accessPage('Incorrect access code.'));

  const cookie = [
    `${WEBSITE_ACCESS_COOKIE}=${encodeURIComponent(websiteAccessToken())}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
    `Max-Age=${WEBSITE_ACCESS_MAX_AGE_SECONDS}`
  ].join('; ');
  res.setHeader('Set-Cookie', cookie);
  res.redirect('/');
});

app.get('/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${WEBSITE_ACCESS_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
  res.redirect('/access');
});

// Protect browser/static website requests. API routes keep their existing own secrets/auth
// so scheduled GitHub workflows and Telegram integrations are not broken by this gate.
app.use((req, res, next) => {
  if (req.path === '/access' || req.path === '/logout' || req.path.startsWith('/api/')) return next();
  if (!websiteAccessCode()) {
    res.set('Cache-Control', 'no-store');
    return res.status(503).send(accessPage('Website access is not configured yet. Set WEBSITE_ACCESS_CODE in Render.'));
  }
  if (!hasWebsiteAccess(req)) return res.redirect('/access');
  return next();
});

app.use(express.static(path.join(__dirname, 'public')));

app.use('/api/sportybet',(req,res,next)=>{
  res.set('Cache-Control','no-store');
  withFreshSportyRequest(next);
});


app.get('/api/predictions', async (req, res) => {
  try {
    if(req.query.source==='current') {
      const payload=await withPublicSportyRequest(async()=>{
        const market=await loadSportyBetMarket('1x2');
        return currentFootballPredictions([market]);
      });
      res.set('Cache-Control','no-store');
      return res.json(payload);
    }
    const payload = await loadPredictions();
    res.json(payload);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load predictions' });
  }
});



// Statistics captured from the match tracker shown on SportyBet's own page.
app.post('/api/internal/football/statistics', express.json({limit:'2mb'}), async (req,res) => {
  if (!authorizeTelegramJob(req)) return res.status(401).json({error:'unauthorized'});
  try {
    const events=(Array.isArray(req.body?.events)?req.body.events:[]).slice(0,2000).map(sanitizeStats).filter(Boolean);
    if (!events.length) return res.status(422).json({error:'No usable SportyBet statistics supplied; previous snapshot retained'});
    const client=await getRedis();
    let previous={events:[]};
    if(client){const raw=await client.get(STATS_KEY);if(raw)previous=JSON.parse(raw);}
    else if(fs.existsSync(STATS_FILE))previous=JSON.parse(fs.readFileSync(STATS_FILE,'utf8'));
    const merged=new Map((previous.events || []).filter(x=>Date.now()-Date.parse(x.capturedAt)<172800000).map(x=>[x.eventId,x]));
    for(const e of events)merged.set(e.eventId,e);
    const snapshot={source:'SportyBet displayed statistics',fetchedAt:new Date().toISOString(),events:[...merged.values()]};
    if(client)await client.set(STATS_KEY,JSON.stringify(snapshot));
    else{fs.mkdirSync(path.dirname(STATS_FILE),{recursive:true});fs.writeFileSync(STATS_FILE,JSON.stringify(snapshot));}
    res.json({ok:true,accepted:events.length,events:snapshot.events.length,fetchedAt:snapshot.fetchedAt});
  }catch(err){res.status(500).json({error:'Could not save SportyBet statistics',detail:err.message});}
});
app.get('/api/football/statistics/status',async(req,res)=>{
  try{const client=await getRedis();const raw=client?await client.get(STATS_KEY):fs.existsSync(STATS_FILE)?fs.readFileSync(STATS_FILE,'utf8'):null;
    const s=raw?JSON.parse(raw):{events:[]};res.json({source:'SportyBet',fetchedAt:s.fetchedAt || null,events:s.events.length});
  }catch(err){res.status(500).json({error:err.message});}
});
app.get('/api/corners/test-live',async(req,res)=>{
  try{const c=await loadSportyBetMarket('corners','football',{forceRefresh:true});
    const candidates=buildCandidates({predictions:{matches:[]},footballMarkets:{corners:c},sportScope:'football',betTypes:['corners_over','corners_under','corners_under115','corners_under125'],minProbability:0,minEdge:-25});
    res.json({source:'SportyBet direct',called:true,sportyCornerRows:c.rows.length,playableSelections:candidates.length,success:candidates.length>0,sample:candidates.slice(0,5)});
  }catch(err){res.status(502).json({source:'SportyBet direct',error:err.message});}
});
app.get('/api/corners/diagnostics',async(req,res)=>{
  try{const c=await loadSportyBetMarket('corners');const pred=await loadPredictions();
    const candidates=buildCandidates({predictions:pred,footballMarkets:{corners:c},sportScope:'football',betTypes:['corners_over','corners_under','corners_under115','corners_under125'],minProbability:0,minEdge:-25});
    res.json({source:'SportyBet direct',sportyCornerRows:c.rows.length,matchesWithCornerModel:pred.matches.filter(x=>x.corners?.totalLambda>0).length,playableSelections:candidates.length,sample:candidates.slice(0,5)});
  }catch(err){res.status(502).json({error:err.message});}
});

// Live-ish SportyBet price layer, scraped directly from SportyBet (no Parse.bot).
// Session credentials never reach the browser.
// Supported football values: 1x2, gg, dc, dnb, ou05, ou15, ou45, oneup. O/U 2.5 is intentionally not used by the Auto Builder.
app.get('/api/sportybet/leagues',async(req,res)=>{
 try{const catalog=await publicCache.read();const rows=Object.entries(catalog?.sports||{}).filter(([sport])=>['football','basketball'].includes(sport)).flatMap(([sport,data])=>[...(data.fixtures||[]),...(data.rows||[])].map(c=>({sport,name:String(c.tournament||c.league||'')}))).filter(c=>c.name);res.json({leagues:[...new Map(rows.map(c=>[c.sport+'|'+c.name,c])).values()].sort((a,b)=>a.name.localeCompare(b.name))});}catch(error){res.status(503).json({error:'League list temporarily unavailable'});}
});
app.get('/api/sportybet/odds', async (req, res) => {
  try {
    const kind = String(req.query.market || '1x2').toLowerCase();
    if (!['football_multi','football_extra','dc_under45', 'shots_on_target', '1x2', 'gg', 'dc', 'dnb', 'ou05', 'home_ou05', 'away_ou05', 'home_ou45', 'away_ou45', 'ou15', 'ou45', 'oneup', 'corners', 'first_half_team_corners'].includes(kind)) {
      return res.status(400).json({ error: 'market must be one of: 1x2, gg, dc, dnb, ou05, home_ou05, away_ou05, home_ou45, away_ou45, ou15, ou45, oneup, corners, first_half_team_corners' });
    }
    const isTeamGoal = ['home_ou05','away_ou05','home_ou45','away_ou45'].includes(kind);
    // Use the same saved fixture IDs as the Auto Builder and Telegram bot;
    // taking the bookmaker's arbitrary first 12 events instead can display
    // zero rows even while the model has usable fixtures elsewhere.
    const opts = isTeamGoal && !sportyRequest() ? { fixtures:(await loadPredictions()).matches || [] } : {};
    const payload = kind==='football_multi'?{rows:await withPublicSportyRequest(()=>require('./lib/multiPick').collect({loadCandidates:loadAutoCandidates})),sport:'football',market:kind}:kind==='football_extra'?{rows:await withPublicSportyRequest(async()=>require('./lib/footballExtraMarkets').collect({redis:await getRedis()})),sport:'football',market:kind}:await loadSportyBetMarket(kind, 'football', opts);
    res.set('Cache-Control', 'no-store');
    res.json(payload);
  } catch (err) {
    console.error('SportyBet odds error:', err.message);
    const status = err.code === 'SPORTYBET_NOT_CONFIGURED' ? 503 : (err.code === 'SPORTYBET_BOOKING_TIMEOUT' || err.code === 'SPORTYBET_TIMEOUT' ? 504 : 502);
    res.status(status).json({
      error: err.code === 'BET_BUILDER_UNCONFIRMED' ? err.message : err.code === 'SPORTYBET_NOT_CONFIGURED'
        ? 'SportyBet integration is not configured yet'
        : err.code === 'SPORTYBET_GEO_BLOCKED'
          ? 'SportyBet geo-blocked this server IP — set SPORTYBET_PROXY_URL to a Nigeria-exit proxy'
          : 'Failed to load SportyBet odds',
      detail: process.env.NODE_ENV === 'production' ? undefined : err.message,
    });
  }
});




app.post('/api/internal/handball/snapshot', express.json({limit:'5mb'}), async (req,res)=>{
  if(!authorizeHandballCollector(req)) return res.status(401).json({error:'unauthorized'});
  try{
    const raw=Array.isArray(req.body?.events)?req.body.events:[];
    if(!raw.length) return res.status(400).json({error:'events must be a non-empty array'});
    let events=raw;
    let matchInfo={matched:0,total:raw.length,datesQueried:[]};

        const snapshot={
      collectorVersion:'V4',
      fetchedAt:new Date().toISOString(),
      events,
    };
    await saveHandballSnapshot(snapshot);
    const winnerRows=flattenHandballEvents(events,'winner').length;
    const totalRows=flattenHandballEvents(events,'totals').length;
    res.json({ok:true,events:events.length,winnerRows,totalRows,...matchInfo,probabilityModel:'no-vig SportyBet market probability (same as Basketball/Ice Hockey)'});
  }catch(err){
    console.error('[Handball snapshot] failed:',err);
    res.status(500).json({error:'failed to save handball snapshot',detail:process.env.NODE_ENV==='production'?undefined:err.message});
  }
});



app.post('/api/internal/tennis/snapshot', express.json({limit:'5mb'}), async (req,res)=>{
  if(!authorizeHandballCollector(req)) return res.status(401).json({error:'unauthorized'});
  try{
    const events=Array.isArray(req.body?.events)?req.body.events:[];
    if(!events.length) return res.status(400).json({error:'events must be a non-empty array'});
    const snapshot={collectorVersion:'V3',fetchedAt:new Date().toISOString(),events};
    await saveTennisSnapshot(snapshot);
    const winnerRows=flattenTennisEvents(events,'winner').length;
    const totalRows=flattenTennisEvents(events,'totals').length;
    const handicapRows=flattenTennisEvents(events,'handicap').length;
    res.json({
      ok:true,events:events.length,winnerRows,totalRows,handicapRows,
      probabilityModel:'no-vig SportyBet market probability (same non-football market model)'
    });
  }catch(err){
    console.error('[Tennis snapshot] failed:',err);
    res.status(500).json({error:'failed to save tennis snapshot',detail:process.env.NODE_ENV==='production'?undefined:err.message});
  }
});

app.get('/api/tennis/status', async (req,res)=>{
  try{
    const snap=await loadTennisSnapshot();
    const winner=await loadTennisMarket('winner');
    const totals=await loadTennisMarket('totals');
    const handicap=await loadTennisMarket('handicap');
    res.json({
      collectorVersion:snap?.collectorVersion||null,
      fetchedAt:snap?.fetchedAt||null,
      fixtures:Array.isArray(snap?.events)?snap.events.length:0,
      winnerRows:winner.rows.length,
      totalsRows:totals.rows.length,
      handicapRows:handicap.rows.length,
      probabilityModel:'No-vig/de-margined SportyBet market probability'
    });
  }catch(err){res.status(500).json({error:'tennis status failed',detail:String(err.message||err)});}
});

app.post('/api/internal/volleyball/snapshot', express.json({limit:'5mb'}), async (req,res)=>{
  if(!authorizeHandballCollector(req)) return res.status(401).json({error:'unauthorized'});
  try{
    const raw=Array.isArray(req.body?.events)?req.body.events:[];
    if(!raw.length) return res.status(400).json({error:'events must be a non-empty array'});

    let events=raw;
    let matchInfo={matched:0,total:raw.length,datesQueried:[]};

        const snapshot={
      collectorVersion:'V3',
      fetchedAt:new Date().toISOString(),
      events,
    };
    await saveVolleyballSnapshot(snapshot);

    const winnerRows=flattenVolleyballEvents(events,'winner').length;
    const totalRows=flattenVolleyballEvents(events,'totals').length;
    const setRows=flattenVolleyballEvents(events,'sets').length;
    res.json({
      ok:true,events:events.length,winnerRows,totalRows,setRows,...matchInfo,
      probabilityModel:'no-vig SportyBet market probability (same as Basketball/Ice Hockey/Handball)'
    });
  }catch(err){
    console.error('[Volleyball snapshot] failed:',err);
    res.status(500).json({
      error:'failed to save volleyball snapshot',
      detail:process.env.NODE_ENV==='production'?undefined:err.message
    });
  }
});

app.get('/api/volleyball/status', async (req,res)=>{
  try{
    const snap=await loadVolleyballSnapshot();
    const winner=await loadVolleyballMarket('winner');
    const totals=await loadVolleyballMarket('totals');
    const sets=await loadVolleyballMarket('sets');
    res.json({
      collectorVersion:snap?.collectorVersion||null,
      fetchedAt:snap?.fetchedAt||null,
      fixtures:Array.isArray(snap?.events)?snap.events.length:0,
      winnerRows:winner.rows.length,
      totalsRows:totals.rows.length,
      setRows:sets.rows.length,
      probabilityModel:'No-vig/de-margined SportyBet market probability — same as Basketball, Ice Hockey and Handball',
    });
  }catch(err){
    res.status(500).json({error:'volleyball status failed',detail:String(err.message||err)});
  }
});

app.get('/api/handball/status', async (req,res)=>{
  try{
    const snap=await loadHandballSnapshot();
    const winner=await loadHandballMarket('winner');
    const totals=await loadHandballMarket('totals');
    res.json({
      collectorVersion:snap?.collectorVersion||null,
      fetchedAt:snap?.fetchedAt||null,
      fixtures:Array.isArray(snap?.events)?snap.events.length:0,
      winnerRows:winner.rows.length,
      totalsRows:totals.rows.length,
      probabilityModel:'No-vig/de-margined SportyBet market probability — same as Basketball and Ice Hockey',
    });
  }catch(err){res.status(500).json({error:'handball status failed',detail:String(err.message||err)});}
});

// Basketball and ice hockey odds, scraped directly from SportyBet pre-match
// data; this route is generic so more supported sports can be added later.
app.get('/api/sportybet/sport/:sport', async (req, res) => {
  try {
    const sport = String(req.params.sport || '').toLowerCase();
    if(String(req.query.market||'').toLowerCase()==='handicap')return res.status(400).json({error:'Handicap markets are disabled.'});
    if(sportyRequest()) {
      const cfg=SPORT_CONFIG[sport],kind=String(req.query.market||cfg?.defaultMarket||'winner').toLowerCase();
      if(!cfg?.markets[kind])return res.status(400).json({error:'Unsupported SportyBet sport or market'});
      return res.json(await loadSportyBetMarket(kind,sport));
    }
    // Tennis/handball/volleyball are scraped directly from SportyBet first
    // (all leagues and divisions). The collector snapshots remain as a
    // fallback for kinds the direct board is not serving right now.
    if (['tennis', 'handball', 'volleyball'].includes(sport)) {
      const legacyMarkets = { tennis: ['winner','totals','handicap'], handball: ['winner','totals'], volleyball: ['winner','totals','sets'] }[sport];
      const legacyLoader = { tennis: loadTennisMarket, handball: loadHandballMarket, volleyball: loadVolleyballMarket }[sport];
      const kind = String(req.query.market || 'winner').toLowerCase();
      if (!legacyMarkets.includes(kind)) {
        return res.status(400).json({ error: `${sport} market must be one of: ${legacyMarkets.join(', ')}` });
      }
      const directCfg = SPORT_CONFIG[sport];
      if (directCfg && directCfg.markets[kind]) {
        try {
          const payload = await loadSportyBetMarket(kind, sport);
          if (Array.isArray(payload?.rows) && payload.rows.length) {
            res.set('Cache-Control', 'no-store');
            return res.json(payload);
          }
        } catch (err) {
          console.warn(`[SportyBet ${sport}] direct scrape failed (${err.message}); trying collector snapshot`);
        }
      }
      const payload = await legacyLoader(kind);
      res.set('Cache-Control', 'no-store');
      return res.json({ ...payload, source: payload.rows?.length ? 'collector-snapshot (direct board empty)' : payload.source });
    }
    const cfg = SPORT_CONFIG[sport];
    if (!cfg) {
      return res.status(400).json({ error: `sport must be one of: ${[...Object.keys(SPORT_CONFIG)].join(', ')}` });
    }
    const kind = String(req.query.market || cfg.defaultMarket).toLowerCase();
    if (!cfg.markets[kind]) {
      return res.status(400).json({ error: `market must be one of: ${Object.keys(cfg.markets).join(', ')}` });
    }
    const payload = await loadSportyBetMarket(kind, sport);
    res.set('Cache-Control', 'no-store');
    res.json(payload);
  } catch (err) {
    console.error('SportyBet sport odds error:', err.message);
    const status = err.code === 'SPORTYBET_NOT_CONFIGURED' ? 503 : 502;
    res.status(status).json({
      error: err.code === 'BET_BUILDER_UNCONFIRMED' ? err.message : err.code === 'SPORTYBET_NOT_CONFIGURED'
        ? 'SportyBet integration is not configured yet'
        : 'Failed to load SportyBet sport odds',
      detail: process.env.NODE_ENV === 'production' ? undefined : err.message,
    });
  }
});

// ---------------------------------------------------------------------------
// Live / in-play: read the public SportyBet board, then use the dummy
// account only to create booking codes for valid live selections.
// ---------------------------------------------------------------------------

// GET /api/sportybet/live/odds?sport=football&market=1x2
// market=all returns every offered bet type for every live event.
app.get('/api/sportybet/live/odds', async (req, res) => {
  try {
    const sport = String(req.query.sport || 'football').toLowerCase();
    const kind = String(req.query.market || 'all').toLowerCase();
    const maxPages = Math.max(1, Math.min(20, parseInt(req.query.maxPages || process.env.SPORTYBET_LIVE_MAX_PAGES || '5', 10)));
    if(['ah','handicap'].includes(kind))return res.status(400).json({error:'Handicap markets are disabled.'});
    const payload = await getLiveSportMarket(sport, kind, { maxPages });
    for(const key of ['rows','probabilityRows'])if(Array.isArray(payload[key]))payload[key]=payload[key].filter(c=>!require('./lib/footballExtraMarkets').removedSelection(c));
    res.set('Cache-Control', 'no-store');
    res.json(payload);
  } catch (err) {
    console.error('SportyBet live odds error:', err.message);
    const status = err.code === 'SPORTYBET_NOT_CONFIGURED' ? 503 : (err.code === 'SPORTYBET_TIMEOUT' ? 504 : 502);
    res.status(status).json({
      error: err.code === 'SPORTYBET_GEO_BLOCKED'
        ? 'SportyBet geo-blocked this server IP — set SPORTYBET_PROXY_URL to a Nigeria-exit proxy'
        : 'Failed to load SportyBet live odds',
      detail: process.env.NODE_ENV === 'production' ? undefined : err.message,
    });
  }
});

// POST /api/sportybet/live/book { selections: [...] }
// Every selection is re-validated against a fresh live board scrape first;
// suspended/settled legs are dropped and reported, never booked blindly.
app.post('/api/sportybet/live/book', express.json(), bookingRequests.wrap(async (req, res) => {
  try {
    if (!(await allowBookingRequest(req))) {
      return res.status(429).json({ error: 'Too many booking requests; try again in a minute' });
    }
    const selections = req.body && req.body.selections;
    if (!Array.isArray(selections) || selections.length === 0 || selections.length > 50) {
      return res.status(400).json({ error: 'selections must be an array containing 1-50 selections' });
    }

    res.bookingStage?.('checking_selections');
    const { valid, dropped } = await validateLiveSelections(selections, {
      maxPages: Math.max(1, Math.min(20, parseInt(process.env.SPORTYBET_LIVE_MAX_PAGES || '5', 10))),
    });
    if (!valid.length) {
      return res.status(409).json({
        error: 'None of the selections are still offered on the live board; no booking was created',
        dropped,
      });
    }

    res.bookingStage?.('creating_code');
    if(valid.some(c=>require('./lib/footballExtraMarkets').removedSelection(c)))return res.status(400).json({error:'This slip includes a disabled market. Remove it and try again.'});
    const result = await bookBet(valid, { preferFullMarket: true });
    res.json({
      ...result,
      live: true,
      bookedLegs: valid.length,
      dropped,
      validatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('SportyBet live booking error:', err.message);
    const authFailure=safeAuthDiagnostics(err);
    const status = authFailure || err.code === 'SPORTYBET_NOT_CONFIGURED' ? 503 : (err.code === 'SPORTYBET_BOOKING_TIMEOUT' ? 504 : 502);
    res.status(status).json({
      error: err.code === 'BET_BUILDER_UNCONFIRMED' ? err.message : err.code === 'SPORTYBET_NOT_CONFIGURED'
        ? 'SportyBet booking configuration is unavailable'
        : 'Failed to create live SportyBet booking code',
      bookingErrorCode: err.code || null,
      ...(err.bookingOutcomeUnknown?{bookingOutcomeUnknown:true}:{}),
      ...(authFailure?{authFailure,retryAt:err.retryAt||sportyDirect.sessionStatus().nextLoginRetryAt}:{}),
      detail: err.code === 'SPORTYBET_BOOKING_FAILED'
        ? err.message
        : (process.env.NODE_ENV === 'production' ? undefined : err.message),
    });
  }
}));

// Direct-SportyBet session diagnostics. Shows dummy-account login state, cookie
// expiry times, keep-alive health and proxy/geo-block status. Guarded by the
// website access cookie when WEBSITE_ACCESS_CODE is configured.
app.get('/api/sportybet/diagnostics', async (req, res) => {
  if (websiteAccessCode() && !hasWebsiteAccess(req)) {
    return res.status(401).json({ error: 'Website access required' });
  }
  const status = sportyDirect.sessionStatus();
  let probe = null;
  try {
    await getSportMarketProbe();
    probe = { ok: true };
  } catch (err) {
    probe = { ok: false, code: err.code || null, error: String(err.message || err).slice(0, 300) };
  }
  res.json({
    integration: 'sportybet-direct',
    parseBotRemoved: true,
    session: status,
    publicDataProbe: probe,
    checkedAt: new Date().toISOString(),
  });
});

async function getSportMarketProbe() {
  // One tiny public prematch page proves the server can reach SportyBet data
  // (geo/IP check) without touching the logged-in account.
  const { getFootballMarket: probeFootball } = require('./lib/sportybet');
  return withPublicSportyRequest(()=>probeFootball('1x2', { hours: 24, maxPages: 1 }));
}

// Force a fresh dummy-account login (for example after changing the account
// password). Guarded the same way as diagnostics.
app.post('/api/sportybet/session/relogin', express.json(), async (req, res) => {
  if (websiteAccessCode() && !hasWebsiteAccess(req)) {
    return res.status(401).json({ error: 'Website access required' });
  }
  if (sportyDirect.sessionStatus().bookingMode !== 'session')
    return res.status(410).json({ok:false,code:'SPORTYBET_SESSION_DISABLED',error:'Dummy login is disabled while public booking is enabled.'});
  try {
    const result = await sportyDirect.login({ force: true, bypassBackoff: true });
    res.json({ ok: true, result, session: sportyDirect.sessionStatus() });
  } catch (err) {
    res.status(err.code === 'SPORTYBET_NOT_CONFIGURED' ? 503 : 502).json({
      ok: false,
      code: err.code || 'SPORTYBET_AUTH_FAILED',
      error: String(err.message || err).slice(0, 300),
    });
  }
});


// Automatic slip builder. It can scan one sport only or all supported sports.
// Football uses Poisson + H2H probability; basketball/hockey use no-vig market probability.
function normalizeSportScope(value) {
  const v = String(value || 'all').toLowerCase().replace(/\s+/g, '');
  if (v === 'icehockey' || v === 'ice-hockey') return 'hockey';
  return ['all', 'football', 'basketball', 'hockey', 'handball', 'volleyball', 'tennis'].includes(v) ? v : 'all';
}

// Auto Builder match-status option: prematch (default), live only, or both.
// Live rows come from the in-play board, are tagged live:true, and are scored by
// the same probability/value engine (football Poisson + H2H from the daily
// predictions; other sports no-vig market probability).
function normalizeLiveMode(value) {
  const v = String(value || 'prematch').toLowerCase().replace(/[\s_-]+/g, '');
  if (v==='lategamewinners') return 'late_game_winners';
  if (v==='lategame') return 'late_game';
  if (['quickcash'].includes(v)) return 'quick_cash';
  if (['live', 'liveonly', 'inplay'].includes(v)) return 'live';
  if (['both', 'liveprematch', 'prematchlive', 'all'].includes(v)) return 'both';
  return 'prematch';
}

const isLateGameMode=mode=>mode==='late_game'||mode==='late_game_winners';

function normalizeSportScopes(value) {
  const raw = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of raw) {
    const v = String(item || '').toLowerCase().replace(/\s+/g, '');
    const n = (v === 'icehockey' || v === 'ice-hockey') ? 'hockey' : v;
    if (n === 'all') return ['football','basketball','hockey','handball','volleyball','tennis'];
    if (['football','basketball','hockey','handball','volleyball','tennis'].includes(n) && !out.includes(n)) out.push(n);
  }
  return out.length ? out : ['football','basketball','hockey','handball','volleyball','tennis'];
}


function cornerBetRequested(betTypes) {
  return Array.isArray(betTypes) && betTypes.some(x => {
    const t=String(x || '');
    return ['corners_over','corners_under','corners_under115','corners_under125','first_half_home_team_corners','first_half_away_team_corners'].includes(t)
      || t.startsWith('first_half_home_corners_') || t.startsWith('first_half_away_corners_');
  });
}

function fixtureKey(r) {
  const n=v=>String(v||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase()
    .replace(/\b(fc|cf|afc|sc|ssc|club|football|futbol|calcio)\b/g,'').replace(/[^a-z0-9]+/g,'');
  return `${n(r?.home)}|${n(r?.away)}|${String(r?.kickoffUtc||'').slice(0,10)}`;
}

async function addLiveFootballModels(predictions, liveFootballPayloads, {buildCorners=false}={}) {
  const rows=(liveFootballPayloads || []).flatMap(p=>p?.rows || []).filter(r=>r.live===true);
  const ids=new Set(rows.map(x=>String(x.eventId)));
  const limit=Math.max(1,Math.min(1000,parseInt(process.env.SPORTYBET_LIVE_MODEL_MAX_EVENTS || '1000',10)));
  const fresh=await enrichSportyFixtures(rows,{maxFixtures:limit,marketRows:rows});
  // Live prices are normalized separately; old prematch rates must not be
  // compared directly to live odds after the score/time has changed.
  const matches=(predictions?.matches || []).filter(r=>!ids.has(String(r.eventId || r.sportyEventId)));
  const stats={liveEvents:ids.size,uncovered:ids.size,requested:fresh.length,modeled:fresh.filter(x=>x.goalModelAvailable).length,added:fresh.length,fixtureOnly:0,reason:fresh.length?null:'no_live_football_rows'};
  matches.push(...fresh.map(r=>conditionFootballModel(r,rows.find(x=>String(x.eventId)===r.eventId))));
  return {predictions:{...predictions,matches},stats};
}

const AUTO_BET_TYPES_BY_SPORT = {
  football: ['multi',...require('./lib/footballExtraMarkets').IDS,'oneup',...require('./lib/doubleChanceUnderMarkets').IDS,...require('./lib/shotsOnTargetMarkets').IDS,'throwins_highest_under','streak_3_yes','streak_3_no','home_win','draw','away_win','home_over05','away_over05','home_under45','away_under45','dc_1x','dc_x2','dnb','over05','over15','under45','gg_yes','ng_no','corners_over','corners_under','corners_under115','corners_under125','over25','under25'],
  basketball: [...require('./lib/basketballPeriodMarkets').IDS,'basketball_rebounds_highest_under','basketball_winner','basketball_over','basketball_under',],
  hockey: ['hockey_shots_highest_under','hockey_winner','hockey_over','hockey_under',],
  handball: ['handball_winner','handball_over','handball_under',],
  volleyball: ['volleyball_winner','volleyball_over','volleyball_under','volleyball_sets_over','volleyball_sets_under',],
  tennis: ['tennis_winner','tennis_over','tennis_under',],
};

function normalizeAutoBetTypesForSports(sports, betTypes) {
  const selected = Array.isArray(sports) ? sports : normalizeSportScopes(sports);
  const compatible = new Set(selected.flatMap(s => AUTO_BET_TYPES_BY_SPORT[s] || []));
  const incoming = Array.isArray(betTypes) ? betTypes.map(String) : [];

  // Critical compatibility behavior:
  // old browsers may have localStorage saved before Handball/Volleyball existed.
  // If none of the stored bet types belongs to the currently selected sports,
  // automatically enable every supported market for those sports instead of
  // returning an empty candidate pool.
  const filtered = incoming.filter(id => compatible.has(id));
  if (filtered.length) return filtered;
  return [...compatible].filter(id=>id!=='multi');
}

const marketWork=require('./lib/runtimeMemory').createHeavyWorkGuard();
async function loadAutoCandidates(options){
 return marketWork.run('market analysis',()=>loadAutoCandidatesImpl(options));
}
async function loadAutoCandidatesImpl({ sportScope = 'all', sports = null, minProbability = 55, minEdge = 0, ignoreEdge = false, leagues = null, betTypes = null, marketHours = null, marketMaxPages = null, requestedFixtures = null, liveMode = 'prematch', includeAllMarkets = null, boundedBuilderScan = false, halfScan = false, todayOnly = false, winnerGapOnly = false, winnerGapMaxOne = false, winnerGapAboveEight = false } = {}) {
  return withFreshSportyRequest(async()=>{
    // Discover and model public SportyBet data independently of booking login.
    if([winnerGapOnly,winnerGapMaxOne,winnerGapAboveEight].filter(Boolean).length>1)throw Error('Choose only one winner odds gap filter');
    const gapFilterOn=winnerGapOnly||winnerGapMaxOne||winnerGapAboveEight;
    const liveModeNorm = normalizeLiveMode(liveMode);
    const wantsPrematch = !['live','quick_cash','late_game','late_game_winners'].includes(liveModeNorm);
    const wantsLive = liveModeNorm !== 'prematch';
    const selectedSports = normalizeSportScopes(Array.isArray(sports) && sports.length ? sports : sportScope);
    const selectedSet = new Set(selectedSports);
    const wantsFootball = selectedSet.has('football');
    const wantsBasketball = selectedSet.has('basketball');
    const wantsHockey = selectedSet.has('hockey');
    const wantsHandball = selectedSet.has('handball');
    const wantsVolleyball = selectedSet.has('volleyball');
    const wantsTennis = selectedSet.has('tennis');

    // Fetch only the market families actually requested. Previously, even a one-market
    // Analyzer request could fan out to every football/basketball/hockey market.
    const effectiveBetTypes = normalizeAutoBetTypesForSports(selectedSports, liveModeNorm==='late_game_winners'?[...require('./lib/liveModel').MATCH_WINNERS]:betTypes);
    if(!halfScan&&effectiveBetTypes.length&&effectiveBetTypes.every(id=>require('./lib/doubleChanceUnderMarkets').IDS.includes(id))&&['prematch','both'].includes(liveModeNorm)){return (await require('./lib/doubleChanceUnderMarkets').collect({hours:marketHours||168,leagues,signal:sportyRequest()?.signal,minProbability,minEdge,betTypes:effectiveBetTypes,winnerGapOnly,winnerGapMaxOne,winnerGapAboveEight})).rows;}
    const expandedPolicy=require('./lib/expandedScanPolicy').expandedScanPolicy(betTypes,marketHours);
    const requestedBetTypes = effectiveBetTypes.length ? new Set(effectiveBetTypes) : null;
    if(!halfScan&&effectiveBetTypes.length&&effectiveBetTypes.every(id=>require('./lib/basketballPeriodMarkets').IDS.includes(id))&&includeAllMarkets!==true&&liveModeNorm==='prematch'){return (await require('./lib/basketballPeriodMarkets').collect({hours:marketHours||168,leagues,minProbability,minEdge,betTypes:effectiveBetTypes,winnerGapOnly,winnerGapMaxOne,winnerGapAboveEight})).candidates;}
    if(!halfScan&&effectiveBetTypes.length&&effectiveBetTypes.every(id=>require('./lib/shotsOnTargetMarkets').IDS.includes(id))&&includeAllMarkets!==true&&liveModeNorm==='prematch'){
      return require('./lib/shotsOnTargetMarkets').collectShotsOnTargetCandidates({hours:marketHours||168,leagues,signal:sportyRequest()?.signal,minProbability,minEdge,betTypes:effectiveBetTypes,winnerGapOnly,winnerGapMaxOne,winnerGapAboveEight});
    }
    if(!halfScan&&effectiveBetTypes.length&&effectiveBetTypes.every(id=>['corners_over','corners_under',...require('./lib/cornerMarkets').IDS].includes(id))&&includeAllMarkets!==true&&liveModeNorm==='prematch'&&!gapFilterOn){
      const scan=await require('./lib/cornerMarkets').collectCornerMarkets({hours:marketHours||168,leagues,signal:sportyRequest()?.signal});
      const candidates=await require('./lib/cornerMarkets').candidatesFromRows(scan.rows,{betTypes:effectiveBetTypes,minProbability,minEdge});
      candidates.marketCoverage={scan:scan.coverage};candidates.sourceErrors=scan.errors;candidates.dataSource=scan.coverage.source;candidates.dataFetchedAt=scan.generatedAt;return candidates;
    }
    if(!halfScan&&expandedPolicy.goalKickOnly&&includeAllMarkets!==true&&liveModeNorm==='prematch'&&!gapFilterOn){
      const scan=await require('./lib/goalKickFeed').collectGoalKickMarkets({hours:expandedPolicy.hours,leagues,signal:sportyRequest()?.signal});
      const modeled=require('./lib/offeredMarketModel').modelOfferedMarkets(scan.rows,{minProbability,minEdge});
      const candidates=modeled.candidates.filter(c=>requestedBetTypes.has(c.betType));
      candidates.marketCoverage={...modeled.coverage,collectionErrors:scan.errors,scan:scan.coverage};candidates.sourceErrors=scan.errors;
      candidates.dataSource=scan.coverage.source;candidates.dataFetchedAt=scan.generatedAt;candidates.winnerGapOnly=false;return candidates;
    }
    if(!halfScan&&effectiveBetTypes.length&&effectiveBetTypes.every(id=>require('./lib/highestUnderMarkets').IDS.includes(id))&&includeAllMarkets!==true&&liveModeNorm==='prematch'&&!gapFilterOn){
      const scan=await require('./lib/highestUnderFeed').collectHighestUnderMarkets({sports:selectedSports,hours:marketHours||168,leagues,signal:sportyRequest()?.signal});
      const model=require('./lib/offeredMarketModel').modelOfferedMarkets(scan.rows,{minProbability,minEdge});
      const candidates=model.candidates.filter(c=>requestedBetTypes.has(c.betType)&&c.highestAvailableUnder===true);
      candidates.marketCoverage={...model.coverage,collectionErrors:scan.errors,scan:scan.coverage};candidates.sourceErrors=scan.errors;candidates.dataSource=scan.coverage.source;candidates.dataFetchedAt=scan.generatedAt;return candidates;
    }
    if(!isLateGameMode(liveModeNorm)&&Array.isArray(betTypes)&&betTypes.includes('multi'))return require('./lib/multiPick').collect({loadCandidates:loadAutoCandidates,hours:marketHours||168,leagues,signal:sportyRequest()?.signal,halfScan,todayOnly,redis:await getRedis()});
    if((!halfScan||effectiveBetTypes.length===1&&effectiveBetTypes[0]==='player_not_to_score')&&!gapFilterOn&&effectiveBetTypes.length&&effectiveBetTypes.every(id=>require('./lib/footballExtraMarkets').IDS.includes(id))&&liveModeNorm==='prematch')return require('./lib/footballExtraMarkets').collect({hours:marketHours||168,leagues,minProbability,minEdge,betTypes:effectiveBetTypes,signal:sportyRequest()?.signal,halfScan,todayOnly,redis:await getRedis()});
    const wantsAny = ids => !requestedBetTypes || ids.some(id => requestedBetTypes.has(id));
    const needF1x2 = wantsFootball && (halfScan || wantsAny([...require('./lib/footballExtraMarkets').IDS,...require('./lib/doubleChanceUnderMarkets').IDS]) || gapFilterOn || wantsAny([...require('./lib/streakGoalModel').IDS,...require('./lib/goalKickMarkets').IDS,'throwins_highest_under']) || wantsAny(['home_win','draw','away_win','dc_1x','dc_x2']));
    const needFGg = wantsFootball && wantsAny(['gg_yes','ng_no']);
    const needFDc = wantsFootball && wantsAny(['dc_1x','dc_x2']);
    const needFDnb = wantsFootball && wantsAny(['dnb']);
    const needFOu05 = wantsFootball && wantsAny(['over05']);
    const needFHomeOu05 = wantsFootball && wantsAny(['home_over05']);
    const needFAwayOu05 = wantsFootball && wantsAny(['away_over05']);
    const needFHomeOu45 = wantsFootball && wantsAny(['home_under45']);
    const needFAwayOu45 = wantsFootball && wantsAny(['away_under45']);
    const needFOu15 = wantsFootball && wantsAny(['over15']);
    const needFOu45 = wantsFootball && wantsAny(['under45']);
    const needFAh = wantsFootball && wantsAny(['ah_0','ah_plus025','ah_minus025']);
    const needFCorners = wantsFootball && wantsAny(['corners_over','corners_under','corners_under115','corners_under125']);
    const needFOu25 = wantsFootball && wantsAny(['over25','under25']);
    const needFCs = wantsFootball && wantsAny(['correct_score']);
    const needF1hCorners = false;
    const needFOneup = wantsFootball && wantsAny(['oneup']);
    const needBasketballWinner = wantsBasketball && (halfScan || gapFilterOn || wantsAny(['basketball_winner','basketball_rebounds_highest_under']));
    const needBasketballTotals = wantsBasketball && wantsAny(['basketball_over','basketball_under']);
    const needBasketballHandicap = wantsBasketball && wantsAny(['basketball_handicap_home','basketball_handicap_away']);
    const needHockeyWinner = wantsHockey && (halfScan || gapFilterOn || wantsAny(['hockey_winner','hockey_shots_highest_under']));
    const needHockeyTotals = wantsHockey && wantsAny(['hockey_over','hockey_under']);
    const needHockeyHandicap = wantsHockey && wantsAny(['hockey_handicap_home','hockey_handicap_away']);
    const needHandballWinner = wantsHandball && (halfScan || gapFilterOn || wantsAny(['handball_winner']));
    const needHandballTotals = wantsHandball && wantsAny(['handball_over','handball_under']);
    const needHandballHandicap = wantsHandball && wantsAny(['handball_handicap_home','handball_handicap_away']);
    const needVolleyballWinner = wantsVolleyball && (halfScan || gapFilterOn || wantsAny(['volleyball_winner']));
    const needVolleyballTotals = wantsVolleyball && wantsAny(['volleyball_over','volleyball_under']);
    const needVolleyballSets = wantsVolleyball && wantsAny(['volleyball_sets_over','volleyball_sets_under']);
    const needVolleyballHandicap = wantsVolleyball && wantsAny(['volleyball_handicap_home','volleyball_handicap_away']);
    const needTennisWinner = wantsTennis && (halfScan || gapFilterOn || wantsAny(['tennis_winner']));
    const needTennisTotals = wantsTennis && wantsAny(['tennis_over','tennis_under']);
    const needTennisHandicap = wantsTennis && wantsAny(['tennis_handicap_home','tennis_handicap_away']);

    // Every build reads the current bookmaker board. Daily fixture/market
    // snapshots never decide which matches or prices a user can select.
    const autoMarketOptions = {
      hours: expandedPolicy.hours,
      maxPages: marketMaxPages || undefined,
      fixtures:Array.isArray(requestedFixtures)?requestedFixtures:null,
      kickoffBufferSeconds: Math.max(0, parseInt(process.env.SPORTYBET_KICKOFF_BUFFER_SECONDS || '60', 10)),
    };

    // Do not let one unavailable SportyBet market family kill the complete Auto/Telegram pool.
    // This is particularly important for corners: the prematch list may embed zero corner
    // rows, and the per-event detail fallback can also come back empty for some fixtures.
    const sourceErrors={};
    const safeMarket = async (label, enabled, fn, emptyValue = { rows: [] }) => {
      if (!enabled) return emptyValue;
      try {
        return await fn();
      } catch (err) {
        if (err.code === 'SPORTYBET_AUTH_FAILED' || err.code === 'SPORTYBET_NOT_CONFIGURED') throw err;
        console.error(`[Auto candidates] ${label} unavailable: ${err.message}`);
        sourceErrors[label]=String(err.message||err).slice(0,160);
        return { ...emptyValue, rows: Array.isArray(emptyValue.rows) ? emptyValue.rows : [], error: err.message };
      }
    };

    let predictions = {matches:[]};
    let [f1x2, fgg, fdc, fdnb, fou05, fhomeou05, fawayou05, fhomeou45, fawayou45, fou15, fou45, fou25, fcs, fah, fcorners, f1hteamcorners, foneup, basketballWinner, basketballTotals, basketballHandicap, hockeyWinner, hockeyTotals, hockeyHandicap, handballWinner, handballTotals, handballHandicap, volleyballWinner, volleyballTotals, volleyballSets, volleyballHandicap, tennisWinner, tennisTotals, tennisHandicap] = await Promise.all([
      safeMarket('football 1X2', needF1x2 && wantsPrematch, () => loadSportyBetMarket('1x2', 'football', autoMarketOptions)),
      safeMarket('football GG/NG', needFGg && wantsPrematch, () => loadSportyBetMarket('gg', 'football', autoMarketOptions)),
      safeMarket('football Double Chance', needFDc && wantsPrematch, () => loadSportyBetMarket('dc', 'football', autoMarketOptions)),
      safeMarket('football Draw No Bet', needFDnb && wantsPrematch, () => loadSportyBetMarket('dnb', 'football', autoMarketOptions)),
      safeMarket('football Over 0.5', needFOu05 && wantsPrematch, () => loadSportyBetMarket('ou05', 'football', autoMarketOptions)),
      safeMarket('football Home Over 0.5', needFHomeOu05 && wantsPrematch, () => loadSportyBetMarket('home_ou05', 'football', autoMarketOptions)),
      safeMarket('football Away Over 0.5', needFAwayOu05 && wantsPrematch, () => loadSportyBetMarket('away_ou05', 'football', autoMarketOptions)),
      safeMarket('football Home Under 4.5', needFHomeOu45 && wantsPrematch, () => loadSportyBetMarket('home_ou45', 'football', autoMarketOptions)),
      safeMarket('football Away Under 4.5', needFAwayOu45 && wantsPrematch, () => loadSportyBetMarket('away_ou45', 'football', autoMarketOptions)),
      safeMarket('football Over 1.5', needFOu15 && wantsPrematch, () => loadSportyBetMarket('ou15', 'football', autoMarketOptions)),
      safeMarket('football Under 4.5', needFOu45 && wantsPrematch, () => loadSportyBetMarket('ou45', 'football', autoMarketOptions)),
      safeMarket('football Over/Under 2.5', needFOu25 && wantsPrematch, () => loadSportyBetMarket('ou25', 'football', autoMarketOptions)),
      safeMarket('football Correct Score', needFCs && wantsPrematch, () => loadSportyBetMarket('cs', 'football', autoMarketOptions)),
      safeMarket('football Asian Handicap', needFAh && wantsPrematch, () => loadSportyBetMarket('ah', 'football', autoMarketOptions)),
      safeMarket('football Corners', needFCorners && wantsPrematch, () => loadSportyBetMarket('corners', 'football', autoMarketOptions)),
      safeMarket('football 1H team corners', needF1hCorners && wantsPrematch, () => loadSportyBetMarket('first_half_team_corners', 'football', autoMarketOptions)),
      safeMarket('football 1UP', needFOneup && wantsPrematch, () => loadSportyBetMarket('oneup', 'football', autoMarketOptions)),
      safeMarket('basketball winner', needBasketballWinner && wantsPrematch, () => loadSportyBetMarket('winner', 'basketball', autoMarketOptions)),
      safeMarket('basketball totals', needBasketballTotals && wantsPrematch, () => loadSportyBetMarket('totals', 'basketball', autoMarketOptions)),
      safeMarket('basketball handicap', needBasketballHandicap && wantsPrematch, () => loadSportyBetMarket('handicap', 'basketball', autoMarketOptions)),
      safeMarket('hockey winner', needHockeyWinner && wantsPrematch, () => loadSportyBetMarket('winner', 'hockey', autoMarketOptions)),
      safeMarket('hockey totals', needHockeyTotals && wantsPrematch, () => loadSportyBetMarket('totals', 'hockey', autoMarketOptions)),
      safeMarket('hockey handicap', needHockeyHandicap && wantsPrematch, () => loadSportyBetMarket('handicap', 'hockey', autoMarketOptions)),
      // Handball/volleyball handicaps come from the SportyBet direct board (the
      // SportyBet snapshot loaders only carry winner/totals/sets).
      safeMarket('handball winner', needHandballWinner && wantsPrematch, () => loadSportyBetMarket('winner','handball',autoMarketOptions)),
      safeMarket('handball totals', needHandballTotals && wantsPrematch, () => loadSportyBetMarket('totals','handball',autoMarketOptions)),
      safeMarket('handball handicap', needHandballHandicap && wantsPrematch, () => loadSportyBetMarket('handicap', 'handball', autoMarketOptions)),
      safeMarket('volleyball winner', needVolleyballWinner && wantsPrematch, () => loadSportyBetMarket('winner','volleyball',autoMarketOptions)),
      safeMarket('volleyball totals', needVolleyballTotals && wantsPrematch, () => loadSportyBetMarket('totals','volleyball',autoMarketOptions)),
      safeMarket('volleyball total sets', needVolleyballSets && wantsPrematch, () => loadSportyBetMarket('sets','volleyball',autoMarketOptions)),
      safeMarket('volleyball handicap', needVolleyballHandicap && wantsPrematch, () => loadSportyBetMarket('handicap', 'volleyball', autoMarketOptions)),
      safeMarket('tennis winner', needTennisWinner && wantsPrematch, () => loadSportyBetMarket('winner','tennis',autoMarketOptions)),
      safeMarket('tennis totals', needTennisTotals && wantsPrematch, () => loadSportyBetMarket('totals','tennis',autoMarketOptions)),
      safeMarket('tennis handicap', needTennisHandicap && wantsPrematch, () => loadSportyBetMarket('handicap','tennis',autoMarketOptions)),
    ]);

    if(gapFilterOn)[f1x2,fgg,fdc,fdnb,fou05,fhomeou05,fawayou05,fhomeou45,fawayou45,fou15,fou45,fou25,fcs,fah,fcorners,f1hteamcorners,foneup,basketballWinner,basketballTotals,basketballHandicap,hockeyWinner,hockeyTotals,hockeyHandicap,handballWinner,handballTotals,handballHandicap,volleyballWinner,volleyballTotals,volleyballSets,volleyballHandicap,tennisWinner,tennisTotals,tennisHandicap]=[f1x2,fgg,fdc,fdnb,fou05,fhomeou05,fawayou05,fhomeou45,fawayou45,fou15,fou45,fou25,fcs,fah,fcorners,f1hteamcorners,foneup,basketballWinner,basketballTotals,basketballHandicap,hockeyWinner,hockeyTotals,hockeyHandicap,handballWinner,handballTotals,handballHandicap,volleyballWinner,volleyballTotals,volleyballSets,volleyballHandicap,tennisWinner,tennisTotals,tennisHandicap].map(p=>p?{...p}:p);
    let gapEligible=null;
    const applyWinnerGap=()=>{if(!gapFilterOn)return;const gap=require('./lib/winnerOddsGap');gapEligible=gap.configuredWinnerOddsGap([f1x2,basketballWinner,hockeyWinner,handballWinner,volleyballWinner,tennisWinner].flatMap(p=>p?.rows||[]),{winnerGapOnly,winnerGapMaxOne,winnerGapAboveEight});for(const p of [f1x2,fgg,fdc,fdnb,fou05,fhomeou05,fawayou05,fhomeou45,fawayou45,fou15,fou45,fou25,fcs,fah,fcorners,f1hteamcorners,foneup,basketballWinner,basketballTotals,basketballHandicap,hockeyWinner,hockeyTotals,hockeyHandicap,handballWinner,handballTotals,handballHandicap,volleyballWinner,volleyballTotals,volleyballSets,volleyballHandicap,tennisWinner,tennisTotals,tennisHandicap]){if(!p)continue;for(const field of ['rows','probabilityRows'])if(Array.isArray(p[field]))p[field]=p[field].filter(r=>gapEligible.has(gap.key(r)));}};
    applyWinnerGap();
    if(wantsFootball&&wantsPrematch) {
      predictions=await safeMarket('current football modelling',true,()=>currentFootballPredictions(
        [f1x2,fgg,fdc,fdnb,fou05,fhomeou05,fawayou05,fhomeou45,fawayou45,fou15,fou45,fou25,fcs,fah,fcorners]),{matches:[]});
    }

    // Live in-play option: scrape the SportyBet live board for exactly the market
    // families the request needs, tag the rows live:true, and merge them into the
    // same payloads the probability engine already consumes. Live rows fully replace
    // the same event's stale prematch rows (mixing both would double-count outcomes
    // in the no-vig model and keep suspended prematch prices alive). Football legs
    // are scored on demand from current fixtures and available SportyBet statistics;
    // other sports use the same no-vig market probability as prematch.
    let liveDiagnostics = null;
    if (wantsLive) {
      const liveMaxPages = Math.max(1, Math.min(20, parseInt(process.env.SPORTYBET_LIVE_MAX_PAGES || '5', 10)));
      const liveOnly = ['live','quick_cash','late_game','late_game_winners'].includes(liveModeNorm);
      liveDiagnostics = { mode: liveModeNorm, rows: {}, errors: {}, totalRows: 0, footballModels: null, feeds:{} };
      const mergeLiveRows = (payload, liveRows) => {
        const base = liveOnly ? [] : (Array.isArray(payload?.rows) ? payload.rows : []);
        const liveEventIds = new Set(liveRows.map(r => String(r.eventId || '')).filter(Boolean));
        const kept = liveEventIds.size ? base.filter(r => !liveEventIds.has(String(r.eventId || ''))) : base;
        const rows = [...kept, ...liveRows];
        const probabilityRows=liveRows.probabilityRows ? [...(liveOnly?[]:(payload?.probabilityRows || []).filter(r=>!liveEventIds.has(String(r.eventId)))),...liveRows.probabilityRows] : undefined;
        return { ...(payload || {}), ...(probabilityRows?{probabilityRows}:{}), rows, totalReturned: rows.length, live: true, liveRows: liveRows.length };
      };
      const liveFetch = async (sport, kind, enabled) => {
        if (!enabled || liveModeNorm==='late_game_winners'&&!['1x2','winner'].includes(kind)) return [];
        const key = `${sport}/${kind}`;
        try {
          const payload = await getLiveSportMarket(sport, kind, { maxPages: liveMaxPages });
          const rows = (payload.rows || []).map(r => ({ ...r, live: true }));
          if(payload.probabilityRows)rows.probabilityRows=payload.probabilityRows.map(r=>({...r,live:true}));
          liveDiagnostics.rows[key] = rows.length;
          liveDiagnostics.feeds[key]=payload.feedDiagnostics || {ongoingEvents:payload.scannedEvents || 0};
          liveDiagnostics.totalRows += rows.length;
          return rows;
        } catch (err) {
          if (err.code === 'SPORTYBET_AUTH_FAILED' || err.code === 'SPORTYBET_NOT_CONFIGURED') throw err;
          console.warn(`[Auto candidates] live ${key} unavailable: ${err.message}`);
          liveDiagnostics.rows[key] = 0;
          liveDiagnostics.errors[key] = String(err.message || err).slice(0, 160);
          return [];
        }
      };
      const liveJobs = [
        ['football', '1x2', needF1x2, v => { f1x2 = mergeLiveRows(f1x2, v); }],
        ['football', 'gg', needFGg, v => { fgg = mergeLiveRows(fgg, v); }],
        ['football', 'dc', needFDc, v => { fdc = mergeLiveRows(fdc, v); }],
        ['football', 'dnb', needFDnb, v => { fdnb = mergeLiveRows(fdnb, v); }],
        ['football', 'ou05', needFOu05, v => { fou05 = mergeLiveRows(fou05, v); }],
        ['football', 'home_ou05', needFHomeOu05, v => { fhomeou05 = mergeLiveRows(fhomeou05, v); }],
        ['football', 'away_ou05', needFAwayOu05, v => { fawayou05 = mergeLiveRows(fawayou05, v); }],
        ['football', 'home_ou45', needFHomeOu45, v => { fhomeou45 = mergeLiveRows(fhomeou45, v); }],
        ['football', 'away_ou45', needFAwayOu45, v => { fawayou45 = mergeLiveRows(fawayou45, v); }],
        ['football', 'ou15', needFOu15, v => { fou15 = mergeLiveRows(fou15, v); }],
        ['football', 'ou45', needFOu45, v => { fou45 = mergeLiveRows(fou45, v); }],
        ['football', 'ou25', needFOu25, v => { fou25 = mergeLiveRows(fou25, v); }],
        ['football', 'cs', needFCs, v => { fcs = mergeLiveRows(fcs, v); }],
        ['football', 'ah', needFAh, v => { fah = mergeLiveRows(fah, v); }],
        ['football', 'corners', needFCorners, v => { fcorners = mergeLiveRows(fcorners, v); }],
        ['basketball', 'winner', needBasketballWinner, v => { basketballWinner = mergeLiveRows(basketballWinner, v); }],
        ['basketball', 'totals', needBasketballTotals, v => { basketballTotals = mergeLiveRows(basketballTotals, v); }],
        ['basketball', 'handicap', needBasketballHandicap, v => { basketballHandicap = mergeLiveRows(basketballHandicap, v); }],
        ['hockey', 'winner', needHockeyWinner, v => { hockeyWinner = mergeLiveRows(hockeyWinner, v); }],
        ['hockey', 'totals', needHockeyTotals, v => { hockeyTotals = mergeLiveRows(hockeyTotals, v); }],
        ['hockey', 'handicap', needHockeyHandicap, v => { hockeyHandicap = mergeLiveRows(hockeyHandicap, v); }],
        ['handball', 'winner', needHandballWinner, v => { handballWinner = mergeLiveRows(handballWinner, v); }],
        ['handball', 'totals', needHandballTotals, v => { handballTotals = mergeLiveRows(handballTotals, v); }],
        ['handball', 'handicap', needHandballHandicap, v => { handballHandicap = mergeLiveRows(handballHandicap, v); }],
        ['volleyball', 'winner', needVolleyballWinner, v => { volleyballWinner = mergeLiveRows(volleyballWinner, v); }],
        ['volleyball', 'totals', needVolleyballTotals, v => { volleyballTotals = mergeLiveRows(volleyballTotals, v); }],
        ['volleyball', 'sets', needVolleyballSets, v => { volleyballSets = mergeLiveRows(volleyballSets, v); }],
        ['volleyball', 'handicap', needVolleyballHandicap, v => { volleyballHandicap = mergeLiveRows(volleyballHandicap, v); }],
        ['tennis', 'winner', needTennisWinner, v => { tennisWinner = mergeLiveRows(tennisWinner, v); }],
        ['tennis', 'totals', needTennisTotals, v => { tennisTotals = mergeLiveRows(tennisTotals, v); }],
        ['tennis', 'handicap', needTennisHandicap, v => { tennisHandicap = mergeLiveRows(tennisHandicap, v); }],
      ];
      await Promise.all(liveJobs.map(async ([sport, kind, enabled, apply]) => {
        apply(await liveFetch(sport, kind, enabled));
      }));
      console.log(`[Auto candidates] live scrape complete: totalRows=${liveDiagnostics.totalRows} (${Object.entries(liveDiagnostics.rows).map(([k, v]) => `${k}=${v}`).join(' ') || 'no markets requested'})`);

      // Score live football fixtures directly with the probability model instead of
      // depending on the daily snapshot cache: model any live event it does not cover.
      applyWinnerGap();
      if (wantsFootball && liveDiagnostics.totalRows > 0) {
        try {
          const result = await addLiveFootballModels(
            predictions,
            [f1x2, fgg, fdc, fdnb, fou05, fhomeou05, fawayou05, fhomeou45, fawayou45, fou15, fou45, fou25, fcs, fah, fcorners],
            { buildCorners: cornerBetRequested(betTypes) },
          );
          predictions = result.predictions;
          liveDiagnostics.footballModels = result.stats;
        } catch (err) {
          console.error('[SportyBet] live on-demand modeling failed:', err.message);
          liveDiagnostics.footballModels = { reason: 'modeling_error', detail: String(err.message || err).slice(0, 160) };
        }
      }
    }

    const teamGoalAvailability = Object.fromEntries([
      ['home_ou05',fhomeou05],['away_ou05',fawayou05],
      ['home_ou45',fhomeou45],['away_ou45',fawayou45],
    ].filter(([,payload]) => payload?.teamGoalDiagnostics || payload?.error)
      .map(([kind,payload]) => [kind, {
        rows:payload?.rows?.length || 0,
        status:payload?.teamGoalDiagnostics?.status || 'fetch_error',
        scannedEvents:payload?.teamGoalDiagnostics?.scannedEvents || 0,
        eligibleFixtures:payload?.teamGoalDiagnostics?.eligibleFixtures || 0,
        modeledFixtures:(predictions?.matches || []).filter(r => {
          const field={home_ou05:'homeO05',away_ou05:'awayO05',home_ou45:'homeU45',away_ou45:'awayU45'}[kind];
          return r?.[field] != null && Number.isFinite(Number(r[field]));
        }).length,
        detail:payload?.error || payload?.teamGoalDiagnostics?.errors?.[0] || null,
      }]));

    const candidates = buildCandidates({
      predictions,
      footballMarkets: { '1x2': f1x2, gg: fgg, dc: fdc, dnb: fdnb, ou05: fou05, home_ou05: fhomeou05, away_ou05: fawayou05, home_ou45: fhomeou45, away_ou45: fawayou45, ou15: fou15, ou45: fou45, ou25: fou25, cs: fcs, ah: fah, corners: fcorners, first_half_team_corners: f1hteamcorners, oneup: foneup },
      basketballWinner,
      basketballTotals,
      basketballHandicap,
      hockeyWinner,
      hockeyTotals,
      hockeyHandicap,
      handballWinner,
      handballTotals,
      handballHandicap,
      volleyballWinner,
      volleyballTotals,
      volleyballSets,
      volleyballHandicap,
      tennisWinner,
      tennisTotals,
      tennisHandicap,
      minProbability,
      minEdge,ignoreEdge,
      leagues,
      sportScope: 'all',
      betTypes: effectiveBetTypes,
      lateGame:isLateGameMode(liveModeNorm),
    }).filter(c => {
      const sportName = String(c?.sport || '').toLowerCase();
      if (sportName.includes('football') || sportName.includes('soccer')) return selectedSet.has('football');
      if (sportName.includes('basket')) return selectedSet.has('basketball');
      if (sportName.includes('hockey')) return selectedSet.has('hockey');
      if (sportName.includes('handball')) return selectedSet.has('handball');
      if (sportName.includes('volleyball')) return selectedSet.has('volleyball');
      if (sportName.includes('tennis')) return selectedSet.has('tennis');
      return false;
    });
    if(wantsPrematch&&wantsBasketball&&wantsAny(require('./lib/basketballPeriodMarkets').IDS)){try{const {candidates:extra}=await require('./lib/basketballPeriodMarkets').collect({hours:marketHours||168,leagues,minProbability,minEdge,betTypes:effectiveBetTypes,winnerGapOnly,winnerGapMaxOne,winnerGapAboveEight});const keys=new Set(candidates.map(sportySelectionKey));for(const c of extra)if(!keys.has(sportySelectionKey(c))){candidates.push(c);keys.add(sportySelectionKey(c));}}catch(e){sourceErrors['basketball period totals']=e.message;}}
    if(wantsPrematch&&wantsFootball&&wantsAny(require('./lib/shotsOnTargetMarkets').IDS)){
      try{const shots=await require('./lib/shotsOnTargetMarkets').collectShotsOnTargetCandidates({hours:marketHours||168,leagues,signal:sportyRequest()?.signal,minProbability,minEdge,betTypes:effectiveBetTypes,winnerGapOnly,winnerGapMaxOne,winnerGapAboveEight});const known=new Set(candidates.map(sportySelectionKey));for(const c of shots)if(!known.has(sportySelectionKey(c))){candidates.push(c);known.add(sportySelectionKey(c));}}catch(e){sourceErrors['shots on target']=String(e.message).slice(0,160);}
    }
    if((halfScan||includeAllMarkets===true||includeAllMarkets==null&&betTypes==null||[...require('./lib/footballExtraMarkets').IDS,...require('./lib/doubleChanceUnderMarkets').IDS,...require('./lib/streakGoalModel').IDS,...require('./lib/goalKickMarkets').IDS,...require('./lib/highestUnderMarkets').IDS].some(id=>betTypes?.includes(id)))&&(halfScan||!['false','0','off'].includes(String(process.env.SPORTYBET_EXPANDED_MARKETS_ENABLED||'true').toLowerCase()))&&wantsPrematch){
      try{
        const fixtures=[f1x2,fgg,fdc,fdnb,fou05,fhomeou05,fawayou05,fhomeou45,fawayou45,fou15,fou45,fou25,fcs,fah,fcorners,basketballWinner,basketballTotals,basketballHandicap,hockeyWinner,hockeyTotals,hockeyHandicap,handballWinner,handballTotals,handballHandicap,volleyballWinner,volleyballTotals,volleyballSets,volleyballHandicap,tennisWinner,tennisTotals,tennisHandicap].flatMap(p=>p?.rows||[]);
        const discovery=halfScan?await Promise.allSettled(selectedSports.map(sport=>require('./lib/sportybet').listPrematchFixtures(sport))):[];
        const missingSports=selectedSports.filter((_,i)=>discovery[i]?.status==='rejected'||discovery[i]?.value?.coverage?.reason);
        const model=require('./lib/offeredMarketModel').modelOfferedMarkets;
        const allow=c=>require('./lib/streakGoalModel').expandedSelectionAllowed(c,betTypes,includeAllMarkets===true||includeAllMarkets==null&&betTypes==null);
        const streamed={discoveredMarketInstances:0,existingModel:0,marketEstimates:0,unmodeled:0};
        const scorerDiagnostics={marketInstances:0,recognized:0,binary:0,negative:0,modeled:0,samples:[]};
        const streamDetails=halfScan||boundedBuilderScan;
        const knownByEvent=new Map();
        if(streamDetails)for(const c of candidates){const id=String(c.eventId);if(!knownByEvent.has(id))knownByEvent.set(id,[]);knownByEvent.get(id).push(c);}
        const onFixtureRows=streamDetails?(rows,fixture)=>{
          if(gapFilterOn){const gap=require('./lib/winnerOddsGap');const eligible=gap.configuredWinnerOddsGap(rows,{winnerGapOnly,winnerGapMaxOne,winnerGapAboveEight});rows=rows.filter(r=>eligible.has(gap.key(r)));}
          if(!rows.length)return;
          const modeled=model(rows,{known:knownByEvent.get(String(fixture.eventId))||[],predictions,minProbability,minEdge,includeMarketDetails:false});
          const player=require('./lib/footballExtraMarkets').playerDiagnostics(rows,modeled.candidates);
          for(const k of ['marketInstances','recognized','binary','negative','modeled'])scorerDiagnostics[k]+=player[k];
          scorerDiagnostics.samples.push(...player.samples.slice(0,Math.max(0,3-scorerDiagnostics.samples.length)));
          for(const k of Object.keys(streamed))streamed[k]+=modeled.coverage[k];
          const eligible=modeled.candidates.filter(allow);
          if(boundedBuilderScan){
            const strongest=eligible.slice().sort((a,b)=>Number(b.probability)-Number(a.probability)).slice(0,60);
            const highest=eligible.sort((a,b)=>Number(b.odds)-Number(a.odds)).slice(0,60);
            candidates.push(...new Set([...strongest,...highest]));
          }else candidates.push(...eligible);
        }:null;
        const scan=await require('./lib/expandedMarketScan').scanExpandedMarkets([...fixtures,...discovery.flatMap(r=>r.status==='fulfilled'?r.value.fixtures:[]),...(requestedFixtures||[])],{sports:selectedSports,leagues,...expandedPolicy,...(boundedBuilderScan?{maxEventsOverride:48,concurrencyOverride:2,budgetMs:15000,checkMemory:betBuilderMemoryLow}:{}),halfScan,todayOnly,onFixtureRows,allowUnknownKickoff:Array.isArray(requestedFixtures)});
        if(missingSports.length){
          scan.coverage={...scan.coverage,complete:false,partial:true,stopReason:'discovery_errors',missingSports};
          sourceErrors['fixture discovery']='Incomplete fixture listing for '+missingSports.map(sport=>{const c=discovery[selectedSports.indexOf(sport)]?.value?.coverage;return c?.failedPage?sport+' (listing stopped at page '+c.failedPage+')':sport;}).join(', ');
        }
        let coverage=streamed;
        if(!streamDetails){
          const freshGap=gapFilterOn?require('./lib/winnerOddsGap').configuredWinnerOddsGap(scan.rows,{winnerGapOnly,winnerGapMaxOne,winnerGapAboveEight}):null;
          const expandedRows=gapFilterOn?scan.rows.filter(r=>freshGap.has(require('./lib/winnerOddsGap').key(r))):scan.rows;
          const expanded=model(expandedRows,{known:candidates,predictions,minProbability,minEdge});
          candidates.push(...expanded.candidates.filter(allow));coverage=expanded.coverage;
        }
        candidates.marketCoverage={...coverage,collectionErrors:scan.errors,scan:scan.coverage,playerScorer:streamDetails?scorerDiagnostics:require('./lib/footballExtraMarkets').playerDiagnostics(scan.rows,candidates)};
        if(!scan.coverage.detailReads&&Object.keys(scan.errors).length)sourceErrors['expanded markets']='Extra market detail requests were unavailable or timed out; regular candidates retained';
      }catch(error){sourceErrors['expanded markets']=String(error.message).slice(0,160);}
    }
    if(wantsLive) {
      for(const c of candidates){
        const format=sportyRequest()?.liveFormats?.get(String(c.eventId));
        if(c.live&&format)c.liveState={...c.liveState,bestOf:format};
      }
      const liveBefore=candidates.filter(c=>c.live);
      const eligible=candidates.filter(c=>(liveModeNorm!=='late_game_winners'||require('./lib/liveModel').MATCH_WINNERS.has(c.betType))&&(!c.live||liveSelectionEligible(c,{quickCash:liveModeNorm==='quick_cash',lateGame:isLateGameMode(liveModeNorm)})));
      liveDiagnostics.selectionRules={minimumProgress:isLateGameMode(liveModeNorm)?'late_game':'halfway',currentlyWinningRequired:true,
        liveBefore:liveBefore.length,halfwayRejected:liveBefore.filter(c=>!halfwayPlayed(c)).length,
        notWinningRejected:liveBefore.filter(c=>halfwayPlayed(c)&&!selectionWinningNow(c)).length,
        eligibleLive:eligible.filter(c=>c.live).length};
      candidates.splice(0,candidates.length,...eligible.map(c=>c.live&&isLateGameMode(liveModeNorm)?{...c,lateGame:true}:c.live&&liveModeNorm==='quick_cash'?{...c,quickCash:true}:c));
    }
    const disabledMarket=require('./lib/footballExtraMarkets').removedSelection;
    for(let i=candidates.length-1;i>=0;i--)if(disabledMarket(candidates[i]))candidates.splice(i,1);
    // Preserve source diagnostics through the shared Website/Telegram pipeline.
    // No API credentials or raw bookmaker payloads are returned to the browser.
    candidates.teamGoalAvailability = teamGoalAvailability;
    candidates.liveDiagnostics = liveDiagnostics;
    candidates.dataSource='SportyBet direct';
    candidates.dataFetchedAt=new Date().toISOString();
    candidates.sourceErrors=sourceErrors;candidates.winnerGapOnly=winnerGapOnly;candidates.winnerGapMaxOne=winnerGapMaxOne;candidates.winnerGapAboveEight=winnerGapAboveEight;candidates.winnerGapEligibleFixtures=gapEligible?.size??null;
    return candidates;
  });
}



function fixtureDateKeyInTimeZone(value, timeZone = 'Africa/Lagos') {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d);
  const get = type => parts.find(x => x.type === type)?.value || '';
  const y=get('year'), m=get('month'), day=get('day');
  return y && m && day ? `${y}-${m}-${day}` : null;
}

function isCandidateToday(candidate, { now = new Date(), timeZone = 'Africa/Lagos' } = {}) {
  const kickoffKey = fixtureDateKeyInTimeZone(candidate?.kickoffUtc, timeZone);
  const todayKey = fixtureDateKeyInTimeZone(now, timeZone);
  return !!kickoffKey && kickoffKey === todayKey;
}

async function prepareAutoCandidatePool({
  sportScope='all',
  minProbability=0,
  minEdge=0,
  leagues=null,
  betTypes=null,
  maxMatchOdds=null,
  minMatchOdds=null,
  marketHours=null,
  marketMaxPages=null,
  boundedBuilderScan=false,
  todayOnly=false,
  halfScan=false,
  liveMode='prematch',
  includeAllMarkets=null,
  winnerGapOnly=false,
  winnerGapMaxOne=false,
  winnerGapAboveEight=false,
} = {}) {
  // Single source of truth for Website + Telegram AI candidate eligibility.
  // Keeping the complete filtering path here prevents one surface from finding
  // selections while another reports zero for the same settings.
  const selectedSports = normalizeSportScopes(sportScope);
  const sport = selectedSports.length === 6 ? 'all' : (selectedSports.length === 1 ? selectedSports[0] : 'multi');
  const liveModeNorm = normalizeLiveMode(liveMode);
  const probabilityFloor = Math.min(95, Math.max(0, Number(minProbability) || 0));
  const edgeFloor = Math.min(50, Math.max(-25, Number(minEdge) || 0));

  const sourceCandidates = await loadAutoCandidates({
    sportScope: selectedSports,
    sports: selectedSports,
    minProbability: boundedBuilderScan?probabilityFloor:0,
    minEdge: edgeFloor,
    leagues,
    betTypes,
    marketHours,
    marketMaxPages,
    liveMode: liveModeNorm,
    includeAllMarkets,boundedBuilderScan,halfScan,todayOnly,
    winnerGapOnly,winnerGapMaxOne,winnerGapAboveEight,
  });

  let retained=sourceCandidates.filter(c=>!require('./lib/footballExtraMarkets').removedSelection(c));
  const uncheckedPlayers=retained.filter(c=>c.betType==='player_not_to_score'&&!c.lineupVerified);
  if(uncheckedPlayers.length){const players=require('./lib/playerNotScore'),lineups={};const verified=await players.enrich(uncheckedPlayers,{loadLineup:await players.lineupLoader({redis:await getRedis(),signal:sportyRequest()?.signal}),minProbability:probabilityFloor,minEdge:edgeFloor,diagnostics:lineups});retained=[...retained.filter(c=>c.betType!=='player_not_to_score'||c.lineupVerified),...verified];sourceCandidates.marketCoverage={...sourceCandidates.marketCoverage,playerScorer:{...sourceCandidates.marketCoverage?.playerScorer,lineups}};}
  for(const key of Object.keys(sourceCandidates))if(!/^\d+$/.test(key))retained[key]=sourceCandidates[key];
  const historyChecked=await require('./lib/sportyH2h').checkCandidates(retained,{signal:sportyRequest()?.signal});
  const rawCandidates=historyChecked.filter(c=>c.h2hCheck?.allowed!==false&&Number(c.probability)>=probabilityFloor);
  for(const key of Object.keys(historyChecked))if(!/^\d+$/.test(key))rawCandidates[key]=historyChecked[key];
  const leagueFiltered=leagues===null?rawCandidates:rawCandidates.filter(c=>!/^(football|soccer|basketball)$/i.test(String(c.sport||''))||leagues.includes(String(c.tournament||c.league||'')));
  const todayFiltered = todayOnly
    ? leagueFiltered.filter(c => isCandidateToday(c, { timeZone: 'Africa/Lagos' }))
    : leagueFiltered;
  const redFlagSafe = todayFiltered.filter(passesRedFlagFilter);
  const maxOdd = Number(maxMatchOdds);
  const minOdd = Number(minMatchOdds);
  const maxOddsSafe = Number.isFinite(maxOdd) && maxOdd > 1
    ? redFlagSafe.filter(c => Number.isFinite(Number(c.odds)) && Number(c.odds) <= maxOdd)
    : redFlagSafe;
  const oddsSafe = Number.isFinite(minOdd) && minOdd > 1 ? maxOddsSafe.filter(c => Number(c.odds) >= minOdd) : maxOddsSafe;

  return {
    sport,
    sports: selectedSports,
    liveMode: liveModeNorm,
    candidates: oddsSafe.filter(c=>c.betType!=='player_not_to_score'||!oddsSafe.some(other=>other.betType==='player_not_to_score'&&String(other.eventId)===String(c.eventId)&&other.playerPositionRank<c.playerPositionRank)),
    diagnostics: {
      sports: selectedSports,
      liveMode: liveModeNorm,
      liveCandidates: oddsSafe.filter(c => c.live === true).length,
      h2hCoverage:historyChecked.h2hCoverage||null,rawCandidates: rawCandidates.length,winnerGapOnly,winnerGapMaxOne,winnerGapAboveEight,winnerGapEligibleFixtures:rawCandidates.winnerGapEligibleFixtures??null,
      afterTodayFilter: todayFiltered.length,
      todayOnly: !!todayOnly,
      redFlagRejected: todayFiltered.length - redFlagSafe.length,
      afterRedFlag: redFlagSafe.length,
      afterMaxOdds: oddsSafe.length,
      minProbability: 0,
      minEdge: edgeFloor,
      maxMatchOdds: Number.isFinite(maxOdd) && maxOdd > 1 ? maxOdd : null,
      betTypes: Array.isArray(betTypes) ? betTypes.map(String) : null,
      teamGoalAvailability: rawCandidates.teamGoalAvailability || {},
      liveDiagnostics: rawCandidates.liveDiagnostics || null,
      dataSource:rawCandidates.dataSource,
      dataFetchedAt:rawCandidates.dataFetchedAt,
      sourceErrors:rawCandidates.sourceErrors||{},
      marketCoverage:rawCandidates.marketCoverage||null,
    },
  };
}


function analyzerNormText(v) {
  return String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function analyzerNormTeam(v) {
  return analyzerNormText(v).replace(/\b(fc|cf|afc|sc|ssc|club|football|futbol|calcio)\b/g, ' ').replace(/\s+/g, ' ').trim();
}

function analyzerTeamMatch(a, b) {
  const x = analyzerNormTeam(a), y = analyzerNormTeam(b);
  if (!x || !y) return false;
  return x === y || (Math.min(x.length, y.length) >= 6 && (x.includes(y) || y.includes(x)));
}


function extractBookingOutcomes(booking) { return require('./lib/bookingDecoder').decodeBookingSelections(booking); }

function analyzerBookingText(value) {
  if(value&&typeof value==='object')return String(value.desc??value.description??value.name??value.label??'');
  return String(value??'');
}
function normalizeBookingLeg(row) {
  const home = row.homeTeamName ?? row.home_team ?? row.homeTeam ?? row.home ?? '';
  const away = row.awayTeamName ?? row.away_team ?? row.awayTeam ?? row.away ?? '';
  return {
    sport: analyzerBookingText(row.sport ?? row.sport_name ?? ''),
    eventId: String(row.eventId ?? row.event_id ?? row.matchId ?? row.match_id ?? ''),
    kickoffUtc:row.kickoffUtc||(Number.isFinite(Number(row.estimateStartTime))&&Number(row.estimateStartTime)>0?new Date(Number(row.estimateStartTime)).toISOString():null),
    home: String(home),
    away: String(away),
    tournament: String(row.tournament ?? row.tournament_name ?? row.league ?? ''),
    marketId: String(row.marketId ?? row.market_id ?? row.market?.id ?? ''),
    marketDesc: analyzerBookingText(row.marketDesc ?? row.market_name ?? row.market ?? row.bet_market ?? ''),
    outcomeId: String(row.outcomeId ?? row.outcome_id ?? row.outcome?.id ?? ''),
    outcomeDesc: analyzerBookingText(row.selectedOutcome ?? row.selected_outcome ?? row.outcomeDesc ?? row.outcome_name ?? row.outcome ?? row.pick ?? ''),
    odds: Number(row.odds ?? row.price ?? row.selection_odds) || null,
    specifier: row.specifier ?? row.specifiers ?? row.market_specifier ?? row.market?.specifier ?? row.market?.specifiers ?? null,
  };
}

function analyzerSpecifier(v) {
  if(v&&typeof v==='object')return Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>`${k}=${x}`).join('|');
  return String(v??'').trim().toLowerCase().split('|').map(x=>x.trim()).filter(Boolean).sort().join('|');
}
function analyzerCandidateScore(leg,c) {
  const exactEvent=leg.eventId&&String(leg.eventId)===String(c.eventId);
  if(leg.eventId&&!exactEvent)return -1;
  if(!leg.eventId&&!(analyzerTeamMatch(leg.home,c.home)&&analyzerTeamMatch(leg.away,c.away)))return -1;
  const lm=analyzerNormText(leg.marketDesc),cm=analyzerNormText(c.marketDesc),lo=analyzerNormText(leg.outcomeDesc),co=analyzerNormText(c.outcomeDesc);
  if(leg.marketId){if(String(leg.marketId)!==String(c.marketId))return -1;}
  else if(!lm||lm!==cm)return -1;
  if(leg.outcomeId){if(String(leg.outcomeId)!==String(c.outcomeId))return -1;}
  else if(!lo||/^(selection|pick|outcome)$/.test(lo)||lo!==co)return -1;
  const ls=analyzerSpecifier(leg.specifier),cs=analyzerSpecifier(c.specifier);
  if(ls&&ls!==cs)return -1;
  // Without a line/specifier, only an explicit identical description that
  // includes a line can establish the selection. Generic IDs span many lines.
  if(!ls&&cs&&!(lm===cm&&lo===co&&/\d/.test(String(leg.outcomeDesc||''))))return -1;
  // Preserve handicap direction: the generic text normalizer removes signs.
  const signs=x=>String(x||'').match(/[+-]\s*\d+(?:\.\d+)?/g)?.map(x=>x.replace(/\s/g,'')).join('|')||'';
  if(signs(leg.outcomeDesc)&&signs(leg.outcomeDesc)!==signs(c.outcomeDesc))return -1;
  return 60+(exactEvent?20:0)+(leg.marketId?10:0)+(leg.outcomeId?10:0)+(ls?10:0);
}
function analyzerExactCandidate(leg,candidates) {
  const matches=candidates.filter(c=>analyzerCandidateScore(leg,c)>=60);
  const unique=new Map(matches.map(c=>[JSON.stringify([String(c.eventId),String(c.marketId),String(c.outcomeId),analyzerSpecifier(c.specifier)]),c]));
  return unique.size===1?[...unique.values()][0]:null;
}

function isGenericAnalyzerSelection(v) {
  const n = analyzerNormText(v);
  return !n || n === 'selection' || n === 'pick' || n === 'outcome';
}

function isAnalyzerOverUnderMarket(v) {
  const n = analyzerNormText(v);
  return n.includes('over under') || n === 'ou' || n.includes('total goals');
}

// Some get_booking payloads identify the event/market correctly but return only
// the generic word "Selection" for the chosen O/U outcome. Resolve those rows
// against SportyBet's actual Over 1.5 market before the probability-model match.
function resolveGenericOver15Leg(leg,over15Rows) {
  // Never infer one selection from other legs or a similar offered price.
  return {...leg,analyzerResolved:false};
}

function bookingMetaNumber(booking, keys) {
  for (const k of keys) {
    const n = Number(booking?.[k]);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function analyzerBetTypesFromBooking(rows, sportScope) {
  const set = new Set();
  let uncertain = false;
  for (const leg of rows || []) {
    const text = analyzerNormText(`${leg.marketDesc || ''} ${leg.outcomeDesc || ''} ${leg.specifier || ''}`);
    if (sportScope === 'basketball') {
      if (/handicap|spread|hcp/.test(text)) { set.add('basketball_handicap_home'); set.add('basketball_handicap_away'); }
      else if (/over/.test(text)) set.add('basketball_over');
      else if (/under/.test(text)) set.add('basketball_under');
      else if (/winner|moneyline|money line|match winner|home|away/.test(text)) set.add('basketball_winner');
      else uncertain = true;
      continue;
    }
    if (sportScope === 'hockey') {
      if (/handicap|puck ?line|hcp/.test(text)) { set.add('hockey_handicap_home'); set.add('hockey_handicap_away'); }
      else if (/over/.test(text)) set.add('hockey_over');
      else if (/under/.test(text)) set.add('hockey_under');
      else if (/winner|moneyline|money line|match winner|home|away/.test(text)) set.add('hockey_winner');
      else uncertain = true;
      continue;
    }
    if (sportScope === 'football') {
      const combo=require('./lib/doubleChanceUnderMarkets').describe({...leg,sport:'Football'});
      if(combo){set.add(combo.betType);continue;}
      if (/corner/.test(text)) {
        if (/1st half|first half|1h/.test(text)) {
          set.add('corners_over'); set.add('corners_under');
        } else { set.add('corners_over'); set.add('corners_under'); }
      } else if (/over 0 5/.test(text)) {
        if (/\bhome\b/.test(analyzerNormText(leg.marketDesc))) set.add('home_over05');
        else if (/\baway\b/.test(analyzerNormText(leg.marketDesc))) set.add('away_over05');
        else set.add('over05');
      }
      else if (/over 1 5/.test(text)) set.add('over15');
      else if (/over 2 5/.test(text)) set.add('over25');
      else if (/under 2 5/.test(text)) set.add('under25');
      else if (/correct score/.test(text)) set.add('correct_score');
      else if (/under 4 5/.test(text)) {
        const market=analyzerNormText(leg.marketDesc);
        if (/\bhome\b/.test(market)) set.add('home_under45');
        else if (/\baway\b/.test(market)) set.add('away_under45');
        else set.add('under45');
      }
      else if (/both teams to score|btts| gg /.test(` ${text} `)) { set.add('gg_yes'); set.add('ng_no'); }
      else if (/double chance|1x|x2/.test(text)) { set.add('dc_1x'); set.add('dc_x2'); }
      else if (/draw no bet|dnb/.test(text)) set.add('dnb');
      else if (/asian handicap|handicap/.test(text)) { set.add('ah_0'); set.add('ah_plus025'); set.add('ah_minus025'); }
      else if (/1x2|match result|home win|away win|draw/.test(text)) { set.add('home_win'); set.add('draw'); set.add('away_win'); }
      else if (isAnalyzerOverUnderMarket(leg.marketDesc) && isGenericAnalyzerSelection(leg.outcomeDesc)) {
        set.add('over15'); // known SportyBet get_booking repair path
      } else uncertain = true;
    } else {
      uncertain = true;
    }
  }
  // If any leg is ambiguous, use the full sport set for correctness rather than guessing.
  if (uncertain || !set.size) return null;
  return [...set];
}

app.post('/api/sportybet/replace-unsupported', express.json(), async (req, res) => {
  try {
    const minProbability = Math.min(95, Math.max(0, Number(req.body?.minProbability ?? 55) || 0));
    const horizonDays = [7, 14, 21].includes(Number(req.body?.horizonDays)) ? Number(req.body.horizonDays) : 14;
    const analyzerHours = horizonDays * 24;
    const analyzedInput = Array.isArray(req.body?.analyzed) ? req.body.analyzed.slice(0, 50) : [];
    if (!analyzedInput.length) return res.status(400).json({ error: 'Run the booking-code analysis first' });

    const decodedSports = analyzedInput.map(x => analyzerNormText(x.sport)).filter(Boolean);
    let sportScope = 'all';
    if (decodedSports.length && decodedSports.every(x => x.includes('football') || x.includes('soccer'))) sportScope = 'football';
    else if (decodedSports.length && decodedSports.every(x => x.includes('basket'))) sportScope = 'basketball';
    else if (decodedSports.length && decodedSports.every(x => x.includes('hockey') || x.includes('ice hockey'))) sportScope = 'hockey';

    // Replace only with currently offered selections on the same fixture.
    const candidates = await loadAutoCandidates({
      sportScope,
      minProbability: 0,
      minEdge: -25,
      leagues: null,
      betTypes: null,
      marketHours: analyzerHours,
      marketMaxPages: 2,
      requestedFixtures:analyzedInput,includeAllMarkets:true,
    });

    let replacedCount = 0;
    const analyzed = analyzedInput.map((leg, index) => {
      if (leg?.supported) return { ...leg, index };
      const replacement = telegramAnalyzerReplacementFor(leg, candidates, minProbability);
      if (!replacement) return { ...leg, index, replaced: false };
      replacedCount++;
      return {
        ...leg,
        index,
        supported: true,
        qualified: true,
        replaced: true,
        originalMarketDesc: leg.marketDesc || '',
        originalOutcomeDesc: leg.outcomeDesc || '',
        originalOdds: Number(leg.odds) || null,
        eventId: String(replacement.eventId || leg.eventId || ''),
        marketId: String(replacement.marketId || ''),
        outcomeId: String(replacement.outcomeId || ''),
        specifier: replacement.specifier || null,
        sport: replacement.sport || leg.sport || '',
        home: replacement.home || leg.home || '',
        away: replacement.away || leg.away || '',
        tournament: replacement.tournament || leg.tournament || '',
        marketDesc: replacement.marketDesc || '',
        outcomeDesc: replacement.outcomeDesc || '',
        odds: Number(replacement.odds) || null,
        probability: Number(replacement.probability) || 0,
        probabilitySource: replacement.probabilitySource || '',
        impliedProbability: Number(replacement.impliedProbability) || null,
        edge: Number(replacement.edge) || 0,
        expectedValuePct: Number(replacement.expectedValuePct) || 0,
        qualityScore: Number(replacement.qualityScore) || null,
        fairOdds: Number(replacement.fairOdds) || null,
        fullWinProbability: Number(replacement.fullWinProbability) || null,
        nonLossProbability: Number(replacement.nonLossProbability) || null,
        settlementNote: replacement.settlementNote || '',
        reason: `Replaced with a current SportyBet selection on the same fixture; meets ${minProbability}% minimum`,
        replacementReason: 'Same-fixture current SportyBet replacement',
      };
    });

    const qualifiedSelections = analyzed.filter(x => x.supported && x.qualified);
    const filteredOdds = qualifiedSelections.reduce((p, x) => p * (Number(x.odds) || 1), 1);
    return res.json({
      ...req.body,
      minProbability,
      horizonDays,
      analyzed,
      supportedCount: analyzed.filter(x => x.supported).length,
      qualifiedCount: qualifiedSelections.length,
      qualifiedSelections,
      filteredCombinedOdds: Math.round(filteredOdds * 100) / 100,
      replacedCount,
      unsupportedCount: analyzed.filter(x => !x.supported).length,
      replacementCacheOnly: false,
      dataSource:candidates.dataSource,
      dataFetchedAt:candidates.dataFetchedAt,
      replacementNote: replacedCount
        ? `${replacedCount} unsupported selection${replacedCount === 1 ? '' : 's'} replaced with current SportyBet markets on the same fixture.`
        : 'No current same-fixture replacement met your probability/red-flag rules.',
    });
  } catch (err) {
    console.error('Website analyzer replacement error:', err.code || '', err.message);
    return res.status(500).json({ error: 'Could not replace unsupported selections', detail: err.message });
  }
});

const analysisJobs=require('./lib/analysisJobs').createAnalysisJobs({getRedis,runInScope:(fn,options)=>withPublicSportyRequest(fn,options)});
app.get('/api/sportybet/analysis-jobs/:id',analysisJobs.status);
app.post('/api/sportybet/analyze-code', express.json(), analysisJobs.wrap(async (req, res) => {
  try {
    const bookingCode = String(req.body?.bookingCode || '').trim().toUpperCase();
    const minProbability = Math.min(95, Math.max(0, Number(req.body?.minProbability ?? 55) || 0));
    const horizonDays = [7, 14, 21].includes(Number(req.body?.horizonDays)) ? Number(req.body.horizonDays) : Math.max(7, Math.min(21, parseInt(process.env.ANALYZER_DAYS || '14', 10)));
    const analyzerHours = horizonDays * 24;
    const analyzerMaxPages = Math.max(1, Math.min(4, parseInt(process.env.ANALYZER_MAX_PAGES || '2', 10)));
    if (!bookingCode) return res.status(400).json({ error: 'Enter a SportyBet booking code' });

    const startedAt = Date.now();
    console.log(`[Analyzer] start code=${bookingCode} horizon=${horizonDays}d`);
    const booking = await getBooking(bookingCode);
    console.log(`[Analyzer] booking loaded in ${Date.now()-startedAt}ms`);
    const decodedRows = extractBookingOutcomes(booking).map(normalizeBookingLeg).filter(x => x.home || x.away || x.eventId);
    if (!decodedRows.length) return res.status(404).json({ error: 'The booking code was found, but no selections could be read from it' });

    // Determine sport BEFORE loading extra markets. The old path always loaded football
    // Over 1.5 even for Basketball/Hockey codes, adding unnecessary latency/failure risk.
    const decodedSports = decodedRows.map(x => analyzerNormText(x.sport)).filter(Boolean);
    let analyzerSportScope = 'all';
    if (decodedSports.length && decodedSports.every(x => x.includes('football') || x.includes('soccer'))) analyzerSportScope = 'football';
    else if (decodedSports.length && decodedSports.every(x => x.includes('basket'))) analyzerSportScope = 'basketball';
    else if (decodedSports.length && decodedSports.every(x => x.includes('hockey') || x.includes('ice hockey'))) analyzerSportScope = 'hockey';

    const sourceRows=decodedRows.map(leg=>({...leg,analyzerResolved:false}));

    // Build the complete supported candidate universe with filtering disabled. The Analyzer
    // then applies the user's chosen probability threshold to the exact imported selections.
    // Do not fan out to every sport when the imported booking clearly identifies one sport.
    // On Render, loading football + basketball + hockey across a 14/21-day analyzer horizon
    // can create many simultaneous upstream requests and the proxy may close the connection,
    // which the browser reports only as "NetworkError when attempting to fetch resource".
    const analyzerBetTypes = analyzerBetTypesFromBooking(sourceRows, analyzerSportScope);
    console.log(`[Analyzer] scope=${analyzerSportScope} legs=${sourceRows.length} betTypes=${analyzerBetTypes ? analyzerBetTypes.join(',') : 'all-supported'}`);

    const candidateStartedAt = Date.now();
    const candidates=await require('./lib/analyzerCandidates').loadAnalyzerCandidates(sourceRows,{hours:analyzerHours,signal:sportyRequest()?.signal});;
    console.log(`[Analyzer] current SportyBet candidates=${candidates.length} loaded in ${Date.now()-candidateStartedAt}ms total=${Date.now()-startedAt}ms`);
    const analyzed = sourceRows.map((leg, index) => {
      const best=analyzerExactCandidate(leg,candidates);
      const supported=!!best;
      if (!supported) {
        const reason=require('./lib/analyzerCandidates').unscoredReason(leg,candidates,analyzerHours);
        return { index, ...leg, supported: false, qualified: false, reason };
      }
      const probability = Number(best.probability) || 0;
      const qualified = probability >= minProbability;
      return {
        index,
        ...leg,
        // Use current SportyBet identifiers/odds from the matched market candidate for re-booking.
        eventId: String(best.eventId), marketId: String(best.marketId), outcomeId: String(best.outcomeId), specifier: best.specifier || null,
        sport: best.sport || leg.sport, home: best.home || leg.home, away: best.away || leg.away, tournament: best.tournament || leg.tournament,
        marketDesc: leg.marketDesc || best.marketDesc, outcomeDesc: leg.outcomeDesc || best.outcomeDesc, odds: leg.odds || Number(best.odds), currentOdds:Number(best.odds),
        supported: true, qualified,
        probability,
        probabilitySource: best.probabilitySource || '',modelBasis:best.modelBasis||null,accuracyStatus:best.accuracyStatus||null,pushProbability:best.pushProbability??null,fairEquivalentProbability:best.fairEquivalentProbability??null,
        impliedProbability: Number(best.impliedProbability) || null,
        edge: Number(best.edge) || 0,
        expectedValuePct: Number(best.expectedValuePct) || 0,
        qualityScore: Number(best.qualityScore) || null,
        fairOdds: Number(best.fairOdds) || null,
        settlementNote: best.settlementNote || '',
        fullWinProbability: Number(best.fullWinProbability) || null,
        nonLossProbability: Number(best.nonLossProbability) || null,
        reason: qualified ? `Meets ${minProbability}% minimum` : `Below ${minProbability}% minimum`,
      };
    });

    const qualifiedSelections = analyzed.filter(x => x.supported && x.qualified);
    const originalOdds = bookingMetaNumber(booking, ['total_odds','totalOdds','combined_odds','combinedOdds']) || sourceRows.reduce((p,x)=>p*(Number(x.odds)||1),1);
    const filteredOdds = qualifiedSelections.reduce((p,x)=>p*(Number(x.odds)||1),1);
    res.json({
      bookingCode,
      minProbability,
      horizonDays,
      analyzerHours,
      originalSelectionCount: sourceRows.length,
      supportedCount: analyzed.filter(x=>x.supported).length,
      qualifiedCount: qualifiedSelections.length,
      originalCombinedOdds: Math.round(originalOdds*100)/100,
      filteredCombinedOdds: Math.round(filteredOdds*100)/100,
      analyzed,
      qualifiedSelections,
      dataSource:candidates.dataSource,
      dataFetchedAt:candidates.dataFetchedAt,
      generatedAt: new Date().toISOString(),
      note: `Analyzer searched up to ${horizonDays} days ahead. Only markets supported by the current Matchday probability engine are scored. Unsupported selections are never assigned a guessed probability.`,
    });
  } catch (err) {
    console.error('SportyBet analyzer error:', err.code || '', err.message);
    const status = err.code === 'INVALID_BOOKING_CODE' ? 400
      : err.code === 'SPORTYBET_NOT_CONFIGURED' ? 503
      : (err.code === 'SPORTYBET_TIMEOUT' || err.name === 'AbortError') ? 504
      : 502;
    const publicReason = err.code === 'SPORTYBET_TIMEOUT'
      ? 'SportyBet timed out while loading the booking or its markets'
      : err.status
        ? `SportyBet returned HTTP ${err.status}`
        : 'The analyzer could not finish loading the required SportyBet markets';
    res.status(status).json({
      error: err.code === 'SPORTYBET_NOT_CONFIGURED' ? 'SportyBet integration is not configured yet' : 'Could not analyze this booking code',
      reason: publicReason,
      code: err.code || 'ANALYZER_UPSTREAM_FAILURE',
      detail: process.env.NODE_ENV === 'production' ? undefined : err.message,
    });
  }
}));


async function autoCornerDiagnostics(betTypes,liveMode='prematch') {
  const wantsCorners=Array.isArray(betTypes) && betTypes.some(x=>String(x).includes('corner'));
  if(!wantsCorners) return null;
  try{
    const live=['live','quick_cash','late_game','late_game_winners'].includes(liveMode);
    const c=await (live?getLiveSportMarket('football','corners'):loadSportyBetMarket('corners'));
    const pred=live?{matches:[]}:await currentFootballPredictions([c]);
    const playable=buildCandidates({predictions:live?{matches:[]}:pred,footballMarkets:{corners:c},sportScope:'football',betTypes:['corners_over','corners_under','corners_under115','corners_under125'],minProbability:0,minEdge:0});
    const matches=Array.isArray(pred?.matches)?pred.matches:[];
    return {
      predictionMatches:matches.length,
      matchesWithCornerModel:matches.filter(x=>Number(x?.corners?.totalLambda||0)>0).length,
      sportyCornerRows:Array.isArray(c?.rows)?c.rows.length:0,
      playableCornerSelections:playable.length,
      historicalCornerModelRequired:false,
      mode:live?'live':'prematch',
      source:'SportyBet direct',
    };
  }catch(e){
    return {diagnosticError:String(e.message||e).slice(0,300)};
  }
}

function betBuilderMemoryLow(){
 const state=require('./lib/runtimeMemory').snapshot();
 return (state.availableMiB!=null&&state.availableMiB<96)||state.heapUsedMiB>=state.heapLimitMiB*.75;
}
let betBuilderRunning=false;
async function prepareBetBuilderPreview(settings={}){
 if(betBuilderRunning||betBuilderMemoryLow())throw Object.assign(Error('Bet Builder is busy. Try again shortly.'),{code:'BET_BUILDER_BUSY'});
 betBuilderRunning=true;
 try{return await runBetBuilderPreview(settings);}finally{betBuilderRunning=false;}
}
async function runBetBuilderPreview(settings={}){

 const builder=require('./lib/betBuilderPreview');
 const available=new Set(AUTO_BET_TYPES_BY_SPORT.football.filter(t=>t!=='multi'));
 const types=Array.isArray(settings.allowedBetTypes)?[...new Set(settings.allowedBetTypes.filter(t=>available.has(t)))]:null;
 if(types?.length===0)return {builders:[],candidateMatches:0};
 const prepared=await prepareAutoCandidatePool({sportScope:['football'],betTypes:types,includeAllMarkets:types===null,boundedBuilderScan:true,marketMaxPages:3,
   leagues:Array.isArray(settings.leagues)?settings.leagues.map(String):null,
   minProbability:settings.minProbability,minEdge:settings.minEdge,
   maxMatchOdds:settings.maxMatchOdds,minMatchOdds:settings.minMatchOdds,todayOnly:settings.todayOnly===true,
   winnerGapOnly:settings.winnerGapOnly===true,winnerGapMaxOne:settings.winnerGapMaxOne===true,
   winnerGapAboveEight:settings.winnerGapAboveEight===true,liveMode:'prematch'});
 return builder.quotePreview(prepared.candidates.filter(c=>!require('./lib/isSimFixture').product(c)&&(!types||types.includes(c.betType))),{
   highestOdds:settings.highestOdds===true,minProbability:settings.minProbability,maxMatches:settings.maxSelections,maxPicks:settings.maxPicks,targetOdds:settings.targetOdds},require('./lib/sportybetDirect').quoteBetBuilder);
}
app.post('/api/sportybet/bet-builder-preview',express.json({limit:'32kb'}),analysisJobs.wrap(async(req,res)=>{
 try{return res.json(await prepareBetBuilderPreview({...req.body,allowedBetTypes:req.body?.allBuilderMarkets===true?null:req.body?.betTypes}));}
 catch(error){return res.status(error.code==='BET_BUILDER_BUSY'?503:502).json({error:error.code==='BET_BUILDER_BUSY'?error.message:'Could not load the current football markets for Bet Builder.'});}
}));

app.post('/api/sportybet/auto-pick', express.json({limit:'256kb'}), analysisJobs.wrap(async (req, res) => {
  try {
    const body = req.body || {};
    const halfScan=body.halfScan===true||body.fullScan===true;
    if(halfScan&&['live','quick_cash','late_game','late_game_winners'].includes(normalizeLiveMode(body.liveMode)))return res.status(400).json({error:'Half Scan checks upcoming fixtures. Choose Prematch or Both.'});
    if(body.winnerGapMaxTwo===true)return res.status(400).json({error:'The odds gap ≤2 option was removed. Select odds gap above 8.00 instead.'});
    if([body.winnerGapOnly,body.winnerGapMaxOne,body.winnerGapAboveEight].filter(v=>v===true).length>1)return res.status(400).json({error:'Choose only one winner odds gap filter'});
    const weekly=body.weekly===true;
    const highestOdds=body.highestOdds===true;
    if(weekly&&(normalizeLiveMode(body.liveMode)!=='prematch'||body.todayOnly===true))return res.status(400).json({error:'Choose Prematch only for a 7-day ticket.'});
    if(weekly&&Array.isArray(body.betTypes)&&body.betTypes.includes('multi'))return res.status(400).json({error:'Use Auto Pick with individual bet types for a 7-day ticket.'});
    if(normalizeLiveMode(body.liveMode)==='late_game'&&Array.isArray(body.betTypes)&&body.betTypes.includes('multi')&&!body.betTypes.some(id=>id!=='multi'))return res.status(400).json({error:'Multi uses upcoming fixtures. Select individual live bet types for Late Game.'});
    if(!isLateGameMode(normalizeLiveMode(body.liveMode))&&Array.isArray(body.betTypes)&&body.betTypes.includes('multi')){
      const multi=require('./lib/multiPick');let excluded;try{excluded=require('./lib/ticketVariation').exclusions(body.excludedTicketSignatures);}catch(error){return res.status(400).json({error:error.message});}
      const leagues=Array.isArray(body.leagues)?body.leagues.map(String):null;
      const prepared=await prepareAutoCandidatePool({sportScope:['football'],betTypes:['multi'],minProbability:0,minEdge:-25,leagues,todayOnly:body.todayOnly===true,liveMode:'prematch',includeAllMarkets:true,halfScan});
      const multiMaxSelections=Math.max(1,Math.min(50,parseInt(body.maxSelections,10)||20));
      const result=multi.ticket(prepared.candidates.filter(c=>!require('./lib/isSimFixture').product(c)),{maxSelections:multiMaxSelections,excludedTickets:excluded});
      if(!result.selections.length)return res.status(404).json({error:excluded.size?'No other Multi ticket variation is available under these rules.':'No available games matched the Multi market and odds-gap rules.',code:excluded.size?'NO_OTHER_VARIATION':'NO_MULTI_GAMES'});
      return res.json({...result,sportScope:'football',sports:['football'],betTypes:['multi'],minProbability:0,minEdge:0,maxSelections:multiMaxSelections,liveMode:'prematch',dataFetchedAt:prepared.diagnostics.dataFetchedAt,marketCoverage:prepared.diagnostics.marketCoverage,h2hCoverage:prepared.diagnostics.h2hCoverage,multi:true});
    }
    const targetOdds = Math.min(100000, Math.max(1.05, Number(body.targetOdds) || 5));
    // Website Auto Builder probability is user-adjustable.
    const requestedProbability = body.minProbability == null ? 55 : Number(body.minProbability);
    const minProbability = Math.min(95, Math.max(0, Number.isFinite(requestedProbability) ? requestedProbability : 55));
    const maxSelections = Math.min(50, Math.max(1, parseInt(body.maxSelections || '8', 10)||8));
    const minEdge = Math.min(50, Math.max(-25, Number(body.minEdge) || 0));
    // Optional website-only ceiling for the bookmaker odds of each individual selection.
    // Null/blank means no per-match odds ceiling.
    const rawMaxMatchOdds = Number(body.maxMatchOdds);
    const maxMatchOdds = Number.isFinite(rawMaxMatchOdds) && rawMaxMatchOdds > 1
      ? Math.min(1000, Math.max(1.01, rawMaxMatchOdds))
      : null;
    const leagues = Array.isArray(body.leagues) ? body.leagues.map(String) : null;
    const selectedSports = normalizeSportScopes(Array.isArray(body.sports) && body.sports.length ? body.sports : body.sportScope);
    const sportScope = selectedSports.length === 6 ? 'all' : (selectedSports.length === 1 ? selectedSports[0] : 'multi');
    const betTypes = normalizeAutoBetTypesForSports(selectedSports, normalizeLiveMode(body.liveMode)==='late_game_winners'?[...require('./lib/liveModel').MATCH_WINNERS]:Array.isArray(body.betTypes) ? body.betTypes.map(String) : null);
    const todayOnly = body.todayOnly === true || String(body.todayOnly || '').toLowerCase() === 'true';
    const liveMode = normalizeLiveMode(body.liveMode);

    const weekStart=Date.now();
    const requiredDays=weekly?Array.from({length:7},(_,i)=>fixtureDateKeyInTimeZone(weekStart+i*86400000)):null;
    const allowedDays=weekly?new Set(requiredDays):null;
    const prepared = await prepareAutoCandidatePool({ sportScope: selectedSports, minProbability, minEdge, leagues, betTypes, maxMatchOdds, todayOnly, liveMode,marketHours:weekly?168:null,marketMaxPages:weekly?20:null,halfScan,includeAllMarkets:body.includeAllMarkets===true,winnerGapOnly:body.winnerGapOnly===true,winnerGapMaxOne:body.winnerGapMaxOne===true,winnerGapAboveEight:body.winnerGapAboveEight===true });
    const regularCandidates=prepared.candidates.filter(c=>!require('./lib/isSimFixture').product(c)&&(!weekly||betTypes.includes(c.betType)));
    const dayByKickoff=new Map();
    const oddsFilteredCandidates = weekly?regularCandidates.flatMap(c=>{
      if(c.live||!c.eventId||Date.parse(c.kickoffUtc)<=Date.now())return [];
      if(!dayByKickoff.has(c.kickoffUtc))dayByKickoff.set(c.kickoffUtc,fixtureDateKeyInTimeZone(c.kickoffUtc));
      const ticketDay=dayByKickoff.get(c.kickoffUtc);
      return allowedDays.has(ticketDay)&&Number(c.odds)>1&&Number(c.probability)>0?[{...c,ticketDay}]:[];
    }):regularCandidates;
    const coveredDays=weekly?requiredDays.filter(day=>oddsFilteredCandidates.some(c=>c.ticketDay===day&&Number.isFinite(c.odds)&&c.qualityScore>=0)).slice(0,maxSelections):null;
    const missingDays=weekly?requiredDays.filter(day=>!coveredDays.includes(day)):null;
    if(weekly&&!coveredDays.length)return res.status(404).json({error:'No matches in the next seven days meet your selected bet types and filters.',code:'WEEK_DAYS_MISSING',missingDays,requiredDays});
    const redFlagSafeCandidatesCount = prepared.diagnostics.afterRedFlag;
    const rawCandidatesCount = prepared.diagnostics.rawCandidates;
    const redFlagRejected = prepared.diagnostics.redFlagRejected;
    let excludedTickets;try{excludedTickets=require('./lib/ticketVariation').exclusions(body.excludedTicketSignatures);}catch(error){return res.status(400).json({error:error.message});}
    const result = selectAutoBet(oddsFilteredCandidates, { targetOdds, maxSelections,excludedTickets,requireTarget:!highestOdds&&body.requireTarget===true,highestOdds,requiredDays:coveredDays,...(weekly?{trials:240}:{}) });
    if(weekly&&result.selections.length)result.selections.sort((a,b)=>Date.parse(a.kickoffUtc)-Date.parse(b.kickoffUtc));
    if(weekly&&!result.selections.length)return res.status(404).json({error:'No different 7-day ticket met these settings.',code:'NO_WEEKLY_TICKET',requiredDays});
    if(!result.selections.length&&excludedTickets.size){
      const error=require('./lib/autoPicker').explainEmptyTicket({result,excludedTickets,requireTarget:!highestOdds&&body.requireTarget===true,targetOdds,action:'Auto Pick'});
      return res.status(404).json({error,code:result.candidateCount?'NO_OTHER_VARIATION':'NO_ELIGIBLE_SELECTIONS',marketCoverage:prepared.diagnostics.marketCoverage,sourceErrors:prepared.diagnostics.sourceErrors,requestedBetTypes:betTypes});
    }
    if (!result.selections.length) {
      const cornerDiagnostics=await autoCornerDiagnostics(betTypes,liveMode);
      return res.status(404).json({
        error: prepared.diagnostics.marketCoverage?.scan?.detailReads===0&&Object.values(prepared.diagnostics.sourceErrors||prepared.diagnostics.marketCoverage.collectionErrors||{}).some(code=>String(code).includes('SPORTYBET_ENDPOINT_UNKNOWN'))?'SportyBet fixture-market details are unavailable. This request could not check current selections or starting lineups. Retry shortly; if this persists, the current public detail request must be verified in SportyBet Network tools.':prepared.diagnostics.h2hCoverage?.blocked?'No eligible selections passed the probability floor and available SportyBet historical checks. Verified historical statistics conflicted with some selected markets. Missing H2H data alone does not exclude matches.':betTypes.length===1&&betTypes[0]==='player_not_to_score'?'No Player Not to Score selections passed the current filters. Use prematch and check the date, leagues, and odds filters. Only players matched to saved lineup evidence are eligible. Missing lists are queued for the public ESPN and SportyBet worker. Recent and usual lineups do not confirm who starts this match.'+require('./lib/footballExtraMarkets').playerDiagnosticText(prepared.diagnostics.marketCoverage?.playerScorer):'No eligible SportyBet selections matched the requested sport and minimum probability',
        targetOdds,
        minProbability,
        minEdge,
        sportScope,
        sports: selectedSports,
        requestedBetTypes: betTypes,
        autoBetTypeFallbackApplied: Array.isArray(body.betTypes) && body.betTypes.length > 0 && !body.betTypes.some(id => betTypes.includes(String(id))),
        h2hCoverage:prepared.diagnostics.h2hCoverage,
        candidateCount: oddsFilteredCandidates.length,
      candidateFixtureCount:new Set(oddsFilteredCandidates.map(c=>String(c.eventId))).size,
        candidatesBeforeMaxOddsFilter: redFlagSafeCandidatesCount,
        candidatesBeforeRedFlagFilter: rawCandidatesCount,
        redFlagRejected,
        maxMatchOdds,
        todayOnly,
        todayCandidateCount: prepared.diagnostics.afterTodayFilter,
        liveMode,
        liveDiagnostics: prepared.diagnostics.liveDiagnostics,
        dataSource:prepared.diagnostics.dataSource,
        dataFetchedAt:prepared.diagnostics.dataFetchedAt,
        sourceErrors:prepared.diagnostics.sourceErrors,
      h2hCoverage:prepared.diagnostics.h2hCoverage,
      marketCoverage:prepared.diagnostics.marketCoverage,
        teamGoalAvailability: prepared.diagnostics.teamGoalAvailability,
        cornerDiagnostics,
        hint: prepared.diagnostics.liveDiagnostics
          ? (Object.keys(prepared.diagnostics.liveDiagnostics.errors || {}).length
            ? 'Some live market reads failed. See the live source errors below.'
            : prepared.diagnostics.liveDiagnostics.totalRows===0
              ? 'No playable live markets were returned for the selected sports and bet types. Finished, suspended and upcoming games are excluded.'
              : isLateGameMode(liveMode)?'Live markets were found, but selections must meet the Late Game timing rule, be currently winning under the selected market, and pass your filters.'
              : 'Live markets were found, but selections must be at least halfway through the match and currently winning for the offered bet type, then pass your probability and other settings.')
          : Object.keys(prepared.diagnostics.sourceErrors||{}).length
            ? 'Some current SportyBet market reads failed. See the source errors and retry.'
            : cornerDiagnostics
            ? 'Corners use an offered Over/Under price pair when historical statistics are unavailable. A historical corner model is not required.'
            : undefined,
      });
    }

    res.json({
      ...result,
      ...(weekly?{requiredDays,coveredDays,missingDays}:{}),
      highestOdds,
      sportScope,
      sports: selectedSports,
      minProbability,
      minEdge,
      maxSelections,
      maxMatchOdds,
      winnerGapOnly:body.winnerGapOnly===true,winnerGapMaxOne:body.winnerGapMaxOne===true,winnerGapAboveEight:body.winnerGapAboveEight===true,
      todayOnly,
      todayCandidateCount: prepared.diagnostics.afterTodayFilter,
      candidatesBeforeMaxOddsFilter: redFlagSafeCandidatesCount,
      candidatesBeforeRedFlagFilter: rawCandidatesCount,
      liveMode,
      liveDiagnostics:prepared.diagnostics.liveDiagnostics,
      redFlagRejected,
      betTypes,
      dataSource:prepared.diagnostics.dataSource,
      dataFetchedAt:prepared.diagnostics.dataFetchedAt,
      sourceErrors:prepared.diagnostics.sourceErrors,
      h2hCoverage:prepared.diagnostics.h2hCoverage,
      marketCoverage:prepared.diagnostics.marketCoverage,
      generatedAt: new Date().toISOString(),
      note: 'Value engine: football uses 1X2, Corners O/U, GG/NG, Double Chance, Draw No Bet, Over 0.5/1.5/2.5, Under 2.5/4.5, Correct Score and Asian Handicap +0/+0.25/-0.25. DNB/AH use settlement-aware fair odds and EV; basketball/hockey/handball/volleyball totals and handicaps remain no-vig market estimates.',
    });
  } catch (err) {
    console.error('SportyBet auto-pick error:', err.message);
    const sessionFailed = err.code === 'SPORTYBET_AUTH_FAILED';
    const status = sessionFailed || err.code === 'SPORTYBET_NOT_CONFIGURED' ? 503 : 502;
    res.status(status).json({
      error: sessionFailed ? err.requiresUserAction?'SportyBet account recovery needs attention':
        sportyDirect.sessionStatus().automaticLoginMethod==='browser'&&sportyDirect.credentialsConfigured()?
          'SportyBet automatic session recovery is temporarily unavailable':'SportyBet dummy account session needs renewal' : err.code === 'SPORTYBET_NOT_CONFIGURED'
        ? 'SportyBet integration is not configured yet'
        : 'Failed to build automatic SportyBet slip',
      code: err.code || null,
      detail: sessionFailed || process.env.NODE_ENV !== 'production' ? err.message : undefined,
      retryAt: err.retryAt || undefined,
      authFailure:sessionFailed?safeAuthDiagnostics(err):undefined,
      requiresUserAction:sessionFailed?Boolean(err.requiresUserAction):undefined,
    });
  }
}));

function parseTargetList(value) {
  const defaults = [1000, 750, 250, 100, 50, 20];
  const list = String(value || defaults.join(','))
    .split(',')
    .map(x => Number(x.trim()))
    .filter(x => Number.isFinite(x) && x >= 1.05 && x <= 2000);
  return list.length ? [...new Set(list)] : defaults;
}

function telegramSlipText(target, result, booking, sportScope) {
  const status = result.reachedTarget ? 'TARGET REACHED' : 'CLOSEST AVAILABLE';
  const lines = [
    `🎯 MATCHDAY AUTO CODE — ${target} ODDS`,
    `${status} | ${sportScope.toUpperCase()}`,
    `Actual odds: ${Number(result.combinedOdds || 1).toFixed(2)}`,
    `Average leg probability: ${Number(result.averageProbability || 0).toFixed(1)}%`,
    `Minimum leg probability: ${Number(result.minimumProbability || 0).toFixed(1)}%`,
    `Estimated slip fair-price probability: ${Number(result.estimatedSlipProbability || 0).toFixed(3)}%`,
    `Average probability edge: ${Number(result.averageEdge || 0).toFixed(1)} pts`,
    `Average quality score: ${Number(result.averageQualityScore || 0).toFixed(1)}/100`,
    `Estimated slip EV: ${Number(result.estimatedSlipEVPct || 0).toFixed(1)}%`,
    `Selections: ${result.selections.length}`,
    `SportyBet code: ${booking?.shareCode || 'NO CODE RETURNED'}`,
    '',
  ];
  result.selections.forEach((x, i) => {
    lines.push(`${i + 1}. [${x.sport}] ${x.home} vs ${x.away}`);
    lines.push(`   ${x.outcomeDesc || x.marketDesc} @ ${Number(x.odds).toFixed(2)} | model/fair ${Number(x.probability).toFixed(1)}% | implied ${Number(x.impliedProbability || 0).toFixed(1)}% | edge ${Number(x.edge || 0).toFixed(1)} | Q ${Number(x.qualityScore || 0).toFixed(1)}`);
    if (x.settlementNote && x.settlementNote !== 'Win/lose market') lines.push(`   Settlement: ${x.settlementNote} | full-win ${Number(x.fullWinProbability || 0).toFixed(1)}% | non-loss ${Number(x.nonLossProbability || 0).toFixed(1)}% | fair odds ${Number(x.fairOdds || 0).toFixed(2)}`);
  });
  if (booking?.shareURL) lines.push('', `SportyBet link: ${booking.shareURL}`);
  if (Array.isArray(booking?.unavailableOutcomes) && booking.unavailableOutcomes.length) {
    lines.push('', `⚠️ ${booking.unavailableOutcomes.length} outcome(s) were unavailable when the code was created.`);
  }
  return lines.join('\n');
}


// Scheduled 1.30 ticket: Ice Hockey + Basketball first. If winners from those
// two sports cannot complete the target, add Tennis, then Handball + Volleyball.
// Winner markets are always tried before any totals/handicap/other market.
const TELEGRAM_SAFE_SPORT_TIERS = [
  ['hockey','basketball'],
  ['tennis'],
  ['handball','volleyball'],
];

function selectTelegramSafeWithPriority(plan, candidates, maxSelections) {
  const targetPlan = { ...plan, targetOdds: plan.minOdds };
  const picked = selectTelegramMixedWithSportPriority(targetPlan, candidates, maxSelections, {
    trials: Number(process.env.TELEGRAM_PICK_TRIALS || 2200),
    sportTiers: TELEGRAM_SAFE_SPORT_TIERS,
    isWinner: isTelegramWinnerSelection,
  });
  const result = picked.result;
  const inRange = result?.selections?.length &&
    Number(result.combinedOdds) >= plan.minOdds &&
    Number(result.combinedOdds) <= plan.maxOdds;
  if (inRange) return picked;
  return picked;
}

// Morning SAFE tries winners first, then the supported supplemental markets.
// The website and interactive Telegram AI Builder remain unchanged.
const TELEGRAM_WINNER_BET_TYPES = [
  'home_win', 'away_win',
  'basketball_winner', 'hockey_winner', 'handball_winner',
  'volleyball_winner', 'tennis_winner',
];
const TELEGRAM_WINNER_BET_TYPE_SET = new Set(TELEGRAM_WINNER_BET_TYPES);
function isTelegramWinnerSelection(candidate) {
  if (!TELEGRAM_WINNER_BET_TYPE_SET.has(String(candidate?.betType || ''))) return false;
  return !/^(draw|tie|x)$/i.test(String(candidate?.outcomeDesc || '').trim());
}

// Supplemental markets for the morning SAFE ticket (85% minimum).
const TELEGRAM_FALLBACK_BET_TYPES = [
  ...require('./lib/footballExtraMarkets').NEW_TYPES.map(([id])=>id),
  'draw', 'dc_1x', 'dc_x2', 'dnb', 'over05', 'home_over05', 'away_over05', 'home_under45', 'away_under45', 'over15', 'under45',
  'gg_yes', 'ng_no',   
  'corners_over', 'corners_under', 'corners_under115', 'corners_under125',
  'basketball_over', 'basketball_under', 'hockey_over', 'hockey_under',
  'handball_over', 'handball_under', 'volleyball_over', 'volleyball_under',
  'volleyball_sets_over', 'volleyball_sets_under',
  'tennis_over', 'tennis_under',  
];
const TELEGRAM_HIGH_ODDS_BET_TYPES = [...TELEGRAM_WINNER_BET_TYPES, ...TELEGRAM_FALLBACK_BET_TYPES];
const TELEGRAM_HIGH_ODDS_BET_TYPE_SET = new Set(TELEGRAM_HIGH_ODDS_BET_TYPES);

async function loadTelegramPublicCandidates({marketHours=null,leagues=null,betTypes=null,signal,liveMode='prematch',sports=null,minEdge=-25}={}) {
  // The full daily catalogue can be empty, expired or collecting in another
  // process. Ticket requests use the current public board independently of its
  // refresh lease, sharing list/detail reads only within this request.
  return withPublicSportyRequest(async()=>{
    if(signal?.aborted)throw Object.assign(new Error('Telegram public scan cancelled'),{code:'SPORTYBET_COLLECTION_CANCELLED'});
    const candidates=await loadAutoCandidates({sportScope:'all',sports,minProbability:0,minEdge,
      marketHours,leagues,betTypes,liveMode});
    if(signal?.aborted)throw Object.assign(new Error('Telegram public scan cancelled'),{code:'SPORTYBET_COLLECTION_CANCELLED'});
    const sourceErrors={...candidates.sourceErrors,...candidates.liveDiagnostics?.errors};
    if(!candidates.length&&Object.keys(sourceErrors).length){
      const error=new Error('SportyBet returned no usable selections; failed feeds: '+Object.keys(sourceErrors).join(', '));
      error.code='SPORTYBET_SOURCE_UNAVAILABLE';
      error.diagnostics={sourceErrors,candidateCount:0};
      throw error;
    }
    return candidates.filter(c=>!require('./lib/footballExtraMarkets').removedSelection(c));
  },{signal});
}

function telegramCombinedResult(selections, targetOdds, candidateCount) {
  if (!selections.length) return { selections: [], targetOdds, combinedOdds: 1, reachedTarget: false, candidateCount };
  const n = selections.length;
  const odds = selections.reduce((v, c) => v * Number(c.odds), 1);
  const round = (v, digits) => Number(v.toFixed(digits));
  const avg = key => selections.reduce((v,c) => v + (Number(c[key]) || 0), 0) / n;
  const probability = selections.reduce((v,c) => v * Math.max(0, Math.min(1, Number(c.probability)/100)), 1) * 100;
  return {
    selections, targetOdds, combinedOdds: round(odds, 2), reachedTarget: odds >= targetOdds,
    candidateCount, averageProbability: round(avg('probability'), 1),
    minimumProbability: round(Math.min(...selections.map(c => Number(c.probability))), 1),
    averageEdge: round(avg('edge'), 1), averageQualityScore: round(avg('qualityScore'), 1),
    estimatedSlipProbability: round(probability, 3),
    fairSlipOdds: probability > 0 ? round(100/probability, 2) : null,
    estimatedSlipEVPct: round((selections.reduce((v,c) => v * (Number(c.expectedReturnMultiplier) || 1), 1)-1)*100, 1),
  };
}

async function runTelegramDailyPicks({ onPostingStart = () => {}, shouldAbort = () => false, onProgress = () => {} } = {}) {
  // A cancelled GitHub Actions curl does not automatically stop this Express
  // handler. Check before the *first* Telegram send so a cancelled build cannot
  // publish after its daily Redis lock has been released for a retry.
  const assertNotCancelled = () => {
    if (!shouldAbort()) return;
    const err = new Error('Telegram run cancelled before posting; safe to retry');
    err.code = 'TELEGRAM_CANCELLED_BEFORE_POST';
    throw err;
  };
  assertNotCancelled();
  await onProgress('scanning_sportybet');
  // Morning SAFE is independent of the twice-daily next-12-hours picks.
  const sportScope = 'all';
  const maxSelections = Math.min(50, Math.max(1, parseInt(process.env.TELEGRAM_MAX_SELECTIONS || '50', 10)));
  const leagues = process.env.TELEGRAM_FOOTBALL_LEAGUES
    ? process.env.TELEGRAM_FOOTBALL_LEAGUES.split(',').map(x => x.trim()).filter(Boolean)
    : null;

  // Interactive AI Builder and website retain their user-selected odds choices.
  const plans = [
    { label: '1.30–5.00 SAFE', targetOdds: 1.30, minProbability: 85, minOdds: 1.30, maxOdds: 5.00, maxSelections: 15 },
  ];

  // One current market scan covers all six sports for every target.
  // Removed 1UP and first-half team-corner markets are never reintroduced.
  const globalCandidates = await loadTelegramPublicCandidates({leagues,betTypes:TELEGRAM_HIGH_ODDS_BET_TYPES});
  assertNotCancelled();
  await onProgress('filtering_games');
  const allCandidates = globalCandidates;

  // SAFE considers all supported markets, with hockey/basketball priority.
  const todayCandidates = allCandidates.filter(c => isCandidateToday(c, { timeZone: 'Africa/Lagos' }));
  const saneCandidates = todayCandidates.filter(passesRedFlagFilter);
  const globalTodayCandidates = globalCandidates
    .filter(c => isCandidateToday(c, { timeZone: 'Africa/Lagos' }))
    .filter(passesRedFlagFilter);
  const safeTodayCandidates = globalTodayCandidates
    .filter(c => TELEGRAM_HIGH_ODDS_BET_TYPE_SET.has(String(c.betType || '')));
  const dateRejected = allCandidates.length - todayCandidates.length;
  const redFlagRejected = todayCandidates.length - saneCandidates.length;

  const watToday = fixtureDateKeyInTimeZone(new Date(), 'Africa/Lagos');
  const redis = await getRedis();
  const dailyCodes = [];
  assertNotCancelled();
  // Once Telegram sending begins, never automatically clear the daily lock:
  // a timed-out request might have delivered the message despite an error.
  await onPostingStart();
  await onProgress('sending_summary');
  await sendTelegramMessage([
    '🤖 PLOT207 SPORTS • DAILY PICKS',
    `📅 ${watToday} (WAT)`,
    '🎯 Morning SAFE · 1.30–5.00 · minimum probability 85%',
    '🎟 Daily picks are scheduled for 07:00 WAT.',
    'Probabilities are estimates, not guarantees.',
  ].join('\n'));

  const output = [];
  for (const plan of plans) {
    // Per-target ceiling; the global env setting may only lower it, not bypass it.
    const planMaxSelections = Math.min(maxSelections, plan.maxSelections || maxSelections);
    const isSafePlan = plan.minOdds != null && plan.maxOdds != null;
    const baseCandidates = isSafePlan ? safeTodayCandidates : globalTodayCandidates;
    const planCandidates = baseCandidates
      .filter(c => Number(c.probability || 0) >= plan.minProbability)
      .filter(c => TELEGRAM_HIGH_ODDS_BET_TYPE_SET.has(String(c.betType || '')));

    if (!planCandidates.length) {
      output.push({ targetOdds: plan.label, error: `No selections met the ${plan.minProbability}% probability minimum` });
      await sendTelegramMessage(`⚠️ ${plan.label} odds set NOT GENERATED — no selections met the ${plan.minProbability}% probability minimum.`);
      continue;
    }

    const picked = selectTelegramSafeWithPriority(plan, planCandidates, planMaxSelections);
    const result = picked.result;

    if (!result.selections.length) {
      output.push({ targetOdds: plan.label, error: 'No eligible combination found' });
      await sendTelegramMessage(`⚠️ Could not build the ${plan.label} odds slip from the qualifying selections.`);
      continue;
    }

    // SAFE must actually land inside 1.30–5.00. Do not send a closest-outside-range slip.
    if (plan.minOdds != null && plan.maxOdds != null &&
        (Number(result.combinedOdds) < plan.minOdds || Number(result.combinedOdds) > plan.maxOdds)) {
      output.push({
        targetOdds: plan.label,
        combinedOdds: result.combinedOdds,
        error: 'No qualifying combination landed inside 1.30–5.00'
      });
      await sendTelegramMessage(`⚠️ ${plan.label} set NOT GENERATED — no qualifying combination landed inside 1.30–5.00.`);
      continue;
    }

    // Final safety check: every target may use only supported markets.
    // No more than one selection per fixture and no more than 50 legs per ticket.
    const uniqueEvents = new Set(result.selections.map(c => String(c.eventId)));
    if (result.selections.length > planMaxSelections || uniqueEvents.size !== result.selections.length ||
        result.selections.some(c => Number(c.probability) < plan.minProbability ||
          !TELEGRAM_HIGH_ODDS_BET_TYPE_SET.has(String(c.betType || '')))) {
      output.push({ targetOdds: plan.label, error: 'Market / probability / fixture validation failed' });
      await sendTelegramMessage(`⚠️ ${plan.label} odds set NOT GENERATED — market / probability / fixture validation failed.`);
      continue;
    }

    let booking;
    try {
      await onProgress('booking_code');
      booking = await bookBet(result.selections.map(x => ({
        eventId: x.eventId,
        marketId: x.marketId,
        outcomeId: x.outcomeId,
        ...(x.specifier ? { specifier: x.specifier } : {}),
      })));
      if(!booking?.shareCode || booking.unavailableOutcomes?.length) {
        const error=new Error('SportyBet did not confirm a complete SAFE booking code');
        error.code='SPORTYBET_BOOKING_INCOMPLETE';throw error;
      }
    } catch (err) {
      err.code ||= 'SPORTYBET_BOOKING_FAILED';
      throw err;
    }
    const planSportScope = plan.sportScopeLabel || (plan.allSports ? 'all' : sportScope);
    await onProgress('saving_code');
    dailyCodes.push({ targetOdds: plan.label, combinedOdds: result.combinedOdds, shareCode: booking.shareCode });
    await saveTelegramDailyCodes(redis, watToday, { generatedAt: new Date().toISOString(), codes: dailyCodes });
    await onProgress('sending_ticket');
    await sendTelegramMessage(telegramSlipText(plan.label, result, booking, planSportScope));
    await onProgress('tracking_results');
    await trackTelegramSlip(redis, {
      shareCode: booking?.shareCode,
      shareURL: booking?.shareURL,
      targetOdds: plan.label,
      combinedOdds: result.combinedOdds,
      sportScope: planSportScope,
      selections: result.selections,
    });

    output.push({
      targetOdds: plan.label,
      combinedOdds: result.combinedOdds,
      averageProbability: result.averageProbability,
      estimatedSlipProbability: result.estimatedSlipProbability,
      averageEdge: result.averageEdge,
      averageQualityScore: result.averageQualityScore,
      estimatedSlipEVPct: result.estimatedSlipEVPct,
      selections: result.selections.length,
      maxSelections: planMaxSelections,
      shareCode: booking?.shareCode || null,
      unavailable: Array.isArray(booking?.unavailableOutcomes) ? booking.unavailableOutcomes.length : 0,
      prioritySportsOnly: !!picked.priorityOnly,
      preferredCandidateCount: Number(picked.preferredCount || 0),
      winnerSelections: result.selections.filter(isTelegramWinnerSelection).length,
      supplementalSelections: result.selections.filter(c => !isTelegramWinnerSelection(c)).length,
      allSportsScope: !!plan.allSports,
      flexibleTarget: !!plan.flexibleTarget,
      reachedTarget: !!result.reachedTarget,
      sportScope: plan.sportScopeLabel || (plan.allSports ? 'all' : sportScope),
    });
    await new Promise(resolve => setTimeout(resolve, 750));
  }

  return {
    sportScope,
    plans: plans.map(p => ({
      target: p.label,
      minProbability: p.minProbability,
      maxSelections: Math.min(maxSelections, p.maxSelections || maxSelections),
      ...(p.minOdds != null ? { combinedOddsRange: `${p.minOdds.toFixed(2)}-${p.maxOdds.toFixed(2)}` } : {}),
      ...(p.flexibleTarget ? { flexibleTarget: true, sportScope: p.sportScopeLabel } : {})
    })),
    positiveEdgeRequired: false,
    redFlagProtection: true,
    redFlagRejected,
    maxSelections,
    candidateCount: saneCandidates.length,
    dateRejected,
    sourceErrors:globalCandidates.sourceErrors || {},
    ticketsSent:output.filter(row=>row.shareCode&&!row.error).length,
    reason:output.some(row=>row.shareCode&&!row.error)?'tickets_sent':'no_eligible_safe_games',
    results: output
  };
}



async function runTelegramPerformanceReport({redis,window,onPostingStart,shouldAbort}) {
  return withFreshSportyRequest(async()=>{
    const refreshed=await refreshTicketResults(redis,{getBooking:code=>getBooking(code,{fresh:true}),
      getEvent:id=>sportyDirect.fetchEventDetail(id),shouldAbort,window});
    const report=buildPerformanceReport(await listTrackedSlips(redis),window,refreshed.updatedTickets);
    if(shouldAbort())throw new Error('Telegram report cancelled before posting');
    await onPostingStart();
    const note=refreshed.errors?'\nSportyBet could not confirm some results on this check; unresolved stakes remain pending.':'';
    await sendTelegramMessage(performanceText(report)+note);
    return {sent:true,refreshed,report};
  });
}

// Copy Hub is isolated from the Auto Builder and disabled by default.
// It only reads public source data + existing booking-code data and stores its own leaderboard state.
app.get('/api/copy/status', async (req, res) => {
  try {
    const redis = await getRedis();
    res.json({
      enabled: copyHubEnabled(),
      persistentStorage: !!redis,
      xConfigured: !!process.env.X_BEARER_TOKEN,
      xDiscoveryMode: 'broad-sportybet-plus-boom',
      xAutomationWorkflowIncluded: true,
      globalCodeOwnership: true,
      sportySocialBatchImport: true,
      rankingWindowDays: Math.max(1, Math.min(365, parseInt(process.env.COPY_HUB_RANKING_DAYS || '30', 10))),
      note: copyHubEnabled()
        ? 'Copy Hub is read-only toward public sources and SportyBet booking data.'
        : 'Copy Hub is installed but disabled. Set COPY_HUB_ENABLED=true when ready.',
    });
  } catch (err) {
    res.status(500).json({ error: 'Copy Hub status unavailable' });
  }
});

app.get('/api/copy/leaderboard', async (req, res) => {
  try {
    if (!copyHubEnabled()) return res.status(404).json({ error: 'Copy Hub is disabled' });
    const redis = await getRedis();
    const days = Math.max(1, Math.min(365, Number(req.query.days) || Number(process.env.COPY_HUB_RANKING_DAYS) || 30));
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 30));
    const source = ['all','x','sportysocial','telegram','manual'].includes(String(req.query.source || '').toLowerCase())
      ? String(req.query.source).toLowerCase() : 'all';
    const store = await readCopyHubStore(redis);
    const trackedRows = buildLeaderboard(store, { days, limit: 100, source, settledOnly: false });
    const leaderboard = buildLeaderboard(store, { days, limit, source, settledOnly: true });
    const trackedPunterCount = trackedRows.length;
    const trackedCodeCount = trackedRows.reduce((n,x)=>n+Number(x.codes||0),0);
    const pendingCodeCount = trackedRows.reduce((n,x)=>n+Number(x.pending||0),0);
    const settledCodeCount = trackedRows.reduce((n,x)=>n+Number(x.settled||0),0);
    res.json({ days, source, count: leaderboard.length, trackedPunterCount, trackedCodeCount, pendingCodeCount, settledCodeCount, leaderboard });
  } catch (err) {
    console.error('Copy Hub leaderboard error:', err.message);
    res.status(500).json({ error: 'Could not load Copy Hub leaderboard' });
  }
});

app.get('/api/copy/punter/:id', async (req, res) => {
  try {
    if (!copyHubEnabled()) return res.status(404).json({ error: 'Copy Hub is disabled' });
    const redis = await getRedis();
    const profile = await getPunterProfile(redis, String(req.params.id || ''), Number(req.query.days) || 90);
    if (!profile) return res.status(404).json({ error: 'Punter not found' });
    res.json(profile);
  } catch (err) {
    res.status(500).json({ error: 'Could not load punter profile' });
  }
});

// Protected manual importer. Useful for SportySocial/Telegram seeds before automatic collectors are enabled.
app.post('/api/copy/import-code', express.json({ limit: '20kb' }), async (req, res) => {
  try {
    if (!copyHubEnabled()) return res.status(404).json({ error: 'Copy Hub is disabled' });
    if (!authorizeCopyHub(req)) return res.status(401).json({ error: 'unauthorized' });
    const bookingCode = String(req.body?.bookingCode || '').trim().toUpperCase();
    if (!/^[A-Z0-9_-]{4,24}$/.test(bookingCode)) return res.status(400).json({ error: 'Invalid booking code' });
    const booking = await getBooking(bookingCode); // validates through the existing SportyBet adapter
    const redis = await getRedis();
    const result = await addObservedCode(redis, {
      punter: {
        source: req.body?.source,
        username: req.body?.username,
        displayName: req.body?.displayName,
        profileUrl: req.body?.profileUrl,
        sourceUserId: req.body?.sourceUserId,
      },
      bookingCode,
      booking,
      sourcePostId: req.body?.sourcePostId,
      sourceUrl: req.body?.sourceUrl,
      publishedAt: req.body?.publishedAt,
      sourceText: req.body?.sourceText,
    });
    res.json({ ok: true, created: result.created, entry: result.entry });
  } catch (err) {
    console.error('Copy Hub import error:', err.message);
    res.status(400).json({ error: 'Could not import booking code', detail: process.env.NODE_ENV === 'production' ? undefined : err.message });
  }
});


// SportySocial Copy Hub is retired. Do not collect or import it.
app.post('/api/copy/sportysocial/import-batch', express.json({ limit: '5mb' }), (_req, res) => {
  res.status(410).json({ error: 'SportySocial Copy Hub has been removed' });
});

// Official X API only: no cookie scraping, passwords, browser sessions, or account automation.
app.post('/api/copy/x/scan', express.json({ limit: '8kb' }), async (req, res) => {
  try {
    if (!copyHubEnabled()) return res.status(404).json({ error: 'Copy Hub is disabled' });
    if (!authorizeCopyHub(req)) return res.status(401).json({ error: 'unauthorized' });
    const redis = await getRedis();
    const result = await scanXRecent({
      redis,
      getBooking,
      query: req.body?.queries || req.body?.query,
      maxResults: req.body?.maxResults || process.env.X_COPY_MAX_RESULTS || 25,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('Copy Hub X scan error:', err.message);
    const status = err.code === 'X_NOT_CONFIGURED' ? 503 : (err.status === 429 ? 429 : 502);
    res.status(status).json({ error: err.code === 'X_NOT_CONFIGURED' ? 'X API is not configured' : 'X scan failed', detail: process.env.NODE_ENV === 'production' ? undefined : err.message });
  }
});

app.post('/api/copy/check-settlements', express.json({ limit: '4kb' }), async (req, res) => {
  try {
    if (!copyHubEnabled()) return res.status(404).json({ error: 'Copy Hub is disabled' });
    if (!authorizeCopyHub(req)) return res.status(401).json({ error: 'unauthorized' });
    const redis = await getRedis();
    if (typeof evaluateBooking !== 'function') {
      const err = new Error('COPY_HUB_EVALUATOR_UNAVAILABLE');
      err.code = 'COPY_HUB_EVALUATOR_UNAVAILABLE';
      throw err;
    }
    const result = await settleCopyHubPending({
      redis,
      getBooking,
      evaluateBooking,
      maxChecks: req.body?.maxChecks || process.env.COPY_HUB_MAX_SETTLEMENT_CHECKS || 20,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('Copy Hub settlement error:', err.message);
    res.status(502).json({ error: 'Copy Hub settlement check failed', detail: process.env.NODE_ENV === 'production' ? undefined : err.message });
  }
});




function telegramAiAdminIds() {
  return new Set(String(process.env.TELEGRAM_ADMIN_IDS || process.env.TELEGRAM_ADMIN_ID || '')
    .split(',').map(x => x.trim()).filter(Boolean));
}

function telegramAiIsAdmin(id) { return telegramAiAdminIds().has(String(id)); }

function telegramAiUpgradeText(plan, feature) {
  const label = plan.id === 'free' ? 'Pro or Elite' : 'Elite';
  return `🔒 ${feature} is not included in your ${plan.name} plan.\n\nUpgrade to ${label} to unlock higher limits and more Matchday AI tools.`;
}

function telegramAiAccountText(user) {
  const plan = getTelegramAiPlan(user);
  const expiry = user.planExpiresAt ? new Date(user.planExpiresAt).toISOString().slice(0,10) : 'No expiry';
  return [
    '👤 MY MATCHDAY AI ACCOUNT', '',
    `Plan: ${plan.name}${plan.priceNgn ? ` — ₦${plan.priceNgn.toLocaleString()}/month` : ''}`,
    ...(user.plan !== 'free' ? [`Renews/expires: ${expiry}`] : []),
    `Tickets today: ${user.ticketsUsed}/${plan.dailyTickets}`,
    `Purchased extra tickets: ${Number(user.extraTickets||0)}`,
    `Code analyses today: ${user.analyzesUsed}/${plan.dailyAnalyzes}`,
    `AI chat messages today: ${Number(user.llmMessagesUsed||0)}/${plan.dailyLlmMessages}`,
    `Maximum target odds: ${plan.maxTargetOdds}x`,
    `Maximum selections: ${plan.maxSelections}`,
    `Sports: ${plan.sports.map(x => x === 'hockey' ? 'Ice Hockey' : x[0].toUpperCase()+x.slice(1)).join(', ')}`,
  ].join('\n');
}

function telegramAiTicketText(result, booking, request, plan, droppedLive = []) {
  const liveCount = result.selections.filter(x => x.live === true).length;
  const modeLabel = isLateGameMode(request.liveMode) ? require('./lib/telegramAiBot').BUILDER_LIVE_MODES[request.liveMode] : request.liveMode === 'quick_cash' ? 'QUICK CASH · LATE LIVE' : request.liveMode === 'live' ? '🔴 LIVE ONLY' : request.liveMode === 'both' ? 'PREMATCH + 🔴 LIVE' : 'PREMATCH';
  const lines = [
    `🤖 MATCHDAY AI — ${request.safe ? 'SAFE' : `${Number(request.targetOdds).toFixed(request.targetOdds < 2 ? 2 : 0)}x`} TICKET`,
    `${result.reachedTarget ? '✅ TARGET REACHED' : '🟡 CLOSEST AVAILABLE'} | ${String(request.sport || 'all').toUpperCase()} | ${modeLabel}`,
    `Plan: ${plan.name}`,
    `Actual odds: ${Number(result.combinedOdds || 1).toFixed(2)}`,
    `Selections: ${result.selections.length}${liveCount ? ` (${liveCount} 🔴 live)` : ''}`,
    `Average leg probability: ${Number(result.averageProbability || 0).toFixed(1)}%`,
    `Minimum leg probability: ${Number(result.minimumProbability || 0).toFixed(1)}%`,
    `Average quality: ${Number(result.averageQualityScore || 0).toFixed(1)}/100`,
    `SportyBet code: ${booking?.shareCode || 'Code generation unavailable'}`,
    ''
  ];
  result.selections.forEach((x, i) => {
    lines.push(`${i+1}. ${x.live === true ? '🔴 LIVE ' : ''}[${x.sport}] ${x.home} vs ${x.away}`);
    lines.push(`   ${x.outcomeDesc || x.marketDesc} @ ${Number(x.odds).toFixed(2)} | ${Number(x.probability||0).toFixed(1)}% | Q ${Number(x.qualityScore||0).toFixed(1)}`);
  });
  if (droppedLive.length) {
    lines.push('', `⚠️ ${droppedLive.length} live selection(s) were suspended or settled before booking and were removed from this ticket.`);
  }
  if (booking?.shareURL) lines.push('', `SportyBet link: ${booking.shareURL}`);
  lines.push('', 'Probabilities are model estimates, not guarantees.');
  return lines.join('\n');
}

function telegramAiBetTypesForSport(planId, sport) {
  const allowed = new Set(telegramAiAllowedBetIdsForPlan(planId));
  const bySport = {
    football: ['multi',...require('./lib/footballExtraMarkets').IDS,'oneup',...require('./lib/doubleChanceUnderMarkets').IDS,...require('./lib/shotsOnTargetMarkets').IDS,'throwins_highest_under','streak_3_yes','streak_3_no','home_win','draw','away_win','home_over05','away_over05','home_under45','away_under45','corners_over','corners_under','corners_under115','corners_under125','dc_1x','dc_x2','dnb','over05','over15','under45','over25','under25','gg_yes','ng_no',],
    basketball: [...require('./lib/basketballPeriodMarkets').IDS,'basketball_rebounds_highest_under','basketball_winner','basketball_over','basketball_under',],
    hockey: ['hockey_shots_highest_under','hockey_winner','hockey_over','hockey_under',],
    handball: ['handball_winner','handball_over','handball_under',],
    volleyball: ['volleyball_winner','volleyball_over','volleyball_under','volleyball_sets_over','volleyball_sets_under',],
    tennis: ['tennis_winner','tennis_over','tennis_under',],
  };
  if (sport === 'all') return [...allowed];
  return (bySport[sport] || []).filter(id => allowed.has(id));
}

function telegramAiMergeTicketRequest(user, incoming) {
  const saved = user?.preferences?.builder || {};
  const inc = incoming || {};
  const merged = { ...saved, ...inc };
  const plan = getTelegramAiPlan(user);
  const requestedSports = normalizeSportScopes(Array.isArray(inc.sports)&&inc.sports.length?inc.sports:(inc.sport||merged.sports||merged.sport||'football'));
  const requestedSport=requestedSports.length===3?'all':(requestedSports.length===1?requestedSports[0]:'multi');
  merged.sports=requestedSports;merged.sport=requestedSport;
  const explicitBetTypes = Array.isArray(inc.betTypes) && inc.betTypes.length > 0;

  if (explicitBetTypes) {
    merged.betTypes = inc.betTypes;
  } else if (inc.sport) {
    // A fresh natural-language sport request must not inherit incompatible markets
    // from the previous ticket (e.g. football corners -> hockey).
    merged.betTypes=[...new Set(requestedSports.flatMap(sp=>telegramAiBetTypesForSport(plan.id,sp)))];
  } else if (!Array.isArray(merged.betTypes) || !merged.betTypes.length) {
    merged.betTypes=[...new Set(requestedSports.flatMap(sp=>telegramAiBetTypesForSport(plan.id,sp)))];
  }
  return merged;
}

async function buildTelegramAiTicket(user, request) {
  const plan = getTelegramAiPlan(user);
  const saved = user?.preferences?.builder || {};
  const merged = { ...saved, ...(request || {}) };
  // SAFE is a curated system ticket: prioritize Volleyball + Ice Hockey + Handball + Basketball,
  // regardless of the user's last Builder sport selection. It remains accessible
  // from the Best Picks button even on Free, while normal Builder sport limits stay unchanged.
  let sports = merged.safe
    ? ['tennis','volleyball','hockey','handball','basketball']
    : normalizeSportScopes(Array.isArray(merged.sports)&&merged.sports.length?merged.sports:(merged.sport||(plan.id==='free'?'football':'all')));
  if (!merged.safe) {
    const unavailable=sports.filter(sp=>!(plan.sports.includes(sp)||plan.sports.includes('all')));
    if(unavailable.length)return{locked:true,message:telegramAiUpgradeText(plan,`${unavailable.join(' + ')} tickets`)};
  }
  const sport=sports.length===5?'all':(sports.length===1?sports[0]:'multi');
  const targetOdds = merged.safe ? 5.00 : Number(merged.targetOdds || 10);
  if (!merged.safe && targetOdds > plan.maxTargetOdds) {
    return { locked: true, message: `${telegramAiUpgradeText(plan, `${targetOdds}x ticket building`)}\n\nYour current maximum target is ${plan.maxTargetOdds}x.` };
  }
  const minProbability = Math.min(95, Math.max(merged.safe ? 90 : 0, Number(merged.minProbability ?? (merged.safe ? 90 : 70))));
  const minEdge = Math.min(25, Math.max(-10, Number(merged.minEdge ?? 0)));
  const maxSelections = Math.min(plan.maxSelections, Math.max(1, Number(merged.maxSelections || plan.maxSelections)));
  const safeBetTypes = [
    'tennis_winner','tennis_over','tennis_under','tennis_handicap_home','tennis_handicap_away',
    'volleyball_winner','volleyball_over','volleyball_under','volleyball_sets_over','volleyball_sets_under',
    'hockey_winner','hockey_over','hockey_under',
    'handball_winner','handball_over','handball_under',
    'basketball_winner','basketball_over','basketball_under'
  ];
  const liveMode = normalizeLiveMode(merged.liveMode);
  const allowedBetTypes = new Set(merged.safe ? safeBetTypes : telegramAiAllowedBetIdsForPlan(plan.id));
  const sportBetTypes = new Set(merged.safe ? safeBetTypes : sports.flatMap(sp=>telegramAiBetTypesForSport(plan.id,sp)));
  let requestedBetTypes = merged.safe ? safeBetTypes : (Array.isArray(merged.betTypes)&&merged.betTypes.length?merged.betTypes.map(String):[...sportBetTypes]);
  let betTypes=requestedBetTypes.filter(id=>allowedBetTypes.has(id)&&sportBetTypes.has(id));
  // Basketball/Hockey only have three supported families. Old saved preferences could
  // contain a partial/corrupted list even though the Builder displayed “(3)”.
  // When all selected IDs are sport-compatible, normalize them to the canonical IDs.
  if (!isLateGameMode(liveMode) && sports.length===1 && sport === 'basketball' && betTypes.length && betTypes.every(id => id.startsWith('basketball_'))&&!betTypes.some(id=>require('./lib/basketballPeriodMarkets').IDS.includes(id))) {
    betTypes = telegramAiBetTypesForSport(plan.id, 'basketball');
  }
  if (!isLateGameMode(liveMode) && sports.length===1 && sport === 'hockey' && betTypes.length && betTypes.every(id => id.startsWith('hockey_'))) {
    betTypes = telegramAiBetTypesForSport(plan.id, 'hockey');
  }
  if(liveMode==='late_game')betTypes=betTypes.filter(id=>id!=='multi');
  if(liveMode==='late_game_winners')betTypes=[...sportBetTypes].filter(id=>allowedBetTypes.has(id)&&require('./lib/liveModel').MATCH_WINNERS.has(id));
  if (!betTypes.length) {
    return { error: `None of the selected bet types are compatible with ${sport === 'hockey' ? 'Ice Hockey' : sport}. Choose a compatible market or ask for the sport without specifying a bet type.` };
  }
  const prepared = await prepareAutoCandidatePool({
    sportScope: sports,
    minProbability,
    minEdge,
    leagues: null,
    betTypes,
    minMatchOdds: merged.safe ? null : merged.minMatchOdds,
    todayOnly: !!merged.todayOnly,
    liveMode,
    includeAllMarkets:!merged.safe&&plan.id==='elite'&&merged.includeAllMarkets!==false,
    winnerGapOnly:merged.winnerGapOnly===true,winnerGapMaxOne:merged.winnerGapMaxOne===true,winnerGapAboveEight:merged.winnerGapAboveEight===true,
  });
  const pool = prepared.candidates;
  if (!pool.length) {
    const d = prepared.diagnostics;
    console.warn(`[Telegram AI pool] sport=${sport} raw=${d.rawCandidates} afterToday=${d.afterTodayFilter} todayOnly=${!!merged.todayOnly} afterRedFlag=${d.afterRedFlag} afterOdds=${d.afterMaxOdds} minProb=${minProbability} minEdge=${minEdge} betTypes=${betTypes.join(',')}`);
    const todayPart = merged.todayOnly ? `, ${d.afterTodayFilter} playing today (WAT)` : '';
    let livePart = '';
    const ld = d.liveDiagnostics;
    if (ld) {
      livePart = ` Live board scrape returned ${ld.totalRows} rows.`;
      const fm = ld.footballModels;
      if (fm) {
        if (fm.reason === 'no_live_football_rows') livePart += ' No usable live football price rows were returned by SportyBet.';
        else if (fm.reason === 'all_live_fixtures_already_modeled') livePart += ' All live football fixtures already have a saved model — none passed your filters.';
        else if (fm.reason === 'no_live_football_rows') livePart += ' No live football rows were on the board for the selected markets.';
        else livePart += ` Live football modeling: ${Number(fm.added || 0)} of ${Number(fm.uncovered || 0)} uncovered fixtures modeled on demand.`;
      }
      const failedLive = Object.keys(ld.errors || {});
      if (failedLive.length) livePart += ` Live fetch failed for: ${failedLive.join(', ')}.`;
    }
    return { error: `No current SportyBet selections passed your ${merged.winnerGapMaxOne?'win odds gap ≤ 1.00 filter, ':merged.winnerGapAboveEight?'win odds gap > 8.00 filter, ':merged.winnerGapOnly?'win odds gap > 5.00 filter, ':''}${minProbability}% probability rule, ${minEdge} edge setting and red-flag protection. (Candidates: ${d.rawCandidates} raw${todayPart}, ${d.afterRedFlag} after red flags, ${d.afterMaxOdds} after minimum-odds filter.)${livePart}${betTypes.length===1&&betTypes[0]==='player_not_to_score'?' This market requires a current offered Not to Score selection and a SportyBet usual-lineup match.'+require('./lib/footballExtraMarkets').playerDiagnosticText(d.marketCoverage?.playerScorer):''}` };
  }
  const excludedTickets=request?.regenerate?new Set(user.ticketVariationHistory||[]):new Set();
  const closestFallbackMin=!merged.safe&&targetOdds>=100000?1000:null;
  const result = selectAutoBet(pool, {
    targetOdds: merged.safe ? 5.00 : targetOdds,
    maxSelections,
    trials: Number(process.env.TELEGRAM_AI_PICK_TRIALS || 1800),
    minQualityScore: 0,
    requirePositiveEV: false,
    closestFallbackMin,excludedTickets,
  });
  if (!result.selections.length) return {error:require('./lib/autoPicker').explainEmptyTicket({result,excludedTickets,closestFallbackMin,targetOdds,action:'Build Ticket'})||'I could not find a qualifying combination from the current SportyBet fixtures.'};
  if (merged.safe && (Number(result.combinedOdds) < 1.30 || Number(result.combinedOdds) > 5.00)) {
    return { error: 'No SAFE combination currently lands inside 1.30–5.00 while keeping every leg at 90%+.' };
  }
  // Live legs: re-validate against the current live board right before booking.
  // Suspended legs are dropped and the slip stats are recomputed on the survivors.
  let droppedLive = [];
  const liveLegs = result.selections.filter(x => x.live === true);
  if (liveLegs.length) {
    try {
      const check = await validateLiveSelections(liveLegs.map(x => ({
        eventId: x.eventId, marketId: x.marketId, outcomeId: x.outcomeId,
        specifier: x.specifier || null, sport: x.sport, quickCash:!!x.quickCash,lateGame:x.lateGame===true,betType:x.betType,
      })));
      droppedLive = check.dropped;
      if(isLateGameMode(liveMode)&&droppedLive.length)return {error:'A selection no longer qualifies for Late Game. Build a fresh ticket; no code was generated.',droppedLive};
      const current=new Map(check.valid.map(v=>[[String(v.eventId),String(v.marketId),String(v.outcomeId),String(v.specifier || '')].join('|'),v]));
      result.selections=result.selections.map(x=>x.live && current.has([String(x.eventId),String(x.marketId),String(x.outcomeId),String(x.specifier || '')].join('|'))?{...x,odds:current.get([String(x.eventId),String(x.marketId),String(x.outcomeId),String(x.specifier || '')].join('|')).odds}:x);
      result.combinedOdds=result.selections.reduce((n,x)=>n*Number(x.odds||1),1);
      if (check.valid.length !== liveLegs.length) {
        const validKeys = new Set(check.valid.map(v => [String(v.eventId), String(v.marketId), String(v.outcomeId), String(v.specifier || '')].join('|')));
        result.selections = result.selections.filter(x => x.live !== true || validKeys.has([String(x.eventId), String(x.marketId), String(x.outcomeId), String(x.specifier || '')].join('|')));
        if (!result.selections.length) {
          return { error: 'Every live selection was suspended or settled while I was building the ticket. Run the builder again for the latest live odds.', droppedLive };
        }
        result.combinedOdds = result.selections.reduce((acc, x) => acc * Number(x.odds || 1), 1);
        result.averageProbability = result.selections.reduce((acc, x) => acc + Number(x.probability || 0), 0) / result.selections.length;
        result.minimumProbability = Math.min(...result.selections.map(x => Number(x.probability || 0)));
        result.averageQualityScore = result.selections.reduce((acc, x) => acc + Number(x.qualityScore || 0), 0) / result.selections.length;
      }
    } catch (liveErr) {
      // Never book live legs we could not re-check.
      result.selections = result.selections.filter(x => x.live !== true);
      droppedLive = liveLegs.map(x => ({ ...x, dropReason: `live re-validation failed: ${liveErr.message}` }));
      if (!result.selections.length) {
        return { error: 'Live odds could not be re-validated right now. Try again in a few seconds.', droppedLive };
      }
      result.combinedOdds = result.selections.reduce((acc, x) => acc * Number(x.odds || 1), 1);
      result.averageProbability = result.selections.reduce((acc, x) => acc + Number(x.probability || 0), 0) / result.selections.length;
      result.minimumProbability = Math.min(...result.selections.map(x => Number(x.probability || 0)));
      result.averageQualityScore = result.selections.reduce((acc, x) => acc + Number(x.qualityScore || 0), 0) / result.selections.length;
    }
  }
  if (!merged.safe && Number(merged.minMatchOdds)>1 && result.selections.some(c=>Number(c.odds)<Number(merged.minMatchOdds))) return {error:'A selection fell below your minimum odds per match during revalidation. No code was booked; rebuild using current prices.'};
  if (!merged.safe && targetOdds>=100000) {
    const currentOdds=result.selections.reduce((n,c)=>n*Number(c.odds),1);
    if(currentOdds<1000)return {error:'The updated combined odds fell below the 1,000x fallback minimum. No code was booked.'};
    result.reachedTarget=currentOdds>=targetOdds;
  }
  if(request?.regenerate&&(user.ticketVariationHistory||[]).includes(require('./lib/ticketVariation').ticketSignature(result.selections)))return {error:'After checking current prices, this slip matches one you already received. Use Build Ticket to apply your current settings without the variation restriction.'};
  const booking = await bookBet(result.selections.map(x => ({ eventId:x.eventId, marketId:x.marketId, outcomeId:x.outcomeId, ...(x.specifier ? {specifier:x.specifier}: {}) })));
  return { result, booking, plan, droppedLive, request: { ...merged, sport, sports, targetOdds, minProbability, minEdge, maxSelections, betTypes, liveMode } };
}

function telegramAnalyzerSameFixture(leg, c) {
  if (leg.eventId && c.eventId) return String(leg.eventId) === String(c.eventId);
  const direct = analyzerTeamMatch(leg.home, c.home) && analyzerTeamMatch(leg.away, c.away);
  const reverse = analyzerTeamMatch(leg.home, c.away) && analyzerTeamMatch(leg.away, c.home);
  return direct || reverse;
}

function telegramAnalyzerReplacementFor(leg, candidates, minProbability) {
  return candidates
    .filter(c => telegramAnalyzerSameFixture(leg, c))
    .filter(c => Number(c.probability || 0) >= Number(minProbability || 0))
    .filter(passesRedFlagFilter)
    .sort((a,b) => {
      const p = Number(b.probability||0) - Number(a.probability||0); if (p) return p;
      const q = Number(b.qualityScore||0) - Number(a.qualityScore||0); if (q) return q;
      const e = Number(b.edge||0) - Number(a.edge||0); if (e) return e;
      return Number(a.odds||99) - Number(b.odds||99);
    })[0] || null;
}

async function analyzeTelegramAiCode(bookingCode, minProbability = 70, horizonDays = 14, replaceUnsupported = false, includeLive = false) {
  return withFreshSportyRequest(async()=>{
    horizonDays = Math.min(21, Math.max(7, Number(horizonDays) || 14));
    const analyzerHours = horizonDays * 24;
    const booking = await getBooking(bookingCode);
    const decodedRows = extractBookingOutcomes(booking).map(normalizeBookingLeg).filter(x => x.home || x.away || x.eventId);
    if (!decodedRows.length) throw new Error('The SportyBet code was found, but no selections could be read from it.');

    const decodedSports = decodedRows.map(x => analyzerNormText(x.sport)).filter(Boolean);
    let sportScope = 'all';
    if (decodedSports.length && decodedSports.every(x => x.includes('football') || x.includes('soccer'))) sportScope = 'football';
    else if (decodedSports.length && decodedSports.every(x => x.includes('basket'))) sportScope = 'basketball';
    else if (decodedSports.length && decodedSports.every(x => x.includes('hockey') || x.includes('ice hockey'))) sportScope = 'hockey';

    // Read current markets to match and replace selections from the submitted code.
    const sourceRows=decodedRows.map(leg=>({...leg,analyzerResolved:false}));

    // Read the supported market universe for the booking's sport. Live games
    // remain an explicit opt-in and use the same fresh request and model.
    const candidates=includeLive?await loadAutoCandidates({
      sportScope, minProbability:0, minEdge:-25, leagues:null, betTypes:null,
      marketHours:analyzerHours, marketMaxPages:2,
      requestedFixtures:sourceRows,includeAllMarkets:true,
      liveMode: includeLive ? 'both' : 'prematch'
    }):await require('./lib/analyzerCandidates').loadAnalyzerCandidates(sourceRows,{hours:analyzerHours,signal:sportyRequest()?.signal});;

    const analyzed = sourceRows.map((leg, index) => {
      const best=analyzerExactCandidate(leg,candidates);
      if (!best) {
        if (replaceUnsupported) {
          const replacement = telegramAnalyzerReplacementFor(leg, candidates, minProbability);
          if (replacement) {
            return {
              index, ...leg, supported:true, qualified:true, replaced:true,
              originalMarketDesc: leg.marketDesc, originalOutcomeDesc: leg.outcomeDesc, originalOdds: leg.odds,
              eventId:String(replacement.eventId||leg.eventId||''), marketId:String(replacement.marketId||''), outcomeId:String(replacement.outcomeId||''), specifier:replacement.specifier||null,
              sport:replacement.sport||leg.sport, home:replacement.home||leg.home, away:replacement.away||leg.away,
              outcomeDesc:replacement.outcomeDesc, marketDesc:replacement.marketDesc, odds:Number(replacement.odds||0),
              probability:Number(replacement.probability||0), edge:Number(replacement.edge||0), qualityScore:Number(replacement.qualityScore||0),
              replacementReason:'Unsupported imported market replaced with a current SportyBet market on the same fixture'
            };
          }
        }
        return { index, ...leg, supported:false, qualified:false, replaced:false,reason:require('./lib/analyzerCandidates').unscoredReason(leg,candidates,analyzerHours) };
      }
      return { index, ...leg,eventId:String(best.eventId),marketId:String(best.marketId),outcomeId:String(best.outcomeId),specifier:best.specifier||null,betType:best.betType,live:best.live===true,quickCash:best.quickCash===true, supported:true, qualified:Number(best.probability||0)>=minProbability, replaced:false, probability:Number(best.probability||0), edge:Number(best.edge||0), qualityScore:Number(best.qualityScore||0), sport:best.sport, home:best.home, away:best.away, outcomeDesc:leg.outcomeDesc||best.outcomeDesc, marketDesc:leg.marketDesc||best.marketDesc, odds:Number(leg.odds||best.odds||0),currentOdds:Number(best.odds),modelBasis:best.modelBasis||null,accuracyStatus:best.accuracyStatus||null,probabilitySource:best.probabilitySource||'',pushProbability:best.pushProbability??null,fullWinProbability:best.fullWinProbability??null,fairEquivalentProbability:best.fairEquivalentProbability??null };
    });
    return { bookingCode, analyzed, supported: analyzed.filter(x=>x.supported).length, qualified: analyzed.filter(x=>x.qualified).length, replaced: analyzed.filter(x=>x.replaced).length, unsupported: analyzed.filter(x=>!x.supported).length, total: analyzed.length, minProbability, replaceUnsupported:!!replaceUnsupported, cacheOnlyMarkets:false, includeLive:!!includeLive,dataSource:candidates.dataSource,dataFetchedAt:candidates.dataFetchedAt };
  });
}

function telegramAiAnalysisText(a) {
  const lines=[`🔎 MATCHDAY AI CODE ANALYSIS — ${a.bookingCode}`, `Scored: ${a.supported}/${a.total}`, `Qualified ≥ ${a.minProbability}%: ${a.qualified}/${a.total}`, ...(a.includeLive?['🔴 Live opt-in: ongoing in-play games were included'] : []), ...(a.replaceUnsupported?[`Replaced using current SportyBet markets: ${a.replaced||0}`]:[]), ''];
  a.analyzed.forEach((x,i)=>{
    const icon=x.replaced?'♻️':!x.supported?'⚪':x.qualified?'✅':'❌';
    lines.push(`${icon} ${i+1}. ${x.live===true?'🔴 LIVE ':''}${x.home||'Unknown'} vs ${x.away||'Unknown'}`);
    if (x.replaced) {
      lines.push(`   ORIGINAL: ${x.originalOutcomeDesc||x.originalMarketDesc||'Unsupported selection'}${x.originalOdds?` @ ${Number(x.originalOdds).toFixed(2)}`:''}`);
      lines.push(`   REPLACED → ${[x.marketDesc,x.outcomeDesc].filter(Boolean).join(' · ')||'Selection'}${x.odds?` @ ${Number(x.odds).toFixed(2)}`:''} | ${Number(x.probability).toFixed(1)}% | Q ${Number(x.qualityScore||0).toFixed(1)}`);
    } else {
      lines.push(`   ${[x.marketDesc,x.outcomeDesc].filter(Boolean).join(' · ')||'Selection'}${x.odds?` @ ${Number(x.odds).toFixed(2)}`:''}${x.supported?` | ${Number(x.probability).toFixed(1)}% | Q ${Number(x.qualityScore||0).toFixed(1)}`:' | NOT SCORED'}`);
    }
    if(x.supported&&Number(x.pushProbability)>0)lines.push(`   Full-stake refund: ${Number(x.pushProbability).toFixed(1)}%`);
  });
  if(a.analyzed.some(x=>x.modelBasis==='market_calibrated_poisson'))lines.push('Some scores are fitted to SportyBet prices, not independent statistical predictions.');
  if(a.analyzed.some(x=>x.accuracyStatus==='not_empirically_validated'))lines.push('Extended models use explicit settlement rules; predictive accuracy has not yet been validated against settled results.');
  lines.push('', '✅ = keep · ❌ = below threshold · ♻️ = same-fixture current-market replacement · ⚪ = unsupported/unresolved');
  lines.push('Replacement stays on the same fixture and uses current SportyBet markets.');
  return lines.join('\n');
}

async function sendTelegramAiLongMessage(chatId, text, options = {}) {
  const raw = String(text || '');
  if (raw.length <= 3900) return sendTelegramAiMessageTo(chatId, raw, options);
  const lines = raw.split('\n');
  const chunks = [];
  let current = '';
  for (const line of lines) {
    const next = current ? `${current}\n${line}` : line;
    if (next.length > 3900 && current) { chunks.push(current); current = line; }
    else current = next;
  }
  if (current) chunks.push(current);
  for (let i = 0; i < chunks.length; i++) {
    const opts = i === chunks.length - 1 ? options : {};
    await sendTelegramAiMessageTo(chatId, chunks[i], opts);
  }
}


async function matchdayLlmInterpret(user, message) {
  const apiKey=String(process.env.OPENAI_API_KEY||'').trim();
  if(!apiKey) return null;
  const model=String(process.env.OPENAI_MODEL||'gpt-5.6-luna').trim();
  const plan=getTelegramAiPlan(user);
  const llmLimit=Number(plan.dailyLlmMessages||0);
  const llmUsed=Number(user.llmMessagesUsed||0);
  if(llmLimit>0 && llmUsed>=llmLimit) return {quotaExceeded:true, limit:llmLimit, action:'chat', reply:''};
  user.llmMessagesUsed=llmUsed+1;
  const b=user.preferences?.builder||{};
  const allowed=telegramAiAllowedBetIdsForPlan(plan.id);
  const history=Array.isArray(user.llmHistory)?user.llmHistory.slice(-8):[];
  const instructions=`You are Matchday AI, a concise conversational assistant inside a Telegram sports analytics app.
Never invent fixtures, odds, booking codes, probabilities, results, or model data. The application engine—not you—retrieves and calculates those.
Interpret normal conversation into either a reply or an app action.
Current subscription: ${plan.name}. Allowed sports: ${plan.sports.join(', ')}. Allowed bet type IDs: ${allowed.join(', ')}.
Current builder settings: ${JSON.stringify(b)}.
Valid action values: chat, ticket, builder, plans, account, analyze.
For ticket actions, only set fields the user clearly requested; the app merges them with current settings.
Sport values: football, basketball, hockey, all. Do not bypass subscription restrictions. minMatchOdds is a lower bound for each selection; do not convert maximum-odds requests into a minimum. For 100,000x or higher, set targetOdds to 100000 when the user requests the 100,000x+ preset.
liveMode: set 'late_game_winners' for Late Game Winners Only, 'late_game' for Late Game with selected bet types, 'quick_cash' for Quick Cash; set 'live' only when the user clearly asks for live/in-play/ongoing matches, 'both' when they ask for live plus prematch together; otherwise null (keep the user's current setting).
Basketball first-half total points IDs: basketball_first_half_over, basketball_first_half_under. Basketball first-quarter total points IDs: basketball_first_quarter_over, basketball_first_quarter_under. Use these exact period IDs when requested.
Bet IDs: ${require('./lib/footballExtraMarkets').SPECIAL_TYPES.map(([id])=>id).join(', ')}, home_away_under45, dc_under45, home_win, draw, away_win, oneup, corners_over, corners_under, first_half_home_team_corners, first_half_away_team_corners, dc_1x, dc_x2, dnb, over05, home_over05, away_over05, home_under45, away_under45, over15, under45, over25, under25, gg_yes, ng_no, ah_0, ah_plus025, ah_minus025, basketball_winner, basketball_over, basketball_under, basketball_handicap_home, basketball_handicap_away, hockey_winner, hockey_over, hockey_under, hockey_handicap_home, hockey_handicap_away.
If the user asks to build/rebuild/replace/remove selections but the requested transformation cannot be safely represented by these parameters, explain what can be changed and ask one concise question instead of pretending it was done.
If discussing betting, do not promise wins or guaranteed profit.`;
  const input=[
    ...history.map(x=>({role:x.role==='assistant'?'assistant':'user',content:String(x.content||'')})),
    {role:'user',content:String(message)}
  ];
  const body={
    model,
    instructions,
    input,
    store:false,
    max_output_tokens:500,
    text:{format:{
      type:'json_schema',
      name:'matchday_router',
      strict:true,
      schema:{
        type:'object',
        additionalProperties:false,
        properties:{
          action:{type:'string',enum:['chat','ticket','builder','plans','account','analyze']},
          reply:{type:'string'},
          targetOdds:{type:['number','null']},
          sport:{type:['string','null'],enum:['football','basketball','hockey','all',null]},
          minProbability:{type:['number','null'],minimum:0,maximum:100},
          minMatchOdds:{type:['number','null']},
          minEdge:{type:['number','null']},
          maxSelections:{type:['integer','null']},
          safe:{type:['boolean','null']},
          todayOnly:{type:['boolean','null']},
          liveMode:{type:['string','null'],enum:['prematch','live','both','quick_cash','late_game','late_game_winners',null]},
          betTypes:{type:['array','null'],items:{type:'string'}},
          bookingCode:{type:['string','null']}
        },
        required:['action','reply','targetOdds','sport','minProbability','minMatchOdds','minEdge','maxSelections','safe','todayOnly','liveMode','betTypes','bookingCode']
      }
    }}
  };
  try{
    const r=await fetch('https://api.openai.com/v1/responses',{
      method:'POST',
      headers:{'content-type':'application/json','authorization':`Bearer ${apiKey}`},
      body:JSON.stringify(body),
      signal:AbortSignal.timeout(20000)
    });
    if(!r.ok){const t=await r.text();throw new Error(`OpenAI ${r.status}: ${t.slice(0,180)}`)}
    const data=await r.json();
    let outText=data.output_text;
    if(!outText){
      for(const item of data.output||[]) for(const c of item.content||[]) if(c.type==='output_text'&&c.text){outText=c.text;break}
    }
    const parsed=JSON.parse(outText||'{}');
    user.llmHistory=[...history,{role:'user',content:String(message)},{role:'assistant',content:String(parsed.reply||'')}].slice(-10);
    return parsed;
  }catch(e){
    console.error('Matchday LLM error:',e.message);
    return null;
  }
}

function llmTicketIntent(x){
  const out={intent:'ticket'};
  for(const k of ['targetOdds','sport','sports','minProbability','minMatchOdds','minEdge','maxSelections','safe','betTypes','todayOnly','liveMode']){
    if(x[k]!==null&&x[k]!==undefined) out[k]=x[k];
  }
  return out;
}

async function handleTelegramAiUpdate(update) {
  const callback = update?.callback_query;
  const msg = callback?.message || update?.message;
  if (!msg?.chat?.id) return;
  const chatId = msg.chat.id;
  const from = callback?.from || msg.from || {};
  const redis = await getRedis();
  let user = await getTelegramAiUser(redis, from.id || chatId, from);
  let text = String(msg.text || '').trim();
  let callbackAction = null;

  if(callback?.data==='builder:same-match'||/^\/betbuilder(?:@\w+)?$/i.test(text)){
    if(callback)await telegramAiRequest('answerCallbackQuery',{callback_query_id:callback.id}).catch(()=>{});
    const plan=getTelegramAiPlan(user),settings=user.preferences.builder;
    if(plan.id==='free')return sendTelegramAiMessageTo(chatId,telegramAiUpgradeText(plan,'same-match Bet Builder markets'),{reply_markup:telegramAiPlanKeyboard()});
    if(!telegramAiHasTicketCredit(user))return sendTelegramAiMessageTo(chatId,'Your daily ticket allowance is used up.',{reply_markup:telegramAiTicketLimitKeyboard(user)});
    try{
      const p=await withPublicSportyRequest(()=>prepareBetBuilderPreview({...settings,highestOdds:true,allowedBetTypes:(settings.betTypes||[]).filter(t=>telegramAiBetTypesForSport(plan.id,'football').includes(t)),maxSelections:Math.min(settings.maxSelections,plan.maxSelections)}));
      if(!p.builders.length)return sendTelegramAiMessageTo(chatId,p.attempts?'SportyBet returned no valid combination prices for the groups checked.':'No compatible football group met your probability floor and filters.');
      const builder=require('./lib/betBuilderPreview');
      const groups=p.builders.map(b=>b.bookingSelection);
      if(!builder.validBookingSelections(groups))return sendTelegramAiMessageTo(chatId,'SportyBet priced the groups but did not supply bookable market IDs.');
      const booking=await builder.bookGroups(groups,{bookBet,getBooking});
      const use=await consumeTelegramAiUsage(redis,user,'ticket');
      await saveTelegramAiUser(redis,{...use.user,lastBookingCode:booking.shareCode}).catch(()=>{});
      const lines=p.builders.map((b,i)=>[String(i+1)+'. '+b.home+' vs '+b.away,...b.selections.map(c=>c.pick+' · '+c.modelProbability.toFixed(1)+'% model'), 'Joint lower bound if model probabilities hold: '+b.modelLowerBound.toFixed(1)+'%', 'SportyBet group odds: '+b.odds.toFixed(2)].join('\n'));
      return sendTelegramAiLongMessage(chatId,'BET BUILDER MULTI · '+p.combinedOdds.toFixed(2)+'x quoted'+(p.targetReached===false?' (below target)':'')+'\n\n'+lines.join('\n\n')+'\n\nBooking code: '+booking.shareCode+(booking.shareURL?'\n'+booking.shareURL:''),{reply_markup:telegramAiBuilderKeyboard(user)});
    }catch(error){return sendTelegramAiMessageTo(chatId,error.code==='BET_BUILDER_BUSY'?error.message:error.bookingOutcomeUnknown?'SportyBet did not confirm the grouped slip. No verified code is available.':'Could not price or book the Bet Builder slip with SportyBet.');}
  }

  if (callback) {
    await telegramAiRequest('answerCallbackQuery', { callback_query_id: callback.id }).catch(()=>{});
    const d = String(callback.data || '');

    if (d === 'action:home') text = '/start';
    else if (d === 'action:rollover') {
      const status=await virtualRollOverStatus().catch(()=> 'Roll Over status is temporarily unavailable.');
      return sendTelegramAiMessageTo(chatId,status,{reply_markup:telegramAiMainKeyboard(user)});
    }
    else if (d === 'action:builder') {
      return sendTelegramAiMessageTo(chatId, telegramAiBuilderSummary(user), { reply_markup: telegramAiBuilderKeyboard(user) });
    }
    else if (d === 'builder:sport') return sendTelegramAiMessageTo(chatId, '🏟 Select any 1, 2 or 3 sports for this ticket. Tap each sport to toggle it, then tap Done:', { reply_markup: telegramAiSportKeyboard(user) });
    else if (d === 'builder:target') return sendTelegramAiMessageTo(chatId, `🎯 Select target combined odds.\nYour ${getTelegramAiPlan(user).name} maximum is ${getTelegramAiPlan(user).maxTargetOdds}x.`, { reply_markup: telegramAiTargetKeyboard(user) });
    else if (d === 'builder:prob') return sendTelegramAiMessageTo(chatId, '📈 Select the minimum model/fair probability required for every leg:', { reply_markup: telegramAiProbabilityKeyboard() });
    else if (['builder:minodd','builder:maxodd'].includes(d)) return sendTelegramAiMessageTo(chatId, '💰 Select the minimum SportyBet odds required for any individual match:', { reply_markup: telegramAiMinOddKeyboard() });
    else if (d === 'builder:edge') return sendTelegramAiMessageTo(chatId, '📊 Select the minimum football probability edge. Negative values allow more candidates; positive values demand model value over price:', { reply_markup: telegramAiEdgeKeyboard() });
    else if (d === 'builder:maxgames') return sendTelegramAiMessageTo(chatId, '🔢 Select the maximum number of games the builder can use:', { reply_markup: telegramAiMaxGamesKeyboard(user) });
    else if(d==='builder:gapaboveeight'){user.preferences.builder.winnerGapAboveEight=!user.preferences.builder.winnerGapAboveEight;if(user.preferences.builder.winnerGapAboveEight){user.preferences.builder.winnerGapOnly=false;user.preferences.builder.winnerGapMaxOne=false;}await saveTelegramAiUser(redis,user);return sendTelegramAiMessageTo(chatId,telegramAiBuilderSummary(user),{reply_markup:telegramAiBuilderKeyboard(user)});}
    else if(d==='builder:gapmaxone'){user.preferences.builder.winnerGapMaxOne=!user.preferences.builder.winnerGapMaxOne;if(user.preferences.builder.winnerGapMaxOne){user.preferences.builder.winnerGapOnly=false;user.preferences.builder.winnerGapAboveEight=false;}await saveTelegramAiUser(redis,user);return sendTelegramAiMessageTo(chatId,telegramAiBuilderSummary(user),{reply_markup:telegramAiBuilderKeyboard(user)});}
    else if(d==='builder:gap'){user.preferences.builder.winnerGapOnly=!user.preferences.builder.winnerGapOnly;if(user.preferences.builder.winnerGapOnly){user.preferences.builder.winnerGapMaxOne=false;user.preferences.builder.winnerGapAboveEight=false;}await saveTelegramAiUser(redis,user);return sendTelegramAiMessageTo(chatId,telegramAiBuilderSummary(user),{reply_markup:telegramAiBuilderKeyboard(user)});}
    else if (d === 'builder:today') { user.preferences.builder.todayOnly=!user.preferences.builder.todayOnly; await saveTelegramAiUser(redis,user); return sendTelegramAiMessageTo(chatId,telegramAiBuilderSummary(user),{reply_markup:telegramAiBuilderKeyboard(user)}); }
    else if (d === 'builder:live') {
      return sendTelegramAiMessageTo(chatId,'Choose match status:',{reply_markup:require('./lib/telegramAiBot').builderLiveKeyboard(user)});
    }
    else if (d.startsWith('set:live:')) {
      const mode=d.slice('set:live:'.length);
      if(!Object.hasOwn(require('./lib/telegramAiBot').BUILDER_LIVE_MODES,mode))return;
      user.preferences.builder.liveMode=mode;
      await saveTelegramAiUser(redis,user);
      return sendTelegramAiMessageTo(chatId,telegramAiBuilderSummary(user),{reply_markup:telegramAiBuilderKeyboard(user)});
    }
    else if(d==='builder:extra'){if(getTelegramAiPlan(user).id!=='elite')return sendTelegramAiMessageTo(chatId,'Additional markets require Elite.',{reply_markup:telegramAiPlanKeyboard()});user.preferences.builder.includeAllMarkets=user.preferences.builder.includeAllMarkets===false;await saveTelegramAiUser(redis,user);return sendTelegramAiMessageTo(chatId,telegramAiBuilderSummary(user),{reply_markup:telegramAiBuilderKeyboard(user)});}
    else if (d === 'builder:markets') return sendTelegramAiMessageTo(chatId, '🎲 Select the exact bet types the Auto Builder may use. Tap a market to toggle it:', { reply_markup: telegramAiMarketsKeyboard(user) });
    else if (d === 'builder:build') callbackAction = 'build';
    else if (d === 'builder:safe' || d === 'ticket:safe') callbackAction = 'safe';
    else if (d.startsWith('ticket:')) { user.preferences.builder.targetOdds = Number(d.split(':')[1]) || 10; await saveTelegramAiUser(redis,user); callbackAction='build'; }
    else if (d === 'action:plans') text = '/plans';
    else if (d === 'action:account') text = '/account';
    else if (d === 'action:help') {
      return sendTelegramAiLongMessage(chatId, plot207TelegramHelpText(getTelegramAiPlan(user)), { reply_markup: telegramAiMainKeyboard() });
    }
    else if (d === 'action:dailycodes') {
      const plan = getTelegramAiPlan(user);
      const dateKey = fixtureDateKeyInTimeZone(new Date(), 'Africa/Lagos');
      const snapshot = await loadTelegramDailyCodes(redis, dateKey);
      return sendTelegramAiMessageTo(chatId, telegramDailyCodesText(snapshot, plan), { reply_markup: telegramAiMainKeyboard() });
    }
    else if (d === 'action:copy') text = 'copy rankings';
    else if (d === 'action:analyze') {
      const plan = getTelegramAiPlan(user);
      if (plan.dailyAnalyzes <= 0) return sendTelegramAiMessageTo(chatId, telegramAiUpgradeText(plan,'SportyBet code analysis'), { reply_markup: telegramAiPlanKeyboard() });
      return sendTelegramAiMessageTo(chatId, telegramAiAnalyzerSummary(user), { reply_markup: telegramAiAnalyzerKeyboard(user) });
    }
    else if (d === 'analyzer:prob') return sendTelegramAiMessageTo(chatId, '📈 Choose the probability threshold used to KEEP selections:', { reply_markup: telegramAiAnalyzerProbKeyboard() });
    else if (d === 'analyzer:live') {
      user.preferences.analyzer.includeLive=!user.preferences.analyzer.includeLive;
      await saveTelegramAiUser(redis,user);
      const on=user.preferences.analyzer.includeLive;
      return sendTelegramAiMessageTo(chatId,`${on?'🔴 Live opt-in ON: selections at least halfway through and currently winning are also scored.':'🟢 Live opt-in OFF: only upcoming fixtures are used for analysis.'}\n\n${telegramAiAnalyzerSummary(user)}`,{reply_markup:telegramAiAnalyzerKeyboard(user)});
    }
    else if (d === 'analyzer:horizon') return sendTelegramAiMessageTo(chatId, '📅 How far ahead should Matchday search for fixtures in the imported code?', { reply_markup: telegramAiAnalyzerHorizonKeyboard() });
    else if(d==='analyzer:split'){
      return sendTelegramAiMessageTo(chatId,'Choose the number of separate tickets (1–10). Example: 50 matches ÷ 5 tickets = 10 matches per ticket. Ranked by model probability, highest first; unscored matches stay at the end. All original selections are retained. Each generated code uses one ticket credit. SportyBet prices may change before booking.',{reply_markup:{inline_keyboard:[...[1,2,3,4,5].map((n,i)=>[{text:String(n),callback_data:'analyzer:split:'+n},{text:String(n+5),callback_data:'analyzer:split:'+(n+5)}]),[{text:'Back',callback_data:'action:analyze'}]]}});
    }
    else if(d.startsWith('analyzer:split:')){
      try{
       await sendTelegramAiMessageTo(chatId,'Splitting the original ticket and generating separate codes…');
       const result=await require('./lib/telegramSplitTicket').splitAnalyzedTicket(user,redis,Number(d.split(':')[2]),{getPlan:getTelegramAiPlan,hasCredit:telegramAiHasTicketCredit,analyze:analyzeTelegramAiCode,book:bookBet,consume:consumeTelegramAiUsage});user=result.user;
       const text=result.groups.map(g=>`Part ${g.index} · ${g.selections.length} matches · original odds ${g.combinedOdds.toFixed(2)}\n${g.booking?.shareCode||'Code not confirmed'}${g.booking?.shareURL?'\n'+g.booking.shareURL:''}${g.unscored?'\n'+g.unscored+' unscored matches retained':''}`).join('\n\n');
       return sendTelegramAiLongMessage(chatId,text+(result.error?'\n\n'+result.error:'')+'\n\nOriginal matches, markets and selections retained. Booking prices may change.',{reply_markup:telegramAiAnalyzerAnalysisKeyboard(false)});
      }catch(error){return sendTelegramAiMessageTo(chatId,'Could not split the ticket: '+error.message);}
    }
    else if(d==='analyzer:generate:last'){
      try{
        const generated=await require('./lib/telegramAnalyzedTicket').generateAnalyzedTicket(user,redis,{getPlan:getTelegramAiPlan,hasCredit:telegramAiHasTicketCredit,analyze:analyzeTelegramAiCode,book:bookBet,consume:consumeTelegramAiUsage,save:saveTelegramAiUser});user=generated.user;
        return sendTelegramAiMessageTo(chatId,`SportyBet code: ${generated.booking.shareCode}\nOdds: ${generated.combinedOdds.toFixed(2)}`,{reply_markup:telegramAiAnalyzerAnalysisKeyboard(Number(generated.analysis.unsupported)>0)});
      }catch(error){return sendTelegramAiMessageTo(chatId,`Could not generate the analyzed ticket: ${error.message}`);}
    }
    else if (d === 'analyzer:replace:last') {
      const last=user.lastAnalyzerRequest;
      if(!last?.bookingCode)return sendTelegramAiMessageTo(chatId,'There is no recent analysis to repair. Analyze a booking code first.',{reply_markup:telegramAiAnalyzerKeyboard(user)});
      await sendTelegramAiMessageTo(chatId,`♻️ Checking current SportyBet markets for same-fixture replacements in ${last.bookingCode}…`);
      try{
        const repaired=await analyzeTelegramAiCode(last.bookingCode,last.minProbability,last.horizonDays,true,!!last.includeLive);
        user.lastAnalyzerRequest={...last,replaceUnsupported:true,repairedAt:new Date().toISOString()};await saveTelegramAiUser(redis,user);
        return sendTelegramAiLongMessage(chatId,telegramAiAnalysisText(repaired),{reply_markup:telegramAiAnalyzerAnalysisKeyboard(false)});
      }catch(e){return sendTelegramAiMessageTo(chatId,`⚠️ I could not replace the unsupported selections: ${e.message}`,{reply_markup:telegramAiAnalyzerKeyboard(user)})}
    }
    else if (d === 'analyzer:enter') return sendTelegramAiMessageTo(chatId, `⌨️ Send the SportyBet booking code now.\n\nCurrent analyzer: ≥ ${user.preferences.analyzer.minProbability}% · ${user.preferences.analyzer.horizonDays} days · ${user.preferences.analyzer.includeLive ? '🔴 live games included' : 'prematch only'}\n\nUnsupported selections will be shown first. Nothing is replaced unless you tap ♻️ Replace Unsupported after the analysis.\nExample: RKT1JT`);
    else if (d.startsWith('sporttoggle:')) {
      const id=d.split(':')[1];
      const plan=getTelegramAiPlan(user);
      const allSports=['football','basketball','hockey','handball','volleyball','tennis'];
      const unlocked=allSports.filter(sp=>plan.sports.includes(sp)||plan.sports.includes('all'));
      const selected=new Set(Array.isArray(user.preferences.builder.sports)?user.preferences.builder.sports:['football']);

      if(id==='all'){
        const allSelected=unlocked.length>0&&unlocked.every(sp=>selected.has(sp));
        selected.clear();
        if(allSelected) selected.add(unlocked[0]||'football');
        else unlocked.forEach(sp=>selected.add(sp));
      } else {
        if(!unlocked.includes(id)) return sendTelegramAiMessageTo(chatId,telegramAiUpgradeText(plan,`${id} tickets`),{reply_markup:telegramAiPlanKeyboard()});
        if(selected.has(id)){if(selected.size>1)selected.delete(id);}else selected.add(id);
      }

      user.preferences.builder.sports=[...selected];
      user.preferences.builder.sport=user.preferences.builder.sports.length===allSports.length?'all':(user.preferences.builder.sports.length===1?user.preferences.builder.sports[0]:'multi');
      const compatible=[...new Set(user.preferences.builder.sports.flatMap(sp=>telegramAiBetTypesForSport(plan.id,sp)))];
      const current=(user.preferences.builder.betTypes||[]).filter(x=>compatible.includes(x));
      user.preferences.builder.betTypes=current.length?current:compatible;
      await saveTelegramAiUser(redis,user);
      return sendTelegramAiMessageTo(chatId,'🏟 Select one or more unlocked sports, or use Select All:',{reply_markup:telegramAiSportKeyboard(user)});
    }
    else if (d.startsWith('set:sport:')) {
      const nextSport=d.split(':')[2];
      const plan=getTelegramAiPlan(user);
      const allSports=['football','basketball','hockey','handball','volleyball','tennis'];
      const unlocked=allSports.filter(sp=>plan.sports.includes(sp)||plan.sports.includes('all'));
      user.preferences.builder.sport=nextSport;
      user.preferences.builder.sports=nextSport==='all'?unlocked:[nextSport];
      const compatible=telegramAiBetTypesForSport(plan.id,nextSport);
      const current=(user.preferences.builder.betTypes||[]).filter(id=>compatible.includes(id));
      if(!current.length) user.preferences.builder.betTypes=compatible;
      await saveTelegramAiUser(redis,user);
      return sendTelegramAiMessageTo(chatId,telegramAiBuilderSummary(user),{reply_markup:telegramAiBuilderKeyboard(user)});
    }
    else if (d.startsWith('set:target:')) { user.preferences.builder.targetOdds=Number(d.split(':')[2]); user.preferences.builder.safe=false; await saveTelegramAiUser(redis,user); return sendTelegramAiMessageTo(chatId,telegramAiBuilderSummary(user),{reply_markup:telegramAiBuilderKeyboard(user)}); }
    else if (d.startsWith('set:prob:')) { user.preferences.builder.minProbability=Number(d.split(':')[2]); await saveTelegramAiUser(redis,user); return sendTelegramAiMessageTo(chatId,telegramAiBuilderSummary(user),{reply_markup:telegramAiBuilderKeyboard(user)}); }
    else if (d.startsWith('set:minodd:')) { const v=d.split(':')[2]; user.preferences.builder.minMatchOdds=v==='none'?null:Number(v); await saveTelegramAiUser(redis,user); return sendTelegramAiMessageTo(chatId,telegramAiBuilderSummary(user),{reply_markup:telegramAiBuilderKeyboard(user)}); }
    else if (d.startsWith('set:edge:')) { user.preferences.builder.minEdge=Number(d.split(':')[2]); await saveTelegramAiUser(redis,user); return sendTelegramAiMessageTo(chatId,telegramAiBuilderSummary(user),{reply_markup:telegramAiBuilderKeyboard(user)}); }
    else if (d.startsWith('set:maxgames:')) { user.preferences.builder.maxSelections=Number(d.split(':')[2]); await saveTelegramAiUser(redis,user); return sendTelegramAiMessageTo(chatId,telegramAiBuilderSummary(user),{reply_markup:telegramAiBuilderKeyboard(user)}); }
    else if (d.startsWith('set:anprob:')) { user.preferences.analyzer.minProbability=Number(d.split(':')[2]); await saveTelegramAiUser(redis,user); return sendTelegramAiMessageTo(chatId,telegramAiAnalyzerSummary(user),{reply_markup:telegramAiAnalyzerKeyboard(user)}); }
    else if (d.startsWith('set:horizon:')) { user.preferences.analyzer.horizonDays=Number(d.split(':')[2]); await saveTelegramAiUser(redis,user); return sendTelegramAiMessageTo(chatId,telegramAiAnalyzerSummary(user),{reply_markup:telegramAiAnalyzerKeyboard(user)}); }
    else if (d.startsWith('market:')) {
      const id=d.slice('market:'.length);
      const allowed=new Set(telegramAiAllowedBetIdsForPlan(getTelegramAiPlan(user).id));
      if(!allowed.has(id)) return sendTelegramAiMessageTo(chatId,telegramAiUpgradeText(getTelegramAiPlan(user),'this bet type'),{reply_markup:telegramAiPlanKeyboard()});
      const set=new Set((user.preferences.builder.betTypes||[]).filter(x=>allowed.has(x)));
      if(set.has(id))set.delete(id);else set.add(id); user.preferences.builder.betTypes=[...set]; await saveTelegramAiUser(redis,user);
      return sendTelegramAiMessageTo(chatId,'🎲 Bet types updated. Continue selecting or tap Done.',{reply_markup:telegramAiMarketsKeyboard(user)});
    }
    else if (d === 'markets:all') { user.preferences.builder.betTypes=[...telegramAiAllowedBetIdsForPlan(getTelegramAiPlan(user).id)]; await saveTelegramAiUser(redis,user); return sendTelegramAiMessageTo(chatId,'✅ All bet types available on your plan selected.',{reply_markup:telegramAiMarketsKeyboard(user)}); }
    else if (d === 'markets:special') {
      const plan=getTelegramAiPlan(user);
      const allowed=new Set(telegramAiAllowedBetIdsForPlan(plan.id));
      const specials=TELEGRAM_SPECIAL_BET_IDS.filter(id=>allowed.has(id));
      if(!specials.length) return sendTelegramAiMessageTo(chatId,telegramAiUpgradeText(plan,'Special bet types (Over/Under 2.5, Correct Score, sport handicaps)'),{reply_markup:telegramAiPlanKeyboard()});
      const set=new Set((user.preferences.builder.betTypes||[]).filter(x=>allowed.has(x)));
      const allOn=specials.every(id=>set.has(id));
      if(allOn) specials.forEach(id=>set.delete(id)); else specials.forEach(id=>set.add(id));
      user.preferences.builder.betTypes=[...set];
      await saveTelegramAiUser(redis,user);
      return sendTelegramAiMessageTo(chatId,allOn
        ?'✨ Special bet types removed (Over/Under 2.5, Correct Score, Basketball/Ice Hockey/Handball/Volleyball handicaps).'
        :'✨ Special bet types added: Over 2.5, Under 2.5, Correct Score and Basketball/Ice Hockey/Handball/Volleyball handicaps — all scored with the Matchday probability model.',{reply_markup:telegramAiMarketsKeyboard(user)});
    }
    else if (d === 'markets:clear') { user.preferences.builder.betTypes=[]; await saveTelegramAiUser(redis,user); return sendTelegramAiMessageTo(chatId,'🧹 All markets cleared. Select at least one market before building.',{reply_markup:telegramAiMarketsKeyboard(user)}); }
    else if (d === 'result:rebuild') callbackAction='rebuild';
    else if (d === 'result:safer') callbackAction='safer';
    else if (d.startsWith('locked:')) return sendTelegramAiMessageTo(chatId,telegramAiUpgradeText(getTelegramAiPlan(user),'this Auto Builder option'),{reply_markup:telegramAiPlanKeyboard()});
    else if (d.startsWith('extra:')) {
      const packPlan=d.split(':')[1],current=getTelegramAiPlan(user);
      if(current.id!==packPlan||!['pro','elite'].includes(packPlan))return sendTelegramAiMessageTo(chatId,'Extra ticket packs require an active matching Pro or Elite subscription.',{reply_markup:telegramAiPlanKeyboard(user)});
      const pack=packPlan==='elite'?{count:75,price:'₦10,000'}:{count:25,price:'₦2,500'};
      const admins=[...telegramAiAdminIds()];
      if(!admins.length)return sendTelegramAiMessageTo(chatId,'⚠️ Payment contact is temporarily unavailable. Please try again later.');
      const msg=['🎟️ EXTRA AI TICKET REQUEST','',`Plan: ${current.name}`,`Pack: +${pack.count} tickets`,`Amount: ${pack.price}`,`Customer: ${from.first_name||user.firstName||'Customer'}`,`Username: ${from.username?'@'+from.username:'No username'}`,`Telegram ID: ${from.id}`,'','Confirm payment, then press the button below or use:',`/addtickets ${from.id} ${pack.count}`].join('\n');
      let delivered=0;for(const aid of admins){try{await sendTelegramAiMessageTo(aid,msg,{reply_markup:{inline_keyboard:[[{text:`✅ Add +${pack.count} Tickets`,callback_data:`adminaddtickets:${from.id}:${pack.count}`}]]}});delivered++}catch(e){console.error('Extra-ticket admin notification:',e.message)}}
      if(!delivered)return sendTelegramAiMessageTo(chatId,'⚠️ I could not reach the payment administrator. Please try again shortly.');
      return sendTelegramAiMessageTo(chatId,`✅ Request sent. ${pack.price} for +${pack.count} AI tickets. Tickets are added after payment confirmation and expire with your current subscription.`,{reply_markup:telegramAiMainKeyboard()});
    }
    else if (d.startsWith('plan:')) {
      const chosen=d.split(':')[1];
      if(!['pro','elite'].includes(chosen)) return sendTelegramAiMessageTo(chatId,'Unknown subscription plan.',{reply_markup:telegramAiPlanKeyboard()});
      const planName=chosen==='elite'?'ELITE':'PRO';
      const price=chosen==='elite'?'₦20,000':'₦5,000';
      const username=from.username?`@${from.username}`:'No Telegram username';
      const firstName=from.first_name||user.firstName||'Customer';
      const admins=[...telegramAiAdminIds()];
      if(!admins.length) {
        return sendTelegramAiMessageTo(chatId,'⚠️ Payment contact is temporarily unavailable. Please try again later.',{reply_markup:telegramAiPlanKeyboard()});
      }
      const adminMessage=[
        '💳 NEW MATCHDAY AI PAYMENT REQUEST','',
        `Plan: ${planName}`,
        `Amount: ${price}`,
        `Customer: ${firstName}`,
        `Username: ${username}`,
        `Telegram ID: ${from.id}`,'',
        'The customer selected this plan and is waiting for bank account/payment instructions.','',
        `After confirming payment, activate with:`,
        `/activate ${from.id} ${chosen} 30`
      ].join('\n');
      let delivered=0;
      for(const adminId of admins){
        try{
          await sendTelegramAiMessageTo(adminId,adminMessage,{
            reply_markup:{inline_keyboard:[
              [{text:'💬 Open Customer Chat',url:`tg://user?id=${from.id}`}],
              [{text:`✅ Activate ${planName} 30 Days`,callback_data:`adminactivate:${from.id}:${chosen}:30`}]
            ]}
          });
          delivered++;
        }catch(e){ console.error('Telegram AI payment admin notification failed:',adminId,e.message); }
      }
      if(!delivered) return sendTelegramAiMessageTo(chatId,'⚠️ I could not reach the payment administrator. Please try again shortly.',{reply_markup:telegramAiPlanKeyboard()});
      return sendTelegramAiMessageTo(chatId,[
        `✅ ${planName} payment request sent to the administrator.`,
        '',
        `Plan: ${planName}`,
        `Amount: ${price}`,
        `Your Telegram ID: ${from.id}`,
        '',
        'The administrator will contact you in Telegram with the account/payment details. Do not send payment to account details from anyone else claiming to be Matchday AI.'
      ].join('\n'),{reply_markup:{inline_keyboard:[[{text:'⬅️ Plans',callback_data:'action:plans'}],[{text:'🏠 Home',callback_data:'action:home'}]]}});
    }
    else if (d.startsWith('adminaddtickets:')) {
      if(!telegramAiIsAdmin(from.id))return sendTelegramAiMessageTo(chatId,'Unauthorized.');
      const [,target,countRaw]=d.split(':'),count=Math.max(1,parseInt(countRaw,10)||0);
      const u=await addTelegramAiExtraTickets(redis,target,count);
      await sendTelegramAiMessageTo(chatId,`✅ Added +${count} AI tickets to ${target}. Balance: ${Number(u.extraTickets||0)}.`);
      try{await sendTelegramAiMessageTo(target,`🎟️ Payment confirmed. +${count} extra AI tickets added.\nBalance: ${Number(u.extraTickets||0)}.`,{reply_markup:telegramAiMainKeyboard()})}catch{}
      return;
    }
    else if (d.startsWith('adminactivate:')) {
      if(!telegramAiIsAdmin(from.id)) return sendTelegramAiMessageTo(chatId,'⛔ Admin only.');
      const parts=d.split(':'),target=parts[1],planId=parts[2],days=Math.max(1,Math.min(365,Number(parts[3]||30)));
      if(!/^\d+$/.test(target)||!['pro','elite'].includes(planId)) return sendTelegramAiMessageTo(chatId,'⚠️ Invalid activation request.');
      await activateTelegramAiPlan(redis,target,planId,days);
      await sendTelegramAiMessageTo(chatId,`✅ Activated ${planId.toUpperCase()} for Telegram user ${target} for ${days} days.`);
      await sendTelegramAiMessageTo(target,`🎉 Payment confirmed. Your Matchday AI account is now ${planId.toUpperCase()} for ${days} days.`,{reply_markup:telegramAiMainKeyboard()}).catch(()=>{});
      return;
    }
  }

  const addTicketsCmd=text.match(/^\/addtickets\s+(\d+)\s+(\d+)$/i);
  if(addTicketsCmd&&telegramAiIsAdmin(from.id)){const target=addTicketsCmd[1],count=Math.max(1,parseInt(addTicketsCmd[2],10)||0),u=await addTelegramAiExtraTickets(redis,target,count);await sendTelegramAiMessageTo(chatId,`✅ Added +${count} AI tickets to ${target}. Balance: ${Number(u.extraTickets||0)}.`);try{await sendTelegramAiMessageTo(target,`🎟️ +${count} extra AI tickets have been added. Balance: ${Number(u.extraTickets||0)}.`,{reply_markup:telegramAiMainKeyboard()})}catch{}return}
  const admin=text.match(/^\/activate\s+(\d+)\s+(pro|elite)(?:\s+(\d+))?$/i);
  if(admin&&telegramAiIsAdmin(from.id)){
    const target=admin[1],planId=admin[2].toLowerCase(),days=Math.max(1,Math.min(365,Number(admin[3]||30)));
    await activateTelegramAiPlan(redis,target,planId,days);
    await sendTelegramAiMessageTo(chatId,`✅ Activated ${planId.toUpperCase()} for Telegram user ${target} for ${days} days.`);
    await sendTelegramAiMessageTo(target,`🎉 Your Matchday AI account is now ${planId.toUpperCase()} for ${days} days.`,{reply_markup:telegramAiMainKeyboard()}).catch(()=>{});return;
  }

  if (callbackAction) {
    const plan=getTelegramAiPlan(user);
    if(!telegramAiHasTicketCredit(user))return sendTelegramAiMessageTo(chatId,`⛔ You have used today's ${plan.dailyTickets} AI tickets and have no extra tickets left. Your daily allowance resets tomorrow, or you can buy an extra pack now.`,{reply_markup:telegramAiTicketLimitKeyboard(user)});
    let req={...(user.preferences.builder||{})};
    if(normalizeLiveMode(req.liveMode)!=='late_game_winners'&&(!Array.isArray(req.betTypes)||!req.betTypes.length))return sendTelegramAiMessageTo(chatId,'⚠️ Select at least one Bet Type before building.',{reply_markup:telegramAiBuilderKeyboard(user)});
    if(callbackAction==='safe'||callbackAction==='safer'){req.safe=true;req.targetOdds=5.00;req.minProbability=Math.max(90,Number(req.minProbability||0));req.minMatchOdds=null;}
    if(callbackAction==='rebuild'&&user.lastBuilderRequest)req={...user.lastBuilderRequest,regenerate:true};
    await sendTelegramAiMessageTo(chatId,`⏳ Scanning current SportyBet fixtures and applying your settings…\n${req.sport||'all'} · target ${req.safe?'SAFE 1.30–5.00':req.targetOdds+'x'} · ≥${req.minProbability}% · min odds/match ${req.minMatchOdds||'off'} · ${isLateGameMode(normalizeLiveMode(req.liveMode))?require('./lib/telegramAiBot').BUILDER_LIVE_MODES[normalizeLiveMode(req.liveMode)]:normalizeLiveMode(req.liveMode)==='quick_cash'?'Quick Cash':normalizeLiveMode(req.liveMode)==='live'?'🔴 live only':normalizeLiveMode(req.liveMode)==='both'?'prematch + 🔴 live':'prematch only'}`);
    const built=await buildTelegramAiTicket(user,req).catch(e=>({error:e.message}));
    if(built.locked)return sendTelegramAiMessageTo(chatId,built.message,{reply_markup:telegramAiPlanKeyboard()});
    if(built.error)return sendTelegramAiMessageTo(chatId,`⚠️ ${built.error}`,{reply_markup:telegramAiBuilderKeyboard(user)});
    const use=await consumeTelegramAiUsage(redis,user,'ticket');user=use.user;user.lastBuilderRequest=built.request;user.lastBookingCode=built.booking?.shareCode||null;user.ticketVariationHistory=[...new Set([...(user.ticketVariationHistory||[]),require('./lib/ticketVariation').ticketSignature(built.result.selections)])];await saveTelegramAiUser(redis,user);
    return sendTelegramAiLongMessage(chatId,telegramAiTicketText(built.result,built.booking,built.request,built.plan,built.droppedLive||[]),{reply_markup:telegramAiResultKeyboard()});
  }

  const intent=parseTelegramAiRequest(text);
  if(intent.intent==='menu'){
    const plan=getTelegramAiPlan(user);
    return sendTelegramAiMessageTo(chatId,[`🟢 Welcome${user.firstName?`, ${user.firstName}`:''} — PLOT207 SPORTS BOT`,`Plan: ${plan.name}`,'','Choose an option below to build or analyze a ticket. New here? Tap ❓ Help / How to Use for a complete step-by-step guide.','','Quick examples:','• Build football 20x today only','• Safe ticket','• Analyze RKT1JT'].join('\n'),{reply_markup:telegramAiMainKeyboard()});
  }
  if(intent.intent==='builder')return sendTelegramAiMessageTo(chatId,telegramAiBuilderSummary(user),{reply_markup:telegramAiBuilderKeyboard(user)});
  if(intent.intent==='help')return sendTelegramAiLongMessage(chatId,plot207TelegramHelpText(getTelegramAiPlan(user)),{reply_markup:telegramAiMainKeyboard()});
  if(intent.intent==='plans')return sendTelegramAiMessageTo(chatId,telegramAiPlansText(),{reply_markup:telegramAiPlanKeyboard()});
  if(intent.intent==='account')return sendTelegramAiMessageTo(chatId,telegramAiAccountText(user),{reply_markup:telegramAiMainKeyboard()});
  if(intent.intent==='copy'){
    const plan=getTelegramAiPlan(user);if(!plan.copyHub)return sendTelegramAiMessageTo(chatId,telegramAiUpgradeText(plan,'Copy Hub punter rankings'),{reply_markup:telegramAiPlanKeyboard()});
    if(!copyHubEnabled())return sendTelegramAiMessageTo(chatId,'🏆 Copy Hub is currently disabled by the administrator.');
    const copyStore=await readCopyHubStore(redis);
    const trackedBoard=buildLeaderboard(copyStore,{days:30,limit:100,source:'all',settledOnly:false});
    const board=buildLeaderboard(copyStore,{days:30,limit:10,source:'all',settledOnly:true});
    if(!board.length){
      const pending=trackedBoard.reduce((n,x)=>n+Number(x.pending||0),0);
      const tracked=trackedBoard.reduce((n,x)=>n+Number(x.codes||0),0);
      return sendTelegramAiMessageTo(chatId,`🏆 No settled Copy Hub rankings yet.\n\n${tracked} tracked code${tracked===1?'':'s'} · ${pending} still pending. Rankings appear after at least one tracked code settles as WON, LOST or PUSH.`,{reply_markup:telegramAiMainKeyboard()});
    }
    const lines=['🏆 MATCHDAY COPY RANKINGS — 30 DAYS',''];board.slice(0,10).forEach((x,i)=>{
      const handle=x?.punter?.username ? `@${x.punter.username}` : (x?.punter?.displayName||x?.punter?.id||'Punter');
      lines.push(`${i+1}. ${handle} — Score ${Number(x.copyScore||0).toFixed(1)} · ${Number(x.winRate||0).toFixed(1)}% win rate · ${Number(x.settled||0)} settled`);
    });return sendTelegramAiMessageTo(chatId,lines.join('\n'),{reply_markup:telegramAiMainKeyboard()});
  }
  if(intent.intent==='analyze'){
    const plan=getTelegramAiPlan(user);if(plan.dailyAnalyzes<=0)return sendTelegramAiMessageTo(chatId,telegramAiUpgradeText(plan,'SportyBet code analysis'),{reply_markup:telegramAiPlanKeyboard()});
    if(user.analyzesUsed>=plan.dailyAnalyzes)return sendTelegramAiMessageTo(chatId,`⛔ You have used today's ${plan.dailyAnalyzes} code analyses. Your daily allowance resets tomorrow.`,{reply_markup:telegramAiPlanKeyboard()});
    const cfg=user.preferences.analyzer||{minProbability:70,horizonDays:14};await sendTelegramAiMessageTo(chatId,`🔎 Analyzing ${intent.bookingCode} · keep ≥${cfg.minProbability}% · search ${cfg.horizonDays} days…`);
    try{const analysis=await analyzeTelegramAiCode(intent.bookingCode,cfg.minProbability,cfg.horizonDays,false,!!cfg.includeLive);const use=await consumeTelegramAiUsage(redis,user,'analyze');user=use.user;user.lastAnalyzerRequest={bookingCode:intent.bookingCode,minProbability:cfg.minProbability,horizonDays:cfg.horizonDays,includeLive:!!cfg.includeLive,analyzedAt:new Date().toISOString()};await saveTelegramAiUser(redis,user);return sendTelegramAiLongMessage(chatId,telegramAiAnalysisText(analysis),{reply_markup:telegramAiAnalyzerAnalysisKeyboard(Number(analysis.unsupported||0)>0)})}catch(e){return sendTelegramAiMessageTo(chatId,`⚠️ I could not analyze that code: ${e.message}`,{reply_markup:telegramAiAnalyzerKeyboard(user)})}
  }
  if(intent.intent==='ticket'){
    const plan=getTelegramAiPlan(user);if(!telegramAiHasTicketCredit(user))return sendTelegramAiMessageTo(chatId,`⛔ You have used today's ${plan.dailyTickets} AI tickets and have no extra tickets left. Your daily allowance resets tomorrow, or you can buy an extra pack now.`,{reply_markup:telegramAiTicketLimitKeyboard(user)});
    const req=telegramAiMergeTicketRequest(user,intent);
    const built=await buildTelegramAiTicket(user,req).catch(e=>({error:e.message}));if(built.locked)return sendTelegramAiMessageTo(chatId,built.message,{reply_markup:telegramAiPlanKeyboard()});if(built.error)return sendTelegramAiMessageTo(chatId,`⚠️ ${built.error}`,{reply_markup:telegramAiMainKeyboard()});
    const use=await consumeTelegramAiUsage(redis,user,'ticket');user=use.user;user.lastBuilderRequest=built.request;user.lastBookingCode=built.booking?.shareCode||null;user.ticketVariationHistory=[...new Set([...(user.ticketVariationHistory||[]),require('./lib/ticketVariation').ticketSignature(built.result.selections)])];await saveTelegramAiUser(redis,user);return sendTelegramAiLongMessage(chatId,telegramAiTicketText(built.result,built.booking,built.request,built.plan,built.droppedLive||[]),{reply_markup:telegramAiResultKeyboard()});
  }
  const llm=await matchdayLlmInterpret(user,text);
  if(llm?.quotaExceeded){
    await saveTelegramAiUser(redis,user);
    return sendTelegramAiMessageTo(chatId,`⛔ You have used today's ${llm.limit} conversational AI messages. Your AI chat allowance resets tomorrow. Buttons and supported direct commands are still available.`,{reply_markup:telegramAiMainKeyboard()});
  }
  if(llm){
    await saveTelegramAiUser(redis,user);
    if(llm.action==='builder') return sendTelegramAiMessageTo(chatId,llm.reply||telegramAiBuilderSummary(user),{reply_markup:telegramAiBuilderKeyboard(user)});
    if(llm.action==='plans') return sendTelegramAiMessageTo(chatId,llm.reply||telegramAiPlansText(),{reply_markup:telegramAiPlanKeyboard()});
    if(llm.action==='account') return sendTelegramAiMessageTo(chatId,`${llm.reply?llm.reply+'\n\n':''}${telegramAiAccountText(user)}`,{reply_markup:telegramAiMainKeyboard()});
    if(llm.action==='analyze'&&llm.bookingCode){
      const p=getTelegramAiPlan(user);
      if(p.dailyAnalyzes<=0)return sendTelegramAiMessageTo(chatId,telegramAiUpgradeText(p,'SportyBet code analysis'),{reply_markup:telegramAiPlanKeyboard()});
      if(user.analyzesUsed>=p.dailyAnalyzes)return sendTelegramAiMessageTo(chatId,`⛔ You have used today's ${p.dailyAnalyzes} code analyses.`,{reply_markup:telegramAiPlanKeyboard()});
      const cfg=user.preferences.analyzer||{minProbability:70,horizonDays:14};
      try{const analysis=await analyzeTelegramAiCode(llm.bookingCode,cfg.minProbability,cfg.horizonDays,false,!!cfg.includeLive);const use=await consumeTelegramAiUsage(redis,user,'analyze');user=use.user;user.lastAnalyzerRequest={bookingCode:llm.bookingCode,minProbability:cfg.minProbability,horizonDays:cfg.horizonDays,includeLive:!!cfg.includeLive,analyzedAt:new Date().toISOString()};await saveTelegramAiUser(redis,user);return sendTelegramAiLongMessage(chatId,telegramAiAnalysisText(analysis),{reply_markup:telegramAiAnalyzerAnalysisKeyboard(Number(analysis.unsupported||0)>0)})}catch(e){return sendTelegramAiMessageTo(chatId,`⚠️ I could not analyze that code: ${e.message}`,{reply_markup:telegramAiAnalyzerKeyboard(user)})}
    }
    if(llm.action==='ticket'){
      const p=getTelegramAiPlan(user);
      if(!telegramAiHasTicketCredit(user))return sendTelegramAiMessageTo(chatId,`⛔ You have used today's ${p.dailyTickets} AI tickets and have no extra tickets left. Your daily allowance resets tomorrow, or you can buy an extra pack now.`,{reply_markup:telegramAiTicketLimitKeyboard(user)});
      const li=llmTicketIntent(llm),req=telegramAiMergeTicketRequest(user,li);
      const built=await buildTelegramAiTicket(user,req).catch(e=>({error:e.message}));
      if(built.locked)return sendTelegramAiMessageTo(chatId,built.message,{reply_markup:telegramAiPlanKeyboard()});
      if(built.error)return sendTelegramAiMessageTo(chatId,`⚠️ ${built.error}`,{reply_markup:telegramAiMainKeyboard()});
      const use=await consumeTelegramAiUsage(redis,user,'ticket');user=use.user;user.lastBuilderRequest=built.request;user.lastBookingCode=built.booking?.shareCode||null;user.ticketVariationHistory=[...new Set([...(user.ticketVariationHistory||[]),require('./lib/ticketVariation').ticketSignature(built.result.selections)])];await saveTelegramAiUser(redis,user);
      return sendTelegramAiLongMessage(chatId,telegramAiTicketText(built.result,built.booking,built.request,built.plan,built.droppedLive||[]),{reply_markup:telegramAiResultKeyboard()});
    }
    return sendTelegramAiMessageTo(chatId,llm.reply||'How can I help with your Matchday ticket?',{reply_markup:telegramAiMainKeyboard()});
  }
  return sendTelegramAiMessageTo(chatId,'I can understand structured Matchday commands, but conversational AI is temporarily unavailable. Try “Build a football 10x ticket”.',{reply_markup:telegramAiMainKeyboard()});
}


app.post('/api/telegram/bot/webhook', express.json({ limit: '1mb' }), async (req, res) => {
  if(String(process.env.TELEGRAM_AI_ENABLED || 'true').toLowerCase()==='false') return res.status(404).json({error:'Telegram AI bot disabled'});
  const expected=String(process.env.TELEGRAM_WEBHOOK_SECRET || '');
  const supplied=String(req.headers['x-telegram-bot-api-secret-token'] || '');
  if(!expected) return res.status(503).json({error:'TELEGRAM_WEBHOOK_SECRET is not configured'});
  if(supplied !== expected) return res.status(401).json({error:'unauthorized'});
  res.json({ok:true});
  handleTelegramAiUpdate(req.body).catch(err=>console.error('Telegram AI webhook error:',err.message));
});

app.post('/api/telegram/bot/setup', express.json(), async (req, res) => {
  try {
    if(!process.env.TELEGRAM_AI_BOT_TOKEN) return res.status(400).json({error:'Set TELEGRAM_AI_BOT_TOKEN first'});
    const secret=process.env.TELEGRAM_JOB_SECRET;
    if(!secret || req.headers['x-telegram-job-secret']!==secret) return res.status(401).json({error:'unauthorized'});
    const base=String(process.env.MATCHDAY_BASE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/,'');
    if(!/^https:\/\//i.test(base)) return res.status(400).json({error:'Set MATCHDAY_BASE_URL to the public HTTPS Render URL first'});
    const webhookSecret=String(process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
    if(!webhookSecret) return res.status(400).json({error:'Set TELEGRAM_WEBHOOK_SECRET first'});
    const webhook=await telegramAiRequest('setWebhook',{url:`${base}/api/telegram/bot/webhook`,secret_token:webhookSecret,allowed_updates:['message','callback_query'],drop_pending_updates:false});
    await telegramAiRequest('setMyCommands',{commands:[{command:'start',description:'Open Plot207 Sports Bot'},{command:'plans',description:'View Free, Pro and Elite plans'},{command:'account',description:'View plan and daily usage'},{command:'help',description:'How to use Plot207 Sports Bot'}]});
    res.json({ok:true,webhook,webhookUrl:`${base}/api/telegram/bot/webhook`});
  } catch(err){ res.status(502).json({error:'Telegram AI setup failed',detail:process.env.NODE_ENV==='production'?undefined:err.message}); }
});

const publicCache=createPublicCache({getRedis,
 runRefresh:fn=>marketWork.run('public catalogue refresh',fn),
 checkMemory:()=>marketWork.check('public catalogue refresh')});
const publicCacheJob=createWatSlotJob({namespace:'sportybet:public-refresh',getRedis,run:async({signal})=>{
  const result=await publicCache.refresh({signal});
  return {ok:!result.skipped,retryable:Boolean(result.skipped),reason:result.reason||null,source:'SportyBet public website feeds',loginRequired:false};
}});
const publicCacheScheduler=createWatScheduler({name:'SportyBet public refresh',times:['06:30','12:30','17:30'],runJob:publicCacheJob,
  enabled:!['false','0','off'].includes(String(process.env.SPORTYBET_PUBLIC_CACHE_ENABLED||'true').toLowerCase()),maxRunMilliseconds:1200000,catchupMinutes:20});
const {MORNING_PLANS:FLOOR_PLANS,MORNING_TIMES,MORNING_CATCHUP_MINUTES,runFloorPicks,resolveFloorSlot}=require('./lib/telegramFloorPicks');
async function applyDailyLessons(rows){
 try{const redis=await getRedis();if(!redis)return rows;return require('./lib/strategyLearning').adjustDailyRows(rows,await require('./lib/strategyLearning').readModel(redis));}
 catch(err){console.warn('[strategy-learning]',String(err.message).slice(0,160));return rows;}
}
const floorDeps={
 now:()=>new Date(),
 loadPool:({signal,hours=168})=>withPublicSportyRequest(async()=>{
  const floor=require('./lib/telegramFloorPicks');
  const options={sportScope:'all',marketHours:hours,minProbability:0,minEdge:-100,includeAllMarkets:false,liveMode:'prematch',betTypes:floor.MORNING_POOL_BET_TYPES};
  let rows=await loadAutoCandidates(options);
  const winners=await loadAutoCandidates({...options,marketHours:504,marketMaxPages:20,betTypes:floor.WINNERS});
  const keys=new Set(rows.map(sportySelectionKey));
  for(const c of winners)if(!keys.has(sportySelectionKey(c))){rows.push(c);keys.add(sportySelectionKey(c));}
  if(!rows.length&&Object.keys(rows.sourceErrors||{}).length)throw Error('Public SportyBet markets are temporarily unavailable');
  return applyDailyLessons(await require('./lib/sportyH2h').checkCandidates(rows,{signal}));
 },{signal}),
 validate:async(selections,{signal,plan})=>{
  const fresh=await require('./lib/sportyH2h').checkCandidates(await validatePublicSelections(selections,{signal}),{signal});if(plan.multi||plan.winnerGapMaxOne||plan.winnerGapBelowOne||plan.winnerGapAboveEight){const feed=await require('./lib/goalKickFeed').collectFootballStatMarkets({marketIds:['1'],hours:168,signal,source:'SportyBet fresh winner gap verification'});return plan.multi?require('./lib/multiPick').annotate(fresh,feed.rows):require('./lib/telegramSmallGap').annotateSmallGap(fresh,feed.rows);}if(!plan.winnerGapOnly)return fresh;
  return withPublicSportyRequest(async()=>{const rows=await loadAutoCandidates({sportScope:'all',marketHours:168,minProbability:70,minEdge:-100,includeAllMarkets:false,liveMode:'prematch',winnerGapOnly:true,betTypes:['home_win','away_win','basketball_winner','hockey_winner','handball_winner','volleyball_winner','tennis_winner']});const keys=new Set(rows.map(sportySelectionKey));return fresh.map(c=>({...c,winnerGapQualified:keys.has(sportySelectionKey(c))}));},{signal});
 },book:selections=>bookBet(selections),send:sendTelegramMessage,
 saveCode:(redis,dateKey,code)=>saveTelegramDailyCodes(redis,dateKey,{codes:[code]}),
 track:async(redis,slip)=>{const saved=await trackTelegramSlip(redis,slip);await require('./lib/strategyLearning').recordSample(redis,require('./lib/strategyLearning').dailySample(slip,new Date().toISOString())).catch(err=>console.warn('[strategy-learning]',String(err.message).slice(0,160)));return saved;},
 updateTrack:updateTrackedTicket
};
const floorJob=createWatSlotJob({namespace:'telegram:floor',getRedis,run:ctx=>runFloorPicks({...floorDeps,plans:FLOOR_PLANS},ctx)});

const floorScheduler=createWatScheduler({name:'Telegram probability floors',times:MORNING_TIMES,runJob:floorJob,
 enabled:String(process.env.TELEGRAM_FLOOR_PICKS_ENABLED||'true')!=='false',configured:Boolean(process.env.TELEGRAM_BOT_TOKEN&&process.env.TELEGRAM_CHAT_ID),catchupMinutes:MORNING_CATCHUP_MINUTES});
const floorRequests=createTelegramRunRequests({name:'probability-picks',authorize:authorizeTelegramJob,getRedis});
app.post(['/api/telegram/probability-picks','/api/telegram/daily-picks'],express.json(),floorRequests.wrap(async(req,res)=>{
 let slot;try{slot=resolveFloorSlot(req.headers);}catch(e){return res.status(400).json({error:e.message});}
 if(!slot)return res.status(409).json({error:'The scheduled morning batch runs at 07:00 WAT with catch-up through 09:00; manual tests can run any time'});
 await res.jobStage?.(slot.manualTest?'building_manual_test_tickets':'building_scheduled_tickets');
 const result=await floorJob({...slot,shouldAbort:()=>false});return res.status(result.statusCode).json(result.body);
}));
app.get(['/api/telegram/probability-picks/run-status/:runId','/api/telegram/daily-picks/run-status/:runId'],floorRequests.status);
const dailyFiveTestNamespace='telegram:daily-five-test';
const dailyFiveTestJob=createWatSlotJob({namespace:dailyFiveTestNamespace,getRedis,run:ctx=>runFloorPicks({
 ...floorDeps,plans:require('./lib/telegramFloorPicks').DAILY_FIVE_PLANS,namespace:dailyFiveTestNamespace
},ctx)});
const dailyFiveTestRequests=createTelegramRunRequests({name:'daily-five-test',authorize:authorizeTelegramJob,getRedis});
app.post('/api/telegram/daily-five-test',express.json(),dailyFiveTestRequests.wrap(async(req,res)=>{
 let slot;try{slot=resolveFloorSlot(req.headers);}catch(e){return res.status(400).json({error:e.message});}
 if(!slot?.manualTest)return res.status(400).json({error:'Manual workflow dispatch required'});
 await res.jobStage?.('building_independent_daily_five_test');
 const result=await dailyFiveTestJob(slot);
 return res.status(result.statusCode).json(result.body);
}));
app.get('/api/telegram/daily-five-test/run-status/:runId',dailyFiveTestRequests.status);
const todayTestPlans=FLOOR_PLANS.filter(p=>p.todayLongShot&&!p.dailyHighOdds);
// The manual test uses the published catalogue, rather than repeating the
// full production scan for unrelated hockey, streak and Multi plans.
async function loadTodayTestPool({signal}){
 const catalog=await publicCache.read();
 if(!catalog)throw Error('Public SportyBet catalogue is not ready. Complete the public refresh before testing.');
 signal?.throwIfAborted();
 const rows=await require('./lib/sportyPublicCache').publicCandidates(catalog);
 signal?.throwIfAborted();
 return applyDailyLessons(await require('./lib/sportyH2h').checkCandidates(rows,{signal}));
}

const todayTestJob=createWatSlotJob({namespace:'telegram:today10k-test',getRedis,run:ctx=>runFloorPicks({...floorDeps,plans:todayTestPlans,loadPool:loadTodayTestPool,namespace:'telegram:today10k-test',buildPack:(pool,opts)=>require('./lib/telegramFloorPicks').buildPack(pool,{...opts,plans:todayTestPlans})},ctx)});
const todayTestRequests=createTelegramRunRequests({name:'today-10k-test',authorize:authorizeTelegramJob,getRedis});
app.post('/api/telegram/today-10k-test',express.json(),todayTestRequests.wrap(async(req,res)=>{
 let slot;try{slot=resolveFloorSlot(req.headers);}catch(e){return res.status(400).json({error:e.message});}
 if(!slot?.manualTest)return res.status(400).json({error:'Manual workflow dispatch required'});
 await res.jobStage?.('building_today_10k_test');
 const result=await todayTestJob({...slot,signal:AbortSignal.timeout(240000)});return res.status(result.statusCode).json(result.body);
}));
app.get('/api/telegram/today-10k-test/run-status/:runId',todayTestRequests.status);
app.get('/api/strategy-learning',async(req,res)=>{
 if(!authorizeTelegramJob(req))return res.status(401).json({error:'unauthorized'});
 try{const redis=await getRedis();if(!redis)return res.status(503).json({error:'REDIS_URL required'});
  const learning=require('./lib/strategyLearning');
  const model=await learning.readModel(redis);
  const samples=JSON.parse(await redis.get(learning.SAMPLES_KEY)||'[]');
  res.json({model,samples,note:'Virtual rollover and daily-pick settlements train this table. Empty buckets leave selection unchanged.'});
 }catch(err){res.status(503).json({error:'Strategy learning is unavailable',detail:String(err.message).slice(0,180)});}
});
const dailyHighTestPlans=FLOOR_PLANS.filter(p=>p.dailyHighOdds);
async function loadDailyHighTestPool({signal,dateKey}){
 const now=new Date();
 let cached=[];
 try{cached=await loadTodayTestPool({signal});}
 catch(error){signal?.throwIfAborted();console.warn('High-odds test catalogue unavailable:',error.message);}
 const {highOddsCapacity}=require('./lib/telegramFloorPicks');
 if(dailyHighTestPlans.every(plan=>highOddsCapacity(cached,plan,{now,dateKey}).maxOdds>=plan.minimumOdds))return cached;
 try{
  const fresh=await withPublicSportyRequest(async()=>{
   const rows=await loadAutoCandidates({sportScope:'all',marketHours:48,minProbability:0,minEdge:-100,includeAllMarkets:true,liveMode:'prematch'});
   return applyDailyLessons(await require('./lib/sportyH2h').checkCandidates(rows,{signal}));
  },{signal});
  return fresh.length?fresh:cached;
 }catch(error){
  signal?.throwIfAborted();
  if(!cached.length)throw error;
  console.warn('High-odds test live scan unavailable:',error.message);
  return cached;
 }
}
const dailyHighTestJob=createWatSlotJob({namespace:'telegram:daily-high-test',getRedis,run:ctx=>runFloorPicks({...floorDeps,plans:dailyHighTestPlans,loadPool:opts=>loadDailyHighTestPool({...opts,dateKey:ctx.dateKey}),namespace:'telegram:daily-high-test'},ctx)});
const dailyHighTestRequests=createTelegramRunRequests({name:'daily-high-test',authorize:authorizeTelegramJob,getRedis});
app.post('/api/telegram/daily-high-test',express.json(),dailyHighTestRequests.wrap(async(req,res)=>{
 let slot;try{slot=resolveFloorSlot(req.headers);}catch(e){return res.status(400).json({error:e.message});}
 if(!slot?.manualTest)return res.status(400).json({error:'Manual workflow dispatch required'});
 await res.jobStage?.('building_daily_high_test');
 const result=await dailyHighTestJob({...slot,signal:AbortSignal.timeout(240000)});
 return res.status(result.statusCode).json(result.body);
}));
app.get('/api/telegram/daily-high-test/run-status/:runId',dailyHighTestRequests.status);
registerTelegramPerformanceRoute(app,{express,authorize:authorizeTelegramJob,getRedis,runReport:runTelegramPerformanceReport});

// The former hourly automatic ticket endpoints are retired.
for(const name of ['three-hourly-picks','next-12h-picks','hourly-picks']){
 app.post('/api/telegram/'+name,express.json(),(req,res)=>{if(!authorizeTelegramJob(req))return res.status(401).json({error:'unauthorized'});return res.status(410).json({sent:false,ticketsSent:0,reason:'automatic_telegram_picks_removed'});});
 app.get('/api/telegram/'+name+'/run-status', (req,res)=>{if(!authorizeTelegramJob(req))return res.status(401).json({error:'unauthorized'});return res.status(410).json({sent:false,ticketsSent:0,reason:'automatic_telegram_picks_removed'});});
 app.get('/api/telegram/'+name+'/run-status/:runId',(req,res)=>{if(!authorizeTelegramJob(req))return res.status(401).json({error:'unauthorized'});return res.status(410).json({sent:false,ticketsSent:0,reason:'automatic_telegram_picks_removed'});});
}

// Retired hourly URLs remain explicit so old cron callers cannot book or send.
app.post('/api/telegram/quick-cash',express.json(),(req,res)=>{
  if(!authorizeTelegramJob(req))return res.status(401).json({error:'unauthorized'});
  res.status(410).json({sent:false,ticketsSent:0,reason:'automatic_telegram_picks_removed'});
});
app.get('/api/telegram/quick-cash/run-status',(req,res)=>{
  if(!authorizeTelegramJob(req))return res.status(401).json({error:'unauthorized'});
  res.json({enabled:false,running:false,reason:'automatic_telegram_picks_removed',plans:[]});
});

app.get('/api/telegram/status', (req, res) => {
  res.json({
    configured: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID && process.env.TELEGRAM_JOB_SECRET),
    targets: FLOOR_PLANS,threeHourlyTargets:[],
    sportScope: 'all',
    rules: {
      automaticPicks:{enabled:true,plans:FLOOR_PLANS,maxSelections:50,fixedOddsTarget:false,betTypeSeparation:'none; one selection per match within a ticket',times:MORNING_TIMES},
      performance: {intervalHours:12,stakePerTicket:100,currency:'NGN',cron:'10 11,23 * * *',
        endpoint:'/api/telegram/performance-report',roiBasis:'settled and priced tickets; unresolved stake shown separately'},
    },
    maxSelections: Math.min(50, Math.max(1, parseInt(process.env.TELEGRAM_MAX_SELECTIONS || '50', 10))),
    scheduler:floorScheduler.status(),
    hourlyScheduler:{enabled:false,running:false,reason:'automatic_telegram_picks_removed'},
    next12hScheduler:{enabled:false,running:false,reason:'automatic_telegram_picks_removed'},threeHourlyScheduler:{enabled:false,running:false,reason:'automatic_telegram_picks_removed'},
    next12hRules:{enabled:false,targets:[],reason:'automatic_telegram_picks_removed'},
    aiBot: {
      enabled: String(process.env.TELEGRAM_AI_ENABLED || 'true').toLowerCase() !== 'false',
      tokenConfigured: Boolean(process.env.TELEGRAM_AI_BOT_TOKEN),
      webhookConfigured: Boolean(process.env.TELEGRAM_WEBHOOK_SECRET),
      plans: { free: 0, pro: 5000, elite: 20000 },
    },
  });
});

// Protected endpoint intended for GitHub Actions / Render Cron. It builds all
// configured target slips, creates SportyBet booking codes, and sends them to Telegram.
// Read-only diagnosis of today's lock. Does not expose the Redis token and
// deliberately offers no force-unlock action that might duplicate live picks.
app.post('/api/telegram/test', express.json(), async (req, res) => {
  try {
    const secret = process.env.TELEGRAM_JOB_SECRET;
    if (!secret || req.headers['x-telegram-job-secret'] !== secret) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    await sendTelegramMessage('✅ Matchday Odds Desk Telegram integration is connected.');
    res.json({ ok: true });
  } catch (err) {
    console.error('Telegram test error:', err.message);
    res.status(502).json({ error: 'Telegram test failed', detail: process.env.NODE_ENV === 'production' ? undefined : err.message });
  }
});



// One-click website share. The browser receives a short-lived one-time token only;
// Telegram credentials and the job secret never leave Render.
app.post('/api/telegram/send-slip', express.json(), async (req, res) => {
  try {
    const payload = await consumeTelegramSendToken(req.body && req.body.token);
    if (!payload) return res.status(400).json({ error: 'Send token is invalid, expired, or already used. Generate the SportyBet code again.' });
    if (!payload.shareCode) return res.status(400).json({ error: 'No SportyBet code is attached to this send token' });
    await sendTelegramMessage(telegramManualSlipText(payload));
    await saveTelegramDailyCodes(await getRedis(),watParts().date,{codes:[{targetOdds:'MANUAL',shareCode:payload.shareCode,combinedOdds:(payload.slip||[]).reduce((n,c)=>n*(Number(c.odds)||1),1)}]});
    res.json({ ok: true });
  } catch (err) {
    console.error('Telegram manual slip error:', err.message);
    res.status(err.code === 'TELEGRAM_CONFIG_MISSING' ? 503 : 502).json({
      error: err.code === 'TELEGRAM_CONFIG_MISSING' ? 'Telegram integration is not configured yet' : 'Failed to send slip to Telegram',
      detail: process.env.NODE_ENV === 'production' ? undefined : err.message,
    });
  }
});

app.get('/api/sportybet/book/status/:requestId',bookingRequests.status);
app.post('/api/sportybet/book', express.json(), bookingRequests.wrap(async (req, res) => {
  try {
    if (!(await allowBookingRequest(req))) {
      return res.status(429).json({ error: 'Too many booking requests; try again in a minute' });
    }
    const selections = req.body && req.body.selections;
    if (!Array.isArray(selections) || selections.length === 0 || selections.length > 50) {
      return res.status(400).json({ error: 'selections must be an array containing 1-50 selections' });
    }
    if(req.body?.betBuilderMulti===true){
      const builder=require('./lib/betBuilderPreview');
      if(!builder.validBookingSelections(selections))return res.status(400).json({error:'Refresh Bet Builder to get valid SportyBet group quotes.'});
      res.bookingStage?.('creating_code');
      return res.json(await builder.bookGroups(selections,{bookBet,getBooking}));
    }
    if(req.body?.simMode!==undefined)return res.status(400).json({error:'This booking mode is no longer supported.'});
    const requireAll=req.body?.requireAllSelections===true||selections.some(s=>s?.lateGame===true);
    const disabledMarket=require('./lib/footballExtraMarkets').removedSelection;
    if([...selections,...(Array.isArray(req.body?.telegramContext)?req.body.telegramContext:[])].some(c=>c&&disabledMarket(c)))return res.status(400).json({error:'This slip includes a disabled market. Remove it and try again.'});
    if(requireAll){
      const seen=new Set();
      for(const leg of selections){
        if(!leg?.eventId||!leg.marketId||!leg.outcomeId||seen.has(String(leg.eventId)))return res.status(400).json({error:'This ticket needs unique matches with complete market identities.'});
        seen.add(String(leg.eventId));
      }
    }
    const context = Array.isArray(req.body && req.body.telegramContext)
      ? req.body.telegramContext
      : [];
    const preferFullMarket = context.some(x => {
      const text = `${x?.marketDesc || ''} ${x?.outcomeDesc || ''} ${x?.betType || ''}`.toLowerCase();
      return text.includes('corner') || text.includes('1up') || text.includes('1 up') || text.includes('1-up');
    });
    // Live legs move fast: re-validate them against the CURRENT live board
    // (fresh, uncached) right before booking. Suspended/settled legs are dropped
    // and reported; prematch legs are left untouched.
    const liveLegs = selections.filter(s => s && (s.live === true || s.lateGame === true));
    let bookable = selections;
    let droppedLive = [];
    if (liveLegs.length) {
      res.bookingStage?.('checking_selections');
      const prematchLegs = selections.filter(s => !(s && (s.live === true || s.lateGame === true)));
      try {
        const check = await validateLiveSelections(liveLegs.map(s => ({
          eventId: s.eventId, marketId: s.marketId, outcomeId: s.outcomeId,
          specifier: s.specifier || null, sport: s.sport || 'football', quickCash:!!s.quickCash,lateGame:s.lateGame===true,betType:s.betType,
        })));
        droppedLive = check.dropped;
        bookable = [...prematchLegs, ...check.valid];
      } catch (liveErr) {
        // If the live board cannot be checked at all, refuse to book live legs
        // blindly — stale live odds are the main cause of rejected shares.
        if (!prematchLegs.length) {
          return res.status(409).json({
            error: 'Live odds could not be re-validated right now. Try again in a few seconds.',
            code: 'LIVE_VALIDATION_UNAVAILABLE',
            droppedLive: liveLegs.map(s => ({ ...s, dropReason: liveErr.message })),
          });
        }
        droppedLive = liveLegs.map(s => ({ ...s, dropReason: `live re-validation failed: ${liveErr.message}` }));
        bookable = prematchLegs;
      }
      if (!bookable.length) {
        return res.status(409).json({
          error: 'All live selections were suspended, settled or removed while building the code. Rebuild the slip for the latest live odds.',
          code: 'LIVE_LEGS_DROPPED',
          droppedLive,
        });
      }
    }
    if(requireAll&&droppedLive.length)return res.status(409).json({error:'Some selections are no longer available. No ticket was booked.',droppedLive});
    if(bookable.some(disabledMarket))return res.status(400).json({error:'This slip includes a disabled market. Remove it and try again.'});
    res.bookingStage?.('creating_code');
    const result = await bookBet(bookable, { preferFullMarket });
    if(requireAll&&(!result?.shareCode||result.unavailableOutcomes?.length))return res.status(409).json({error:'SportyBet did not confirm every selection. The complete ticket could not be verified. Review the selections before trying again.',bookingOutcomeUnknown:true});
    const slip = sanitizeTelegramSlip(req.body && req.body.telegramContext);
    let sendTimer;
    const telegramSendToken = await Promise.race([createTelegramSendToken({
      shareCode: result?.shareCode || null,
      shareURL: result?.shareURL || null,
      slip,
      createdAt: new Date().toISOString(),
    }),new Promise(resolve=>{sendTimer=setTimeout(()=>resolve(null),3000);})]).catch(()=>null);
    clearTimeout(sendTimer); // A sharing-token error cannot discard a created code.
    res.json({ ...result, telegramSendToken, ...(droppedLive.length ? { droppedLive } : {}) });
  } catch (err) {
    console.error('SportyBet booking error:', err.message);
    const authFailure=safeAuthDiagnostics(err);
    const status = authFailure || err.code === 'SPORTYBET_NOT_CONFIGURED' ? 503 : (err.code==='SPORTYBET_BOOKING_TIMEOUT'?504:502);
    res.status(status).json({
      error: err.code === 'BET_BUILDER_UNCONFIRMED' ? err.message : err.code === 'SPORTYBET_NOT_CONFIGURED'
        ? 'SportyBet integration is not configured yet'
        : 'Failed to create SportyBet booking code',
      bookingErrorCode: err.code || null,
      ...(err.bookingOutcomeUnknown?{bookingOutcomeUnknown:true}:{}),
      ...(authFailure?{authFailure,retryAt:err.retryAt||sportyDirect.sessionStatus().nextLoginRetryAt}:{}),
      detail: err.code === 'SPORTYBET_BOOKING_FAILED'
        ? err.message
        : (process.env.NODE_ENV === 'production' ? undefined : err.message),
    });
  }
}));

// Manual/scheduled trigger to run the refresh job (protected by a shared secret).
// Fetching direct SportyBet fixtures and full event markets can take
// a couple of minutes, so this kicks the job off in the background and returns
// immediately rather than holding the HTTP request open the whole time.
app.post('/api/refresh/sport/:sport', express.json(), async (req, res) => {
  if (!process.env.REFRESH_SECRET || req.headers['x-refresh-secret'] !== process.env.REFRESH_SECRET) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  const sport = String(req.params.sport || '').trim().toLowerCase().replace(/\s+/g, '');
  if (!['basketball', 'hockey'].includes(sport)) {
    return res.status(400).json({ error: 'sport must be one of: basketball, hockey' });
  }

  const manual = req.headers['x-matchday-run-mode'] === 'manual';
  const days = Math.max(7, Math.min(21, parseInt(process.env.PREDICTION_DAYS_AHEAD || '21', 10) || 21));
  const hours = days * 24;
  const maxPages = Math.max(1, Math.min(20, parseInt(process.env.DAILY_SPORT_REFRESH_MAX_PAGES || process.env.ANALYZER_MAX_PAGES || '12', 10) || 12));
  const markets = ['winner', 'totals'];
  const results = {};

  try {
    for (const market of markets) {
      const payload = await withPublicSportyRequest(()=>loadSportyBetMarket(market, sport, {
        hours,
        maxPages,
        forceRefresh: true,
      }));
      await writeSportySnapshot(await getRedis(),sport,market,payload,hours);
      results[market] = {
        rows: Array.isArray(payload?.rows) ? payload.rows.length : 0,
        fetchedAt: payload?.fetchedAt || null,
      };
    }

    const totalRows = Object.values(results).reduce((sum, row) => sum + Number(row.rows || 0), 0);
    return res.json({
      ok: true,
      sport,
      mode: manual ? 'manual' : 'scheduled',
      refreshedAt: new Date().toISOString(),
      horizonHours: hours,
      maxPages,
      totalRows,
      markets: results,
      warning: totalRows === 0 ? 'No upcoming SportyBet rows were returned for this sport.' : null,
      probabilityModel: 'No-vig/de-margined SportyBet market probability',
    });
  } catch (err) {
    console.error(`[Daily ${sport} refresh] failed:`, err.message);
    const status = err.code === 'SPORTYBET_NOT_CONFIGURED' ? 503 : 502;
    return res.status(status).json({
      error: `Failed to refresh ${sport} daily markets`,
      detail: process.env.NODE_ENV === 'production' ? undefined : String(err.message || err),
    });
  }
});

app.get('/api/sportybet/market-coverage',async(req,res)=>{
 try{const catalog=await publicCache.read();if(!catalog)return res.status(503).json({error:'Public catalogue is not ready'});const predictions=await require('./lib/sportyPublicCache').publicPredictions(catalog);const known=buildCandidates({...marketInputs(catalog),predictions,minProbability:0,minEdge:-100,sportScope:'all'});const modeled=require('./lib/offeredMarketModel').modelOfferedMarkets(Object.values(catalog.sports||{}).flatMap(s=>s.rows||[]),{known,predictions});res.json({generatedAt:catalog.generatedAt,sports:Object.keys(catalog.sports||{}),...modeled.coverage,note:'Market estimates are margin-adjusted prices, not independent performance predictions. Unconfirmed settlements are excluded.'});}catch(error){res.status(503).json({error:'Market coverage is unavailable'});}
});
app.get('/api/sportybet/h2h/status',async(req,res)=>{res.set('Cache-Control','no-store');try{res.json({mode:'external_worker_cache',browserOnWebServer:false,worker:await require('./lib/h2hCache').createH2hCache({getRedis}).status()});}catch{res.status(503).json({error:'H2H Redis storage unavailable',mode:'external_worker_cache',browserOnWebServer:false});}});
app.get('/api/sportybet/public-cache/status',async(req,res)=>{
  try{await publicCache.read();res.json({...publicCache.status(),scheduler:publicCacheScheduler.status()});}
  catch(error){res.status(503).json({error:'Public cache status unavailable'});}
});
app.post('/api/refresh', express.json(), (req, res) => {
  if (!process.env.REFRESH_SECRET || req.headers['x-refresh-secret'] !== process.env.REFRESH_SECRET) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const manual = req.headers['x-matchday-run-mode'] === 'manual';
  // The app owns the three daily refresh slots. This protected endpoint is
  // also available for an intentional manual refresh.
  void publicCache.refresh().catch(error=>console.error('Public SportyBet refresh failed:',error.message));
  return res.json({ ok: true, started: true, mode: manual ? 'manual' : 'scheduled',source:'SportyBet public website feeds',loginRequired:false,
    message: 'Public SportyBet refresh started; check /api/sportybet/public-cache/status for completion.' });
});

const virtualRollOver=require('./lib/virtualRollOver');
const rolloverBook=legs=>withFreshSportyRequest(()=>bookBet(legs),{reset:true});
const rolloverTelegram=(text,signal)=>sendTelegramMessage(text,{}, {signal});
const rolloverRdpLog=text=>console.log('[RDP Virtual Roll Over]',text.split('\n')[0]);
function createRolloverChain({name,namespace,lane,enabled,configured,notify,bookOnBoot=false}){
  const run=(ctx)=>withPublicSportyRequest(()=>virtualRollOver.run(ctx,{
    lane,book:rolloverBook,send:text=>notify(text,ctx.signal)
  }),{signal:ctx.signal});
  const runJob=createWatSlotJob({namespace,getRedis,run:async ctx=>{
    const result=await run(ctx);
    console.log('['+name+' ticket]',ctx.slotKey,result.reason??'booked','tickets='+result.ticketsSent);
    return result;
  }});
  const scheduler=createWatScheduler({name,times:virtualRollOver.TIMES,runJob,enabled,configured,
    catchupMinutes:3,maxRunMilliseconds:120000});
  let timer,busy=false;
  const kickoffOf=state=>state?.pending?.legs?.map(leg=>leg.kickoffUtc).filter(Boolean).sort()[0];
  async function ensureFreshTicket(){
    const redis=await getRedis();
    if(!redis)throw Error('storage unavailable');
    const state=await virtualRollOver.stateOf(redis,lane);
    if(state.pending?.code){
      const kick=kickoffOf(state);
      console.log(`[${name} boot] ticket already running ${state.pending.code}; waiting for kickoff${kick?' '+kick:''}`);
      return;
    }
    const result=await run({redis,slotKey:'boot:'+Date.now(),dateKey:watParts().date,signal:AbortSignal.timeout(110000),shouldAbort:()=>!scheduler.status().running});
    if(result?.ticketsSent){
      const fresh=await virtualRollOver.stateOf(redis,lane);
      const kick=kickoffOf(fresh);
      console.log(`[${name} boot] fresh ticket ${fresh.pending?.code||'booked'}; waiting for kickoff${kick?' '+kick:''}`);
      return;
    }
    if(result?.retryable||['rollover_busy','prices_changed'].includes(result?.reason))throw Error(result.reason||'retry');
    console.log(`[${name} boot] no fresh ticket; ${result?.reason||'unavailable'}`);
  }
  return {status:()=>scheduler.status(),start(){
    scheduler.start();
    if(!scheduler.status().running||timer)return;
    if(bookOnBoot)void (async()=>{
      for(let attempt=1;attempt<=8;attempt++){
        while(busy)await new Promise(resolve=>setTimeout(resolve,1000));
        busy=true;
        try{await ensureFreshTicket();return;}
        catch(error){console.warn(`[${name} boot]`,error.message);if(attempt===8)return;}
        finally{busy=false;}
        await new Promise(resolve=>setTimeout(resolve,20000));
      }
    })();
    timer=setInterval(async()=>{
      if(busy||!scheduler.status().running)return;
      busy=true;
      try{
        const redis=await getRedis();
        if(!redis)return;
        const {pending}=await virtualRollOver.stateOf(redis,lane);
        if(pending?.legs.some(leg=>Date.parse(leg.kickoffUtc)<=Date.now())){
        const result=await run({redis,pendingCode:pending.code,slotKey:'settled:'+pending.code,
          dateKey:watParts().date,signal:AbortSignal.timeout(60000),shouldAbort:()=>!scheduler.status().running});
        if(!['awaiting_settlement','pending_changed','rollover_busy'].includes(result.reason))
          console.log('['+name+' ticket]',pending.code,result.reason??'booked','tickets='+result.ticketsSent);
        }else if((lane?.band||lane?.whitelist)&&!pending){
          const result=await run({redis,slotKey:'next:'+Date.now(),dateKey:watParts().date,signal:AbortSignal.timeout(90000),shouldAbort:()=>!scheduler.status().running});
          if(result?.ticketsSent)console.log('['+name+' ticket]',result.reason??'booked','tickets='+result.ticketsSent);
        }
      }catch(error){console.warn('['+name+' result check]',error.message);}
      finally{busy=false;}
    },20000);
    timer.unref?.();
  },stop(){scheduler.stop();clearInterval(timer);timer=null;}};
}
const rolloverScheduler=createRolloverChain({name:'Virtual Roll Over',namespace:'virtual-rollover:schedule',
  enabled:process.env.VIRTUAL_ROLLOVER_ENABLED==='true',
  configured:Boolean(process.env.REDIS_URL&&process.env.TELEGRAM_BOT_TOKEN&&process.env.TELEGRAM_CHAT_ID),
  notify:rolloverTelegram});
const rolloverRdpScheduler=createRolloverChain({name:'RDP Virtual Roll Over',namespace:'virtual-rollover:rdp:schedule',
  lane:virtualRollOver.RDP,enabled:process.env.VIRTUAL_ROLLOVER_RDP_ENABLED==='true',
  configured:Boolean(process.env.REDIS_URL&&process.env.ROLLOVER_WORKER_TOKEN?.length>=32),
  notify:rolloverRdpLog,bookOnBoot:true});
const bandLog=text=>console.log('[Whitelist Band]',text.split('\n')[0]);
const bandScheduler=createRolloverChain({name:'Whitelist Band',namespace:'virtual-rollover:band:schedule',
  lane:virtualRollOver.BAND,enabled:process.env.VIRTUAL_ROLLOVER_RDP_ENABLED==='true',
  configured:Boolean(process.env.REDIS_URL&&process.env.ROLLOVER_WORKER_TOKEN?.length>=32),
  notify:bandLog,bookOnBoot:true});
async function virtualRollOverStatus(){
  const schedule=rolloverScheduler.status();
  if(!schedule.enabled||!schedule.configured)return 'ROLL OVER · VIRTUAL FOOTBALL\nScheduled picks are not active.';
  const redis=await getRedis();
  if(!redis)throw Error('Roll Over storage unavailable');
  const state=await virtualRollOver.stateOf(redis);
  return virtualRollOver.summary({...state,count:state.day===watParts().date?state.count:0});
}
// Read-only input for the private cloud dry-run worker.
app.get('/api/sportybet/virtual-rollover/worker',async(req,res)=>{
  res.set('Cache-Control','no-store');
  const worker=require('./lib/rolloverWorkerQuote');
  if(!worker.authorized(req.get('authorization'),process.env.ROLLOVER_WORKER_TOKEN))return res.status(401).json({error:'unauthorized'});
  try{
    if(!rolloverRdpScheduler.status().running&&!bandScheduler.status().running)return res.json({status:'rdp_rollover_disabled'});
    const lane=req.query.band==='1'?virtualRollOver.BAND:virtualRollOver.RDP;
    if(lane===virtualRollOver.BAND?!bandScheduler.status().running:!rolloverRdpScheduler.status().running)return res.json({status:'rdp_rollover_disabled'});
    if(req.query.external!==undefined){
      const code=typeof req.query.external==='string'?req.query.external.trim().toUpperCase():'';
      if(!/^[A-Z0-9]{4,32}$/.test(code))return res.status(400).json({status:'invalid_external_code'});
      const rows=await withPublicSportyRequest(async()=>extractBookingOutcomes(await getBooking(code,{fresh:true})).map(normalizeBookingLeg),{signal:AbortSignal.timeout(12000)});
      if(rows.length<1||rows.length>lane.maxLegs)return res.json({code,status:'selection_count_out_of_range'});
      const markets={'12:total=0.5':'Over 0.5 Goals','13:total=4.5':'Under 4.5 Goals','13:total=5.5':'Under 5.5 Goals','68:13:total=3.5':'1st Half Under 3.5 Goals'};
      const seen=new Set();
      const marketKey=r=>String(r.marketId)==='68'?'68:'+r.outcomeId+':'+analyzerSpecifier(r.specifier):r.outcomeId+':'+analyzerSpecifier(r.specifier);
      for(const r of rows){
        if(!/^(vfootball|virtual\s*football)$/i.test(r.sport.trim())||!/^sr:match:\d+$/.test(r.eventId)||seen.has(r.eventId)||
           !r.home||!r.away||!['18','68'].includes(String(r.marketId))||!Object.hasOwn(markets,marketKey(r))||
           !Number.isFinite(r.odds)||r.odds<=1)return res.json({code,status:'unsupported_external_selection'});
        seen.add(r.eventId);
      }
      if(rows.some(r=>!(Date.parse(r.kickoffUtc)>Date.now()+20000)))return res.json({code,status:'closed_or_near_kickoff'});
      if(rows.some(r=>r.odds>lane.maxLegOdds))return res.json({code,status:'selection_odds_above_cap'});
      const odds=rows.reduce((acc,r)=>acc*r.odds,1);
      if(odds<lane.minOdds||odds>lane.maxOdds)return res.json({code,status:'odds_out_of_range'});
      const legs=rows.map(r=>({eventId:r.eventId,home:r.home,away:r.away,pick:markets[marketKey(r)],kickoffUtc:r.kickoffUtc,odds:r.odds}));
      return res.json({code,status:'quote_matches',odds,legs});
    }
    const redis=await getRedis();
    if(!redis)return res.status(503).json({error:'storage unavailable'});
    const {pending}=await virtualRollOver.stateOf(redis,lane);
    if(!pending)return res.json({status:'no_pending_ticket'});
    const {code,stake,legs}=pending;
    if(!/^[A-Z0-9]{4,32}$/i.test(code)||!Number.isSafeInteger(stake)||stake<=0||!Array.isArray(legs)||legs.length<1||legs.length>lane.maxLegs)
      return res.json({status:'invalid_pending_ticket'});
    const info={code,stakeKobo:stake,legs:legs.map(({eventId,home,away,pick,kickoffUtc,marketId,outcomeId,specifier})=>({eventId,home,away,pick,kickoffUtc,marketId:String(marketId),outcomeId:String(outcomeId),specifier:analyzerSpecifier(specifier)}))};
    if(typeof req.query.release==='string'&&req.query.release.trim().toUpperCase()===code){
      const state=await virtualRollOver.stateOf(redis,lane);
      if(state.pending?.code===code){state.pending=null;state.lastReason='worker_released';await redis.set(lane.key,JSON.stringify(state));}
      return res.json({status:'released',code});
    }
    if(legs.some(leg=>!lane.marketFields.includes(leg.field)))return res.json({status:'unsupported_rollover_selection',...info});
    if(req.query.quote!==code)return res.json({status:'pending',...info});
    const leadMs=lane.band?0:20000;
    if(legs.some(x=>!(Date.parse(x.kickoffUtc)>Date.now()+leadMs)))return res.json({status:'closed_or_near_kickoff',...info});
    const decoded=await withPublicSportyRequest(async()=>extractBookingOutcomes(await getBooking(code,{fresh:true})).map(normalizeBookingLeg),{signal:AbortSignal.timeout(12000)});
    if((await virtualRollOver.stateOf(redis,lane)).pending?.code!==code)return res.json({status:'ticket_changed'});
    return res.json({...info,...worker.compare(pending,decoded,analyzerSpecifier,Date.now(),{...lane,leadMs}),leadMs});
  }catch(err){
    console.warn('[Roll Over worker] Read failed:',err.code??err.name);
    return res.status(502).json({error:'Roll Over quote unavailable'});
  }
});
// The authenticated RDP worker acknowledges a verified account loss once.
app.post('/api/sportybet/virtual-rollover/worker/loss-reset',express.json({limit:'2kb'}),async(req,res)=>{
  res.set('Cache-Control','no-store');
  const worker=require('./lib/rolloverWorkerQuote');
  if(!worker.authorized(req.get('authorization'),process.env.ROLLOVER_WORKER_TOKEN))return res.status(401).json({error:'unauthorized'});
  const {orderId,dateKey}=req.body||{};
  if(typeof orderId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(orderId)||typeof dateKey!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(dateKey))
    return res.status(400).json({status:'invalid_loss_reset'});
  if(dateKey!==watParts().date)return res.json({status:'different_day'});
  try{
    const redis=await getRedis();
    if(!redis)return res.status(503).json({error:'storage unavailable'});
    const result=await virtualRollOver.resetRdpCodeCount(redis,{orderId,dateKey});
    return res.status(result.status==='busy'?503:200).json(result);
  }catch{return res.status(503).json({status:'loss_reset_unavailable'});}
});
// Independent final scores for an already placed RDP ticket.
app.post('/api/sportybet/virtual-rollover/worker/scores',express.json({limit:'8kb'}),async(req,res)=>{
  res.set('Cache-Control','no-store');
  const worker=require('./lib/rolloverWorkerQuote');
  if(!worker.authorized(req.get('authorization'),process.env.ROLLOVER_WORKER_TOKEN))return res.status(401).json({error:'unauthorized'});
  const legs=req.body?.legs;
  if(!Array.isArray(legs)||legs.length<1||legs.length>4||new Set(legs.map(row=>row?.eventId)).size!==legs.length||
     !legs.every(row=>/^sr:match:\d+$/.test(row?.eventId??'')&&
       [row.home,row.away].every(name=>typeof name==='string'&&name.length>0&&name.length<=128)&&
       Date.parse(row.kickoffUtc)<=Date.now()))return res.status(400).json({status:'invalid_result_request'});
  try{
    const signal=AbortSignal.timeout(12000);
    const results=await withPublicSportyRequest(()=>Promise.all(legs.map(async leg=>{
      const score=await virtualRollOver.resultFor(sportyDirect,leg,signal).catch(()=>null);
      return score&&!score.void?{eventId:leg.eventId,status:'final',homeGoals:score.h,awayGoals:score.a,firstHalfGoals:Number.isInteger(score.fh)?score.fh:null}:null;
    })),{signal});
    return res.json({status:'verified_results',results:results.filter(Boolean)});
  }catch{return res.status(502).json({status:'results_unavailable'});}
});

app.get('/api/sportybet/virtual-rollover',async(_req,res)=>{
  res.set('Cache-Control','no-store');
  try{res.json({summary:await virtualRollOverStatus()});}
  catch{res.status(503).json({error:'Roll Over status is temporarily unavailable.'});}
});

let rolloverPreviewCache=null,rolloverPreviewInFlight=null;
const runRolloverTest=async(createCode)=>{
  const redis=await getRedis();
  if(!redis)throw Error('Roll Over storage unavailable');
  const signal=AbortSignal.timeout(20000);
  return withPublicSportyRequest(()=>virtualRollOver.preview(redis,{signal,book:createCode?(legs=>withFreshSportyRequest(()=>bookBet(legs),{reset:true})):null}),{signal});
};
app.get('/api/sportybet/virtual-rollover/preview',async(_req,res)=>{
  res.set('Cache-Control','no-store');
  try{
    if(!rolloverPreviewCache||Date.now()-rolloverPreviewCache.at>=30000){
      if(!rolloverPreviewInFlight)rolloverPreviewInFlight=runRolloverTest(false)
        .then(data=>{rolloverPreviewCache={at:Date.now(),data};return data;})
        .catch(err=>{console.warn('[Roll Over preview]',err.message);rolloverPreviewCache={at:Date.now(),data:{error:'Roll Over preview is temporarily unavailable.'}};})
        .finally(()=>{rolloverPreviewInFlight=null;});
      await rolloverPreviewInFlight;
    }
    const data=rolloverPreviewCache.data;
    res.status(data.error?503:200).json(data);
  }catch{res.status(503).json({error:'Roll Over preview is temporarily unavailable.'});}
});
app.post('/api/telegram/virtual-rollover-test',express.json(),async(req,res)=>{
  if(!authorizeTelegramJob(req))return res.status(401).json({error:'unauthorized'});
  try{res.json(await runRolloverTest(req.body?.createCode===true));}
  catch(err){console.warn('[Roll Over test]',err.message);res.status(502).json({error:'Roll Over test did not complete. Check Render logs.'});}
});

let virtualDeskBusy=false;
app.post('/api/sportybet/virtual-ticket',express.json({limit:'24kb'}),async(req,res)=>{
  res.set('Cache-Control','no-store');
  if(virtualDeskBusy)return res.status(429).json({error:'A virtual ticket is already being built. Wait for it to finish.'});
  virtualDeskBusy=true;
  try{
    const book=legs=>withFreshSportyRequest(()=>bookBet(legs),{reset:true});
    if(req.body?.rebook===true){
      const signal=AbortSignal.timeout(45000);
      const data=await withPublicSportyRequest(()=>virtualRollOver.rebookDesk(req.body,{signal,book}),{signal});
      return res.json(data);
    }
    const redis=await getRedis();
    if(!redis)return res.status(503).json({error:'Virtual ticket storage is unavailable.'});
    const signal=AbortSignal.timeout(req.body?.session==='higher'||req.body?.session==='max-under'||req.body?.session==='bot-mix'||req.body?.session==='rate-home'||req.body?.session==='rate-any'?55000:25000);
    const data=await withPublicSportyRequest(()=>virtualRollOver.buildDesk(redis,req.body||{},{signal,book:req.body?.createCode===true?book:null}),{signal});
    res.json(data);
  }catch(err){
    const message=String(err.message||'').slice(0,180);
    console.warn('[Virtual ticket]',message);
    res.status(502).json({error:/booking|share code|SportyBet|no longer open|timed out/i.test(message)?message:'Virtual ticket did not finish. Try again in a moment.'});
  }
  finally{virtualDeskBusy=false;}
});

const httpServer=app.listen(PORT, () => {
  console.log(`Matchday site listening on :${PORT}`);
  publicCacheScheduler.start();floorScheduler.start();rolloverScheduler.start();rolloverRdpScheduler.start();bandScheduler.start();
  console.log(`[SportyBet access] Public data reads; booking mode=${sportyDirect.sessionStatus().bookingMode}`);
  void (async()=>{
    try{
      const redis=await getRedis();
      const cleared=await forgetSportySocial(redis);
      console.log('[SportySocial] removed stored records',cleared.removed);
    }catch(err){console.warn('[SportySocial] stored records were not cleared',err.message);}
  })();
});
const stopSchedulers=()=>{publicCacheScheduler.stop();floorScheduler.stop();rolloverScheduler.stop();rolloverRdpScheduler.stop();};
httpServer.once('close',stopSchedulers);
process.once('SIGTERM',()=>{stopSchedulers();httpServer.close(()=>process.exit(0));});
process.once('SIGINT',()=>{stopSchedulers();httpServer.close(()=>process.exit(0));});
