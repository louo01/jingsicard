'use strict';

// ==================== Supabase 跨區域網路即時連線轉接層 ====================
// 使用同一套遊戲規則與 public/data.js，讓不同 Wi-Fi / 4G / 5G 的玩家即時同步遊玩。
// 資料庫採樂觀鎖 (version) 避免多人同時出招覆蓋，並使用 Supabase Realtime 推送更新。
(function () {
  const ROOT = typeof window !== 'undefined' ? window : (typeof global !== 'undefined' ? global : {});
  const MAX_PLAYERS = 8;
  const HAND_SIZE = 5;
  const OPENING_TRICKS = 2;
  const AVATARS = ['🐼', '🦊', '🐰', '🐻', '🐱', '🐶', '🐨', '🐯', '🦁', '🐸', '🐧', '🦄'];
  const BOT_NAMES = ['小暖機器人', '點燈夥伴', '同理小助教', '星光隊友', '向陽小幫手', '寬心學長', '微笑精靈'];

  function getData() {
    if (!ROOT.JINGSI_DATA) throw new Error('找不到題庫資料（data.js）');
    return ROOT.JINGSI_DATA;
  }

  function randomHex(len = 12) {
    const size = Math.ceil(len / 2);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const arr = new Uint8Array(size);
      crypto.getRandomValues(arr);
      return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('').slice(0, len);
    }
    let out = '';
    for (let i = 0; i < size; i++) {
      out += Math.floor(Math.random() * 256).toString(16).padStart(2, '0');
    }
    return out.slice(0, len);
  }

  function genCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let s = '';
    for (let i = 0; i < 4; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return s;
  }

  function shuffle(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function cleanText(str, maxLen = 45) {
    if (typeof str !== 'string') return '';
    return str.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, maxLen);
  }

  const REMIND_AFTER_MS = 90 * 1000;

  function defaultSettings() {
    return {
      mode: 'rounds',
      roundsPerPlayer: 2,
      targetScore: 7,
      draftSeconds: 0,
      discussSeconds: 0,
      level: 'all',
      awardStyle: 'warm',
      tricksEnabled: true,
      eventsEnabled: true,
      betChargesInit: 2,
    };
  }

  function formatPendingNames(players) {
    const names = players.slice(0, 4).map(p => p.name);
    return names.join('、') + (players.length > 4 ? ` 等 ${players.length} 人` : '');
  }

  function makePlayer({ id, token, name, avatar, isBot }) {
    return {
      id, token, name, avatar,
      isBot: Boolean(isBot),
      connected: true,
      lastSeenAt: Date.now(),
      score: 0,
      hand: [],
      tricks: [],
      pendingPeek: null,
      betCharges: 2,
      streak: 0,
      betStreak: 0,
      warmthTokens: 0,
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

  function buildTrickDeck() {
    const { TRICK_CARDS, TRICK_DECK_COPIES } = getData();
    const copies = TRICK_DECK_COPIES || 4;
    const deck = [];
    for (let i = 0; i < copies; i++) {
      TRICK_CARDS.forEach(t => {
        deck.push({ ...t, uid: `tr_${t.id}_${i}_${randomHex(6)}` });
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

  const FAMILY_ONLY_IDS = new Set([2, 23, 24, 26, 53, 56, 58]);
  const PARENTING_ONLY_IDS = new Set([59]);
  const ECO_ONLY_IDS = new Set([31, 100]);

  const DILEMMA_MATCH_RULES = [
    { rx: /父母|爸媽|孝|長輩|阿公|阿嬤|獨居|公婆|岳父|教養|子女|孩子/, tags: ['#感恩', '#同理'], kw: ['父母', '孝順', '報恩', '知恩', '陪伴父母', '傳家', '家庭是永遠的學校', '誰更愛誰'] },
    { rx: /環保|垃圾|冷氣|寶特瓶|地球|廚餘|浪費|資源/, tags: ['#感恩', '#行動'], kw: ['環保', '愛護身邊物', '疼惜大地', '愛山、愛海', '惜福就會造福'] },
    { rx: /小抄|作弊|抄襲|抄\s*AI|說謊|謊|多找|弄丟|偷拿|詐騙|募款|翹課|電子煙|直銷/, tags: ['#誠實', '#行動'], kw: ['謊言', '是非要分明', '做壞事不能多我一人', '言重則信重', '對的事，做就對了', '自己做的功夫才牢靠', '不對的事', '道理不在於聽得多'] },
    { rx: /撞倒|摔破|打破|弄髒|弄壞|忘記做|忘記.*家事|傳錯訊息|犯了.*錯誤|掉棒|借東西不還/, tags: ['#誠實', '#溝通'], kw: ['不怕錯', '改過', '為自己找藉口', '學點頭，學低頭', '理直要氣和', '原諒別人', '盡本分', '言重則信重', '一張白紙'] },
    { rx: /亂切車道|插隊|噪音|冷戰|送錯餐|罵|脾氣|路怒|外放|酸|批評|綽號|網路上跟陌生人/, tags: ['#轉念', '#包容'], kw: ['生氣，就是拿別人的錯誤', '與自己、人事過不去', '學點頭，學低頭', '原諒別人，就是善待自己', '理直要氣和', '莫讓批評', '聽到壞話要善解', '口吐蓮花', '話多不如話少', '簡單，可以淨化人生'] },
    { rx: /吵起來|排練|意見不同|意見不合|擺爛|搶功勞|收尾苦工|跨部門|合作|室友|輪班/, tags: ['#溝通', '#包容'], kw: ['心不平、氣不和', '團體和諧', '團體的美', '誰更愛誰', '心合、齊力', '有心，就能零距離', '身體力行做好榜樣', '理直要氣和', '縮小自己', '是非要放得下'] },
    { rx: /考砸|考試|落選|失敗|作業|拖延|沒自信|怯場|撞牆|倦怠|十字路口|志願|值日生|打掃|廁所|上台|朗讀|打工|社團|甄選|不擅長|比較|學霸/, tags: ['#毅力', '#轉念'], kw: ['從失敗中站起來', '克服困難', '信心、毅力、勇氣', '不要小看自己', '滴水穿石', '善用時間', '空過一天', '甘願做，歡喜受', '盡本分', '無心做事', '不求事事如意', '守住現在', '多一個好習慣', '自己吃的飯', '做中學', '小事不做', '分分秒秒', '一個決心', '生命的長度'] },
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

    const cardTags = Array.isArray(card.tags) ? card.tags : [];
    const pTag = proposal.presetTag || '';
    if (pTag && cardTags.indexOf(pTag) !== -1) {
      score += 8;
    }
    if (pTag && prof.boostTags[pTag]) {
      score += Math.min(prof.boostTags[pTag], 6) * 2.2;
    }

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
    if (cardEval.mismatch) {
      score -= 60;
    }
    if (includeSocial) {
      const wCount = Array.isArray(proposal.warmths) ? proposal.warmths.length : 0;
      const bCount = Array.isArray(proposal.bets) ? proposal.bets.length : 0;
      score += Math.min(wCount, 3) * 1.5 + Math.min(bCount, 2) * 0.8;
    }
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
    const stickers = getData().REACTION_STICKERS || [];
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
    return stickers.find(s => s.id === targetId) || stickers[0];
  }

  function drawAphorism(room, excludeIds) {
    const { APHORISM_CARDS } = getData();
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
      for (let i = 0; i < drawPool.length; i++) {
        roll -= (1 + Math.max(0, drawPool[i].score));
        if (roll <= 0) { picked = drawPool[i].card; break; }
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

  const VALID_LEVELS = new Set(['elementary', 'secondary', 'family', 'general', 'all']);
  function normalizeLevel(lv) {
    if (lv === 'junior') return 'elementary';
    if (lv === 'senior') return 'secondary';
    return VALID_LEVELS.has(lv) ? lv : 'all';
  }

  function buildDilemmaDeck(level) {
    const { DILEMMA_CARDS } = getData();
    const norm = normalizeLevel(level);
    const pool = norm === 'all' ? DILEMMA_CARDS : DILEMMA_CARDS.filter(d => d.level === norm);
    return shuffle(pool.length ? pool : DILEMMA_CARDS);
  }

  function currentHost(room) {
    return room.players[room.hostIndex] || room.players[0];
  }

  function emitToast(room, text, icon = '✨') {
    room.toastBroadcast = { id: randomHex(8), icon, text };
  }

  function isGameFinished(room) {
    const cycleComplete = room.round % room.players.length === 0;
    if (room.settings.mode === 'rounds') return room.round >= room.totalRoundsPlanned;
    return room.finishingCycle && cycleComplete;
  }

  function pickRoundEvent(room) {
    const events = getData().EVENT_CARDS;
    if (!room.settings.eventsEnabled || !Array.isArray(events) || !events.length) return null;
    const pool = events.filter(e => e.id !== room.lastEventId);
    const src = pool.length ? pool : events;
    const ev = src[Math.floor(Math.random() * src.length)];
    room.lastEventId = ev.id;
    return ev;
  }

  function startRound(room, keepCurrentDilemma) {
    if (!keepCurrentDilemma) {
      if (!room.dilemmaDeck || room.dilemmaDeck.length === 0) {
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
    if (host) host.hostCount = (host.hostCount || 0) + 1;
  }

  function startGame(room) {
    room.dilemmaDeck = buildDilemmaDeck(room.settings.level);
    room.currentDilemma = room.dilemmaDeck.pop();
    room.aphorismDeck = shuffle(getData().APHORISM_CARDS);
    room.trickDeck = room.settings.tricksEnabled ? buildTrickDeck() : [];
    room.round = 1;
    room.hostIndex = 0;
    room.finishingCycle = false;
    room.history = [];
    room.totalRoundsPlanned =
      room.settings.mode === 'rounds' ? room.players.length * room.settings.roundsPerPlayer : 0;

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
    if (!uniqIds.every(id => player.hand.some(c => c.id === id))) {
      return { ok: false, error: '找不到選取的手牌，請重新操作' };
    }

    player.tricks.splice(trIdx, 1);
    const removed = [];
    player.hand = player.hand.filter(c => {
      if (uniqIds.includes(c.id)) { removed.push(c); return false; }
      return true;
    });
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
    return { ok: true };
  }

  function pickBestFitCardFromDeck(room, player) {
    const { APHORISM_CARDS } = getData();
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
    room.aphorismDeck = shuffle([...room.aphorismDeck, ...player.pendingPeek]);
    player.pendingPeek = null;
    player.lastDrawnCardId = picked.id;
    player.lastDrawnCardIds = [];
    return { ok: true, pickedCardId: picked.id };
  }

  function submitProposal(room, player, { cardId, presetIndex, customText, useTrickUid }, isAuto = false) {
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

    const cleanCustom = cleanText(customText, 45);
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
        player.lastDrawnCardId = null;
        player.lastDrawnCardIds = [];
      }
    }
    player.submitted = true;

    room.proposals.push({
      id: 'prop_' + randomHex(10),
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

    const submitters = room.players.filter(p => p.id !== host.id);
    if (submitters.every(p => p.submitted)) {
      room.proposals = shuffle(room.proposals);
      room.deadlineAt = null;
      room.phase = 'stage-b-ready';
      emitToast(room, '全部提案收集完成！準備一起匿名公開', '🎉');
    }
    return { ok: true };
  }

  function autoCompleteMissing(room) {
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
      submitProposal(room, p, { cardId: card.id, presetIndex: presetIdx, customText: '' }, true);
    });
    if (room.phase === 'stage-b') {
      room.proposals = shuffle(room.proposals);
      room.deadlineAt = null;
      room.phase = 'stage-b-ready';
      emitToast(room, '全部提案收集完成！準備一起匿名公開', '🎉');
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
        return { ok: true, message: '已收回【貼心共鳴】券' };
      }
      if (player.id === host.id) return { ok: false, error: '當事人負責選出獲勝提案，不能使用【貼心共鳴】喔！' };
      if (prop.authorId === player.id) return { ok: false, error: '這是你自己的提案喔！把共鳴機會留給其他夥伴吧 😊' };
      if (player.roundBetUsed) return { ok: false, error: '你本回合已經使用過【貼心共鳴】了（可先收回再改押）' };
      if (player.betCharges <= 0) return { ok: false, error: '你的【貼心共鳴】券已經用完囉！' };
      prop.bets.push(player.id);
      player.betCharges -= 1;
      player.roundBetUsed = true;
      return { ok: true, message: '已匿名使用【貼心共鳴】押寶！' };
    }

    if (type === 'warmth') {
      if (action === 'undo') {
        const idx = prop.warmths.indexOf(player.id);
        if (idx === -1) return { ok: false, error: '你尚未給這張提案送出真心加溫' };
        prop.warmths.splice(idx, 1);
        player.roundWarmthUsed = false;
        return { ok: true, message: '已收回本回合的【真心加溫】愛心' };
      }
      if (prop.authorId === player.id) return { ok: false, error: '這是你自己的提案喔！把愛心送給觸動你的夥伴吧 ❤️' };
      if (prop.warmths.includes(player.id)) return { ok: false, error: '你已經加溫過這張提案囉！' };
      if (player.roundWarmthUsed) return { ok: false, error: '每回合限送 1 顆真心加溫（可先收回再改送）' };
      prop.warmths.push(player.id);
      player.roundWarmthUsed = true;
      return { ok: true, message: '已匿名送出【真心加溫】❤️' };
    }
    return { ok: false, error: '不支援的機能卡類型' };
  }

  function chooseWinner(room, proposalId, stickerId) {
    const { REACTION_STICKERS } = getData();
    if (room.phase !== 'stage-c') return { ok: false, error: '目前不是選擇階段' };
    const chosen = room.proposals.find(p => p.id === proposalId);
    if (!chosen) return { ok: false, error: '找不到這張提案' };

    room.deadlineAt = null;
    room.pausedTimerRemaining = null;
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

    room.players.forEach(p => {
      if (p.id === host.id) return;
      p.streak = p.id === author.id ? p.streak + 1 : 0;
    });

    author.score += winBasePts;
    author.wins += 1;
    logs.push({
      type: 'win', icon: '👑', playerId: author.id, playerName: author.name, points: winBasePts,
      text: `${author.name} 的提案獲選「${sticker.emoji} ${sticker.label}」，獲得 +${winBasePts} 分${evId === 'tea_spark' ? '（🫖 暖茶加持）' : ''}！`,
    });

    if (chosen.usedTrick && chosen.usedTrick.id === 'double') {
      author.score += 2;
      logs.push({
        type: 'trick-double', icon: '🌟', playerId: author.id, playerName: author.name, points: 2,
        text: `${author.name} 暗中使用【信心加倍】成功翻倍，額外 +2 分（共 +${winBasePts + 2} 分）！`,
      });
    }

    if (chosen.synergyMatch) {
      author.score += synergyPts;
      logs.push({
        type: 'synergy', icon: '✨', playerId: author.id, playerName: author.name, points: synergyPts,
        text: `${author.name} 的行動與靜思語標籤「${chosen.presetTag}」隱藏契合，額外 +${synergyPts} 分${evId === 'harmony_day' ? '（✨ 默契日）' : ''}！`,
      });
    }

    if (author.streak >= 2) {
      author.score += 1;
      logs.push({
        type: 'streak', icon: '🔥', playerId: author.id, playerName: author.name, points: 1,
        text: `${author.name} 達成 ${author.streak} 連勝火花，額外 +1 分！`,
      });
    }

    room.proposals.forEach(pr => {
      pr.bets.forEach(bettorId => {
        const bettor = room.players.find(p => p.id === bettorId);
        if (!bettor) return;
        if (pr.id === chosen.id) {
          bettor.score += betPts;
          bettor.betSuccess += 1;
          bettor.betStreak += 1;
          logs.push({
            type: 'bet', icon: '🤝', playerId: bettor.id, playerName: bettor.name, points: betPts,
            text: `${bettor.name}【貼心共鳴】猜中當事人心意，獲得 +${betPts} 分${evId === 'gentle_echo' ? '（🔔 共鳴日）' : ''}！`,
          });
          if (bettor.betStreak >= 2) {
            bettor.score += 1;
            logs.push({
              type: 'bet-streak', icon: '🔮', playerId: bettor.id, playerName: bettor.name, points: 1,
              text: `${bettor.name} 連續 ${bettor.betStreak} 次押中【心電感應】，額外 +1 分！`,
            });
          }
        } else {
          bettor.betStreak = 0;
        }
      });
    });

    room.proposals.forEach(pr => {
      if (!pr.warmths.length) return;
      const prAuthor = room.players.find(p => p.id === pr.authorId);
      const gained = Math.min(warmthCap, pr.warmths.length);
      prAuthor.score += gained;
      prAuthor.warmthReceived += pr.warmths.length;
      logs.push({
        type: 'warmth-received', icon: '❤️', playerId: prAuthor.id, playerName: prAuthor.name, points: gained,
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
            type: 'warmth-bonus', icon: '💖', playerId: giver.id, playerName: giver.name, points: 1,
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

    if (room.settings.mode === 'score' && room.players.some(p => p.score >= room.settings.targetScore)) {
      room.finishingCycle = true;
    }
    room.phase = 'stage-d';
    return { ok: true };
  }

  function pickTiedLeaders(players, fn) {
    const max = Math.max(...players.map(fn));
    if (max <= 0) return { value: 0, names: [] };
    return { value: max, names: players.filter(p => fn(p) === max).map(p => p.name) };
  }

  function computeAwards(room) {
    const { AWARD_TITLES } = getData();
    const titles = AWARD_TITLES[room.settings.awardStyle] || AWARD_TITLES.warm;
    const sorted = [...room.players].sort((a, b) => b.score - a.score);
    const topScore = sorted[0] ? sorted[0].score : 0;
    const winners = sorted.filter(p => p.score === topScore).map(p => p.name);
    return {
      topScore,
      winners,
      leaderboard: sorted.map(p => ({
        id: p.id, name: p.name, avatar: p.avatar, score: p.score,
        wins: p.wins, betSuccess: p.betSuccess, warmthGiven: p.warmthGiven,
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

  function buildClientView(room, viewerId, isSpectator) {
    const { REACTION_STICKERS } = getData();
    const viewer = room.players.find(p => p.id === viewerId) || null;
    const host = currentHost(room);
    const submitters = room.players.filter(p => p.id !== host.id);
    const submittedCount = submitters.filter(p => p.submitted).length;

    const publicPlayers = room.players.map((p, idx) => ({
      id: p.id, name: p.name, avatar: p.avatar, isBot: p.isBot,
      isOwner: p.id === room.ownerId, isHost: idx === room.hostIndex,
      connected: true, score: p.score, betCharges: p.betCharges,
      streak: p.streak, warmthTokens: p.warmthTokens,
      submitted: room.phase === 'stage-b' ? p.submitted : false,
      hostCount: p.hostCount, wins: p.wins, betSuccess: p.betSuccess,
      warmthGiven: p.warmthGiven, warmthReceived: p.warmthReceived,
    }));

    let proposalsView = [];
    if (room.phase === 'stage-c') {
      proposalsView = room.proposals.map((pr, idx) => ({
        id: pr.id, label: `提案 ${String.fromCharCode(65 + idx)}`,
        card: pr.card, actionText: pr.actionText, presetStyle: pr.presetStyle, isCustom: pr.isCustom,
        betCount: pr.bets.length, warmthCount: pr.warmths.length,
        isMine: Boolean(viewer && pr.authorId === viewer.id),
        myBet: Boolean(viewer && pr.bets.includes(viewer.id)),
        myWarmth: Boolean(viewer && pr.warmths.includes(viewer.id)),
      }));
    } else if (room.phase === 'stage-d') {
      proposalsView = room.proposals.map((pr, idx) => {
        const author = room.players.find(p => p.id === pr.authorId);
        return {
          id: pr.id, label: `提案 ${String.fromCharCode(65 + idx)}`,
          card: pr.card, actionText: pr.actionText, presetStyle: pr.presetStyle,
          presetTag: pr.presetTag,
          synergyMatch: Boolean(pr.synergyMatch),
          isCustom: pr.isCustom, isAuto: pr.isAuto,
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

    return {
      code: room.code, phase: room.phase, settings: room.settings,
      ownerId: room.ownerId, round: room.round, totalRoundsPlanned: room.totalRoundsPlanned,
      finishingCycle: room.finishingCycle,
      isLastRound: room.phase === 'stage-d' ? isGameFinished(room) : false,
      hostId: host ? host.id : null, hostName: host ? host.name : '',
      serverNow: Date.now(), deadlineAt: room.deadlineAt,
      stageStartedAt: room.stageStartedAt || null,
      reminderSent: Boolean(room.reminderSent),
      timerPaused: room.pausedTimerRemaining !== null,
      dilemmaRemaining: (room.dilemmaDeck || []).length,
      aphorismRemaining: (room.aphorismDeck || []).length,
      trickRemaining: (room.trickDeck || []).length,
      currentDilemma: room.currentDilemma,
      currentEvent: room.settings.eventsEnabled ? (room.currentEvent || null) : null,
      secretTrickCount: room.phase === 'stage-c' ? room.proposals.filter(pr => Boolean(pr.usedTrick)).length : 0,
      players: publicPlayers,
      submittedCount, totalSubmitters: submitters.length,
      proposals: proposalsView,
      chosenProposalId: room.chosenProposalId,
      chosenSticker: room.chosenStickerId ? REACTION_STICKERS.find(s => s.id === room.chosenStickerId) : null,
      roundLog: room.phase === 'stage-d' ? room.roundLog : [],
      history: room.phase === 'end' ? room.history : [],
      awards: room.phase === 'end' ? computeAwards(room) : null,
      toast: room.toastBroadcast,
      me: viewer
        ? {
            id: viewer.id, name: viewer.name, avatar: viewer.avatar,
            isOwner: viewer.id === room.ownerId, isHost: Boolean(host && viewer.id === host.id),
            isSpectator: false, score: viewer.score, betCharges: viewer.betCharges,
            roundBetUsed: viewer.roundBetUsed, roundWarmthUsed: viewer.roundWarmthUsed,
            warmthTokens: viewer.warmthTokens, submitted: viewer.submitted,
            lastDrawnCardId: viewer.lastDrawnCardId || null,
            lastDrawnCardIds: viewer.lastDrawnCardIds || [],
            bestFitCardId: viewer.bestFitCardId || null,
            tricks: room.settings.tricksEnabled ? (viewer.tricks || []) : [],
            pendingPeek: room.settings.tricksEnabled ? (viewer.pendingPeek || null) : null,
            hand: viewer.hand,
          }
        : { id: null, isOwner: false, isHost: false, isSpectator: Boolean(isSpectator) },
    };
  }

  // ==================== Supabase 客戶端載入 ====================
  let sdkPromise = null;
  let clientInstance = null;
  let activeConfigKey = '';

  function loadSdk() {
    if (ROOT.supabase && typeof ROOT.supabase.createClient === 'function') {
      return Promise.resolve();
    }
    if (!sdkPromise) {
      sdkPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.min.js';
        script.async = true;
        script.onload = resolve;
        script.onerror = () => {
          sdkPromise = null;
          reject(new Error('無法載入 Supabase 連線模組，請確認網路連線正常'));
        };
        document.head.appendChild(script);
      });
    }
    return sdkPromise;
  }

  async function getClient(cfg) {
    const url = (cfg.url || '').trim().replace(/\/$/, '');
    const anonKey = (cfg.anonKey || '').trim();
    if (!url || !anonKey) throw new Error('請先完成 Supabase 連線設定（URL 與 Anon Key）');
    const key = `${url}|${anonKey}`;
    if (clientInstance && activeConfigKey === key) return clientInstance;
    await loadSdk();
    clientInstance = ROOT.supabase.createClient(url, anonKey, {
      realtime: { params: { eventsPerSecond: 10 } },
    });
    activeConfigKey = key;
    return clientInstance;
  }

  async function fetchRow(sb, code) {
    const { data, error } = await sb
      .from('jingsi_rooms')
      .select('code, phase, state, version')
      .eq('code', code)
      .maybeSingle();
    if (error) throw new Error('讀取房間失敗：' + error.message);
    return data;
  }

  async function mutateRoom(sb, code, mutator) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const row = await fetchRow(sb, code);
      if (!row) throw new Error('找不到這個房號，請確認是否輸入正確');
      const room = JSON.parse(JSON.stringify(row.state));
      const res = mutator(room);
      if (res && res.ok === false) {
        const err = new Error(res.error || '操作失敗');
        err.userFacing = true;
        throw err;
      }
      if (res && res.skipWrite) return res;

      const { data: updated, error } = await sb
        .from('jingsi_rooms')
        .update({
          phase: room.phase,
          state: room,
          version: Number(row.version) + 1,
        })
        .eq('code', code)
        .eq('version', row.version)
        .select('code')
        .maybeSingle();

      if (error) throw new Error('同步房間失敗：' + error.message);
      if (updated) return res || { ok: true };
      // 版本衝突代表同時有另一位玩家送出動作，稍候重試
      await new Promise(r => setTimeout(r, 80 + attempt * 60));
    }
    throw new Error('目前多人同時操作中，請再試一次');
  }

  // AI 與倒數計時（僅在房主瀏覽器安全驅動，靠樂觀鎖避免重複觸發）
  function makeDriver(sb, code, getSession) {
    let busy = false;
    let lastSig = '';
    let lastRemindSig = '';
    let timer = null;
    let remindTimer = null;

    function clear() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (remindTimer) { clearTimeout(remindTimer); remindTimer = null; }
    }

    function maybeDrive(room) {
      clear();
      const s = getSession();
      if (!room || s.isSpectator || s.playerId !== room.ownerId) return;
      const host = currentHost(room);
      if (!host) return;

      const sig = `${room.phase}|${room.round}|${room.proposals.length}|${room.deadlineAt || ''}`;

      // 90 秒未決定溫馨提醒（預設不限時模式下，由房主瀏覽器透過樂觀鎖發送一次全房提醒）
      if ((room.phase === 'stage-b' || room.phase === 'stage-c') && room.stageStartedAt && !room.reminderSent && room.pausedTimerRemaining === null) {
        const limitSec = room.phase === 'stage-b' ? room.settings.draftSeconds : room.settings.discussSeconds;
        if (limitSec === 0 || limitSec > 90) {
          const rSig = `${room.phase}|${room.round}|${room.stageStartedAt}`;
          const targetPhase = room.phase;
          const targetRound = room.round;
          const waitRemind = Math.max(200, room.stageStartedAt + REMIND_AFTER_MS - Date.now() + 300);
          lastRemindSig = rSig;
          remindTimer = setTimeout(async () => {
            try {
              await mutateRoom(sb, code, r => {
                if (r.phase !== targetPhase || r.round !== targetRound || r.reminderSent || r.pausedTimerRemaining !== null) {
                  return { ok: true, skipWrite: true };
                }
                const h = currentHost(r);
                if (targetPhase === 'stage-b') {
                  const pending = r.players.filter(p => p.id !== h.id && !p.submitted);
                  if (!pending.length) return { ok: true, skipWrite: true };
                  r.reminderSent = true;
                  emitToast(
                    r,
                    `已過 90 秒！提醒 ${formatPendingNames(pending)} 還沒決定，可以先選一句送出${r.settings.tricksEnabled ? '（也可以利用手上的錦囊妙計喔！）' : '喔～'}`,
                    '⏰'
                  );
                  return { ok: true };
                }
                r.reminderSent = true;
                emitToast(r, `已過 90 秒！提醒當事人「${h.name}」可以選出最觸動你的提案囉～`, '⏰');
                return { ok: true };
              });
            } catch (_e) {}
          }, waitRemind);
        }
      }

      // Stage B 倒數到期自動補齊
      if (room.phase === 'stage-b' && room.deadlineAt && room.pausedTimerRemaining === null) {
        const wait = Math.max(200, room.deadlineAt - Date.now() + 500);
        timer = setTimeout(async () => {
          if (busy) return;
          busy = true;
          try {
            await mutateRoom(sb, code, r => {
              if (r.phase !== 'stage-b' || !r.deadlineAt || Date.now() < r.deadlineAt) return { ok: true, skipWrite: true };
              autoCompleteMissing(r);
              return { ok: true };
            });
          } catch (_e) {} finally { busy = false; }
        }, wait);
      }

      // AI 當事人自動進入出招階段
      if (room.phase === 'stage-a' && host.isBot) {
        if (lastSig === sig) return;
        lastSig = sig;
        timer = setTimeout(async () => {
          try {
            await mutateRoom(sb, code, r => {
              if (r.phase !== 'stage-a' || !currentHost(r).isBot) return { ok: true, skipWrite: true };
              r.phase = 'stage-b';
              r.proposals = [];
              r.players.forEach(p => { p.submitted = false; });
              r.deadlineAt = r.settings.draftSeconds > 0 ? Date.now() + r.settings.draftSeconds * 1000 : null;
              r.stageStartedAt = Date.now();
              r.reminderSent = false;
              emitToast(r, '秘密出招開始！請選擇最適合的靜思語與行動', '🃏');
              return { ok: true };
            });
          } catch (_e) {}
        }, 2000);
        return;
      }

      // AI 夥伴自動出招
      if (room.phase === 'stage-b') {
        const pendingBots = room.players.filter(p => p.isBot && p.id !== host.id && !p.submitted);
        if (pendingBots.length && lastSig !== sig) {
          lastSig = sig;
          timer = setTimeout(async () => {
            try {
              await mutateRoom(sb, code, r => {
                if (r.phase !== 'stage-b') return { ok: true, skipWrite: true };
                const h = currentHost(r);
                const bot = r.players.find(p => p.isBot && p.id !== h.id && !p.submitted);
                if (!bot) return { ok: true, skipWrite: true };
                const bestDraft = pickBestBotDraft(r.currentDilemma, bot.hand);
                const botCard = bestDraft ? bestDraft.card : bot.hand[0];
                const botPresetIdx = bestDraft ? bestDraft.presetIndex : 0;
                const submitTrick = (r.settings.tricksEnabled && Math.random() < 0.45)
                  ? (bot.tricks || []).find(t => t.id === 'double' || t.id === 'keep')
                  : null;
                return submitProposal(r, bot, {
                  cardId: botCard.id,
                  presetIndex: botPresetIdx,
                  customText: '',
                  useTrickUid: submitTrick ? submitTrick.uid : null,
                }, false);
              });
            } catch (_e) {}
          }, 1200);
        }
        return;
      }

      // AI 夥伴自動共鳴與主持選擇
      if (room.phase === 'stage-c') {
        const pendingBotSupport = room.players.some(p => p.isBot && !p.roundWarmthUsed);
        if (pendingBotSupport && lastSig !== sig) {
          lastSig = sig;
          timer = setTimeout(async () => {
            try {
              await mutateRoom(sb, code, r => {
                if (r.phase !== 'stage-c') return { ok: true, skipWrite: true };
                const h = currentHost(r);
                const bot = r.players.find(p => p.isBot && !p.roundWarmthUsed);
                if (!bot) return { ok: true, skipWrite: true };
                const others = r.proposals.filter(pr => pr.authorId !== bot.id);
                if (!others.length) return { ok: true, skipWrite: true };
                const target = pickBestProposal(r.currentDilemma, others, { includeSocial: false });
                if (target) {
                  applySupport(r, bot, { proposalId: target.id, type: 'warmth', action: 'apply' });
                  if (bot.id !== h.id && !bot.roundBetUsed && bot.betCharges > 0 && Math.random() < 0.55) {
                    applySupport(r, bot, { proposalId: target.id, type: 'bet', action: 'apply' });
                  }
                }
                return { ok: true };
              });
            } catch (_e) {}
          }, 1400);
        } else if (host.isBot) {
          // 留出 12 秒（以進入階段 C 的時間為準，不因他人加碼而無限重置）讓玩家加碼共鳴／加溫
          const baseStart = room.stageStartedAt || Date.now();
          const waitBotChoice = Math.max(1500, baseStart + 12000 - Date.now());
          timer = setTimeout(async () => {
            try {
              await mutateRoom(sb, code, r => {
                if (r.phase !== 'stage-c' || !currentHost(r).isBot || !r.proposals.length) return { ok: true, skipWrite: true };
                const picked = pickBestProposal(r.currentDilemma, r.proposals, { includeSocial: true });
                const st = pickThoughtfulSticker(picked);
                return chooseWinner(r, picked.id, st.id);
              });
            } catch (_e) {}
          }, waitBotChoice);
        }
      }
    }

    return { maybeDrive, clear };
  }

  // ==================== 對外公開 API ====================
  ROOT.JINGSI_SUPABASE = {
    async testConnection(cfg) {
      const sb = await getClient(cfg);
      const { error } = await sb.from('jingsi_rooms').select('code').limit(1);
      if (error) throw new Error('資料表尚未建立或金鑰有誤：' + error.message);
      return true;
    },

    async createRoom(cfg, { name, avatar, level }) {
      const sb = await getClient(cfg);
      const cleanName = cleanText(name, 10) || '房主';
      const playerId = 'p_' + randomHex(12);
      const playerToken = randomHex(28);
      const chosenAvatar = AVATARS.includes(avatar) ? avatar : AVATARS[0];
      const settings = defaultSettings();
      if (level) settings.level = normalizeLevel(level);

      for (let i = 0; i < 6; i++) {
        const code = genCode();
        const room = {
          code,
          ownerId: playerId,
          phase: 'lobby',
          settings,
          players: [makePlayer({ id: playerId, token: playerToken, name: cleanName, avatar: chosenAvatar, isBot: false })],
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
          proposals: [],
          chosenProposalId: null,
          chosenStickerId: null,
          roundLog: [],
          history: [],
          deadlineAt: null,
          pausedTimerRemaining: null,
          stageStartedAt: null,
          reminderSent: false,
          toastBroadcast: null,
        };
        const { error } = await sb.from('jingsi_rooms').insert({ code, phase: 'lobby', state: room, version: 1 });
        if (!error) {
          return { ok: true, roomCode: code, playerId, playerToken, name: cleanName, avatar: chosenAvatar };
        }
        if (error.code !== '23505') throw new Error('建立房間失敗：' + error.message);
      }
      throw new Error('建立房號繁忙，請再試一次');
    },

    async joinRoom(cfg, code, { name, avatar, spectator, token }) {
      const sb = await getClient(cfg);
      const upper = String(code || '').toUpperCase();
      if (spectator) {
        const row = await fetchRow(sb, upper);
        if (!row) throw new Error('找不到這個房號，請確認是否輸入正確');
        return { ok: true, spectator: true, roomCode: upper };
      }
      return await mutateRoom(sb, upper, room => {
        if (token) {
          const existing = room.players.find(p => !p.isBot && p.token === token);
          if (existing) {
            return {
              ok: true, rejoined: true, skipWrite: true,
              roomCode: room.code, playerId: existing.id, playerToken: existing.token,
              name: existing.name, avatar: existing.avatar,
            };
          }
          return { ok: false, error: '找不到原本的座位紀錄' };
        }
        if (room.phase !== 'lobby') {
          return { ok: false, error: '遊戲已經開始囉！你可以先用「教師投影幕／觀戰模式」一起參與' };
        }
        if (room.players.length >= MAX_PLAYERS) {
          return { ok: false, error: `房間已滿（最多 ${MAX_PLAYERS} 人）` };
        }
        const cleanName = cleanText(name, 10);
        if (!cleanName) return { ok: false, error: '請先輸入你的暱稱喔！' };
        if (room.players.some(p => p.name.toLowerCase() === cleanName.toLowerCase())) {
          return { ok: false, error: '房間裡已經有同名的夥伴了，加個座號或綽號區分一下吧！' };
        }
        const used = new Set(room.players.map(p => p.avatar));
        const chosenAvatar = AVATARS.includes(avatar) ? avatar : (AVATARS.find(a => !used.has(a)) || AVATARS[0]);
        const player = makePlayer({
          id: 'p_' + randomHex(12),
          token: randomHex(28),
          name: cleanName,
          avatar: chosenAvatar,
          isBot: false,
        });
        room.players.push(player);
        emitToast(room, `${player.avatar} ${player.name} 加入房間囉！`, '👋');
        return {
          ok: true, roomCode: room.code, playerId: player.id,
          playerToken: player.token, name: player.name, avatar: player.avatar,
        };
      });
    },

    async action(cfg, code, actionName, body, token) {
      const sb = await getClient(cfg);
      const upper = String(code || '').toUpperCase();
      return await mutateRoom(sb, upper, room => {
        const player = room.players.find(p => !p.isBot && p.token === token);
        if (!player) return { ok: false, error: '請先加入房間' };
        const isOwner = player.id === room.ownerId;
        const isRoundHost = currentHost(room).id === player.id;

        switch (actionName) {
          case 'settings': {
            if (!isOwner) return { ok: false, error: '只有房主可以調整設定喔' };
            if (room.phase !== 'lobby') return { ok: false, error: '遊戲進行中無法修改賽制' };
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
            return { ok: true };
          }
          case 'bot': {
            if (!isOwner) return { ok: false, error: '只有房主可以增減 AI 夥伴' };
            if (room.phase !== 'lobby') return { ok: false, error: '遊戲進行中無法增減玩家' };
            if (body.op === 'add') {
              if (room.players.length >= MAX_PLAYERS) return { ok: false, error: `房間已滿（最多 ${MAX_PLAYERS} 人）` };
              const botName = BOT_NAMES.find(n => !room.players.some(p => p.name === n)) || `AI夥伴${room.players.length}`;
              room.players.push(makePlayer({ id: 'bot_' + randomHex(8), token: '', name: botName, avatar: '🤖', isBot: true }));
              emitToast(room, `AI 練習夥伴「${botName}」已入座`, '🤖');
            } else {
              const idx = room.players.findIndex(p => p.isBot && (!body.botId || p.id === body.botId));
              if (idx === -1) return { ok: false, error: '目前沒有 AI 夥伴' };
              const [rm] = room.players.splice(idx, 1);
              emitToast(room, `已移除 ${rm.name}`, '👋');
            }
            return { ok: true };
          }
          case 'start': {
            if (!isOwner) return { ok: false, error: '只有房主可以開始遊戲喔' };
            if (room.players.length < 3) return { ok: false, error: '至少需要 3 位玩家才能開桌（可先加入 AI 夥伴體驗！）' };
            startGame(room);
            return { ok: true };
          }
          case 'reroll': {
            if (room.phase !== 'stage-a') return { ok: false, error: '目前無法換牌' };
            if (!isOwner && !isRoundHost) return { ok: false, error: '只有當事人或房主可以換困境卡喔' };
            if (!room.dilemmaDeck.length) return { ok: false, error: '已經沒有其他困境卡可換囉！' };
            room.dilemmaDeck.unshift(room.currentDilemma);
            room.currentDilemma = room.dilemmaDeck.pop();
            if (room.round === 1) {
              room.aphorismDeck = shuffle(getData().APHORISM_CARDS);
              dealOpeningHands(room);
            }
            emitToast(room, '已更換一張新的困境卡！', '🔄');
            return { ok: true };
          }
          case 'go-stage-b': {
            if (room.phase !== 'stage-a') return { ok: false, error: '目前不在困境階段' };
            if (!isOwner && !isRoundHost) return { ok: false, error: '請由當事人或房主按確認開始' };
            room.phase = 'stage-b';
            room.proposals = [];
            room.players.forEach(p => { p.submitted = false; });
            room.deadlineAt = room.settings.draftSeconds > 0 ? Date.now() + room.settings.draftSeconds * 1000 : null;
            room.stageStartedAt = Date.now();
            room.reminderSent = false;
            emitToast(room, '秘密出招開始！請選擇最適合的靜思語與行動', '🃏');
            return { ok: true };
          }
          case 'submit':
            return submitProposal(room, player, body, false);
          case 'trick-mulligan':
            return useMulliganTrick(room, player, body);
          case 'trick-peek-start':
            return startPeek3Trick(room, player, body);
          case 'trick-peek-pick':
            return pickPeek3Card(room, player, body);
          case 'trick-bestfit':
            return useBestFitTrick(room, player, body);
          case 'force-reveal': {
            if (room.phase !== 'stage-b') return { ok: false, error: '目前不在出招階段' };
            if (!isOwner) return { ok: false, error: '只有房主可以提早結束倒數' };
            autoCompleteMissing(room);
            return { ok: true };
          }
          case 'go-stage-c': {
            if (room.phase !== 'stage-b-ready') return { ok: false, error: '提案還沒全部收集完成' };
            if (!isOwner && !isRoundHost) return { ok: false, error: '等待當事人或房主公開提案' };
            room.phase = 'stage-c';
            room.pausedTimerRemaining = null;
            room.deadlineAt = room.settings.discussSeconds > 0 ? Date.now() + room.settings.discussSeconds * 1000 : null;
            room.stageStartedAt = Date.now();
            room.reminderSent = false;
            return { ok: true };
          }
          case 'toggle-timer': {
            if (room.phase !== 'stage-c') return { ok: false, error: '目前沒有討論計時器' };
            if (!isOwner && !isRoundHost) return { ok: false, error: '只有房主或當事人可控制計時器' };
            if (room.pausedTimerRemaining !== null) {
              room.deadlineAt = Date.now() + room.pausedTimerRemaining;
              room.pausedTimerRemaining = null;
            } else if (room.deadlineAt) {
              room.pausedTimerRemaining = Math.max(0, room.deadlineAt - Date.now());
              room.deadlineAt = null;
            }
            return { ok: true };
          }
          case 'support':
            return applySupport(room, player, body);
          case 'choose': {
            if (!isRoundHost) return { ok: false, error: `請等待當事人「${currentHost(room).name}」做決定喔！` };
            return chooseWinner(room, body.proposalId, body.stickerId);
          }
          case 'next': {
            if (room.phase !== 'stage-d') return { ok: false, error: '尚未到結算階段' };
            if (!isOwner && !isRoundHost) return { ok: false, error: '等待房主或當事人進入下一回合' };
            if (isGameFinished(room)) {
              room.phase = 'end';
              room.deadlineAt = null;
            } else {
              room.round += 1;
              room.hostIndex = (room.hostIndex + 1) % room.players.length;
              startRound(room);
            }
            return { ok: true };
          }
          case 'restart': {
            if (!isOwner) return { ok: false, error: '只有房主可以重新開局' };
            if (body.toLobby) {
              room.phase = 'lobby';
              room.deadlineAt = null;
              room.round = 0;
              room.history = [];
            } else {
              startGame(room);
            }
            return { ok: true };
          }
          case 'leave': {
            if (room.phase !== 'lobby') return { ok: true, skipWrite: true };
            const idx = room.players.findIndex(p => p.id === player.id);
            if (idx !== -1) {
              room.players.splice(idx, 1);
              if (room.ownerId === player.id) {
                const nextOwner = room.players.find(p => !p.isBot);
                if (nextOwner) room.ownerId = nextOwner.id;
              }
              emitToast(room, `${player.name} 離開了房間`, '👋');
            }
            return { ok: true };
          }
          default:
            return { ok: false, error: '未知的操作' };
        }
      });
    },

    async subscribe(cfg, code, { getSession, onState, onConn }) {
      const sb = await getClient(cfg);
      const upper = String(code || '').toUpperCase();
      const driver = makeDriver(sb, upper, getSession);
      let lastVersion = -1;
      let stopped = false;

      function deliver(row) {
        if (stopped || !row || !row.state) return;
        const ver = Number(row.version || 0);
        if (ver === lastVersion) return;
        lastVersion = ver;
        const s = getSession();
        onState(buildClientView(row.state, s.playerId || null, s.isSpectator));
        driver.maybeDrive(row.state);
      }

      // 首次拉取
      const initial = await fetchRow(sb, upper);
      if (!initial) throw new Error('找不到這個房號');
      deliver(initial);
      onConn(true);

      // Supabase Realtime 訂閱
      const channel = sb
        .channel(`jingsi_room_${upper}_${randomHex(4)}`)
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'jingsi_rooms', filter: `code=eq.${upper}` },
          payload => {
            if (payload && payload.new && payload.new.state) {
              deliver(payload.new);
            }
          }
        )
        .subscribe(status => {
          onConn(status === 'SUBSCRIBED');
        });

      // 安全備援輪詢（避免部分校園防火牆擋 WebSocket 時卡住）
      const poll = setInterval(async () => {
        if (stopped) return;
        try {
          const row = await fetchRow(sb, upper);
          if (row) deliver(row);
        } catch (_e) {}
      }, 2500);

      return () => {
        stopped = true;
        driver.clear();
        clearInterval(poll);
        try { sb.removeChannel(channel); } catch (_e) {}
      };
    },
  };
})();
