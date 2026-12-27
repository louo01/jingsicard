'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn } = require('child_process');
const {
  TAGS,
  SCENARIO_MODES,
  APHORISM_CARDS,
  DILEMMA_CARDS,
  TRICK_CARDS,
  TRICK_DECK_COPIES,
  EVENT_CARDS,
  REACTION_STICKERS,
  AWARD_TITLES,
} = require('./data');

const VALID_LEVELS = new Set(['elementary', 'secondary', 'family', 'general', 'all']);
function normalizeLevel(lv) {
  if (lv === 'junior') return 'elementary';
  if (lv === 'senior') return 'secondary';
  return VALID_LEVELS.has(lv) ? lv : 'all';
}

const PORT = Number(process.env.PORT) || 3000;
const SHOULD_OPEN = process.argv.includes('--open');
const PUBLIC_DIR = __dirname;
const PUBLIC_FILES = new Set([
  '/index.html',
  '/data.js',
  '/config.js',
  '/supabase-mode.js',
  '/manifest.json',
  '/icon-192.png',
  '/icon-512.png',
  '/apple-touch-icon.png',
  '/icons-3d.webp',
  '/icons-3d.png',
  '/bgm_village_suite.mp3',
  '/bgm_village_suite.ogg',
]);
const MAX_PLAYERS = 8;
const HAND_SIZE = 5;
const OPENING_TRICKS = 2;
const ROOM_TTL_MS = 3 * 60 * 60 * 1000;
const AVATARS = ['🐼', '🦊', '🐰', '🐻', '🐱', '🐶', '🐨', '🐯', '🦁', '🐸', '🐧', '🦄'];
const BOT_NAMES = ['小暖機器人', '點燈夥伴', '同理小助教', '星光隊友', '向陽小幫手', '寬心學長', '微笑精靈'];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
};

/** @type {Map<string, any>} */
const rooms = new Map();

// ==================== 工具函式 ====================
function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function randomId(bytes = 8) {
  return crypto.randomBytes(bytes).toString('hex');
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  do {
    code = '';
    for (let i = 0; i < 4; i++) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
  } while (rooms.has(code));
  return code;
}

function sanitizeText(str, maxLen = 40) {
  if (typeof str !== 'string') return '';
  return str.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, maxLen);
}

function getLocalUrls() {
  const nets = os.networkInterfaces();
  const urls = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${PORT}`);
      }
    }
  }
  return urls;
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 64 * 1024) {
        req.destroy();
        reject(new Error('請求內容過大'));
        return;
      }
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('無效的 JSON 格式'));
      }
    });
    req.on('error', reject);
  });
}

// ==================== 房間與遊戲邏輯 ====================
const REMIND_AFTER_MS = 90 * 1000;

function defaultSettings() {
  return {
    mode: 'rounds',        // 'rounds' | 'score'
    roundsPerPlayer: 2,    // 1..10（預設每人 2 次）
    targetScore: 7,        // 5 | 7 | 10
    draftSeconds: 0,       // 0 (不限，預設) | 45 | 60 | 90
    discussSeconds: 0,     // 0 (不限，預設) | 60 | 90 | 120
    level: 'all',          // 'all' | 'elementary' | 'secondary' | 'family' | 'general'
    awardStyle: 'warm',    // 'warm' | 'fun'
    tricksEnabled: true,   // true (刺激錦囊版) | false (經典純淨版)
    eventsEnabled: true,   // true (正向事件卡) | false (無事件)
    betChargesInit: 2,     // 每人每局共鳴押寶券
  };
}

function createRoom(hostName, avatar, level) {
  const code = generateRoomCode();
  const hostId = 'p_' + randomId(6);
  const hostToken = randomId(16);
  const player = makePlayer({
    id: hostId,
    token: hostToken,
    name: hostName,
    avatar: AVATARS.includes(avatar) ? avatar : AVATARS[0],
    isBot: false,
  });

  const settings = defaultSettings();
  if (level) settings.level = normalizeLevel(level);

  const room = {
    code,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ownerId: hostId,
    phase: 'lobby', // lobby | stage-a | stage-b | stage-b-ready | stage-c | stage-d | end
    settings,
    players: [player],
    round: 0,
    totalRoundsPlanned: 0,
    hostIndex: 0,
    finishingCycle: false,
    dilemmaDeck: [],
    aphorismDeck: [],
    trickDeck: [],
    currentDilemma: null,
    currentEvent: null,
    lastEventId: null,
    proposals: [], // { id, authorId, card, actionText, presetStyle, presetTag, isCustom, usedTrick, bets: [], warmths: [] }
    chosenProposalId: null,
    chosenStickerId: null,
    roundLog: [],
    history: [],
    deadlineAt: null,
    pausedTimerRemaining: null,
    stageStartedAt: null,
    reminderSent: false,
    timerHandle: null,
    reminderHandle: null,
    botTimers: [],
    sseClients: new Map(), // clientId -> { res, viewerId, isSpectator }
    toastBroadcast: null,  // { id, icon, text }
  };

  rooms.set(code, room);
  return { room, player };
}

function makePlayer({ id, token, name, avatar, isBot }) {
  return {
    id,
    token,
    name,
    avatar,
    isBot: Boolean(isBot),
    connected: isBot ? true : false,
    score: 0,
    hand: [],
    tricks: [],
    pendingPeek: null,
    betCharges: 2,
    streak: 0,         // 獲選連勝
    betStreak: 0,      // 押寶連勝
    warmthTokens: 0,   // 累積 2 枚自動換 +1 分
    warmthConverted: 0,
    wins: 0,
    betSuccess: 0,
    warmthGiven: 0,
    warmthReceived: 0,
    lastDrawnCardId: null,
    lastDrawnCardIds: [],
    bestFitCardId: null,
    submitted: false,
    roundBetUsed: false,
    roundWarmthUsed: false,
    hostCount: 0,
  };
}

function clearTimers(room) {
  if (room.timerHandle) {
    clearTimeout(room.timerHandle);
    room.timerHandle = null;
  }
  if (room.reminderHandle) {
    clearTimeout(room.reminderHandle);
    room.reminderHandle = null;
  }
  if (room.botTimers.length) {
    room.botTimers.forEach(t => clearTimeout(t));
    room.botTimers = [];
  }
}

function formatPendingNames(players) {
  const names = players.slice(0, 4).map(p => p.name);
  return names.join('、') + (players.length > 4 ? ` 等 ${players.length} 人` : '');
}

function scheduleStageReminder(room) {
  room.stageStartedAt = Date.now();
  room.reminderSent = false;
  if (room.reminderHandle) {
    clearTimeout(room.reminderHandle);
    room.reminderHandle = null;
  }
  const phase = room.phase;
  const limitSec = phase === 'stage-b' ? room.settings.draftSeconds : room.settings.discussSeconds;
  if (limitSec > 0 && limitSec <= 90) return;

  room.reminderHandle = setTimeout(() => {
    if (room.phase !== phase || room.reminderSent) return;
    if (room.pausedTimerRemaining !== null) return;
    const host = currentHost(room);
    if (phase === 'stage-b') {
      const pending = room.players.filter(p => p.id !== host.id && !p.submitted);
      if (!pending.length) return;
      room.reminderSent = true;
      emitToast(
        room,
        `已過 90 秒！提醒 ${formatPendingNames(pending)} 還沒決定，可以先選一句送出${room.settings.tricksEnabled ? '（也可以利用手上的錦囊妙計喔！）' : '喔～'}`,
        '⏰'
      );
      touch(room);
      broadcastRoom(room);
    } else if (phase === 'stage-c') {
      room.reminderSent = true;
      emitToast(room, `已過 90 秒！提醒當事人「${host.name}」可以選出最觸動你的提案囉～`, '⏰');
      touch(room);
      broadcastRoom(room);
    }
  }, REMIND_AFTER_MS);
}

function touch(room) {
  room.updatedAt = Date.now();
}

function emitToast(room, text, icon = '✨') {
  room.toastBroadcast = { id: randomId(4), icon, text };
}

function buildTrickDeck() {
  const deck = [];
  for (let i = 0; i < TRICK_DECK_COPIES; i++) {
    TRICK_CARDS.forEach(t => {
      deck.push({ ...t, uid: `tr_${t.id}_${i}_${randomId(3)}` });
    });
  }
  return shuffle(deck);
}

function drawTrick(room, avoidIds) {
  if (!room.trickDeck || room.trickDeck.length === 0) {
    room.trickDeck = buildTrickDeck();
  }
  if (avoidIds && avoidIds.size > 0) {
    const diffIdx = room.trickDeck.findIndex(t => !avoidIds.has(t.id));
    if (diffIdx !== -1) return room.trickDeck.splice(diffIdx, 1)[0];
  }
  return room.trickDeck.pop();
}

function drawOpeningTricks(room) {
  const tricks = [];
  const usedIds = new Set();
  for (let i = 0; i < OPENING_TRICKS; i++) {
    const tr = drawTrick(room, usedIds);
    tricks.push(tr);
    usedIds.add(tr.id);
  }
  return tricks;
}

// 情境專屬關鍵字排除（避免非相關主題抽到差異過大的靜思語）
const FAMILY_ONLY_IDS = new Set([2, 23, 24, 26, 53, 56, 58]);
const PARENTING_ONLY_IDS = new Set([59]);
const ECO_ONLY_IDS = new Set([31, 100]);

const DILEMMA_MATCH_RULES = [
  // 1. 家庭・孝順・長輩
  { rx: /父母|爸媽|孝|長輩|阿公|阿嬤|獨居|公婆|岳父|教養|子女|孩子/, tags: ['#感恩', '#同理'], kw: ['父母', '孝順', '報恩', '知恩', '陪伴父母', '傳家', '家庭是永遠的學校', '誰更愛誰'] },
  // 2. 環保・惜物・浪費
  { rx: /環保|垃圾|冷氣|寶特瓶|地球|廚餘|浪費|資源/, tags: ['#感恩', '#行動'], kw: ['環保', '愛護身邊物', '疼惜大地', '愛山、愛海', '惜福就會造福'] },
  // 3. 誠實・規則・誘惑
  { rx: /小抄|作弊|抄襲|抄\s*AI|說謊|謊|多找|弄丟|偷拿|詐騙|募款|翹課|電子煙|直銷/, tags: ['#誠實', '#行動'], kw: ['謊言', '是非要分明', '做壞事不能多我一人', '言重則信重', '對的事，做就對了', '自己做的功夫才牢靠', '不對的事', '道理不在於聽得多'] },
  // 4. 犯錯・道歉・負責・補救
  { rx: /撞倒|摔破|打破|弄髒|弄壞|忘記做|忘記.*家事|傳錯訊息|犯了.*錯誤|掉棒|借東西不還/, tags: ['#誠實', '#溝通'], kw: ['不怕錯', '改過', '為自己找藉口', '學點頭，學低頭', '理直要氣和', '原諒別人', '盡本分', '言重則信重', '一張白紙'] },
  // 5. 怒氣・衝突・路怒・插隊・噪音・酸言
  { rx: /亂切車道|插隊|噪音|冷戰|送錯餐|罵|脾氣|路怒|外放|酸|批評|綽號|網路上跟陌生人/, tags: ['#轉念', '#包容'], kw: ['生氣，就是拿別人的錯誤', '與自己、人事過不去', '學點頭，學低頭', '原諒別人，就是善待自己', '理直要氣和', '莫讓批評', '聽到壞話要善解', '口吐蓮花', '話多不如話少', '簡單，可以淨化人生'] },
  // 6. 團隊合作・吵架・幹部・分工
  { rx: /吵起來|排練|意見不同|意見不合|擺爛|搶功勞|收尾苦工|跨部門|合作|室友|輪班/, tags: ['#溝通', '#包容'], kw: ['心不平、氣不和', '團體和諧', '團體的美', '誰更愛誰', '心合、齊力', '有心，就能零距離', '身體力行做好榜樣', '理直要氣和', '縮小自己', '是非要放得下'] },
  // 7. 挫折・失敗・考試・毅力・拖延
  { rx: /考砸|考試|落選|失敗|作業|拖延|沒自信|怯場|撞牆|倦怠|十字路口|志願|值日生|打掃|廁所|上台|朗讀|打工|社團|甄選|不擅長|比較|學霸/, tags: ['#毅力', '#轉念'], kw: ['從失敗中站起來', '克服困難', '信心、毅力、勇氣', '不要小看自己', '滴水穿石', '善用時間', '空過一天', '甘願做，歡喜受', '盡本分', '無心做事', '不求事事如意', '守住現在', '多一個好習慣', '自己吃的飯', '做中學', '小事不做', '分分秒秒', '一個決心', '生命的長度'] },
  // 8. 友誼・同理・孤單・離別・助人
  { rx: /好朋友|新同學|吃醋|已讀|排擠|變故|離別|畢業|分班|羨慕|潮流|曖昧|感情|偏心|紀念日|稱讚|不熟|下雨|傘|忘記帶|毛孩|寵物|推車/, tags: ['#同理', '#感恩'], kw: ['心美看什麼都美', '計較得少', '欣賞他人', '有心，就能零距離', '幸福不是', '屋寬不如心寬', '清茶淡香', '有苦的人走不過來', '付出無所求', '帶著微笑', '面帶笑容', '增一分感恩心', '口說好話', '時時好心', '清淡生活', '歡喜心', '人間最美是溫情', '誰更愛誰', '簡單，可以淨化人生'] },
];

function getDilemmaMatchProfile(dilemma) {
  const d = dilemma || {};
  const titleCtx = `${d.title || ''}`;
  const fullCtx = `${titleCtx} ${d.mood || ''} ${d.text || ''}`;
  const isFamilyTheme = d.level === 'family' || /父母|爸媽|孝|長輩|阿公|阿嬤|獨居|公婆|岳父|教養|子女|孩子|家庭|家人|手足|兄弟|姊妹/.test(fullCtx);
  const isEcoTheme = /環保|垃圾|冷氣|寶特瓶|地球|廚餘|浪費|資源|回收|環境|自然/.test(fullCtx);
  const isSchoolStudent = d.level === 'elementary' || d.level === 'secondary';
  const presetTags = new Set((d.presets || []).map(p => p.tag).filter(Boolean));

  const boostTags = {};
  const boostKw = new Set();
  DILEMMA_MATCH_RULES.forEach(r => {
    const titleHit = r.rx.test(titleCtx);
    const bodyHit = r.rx.test(fullCtx);
    if (titleHit || bodyHit) {
      const w = titleHit ? 4 : 1;
      r.tags.forEach(t => { boostTags[t] = (boostTags[t] || 0) + w; });
      r.kw.forEach(k => boostKw.add(titleHit ? `T:${k}` : `B:${k}`));
    }
  });
  if (d.level === 'family') boostTags['#感恩'] = (boostTags['#感恩'] || 0) + 1;
  return { isFamilyTheme, isEcoTheme, isSchoolStudent, presetTags, boostTags, boostKw };
}

function buildDilemmaScorer(dilemma) {
  const prof = getDilemmaMatchProfile(dilemma);
  return card => {
    let s = 0;
    let mismatch = false;
    if (!prof.isFamilyTheme && FAMILY_ONLY_IDS.has(card.id)) mismatch = true;
    if (prof.isSchoolStudent && !prof.isFamilyTheme && PARENTING_ONLY_IDS.has(card.id)) mismatch = true;
    if (!prof.isEcoTheme && ECO_ONLY_IDS.has(card.id)) mismatch = true;

    (card.tags || []).forEach(t => {
      s += prof.boostTags[t] || 0;
      if (prof.presetTags.has(t)) s += 1;
    });
    prof.boostKw.forEach(entry => {
      const isTitle = entry.startsWith('T:');
      const kw = entry.slice(2);
      if (card.text.includes(kw)) s += isTitle ? 12 : 3;
    });
    if (mismatch) s -= 100;
    return { score: s, mismatch };
  };
}

// 評估一張提案（靜思語心法卡 × 行動做法）對目前情境的真實契合度
function scoreProposalForDilemma(dilemma, proposal, opts) {
  const includeSocial = opts && opts.includeSocial !== false;
  const prof = getDilemmaMatchProfile(dilemma);
  const cardScoreFn = buildDilemmaScorer(dilemma);
  const card = proposal.card || { id: -1, text: '', tags: [] };
  const cardEval = cardScoreFn(card);
  let score = cardEval.score * 1.4;

  // 1. 心法與行動標籤是否知行合一
  const cardTags = Array.isArray(card.tags) ? card.tags : [];
  const pTag = proposal.presetTag || '';
  if (pTag && cardTags.indexOf(pTag) !== -1) {
    score += 8;
  }

  // 2. 行動做法本身是否切合此情境的核心需求
  if (pTag && prof.boostTags[pTag]) {
    score += Math.min(prof.boostTags[pTag], 6) * 2.2;
  }

  // 3. 做法描述與情境關鍵字／情緒的額外共鳴
  const actText = `${proposal.presetStyle || ''} ${proposal.actionText || ''}`;
  const moodText = `${(dilemma && dilemma.mood) || ''}`;
  if (/委屈|焦急|緊張|害怕|孤單|難過|失落|挫折/.test(moodText) && /同理|傾聽|溫柔|安慰|深呼吸|體貼|陪伴/.test(actText)) {
    score += 4;
  }
  if (/生氣|憤怒|火大|煩|吵|爭執|衝突/.test(moodText) && /冷靜|深呼吸|平和|轉念|寬心|不責怪|給彼此|低頭/.test(actText)) {
    score += 4;
  }
  if (/猶豫|誠實|作弊|說謊|犯錯|道歉|弄壞/.test(moodText) && /誠實|道歉|承擔|負責|主動說明|補救|改過/.test(actText)) {
    score += 4;
  }

  // 4. 若明顯抽到毫不相干的靜思語（例如校園題用育兒句），重扣分避免亂選
  if (cardEval.mismatch) {
    score -= 60;
  }

  // 5. 同桌夥伴的真實共鳴／加溫作為溫和參考，不蓋過內容契合度
  if (includeSocial) {
    const wCount = Array.isArray(proposal.warmths) ? proposal.warmths.length : 0;
    const bCount = Array.isArray(proposal.bets) ? proposal.bets.length : 0;
    score += Math.min(wCount, 3) * 1.5 + Math.min(bCount, 2) * 0.8;
  }

  // 僅留極小隨機擾動作為同分破平手，不會讓差提案贏過好提案
  return score + Math.random() * 1.2;
}

function pickBestProposal(dilemma, proposals, opts) {
  if (!proposals || !proposals.length) return null;
  let best = null;
  let bestScore = -Infinity;
  for (let i = 0; i < proposals.length; i++) {
    const sc = scoreProposalForDilemma(dilemma, proposals[i], opts);
    if (sc > bestScore) {
      bestScore = sc;
      best = proposals[i];
    }
  }
  return best || proposals[0];
}

function pickBestBotDraft(dilemma, hand) {
  const presets = (dilemma && Array.isArray(dilemma.presets)) ? dilemma.presets : [];
  if (!hand || !hand.length || !presets.length) return null;
  const candidates = [];
  for (let i = 0; i < hand.length; i++) {
    for (let j = 0; j < presets.length; j++) {
      const pr = presets[j];
      const sc = scoreProposalForDilemma(dilemma, {
        card: hand[i],
        presetTag: pr.tag,
        presetStyle: pr.style,
        actionText: pr.text,
      }, { includeSocial: false });
      candidates.push({ card: hand[i], presetIndex: j, score: sc });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const topPool = candidates.slice(0, Math.min(2, candidates.length));
  return topPool[Math.floor(Math.random() * topPool.length)];
}

function pickThoughtfulSticker(proposal) {
  const pTag = (proposal && proposal.presetTag) || '';
  const styleText = `${(proposal && proposal.presetStyle) || ''} ${(proposal && proposal.actionText) || ''}`;
  let targetId = 'wise';
  if (pTag === '#同理' || pTag === '#包容' || /同理|傾聽|體貼|陪伴|寬心|理解/.test(styleText)) {
    targetId = 'understood';
  } else if (pTag === '#行動' || pTag === '#毅力' || pTag === '#誠實' || /行動|分工|補救|道歉|嘗試|負責|鍛鍊|立刻/.test(styleText)) {
    targetId = 'actionable';
  } else if (pTag === '#轉念' || pTag === '#感恩' || /轉念|放寬|安慰|放鬆|感恩|欣賞|緩和/.test(styleText)) {
    targetId = 'comforted';
  } else if (proposal && proposal.synergyMatch) {
    targetId = 'wise';
  }
  return REACTION_STICKERS.find(s => s.id === targetId) || REACTION_STICKERS[0];
}

function drawAphorism(room, excludeIds) {
  if (!room.aphorismDeck || room.aphorismDeck.length === 0) {
    room.aphorismDeck = shuffle(APHORISM_CARDS);
  }
  const ex = excludeIds || new Set();
  let candidates = room.aphorismDeck.filter(c => !ex.has(c.id));
  if (!candidates.length) {
    room.aphorismDeck = shuffle(APHORISM_CARDS);
    candidates = room.aphorismDeck.filter(c => !ex.has(c.id));
    if (!candidates.length) candidates = room.aphorismDeck;
  }

  let picked = null;
  if (room.currentDilemma) {
    const scoreFn = buildDilemmaScorer(room.currentDilemma);
    const evaluated = shuffle(candidates).map(c => {
      const res = scoreFn(c);
      return { card: c, score: res.score, mismatch: res.mismatch };
    });
    const safe = evaluated.filter(e => !e.mismatch);
    const basePool = safe.length ? safe : evaluated;
    basePool.sort((a, b) => b.score - a.score);

    // 挑選契合且保持多樣性的前段候選池，以加權隨機抽取避免僵化重複
    const maxScore = basePool[0].score;
    const minKeep = Math.min(basePool.length, 16);
    const maxKeep = Math.min(basePool.length, 32);
    let drawPool;
    if (maxScore >= 4) {
      const threshold = Math.max(2, Math.floor(maxScore * 0.4));
      const strong = basePool.filter(e => e.score >= threshold);
      drawPool = strong.length >= minKeep
        ? strong.slice(0, maxKeep)
        : basePool.slice(0, Math.min(basePool.length, 24));
    } else {
      drawPool = basePool;
    }

    const totalW = drawPool.reduce((acc, e) => acc + 1 + Math.max(0, e.score), 0);
    let roll = Math.random() * totalW;
    picked = drawPool[0].card;
    for (const e of drawPool) {
      roll -= (1 + Math.max(0, e.score));
      if (roll <= 0) { picked = e.card; break; }
    }
  } else {
    picked = candidates[candidates.length - 1];
  }

  const idx = room.aphorismDeck.findIndex(c => c.id === picked.id);
  if (idx !== -1) room.aphorismDeck.splice(idx, 1);
  return picked;
}

function dealOpeningHands(room) {
  room.players.forEach(p => {
    const hand = [];
    const ids = new Set();
    for (let i = 0; i < HAND_SIZE; i++) {
      const c = drawAphorism(room, ids);
      hand.push(c);
      ids.add(c.id);
    }
    p.hand = hand;
  });
}

function buildDilemmaDeck(level) {
  const norm = normalizeLevel(level);
  const pool = norm === 'all' ? DILEMMA_CARDS : DILEMMA_CARDS.filter(d => d.level === norm);
  return shuffle(pool.length ? pool : DILEMMA_CARDS);
}

function currentHost(room) {
  return room.players[room.hostIndex] || room.players[0];
}

function startGame(room) {
  clearTimers(room);
  room.dilemmaDeck = buildDilemmaDeck(room.settings.level);
  room.currentDilemma = room.dilemmaDeck.pop();
  room.aphorismDeck = shuffle(APHORISM_CARDS);
  room.trickDeck = room.settings.tricksEnabled ? buildTrickDeck() : [];
  room.round = 1;
  room.hostIndex = 0;
  room.finishingCycle = false;
  room.history = [];
  room.totalRoundsPlanned =
    room.settings.mode === 'rounds'
      ? room.players.length * room.settings.roundsPerPlayer
      : 0;

  room.players.forEach(p => {
    p.score = 0;
    p.hand = [];
    p.tricks = room.settings.tricksEnabled ? drawOpeningTricks(room) : [];
    p.pendingPeek = null;
    p.betCharges = room.settings.betChargesInit;
    p.streak = 0;
    p.betStreak = 0;
    p.warmthTokens = 0;
    p.warmthConverted = 0;
    p.wins = 0;
    p.betSuccess = 0;
    p.warmthGiven = 0;
    p.warmthReceived = 0;
    p.lastDrawnCardId = null;
    p.lastDrawnCardIds = [];
    p.bestFitCardId = null;
    p.submitted = false;
    p.roundBetUsed = false;
    p.roundWarmthUsed = false;
    p.hostCount = 0;
  });

  dealOpeningHands(room);
  startRound(room, true);
}

function pickRoundEvent(room) {
  if (!room.settings.eventsEnabled || !Array.isArray(EVENT_CARDS) || !EVENT_CARDS.length) return null;
  const pool = EVENT_CARDS.filter(e => e.id !== room.lastEventId);
  const src = pool.length ? pool : EVENT_CARDS;
  const ev = src[Math.floor(Math.random() * src.length)];
  room.lastEventId = ev.id;
  return ev;
}

function startRound(room, keepCurrentDilemma = false) {
  clearTimers(room);
  if (!keepCurrentDilemma) {
    if (room.dilemmaDeck.length === 0) {
      room.dilemmaDeck = buildDilemmaDeck(room.settings.level);
    }
    room.currentDilemma = room.dilemmaDeck.pop();
  }
  room.currentEvent = pickRoundEvent(room);
  room.proposals = [];
  room.chosenProposalId = null;
  room.chosenStickerId = null;
  room.roundLog = [];
  room.deadlineAt = null;
  room.pausedTimerRemaining = null;
  room.stageStartedAt = null;
  room.reminderSent = false;
  room.phase = 'stage-a';

  room.players.forEach(p => {
    p.submitted = false;
    p.roundBetUsed = false;
    p.roundWarmthUsed = false;
    p.bestFitCardId = null;
  });

  const host = currentHost(room);
  host.hostCount += 1;
  touch(room);
  broadcastRoom(room);

  // 如果當事人是 AI 機器人，2.2 秒後自動進入出招階段
  if (host.isBot) {
    const t = setTimeout(() => {
      if (room.phase === 'stage-a') goToStageB(room);
    }, 2400);
    room.botTimers.push(t);
  }
}

function goToStageB(room) {
  clearTimers(room);
  room.phase = 'stage-b';
  room.proposals = [];
  room.players.forEach(p => {
    p.submitted = false;
  });

  if (room.settings.draftSeconds > 0) {
    room.deadlineAt = Date.now() + room.settings.draftSeconds * 1000;
    room.timerHandle = setTimeout(() => {
      if (room.phase !== 'stage-b') return;
      autoCompleteMissingProposals(room);
    }, room.settings.draftSeconds * 1000 + 400);
  } else {
    room.deadlineAt = null;
  }

  scheduleStageReminder(room);
  emitToast(room, '秘密出招開始！請選擇最適合的靜思語與行動', '🃏');
  touch(room);
  broadcastRoom(room);
  scheduleBotSubmissions(room);
}

function useMulliganTrick(room, player, { trickUid, cardIds }) {
  if (!room.settings.tricksEnabled) return { ok: false, error: '目前為經典純淨版，未啟用錦囊卡' };
  if (room.phase !== 'stage-b') return { ok: false, error: '只能在出招階段使用錦囊卡喔！' };
  if (player.id === currentHost(room).id) return { ok: false, error: '當事人本回合不用換牌喔' };
  if (player.submitted) return { ok: false, error: '你已經送出提案囉！' };
  if (player.pendingPeek) return { ok: false, error: '請先完成眼前的三選一錦囊喔！' };

  const trIdx = (player.tricks || []).findIndex(t => t.uid === trickUid && t.id === 'mulligan');
  if (trIdx === -1) return { ok: false, error: '你沒有【心念轉折】錦囊卡' };

  const uniqIds = Array.isArray(cardIds) ? [...new Set(cardIds.map(Number))] : [];
  if (!uniqIds.length) return { ok: false, error: '請至少勾選 1 張要換掉的手牌' };
  if (uniqIds.length > player.hand.length) return { ok: false, error: '選取張數超過目前手牌' };
  const valid = uniqIds.every(id => player.hand.some(c => c.id === id));
  if (!valid) return { ok: false, error: '找不到選取的手牌，請重新操作' };

  player.tricks.splice(trIdx, 1);
  const removed = [];
  player.hand = player.hand.filter(c => {
    if (uniqIds.includes(c.id)) { removed.push(c); return false; }
    return true;
  });
  // 放回牌堆底，並依本回合情境抽出等量不重複新牌
  room.aphorismDeck.unshift(...shuffle(removed));
  const handIds = new Set(player.hand.map(c => c.id));
  const drawn = [];
  for (let i = 0; i < removed.length; i++) {
    const nc = drawAphorism(room, handIds);
    player.hand.push(nc);
    handIds.add(nc.id);
    drawn.push(nc.id);
  }
  player.lastDrawnCardId = drawn[drawn.length - 1] || null;
  player.lastDrawnCardIds = drawn;

  touch(room);
  broadcastRoom(room);
  return { ok: true, drawnIds: drawn };
}

function startPeek3Trick(room, player, { trickUid }) {
  if (!room.settings.tricksEnabled) return { ok: false, error: '目前為經典純淨版，未啟用錦囊卡' };
  if (room.phase !== 'stage-b') return { ok: false, error: '只能在出招階段使用錦囊卡喔！' };
  if (player.id === currentHost(room).id) return { ok: false, error: '當事人本回合不用抽牌喔' };
  if (player.submitted) return { ok: false, error: '你已經送出提案囉！' };
  if (player.pendingPeek) return { ok: false, error: '你已經有打開的三選一錦囊囉！' };

  const trIdx = (player.tricks || []).findIndex(t => t.uid === trickUid && t.id === 'peek3');
  if (trIdx === -1) return { ok: false, error: '你沒有【三選一錦囊】卡' };

  player.tricks.splice(trIdx, 1);
  const excludeIds = new Set((player.hand || []).map(c => c.id));
  const peekCards = [];
  for (let i = 0; i < 3; i++) {
    const c = drawAphorism(room, excludeIds);
    peekCards.push(c);
    excludeIds.add(c.id);
  }
  player.pendingPeek = peekCards;

  touch(room);
  broadcastRoom(room);
  return { ok: true };
}

function pickBestFitCardFromDeck(room, player) {
  const handIds = new Set((player.hand || []).map(c => c.id));
  const scoreFn = buildDilemmaScorer(room.currentDilemma);

  let candidates = (room.aphorismDeck || []).filter(c => !handIds.has(c.id));
  if (!candidates.length) {
    room.aphorismDeck = shuffle(APHORISM_CARDS);
    candidates = room.aphorismDeck.filter(c => !handIds.has(c.id));
  }
  const scored = shuffle(candidates).map(c => ({ card: c, score: scoreFn(c).score }));
  scored.sort((a, b) => b.score - a.score);
  const topPool = scored.slice(0, Math.min(3, scored.length));
  const picked = (topPool[Math.floor(Math.random() * topPool.length)] || scored[0]).card;

  const deckIdx = room.aphorismDeck.findIndex(c => c.id === picked.id);
  if (deckIdx !== -1) room.aphorismDeck.splice(deckIdx, 1);
  return picked;
}

function useBestFitTrick(room, player, { trickUid }) {
  if (!room.settings.tricksEnabled) return { ok: false, error: '目前為經典純淨版，未啟用錦囊卡' };
  if (room.phase !== 'stage-b') return { ok: false, error: '只能在出招階段使用錦囊卡喔！' };
  if (player.id === currentHost(room).id) return { ok: false, error: '當事人本回合不用抽牌喔' };
  if (player.submitted) return { ok: false, error: '你已經送出提案囉！' };
  if (player.pendingPeek) return { ok: false, error: '請先完成眼前的三選一錦囊喔！' };

  const trIdx = (player.tricks || []).findIndex(t => t.uid === trickUid && t.id === 'bestfit');
  if (trIdx === -1) return { ok: false, error: '你沒有【智慧指引】錦囊卡' };

  player.tricks.splice(trIdx, 1);
  const picked = pickBestFitCardFromDeck(room, player);
  player.hand.push(picked);
  player.lastDrawnCardId = picked.id;
  player.lastDrawnCardIds = [picked.id];
  player.bestFitCardId = picked.id;

  touch(room);
  broadcastRoom(room);
  return { ok: true, cardId: picked.id };
}

function pickPeek3Card(room, player, { cardId }) {
  if (room.phase !== 'stage-b') return { ok: false, error: '目前不在出招階段' };
  if (!player.pendingPeek || !player.pendingPeek.length) return { ok: false, error: '目前沒有待選擇的三選一錦囊' };

  const targetId = Number(cardId);
  const idx = player.pendingPeek.findIndex(c => c.id === targetId);
  if (idx === -1) return { ok: false, error: '找不到這張牌，請重新點選' };

  const [picked] = player.pendingPeek.splice(idx, 1);
  player.hand.push(picked);
  // 其餘 2 張洗回牌庫
  room.aphorismDeck = shuffle([...room.aphorismDeck, ...player.pendingPeek]);
  player.pendingPeek = null;
  player.lastDrawnCardId = picked.id;
  player.lastDrawnCardIds = [];

  touch(room);
  broadcastRoom(room);
  return { ok: true, pickedCardId: picked.id };
}

function submitPlayerProposal(room, player, { cardId, presetIndex, customText, useTrickUid }, isAuto = false) {
  if (room.phase !== 'stage-b') return { ok: false, error: '目前不是出招階段' };
  const host = currentHost(room);
  if (player.id === host.id) return { ok: false, error: '當事人本回合負責聆聽與選擇喔！' };
  if (player.submitted) return { ok: false, error: '你已經送出本回合提案囉！' };
  if (player.pendingPeek && player.pendingPeek.length && !isAuto) {
    return { ok: false, error: '請先完成眼前的【三選一錦囊】喔！' };
  }

  const cardIdx = player.hand.findIndex(c => c.id === Number(cardId));
  if (cardIdx === -1) return { ok: false, error: '找不到這張手牌，請重新點選' };
  const card = player.hand[cardIdx];

  const cleanCustom = sanitizeText(customText, 45);
  let preset = null;
  if (presetIndex !== undefined && presetIndex !== null && presetIndex !== '') {
    const pIdx = Number(presetIndex);
    if (Number.isInteger(pIdx) && pIdx >= 0 && pIdx < room.currentDilemma.presets.length) {
      preset = room.currentDilemma.presets[pIdx];
    }
  }

  if (!cleanCustom && !preset) {
    return { ok: false, error: '請先點選 1 個具體做法，或在文字欄寫下你的建議喔！' };
  }

  // 若有暗中使用【信心加倍】或【餘韻留存】
  let usedTrick = null;
  if (useTrickUid && room.settings.tricksEnabled && !isAuto) {
    const trIdx = (player.tricks || []).findIndex(t => t.uid === useTrickUid && (t.id === 'double' || t.id === 'keep'));
    if (trIdx === -1) return { ok: false, error: '找不到這張可搭配出招的錦囊卡' };
    const [tr] = player.tricks.splice(trIdx, 1);
    usedTrick = { id: tr.id, name: tr.name, emoji: tr.emoji };
  }

  const finalAction = cleanCustom || preset.text;
  const presetTag = preset ? preset.tag : null;
  const presetStyle = cleanCustom ? '自訂心意' : preset.style;
  const synergyMatch = Boolean(!cleanCustom && presetTag && card.tags.includes(presetTag));

  if (usedTrick && usedTrick.id === 'keep') {
    // 餘韻留存：這張靜思語留在手中，不補抽新牌
    player.lastDrawnCardId = null;
    player.lastDrawnCardIds = [];
  } else {
    player.hand.splice(cardIdx, 1);
    if (player.hand.length < HAND_SIZE) {
      const handIds = new Set(player.hand.map(c => c.id));
      const newCard = drawAphorism(room, handIds);
      player.hand.push(newCard);
      player.lastDrawnCardId = newCard.id;
      player.lastDrawnCardIds = [newCard.id];
    } else {
      // 因三選一錦囊手牌原本為 6 張，出牌後自然回到 5 張
      player.lastDrawnCardId = null;
      player.lastDrawnCardIds = [];
    }
  }
  player.submitted = true;

  room.proposals.push({
    id: 'prop_' + randomId(5),
    authorId: player.id,
    card,
    actionText: finalAction,
    presetStyle,
    presetTag,
    synergyMatch,
    isCustom: Boolean(cleanCustom),
    isAuto,
    usedTrick,
    bets: [],
    warmths: [],
  });

  // 檢查是否所有非當事人都已送出
  const submitters = room.players.filter(p => p.id !== host.id);
  const allDone = submitters.every(p => p.submitted);
  if (allDone) {
    enterStageBReady(room);
  } else {
    touch(room);
    broadcastRoom(room);
  }
  return { ok: true };
}

function autoCompleteMissingProposals(room) {
  const host = currentHost(room);
  const pending = room.players.filter(p => p.id !== host.id && !p.submitted);
  pending.forEach(p => {
    if (p.pendingPeek && p.pendingPeek.length) {
      room.aphorismDeck = shuffle([...room.aphorismDeck, ...p.pendingPeek]);
      p.pendingPeek = null;
    }
    if (!p.hand.length) p.hand.push(drawAphorism(room));
    const card = p.hand[0];
    const presetIdx = Math.floor(Math.random() * room.currentDilemma.presets.length);
    submitPlayerProposal(room, p, { cardId: card.id, presetIndex: presetIdx, customText: '' }, true);
  });
  if (room.phase === 'stage-b') enterStageBReady(room);
}

function enterStageBReady(room) {
  clearTimers(room);
  room.proposals = shuffle(room.proposals);
  room.deadlineAt = null;
  room.phase = 'stage-b-ready';
  emitToast(room, '全部提案收集完成！準備一起匿名公開', '🎉');
  touch(room);
  broadcastRoom(room);

  // 如果連房主都是自動／或 4 秒後自動公開也可以保留手動揭曉儀式感
  // 這裡讓房主或當事人按「公開提案」，若當事人與房主都能按
}

function goToStageC(room) {
  clearTimers(room);
  room.phase = 'stage-c';
  if (room.settings.discussSeconds > 0) {
    room.deadlineAt = Date.now() + room.settings.discussSeconds * 1000;
    room.pausedTimerRemaining = null;
  } else {
    room.deadlineAt = null;
  }
  scheduleStageReminder(room);
  touch(room);
  broadcastRoom(room);
  scheduleBotSupportsAndChoice(room);
}

function scheduleBotSubmissions(room) {
  const host = currentHost(room);
  const bots = room.players.filter(p => p.isBot && p.id !== host.id && !p.submitted);
  bots.forEach((bot, i) => {
    const delay = 1400 + i * 900 + Math.floor(Math.random() * 700);
    const t = setTimeout(() => {
      if (room.phase !== 'stage-b' || bot.submitted) return;
      // AI 仔細思考目前情境與手牌，挑選最契合的心法卡與行動做法
      const bestDraft = pickBestBotDraft(room.currentDilemma, bot.hand);
      const chosenCard = bestDraft ? bestDraft.card : bot.hand[0];
      const chosenPresetIdx = bestDraft ? bestDraft.presetIndex : 0;
      const submitTrick = (room.settings.tricksEnabled && Math.random() < 0.45)
        ? (bot.tricks || []).find(t => t.id === 'double' || t.id === 'keep')
        : null;
      submitPlayerProposal(room, bot, {
        cardId: chosenCard.id,
        presetIndex: chosenPresetIdx,
        customText: '',
        useTrickUid: submitTrick ? submitTrick.uid : null,
      }, false);
    }, delay);
    room.botTimers.push(t);
  });
}

function scheduleBotSupportsAndChoice(room) {
  const host = currentHost(room);
  const bots = room.players.filter(p => p.isBot);

  bots.forEach((bot, i) => {
    const others = room.proposals.filter(pr => pr.authorId !== bot.id);
    if (!others.length) return;
    const delay = 1600 + i * 800 + Math.floor(Math.random() * 700);
    const t = setTimeout(() => {
      if (room.phase !== 'stage-c') return;
      // 真心加溫：評估哪張提案最切合情境且溫暖有力
      const target = pickBestProposal(room.currentDilemma, others, { includeSocial: false });
      if (target && !bot.roundWarmthUsed && Math.random() < 0.85) {
        applySupport(room, bot, { proposalId: target.id, type: 'warmth', action: 'apply' });
      }
      // 貼心共鳴（非當事人且還有券）：押在內容最契合的提案
      if (target && bot.id !== host.id && !bot.roundBetUsed && bot.betCharges > 0 && Math.random() < 0.55) {
        applySupport(room, bot, { proposalId: target.id, type: 'bet', action: 'apply' });
      }
    }, delay);
    room.botTimers.push(t);
  });

  // 如果當事人是 AI 機器人，留出 12 秒讓玩家閱讀並加碼共鳴／加溫後，認真評估並選出最契合情境的提案
  if (host.isBot) {
    const t = setTimeout(() => {
      if (room.phase !== 'stage-c' || !room.proposals.length) return;
      const picked = pickBestProposal(room.currentDilemma, room.proposals, { includeSocial: true });
      const sticker = pickThoughtfulSticker(picked);
      chooseWinningProposal(room, picked.id, sticker.id);
    }, 12000);
    room.botTimers.push(t);
  }
}

function applySupport(room, player, { proposalId, type, action }) {
  if (room.phase !== 'stage-c') return { ok: false, error: '目前不是共鳴互動階段' };
  const prop = room.proposals.find(p => p.id === proposalId);
  if (!prop) return { ok: false, error: '找不到這張提案' };
  const host = currentHost(room);

  if (type === 'bet') {
    if (action === 'undo') {
      const idx = prop.bets.indexOf(player.id);
      if (idx === -1) return { ok: false, error: '你尚未對這張提案使用貼心共鳴' };
      prop.bets.splice(idx, 1);
      player.betCharges += 1;
      player.roundBetUsed = false;
      touch(room);
      broadcastRoom(room);
      return { ok: true, message: '已收回【貼心共鳴】券' };
    }
    if (player.id === host.id) {
      return { ok: false, error: '當事人負責選出獲勝提案，不能使用【貼心共鳴】喔！' };
    }
    // 私下阻擋，不對他人洩漏誰是作者
    if (prop.authorId === player.id) {
      return { ok: false, error: '這是你自己的提案喔！把共鳴機會留給其他夥伴吧 😊' };
    }
    if (player.roundBetUsed) {
      return { ok: false, error: '你本回合已經使用過【貼心共鳴】了（可先收回再改押）' };
    }
    if (player.betCharges <= 0) {
      return { ok: false, error: '你的【貼心共鳴】券已經用完囉！' };
    }
    prop.bets.push(player.id);
    player.betCharges -= 1;
    player.roundBetUsed = true;
    touch(room);
    broadcastRoom(room);
    return { ok: true, message: '已匿名使用【貼心共鳴】押寶！' };
  }

  if (type === 'warmth') {
    if (action === 'undo') {
      const idx = prop.warmths.indexOf(player.id);
      if (idx === -1) return { ok: false, error: '你尚未給這張提案送出真心加溫' };
      prop.warmths.splice(idx, 1);
      player.roundWarmthUsed = false;
      touch(room);
      broadcastRoom(room);
      return { ok: true, message: '已收回本回合的【真心加溫】愛心' };
    }
    if (prop.authorId === player.id) {
      return { ok: false, error: '這是你自己的提案喔！把愛心送給觸動你的夥伴吧 ❤️' };
    }
    if (prop.warmths.includes(player.id)) {
      return { ok: false, error: '你已經加溫過這張提案囉！' };
    }
    if (player.roundWarmthUsed) {
      return { ok: false, error: '每回合限送 1 顆真心加溫（可先收回再改送）' };
    }
    prop.warmths.push(player.id);
    player.roundWarmthUsed = true;
    touch(room);
    broadcastRoom(room);
    return { ok: true, message: '已匿名送出【真心加溫】❤️' };
  }

  return { ok: false, error: '不支援的機能卡類型' };
}

function chooseWinningProposal(room, proposalId, stickerId) {
  if (room.phase !== 'stage-c') return { ok: false, error: '目前不是選擇階段' };
  const chosen = room.proposals.find(p => p.id === proposalId);
  if (!chosen) return { ok: false, error: '找不到這張提案' };

  clearTimers(room);
  room.deadlineAt = null;
  room.chosenProposalId = proposalId;
  const sticker = REACTION_STICKERS.find(s => s.id === stickerId) || REACTION_STICKERS[0];
  room.chosenStickerId = sticker.id;

  const host = currentHost(room);
  const author = room.players.find(p => p.id === chosen.authorId);
  const ev = room.settings.eventsEnabled ? room.currentEvent : null;
  const evId = ev ? ev.id : '';
  const winBasePts = evId === 'tea_spark' ? 3 : 2;
  const synergyPts = evId === 'harmony_day' ? 2 : 1;
  const betPts = evId === 'gentle_echo' ? 2 : 1;
  const warmthCap = evId === 'double_warmth' ? 3 : 2;
  const warmthTokenGain = evId === 'warm_breeze' ? 2 : 1;
  const logs = [];

  // 1. 更新連勝火花：獲選作者連勝+1，其他出招者連勝歸零（不扣分！）
  room.players.forEach(p => {
    if (p.id === host.id) return;
    if (p.id === author.id) {
      p.streak += 1;
    } else {
      p.streak = 0;
    }
  });

  // 2. 獲選作者基本分 +2（若為【暖茶加持】事件則 +3；若暗中使用【信心加倍】，再額外 +2！）
  author.score += winBasePts;
  author.wins += 1;
  logs.push({
    type: 'win',
    icon: '👑',
    playerId: author.id,
    playerName: author.name,
    points: winBasePts,
    text: `${author.name} 的提案獲選「${sticker.emoji} ${sticker.label}」，獲得 +${winBasePts} 分${evId === 'tea_spark' ? '（🫖 暖茶加持）' : ''}！`,
  });

  if (chosen.usedTrick && chosen.usedTrick.id === 'double') {
    author.score += 2;
    logs.push({
      type: 'trick-double',
      icon: '🌟',
      playerId: author.id,
      playerName: author.name,
      points: 2,
      text: `${author.name} 暗中使用【信心加倍】成功翻倍，額外 +2 分（共 +${winBasePts + 2} 分）！`,
    });
  }

  // 2.5 隱藏契合（無提示驚喜）：獲選提案的行動標籤若與靜思語標籤一致，額外 +1 分（默契日 +2 分）
  if (chosen.synergyMatch) {
    author.score += synergyPts;
    logs.push({
      type: 'synergy',
      icon: '✨',
      playerId: author.id,
      playerName: author.name,
      points: synergyPts,
      text: `${author.name} 的行動與靜思語標籤「${chosen.presetTag}」隱藏契合，額外 +${synergyPts} 分${evId === 'harmony_day' ? '（✨ 默契日）' : ''}！`,
    });
  }

  // 3. 連勝火花（2 連勝以上額外 +1）
  if (author.streak >= 2) {
    author.score += 1;
    logs.push({
      type: 'streak',
      icon: '🔥',
      playerId: author.id,
      playerName: author.name,
      points: 1,
      text: `${author.name} 達成 ${author.streak} 連勝火花，額外 +1 分！`,
    });
  }

  // 5. 貼心共鳴（押寶）
  const bettersThisRound = new Set();
  room.proposals.forEach(pr => {
    pr.bets.forEach(bettorId => {
      bettersThisRound.add(bettorId);
      const bettor = room.players.find(p => p.id === bettorId);
      if (!bettor) return;
      if (pr.id === chosen.id) {
        bettor.score += betPts;
        bettor.betSuccess += 1;
        bettor.betStreak += 1;
        logs.push({
          type: 'bet',
          icon: '🤝',
          playerId: bettor.id,
          playerName: bettor.name,
          points: betPts,
          text: `${bettor.name}【貼心共鳴】猜中當事人心意，獲得 +${betPts} 分${evId === 'gentle_echo' ? '（🔔 共鳴日）' : ''}！`,
        });
        if (bettor.betStreak >= 2) {
          bettor.score += 1;
          logs.push({
            type: 'bet-streak',
            icon: '🔮',
            playerId: bettor.id,
            playerName: bettor.name,
            points: 1,
            text: `${bettor.name} 連續 ${bettor.betStreak} 次押中【心電感應】，額外 +1 分！`,
          });
        }
      } else {
        bettor.betStreak = 0;
      }
    });
  });

  // 6. 真心加溫：雙贏暖心經濟（作者每回合加溫分上限 +2／滿心日 +3；送出者每累積 2 枚暖心徽章換 +1 分）
  room.proposals.forEach(pr => {
    if (!pr.warmths.length) return;
    const prAuthor = room.players.find(p => p.id === pr.authorId);
    const gained = Math.min(warmthCap, pr.warmths.length);
    prAuthor.score += gained;
    prAuthor.warmthReceived += pr.warmths.length;
    logs.push({
      type: 'warmth-received',
      icon: '❤️',
      playerId: prAuthor.id,
      playerName: prAuthor.name,
      points: gained,
      text: `${prAuthor.name} 收到 ${pr.warmths.length} 顆【真心加溫】，獲得 +${gained} 分${pr.warmths.length > warmthCap ? `（單回合上限 ${warmthCap} 分）` : ''}！`,
    });

    pr.warmths.forEach(giverId => {
      const giver = room.players.find(p => p.id === giverId);
      if (!giver) return;
      giver.warmthGiven += 1;
      giver.warmthTokens += warmthTokenGain;
      while (giver.warmthTokens >= 2) {
        giver.warmthTokens -= 2;
        giver.warmthConverted += 1;
        giver.score += 1;
        logs.push({
          type: 'warmth-bonus',
          icon: '💖',
          playerId: giver.id,
          playerName: giver.name,
          points: 1,
          text: `${giver.name} 集滿 2 枚暖心徽章，兌換 +1 分${evId === 'warm_breeze' ? '（🍃 暖風日加成）' : ''}！`,
        });
      }
    });
  });

  room.roundLog = logs;
  room.history.push({
    round: room.round,
    hostName: host.name,
    dilemmaTitle: room.currentDilemma.title,
    dilemmaEmoji: room.currentDilemma.emoji,
    aphorismText: chosen.card.text,
    aphorismTags: chosen.card.tags,
    actionText: chosen.actionText,
    authorName: author.name,
    synergyMatch: Boolean(chosen.synergyMatch),
    synergyTag: chosen.synergyMatch ? chosen.presetTag : null,
    eventName: ev ? `${ev.emoji} ${ev.name}` : null,
    sticker,
  });

  // 檢查是否達成結束條件（但一律補完當輪，保證每個人當過一樣多次當事人！）
  if (room.settings.mode === 'score' && room.players.some(p => p.score >= room.settings.targetScore)) {
    room.finishingCycle = true;
  }

  room.phase = 'stage-d';
  touch(room);
  broadcastRoom(room);
  return { ok: true };
}

function isGameFinished(room) {
  const cycleComplete = room.round % room.players.length === 0;
  if (room.settings.mode === 'rounds') {
    return room.round >= room.totalRoundsPlanned;
  }
  return room.finishingCycle && cycleComplete;
}

function nextRoundOrEnd(room) {
  if (isGameFinished(room)) {
    clearTimers(room);
    room.phase = 'end';
    room.deadlineAt = null;
    touch(room);
    broadcastRoom(room);
    return;
  }
  room.round += 1;
  room.hostIndex = (room.hostIndex + 1) % room.players.length;
  startRound(room);
}

// ==================== 視角客製化投影（嚴格防作弊／防劇透） ====================
function buildClientView(room, viewerId, isSpectator) {
  const viewer = room.players.find(p => p.id === viewerId) || null;
  const host = currentHost(room);
  const submitters = room.players.filter(p => p.id !== host.id);
  const submittedCount = submitters.filter(p => p.submitted).length;

  const publicPlayers = room.players.map((p, idx) => ({
    id: p.id,
    name: p.name,
    avatar: p.avatar,
    isBot: p.isBot,
    isOwner: p.id === room.ownerId,
    isHost: idx === room.hostIndex,
    connected: p.isBot || p.connected,
    score: p.score,
    betCharges: p.betCharges,
    streak: p.streak,
    warmthTokens: p.warmthTokens,
    submitted: room.phase === 'stage-b' ? p.submitted : false,
    hostCount: p.hostCount,
    wins: p.wins,
    betSuccess: p.betSuccess,
    warmthGiven: p.warmthGiven,
    warmthReceived: p.warmthReceived,
  }));

  let proposalsView = [];
  if (room.phase === 'stage-c') {
    proposalsView = room.proposals.map((pr, idx) => ({
      id: pr.id,
      label: `提案 ${String.fromCharCode(65 + idx)}`,
      card: pr.card,
      actionText: pr.actionText,
      presetStyle: pr.presetStyle,
      isCustom: pr.isCustom,
      // 匿名保護：不回傳 authorId、authorName、也不暴露誰按了愛心／押寶
      betCount: pr.bets.length,
      warmthCount: pr.warmths.length,
      isMine: Boolean(viewer && pr.authorId === viewer.id),
      myBet: Boolean(viewer && pr.bets.includes(viewer.id)),
      myWarmth: Boolean(viewer && pr.warmths.includes(viewer.id)),
    }));
  } else if (room.phase === 'stage-d') {
    proposalsView = room.proposals.map((pr, idx) => {
      const author = room.players.find(p => p.id === pr.authorId);
      return {
        id: pr.id,
        label: `提案 ${String.fromCharCode(65 + idx)}`,
        card: pr.card,
        actionText: pr.actionText,
        presetStyle: pr.presetStyle,
        presetTag: pr.presetTag,
        synergyMatch: Boolean(pr.synergyMatch),
        isCustom: pr.isCustom,
        isAuto: pr.isAuto,
        usedTrick: pr.usedTrick || null,
        authorId: pr.authorId,
        authorName: author ? author.name : '夥伴',
        authorAvatar: author ? author.avatar : '🙂',
        isWinner: pr.id === room.chosenProposalId,
        betNames: pr.bets.map(id => (room.players.find(p => p.id === id) || {}).name).filter(Boolean),
        warmthNames: pr.warmths.map(id => (room.players.find(p => p.id === id) || {}).name).filter(Boolean),
      };
    });
  }

  let awards = null;
  if (room.phase === 'end') {
    awards = computeAwards(room);
  }

  return {
    code: room.code,
    phase: room.phase,
    settings: room.settings,
    ownerId: room.ownerId,
    round: room.round,
    totalRoundsPlanned: room.totalRoundsPlanned,
    finishingCycle: room.finishingCycle,
    isLastRound: room.phase === 'stage-d' ? isGameFinished(room) : false,
    hostId: host ? host.id : null,
    hostName: host ? host.name : '',
    serverNow: Date.now(),
    deadlineAt: room.deadlineAt,
    stageStartedAt: room.stageStartedAt || null,
    reminderSent: Boolean(room.reminderSent),
    timerPaused: room.pausedTimerRemaining !== null,
    dilemmaRemaining: room.dilemmaDeck.length,
    aphorismRemaining: room.aphorismDeck.length,
    trickRemaining: (room.trickDeck || []).length,
    currentDilemma: room.currentDilemma,
    currentEvent: room.settings.eventsEnabled ? (room.currentEvent || null) : null,
    secretTrickCount: room.phase === 'stage-c' ? room.proposals.filter(pr => Boolean(pr.usedTrick)).length : 0,
    players: publicPlayers,
    submittedCount,
    totalSubmitters: submitters.length,
    proposals: proposalsView,
    chosenProposalId: room.chosenProposalId,
    chosenSticker: room.chosenStickerId ? REACTION_STICKERS.find(s => s.id === room.chosenStickerId) : null,
    roundLog: room.phase === 'stage-d' ? room.roundLog : [],
    history: room.phase === 'end' ? room.history : [],
    awards,
    toast: room.toastBroadcast,
    me: viewer
      ? {
          id: viewer.id,
          name: viewer.name,
          avatar: viewer.avatar,
          isOwner: viewer.id === room.ownerId,
          isHost: Boolean(host && viewer.id === host.id),
          isSpectator: false,
          score: viewer.score,
          betCharges: viewer.betCharges,
          roundBetUsed: viewer.roundBetUsed,
          roundWarmthUsed: viewer.roundWarmthUsed,
          warmthTokens: viewer.warmthTokens,
          submitted: viewer.submitted,
          lastDrawnCardId: viewer.lastDrawnCardId || null,
          lastDrawnCardIds: viewer.lastDrawnCardIds || [],
          bestFitCardId: viewer.bestFitCardId || null,
          tricks: room.settings.tricksEnabled ? (viewer.tricks || []) : [],
          pendingPeek: room.settings.tricksEnabled ? (viewer.pendingPeek || null) : null,
          hand: viewer.hand,
        }
      : {
          id: null,
          isOwner: false,
          isHost: false,
          isSpectator: Boolean(isSpectator),
        },
  };
}

function pickTiedLeaders(players, scoreFn) {
  const max = Math.max(...players.map(scoreFn));
  if (max <= 0) return { value: 0, names: [] };
  return {
    value: max,
    names: players.filter(p => scoreFn(p) === max).map(p => p.name),
  };
}

function computeAwards(room) {
  const titles = AWARD_TITLES[room.settings.awardStyle] || AWARD_TITLES.warm;
  const sorted = [...room.players].sort((a, b) => b.score - a.score);
  const topScore = sorted[0] ? sorted[0].score : 0;
  const winners = sorted.filter(p => p.score === topScore).map(p => p.name);

  return {
    topScore,
    winners,
    leaderboard: sorted.map(p => ({
      id: p.id,
      name: p.name,
      avatar: p.avatar,
      score: p.score,
      wins: p.wins,
      betSuccess: p.betSuccess,
      warmthGiven: p.warmthGiven,
      warmthReceived: p.warmthReceived,
    })),
    specials: [
      { key: 'wise', ...titles.wise, ...pickTiedLeaders(room.players, p => p.wins) },
      { key: 'team', ...titles.team, ...pickTiedLeaders(room.players, p => p.betSuccess) },
      { key: 'warm', ...titles.warm, ...pickTiedLeaders(room.players, p => p.warmthGiven) },
      { key: 'popular', ...titles.popular, ...pickTiedLeaders(room.players, p => p.warmthReceived) },
    ],
  };
}

function broadcastRoom(room) {
  for (const [clientId, client] of room.sseClients.entries()) {
    try {
      const payload = JSON.stringify(buildClientView(room, client.viewerId, client.isSpectator));
      client.res.write(`data: ${payload}\n\n`);
    } catch {
      room.sseClients.delete(clientId);
    }
  }
}

function authenticatePlayer(room, token) {
  if (!token) return null;
  return room.players.find(p => !p.isBot && p.token === token) || null;
}

// ==================== 定期清理閒置房間 ====================
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (now - room.updatedAt > ROOM_TTL_MS && room.sseClients.size === 0) {
      clearTimers(room);
      rooms.delete(code);
    }
  }
}, 10 * 60 * 1000).unref();

// ==================== HTTP 伺服器路由 ====================
function serveStatic(req, reqPath, res) {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  if (!PUBLIC_FILES.has(safePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not Found');
  }
  const fullPath = path.join(PUBLIC_DIR, safePath.slice(1));
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.stat(fullPath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }
    const ext = path.extname(fullPath).toLowerCase();
    const isMedia = ext === '.mp3' || ext === '.ogg';
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const total = stat.size;
    const range = req && req.headers ? req.headers.range : null;

    if (range && isMedia) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (!m) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        return res.end();
      }
      let start = m[1] ? parseInt(m[1], 10) : 0;
      let end = m[2] ? parseInt(m[2], 10) : total - 1;
      if (!m[1] && m[2]) {
        start = Math.max(0, total - parseInt(m[2], 10));
        end = total - 1;
      }
      if (isNaN(start) || isNaN(end) || start > end || start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        return res.end();
      }
      end = Math.min(end, total - 1);
      res.writeHead(206, {
        'Content-Type': contentType,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Cache-Control': 'public, max-age=86400',
      });
      if (req.method === 'HEAD') return res.end();
      const stream = fs.createReadStream(fullPath, { start, end });
      stream.on('error', () => { if (!res.headersSent) res.writeHead(500); res.end(); });
      return stream.pipe(res);
    }

    const isCacheable = isMedia || ext === '.png' || ext === '.webp' || ext === '.svg';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
      'Cache-Control': isCacheable ? 'public, max-age=86400' : 'no-cache',
    });
    if (req && req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(fullPath);
    stream.on('error', () => { if (!res.headersSent) res.writeHead(500); res.end(); });
    stream.pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = reqUrl.pathname;

  try {
    // 0. 健康檢查（雲端部署平台用）
    if (req.method === 'GET' && pathname === '/healthz') {
      return sendJson(res, 200, { ok: true, rooms: rooms.size, uptime: Math.round(process.uptime()) });
    }

    // 1. 基本資訊
    if (req.method === 'GET' && pathname === '/api/info') {
      return sendJson(res, 200, {
        port: PORT,
        lanUrls: getLocalUrls(),
        aphorismCount: APHORISM_CARDS.length,
        dilemmaCount: DILEMMA_CARDS.length,
        tags: TAGS,
        scenarioModes: SCENARIO_MODES,
        trickCards: TRICK_CARDS,
        reactionStickers: REACTION_STICKERS,
        awardTitles: AWARD_TITLES,
        avatars: AVATARS,
        supabase: {
          url: process.env.SUPABASE_URL || '',
          anonKey: process.env.SUPABASE_ANON_KEY || '',
        },
      });
    }

    // 2. 建立房間
    if (req.method === 'POST' && pathname === '/api/rooms') {
      const body = await readJsonBody(req);
      const name = sanitizeText(body.name, 10) || '房主';
      const { room, player } = createRoom(name, body.avatar, body.level);
      return sendJson(res, 201, {
        ok: true,
        roomCode: room.code,
        playerId: player.id,
        playerToken: player.token,
        name: player.name,
        avatar: player.avatar,
      });
    }

    // 3. 房間相關 API
    const roomMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{4})(?:\/([a-z0-9-]+))?$/);
    if (roomMatch) {
      const code = roomMatch[1].toUpperCase();
      const action = roomMatch[2] || '';
      const room = rooms.get(code);
      if (!room) {
        return sendJson(res, 404, { ok: false, error: '找不到這個房號，請確認是否輸入正確' });
      }

      // 3a. SSE 即時連線串流
      if (req.method === 'GET' && action === 'stream') {
        const token = reqUrl.searchParams.get('token') || '';
        const isSpectator = reqUrl.searchParams.get('spectator') === '1';
        const player = isSpectator ? null : authenticatePlayer(room, token);
        if (!isSpectator && !player) {
          return sendJson(res, 401, { ok: false, error: '登入憑證已失效，請重新加入房間' });
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write('\n');

        const clientId = randomId(6);
        room.sseClients.set(clientId, {
          res,
          viewerId: player ? player.id : null,
          isSpectator,
        });

        if (player) {
          player.connected = true;
          touch(room);
          broadcastRoom(room);
        } else {
          res.write(`data: ${JSON.stringify(buildClientView(room, null, true))}\n\n`);
        }

        const pingTimer = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(pingTimer);
          }
        }, 20000);

        req.on('close', () => {
          clearInterval(pingTimer);
          room.sseClients.delete(clientId);
          if (player) {
            const stillOnline = [...room.sseClients.values()].some(c => c.viewerId === player.id);
            if (!stillOnline) {
              player.connected = false;
              touch(room);
              broadcastRoom(room);
            }
          }
        });
        return;
      }

      // 3b. 加入房間
      if (req.method === 'POST' && action === 'join') {
        const body = await readJsonBody(req);
        // 支援自動重連
        if (body.token) {
          const existing = authenticatePlayer(room, body.token);
          if (existing) {
            return sendJson(res, 200, {
              ok: true,
              rejoined: true,
              roomCode: room.code,
              playerId: existing.id,
              playerToken: existing.token,
              name: existing.name,
              avatar: existing.avatar,
            });
          }
        }
        if (body.spectator) {
          return sendJson(res, 200, {
            ok: true,
            spectator: true,
            roomCode: room.code,
          });
        }
        if (room.phase !== 'lobby') {
          return sendJson(res, 409, { ok: false, error: '遊戲已經開始囉！你可以先用「投影幕／觀戰模式」一起參與' });
        }
        if (room.players.length >= MAX_PLAYERS) {
          return sendJson(res, 409, { ok: false, error: `房間已滿（最多 ${MAX_PLAYERS} 人）` });
        }
        const name = sanitizeText(body.name, 10);
        if (!name) return sendJson(res, 400, { ok: false, error: '請先輸入你的暱稱喔！' });
        if (room.players.some(p => p.name.toLowerCase() === name.toLowerCase())) {
          return sendJson(res, 409, { ok: false, error: '房間裡已經有同名的夥伴了，加個座號或綽號區分一下吧！' });
        }

        const usedAvatars = new Set(room.players.map(p => p.avatar));
        const avatar = AVATARS.includes(body.avatar)
          ? body.avatar
          : AVATARS.find(a => !usedAvatars.has(a)) || AVATARS[0];

        const player = makePlayer({
          id: 'p_' + randomId(6),
          token: randomId(16),
          name,
          avatar,
          isBot: false,
        });
        room.players.push(player);
        emitToast(room, `${player.avatar} ${player.name} 加入房間囉！`, '👋');
        touch(room);
        broadcastRoom(room);

        return sendJson(res, 200, {
          ok: true,
          roomCode: room.code,
          playerId: player.id,
          playerToken: player.token,
          name: player.name,
          avatar: player.avatar,
        });
      }

      // 之後的動作都需驗證玩家身分
      const body = await readJsonBody(req);
      const token = req.headers['x-player-token'] || body.token || '';
      const player = authenticatePlayer(room, token);
      if (!player) {
        return sendJson(res, 401, { ok: false, error: '請先加入房間' });
      }
      const isOwner = player.id === room.ownerId;
      const isRoundHost = currentHost(room).id === player.id;

      // 3c. 更新設定（僅房主）
      if (req.method === 'POST' && action === 'settings') {
        if (!isOwner) return sendJson(res, 403, { ok: false, error: '只有房主可以調整設定喔' });
        if (room.phase !== 'lobby') return sendJson(res, 409, { ok: false, error: '遊戲進行中無法修改賽制' });
        const s = room.settings;
        if (body.mode === 'rounds' || body.mode === 'score') s.mode = body.mode;
        if (body.roundsPerPlayer !== undefined) {
          const rp = Number(body.roundsPerPlayer);
          if (Number.isInteger(rp) && rp >= 1 && rp <= 10) s.roundsPerPlayer = rp;
        }
        if ([5, 7, 10, 12].includes(Number(body.targetScore))) s.targetScore = Number(body.targetScore);
        if ([0, 45, 60, 90].includes(Number(body.draftSeconds))) s.draftSeconds = Number(body.draftSeconds);
        if ([0, 60, 90, 120].includes(Number(body.discussSeconds))) s.discussSeconds = Number(body.discussSeconds);
        if (body.level !== undefined) s.level = normalizeLevel(body.level);
        if (typeof body.tricksEnabled === 'boolean') s.tricksEnabled = body.tricksEnabled;
        if (typeof body.eventsEnabled === 'boolean') s.eventsEnabled = body.eventsEnabled;
        if (['warm', 'fun'].includes(body.awardStyle)) s.awardStyle = body.awardStyle;
        if ([2, 3].includes(Number(body.betChargesInit))) s.betChargesInit = Number(body.betChargesInit);
        touch(room);
        broadcastRoom(room);
        return sendJson(res, 200, { ok: true });
      }

      // 3d. 加入 / 移除 AI 練習夥伴（僅房主、大廳階段）
      if (req.method === 'POST' && action === 'bot') {
        if (!isOwner) return sendJson(res, 403, { ok: false, error: '只有房主可以增減 AI 夥伴' });
        if (room.phase !== 'lobby') return sendJson(res, 409, { ok: false, error: '遊戲進行中無法增減玩家' });
        if (body.op === 'add') {
          if (room.players.length >= MAX_PLAYERS) {
            return sendJson(res, 409, { ok: false, error: `房間已滿（最多 ${MAX_PLAYERS} 人）` });
          }
          const botName = BOT_NAMES.find(n => !room.players.some(p => p.name === n)) || `AI夥伴${room.players.length}`;
          const used = new Set(room.players.map(p => p.avatar));
          const avatar = AVATARS.find(a => !used.has(a)) || '🤖';
          const bot = makePlayer({
            id: 'bot_' + randomId(4),
            token: '',
            name: botName,
            avatar: '🤖',
            isBot: true,
          });
          bot.avatar = avatar === '🤖' ? '🤖' : avatar;
          bot.avatar = '🤖';
          room.players.push(bot);
          emitToast(room, `AI 練習夥伴「${bot.name}」已入座`, '🤖');
        } else if (body.op === 'remove') {
          const idx = room.players.findIndex(p => p.isBot && (!body.botId || p.id === body.botId));
          if (idx === -1) return sendJson(res, 404, { ok: false, error: '目前沒有 AI 夥伴' });
          const [removed] = room.players.splice(idx, 1);
          emitToast(room, `已移除 ${removed.name}`, '👋');
        }
        touch(room);
        broadcastRoom(room);
        return sendJson(res, 200, { ok: true });
      }

      // 3e. 開始遊戲（僅房主）
      if (req.method === 'POST' && action === 'start') {
        if (!isOwner) return sendJson(res, 403, { ok: false, error: '只有房主可以開始遊戲喔' });
        if (room.players.length < 3) {
          return sendJson(res, 400, { ok: false, error: '至少需要 3 位玩家才能開桌（可先加入 AI 夥伴體驗！）' });
        }
        startGame(room);
        return sendJson(res, 200, { ok: true });
      }

      // 3f. 換一張困境卡（當事人或房主）
      if (req.method === 'POST' && action === 'reroll') {
        if (room.phase !== 'stage-a') return sendJson(res, 409, { ok: false, error: '目前無法換牌' });
        if (!isOwner && !isRoundHost) return sendJson(res, 403, { ok: false, error: '只有當事人或房主可以換困境卡喔' });
        if (room.dilemmaDeck.length === 0) {
          return sendJson(res, 409, { ok: false, error: '已經沒有其他困境卡可換囉！' });
        }
        room.dilemmaDeck.unshift(room.currentDilemma);
        room.currentDilemma = room.dilemmaDeck.pop();
        if (room.round === 1) {
          room.aphorismDeck = shuffle(APHORISM_CARDS);
          dealOpeningHands(room);
        }
        emitToast(room, '已更換一張新的困境卡！', '🔄');
        touch(room);
        broadcastRoom(room);
        return sendJson(res, 200, { ok: true });
      }

      // 3g. 進入出招階段 B（當事人或房主）
      if (req.method === 'POST' && action === 'go-stage-b') {
        if (room.phase !== 'stage-a') return sendJson(res, 409, { ok: false, error: '目前不在困境階段' });
        if (!isOwner && !isRoundHost) return sendJson(res, 403, { ok: false, error: '請由當事人或房主按確認開始' });
        goToStageB(room);
        return sendJson(res, 200, { ok: true });
      }

      // 3h. 提交提案
      if (req.method === 'POST' && action === 'submit') {
        const result = submitPlayerProposal(room, player, body, false);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      // 3h-1. 錦囊卡操作：心念轉折 / 三選一錦囊
      if (req.method === 'POST' && action === 'trick-mulligan') {
        const result = useMulliganTrick(room, player, body);
        return sendJson(res, result.ok ? 200 : 400, result);
      }
      if (req.method === 'POST' && action === 'trick-peek-start') {
        const result = startPeek3Trick(room, player, body);
        return sendJson(res, result.ok ? 200 : 400, result);
      }
      if (req.method === 'POST' && action === 'trick-peek-pick') {
        const result = pickPeek3Card(room, player, body);
        return sendJson(res, result.ok ? 200 : 400, result);
      }
      if (req.method === 'POST' && action === 'trick-bestfit') {
        const result = useBestFitTrick(room, player, body);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      // 3i. 房主提前結束出招並補足
      if (req.method === 'POST' && action === 'force-reveal') {
        if (room.phase !== 'stage-b') return sendJson(res, 409, { ok: false, error: '目前不在出招階段' });
        if (!isOwner) return sendJson(res, 403, { ok: false, error: '只有房主可以提早結束倒數' });
        autoCompleteMissingProposals(room);
        return sendJson(res, 200, { ok: true });
      }

      // 3j. 防暴雷過場 → 公開提案 C（當事人或房主）
      if (req.method === 'POST' && action === 'go-stage-c') {
        if (room.phase !== 'stage-b-ready') return sendJson(res, 409, { ok: false, error: '提案還沒全部收集完成' });
        if (!isOwner && !isRoundHost) return sendJson(res, 403, { ok: false, error: '等待當事人或房主公開提案' });
        goToStageC(room);
        return sendJson(res, 200, { ok: true });
      }

      // 3k. 暫停／繼續討論計時（房主或當事人）
      if (req.method === 'POST' && action === 'toggle-timer') {
        if (room.phase !== 'stage-c') return sendJson(res, 409, { ok: false, error: '目前沒有討論計時器' });
        if (!isOwner && !isRoundHost) return sendJson(res, 403, { ok: false, error: '只有房主或當事人可控制計時器' });
        if (room.pausedTimerRemaining !== null) {
          room.deadlineAt = Date.now() + room.pausedTimerRemaining;
          room.pausedTimerRemaining = null;
        } else if (room.deadlineAt) {
          room.pausedTimerRemaining = Math.max(0, room.deadlineAt - Date.now());
          room.deadlineAt = null;
        }
        touch(room);
        broadcastRoom(room);
        return sendJson(res, 200, { ok: true });
      }

      // 3l. 正向機能卡（貼心共鳴 / 真心加溫）
      if (req.method === 'POST' && action === 'support') {
        const result = applySupport(room, player, body);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      // 3m. 當事人選出獲勝提案
      if (req.method === 'POST' && action === 'choose') {
        if (!isRoundHost && !isOwner) {
          return sendJson(res, 403, { ok: false, error: '請由本回合當事人選出最喜歡的提案喔！' });
        }
        if (!isRoundHost) {
          return sendJson(res, 403, { ok: false, error: `請等待當事人「${currentHost(room).name}」做決定喔！` });
        }
        const result = chooseWinningProposal(room, body.proposalId, body.stickerId);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      // 3n. 下一回合 / 查看頒獎台
      if (req.method === 'POST' && action === 'next') {
        if (room.phase !== 'stage-d') return sendJson(res, 409, { ok: false, error: '尚未到結算階段' });
        if (!isOwner && !isRoundHost) return sendJson(res, 403, { ok: false, error: '等待房主或當事人進入下一回合' });
        nextRoundOrEnd(room);
        return sendJson(res, 200, { ok: true });
      }

      // 3o. 重新開局（同房間）
      if (req.method === 'POST' && action === 'restart') {
        if (!isOwner) return sendJson(res, 403, { ok: false, error: '只有房主可以重新開局' });
        clearTimers(room);
        if (body.toLobby) {
          room.phase = 'lobby';
          room.deadlineAt = null;
          room.round = 0;
          room.history = [];
          touch(room);
          broadcastRoom(room);
        } else {
          startGame(room);
        }
        return sendJson(res, 200, { ok: true });
      }

      // 3p. 離開房間
      if (req.method === 'POST' && action === 'leave') {
        const idx = room.players.findIndex(p => p.id === player.id);
        if (idx !== -1 && room.phase === 'lobby') {
          room.players.splice(idx, 1);
          if (room.ownerId === player.id) {
            const nextOwner = room.players.find(p => !p.isBot);
            if (nextOwner) room.ownerId = nextOwner.id;
          }
          emitToast(room, `${player.name} 離開了房間`, '👋');
          touch(room);
          broadcastRoom(room);
        }
        return sendJson(res, 200, { ok: true });
      }

      return sendJson(res, 404, { ok: false, error: '未知的操作' });
    }

    // 靜態網頁與音訊
    if (req.method === 'GET' || req.method === 'HEAD') {
      return serveStatic(req, pathname, res);
    }

    sendJson(res, 404, { ok: false, error: 'Not Found' });
  } catch (err) {
    console.error('[Server Error]', err);
    sendJson(res, 500, { ok: false, error: err.message || '伺服器發生錯誤' });
  }
});

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    // 忽略自動開啟瀏覽器失敗（仍可手動開啟網址）
  }
}

server.on('error', err => {
  if (err && err.code === 'EADDRINUSE') {
    const localUrl = `http://localhost:${PORT}`;
    console.log('\n=================================================');
    console.log(`ℹ️  連接埠 ${PORT} 已在使用中（遊戲伺服器應該已經開好了！）`);
    console.log(`👉  正在為您開啟：${localUrl}`);
    console.log('=================================================\n');
    if (SHOULD_OPEN) openBrowser(localUrl);
    process.exit(0);
  }
  console.error('[Server Fatal Error]', err);
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  const localUrl = `http://localhost:${PORT}`;
  const urls = getLocalUrls();
  console.log('\n=================================================');
  console.log('🎴  心靈轉折王｜多人連線靜思語卡牌遊戲 伺服器已啟動');
  console.log('=================================================');
  console.log(`本機網址：${localUrl}`);
  if (urls.length) {
    console.log('同 Wi-Fi 手機／平板／電腦請開啟：');
    urls.forEach(u => console.log(`  👉 ${u}`));
  }
  console.log(`內建牌庫：${APHORISM_CARDS.length} 句靜思語 × ${DILEMMA_CARDS.length} 張校園困境卡`);
  console.log('關閉此視窗或按 Ctrl+C 可停止伺服器\n');
  if (SHOULD_OPEN) {
    openBrowser(localUrl);
  }
});
